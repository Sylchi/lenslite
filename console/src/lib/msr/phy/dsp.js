/**
 * DSP primitives: complex arithmetic, DFT/FFT, windows, FIR filtering,
 * resampling ratios, quantisation and reference sequences.
 *
 * Everything here is real JavaScript over plain arrays. `fft` is an iterative
 * radix-2 Cooley-Tukey transform and requires a power-of-two length; the
 * O(N²) `dft` is kept as the reference the fast path is tested against.
 *
 * The transforms use the engineering convention
 *
 *   X[k] = Σ_{n=0}^{N-1} x[n] e^{-j 2π k n / N}
 *
 * so a positive-frequency tone appears at a positive bin. `ifft` divides by N
 * and no other function normalises by length.
 */

import { PhyFormatError, PhyRangeError, PhyUnsupportedError } from '../errors.js';
import { finite, integer, integerInRange, nonEmptyArray, positive } from './validate.js';

/** @typedef {{re: number, im: number}} Complex */

/**
 * Coerce a number or I/Q pair to `{re, im}`.
 * @param {number|Complex|{i: number, q: number}} value
 * @param {string} [field]
 * @returns {Complex}
 */
export function toComplex(value, field = 'value') {
  if (typeof value === 'number') return { re: finite(value, field), im: 0 };
  if (value && typeof value === 'object') {
    const re = value.re ?? value.i;
    const im = value.im ?? value.q;
    return { re: finite(re, `${field}.re`), im: finite(im ?? 0, `${field}.im`) };
  }
  throw new PhyFormatError(`${field} must be a number or a complex value`, { field, value });
}

/**
 * @param {Complex} a @param {Complex} b @returns {Complex}
 */
export function cadd(a, b) {
  return { re: a.re + b.re, im: a.im + b.im };
}

/**
 * @param {Complex} a @param {Complex} b @returns {Complex}
 */
export function csub(a, b) {
  return { re: a.re - b.re, im: a.im - b.im };
}

/**
 * @param {Complex} a @param {Complex} b @returns {Complex}
 */
export function cmul(a, b) {
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}

/**
 * @param {Complex} a @param {Complex} b @returns {Complex}
 */
export function cdiv(a, b) {
  const denominator = b.re * b.re + b.im * b.im;
  if (denominator === 0) {
    throw new PhyRangeError('complex division by zero', { field: 'b' });
  }
  return {
    re: (a.re * b.re + a.im * b.im) / denominator,
    im: (a.im * b.re - a.re * b.im) / denominator,
  };
}

/**
 * @param {Complex} value @returns {number}
 */
export function cabs(value) {
  return Math.hypot(value.re, value.im);
}

/**
 * @param {Complex} value @returns {number} radians in (-π, π]
 */
export function carg(value) {
  return Math.atan2(value.im, value.re);
}

/**
 * @param {Complex} value @returns {Complex}
 */
export function conj(value) {
  return { re: value.re, im: -value.im };
}

/**
 * e^(j θ).
 * @param {number} radians
 * @returns {Complex}
 */
export function cexp(radians) {
  const angle = finite(radians, 'radians');
  return { re: Math.cos(angle), im: Math.sin(angle) };
}

/**
 * @param {Complex} value @param {number} factor @returns {Complex}
 */
export function cscale(value, factor) {
  const scale = finite(factor, 'factor');
  return { re: value.re * scale, im: value.im * scale };
}

/**
 * True when `value` is a power of two.
 * @param {number} value
 * @returns {boolean}
 */
export function isPowerOfTwo(value) {
  return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

/**
 * @param {number} value @returns {number}
 */
export function nextPowerOfTwo(value) {
  const size = integer(value, 'value');
  if (size < 1) return 1;
  return 2 ** Math.ceil(Math.log2(size));
}

/**
 * Direct discrete Fourier transform, O(N²).
 * @param {ReadonlyArray<number|Complex>} samples
 * @returns {Complex[]}
 */
export function dft(samples) {
  nonEmptyArray(samples, 'samples');
  const input = samples.map((value, index) => toComplex(value, `samples[${index}]`));
  const n = input.length;
  const output = new Array(n);
  for (let k = 0; k < n; k += 1) {
    let re = 0;
    let im = 0;
    for (let index = 0; index < n; index += 1) {
      const angle = (-2 * Math.PI * k * index) / n;
      const cosine = Math.cos(angle);
      const sine = Math.sin(angle);
      re += input[index].re * cosine - input[index].im * sine;
      im += input[index].re * sine + input[index].im * cosine;
    }
    output[k] = { re, im };
  }
  return output;
}

/**
 * Inverse discrete Fourier transform, O(N²).
 * @param {ReadonlyArray<number|Complex>} spectrum
 * @returns {Complex[]}
 */
export function idft(spectrum) {
  nonEmptyArray(spectrum, 'spectrum');
  const input = spectrum.map((value, index) => toComplex(value, `spectrum[${index}]`));
  const n = input.length;
  const output = new Array(n);
  for (let index = 0; index < n; index += 1) {
    let re = 0;
    let im = 0;
    for (let k = 0; k < n; k += 1) {
      const angle = (2 * Math.PI * k * index) / n;
      const cosine = Math.cos(angle);
      const sine = Math.sin(angle);
      re += input[k].re * cosine - input[k].im * sine;
      im += input[k].re * sine + input[k].im * cosine;
    }
    output[index] = { re: re / n, im: im / n };
  }
  return output;
}

/**
 * Bit-reversal permutation index.
 * @param {number} value @param {number} bits @returns {number}
 */
function bitReverse(value, bits) {
  let reversed = 0;
  let remaining = value;
  for (let index = 0; index < bits; index += 1) {
    reversed = (reversed << 1) | (remaining & 1);
    remaining >>= 1;
  }
  return reversed;
}

/**
 * Radix-2 fast Fourier transform. The length must be a power of two.
 * @param {ReadonlyArray<number|Complex>} samples
 * @returns {Complex[]}
 */
export function fft(samples) {
  nonEmptyArray(samples, 'samples');
  const n = samples.length;
  if (!isPowerOfTwo(n)) {
    throw new PhyUnsupportedError(
      `radix-2 FFT needs a power-of-two length, got ${n}; use dft() instead`,
      { length: n },
    );
  }
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let index = 0; index < n; index += 1) {
    const value = toComplex(samples[index], `samples[${index}]`);
    re[index] = value.re;
    im[index] = value.im;
  }
  const bits = Math.log2(n);
  for (let index = 0; index < n; index += 1) {
    const target = bitReverse(index, bits);
    if (target > index) {
      const tr = re[index]; re[index] = re[target]; re[target] = tr;
      const ti = im[index]; im[index] = im[target]; im[target] = ti;
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    for (let step = 0; step < half; step += 1) {
      const angle = (-2 * Math.PI * step) / size;
      const wr = Math.cos(angle);
      const wi = Math.sin(angle);
      for (let start = 0; start < n; start += size) {
        const a = start + step;
        const b = a + half;
        const tr = wr * re[b] - wi * im[b];
        const ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  const output = new Array(n);
  for (let index = 0; index < n; index += 1) output[index] = { re: re[index], im: im[index] };
  return output;
}

/**
 * Inverse radix-2 FFT.
 * @param {ReadonlyArray<number|Complex>} spectrum
 * @returns {Complex[]}
 */
export function ifft(spectrum) {
  nonEmptyArray(spectrum, 'spectrum');
  const n = spectrum.length;
  const conjugated = spectrum.map((value, index) => {
    const point = toComplex(value, `spectrum[${index}]`);
    return { re: point.re, im: -point.im };
  });
  return fft(conjugated).map((point) => ({ re: point.re / n, im: -point.im / n }));
}

/**
 * Signed frequency of each FFT bin, matching the transform convention.
 * @param {number} sampleRateHz
 * @param {number} fftSize
 * @returns {number[]}
 */
export function fftFrequencies(sampleRateHz, fftSize) {
  const rate = positive(sampleRateHz, 'sampleRateHz');
  const size = integer(fftSize, 'fftSize');
  if (!isPowerOfTwo(size)) {
    throw new PhyUnsupportedError('fftSize must be a power of two', { fftSize: size });
  }
  const frequencies = new Array(size);
  for (let bin = 0; bin < size; bin += 1) {
    frequencies[bin] = (bin <= size / 2 ? bin : bin - size) * rate / size;
  }
  return frequencies;
}

/**
 * Power spectrum |X[k]|².
 * @param {ReadonlyArray<number|Complex>} samples
 * @returns {number[]}
 */
export function powerSpectrum(samples) {
  return fft(samples).map((point) => point.re ** 2 + point.im ** 2);
}

/** Names accepted by `windowFunction`. */
export const WINDOW_NAMES = Object.freeze([
  'rectangular', 'hann', 'hamming', 'blackman', 'blackman-harris',
]);

/**
 * Window coefficients. Symmetric by default; pass `{ period: true }` for the
 * DFT-periodic variant used in filter design.
 * @param {string} name
 * @param {number} length
 * @param {{periodic?: boolean}} [options]
 * @returns {number[]}
 */
export function windowFunction(name, length, options = {}) {
  const size = positive(length, 'length');
  if (!Number.isInteger(size)) {
    throw new PhyFormatError('length must be an integer', { field: 'length', value: size });
  }
  const divisor = options.periodic ? size : Math.max(size - 1, 1);
  const coefficients = new Array(size);
  for (let index = 0; index < size; index += 1) {
    const x = (2 * Math.PI * index) / divisor;
    switch (name) {
      case 'rectangular':
        coefficients[index] = 1;
        break;
      case 'hann':
        coefficients[index] = 0.5 - 0.5 * Math.cos(x);
        break;
      case 'hamming':
        coefficients[index] = 0.54 - 0.46 * Math.cos(x);
        break;
      case 'blackman':
        coefficients[index] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
        break;
      case 'blackman-harris':
        coefficients[index] = 0.35875 - 0.48829 * Math.cos(x) +
          0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
        break;
      default:
        throw new PhyFormatError(`unknown window "${name}"`, { field: 'window', value: name });
    }
  }
  return coefficients;
}

/**
 * Normalised sinc, sin(πx)/(πx).
 * @param {number} x
 * @returns {number}
 */
export function sinc(x) {
  const value = finite(x, 'x');
  return value === 0 ? 1 : Math.sin(Math.PI * value) / (Math.PI * value);
}

/**
 * Windowed-sinc low-pass FIR design.
 *
 *   h[n] = 2 f_c/f_s · sinc(2 f_c/f_s (n - M)) · w[n],   M = (N - 1)/2
 *
 * The taps are normalised to unity DC gain.
 *
 * @param {{taps: number, cutoffHz: number, sampleRateHz: number,
 *   window?: string}} options
 * @returns {number[]}
 */
export function firLowpass(options) {
  const taps = positive(options.taps, 'taps');
  if (!Number.isInteger(taps)) {
    throw new PhyFormatError('taps must be an integer', { field: 'taps', value: taps });
  }
  const rate = positive(options.sampleRateHz, 'sampleRateHz');
  const cutoff = positive(options.cutoffHz, 'cutoffHz');
  if (cutoff >= rate / 2) {
    throw new PhyRangeError('cutoffHz must be below Nyquist', {
      field: 'cutoffHz',
      value: cutoff,
    });
  }
  const weights = windowFunction(options.window ?? 'hamming', taps);
  const center = (taps - 1) / 2;
  const normalized = (2 * cutoff) / rate;
  const coefficients = new Array(taps);
  let sum = 0;
  for (let index = 0; index < taps; index += 1) {
    const value = normalized * sinc(normalized * (index - center)) * weights[index];
    coefficients[index] = value;
    sum += value;
  }
  if (sum === 0) {
    throw new PhyRangeError('filter taps sum to zero', { field: 'cutoffHz', value: cutoff });
  }
  return coefficients.map((value) => value / sum);
}

/**
 * Linear convolution of two real sequences, full length N + M - 1.
 * @param {ReadonlyArray<number>} a
 * @param {ReadonlyArray<number>} b
 * @returns {number[]}
 */
export function convolve(a, b) {
  nonEmptyArray(a, 'a');
  nonEmptyArray(b, 'b');
  const output = new Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    const left = finite(a[i], `a[${i}]`);
    for (let j = 0; j < b.length; j += 1) {
      output[i + j] += left * finite(b[j], `b[${j}]`);
    }
  }
  return output;
}

/**
 * Causal FIR filter, same-length output.
 * @param {ReadonlyArray<number>} samples
 * @param {ReadonlyArray<number>} taps
 * @returns {number[]}
 */
export function firFilter(samples, taps) {
  nonEmptyArray(samples, 'samples');
  nonEmptyArray(taps, 'taps');
  const output = new Array(samples.length).fill(0);
  for (let index = 0; index < samples.length; index += 1) {
    let sum = 0;
    for (let tap = 0; tap < taps.length; tap += 1) {
      const position = index - tap;
      if (position >= 0) sum += taps[tap] * finite(samples[position], `samples[${position}]`);
    }
    output[index] = sum;
  }
  return output;
}

/**
 * Causal moving average over up to `length` samples.
 * @param {ReadonlyArray<number>} samples
 * @param {number} length
 * @returns {number[]}
 */
export function movingAverage(samples, length) {
  nonEmptyArray(samples, 'samples');
  const width = integerInRange(length, 1, samples.length, 'length');
  const output = new Array(samples.length);
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += finite(samples[index], `samples[${index}]`);
    if (index >= width) sum -= samples[index - width];
    output[index] = sum / Math.min(index + 1, width);
  }
  return output;
}

/**
 * Take every `factor`-th sample. No anti-alias filter is applied.
 * @param {ReadonlyArray<number>} samples
 * @param {number} factor
 * @returns {number[]}
 */
export function downsample(samples, factor) {
  nonEmptyArray(samples, 'samples');
  const step = integerInRange(factor, 1, samples.length, 'factor');
  const output = [];
  for (let index = 0; index < samples.length; index += step) {
    output.push(finite(samples[index], `samples[${index}]`));
  }
  return output;
}

/**
 * Insert `factor - 1` zeros between samples.
 * @param {ReadonlyArray<number>} samples
 * @param {number} factor
 * @returns {number[]}
 */
export function upsample(samples, factor) {
  nonEmptyArray(samples, 'samples');
  const step = integerInRange(factor, 1, 1e6, 'factor');
  const output = new Array((samples.length - 1) * step + 1).fill(0);
  for (let index = 0; index < samples.length; index += 1) {
    output[index * step] = finite(samples[index], `samples[${index}]`);
  }
  return output;
}

/** @param {number} a @param {number} b @returns {number} */
function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Smallest integer up/down ratio for a rate conversion.
 * @param {{fromRateHz: number, toRateHz: number}} options
 * @returns {{up: number, down: number, fromRateHz: number, toRateHz: number}}
 */
export function resampleRatio(options) {
  const from = positive(options.fromRateHz, 'fromRateHz');
  const to = positive(options.toRateHz, 'toRateHz');
  if (!Number.isInteger(from) || !Number.isInteger(to)) {
    throw new PhyFormatError('resample rates must be integers in Hz', {
      field: 'rate',
      value: [from, to],
    });
  }
  const divisor = gcd(from, to);
  return { up: to / divisor, down: from / divisor, fromRateHz: from, toRateHz: to };
}

/**
 * Signal-to-quantisation-noise ratio for a full-scale sinusoid:
 *   SQNR = 6.02 b + 1.76 dB.
 * @param {number} bits
 * @returns {number} dB
 */
export function quantizationSnrDb(bits) {
  return 6.020599913279624 * integerInRange(bits, 1, 53, 'bits') + 1.760912590556812;
}

/**
 * Quantisation step for a peak-to-peak range.
 * @param {number} peakToPeak
 * @param {number} bits
 * @returns {number}
 */
export function quantizationStep(peakToPeak, bits) {
  return positive(peakToPeak, 'peakToPeak') / 2 ** integerInRange(bits, 1, 53, 'bits');
}

/**
 * Amplitude in dB relative to full scale.
 * @param {number} amplitude
 * @param {number} [fullScale]
 * @returns {number} dBFS
 */
export function dbFs(amplitude, fullScale = 1) {
  return 20 * Math.log10(positive(Math.abs(amplitude), 'amplitude') /
    positive(fullScale, 'fullScale'));
}

/**
 * Frequency folded into the first Nyquist zone.
 * @param {number} frequencyHz
 * @param {number} sampleRateHz
 * @returns {number} Hz in [0, f_s/2]
 */
export function aliasFrequencyHz(frequencyHz, sampleRateHz) {
  const frequency = finite(frequencyHz, 'frequencyHz');
  const rate = positive(sampleRateHz, 'sampleRateHz');
  const remainder = ((frequency % rate) + rate) % rate;
  return Math.min(remainder, rate - remainder);
}

/**
 * Nyquist frequency, f_s/2.
 * @param {number} sampleRateHz
 * @returns {number} Hz
 */
export function nyquistHz(sampleRateHz) {
  return positive(sampleRateHz, 'sampleRateHz') / 2;
}

/**
 * Root-mean-square of a real sequence.
 * @param {ReadonlyArray<number>} samples
 * @returns {number}
 */
export function rms(samples) {
  nonEmptyArray(samples, 'samples');
  let sum = 0;
  for (const [index, value] of samples.entries()) {
    sum += finite(value, `samples[${index}]`) ** 2;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Largest absolute value.
 * @param {ReadonlyArray<number>} samples
 * @returns {number}
 */
export function peak(samples) {
  nonEmptyArray(samples, 'samples');
  let maximum = 0;
  for (const [index, value] of samples.entries()) {
    maximum = Math.max(maximum, Math.abs(finite(value, `samples[${index}]`)));
  }
  return maximum;
}

/**
 * Crest factor, 20 log10(peak / RMS).
 * @param {ReadonlyArray<number>} samples
 * @returns {number} dB
 */
export function crestFactorDb(samples) {
  const peakValue = peak(samples);
  const rmsValue = rms(samples);
  if (rmsValue === 0) {
    throw new PhyRangeError('cannot compute a crest factor of silence', { field: 'samples' });
  }
  return 20 * Math.log10(peakValue / rmsValue);
}

/**
 * Zadoff-Chu sequence used by LTE/NR sync signals:
 *   x_u(n) = exp(-j π u n (n + 1) / N).
 * @param {{root: number, length: number}} options
 * @returns {Complex[]}
 */
export function zadoffChu(options) {
  const length = integerInRange(options.length, 1, 1e6, 'length');
  const root = integerInRange(options.root, 1, length - 1, 'root');
  const sequence = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const angle = (-Math.PI * root * index * (index + 1)) / length;
    sequence[index] = { re: Math.cos(angle), im: Math.sin(angle) };
  }
  return sequence;
}

/**
 * Scale a complex sequence to a target mean power.
 * @param {ReadonlyArray<Complex>} samples
 * @param {number} [targetPower]
 * @returns {Complex[]}
 */
export function normalizeComplexPower(samples, targetPower = 1) {
  nonEmptyArray(samples, 'samples');
  const power = positive(targetPower, 'targetPower');
  let sum = 0;
  const points = samples.map((value, index) => toComplex(value, `samples[${index}]`));
  for (const point of points) sum += point.re ** 2 + point.im ** 2;
  const mean = sum / points.length;
  if (mean === 0) {
    throw new PhyRangeError('cannot normalise a zero-power sequence', { field: 'samples' });
  }
  const scale = Math.sqrt(power / mean);
  return points.map((point) => ({ re: point.re * scale, im: point.im * scale }));
}

/**
 * Unwrap a phase sequence so consecutive samples differ by less than π.
 * @param {ReadonlyArray<number>} phasesRad
 * @returns {number[]}
 */
export function unwrapPhase(phasesRad) {
  nonEmptyArray(phasesRad, 'phasesRad');
  const output = new Array(phasesRad.length);
  output[0] = finite(phasesRad[0], 'phasesRad[0]');
  let offset = 0;
  for (let index = 1; index < phasesRad.length; index += 1) {
    const delta = finite(phasesRad[index], `phasesRad[${index}]`) -
      finite(phasesRad[index - 1], `phasesRad[${index - 1}]`);
    if (delta > Math.PI) offset -= 2 * Math.PI;
    else if (delta < -Math.PI) offset += 2 * Math.PI;
    output[index] = phasesRad[index] + offset;
  }
  return output;
}
