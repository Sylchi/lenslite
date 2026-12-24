/**
 * Pure-JS SHA-1, SHA-256, SHA-384 and SHA-512.
 *
 * The implementation operates on `Uint8Array` and returns `Uint8Array`
 * digests. SHA-1/256 use 32-bit words; SHA-384/512 use BigInt for the 64-bit
 * word operations, which keeps the source small and portable.
 */

import {
  bytesToHex, readU32BE, readU32LE, toBytes, writeU32BE, writeU32LE,
} from './bytes.js';
import {
  keccak256, sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256,
} from './sha3.js';
import { ripemd160 } from './ripemd160.js';
import { blake2b, blake2s } from './blake2.js';

const EMPTY = new Uint8Array(0);

/** @param {number} size @param {number} block @returns {number} */
function paddedLength(size, block) {
  const remainder = size % block;
  return remainder === 0 ? size : size + block - remainder;
}

/** @param {number} x @param {number} n */
const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
/** @param {number} x @param {number} n */
const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

const MASK64 = 0xffffffffffffffffn;

/** @param {bigint} x @param {number} n */
const rotr64 = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & MASK64;

/** @param {Uint8Array} out @param {bigint} value @param {number} offset */
function writeU64BE(out, value, offset) {
  for (let i = 7; i >= 0; i--) {
    out[offset + i] = Number(value & 0xffn);
    value >>= 8n;
  }
}

/** @param {Uint8Array} bytes @param {number} offset */
function readU64BE(bytes, offset) {
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

// ------------------------------------------------------------------ MD5

// MD5 is not a security primitive; it is here because the ESP partition table
// and a handful of archive formats define their checksum over it. The
// implementation follows RFC 1321 and uses the same 32-bit word helpers as
// SHA-1.
const MD5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// floor(abs(sin(i + 1)) * 2^32), the RFC 1321 table. It is spelled out rather
// than derived at startup: `Math.sin` is a native call, and the standard
// library is plain arithmetic over bytes.
const MD5_K = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
  0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
  0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
  0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
  0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
  0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 16-byte digest
 */
export function md5(input) {
  const data = toBytes(input);
  const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  // Bit length as a 64-bit little-endian value. Byte lengths above 2^32 are
  // impossible for the inputs this compiler hashes, but the high word is
  // written correctly anyway.
  const bitsLow = (data.length << 3) >>> 0;
  const bitsHigh = (data.length / 0x20000000) | 0;
  writeU32LE(padded, padded.length - 8, bitsLow);
  writeU32LE(padded, padded.length - 4, bitsHigh);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let block = 0; block < padded.length; block += 64) {
    /** @type {number[]} */
    const words = [];
    for (let i = 0; i < 16; i++) words.push(readU32LE(padded, block + i * 4));
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const sum = (a + f + MD5_K[i] + words[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, MD5_SHIFT[i])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  writeU32LE(out, 0, a0);
  writeU32LE(out, 4, b0);
  writeU32LE(out, 8, c0);
  writeU32LE(out, 12, d0);
  return out;
}

// ---------------------------------------------------------------- SHA-1

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 20-byte digest
 */
export function sha1(input) {
  const data = toBytes(input);
  const total = paddedLength(data.length + 9, 64);
  const padded = new Uint8Array(total);
  padded.set(data);
  padded[data.length] = 0x80;
  let bits = BigInt(data.length) * 8n;
  for (let i = 0; i < 8; i++) {
    padded[total - 1 - i] = Number(bits & 0xffn);
    bits >>= 8n;
  }

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let block = 0; block < total; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = readU32BE(padded, block + i * 4);
    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f;
      let k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const tmp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = tmp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const digest = new Uint8Array(20);
  writeU32BE(digest, 0, h0);
  writeU32BE(digest, 4, h1);
  writeU32BE(digest, 8, h2);
  writeU32BE(digest, 12, h3);
  writeU32BE(digest, 16, h4);
  return digest;
}

// -------------------------------------------------------------- SHA-256

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const H256 = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const H224 = [
  0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939,
  0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4,
];

/**
 * @param {Uint8Array} data
 * @param {number[]} iv
 * @param {number} outLen
 * @returns {Uint8Array}
 */
function sha256Core(data, iv, outLen) {
  const total = paddedLength(data.length + 9, 64);
  const padded = new Uint8Array(total);
  padded.set(data);
  padded[data.length] = 0x80;
  let bits = BigInt(data.length) * 8n;
  for (let i = 0; i < 8; i++) {
    padded[total - 1 - i] = Number(bits & 0xffn);
    bits >>= 8n;
  }

  let h0 = iv[0];
  let h1 = iv[1];
  let h2 = iv[2];
  let h3 = iv[3];
  let h4 = iv[4];
  let h5 = iv[5];
  let h6 = iv[6];
  let h7 = iv[7];
  const w = new Uint32Array(64);

  for (let block = 0; block < total; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = readU32BE(padded, block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  writeU32BE(digest, 0, h0);
  writeU32BE(digest, 4, h1);
  writeU32BE(digest, 8, h2);
  writeU32BE(digest, 12, h3);
  writeU32BE(digest, 16, h4);
  writeU32BE(digest, 20, h5);
  writeU32BE(digest, 24, h6);
  writeU32BE(digest, 28, h7);
  return outLen === 32 ? digest : digest.slice(0, outLen);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 32-byte digest
 */
export function sha256(input) {
  return sha256Core(toBytes(input), H256, 32);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 28-byte digest
 */
export function sha224(input) {
  return sha256Core(toBytes(input), H224, 28);
}

// -------------------------------------------------------- SHA-384 / SHA-512

const K512 = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

const H384 = [
  0xcbbb9d5dc1059ed8n, 0x629a292a367cd507n, 0x9159015a3070dd17n, 0x152fecd8f70e5939n,
  0x67332667ffc00b31n, 0x8eb44a8768581511n, 0xdb0c2e0d64f98fa7n, 0x47b5481dbefa4fa4n,
];

const H512 = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

const H512_224 = [
  0x8c3d37c819544da2n, 0x73e1996689dcd4d6n, 0x1dfab7ae32ff9c82n, 0x679dd514582f9fcfn,
  0x0f6d2b697bd44da8n, 0x77e36f7304c48942n, 0x3f9d85a86a1d36c8n, 0x1112e6ad91d692a1n,
];

const H512_256 = [
  0x22312194fc2bf72cn, 0x9f555fa3c84c64c2n, 0x2393b86b6f53b151n, 0x963877195940eabdn,
  0x96283ee2a88effe3n, 0xbe5e1e2553863992n, 0x2b0199fc2c85b8aan, 0x0eb72ddc81c52ca2n,
];

/**
 * @param {Uint8Array} data
 * @param {bigint[]} iv
 * @param {number} outLen
 * @returns {Uint8Array}
 */
function sha512Core(data, iv, outLen) {
  const total = paddedLength(data.length + 17, 128);
  const padded = new Uint8Array(total);
  padded.set(data);
  padded[data.length] = 0x80;
  let bits = BigInt(data.length) * 8n;
  for (let i = 0; i < 16; i++) {
    padded[total - 1 - i] = Number(bits & 0xffn);
    bits >>= 8n;
  }

  let h0 = iv[0];
  let h1 = iv[1];
  let h2 = iv[2];
  let h3 = iv[3];
  let h4 = iv[4];
  let h5 = iv[5];
  let h6 = iv[6];
  let h7 = iv[7];
  const w = new Array(80);

  for (let block = 0; block < total; block += 128) {
    for (let i = 0; i < 16; i++) w[i] = readU64BE(padded, block + i * 8);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(w[i - 15], 1) ^ rotr64(w[i - 15], 8) ^ (w[i - 15] >> 7n);
      const s1 = rotr64(w[i - 2], 19) ^ rotr64(w[i - 2], 61) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14) ^ rotr64(e, 18) ^ rotr64(e, 41);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K512[i] + w[i]) & MASK64;
      const S0 = rotr64(a, 28) ^ rotr64(a, 34) ^ rotr64(a, 39);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + t1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) & MASK64;
    }
    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const digest = new Uint8Array(64);
  const words = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) writeU64BE(digest, words[i], i * 8);
  return outLen === 64 ? digest : digest.slice(0, outLen);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 48-byte digest
 */
export function sha384(input) {
  return sha512Core(toBytes(input), H384, 48);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 28-byte digest
 */
export function sha512_224(input) {
  return sha512Core(toBytes(input), H512_224, 28);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 32-byte digest
 */
export function sha512_256(input) {
  return sha512Core(toBytes(input), H512_256, 32);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array} 64-byte digest
 */
export function sha512(input) {
  return sha512Core(toBytes(input), H512, 64);
}

// --------------------------------------------------------------- helpers

/** @param {any} options @param {number} fallback @returns {number} */
function shakeLength(options, fallback) {
  if (!options) return fallback;
  if (options.outLen != null) return options.outLen;
  if (options.outputLength != null) return options.outputLength;
  return fallback;
}

/** @param {(input: any, options?: any) => Uint8Array} fn @param {number} outLen */
function fixedBlake2(fn, outLen) {
  return (input, options = {}) => fn(input, { key: options.key, outLen });
}

/** @type {Record<string, (input: any, options?: any) => Uint8Array>} */
const HASHES = {
  md5,
  sha1,
  sha224,
  sha256,
  sha384,
  sha512,
  'sha512-224': sha512_224,
  'sha512/224': sha512_224,
  sha512_224,
  'sha512-256': sha512_256,
  'sha512/256': sha512_256,
  sha512_256,
  'sha3-224': sha3_224,
  sha3_224,
  'sha3-256': sha3_256,
  sha3_256,
  'sha3-384': sha3_384,
  sha3_384,
  'sha3-512': sha3_512,
  sha3_512,
  shake128: (input, options) => shake128(input, shakeLength(options, 32)),
  shake256: (input, options) => shake256(input, shakeLength(options, 64)),
  blake2s,
  blake2s256: fixedBlake2(blake2s, 32),
  blake2b,
  blake2b512: fixedBlake2(blake2b, 64),
};

/**
 * @param {string} name
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {any} [options]
 * @returns {Uint8Array}
 */
export function hash(name, input, options = {}) {
  const fn = HASHES[String(name).toLowerCase()];
  if (!fn) throw new Error(`hash: unsupported algorithm "${name}"`);
  return fn(input, options);
}

/**
 * @param {string} name
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {any} [options]
 * @returns {string}
 */
export function hashHex(name, input, options = {}) {
  return bytesToHex(hash(name, input, options));
}

/** @param {Uint8Array} digest @returns {string} */
export function sha1Hex(digest) {
  return bytesToHex(digest);
}

/**
 * First 8 digest bytes as a big-endian integer, matching the image record
 * layout.
 * @param {Uint8Array} digest
 * @returns {bigint}
 */
export function digest64(digest) {
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(digest[i]);
  return value;
}

export {
  blake2b, blake2s, keccak256, ripemd160, sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256,
  EMPTY,
};
