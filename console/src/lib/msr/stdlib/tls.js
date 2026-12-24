/**
 * Owned TLS 1.3 stack over the portable `socket.js` contract.
 *
 * Scope: TLS 1.3, X25519 key exchange, `TLS_AES_128_GCM_SHA256`, the standard
 * HKDF-SHA256 key schedule, encrypted handshake records, CertificateVerify
 * (Ed25519 or ECDSA P-256), Finished, close_notify and application data.
 * Certificate chains are parsed far enough to obtain the leaf public key and
 * the issuer chain; path validation, revocation and expiry checks live in
 * `x509.js#verifyCertificateChain`. No session resumption, PSK, 0-RTT,
 * HelloRetryRequest, client certificates or KeyUpdate.
 *
 * Verification is explicit: pass `ca` certificate DER values to pin a leaf or
 * to supply trust anchors (add `now`/`clock` for full path validation), supply
 * a `verify(certificate, info)` callback, or set `rejectUnauthorized: false`.
 * A CertificateVerify signature is always checked when a certificate is
 * present; hostname is checked by both pinning and chain verification.
 *
 * ```js
 * const client = await connectTls({ socket, servername: 'example.test', ca: [certDer] });
 * const server = await acceptTls({ socket: accepted, credentials: { certificate, privateKey } });
 * ```
 */

import { aesGcmDecrypt, aesGcmEncrypt } from './aes.js';
import {
  bytesToHex, concatBytes, toBytes, utf8Decode, utf8Encode,
} from './bytes.js';
import { hkdfExpand, hkdfExtract } from './crypto.js';
import { hmac } from './hmac.js';
import { hash } from './hash.js';
import { randomBytes } from './random.js';
import { Socket } from './socket.js';
import {
  CertificateChainError, decodeEcdsaSignature, encodeEcdsaSignature,
  hostnameMatches, parseCertificate, verifyCertificateChain,
} from './x509.js';
import { ecdsaSign, ecdsaVerify } from './ec.js';
import {
  ed25519Sign, ed25519Verify, x25519, x25519GenerateKeyPair,
} from './curve25519.js';

const EMPTY = new Uint8Array(0);
const ZERO32 = new Uint8Array(32);

const RECORD_CHANGE_CIPHER_SPEC = 20;
const RECORD_ALERT = 21;
const RECORD_HANDSHAKE = 22;
const RECORD_APPLICATION_DATA = 23;

const HANDSHAKE_CLIENT_HELLO = 1;
const HANDSHAKE_SERVER_HELLO = 2;
const HANDSHAKE_NEW_SESSION_TICKET = 4;
const HANDSHAKE_ENCRYPTED_EXTENSIONS = 8;
const HANDSHAKE_CERTIFICATE = 11;
const HANDSHAKE_CERTIFICATE_VERIFY = 15;
const HANDSHAKE_FINISHED = 20;
const HANDSHAKE_KEY_UPDATE = 24;

const EXT_SERVER_NAME = 0x0000;
const EXT_SUPPORTED_GROUPS = 0x000a;
const EXT_SIGNATURE_ALGORITHMS = 0x000d;
const EXT_ALPN = 0x0010;
const EXT_SUPPORTED_VERSIONS = 0x002b;
const EXT_KEY_SHARE = 0x0033;

const GROUP_X25519 = 0x001d;
const TLS13_AES_128_GCM_SHA256 = 0x1301;
const LEGACY_VERSION = 0x0303;
const MAX_PLAINTEXT = 16384;

const SIG_ECDSA_P256_SHA256 = 0x0403;
const SIG_ED25519 = 0x0807;

/** A handshake, record or verification failure. */
export class TlsError extends Error {
  /** @param {string} message @param {{code?:string, cause?:Error}} [options] */
  constructor(message, options = {}) {
    super(message);
    this.name = 'TlsError';
    this.code = options.code || 'ERR_TLS';
    if (options.cause) this.cause = options.cause;
  }
}

// --------------------------------------------------------------- byte helpers

/** @param {number} value @returns {Uint8Array} */
function u8(value) {
  return Uint8Array.of(value & 0xff);
}

/** @param {number} value @returns {Uint8Array} */
function u16(value) {
  return Uint8Array.of((value >> 8) & 0xff, value & 0xff);
}

/** @param {number} value @returns {Uint8Array} */
function u24(value) {
  return Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function vector8(bytes) {
  return concatBytes(u8(bytes.length), bytes);
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function vector16(bytes) {
  return concatBytes(u16(bytes.length), bytes);
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function vector24(bytes) {
  return concatBytes(u24(bytes.length), bytes);
}

class Reader {
  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    this._buf = bytes;
    this.pos = 0;
  }

  remaining() {
    return this._buf.length - this.pos;
  }

  need(count) {
    if (this.pos + count > this._buf.length) {
      throw new TlsError('Truncated TLS message', { code: 'ERR_TLS_DECODE' });
    }
  }

  u8() {
    this.need(1);
    return this._buf[this.pos++];
  }

  u16() {
    this.need(2);
    const value = (this._buf[this.pos] << 8) | this._buf[this.pos + 1];
    this.pos += 2;
    return value;
  }

  u24() {
    this.need(3);
    const value = (this._buf[this.pos] << 16) |
      (this._buf[this.pos + 1] << 8) | this._buf[this.pos + 2];
    this.pos += 3;
    return value;
  }

  bytes(count) {
    this.need(count);
    const out = this._buf.subarray(this.pos, this.pos + count);
    this.pos += count;
    return out;
  }

  rest() {
    return this._buf.subarray(this.pos);
  }
}

// --------------------------------------------------------------- key schedule

/** @param {Uint8Array} secret @param {string} label @param {Uint8Array} context
 *  @param {number} length @returns {Uint8Array} */
function expandLabel(secret, label, context, length) {
  const full = utf8Encode(`tls13 ${label}`);
  const info = concatBytes(
    u16(length),
    u8(full.length),
    full,
    u8(context.length),
    context,
  );
  return hkdfExpand('sha256', secret, info, length);
}

/** @param {Uint8Array} secret @param {string} label @param {Uint8Array} transcript
 *  @returns {Uint8Array} */
function deriveSecret(secret, label, transcript) {
  return expandLabel(secret, label, hash('sha256', transcript), 32);
}

/** @param {Uint8Array} secret @returns {{key:Uint8Array, iv:Uint8Array, seq:bigint}} */
function trafficKey(secret) {
  return {
    key: expandLabel(secret, 'key', EMPTY, 16),
    iv: expandLabel(secret, 'iv', EMPTY, 12),
    seq: 0n,
  };
}

/** @param {Uint8Array} iv @param {bigint} seq @returns {Uint8Array} */
function nonceFor(iv, seq) {
  const nonce = Uint8Array.from(iv);
  let value = seq;
  for (let i = 0; i < 8; i++) {
    nonce[nonce.length - 1 - i] ^= Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}

// ----------------------------------------------------------- message building

/** @param {number} type @param {Uint8Array} body @returns {Uint8Array} */
function handshakeMessage(type, body) {
  return concatBytes(u8(type), u24(body.length), body);
}

/** @param {number} type @param {Uint8Array} data @returns {Uint8Array} */
function extension(type, data) {
  return concatBytes(u16(type), vector16(data));
}

/** @param {Array<Uint8Array>} extensions @returns {Uint8Array} */
function extensionBlock(extensions) {
  return vector16(concatBytes(...extensions));
}

/** @param {Uint8Array} bytes @returns {Map<number, Uint8Array>} */
function parseExtensionBlock(bytes) {
  const reader = new Reader(bytes);
  const length = reader.u16();
  const end = reader.pos + length;
  if (end > bytes.length) throw new TlsError('Truncated extension block', { code: 'ERR_TLS_DECODE' });
  const extensions = new Map();
  while (reader.pos < end) {
    const type = reader.u16();
    const size = reader.u16();
    extensions.set(type, reader.bytes(size));
  }
  return extensions;
}

/** @param {Uint8Array} serverName @returns {Uint8Array} */
function serverNameExtension(serverName) {
  const entry = concatBytes(u8(0), vector16(utf8Encode(serverName)));
  return extension(EXT_SERVER_NAME, vector16(entry));
}

/** @param {string[]} protocols @returns {Uint8Array} */
function alpnExtension(protocols) {
  const list = concatBytes(...protocols.map((protocol) => vector8(utf8Encode(protocol))));
  return extension(EXT_ALPN, vector16(list));
}

/** @param {string[]} protocols @returns {Uint8Array} */
function parseAlpn(bytes) {
  const reader = new Reader(bytes);
  const length = reader.u16();
  const end = reader.pos + length;
  const protocols = [];
  while (reader.pos < end) {
    protocols.push(utf8Decode(reader.bytes(reader.u8())));
  }
  return protocols;
}

/** @param {number[]} schemes @returns {Uint8Array} */
function signatureAlgorithmsExtension(schemes) {
  return extension(EXT_SIGNATURE_ALGORITHMS,
    vector16(concatBytes(...schemes.map((scheme) => u16(scheme)))));
}

/** @param {Uint8Array} bytes @returns {number[]} */
function parseSignatureAlgorithms(bytes) {
  const reader = new Reader(bytes);
  const length = reader.u16();
  const end = reader.pos + length;
  const schemes = [];
  while (reader.pos < end) schemes.push(reader.u16());
  return schemes;
}

/** @param {Uint8Array} publicKey @returns {Uint8Array} */
function keyShareEntry(publicKey) {
  return concatBytes(u16(GROUP_X25519), vector16(publicKey));
}

/** ClientHello carries a list of key shares. @param {Uint8Array} publicKey */
function keyShareExtension(publicKey) {
  return extension(EXT_KEY_SHARE, vector16(keyShareEntry(publicKey)));
}

/** ServerHello carries exactly one KeyShareEntry. @param {Uint8Array} publicKey */
function keyShareEntryExtension(publicKey) {
  return extension(EXT_KEY_SHARE, keyShareEntry(publicKey));
}

/**
 * Parse the ClientHello key_share list.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
function parseKeyShare(bytes) {
  const reader = new Reader(bytes);
  const listLength = reader.u16();
  const end = reader.pos + listLength;
  while (reader.pos < end) {
    const group = reader.u16();
    const key = reader.bytes(reader.u16());
    if (group === GROUP_X25519) {
      if (key.length !== 32) throw new TlsError('Invalid X25519 key share', { code: 'ERR_TLS_DECODE' });
      return key;
    }
  }
  throw new TlsError('No supported key share', { code: 'ERR_TLS_GROUP' });
}

/**
 * Parse the single ServerHello key share.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
function parseServerKeyShare(bytes) {
  const reader = new Reader(bytes);
  const group = reader.u16();
  const key = reader.bytes(reader.u16());
  if (group !== GROUP_X25519) throw new TlsError('No supported key share', { code: 'ERR_TLS_GROUP' });
  if (key.length !== 32) throw new TlsError('Invalid X25519 key share', { code: 'ERR_TLS_DECODE' });
  return key;
}

// --------------------------------------------------------------- certificate

/** @param {Uint8Array} certificate @returns {object} */
function parseCertificatePublicKey(certificate) {
  const parsed = parseCertificate(certificate);
  if (parsed.algorithm !== 'ed25519' && parsed.algorithm !== 'p256') {
    throw new TlsError(`Unsupported certificate key: ${parsed.algorithm}`, {
      code: 'ERR_TLS_CERTIFICATE',
    });
  }
  return parsed;
}

/** @param {string} text @returns {string} */
function commonNameFromSubject(subject) {
  if (!subject) return '';
  const text = String(subject);
  return text.startsWith('CN=') ? text.slice(3) : text;
}

/** @param {object} options @returns {any} injected time value, if any */
function injectedClock(options) {
  return options.now !== undefined ? options.now : options.clock;
}

/** @param {any} item @returns {boolean} */
function isCertificateInput(item) {
  if (item && item.der) return true;
  try {
    parseCertificate(toBytes(item));
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify a certificate chain's leaf proof, pin it, or validate its path.
 * @param {object} certificate parsed leaf
 * @param {object} options
 * @param {object[]} [chain] leaf-first parsed chain from the Certificate message
 * @returns {boolean} true when the certificate was actually authenticated
 */
function verifyCertificate(certificate, options, chain = [certificate]) {
  const info = {
    certificate: certificate.der,
    subject: certificate.subject,
    issuer: certificate.issuer,
    dnsNames: certificate.dnsNames,
    servername: options.servername || '',
  };
  if (typeof options.verify === 'function') {
    const result = options.verify(certificate.der, info);
    if (result === false) {
      throw new TlsError('Certificate rejected by verify callback', {
        code: 'ERR_TLS_CERT_REJECTED',
      });
    }
    if (result && typeof result.then === 'function') {
      throw new TlsError('Async verify callbacks are not supported', {
        code: 'ERR_TLS_VERIFY_ASYNC',
      });
    }
    return true;
  }
  const pinned = options.ca != null;
  if (pinned) {
    const pins = Array.isArray(options.ca) ? options.ca : [options.ca];
    const spki = bytesToHex(certificate.spki);
    let matched = false;
    for (const item of pins) {
      if (typeof item === 'string') {
        if (item.replace(/\s+/g, '') === spki) matched = true;
      } else if (item && item.spki) {
        if (bytesToHex(toBytes(item.spki)) === spki) matched = true;
      } else {
        const parsed = parseCertificate(toBytes(item));
        if (bytesToHex(parsed.spki) === spki) matched = true;
      }
    }
    if (!matched) {
      // A leaf pin is a different contract from a trust anchor: with no
      // injected time we preserve the historical pinning failure exactly.
      const hasClock = options.now !== undefined || typeof options.clock === 'function';
      const anchors = pins.filter(isCertificateInput);
      if (hasClock && options.rejectUnauthorized !== false && anchors.length > 0) {
        try {
          verifyCertificateChain(chain, {
            trustAnchors: anchors,
            now: injectedClock(options),
            hostname: options.servername || options.hostname || '',
            maxPathLength: options.maxPathLength,
            checkRevocation: options.checkRevocation,
            crl: options.crl,
            checkValidity: options.checkValidity,
          });
          return true;
        } catch (error) {
          const isLegacyMiss = error instanceof CertificateChainError && chain.length === 1
            && (error.reason === 'UNTRUSTED' || error.reason === 'NO_ISSUER');
          if (!isLegacyMiss) throw error;
        }
      }
      throw new TlsError('Certificate is not in the trusted set', {
        code: 'ERR_TLS_CERT_UNTRUSTED',
      });
    }
  }
  if (options.rejectUnauthorized !== false) {
    if (!pinned) {
      throw new TlsError(
        'TLS verification requires options.ca or a verify callback; ' +
        'set rejectUnauthorized: false to opt out',
        { code: 'ERR_TLS_VERIFY_REQUIRED' },
      );
    }
    const hostname = options.servername || '';
    if (hostname) {
      const names = certificate.dnsNames.length > 0
        ? certificate.dnsNames
        : [commonNameFromSubject(certificate.subject)];
      if (!hostnameMatches(hostname, names)) {
        throw new TlsError(`Certificate does not match ${hostname}`, {
          code: 'ERR_TLS_CERT_ALTNAME',
        });
      }
    }
    return true;
  }
  return pinned;
}

/** @param {object} credentials @returns {object} */
function normalizeCredentials(credentials) {
  if (!credentials) throw new TypeError('acceptTls requires credentials');
  const certificate = credentials.certificate || credentials.cert;
  const privateKey = credentials.privateKey || credentials.key;
  if (!certificate || !privateKey) {
    throw new TypeError('credentials require { certificate, privateKey }');
  }
  const certBytes = toBytes(certificate);
  const keyBytes = toBytes(privateKey);
  const parsed = parseCertificatePublicKey(certBytes);
  const extra = credentials.chain || credentials.certificateChain || credentials.ca;
  const chain = [];
  if (extra != null) {
    for (const item of (Array.isArray(extra) ? extra : [extra])) {
      const bytes = toBytes(item && item.der ? item.der : item);
      if (!equalBytes(bytes, certBytes)) chain.push(bytes);
    }
  }
  return {
    certificate: certBytes, privateKey: keyBytes, algorithm: parsed.algorithm, parsed, chain,
  };
}

/** @param {object} certificate @param {Uint8Array} content @param {Uint8Array} signature
 *  @returns {boolean} */
function verifySignature(certificate, content, signature) {
  const digest = hash('sha256', content);
  if (certificate.algorithm === 'ed25519') {
    return ed25519Verify(certificate.publicKey, content, signature);
  }
  return ecdsaVerify('p256', certificate.publicKey, digest, decodeEcdsaSignature(signature));
}

/** @param {string} algorithm @param {Uint8Array} privateKey @param {Uint8Array} content
 *  @returns {Uint8Array} */
function signContent(algorithm, privateKey, content) {
  if (algorithm === 'ed25519') return ed25519Sign(privateKey, content);
  return encodeEcdsaSignature(ecdsaSign('p256', privateKey, hash('sha256', content)));
}

/** @param {string} algorithm @returns {number} */
function signatureScheme(algorithm) {
  return algorithm === 'ed25519' ? SIG_ED25519 : SIG_ECDSA_P256_SHA256;
}

/** @param {string} algorithm @returns {number} */
function algorithmForScheme(scheme) {
  if (scheme === SIG_ED25519) return 'ed25519';
  if (scheme === SIG_ECDSA_P256_SHA256) return 'p256';
  throw new TlsError(`Unsupported signature scheme: ${scheme}`, { code: 'ERR_TLS_SIGNATURE' });
}

/** @param {string} context @param {Uint8Array} transcriptHash @returns {Uint8Array} */
function certificateVerifyContent(context, transcriptHash) {
  return concatBytes(new Uint8Array(64).fill(0x20), utf8Encode(context), u8(0), transcriptHash);
}

/** @param {string} label @param {Uint8Array} transcriptHash @param {Uint8Array} baseKey
 *  @returns {Uint8Array} */
function finishedVerifyData(label, transcriptHash, baseKey) {
  const finishedKey = expandLabel(baseKey, 'finished', EMPTY, 32);
  return hmac('sha256', finishedKey, transcriptHash);
}

/** @param {string} label @returns {string} */
function verifyContext(label) {
  return `TLS 1.3, ${label} CertificateVerify`;
}

// ----------------------------------------------------------------- handshakes

/**
 * One TLS 1.3 connection over an underlying `Socket`.
 *
 * The handshake starts in `startClient()` or `startServer()`. The returned
 * socket is the same object, ready for `write`/`data`/`end` use.
 */
export class TlsConnection extends Socket {
  /**
   * @param {object} underlying `socket.js` Socket
   * @param {object} [options]
   */
  constructor(underlying, options = {}) {
    const state = {};
    super({
      write(bytes) {
        state.tls._sendApplication(bytes);
      },
      end() {
        state.tls._shutdown();
      },
      close() {
        state.tls._destroyTransport();
      },
      remoteAddress: underlying.remoteAddress,
      remotePort: underlying.remotePort,
      localAddress: underlying.localAddress,
      localPort: underlying.localPort,
      encrypted: true,
    });
    state.tls = this;
    if (!underlying || typeof underlying.write !== 'function') {
      throw new TypeError('TlsConnection requires a socket with write(bytes)');
    }
    this.transport = underlying;
    this.options = options;
    this.encrypted = true;
    this.authorized = false;
    this.alpnProtocol = false;
    this.servername = options.servername || '';
    this.peerCertificate = null;
    this.peerCertificateChain = null;
    this.protocol = 'TLSv1.3';
    this._ready = false;
    this._role = null;
    this._phase = 'idle';
    this._transcript = EMPTY;
    this._recordBuffer = EMPTY;
    this._handshakeBuffer = EMPTY;
    this._readCipher = null;
    this._writeCipher = null;
    this._readKey = ZERO32;
    this._writeKey = ZERO32;
    this._clientHandshakeSecret = null;
    this._serverHandshakeSecret = null;
    this._masterSecret = null;
    this._clientAppSecret = null;
    this._serverAppSecret = null;
    this._clientHello = null;
    this._serverHello = null;
    this._localKey = null;
    this._peerCertificate = null;
    this._resolved = false;
    this._readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    this._readyPromise.catch(() => {});

    underlying.on('data', (chunk) => this._onTransportData(chunk));
    underlying.on('end', () => this.feedEnd());
    underlying.on('error', (error) => this._fatal(error));
    underlying.on('close', () => {
      if (!this.destroyed) {
        this.feedEnd();
        this.destroy();
      }
    });
  }

  /** @returns {Promise<TlsConnection>} */
  startClient() {
    this._role = 'client';
    try {
      this._startClient();
    } catch (error) {
      this._fatal(error);
    }
    return this._readyPromise;
  }

  /** @returns {Promise<TlsConnection>} */
  startServer() {
    this._role = 'server';
    try {
      this._startServer();
    } catch (error) {
      this._fatal(error);
    }
    return this._readyPromise;
  }

  /** @returns {object|null} */
  getPeerCertificate() {
    return this._peerCertificate;
  }

  _startClient() {
    const options = this.options;
    const keyPair = x25519GenerateKeyPairLocal();
    this._localKey = keyPair;
    const sessionId = randomBytes(32);
    const extensions = [];
    if (options.servername) extensions.push(serverNameExtension(options.servername));
    extensions.push(extension(EXT_SUPPORTED_GROUPS, vector16(u16(GROUP_X25519))));
    extensions.push(signatureAlgorithmsExtension([SIG_ED25519, SIG_ECDSA_P256_SHA256]));
    extensions.push(extension(EXT_SUPPORTED_VERSIONS, vector8(u16(0x0304))));
    extensions.push(keyShareExtension(keyPair.publicKey));
    if (Array.isArray(options.alpnProtocols) && options.alpnProtocols.length > 0) {
      extensions.push(alpnExtension(options.alpnProtocols.map(String)));
    }
    const body = concatBytes(
      u16(LEGACY_VERSION),
      randomBytes(32),
      vector8(sessionId),
      vector16(u16(TLS13_AES_128_GCM_SHA256)),
      vector8(u8(0)),
      extensionBlock(extensions),
    );
    const message = handshakeMessage(HANDSHAKE_CLIENT_HELLO, body);
    this._clientHello = message;
    this._transcript = message;
    this._phase = 'wait_server_hello';
    this._writeRecord(RECORD_HANDSHAKE, message);
  }

  _startServer() {
    this._phase = 'wait_client_hello';
  }

  _onClientHello(body) {
    this._transcript = this._lastHandshakeMessage;
    const reader = new Reader(body);
    const legacyVersion = reader.u16();
    if (legacyVersion !== LEGACY_VERSION) {
      throw new TlsError('Unsupported ClientHello version', { code: 'ERR_TLS_VERSION' });
    }
    const random = Uint8Array.from(reader.bytes(32));
    const sessionId = Uint8Array.from(reader.bytes(reader.u8()));
    const cipherBytes = reader.bytes(reader.u16());
    let hasCipher = false;
    for (let i = 0; i + 1 < cipherBytes.length; i += 2) {
      if (((cipherBytes[i] << 8) | cipherBytes[i + 1]) === TLS13_AES_128_GCM_SHA256) {
        hasCipher = true;
      }
    }
    if (!hasCipher) throw new TlsError('No supported cipher suite', { code: 'ERR_TLS_CIPHER' });
    const compression = reader.bytes(reader.u8());
    if (!compression.includes(0)) throw new TlsError('Null compression is required', { code: 'ERR_TLS_COMPRESSION' });
    const extensions = parseExtensionBlock(reader.rest());
    const supportedVersions = extensions.get(EXT_SUPPORTED_VERSIONS);
    if (!supportedVersions) throw new TlsError('TLS 1.3 is required', { code: 'ERR_TLS_VERSION' });
    const versions = new Reader(supportedVersions);
    const versionLength = versions.u8();
    let hasTls13 = false;
    for (let i = 0; i < versionLength; i += 2) {
      if (versions.u16() === 0x0304) hasTls13 = true;
    }
    if (!hasTls13) throw new TlsError('TLS 1.3 is required', { code: 'ERR_TLS_VERSION' });
    const keyShare = extensions.get(EXT_KEY_SHARE);
    if (!keyShare) throw new TlsError('Missing key share', { code: 'ERR_TLS_KEY_SHARE' });
    const peerKey = parseKeyShare(keyShare);
    const sigAlgs = extensions.get(EXT_SIGNATURE_ALGORITHMS);
    if (!sigAlgs) throw new TlsError('Missing signature_algorithms', { code: 'ERR_TLS_SIGNATURE' });
    const schemes = parseSignatureAlgorithms(sigAlgs);
    const credentials = normalizeCredentials(this.options.credentials);
    const scheme = signatureScheme(credentials.algorithm);
    if (!schemes.includes(scheme)) {
      throw new TlsError('Client does not offer the certificate signature algorithm', {
        code: 'ERR_TLS_SIGNATURE',
      });
    }
    let alpn = '';
    const alpnData = extensions.get(EXT_ALPN);
    if (alpnData && Array.isArray(this.options.alpnProtocols)) {
      const offered = parseAlpn(alpnData);
      for (const protocol of this.options.alpnProtocols.map(String)) {
        if (offered.includes(protocol)) {
          alpn = protocol;
          break;
        }
      }
    }
    this._peerCertificate = null;
    this.alpnProtocol = alpn || false;
    const serverKey = x25519GenerateKeyPairLocal();
    this._localKey = serverKey;
    const shared = x25519Local(serverKey.privateKey, peerKey);
    const serverRandom = randomBytes(32);

    const serverExtensions = [
      extension(EXT_SUPPORTED_VERSIONS, u16(0x0304)),
      keyShareEntryExtension(serverKey.publicKey),
    ];
    const serverHelloBody = concatBytes(
      u16(LEGACY_VERSION),
      serverRandom,
      vector8(sessionId),
      u16(TLS13_AES_128_GCM_SHA256),
      u8(0),
      extensionBlock(serverExtensions),
    );
    const serverHello = handshakeMessage(HANDSHAKE_SERVER_HELLO, serverHelloBody);
    this._serverHello = serverHello;
    this._transcript = concatBytes(this._transcript, serverHello);
    this._deriveHandshake(shared, this._transcript);
    this._writeRecord(RECORD_HANDSHAKE, serverHello);
    this._writeRecord(RECORD_CHANGE_CIPHER_SPEC, u8(1));
    this._readCipher = trafficKey(this._clientHandshakeSecret);
    this._writeCipher = trafficKey(this._serverHandshakeSecret);

    const encryptedExtensions = handshakeMessage(HANDSHAKE_ENCRYPTED_EXTENSIONS,
      extensionBlock(alpn ? [alpnExtension([alpn])] : []));
    this._appendTranscript(encryptedExtensions);
    this._sendHandshake(encryptedExtensions);

    const certificateEntries = [vector24(credentials.certificate), u16(0)];
    for (const item of credentials.chain) {
      certificateEntries.push(vector24(item), u16(0));
    }
    const certificateBody = concatBytes(
      u8(0),
      vector24(concatBytes(...certificateEntries)),
    );
    const certificate = handshakeMessage(HANDSHAKE_CERTIFICATE, certificateBody);
    this._appendTranscript(certificate);
    this._sendHandshake(certificate);

    const transcriptHash = hash('sha256', this._transcript);
    const content = certificateVerifyContent(verifyContext('server'), transcriptHash);
    const signature = signContent(credentials.algorithm, credentials.privateKey, content);
    const certificateVerify = handshakeMessage(HANDSHAKE_CERTIFICATE_VERIFY,
      concatBytes(u16(scheme), vector16(signature)));
    this._appendTranscript(certificateVerify);
    this._sendHandshake(certificateVerify);

    const verifyData = finishedVerifyData('server',
      hash('sha256', this._transcript), this._serverHandshakeSecret);
    const finished = handshakeMessage(HANDSHAKE_FINISHED, verifyData);
    this._appendTranscript(finished);
    this._sendHandshake(finished);

    this._deriveApplication(this._transcript);
    this._writeCipher = trafficKey(this._serverAppSecret);
    this._phase = 'wait_client_finished';
  }

  _onServerHello(body) {
    const reader = new Reader(body);
    const legacyVersion = reader.u16();
    if (legacyVersion !== LEGACY_VERSION) {
      throw new TlsError('Unsupported ServerHello version', { code: 'ERR_TLS_VERSION' });
    }
    const random = reader.bytes(32);
    if (random[0] === 0xcf && random[1] === 0x21 && random[2] === 0xad && random[3] === 0x74) {
      throw new TlsError('HelloRetryRequest is not supported', { code: 'ERR_TLS_RETRY' });
    }
    reader.bytes(reader.u8());
    const cipher = reader.u16();
    if (cipher !== TLS13_AES_128_GCM_SHA256) {
      throw new TlsError(`Unsupported cipher suite: ${cipher}`, { code: 'ERR_TLS_CIPHER' });
    }
    reader.u8();
    const extensions = parseExtensionBlock(reader.rest());
    const version = extensions.get(EXT_SUPPORTED_VERSIONS);
    if (!version || version.length !== 2 || ((version[0] << 8) | version[1]) !== 0x0304) {
      throw new TlsError('Server did not select TLS 1.3', { code: 'ERR_TLS_VERSION' });
    }
    const keyShare = extensions.get(EXT_KEY_SHARE);
    if (!keyShare) throw new TlsError('Missing server key share', { code: 'ERR_TLS_KEY_SHARE' });
    const peerKey = parseServerKeyShare(keyShare);
    const shared = x25519Local(this._localKey.privateKey, peerKey);
    this._transcript = concatBytes(this._transcript, this._lastHandshakeMessage);
    this._deriveHandshake(shared, this._transcript);
    this._writeCipher = null;
    this._readCipher = trafficKey(this._serverHandshakeSecret);
    this._phase = 'wait_encrypted_extensions';
  }

  _deriveHandshake(shared, transcript) {
    const early = hkdfExtract('sha256', ZERO32, ZERO32);
    const derived = deriveSecret(early, 'derived', EMPTY);
    const handshakeSecret = hkdfExtract('sha256', derived, shared);
    this._clientHandshakeSecret = deriveSecret(handshakeSecret, 'c hs traffic', transcript);
    this._serverHandshakeSecret = deriveSecret(handshakeSecret, 's hs traffic', transcript);
    const masterDerived = deriveSecret(handshakeSecret, 'derived', EMPTY);
    this._masterSecret = hkdfExtract('sha256', masterDerived, ZERO32);
  }

  _deriveApplication(transcript) {
    this._clientAppSecret = deriveSecret(this._masterSecret, 'c ap traffic', transcript);
    this._serverAppSecret = deriveSecret(this._masterSecret, 's ap traffic', transcript);
  }

  _onEncryptedExtensions(body) {
    const extensions = parseExtensionBlock(body);
    const alpn = extensions.get(EXT_ALPN);
    if (alpn) {
      const protocols = parseAlpn(alpn);
      const offered = Array.isArray(this.options.alpnProtocols)
        ? this.options.alpnProtocols.map(String)
        : [];
      if (!protocols.length || !offered.includes(protocols[0])) {
        throw new TlsError('Server selected an unoffered ALPN protocol', {
          code: 'ERR_TLS_ALPN',
        });
      }
      this.alpnProtocol = protocols[0];
    }
  }

  _onCertificate(body) {
    const reader = new Reader(body);
    reader.bytes(reader.u8());
    const listLength = reader.u24();
    const end = reader.pos + listLength;
    if (reader.pos >= end) throw new TlsError('Empty certificate list', { code: 'ERR_TLS_CERTIFICATE' });
    const chain = [];
    while (reader.pos < end) {
      chain.push(parseCertificatePublicKey(reader.bytes(reader.u24())));
      reader.u16(); // per-certificate extensions (none are defined here)
    }
    const parsed = chain[0];
    this._peerCertificate = parsed;
    this.peerCertificate = parsed.der;
    this.peerCertificateChain = chain;
    this.authorized = verifyCertificate(parsed, this.options, chain);
  }

  _onCertificateVerify(body) {
    const reader = new Reader(body);
    const scheme = reader.u16();
    const signature = reader.bytes(reader.u16());
    const algorithm = algorithmForScheme(scheme);
    if (!this._peerCertificate) {
      throw new TlsError('CertificateVerify without a certificate', { code: 'ERR_TLS_CERTIFICATE' });
    }
    if (algorithm !== this._peerCertificate.algorithm) {
      throw new TlsError('CertificateVerify algorithm does not match the certificate', {
        code: 'ERR_TLS_SIGNATURE',
      });
    }
    const content = certificateVerifyContent(verifyContext('server'),
      hash('sha256', this._transcript));
    if (!verifySignature(this._peerCertificate, content, signature)) {
      throw new TlsError('CertificateVerify signature is invalid', {
        code: 'ERR_TLS_SIGNATURE',
      });
    }
    this._appendTranscript(this._lastHandshakeMessage);
  }

  _onServerFinished(body) {
    const expected = finishedVerifyData('server', hash('sha256', this._transcript),
      this._serverHandshakeSecret);
    if (!equalBytes(expected, body)) {
      throw new TlsError('Server Finished does not verify', { code: 'ERR_TLS_FINISHED' });
    }
    this._appendTranscript(this._lastHandshakeMessage);
    this._deriveApplication(this._transcript);
    this._readCipher = trafficKey(this._serverAppSecret);
    this._writeRecord(RECORD_CHANGE_CIPHER_SPEC, u8(1));
    this._writeCipher = trafficKey(this._clientHandshakeSecret);
    const verifyData = finishedVerifyData('client', hash('sha256', this._transcript),
      this._clientHandshakeSecret);
    const finished = handshakeMessage(HANDSHAKE_FINISHED, verifyData);
    this._sendHandshake(finished);
    this._appendTranscript(finished);
    this._writeCipher = trafficKey(this._clientAppSecret);
    this._phase = 'ready';
    this._markReady();
  }

  _onClientFinished(body) {
    const expected = finishedVerifyData('client', hash('sha256', this._transcript),
      this._clientHandshakeSecret);
    if (!equalBytes(expected, body)) {
      throw new TlsError('Client Finished does not verify', { code: 'ERR_TLS_FINISHED' });
    }
    this._appendTranscript(this._lastHandshakeMessage);
    this._readCipher = trafficKey(this._clientAppSecret);
    this._phase = 'ready';
    this._markReady();
  }

  _markReady() {
    if (this._resolved) return;
    this._resolved = true;
    this._ready = true;
    this._resolveReady(this);
  }

  _appendTranscript(message) {
    this._transcript = concatBytes(this._transcript, message);
  }

  _sendHandshake(message) {
    this._writeRecord(RECORD_HANDSHAKE, message);
  }

  // ------------------------------------------------------------- record layer

  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} chunk */
  _onTransportData(chunk) {
    try {
      this._recordBuffer = this._recordBuffer.length === 0
        ? toBytes(chunk)
        : concatBytes(this._recordBuffer, toBytes(chunk));
      while (this._recordBuffer.length >= 5) {
        const type = this._recordBuffer[0];
        const length = (this._recordBuffer[3] << 8) | this._recordBuffer[4];
        if (length > MAX_PLAINTEXT + 256) {
          throw new TlsError('TLS record is too large', { code: 'ERR_TLS_RECORD' });
        }
        if (this._recordBuffer.length < 5 + length) return;
        const header = this._recordBuffer.subarray(0, 5);
        const fragment = this._recordBuffer.subarray(5, 5 + length);
        this._recordBuffer = this._recordBuffer.subarray(5 + length);
        this._processRecord(type, header, fragment);
        if (!this._ready && this._phase === 'failed') return;
      }
    } catch (error) {
      this._fatal(error);
    }
  }

  _processRecord(type, header, fragment) {
    if (type === RECORD_CHANGE_CIPHER_SPEC) return;
    if (this._readCipher) {
      const decrypted = this._decryptRecord(header, fragment, this._readCipher);
      this._processInner(decrypted.type, decrypted.content);
      return;
    }
    this._processInner(type, Uint8Array.from(fragment));
  }

  _processInner(type, content) {
    if (type === RECORD_ALERT) {
      this._onAlert(content);
      return;
    }
    if (type === RECORD_HANDSHAKE) {
      this._handshakeBuffer = this._handshakeBuffer.length === 0
        ? content
        : concatBytes(this._handshakeBuffer, content);
      this._drainHandshake();
      return;
    }
    if (type === RECORD_APPLICATION_DATA) {
      if (content.length > 0) this.feed(content);
      return;
    }
  }

  _drainHandshake() {
    while (this._handshakeBuffer.length >= 4) {
      const length = (this._handshakeBuffer[1] << 16) |
        (this._handshakeBuffer[2] << 8) | this._handshakeBuffer[3];
      if (this._handshakeBuffer.length < 4 + length) return;
      const type = this._handshakeBuffer[0];
      const body = this._handshakeBuffer.subarray(4, 4 + length);
      const full = Uint8Array.from(this._handshakeBuffer.subarray(0, 4 + length));
      this._handshakeBuffer = this._handshakeBuffer.subarray(4 + length);
      this._lastHandshakeMessage = full;
      this._handleHandshake(type, body);
      if (this._phase === 'failed') return;
    }
  }

  _handleHandshake(type, body) {
    if (this._phase === 'failed') return;
    if (type === HANDSHAKE_NEW_SESSION_TICKET) {
      this._appendTranscript(this._lastHandshakeMessage);
      return;
    }
    if (type === HANDSHAKE_KEY_UPDATE) {
      throw new TlsError('KeyUpdate is not supported', { code: 'ERR_TLS_KEY_UPDATE' });
    }
    if (this._role === 'server') {
      if (type === HANDSHAKE_CLIENT_HELLO && this._phase === 'wait_client_hello') {
        this._onClientHello(body);
        return;
      }
      if (type === HANDSHAKE_FINISHED && this._phase === 'wait_client_finished') {
        this._onClientFinished(body);
        return;
      }
      throw new TlsError(`Unexpected handshake message ${type}`, { code: 'ERR_TLS_HANDSHAKE' });
    }
    if (this._role === 'client') {
      if (type === HANDSHAKE_SERVER_HELLO && this._phase === 'wait_server_hello') {
        this._onServerHello(body);
        return;
      }
      if (this._phase === 'wait_server_hello') {
        throw new TlsError('Expected ServerHello', { code: 'ERR_TLS_HANDSHAKE' });
      }
      if (type === HANDSHAKE_ENCRYPTED_EXTENSIONS && this._phase === 'wait_encrypted_extensions') {
        this._appendTranscript(this._lastHandshakeMessage);
        this._onEncryptedExtensions(body);
        this._phase = 'wait_certificate';
        return;
      }
      if (type === HANDSHAKE_CERTIFICATE && this._phase === 'wait_certificate') {
        this._appendTranscript(this._lastHandshakeMessage);
        this._onCertificate(body);
        this._phase = 'wait_certificate_verify';
        return;
      }
      if (type === HANDSHAKE_CERTIFICATE_VERIFY && this._phase === 'wait_certificate_verify') {
        this._onCertificateVerify(body);
        this._phase = 'wait_server_finished';
        return;
      }
      if (type === HANDSHAKE_FINISHED && this._phase === 'wait_server_finished') {
        this._onServerFinished(body);
        return;
      }
      throw new TlsError(`Unexpected handshake message ${type}`, { code: 'ERR_TLS_HANDSHAKE' });
    }
  }

  _onAlert(content) {
    if (content.length < 2) throw new TlsError('Truncated alert', { code: 'ERR_TLS_ALERT' });
    const description = content[1];
    if (description === 0) {
      this.feedEnd();
      return;
    }
    throw new TlsError(`TLS alert ${description}`, { code: `ERR_TLS_ALERT_${description}` });
  }

  _decryptRecord(header, fragment, cipher) {
    if (fragment.length < 16) throw new TlsError('TLS record is too short', { code: 'ERR_TLS_RECORD' });
    const ciphertext = fragment.subarray(0, fragment.length - 16);
    const tag = fragment.subarray(fragment.length - 16);
    let plaintext;
    try {
      plaintext = aesGcmDecrypt(cipher.key, nonceFor(cipher.iv, cipher.seq),
        ciphertext, tag, header);
    } catch (error) {
      throw new TlsError('TLS record authentication failed', {
        code: 'ERR_TLS_DECRYPT', cause: error,
      });
    }
    cipher.seq++;
    let end = plaintext.length - 1;
    while (end >= 0 && plaintext[end] === 0) end--;
    if (end < 0) throw new TlsError('Empty TLS inner plaintext', { code: 'ERR_TLS_RECORD' });
    return { type: plaintext[end], content: plaintext.subarray(0, end) };
  }

  _writeRecord(type, content) {
    if (content.length > MAX_PLAINTEXT + 1) {
      for (let offset = 0; offset < content.length; offset += MAX_PLAINTEXT) {
        this._writeRecord(type, content.subarray(offset, offset + MAX_PLAINTEXT));
      }
      return;
    }
    if (!this._writeCipher) {
      const record = concatBytes(
        Uint8Array.of(type),
        u16(LEGACY_VERSION),
        u16(content.length),
        content,
      );
      this.transport.write(record);
      return;
    }
    const cipher = this._writeCipher;
    const inner = concatBytes(content, u8(type));
    const header = concatBytes(
      Uint8Array.of(RECORD_APPLICATION_DATA),
      u16(LEGACY_VERSION),
      u16(inner.length + 16),
    );
    const encrypted = aesGcmEncrypt(cipher.key, nonceFor(cipher.iv, cipher.seq), inner, header);
    cipher.seq++;
    this.transport.write(concatBytes(header, encrypted.ciphertext, encrypted.tag));
  }

  _sendApplication(bytes) {
    if (!this._ready) throw new TlsError('TLS handshake is not complete', { code: 'ERR_TLS_HANDSHAKE' });
    if (bytes.length === 0) return;
    this._writeRecord(RECORD_APPLICATION_DATA, bytes);
  }

  _shutdown() {
    if (this._ready && this._writeCipher) {
      try {
        this._writeRecord(RECORD_ALERT, Uint8Array.of(1, 0));
      } catch {
        // The transport may already be gone.
      }
    }
    if (typeof this.transport.end === 'function') this.transport.end();
    else if (typeof this.transport.destroy === 'function') this.transport.destroy();
  }

  _destroyTransport() {
    if (typeof this.transport.destroy === 'function') this.transport.destroy();
    else if (typeof this.transport.end === 'function') this.transport.end();
  }

  _alert(description) {
    if (!this._writeCipher) return;
    try {
      this._writeRecord(RECORD_ALERT, Uint8Array.of(2, description));
    } catch {
      // Best effort only.
    }
  }

  _fatal(error) {
    if (this._phase === 'failed') return;
    this._phase = 'failed';
    this._alert(error && error.code === 'ERR_TLS_DECRYPT' ? 20 : 40);
    if (!this._resolved) {
      this._resolved = true;
      this._rejectReady(error instanceof Error ? error : new Error(String(error)));
    } else if (!this.destroyed) {
      this.emit('error', error);
    }
    if (typeof this.transport.destroy === 'function') this.transport.destroy();
    else if (typeof this.transport.end === 'function') this.transport.end();
  }
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// The curve helpers live in one module; these wrappers keep the TLS import list
// small and give a clear failure when the pure-JS implementation is missing.

/** @returns {{privateKey:Uint8Array, publicKey:Uint8Array}} */
function x25519GenerateKeyPairLocal() {
  return x25519GenerateKeyPair();
}

/** @param {Uint8Array} privateKey @param {Uint8Array} publicKey @returns {Uint8Array} */
function x25519Local(privateKey, publicKey) {
  return x25519(privateKey, publicKey);
}

/**
 * Start the client side of a TLS 1.3 connection.
 * @param {{socket:object, servername?:string, hostname?:string, ca?:any,
 *   verify?:function, rejectUnauthorized?:boolean, alpnProtocols?:string[],
 *   now?:any, clock?:function, crl?:any, checkRevocation?:boolean|function,
 *   maxPathLength?:number, checkValidity?:boolean}} options
 * @returns {Promise<TlsConnection>}
 */
export function connectTls(options) {
  if (!options || !options.socket) throw new TypeError('connectTls requires options.socket');
  const connection = new TlsConnection(options.socket, options);
  return connection.startClient();
}

/**
 * Start the server side of a TLS 1.3 connection.
 * @param {{socket:object, credentials:object, alpnProtocols?:string[]}} options
 *   credentials may carry `chain` (DER issuers after the leaf).
 * @returns {Promise<TlsConnection>}
 */
export function acceptTls(options) {
  if (!options || !options.socket) throw new TypeError('acceptTls requires options.socket');
  const connection = new TlsConnection(options.socket, options);
  return connection.startServer();
}
