/**
 * Owned canvas: a DOM-addressable surface.
 *
 * A canvas is not a graphics driver. It is an `EventTarget` whose bytes come
 * from the same `Surface` the SVG and HTML renderers use. The 2D context is the
 * canvas itself, so a document, a window and a framebuffer all refer to one
 * address and one pixel buffer.
 */

import { EventTarget } from '../html/events.js';
import { Surface } from '../svg/index.js';

/** @returns {any} */
function surfaceFrom(value) {
  if (value instanceof Surface) return value;
  if (value && value.surface instanceof Surface) return value.surface;
  return null;
}

export class Canvas extends EventTarget {
  /**
   * @param {number|Surface|{surface:Surface}} width
   * @param {number} [height]
   * @param {{background?:any, samples?:number}} [options]
   */
  constructor(width, height = 1, options = {}) {
    super();
    const existing = surfaceFrom(width);
    if (existing) {
      this.adopt(existing);
    } else {
      this.adopt(new Surface(width, height, options));
    }
    this.fillStyle = '#000000';
  }

  /**
   * Replace the backing surface while keeping this canvas identity.
   * @param {Surface} surface
   */
  adopt(surface) {
    if (!(surface instanceof Surface)) throw new TypeError('canvas requires a Surface');
    this.surface = surface;
    this.width = surface.width;
    this.height = surface.height;
    this.data = surface.data;
    return this;
  }

  /** @param {string} [kind] */
  getContext(kind = '2d') {
    return String(kind) === '2d' ? this : null;
  }

  /** @param {any} color */
  fill(color) {
    this.surface.fill(color);
    return this;
  }

  /** @param {any} color */
  clear(color = { r: 0, g: 0, b: 0, a: 0 }) {
    this.surface.clear(color);
    return this;
  }

  /** @param {number} x @param {number} y @param {number} w @param {number} h */
  clearRect(x, y, w, h) {
    const left = Math.max(0, Math.floor(x));
    const top = Math.max(0, Math.floor(y));
    const right = Math.min(this.width, Math.ceil(x + w));
    const bottom = Math.min(this.height, Math.ceil(y + h));
    for (let row = top; row < bottom; row++) {
      const start = (row * this.width + left) * 4;
      this.data.fill(0, start, (right - left) * 4);
    }
    return this;
  }

  /** @param {number} x @param {number} y @param {number} w @param {number} h
   *  @param {any} [color] */
  fillRect(x, y, w, h, color = this.fillStyle) {
    this.surface.fillRect(x, y, w, h, color);
    return this;
  }

  /** @param {number} x @param {number} y @param {any} color */
  setPixel(x, y, color) {
    this.surface.setPixel(x, y, color);
    return this;
  }

  /** @param {number} x @param {number} y */
  getPixel(x, y) {
    return this.surface.getPixel(x, y);
  }

  /** @returns {{width:number, height:number, data:Uint8Array}} */
  getImageData() {
    return { width: this.width, height: this.height, data: this.data };
  }

  /** @returns {Uint8Array} BGRX rows in the shared framebuffer contract. */
  toFramebuffer(options) {
    return this.surface.toFramebuffer(options);
  }
}
