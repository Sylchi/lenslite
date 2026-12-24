/**
 * Pure-JS Ed25519 (RFC 8032) and X25519 (RFC 7748).
 *
 * Both use BigInt field arithmetic modulo 2^255 - 19. Ed25519 signs and
 * verifies messages; X25519 performs the Montgomery-ladder key exchange. Keys
 * are raw fixed-size `Uint8Array` values so the API matches the rest of the
 * portable stdlib.
 *
 * The arithmetic is correct but not constant-time; side-channel-sensitive
 * deployments should use a hardened implementation.
 */

import {
  bigIntToBytesLE as intToBytes, bytesToBigIntLE as bytesToInt, mod as modBig,
  modInverse, modPow as pow,
} from './bigint.js';
import { concatBytes, toBytes } from './bytes.js';
import { sha512 } from './hash.js';
import { randomBytes } from './random.js';

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n;
const D2 = (2n * D) % P;
const SQRT_M1 = 0x2b8324804fc1df0b2b4d00993dfbd7a72f431806ad2fe478c4ee1b274a0ea0b0n;
const BASE_X = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
const BASE_Y = 0x6666666666666666666666666666666666666666666666666666666666666658n;
const IDENTITY = Object.freeze({ x: 0n, y: 1n, z: 1n, t: 0n });
const BASE = Object.freeze({
  x: BASE_X,
  y: BASE_Y,
  z: 1n,
  t: (BASE_X * BASE_Y) % P,
});

/** @param {bigint} value @param {bigint} modulus @returns {bigint} */
function mod(value, modulus = P) {
  return modBig(value, modulus);
}

/** @param {bigint} value @param {bigint} modulus @returns {bigint} */
function inverse(value, modulus = P) {
  return modInverse(value, modulus);
}

/** @param {Uint8Array} bytes fixed-width little-endian integer */
function decodeScalar(bytes) {
  return bytesToInt(bytes);
}

/** @param {Uint8Array} hash */
function clamp(bytes) {
  const out = Uint8Array.from(bytes.subarray(0, 32));
  out[0] &= 248;
  out[31] &= 127;
  out[31] |= 64;
  return out;
}

/**
 * @param {{x: bigint, y: bigint, z: bigint, t: bigint}} p
 * @param {{x: bigint, y: bigint, z: bigint, t: bigint}} q
 * @returns {{x: bigint, y: bigint, z: bigint, t: bigint}}
 */
function pointAdd(p, q) {
  const a = mod((p.y - p.x) * (q.y - q.x));
  const b = mod((p.y + p.x) * (q.y + q.x));
  const c = mod(D2 * p.t * q.t);
  const d = mod(2n * p.z * q.z);
  const e = b - a;
  const f = d - c;
  const g = d + c;
  const h = b + a;
  return {
    x: mod(e * f),
    y: mod(g * h),
    t: mod(e * h),
    z: mod(f * g),
  };
}

/**
 * @param {{x: bigint, y: bigint, z: bigint, t: bigint}} p
 * @returns {{x: bigint, y: bigint, z: bigint, t: bigint}}
 */
function pointDouble(p) {
  const a = mod(p.x * p.x);
  const b = mod(p.y * p.y);
  const c = mod(2n * p.z * p.z);
  const d = mod(-a);
  const e = mod((p.x + p.y) * (p.x + p.y) - a - b);
  const g = d + b;
  const f = g - c;
  const h = d - b;
  return {
    x: mod(e * f),
    y: mod(g * h),
    t: mod(e * h),
    z: mod(f * g),
  };
}

/** @param {bigint} scalar @param {any} point @returns {any} */
function pointMul(scalar, point = BASE) {
  let result = IDENTITY;
  let addend = point;
  let value = scalar;
  while (value > 0n) {
    if (value & 1n) result = pointAdd(result, addend);
    addend = pointDouble(addend);
    value >>= 1n;
  }
  return result;
}

/** @param {any} point @returns {Uint8Array} */
function encodePoint(point) {
  const zInv = inverse(point.z);
  const x = mod(point.x * zInv);
  const y = mod(point.y * zInv);
  const out = intToBytes(y, 32);
  if (x & 1n) out[31] |= 0x80;
  return out;
}

/** @param {Uint8Array} bytes @returns {any} */
function decodePoint(bytes) {
  if (bytes.length !== 32) throw new Error('ed25519: point must be 32 bytes');
  const sign = (bytes[31] >>> 7) & 1;
  const y = bytesToInt(bytes) & ((1n << 255n) - 1n);
  if (y >= P) throw new Error('ed25519: non-canonical point');
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const target = mod(u * inverse(v));
  let x = pow(target, (P + 3n) >> 3n, P);
  if (mod(x * x - target) !== 0n) x = mod(x * SQRT_M1);
  if (mod(x * x - target) !== 0n) throw new Error('ed25519: invalid point');
  if (Number(x & 1n) !== sign) x = mod(-x);
  if (x === 0n && sign) throw new Error('ed25519: invalid point sign');
  return { x, y, z: 1n, t: mod(x * y) };
}

/**
 * Derive the raw 32-byte Ed25519 public key from a 32-byte seed.
 * @param {any} seed
 * @returns {Uint8Array}
 */
export function ed25519PublicKey(seed) {
  const secret = toBytes(seed);
  if (secret.length !== 32) throw new RangeError('ed25519: seed must be 32 bytes');
  const digest = sha512(secret);
  const scalar = decodeScalar(clamp(digest.subarray(0, 32)));
  return encodePoint(pointMul(scalar));
}

/**
 * Generate an Ed25519 key pair. `seed` is optional for deterministic tests.
 * @param {any} [seed]
 * @returns {{privateKey: Uint8Array, publicKey: Uint8Array}}
 */
export function ed25519GenerateKeyPair(seed) {
  const privateKey = seed == null ? randomBytes(32) : Uint8Array.from(toBytes(seed));
  if (privateKey.length !== 32) throw new RangeError('ed25519: seed must be 32 bytes');
  return { privateKey, publicKey: ed25519PublicKey(privateKey) };
}

/**
 * Sign a message with a 32-byte Ed25519 seed.
 * @param {any} seed
 * @param {any} message
 * @returns {Uint8Array} 64-byte signature
 */
export function ed25519Sign(seed, message) {
  const secret = toBytes(seed);
  if (secret.length !== 32) throw new RangeError('ed25519: seed must be 32 bytes');
  const data = toBytes(message);
  const digest = sha512(secret);
  const scalar = decodeScalar(clamp(digest.subarray(0, 32)));
  const prefix = digest.subarray(32);
  const publicKey = encodePoint(pointMul(scalar));

  const r = mod(bytesToInt(sha512(concatBytes(prefix, data))), L);
  const encodedR = encodePoint(pointMul(r));
  const k = mod(bytesToInt(sha512(concatBytes(encodedR, publicKey, data))), L);
  const s = mod(r + k * scalar, L);
  return concatBytes(encodedR, intToBytes(s, 32));
}

/**
 * Verify an Ed25519 signature.
 * @param {any} publicKey
 * @param {any} message
 * @param {any} signature
 * @returns {boolean}
 */
export function ed25519Verify(publicKey, message, signature) {
  const key = toBytes(publicKey);
  const sig = toBytes(signature);
  if (key.length !== 32 || sig.length !== 64) return false;
  const s = bytesToInt(sig.subarray(32));
  if (s >= L) return false;

  let a;
  let r;
  try {
    a = decodePoint(key);
    r = decodePoint(sig.subarray(0, 32));
  } catch {
    return false;
  }
  const k = mod(bytesToInt(sha512(concatBytes(sig.subarray(0, 32), key, toBytes(message)))), L);
  const left = encodePoint(pointMul(s, BASE));
  const right = encodePoint(pointAdd(r, pointMul(k, a)));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

// ------------------------------------------------------------------ X25519

/** @param {bigint} swap @param {bigint} a @param {bigint} b @returns {[bigint, bigint]} */
function cswap(swap, a, b) {
  return swap ? [b, a] : [a, b];
}

/**
 * X25519 scalar multiplication.
 * @param {any} scalar 32-byte scalar
 * @param {any} point 32-byte u-coordinate
 * @returns {Uint8Array} 32-byte shared u-coordinate
 */
export function x25519(scalar, point) {
  const secret = toBytes(scalar);
  const uBytes = toBytes(point);
  if (secret.length !== 32) throw new RangeError('x25519: scalar must be 32 bytes');
  if (uBytes.length !== 32) throw new RangeError('x25519: point must be 32 bytes');

  const k = decodeScalar(clamp(secret));
  const x1 = bytesToInt(uBytes) & ((1n << 255n) - 1n);
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;
  const a24 = 121665n;

  for (let bit = 254; bit >= 0; bit--) {
    const current = (k >> BigInt(bit)) & 1n;
    swap ^= current;
    [x2, x3] = cswap(swap, x2, x3);
    [z2, z3] = cswap(swap, z2, z3);
    swap = current;

    const a = mod(x2 + z2);
    const aa = mod(a * a);
    const b = mod(x2 - z2);
    const bb = mod(b * b);
    const e = mod(aa - bb);
    const c = mod(x3 + z3);
    const d = mod(x3 - z3);
    const da = mod(d * a);
    const cb = mod(c * b);
    x3 = mod((da + cb) * (da + cb));
    z3 = mod(x1 * (da - cb) * (da - cb));
    x2 = mod(aa * bb);
    z2 = mod(e * (aa + a24 * e));
  }

  [x2, x3] = cswap(swap, x2, x3);
  [z2, z3] = cswap(swap, z2, z3);
  return intToBytes(mod(x2 * inverse(z2)), 32);
}

/**
 * X25519 public key for a scalar.
 * @param {any} scalar
 * @returns {Uint8Array}
 */
export function x25519PublicKey(scalar) {
  const base = new Uint8Array(32);
  base[0] = 9;
  return x25519(scalar, base);
}

/**
 * Generate an X25519 key pair. `scalar` is optional for deterministic tests.
 * @param {any} [scalar]
 * @returns {{privateKey: Uint8Array, publicKey: Uint8Array}}
 */
export function x25519GenerateKeyPair(scalar) {
  const privateKey = scalar == null ? randomBytes(32) : Uint8Array.from(toBytes(scalar));
  if (privateKey.length !== 32) throw new RangeError('x25519: scalar must be 32 bytes');
  return { privateKey, publicKey: x25519PublicKey(privateKey) };
}
