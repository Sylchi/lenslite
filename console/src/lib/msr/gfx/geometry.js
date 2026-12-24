/**
 * 2D geometry: distances, hit tests, polygons, rectangles and Catmull-Rom
 * splines.
 *
 * Points are `{x, y}`. Polygons are arrays of points in order; a rectangle is
 * `{x, y, width, height}`. Nothing here rasterises: these are the predicates
 * and measurements a renderer or an input system needs before it draws.
 */

import { GfxRangeError } from '../errors.js';
import { finite, inRange, integer, point, points as pointsGuard } from './validate.js';

/** @typedef {{x: number, y: number}} Point */
/** @typedef {{x: number, y: number, width: number, height: number}} Rect */

/**
 * Euclidean distance.
 * @param {Point} a
 * @param {Point} b
 * @returns {number}
 */
export function distance(a, b) {
  const left = point(a, 'a');
  const right = point(b, 'b');
  return Math.hypot(right.x - left.x, right.y - left.y);
}

/**
 * Squared distance, avoiding a square root in comparisons.
 * @param {Point} a
 * @param {Point} b
 * @returns {number}
 */
export function distanceSquared(a, b) {
  const left = point(a, 'a');
  const right = point(b, 'b');
  return (right.x - left.x) ** 2 + (right.y - left.y) ** 2;
}

/**
 * Point at a fraction of the way from `a` to `b`.
 * @param {Point} a
 * @param {Point} b
 * @param {number} t
 * @returns {Point}
 */
export function lerpPoint(a, b, t) {
  const left = point(a, 'a');
  const right = point(b, 'b');
  const amount = finite(t, 't');
  return {
    x: left.x + (right.x - left.x) * amount,
    y: left.y + (right.y - left.y) * amount,
  };
}

/**
 * Midpoint.
 * @param {Point} a
 * @param {Point} b
 * @returns {Point}
 */
export function midpoint(a, b) {
  return lerpPoint(a, b, 0.5);
}

/** @param {Point} value @returns {Point} */
export function negate(value) {
  const source = point(value);
  return { x: -source.x, y: -source.y };
}

/** @param {Point} a @param {Point} b @returns {number} */
export function dot(a, b) {
  const left = point(a, 'a');
  const right = point(b, 'b');
  return left.x * right.x + left.y * right.y;
}

/** @param {Point} a @param {Point} b @returns {number} */
export function cross(a, b) {
  const left = point(a, 'a');
  const right = point(b, 'b');
  return left.x * right.y - left.y * right.x;
}

/**
 * Unit vector. A zero vector has no direction and is rejected.
 * @param {Point} value
 * @returns {Point}
 */
export function normalizeVector(value) {
  const source = point(value);
  const length = Math.hypot(source.x, source.y);
  if (length < 1e-12) {
    throw new GfxRangeError('cannot normalize a zero vector', { field: 'vector', value: source });
  }
  return { x: source.x / length, y: source.y / length };
}

/**
 * Rotate a point around an origin, in radians, y-up convention.
 * @param {Point} value
 * @param {number} radians
 * @param {Point} [origin]
 * @returns {Point}
 */
export function rotatePoint(value, radians, origin = { x: 0, y: 0 }) {
  const source = point(value);
  const center = point(origin, 'origin');
  const angle = finite(radians, 'radians');
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const dx = source.x - center.x;
  const dy = source.y - center.y;
  return {
    x: center.x + dx * cosine - dy * sine,
    y: center.y + dx * sine + dy * cosine,
  };
}

/**
 * Closest point on a line segment, plus the parameter and distance.
 * @param {{a: Point, b: Point}} segment
 * @param {Point} target
 * @returns {{point: Point, t: number, distance: number}}
 */
export function closestPointOnSegment(segment, target) {
  const start = point(segment.a, 'segment.a');
  const end = point(segment.b, 'segment.b');
  const value = point(target, 'target');
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const raw = lengthSquared === 0
    ? 0
    : ((value.x - start.x) * dx + (value.y - start.y) * dy) / lengthSquared;
  const t = raw < 0 ? 0 : raw > 1 ? 1 : raw;
  const closest = { x: start.x + dx * t, y: start.y + dy * t };
  return { point: closest, t, distance: Math.hypot(value.x - closest.x, value.y - closest.y) };
}

/**
 * Distance from a point to a segment.
 * @param {{a: Point, b: Point}} segment
 * @param {Point} target
 * @returns {number}
 */
export function distancePointSegment(segment, target) {
  return closestPointOnSegment(segment, target).distance;
}

/**
 * Perpendicular distance from a point to an infinite line through `a` and `b`.
 * @param {{a: Point, b: Point}} line
 * @param {Point} target
 * @returns {number}
 */
export function distancePointLine(line, target) {
  const start = point(line.a, 'line.a');
  const end = point(line.b, 'line.b');
  const value = point(target, 'target');
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-12) {
    throw new GfxRangeError('a line needs two distinct points', { field: 'line' });
  }
  return Math.abs((value.x - start.x) * dy - (value.y - start.y) * dx) / length;
}

/**
 * Even-odd point-in-polygon test, using a ray cast along +x.
 * @param {Point[]} polygon
 * @param {Point} target
 * @returns {boolean}
 */
export function pointInPolygon(polygon, target) {
  const ring = pointsGuard(polygon, 'polygon', 3);
  const value = point(target, 'target');
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    const a = ring[previous];
    const b = ring[index];
    const straddles = (a.y > value.y) !== (b.y > value.y);
    if (straddles) {
      const x = a.x + ((value.y - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (value.x < x) inside = !inside;
    }
  }
  return inside;
}

/**
 * Winding number for a point against a polygon. Non-zero means inside under
 * the non-zero fill rule, which is how self-intersecting paths are filled.
 * @param {Point[]} polygon
 * @param {Point} target
 * @returns {number}
 */
export function windingNumber(polygon, target) {
  const ring = pointsGuard(polygon, 'polygon', 3);
  const value = point(target, 'target');
  let winding = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const a = ring[index];
    const b = ring[(index + 1) % ring.length];
    if (a.y <= value.y) {
      if (b.y > value.y && cross({ x: b.x - a.x, y: b.y - a.y }, { x: value.x - a.x, y: value.y - a.y }) > 0) {
        winding += 1;
      }
    } else if (b.y <= value.y &&
      cross({ x: b.x - a.x, y: b.y - a.y }, { x: value.x - a.x, y: value.y - a.y }) < 0) {
      winding -= 1;
    }
  }
  return winding;
}

/**
 * Signed area via the shoelace formula. Positive means counter-clockwise in a
 * y-up frame.
 * @param {Point[]} polygon
 * @returns {number}
 */
export function polygonArea(polygon) {
  const ring = pointsGuard(polygon, 'polygon', 3);
  let sum = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const a = ring[index];
    const b = ring[(index + 1) % ring.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/**
 * Area centroid of a polygon. Degenerate (zero-area) rings fall back to the
 * vertex average, which is the only sensible answer for a line-like ring.
 * @param {Point[]} polygon
 * @returns {Point}
 */
export function polygonCentroid(polygon) {
  const ring = pointsGuard(polygon, 'polygon', 3);
  let area = 0;
  let x = 0;
  let y = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const a = ring[index];
    const b = ring[(index + 1) % ring.length];
    const factor = a.x * b.y - b.x * a.y;
    area += factor;
    x += (a.x + b.x) * factor;
    y += (a.y + b.y) * factor;
  }
  area /= 2;
  if (Math.abs(area) < 1e-12) {
    let sumX = 0;
    let sumY = 0;
    for (const vertex of ring) {
      sumX += vertex.x;
      sumY += vertex.y;
    }
    return { x: sumX / ring.length, y: sumY / ring.length };
  }
  return { x: x / (6 * area), y: y / (6 * area) };
}

/**
 * Total length of an open polyline.
 * @param {Point[]} polyline
 * @returns {number}
 */
export function polylineLength(polyline) {
  const line = pointsGuard(polyline, 'polyline', 2);
  let total = 0;
  for (let index = 1; index < line.length; index += 1) {
    total += distance(line[index - 1], line[index]);
  }
  return total;
}

/**
 * Point at a distance along an open polyline.
 * @param {Point[]} polyline
 * @param {number} distanceAlong
 * @returns {{point: Point, segment: number, t: number}}
 */
export function pointAtPolylineDistance(polyline, distanceAlong) {
  const line = pointsGuard(polyline, 'polyline', 2);
  const total = polylineLength(line);
  const target = inRange(distanceAlong, 0, total, 'distance');
  if (total === 0) return { point: line[0], segment: 0, t: 0 };
  let remaining = target;
  for (let index = 1; index < line.length; index += 1) {
    const length = distance(line[index - 1], line[index]);
    if (remaining <= length || index === line.length - 1) {
      const t = length === 0 ? 0 : Math.min(1, remaining / length);
      return { point: lerpPoint(line[index - 1], line[index], t), segment: index - 1, t };
    }
    remaining -= length;
  }
  return { point: line[line.length - 1], segment: line.length - 2, t: 1 };
}

/**
 * Bounding box of a point list.
 * @param {Point[]} list
 * @returns {Rect}
 */
export function boundsOfPoints(list) {
  const source = pointsGuard(list, 'points', 1);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const value of source) {
    minX = Math.min(minX, value.x);
    minY = Math.min(minY, value.y);
    maxX = Math.max(maxX, value.x);
    maxY = Math.max(maxY, value.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Normalize a rectangle with possibly negative dimensions.
 * @param {Rect} rect
 * @returns {Rect}
 */
export function normalizeRect(rect) {
  const x = finite(rect.x, 'rect.x');
  const y = finite(rect.y, 'rect.y');
  const width = finite(rect.width, 'rect.width');
  const height = finite(rect.height, 'rect.height');
  return {
    x: width < 0 ? x + width : x,
    y: height < 0 ? y + height : y,
    width: Math.abs(width),
    height: Math.abs(height),
  };
}

/**
 * Whether a point is inside a rectangle, edges included.
 * @param {Rect} rect
 * @param {Point} target
 * @returns {boolean}
 */
export function rectContains(rect, target) {
  const box = normalizeRect(rect);
  const value = point(target, 'target');
  return value.x >= box.x && value.x <= box.x + box.width &&
    value.y >= box.y && value.y <= box.y + box.height;
}

/**
 * Whether two rectangles overlap. Touching edges count as overlap.
 * @param {Rect} a
 * @param {Rect} b
 * @returns {boolean}
 */
export function rectIntersects(a, b) {
  const left = normalizeRect(a);
  const right = normalizeRect(b);
  return left.x <= right.x + right.width && right.x <= left.x + left.width &&
    left.y <= right.y + right.height && right.y <= left.y + left.height;
}

/**
 * Smallest rectangle containing both inputs.
 * @param {Rect} a
 * @param {Rect} b
 * @returns {Rect}
 */
export function rectUnion(a, b) {
  const left = normalizeRect(a);
  const right = normalizeRect(b);
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  const maxX = Math.max(left.x + left.width, right.x + right.width);
  const maxY = Math.max(left.y + left.height, right.y + right.height);
  return { x, y, width: maxX - x, height: maxY - y };
}

/**
 * Grow a rectangle by a margin on every side (a negative margin shrinks it).
 * @param {Rect} rect
 * @param {number} margin
 * @returns {Rect}
 */
export function rectInflate(rect, margin) {
  const box = normalizeRect(rect);
  const amount = finite(margin, 'margin');
  const width = Math.max(0, box.width + 2 * amount);
  const height = Math.max(0, box.height + 2 * amount);
  return { x: box.x - amount, y: box.y - amount, width, height };
}

/**
 * Rectangle centre.
 * @param {Rect} rect
 * @returns {Point}
 */
export function rectCenter(rect) {
  const box = normalizeRect(rect);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Distance from a point to a rectangle, zero when inside.
 * @param {Rect} rect
 * @param {Point} target
 * @returns {number}
 */
export function distancePointRect(rect, target) {
  const box = normalizeRect(rect);
  const value = point(target, 'target');
  const dx = Math.max(box.x - value.x, 0, value.x - (box.x + box.width));
  const dy = Math.max(box.y - value.y, 0, value.y - (box.y + box.height));
  return Math.hypot(dx, dy);
}

/**
 * Uniform Catmull-Rom spline point.
 *
 * The spline passes through every input point with a continuous tangent, which
 * makes it the standard choice for smoothing a recorded gesture or a pen
 * stroke. `t` runs over the whole polyline; endpoint tangents duplicate the
 * nearest neighbour so the curve starts and ends where the data does.
 *
 * @param {Point[]} controlPoints
 * @param {number} t in `[0, 1]`
 * @returns {Point}
 */
export function catmullRomPoint(controlPoints, t) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const amount = inRange(t, 0, 1, 't');
  const segments = source.length - 1;
  const position = amount * segments;
  const index = Math.min(segments - 1, Math.floor(position));
  const local = position - index;
  const p0 = source[Math.max(0, index - 1)];
  const p1 = source[index];
  const p2 = source[index + 1];
  const p3 = source[Math.min(source.length - 1, index + 2)];
  return catmullRomSegment(p0, p1, p2, p3, local);
}

/**
 * One Catmull-Rom segment between `p1` and `p2` with neighbours `p0` and `p3`.
 * @param {Point} p0
 * @param {Point} p1
 * @param {Point} p2
 * @param {Point} p3
 * @param {number} t
 * @returns {Point}
 */
export function catmullRomSegment(p0, p1, p2, p3, t) {
  const a = point(p0, 'p0');
  const b = point(p1, 'p1');
  const c = point(p2, 'p2');
  const d = point(p3, 'p3');
  const amount = finite(t, 't');
  const t2 = amount * amount;
  const t3 = t2 * amount;
  const component = (v0, v1, v2, v3) => 0.5 * (
    2 * v1 +
    (-v0 + v2) * amount +
    (2 * v0 - 5 * v1 + 4 * v2 - v3) * t2 +
    (-v0 + 3 * v1 - 3 * v2 + v3) * t3
  );
  return {
    x: component(a.x, b.x, c.x, d.x),
    y: component(a.y, b.y, c.y, d.y),
  };
}

/**
 * Convert a Catmull-Rom spline through the given points into cubic Bezier
 * segments. The tangent at `P_i` is `(P_{i+1} - P_{i-1}) / 2`, so the cubic
 * handles sit one third of that on each side.
 *
 * @param {Point[]} controlPoints
 * @returns {Array<Point[]>} one four-point cubic per input segment
 */
export function catmullRomToBezier(controlPoints) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const segments = [];
  for (let index = 0; index < source.length - 1; index += 1) {
    const p0 = source[Math.max(0, index - 1)];
    const p1 = source[index];
    const p2 = source[index + 1];
    const p3 = source[Math.min(source.length - 1, index + 2)];
    segments.push([
      p1,
      { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 },
      { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 },
      p2,
    ]);
  }
  return segments;
}

/**
 * Sample a Catmull-Rom spline evenly in its parameter.
 * @param {Point[]} controlPoints
 * @param {number} count
 * @returns {Point[]}
 */
export function sampleCatmullRom(controlPoints, count) {
  const source = pointsGuard(controlPoints, 'controlPoints', 2);
  const total = integer(count, 'count');
  if (total < 2) {
    throw new GfxRangeError('count must be at least 2', { field: 'count', value: total });
  }
  const samples = new Array(total);
  for (let index = 0; index < total; index += 1) {
    samples[index] = catmullRomPoint(source, index / (total - 1));
  }
  return samples;
}

/**
 * Ray/segment intersection parameter in `[0, 1]`, or `null` when parallel or
 * outside the segments.
 * @param {{a: Point, b: Point}} first
 * @param {{a: Point, b: Point}} second
 * @returns {number|null}
 */
export function segmentIntersection(first, second) {
  const a = point(first.a, 'first.a');
  const b = point(first.b, 'first.b');
  const c = point(second.a, 'second.a');
  const d = point(second.b, 'second.b');
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const denominator = cross(r, s);
  if (Math.abs(denominator) < 1e-12) return null;
  const offset = { x: c.x - a.x, y: c.y - a.y };
  const t = cross(offset, s) / denominator;
  const u = cross(offset, r) / denominator;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return t;
}
