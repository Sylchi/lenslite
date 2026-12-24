/**
 * Pure-JS `libm`-style math helpers.
 *
 * The implementations use only arithmetic, comparisons and typed-array bit
 * access; they do not call `Math.*`. That makes the module useful as the math
 * layer of a standard library that is itself compiled rather than borrowed.
 *
 * Accuracy is tuned for ordinary double-precision use. The trigonometric
 * reductions are exact for moderate arguments; very large arguments lose
 * precision in the same way a simple `x - k*2π` reduction does.
 */

import { fillWithEntropy } from '../platform/entropy.js';

export const PI = 3.141592653589793;
export const E = 2.718281828459045;
export const LN2 = 0.6931471805599453;
export const LN10 = 2.302585092994046;
export const LOG2E = 1.4426950408889634;
export const LOG10E = 0.4342944819032518;
export const SQRT2 = 1.4142135623730951;
export const SQRT1_2 = 0.7071067811865476;
export const TWO_PI = 6.283185307179586;
export const HALF_PI = 1.5707963267948966;
export const QUARTER_PI = 0.7853981633974483;
export const TAN_PI_8 = 0.41421356237309503;

const scratch = new DataView(new ArrayBuffer(8));
const f32 = new Float32Array(1);

/** @param {number} x */
function highWord(x) {
  scratch.setFloat64(0, x, false);
  return scratch.getUint32(0, false);
}

/** @param {number} x */
function lowWord(x) {
  scratch.setFloat64(0, x, false);
  return scratch.getUint32(4, false);
}

/** @param {number} hi @param {number} lo */
function fromWords(hi, lo) {
  scratch.setUint32(0, hi, false);
  scratch.setUint32(4, lo, false);
  return scratch.getFloat64(0, false);
}

/** @param {number} x */
export function isNaNValue(x) {
  return x !== x;
}

/** @param {number} x */
export function isFiniteValue(x) {
  return x === x && x !== Infinity && x !== -Infinity;
}

/** @param {number} x */
export function isInteger(x) {
  return isFiniteValue(x) && x === trunc(x);
}

/**
 * Multiply by an exact power of two.
 * @param {number} x
 * @param {number} exponent
 * @returns {number}
 */
export function ldexp(x, exponent) {
  if (x === 0 || x !== x || x === Infinity || x === -Infinity) return x;
  let value = x;
  let n = trunc(exponent) | 0;
  while (n > 1023) {
    value *= pow2i(1023);
    n -= 1023;
    if (value === Infinity || value === -Infinity) return value;
  }
  while (n < -1022) {
    value *= pow2i(-1022);
    n += 1022;
    if (value === 0) return value;
  }
  return value * pow2i(n);
}

/**
 * @param {number} exponent
 * @returns {number} 2 ** exponent
 */
function pow2i(exponent) {
  const e = exponent | 0;
  if (e > 1023) return Infinity;
  if (e < -1074) return 0;
  if (e >= -1022) return fromWords((e + 1023) << 20, 0);
  const bit = e + 1074;
  if (bit < 32) return fromWords(0, 1 << bit);
  return fromWords(1 << (bit - 32), 0);
}

/**
 * Split a double into a mantissa in [1, 2) and an integer exponent.
 * @param {number} x
 * @returns {{m: number, e: number}}
 */
export function frexp(x) {
  if (x === 0 || x !== x || x === Infinity || x === -Infinity) return { m: x, e: 0 };
  const hi = highWord(x);
  const biased = (hi >>> 20) & 0x7ff;
  if (biased === 0) {
    const r = frexp(x * 18014398509481984);
    r.e -= 54;
    return r;
  }
  if (biased === 0x7ff) return { m: x, e: 0 };
  const m = fromWords((hi & 0x800fffff) | 0x3fe00000, lowWord(x));
  return { m, e: biased - 1022 };
}

/** @param {number} x @returns {number} */
export function abs(x) {
  if (x === 0) return 0;
  return x < 0 ? -x : x;
}

/** @param {number} x @returns {number} */
export function sign(x) {
  if (x !== x) return x;
  if (x === 0) return x;
  return x < 0 ? -1 : 1;
}

/** @param {number} a @returns {number} */
export function floor(a) {
  if (a !== a || a === Infinity || a === -Infinity) return a;
  if (a === 0) return a;
  const magnitude = a < 0 ? -a : a;
  if (magnitude >= 4503599627370496) return a;
  const whole = magnitude - (magnitude % 1);
  if (a > 0) return whole;
  return whole === magnitude ? -whole : -(whole + 1);
}

/** @param {number} a @returns {number} */
export function ceil(a) {
  if (a !== a || a === Infinity || a === -Infinity) return a;
  return -floor(-a);
}

/** @param {number} a @returns {number} */
export function trunc(a) {
  if (a !== a || a === Infinity || a === -Infinity) return a;
  if (a === 0) return a;
  return a < 0 ? -floor(-a) : floor(a);
}

/** @param {number} a @returns {number} */
export function round(a) {
  if (a !== a || a === Infinity || a === -Infinity) return a;
  if (a === 0) return a;
  if (a < 0 && a >= -0.5) return -0;
  return floor(a + 0.5);
}

/** @param {number} x @returns {number} */
export function sqrt(x) {
  if (x !== x || x < 0) return NaN;
  if (x === 0 || x === Infinity) return x;
  const parts = frexp(x);
  let m = parts.m;
  let e = parts.e;
  if (e & 1) {
    m *= 2;
    e -= 1;
  }
  let y = (m + 1) * 0.5;
  for (let i = 0; i < 6; i++) y = (y + m / y) * 0.5;
  return ldexp(y, e / 2);
}

/** @param {number} x @returns {number} */
export function cbrt(x) {
  if (x !== x || x === 0 || x === Infinity || x === -Infinity) return x;
  const negative = x < 0;
  const parts = frexp(negative ? -x : x);
  let m = parts.m;
  let e = parts.e;
  let rem = e % 3;
  if (rem < 0) rem += 3;
  const scaled = e - rem;
  m *= pow2i(rem);
  let y = m > 4 ? 1.7 : 1.2;
  for (let i = 0; i < 8; i++) y = (2 * y + m / (y * y)) / 3;
  const result = ldexp(y, scaled / 3);
  return negative ? -result : result;
}

/** @param {number} x @returns {number} */
export function exp(x) {
  if (x !== x) return NaN;
  if (x === Infinity) return Infinity;
  if (x === -Infinity) return 0;
  if (x > 709.782712893384) return Infinity;
  if (x < -745.1332191019411) return 0;
  const k = round(x / LN2);
  const r = x - k * LN2;
  let term = 1;
  let sum = 1;
  for (let i = 1; i < 20; i++) {
    term *= r / i;
    sum += term;
  }
  return ldexp(sum, k);
}

/** @param {number} x @returns {number} */
export function log(x) {
  if (x !== x || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  if (x === 1) return 0;
  const parts = frexp(x);
  const m = parts.m;
  const s = (m - 1) / (m + 1);
  const s2 = s * s;
  let term = s;
  let sum = s;
  for (let i = 3; i <= 61; i += 2) {
    term *= s2;
    sum += term / i;
  }
  return parts.e * LN2 + 2 * sum;
}

/** @param {number} x @returns {number} */
export function log2(x) {
  if (!(x > 0)) return x === 0 ? -Infinity : NaN;
  if (x === Infinity) return Infinity;
  if (x === 1) return 0;
  const parts = frexp(x);
  // Exact powers of two must produce exact integer exponents: callers use
  // log2(size) as a loop bound for radix-2 bit reversal.
  if (parts.m === 0.5) return parts.e - 1;
  return log(x) / LN2;
}

/** @param {number} x @returns {number} */
export function log10(x) {
  if (!(x > 0)) return x === 0 ? -Infinity : NaN;
  if (x === Infinity) return Infinity;
  if (x === 1) return 0;
  // Match the conventional exact results at powers of ten (log10(10) === 1).
  let power = 1;
  for (let e = 1; e <= 308; e += 1) {
    power *= 10;
    if (power === x) return e;
    if (power > x) break;
  }
  power = 1;
  for (let e = -1; e >= -323; e -= 1) {
    power /= 10;
    if (power === x) return e;
    if (power < x) break;
  }
  return log(x) / LN10;
}

/** @param {number} x @returns {number} */
export function expm1(x) {
  if (x === 0) return x;
  const ax = abs(x);
  if (ax < 1e-5) {
    let term = x;
    let sum = x;
    for (let i = 2; i <= 8; i++) {
      term *= x / i;
      sum += term;
    }
    return sum;
  }
  return exp(x) - 1;
}

/** @param {number} x @returns {number} */
export function log1p(x) {
  if (x === 0) return x;
  if (x <= -1) return x === -1 ? -Infinity : NaN;
  if (abs(x) < 1e-4) {
    let term = x;
    let sum = 0;
    for (let i = 1; i <= 12; i++) {
      sum += term / i;
      term *= -x;
    }
    return sum;
  }
  return log(1 + x);
}

/** @param {number} x @param {number} y @returns {number} */
export function pow(x, y) {
  if (y !== y) return NaN;
  if (y === 0) return 1;
  if (x !== x) return NaN;
  if (y === Infinity || y === -Infinity) {
    const ax = abs(x);
    if (ax === 1) return NaN;
    if (y === Infinity) return ax > 1 ? Infinity : 0;
    return ax > 1 ? 0 : Infinity;
  }
  if (x === 1) return 1;
  if (x === -1) return isInteger(y) ? (isOddInteger(y) ? -1 : 1) : NaN;
  if (x === 0) {
    if (y > 0) return 0;
    return Infinity;
  }
  if (isInteger(y)) {
    let n = y;
    let base = x;
    let invert = false;
    if (n < 0) {
      n = -n;
      invert = true;
    }
    let result = 1;
    while (n > 0) {
      if (n % 2 >= 1) result *= base;
      base *= base;
      n = floor(n / 2);
    }
    return invert ? 1 / result : result;
  }
  if (x < 0) return NaN;
  return exp(y * log(x));
}

/** @param {number} x */
function isOddInteger(x) {
  return abs(x) % 2 === 1;
}

/** @param {number} r @returns {number} */
function sinPoly(r) {
  const r2 = r * r;
  let term = r;
  let sum = r;
  for (let n = 3; n <= 25; n += 2) {
    term *= -r2 / ((n - 1) * n);
    sum += term;
  }
  return sum;
}

/** @param {number} r @returns {number} */
function cosPoly(r) {
  const r2 = r * r;
  let term = 1;
  let sum = 1;
  for (let n = 2; n <= 26; n += 2) {
    term *= -r2 / ((n - 1) * n);
    sum += term;
  }
  return sum;
}

// pi/2 returned to double as three pieces: a 33-bit head and two remainders.
// Subtracting them in order preserves the low bits of `x` for arguments up to
// roughly 1e9, well beyond the range ordinary code uses directly.
const TWO_OVER_PI = 0.6366197723675814;
const PIO2_1 = 1.5707963267341256;
const PIO2_2 = 6.077100506303966e-11;
const PIO2_2T = 2.0222662487959506e-21;

/**
 * Reduce `x` modulo pi/2 into `r` with |r| <= pi/4.
 * @param {number} x
 * @returns {{q: number, r: number}}
 */
function reduceHalfPi(x) {
  const k = round(x * TWO_OVER_PI);
  const r = ((x - k * PIO2_1) - k * PIO2_2) - k * PIO2_2T;
  let q = k % 4;
  if (q < 0) q += 4;
  return { q, r };
}

/** @param {number} x @returns {number} */
export function sin(x) {
  if (x !== x || x === Infinity || x === -Infinity) return NaN;
  if (x === 0) return x;
  const { q, r } = reduceHalfPi(x);
  if (q === 0) return sinPoly(r);
  if (q === 1) return cosPoly(r);
  if (q === 2) return -sinPoly(r);
  return -cosPoly(r);
}

/** @param {number} x @returns {number} */
export function cos(x) {
  if (x !== x || x === Infinity || x === -Infinity) return NaN;
  const { q, r } = reduceHalfPi(x);
  if (q === 0) return cosPoly(r);
  if (q === 1) return -sinPoly(r);
  if (q === 2) return -cosPoly(r);
  return sinPoly(r);
}

/** @param {number} x @returns {number} */
export function tan(x) {
  if (x !== x || x === Infinity || x === -Infinity) return NaN;
  if (x === 0) return x;
  const { q, r } = reduceHalfPi(x);
  const s = sinPoly(r);
  const c = cosPoly(r);
  if (q === 0) return s / c;
  if (q === 1) return -c / s;
  if (q === 2) return s / c;
  return -c / s;
}

/** @param {number} z @returns {number} */
function atanSeries(z) {
  const z2 = z * z;
  let term = z;
  let sum = z;
  for (let n = 3; n <= 79; n += 2) {
    term *= -z2;
    sum += term / n;
  }
  return sum;
}

/** @param {number} x @returns {number} */
export function atan(x) {
  if (x !== x) return NaN;
  if (x === 0) return x;
  if (x === Infinity) return HALF_PI;
  if (x === -Infinity) return -HALF_PI;
  const ax = abs(x);
  let result;
  if (ax <= 1) {
    let z = ax;
    let offset = 0;
    if (z > TAN_PI_8) {
      z = (z - 1) / (z + 1);
      offset = QUARTER_PI;
    }
    result = offset + atanSeries(z);
  } else {
    let z = 1 / ax;
    let offset = HALF_PI;
    if (z > TAN_PI_8) {
      z = (z - 1) / (z + 1);
      offset -= QUARTER_PI;
    }
    result = offset - atanSeries(z);
  }
  return x < 0 ? -result : result;
}

/** @param {number} y @param {number} x @returns {number} */
export function atan2(y, x) {
  if (y !== y || x !== x) return NaN;
  if (y === 0) {
    const negativeZero = 1 / y === -Infinity;
    if (x >= 0 && !(x === 0 && negativeZero)) return y;
    return negativeZero ? -PI : PI;
  }
  if (x === 0) return y > 0 ? HALF_PI : -HALF_PI;
  const a = atan(y / x);
  if (x > 0) return a;
  return y > 0 ? a + PI : a - PI;
}

/** @param {number} x @returns {number} */
export function asin(x) {
  if (x !== x || x < -1 || x > 1) return NaN;
  if (x === 1) return HALF_PI;
  if (x === -1) return -HALF_PI;
  return atan2(x, sqrt(1 - x * x));
}

/** @param {number} x @returns {number} */
export function acos(x) {
  if (x !== x || x < -1 || x > 1) return NaN;
  return HALF_PI - asin(x);
}

/** @param {number} x @returns {number} */
export function sinh(x) {
  if (x === 0) return x;
  if (x !== x || x === Infinity || x === -Infinity) return x;
  const positive = exp(x);
  const negative = exp(-x);
  if (positive === Infinity) return x > 0 ? Infinity : -Infinity;
  return (positive - negative) * 0.5;
}

/** @param {number} x @returns {number} */
export function cosh(x) {
  if (x !== x || x === Infinity || x === -Infinity) return abs(x);
  const positive = exp(x);
  const negative = exp(-x);
  if (positive === Infinity) return Infinity;
  return (positive + negative) * 0.5;
}

/** @param {number} x @returns {number} */
export function tanh(x) {
  if (x !== x) return NaN;
  if (x === Infinity) return 1;
  if (x === -Infinity) return -1;
  if (x === 0) return x;
  const ax = abs(x);
  if (ax > 20) return x > 0 ? 1 : -1;
  const e2 = exp(2 * ax);
  const r = 1 - 2 / (e2 + 1);
  return x < 0 ? -r : r;
}

/** @param {...number} values @returns {number} */
export function hypot(...values) {
  let max = 0;
  for (let i = 0; i < values.length; i++) {
    const a = abs(values[i]);
    if (a > max) max = a;
  }
  if (max === Infinity) return Infinity;
  if (max === 0) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const r = values[i] / max;
    sum += r * r;
  }
  return max * sqrt(sum);
}

/** @param {number} x @param {number} y @returns {number} */
export function fmod(x, y) {
  return x % y;
}

/** @param {number} x @param {number} y @returns {number} */
export function remainder(x, y) {
  return x - round(x / y) * y;
}

/**
 * @param {number} x
 * @returns {{int: number, frac: number}}
 */
export function modf(x) {
  const whole = trunc(x);
  return { int: whole, frac: x - whole };
}

/** @param {number} x @returns {number} */
export function fround(x) {
  f32[0] = x;
  return f32[0];
}

/**
 * C-style 32-bit signed integer multiplication (the `Math.imul` contract).
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function imul(a, b) {
  const ah = (a >>> 16) & 0xffff;
  const al = a & 0xffff;
  const bh = (b >>> 16) & 0xffff;
  const bl = b & 0xffff;
  return (al * bl + ((ah * bl + al * bh) << 16)) | 0;
}

/** @param {...number} values @returns {number} */
export function max(...values) {
  let result = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== v) return NaN;
    if (v > result) result = v;
  }
  return result;
}

/** @param {...number} values @returns {number} */
export function min(...values) {
  let result = Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== v) return NaN;
    if (v < result) result = v;
  }
  return result;
}

/** @param {number} x @param {number} lo @param {number} hi @returns {number} */
export function clamp(x, lo, hi) {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

/** @param {number} degrees @returns {number} */
export function radians(degrees) {
  return degrees * (PI / 180);
}

/** @param {number} radiansValue @returns {number} */
export function degrees(radiansValue) {
  return radiansValue * (180 / PI);
}

/**
 * Install the standard `Math` namespace backed by the pure implementations in
 * this module. JavaScript allows a global to be shadowed; an ambient environment
 * normally provides `Math`, but a program compiled to native code has to
 * provide it itself. Importing this module (for its side effect) does that, so
 * every `Math.*` call in the program resolves to owned code:
 *
 *   import './libm.js';
 *   const n = Math.floor(value / 2);
 *
 * An explicit runtime seed can still be installed through {@link seedMath}.
 * Otherwise `Math.random` draws 32 bits from the declared host entropy
 * capability on every call, and fails closed when no capability is present:
 * there is no ambient `Math.random` passthrough and no deterministic fallback.
 */
let seededRandom = null;

/** Install an explicit xorshift seed as `Math.random`'s state. @param {number} seed */
export function seedMath(seed) {
  let state = Number(seed) >>> 0;
  seededRandom = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  if (globalThis.Math) globalThis.Math.random = seededRandom;
  return seededRandom;
}

(function installMath() {
  const owned = {
    E, LN2, LN10, LOG2E, LOG10E, PI, SQRT2, SQRT1_2,
    abs, acos, asin, atan, atan2, cbrt, ceil, cos, cosh, exp, expm1,
    floor, fround, hypot, imul, isFinite: isFiniteValue, isInteger,
    isNaN: isNaNValue, log, log10, log1p, log2, max, min, pow, round,
    sign, sin, sinh, sqrt, tan, tanh, trunc,
    random: () => {
      if (seededRandom) return seededRandom();
      const bits = new Uint32Array(1);
      fillWithEntropy(new Uint8Array(bits.buffer));
      return bits[0] / 0x100000000;
    },
  };
  globalThis.Math = owned;
})();
