/**
 * Minimal X.509 certificate builder/parser for the owned TLS stack.
 *
 * This is deliberately small: it creates and reads v3 certificates with a
 * common name, an optional subjectAltName DNS list, and an Ed25519 or P-256
 * subject public key. It also builds CA-signed chains, basicConstraints, CRLs,
 * and validates a chain against injected trust anchors and time. `tls.js` uses
 * it to prove possession of the leaf key, validate a supplied chain, and match
 * a pinned certificate or hostname.
 */

import { concatBytes, toBytes, utf8Decode, utf8Encode } from './bytes.js';
import {
  decodeEcPublicKey, decodeEd25519PublicKey, derBitString, derChildren,
  derEncode, derInteger, derOctetString, derOid, derRead, derSequence, derSet,
  encodeEcPublicKey, encodeEd25519PublicKey,
} from './der.js';
import { ed25519GenerateKeyPair, ed25519Sign, ed25519Verify } from './curve25519.js';
import { ecGenerateKeyPair, ecdsaSign, ecdsaVerify } from './ec.js';
import { hash } from './hash.js';
import { randomBytes } from './random.js';

export const OID_COMMON_NAME = '2.5.4.3';
export const OID_SUBJECT_ALT_NAME = '2.5.29.17';
export const OID_BASIC_CONSTRAINTS = '2.5.29.19';
export const OID_ED25519 = '1.3.101.112';
export const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';

const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
const BOOLEAN = 0x01;
const INTEGER = 0x02;
const SEQUENCE = 0x30;
const DNS_NAME = 0x82;

/** @returns {string[]} */
export const CERTIFICATE_CHAIN_REASONS = Object.freeze([
  'INVALID_CHAIN', 'UNTRUSTED', 'NO_ISSUER', 'BAD_SIGNATURE', 'NOT_CA',
  'PATH_TOO_LONG', 'EXPIRED', 'NOT_YET_VALID', 'HOSTNAME_MISMATCH', 'REVOKED',
  'REVOCATION_UNAVAILABLE', 'CRL_DECODE', 'CRL_ISSUER_MISMATCH',
  'CRL_BAD_SIGNATURE', 'CRL_EXPIRED', 'CRL_NOT_YET_VALID', 'TIME_REQUIRED',
  'TIME_INVALID', 'UNSUPPORTED_ALGORITHM',
]);

/** A typed chain-validation failure with a stable `reason` and `code`. */
export class CertificateChainError extends Error {
  /**
   * @param {string} reason one of CERTIFICATE_CHAIN_REASONS
   * @param {string} message
   * @param {{code?:string, cause?:Error, certificate?:any}} [options]
   */
  constructor(reason, message, options = {}) {
    super(message);
    this.name = 'CertificateChainError';
    this.reason = reason;
    this.code = options.code || `ERR_CERT_${reason}`;
    if (options.cause) this.cause = options.cause;
    if (options.certificate) this.certificate = options.certificate;
  }
}

/** @param {string} text @returns {Uint8Array} */
function derUtf8(text) {
  return derEncode(UTF8_STRING, utf8Encode(text));
}

/** @param {Date} date @returns {Uint8Array} */
function derTime(date) {
  const iso = date.toISOString();
  const year = Number(iso.slice(0, 4));
  if (year >= 1950 && year < 2050) {
    return derEncode(UTC_TIME, utf8Encode(iso.slice(2, 19).replace(/[-:T]/g, '') + 'Z'));
  }
  return derEncode(GENERALIZED_TIME, utf8Encode(iso.slice(0, 19).replace(/[-:T]/g, '') + 'Z'));
}

/** @param {Date|number|string} value @returns {Date} */
function asDate(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'number') {
    return new Date(value < 1e11 ? value * 1000 : value);
  }
  if (typeof value === 'string') return new Date(value);
  throw new CertificateChainError('TIME_INVALID', 'x509: invalid time value');
}

/** @param {Date|number|string|function} value @returns {number} milliseconds */
function resolveTime(value) {
  const candidate = typeof value === 'function' ? value() : value;
  if (candidate == null) {
    throw new CertificateChainError('TIME_REQUIRED',
      'x509: chain verification requires an injected now (or clock)');
  }
  const ms = candidate instanceof Date ? candidate.getTime()
    : typeof candidate === 'number'
      ? (candidate < 1e11 ? candidate * 1000 : candidate)
      : Date.parse(String(candidate));
  if (!Number.isFinite(ms)) {
    throw new CertificateChainError('TIME_INVALID', 'x509: invalid verification time');
  }
  return ms;
}

/** @param {string} commonName @returns {Uint8Array} */
function derName(commonName) {
  const text = String(commonName);
  const value = text.startsWith('CN=') ? text.slice(3) : text;
  return derSequence(
    derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8(value))),
  );
}

/** @param {string} algorithm @returns {Uint8Array} */
function signatureAlgorithm(algorithm) {
  if (algorithm === 'ed25519') return derSequence(derOid(OID_ED25519));
  if (algorithm === 'p256') return derSequence(derOid(OID_ECDSA_SHA256));
  throw new Error(`x509: unsupported signature algorithm: ${algorithm}`);
}

/** @param {{tag:number, content:Uint8Array}} node @returns {string} */
function algorithmFromNode(node) {
  if (!node || node.tag !== SEQUENCE) {
    throw new Error('x509: missing signature algorithm');
  }
  const parts = derChildren(node.content);
  if (!parts[0] || parts[0].tag !== 0x06) {
    throw new Error('x509: malformed signature algorithm');
  }
  const oid = oidText(parts[0].content);
  if (oid === OID_ED25519) return 'ed25519';
  if (oid === OID_ECDSA_SHA256) return 'p256';
  return oid;
}

/** @param {string[]} dnsNames @returns {Uint8Array} */
function subjectAltNameExtension(dnsNames) {
  const names = dnsNames.map((name) => derEncode(DNS_NAME, utf8Encode(name)));
  return derSequence(
    derOid(OID_SUBJECT_ALT_NAME),
    derOctetString(derSequence(...names)),
  );
}

/** @param {string[]} dnsNames @returns {Uint8Array} */
function subjectAltName(dnsNames) {
  return derEncode(0xa3, derSequence(subjectAltNameExtension(dnsNames)));
}

/**
 * @param {boolean} ca
 * @param {number|null} pathLenConstraint
 * @returns {Uint8Array}
 */
function basicConstraintsExtension(ca, pathLenConstraint) {
  const fields = [];
  if (ca) fields.push(derEncode(BOOLEAN, Uint8Array.of(0xff)));
  if (pathLenConstraint != null) fields.push(derInteger(BigInt(pathLenConstraint)));
  return derSequence(
    derOid(OID_BASIC_CONSTRAINTS),
    derOctetString(derSequence(...fields)),
  );
}

/** @param {Uint8Array} raw @returns {Uint8Array} */
export function encodeEcdsaSignature(raw) {
  const bytes = toBytes(raw);
  if (bytes.length !== 64) throw new Error('x509: ECDSA signature must be 64 bytes');
  const r = trimInteger(bytes.subarray(0, 32));
  const s = trimInteger(bytes.subarray(32));
  return derSequence(derInteger(r), derInteger(s));
}

/** @param {Uint8Array} der @returns {Uint8Array} */
export function decodeEcdsaSignature(der) {
  const sequence = derRead(der);
  if (sequence.tag !== 0x30) throw new Error('x509: ECDSA signature is not a sequence');
  const parts = derChildren(sequence.content);
  if (parts.length !== 2 || parts[0].tag !== 0x02 || parts[1].tag !== 0x02) {
    throw new Error('x509: malformed ECDSA signature');
  }
  return concatBytes(
    leftPad(parts[0].content, 32),
    leftPad(parts[1].content, 32),
  );
}

/** @param {Uint8Array} bytes @param {number} length @returns {Uint8Array} */
function leftPad(bytes, length) {
  const trimmed = trimInteger(bytes);
  if (trimmed.length > length) throw new Error('x509: integer is too large');
  const out = new Uint8Array(length);
  out.set(trimmed, length - trimmed.length);
  return out;
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function trimInteger(bytes) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  return bytes.subarray(start);
}

/**
 * Create a self-signed certificate and its key pair.
 *
 * @param {{algorithm?:'ed25519'|'p256', subject?:string, issuer?:string,
 *   dnsNames?:string[], serial?:bigint|number|Uint8Array,
 *   notBefore?:Date, notAfter?:Date, privateKey?:Uint8Array,
 *   publicKey?:Uint8Array}} [options]
 * @returns {{certificate:Uint8Array, privateKey:Uint8Array,
 *   publicKey:Uint8Array, algorithm:string}}
 */
export function createSelfSignedCertificate(options = {}) {
  const algorithm = options.algorithm || 'ed25519';
  let privateKey = options.privateKey;
  let publicKey = options.publicKey;
  if (algorithm === 'ed25519') {
    if (!privateKey) {
      const pair = ed25519GenerateKeyPair();
      privateKey = pair.privateKey;
      publicKey = publicKey || pair.publicKey;
    } else if (!publicKey) {
      publicKey = ed25519GenerateKeyPair(privateKey).publicKey;
    }
  } else if (algorithm === 'p256') {
    if (!privateKey) {
      const pair = ecGenerateKeyPair('p256');
      privateKey = pair.privateKey;
      publicKey = publicKey || pair.publicKey;
    } else if (!publicKey) {
      publicKey = ecGenerateKeyPair('p256', privateKey).publicKey;
    }
  } else {
    throw new Error(`x509: unsupported algorithm: ${algorithm}`);
  }

  const subject = options.subject || 'CN=msr';
  const issuer = options.issuer || subject;
  const now = new Date();
  const notBefore = options.notBefore || new Date(now.getTime() - 3600000);
  const notAfter = options.notAfter || new Date(now.getTime() + 365 * 86400000);
  let serial = options.serial;
  if (serial == null) {
    const bytes = randomBytes(16);
    bytes[0] &= 0x7f;
    serial = toBigInt(bytes);
  }
  const spki = algorithm === 'ed25519'
    ? encodeEd25519PublicKey(publicKey)
    : encodeEcPublicKey('p256', publicKey);
  const sigAlg = signatureAlgorithm(algorithm);
  const extensions = options.dnsNames && options.dnsNames.length > 0
    ? subjectAltName(options.dnsNames)
    : new Uint8Array(0);
  const tbs = derSequence(
    derEncode(0xa0, derInteger(2n)),
    derInteger(serial),
    sigAlg,
    derName(issuer),
    derSequence(derTime(notBefore), derTime(notAfter)),
    derName(subject),
    spki,
    ...(extensions.length > 0 ? [extensions] : []),
  );
  const signature = algorithm === 'ed25519'
    ? ed25519Sign(privateKey, tbs)
    : encodeEcdsaSignature(ecdsaSign('p256', privateKey, hash('sha256', tbs)));
  const certificate = derSequence(tbs, sigAlg, derBitString(signature));
  return { certificate, privateKey, publicKey, algorithm };
}

/**
 * Build a v3 certificate, optionally signed by a different issuer. This is the
 * chain-building counterpart of `createSelfSignedCertificate`; all times and
 * keys are supplied by the caller (no ambient clock or randomness in the
 * validation path).
 *
 * @param {{algorithm?:'ed25519'|'p256', subject?:string, issuer?:string,
 *   issuerPrivateKey?:Uint8Array, issuerAlgorithm?:string,
 *   signatureAlgorithm?:string, dnsNames?:string[], serial?:bigint|number|string|Uint8Array,
 *   notBefore:Date|number|string, notAfter:Date|number|string,
 *   isCA?:boolean, pathLenConstraint?:number, privateKey?:Uint8Array,
 *   publicKey?:Uint8Array}} options
 * @returns {{certificate:Uint8Array, privateKey:Uint8Array, publicKey:Uint8Array,
 *   algorithm:string, signatureAlgorithm:string, serial:string,
 *   subject:string, issuer:string}}
 */
export function createCertificate(options = {}) {
  const algorithm = options.algorithm || 'ed25519';
  let publicKey = options.publicKey;
  let privateKey = options.privateKey;
  if (algorithm === 'ed25519') {
    if (!privateKey) {
      const pair = ed25519GenerateKeyPair();
      privateKey = pair.privateKey;
      publicKey = publicKey || pair.publicKey;
    } else if (!publicKey) {
      publicKey = ed25519GenerateKeyPair(privateKey).publicKey;
    }
  } else if (algorithm === 'p256') {
    if (!privateKey) {
      const pair = ecGenerateKeyPair('p256');
      privateKey = pair.privateKey;
      publicKey = publicKey || pair.publicKey;
    } else if (!publicKey) {
      publicKey = ecGenerateKeyPair('p256', privateKey).publicKey;
    }
  } else {
    throw new Error(`x509: unsupported algorithm: ${algorithm}`);
  }
  if (!options.notBefore || !options.notAfter) {
    throw new TypeError('x509: createCertificate requires notBefore and notAfter');
  }
  const signingKey = options.issuerPrivateKey || privateKey;
  let signatureAlgorithmName = options.signatureAlgorithm || options.issuerAlgorithm;
  if (!signatureAlgorithmName) {
    if (options.issuerPrivateKey) {
      throw new TypeError(
        'x509: issuerAlgorithm (or signatureAlgorithm) is required with issuerPrivateKey',
      );
    }
    signatureAlgorithmName = algorithm;
  }
  const subject = options.subject || 'CN=msr';
  const issuer = options.issuer || subject;
  let serial = options.serial;
  if (serial == null) {
    const bytes = randomBytes(16);
    bytes[0] &= 0x7f;
    serial = toBigInt(bytes);
  } else {
    serial = serialToBigInt(serial);
  }
  const spki = algorithm === 'ed25519'
    ? encodeEd25519PublicKey(publicKey)
    : encodeEcPublicKey('p256', publicKey);
  const sigAlg = signatureAlgorithm(signatureAlgorithmName);
  const extensions = [];
  if (options.dnsNames && options.dnsNames.length > 0) {
    extensions.push(subjectAltNameExtension(options.dnsNames));
  }
  if (options.isCA != null || options.pathLenConstraint != null) {
    extensions.push(basicConstraintsExtension(
      Boolean(options.isCA), options.pathLenConstraint == null ? null : options.pathLenConstraint,
    ));
  }
  const tbs = derSequence(
    derEncode(0xa0, derInteger(2n)),
    derInteger(serial),
    sigAlg,
    derName(issuer),
    derSequence(derTime(asDate(options.notBefore)), derTime(asDate(options.notAfter))),
    derName(subject),
    spki,
    ...(extensions.length > 0 ? [derEncode(0xa3, derSequence(...extensions))] : []),
  );
  const signature = signatureAlgorithmName === 'ed25519'
    ? ed25519Sign(signingKey, tbs)
    : encodeEcdsaSignature(ecdsaSign('p256', signingKey, hash('sha256', tbs)));
  const certificate = derSequence(tbs, sigAlg, derBitString(signature));
  return {
    certificate,
    privateKey,
    publicKey,
    algorithm,
    signatureAlgorithm: signatureAlgorithmName,
    serial: serial.toString(),
    subject,
    issuer,
  };
}

/** @param {bigint|number|string|Uint8Array} value @returns {bigint} */
function serialToBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' || typeof value === 'string') return BigInt(value);
  return toBigInt(toBytes(value));
}

/**
 * Parse a DER certificate enough for TLS proof-of-possession and hostname
 * checks.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{der:Uint8Array, tbs:Uint8Array, serial:string,
 *   issuer:string, subject:string, notBefore:string, notAfter:string,
 *   notBeforeMs:number, notAfterMs:number,
 *   dnsNames:string[], algorithm:string, signatureAlgorithm:string,
 *   basicConstraints:null|{ca:boolean, pathLenConstraint:number|null},
 *   publicKey:Uint8Array, spki:Uint8Array, signature:Uint8Array}}
 */
export function parseCertificate(input) {
  const der = toBytes(input);
  const outer = derRead(der);
  if (outer.tag !== 0x30) throw new Error('x509: certificate is not a sequence');
  const parts = derChildren(outer.content);
  if (parts.length < 3) throw new Error('x509: truncated certificate');
  const tbs = derEncode(0x30, parts[0].content);
  const tbsParts = derChildren(parts[0].content);
  let index = 0;
  let serial = '0';
  if (tbsParts[index] && tbsParts[index].tag === 0xa0) index++;
  if (tbsParts[index] && tbsParts[index].tag === 0x02) {
    serial = bytesToBigIntText(tbsParts[index].content);
    index++;
  }
  const tbsSignatureAlgorithm = algorithmFromNode(tbsParts[index]);
  index++;
  const signatureAlgorithm = algorithmFromNode(parts[1]);
  if (tbsSignatureAlgorithm !== signatureAlgorithm) {
    throw new Error('x509: inner and outer signature algorithms differ');
  }
  const issuer = tbsParts[index] && tbsParts[index].tag === 0x30
    ? nameText(tbsParts[index]) : '';
  index++;
  let notBefore = '';
  let notAfter = '';
  let notBeforeMs = 0;
  let notAfterMs = 0;
  if (tbsParts[index] && tbsParts[index].tag === 0x30) {
    const validity = derChildren(tbsParts[index].content);
    if (validity[0]) {
      notBefore = timeText(validity[0]);
      notBeforeMs = timeMs(validity[0]);
    }
    if (validity[1]) {
      notAfter = timeText(validity[1]);
      notAfterMs = timeMs(validity[1]);
    }
    index++;
  }
  const subject = tbsParts[index] && tbsParts[index].tag === 0x30
    ? nameText(tbsParts[index]) : '';
  index++;
  const spkiNode = tbsParts[index];
  if (!spkiNode || spkiNode.tag !== 0x30) throw new Error('x509: missing SubjectPublicKeyInfo');
  const spki = derEncode(0x30, spkiNode.content);
  const key = decodeSubjectPublicKey(spki);
  const dnsNames = [];
  let basicConstraints = null;
  for (let i = index + 1; i < tbsParts.length; i++) {
    if (tbsParts[i].tag !== 0xa3) continue;
    collectDnsNames(tbsParts[i].content, dnsNames);
    basicConstraints = collectBasicConstraints(tbsParts[i].content) || basicConstraints;
  }
  return {
    der,
    tbs,
    serial,
    issuer,
    subject,
    notBefore,
    notAfter,
    notBeforeMs,
    notAfterMs,
    dnsNames,
    algorithm: key.algorithm,
    signatureAlgorithm,
    basicConstraints,
    publicKey: key.publicKey,
    spki,
    signature: Uint8Array.from(parts[2].content.subarray(1)),
  };
}

/** @param {Uint8Array} spki @returns {{algorithm:string, publicKey:Uint8Array}} */
function decodeSubjectPublicKey(spki) {
  try {
    return { algorithm: 'ed25519', publicKey: decodeEd25519PublicKey(spki) };
  } catch {
    // Fall through to the EC encoding.
  }
  const ec = decodeEcPublicKey(spki);
  if (ec.curve !== 'p256') throw new Error(`x509: unsupported curve: ${ec.curve}`);
  return { algorithm: 'p256', publicKey: ec.publicKey };
}

/** @param {Uint8Array} content @param {string[]} out */
function collectDnsNames(content, out) {
  const extensions = derRead(content);
  if (extensions.tag !== 0x30) return;
  for (const extension of derChildren(extensions.content)) {
    if (extension.tag !== 0x30) continue;
    const parts = derChildren(extension.content);
    if (parts.length < 2 || parts[0].tag !== 0x06) continue;
    if (oidText(parts[0].content) !== OID_SUBJECT_ALT_NAME) continue;
    const valueNode = parts[parts.length - 1];
    if (valueNode.tag !== 0x04) continue;
    const names = derRead(valueNode.content);
    if (names.tag !== 0x30) continue;
    for (const name of derChildren(names.content)) {
      if (name.tag === DNS_NAME) out.push(utf8Decode(name.content));
    }
  }
}

/** @param {Uint8Array} content @returns {string} */
function nameText(node) {
  for (const rdn of derChildren(node.content)) {
    for (const attribute of derChildren(rdn.content)) {
      const parts = derChildren(attribute.content);
      if (parts.length >= 2 && oidText(parts[0].content) === OID_COMMON_NAME) {
        return `CN=${utf8Decode(parts[1].content)}`;
      }
    }
  }
  return '';
}

/** @param {object} node @returns {string} */
function timeText(node) {
  const text = utf8Decode(node.content);
  const year = node.tag === UTC_TIME
    ? (Number(text.slice(0, 2)) >= 50 ? `19${text.slice(0, 2)}` : `20${text.slice(0, 2)}`)
    : text.slice(0, 4);
  const rest = node.tag === UTC_TIME ? text.slice(2) : text.slice(4);
  return `${year}-${rest.slice(0, 2)}-${rest.slice(2, 4)}T${rest.slice(4, 6)}:${rest.slice(6, 8)}:${rest.slice(8, 10)}Z`;
}

/** @param {object} node @returns {number} */
function timeMs(node) {
  const value = Date.parse(timeText(node));
  if (!Number.isFinite(value)) throw new Error('x509: invalid certificate time');
  return value;
}

/**
 * @param {Uint8Array} content [3] EXPLICIT Extensions
 * @returns {null|{ca:boolean, pathLenConstraint:number|null}}
 */
function collectBasicConstraints(content) {
  const extensions = derRead(content);
  if (extensions.tag !== SEQUENCE) return null;
  for (const extension of derChildren(extensions.content)) {
    if (extension.tag !== SEQUENCE) continue;
    const parts = derChildren(extension.content);
    if (parts.length < 2 || parts[0].tag !== 0x06) continue;
    if (oidText(parts[0].content) !== OID_BASIC_CONSTRAINTS) continue;
    const value = parts[parts.length - 1];
    if (value.tag !== 0x04) continue;
    const fields = derChildren(derRead(value.content).content);
    let ca = false;
    let pathLenConstraint = null;
    for (const field of fields) {
      if (field.tag === BOOLEAN) ca = field.content[0] !== 0;
      if (field.tag === INTEGER) pathLenConstraint = Number(bytesToBigIntText(field.content));
    }
    return { ca, pathLenConstraint };
  }
  return null;
}

/** @param {Uint8Array} content @returns {string} */
function oidText(content) {
  if (content.length === 0) return '';
  const arcs = [MathFloor(content[0] / 40), content[0] % 40];
  let value = 0;
  for (let i = 1; i < content.length; i++) {
    value = value * 128 + (content[i] & 0x7f);
    if ((content[i] & 0x80) === 0) {
      arcs.push(value);
      value = 0;
    }
  }
  return arcs.join('.');
}

/** @param {number} value @returns {number} */
function MathFloor(value) {
  return value - (value % 1);
}

/** @param {Uint8Array} bytes @returns {string} */
function bytesToBigIntText(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value.toString();
}

/** @param {Uint8Array} bytes @returns {bigint} */
function toBigInt(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/**
 * Verify a certificate's self-signature. Useful for tests and for pinning;
 * TLS itself verifies the CertificateVerify signature instead.
 * @param {Uint8Array} der
 * @returns {boolean}
 */
export function verifySelfSignature(der) {
  const cert = parseCertificate(der);
  if (cert.algorithm === 'ed25519') {
    return ed25519Verify(cert.publicKey, cert.tbs, cert.signature);
  }
  const digest = hash('sha256', cert.tbs);
  return ecdsaVerify('p256', cert.publicKey, digest, decodeEcdsaSignature(cert.signature));
}

// --------------------------------------------------------- chain validation

/**
 * @param {string} algorithm
 * @param {Uint8Array} publicKey
 * @param {Uint8Array} content
 * @param {Uint8Array} signature
 * @returns {void}
 */
function verifySignatureWithKey(algorithm, publicKey, content, signature) {
  try {
    if (algorithm === 'ed25519') {
      if (!ed25519Verify(publicKey, content, signature)) {
        throw new CertificateChainError('BAD_SIGNATURE', 'x509: signature is invalid');
      }
      return;
    }
    if (algorithm === 'p256') {
      const raw = decodeEcdsaSignature(signature);
      if (!ecdsaVerify('p256', publicKey, hash('sha256', content), raw)) {
        throw new CertificateChainError('BAD_SIGNATURE', 'x509: signature is invalid');
      }
      return;
    }
  } catch (error) {
    if (error instanceof CertificateChainError) throw error;
    throw new CertificateChainError('BAD_SIGNATURE', 'x509: signature is invalid', {
      cause: error,
    });
  }
  throw new CertificateChainError('UNSUPPORTED_ALGORITHM',
    `x509: unsupported signature algorithm: ${algorithm}`);
}

/** @param {any} item @param {number} index @returns {object} parsed certificate */
function normalizeCertificate(item, index) {
  if (item && item.der && item.tbs) return item;
  try {
    return parseCertificate(toBytes(item && item.der ? item.der : item));
  } catch (error) {
    throw new CertificateChainError('INVALID_CHAIN',
      `x509: chain entry ${index} is not a certificate`, { cause: error });
  }
}

/** @param {object} certificate @param {number} now */
function checkCertificateValidity(certificate, now) {
  if (now == null) return;
  if (!Number.isFinite(certificate.notBeforeMs) || !Number.isFinite(certificate.notAfterMs)) {
    throw new CertificateChainError('INVALID_CHAIN', 'x509: certificate has no validity window', {
      certificate: certificate.der,
    });
  }
  if (now < certificate.notBeforeMs) {
    throw new CertificateChainError('NOT_YET_VALID',
      `x509: certificate ${certificate.serial} is not yet valid`, {
        certificate: certificate.der,
      });
  }
  if (now > certificate.notAfterMs) {
    throw new CertificateChainError('EXPIRED',
      `x509: certificate ${certificate.serial} has expired`, {
        certificate: certificate.der,
      });
  }
}

/**
 * Build a DER X.509 v2 CRL. Times and revoked serials are explicit inputs.
 * @param {{issuer:string, privateKey:Uint8Array, algorithm?:string,
 *   thisUpdate:Date|number|string, nextUpdate:Date|number|string,
 *   revokedSerials?:Array<bigint|number|string|Uint8Array>,
 *   revocationDate?:Date|number|string}} options
 * @returns {{der:Uint8Array, issuer:string, thisUpdate:string, nextUpdate:string,
 *   thisUpdateMs:number, nextUpdateMs:number, revokedSerials:string[],
 *   algorithm:string, tbs:Uint8Array, signature:Uint8Array}}
 */
export function createCrl(options = {}) {
  const privateKey = options.privateKey || options.issuerPrivateKey;
  if (!options.issuer || !privateKey || !options.thisUpdate || !options.nextUpdate) {
    throw new TypeError('x509: createCrl requires issuer, privateKey, thisUpdate and nextUpdate');
  }
  const algorithm = options.algorithm || options.issuerAlgorithm;
  if (!algorithm) {
    throw new TypeError('x509: createCrl requires algorithm (or issuerAlgorithm)');
  }
  const revocationDate = asDate(options.revocationDate || options.thisUpdate);
  const revoked = (options.revokedSerials || []).map((serial) => derSequence(
    derInteger(serialToBigInt(serial)), derTime(revocationDate),
  ));
  const tbs = derSequence(
    derInteger(0n),
    signatureAlgorithm(algorithm),
    derName(options.issuer),
    derTime(asDate(options.thisUpdate)),
    derTime(asDate(options.nextUpdate)),
    derSequence(...revoked),
  );
  const signature = algorithm === 'ed25519'
    ? ed25519Sign(privateKey, tbs)
    : encodeEcdsaSignature(ecdsaSign('p256', privateKey, hash('sha256', tbs)));
  const der = derSequence(tbs, signatureAlgorithm(algorithm), derBitString(signature));
  return parseCrl(der);
}

/** @param {any} input @returns {object} parsed CRL */
export function parseCrl(input) {
  let parts;
  let der;
  try {
    der = toBytes(input);
    const outer = derRead(der);
    if (outer.tag !== SEQUENCE) throw new Error('CRL is not a sequence');
    parts = derChildren(outer.content);
    if (parts.length < 3) throw new Error('truncated CRL');
  } catch (error) {
    throw new CertificateChainError('CRL_DECODE', 'x509: malformed CRL', { cause: error });
  }
  const tbs = derEncode(SEQUENCE, parts[0].content);
  try {
    const tbsParts = derChildren(parts[0].content);
    let index = 0;
    if (tbsParts[index] && tbsParts[index].tag === INTEGER) index++;
    const algorithm = algorithmFromNode(tbsParts[index]);
    index++;
    const issuer = nameText(tbsParts[index]);
    index++;
    const thisUpdateNode = tbsParts[index++];
    if (!thisUpdateNode) throw new Error('missing thisUpdate');
    let nextUpdateNode = null;
    if (tbsParts[index]
      && (tbsParts[index].tag === UTC_TIME || tbsParts[index].tag === GENERALIZED_TIME)) {
      nextUpdateNode = tbsParts[index++];
    }
    const revokedSerials = [];
    if (tbsParts[index] && tbsParts[index].tag === SEQUENCE) {
      for (const entry of derChildren(tbsParts[index].content)) {
        const fields = derChildren(entry.content);
        if (fields[0] && fields[0].tag === INTEGER) {
          revokedSerials.push(bytesToBigIntText(fields[0].content));
        }
      }
    }
    return {
      der,
      tbs,
      issuer,
      thisUpdate: timeText(thisUpdateNode),
      thisUpdateMs: timeMs(thisUpdateNode),
      nextUpdate: nextUpdateNode ? timeText(nextUpdateNode) : null,
      nextUpdateMs: nextUpdateNode ? timeMs(nextUpdateNode) : null,
      revokedSerials,
      algorithm,
      signature: Uint8Array.from(parts[2].content.subarray(1)),
    };
  } catch (error) {
    if (error instanceof CertificateChainError) throw error;
    throw new CertificateChainError('CRL_DECODE', 'x509: malformed CRL', { cause: error });
  }
}

/**
 * Verify a CRL's issuer name, signature, and (when `now` is supplied) update
 * window against its issuing certificate.
 * @param {any} crl DER or parsed CRL
 * @param {any} issuer DER or parsed issuing certificate
 * @param {{now?:Date|number|string|function}} [options]
 * @returns {object} the parsed CRL
 */
export function verifyCrl(crl, issuer, options = {}) {
  const parsed = crl && crl.tbs ? crl : parseCrl(crl);
  const issuerCert = normalizeCertificate(issuer, 0);
  if (parsed.issuer !== issuerCert.subject) {
    throw new CertificateChainError('CRL_ISSUER_MISMATCH',
      `x509: CRL issuer ${parsed.issuer} does not match ${issuerCert.subject}`);
  }
  if (parsed.algorithm !== issuerCert.algorithm) {
    throw new CertificateChainError('CRL_BAD_SIGNATURE',
      'x509: CRL signature algorithm does not match the issuer key');
  }
  verifySignatureWithKey(parsed.algorithm, issuerCert.publicKey, parsed.tbs, parsed.signature);
  if ((options.now !== undefined && options.now !== null) || options.clock) {
    const now = resolveTime(options.now !== undefined ? options.now : options.clock);
    if (now < parsed.thisUpdateMs) {
      throw new CertificateChainError('CRL_NOT_YET_VALID', 'x509: CRL is not yet valid');
    }
    if (parsed.nextUpdateMs != null && now > parsed.nextUpdateMs) {
      throw new CertificateChainError('CRL_EXPIRED', 'x509: CRL has expired');
    }
  }
  return parsed;
}

/**
 * Validate a certificate chain against explicit trust anchors.
 *
 * Every signature link is checked with the issuer's public key and the
 * certificate's signature algorithm (Ed25519 and ECDSA P-256). Validity uses
 * the injected `now` (milliseconds, seconds, ISO string, Date or a clock
 * function); no ambient clock is read. `hostname` is checked with
 * `hostnameMatches`. `basicConstraints` CA and pathLenConstraint flags, an
 * optional `maxPathLength`, DER CRLs and a synchronous `checkRevocation`
 * callback are enforced. Failures throw `CertificateChainError` with a stable
 * `reason`/`code`.
 *
 * @param {Array<any>} chain leaf-first DER or parsed certificates
 * @param {{trustAnchors?:Array<any>, ca?:Array<any>, now?:Date|number|string|function,
 *   clock?:function, hostname?:string, servername?:string, maxPathLength?:number,
 *   checkRevocation?:boolean|function, crl?:any|any[], checkValidity?:boolean}} [options]
 * @returns {{verified:true, chain:object[], leaf:object, anchor:object,
 *   hostname:string, now:number|null, revocationChecked:boolean}}
 */
export function verifyCertificateChain(chain, options = {}) {
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new CertificateChainError('INVALID_CHAIN', 'x509: certificate chain is empty');
  }
  const parsed = chain.map((item, index) => normalizeCertificate(item, index));
  const candidateAnchors = options.trustAnchors || options.ca;
  if (!Array.isArray(candidateAnchors) || candidateAnchors.length === 0) {
    throw new CertificateChainError('UNTRUSTED', 'x509: no trust anchors were supplied');
  }
  const anchors = candidateAnchors.map((item, index) => normalizeCertificate(item, index));
  const now = options.checkValidity === false
    ? null
    : resolveTime(options.now !== undefined ? options.now : options.clock);
  const hostname = options.hostname || options.servername || '';
  const maxPathLength = options.maxPathLength == null ? Infinity : Number(options.maxPathLength);
  if (maxPathLength !== Infinity && (!Number.isFinite(maxPathLength) || maxPathLength < 1)) {
    throw new CertificateChainError('INVALID_CHAIN', 'x509: invalid maxPathLength');
  }
  const path = [parsed[0]];
  const used = new Set();
  let anchor = null;
  let current = parsed[0];
  for (;;) {
    checkCertificateValidity(current, now);
    if (path.length > maxPathLength) {
      throw new CertificateChainError('PATH_TOO_LONG',
        `x509: chain exceeds maxPathLength ${maxPathLength}`);
    }
    const matchedAnchor = anchors.find((item) => equalBytesLocal(item.der, current.der));
    if (matchedAnchor) {
      anchor = matchedAnchor;
      break;
    }
    const candidates = [];
    for (let i = 1; i < parsed.length; i++) {
      if (!used.has(i) && parsed[i].subject === current.issuer) {
        candidates.push({ certificate: parsed[i], index: i });
      }
    }
    for (const item of anchors) {
      if (item.subject === current.issuer) candidates.push({ certificate: item, index: -1 });
    }
    let selected = null;
    let signatureFailure = null;
    let caFailure = null;
    for (const candidate of candidates) {
      const issuerCert = candidate.certificate;
      if (!issuerCert.basicConstraints || !issuerCert.basicConstraints.ca) {
        caFailure = issuerCert;
        continue;
      }
      const intermediateCount = path.length - 1;
      const limit = issuerCert.basicConstraints.pathLenConstraint;
      if (limit != null && intermediateCount > limit) {
        throw new CertificateChainError('PATH_TOO_LONG',
          `x509: issuer ${issuerCert.subject} pathLenConstraint is ${limit}`, {
            certificate: issuerCert.der,
          });
      }
      try {
        verifySignatureWithKey(issuerCert.signatureAlgorithm, issuerCert.publicKey,
          current.tbs, current.signature);
      } catch (error) {
        signatureFailure = error;
        continue;
      }
      selected = candidate;
      break;
    }
    if (!selected) {
      if (signatureFailure) throw signatureFailure;
      if (caFailure) {
        throw new CertificateChainError('NOT_CA',
          `x509: issuer ${caFailure.subject} is not a CA`, { certificate: caFailure.der });
      }
      throw new CertificateChainError('UNTRUSTED',
        `x509: no trusted issuer found for ${current.subject}`, {
          certificate: current.der,
        });
    }
    if (selected.index >= 0) used.add(selected.index);
    current = selected.certificate;
    path.push(current);
  }

  const leaf = parsed[0];
  if (hostname) {
    const names = leaf.dnsNames.length > 0
      ? leaf.dnsNames
      : [commonName(leaf.subject)];
    if (!hostnameMatches(hostname, names)) {
      throw new CertificateChainError('HOSTNAME_MISMATCH',
        `x509: certificate does not match ${hostname}`, { certificate: leaf.der });
    }
  }

  let revocationChecked = false;
  if (options.checkRevocation) {
    const callback = typeof options.checkRevocation === 'function'
      ? options.checkRevocation : null;
    const crls = options.crl == null ? [] : (Array.isArray(options.crl) ? options.crl : [options.crl]);
    if (!callback && crls.length === 0) {
      throw new CertificateChainError('REVOCATION_UNAVAILABLE',
        'x509: checkRevocation requires a callback or a CRL');
    }
    for (let i = 0; i < path.length - 1; i++) {
      const certificate = path[i];
      const issuerCert = path[i + 1];
      if (callback) {
        const revoked = callback({
          certificate: certificate.der,
          parsedCertificate: certificate,
          serial: certificate.serial,
          issuer: certificate.issuer,
          now,
          index: i,
          chain: path.map((item) => item.der),
        });
        if (revoked) {
          throw new CertificateChainError('REVOKED',
            `x509: certificate ${certificate.serial} is revoked`, {
              certificate: certificate.der,
            });
        }
        revocationChecked = true;
        continue;
      }
      let found = false;
      for (const item of crls) {
        const crl = item && item.tbs ? item : parseCrl(item);
        if (crl.issuer !== issuerCert.subject) continue;
        found = true;
        verifyCrl(crl, issuerCert, { now });
        if (crl.revokedSerials.indexOf(certificate.serial) >= 0) {
          throw new CertificateChainError('REVOKED',
            `x509: certificate ${certificate.serial} is revoked`, {
              certificate: certificate.der,
            });
        }
      }
      if (!found) {
        throw new CertificateChainError('REVOCATION_UNAVAILABLE',
          `x509: no CRL found for ${certificate.issuer}`);
      }
      revocationChecked = true;
    }
  }

  return { verified: true, chain: path, leaf, anchor, hostname, now, revocationChecked };
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
function equalBytesLocal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** @param {string} subject @returns {string} */
function commonName(subject) {
  const text = String(subject || '');
  return text.startsWith('CN=') ? text.slice(3) : text;
}

/** @param {string} hostname @param {string[]} dnsNames @returns {boolean} */
export function hostnameMatches(hostname, dnsNames) {
  const target = String(hostname).toLowerCase();
  for (const name of dnsNames) {
    const pattern = String(name).toLowerCase();
    if (pattern === target) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (target.endsWith(suffix) && target.indexOf('.') === target.length - suffix.length) {
        return true;
      }
    }
  }
  return false;
}
