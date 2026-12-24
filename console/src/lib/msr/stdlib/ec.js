/**
 * Pure-JS short-Weierstrass elliptic curves: P-256 and secp256k1.
 *
 * Provides ECDSA (RFC 6979 deterministic nonces) and ECDH. Points use Jacobian
 * coordinates internally and SEC1 uncompressed encoding at the API boundary.
 * Public keys are 65 bytes (`0x04 || X || Y`), private keys are 32-byte
 * big-endian scalars, signatures are 64-byte `R || S`.
 *
 * The arithmetic is not constant-time; use a hardened implementation for
 * side-channel-sensitive workloads.
 */

import {
  bigIntToBytes as intToBytes, bytesToBigInt as bytesToInt, mod,
  modInverse as inverse, modPow as pow,
} from './bigint.js';
import { concatBytes, toBytes } from './bytes.js';
import { hash } from './hash.js';
import { hmac } from './hmac.js';
import { randomBigInt } from './random.js';

const INFINITY = Object.freeze({ x: 0n, y: 1n, z: 0n });

const P256 = Object.freeze({
  id: 'p256',
  oid: '1.2.840.10045.3.1.7',
  size: 32,
  p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
  a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
  b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
  n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
});

const SECP256K1 = Object.freeze({
  id: 'secp256k1',
  oid: '1.3.132.0.10',
  size: 32,
  p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
  a: 0n,
  b: 7n,
  n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  gx: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  gy: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
});

export const CURVES = Object.freeze({
  p256: P256,
  'prime256v1': P256,
  secp256r1: P256,
  secp256k1: SECP256K1,
});

/** @param {string|object} curve @returns {any} */
function getCurve(curve) {
  if (curve && typeof curve === 'object') return curve;
  const found = CURVES[String(curve).toLowerCase()];
  if (!found) throw new Error(`ec: unsupported curve "${curve}"`);
  return found;
}

/** @param {any} point @param {any} curve @returns {any} */
function jacobianDouble(point, curve) {
  if (point.z === 0n || point.y === 0n) return INFINITY;
  const p = curve.p;
  const a = curve.a;
  const x = point.x;
  const y = point.y;
  const z = point.z;
  const aa = mod(x * x, p);
  const bb = mod(y * y, p);
  const cc = mod(bb * bb, p);
  const sum = mod(x + bb, p);
  const d = mod(2n * (mod(sum * sum, p) - aa - cc), p);
  const zz = mod(z * z, p);
  const e = mod(3n * aa + a * mod(zz * zz, p), p);
  const f = mod(e * e, p);
  return {
    x: mod(f - 2n * d, p),
    y: mod(e * mod(d - mod(f - 2n * d, p), p) - 8n * cc, p),
    z: mod(2n * y * z, p),
  };
}

/** @param {any} p1 @param {any} p2 @param {any} curve @returns {any} */
function jacobianAdd(p1, p2, curve) {
  if (p1.z === 0n) return p2;
  if (p2.z === 0n) return p1;
  const p = curve.p;
  const z1z1 = mod(p1.z * p1.z, p);
  const z2z2 = mod(p2.z * p2.z, p);
  const u1 = mod(p1.x * z2z2, p);
  const u2 = mod(p2.x * z1z1, p);
  const s1 = mod(p1.y * p2.z * z2z2, p);
  const s2 = mod(p2.y * p1.z * z1z1, p);
  const h = mod(u2 - u1, p);
  const r = mod(s2 - s1, p);
  if (h === 0n) return r === 0n ? jacobianDouble(p1, curve) : INFINITY;
  const hh = mod(h * h, p);
  const hhh = mod(hh * h, p);
  const v = mod(u1 * hh, p);
  const x = mod(r * r - hhh - 2n * v, p);
  return {
    x,
    y: mod(r * mod(v - x, p) - s1 * hhh, p),
    z: mod(p1.z * p2.z * h, p),
  };
}

/** @param {bigint} scalar @param {any} point @param {any} curve @returns {any} */
function scalarMul(scalar, point, curve) {
  let result = INFINITY;
  let addend = { x: point.x, y: point.y, z: 1n };
  let value = scalar;
  while (value > 0n) {
    if (value & 1n) result = jacobianAdd(result, addend, curve);
    addend = jacobianDouble(addend, curve);
    value >>= 1n;
  }
  return result;
}

/** @param {any} point @param {any} curve @returns {{x: bigint, y: bigint}} */
function toAffine(point, curve) {
  if (point.z === 0n) throw new Error('ec: point at infinity');
  const zInv = inverse(point.z, curve.p);
  const zInv2 = mod(zInv * zInv, curve.p);
  return {
    x: mod(point.x * zInv2, curve.p),
    y: mod(point.y * zInv2 * zInv, curve.p),
  };
}

/** @param {{x: bigint, y: bigint}} point @param {any} curve @returns {Uint8Array} */
function encodePoint(point, curve) {
  const size = curve.size;
  const out = new Uint8Array(1 + size * 2);
  out[0] = 0x04;
  out.set(intToBytes(point.x, size), 1);
  out.set(intToBytes(point.y, size), 1 + size);
  return out;
}

/** @param {any} value @param {any} curve @returns {{x: bigint, y: bigint}} */
function decodePoint(value, curve) {
  const bytes = toBytes(value);
  const size = curve.size;
  const p = curve.p;
  if (bytes.length === 1 + size * 2 && bytes[0] === 0x04) {
    const x = bytesToInt(bytes.subarray(1, 1 + size));
    const y = bytesToInt(bytes.subarray(1 + size));
    if (x >= p || y >= p) throw new Error('ec: coordinate out of range');
    const left = mod(y * y, p);
    const right = mod(x * x * x + curve.a * x + curve.b, p);
    if (left !== right) throw new Error('ec: point is not on the curve');
    return { x, y };
  }
  if (bytes.length === 1 + size && (bytes[0] === 0x02 || bytes[0] === 0x03)) {
    const x = bytesToInt(bytes.subarray(1));
    if (x >= p) throw new Error('ec: coordinate out of range');
    const alpha = mod(x * x * x + curve.a * x + curve.b, p);
    let y = pow(alpha, (p + 1n) >> 2n, p);
    if (mod(y * y, p) !== alpha) throw new Error('ec: invalid compressed point');
    if ((y & 1n) !== BigInt(bytes[0] & 1)) y = mod(-y, p);
    return { x, y };
  }
  throw new Error('ec: public key must be a SEC1 point (33 or 65 bytes)');
}

/** @param {any} curve @param {Uint8Array} privateKey @returns {bigint} */
function privateScalar(curve, privateKey) {
  const bytes = toBytes(privateKey);
  if (bytes.length !== curve.size) throw new RangeError('ec: private key must be 32 bytes');
  const value = bytesToInt(bytes);
  if (value < 1n || value >= curve.n) throw new RangeError('ec: private scalar out of range');
  return value;
}

/**
 * Derive an SEC1 uncompressed public key from a 32-byte private scalar.
 * @param {string|object} curve
 * @param {any} privateKey
 * @returns {Uint8Array}
 */
export function ecPublicKey(curve, privateKey) {
  const c = getCurve(curve);
  const scalar = privateScalar(c, privateKey);
  return encodePoint(toAffine(scalarMul(scalar, { x: c.gx, y: c.gy }, c), c), c);
}

/**
 * Generate an EC key pair. `privateKey` is optional for deterministic tests.
 * @param {string|object} [curve]
 * @param {any} [privateKey]
 * @returns {{privateKey: Uint8Array, publicKey: Uint8Array}}
 */
export function ecGenerateKeyPair(curve = 'p256', privateKey) {
  const c = getCurve(curve);
  let scalar;
  if (privateKey == null) {
    scalar = 1n + randomBigInt(c.n - 1n);
  } else {
    scalar = privateScalar(c, privateKey);
  }
  const key = intToBytes(scalar, c.size);
  return { privateKey: key, publicKey: ecPublicKey(c, key) };
}

/** @param {Uint8Array} bytes @param {bigint} n @returns {bigint} */
function bitsToInt(bytes, n) {
  const qlen = n.toString(2).length;
  let value = bytesToInt(bytes);
  if (bytes.length * 8 > qlen) value >>= BigInt(bytes.length * 8 - qlen);
  return value;
}

/** @param {Uint8Array} bytes @param {bigint} n @returns {Uint8Array} */
function bitsToOctets(bytes, n) {
  const qlen = n.toString(2).length;
  let value = bytesToInt(bytes);
  if (bytes.length * 8 > qlen) value >>= BigInt(bytes.length * 8 - qlen);
  value %= n;
  return intToBytes(value, (qlen + 7) >> 3);
}

/** @param {bigint} d @param {bigint} e @param {any} curve @param {string} hashName @returns {bigint} */
function deterministicK(d, e, curve, hashName) {
  const hlen = hash(hashName, new Uint8Array(0)).length;
  const x = intToBytes(d, curve.size);
  const h1 = bitsToOctets(intToBytes(e, curve.size), curve.n);
  const zero = new Uint8Array([0]);
  const one = new Uint8Array([1]);

  let v = new Uint8Array(hlen).fill(0x01);
  let k = new Uint8Array(hlen);
  k = hmac(hashName, k, concatBytes(v, zero, x, h1));
  v = hmac(hashName, k, v);
  k = hmac(hashName, k, concatBytes(v, one, x, h1));
  v = hmac(hashName, k, v);

  for (;;) {
    let t = new Uint8Array(0);
    while (t.length * 8 < curve.n.toString(2).length) t = concatBytes(t, hmac(hashName, k, v));
    const candidate = bitsToInt(t, curve.n);
    if (candidate > 0n && candidate < curve.n) return candidate;
    k = hmac(hashName, k, concatBytes(v, zero));
    v = hmac(hashName, k, v);
  }
}

/**
 * ECDSA-sign a prehashed message.
 * @param {string|object} curve
 * @param {any} privateKey 32-byte scalar
 * @param {any} digest prehashed message
 * @param {{hash?: string, k?: any}} [options]
 * @returns {Uint8Array} 64-byte `R || S`
 */
export function ecdsaSign(curve, privateKey, digest, options = {}) {
  const c = getCurve(curve);
  const d = privateScalar(c, privateKey);
  const e = bitsToInt(toBytes(digest), c.n);
  const hashName = options.hash || 'sha256';
  let k;
  if (options.k != null) {
    k = typeof options.k === 'bigint' ? options.k : bytesToInt(toBytes(options.k));
    if (k < 1n || k >= c.n) throw new RangeError('ecdsaSign: nonce out of range');
  } else {
    k = deterministicK(d, e, c, hashName);
  }

  const point = toAffine(scalarMul(k, { x: c.gx, y: c.gy }, c), c);
  const r = mod(point.x, c.n);
  if (r === 0n) throw new Error('ecdsaSign: zero r');
  const s = mod(inverse(k, c.n) * (e + r * d), c.n);
  if (s === 0n) throw new Error('ecdsaSign: zero s');
  return concatBytes(intToBytes(r, c.size), intToBytes(s, c.size));
}

/**
 * ECDSA-sign a prehashed message and expose the recovery id. Returns the
 * 64-byte r||s signature (low-s by default, as required by BIP-62/EIP-2) plus
 * `recovery`: bit 0 is the parity of R.y and bit 1 is set when R.x >= n.
 * @param {string|object} curve
 * @param {any} privateKey
 * @param {any} digest
 * @param {{hash?: string, k?: any, lowS?: boolean}} [options]
 * @returns {{signature: Uint8Array, r: Uint8Array, s: Uint8Array, recovery: number, recid: number}}
 */
export function ecdsaSignRecoverable(curve, privateKey, digest, options = {}) {
  const c = getCurve(curve);
  const d = privateScalar(c, privateKey);
  const e = bitsToInt(toBytes(digest), c.n);
  const hashName = options.hash || 'sha256';
  let k;
  if (options.k != null) {
    k = typeof options.k === 'bigint' ? options.k : bytesToInt(toBytes(options.k));
    if (k < 1n || k >= c.n) throw new RangeError('ecdsaSignRecoverable: nonce out of range');
  } else {
    k = deterministicK(d, e, c, hashName);
  }
  const point = toAffine(scalarMul(k, { x: c.gx, y: c.gy }, c), c);
  const r = mod(point.x, c.n);
  if (r === 0n) throw new Error('ecdsaSignRecoverable: zero r');
  let s = mod(inverse(k, c.n) * (e + r * d), c.n);
  if (s === 0n) throw new Error('ecdsaSignRecoverable: zero s');
  let recovery = Number(point.y & 1n);
  if (point.x >= c.n) recovery |= 2;
  if (options.lowS !== false && s > (c.n >> 1n)) {
    s = c.n - s;
    recovery ^= 1;
  }
  const rb = intToBytes(r, c.size);
  const sb = intToBytes(s, c.size);
  return {
    signature: concatBytes(rb, sb),
    r: rb,
    s: sb,
    recovery,
    recid: recovery,
  };
}

/**
 * Verify an ECDSA signature over a prehashed message.
 * @param {string|object} curve
 * @param {any} publicKey SEC1 uncompressed or compressed point
 * @param {any} digest prehashed message
 * @param {any} signature 64-byte `R || S`
 * @returns {boolean}
 */
export function ecdsaVerify(curve, publicKey, digest, signature) {
  try {
    const c = getCurve(curve);
    const sig = toBytes(signature);
    if (sig.length !== c.size * 2) return false;
    const r = bytesToInt(sig.subarray(0, c.size));
    const s = bytesToInt(sig.subarray(c.size));
    if (r < 1n || r >= c.n || s < 1n || s >= c.n) return false;

    const q = decodePoint(publicKey, c);
    const e = bitsToInt(toBytes(digest), c.n);
    const w = inverse(s, c.n);
    const u1 = mod(e * w, c.n);
    const u2 = mod(r * w, c.n);
    const point = toAffine(
      jacobianAdd(
        scalarMul(u1, { x: c.gx, y: c.gy }, c),
        scalarMul(u2, q, c),
        c,
      ),
      c,
    );
    return mod(point.x, c.n) === r;
  } catch {
    return false;
  }
}

/**
 * ECDH: multiply an SEC1 public key by a private scalar.
 * @param {string|object} curve
 * @param {any} privateKey
 * @param {any} publicKey
 * @returns {Uint8Array} X coordinate, fixed-width
 */
export function ecdh(curve, privateKey, publicKey) {
  const c = getCurve(curve);
  const d = privateScalar(c, privateKey);
  const q = decodePoint(publicKey, c);
  const shared = toAffine(scalarMul(d, q, c), c);
  return intToBytes(shared.x, c.size);
}

export { getCurve };
