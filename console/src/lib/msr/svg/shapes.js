/**
 * SVG basic-shape geometry.
 *
 * Every shape is converted to absolute path segments so the rasterizer has one
 * representation to flatten. Rounded rectangles and ellipses use cubic Bézier
 * arcs; the error against a true ellipse is below a quarter of a unit at the
 * radii used by icons and UI.
 */

import { SvgError } from '../errors.js';
import { parseNumberList } from './numbers.js';
import { arcToCubics } from './path.js';

const KAPPA = 0.5522847498307936;

/** @param {number} x @param {number} y @param {number} width @param {number} height */
export function rectSegments(x, y, width, height) {
  if (width < 0 || height < 0) throw new SvgError('rect width and height must not be negative');
  if (width === 0 || height === 0) return [];
  return [
    { type: 'M', x, y },
    { type: 'L', x: x + width, y },
    { type: 'L', x: x + width, y: y + height },
    { type: 'L', x, y: y + height },
    { type: 'Z' },
  ];
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {number} height
 * @param {number} rx
 * @param {number} ry
 */
export function roundedRectSegments(x, y, width, height, rx, ry) {
  if (width < 0 || height < 0) throw new SvgError('rect width and height must not be negative');
  if (width === 0 || height === 0) return [];
  if (rx <= 0 || ry <= 0) return rectSegments(x, y, width, height);
  const radiusX = Math.min(rx, width / 2);
  const radiusY = Math.min(ry, height / 2);
  /** @type {Array<object>} */
  const segments = [{ type: 'M', x: x + radiusX, y }];
  const corners = [
    [x + width - radiusX, y, x + width, y + radiusY],
    [x + width, y + height - radiusY, x + width - radiusX, y + height],
    [x + radiusX, y + height, x, y + height - radiusY],
    [x, y + radiusY, x + radiusX, y],
  ];
  for (const [x1, y1, x2, y2] of corners) {
    if (x1 !== segments[segments.length - 1].x || y1 !== segments[segments.length - 1].y) {
      segments.push({ type: 'L', x: x1, y: y1 });
    }
    if (radiusX === 0 || radiusY === 0) {
      segments.push({ type: 'L', x: x2, y: y2 });
    } else {
      for (const curve of arcToCubics(x1, y1, radiusX, radiusY, 0, false, true, x2, y2)) {
        segments.push(curve);
      }
    }
  }
  segments.push({ type: 'Z' });
  return segments;
}

/** @param {number} cx @param {number} cy @param {number} rx @param {number} ry */
export function ellipseSegments(cx, cy, rx, ry) {
  if (rx < 0 || ry < 0) throw new SvgError('ellipse radii must not be negative');
  if (rx === 0 || ry === 0) return [];
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    { type: 'M', x: cx + rx, y: cy },
    { type: 'C', x1: cx + rx, y1: cy + ky, x2: cx + kx, y2: cy + ry, x: cx, y: cy + ry },
    { type: 'C', x1: cx - kx, y1: cy + ry, x2: cx - rx, y2: cy + ky, x: cx - rx, y: cy },
    { type: 'C', x1: cx - rx, y1: cy - ky, x2: cx - kx, y2: cy - ry, x: cx, y: cy - ry },
    { type: 'C', x1: cx + kx, y1: cy - ry, x2: cx + rx, y2: cy - ky, x: cx + rx, y: cy },
    { type: 'Z' },
  ];
}

/** @param {number} x1 @param {number} y1 @param {number} x2 @param {number} y2 */
export function lineSegments(x1, y1, x2, y2) {
  return [
    { type: 'M', x: x1, y: y1 },
    { type: 'L', x: x2, y: y2 },
  ];
}

/**
 * @param {Array<{x:number, y:number}>} points
 * @param {boolean} close
 */
export function polylineSegments(points, close) {
  if (points.length === 0) return [];
  /** @type {Array<object>} */
  const segments = [{ type: 'M', x: points[0].x, y: points[0].y }];
  for (let i = 1; i < points.length; i++) {
    segments.push({ type: 'L', x: points[i].x, y: points[i].y });
  }
  if (close) segments.push({ type: 'Z' });
  return segments;
}

/**
 * Parse a `points` attribute.
 * @param {string} source
 * @returns {Array<{x:number, y:number}>}
 */
export function parsePoints(source) {
  const numbers = parseNumberList(source, 'points');
  if (numbers.length % 2 !== 0) {
    throw new SvgError(`points attribute has ${numbers.length} numbers, expected an even count`);
  }
  const points = [];
  for (let i = 0; i < numbers.length; i += 2) {
    points.push({ x: numbers[i], y: numbers[i + 1] });
  }
  return points;
}
