/**
 * Pure-JS ChaCha20 and ChaCha20-Poly1305 (RFC 8439).
 *
 * ChaCha20 uses 32-bit words and little-endian serialisation; Poly1305 uses
 * BigInt for the 130-bit accumulator. The AEAD construction is the RFC 8439
 * one: counter 0 derives the Poly1305 key and counter 1 starts the keystream.
 */

import {
  bytesEqual, readU32LE, toBytes, writeU32LE,
} from './bytes.js';

const EMPTY = new Uint8Array(0);
const P1305 = (1n << 130n) - 5n;
const TAG_MASK = (1n << 128n) - 1n;
const CLAMP = 0x0ffffffc0ffffffc0ffffffc0fffffffn;

/** @param {Uint8Array} out @param {bigint} value @param {number} offset @param {number} length */
function writeBigLE(out, value, offset, length) {
  let current = value;
  for (let i = 0; i < length; i++) {
    out[offset + i] = Number(current & 0xffn);
    current >>= 8n;
  }
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length @returns {bigint} */
function readBigLE(bytes, offset, length) {
  let value = 0n;
  for (let i = length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

/** @param {number} x @param {number} n */
const rotl32 = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;

/** @param {Uint32Array} x @param {number} a @param {number} b @param {number} c @param {number} d */
function quarterRound(x, a, b, c, d) {
  x[a] = (x[a] + x[b]) >>> 0;
  x[d] = rotl32(x[d] ^ x[a], 16);
  x[c] = (x[c] + x[d]) >>> 0;
  x[b] = rotl32(x[b] ^ x[c], 12);
  x[a] = (x[a] + x[b]) >>> 0;
  x[d] = rotl32(x[d] ^ x[a], 8);
  x[c] = (x[c] + x[d]) >>> 0;
  x[b] = rotl32(x[b] ^ x[c], 7);
}

/**
 * @param {Uint8Array} key
 * @param {number} counter
 * @param {Uint8Array} nonce
 * @returns {Uint8Array} 64-byte keystream block
 */
function chachaBlock(key, counter, nonce) {
  const state = new Uint32Array(16);
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) state[4 + i] = readU32LE(key, i * 4);
  state[12] = counter >>> 0;
  for (let i = 0; i < 3; i++) state[13 + i] = readU32LE(nonce, i * 4);

  const x = new Uint32Array(state);
  for (let round = 0; round < 10; round++) {
    quarterRound(x, 0, 4, 8, 12);
    quarterRound(x, 1, 5, 9, 13);
    quarterRound(x, 2, 6, 10, 14);
    quarterRound(x, 3, 7, 11, 15);
    quarterRound(x, 0, 5, 10, 15);
    quarterRound(x, 1, 6, 11, 12);
    quarterRound(x, 2, 7, 8, 13);
    quarterRound(x, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) writeU32LE(out, i * 4, (x[i] + state[i]) >>> 0);
  return out;
}

/**
 * @param {Uint8Array} key
 * @param {Uint8Array} nonce
 * @param {Uint8Array} input
 * @param {number} counter
 * @returns {Uint8Array}
 */
function xorStream(key, nonce, input, counter) {
  const out = new Uint8Array(input.length);
  let blockCounter = counter >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    const stream = chachaBlock(key, blockCounter, nonce);
    blockCounter = (blockCounter + 1) >>> 0;
    const end = offset + 64 < input.length ? offset + 64 : input.length;
    for (let i = offset; i < end; i++) out[i] = input[i] ^ stream[i - offset];
  }
  return out;
}

/**
 * @param {Uint8Array} key
 * @param {Uint8Array} nonce
 * @param {any} input
 * @param {number} [counter]
 * @returns {Uint8Array}
 */
export function chacha20Xor(key, nonce, input, counter = 0) {
  const keyBytes = toBytes(key);
  const nonceBytes = toBytes(nonce);
  if (keyBytes.length !== 32) throw new RangeError('chacha20: key must be 32 bytes');
  if (nonceBytes.length !== 12) throw new RangeError('chacha20: nonce must be 12 bytes');
  return xorStream(keyBytes, nonceBytes, toBytes(input), Number(counter) >>> 0);
}

/** @param {Uint8Array} key @param {Uint8Array} message @returns {Uint8Array} */
function poly1305(key, message) {
  const r = readBigLE(key, 0, 16) & CLAMP;
  const s = readBigLE(key, 16, 16);
  let acc = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const remaining = message.length - offset;
    const length = remaining < 16 ? remaining : 16;
    let block = readBigLE(message, offset, length);
    block |= 1n << BigInt(length * 8);
    acc = ((acc + block) * r) % P1305;
  }
  const tag = new Uint8Array(16);
  writeBigLE(tag, (acc + s) & TAG_MASK, 0, 16);
  return tag;
}

/** @param {Uint8Array} bytes @returns {Uint8Array} */
function pad16(bytes) {
  const remainder = bytes.length % 16;
  const padded = new Uint8Array(remainder === 0 ? bytes.length : bytes.length + 16 - remainder);
  padded.set(bytes);
  return padded;
}

/** @param {Uint8Array} aad @param {Uint8Array} ciphertext @returns {Uint8Array} */
function aeadMessage(aad, ciphertext) {
  const paddedAad = pad16(aad);
  const paddedCiphertext = pad16(ciphertext);
  const out = new Uint8Array(paddedAad.length + paddedCiphertext.length + 16);
  out.set(paddedAad, 0);
  out.set(paddedCiphertext, paddedAad.length);
  const lengthOffset = paddedAad.length + paddedCiphertext.length;
  writeBigLE(out, BigInt(aad.length), lengthOffset, 8);
  writeBigLE(out, BigInt(ciphertext.length), lengthOffset + 8, 8);
  return out;
}

/**
 * @param {any} key
 * @param {any} nonce
 * @param {any} plaintext
 * @param {any} [aad]
 * @returns {{ciphertext: Uint8Array, tag: Uint8Array}}
 */
export function chacha20Poly1305Encrypt(key, nonce, plaintext, aad = EMPTY) {
  const keyBytes = toBytes(key);
  const nonceBytes = toBytes(nonce);
  const data = toBytes(plaintext);
  const additional = toBytes(aad);
  if (keyBytes.length !== 32) throw new RangeError('chacha20-poly1305: key must be 32 bytes');
  if (nonceBytes.length !== 12) throw new RangeError('chacha20-poly1305: nonce must be 12 bytes');

  const polyKey = chachaBlock(keyBytes, 0, nonceBytes).subarray(0, 32);
  const ciphertext = xorStream(keyBytes, nonceBytes, data, 1);
  const tag = poly1305(polyKey, aeadMessage(additional, ciphertext));
  return { ciphertext, tag };
}

/**
 * @param {any} key
 * @param {any} nonce
 * @param {any} ciphertext
 * @param {any} tag
 * @param {any} [aad]
 * @returns {Uint8Array}
 */
export function chacha20Poly1305Decrypt(key, nonce, ciphertext, tag, aad = EMPTY) {
  const keyBytes = toBytes(key);
  const nonceBytes = toBytes(nonce);
  const data = toBytes(ciphertext);
  const received = toBytes(tag);
  const additional = toBytes(aad);
  if (keyBytes.length !== 32) throw new RangeError('chacha20-poly1305: key must be 32 bytes');
  if (nonceBytes.length !== 12) throw new RangeError('chacha20-poly1305: nonce must be 12 bytes');
  if (received.length !== 16) throw new Error('chacha20-poly1305: tag must be 16 bytes');

  const polyKey = chachaBlock(keyBytes, 0, nonceBytes).subarray(0, 32);
  const expected = poly1305(polyKey, aeadMessage(additional, data));
  if (!bytesEqual(expected, received)) {
    throw new Error('chacha20-poly1305: authentication failed');
  }
  return xorStream(keyBytes, nonceBytes, data, 1);
}
