/**
 * Modular arithmetic and bigint/byte conversion shared by the crypto modules.
 *
 * RSA, ECDSA and X25519 all reduce products modulo a large prime and encode
 * fixed-width integers, so the operations live here once. Byte conversions are
 * big-endian unless the name ends in `LE`; fixed-width encoders throw when the
 * value does not fit instead of silently truncating.
 */

import { toBytes } from './bytes.js';

/** @param {bigint} value @param {bigint} modulus @returns {bigint} */
export function mod(value, modulus) {
  const result = value % modulus;
  return result < 0n ? result + modulus : result;
}

/** @param {bigint} base @param {bigint} exponent @param {bigint} modulus @returns {bigint} */
export function modPow(base, exponent, modulus) {
  let result = 1n;
  let value = mod(base, modulus);
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus;
    value = (value * value) % modulus;
    power >>= 1n;
  }
  return result;
}

/** @param {bigint} value @param {bigint} modulus @returns {bigint} */
export function modInverse(value, modulus) {
  let oldR = mod(value, modulus);
  let r = modulus;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    const nextR = oldR - q * r;
    const nextS = oldS - q * s;
    oldR = r;
    r = nextR;
    oldS = s;
    s = nextS;
  }
  if (oldR !== 1n) throw new Error('bigint: value has no modular inverse');
  return mod(oldS, modulus);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes @returns {bigint} */
export function bytesToBigInt(bytes) {
  const data = toBytes(bytes);
  let value = 0n;
  for (let i = 0; i < data.length; i++) value = (value << 8n) | BigInt(data[i]);
  return value;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes @returns {bigint} */
export function bytesToBigIntLE(bytes) {
  const data = toBytes(bytes);
  let value = 0n;
  for (let i = data.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[i]);
  return value;
}

/**
 * @param {bigint|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} value
 * @param {number} [length]
 * @returns {Uint8Array}
 */
export function bigIntToBytes(value, length) {
  if (typeof value !== 'bigint') return toBytes(value);
  if (value < 0n) throw new RangeError('bigIntToBytes: negative value');
  const parts = [];
  let current = value;
  while (current > 0n) {
    parts.push(Number(current & 0xffn));
    current >>= 8n;
  }
  parts.reverse();
  if (length == null) return parts.length === 0 ? Uint8Array.of(0) : Uint8Array.from(parts);
  if (parts.length > length) throw new RangeError('bigIntToBytes: value does not fit');
  const out = new Uint8Array(length);
  out.set(parts, length - parts.length);
  return out;
}

/** @param {bigint} value @param {number} length @returns {Uint8Array} */
export function bigIntToBytesLE(value, length) {
  const out = new Uint8Array(length);
  let current = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(current & 0xffn);
    current >>= 8n;
  }
  if (current !== 0n) throw new RangeError('bigIntToBytesLE: value does not fit');
  return out;
}
