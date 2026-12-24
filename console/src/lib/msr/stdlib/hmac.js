/**
 * Pure-JS HMAC (RFC 2104) over the portable hash registry.
 *
 * Kept separate from `crypto.js` so EC/RSA modules can use HMAC for RFC 6979
 * and MGF without creating an import cycle.
 */

import { hash } from './hash.js';
import { concatBytes, toBytes } from './bytes.js';

const BLOCK_SIZE = Object.freeze({
  sha1: 64,
  sha224: 64,
  sha256: 64,
  sha384: 128,
  sha512: 128,
  'sha512-224': 128,
  'sha512/224': 128,
  sha512_224: 128,
  'sha512-256': 128,
  'sha512/256': 128,
  sha512_256: 128,
  'sha3-224': 144,
  sha3_224: 144,
  'sha3-256': 136,
  sha3_256: 136,
  'sha3-384': 104,
  sha3_384: 104,
  'sha3-512': 72,
  sha3_512: 72,
  blake2s: 64,
  blake2s256: 64,
  blake2b: 128,
  blake2b512: 128,
});

/**
 * HMAC as defined by RFC 2104.
 *
 * @param {string} name hash algorithm (`sha256`, `sha3-256`, `blake2b`, ...)
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} key
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} message
 * @returns {Uint8Array}
 */
export function hmac(name, key, message) {
  const alg = String(name).toLowerCase();
  const block = BLOCK_SIZE[alg];
  if (!block) throw new Error(`hmac: unsupported algorithm "${name}"`);

  let secret = toBytes(key);
  if (secret.length > block) secret = hash(alg, secret);
  const ipad = new Uint8Array(block);
  const opad = new Uint8Array(block);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < secret.length; i++) {
    ipad[i] ^= secret[i];
    opad[i] ^= secret[i];
  }

  const inner = hash(alg, concatBytes(ipad, toBytes(message)));
  return hash(alg, concatBytes(opad, inner));
}

export { BLOCK_SIZE };
