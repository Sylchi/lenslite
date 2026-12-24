/**
 * YUV/YCbCr colour difference and chroma subsampling.
 *
 * Video pipelines do not store RGB. They store a luma channel and two colour
 * differences, because the eye resolves brightness far better than hue. This
 * module owns that arithmetic:
 *
 * - BT.601, BT.709, BT.2020 and SMPTE 240M luma coefficients;
 * - full-range and studio/limited-range (`16..235`, `16..240`) conversion;
 * - signed YUV (`u`, `v` in `[-0.5, 0.5]`) and code-centred YCbCr
 *   (`cb`, `cr` around 0.5) views;
 * - 4:4:4, 4:2:2 and 4:2:0 chroma subsampling and upsampling.
 *
 * The forward equations are
 *
 * ```
 * Y = Kr R + Kg G + Kb B
 * U = (B - Y) / (2 (1 - Kb))
 * V = (R - Y) / (2 (1 - Kr))
 * ```
 *
 * with `Kg = 1 - Kr - Kb`. Full-range `Y` is `[0, 1]`; limited-range `Y` is
 * `[16/255, 235/255]` at 8 bits and scales by `2^(bits - 8)` for other depths.
 * Chroma is kept signed here, so no 128 offset appears until the YCbCr view.
 *
 * There is no codec, bitstream or colour primaries maths in this file:
 * `primaries.js` converts the RGB side, `icc.js` handles profiles, and the
 * container/codec layers belong to their own modules.
 */

import { GfxFormatError, GfxRangeError } from '../errors.js';
import { finite, inRange, integer, positive, rgbValue } from './validate.js';

/** Luma coefficient sets. `kg` is derived, never stored. */
export const LUMA_MATRICES = {
  bt601: { id: 'bt601', name: 'ITU-R BT.601', kr: 0.299, kb: 0.114 },
  bt709: { id: 'bt709', name: 'ITU-R BT.709', kr: 0.2126, kb: 0.0722 },
  bt2020: { id: 'bt2020', name: 'ITU-R BT.2020', kr: 0.2627, kb: 0.0593 },
  smpte240m: { id: 'smpte240m', name: 'SMPTE 240M', kr: 0.212, kb: 0.087 },
};

const LUMA_ALIASES = {
  '601': 'bt601',
  'bt.601': 'bt601',
  rec601: 'bt601',
  'rec.601': 'bt601',
  '709': 'bt709',
  'bt.709': 'bt709',
  rec709: 'bt709',
  'rec.709': 'bt709',
  '2020': 'bt2020',
  'bt.2020': 'bt2020',
  rec2020: 'bt2020',
  'rec.2020': 'bt2020',
  '240m': 'smpte240m',
  smpte240: 'smpte240m',
};

const FORMATS = {
  444: { width: 1, height: 1 },
  422: { width: 2, height: 1 },
  420: { width: 2, height: 2 },
};

/**
 * Resolve a luma matrix id or alias.
 * @param {string|object} matrix
 * @returns {{id: string, name: string, kr: number, kg: number, kb: number}}
 */
export function resolveLumaMatrix(matrix = 'bt709') {
  if (typeof matrix !== 'string') {
    if (!matrix || typeof matrix !== 'object') {
      throw new GfxFormatError('matrix must be a known id or a coefficient object', {
        field: 'matrix', value: matrix,
      });
    }
    return coefficients(matrix.kr, matrix.kb);
  }
  const key = matrix.trim().toLowerCase();
  const id = LUMA_ALIASES[key] ?? key;
  const found = LUMA_MATRICES[id];
  if (!found) {
    throw new GfxFormatError(`unknown luma matrix "${matrix}"`, { field: 'matrix', value: matrix });
  }
  return coefficients(found.kr, found.kb, found.id, found.name);
}

/**
 * Luma coefficients for a matrix.
 * @param {string|object} [matrix]
 * @returns {{id?: string, name?: string, kr: number, kg: number, kb: number}}
 */
export function lumaCoefficients(matrix = 'bt709') {
  return resolveLumaMatrix(matrix);
}

/**
 * Normalised limited-range code positions for a bit depth.
 *
 * 8-bit is the familiar `16/255 .. 235/255` luma and `128/255 ± 112/255`
 * chroma; 10-bit is `64/1023 .. 940/1023` and `512/1023 ± 448/1023`.
 *
 * @param {number} [bits]
 * @returns {{lumaBlack: number, lumaWhite: number, chromaCenter: number,
 *            chromaSpan: number}}
 */
export function limitedRange(bits = 8) {
  const depth = inRange(integer(bits, 'bits'), 1, 16, 'bits');
  const levels = 2 ** depth - 1;
  const shift = 2 ** (depth - 8);
  return {
    lumaBlack: (16 * shift) / levels,
    lumaWhite: (235 * shift) / levels,
    chromaCenter: (128 * shift) / levels,
    chromaSpan: (224 * shift) / levels,
  };
}

/**
 * RGB to signed YUV.
 * @param {{r: number, g: number, b: number}|number[]} rgb
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{y: number, u: number, v: number}}
 */
export function rgbToYuv(rgb, options = {}) {
  const value = rgbValue(rgb);
  const { kr, kg, kb } = resolveLumaMatrix(options.matrix);
  const fullY = kr * value.r + kg * value.g + kb * value.b;
  const fullU = (value.b - fullY) / (2 * (1 - kb));
  const fullV = (value.r - fullY) / (2 * (1 - kr));
  const scale = rangeScale(options);
  return {
    y: scale.lumaOffset + fullY * scale.lumaSpan,
    u: fullU * scale.chromaSpan,
    v: fullV * scale.chromaSpan,
  };
}

/**
 * Signed YUV to RGB. Components may fall outside `[0, 1]` for out-of-gamut
 * input; that is not clamped here.
 * @param {{y: number, u: number, v: number}} yuv
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{r: number, g: number, b: number}}
 */
export function yuvToRgb(yuv, options = {}) {
  const value = yuvValue(yuv);
  const { kr, kg, kb } = resolveLumaMatrix(options.matrix);
  const scale = rangeScale(options);
  const y = (value.y - scale.lumaOffset) / scale.lumaSpan;
  const u = value.u / scale.chromaSpan;
  const v = value.v / scale.chromaSpan;
  const r = y + 2 * (1 - kr) * v;
  const b = y + 2 * (1 - kb) * u;
  const g = (y - kr * r - kb * b) / kg;
  return { r, g, b };
}

/**
 * RGB to code-centred YCbCr.
 * @param {{r: number, g: number, b: number}|number[]} rgb
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{y: number, cb: number, cr: number}}
 */
export function rgbToYCbCr(rgb, options = {}) {
  const yuv = rgbToYuv(rgb, options);
  return yuvToYCbCr(yuv, options);
}

/**
 * Code-centred YCbCr to RGB.
 * @param {{y: number, cb: number, cr: number}} ycbcr
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{r: number, g: number, b: number}}
 */
export function yCbCrToRgb(ycbcr, options = {}) {
  return yuvToRgb(yCbCrToYuv(ycbcr, options), options);
}

/**
 * Signed YUV to code-centred YCbCr.
 * @param {{y: number, u: number, v: number}} yuv
 * @param {{range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{y: number, cb: number, cr: number}}
 */
export function yuvToYCbCr(yuv, options = {}) {
  const value = yuvValue(yuv);
  return { y: value.y, cb: chromaCenter(options) + value.u, cr: chromaCenter(options) + value.v };
}

/**
 * Code-centred YCbCr to signed YUV.
 * @param {{y: number, cb: number, cr: number}} ycbcr
 * @param {{range?: 'full'|'limited', bits?: number}} [options]
 * @returns {{y: number, u: number, v: number}}
 */
export function yCbCrToYuv(ycbcr, options = {}) {
  if (!ycbcr || typeof ycbcr !== 'object') {
    throw new GfxFormatError('ycbcr must be a {y, cb, cr} object', {
      field: 'ycbcr', value: ycbcr,
    });
  }
  const y = finite(ycbcr.y, 'ycbcr.y');
  const cb = finite(ycbcr.cb, 'ycbcr.cb');
  const cr = finite(ycbcr.cr, 'ycbcr.cr');
  const center = chromaCenter(options);
  return { y, u: cb - center, v: cr - center };
}

/**
 * Chroma plane dimensions for a subsampling format.
 * @param {number} width
 * @param {number} height
 * @param {'444'|'422'|'420'} [format]
 * @returns {{width: number, height: number}}
 */
export function chromaDimensions(width, height, format = '420') {
  const w = positive(integer(width, 'width'), 'width');
  const h = positive(integer(height, 'height'), 'height');
  const ratio = FORMATS[format];
  if (!ratio) {
    throw new GfxFormatError(`unknown chroma format "${format}"`, {
      field: 'format', value: format,
    });
  }
  return {
    width: Math.ceil(w / ratio.width),
    height: Math.ceil(h / ratio.height),
  };
}

/**
 * Subsample signed chroma planes.
 * @param {{u: ArrayLike<number>, v: ArrayLike<number>, width: number, height: number}} planes
 * @param {{format?: '444'|'422'|'420', method?: 'average'|'nearest'}} [options]
 * @returns {{u: number[], v: number[], width: number, height: number, format: string}}
 */
export function subsampleChroma(planes, options = {}) {
  const width = positive(integer(planes?.width, 'width'), 'width');
  const height = positive(integer(planes?.height, 'height'), 'height');
  const format = options.format ?? '420';
  const method = options.method ?? 'average';
  if (!FORMATS[format]) {
    throw new GfxFormatError(`unknown chroma format "${format}"`, { field: 'format', value: format });
  }
  if (!['average', 'nearest'].includes(method)) {
    throw new GfxFormatError("method must be 'average' or 'nearest'", {
      field: 'method', value: method,
    });
  }
  planeValues(planes?.u, width * height, 'u');
  planeValues(planes?.v, width * height, 'v');
  if (format === '444') {
    return { u: Array.from(planes.u), v: Array.from(planes.v), width, height, format };
  }
  const size = chromaDimensions(width, height, format);
  const ratio = FORMATS[format];
  const u = new Array(size.width * size.height);
  const v = new Array(size.width * size.height);
  for (let cy = 0; cy < size.height; cy += 1) {
    for (let cx = 0; cx < size.width; cx += 1) {
      if (method === 'nearest') {
        const x = Math.min(width - 1, cx * ratio.width);
        const y = Math.min(height - 1, cy * ratio.height);
        u[cy * size.width + cx] = planes.u[y * width + x];
        v[cy * size.width + cx] = planes.v[y * width + x];
      } else {
        let sumU = 0;
        let sumV = 0;
        let count = 0;
        for (let y = cy * ratio.height; y < Math.min(height, (cy + 1) * ratio.height); y += 1) {
          for (let x = cx * ratio.width; x < Math.min(width, (cx + 1) * ratio.width); x += 1) {
            sumU += planes.u[y * width + x];
            sumV += planes.v[y * width + x];
            count += 1;
          }
        }
        u[cy * size.width + cx] = sumU / count;
        v[cy * size.width + cx] = sumV / count;
      }
    }
  }
  return { u, v, width: size.width, height: size.height, format };
}

/**
 * Upsample chroma planes to the full picture size.
 * @param {{u: ArrayLike<number>, v: ArrayLike<number>, width: number, height: number,
 *          format?: '444'|'422'|'420'}} planes chroma planes
 * @param {{width: number, height: number, format?: '444'|'422'|'420',
 *          method?: 'nearest'|'bilinear'}} options output size
 * @returns {{u: number[], v: number[], width: number, height: number, format: string}}
 */
export function upsampleChroma(planes, options = {}) {
  const cw = positive(integer(planes?.width, 'width'), 'width');
  const ch = positive(integer(planes?.height, 'height'), 'height');
  const width = positive(integer(options.width, 'width'), 'width');
  const height = positive(integer(options.height, 'height'), 'height');
  const format = options.format ?? planes.format ?? '420';
  const method = options.method ?? 'bilinear';
  if (!FORMATS[format]) {
    throw new GfxFormatError(`unknown chroma format "${format}"`, { field: 'format', value: format });
  }
  if (!['nearest', 'bilinear'].includes(method)) {
    throw new GfxFormatError("method must be 'nearest' or 'bilinear'", {
      field: 'method', value: method,
    });
  }
  planeValues(planes?.u, cw * ch, 'u');
  planeValues(planes?.v, cw * ch, 'v');
  if (format === '444') {
    if (cw !== width || ch !== height) {
      throw new GfxRangeError('4:4:4 chroma must match the picture size', {
        field: 'width', value: [cw, ch],
      });
    }
    return { u: Array.from(planes.u), v: Array.from(planes.v), width, height, format };
  }
  const ratio = FORMATS[format];
  const u = new Array(width * height);
  const v = new Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sx;
      let sy;
      if (method === 'nearest') {
        sx = Math.min(cw - 1, Math.floor(x / ratio.width));
        sy = Math.min(ch - 1, Math.floor(y / ratio.height));
      } else {
        sx = Math.min(cw - 1, Math.max(0, (x + 0.5) / ratio.width - 0.5));
        sy = Math.min(ch - 1, Math.max(0, (y + 0.5) / ratio.height - 0.5));
      }
      const index = y * width + x;
      u[index] = samplePlane(planes.u, cw, ch, sx, sy, method === 'bilinear');
      v[index] = samplePlane(planes.v, cw, ch, sx, sy, method === 'bilinear');
    }
  }
  return { u, v, width, height, format };
}

/**
 * Convert a flat RGB image to full-resolution luma plus 4:2:0 chroma.
 * @param {ArrayLike<number>} rgb flat `r, g, b` triples in `[0, 1]`
 * @param {number} width
 * @param {number} height
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number,
 *          chromaMethod?: 'average'|'nearest'}} [options]
 * @returns {{y: number[], u: number[], v: number[], width: number, height: number,
 *            chromaWidth: number, chromaHeight: number, format: string,
 *            matrix: string, range: string}}
 */
export function rgbToYuv420(rgb, width, height, options = {}) {
  const w = positive(integer(width, 'width'), 'width');
  const h = positive(integer(height, 'height'), 'height');
  if (!rgb || typeof rgb.length !== 'number' || rgb.length !== w * h * 3) {
    throw new GfxFormatError(`rgb must hold exactly ${w * h * 3} components`, {
      field: 'rgb', value: rgb?.length,
    });
  }
  const y = new Array(w * h);
  const u = new Array(w * h);
  const v = new Array(w * h);
  for (let index = 0; index < w * h; index += 1) {
    const offset = index * 3;
    const yuv = rgbToYuv({
      r: inRange(rgb[offset], 0, 1, `rgb[${offset}]`),
      g: inRange(rgb[offset + 1], 0, 1, `rgb[${offset + 1}]`),
      b: inRange(rgb[offset + 2], 0, 1, `rgb[${offset + 2}]`),
    }, options);
    y[index] = yuv.y;
    u[index] = yuv.u;
    v[index] = yuv.v;
  }
  const chroma = subsampleChroma({ u, v, width: w, height: h }, {
    format: '420',
    method: options.chromaMethod ?? 'average',
  });
  const matrix = resolveLumaMatrix(options.matrix).id ?? 'custom';
  return {
    y,
    u: chroma.u,
    v: chroma.v,
    width: w,
    height: h,
    chromaWidth: chroma.width,
    chromaHeight: chroma.height,
    format: '420',
    matrix,
    range: options.range ?? 'full',
  };
}

/**
 * Convert a 4:2:0 frame back to a flat RGB image.
 * @param {{y: ArrayLike<number>, u: ArrayLike<number>, v: ArrayLike<number>,
 *          width: number, height: number, chromaWidth?: number,
 *          chromaHeight?: number, format?: string}} frame
 * @param {{matrix?: string|object, range?: 'full'|'limited', bits?: number,
 *          chromaMethod?: 'nearest'|'bilinear'}} [options]
 * @returns {number[]} flat `r, g, b` triples
 */
export function yuv420ToRgb(frame, options = {}) {
  const width = positive(integer(frame?.width, 'width'), 'width');
  const height = positive(integer(frame?.height, 'height'), 'height');
  const format = frame?.format ?? '420';
  const size = chromaDimensions(width, height, format);
  const cw = frame.chromaWidth ?? size.width;
  const ch = frame.chromaHeight ?? size.height;
  planeValues(frame?.y, width * height, 'y');
  planeValues(frame?.u, cw * ch, 'u');
  planeValues(frame?.v, cw * ch, 'v');
  const chroma = upsampleChroma({ u: frame.u, v: frame.v, width: cw, height: ch, format }, {
    width, height, format, method: options.chromaMethod ?? 'bilinear',
  });
  const rgb = new Array(width * height * 3);
  for (let index = 0; index < width * height; index += 1) {
    const value = yuvToRgb({
      y: frame.y[index], u: chroma.u[index], v: chroma.v[index],
    }, options);
    rgb[index * 3] = value.r;
    rgb[index * 3 + 1] = value.g;
    rgb[index * 3 + 2] = value.b;
  }
  return rgb;
}

/** @param {object} options @returns {{lumaOffset:number, lumaSpan:number, chromaSpan:number}} */
function rangeScale(options) {
  const range = options.range ?? 'full';
  if (range === 'full') {
    return { lumaOffset: 0, lumaSpan: 1, chromaSpan: 1 };
  }
  if (range !== 'limited') {
    throw new GfxFormatError("range must be 'full' or 'limited'", {
      field: 'range', value: range,
    });
  }
  const limited = limitedRange(options.bits ?? 8);
  return {
    lumaOffset: limited.lumaBlack,
    lumaSpan: limited.lumaWhite - limited.lumaBlack,
    chromaSpan: limited.chromaSpan,
  };
}

/** @param {object} options @returns {number} */
function chromaCenter(options) {
  const range = options.range ?? 'full';
  if (range === 'full') return 0.5;
  if (range === 'limited') return limitedRange(options.bits ?? 8).chromaCenter;
  throw new GfxFormatError("range must be 'full' or 'limited'", {
    field: 'range', value: range,
  });
}

/** @param {number} kr @param {number} kb @param {string} [id] @param {string} [name] */
function coefficients(kr, kb, id, name) {
  const red = inRange(kr, 0, 1, 'kr');
  const blue = inRange(kb, 0, 1, 'kb');
  if (red + blue >= 1) {
    throw new GfxRangeError('kr + kb must be less than 1', {
      field: 'kr', value: [kr, kb],
    });
  }
  return { ...(id ? { id, name } : {}), kr: red, kg: 1 - red - blue, kb: blue };
}

/** @param {unknown} value @returns {{y:number,u:number,v:number}} */
function yuvValue(value) {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError('yuv must be a {y, u, v} object', { field: 'yuv', value });
  }
  return {
    y: finite(value.y, 'yuv.y'),
    u: finite(value.u, 'yuv.u'),
    v: finite(value.v, 'yuv.v'),
  };
}

/** @param {unknown} plane @param {number} length @param {string} field */
function planeValues(plane, length, field) {
  if (!plane || typeof plane.length !== 'number' || plane.length !== length) {
    throw new GfxFormatError(`${field} must hold exactly ${length} values`, {
      field, value: plane?.length,
    });
  }
  for (let index = 0; index < length; index += 1) {
    finite(plane[index], `${field}[${index}]`);
  }
}

/** @param {ArrayLike<number>} plane @param {number} width @param {number} height */
function samplePlane(plane, width, height, x, y, bilinear) {
  if (!bilinear) return plane[Math.round(y) * width + Math.round(x)];
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = plane[y0 * width + x0] * (1 - fx) + plane[y0 * width + x1] * fx;
  const bottom = plane[y1 * width + x0] * (1 - fx) + plane[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}
