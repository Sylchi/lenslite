/**
 * SVG path data parsing and flattening.
 *
 * `parsePathData` accepts every path command (`M L H V C S Q T A Z`, absolute
 * and relative), including implicit repetition, and normalises arcs and
 * shorthands into absolute `M`, `L`, `C`, `Q` and `Z` segments.
 *
 * `flattenPath` turns those segments into polylines with adaptive de Casteljau
 * subdivision. Callers flatten in the coordinate space they will rasterize in
 * and choose a tolerance in pixels, so text and transformed geometry stay
 * visually smooth without a fixed segment count.
 */

import { SvgError } from '../errors.js';
import { applyMatrix } from './transform.js';

/** @typedef {{x:number, y:number}} Point */
/** @typedef {{points:Point[], closed:boolean}} Contour */
/** @typedef {object} Segment */

const COMMANDS = 'MmZzLlHhVvCcSsQqTtAa';

/**
 * @param {string} source
 * @returns {Segment[]}
 */
export function parsePathData(source) {
  const scanner = new Scanner(String(source));
  /** @type {Segment[]} */
  const segments = [];
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  /** @type {{x:number, y:number}|null} */
  let lastCubic = null;
  /** @type {{x:number, y:number}|null} */
  let lastQuad = null;
  let command = '';

  while (!scanner.eof()) {
    scanner.skip();
    if (scanner.eof()) break;
    const ch = scanner.peek();
    if (isCommand(ch)) {
      command = ch;
      scanner.pos++;
    } else if (command === '') {
      throw scanner.error(`path data must start with a command, found "${ch}"`);
    } else if (command === 'Z' || command === 'z') {
      throw scanner.error('unexpected number after close-path');
    }
    const upper = command.toUpperCase();
    const relative = command !== upper;

    if (upper === 'Z') {
      segments.push({ type: 'Z' });
      cx = sx;
      cy = sy;
      lastCubic = null;
      lastQuad = null;
      command = '';
      continue;
    }

    switch (upper) {
      case 'M': {
        let first = true;
        do {
          const x = scanner.number('x');
          const y = scanner.number('y');
          const px = relative ? cx + x : x;
          const py = relative ? cy + y : y;
          if (first) {
            segments.push({ type: 'M', x: px, y: py });
            sx = px;
            sy = py;
            first = false;
          } else {
            segments.push({ type: 'L', x: px, y: py });
          }
          cx = px;
          cy = py;
        } while (scanner.hasNumber());
        lastCubic = null;
        lastQuad = null;
        break;
      }
      case 'L': {
        do {
          const x = scanner.number('x');
          const y = scanner.number('y');
          cx = relative ? cx + x : x;
          cy = relative ? cy + y : y;
          segments.push({ type: 'L', x: cx, y: cy });
        } while (scanner.hasNumber());
        lastCubic = null;
        lastQuad = null;
        break;
      }
      case 'H': {
        do {
          const x = scanner.number('x');
          cx = relative ? cx + x : x;
          segments.push({ type: 'L', x: cx, y: cy });
        } while (scanner.hasNumber());
        lastCubic = null;
        lastQuad = null;
        break;
      }
      case 'V': {
        do {
          const y = scanner.number('y');
          cy = relative ? cy + y : y;
          segments.push({ type: 'L', x: cx, y: cy });
        } while (scanner.hasNumber());
        lastCubic = null;
        lastQuad = null;
        break;
      }
      case 'C': {
        do {
          const x1 = scanner.number('x1');
          const y1 = scanner.number('y1');
          const x2 = scanner.number('x2');
          const y2 = scanner.number('y2');
          const x = scanner.number('x');
          const y = scanner.number('y');
          const c1 = relative ? { x: cx + x1, y: cy + y1 } : { x: x1, y: y1 };
          const c2 = relative ? { x: cx + x2, y: cy + y2 } : { x: x2, y: y2 };
          const p = relative ? { x: cx + x, y: cy + y } : { x, y };
          segments.push({ type: 'C', x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, x: p.x, y: p.y });
          lastCubic = c2;
          lastQuad = null;
          cx = p.x;
          cy = p.y;
        } while (scanner.hasNumber());
        break;
      }
      case 'S': {
        do {
          const x2 = scanner.number('x2');
          const y2 = scanner.number('y2');
          const x = scanner.number('x');
          const y = scanner.number('y');
          const c1 = lastCubic
            ? { x: 2 * cx - lastCubic.x, y: 2 * cy - lastCubic.y }
            : { x: cx, y: cy };
          const c2 = relative ? { x: cx + x2, y: cy + y2 } : { x: x2, y: y2 };
          const p = relative ? { x: cx + x, y: cy + y } : { x, y };
          segments.push({ type: 'C', x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, x: p.x, y: p.y });
          lastCubic = c2;
          lastQuad = null;
          cx = p.x;
          cy = p.y;
        } while (scanner.hasNumber());
        break;
      }
      case 'Q': {
        do {
          const x1 = scanner.number('x1');
          const y1 = scanner.number('y1');
          const x = scanner.number('x');
          const y = scanner.number('y');
          const control = relative ? { x: cx + x1, y: cy + y1 } : { x: x1, y: y1 };
          const p = relative ? { x: cx + x, y: cy + y } : { x, y };
          segments.push({ type: 'Q', x1: control.x, y1: control.y, x: p.x, y: p.y });
          lastQuad = control;
          lastCubic = null;
          cx = p.x;
          cy = p.y;
        } while (scanner.hasNumber());
        break;
      }
      case 'T': {
        do {
          const x = scanner.number('x');
          const y = scanner.number('y');
          const control = lastQuad
            ? { x: 2 * cx - lastQuad.x, y: 2 * cy - lastQuad.y }
            : { x: cx, y: cy };
          const p = relative ? { x: cx + x, y: cy + y } : { x, y };
          segments.push({ type: 'Q', x1: control.x, y1: control.y, x: p.x, y: p.y });
          lastQuad = control;
          lastCubic = null;
          cx = p.x;
          cy = p.y;
        } while (scanner.hasNumber());
        break;
      }
      case 'A': {
        do {
          const rx = scanner.number('rx');
          const ry = scanner.number('ry');
          const rotation = scanner.number('x-axis-rotation');
          const largeArc = scanner.flag('large-arc-flag');
          const sweep = scanner.flag('sweep-flag');
          const x = scanner.number('x');
          const y = scanner.number('y');
          const p = relative ? { x: cx + x, y: cy + y } : { x, y };
          if (rx === 0 || ry === 0) {
            segments.push({ type: 'L', x: p.x, y: p.y });
          } else {
            const curves = arcToCubics(cx, cy, rx, ry, rotation, largeArc, sweep, p.x, p.y);
            if (curves.length === 0) {
              // Coincident endpoints: the arc is omitted, but the current point
              // still remains where it was.
            } else {
              for (const curve of curves) segments.push(curve);
            }
          }
          lastCubic = null;
          lastQuad = null;
          cx = p.x;
          cy = p.y;
        } while (scanner.hasNumber());
        break;
      }
      default:
        throw scanner.error(`unsupported path command "${ch}"`);
    }
  }
  return segments;
}

class Scanner {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
    this.pos = 0;
  }

  eof() {
    return this.pos >= this.text.length;
  }

  peek() {
    return this.text[this.pos];
  }

  skip() {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === ',') {
        this.pos++;
      } else {
        break;
      }
    }
  }

  hasNumber() {
    const saved = this.pos;
    this.skip();
    const ch = this.text[this.pos];
    const result = ch !== undefined && (ch === '+' || ch === '-' || ch === '.' || (ch >= '0' && ch <= '9'));
    this.pos = saved;
    return result;
  }

  number(what) {
    this.skip();
    const start = this.pos;
    const text = this.text;
    if (this.pos < text.length && (text[this.pos] === '+' || text[this.pos] === '-')) this.pos++;
    let digits = 0;
    while (this.pos < text.length && text[this.pos] >= '0' && text[this.pos] <= '9') {
      this.pos++;
      digits++;
    }
    if (this.pos < text.length && text[this.pos] === '.') {
      this.pos++;
      while (this.pos < text.length && text[this.pos] >= '0' && text[this.pos] <= '9') {
        this.pos++;
        digits++;
      }
    }
    if (digits === 0) {
      this.pos = start;
      throw this.error(`expected a number for ${what}`);
    }
    if (this.pos < text.length && (text[this.pos] === 'e' || text[this.pos] === 'E')) {
      const exponent = this.pos;
      this.pos++;
      if (this.pos < text.length && (text[this.pos] === '+' || text[this.pos] === '-')) this.pos++;
      let exponentDigits = 0;
      while (this.pos < text.length && text[this.pos] >= '0' && text[this.pos] <= '9') {
        this.pos++;
        exponentDigits++;
      }
      if (exponentDigits === 0) {
        this.pos = exponent;
        throw this.error('malformed exponent in path number');
      }
    }
    const value = Number(text.slice(start, this.pos));
    if (!Number.isFinite(value)) throw this.error(`invalid number for ${what}`);
    return value;
  }

  flag(what) {
    this.skip();
    const ch = this.text[this.pos];
    // Arc flags are single characters, so `0116 0` means large=0, sweep=1,
    // x=16. Reading a number here would swallow the following coordinate.
    if (ch === '0' || ch === '1') {
      this.pos++;
      return ch === '1';
    }
    throw this.error(`${what} must be 0 or 1`);
  }

  error(message) {
    return new SvgError(`${message} at path offset ${this.pos}`);
  }
}

/** @param {string} ch */
function isCommand(ch) {
  return ch !== undefined && COMMANDS.includes(ch);
}

/**
 * Convert an elliptical arc endpoint parameterisation into cubic curves.
 * Implements SVG 1.1 appendix F.6.5.
 *
 * @param {number} x1
 * @param {number} y1
 * @param {number} rx
 * @param {number} ry
 * @param {number} rotationDegrees
 * @param {boolean} largeArc
 * @param {boolean} sweep
 * @param {number} x2
 * @param {number} y2
 * @returns {Array<{type:'C', x1:number, y1:number, x2:number, y2:number, x:number, y:number}>}
 */
export function arcToCubics(x1, y1, rx, ry, rotationDegrees, largeArc, sweep, x2, y2) {
  if (x1 === x2 && y1 === y2) return [];
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (rx === 0 || ry === 0) return [];
  const phi = rotationDegrees * Math.PI / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const numerator = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  const denominator = rx2 * y1p * y1p + ry2 * x1p * x1p;
  const factor = (largeArc === sweep ? -1 : 1) *
    Math.sqrt(Math.max(0, numerator / denominator));
  const cxp = factor * (rx * y1p / ry);
  const cyp = factor * (-ry * x1p / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const start = { x: (x1p - cxp) / rx, y: (y1p - cyp) / ry };
  const end = { x: (-x1p - cxp) / rx, y: (-y1p - cyp) / ry };
  const theta1 = vectorAngle(1, 0, start.x, start.y);
  let delta = vectorAngle(start.x, start.y, end.x, end.y);
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  if (sweep && delta < 0) delta += 2 * Math.PI;

  const segments = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2)));
  const step = delta / segments;
  /** @type {Array<{type:'C', x1:number, y1:number, x2:number, y2:number, x:number, y:number}>} */
  const curves = [];
  let theta = theta1;
  for (let i = 0; i < segments; i++) {
    const next = theta + step;
    const alpha = (4 / 3) * Math.tan(step / 4);
    const p0 = ellipsePoint(cx, cy, rx, ry, cosPhi, sinPhi, theta);
    const p1 = ellipsePoint(cx, cy, rx, ry, cosPhi, sinPhi, next);
    const d0 = ellipseDerivative(rx, ry, cosPhi, sinPhi, theta);
    const d1 = ellipseDerivative(rx, ry, cosPhi, sinPhi, next);
    curves.push({
      type: 'C',
      x1: p0.x + alpha * d0.x,
      y1: p0.y + alpha * d0.y,
      x2: p1.x - alpha * d1.x,
      y2: p1.y - alpha * d1.y,
      x: i === segments - 1 ? x2 : p1.x,
      y: i === segments - 1 ? y2 : p1.y,
    });
    theta = next;
  }
  return curves;
}

/**
 * @param {number} ux @param {number} uy @param {number} vx @param {number} vy
 */
function vectorAngle(ux, uy, vx, vy) {
  const dot = ux * vx + uy * vy;
  const length = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
  if (length === 0) return 0;
  const value = Math.max(-1, Math.min(1, dot / length));
  const angle = Math.acos(value);
  return ux * vy - uy * vx < 0 ? -angle : angle;
}

function ellipsePoint(cx, cy, rx, ry, cosPhi, sinPhi, theta) {
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return {
    x: cx + rx * cos * cosPhi - ry * sin * sinPhi,
    y: cy + rx * cos * sinPhi + ry * sin * cosPhi,
  };
}

function ellipseDerivative(rx, ry, cosPhi, sinPhi, theta) {
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return {
    x: -rx * sin * cosPhi - ry * cos * sinPhi,
    y: -rx * sin * sinPhi + ry * cos * cosPhi,
  };
}

/**
 * Flatten path segments into contours.
 *
 * @param {Segment[]} segments
 * @param {{tolerance?:number, maxDepth?:number}} [options]
 * @returns {Contour[]}
 */
export function flattenPath(segments, options = {}) {
  const tolerance = options.tolerance ?? 0.15;
  const maxDepth = options.maxDepth ?? 18;
  /** @type {Contour[]} */
  const contours = [];
  /** @type {Contour|null} */
  let current = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  const finish = () => {
    if (current && current.points.length > 0) {
      dedupe(current.points);
      if (current.points.length > 0) contours.push(current);
    }
    current = null;
  };
  const ensure = () => {
    if (!current) current = { points: [{ x: cx, y: cy }], closed: false };
    return current;
  };
  const add = (/** @type {Point} */ point) => {
    const contour = ensure();
    addPoint(contour.points, point);
  };

  for (const segment of segments) {
    switch (segment.type) {
      case 'M':
        finish();
        cx = segment.x;
        cy = segment.y;
        sx = cx;
        sy = cy;
        current = { points: [{ x: cx, y: cy }], closed: false };
        break;
      case 'L':
        add({ x: segment.x, y: segment.y });
        cx = segment.x;
        cy = segment.y;
        break;
      case 'C': {
        const contour = ensure();
        flattenCubic({ x: cx, y: cy },
          { x: segment.x1, y: segment.y1 },
          { x: segment.x2, y: segment.y2 },
          { x: segment.x, y: segment.y },
          tolerance, contour.points, maxDepth);
        cx = segment.x;
        cy = segment.y;
        break;
      }
      case 'Q': {
        const contour = ensure();
        flattenQuadratic({ x: cx, y: cy },
          { x: segment.x1, y: segment.y1 },
          { x: segment.x, y: segment.y },
          tolerance, contour.points, maxDepth);
        cx = segment.x;
        cy = segment.y;
        break;
      }
      case 'Z':
        if (current) {
          current.closed = true;
          finish();
        }
        cx = sx;
        cy = sy;
        break;
      default:
        throw new SvgError(`unsupported path segment "${segment.type}"`);
    }
  }
  finish();
  return contours;
}

/** @param {Point[]} points */
function dedupe(points) {
  let write = 1;
  for (let read = 1; read < points.length; read++) {
    const previous = points[write - 1];
    const point = points[read];
    if (Math.abs(point.x - previous.x) > 1e-9 || Math.abs(point.y - previous.y) > 1e-9) {
      points[write++] = point;
    }
  }
  points.length = write;
}

/** @param {Point[]} points @param {Point} point */
function addPoint(points, point) {
  const last = points[points.length - 1];
  if (last && Math.abs(last.x - point.x) <= 1e-9 && Math.abs(last.y - point.y) <= 1e-9) {
    return;
  }
  points.push(point);
}

/**
 * @param {Point} p0
 * @param {Point} p1
 * @param {Point} p2
 * @param {Point} p3
 * @param {number} tolerance
 * @param {Point[]} out
 * @param {number} maxDepth
 * @param {number} [depth]
 */
function flattenCubic(p0, p1, p2, p3, tolerance, out, maxDepth, depth = 0) {
  if (depth >= maxDepth || cubicIsFlat(p0, p1, p2, p3, tolerance)) {
    addPoint(out, p3);
    return;
  }
  const p01 = midpoint(p0, p1);
  const p12 = midpoint(p1, p2);
  const p23 = midpoint(p2, p3);
  const p012 = midpoint(p01, p12);
  const p123 = midpoint(p12, p23);
  const p0123 = midpoint(p012, p123);
  flattenCubic(p0, p01, p012, p0123, tolerance, out, maxDepth, depth + 1);
  flattenCubic(p0123, p123, p23, p3, tolerance, out, maxDepth, depth + 1);
}

function flattenQuadratic(p0, p1, p2, tolerance, out, maxDepth) {
  const c1 = { x: p0.x + (2 / 3) * (p1.x - p0.x), y: p0.y + (2 / 3) * (p1.y - p0.y) };
  const c2 = { x: p2.x + (2 / 3) * (p1.x - p2.x), y: p2.y + (2 / 3) * (p1.y - p2.y) };
  flattenCubic(p0, c1, c2, p2, tolerance, out, maxDepth);
}

function cubicIsFlat(p0, p1, p2, p3, tolerance) {
  return distanceToLine(p1, p0, p3) <= tolerance &&
    distanceToLine(p2, p0, p3) <= tolerance;
}

function distanceToLine(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1e-18) {
    return Math.hypot(point.x - a.x, point.y - a.y);
  }
  const t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared;
  const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return Math.hypot(point.x - (a.x + clamped * dx), point.y - (a.y + clamped * dy));
}

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Bounding box of flattened contours.
 * @param {Contour[]} contours
 */
export function contourBounds(contours) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const contour of contours) {
    for (const point of contour.points) {
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Transform flattened contours.
 * @param {Contour[]} contours
 * @param {import('./transform.js').Matrix} matrix
 * @returns {Contour[]}
 */
export function transformContours(contours, matrix) {
  return contours.map((contour) => ({
    closed: contour.closed,
    points: contour.points.map((point) => applyMatrix(matrix, point)),
  }));
}
