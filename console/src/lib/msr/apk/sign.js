/**
 * APK signing: key generation, self-signed X.509 certificates, and APK
 * Signature Scheme v2/v3 blocks.
 *
 * No Java, `apksigner`, `keytool` or `openssl` is involved. RSA PKCS#1 v1.5
 * and ECDSA P-256 signatures share the same content-digest construction
 * (1 MiB chunks, SHA-256) and the same APK Signing Block layout used by
 * Android's `apksig`.
 *
 * The verifier is deliberately independent of the signer: it reconstructs the
 * protected sections from the APK, checks each signer's signature over its
 * signed data, and compares the declared content digest. That makes
 * `msr apksigner verify` useful against APKs produced by other tools.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import {
  decodeEcPrivateKey, decodeEcPrivateKeyPkcs8, decodeEcPublicKey,
  decodeRsaPrivateKey, decodeRsaPrivateKeyPkcs8, decodeRsaPublicKeySpki,
  derBitString, derEncode, derInteger, derNull, derOctetString, derOid,
  derRead, derSequence, derSet, derChildren, encodeEcPrivateKeyPkcs8,
  encodeEcPublicKey, encodeEcdsaSignature, decodeEcdsaSignature,
  encodeRsaPrivateKeyPkcs8, encodeRsaPublicKey, encodeRsaPublicKeySpki,
  pemDecode, pemEncode,
} from '../stdlib/der.js';
import { ecGenerateKeyPair, ecdsaSign, ecdsaVerify } from '../stdlib/ec.js';
import { sha1, sha256 } from '../stdlib/hash.js';
import { randomBytes } from '../stdlib/random.js';
import {
  rsaGenerateKeyPair, rsaPkcs1Sign, rsaPkcs1Verify,
} from '../stdlib/rsa.js';
import {
  findApkSigningBlock, findEndOfCentralDirectory, ZipError,
} from '../stdlib/zip.js';

export class SignError extends Error {
  /** @param {string} message @param {{cause?: unknown}} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'SignError';
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

export const APK_SIGNATURE_V2_BLOCK_ID = 0x7109871a;
export const APK_SIGNATURE_V3_BLOCK_ID = 0xf05368c0;
export const APK_SIGNING_BLOCK_MAGIC = 'APK Sig Block 42';

export const SIGNATURE_ALGORITHM_RSA_PKCS1_SHA256 = 0x0103;
export const SIGNATURE_ALGORITHM_ECDSA_P256_SHA256 = 0x0201;
export const SIGNATURE_ALGORITHM_NAMES = Object.freeze({
  0x0103: 'RSASSA-PKCS1-v1_5-SHA256',
  0x0201: 'ECDSA-P256-SHA256',
});

export const CONTENT_DIGEST_CHUNKED_SHA256 = 1;
export const CONTENT_DIGEST_CHUNKED_SHA512 = 2;
export const CONTENT_DIGEST_VERITY_CHUNKED_SHA256 = 3;

const CHUNK_SIZE = 1024 * 1024;
const DEFAULT_MAX_SDK = 0x7fffffff;

/** @param {number} value @returns {Uint8Array} */
function u32(value) {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff,
    (value >>> 24) & 0xff);
}

/** @param {number} value @returns {Uint8Array} */
function u64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function lengthPrefixed(bytes) {
  return concatBytes(u32(bytes.length), bytes);
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {string} what
 * @returns {{value: Uint8Array, next: number}}
 */
function readLengthPrefixed(bytes, offset, what) {
  if (offset + 4 > bytes.length) throw new SignError(`truncated ${what} length`);
  const length = readU32(bytes, offset);
  if (offset + 4 + length > bytes.length) throw new SignError(`truncated ${what}`);
  return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

// ------------------------------------------------------------- key handling

/**
 * @typedef {Object} SigningKey
 * @property {'rsa'|'ec'} type
 * @property {object} [rsa] RSA CRT key object
 * @property {string} [curve] EC curve id
 * @property {Uint8Array} [privateKey] EC private scalar
 * @property {Uint8Array} publicKey SPKI DER
 * @property {number} signatureAlgorithm APK signature algorithm id
 * @property {Uint8Array} publicKeyBits raw public key bytes used for key ids
 */

/**
 * Generate a signing key pair.
 * @param {{type?: 'rsa'|'ec', bits?: number, curve?: string}} [options]
 * @returns {SigningKey}
 */
export function generateKeyPair(options = {}) {
  const type = options.type || 'rsa';
  if (type === 'rsa') {
    const bits = options.bits ?? 2048;
    const key = rsaGenerateKeyPair(bits);
    return {
      type: 'rsa',
      rsa: key,
      publicKey: encodeRsaPublicKeySpki(key),
      signatureAlgorithm: SIGNATURE_ALGORITHM_RSA_PKCS1_SHA256,
      publicKeyBits: toBytes(encodeRsaPublicKey(key)),
    };
  }
  if (type === 'ec' || type === 'ecdsa') {
    const curve = options.curve || 'p256';
    if (curve !== 'p256') throw new SignError('only ECDSA P-256 keys are supported');
    const pair = ecGenerateKeyPair(curve);
    return {
      type: 'ec',
      curve,
      privateKey: pair.privateKey,
      publicKey: encodeEcPublicKey(curve, pair.publicKey),
      signatureAlgorithm: SIGNATURE_ALGORITHM_ECDSA_P256_SHA256,
      publicKeyBits: pair.publicKey,
    };
  }
  throw new SignError(`unsupported key type "${type}"`);
}

/** @param {SigningKey} key @returns {string} */
export function encodePrivateKeyPem(key) {
  if (key.type === 'rsa') return pemEncode('PRIVATE KEY', encodeRsaPrivateKeyPkcs8(key.rsa));
  return pemEncode('PRIVATE KEY', encodeEcPrivateKeyPkcs8(key.curve, key.privateKey));
}

/** @param {Uint8Array} certificate @returns {string} */
export function encodeCertificatePem(certificate) {
  return pemEncode('CERTIFICATE', certificate);
}

/** @param {Uint8Array} text @returns {SigningKey} */
export function loadPrivateKey(input) {
  const bytes = typeof input === 'string' ? null : toBytes(input);
  let der = bytes;
  if (typeof input === 'string') {
    const decoded = pemDecode(input);
    if (decoded.label === 'RSA PRIVATE KEY') return keyFromRsa(decodeRsaPrivateKey(decoded.der));
    if (decoded.label === 'EC PRIVATE KEY') return keyFromSec1(decoded.der);
    if (decoded.label === 'PRIVATE KEY') der = decoded.der;
    else throw new SignError(`unsupported PEM block "${decoded.label}"`);
  }
  if (!der) throw new SignError('no private key supplied');
  return decodeAnyPrivateKey(der);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} input @returns {Uint8Array} */
function certificateBytes(input) {
  if (typeof input === 'string') {
    const pem = /-----BEGIN CERTIFICATE-----/.test(input) ? pemDecode(input) : null;
    return pem ? pem.der : toBytes(input);
  }
  return toBytes(input);
}

/** @param {Uint8Array} der @returns {SigningKey} */
function decodeAnyPrivateKey(der) {
  const outer = derRead(der);
  const parts = derChildren(outer.content);
  // PKCS#1 RSAPrivateKey: nine integers.
  if (outer.tag === 0x30 && parts.length >= 9 && parts.every((part) => part.tag === 0x02)) {
    return keyFromRsa(decodeRsaPrivateKey(der));
  }
  // PKCS#8 PrivateKeyInfo: version, AlgorithmIdentifier, OCTET STRING.
  if (outer.tag === 0x30 && parts.length >= 3 && parts[0].tag === 0x02 && parts[1].tag === 0x30) {
    const algorithm = derChildren(parts[1].content);
    const oid = oidString(algorithm[0].content);
    if (oid === '1.2.840.113549.1.1.1') {
      return keyFromRsa(decodeRsaPrivateKeyPkcs8(der));
    }
    if (oid === '1.2.840.10045.2.1') {
      const decoded = decodeEcPrivateKeyPkcs8(der);
      return keyFromEc(decoded.curve, decoded.privateKey);
    }
    throw new SignError(`unsupported private key algorithm ${oid}`);
  }
  // SEC1 ECPrivateKey: version, OCTET STRING, optional parameters.
  if (outer.tag === 0x30 && parts.length >= 2 && parts[0].tag === 0x02 &&
    parts[1].tag === 0x04) {
    return keyFromSec1(der);
  }
  throw new SignError('unrecognized private key encoding');
}

/** @param {Uint8Array} der @returns {SigningKey} */
function keyFromSec1(der) {
  const decoded = decodeEcPrivateKey(der, 'p256');
  return keyFromEc(decoded.curve, decoded.privateKey);
}

/** @param {object} key @returns {SigningKey} */
function keyFromRsa(key) {
  return {
    type: 'rsa', rsa: key,
    publicKey: encodeRsaPublicKeySpki(key),
    signatureAlgorithm: SIGNATURE_ALGORITHM_RSA_PKCS1_SHA256,
    publicKeyBits: toBytes(encodeRsaPublicKey(key)),
  };
}

/** @param {string} curve @param {Uint8Array} privateKey @returns {SigningKey} */
function keyFromEc(curve, privateKey) {
  if (curve !== 'p256') throw new SignError('only ECDSA P-256 keys are supported');
  const pair = ecGenerateKeyPair(curve, privateKey);
  return {
    type: 'ec', curve, privateKey: pair.privateKey,
    publicKey: encodeEcPublicKey(curve, pair.publicKey),
    signatureAlgorithm: SIGNATURE_ALGORITHM_ECDSA_P256_SHA256,
    publicKeyBits: pair.publicKey,
  };
}

/** @param {Uint8Array} content @returns {string} */
function oidString(content) {
  const bytes = toBytes(content);
  const arcs = [];
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = value * 128 + (bytes[i] & 0x7f);
    if ((bytes[i] & 0x80) === 0) {
      if (arcs.length === 0) {
        const first = value < 80 ? (value < 40 ? 0 : 1) : 2;
        arcs.push(first, value - first * 40);
      } else {
        arcs.push(value);
      }
      value = 0;
    }
  }
  return arcs.join('.');
}

// ------------------------------------------------------------- certificates

const OID_COMMON_NAME = '2.5.4.3';
const OID_ORGANIZATION = '2.5.4.10';
const OID_ORGANIZATIONAL_UNIT = '2.5.4.11';
const OID_COUNTRY = '2.5.4.6';
const OID_LOCALITY = '2.5.4.7';
const OID_STATE = '2.5.4.8';
const OID_EMAIL = '1.2.840.113549.1.9.1';
const OID_SHA256_RSA = '1.2.840.113549.1.1.11';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SUBJECT_KEY_ID = '2.5.29.14';

const NAME_OIDS = Object.freeze({
  CN: OID_COMMON_NAME,
  O: OID_ORGANIZATION,
  OU: OID_ORGANIZATIONAL_UNIT,
  C: OID_COUNTRY,
  L: OID_LOCALITY,
  ST: OID_STATE,
  E: OID_EMAIL,
  EMAILADDRESS: OID_EMAIL,
  'EMAIL ADDRESS': OID_EMAIL,
});

/** @param {string} text @returns {Uint8Array} */
function ascii(text) {
  return new TextEncoder().encode(String(text));
}

/** @param {string} text @param {number} base @param {number} end @returns {Uint8Array} */
function packedIso(text, base, end) {
  // Two-character codes occupy two bytes; three-character codes use the
  // packed form from ResTable_config/packLanguageOrRegion.
  if (text.length === 2) return Uint8Array.of(text.charCodeAt(0), text.charCodeAt(1));
  return Uint8Array.of(
    base + (text.charCodeAt(0) - base),
    base + (text.charCodeAt(1) - base) + ((text.charCodeAt(2) - base) << 5),
  );
}

/** @param {string} name @returns {Uint8Array} */
function encodeName(name) {
  const rdns = [];
  for (const raw of String(name).split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const equals = part.indexOf('=');
    if (equals <= 0) throw new SignError(`invalid distinguished-name component "${part}"`);
    const key = part.slice(0, equals).trim().toUpperCase();
    const value = part.slice(equals + 1).trim();
    const oid = NAME_OIDS[key];
    if (!oid) throw new SignError(`unsupported distinguished-name attribute "${key}"`);
    let encoded;
    if (key === 'C') encoded = derEncode(0x13, ascii(value));
    else if (key === 'E' || key === 'EMAILADDRESS' || key === 'EMAIL ADDRESS') {
      encoded = derEncode(0x16, ascii(value));
    } else {
      encoded = derEncode(0x0c, ascii(value));
    }
    rdns.push(derSet(derSequence(derOid(oid), encoded)));
  }
  return derSequence(...rdns);
}

/** @param {Date} date @returns {Uint8Array} */
function encodeTime(date) {
  const year = date.getUTCFullYear();
  const two = (value) => String(value).padStart(2, '0');
  const body = `${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}` +
    `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derEncode(0x17, ascii(`${two(year % 100)}${body}`));
  }
  return derEncode(0x18, ascii(`${year}${body}`));
}

/** @param {string} oid @param {Uint8Array} value @param {boolean} critical @returns {Uint8Array} */
function extension(oid, value, critical = false) {
  return critical
    ? derSequence(derOid(oid), derEncode(0x01, Uint8Array.of(0xff)), derOctetString(value))
    : derSequence(derOid(oid), derOctetString(value));
}

/**
 * Create a self-signed X.509 v3 certificate.
 *
 * @param {Object} options
 * @param {SigningKey} options.key
 * @param {string} [options.subject] e.g. `CN=App, O=Example, C=US`
 * @param {string} [options.issuer] defaults to `subject`
 * @param {number} [options.days] validity in days, default 10000
 * @param {number|bigint} [options.serial]
 * @param {Date} [options.notBefore]
 * @param {Date} [options.notAfter]
 * @param {Uint8Array|number[]} [options.publicKey]
 * @returns {Uint8Array} DER certificate
 */
export function createSelfSignedCertificate(options) {
  const key = options.key;
  if (!key || !key.publicKey) throw new SignError('certificate needs a signing key');
  const subjectName = options.subject || 'CN=Android Debug';
  const issuerName = options.issuer || subjectName;
  const publicKey = options.publicKey ? toBytes(options.publicKey) : key.publicKey;
  const now = new Date();
  const notBefore = options.notBefore || new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = options.notAfter ||
    new Date(now.getTime() + (options.days ?? 10000) * 24 * 60 * 60 * 1000);
  let serial = options.serial;
  if (serial === undefined) {
    const bytes = randomBytes(8);
    serial = 0n;
    for (const byte of bytes) serial = (serial << 8n) | BigInt(byte);
    serial &= 0x7fffffffffffffffn;
    if (serial === 0n) serial = 1n;
  } else {
    serial = typeof serial === 'bigint' ? serial : BigInt(serial);
  }

  const signatureOid = key.type === 'rsa' ? OID_SHA256_RSA : OID_ECDSA_SHA256;
  const algorithmIdentifier = key.type === 'rsa'
    ? derSequence(derOid(signatureOid), derNull())
    : derSequence(derOid(signatureOid));

  const subjectKeyId = sha1(key.publicKeyBits);
  const extensions = [
    extension(OID_BASIC_CONSTRAINTS, derSequence(derEncode(0x01, Uint8Array.of(0xff))), true),
    extension(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80), 7), true),
    extension(OID_SUBJECT_KEY_ID, derOctetString(subjectKeyId)),
  ];
  const tbs = derSequence(
    derEncode(0xa0, derInteger(2n)),
    derInteger(serial),
    algorithmIdentifier,
    encodeName(issuerName),
    derSequence(encodeTime(notBefore), encodeTime(notAfter)),
    encodeName(subjectName),
    publicKey,
    derEncode(0xa3, derSequence(...extensions)),
  );

  const digest = sha256(tbs);
  let signature;
  if (key.type === 'rsa') {
    signature = rsaPkcs1Sign(key.rsa, digest, { hash: 'sha256' });
  } else {
    signature = encodeEcdsaSignature(ecdsaSign(key.curve, key.privateKey, digest,
      { hash: 'sha256' }));
  }
  return derSequence(tbs, algorithmIdentifier, derBitString(signature));
}

/**
 * Parse enough of an X.509 certificate for signing/verification reporting.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} input
 * @returns {{der: Uint8Array, publicKeyInfo: Uint8Array, publicKeyType: 'rsa'|'ec',
 *   rsa?: object, curve?: string, ecPublicKey?: Uint8Array, serial: bigint,
 *   subject: string, issuer: string, signatureAlgorithm: string}}
 */
export function decodeCertificate(input) {
  const der = certificateBytes(input);
  const outer = derRead(der);
  if (outer.tag !== 0x30) throw new SignError('not an X.509 certificate');
  const parts = derChildren(outer.content);
  if (parts.length < 3) throw new SignError('truncated X.509 certificate');
  const tbs = parts[0].content;
  const tbsParts = derChildren(tbs);
  let index = 0;
  if (tbsParts[index].tag === 0xa0) index++;
  const serial = bigintFromInteger(tbsParts[index++].content);
  const signatureAlgorithm = oidString(derChildren(tbsParts[index++].content)[0].content);
  const issuer = decodeName(tbsParts[index++].content);
  index++; // validity
  const subject = decodeName(tbsParts[index++].content);
  // Re-wrap the SubjectPublicKeyInfo content so downstream decoders see the
  // complete SEQUENCE TLV rather than its body.
  const publicKeyInfo = derEncode(0x30, tbsParts[index].content);
  const algorithm = derChildren(tbsParts[index].content)[0];
  const oid = oidString(derChildren(algorithm.content)[0].content);
  if (oid === '1.2.840.113549.1.1.1') {
    const rsa = decodeRsaPublicKeySpki(publicKeyInfo);
    return {
      der, publicKeyInfo: toBytes(publicKeyInfo), publicKeyType: 'rsa',
      rsa, serial, subject, issuer, signatureAlgorithm,
    };
  }
  if (oid === '1.2.840.10045.2.1') {
    const decoded = decodeEcPublicKey(publicKeyInfo);
    return {
      der, publicKeyInfo: toBytes(publicKeyInfo), publicKeyType: 'ec',
      curve: decoded.curve, ecPublicKey: decoded.publicKey,
      serial, subject, issuer, signatureAlgorithm,
    };
  }
  throw new SignError(`unsupported certificate public-key algorithm ${oid}`);
}

/** @param {Uint8Array} content @returns {string} */
function decodeName(content) {
  const parts = [];
  for (const rdn of derChildren(content)) {
    for (const atv of derChildren(rdn.content)) {
      const [oidNode, valueNode] = derChildren(atv.content);
      const oid = oidString(oidNode.content);
      const key = Object.keys(NAME_OIDS).find((name) => NAME_OIDS[name] === oid) || oid;
      parts.push(`${key}=${new TextDecoder().decode(valueNode.content)}`);
    }
  }
  return parts.join(', ');
}

/** @param {Uint8Array} content @returns {bigint} */
function bigintFromInteger(content) {
  let value = 0n;
  for (const byte of content) value = (value << 8n) | BigInt(byte);
  return value;
}

// -------------------------------------------------------------- APK signing

/**
 * Chunked SHA-256 content digest used by v2/v3 signature algorithms 0x0103 and
 * 0x0201.
 *
 * The APK is described as three segments (contents before the signing block,
 * the central directory, and the EOCD). Each segment is chunked independently
 * into 1 MiB pieces, so a chunk never straddles a segment boundary. Empty
 * segments contribute no chunks.
 *
 * @param {...(Uint8Array|ArrayBuffer|ArrayBufferView)} segments
 * @returns {Uint8Array}
 */
export function chunkedSha256(...segments) {
  let chunkCount = 0;
  /** @type {Uint8Array[]} */
  const digests = [];
  for (const segment of segments) {
    const data = toBytes(segment);
    const count = Math.ceil(data.length / CHUNK_SIZE);
    chunkCount += count;
    for (let index = 0; index < count; index++) {
      const start = index * CHUNK_SIZE;
      const chunk = data.subarray(start, Math.min(data.length, start + CHUNK_SIZE));
      digests.push(sha256(concatBytes(Uint8Array.of(0xa5), u32(chunk.length), chunk)));
    }
  }
  return sha256(concatBytes(Uint8Array.of(0x5a), u32(chunkCount), ...digests));
}

/**
 * @param {SigningKey} key
 * @param {Uint8Array} digest
 * @returns {Uint8Array}
 */
function signDigest(key, digest) {
  if (key.type === 'rsa') return rsaPkcs1Sign(key.rsa, digest, { hash: 'sha256' });
  return encodeEcdsaSignature(ecdsaSign(key.curve, key.privateKey, digest, { hash: 'sha256' }));
}

/**
 * @param {object} publicKey decoded key
 * @param {number} algorithm
 * @param {Uint8Array} digest
 * @param {Uint8Array} signature
 * @returns {boolean}
 */
function verifyDigest(publicKey, algorithm, digest, signature) {
  if (algorithm === SIGNATURE_ALGORITHM_RSA_PKCS1_SHA256) {
    if (publicKey.publicKeyType !== 'rsa') return false;
    return rsaPkcs1Verify(publicKey.rsa, digest, signature, { hash: 'sha256' });
  }
  if (algorithm === SIGNATURE_ALGORITHM_ECDSA_P256_SHA256) {
    if (publicKey.publicKeyType !== 'ec') return false;
    let raw;
    try {
      raw = decodeEcdsaSignature(signature, 32);
    } catch {
      return false;
    }
    return ecdsaVerify(publicKey.curve, publicKey.ecPublicKey, digest, raw);
  }
  return false;
}

/**
 * @param {Uint8Array} value APK Signature Scheme block value
 * @param {boolean} v3
 * @returns {object[]} parsed signers
 */
function parseSignatureBlockValue(value, v3) {
  const sequence = readLengthPrefixed(toBytes(value), 0, 'signer sequence');
  const signers = [];
  let offset = 0;
  while (offset < sequence.value.length) {
    const signerRecord = readLengthPrefixed(sequence.value, offset, 'signer');
    offset = signerRecord.next;
    const signer = signerRecord.value;
    let cursor = 0;
    const signedDataRecord = readLengthPrefixed(signer, cursor, 'signed data');
    cursor = signedDataRecord.next;
    const signedData = signedDataRecord.value;
    let signed = 0;
    const digestsRecord = readLengthPrefixed(signedData, signed, 'digests');
    signed = digestsRecord.next;
    const certificatesRecord = readLengthPrefixed(signedData, signed, 'certificates');
    signed = certificatesRecord.next;
    let minSdk;
    let maxSdk;
    if (v3) {
      minSdk = readU32(signedData, signed);
      maxSdk = readU32(signedData, signed + 4);
      signed += 8;
    }
    const attributesRecord = readLengthPrefixed(signedData, signed, 'additional attributes');
    signed = attributesRecord.next;
    if (!v3) {
      // apksig appends one reserved empty length-prefixed element to v2 signed
      // data. Accept it (and require it to be empty), but do not require it:
      // older signers omitted it.
      if (signed < signedData.length) {
        const reserved = readLengthPrefixed(signedData, signed, 'reserved element');
        if (reserved.value.length !== 0) {
          throw new SignError('unexpected data after APK v2 additional attributes');
        }
        signed = reserved.next;
      }
    }
    if (signed !== signedData.length) throw new SignError('trailing bytes in APK signed data');

    let signerMinSdk;
    let signerMaxSdk;
    if (v3) {
      signerMinSdk = readU32(signer, cursor);
      signerMaxSdk = readU32(signer, cursor + 4);
      cursor += 8;
    }
    const signaturesRecord = readLengthPrefixed(signer, cursor, 'signatures');
    cursor = signaturesRecord.next;
    const publicKeyRecord = readLengthPrefixed(signer, cursor, 'public key');
    cursor = publicKeyRecord.next;
    if (cursor !== signer.length) throw new SignError('trailing bytes in APK signer');

    const digests = [];
    let d = 0;
    while (d < digestsRecord.value.length) {
      const record = readLengthPrefixed(digestsRecord.value, d, 'digest');
      d = record.next;
      // Pair = uint32 algorithm id, then length-prefixed digest bytes.
      if (record.value.length < 8) throw new SignError('truncated APK digest record');
      digests.push({
        algorithm: readU32(record.value, 0),
        digest: readLengthPrefixed(record.value, 4, 'digest bytes').value,
      });
    }
    const signatures = [];
    let s = 0;
    while (s < signaturesRecord.value.length) {
      const record = readLengthPrefixed(signaturesRecord.value, s, 'signature');
      s = record.next;
      // Pair = uint32 algorithm id, then length-prefixed signature bytes.
      if (record.value.length < 8) throw new SignError('truncated APK signature record');
      signatures.push({
        algorithm: readU32(record.value, 0),
        signature: readLengthPrefixed(record.value, 4, 'signature bytes').value,
      });
    }
    const certificates = [];
    let c = 0;
    while (c < certificatesRecord.value.length) {
      const record = readLengthPrefixed(certificatesRecord.value, c, 'certificate');
      c = record.next;
      certificates.push(record.value);
    }
    signers.push({
      signedData, digests, certificates, signatures, minSdk, maxSdk,
      signerMinSdk, signerMaxSdk, publicKey: publicKeyRecord.value,
    });
  }
  return signers;
}

/**
 * @param {SigningKey} key
 * @param {Uint8Array[]} certificates
 * @param {Uint8Array} contentDigest
 * @param {{v3: boolean, minSdk: number, maxSdk: number}} options
 * @returns {Uint8Array} signer record (length-prefixed)
 */
function buildSigner(key, certificates, contentDigest, options) {
  const algorithm = key.signatureAlgorithm;
  const digestRecord = concatBytes(u32(algorithm), lengthPrefixed(contentDigest));
  const digests = lengthPrefixed(lengthPrefixed(digestRecord));
  const certSequence = concatBytes(...certificates.map((certificate) => lengthPrefixed(certificate)));
  const certificatesField = lengthPrefixed(certSequence);
  let attributesContent = new Uint8Array(0);
  // When a v3 block is also being written, v2 carries the stripping-protection
  // attribute so an attacker cannot remove the v3 block while keeping v2 valid.
  if (!options.v3 && options.strippingProtection) {
    attributesContent = lengthPrefixed(concatBytes(
      u32(0xbeeff00d), u32(3),
    ));
  }
  const attributes = lengthPrefixed(attributesContent);

  const signedParts = [digests, certificatesField];
  if (options.v3) {
    signedParts.push(u32(options.minSdk), u32(options.maxSdk), attributes);
  } else {
    // v2 signed data ends with a reserved empty length-prefixed element.
    signedParts.push(attributes, lengthPrefixed(new Uint8Array(0)));
  }
  const signedData = concatBytes(...signedParts);
  const signature = signDigest(key, sha256(signedData));
  const signatureRecord = concatBytes(u32(algorithm), lengthPrefixed(signature));
  const signaturesField = lengthPrefixed(lengthPrefixed(signatureRecord));

  const signerParts = [lengthPrefixed(signedData)];
  if (options.v3) signerParts.push(u32(options.minSdk), u32(options.maxSdk));
  signerParts.push(signaturesField, lengthPrefixed(key.publicKey));
  return lengthPrefixed(concatBytes(...signerParts));
}

/**
 * Build an APK Signing Block.
 * @param {Uint8Array} contentDigest
 * @param {{key: SigningKey, certificates: Uint8Array[], v2?: boolean,
 *   v3?: boolean, minSdk?: number, maxSdk?: number}} options
 * @returns {Uint8Array}
 */
function buildApkSigningBlock(contentDigest, options) {
  const v2 = options.v2 !== false;
  const v3 = options.v3 !== false;
  if (!v2 && !v3) throw new SignError('at least one of v2 or v3 signing must be enabled');
  const minSdk = options.minSdk ?? 24;
  const maxSdk = options.maxSdk ?? DEFAULT_MAX_SDK;
  const certificates = options.certificates;
  /** @type {{id: number, value: Uint8Array}[]} */
  const pairs = [];
  if (v2) {
    const signer = buildSigner(options.key, certificates, contentDigest,
      { v3: false, minSdk, maxSdk, strippingProtection: v3 });
    pairs.push({ id: APK_SIGNATURE_V2_BLOCK_ID, value: lengthPrefixed(signer) });
  }
  if (v3) {
    const signer = buildSigner(options.key, certificates, contentDigest,
      { v3: true, minSdk, maxSdk, strippingProtection: false });
    pairs.push({ id: APK_SIGNATURE_V3_BLOCK_ID, value: lengthPrefixed(signer) });
  }
  const pairBytes = pairs.map((pair) => concatBytes(
    u64(4 + pair.value.length), u32(pair.id), pair.value));
  const pairsSequence = concatBytes(...pairBytes);
  const size = pairsSequence.length + 8 + 16;
  return concatBytes(u64(size), pairsSequence, u64(size),
    ascii(APK_SIGNING_BLOCK_MAGIC));
}

/**
 * Strip an existing APK Signing Block.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {Uint8Array}
 */
export function stripApkSigningBlock(input) {
  const data = toBytes(input);
  const block = findApkSigningBlock(data);
  if (!block) return Uint8Array.from(data);
  const eocd = findEndOfCentralDirectory(data);
  const before = data.subarray(0, block.offset);
  const central = data.subarray(eocd.cdOffset, eocd.offset);
  const eocdBytes = Uint8Array.from(data.subarray(eocd.offset));
  new DataView(eocdBytes.buffer, eocdBytes.byteOffset).setUint32(16, block.offset, true);
  return concatBytes(before, central, eocdBytes);
}

/**
 * Sign an APK (ZIP) with APK Signature Scheme v2 and/or v3.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} apk
 * @param {Object} options
 * @param {SigningKey} options.key
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string[]} options.certificates
 * @param {boolean} [options.v2]
 * @param {boolean} [options.v3]
 * @param {number} [options.minSdk]
 * @param {number} [options.maxSdk]
 * @returns {{apk: Uint8Array, digest: Uint8Array}}
 */
export function signApk(apk, options) {
  if (!options || !options.key) throw new SignError('signApk needs a key');
  const certificates = (options.certificates || []).map(certificateBytes);
  if (certificates.length === 0) throw new SignError('signApk needs at least one certificate');
  const data = stripApkSigningBlock(apk);
  const eocd = findEndOfCentralDirectory(data);
  const cdOffset = eocd.cdOffset;
  const central = data.subarray(cdOffset, eocd.offset);
  const eocdBytes = Uint8Array.from(data.subarray(eocd.offset));
  // Before insertion the EOCD already points at the central directory, which
  // is exactly the position the signing block will occupy, so the digest uses
  // the original EOCD bytes.
  const digest = chunkedSha256(data.subarray(0, cdOffset), central, eocdBytes);
  const block = buildApkSigningBlock(digest, {
    ...options, certificates,
  });
  const newCdOffset = cdOffset + block.length;
  new DataView(eocdBytes.buffer, eocdBytes.byteOffset).setUint32(16, newCdOffset, true);
  return {
    apk: concatBytes(data.subarray(0, cdOffset), block, central, eocdBytes),
    digest,
  };
}

/**
 * Verify APK Signature Scheme v2/v3 blocks.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {{valid: boolean, v2: object|null, v3: object|null, errors: string[],
 *   digest: Uint8Array, signingBlock: object|null}}
 */
export function verifyApk(input) {
  const data = toBytes(input);
  /** @type {string[]} */
  const errors = [];
  let block;
  try {
    block = findApkSigningBlock(data);
  } catch (error) {
    return { valid: false, v2: null, v3: null, errors: [error.message],
      digest: new Uint8Array(0), signingBlock: null };
  }
  if (!block) {
    return { valid: false, v2: null, v3: null,
      errors: ['APK is not signed with APK Signature Scheme v2 or v3'],
      digest: new Uint8Array(0), signingBlock: null };
  }
  const eocd = findEndOfCentralDirectory(data);
  const eocdBytes = Uint8Array.from(data.subarray(eocd.offset));
  new DataView(eocdBytes.buffer, eocdBytes.byteOffset).setUint32(16, block.offset, true);
  const digest = chunkedSha256(
    data.subarray(0, block.offset),
    data.subarray(eocd.cdOffset, eocd.offset),
    eocdBytes,
  );

  /** @type {object|null} */
  let v2 = null;
  /** @type {object|null} */
  let v3 = null;
  for (const pair of block.pairs) {
    if (pair.id !== APK_SIGNATURE_V2_BLOCK_ID && pair.id !== APK_SIGNATURE_V3_BLOCK_ID) continue;
    const isV3 = pair.id === APK_SIGNATURE_V3_BLOCK_ID;
    let signers;
    try {
      signers = parseSignatureBlockValue(pair.value, isV3);
    } catch (error) {
      errors.push(`${isV3 ? 'v3' : 'v2'}: ${error.message}`);
      continue;
    }
    const verified = [];
    for (const signer of signers) {
      const result = { verified: true, algorithms: [], certificates: [] };
      let certificateKey = null;
      if (signer.certificates.length > 0) {
        try {
          certificateKey = decodeCertificate(signer.certificates[0]);
          result.certificates = signer.certificates.map((certificate) => {
            try {
              const decoded = decodeCertificate(certificate);
              return {
                subject: decoded.subject,
                issuer: decoded.issuer,
                serial: `0x${decoded.serial.toString(16)}`,
                publicKeyType: decoded.publicKeyType,
              };
            } catch (error) {
              return { error: error.message };
            }
          });
          const signerKey = decodeCertificatePublicKey(signer.publicKey);
          if (!bytesEqual(signerKey.der, certificateKey.publicKeyInfo)) {
            errors.push(`${isV3 ? 'v3' : 'v2'}: signer public key does not match its certificate`);
            result.verified = false;
          }
        } catch (error) {
          errors.push(`${isV3 ? 'v3' : 'v2'}: ${error.message}`);
          result.verified = false;
        }
      } else {
        errors.push(`${isV3 ? 'v3' : 'v2'}: signer has no certificates`);
        result.verified = false;
      }

      if (signer.digests.length === 0) {
        errors.push(`${isV3 ? 'v3' : 'v2'}: signer has no digests`);
        result.verified = false;
      }
      if (signer.signatures.length === 0) {
        errors.push(`${isV3 ? 'v3' : 'v2'}: signer has no signatures`);
        result.verified = false;
      }

      let publicInfo = null;
      try {
        publicInfo = decodeCertificatePublicKey(signer.publicKey);
      } catch (error) {
        errors.push(`${isV3 ? 'v3' : 'v2'}: ${error.message}`);
        result.verified = false;
      }

      if (publicInfo) {
        for (const signature of signer.signatures) {
          const name = SIGNATURE_ALGORITHM_NAMES[signature.algorithm] ||
            `0x${signature.algorithm.toString(16)}`;
          result.algorithms.push(name);
          if (!verifyDigest(publicInfo, signature.algorithm, sha256(signer.signedData),
            signature.signature)) {
            errors.push(`${isV3 ? 'v3' : 'v2'}: ${name} signature does not verify`);
            result.verified = false;
          }
          const digestRecord = signer.digests.find((entry) => entry.algorithm === signature.algorithm);
          if (!digestRecord) {
            errors.push(`${isV3 ? 'v3' : 'v2'}: no content digest for ${name}`);
            result.verified = false;
          } else if (!bytesEqual(digestRecord.digest, digest)) {
            errors.push(`${isV3 ? 'v3' : 'v2'}: content digest for ${name} does not match`);
            result.verified = false;
          }
        }
      }
      if (isV3) {
        if (signer.minSdk !== signer.signerMinSdk || signer.maxSdk !== signer.signerMaxSdk) {
          errors.push(`${isV3 ? 'v3' : 'v2'}: signer SDK range does not match signed data`);
          result.verified = false;
        }
        result.minSdk = signer.minSdk;
        result.maxSdk = signer.maxSdk;
      }
      verified.push(result);
    }
    const summary = { signers: verified, verified: verified.length > 0 && verified.every((s) => s.verified) };
    if (isV3) v3 = summary;
    else v2 = summary;
    if (!summary.verified) errors.push(`${isV3 ? 'v3' : 'v2'}: one or more signers failed verification`);
  }
  if (!v2 && !v3) errors.push('APK Signing Block contains no v2 or v3 signature');
  return {
    valid: errors.length === 0,
    v2, v3, errors, digest, signingBlock: block,
  };
}

/**
 * Decode a bare SubjectPublicKeyInfo for verification.
 * @param {Uint8Array} spki
 * @returns {object}
 */
function decodeCertificatePublicKey(spki) {
  const sequence = derRead(spki);
  const parts = derChildren(sequence.content);
  if (sequence.tag !== 0x30 || parts.length < 2) throw new SignError('invalid signer public key');
  const algorithm = derChildren(parts[0].content);
  const oid = oidString(algorithm[0].content);
  if (oid === '1.2.840.113549.1.1.1') {
    return { der: toBytes(spki), publicKeyType: 'rsa', rsa: decodeRsaPublicKeySpki(spki) };
  }
  if (oid === '1.2.840.10045.2.1') {
    const decoded = decodeEcPublicKey(spki);
    return {
      der: toBytes(spki), publicKeyType: 'ec',
      curve: decoded.curve, ecPublicKey: decoded.publicKey,
    };
  }
  throw new SignError(`unsupported public-key algorithm ${oid}`);
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export { ZipError };
