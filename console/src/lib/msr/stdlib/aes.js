/**
 * Pure-JS AES-GCM (FIPS 197 + SP 800-38D).
 *
 * The AES S-box is derived from the GF(2^8) inverse at module load instead of
 * being copied as a 256-entry table. GCM builds on GHASH over GF(2^128) and
 * authenticates the AAD, ciphertext and both lengths, including the general
 * (non-96-bit) IV path.
 *
 * Only 128-bit tags are produced; that is the size used by TLS and by the rest
 * of this library.
 */

import { bytesEqual, toBytes } from './bytes.js';

const EMPTY = new Uint8Array(0);
const MASK128 = (1n << 128n) - 1n;
const LOW32 = 0xffffffffn;
const HIGH_MASK = MASK128 ^ LOW32;
const R128 = 0xe1000000000000000000000000000000n;

/** @param {number} a @returns {number} */
function xtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

/** @param {number} a @param {number} b @returns {number} */
function gmul(a, b) {
  let product = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if (y & 1) product ^= x;
    x = xtime(x);
    y >>>= 1;
  }
  return product;
}

/** @param {number} a @returns {number} */
function ginv(a) {
  let result = 1;
  let base = a;
  let exponent = 254;
  while (exponent > 0) {
    if (exponent & 1) result = gmul(result, base);
    base = gmul(base, base);
    exponent >>= 1;
  }
  return result;
}

/** @param {number} x @param {number} n @returns {number} */
function rotl8(x, n) {
  return ((x << n) | (x >>> (8 - n))) & 0xff;
}

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const inverse = ginv(i);
  SBOX[i] = inverse ^ rotl8(inverse, 1) ^ rotl8(inverse, 2) ^
    rotl8(inverse, 3) ^ rotl8(inverse, 4) ^ 0x63;
}
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;

const MUL2 = new Uint8Array(256);
const MUL3 = new Uint8Array(256);
const MUL9 = new Uint8Array(256);
const MUL11 = new Uint8Array(256);
const MUL13 = new Uint8Array(256);
const MUL14 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  MUL2[i] = xtime(i);
  MUL3[i] = MUL2[i] ^ i;
  MUL9[i] = gmul(i, 9);
  MUL11[i] = gmul(i, 11);
  MUL13[i] = gmul(i, 13);
  MUL14[i] = gmul(i, 14);
}

/** @param {Uint8Array} bytes @param {number} offset */
function readU32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length @returns {bigint} */
function readBigBE(bytes, offset, length) {
  let value = 0n;
  for (let i = 0; i < length; i++) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

/** @param {bigint} value @param {number} length @returns {Uint8Array} */
function writeBigBE(value, length) {
  const out = new Uint8Array(length);
  let current = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}

/** @param {Uint8Array} out @param {bigint} value @param {number} offset @param {number} length */
function writeBigBEAt(out, value, offset, length) {
  const encoded = writeBigBE(value, length);
  out.set(encoded, offset);
}

/**
 * @param {Uint8Array} key
 * @returns {{rounds: number, words: Uint32Array}}
 */
function expandKey(key) {
  const nk = key.length >> 2;
  if (nk !== 4 && nk !== 6 && nk !== 8) {
    throw new RangeError('aes: key must be 16, 24 or 32 bytes');
  }
  const rounds = nk + 6;
  const words = new Uint32Array(4 * (rounds + 1));
  for (let i = 0; i < nk; i++) words[i] = readU32BE(key, i * 4);

  let rcon = 1;
  for (let i = nk; i < words.length; i++) {
    let temp = words[i - 1];
    if (i % nk === 0) {
      temp = ((SBOX[(temp >>> 16) & 0xff] << 24) |
        (SBOX[(temp >>> 8) & 0xff] << 16) |
        (SBOX[temp & 0xff] << 8) |
        SBOX[temp >>> 24]) >>> 0;
      temp = (temp ^ (rcon << 24)) >>> 0;
      rcon = xtime(rcon);
    } else if (nk > 6 && i % nk === 4) {
      temp = ((SBOX[(temp >>> 24) & 0xff] << 24) |
        (SBOX[(temp >>> 16) & 0xff] << 16) |
        (SBOX[(temp >>> 8) & 0xff] << 8) |
        SBOX[temp & 0xff]) >>> 0;
    }
    words[i] = (words[i - nk] ^ temp) >>> 0;
  }
  return { rounds, words };
}

/** @param {Uint8Array} state @param {Uint32Array} words @param {number} round */
function addRoundKey(state, words, round) {
  for (let column = 0; column < 4; column++) {
    const word = words[round * 4 + column];
    const base = column * 4;
    state[base] ^= (word >>> 24) & 0xff;
    state[base + 1] ^= (word >>> 16) & 0xff;
    state[base + 2] ^= (word >>> 8) & 0xff;
    state[base + 3] ^= word & 0xff;
  }
}

/** @param {Uint8Array} state */
function subBytes(state) {
  for (let i = 0; i < 16; i++) state[i] = SBOX[state[i]];
}

/** @param {Uint8Array} state */
function invSubBytes(state) {
  for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]];
}

/** @param {Uint8Array} state */
function shiftRows(state) {
  const copy = state.slice();
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      state[row + column * 4] = copy[row + ((column + row) % 4) * 4];
    }
  }
}

/** @param {Uint8Array} state */
function invShiftRows(state) {
  const copy = state.slice();
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      state[row + column * 4] = copy[row + ((column - row + 4) % 4) * 4];
    }
  }
}

/** @param {Uint8Array} state */
function mixColumns(state) {
  for (let column = 0; column < 4; column++) {
    const base = column * 4;
    const a0 = state[base];
    const a1 = state[base + 1];
    const a2 = state[base + 2];
    const a3 = state[base + 3];
    state[base] = MUL2[a0] ^ MUL3[a1] ^ a2 ^ a3;
    state[base + 1] = a0 ^ MUL2[a1] ^ MUL3[a2] ^ a3;
    state[base + 2] = a0 ^ a1 ^ MUL2[a2] ^ MUL3[a3];
    state[base + 3] = MUL3[a0] ^ a1 ^ a2 ^ MUL2[a3];
  }
}

/** @param {Uint8Array} state */
function invMixColumns(state) {
  for (let column = 0; column < 4; column++) {
    const base = column * 4;
    const a0 = state[base];
    const a1 = state[base + 1];
    const a2 = state[base + 2];
    const a3 = state[base + 3];
    state[base] = MUL14[a0] ^ MUL11[a1] ^ MUL13[a2] ^ MUL9[a3];
    state[base + 1] = MUL9[a0] ^ MUL14[a1] ^ MUL11[a2] ^ MUL13[a3];
    state[base + 2] = MUL13[a0] ^ MUL9[a1] ^ MUL14[a2] ^ MUL11[a3];
    state[base + 3] = MUL11[a0] ^ MUL13[a1] ^ MUL9[a2] ^ MUL14[a3];
  }
}

/**
 * @param {{rounds: number, words: Uint32Array}} schedule
 * @param {Uint8Array} input
 * @returns {Uint8Array}
 */
function encryptBlock(schedule, input) {
  const state = Uint8Array.from(input);
  addRoundKey(state, schedule.words, 0);
  for (let round = 1; round < schedule.rounds; round++) {
    subBytes(state);
    shiftRows(state);
    mixColumns(state);
    addRoundKey(state, schedule.words, round);
  }
  subBytes(state);
  shiftRows(state);
  addRoundKey(state, schedule.words, schedule.rounds);
  return state;
}

/**
 * @param {{rounds: number, words: Uint32Array}} schedule
 * @param {Uint8Array} input
 * @returns {Uint8Array}
 */
function decryptBlock(schedule, input) {
  const state = Uint8Array.from(input);
  addRoundKey(state, schedule.words, schedule.rounds);
  for (let round = schedule.rounds - 1; round > 0; round--) {
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, schedule.words, round);
    invMixColumns(state);
  }
  invShiftRows(state);
  invSubBytes(state);
  addRoundKey(state, schedule.words, 0);
  return state;
}

/** @param {bigint} x @param {bigint} y @returns {bigint} */
function gf128Mul(x, y) {
  let product = 0n;
  let value = y;
  for (let i = 0; i < 128; i++) {
    if ((x >> BigInt(127 - i)) & 1n) product ^= value;
    value = (value & 1n) ? ((value >> 1n) ^ R128) : (value >> 1n);
  }
  return product;
}

/** @param {Uint8Array} bytes @returns {bigint} */
function blockToBig(bytes) {
  return readBigBE(bytes, 0, 16);
}

/** @param {bigint} value @returns {Uint8Array} */
function bigToBlock(value) {
  return writeBigBE(value & MASK128, 16);
}

/** @param {bigint} h @param {Uint8Array} aad @param {Uint8Array} ciphertext @returns {bigint} */
function ghash(h, aad, ciphertext) {
  let acc = 0n;
  const block = new Uint8Array(16);
  for (let offset = 0; offset < aad.length; offset += 16) {
    block.fill(0);
    block.set(aad.subarray(offset, offset + 16));
    acc = gf128Mul(acc ^ blockToBig(block), h);
  }
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    block.fill(0);
    block.set(ciphertext.subarray(offset, offset + 16));
    acc = gf128Mul(acc ^ blockToBig(block), h);
  }
  const lengths = new Uint8Array(16);
  writeBigBEAt(lengths, BigInt(aad.length) * 8n, 0, 8);
  writeBigBEAt(lengths, BigInt(ciphertext.length) * 8n, 8, 8);
  return gf128Mul(acc ^ blockToBig(lengths), h);
}

/** @param {bigint} h @param {Uint8Array} iv @returns {bigint} */
function initialCounter(h, iv) {
  if (iv.length === 12) {
    return (readBigBE(iv, 0, 12) << 32n) | 1n;
  }
  let acc = 0n;
  const block = new Uint8Array(16);
  for (let offset = 0; offset < iv.length; offset += 16) {
    block.fill(0);
    block.set(iv.subarray(offset, offset + 16));
    acc = gf128Mul(acc ^ blockToBig(block), h);
  }
  const lengths = new Uint8Array(16);
  writeBigBEAt(lengths, BigInt(iv.length) * 8n, 8, 8);
  return gf128Mul(acc ^ blockToBig(lengths), h);
}

/**
 * @param {{rounds: number, words: Uint32Array}} schedule
 * @param {bigint} counter
 * @param {Uint8Array} input
 * @returns {Uint8Array}
 */
function ctrCrypt(schedule, counter, input) {
  const out = new Uint8Array(input.length);
  let current = counter;
  for (let offset = 0; offset < input.length; offset += 16) {
    current = (current & HIGH_MASK) | ((current + 1n) & LOW32);
    const stream = encryptBlock(schedule, writeBigBE(current, 16));
    const end = offset + 16 < input.length ? offset + 16 : input.length;
    for (let i = offset; i < end; i++) out[i] = input[i] ^ stream[i - offset];
  }
  return out;
}

/**
 * @param {any} key
 * @param {any} iv
 * @param {any} plaintext
 * @param {any} [aad]
 * @returns {{ciphertext: Uint8Array, tag: Uint8Array}}
 */
export function aesGcmEncrypt(key, iv, plaintext, aad = EMPTY) {
  const keyBytes = toBytes(key);
  const ivBytes = toBytes(iv);
  const data = toBytes(plaintext);
  const additional = toBytes(aad);
  const schedule = expandKey(keyBytes);
  const h = blockToBig(encryptBlock(schedule, new Uint8Array(16)));
  const j0 = initialCounter(h, ivBytes);
  const ciphertext = ctrCrypt(schedule, j0, data);
  const tag = bigToBlock(ghash(h, additional, ciphertext) ^
    blockToBig(encryptBlock(schedule, writeBigBE(j0 & MASK128, 16))));
  return { ciphertext, tag };
}

/**
 * @param {any} key
 * @param {any} iv
 * @param {any} ciphertext
 * @param {any} tag
 * @param {any} [aad]
 * @returns {Uint8Array}
 */
export function aesGcmDecrypt(key, iv, ciphertext, tag, aad = EMPTY) {
  const keyBytes = toBytes(key);
  const ivBytes = toBytes(iv);
  const data = toBytes(ciphertext);
  const received = toBytes(tag);
  const additional = toBytes(aad);
  if (received.length !== 16) throw new Error('aesGcmDecrypt: tag must be 16 bytes');

  const schedule = expandKey(keyBytes);
  const h = blockToBig(encryptBlock(schedule, new Uint8Array(16)));
  const j0 = initialCounter(h, ivBytes);
  const expected = bigToBlock(ghash(h, additional, data) ^
    blockToBig(encryptBlock(schedule, writeBigBE(j0 & MASK128, 16))));
  if (!bytesEqual(expected, received)) {
    throw new Error('aesGcmDecrypt: authentication failed');
  }
  return ctrCrypt(schedule, j0, data);
}

/**
 * Encrypt one 16-byte block with raw AES (ECB is the caller's responsibility).
 * @param {any} key 16, 24 or 32 bytes
 * @param {any} block 16 bytes
 * @returns {Uint8Array}
 */
export function aesEncryptBlock(key, block) {
  const input = toBytes(block);
  if (input.length !== 16) throw new RangeError('aesEncryptBlock: block must be 16 bytes');
  return encryptBlock(expandKey(toBytes(key)), input);
}

/**
 * Decrypt one 16-byte block with raw AES.
 * @param {any} key 16, 24 or 32 bytes
 * @param {any} block 16 bytes
 * @returns {Uint8Array}
 */
export function aesDecryptBlock(key, block) {
  const input = toBytes(block);
  if (input.length !== 16) throw new RangeError('aesDecryptBlock: block must be 16 bytes');
  return decryptBlock(expandKey(toBytes(key)), input);
}

/**
 * AES-CMAC (RFC 4493). The key may be 16, 24 or 32 bytes; the returned tag is
 * always 16 bytes. This is the MIC algorithm used by RSNA key descriptor
 * version 3 and by several 802.11 management frame protection suites.
 *
 * @param {any} key
 * @param {any} message
 * @returns {Uint8Array}
 */
export function aesCmac(key, message) {
  const schedule = expandKey(toBytes(key));
  const data = toBytes(message);
  const zero = new Uint8Array(16);
  const l = blockToBig(encryptBlock(schedule, zero));
  const subkey = (value) => ((value << 1n) & MASK128) ^
    ((value & (1n << 127n)) !== 0n ? 0x87n : 0n);
  const k1 = subkey(l);
  const k2 = subkey(k1);

  const blockCount = data.length === 0 ? 1 : ((data.length + 15) >> 4);
  const complete = data.length !== 0 && (data.length & 15) === 0;
  let chain = 0n;
  for (let i = 0; i < blockCount - 1; i++) {
    chain = blockToBig(encryptBlock(schedule, bigToBlock(
      chain ^ blockToBig(data.subarray(i * 16, i * 16 + 16)))));
  }

  const lastOffset = (blockCount - 1) * 16;
  const last = new Uint8Array(16);
  last.set(data.subarray(lastOffset, lastOffset + 16));
  if (!complete) {
    last[data.length - lastOffset] = 0x80;
  }
  const keyed = blockToBig(last) ^ (complete ? k1 : k2);
  return bigToBlock(blockToBig(encryptBlock(schedule, bigToBlock(chain ^ keyed))));
}

const KEY_WRAP_IV = 0xa6a6a6a6a6a6a6a6n;
const MASK64 = 0xffffffffffffffffn;

/**
 * AES Key Wrap (RFC 3394). `plaintext` must be a non-empty multiple of 8 bytes
 * and at least 16 bytes; the result is eight bytes longer than the input.
 *
 * @param {any} key key-encryption key
 * @param {any} plaintext
 * @returns {Uint8Array}
 */
export function aesKeyWrap(key, plaintext) {
  const kek = toBytes(key);
  const data = toBytes(plaintext);
  if (data.length < 16 || (data.length & 7) !== 0) {
    throw new RangeError('aesKeyWrap: plaintext must be at least 16 bytes and a multiple of 8');
  }
  const schedule = expandKey(kek);
  const n = data.length >> 3;
  const blocks = new Array(n);
  for (let i = 0; i < n; i++) blocks[i] = readBigBE(data, i * 8, 8);
  let a = KEY_WRAP_IV;
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const input = new Uint8Array(16);
      writeBigBEAt(input, a, 0, 8);
      writeBigBEAt(input, blocks[i], 8, 8);
      const b = blockToBig(encryptBlock(schedule, input));
      a = ((b >> 64n) ^ BigInt(n * j + i + 1)) & MASK64;
      blocks[i] = b & MASK64;
    }
  }
  const out = new Uint8Array(data.length + 8);
  writeBigBEAt(out, a, 0, 8);
  for (let i = 0; i < n; i++) writeBigBEAt(out, blocks[i], 8 + i * 8, 8);
  return out;
}

/**
 * AES Key Unwrap (RFC 3394). Throws when the integrity check fails.
 * @param {any} key key-encryption key
 * @param {any} ciphertext
 * @returns {Uint8Array}
 */
export function aesKeyUnwrap(key, ciphertext) {
  const kek = toBytes(key);
  const data = toBytes(ciphertext);
  if (data.length < 24 || (data.length & 7) !== 0) {
    throw new RangeError('aesKeyUnwrap: ciphertext must be at least 24 bytes and a multiple of 8');
  }
  const schedule = expandKey(kek);
  const n = (data.length >> 3) - 1;
  let a = readBigBE(data, 0, 8);
  const blocks = new Array(n);
  for (let i = 0; i < n; i++) blocks[i] = readBigBE(data, 8 + i * 8, 8);
  for (let j = 5; j >= 0; j--) {
    for (let i = n - 1; i >= 0; i--) {
      const input = new Uint8Array(16);
      writeBigBEAt(input, (a ^ BigInt(n * j + i + 1)) & MASK64, 0, 8);
      writeBigBEAt(input, blocks[i], 8, 8);
      const b = blockToBig(decryptBlock(schedule, input));
      a = b >> 64n;
      blocks[i] = b & MASK64;
    }
  }
  if (a !== KEY_WRAP_IV) throw new Error('aesKeyUnwrap: integrity check failed');
  const out = new Uint8Array(n * 8);
  for (let i = 0; i < n; i++) writeBigBEAt(out, blocks[i], i * 8, 8);
  return out;
}
