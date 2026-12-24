/**
 * Stroke outline generation.
 *
 * SVG strokes are converted to closed polygons in user space, then transformed
 * and filled with the non-zero rule. Generating the outline before the
 * transform keeps stroke width correct under non-uniform scales (a circle of
 * radius `w/2` in user space becomes the right ellipse on screen).
 *
 * Supported: `butt`, `round` and `square` caps; `miter`, `round` and `bevel`
 * joins; the miter limit; and dash arrays/offsets. Round joins and caps use a
 * tolerance-driven arc length so large radii stay smooth.
 */

import { SvgError } from '../errors.js';

/** @typedef {{x:number, y:number}} Point */
/** @typedef {{points:Point[], closed:boolean}} Contour */

/**
 * @param {Contour[]} contours
 * @param {{width?:number, linecap?:string, linejoin?:string, miterlimit?:number,
 *          dasharray?:number[]|null, dashoffset?:number, tolerance?:number}} [options]
 * @returns {Point[][]}
 */
export function strokeContours(contours, options = {}) {
  const width = options.width ?? 1;
  if (!(width > 0)) return [];
  const half = width / 2;
  const linecap = options.linecap ?? 'butt';
  const linejoin = options.linejoin ?? 'miter';
  const miterlimit = options.miterlimit ?? 4;
  const tolerance = options.tolerance ?? 0.15;
  const dasharray = options.dasharray ?? null;
  const dashoffset = options.dashoffset ?? 0;
  if (!['butt', 'round', 'square'].includes(linecap)) {
    throw new SvgError(`unsupported stroke-linecap "${linecap}"`);
  }
  if (!['miter', 'round', 'bevel'].includes(linejoin)) {
    throw new SvgError(`unsupported stroke-linejoin "${linejoin}"`);
  }

  /** @type {Point[][]} */
  const polygons = [];

  for (const contour of contours) {
    const pieces = dasharray && dasharray.length > 0
      ? dashContours(contour, dasharray, dashoffset, linecap)
      : [contour];
    for (const piece of pieces) {
      const points = cleanPoints(piece.points, piece.closed);
      if (points.length === 0) continue;
      if (points.length === 1) {
        if (!piece.closed && linecap === 'round') {
          polygons.push(circlePolygon(points[0], half, tolerance));
        }
        continue;
      }
      strokePiece(polygons, points, piece.closed, half,
        linecap, linejoin, miterlimit, tolerance);
    }
  }
  return polygons;
}

/**
 * @param {Point[][]} polygons
 * @param {Point[]} points
 * @param {boolean} closed
 * @param {number} half
 * @param {string} linecap
 * @param {string} linejoin
 * @param {number} miterlimit
 * @param {number} tolerance
 */
function strokePiece(polygons, points, closed, half, linecap, linejoin, miterlimit, tolerance) {
  const count = points.length;
  const segmentCount = closed ? count : count - 1;
  for (let i = 0; i < segmentCount; i++) {
    const a = points[i];
    const b = points[(i + 1) % count];
    addSegment(polygons, a, b, half);
  }

  if (closed) {
    for (let i = 0; i < count; i++) {
      addJoin(polygons, points[(i - 1 + count) % count], points[i],
        points[(i + 1) % count], half, linejoin, miterlimit, tolerance);
    }
  } else {
    for (let i = 1; i < count - 1; i++) {
      addJoin(polygons, points[i - 1], points[i], points[i + 1],
        half, linejoin, miterlimit, tolerance);
    }
    addCap(polygons, points[0], points[1], half, linecap, tolerance);
    addCap(polygons, points[count - 1], points[count - 2], half, linecap, tolerance);
  }
}

/** @param {Point[][]} polygons @param {Point} a @param {Point} b @param {number} half */
function addSegment(polygons, a, b, half) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-12) return;
  const nx = -dy / length * half;
  const ny = dx / length * half;
  polygons.push(orient([
    { x: a.x + nx, y: a.y + ny },
    { x: b.x + nx, y: b.y + ny },
    { x: b.x - nx, y: b.y - ny },
    { x: a.x - nx, y: a.y - ny },
  ]));
}

/**
 * @param {Point[][]} polygons
 * @param {Point} p0
 * @param {Point} p1
 * @param {Point} p2
 * @param {number} half
 * @param {string} linejoin
 * @param {number} miterlimit
 * @param {number} tolerance
 */
function addJoin(polygons, p0, p1, p2, half, linejoin, miterlimit, tolerance) {
  const d1 = direction(p0, p1);
  const d2 = direction(p1, p2);
  if (!d1 || !d2) return;
  const cross = d1.x * d2.y - d1.y * d2.x;
  const dot = d1.x * d2.x + d1.y * d2.y;
  if (Math.abs(cross) < 1e-12 && dot > 0) return;

  const n1 = outerNormal(d1, cross);
  const n2 = outerNormal(d2, cross);
  const a = { x: p1.x + n1.x * half, y: p1.y + n1.y * half };
  const b = { x: p1.x + n2.x * half, y: p1.y + n2.y * half };

  if (linejoin === 'round') {
    polygons.push(orient([
      p1,
      ...arcBetween(p1, a, b, tolerance),
    ]));
    return;
  }

  if (linejoin === 'miter') {
    const sumX = n1.x + n2.x;
    const sumY = n1.y + n2.y;
    const sumLength = Math.hypot(sumX, sumY);
    if (sumLength > 1e-9) {
      const cosHalf = sumLength / 2;
      if (cosHalf > 1e-9 && 1 / cosHalf <= miterlimit) {
        const scale = half / cosHalf;
        const miter = {
          x: p1.x + (sumX / sumLength) * scale,
          y: p1.y + (sumY / sumLength) * scale,
        };
        polygons.push(orient([p1, a, miter, b]));
        return;
      }
    }
  }
  polygons.push(orient([p1, a, b]));
}

/**
 * @param {Point[][]} polygons
 * @param {Point} endpoint
 * @param {Point} neighbour
 * @param {number} half
 * @param {string} linecap
 * @param {number} tolerance
 */
function addCap(polygons, endpoint, neighbour, half, linecap, tolerance) {
  if (linecap === 'butt') return;
  const d = direction(neighbour, endpoint);
  if (!d) return;
  const nx = -d.y * half;
  const ny = d.x * half;
  const left = { x: endpoint.x + nx, y: endpoint.y + ny };
  const right = { x: endpoint.x - nx, y: endpoint.y - ny };
  if (linecap === 'square') {
    polygons.push(orient([
      left,
      right,
      { x: right.x + d.x * half, y: right.y + d.y * half },
      { x: left.x + d.x * half, y: left.y + d.y * half },
    ]));
    return;
  }
  // Round cap: a half-disc beyond the endpoint, sweeping from one flank to
  // the other through the outward direction `d`. Measuring angles relative
  // to `d` guarantees the arc lands on the outside; a signed short-rotation
  // in absolute angles can sweep through the segment body instead.
  const radius = Math.hypot(left.x - endpoint.x, left.y - endpoint.y);
  const steps = arcSteps(Math.PI, radius, tolerance);
  const fan = [endpoint];
  for (let i = 0; i <= steps; i++) {
    const phi = -Math.PI / 2 + (Math.PI * i) / steps;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    fan.push({
      x: endpoint.x + (d.x * cos - d.y * sin) * half,
      y: endpoint.y + (d.x * sin + d.y * cos) * half,
    });
  }
  polygons.push(orient(fan));
}

/** @param {Point} a @param {Point} b */
function direction(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-12) return null;
  return { x: dx / length, y: dy / length };
}

/**
 * Outer side normal for a turn. In screen coordinates (y down) a positive
 * cross product is a clockwise turn, whose outside is the right-hand side.
 * @param {Point} d
 * @param {number} cross
 */
function outerNormal(d, cross) {
  return cross > 0
    ? { x: d.y, y: -d.x }
    : { x: -d.y, y: d.x };
}

/**
 * Arc from `a` to `b` around `center` (endpoints excluded), using the short
 * signed rotation.
 * @param {Point} center
 * @param {Point} a
 * @param {Point} b
 * @param {number} tolerance
 * @returns {Point[]}
 */
function arcBetween(center, a, b, tolerance) {
  const va = { x: a.x - center.x, y: a.y - center.y };
  const vb = { x: b.x - center.x, y: b.y - center.y };
  const radius = Math.hypot(va.x, va.y);
  if (radius < 1e-12) return [a, b];
  const cross = va.x * vb.y - va.y * vb.x;
  const dot = (va.x * vb.x + va.y * vb.y) / (radius * radius);
  let delta = Math.atan2(cross, Math.max(-1, Math.min(1, dot)));
  if (Math.abs(delta) < 1e-12) return [a, b];
  const start = Math.atan2(va.y, va.x);
  const steps = arcSteps(Math.abs(delta), radius, tolerance);
  /** @type {Point[]} */
  const points = [a];
  for (let i = 1; i < steps; i++) {
    const angle = start + delta * (i / steps);
    points.push({
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius,
    });
  }
  points.push(b);
  return points;
}

/** @param {number} angle @param {number} radius @param {number} tolerance */
function arcSteps(angle, radius, tolerance) {
  if (radius <= tolerance || angle <= 1e-9) return 1;
  const maxStep = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolerance / radius)));
  return Math.max(1, Math.min(256, Math.ceil(angle / Math.max(maxStep, 1e-3))));
}

/** @param {Point} center @param {number} radius @param {number} tolerance */
function circlePolygon(center, radius, tolerance) {
  const steps = Math.max(8, Math.min(256, Math.ceil(2 * Math.PI / Math.max(
    1e-3, 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolerance / Math.max(radius, tolerance))))))));
  const points = [];
  for (let i = 0; i < steps; i++) {
    const angle = (i / steps) * Math.PI * 2;
    points.push({
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius,
    });
  }
  return orient(points);
}

/**
 * Split a contour into dash pieces. Each piece is an open contour unless the
 * dash pattern wraps the closing seam of a closed path, in which case the last
 * and first pieces are joined.
 *
 * @param {Contour} contour
 * @param {number[]} pattern
 * @param {number} offset
 * @param {string} linecap
 * @returns {Contour[]}
 */
export function dashContours(contour, pattern, offset, linecap = 'butt') {
  const clean = pattern.filter((value) => Number.isFinite(value) && value >= 0);
  if (clean.length === 0) return [];
  const dashes = clean.length % 2 === 0 ? clean.slice() : clean.concat(clean);
  const totalPattern = dashes.reduce((sum, value) => sum + value, 0);
  if (totalPattern <= 0) return [];

  let points = contour.points.slice();
  if (contour.closed) {
    if (points.length === 0) return [];
    const first = points[0];
    const last = points[points.length - 1];
    if (Math.abs(first.x - last.x) > 1e-9 || Math.abs(first.y - last.y) > 1e-9) {
      points = points.concat([{ x: first.x, y: first.y }]);
    }
  }
  if (points.length < 2) {
    return contour.closed || linecap !== 'round' ? [] : [{ points: [points[0]], closed: false }];
  }

  /** @type {number[]} */
  const cumulative = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    cumulative.push(total);
  }
  if (total <= 0) return [];

  const phase = ((offset % totalPattern) + totalPattern) % totalPattern;
  /** @type {Array<[number, number]>} */
  const intervals = [];
  for (let cycle = -phase; cycle < total; cycle += totalPattern) {
    for (let i = 0; i < dashes.length; i += 2) {
      const start = cycle + cumulative[i];
      const end = start + dashes[i];
      if (end <= 0 || start >= total || dashes[i] <= 0) continue;
      intervals.push([Math.max(0, start), Math.min(total, end)]);
    }
  }
  intervals.sort((a, b) => a[0] - b[0]);
  /** @type {Array<[number, number]>} */
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1] + 1e-9) {
      last[1] = Math.max(last[1], interval[1]);
    } else {
      merged.push([interval[0], interval[1]]);
    }
  }

  /** @type {Contour[]} */
  const pieces = [];
  for (const [start, end] of merged) {
    const piece = slicePolyline(points, cumulative, start, end);
    if (piece.length === 1 && linecap !== 'round') continue;
    if (piece.length >= 2) pieces.push({ points: piece, closed: false });
    else if (piece.length === 1 && linecap === 'round') {
      pieces.push({ points: piece, closed: false });
    }
  }

  if (contour.closed && pieces.length > 1) {
    const firstPiece = pieces[0];
    const lastPiece = pieces[pieces.length - 1];
    if (merged[0][0] <= 1e-9 && merged[merged.length - 1][1] >= total - 1e-9) {
      const joined = lastPiece.points.concat(firstPiece.points.slice(1));
      pieces.splice(pieces.length - 1, 1);
      pieces.splice(0, 1, { points: joined, closed: false });
    }
  }
  return pieces;
}

/**
 * @param {Point[]} points
 * @param {number[]} cumulative
 * @param {number} start
 * @param {number} end
 */
function slicePolyline(points, cumulative, start, end) {
  if (end - start <= 1e-12) return [pointAt(points, cumulative, start)];
  /** @type {Point[]} */
  const out = [pointAt(points, cumulative, start)];
  for (let i = 1; i < points.length - 1; i++) {
    if (cumulative[i] > start + 1e-9 && cumulative[i] < end - 1e-9) {
      out.push(points[i]);
    }
  }
  out.push(pointAt(points, cumulative, end));
  return out;
}

/** @param {Point[]} points @param {number[]} cumulative @param {number} distance */
function pointAt(points, cumulative, distance) {
  const total = cumulative[cumulative.length - 1];
  if (distance <= 0) return { x: points[0].x, y: points[0].y };
  if (distance >= total) {
    const last = points[points.length - 1];
    return { x: last.x, y: last.y };
  }
  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] <= distance) low = mid + 1;
    else high = mid;
  }
  const index = Math.max(1, low);
  const segmentStart = cumulative[index - 1];
  const segmentLength = cumulative[index] - segmentStart;
  const t = segmentLength === 0 ? 0 : (distance - segmentStart) / segmentLength;
  const a = points[index - 1];
  const b = points[index];
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/**
 * Remove duplicate consecutive points, including the duplicated closing point.
 * @param {Point[]} points
 * @param {boolean} closed
 * @returns {Point[]}
 */
function cleanPoints(points, closed) {
  /** @type {Point[]} */
  const out = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last.x - point.x) > 1e-9 || Math.abs(last.y - point.y) > 1e-9) {
      out.push(point);
    }
  }
  if (closed && out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first.x - last.x) <= 1e-9 && Math.abs(first.y - last.y) <= 1e-9) {
      out.pop();
    }
  }
  return out;
}

/**
 * Force a consistent winding direction so overlapping stroke pieces fill as a
 * union under the non-zero rule.
 * @param {Point[]} points
 * @returns {Point[]}
 */
function orient(points) {
  if (points.length < 3) return points;
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area < 0 ? points.slice().reverse() : points;
}
