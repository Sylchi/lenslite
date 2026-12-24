/**
 * ADB authentication keys.
 *
 * adbd authenticates a TCP client with RSA-2048.  On `AUTH TOKEN` the client
 * returns `RSA_sign(NID_sha1, token, 20)`, and on the second challenge it sends
 * its public key in Android's custom binary format (base64-encoded, followed by
 * ` user@host`).  The private key stays local; the format is the same one
 * `~/.android/adbkey` uses, so an existing adb identity can be reused.
 *
 * No OpenSSL or platform adb is involved.  Key generation, PKCS#1 signing and
 * the Montgomery parameters in the public-key blob are all pure JavaScript.
 */

import {
  bigIntToBytesLE, bytesToBigIntLE, modPow,
} from '../stdlib/bigint.js';
import {
  base64Encode, concatBytes, toBytes, utf8Encode,
} from '../stdlib/bytes.js';
import {
  decodeRsaPrivateKey, decodeRsaPrivateKeyPkcs8, encodeRsaPrivateKey,
  pemDecode, pemEncode,
} from '../stdlib/der.js';
import { sha1 } from '../stdlib/hash.js';
import { rsaGenerateKeyPair, rsaPkcs1Sign, rsaPkcs1Verify, rsaPublicKey } from '../stdlib/rsa.js';
import { AdbError, ADB_TOKEN_SIZE, readU32, writeU32 } from './protocol.js';

export const ADB_KEY_BITS = 2048;
export const ADB_KEY_BYTES = ADB_KEY_BITS / 8;
export const ADB_PUBLIC_KEY_SIZE = 3 * 4 + 2 * ADB_KEY_BYTES;

/** @param {bigint} value @param {number} length @returns {Uint8Array} */
function littleEndian(value, length) {
  try {
    return bigIntToBytesLE(value, length);
  } catch {
    throw new AdbError('RSA value does not fit the ADB modulus');
  }
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length @returns {bigint} */
function fromLittleEndian(bytes, offset, length) {
  return bytesToBigIntLE(bytes.subarray(offset, offset + length));
}

/**
 * `n0inv = -1 / n mod 2^32`, computed by Newton iteration.
 * @param {bigint} n
 * @returns {number}
 */
function montgomeryN0Inv(n) {
  const n0 = n & 0xffffffffn;
  let inverse = n0; // odd n is its own inverse modulo 2.
  for (let i = 0; i < 5; i++) {
    inverse = (inverse * (2n - ((n0 * inverse) & 0xffffffffn))) & 0xffffffffn;
  }
  return Number((0x100000000n - inverse) & 0xffffffffn);
}

/**
 * @typedef {{n: bigint, e: bigint, d: bigint, p: bigint, q: bigint,
 *   dp: bigint, dq: bigint, qInv: bigint}} RsaPrivateKey
 * @typedef {{type: 'rsa', rsa: RsaPrivateKey}} AdbKey
 */

/**
 * Generate a fresh 2048-bit RSA identity.
 * @returns {AdbKey}
 */
export function generateAdbKey() {
  return { type: 'rsa', rsa: rsaGenerateKeyPair(ADB_KEY_BITS) };
}

/**
 * Load an RSA identity from PKCS#1 (`RSA PRIVATE KEY`) or PKCS#8
 * (`PRIVATE KEY`) PEM/DER.
 *
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {AdbKey}
 */
export function loadAdbPrivateKey(input) {
  /** @type {Uint8Array|undefined} */
  let der;
  if (typeof input === 'string') {
    let decoded;
    try {
      decoded = pemDecode(input);
    } catch (error) {
      throw new AdbError('ADB key is not a PEM private key', { cause: error });
    }
    if (decoded.label === 'RSA PRIVATE KEY') {
      der = decoded.der;
    } else if (decoded.label === 'PRIVATE KEY') {
      try {
        return { type: 'rsa', rsa: decodeRsaPrivateKeyPkcs8(decoded.der) };
      } catch (error) {
        throw new AdbError('ADB key must be an RSA private key', { cause: error });
      }
    } else {
      throw new AdbError(`unsupported ADB PEM block "${decoded.label}"`);
    }
  } else {
    der = toBytes(input);
  }

  try {
    const rsa = decodeRsaPrivateKey(der);
    if (rsa.n <= 0xffffffffn || rsa.n.toString(2).length !== ADB_KEY_BITS) {
      throw new AdbError(`ADB keys must be RSA-${ADB_KEY_BITS}`);
    }
    return { type: 'rsa', rsa };
  } catch (error) {
    if (error instanceof AdbError) throw error;
    // Fall through to PKCS#8 for DER inputs.
  }
  try {
    const rsa = decodeRsaPrivateKeyPkcs8(der);
    if (rsa.n.toString(2).length !== ADB_KEY_BITS) {
      throw new AdbError(`ADB keys must be RSA-${ADB_KEY_BITS}`);
    }
    return { type: 'rsa', rsa };
  } catch (error) {
    if (error instanceof AdbError) throw error;
    throw new AdbError('unrecognized ADB private key encoding', { cause: error });
  }
}

/**
 * Serialize an identity as PKCS#1 PEM, matching the platform `adbkey` format.
 * @param {AdbKey} key
 * @returns {string}
 */
export function encodeAdbPrivateKeyPem(key) {
  if (!key || key.type !== 'rsa') throw new AdbError('ADB keys are RSA');
  return pemEncode('RSA PRIVATE KEY', encodeRsaPrivateKey(key.rsa));
}

/**
 * Encode the public half in Android's `RSAPublicKey` structure.
 *
 * Layout (little-endian words):
 * `modulus_size_words, n0inv, modulus[256], rr[256], exponent`
 * where `n0inv = -1/n mod 2^32` and `rr = 2^4096 mod n`.
 *
 * @param {AdbKey} key
 * @returns {Uint8Array}
 */
export function encodeAdbPublicKey(key) {
  if (!key || key.type !== 'rsa') throw new AdbError('ADB keys are RSA');
  const n = key.rsa.n;
  const e = key.rsa.e;
  if (n.toString(2).length !== ADB_KEY_BITS) {
    throw new AdbError(`ADB public keys must use an RSA-${ADB_KEY_BITS} modulus`);
  }
  const words = ADB_KEY_BYTES / 4;
  const out = new Uint8Array(ADB_PUBLIC_KEY_SIZE);
  writeU32(out, 0, words);
  writeU32(out, 4, montgomeryN0Inv(n));
  out.set(littleEndian(n, ADB_KEY_BYTES), 8);
  const rr = modPow(2n, BigInt(ADB_KEY_BYTES * 16), n);
  out.set(littleEndian(rr, ADB_KEY_BYTES), 8 + ADB_KEY_BYTES);
  writeU32(out, 8 + 2 * ADB_KEY_BYTES, Number(e));
  return out;
}

/**
 * Decode the Android public-key structure (used by tests and by a future
 * device-side implementation).
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {{modulus: bigint, exponent: number, n0inv: number, rr: bigint, words: number}}
 */
export function decodeAdbPublicKey(input) {
  const bytes = toBytes(input);
  if (bytes.length < ADB_PUBLIC_KEY_SIZE) {
    throw new AdbError(`ADB public key is ${bytes.length} bytes, expected ${ADB_PUBLIC_KEY_SIZE}`);
  }
  return {
    words: readU32(bytes, 0),
    n0inv: readU32(bytes, 4),
    modulus: fromLittleEndian(bytes, 8, ADB_KEY_BYTES),
    rr: fromLittleEndian(bytes, 8 + ADB_KEY_BYTES, ADB_KEY_BYTES),
    exponent: readU32(bytes, 8 + 2 * ADB_KEY_BYTES),
  };
}

/**
 * The `AUTH RSAPUBLICKEY` payload body: base64 key plus ` user@host`.
 * @param {AdbKey} key
 * @param {string} identity
 * @returns {string}
 */
export function adbPublicKeyString(key, identity = 'msr@localhost') {
  const name = String(identity).replace(/[\r\n\0]/g, '').trim() || 'msr@localhost';
  return `${base64Encode(encodeAdbPublicKey(key))} ${name}`;
}

/**
 * Sign an ADB authentication token (`RSA_sign` with SHA-1).
 * @param {AdbKey} key
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} token
 * @returns {Uint8Array}
 */
export function signAdbToken(key, token) {
  const bytes = toBytes(token);
  if (bytes.length !== ADB_TOKEN_SIZE) {
    throw new AdbError(`ADB token must be ${ADB_TOKEN_SIZE} bytes`);
  }
  if (!key || key.type !== 'rsa') throw new AdbError('ADB authentication needs an RSA key');
  return rsaPkcs1Sign(key.rsa, sha1(bytes), { hash: 'sha1' });
}

/**
 * Verify an ADB token signature (tests and device-side use).
 * @param {AdbKey|RsaPrivateKey} key
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} token
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} signature
 * @returns {boolean}
 */
export function verifyAdbToken(key, token, signature) {
  const publicKey = rsaPublicKey(key.rsa || key);
  return rsaPkcs1Verify(publicKey, sha1(toBytes(token)), toBytes(signature), { hash: 'sha1' });
}

/**
 * The `AUTH RSAPUBLICKEY` packet payload: NUL-terminated public key string.
 * @param {AdbKey} key
 * @param {string} identity
 * @returns {Uint8Array}
 */
export function adbPublicKeyPayload(key, identity) {
  return concatBytes(utf8Encode(adbPublicKeyString(key, identity)), Uint8Array.of(0));
}
