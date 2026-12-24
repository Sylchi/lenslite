/**
 * Pure-JS cryptographic helpers built on `hash.js`.
 *
 * This is a hash, KDF, AEAD and asymmetric layer: it is enough for content
 * fingerprints, keyed digests, key derivation, authenticated encryption,
 * signatures and key agreement without pulling in a platform crypto module.
 * `randomBytes` requires the declared host entropy capability (`capabilities.entropy`,
 * see platform/entropy.js) because entropy cannot be manufactured in pure
 * JavaScript; it never reads ambient Web Crypto or `Math.random` itself.
 */

import {
  blake2b, blake2s, digest64, hash, hashHex, sha1, sha1Hex, sha224, sha256,
  sha384, sha3_224, sha3_256, sha3_384, sha3_512, sha512, sha512_224,
  sha512_256, shake128, shake256,
} from './hash.js';
import {
  aesDecryptBlock, aesEncryptBlock, aesGcmDecrypt, aesGcmEncrypt,
} from './aes.js';
import {
  chacha20Poly1305Decrypt, chacha20Poly1305Encrypt, chacha20Xor,
} from './chacha.js';
import {
  base64Decode, base64Encode, base64UrlDecode, base64UrlEncode, bytesEqual,
  bytesToHex, concatBytes, hexToBytes, toBytes,
} from './bytes.js';
import { hmac } from './hmac.js';
import { randomBytes } from './random.js';
import {
  ed25519GenerateKeyPair, ed25519PublicKey, ed25519Sign, ed25519Verify,
  x25519, x25519GenerateKeyPair, x25519PublicKey,
} from './curve25519.js';
import {
  CURVES, ecdh, ecGenerateKeyPair, ecPublicKey, ecdsaSign, ecdsaVerify, getCurve,
} from './ec.js';
import {
  rsaGenerateKeyPair, rsaOaepDecrypt, rsaOaepEncrypt, rsaPssSign, rsaPssVerify,
  rsaPublicKey,
} from './rsa.js';
import {
  bigIntToBytes, bytesToBigInt,
  decodeEcPrivateKey, decodeEcPrivateKeyPkcs8, decodeEcPublicKey,
  decodeEcdsaSignature, decodeEd25519PrivateKey, decodeEd25519PublicKey,
  decodeRsaPrivateKey, decodeRsaPrivateKeyPkcs8, decodeRsaPublicKey,
  decodeRsaPublicKeySpki, decodeX25519PrivateKey, decodeX25519PublicKey,
  derBitString, derChildren, derEncode, derInteger, derNull, derOctetString,
  derOid, derRead, derSequence, derSet,
  encodeEcPrivateKey, encodeEcPrivateKeyPkcs8, encodeEcPublicKey,
  encodeEcdsaSignature, encodeEd25519PrivateKey, encodeEd25519PublicKey,
  encodeRsaPrivateKey, encodeRsaPrivateKeyPkcs8, encodeRsaPublicKey,
  encodeRsaPublicKeySpki, encodeX25519PrivateKey, encodeX25519PublicKey,
  pemDecode, pemEncode,
  EC_PUBLIC_KEY_OID, ED25519_OID, RSA_OID, X25519_OID,
} from './der.js';

const EMPTY = new Uint8Array(0);

/** @param {number} value @param {number} divisor @returns {number} */
function ceilDiv(value, divisor) {
  const remainder = value % divisor;
  return (value - remainder) / divisor + (remainder === 0 ? 0 : 1);
}

/**
 * HKDF-Extract (RFC 5869).
 *
 * @param {string} name hash algorithm
 * @param {any} salt
 * @param {any} ikm input keying material
 * @returns {Uint8Array} pseudorandom key
 */
export function hkdfExtract(name, salt, ikm) {
  const alg = String(name).toLowerCase();
  const length = hash(alg, EMPTY).length;
  let actualSalt = toBytes(salt);
  if (actualSalt.length === 0) actualSalt = new Uint8Array(length);
  return hmac(alg, actualSalt, ikm);
}

/**
 * HKDF-Expand (RFC 5869).
 *
 * @param {string} name hash algorithm
 * @param {any} prk pseudorandom key from `hkdfExtract`
 * @param {any} info context/application-specific information
 * @param {number} [length] output bytes, defaults to one digest
 * @returns {Uint8Array}
 */
export function hkdfExpand(name, prk, info, length) {
  const alg = String(name).toLowerCase();
  const hashLen = hash(alg, EMPTY).length;
  const total = length == null ? hashLen : Number(length);
  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError(`hkdfExpand: invalid output length ${length}`);
  }
  if (total > 255 * hashLen) {
    throw new RangeError(`hkdfExpand: output length exceeds ${255 * hashLen}`);
  }

  const infoBytes = toBytes(info);
  const blocks = ceilDiv(total, hashLen);
  const parts = new Array(blocks);
  let previous = EMPTY;
  for (let i = 1; i <= blocks; i++) {
    const counter = new Uint8Array([i]);
    previous = hmac(alg, prk, concatBytes(previous, infoBytes, counter));
    parts[i - 1] = previous;
  }
  return concatBytes(...parts).slice(0, total);
}

/**
 * HKDF (RFC 5869), extract-then-expand.
 *
 * @param {string} name hash algorithm
 * @param {any} ikm input keying material
 * @param {any} salt
 * @param {any} info
 * @param {number} [length] output bytes, defaults to one digest
 * @returns {Uint8Array}
 */
export function hkdf(name, ikm, salt, info, length) {
  const alg = String(name).toLowerCase();
  return hkdfExpand(alg, hkdfExtract(alg, salt, ikm), info, length);
}

/**
 * PBKDF2-HMAC (RFC 8018).
 *
 * @param {string} name hash algorithm
 * @param {any} password
 * @param {any} salt
 * @param {number} iterations
 * @param {number} [length] output bytes, defaults to one digest
 * @returns {Uint8Array}
 */
export function pbkdf2(name, password, salt, iterations, length) {
  const alg = String(name).toLowerCase();
  const hashLen = hash(alg, EMPTY).length;
  const rounds = Number(iterations);
  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new RangeError(`pbkdf2: invalid iteration count ${iterations}`);
  }
  const total = length == null ? hashLen : Number(length);
  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError(`pbkdf2: invalid output length ${length}`);
  }

  const passwordBytes = toBytes(password);
  const saltBytes = toBytes(salt);
  const blocks = ceilDiv(total, hashLen);
  const out = new Uint8Array(blocks * hashLen);
  for (let block = 1; block <= blocks; block++) {
    const index = new Uint8Array([
      (block >>> 24) & 0xff,
      (block >>> 16) & 0xff,
      (block >>> 8) & 0xff,
      block & 0xff,
    ]);
    let current = hmac(alg, passwordBytes, concatBytes(saltBytes, index));
    const mixed = Uint8Array.from(current);
    for (let round = 1; round < rounds; round++) {
      current = hmac(alg, passwordBytes, current);
      for (let i = 0; i < hashLen; i++) mixed[i] ^= current[i];
    }
    out.set(mixed, (block - 1) * hashLen);
  }
  return out.slice(0, total);
}

/**
 * Constant-time comparison of two byte strings.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} a
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} b
 * @returns {boolean}
 */
export function timingSafeEqual(a, b) {
  return bytesEqual(toBytes(a), toBytes(b));
}

export {
  aesDecryptBlock, aesEncryptBlock, aesGcmDecrypt, aesGcmEncrypt,
  blake2b, blake2s,
  chacha20Poly1305Decrypt, chacha20Poly1305Encrypt, chacha20Xor,
  digest64, hash, hashHex, hmac, randomBytes,
  sha1, sha1Hex, sha224, sha256, sha384, sha3_224, sha3_256, sha3_384, sha3_512,
  sha512, sha512_224, sha512_256, shake128, shake256,
  base64Decode, base64Encode, base64UrlDecode, base64UrlEncode,
  bytesToHex, hexToBytes, toBytes,
  CURVES, getCurve, ecGenerateKeyPair, ecPublicKey, ecdh, ecdsaSign, ecdsaVerify,
  ed25519GenerateKeyPair, ed25519PublicKey, ed25519Sign, ed25519Verify,
  x25519, x25519GenerateKeyPair, x25519PublicKey,
  rsaGenerateKeyPair, rsaPublicKey, rsaOaepEncrypt, rsaOaepDecrypt,
  rsaPssSign, rsaPssVerify,
  bigIntToBytes, bytesToBigInt,
  derEncode, derSequence, derSet, derNull, derOctetString, derBitString,
  derInteger, derOid, derRead, derChildren, pemEncode, pemDecode,
  encodeEcPrivateKey, decodeEcPrivateKey,
  encodeEcPrivateKeyPkcs8, decodeEcPrivateKeyPkcs8,
  encodeEcPublicKey, decodeEcPublicKey,
  encodeEd25519PrivateKey, decodeEd25519PrivateKey,
  encodeEd25519PublicKey, decodeEd25519PublicKey,
  encodeX25519PrivateKey, decodeX25519PrivateKey,
  encodeX25519PublicKey, decodeX25519PublicKey,
  encodeRsaPublicKey, decodeRsaPublicKey,
  encodeRsaPrivateKey, decodeRsaPrivateKey,
  encodeRsaPublicKeySpki, decodeRsaPublicKeySpki,
  encodeRsaPrivateKeyPkcs8, decodeRsaPrivateKeyPkcs8,
  encodeEcdsaSignature, decodeEcdsaSignature,
  EC_PUBLIC_KEY_OID, ED25519_OID, RSA_OID, X25519_OID,
};
