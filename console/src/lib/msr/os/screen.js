/**
 * The compositor's output surface.
 *
 * Everything the shell draws lands in one RGBA `Surface` (the same scanline
 * rasterizer the SVG/HTML paths use), and `present()` hands the frame to a
 * sink. Two sinks exist in practice:
 *
 *   - the UEFI Graphics Output Protocol, whose blitter wants BGRX rows
 *     (`Surface#toFramebuffer` already produces them);
 *   - a memory or test sink, which keeps the frame for pixel assertions.
 *
 * Damage is tracked as a rectangle list so a future GOP backend can blit only
 * what changed instead of the whole framebuffer. The list is deliberately
 * coarse: once it grows past `MAX_DAMAGE` it collapses to "whole screen",
 * because merging many small rects costs more than one full blit.
 */

import { Surface } from '../svg/index.js';

/** More dirty rects than this and a full present is cheaper. */
const MAX_DAMAGE = 32;

/** @typedef {{x: number, y: number, width: number, height: number}} Rect */

/** @param {Rect} a @param {Rect} b */
export function intersects(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

export class Screen {
  /**
   * @param {number} width @param {number} height
   * @param {{background?: string}} [options]
   */
  constructor(width, height, options = {}) {
    this.surface = new Surface(width, height, {
      background: options.background ?? '#14141b',
    });
    /** @type {Rect[]} */
    this.damage = [{ x: 0, y: 0, width: this.surface.width, height: this.surface.height }];
    /** True when at least one rect has not been presented yet. */
    this.needsPaint = true;
    /** Number of frames handed to a sink, for tests and diagnostics. */
    this.presented = 0;
  }

  get width() {
    return this.surface.width;
  }

  get height() {
    return this.surface.height;
  }

  /** @returns {Rect} */
  get bounds() {
    return { x: 0, y: 0, width: this.width, height: this.height };
  }

  /**
   * Mark a region dirty. `null` means the whole screen.
   * @param {Rect|null} [rect]
   */
  invalidate(rect = null) {
    const area = rect ? this.#clip(rect) : this.bounds;
    this.needsPaint = true;
    if (!area || area.width <= 0 || area.height <= 0) return;
    if (this.damage.length >= MAX_DAMAGE) {
      this.damage = [this.bounds];
      return;
    }
    this.damage.push(area);
  }

  /** Forget the accumulated damage after a present. */
  clearDamage() {
    this.damage = [];
    this.needsPaint = false;
  }

  /**
   * Hand the current frame to a sink and clear the damage.
   *
   * A sink is either a function or an object with `present(frame)`. The frame
   * is `{ width, height, data }` where `data` is BGRX rows, the GOP contract.
   *
   * @param {((frame: {width:number, height:number, data:Uint8Array}) => void) |
   *         {present: (frame: {width:number, height:number, data:Uint8Array}) => void}} sink
   * @param {{framebuffer?: object}} [options]
   * @returns {{width:number, height:number, data:Uint8Array}}
   */
  present(sink, options = {}) {
    const frame = {
      width: this.width,
      height: this.height,
      data: this.surface.toFramebuffer(options.framebuffer),
    };
    if (typeof sink === 'function') sink(frame);
    else if (sink && typeof sink.present === 'function') sink.present(frame);
    else throw new TypeError('present expects a frame sink');
    this.presented += 1;
    this.clearDamage();
    return frame;
  }

  /** Read one pixel as `{r,g,b,a}` (straight alpha). @param {number} x @param {number} y */
  pixel(x, y) {
    return this.surface.getPixel(x, y);
  }

  /** @param {Rect} rect @returns {Rect|null} */
  #clip(rect) {
    const x = Math.max(0, Math.floor(rect.x));
    const y = Math.max(0, Math.floor(rect.y));
    const right = Math.min(this.width, Math.ceil(rect.x + rect.width));
    const bottom = Math.min(this.height, Math.ceil(rect.y + rect.height));
    if (right <= x || bottom <= y) return null;
    return { x, y, width: right - x, height: bottom - y };
  }
}
