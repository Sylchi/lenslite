/**
 * Pure-JS BLAKE2s and BLAKE2b (RFC 7693).
 *
 * Both variants support the optional keyed mode and a truncated digest length.
 * The compression functions operate on 32-bit words (BLAKE2s) or BigInt lanes
 * (BLAKE2b), mirroring the split already used by SHA-256 and SHA-512.
 */

import { toBytes } from './bytes.js';

const MASK64 = 0xffffffffffffffffn;

const IV32 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const IV64 = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

const SIGMA = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
]);

/** @param {Uint8Array} bytes @param {number} offset */
function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {bigint} */
function readU64LE(bytes, offset) {
  let value = 0n;
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

/** @param {number} x @param {number} n */
const rotr32 = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
/** @param {bigint} x @param {number} n */
const rotr64 = (x, n) => {
  const shift = BigInt(n);
  return ((x >> shift) | (x << (64n - shift))) & MASK64;
};

/** @param {any} input @returns {Uint8Array} */
function normalise(input) {
  return toBytes(input);
}

/** @param {any} value @param {number} max @param {number} fallback @param {string} name */
function outputLength(value, max, fallback, name) {
  const length = value == null ? fallback : Number(value);
  if (!Number.isInteger(length) || length < 1 || length > max) {
    throw new RangeError(`${name}: digest length must be 1..${max}`);
  }
  return length;
}

/** @param {any} options @param {number} max @param {string} name */
function readKey(options, max, name) {
  const source = options && options.key;
  if (source == null) return null;
  const key = toBytes(source);
  if (key.length > max) throw new RangeError(`${name}: key must be at most ${max} bytes`);
  return key.length === 0 ? null : key;
}

// --------------------------------------------------------------- BLAKE2s

/** @param {Uint32Array} v @param {number} a @param {number} b @param {number} c @param {number} d @param {number} x @param {number} y */
function g32(v, a, b, c, d, x, y) {
  v[a] = (v[a] + v[b] + x) >>> 0;
  v[d] = rotr32(v[d] ^ v[a], 16);
  v[c] = (v[c] + v[d]) >>> 0;
  v[b] = rotr32(v[b] ^ v[c], 12);
  v[a] = (v[a] + v[b] + y) >>> 0;
  v[d] = rotr32(v[d] ^ v[a], 8);
  v[c] = (v[c] + v[d]) >>> 0;
  v[b] = rotr32(v[b] ^ v[c], 7);
}

/** @param {Uint32Array} h @param {Uint8Array} block @param {bigint} counter @param {boolean} last */
function compress32(h, block, counter, last) {
  const m = new Uint32Array(16);
  for (let i = 0; i < 16; i++) m[i] = readU32LE(block, i * 4);

  const v = new Uint32Array(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i];
    v[i + 8] = IV32[i];
  }
  v[12] ^= Number(counter & 0xffffffffn);
  v[13] ^= Number((counter >> 32n) & 0xffffffffn);
  if (last) v[14] = (~v[14]) >>> 0;

  for (let round = 0; round < 10; round++) {
    const s = round * 16;
    g32(v, 0, 4, 8, 12, m[SIGMA[s]], m[SIGMA[s + 1]]);
    g32(v, 1, 5, 9, 13, m[SIGMA[s + 2]], m[SIGMA[s + 3]]);
    g32(v, 2, 6, 10, 14, m[SIGMA[s + 4]], m[SIGMA[s + 5]]);
    g32(v, 3, 7, 11, 15, m[SIGMA[s + 6]], m[SIGMA[s + 7]]);
    g32(v, 0, 5, 10, 15, m[SIGMA[s + 8]], m[SIGMA[s + 9]]);
    g32(v, 1, 6, 11, 12, m[SIGMA[s + 10]], m[SIGMA[s + 11]]);
    g32(v, 2, 7, 8, 13, m[SIGMA[s + 12]], m[SIGMA[s + 13]]);
    g32(v, 3, 4, 9, 14, m[SIGMA[s + 14]], m[SIGMA[s + 15]]);
  }
  for (let i = 0; i < 8; i++) h[i] = (h[i] ^ v[i] ^ v[i + 8]) >>> 0;
}

/**
 * @param {any} input
 * @param {{key?: any, outLen?: number}} [options]
 * @returns {Uint8Array}
 */
export function blake2s(input, options = {}) {
  const data = normalise(input);
  const outLen = outputLength(options.outLen, 32, 32, 'blake2s');
  const key = readKey(options, 32, 'blake2s');
  const h = Uint32Array.from(IV32);
  h[0] ^= 0x01010000 ^ ((key ? key.length : 0) << 8) ^ outLen;

  const block = new Uint8Array(64);
  let counter = 0n;

  if (key) {
    block.set(key);
    counter = 64n;
    compress32(h, block, counter, data.length === 0);
  }

  if (data.length === 0) {
    if (!key) compress32(h, block, 0n, true);
  } else {
    let offset = 0;
    while (offset < data.length) {
      const remaining = data.length - offset;
      const length = remaining < 64 ? remaining : 64;
      block.fill(0);
      block.set(data.subarray(offset, offset + length));
      counter += BigInt(length);
      compress32(h, block, counter, offset + length >= data.length);
      offset += length;
    }
  }

  const digest = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    const word = h[i];
    digest[i * 4] = word & 0xff;
    digest[i * 4 + 1] = (word >>> 8) & 0xff;
    digest[i * 4 + 2] = (word >>> 16) & 0xff;
    digest[i * 4 + 3] = (word >>> 24) & 0xff;
  }
  return outLen === 32 ? digest : digest.slice(0, outLen);
}

// --------------------------------------------------------------- BLAKE2b

/** @param {bigint[]} v @param {number} a @param {number} b @param {number} c @param {number} d @param {bigint} x @param {bigint} y */
function g64(v, a, b, c, d, x, y) {
  v[a] = (v[a] + v[b] + x) & MASK64;
  v[d] = rotr64(v[d] ^ v[a], 32);
  v[c] = (v[c] + v[d]) & MASK64;
  v[b] = rotr64(v[b] ^ v[c], 24);
  v[a] = (v[a] + v[b] + y) & MASK64;
  v[d] = rotr64(v[d] ^ v[a], 16);
  v[c] = (v[c] + v[d]) & MASK64;
  v[b] = rotr64(v[b] ^ v[c], 63);
}

/** @param {bigint[]} h @param {Uint8Array} block @param {bigint} counter @param {boolean} last */
function compress64(h, block, counter, last) {
  const m = new Array(16);
  for (let i = 0; i < 16; i++) m[i] = readU64LE(block, i * 8);

  const v = new Array(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i];
    v[i + 8] = IV64[i];
  }
  v[12] ^= counter & MASK64;
  v[13] ^= (counter >> 64n) & MASK64;
  if (last) v[14] = (~v[14]) & MASK64;

  for (let round = 0; round < 12; round++) {
    const s = (round % 10) * 16;
    g64(v, 0, 4, 8, 12, m[SIGMA[s]], m[SIGMA[s + 1]]);
    g64(v, 1, 5, 9, 13, m[SIGMA[s + 2]], m[SIGMA[s + 3]]);
    g64(v, 2, 6, 10, 14, m[SIGMA[s + 4]], m[SIGMA[s + 5]]);
    g64(v, 3, 7, 11, 15, m[SIGMA[s + 6]], m[SIGMA[s + 7]]);
    g64(v, 0, 5, 10, 15, m[SIGMA[s + 8]], m[SIGMA[s + 9]]);
    g64(v, 1, 6, 11, 12, m[SIGMA[s + 10]], m[SIGMA[s + 11]]);
    g64(v, 2, 7, 8, 13, m[SIGMA[s + 12]], m[SIGMA[s + 13]]);
    g64(v, 3, 4, 9, 14, m[SIGMA[s + 14]], m[SIGMA[s + 15]]);
  }
  for (let i = 0; i < 8; i++) h[i] = (h[i] ^ v[i] ^ v[i + 8]) & MASK64;
}

/**
 * @param {any} input
 * @param {{key?: any, outLen?: number}} [options]
 * @returns {Uint8Array}
 */
export function blake2b(input, options = {}) {
  const data = normalise(input);
  const outLen = outputLength(options.outLen, 64, 64, 'blake2b');
  const key = readKey(options, 64, 'blake2b');
  const h = IV64.slice();
  h[0] ^= 0x01010000n ^ (BigInt(key ? key.length : 0) << 8n) ^ BigInt(outLen);

  const block = new Uint8Array(128);
  let counter = 0n;

  if (key) {
    block.set(key);
    counter = 128n;
    compress64(h, block, counter, data.length === 0);
  }

  if (data.length === 0) {
    if (!key) compress64(h, block, 0n, true);
  } else {
    let offset = 0;
    while (offset < data.length) {
      const remaining = data.length - offset;
      const length = remaining < 128 ? remaining : 128;
      block.fill(0);
      block.set(data.subarray(offset, offset + length));
      counter += BigInt(length);
      compress64(h, block, counter, offset + length >= data.length);
      offset += length;
    }
  }

  const digest = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    let word = h[i];
    for (let j = 0; j < 8; j++) {
      digest[i * 8 + j] = Number(word & 0xffn);
      word >>= 8n;
    }
  }
  return outLen === 64 ? digest : digest.slice(0, outLen);
}
