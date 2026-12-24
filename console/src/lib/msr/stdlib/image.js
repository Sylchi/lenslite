/**
 * Image processing for the portable standard library.
 *
 * An image is a plain object `{width, height, channels, data}`. `data` is a
 * flat row-major array of `width * height * channels` finite numbers; channel
 * `c` of pixel `(x, y)` lives at `((y * width) + x) * channels + c`. Grayscale
 * images have one channel; colour helpers use three channels in RGB order and
 * assume channel values are in `[0, 255]`. Nothing is rescaled implicitly:
 * operations preserve the numeric range of their input unless their name says
 * otherwise (binary images are `0`/`1`, histogram equalisation stays inside the
 * input range).
 *
 * Every function validates its input and throws on ragged data, non-finite
 * values, unknown border/method options or out-of-range coordinates. Public
 * operations return new images; only `setPixel` and `fillImage` mutate their
 * argument, by design. There are no external codecs, files or native bindings:
 * callers own I/O.
 *
 * Border modes for convolution and morphology are `clamp` (default), `reflect`,
 * `wrap` and `constant` (zero outside). Geometry helpers use zero fill outside
 * the source image. Results are deterministic; no randomness is used.
 */

import {
  PI, abs, atan2, ceil, cos, exp, floor, hypot, log10, max as mathMax,
  min as mathMin, round, sin, sqrt,
} from './libm.js';

/** @param {unknown} value @param {string} name @returns {number} */
function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name}: expected a finite number`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name}: expected a positive integer`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name}: expected a non-negative integer`);
  return value;
}

/**
 * Validate an image and return it unchanged.
 * @param {unknown} image
 * @param {string} [name]
 * @returns {{width: number, height: number, channels: number, data: Float64Array}}
 */
function assertImage(image, name = 'image') {
  if (!image || typeof image !== 'object') throw new TypeError(`${name}: expected an image object`);
  const { width, height, channels, data } = image;
  if (!Number.isInteger(width) || width <= 0) throw new RangeError(`${name}: width must be a positive integer`);
  if (!Number.isInteger(height) || height <= 0) throw new RangeError(`${name}: height must be a positive integer`);
  if (!Number.isInteger(channels) || channels <= 0) {
    throw new RangeError(`${name}: channels must be a positive integer`);
  }
  if (!data || typeof data.length !== 'number') throw new TypeError(`${name}: expected pixel data`);
  if (data.length !== width * height * channels) {
    throw new RangeError(`${name}: pixel data length does not match width × height × channels`);
  }
  for (let i = 0; i < data.length; i++) finite(data[i], `${name}.data[${i}]`);
  return image;
}

/** @param {unknown} image @param {string} name @returns {object} */
function singleChannel(image, name) {
  const checked = assertImage(image, name);
  if (checked.channels !== 1) throw new RangeError(`${name}: expected a single-channel image`);
  return checked;
}

/**
 * Create a blank image.
 * @param {number} width
 * @param {number} height
 * @param {number} [channels]
 * @param {number} [fill]
 * @returns {{width: number, height: number, channels: number, data: Float64Array}}
 */
export function createImage(width, height, channels = 1, fill = 0) {
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  positiveInteger(channels, 'channels');
  finite(fill, 'fill');
  const data = new Float64Array(width * height * channels);
  if (fill !== 0) data.fill(fill);
  return { width, height, channels, data };
}

/**
 * Build an image from raw pixel data, copying the values.
 * @param {number} width
 * @param {number} height
 * @param {ArrayLike<number>} data
 * @param {number} [channels]
 */
export function imageFromData(width, height, data, channels = 1) {
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  positiveInteger(channels, 'channels');
  if (!data || typeof data.length !== 'number') throw new TypeError('data: expected pixel values');
  const count = width * height * channels;
  if (data.length !== count) throw new RangeError('imageFromData: data length does not match dimensions');
  const copy = new Float64Array(count);
  for (let i = 0; i < count; i++) copy[i] = finite(data[i], `data[${i}]`);
  return { width, height, channels, data: copy };
}

/** @param {object} image @returns {object} */
export function cloneImage(image) {
  const checked = assertImage(image);
  return {
    width: checked.width,
    height: checked.height,
    channels: checked.channels,
    data: Float64Array.from(checked.data),
  };
}

/**
 * Read one pixel. Single-channel images return a number, others an array.
 * @param {object} image
 * @param {number} x
 * @param {number} y
 * @returns {number|number[]}
 */
export function getPixel(image, x, y) {
  const checked = assertImage(image);
  if (!Number.isInteger(x) || x < 0 || x >= checked.width) throw new RangeError('getPixel: x out of range');
  if (!Number.isInteger(y) || y < 0 || y >= checked.height) throw new RangeError('getPixel: y out of range');
  const base = (y * checked.width + x) * checked.channels;
  if (checked.channels === 1) return checked.data[base];
  return Array.from({ length: checked.channels }, (_, c) => checked.data[base + c]);
}

/**
 * Write one pixel (number for grayscale, array for multi-channel).
 * @param {object} image
 * @param {number} x
 * @param {number} y
 * @param {number|number[]} value
 * @returns {object}
 */
export function setPixel(image, x, y, value) {
  const checked = assertImage(image);
  if (!Number.isInteger(x) || x < 0 || x >= checked.width) throw new RangeError('setPixel: x out of range');
  if (!Number.isInteger(y) || y < 0 || y >= checked.height) throw new RangeError('setPixel: y out of range');
  const base = (y * checked.width + x) * checked.channels;
  if (checked.channels === 1) {
    checked.data[base] = finite(value, 'value');
  } else {
    if (!Array.isArray(value) || value.length !== checked.channels) {
      throw new RangeError('setPixel: expected one value per channel');
    }
    for (let c = 0; c < checked.channels; c++) checked.data[base + c] = finite(value[c], `value[${c}]`);
  }
  return checked;
}

/** @param {object} image @param {number} value @returns {object} */
export function fillImage(image, value) {
  const checked = assertImage(image);
  finite(value, 'value');
  checked.data.fill(value);
  return checked;
}

/* ---------------------------------------------------------------------------
 * Colour conversion and tone helpers
 * ------------------------------------------------------------------------- */

/**
 * Rec. 709 luma of an RGB triple.
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {number}
 */
export function rgbToGrayscale(r, g, b) {
  finite(r, 'r');
  finite(g, 'g');
  finite(b, 'b');
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Convert an RGB image to single-channel luma.
 * @param {object} image
 * @returns {object}
 */
export function toGrayscale(image) {
  const checked = assertImage(image);
  if (checked.channels === 1) return cloneImage(checked);
  if (checked.channels < 3) throw new RangeError('toGrayscale: expected RGB channels');
  const out = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < checked.width * checked.height; i++) {
    const base = i * checked.channels;
    out.data[i] = rgbToGrayscale(checked.data[base], checked.data[base + 1], checked.data[base + 2]);
  }
  return out;
}

/**
 * Replicate a single-channel image into RGB.
 * @param {object} image
 * @returns {object}
 */
export function toRgb(image) {
  const checked = singleChannel(image);
  const out = createImage(checked.width, checked.height, 3);
  for (let i = 0; i < checked.data.length; i++) {
    out.data[i * 3] = checked.data[i];
    out.data[i * 3 + 1] = checked.data[i];
    out.data[i * 3 + 2] = checked.data[i];
  }
  return out;
}

/** @param {number} value @param {string} name @returns {number} */
function clamp01(value, name) {
  const number = finite(value, name);
  if (number < 0 || number > 1) throw new RangeError(`${name}: expected a value in [0, 1]`);
  return number;
}

/**
 * RGB (0–255) to HSV (hue degrees 0–360, saturation/value 0–1).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {[number, number, number]}
 */
export function rgbToHsv(r, g, b) {
  finite(r, 'r');
  finite(g, 'g');
  finite(b, 'b');
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = mathMax(red, green, blue);
  const min = mathMin(red, green, blue);
  const delta = max - min;
  let hue = 0;
  if (delta !== 0) {
    if (max === red) hue = 60 * (((green - blue) / delta) % 6);
    else if (max === green) hue = 60 * ((blue - red) / delta + 2);
    else hue = 60 * ((red - green) / delta + 4);
  }
  if (hue < 0) hue += 360;
  return [hue, max === 0 ? 0 : delta / max, max];
}

/**
 * HSV (hue degrees, saturation/value 0–1) to RGB (0–255).
 * @param {number} h
 * @param {number} s
 * @param {number} v
 * @returns {[number, number, number]}
 */
export function hsvToRgb(h, s, v) {
  finite(h, 'h');
  clamp01(s, 's');
  clamp01(v, 'v');
  const hue = ((h % 360) + 360) % 360;
  const chroma = v * s;
  const x = chroma * (1 - abs(((hue / 60) % 2) - 1));
  const m = v - chroma;
  let red = 0;
  let green = 0;
  let blue = 0;
  if (hue < 60) [red, green, blue] = [chroma, x, 0];
  else if (hue < 120) [red, green, blue] = [x, chroma, 0];
  else if (hue < 180) [red, green, blue] = [0, chroma, x];
  else if (hue < 240) [red, green, blue] = [0, x, chroma];
  else if (hue < 300) [red, green, blue] = [x, 0, chroma];
  else [red, green, blue] = [chroma, 0, x];
  return [(red + m) * 255, (green + m) * 255, (blue + m) * 255];
}

/**
 * RGB (0–255) to HSL (hue degrees, saturation/lightness 0–1).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {[number, number, number]}
 */
export function rgbToHsl(r, g, b) {
  finite(r, 'r');
  finite(g, 'g');
  finite(b, 'b');
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = mathMax(red, green, blue);
  const min = mathMin(red, green, blue);
  const delta = max - min;
  const lightness = (max + min) / 2;
  let hue = 0;
  let saturation = 0;
  if (delta !== 0) {
    saturation = delta / (1 - abs(2 * lightness - 1));
    if (max === red) hue = 60 * (((green - blue) / delta) % 6);
    else if (max === green) hue = 60 * ((blue - red) / delta + 2);
    else hue = 60 * ((red - green) / delta + 4);
  }
  if (hue < 0) hue += 360;
  return [hue, saturation, lightness];
}

/**
 * HSL (hue degrees, saturation/lightness 0–1) to RGB (0–255).
 * @param {number} h
 * @param {number} s
 * @param {number} l
 * @returns {[number, number, number]}
 */
export function hslToRgb(h, s, l) {
  finite(h, 'h');
  clamp01(s, 's');
  clamp01(l, 'l');
  const chroma = (1 - abs(2 * l - 1)) * s;
  const hue = ((h % 360) + 360) % 360;
  const x = chroma * (1 - abs(((hue / 60) % 2) - 1));
  const m = l - chroma / 2;
  let red = 0;
  let green = 0;
  let blue = 0;
  if (hue < 60) [red, green, blue] = [chroma, x, 0];
  else if (hue < 120) [red, green, blue] = [x, chroma, 0];
  else if (hue < 180) [red, green, blue] = [0, chroma, x];
  else if (hue < 240) [red, green, blue] = [0, x, chroma];
  else if (hue < 300) [red, green, blue] = [x, 0, chroma];
  else [red, green, blue] = [chroma, 0, x];
  return [(red + m) * 255, (green + m) * 255, (blue + m) * 255];
}

/**
 * Invert pixel values around `max`.
 * @param {object} image
 * @param {{max?: number}} [options]
 */
export function invertImage(image, options = {}) {
  const checked = assertImage(image);
  const max = options.max == null ? 255 : finite(options.max, 'max');
  const out = cloneImage(checked);
  for (let i = 0; i < out.data.length; i++) out.data[i] = max - out.data[i];
  return out;
}

/**
 * Gamma correction in the 0–`max` range.
 * @param {object} image
 * @param {number} gamma
 * @param {{max?: number}} [options]
 */
export function gammaCorrect(image, gamma, options = {}) {
  const checked = assertImage(image);
  if (!(gamma > 0)) throw new RangeError('gammaCorrect: gamma must be positive');
  const max = options.max == null ? 255 : finite(options.max, 'max');
  if (max <= 0) throw new RangeError('gammaCorrect: max must be positive');
  const out = cloneImage(checked);
  for (let i = 0; i < out.data.length; i++) {
    const value = mathMin(1, mathMax(0, out.data[i] / max));
    out.data[i] = max * value ** gamma;
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Sampling and convolution
 * ------------------------------------------------------------------------- */

const BORDERS = new Set(['clamp', 'reflect', 'wrap', 'constant']);

/** @param {string} border @returns {string} */
function borderMode(border) {
  const mode = border == null ? 'clamp' : String(border);
  if (!BORDERS.has(mode)) throw new RangeError(`unknown border mode: ${mode}`);
  return mode;
}

/** @param {number} index @param {number} size @returns {number} */
function reflectIndex(index, size) {
  if (size === 1) return 0;
  let value = index;
  while (value < 0 || value >= size) {
    if (value < 0) value = -value - 1;
    else value = 2 * size - value - 1;
  }
  return value;
}

/** @param {object} image @param {number} x @param {number} y @param {number} c @param {string} border @returns {number} */
function sample(image, x, y, c, border) {
  const { width, height, channels, data } = image;
  let sx = x;
  let sy = y;
  if (sx < 0 || sx >= width || sy < 0 || sy >= height) {
    if (border === 'constant') return 0;
    if (border === 'wrap') {
      sx = ((sx % width) + width) % width;
      sy = ((sy % height) + height) % height;
    } else if (border === 'reflect') {
      sx = reflectIndex(sx, width);
      sy = reflectIndex(sy, height);
    } else {
      sx = sx < 0 ? 0 : sx >= width ? width - 1 : sx;
      sy = sy < 0 ? 0 : sy >= height ? height - 1 : sy;
    }
  }
  return data[(sy * width + sx) * channels + c];
}

/**
 * @param {ArrayLike<number>|number[][]} kernel
 * @param {object} [options]
 * @returns {{width: number, height: number, values: number[], anchorX: number, anchorY: number}}
 */
function parseKernel(kernel, options = {}) {
  let width;
  let height;
  let flat;
  if (Array.isArray(kernel) && Array.isArray(kernel[0])) {
    height = kernel.length;
    width = kernel[0].length;
    if (width === 0) throw new RangeError('kernel: rows are empty');
    flat = [];
    for (let y = 0; y < height; y++) {
      if (!Array.isArray(kernel[y]) || kernel[y].length !== width) {
        throw new RangeError('kernel: ragged rows');
      }
      for (let x = 0; x < width; x++) flat.push(finite(kernel[y][x], `kernel[${y}][${x}]`));
    }
  } else {
    width = positiveInteger(options.kernelWidth, 'kernelWidth');
    height = positiveInteger(options.kernelHeight, 'kernelHeight');
    if (!kernel || typeof kernel.length !== 'number' || kernel.length !== width * height) {
      throw new RangeError('kernel: length does not match kernelWidth × kernelHeight');
    }
    flat = new Array(width * height);
    for (let i = 0; i < flat.length; i++) flat[i] = finite(kernel[i], `kernel[${i}]`);
  }
  const anchorX = options.anchorX == null ? floor(width / 2) : nonNegativeInteger(options.anchorX, 'anchorX');
  const anchorY = options.anchorY == null ? floor(height / 2) : nonNegativeInteger(options.anchorY, 'anchorY');
  return { width, height, values: flat, anchorX: mathMin(anchorX, width - 1), anchorY: mathMin(anchorY, height - 1) };
}

/**
 * Correlate every channel with a 2-D kernel. The kernel is not flipped, so this
 * is cross-correlation (equal to convolution for symmetric kernels).
 * @param {object} image
 * @param {number[][]|ArrayLike<number>} kernel
 * @param {{kernelWidth?: number, kernelHeight?: number, anchorX?: number,
 *          anchorY?: number, border?: string}} [options]
 */
export function convolve(image, kernel, options = {}) {
  const checked = assertImage(image);
  const parsed = parseKernel(kernel, options);
  const border = borderMode(options.border);
  const out = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        let total = 0;
        for (let ky = 0; ky < parsed.height; ky++) {
          for (let kx = 0; kx < parsed.width; kx++) {
            const weight = parsed.values[ky * parsed.width + kx];
            if (weight === 0) continue;
            total += weight * sample(
              checked,
              x + kx - parsed.anchorX,
              y + ky - parsed.anchorY,
              c,
              border,
            );
          }
        }
        out.data[(y * checked.width + x) * checked.channels + c] = total;
      }
    }
  }
  return out;
}

/**
 * Apply 1-D kernels horizontally then vertically.
 * @param {object} image
 * @param {ArrayLike<number>} kernelX
 * @param {ArrayLike<number>} kernelY
 * @param {{border?: string}} [options]
 */
export function separableConvolve(image, kernelX, kernelY, options = {}) {
  const checked = assertImage(image);
  const border = borderMode(options.border);
  const xValues = Array.from(kernelX, (value, i) => finite(value, `kernelX[${i}]`));
  const yValues = Array.from(kernelY, (value, i) => finite(value, `kernelY[${i}]`));
  if (xValues.length === 0 || yValues.length === 0) throw new RangeError('separableConvolve: empty kernel');
  const ax = floor(xValues.length / 2);
  const ay = floor(yValues.length / 2);
  const horizontal = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        let total = 0;
        for (let k = 0; k < xValues.length; k++) {
          total += xValues[k] * sample(checked, x + k - ax, y, c, border);
        }
        horizontal.data[(y * checked.width + x) * checked.channels + c] = total;
      }
    }
  }
  const out = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        let total = 0;
        for (let k = 0; k < yValues.length; k++) {
          total += yValues[k] * sample(horizontal, x, y + k - ay, c, border);
        }
        out.data[(y * checked.width + x) * checked.channels + c] = total;
      }
    }
  }
  return out;
}

/**
 * Normalised 1-D Gaussian kernel.
 * @param {number} sigma
 * @returns {{radius: number, values: number[]}}
 */
export function gaussianKernel(sigma) {
  if (!(sigma > 0)) throw new RangeError('gaussianKernel: sigma must be positive');
  const radius = mathMax(1, ceil(3 * sigma));
  const values = new Array(2 * radius + 1);
  let total = 0;
  for (let i = -radius; i <= radius; i++) {
    const value = exp(-(i * i) / (2 * sigma * sigma));
    values[i + radius] = value;
    total += value;
  }
  return { radius, values: values.map((value) => value / total) };
}

/**
 * Mean filter of the given radius.
 * @param {object} image
 * @param {number} radius
 * @param {{border?: string}} [options]
 */
export function boxBlur(image, radius, options = {}) {
  assertImage(image);
  if (!Number.isInteger(radius) || radius < 0) throw new RangeError('boxBlur: radius must be non-negative');
  if (radius === 0) return cloneImage(image);
  const size = 2 * radius + 1;
  const kernel = new Array(size).fill(1 / size);
  return separableConvolve(image, kernel, kernel, options);
}

/**
 * Gaussian blur.
 * @param {object} image
 * @param {number} sigma
 * @param {{border?: string}} [options]
 */
export function gaussianBlur(image, sigma, options = {}) {
  assertImage(image);
  if (!(sigma > 0)) throw new RangeError('gaussianBlur: sigma must be positive');
  const kernel = gaussianKernel(sigma);
  return separableConvolve(image, kernel.values, kernel.values, options);
}

/**
 * Median filter over a square window.
 * @param {object} image
 * @param {number} radius
 * @param {{border?: string}} [options]
 */
export function medianFilter(image, radius, options = {}) {
  const checked = assertImage(image);
  positiveInteger(radius, 'radius');
  const border = borderMode(options.border);
  const out = createImage(checked.width, checked.height, checked.channels);
  const window = [];
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        window.length = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            window.push(sample(checked, x + dx, y + dy, c, border));
          }
        }
        window.sort((a, b) => a - b);
        out.data[(y * checked.width + x) * checked.channels + c] = window[floor(window.length / 2)];
      }
    }
  }
  return out;
}

/**
 * Unsharp-mask sharpening.
 * @param {object} image
 * @param {{sigma?: number, amount?: number}} [options]
 */
export function sharpen(image, options = {}) {
  const checked = assertImage(image);
  const sigma = options.sigma == null ? 1 : finite(options.sigma, 'sigma');
  const amount = options.amount == null ? 1 : finite(options.amount, 'amount');
  if (!(sigma > 0)) throw new RangeError('sharpen: sigma must be positive');
  if (!(amount >= 0)) throw new RangeError('sharpen: amount must be non-negative');
  const blurred = gaussianBlur(checked, sigma);
  const out = cloneImage(checked);
  for (let i = 0; i < out.data.length; i++) {
    out.data[i] = checked.data[i] + amount * (checked.data[i] - blurred.data[i]);
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Edge detection
 * ------------------------------------------------------------------------- */

/**
 * Sobel gradients for a single-channel image.
 * @param {object} image
 * @returns {{gx: object, gy: object, magnitude: object, direction: object}}
 */
export function sobelGradients(image) {
  const checked = singleChannel(image);
  const gx = convolve(checked, [[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]]);
  const gy = convolve(checked, [[-1, -2, -1], [0, 0, 0], [1, 2, 1]]);
  const magnitude = createImage(checked.width, checked.height, 1);
  const direction = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < magnitude.data.length; i++) {
    magnitude.data[i] = hypot(gx.data[i], gy.data[i]);
    direction.data[i] = atan2(gy.data[i], gx.data[i]);
  }
  return { gx, gy, magnitude, direction };
}

/** @param {object} image @returns {object} */
export function sobel(image) {
  return sobelGradients(image).magnitude;
}

/**
 * Scharr gradients for a single-channel image.
 * @param {object} image
 * @returns {{gx: object, gy: object, magnitude: object}}
 */
export function scharrGradients(image) {
  const checked = singleChannel(image);
  const gx = convolve(checked, [[-3, 0, 3], [-10, 0, 10], [-3, 0, 3]]);
  const gy = convolve(checked, [[-3, -10, -3], [0, 0, 0], [3, 10, 3]]);
  const magnitude = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < magnitude.data.length; i++) {
    magnitude.data[i] = hypot(gx.data[i], gy.data[i]);
  }
  return { gx, gy, magnitude };
}

/** @param {object} image @returns {object} */
export function scharr(image) {
  return scharrGradients(image).magnitude;
}

/** @param {object} image @returns {object} */
export function laplacian(image) {
  return convolve(singleChannel(image), [[0, 1, 0], [1, -4, 1], [0, 1, 0]], { border: 'reflect' });
}

/**
 * Canny edge detector. Thresholds are absolute gradient magnitudes; when
 * omitted they default to fractions of the observed maximum.
 * @param {object} image
 * @param {{sigma?: number, lowThreshold?: number, highThreshold?: number}} [options]
 * @returns {object} binary image (0/1)
 */
export function canny(image, options = {}) {
  const checked = singleChannel(image);
  const sigma = options.sigma == null ? 1 : finite(options.sigma, 'sigma');
  if (!(sigma >= 0)) throw new RangeError('canny: sigma must be non-negative');
  const smoothed = sigma > 0 ? gaussianBlur(checked, sigma) : cloneImage(checked);
  const { gx, gy, magnitude } = sobelGradients(smoothed);
  const suppressed = createImage(checked.width, checked.height, 1);
  for (let y = 1; y < checked.height - 1; y++) {
    for (let x = 1; x < checked.width - 1; x++) {
      const index = y * checked.width + x;
      const value = magnitude.data[index];
      let angle = (atan2(gy.data[index], gx.data[index]) * 180) / PI;
      if (angle < 0) angle += 180;
      let before;
      let after;
      if (angle < 22.5 || angle >= 157.5) {
        before = magnitude.data[index - 1];
        after = magnitude.data[index + 1];
      } else if (angle < 67.5) {
        before = magnitude.data[index - checked.width + 1];
        after = magnitude.data[index + checked.width - 1];
      } else if (angle < 112.5) {
        before = magnitude.data[index - checked.width];
        after = magnitude.data[index + checked.width];
      } else {
        before = magnitude.data[index - checked.width - 1];
        after = magnitude.data[index + checked.width + 1];
      }
      suppressed.data[index] = value >= before && value >= after ? value : 0;
    }
  }
  let max = 0;
  for (const value of suppressed.data) max = mathMax(max, value);
  const low = options.lowThreshold == null ? 0.1 * max : finite(options.lowThreshold, 'lowThreshold');
  const high = options.highThreshold == null ? 0.3 * max : finite(options.highThreshold, 'highThreshold');
  if (low < 0 || high < 0) throw new RangeError('canny: thresholds must be non-negative');
  if (high < low) throw new RangeError('canny: highThreshold must be at least lowThreshold');
  const out = createImage(checked.width, checked.height, 1);
  const strong = [];
  for (let i = 0; i < suppressed.data.length; i++) {
    if (suppressed.data[i] >= high) {
      out.data[i] = 1;
      strong.push(i);
    }
  }
  while (strong.length > 0) {
    const index = strong.pop();
    const x = index % checked.width;
    const y = (index - x) / checked.width;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= checked.width || ny < 0 || ny >= checked.height) continue;
        const neighbour = ny * checked.width + nx;
        if (out.data[neighbour] === 0 && suppressed.data[neighbour] >= low) {
          out.data[neighbour] = 1;
          strong.push(neighbour);
        }
      }
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Morphology
 * ------------------------------------------------------------------------- */

/** @param {unknown} element @returns {{width: number, height: number, values: number[], anchorX: number, anchorY: number}} */
function parseElement(element) {
  if (element == null || Number.isInteger(element)) {
    const size = element == null ? 3 : positiveInteger(element, 'element');
    return {
      width: size,
      height: size,
      values: new Array(size * size).fill(1),
      anchorX: floor(size / 2),
      anchorY: floor(size / 2),
    };
  }
  if (Array.isArray(element) && Array.isArray(element[0])) {
    const height = element.length;
    const width = element[0].length;
    if (width === 0) throw new RangeError('element: rows are empty');
    const values = [];
    for (let y = 0; y < height; y++) {
      if (!Array.isArray(element[y]) || element[y].length !== width) {
        throw new RangeError('element: ragged rows');
      }
      for (let x = 0; x < width; x++) values.push(finite(element[y][x], `element[${y}][${x}]`));
    }
    if (!values.some((value) => value !== 0)) throw new RangeError('element: no active cells');
    return { width, height, values, anchorX: floor(width / 2), anchorY: floor(height / 2) };
  }
  if (element && typeof element === 'object' && element.data) {
    const width = positiveInteger(element.width, 'element.width');
    const height = positiveInteger(element.height, 'element.height');
    if (element.data.length !== width * height) throw new RangeError('element: data length mismatch');
    const values = Array.from(element.data, (value, i) => finite(value, `element.data[${i}]`));
    if (!values.some((value) => value !== 0)) throw new RangeError('element: no active cells');
    return {
      width,
      height,
      values,
      anchorX: element.anchorX == null ? floor(width / 2) : nonNegativeInteger(element.anchorX, 'element.anchorX'),
      anchorY: element.anchorY == null ? floor(height / 2) : nonNegativeInteger(element.anchorY, 'element.anchorY'),
    };
  }
  throw new TypeError('element: expected a size, a 2-D array or {width, height, data}');
}

/**
 * @param {object} image
 * @param {unknown} element
 * @param {'max'|'min'} operation
 * @param {string} border
 */
function morphology(image, element, operation, border) {
  const checked = assertImage(image);
  const parsed = parseElement(element);
  const out = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        let best = operation === 'max' ? -Infinity : Infinity;
        for (let ey = 0; ey < parsed.height; ey++) {
          for (let ex = 0; ex < parsed.width; ex++) {
            if (parsed.values[ey * parsed.width + ex] === 0) continue;
            const value = sample(checked, x + ex - parsed.anchorX, y + ey - parsed.anchorY, c, border);
            best = operation === 'max' ? mathMax(best, value) : mathMin(best, value);
          }
        }
        out.data[(y * checked.width + x) * checked.channels + c] = best;
      }
    }
  }
  return out;
}

/**
 * @param {object} image
 * @param {unknown} [element]
 * @param {{border?: string}} [options]
 */
export function dilate(image, element, options = {}) {
  assertImage(image);
  return morphology(image, element, 'max', borderMode(options.border));
}

/**
 * @param {object} image
 * @param {unknown} [element]
 * @param {{border?: string}} [options]
 */
export function erode(image, element, options = {}) {
  assertImage(image);
  return morphology(image, element, 'min', borderMode(options.border));
}

/** @param {object} image @param {unknown} [element] @param {object} [options] */
export function morphOpen(image, element, options = {}) {
  return dilate(erode(image, element, options), element, options);
}

/** @param {object} image @param {unknown} [element] @param {object} [options] */
export function morphClose(image, element, options = {}) {
  return erode(dilate(image, element, options), element, options);
}

/** @param {object} image @param {unknown} [element] @param {object} [options] */
export function morphGradient(image, element, options = {}) {
  const high = dilate(image, element, options);
  const low = erode(image, element, options);
  const out = cloneImage(high);
  for (let i = 0; i < out.data.length; i++) out.data[i] = high.data[i] - low.data[i];
  return out;
}

/** @param {object} image @param {unknown} [element] @param {object} [options] */
export function topHat(image, element, options = {}) {
  const opened = morphOpen(image, element, options);
  const checked = assertImage(image);
  const out = cloneImage(checked);
  for (let i = 0; i < out.data.length; i++) out.data[i] = checked.data[i] - opened.data[i];
  return out;
}

/** @param {object} image @param {unknown} [element] @param {object} [options] */
export function blackHat(image, element, options = {}) {
  const closed = morphClose(image, element, options);
  const checked = assertImage(image);
  const out = cloneImage(closed);
  for (let i = 0; i < out.data.length; i++) out.data[i] = closed.data[i] - checked.data[i];
  return out;
}

/* ---------------------------------------------------------------------------
 * Histograms and thresholding
 * ------------------------------------------------------------------------- */

/**
 * Histogram over a single-channel image.
 * @param {object} image
 * @param {{bins?: number, min?: number, max?: number}} [options]
 */
export function histogram(image, options = {}) {
  const checked = singleChannel(image);
  const bins = options.bins == null ? 256 : positiveInteger(options.bins, 'bins');
  let min = Infinity;
  let max = -Infinity;
  for (const value of checked.data) {
    min = mathMin(min, value);
    max = mathMax(max, value);
  }
  if (options.min != null) min = finite(options.min, 'min');
  if (options.max != null) max = finite(options.max, 'max');
  if (!(max > min)) throw new RangeError('histogram: max must be greater than min');
  const counts = new Array(bins).fill(0);
  const width = (max - min) / bins;
  const edges = new Array(bins + 1);
  for (let i = 0; i <= bins; i++) edges[i] = min + i * width;
  for (const value of checked.data) {
    if (value < min || value > max) continue;
    let index = floor((value - min) / width);
    if (index === bins) index = bins - 1;
    counts[index]++;
  }
  return { counts, edges, min, max, binWidth: width };
}

/**
 * Otsu's automatic threshold over a single-channel image.
 * @param {object} image
 * @param {{bins?: number}} [options]
 * @returns {number}
 */
export function otsuThreshold(image, options = {}) {
  const checked = singleChannel(image);
  const bins = options.bins == null ? 256 : positiveInteger(options.bins, 'bins');
  let min = Infinity;
  let max = -Infinity;
  for (const value of checked.data) {
    min = mathMin(min, value);
    max = mathMax(max, value);
  }
  if (max <= min) return min;
  const { counts } = histogram(checked, { bins, min, max });
  const total = checked.data.length;
  let sumTotal = 0;
  for (let i = 0; i < bins; i++) sumTotal += i * counts[i];
  let backgroundWeight = 0;
  let backgroundSum = 0;
  let best = -1;
  let bestVariance = -1;
  for (let t = 0; t < bins - 1; t++) {
    backgroundWeight += counts[t];
    if (backgroundWeight === 0) continue;
    const foregroundWeight = total - backgroundWeight;
    if (foregroundWeight === 0) break;
    backgroundSum += t * counts[t];
    const backgroundMean = backgroundSum / backgroundWeight;
    const foregroundMean = (sumTotal - backgroundSum) / foregroundWeight;
    const variance = backgroundWeight * foregroundWeight * (backgroundMean - foregroundMean) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      best = t;
    }
  }
  return best < 0 ? min : min + ((best + 1) * (max - min)) / bins;
}

/**
 * Global threshold into a 0/1 image.
 * @param {object} image
 * @param {number} threshold
 * @param {{invert?: boolean}} [options]
 */
export function binaryThreshold(image, threshold, options = {}) {
  const checked = singleChannel(image);
  const cut = finite(threshold, 'threshold');
  const out = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < checked.data.length; i++) {
    const on = checked.data[i] >= cut;
    out.data[i] = on !== Boolean(options.invert) ? 1 : 0;
  }
  return out;
}

/**
 * Adaptive local threshold into a 0/1 image.
 * @param {object} image
 * @param {{blockSize?: number, c?: number, method?: 'mean'|'gaussian', invert?: boolean}} [options]
 */
export function adaptiveThreshold(image, options = {}) {
  const checked = singleChannel(image);
  const blockSize = options.blockSize == null ? 15 : positiveInteger(options.blockSize, 'blockSize');
  const c = options.c == null ? 0 : finite(options.c, 'c');
  const method = options.method == null ? 'mean' : String(options.method);
  if (method !== 'mean' && method !== 'gaussian') {
    throw new RangeError("adaptiveThreshold: method must be 'mean' or 'gaussian'");
  }
  let local;
  if (method === 'mean') {
    const radius = mathMax(1, floor((blockSize - 1) / 2));
    local = boxBlur(checked, radius);
  } else {
    const sigma = 0.3 * ((blockSize - 1) * 0.5 - 1) + 0.8;
    local = gaussianBlur(checked, mathMax(0.1, sigma));
  }
  const out = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < checked.data.length; i++) {
    const limit = local.data[i] - c;
    // A normalised blur of a constant image can land a few ULPs above the
    // constant; without a relative tolerance that flips every pixel.
    const tolerance = 1e-9 * mathMax(1, abs(limit));
    const on = checked.data[i] + tolerance >= limit;
    out.data[i] = on !== Boolean(options.invert) ? 1 : 0;
  }
  return out;
}

/**
 * Histogram equalisation inside the observed input range.
 * @param {object} image
 * @param {{bins?: number}} [options]
 */
export function equalizeHistogram(image, options = {}) {
  const checked = singleChannel(image);
  const bins = options.bins == null ? 256 : positiveInteger(options.bins, 'bins');
  let min = Infinity;
  let max = -Infinity;
  for (const value of checked.data) {
    min = mathMin(min, value);
    max = mathMax(max, value);
  }
  if (max <= min) return cloneImage(checked);
  const { counts } = histogram(checked, { bins, min, max });
  const total = checked.data.length;
  const cdf = new Array(bins);
  let running = 0;
  for (let i = 0; i < bins; i++) {
    running += counts[i];
    cdf[i] = running;
  }
  let cdfMin = 0;
  for (const value of cdf) {
    if (value > 0) {
      cdfMin = value;
      break;
    }
  }
  const denominator = total - cdfMin;
  const lut = cdf.map((value) => (
    denominator <= 0 ? min : min + ((value - cdfMin) / denominator) * (max - min)
  ));
  const width = (max - min) / bins;
  const out = createImage(checked.width, checked.height, 1);
  for (let i = 0; i < checked.data.length; i++) {
    let index = floor((checked.data[i] - min) / width);
    if (index >= bins) index = bins - 1;
    out.data[i] = lut[index];
  }
  return out;
}

/**
 * Rescale values into `[min, max]`.
 * @param {object} image
 * @param {{min?: number, max?: number}} [options]
 */
export function normalizeContrast(image, options = {}) {
  const checked = assertImage(image);
  const min = options.min == null ? 0 : finite(options.min, 'min');
  const max = options.max == null ? 255 : finite(options.max, 'max');
  if (!(max > min)) throw new RangeError('normalizeContrast: max must be greater than min');
  let low = Infinity;
  let high = -Infinity;
  for (const value of checked.data) {
    low = mathMin(low, value);
    high = mathMax(high, value);
  }
  const out = createImage(checked.width, checked.height, checked.channels);
  if (high <= low) {
    out.data.fill((min + max) / 2);
    return out;
  }
  const scale = (max - min) / (high - low);
  for (let i = 0; i < checked.data.length; i++) {
    out.data[i] = min + (checked.data[i] - low) * scale;
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Geometry
 * ------------------------------------------------------------------------- */

/**
 * Nearest-neighbour resize.
 * @param {object} image
 * @param {number} width
 * @param {number} height
 */
export function resizeNearest(image, width, height) {
  const checked = assertImage(image);
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  const out = createImage(width, height, checked.channels);
  for (let y = 0; y < height; y++) {
    const sy = mathMin(checked.height - 1, floor((y * checked.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = mathMin(checked.width - 1, floor((x * checked.width) / width));
      for (let c = 0; c < checked.channels; c++) {
        out.data[(y * width + x) * checked.channels + c]
          = checked.data[(sy * checked.width + sx) * checked.channels + c];
      }
    }
  }
  return out;
}

/**
 * Bilinear resize.
 * @param {object} image
 * @param {number} width
 * @param {number} height
 */
export function resizeBilinear(image, width, height) {
  const checked = assertImage(image);
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  const out = createImage(width, height, checked.channels);
  const scaleX = checked.width / width;
  const scaleY = checked.height / height;
  for (let y = 0; y < height; y++) {
    const sourceY = mathMin(checked.height - 1, mathMax(0, (y + 0.5) * scaleY - 0.5));
    const y0 = floor(sourceY);
    const y1 = mathMin(checked.height - 1, y0 + 1);
    const fy = sourceY - y0;
    for (let x = 0; x < width; x++) {
      const sourceX = mathMin(checked.width - 1, mathMax(0, (x + 0.5) * scaleX - 0.5));
      const x0 = floor(sourceX);
      const x1 = mathMin(checked.width - 1, x0 + 1);
      const fx = sourceX - x0;
      for (let c = 0; c < checked.channels; c++) {
        const top = checked.data[(y0 * checked.width + x0) * checked.channels + c] * (1 - fx)
          + checked.data[(y0 * checked.width + x1) * checked.channels + c] * fx;
        const bottom = checked.data[(y1 * checked.width + x0) * checked.channels + c] * (1 - fx)
          + checked.data[(y1 * checked.width + x1) * checked.channels + c] * fx;
        out.data[(y * width + x) * checked.channels + c] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return out;
}

/**
 * Crop a rectangle.
 * @param {object} image
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {number} height
 */
export function crop(image, x, y, width, height) {
  const checked = assertImage(image);
  nonNegativeInteger(x, 'x');
  nonNegativeInteger(y, 'y');
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  if (x + width > checked.width || y + height > checked.height) {
    throw new RangeError('crop: rectangle exceeds the image');
  }
  const out = createImage(width, height, checked.channels);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(row * width + col) * checked.channels + c]
          = checked.data[((y + row) * checked.width + x + col) * checked.channels + c];
      }
    }
  }
  return out;
}

/**
 * Pad an image with a constant border.
 * @param {object} image
 * @param {number} left
 * @param {number} top
 * @param {number} right
 * @param {number} bottom
 * @param {number} [fill]
 */
export function padImage(image, left, top, right, bottom, fill = 0) {
  const checked = assertImage(image);
  nonNegativeInteger(left, 'left');
  nonNegativeInteger(top, 'top');
  nonNegativeInteger(right, 'right');
  nonNegativeInteger(bottom, 'bottom');
  finite(fill, 'fill');
  const width = checked.width + left + right;
  const height = checked.height + top + bottom;
  const out = createImage(width, height, checked.channels, fill);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[((y + top) * width + x + left) * checked.channels + c]
          = checked.data[(y * checked.width + x) * checked.channels + c];
      }
    }
  }
  return out;
}

/** @param {object} image @returns {object} */
export function flipHorizontal(image) {
  const checked = assertImage(image);
  const out = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(y * checked.width + x) * checked.channels + c]
          = checked.data[(y * checked.width + (checked.width - 1 - x)) * checked.channels + c];
      }
    }
  }
  return out;
}

/** @param {object} image @returns {object} */
export function flipVertical(image) {
  const checked = assertImage(image);
  const out = createImage(checked.width, checked.height, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(y * checked.width + x) * checked.channels + c]
          = checked.data[((checked.height - 1 - y) * checked.width + x) * checked.channels + c];
      }
    }
  }
  return out;
}

/** @param {object} image @returns {object} */
export function transpose(image) {
  const checked = assertImage(image);
  const out = createImage(checked.height, checked.width, checked.channels);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(x * checked.height + y) * checked.channels + c]
          = checked.data[(y * checked.width + x) * checked.channels + c];
      }
    }
  }
  return out;
}

/** Clockwise 90° rotation. @param {object} image @returns {object} */
export function rotate90(image) {
  const checked = assertImage(image);
  const out = createImage(checked.height, checked.width, checked.channels);
  for (let y = 0; y < checked.width; y++) {
    for (let x = 0; x < checked.height; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(y * checked.height + x) * checked.channels + c]
          = checked.data[((checked.height - 1 - x) * checked.width + y) * checked.channels + c];
      }
    }
  }
  return out;
}

/** @param {object} image @returns {object} */
export function rotate180(image) {
  const checked = assertImage(image);
  const out = createImage(checked.width, checked.height, checked.channels);
  const count = checked.width * checked.height;
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < checked.channels; c++) {
      out.data[i * checked.channels + c] = checked.data[(count - 1 - i) * checked.channels + c];
    }
  }
  return out;
}

/** Counter-clockwise 90° rotation. @param {object} image @returns {object} */
export function rotate270(image) {
  const checked = assertImage(image);
  const out = createImage(checked.height, checked.width, checked.channels);
  for (let y = 0; y < checked.width; y++) {
    for (let x = 0; x < checked.height; x++) {
      for (let c = 0; c < checked.channels; c++) {
        out.data[(y * checked.height + x) * checked.channels + c]
          = checked.data[(x * checked.width + (checked.width - 1 - y)) * checked.channels + c];
      }
    }
  }
  return out;
}

/**
 * Rotate by an arbitrary clockwise angle around the image centre. The output is
 * enlarged to fit the rotated bounding box; outside samples are zero.
 * @param {object} image
 * @param {number} angleDegrees
 * @param {{interpolation?: 'nearest'|'bilinear'}} [options]
 */
export function rotate(image, angleDegrees, options = {}) {
  const checked = assertImage(image);
  const angle = finite(angleDegrees, 'angleDegrees');
  const interpolation = options.interpolation == null ? 'bilinear' : String(options.interpolation);
  if (interpolation !== 'nearest' && interpolation !== 'bilinear') {
    throw new RangeError("rotate: interpolation must be 'nearest' or 'bilinear'");
  }
  const radians = (angle * PI) / 180;
  const cosine = cos(radians);
  const sine = sin(radians);
  const width = mathMax(1, ceil(abs(checked.width * cosine) + abs(checked.height * sine)));
  const height = mathMax(1, ceil(abs(checked.width * sine) + abs(checked.height * cosine)));
  const out = createImage(width, height, checked.channels);
  const sourceCenterX = (checked.width - 1) / 2;
  const sourceCenterY = (checked.height - 1) / 2;
  const targetCenterX = (width - 1) / 2;
  const targetCenterY = (height - 1) / 2;
  const read = (x, y, c) => {
    if (x < 0 || x >= checked.width || y < 0 || y >= checked.height) return 0;
    return checked.data[(y * checked.width + x) * checked.channels + c];
  };
  for (let y = 0; y < height; y++) {
    const dy = y - targetCenterY;
    for (let x = 0; x < width; x++) {
      const dx = x - targetCenterX;
      const sourceX = cosine * dx + sine * dy + sourceCenterX;
      const sourceY = -sine * dx + cosine * dy + sourceCenterY;
      for (let c = 0; c < checked.channels; c++) {
        let value;
        if (interpolation === 'nearest') {
          value = read(round(sourceX), round(sourceY), c);
        } else {
          const x0 = floor(sourceX);
          const y0 = floor(sourceY);
          const fx = sourceX - x0;
          const fy = sourceY - y0;
          const top = read(x0, y0, c) * (1 - fx) + read(x0 + 1, y0, c) * fx;
          const bottom = read(x0, y0 + 1, c) * (1 - fx) + read(x0 + 1, y0 + 1, c) * fx;
          value = top * (1 - fy) + bottom * fy;
        }
        out.data[(y * width + x) * checked.channels + c] = value;
      }
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Integral images
 * ------------------------------------------------------------------------- */

/**
 * Summed-area table with a zero row/column at the top-left.
 * @param {object} image
 * @returns {{width: number, height: number, channels: number, data: Float64Array}}
 */
export function integralImage(image) {
  const checked = singleChannel(image);
  const width = checked.width + 1;
  const height = checked.height + 1;
  const out = createImage(width, height, 1);
  for (let y = 0; y < checked.height; y++) {
    for (let x = 0; x < checked.width; x++) {
      out.data[(y + 1) * width + x + 1] = checked.data[y * checked.width + x]
        + out.data[y * width + x + 1]
        + out.data[(y + 1) * width + x]
        - out.data[y * width + x];
    }
  }
  return out;
}

/**
 * Inclusive sum of a rectangle using an integral image.
 * @param {object} integral
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @returns {number}
 */
export function sumRegion(integral, x0, y0, x1, y1) {
  const checked = singleChannel(integral, 'integral');
  nonNegativeInteger(x0, 'x0');
  nonNegativeInteger(y0, 'y0');
  nonNegativeInteger(x1, 'x1');
  nonNegativeInteger(y1, 'y1');
  if (x1 < x0 || y1 < y0) throw new RangeError('sumRegion: expected x0 <= x1 and y0 <= y1');
  if (x1 + 1 >= checked.width || y1 + 1 >= checked.height) {
    throw new RangeError('sumRegion: rectangle exceeds the integral image');
  }
  const at = (x, y) => checked.data[y * checked.width + x];
  return at(x1 + 1, y1 + 1) - at(x0, y1 + 1) - at(x1 + 1, y0) + at(x0, y0);
}

/* ---------------------------------------------------------------------------
 * Connected components
 * ------------------------------------------------------------------------- */

/**
 * Label connected foreground regions of a single-channel image. Foreground is
 * every value greater than `threshold`; labels start at 1, background is 0.
 * @param {object} image
 * @param {{connectivity?: 4|8, threshold?: number}} [options]
 */
export function connectedComponents(image, options = {}) {
  const checked = singleChannel(image);
  const connectivity = options.connectivity == null ? 8 : options.connectivity;
  if (connectivity !== 4 && connectivity !== 8) {
    throw new RangeError('connectedComponents: connectivity must be 4 or 8');
  }
  const threshold = options.threshold == null ? 0 : finite(options.threshold, 'threshold');
  const labels = new Int32Array(checked.width * checked.height);
  const components = [];
  const neighbours = connectivity === 4
    ? [[1, 0], [-1, 0], [0, 1], [0, -1]]
    : [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let count = 0;
  const stack = [];
  for (let start = 0; start < checked.data.length; start++) {
    if (labels[start] !== 0 || !(checked.data[start] > threshold)) continue;
    count++;
    labels[start] = count;
    stack.length = 0;
    stack.push(start);
    let size = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    while (stack.length > 0) {
      const index = stack.pop();
      const x = index % checked.width;
      const y = (index - x) / checked.width;
      size++;
      minX = mathMin(minX, x);
      minY = mathMin(minY, y);
      maxX = mathMax(maxX, x);
      maxY = mathMax(maxY, y);
      for (const [dx, dy] of neighbours) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= checked.width || ny < 0 || ny >= checked.height) continue;
        const neighbour = ny * checked.width + nx;
        if (labels[neighbour] === 0 && checked.data[neighbour] > threshold) {
          labels[neighbour] = count;
          stack.push(neighbour);
        }
      }
    }
    components.push({ label: count, size, minX, minY, maxX, maxY });
  }
  return { count, labels, components };
}

/* ---------------------------------------------------------------------------
 * Template matching and quality metrics
 * ------------------------------------------------------------------------- */

/**
 * Sliding-window template matching. `sad`/`ssd` are lower-is-better, `ncc`
 * (normalised cross-correlation) is higher-is-better.
 * @param {object} image
 * @param {object} template
 * @param {{metric?: 'sad'|'ssd'|'ncc'}} [options]
 */
export function templateMatch(image, template, options = {}) {
  const source = singleChannel(image);
  const pattern = singleChannel(template, 'template');
  const metric = options.metric == null ? 'ssd' : String(options.metric);
  if (metric !== 'sad' && metric !== 'ssd' && metric !== 'ncc') {
    throw new RangeError("templateMatch: metric must be 'sad', 'ssd' or 'ncc'");
  }
  if (pattern.width > source.width || pattern.height > source.height) {
    throw new RangeError('templateMatch: template is larger than the image');
  }
  const width = source.width - pattern.width + 1;
  const height = source.height - pattern.height + 1;
  const scores = createImage(width, height, 1);
  let bestX = 0;
  let bestY = 0;
  let bestScore = metric === 'ncc' ? -Infinity : Infinity;
  const patternCount = pattern.data.length;
  let patternMean = 0;
  for (const value of pattern.data) patternMean += value;
  patternMean /= patternCount;
  let patternVariance = 0;
  for (const value of pattern.data) patternVariance += (value - patternMean) ** 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let score = 0;
      if (metric === 'ncc') {
        let sourceMean = 0;
        for (let py = 0; py < pattern.height; py++) {
          for (let px = 0; px < pattern.width; px++) {
            sourceMean += source.data[(y + py) * source.width + x + px];
          }
        }
        sourceMean /= patternCount;
        let covariance = 0;
        let sourceVariance = 0;
        for (let py = 0; py < pattern.height; py++) {
          for (let px = 0; px < pattern.width; px++) {
            const a = source.data[(y + py) * source.width + x + px] - sourceMean;
            const b = pattern.data[py * pattern.width + px] - patternMean;
            covariance += a * b;
            sourceVariance += a * a;
          }
        }
        const denominator = sqrt(sourceVariance * patternVariance);
        score = denominator === 0 ? 0 : covariance / denominator;
      } else {
        for (let py = 0; py < pattern.height; py++) {
          for (let px = 0; px < pattern.width; px++) {
            const difference = source.data[(y + py) * source.width + x + px]
              - pattern.data[py * pattern.width + px];
            score += metric === 'sad' ? abs(difference) : difference * difference;
          }
        }
      }
      scores.data[y * width + x] = score;
      if (metric === 'ncc' ? score > bestScore : score < bestScore) {
        bestScore = score;
        bestX = x;
        bestY = y;
      }
    }
  }
  return { scores, best: { x: bestX, y: bestY, score: bestScore }, metric };
}

/**
 * Mean squared error between two images of identical shape.
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function meanSquaredError(a, b) {
  const left = assertImage(a, 'a');
  const right = assertImage(b, 'b');
  if (left.width !== right.width || left.height !== right.height || left.channels !== right.channels) {
    throw new RangeError('meanSquaredError: images differ in shape');
  }
  let total = 0;
  for (let i = 0; i < left.data.length; i++) total += (left.data[i] - right.data[i]) ** 2;
  return total / left.data.length;
}

/**
 * Peak signal-to-noise ratio; returns `Infinity` for identical images.
 * @param {object} a
 * @param {object} b
 * @param {{peak?: number}} [options]
 * @returns {number}
 */
export function psnr(a, b, options = {}) {
  const peak = options.peak == null ? 255 : finite(options.peak, 'peak');
  if (!(peak > 0)) throw new RangeError('psnr: peak must be positive');
  const error = meanSquaredError(a, b);
  return error === 0 ? Infinity : 10 * log10((peak * peak) / error);
}

/**
 * Global structural similarity (SSIM), averaged over channels.
 * @param {object} a
 * @param {object} b
 * @param {{dynamicRange?: number}} [options]
 * @returns {number}
 */
export function ssim(a, b, options = {}) {
  const left = assertImage(a, 'a');
  const right = assertImage(b, 'b');
  if (left.width !== right.width || left.height !== right.height || left.channels !== right.channels) {
    throw new RangeError('ssim: images differ in shape');
  }
  const range = options.dynamicRange == null ? 255 : finite(options.dynamicRange, 'dynamicRange');
  if (!(range > 0)) throw new RangeError('ssim: dynamicRange must be positive');
  const c1 = (0.01 * range) ** 2;
  const c2 = (0.03 * range) ** 2;
  const pixels = left.width * left.height;
  let total = 0;
  for (let c = 0; c < left.channels; c++) {
    let meanA = 0;
    let meanB = 0;
    for (let i = 0; i < pixels; i++) {
      meanA += left.data[i * left.channels + c];
      meanB += right.data[i * right.channels + c];
    }
    meanA /= pixels;
    meanB /= pixels;
    let varianceA = 0;
    let varianceB = 0;
    let covariance = 0;
    for (let i = 0; i < pixels; i++) {
      const da = left.data[i * left.channels + c] - meanA;
      const db = right.data[i * right.channels + c] - meanB;
      varianceA += da * da;
      varianceB += db * db;
      covariance += da * db;
    }
    varianceA /= pixels;
    varianceB /= pixels;
    covariance /= pixels;
    total += ((2 * meanA * meanB + c1) * (2 * covariance + c2))
      / ((meanA * meanA + meanB * meanB + c1) * (varianceA + varianceB + c2));
  }
  return total / left.channels;
}

/**
 * Absolute per-channel difference image.
 * @param {object} a
 * @param {object} b
 * @returns {object}
 */
export function differenceImage(a, b) {
  const left = assertImage(a, 'a');
  const right = assertImage(b, 'b');
  if (left.width !== right.width || left.height !== right.height || left.channels !== right.channels) {
    throw new RangeError('differenceImage: images differ in shape');
  }
  const out = createImage(left.width, left.height, left.channels);
  for (let i = 0; i < out.data.length; i++) out.data[i] = abs(left.data[i] - right.data[i]);
  return out;
}

/**
 * Minimum and maximum pixel values.
 * @param {object} image
 * @returns {{min: number, max: number}}
 */
export function minMax(image) {
  const checked = assertImage(image);
  let min = Infinity;
  let max = -Infinity;
  for (const value of checked.data) {
    min = mathMin(min, value);
    max = mathMax(max, value);
  }
  return { min, max };
}

/**
 * Arithmetic mean over every stored value.
 * @param {object} image
 * @returns {number}
 */
export function imageMean(image) {
  const checked = assertImage(image);
  let total = 0;
  for (const value of checked.data) total += value;
  return total / checked.data.length;
}
