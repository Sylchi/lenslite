/**
 * Random bytes for the portable standard library.
 *
 * There is no secure pure-JS CSPRNG: random bytes have to come from the
 * machine. This module reads the declared `entropy` capability and makes no
 * claim about how the host produces those bytes; if the embedder has not
 * installed one, the call fails instead of probing ambient globals.
 */

import { fillWithEntropy } from '../platform/entropy.js';

/**
 * Fill a new byte array from the host entropy capability.
 * @param {number} length
 * @returns {Uint8Array}
 */
export function randomBytes(length) {
  const n = Number(length) >>> 0;
  return fillWithEntropy(new Uint8Array(n));
}

/**
 * Uniform integer in `[0, bound)` using rejection sampling.
 * @param {bigint} bound
 * @returns {bigint}
 */
export function randomBigInt(bound) {
  if (bound <= 0n) throw new RangeError('randomBigInt: bound must be positive');
  const bits = bound.toString(2).length;
  const bytes = (bits + 7) >> 3;
  const excess = bytes * 8 - bits;
  for (;;) {
    const buffer = randomBytes(bytes);
    if (excess > 0) buffer[0] &= 0xff >>> excess;
    let value = 0n;
    for (let i = 0; i < bytes; i++) value = (value << 8n) | BigInt(buffer[i]);
    if (value < bound) return value;
  }
}
