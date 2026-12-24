/**
 * RGBA raster surface with an anti-aliased scanline polygon filler.
 *
 * The filler evaluates every contour together, so overlapping subpaths obey
 * the non-zero or even-odd rule instead of being blended twice. Vertical
 * coverage is sampled (`samples` sub-rows per pixel) while horizontal coverage
 * is computed exactly from the span endpoints, which keeps axis-aligned edges
 * crisp and slanted edges smooth without supersampling the whole surface.
 *
 * Alpha is stored straight (not premultiplied) and composited with the standard
 * source-over formula.
 */

import { SvgError } from '../errors.js';
import { parseColor } from './color.js';

/** @typedef {{r:number, g:number, b:number, a:number}} Color */
/** @typedef {{points:Array<{x:number, y:number}>, closed:boolean}} Contour */

export class Surface {
  /**
   * @param {number} width
   * @param {number} height
   * @param {{background?:string|Color|null, samples?:number}} [options]
   */
  constructor(width, height, options = {}) {
    const w = Math.round(Number(width));
    const h = Math.round(Number(height));
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
      throw new SvgError(`invalid surface size ${width}x${height}`);
    }
    this.width = w;
    this.height = h;
    this.samples = Math.max(1, Math.round(options.samples ?? 4));
    /** @type {Uint8Array} */
    this.data = new Uint8Array(w * h * 4);
    if (options.background !== null && options.background !== undefined) {
      this.fill(options.background);
    }
  }

  /**
   * Fill the whole surface with an opaque or translucent color.
   * @param {string|Color} color
   */
  fill(color) {
    const c = normalizeColor(color);
    for (let offset = 0; offset < this.data.length; offset += 4) {
      this.data[offset] = c.r;
      this.data[offset + 1] = c.g;
      this.data[offset + 2] = c.b;
      this.data[offset + 3] = Math.round(c.a * 255);
    }
    return this;
  }

  /** @param {string|Color} color */
  clear(color = { r: 0, g: 0, b: 0, a: 0 }) {
    this.data.fill(0);
    return this.fill(color);
  }

  /**
   * Read a pixel as straight RGBA.
   * @param {number} x
   * @param {number} y
   */
  getPixel(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
        x >= this.width || y >= this.height) {
      throw new SvgError(`pixel (${x},${y}) is outside the surface`);
    }
    const offset = (y * this.width + x) * 4;
    return {
      r: this.data[offset],
      g: this.data[offset + 1],
      b: this.data[offset + 2],
      a: this.data[offset + 3] / 255,
    };
  }

  /**
   * Replace a pixel.
   * @param {number} x
   * @param {number} y
   * @param {string|Color} color
   */
  setPixel(x, y, color) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
        x >= this.width || y >= this.height) {
      throw new SvgError(`pixel (${x},${y}) is outside the surface`);
    }
    const c = normalizeColor(color);
    const offset = (y * this.width + x) * 4;
    this.data[offset] = c.r;
    this.data[offset + 1] = c.g;
    this.data[offset + 2] = c.b;
    this.data[offset + 3] = Math.round(c.a * 255);
    return this;
  }

  /**
   * Source-over composite one pixel.
   * @param {number} x
   * @param {number} y
   * @param {Color} color
   * @param {number} [opacity]
   */
  blendPixel(x, y, color, opacity = 1) {
    const alpha = color.a * opacity;
    if (alpha <= 0) return;
    const offset = (y * this.width + x) * 4;
    const data = this.data;
    if (alpha >= 1) {
      data[offset] = color.r;
      data[offset + 1] = color.g;
      data[offset + 2] = color.b;
      data[offset + 3] = 255;
      return;
    }
    const destinationAlpha = data[offset + 3] / 255;
    const outAlpha = alpha + destinationAlpha * (1 - alpha);
    if (outAlpha <= 0) return;
    data[offset] = Math.round((color.r * alpha +
      data[offset] * destinationAlpha * (1 - alpha)) / outAlpha);
    data[offset + 1] = Math.round((color.g * alpha +
      data[offset + 1] * destinationAlpha * (1 - alpha)) / outAlpha);
    data[offset + 2] = Math.round((color.b * alpha +
      data[offset + 2] * destinationAlpha * (1 - alpha)) / outAlpha);
    data[offset + 3] = Math.round(outAlpha * 255);
  }

  /**
   * Fill contours in surface pixel coordinates.
   *
   * @param {Contour[]} contours
   * @param {string|Color} paint
   * @param {{fillRule?:'nonzero'|'evenodd', opacity?:number, samples?:number}} [options]
   */
  fillContours(contours, paint, options = {}) {
    const color = normalizeColor(paint);
    const fillRule = options.fillRule ?? 'nonzero';
    if (fillRule !== 'nonzero' && fillRule !== 'evenodd') {
      throw new SvgError(`unsupported fill rule "${fillRule}"`);
    }
    const opacity = options.opacity ?? 1;
    const samples = Math.max(1, Math.round(options.samples ?? this.samples));
    if (color.a <= 0 || opacity <= 0) return this;
    if (contours.length === 0) return this;

    let minY = Infinity;
    let maxY = -Infinity;
    let edgeCount = 0;
    for (const contour of contours) {
      if (contour.points.length >= 2) edgeCount += contour.points.length;
      for (const point of contour.points) {
        if (point.y < minY) minY = point.y;
        if (point.y > maxY) maxY = point.y;
      }
    }
    if (edgeCount === 0 || !Number.isFinite(minY)) return this;

    const firstRow = Math.max(0, Math.floor(minY));
    const lastRow = Math.min(this.height - 1, Math.floor(maxY));
    const coverage = new Float64Array(this.width);
    /** @type {Array<{x:number, direction:number}>} */
    const crossings = [];
    const width = this.width;
    const data = this.data;
    const baseAlpha = color.a * opacity;

    for (let row = firstRow; row <= lastRow; row++) {
      coverage.fill(0);
      for (let sample = 0; sample < samples; sample++) {
        const y = row + (sample + 0.5) / samples;
        crossings.length = 0;
        for (const contour of contours) {
          const points = contour.points;
          if (points.length < 2) continue;
          for (let i = 0; i < points.length; i++) {
            const a = points[i];
            const b = points[(i + 1) % points.length];
            if (a.y === b.y) continue;
            const direction = b.y > a.y ? 1 : -1;
            const low = direction > 0 ? a.y : b.y;
            const high = direction > 0 ? b.y : a.y;
            if (y < low || y >= high) continue;
            const x = a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y);
            crossings.push({ x, direction });
          }
        }
        if (crossings.length < 2) continue;
        crossings.sort((a, b) => a.x - b.x);

        if (fillRule === 'evenodd') {
          for (let i = 0; i + 1 < crossings.length; i += 2) {
            addSpanCoverage(coverage, crossings[i].x, crossings[i + 1].x, width, samples);
          }
        } else {
          let winding = 0;
          let spanStart = 0;
          let inside = false;
          for (const crossing of crossings) {
            const before = winding;
            winding += crossing.direction;
            if (!inside && before === 0 && winding !== 0) {
              spanStart = crossing.x;
              inside = true;
            } else if (inside && before !== 0 && winding === 0) {
              addSpanCoverage(coverage, spanStart, crossing.x, width, samples);
              inside = false;
            }
          }
        }
      }

      for (let x = 0; x < width; x++) {
        const amount = coverage[x];
        if (amount <= 0) continue;
        const alpha = baseAlpha * (amount > 1 ? 1 : amount);
        const offset = (row * width + x) * 4;
        if (alpha >= 1) {
          data[offset] = color.r;
          data[offset + 1] = color.g;
          data[offset + 2] = color.b;
          data[offset + 3] = 255;
          continue;
        }
        const destinationAlpha = data[offset + 3] / 255;
        const outAlpha = alpha + destinationAlpha * (1 - alpha);
        if (outAlpha <= 0) continue;
        data[offset] = Math.round((color.r * alpha +
          data[offset] * destinationAlpha * (1 - alpha)) / outAlpha);
        data[offset + 1] = Math.round((color.g * alpha +
          data[offset + 1] * destinationAlpha * (1 - alpha)) / outAlpha);
        data[offset + 2] = Math.round((color.b * alpha +
          data[offset + 2] * destinationAlpha * (1 - alpha)) / outAlpha);
        data[offset + 3] = Math.round(outAlpha * 255);
      }
    }
    return this;
  }

  /**
   * Convenience wrapper for an axis-aligned rectangle.
   * @param {number} x
   * @param {number} y
   * @param {number} width
   * @param {number} height
   * @param {string|Color} paint
   * @param {object} [options]
   */
  fillRect(x, y, width, height, paint, options = {}) {
    return this.fillContours([{
      closed: true,
      points: [
        { x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height },
      ],
    }], paint, options);
  }

  /**
   * Composite another surface over this one, optionally at an offset.
   *
   * Without `offset` the source must match this surface exactly (the SVG
   * group-opacity path). With `offset` the source is blitted at integral
   * page coordinates and clipped to the destination bounds (the HTML group
   * path, where the offscreen layer only covers the element's box).
   * @param {Surface} source
   * @param {number} [opacity]
   * @param {{x?:number, y?:number}} [offset]
   */
  composite(source, opacity = 1, offset = null) {
    if (!(source instanceof Surface)) throw new SvgError('composite expects a Surface');
    if (!offset && (source.width !== this.width || source.height !== this.height)) {
      throw new SvgError('composite requires matching surface sizes');
    }
    if (opacity <= 0) return this;
    const dx = offset ? Math.round(offset.x ?? 0) : 0;
    const dy = offset ? Math.round(offset.y ?? 0) : 0;
    for (let sy = 0; sy < source.height; sy++) {
      const ty = sy + dy;
      if (ty < 0 || ty >= this.height) continue;
      for (let sx = 0; sx < source.width; sx++) {
        const tx = sx + dx;
        if (tx < 0 || tx >= this.width) continue;
        const offsetIndex = (sy * source.width + sx) * 4;
        const alpha = (source.data[offsetIndex + 3] / 255) * opacity;
        if (alpha <= 0) continue;
        this.blendPixel(tx, ty, {
          r: source.data[offsetIndex],
          g: source.data[offsetIndex + 1],
          b: source.data[offsetIndex + 2],
          a: alpha,
        });
      }
    }
    return this;
  }

  /** @returns {Uint8Array} */
  toRGBA() {
    return Uint8Array.from(this.data);
  }

  /** @returns {Uint8Array} */
  toBGRA() {
    const out = new Uint8Array(this.data.length);
    for (let offset = 0; offset < this.data.length; offset += 4) {
      out[offset] = this.data[offset + 2];
      out[offset + 1] = this.data[offset + 1];
      out[offset + 2] = this.data[offset];
      out[offset + 3] = this.data[offset + 3];
    }
    return out;
  }

  /**
   * Copy rows into a GOP-style framebuffer with an optional stride.
   *
   * GOP framebuffers store BGRX, so the output has blue in the low byte of
   * each pixel, matching what a UEFI blitter would read. Padding pixels are
   * left zero.
   * @param {{stride?:number}} [options]
   */
  toFramebuffer(options = {}) {
    const stride = options.stride ?? this.width;
    if (!Number.isInteger(stride) || stride < this.width) {
      throw new SvgError(`framebuffer stride ${stride} is smaller than the surface`);
    }
    const out = new Uint8Array(stride * this.height * 4);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const src = (y * this.width + x) * 4;
        const dst = (y * stride + x) * 4;
        out[dst] = this.data[src + 2];
        out[dst + 1] = this.data[src + 1];
        out[dst + 2] = this.data[src];
        out[dst + 3] = this.data[src + 3];
      }
    }
    return out;
  }

  /** @returns {{width:number, height:number, data:Uint8Array}} */
  toImageData() {
    return { width: this.width, height: this.height, data: this.toRGBA() };
  }
}

/**
 * @param {string|Color} value
 * @returns {Color}
 */
function normalizeColor(value) {
  if (typeof value === 'string') return parseColor(value);
  if (!value || typeof value !== 'object') throw new SvgError('invalid color object');
  const { r, g, b, a = 1 } = value;
  for (const channel of [r, g, b]) {
    if (!Number.isFinite(channel) || channel < 0 || channel > 255) {
      throw new SvgError('color channels must be between 0 and 255');
    }
  }
  if (!Number.isFinite(a) || a < 0 || a > 1) throw new SvgError('color alpha must be between 0 and 1');
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a };
}

/**
 * Add horizontal coverage for one span to the row buffer.
 * @param {Float64Array} coverage
 * @param {number} start
 * @param {number} end
 * @param {number} width
 * @param {number} samples
 */
function addSpanCoverage(coverage, start, end, width, samples) {
  const x0 = Math.max(0, start);
  const x1 = Math.min(width, end);
  if (x1 <= x0) return;
  const first = Math.floor(x0);
  const last = Math.ceil(x1) - 1;
  const weight = 1 / samples;
  for (let x = first; x <= last; x++) {
    const overlap = Math.min(x1, x + 1) - Math.max(x0, x);
    if (overlap > 0) coverage[x] += overlap * weight;
  }
}
