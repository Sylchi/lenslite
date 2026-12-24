/**
 * Bezier curves in 2D: evaluation, subdivision, derivatives, curvature,
 * bounds, arc length, flattening and nearest-point queries.
 *
 * A degree-`n` Bezier is defined by `n + 1` control points:
 *
 *   B(t) = Σ_{i=0}^{n} C(n, i) (1-t)^{n-i} t^i P_i
 *
 * The implementation evaluates with de Casteljau's algorithm rather than the
 * Bernstein sum. The two are algebraically identical, but de Casteljau only
 * ever takes convex combinations, so it stays inside the convex hull of the
 * control points and does not lose precision at the endpoints.
 *
 * De Casteljau also hands back the intermediate levels, which is what
 * subdivision needs: the left half is the first point of every level, the
 * right half is the last point of every level in reverse.
 *
 * Cubic is the common case in UI and font work; quadratic appears in TrueType
 * outlines. Both are just calls into the general routines.
 */

import { GfxFormatError, GfxRangeError } from '../errors.js';
import { finite, inRange, integer, point, points as pointsGuard, positive } from './validate.js';

/** @typedef {{x: number, y: number}} Point */

/**
 * Linear interpolation of two points.
 * @param {Point} a
 * @param {Point} b
 * @param {number} t
 * @returns {Point}
 */
function mixPoint(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/**
 * Evaluate a Bezier of any degree with de Casteljau.
 *
 * A single control point is accepted as the degenerate constant curve, which
 * is exactly what derivative evaluation produces for a straight line: the
 * derivative of a degree-1 Bezier has one control point.
 *
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point}
 */
export function bezierPoint(controlPoints, t) {
  const source = pointsGuard(controlPoints, 'controlPoints', 1);
  const time = inRange(t, 0, 1, 't');
  let level = source;
  while (level.length > 1) {
    const next = new Array(level.length - 1);
    for (let index = 0; index < next.length; index += 1) {
      next[index] = mixPoint(level[index], level[index + 1], time);
    }
    level = next;
  }
  return level[0];
}

/**
 * Every de Casteljau level, from the control polygon down to the point.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point[][]}
 */
export function deCasteljau(controlPoints, t) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const time = inRange(t, 0, 1, 't');
  const levels = [source];
  let level = source;
  while (level.length > 1) {
    const next = new Array(level.length - 1);
    for (let index = 0; index < next.length; index += 1) {
      next[index] = mixPoint(level[index], level[index + 1], time);
    }
    levels.push(next);
    level = next;
  }
  return levels;
}

/**
 * Split a Bezier at `t` into two Beziers that together reproduce the original.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {[Point[], Point[]]}
 */
export function splitBezier(controlPoints, t) {
  const levels = deCasteljau(controlPoints, t);
  const left = levels.map((level) => level[0]);
  const right = levels.map((level) => level[level.length - 1]).reverse();
  return [left, right];
}

/**
 * Control points of the first derivative, `n (P_{i+1} - P_i)`.
 * @param {Point[]} controlPoints
 * @returns {Point[]}
 */
export function derivativeControlPoints(controlPoints) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const degree = source.length - 1;
  const derivative = new Array(degree);
  for (let index = 0; index < degree; index += 1) {
    derivative[index] = {
      x: degree * (source[index + 1].x - source[index].x),
      y: degree * (source[index + 1].y - source[index].y),
    };
  }
  return derivative;
}

/**
 * First derivative (velocity) at `t`.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point}
 */
export function bezierDerivative(controlPoints, t) {
  const derivative = derivativeControlPoints(controlPoints);
  return bezierPoint(derivative, t);
}

/**
 * Second derivative (acceleration) at `t`.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point}
 */
export function bezierSecondDerivative(controlPoints, t) {
  const derivative = derivativeControlPoints(controlPoints);
  if (derivative.length < 2) return { x: 0, y: 0 };
  return bezierPoint(derivativeControlPoints(derivative), t);
}

/**
 * Unit tangent, pointing in the direction of increasing `t`.
 *
 * At a cusp the derivative vanishes and no direction exists; that is reported
 * rather than silently returning `(0, 0)`.
 *
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point}
 */
export function bezierTangent(controlPoints, t) {
  const derivative = bezierDerivative(controlPoints, t);
  const length = Math.hypot(derivative.x, derivative.y);
  if (length < 1e-12) {
    throw new GfxRangeError('tangent is undefined at a zero-derivative point', {
      field: 't',
      value: t,
    });
  }
  return { x: derivative.x / length, y: derivative.y / length };
}

/**
 * Unit normal, the tangent rotated by +90°.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {Point}
 */
export function bezierNormal(controlPoints, t) {
  const tangent = bezierTangent(controlPoints, t);
  return { x: -tangent.y, y: tangent.x };
}

/**
 * Signed curvature,
 *
 *   κ = (x' y'' - y' x'') / (x'² + y'²)^{3/2}
 *
 * The sign says which way the curve turns: positive is counter-clockwise in a
 * y-up frame, negative clockwise. The radius of the osculating circle is
 * `1 / |κ|`.
 *
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {number}
 */
export function bezierCurvature(controlPoints, t) {
  const first = bezierDerivative(controlPoints, t);
  const second = bezierSecondDerivative(controlPoints, t);
  const speed = Math.hypot(first.x, first.y);
  if (speed < 1e-12) {
    throw new GfxRangeError('curvature is undefined at a zero-derivative point', {
      field: 't',
      value: t,
    });
  }
  return (first.x * second.y - first.y * second.x) / speed ** 3;
}

/**
 * Real roots of `a t² + b t + c` inside `[0, 1]`.
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @returns {number[]}
 */
function rootsInUnit(a, b, c) {
  const roots = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) roots.push(-c / b);
  } else {
    const discriminant = b * b - 4 * a * c;
    if (discriminant >= 0) {
      const root = Math.sqrt(discriminant);
      roots.push((-b + root) / (2 * a), (-b - root) / (2 * a));
    }
  }
  return roots.filter((value) => value > 0 && value < 1);
}

/**
 * Roots of a Bezier polynomial described by its control values, inside
 * `(0, 1)`. Degree 1 is linear, degree 2 is quadratic; higher degrees are not
 * produced by the bounds code.
 * @param {number[]} values
 * @returns {number[]}
 */
function bezierPolynomialRoots(values) {
  if (values.length === 2) {
    return rootsInUnit(0, values[1] - values[0], values[0]);
  }
  if (values.length === 3) {
    const [first, middle, last] = values;
    return rootsInUnit(
      first - 2 * middle + last,
      2 * (middle - first),
      first,
    );
  }
  return [];
}

/**
 * Axis-aligned bounds of a Bezier.
 *
 * For quadratic and cubic curves the extrema are the endpoints plus the
 * roots of the derivative, so the result is exact. Higher degrees are sampled,
 * which is documented rather than hidden.
 *
 * @param {Point[]} controlPoints
 * @param {{samples?: number}} [options]
 * @returns {{minX: number, minY: number, maxX: number, maxY: number}}
 */
export function bezierBounds(controlPoints, options = {}) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (value) => {
    minX = Math.min(minX, value.x);
    minY = Math.min(minY, value.y);
    maxX = Math.max(maxX, value.x);
    maxY = Math.max(maxY, value.y);
  };
  include(source[0]);
  include(source[source.length - 1]);

  if (source.length <= 4) {
    const xd = derivativeControlPoints(source).map((value) => value.x);
    const yd = derivativeControlPoints(source).map((value) => value.y);
    const times = [...bezierPolynomialRoots(xd), ...bezierPolynomialRoots(yd)];
    for (const time of times) include(bezierPoint(source, time));
  } else {
    const samples = integer(options.samples ?? 64, 'samples');
    for (let index = 0; index <= samples; index += 1) {
      include(bezierPoint(source, index / samples));
    }
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Gauss-Legendre 5-point nodes on `[-1, 1]`.
 */
const GL5 = Object.freeze([
  Object.freeze([-0.9061798459386640, 0.2369268850561891]),
  Object.freeze([-0.5384693101056831, 0.4786286704993665]),
  Object.freeze([0, 0.5688888888888889]),
  Object.freeze([0.5384693101056831, 0.4786286704993665]),
  Object.freeze([0.9061798459386640, 0.2369268850561891]),
]);

/**
 * Speed `|B'(t)|`, the integrand of arc length.
 * @param {Point[]} derivativePoints
 * @param {number} t
 * @returns {number}
 */
function speedAt(derivativePoints, t) {
  const value = bezierPoint(derivativePoints, t);
  return Math.hypot(value.x, value.y);
}

/**
 * One 5-point Gauss-Legendre estimate over `[a, b]`.
 * @param {Point[]} derivativePoints
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function gaussLength(derivativePoints, a, b) {
  const half = (b - a) / 2;
  const middle = (a + b) / 2;
  let sum = 0;
  for (const [node, weight] of GL5) sum += weight * speedAt(derivativePoints, middle + half * node);
  return half * sum;
}

/**
 * Arc length by adaptive Gauss-Legendre quadrature.
 *
 * The integrand is smooth for a polynomial curve, so five nodes per interval
 * are already accurate; subdivision only matters near a cusp. The recursion
 * compares the one-interval estimate with the sum of two half-intervals and
 * stops at `tolerance` relative error or `maxDepth`.
 *
 * @param {Point[]} controlPoints
 * @param {{tolerance?: number, maxDepth?: number}} [options]
 * @returns {number}
 */
export function bezierArcLength(controlPoints, options = {}) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const tolerance = positive(options.tolerance ?? 1e-9, 'tolerance');
  const maxDepth = integer(options.maxDepth ?? 16, 'maxDepth');
  if (maxDepth < 1) {
    throw new GfxRangeError('maxDepth must be at least 1', { field: 'maxDepth', value: maxDepth });
  }
  const derivative = derivativeControlPoints(source);

  const recurse = (a, b, whole, depth) => {
    const middle = (a + b) / 2;
    const left = gaussLength(derivative, a, middle);
    const right = gaussLength(derivative, middle, b);
    if (depth >= maxDepth || Math.abs(left + right - whole) <= tolerance * Math.max(1, whole)) {
      return left + right;
    }
    return recurse(a, middle, left, depth + 1) + recurse(middle, b, right, depth + 1);
  };

  return recurse(0, 1, gaussLength(derivative, 0, 1), 0);
}

/**
 * Arc-length parameterisation.
 *
 * A Bezier's parameter `t` is not proportional to distance: equal steps in `t`
 * travel unequal distances. Anything that moves at a constant speed along the
 * curve — a dot following a path, a dashed stroke — needs the inverse map.
 *
 * The curve is cut into `segments` pieces, each integrated with Gauss-Legendre,
 * and the cumulative table is searched linearly and then refined.
 *
 * @param {Point[]} controlPoints
 * @param {{segments?: number}} [options]
 * @returns {{
 *   length: number,
 *   tAt: (distance: number) => number,
 *   pointAt: (distance: number) => Point,
 *   tangentAt: (distance: number) => Point
 * }}
 */
export function bezierLengthMap(controlPoints, options = {}) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const segments = integer(options.segments ?? 64, 'segments');
  if (segments < 2) {
    throw new GfxRangeError('segments must be at least 2', { field: 'segments', value: segments });
  }
  const derivative = derivativeControlPoints(source);
  const times = new Array(segments + 1);
  const cumulative = new Array(segments + 1);
  times[0] = 0;
  cumulative[0] = 0;
  for (let index = 0; index < segments; index += 1) {
    const a = index / segments;
    const b = (index + 1) / segments;
    times[index + 1] = b;
    cumulative[index + 1] = cumulative[index] + gaussLength(derivative, a, b);
  }
  const length = cumulative[segments];

  const tAt = (distance) => {
    const target = inRange(distance, 0, length, 'distance');
    if (target === 0) return 0;
    if (target === length) return 1;
    let low = 0;
    let high = segments;
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (cumulative[middle] <= target) low = middle;
      else high = middle;
    }
    const span = cumulative[low + 1] - cumulative[low];
    const local = span === 0 ? 0 : (target - cumulative[low]) / span;
    return times[low] + (times[low + 1] - times[low]) * local;
  };

  return {
    length,
    tAt,
    pointAt: (distance) => bezierPoint(source, tAt(distance)),
    tangentAt: (distance) => bezierTangent(source, tAt(distance)),
  };
}

/**
 * Perpendicular distance from a point to the chord between two endpoints.
 * @param {Point} value
 * @param {Point} start
 * @param {Point} end
 * @returns {number}
 */
function chordDistance(value, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const denominator = Math.hypot(dx, dy);
  if (denominator < 1e-12) return Math.hypot(value.x - start.x, value.y - start.y);
  return Math.abs((value.x - start.x) * dy - (value.y - start.y) * dx) / denominator;
}

/**
 * Flatten a Bezier into a polyline within `tolerance` of the true curve.
 *
 * Subdivision continues while any interior control point is farther from the
 * chord than the tolerance. The bound is conservative: a Bezier lies inside the
 * convex hull of its control points, so if all interior points are within
 * tolerance of the chord, so is the curve.
 *
 * @param {Point[]} controlPoints
 * @param {number} [tolerance]
 * @param {{maxDepth?: number}} [options]
 * @returns {Point[]}
 */
export function flattenBezier(controlPoints, tolerance = 0.25, options = {}) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const limit = positive(tolerance, 'tolerance');
  const maxDepth = integer(options.maxDepth ?? 18, 'maxDepth');
  const output = [source[0]];

  const recurse = (curve, depth) => {
    const start = curve[0];
    const end = curve[curve.length - 1];
    let flat = true;
    for (let index = 1; index < curve.length - 1; index += 1) {
      if (chordDistance(curve[index], start, end) > limit) {
        flat = false;
        break;
      }
    }
    if (flat || depth >= maxDepth) {
      output.push(end);
      return;
    }
    const [left, right] = splitBezier(curve, 0.5);
    recurse(left, depth + 1);
    recurse(right, depth + 1);
  };

  recurse(source, 0);
  return output;
}

/**
 * Closest point on a Bezier to a target.
 *
 * Coarse sampling locates the basin, then a ternary search on squared distance
 * refines it. Squared distance along a smooth curve segment is unimodal near
 * the minimum, so the search is reliable; the coarse pass is what keeps it
 * from locking onto a different local minimum.
 *
 * @param {Point[]} controlPoints
 * @param {Point} target
 * @param {{samples?: number, iterations?: number}} [options]
 * @returns {{t: number, point: Point, distance: number}}
 */
export function bezierNearestPoint(controlPoints, target, options = {}) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const value = point(target, 'target');
  const samples = integer(options.samples ?? 128, 'samples');
  if (samples < 2) {
    throw new GfxRangeError('samples must be at least 2', { field: 'samples', value: samples });
  }
  const iterations = integer(options.iterations ?? 60, 'iterations');
  const distanceSquared = (t) => {
    const sample = bezierPoint(source, t);
    return (sample.x - value.x) ** 2 + (sample.y - value.y) ** 2;
  };

  let bestT = 0;
  let best = distanceSquared(0);
  for (let index = 1; index <= samples; index += 1) {
    const t = index / samples;
    const candidate = distanceSquared(t);
    if (candidate < best) {
      best = candidate;
      bestT = t;
    }
  }

  const step = 1 / samples;
  let low = Math.max(0, bestT - step);
  let high = Math.min(1, bestT + step);
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const left = low + (high - low) / 3;
    const right = high - (high - low) / 3;
    if (distanceSquared(left) < distanceSquared(right)) high = right;
    else low = left;
  }
  const t = (low + high) / 2;
  const closest = bezierPoint(source, t);
  return { t, point: closest, distance: Math.hypot(closest.x - value.x, closest.y - value.y) };
}

/**
 * Exact degree elevation from quadratic to cubic.
 *
 * `C1 = Q0 + 2/3 (Q1 - Q0)` and `C2 = Q2 + 2/3 (Q1 - Q2)` describe the same
 * curve with one more control point.
 *
 * @param {Point[]} quadratic
 * @returns {Point[]} four control points
 */
export function elevateQuadraticToCubic(quadratic) {
  const source = pointsGuard(quadratic, 'quadratic', 3);
  if (source.length !== 3) {
    throw new GfxFormatError('quadratic must have exactly three control points', {
      field: 'quadratic',
      value: source.length,
    });
  }
  const [start, control, end] = source;
  return [
    start,
    {
      x: start.x + (2 / 3) * (control.x - start.x),
      y: start.y + (2 / 3) * (control.y - start.y),
    },
    {
      x: end.x + (2 / 3) * (control.x - end.x),
      y: end.y + (2 / 3) * (control.y - end.y),
    },
    end,
  ];
}

/**
 * Reverse the direction of travel along a Bezier.
 * @param {Point[]} controlPoints
 * @returns {Point[]}
 */
export function reverseBezier(controlPoints) {
  return pointsGuard(controlPoints, 'controlPoints', 2).slice().reverse();
}

/**
 * Tangent angle in radians at `t`, measured from +x.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {number}
 */
export function bezierAngle(controlPoints, t) {
  const derivative = bezierDerivative(controlPoints, t);
  return Math.atan2(derivative.y, derivative.x);
}

/**
 * Sample a Bezier at `count` evenly spaced parameters, including both ends.
 * @param {Point[]} controlPoints
 * @param {number} count
 * @returns {Point[]}
 */
export function sampleBezier(controlPoints, count) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const total = integer(count, 'count');
  if (total < 2) {
    throw new GfxRangeError('count must be at least 2', { field: 'count', value: total });
  }
  const samples = new Array(total);
  for (let index = 0; index < total; index += 1) {
    samples[index] = bezierPoint(source, index / (total - 1));
  }
  return samples;
}

/**
 * Whether a cubic is "flat enough" to draw as a straight line.
 * @param {Point[]} controlPoints
 * @param {number} tolerance
 * @returns {boolean}
 */
export function isFlat(controlPoints, tolerance = 0.25) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const limit = positive(tolerance, 'tolerance');
  const start = source[0];
  const end = source[source.length - 1];
  for (let index = 1; index < source.length - 1; index += 1) {
    if (chordDistance(source[index], start, end) > limit) return false;
  }
  return true;
}

/**
 * Describes a parametric curve sample: position, derivative and curvature.
 * @param {Point[]} controlPoints
 * @param {number} t
 * @returns {{point: Point, derivative: Point, curvature: number, angle: number}}
 */
export function bezierFrame(controlPoints, t) {
  const time = finite(t, 't');
  return {
    point: bezierPoint(controlPoints, time),
    derivative: bezierDerivative(controlPoints, time),
    curvature: bezierCurvature(controlPoints, time),
    angle: bezierAngle(controlPoints, time),
  };
}
