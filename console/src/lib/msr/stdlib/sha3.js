/**
 * Pure-JS SHA-3 (FIPS 202) and SHAKE.
 *
 * The permutation uses BigInt lanes, matching the style of the SHA-512 code in
 * `hash.js`: plain ECMAScript over `Uint8Array`, no native crypto module and no
 * native code. The sponge absorbs and squeezes whole rate-sized blocks.
 */

import { toBytes } from './bytes.js';

const MASK64 = 0xffffffffffffffffn;

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// rho/pi walk from the reference Keccak-f implementation: the lane order and
// rotation pair for each of the 24 moved lanes.
const PI_LANE = new Uint8Array([
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
]);
const PI_ROT = new Uint8Array([
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
]);

/** @param {bigint} x @param {number} n @returns {bigint} */
function rotl64(x, n) {
  if (n === 0) return x;
  const shift = BigInt(n);
  return ((x << shift) | (x >> (64n - shift))) & MASK64;
}

/** @param {bigint[]} state */
function keccakF(state) {
  const c = new Array(5);
  const row = new Array(5);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
      state[x] ^= d;
      state[x + 5] ^= d;
      state[x + 10] ^= d;
      state[x + 15] ^= d;
      state[x + 20] ^= d;
    }

    let lane = state[1];
    for (let i = 0; i < 24; i++) {
      const target = PI_LANE[i];
      const saved = state[target];
      state[target] = rotl64(lane, PI_ROT[i]);
      lane = saved;
    }

    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) row[x] = state[y + x];
      for (let x = 0; x < 5; x++) {
        state[y + x] = row[x] ^ ((~row[(x + 1) % 5]) & MASK64 & row[(x + 2) % 5]);
      }
    }
    state[0] ^= RC[round];
  }
}

/** @param {bigint[]} state @param {Uint8Array} block @param {number} offset @param {number} rate */
function absorbBlock(state, block, offset, rate) {
  for (let i = 0; i < rate; i += 8) {
    let lane = 0n;
    for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(block[offset + i + j]);
    state[i >> 3] ^= lane;
  }
  keccakF(state);
}

/**
 * @param {number} rate
 * @param {number} suffix domain-separation byte
 * @param {Uint8Array} data
 * @param {number} outLen
 * @returns {Uint8Array}
 */
function keccak(rate, suffix, data, outLen) {
  const state = new Array(25).fill(0n);
  let offset = 0;
  while (offset + rate <= data.length) {
    absorbBlock(state, data, offset, rate);
    offset += rate;
  }

  const last = new Uint8Array(rate);
  last.set(data.subarray(offset));
  last[data.length - offset] ^= suffix;
  last[rate - 1] ^= 0x80;
  absorbBlock(state, last, 0, rate);

  const out = new Uint8Array(outLen);
  let at = 0;
  while (at < outLen) {
    for (let i = 0; i < rate && at < outLen; i++) {
      out[at++] = Number((state[i >> 3] >> BigInt((i & 7) * 8)) & 0xffn);
    }
    if (at < outLen) keccakF(state);
  }
  return out;
}

/** @param {any} input @returns {Uint8Array} 28-byte digest */
export function sha3_224(input) {
  return keccak(144, 0x06, toBytes(input), 28);
}

/** @param {any} input @returns {Uint8Array} 32-byte digest */
export function sha3_256(input) {
  return keccak(136, 0x06, toBytes(input), 32);
}

/**
 * Ethereum's original Keccak-256 (pre-NIST padding 0x01, not SHA3-256's 0x06).
 * @param {any} input
 * @returns {Uint8Array} 32-byte digest
 */
export function keccak256(input) {
  return keccak(136, 0x01, toBytes(input), 32);
}

/** @param {any} input @returns {Uint8Array} 48-byte digest */
export function sha3_384(input) {
  return keccak(104, 0x06, toBytes(input), 48);
}

/** @param {any} input @returns {Uint8Array} 64-byte digest */
export function sha3_512(input) {
  return keccak(72, 0x06, toBytes(input), 64);
}

/**
 * @param {any} input
 * @param {number} [outLen] output bytes, defaults to 32
 * @returns {Uint8Array}
 */
export function shake128(input, outLen = 32) {
  return shake(168, input, outLen);
}

/**
 * @param {any} input
 * @param {number} [outLen] output bytes, defaults to 64
 * @returns {Uint8Array}
 */
export function shake256(input, outLen = 64) {
  return shake(136, input, outLen);
}

/** @param {number} rate @param {any} input @param {number} outLen */
function shake(rate, input, outLen) {
  const length = Number(outLen);
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`shake: invalid output length ${outLen}`);
  }
  return keccak(rate, 0x1f, toBytes(input), length);
}
