/**
 * Bit-depth quantisation and dithering.
 *
 * A display with `b` bits per channel can show `2^b` codes per channel, so the
 * smallest representable difference is `1 / (2^b - 1)`. Two things follow:
 *
 * - Encoding matters as much as the count. sRGB's piecewise transfer function
 *   (and PQ for HDR) spreads codes roughly evenly in perceptual steps, which is
 *   why 8 bits is usually enough in SDR and 10 bits is enough for HDR. Linear
 *   8-bit storage would band badly in the shadows with the same 256 codes.
 * - A gradient bands when adjacent codes are more than about one
 *   just-noticeable difference apart. Dithering trades that static banding for
 *   noise the eye integrates away: ordered (Bayer) patterns, hashed white
 *   noise, frame-varying noise, or error diffusion.
 *
 * Everything here works on normalised `[0, 1]` components, like
 * `color.js`. `channelCode`/`codeToChannel` are the integer view;
 * `quantizeChannel` is the rounding view; `ditherPlane` is the 2D
 * error-diffusion pass.
 *
 * There is deliberately no blue-noise generator. A real blue-noise mask is a
 * large optimised texture, not a formula; inventing a small one and calling it
 * blue noise would be a lie. Ordered, hashed white noise and error diffusion
 * are the honest dependency-free options, and all three are here.
 *
 * Signal-to-quantisation-noise (`SQNR = 6.02b + 1.76 dB`) already lives in
 * `lib/phy/dsp.js#quantizationSnrDb`; this module is about the visible
 * artefacts, not the electrical one.
 */

import { normalizeColor } from './color.js';
import { GfxFormatError, GfxRangeError } from '../errors.js';
import { inRange, integer, positive } from './validate.js';

/** Largest supported channel depth. */
export const MAX_BITS = 16;

/** @param {unknown} bits @returns {number} */
function bitsGuard(bits) {
  return inRange(integer(bits, 'bits'), 1, MAX_BITS, 'bits');
}

/** @param {number} bits @returns {number} */
function levelsFor(bits) {
  return 2 ** bitsGuard(bits) - 1;
}

/**
 * Smallest representable difference at `bits` per channel.
 * @param {number} bits
 * @returns {number}
 */
export function channelStep(bits) {
  return 1 / levelsFor(bits);
}

/**
 * Quantise a normalised channel to its integer code.
 * @param {number} value `[0, 1]`
 * @param {number} bits
 * @returns {number} integer in `[0, 2^bits - 1]`
 */
export function channelCode(value, bits) {
  const levels = levelsFor(bits);
  return Math.round(inRange(value, 0, 1, 'value') * levels);
}

/**
 * Convert an integer code back to a normalised channel value.
 * @param {number} code
 * @param {number} bits
 * @returns {number}
 */
export function codeToChannel(code, bits) {
  const levels = levelsFor(bits);
  return inRange(integer(code, 'code'), 0, levels, 'code') / levels;
}

/**
 * Round a channel to the nearest representable value at `bits`.
 * @param {number} value
 * @param {number} bits
 * @returns {number}
 */
export function quantizeChannel(value, bits) {
  return codeToChannel(channelCode(value, bits), bits);
}

const BAYER_CACHE = new Map();

/**
 * Bayer index matrix, recursively `M(2n) = [[4M, 4M+2], [4M+3, 4M+1]]`.
 *
 * The entries are the permutation `0 .. n² - 1`; `bayerMatrix` turns them into
 * threshold offsets.
 *
 * @param {number} size power of two from 2 to 16
 * @returns {number[][]}
 */
export function bayerIndices(size) {
  const n = integer(size, 'size');
  if (n < 2 || n > 16 || (n & (n - 1)) !== 0) {
    throw new GfxRangeError('size must be a power of two between 2 and 16', {
      field: 'size',
      value: size,
    });
  }
  const cached = BAYER_CACHE.get(n);
  if (cached) return cached.map((row) => row.slice());
  let matrix = [[0]];
  while (matrix.length < n) {
    const size = matrix.length;
    const next = Array.from({ length: size * 2 }, () => new Array(size * 2));
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const value = 4 * matrix[y][x];
        next[y][x] = value;
        next[y][x + size] = value + 2;
        next[y + size][x] = value + 3;
        next[y + size][x + size] = value + 1;
      }
    }
    matrix = next;
  }
  BAYER_CACHE.set(n, matrix);
  return matrix.map((row) => row.slice());
}

/**
 * Bayer threshold offsets in `[-0.5, 0.5)`, ready to add to a code value.
 *
 * `offset = (index + 0.5) / n² - 0.5`. The 2×2 matrix is
 * `[-0.375, 0.125; 0.375, -0.125]`.
 *
 * @param {number} [size]
 * @returns {number[][]}
 */
export function bayerMatrix(size = 4) {
  const indices = bayerIndices(size);
  const n = indices.length;
  const count = n * n;
  return indices.map((row) => row.map((index) => (index + 0.5) / count - 0.5));
}

/**
 * Deterministic hashed noise in `[-0.5, 0.5)` for a pixel and seed.
 *
 * A 32-bit integer avalanche (the `Math.imul` mix used by xxHash-style
 * hashes). It is white noise, not blue noise: neighbouring pixels are
 * independent, so it dithers banding without forming a visible pattern.
 *
 * @param {number} x integer pixel column
 * @param {number} y integer pixel row
 * @param {number} [seed]
 * @returns {number}
 */
export function hashNoise(x, y, seed = 0) {
  const column = integer(x, 'x') | 0;
  const row = integer(y, 'y') | 0;
  const state = integer(seed, 'seed') | 0;
  let hash = Math.imul(column, 0x27d4eb2d) ^
    Math.imul(row, 0x165667b1) ^
    Math.imul(state, 0x9e3779b9);
  hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return (hash >>> 0) / 4294967296 - 0.5;
}

/**
 * Frame-varying noise in `[-0.5, 0.5)`.
 *
 * Temporal dithering works because the eye averages over time: each frame
 * picks a different threshold for the same pixel, so a static gradient never
 * settles into visible bands. `frame` must advance, normally once per
 * presented frame.
 *
 * @param {number} x
 * @param {number} y
 * @param {number} frame non-negative frame counter
 * @param {number} [seed]
 * @returns {number}
 */
export function temporalDitherOffset(x, y, frame, seed = 0) {
  const index = inRange(integer(frame, 'frame'), 0, Number.MAX_SAFE_INTEGER, 'frame');
  return hashNoise(x, y, Math.imul(index, 0x9e3779b1) ^ (integer(seed, 'seed') | 0));
}

/** Channel salt keeps R, G and B from dithering in lockstep. */
const CHANNEL_SALT = [0, 0x9e3779b1, 0x85ebca6b];

/** Distinct Bayer cell phases per RGB channel, valid for every matrix size. */
const BAYER_PHASE = [[0, 0], [1, 1], [0, 1]];

/**
 * Quantise a colour to `bits` per channel, optionally dithered.
 *
 * RGB channels are dithered; alpha is always plain-rounded. The dither offset
 * is measured in code steps, so it moves a value only near a rounding
 * boundary, which is the whole point: the average is preserved and the
 * boundary is traded for noise.
 *
 * @param {{r: number, g: number, b: number, a?: number}} color
 * @param {number} bits
 * @param {{dither?: 'none'|'ordered'|'noise'|'temporal',
 *          x?: number, y?: number, seed?: number, frame?: number,
 *          matrix?: number}} [options]
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function quantizeColor(color, bits, options = {}) {
  const source = normalizeColor(color);
  const depth = bitsGuard(bits);
  const step = 1 / levelsFor(depth);
  const mode = options.dither ?? 'none';
  if (!['none', 'ordered', 'noise', 'temporal'].includes(mode)) {
    throw new GfxFormatError(
      "dither must be 'none', 'ordered', 'noise' or 'temporal'",
      { field: 'dither', value: mode },
    );
  }
  const x = integer(options.x ?? 0, 'x');
  const y = integer(options.y ?? 0, 'y');
  const seed = integer(options.seed ?? 0, 'seed');
  const frame = inRange(integer(options.frame ?? 0, 'frame'), 0, Number.MAX_SAFE_INTEGER, 'frame');
  const matrix = mode === 'ordered' ? bayerMatrix(options.matrix ?? 4) : null;
  const size = matrix ? matrix.length : 0;

  const offsetFor = (channel) => {
    if (mode === 'none') return 0;
    if (mode === 'ordered') {
      const [phaseX, phaseY] = BAYER_PHASE[channel];
      return matrix[(y + phaseY) % size][(x + phaseX) % size];
    }
    if (mode === 'noise') {
      return hashNoise(x, y, (seed + CHANNEL_SALT[channel]) | 0);
    }
    return temporalDitherOffset(x, y, frame, CHANNEL_SALT[channel]);
  };

  const dither = (value, channel) => quantizeChannel(
    Math.max(0, Math.min(1, value + offsetFor(channel) * step)),
    depth,
  );

  return {
    r: dither(source.r, 0),
    g: dither(source.g, 1),
    b: dither(source.b, 2),
    a: quantizeChannel(source.a, depth),
  };
}

/**
 * Error-diffusion kernels, as `[dx, dy, weight]` taps.
 *
 * The weights are fractions of the current pixel's error, not normalised:
 * Floyd–Steinberg and Burkes sum to 1, while Atkinson deliberately sums to
 * 0.75 and discards the rest. That loss is a feature — it keeps Atkinson from
 * smearing error into long worms — so it is not "corrected" here.
 */
const KERNELS = {
  'floyd-steinberg': [
    [1, 0, 7 / 16],
    [-1, 1, 3 / 16],
    [0, 1, 5 / 16],
    [1, 1, 1 / 16],
  ],
  atkinson: [
    [1, 0, 1 / 8],
    [2, 0, 1 / 8],
    [-1, 1, 1 / 8],
    [0, 1, 1 / 8],
    [1, 1, 1 / 8],
    [0, 2, 1 / 8],
  ],
  burkes: [
    [1, 0, 8 / 32],
    [2, 0, 4 / 32],
    [-2, 1, 2 / 32],
    [-1, 1, 4 / 32],
    [0, 1, 8 / 32],
    [1, 1, 4 / 32],
    [2, 1, 2 / 32],
  ],
};

/** @param {unknown} kernel @returns {Array<[number, number, number]>} */
function normalizeKernel(kernel) {
  if (typeof kernel === 'string') {
    const taps = KERNELS[kernel];
    if (!taps) {
      throw new GfxFormatError(
        `unknown diffusion kernel "${kernel}"`,
        { field: 'kernel', value: kernel },
      );
    }
    return taps;
  }
  if (!Array.isArray(kernel) || kernel.length === 0) {
    throw new GfxFormatError('kernel must be a known name or a non-empty tap list', {
      field: 'kernel',
      value: kernel,
    });
  }
  let total = 0;
  const taps = kernel.map((tap, index) => {
    let dx;
    let dy;
    let weight;
    if (Array.isArray(tap) && tap.length === 3) {
      [dx, dy, weight] = tap;
    } else if (tap && typeof tap === 'object') {
      ({ dx, dy, weight } = tap);
    } else {
      throw new GfxFormatError(`kernel[${index}] must be [dx, dy, weight]`, {
        field: `kernel[${index}]`,
        value: tap,
      });
    }
    integer(dx, `kernel[${index}].dx`);
    integer(dy, `kernel[${index}].dy`);
    if (dy < 0) {
      throw new GfxRangeError(`kernel[${index}].dy must not be negative`, {
        field: `kernel[${index}].dy`,
        value: dy,
      });
    }
    if (dy === 0 && dx <= 0) {
      throw new GfxRangeError(
        `kernel[${index}] must diffuse forward (dy > 0, or dy = 0 and dx > 0)`,
        { field: `kernel[${index}]`, value: tap },
      );
    }
    positive(weight, `kernel[${index}].weight`);
    total += weight;
    return [dx, dy, weight];
  });
  if (total > 1 + 1e-9) {
    throw new GfxRangeError('kernel weights must not sum to more than 1', {
      field: 'kernel',
      value: total,
    });
  }
  return taps;
}

/**
 * Quantise a 2D plane with error diffusion.
 *
 * Each pixel is rounded at `bits`, and the residual is pushed to its neighbours
 * according to the kernel. The return value carries the integer codes, the
 * reconstructed values and the signed mean error (`input - output`), which is
 * near zero for a mean-preserving kernel like Floyd–Steinberg.
 *
 * Serpentine scanning reverses every other row, which breaks the diagonal
 * "worms" raster-order diffusion produces. It is off by default so the scan
 * order matches the source array exactly.
 *
 * @param {{values: ArrayLike<number>, width: number, height: number, bits: number,
 *          kernel?: string|Array<[number, number, number]>,
 *          serpentine?: boolean}} options
 * @returns {{codes: number[], values: number[], meanError: number}}
 */
export function ditherPlane(options = {}) {
  const { values, width, height } = options;
  if (!Array.isArray(values) && !ArrayBuffer.isView(values)) {
    throw new GfxFormatError('values must be a flat array', { field: 'values', value: values });
  }
  const w = positive(integer(width, 'width'), 'width');
  const h = positive(integer(height, 'height'), 'height');
  if (values.length !== w * h) {
    throw new GfxFormatError(`values must hold exactly ${w * h} entries`, {
      field: 'values',
      value: values.length,
    });
  }
  const depth = bitsGuard(options.bits);
  const taps = normalizeKernel(options.kernel ?? 'floyd-steinberg');
  const serpentine = options.serpentine ?? false;
  if (typeof serpentine !== 'boolean') {
    throw new GfxFormatError('serpentine must be a boolean', {
      field: 'serpentine',
      value: serpentine,
    });
  }

  const buffer = new Float64Array(w * h);
  const codes = new Array(w * h);
  const output = new Array(w * h);
  for (let index = 0; index < values.length; index += 1) {
    buffer[index] = inRange(values[index], 0, 1, `values[${index}]`);
  }

  let errorTotal = 0;
  for (let y = 0; y < h; y += 1) {
    const reverse = serpentine && (y & 1) === 1;
    for (let step = 0; step < w; step += 1) {
      const x = reverse ? w - 1 - step : step;
      const index = y * w + x;
      const original = values[index];
      const current = Math.max(0, Math.min(1, buffer[index]));
      const code = channelCode(current, depth);
      const reconstructed = codeToChannel(code, depth);
      const error = current - reconstructed;
      codes[index] = code;
      output[index] = reconstructed;
      errorTotal += original - reconstructed;
      if (error === 0) continue;
      const direction = reverse ? -1 : 1;
      for (const [dx, dy, weight] of taps) {
        const targetX = x + dx * direction;
        const targetY = y + dy;
        if (targetX < 0 || targetX >= w || targetY >= h) continue;
        buffer[targetY * w + targetX] += error * weight;
      }
    }
  }

  return { codes, values: output, meanError: errorTotal / (w * h) };
}

/**
 * How many distinct codes a normalised range spans at `bits`.
 *
 * A gradient from `from` to `to` is banded when this is small: one level is a
 * flat patch, two is one visible step, and a handful over a large area is the
 * classic "posterised" look. The maximum is `2^bits`.
 *
 * @param {number} from
 * @param {number} to
 * @param {number} bits
 * @returns {number}
 */
export function distinctLevels(from, to, bits) {
  const low = channelCode(from, bits);
  const high = channelCode(to, bits);
  return Math.abs(high - low) + 1;
}

/**
 * Re-quantise a colour from one channel depth to another.
 *
 * The intermediate value is snapped to `fromBits` first, so converting
 * 8-bit content to 4 bits does not pretend the source had more precision than
 * it did. Dithering (if requested) is applied at `toBits`.
 *
 * @param {{r: number, g: number, b: number, a?: number}} color
 * @param {number} fromBits
 * @param {number} toBits
 * @param {Parameters<typeof quantizeColor>[2]} [options]
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function requantizeColor(color, fromBits, toBits, options = {}) {
  const source = normalizeColor(color);
  const from = bitsGuard(fromBits);
  const snap = (value) => codeToChannel(channelCode(value, from), from);
  return quantizeColor({
    r: snap(source.r),
    g: snap(source.g),
    b: snap(source.b),
    a: snap(source.a),
  }, toBits, options);
}
