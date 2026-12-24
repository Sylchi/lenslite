/**
 * 2x3 affine transforms in SVG's matrix order.
 *
 * A matrix is `[a, b, c, d, e, f]` and maps `(x, y)` to
 * `(a*x + c*y + e, b*x + d*y + f)`. `multiply(outer, inner)` composes matrices
 * so the inner transform is applied first, matching the order of an SVG
 * `transform="translate(...) scale(...)"` list.
 */

import { SvgError } from '../errors.js';
import { parseNumber, parseNumberList } from './numbers.js';

/** @typedef {[number, number, number, number, number, number]} Matrix */

/** @type {Matrix} */
export const IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);

/**
 * @param {Matrix} outer
 * @param {Matrix} inner
 * @returns {Matrix}
 */
export function multiply(outer, inner) {
  const [a1, b1, c1, d1, e1, f1] = outer;
  const [a2, b2, c2, d2, e2, f2] = inner;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

/** @param {Matrix} matrix @param {{x:number, y:number}} point */
export function applyMatrix(matrix, point) {
  return {
    x: matrix[0] * point.x + matrix[2] * point.y + matrix[4],
    y: matrix[1] * point.x + matrix[3] * point.y + matrix[5],
  };
}

/** @param {Matrix} matrix */
export function isIdentity(matrix) {
  return matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0 &&
    matrix[3] === 1 && matrix[4] === 0 && matrix[5] === 0;
}

/**
 * @param {number} x
 * @param {number} y
 * @returns {Matrix}
 */
export function translation(x, y) {
  return [1, 0, 0, 1, x, y];
}

/**
 * @param {number} sx
 * @param {number} sy
 * @returns {Matrix}
 */
export function scaling(sx, sy = sx) {
  return [sx, 0, 0, sy, 0, 0];
}

/**
 * @param {number} degrees
 * @returns {Matrix}
 */
export function rotation(degrees) {
  const radians = degrees * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos, sin, -sin, cos, 0, 0];
}

/**
 * Parse an SVG transform list.
 * @param {string} source
 * @returns {Matrix}
 */
export function parseTransform(source) {
  const text = String(source);
  let result = IDENTITY;
  let i = 0;
  let count = 0;
  while (i < text.length) {
    while (i < text.length && isSpace(text[i])) i++;
    if (i >= text.length) break;
    const nameStart = i;
    while (i < text.length && /[A-Za-z]/.test(text[i])) i++;
    const name = text.slice(nameStart, i);
    if (name === '') throw new SvgError(`invalid transform near "${text.slice(i)}"`);
    while (i < text.length && isSpace(text[i])) i++;
    if (text[i] !== '(') throw new SvgError(`expected "(" after "${name}" in transform`);
    const close = text.indexOf(')', i + 1);
    if (close < 0) throw new SvgError(`unterminated "${name}(" in transform`);
    const args = parseNumberList(text.slice(i + 1, close), `${name} arguments`);
    result = multiply(result, transformFunction(name, args));
    i = close + 1;
    count++;
    while (i < text.length && (isSpace(text[i]) || text[i] === ',')) i++;
  }
  if (count === 0) throw new SvgError('empty transform');
  return result;
}

/**
 * @param {string} name
 * @param {number[]} args
 * @returns {Matrix}
 */
function transformFunction(name, args) {
  switch (name) {
    case 'matrix':
      if (args.length !== 6) throw new SvgError('matrix() needs 6 arguments');
      return /** @type {Matrix} */ (args.slice());
    case 'translate':
      if (args.length !== 1 && args.length !== 2) {
        throw new SvgError('translate() needs 1 or 2 arguments');
      }
      return translation(args[0], args[1] ?? 0);
    case 'scale':
      if (args.length !== 1 && args.length !== 2) {
        throw new SvgError('scale() needs 1 or 2 arguments');
      }
      return scaling(args[0], args[1] ?? args[0]);
    case 'rotate': {
      if (args.length !== 1 && args.length !== 3) {
        throw new SvgError('rotate() needs 1 or 3 arguments');
      }
      if (args.length === 1) return rotation(args[0]);
      return multiply(multiply(translation(args[1], args[2]), rotation(args[0])),
        translation(-args[1], -args[2]));
    }
    case 'skewX':
      if (args.length !== 1) throw new SvgError('skewX() needs 1 argument');
      return [1, 0, Math.tan(args[0] * Math.PI / 180), 1, 0, 0];
    case 'skewY':
      if (args.length !== 1) throw new SvgError('skewY() needs 1 argument');
      return [1, Math.tan(args[0] * Math.PI / 180), 0, 1, 0, 0];
    default:
      throw new SvgError(`unsupported transform function "${name}"`);
  }
}

/**
 * Largest singular value of the linear part, used to pick a flattening
 * tolerance that stays sub-pixel after the transform.
 * @param {Matrix} matrix
 */
export function maximumScale(matrix) {
  const [a, b, c, d] = matrix;
  // ||M||_2 <= ||M||_F, and the Frobenius norm is a cheap safe bound.
  return Math.sqrt(a * a + b * b + c * c + d * d);
}

/**
 * Apply a transform to every coordinate in a path segment list.
 * @param {Array<object>} segments
 * @param {Matrix} matrix
 * @returns {Array<object>}
 */
export function transformSegments(segments, matrix) {
  return segments.map((segment) => {
    if (segment.type === 'Z') return { type: 'Z' };
    /** @type {any} */
    const out = { type: segment.type };
    const point = (x, y) => applyMatrix(matrix, { x, y });
    if (segment.type === 'M' || segment.type === 'L') {
      const p = point(segment.x, segment.y);
      out.x = p.x;
      out.y = p.y;
    } else if (segment.type === 'C') {
      const c1 = point(segment.x1, segment.y1);
      const c2 = point(segment.x2, segment.y2);
      const p = point(segment.x, segment.y);
      out.x1 = c1.x;
      out.y1 = c1.y;
      out.x2 = c2.x;
      out.y2 = c2.y;
      out.x = p.x;
      out.y = p.y;
    } else if (segment.type === 'Q') {
      const c = point(segment.x1, segment.y1);
      const p = point(segment.x, segment.y);
      out.x1 = c.x;
      out.y1 = c.y;
      out.x = p.x;
      out.y = p.y;
    }
    return out;
  });
}

/** @param {string} ch */
function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

export { parseNumber };
