/**
 * Touch and gesture arithmetic: slop, velocity tracking, flings, rubber
 * banding and snapping.
 *
 * The difference between a direct-manipulation surface that feels attached to
 * the finger and one that feels laggy is rarely the rendering. It is whether
 * the *first* movement is treated as a scroll or as a tap, whether the
 * release velocity matches the finger, and whether the list stops where a
 * physical object would.
 *
 * Conventions:
 *
 * - Distances are pixels unless a function says `Dp`.
 * - Times are milliseconds.
 * - Velocities are pixels (or points) per second.
 * - A sample is `{t, x, y}` with `t` monotonically increasing.
 */

import { MotionFormatError, MotionRangeError } from '../errors.js';
import { finite, integer, nonEmptyArray, nonNegative, positive } from './validate.js';

/** Android's default scaled touch slop, in density-independent pixels. */
export const ANDROID_TOUCH_SLOP_DP = 8;

/** iOS's default tap-vs-pan slop, in points. */
export const IOS_TOUCH_SLOP_PT = 10;

/** Apple's default `UIScrollView` deceleration rate. */
export const DECELERATION_NORMAL = 0.998;

/** Apple's "fast" deceleration rate. */
export const DECELERATION_FAST = 0.99;

/** iOS rubber-band stiffness. Lower is softer. */
export const RUBBER_BAND_COEFFICIENT = 0.55;

/**
 * Density-independent pixels to physical pixels.
 * @param {number} dp
 * @param {number} densityDpi
 * @returns {number}
 */
export function dpToPx(dp, densityDpi) {
  return finite(dp, 'dp') * positive(densityDpi, 'densityDpi') / 160;
}

/**
 * Physical pixels to density-independent pixels.
 * @param {number} px
 * @param {number} densityDpi
 * @returns {number}
 */
export function pxToDp(px, densityDpi) {
  return finite(px, 'px') * 160 / positive(densityDpi, 'densityDpi');
}

/**
 * Touch slop in pixels for a display density.
 * @param {{densityDpi: number, dp?: number}} options
 * @returns {number}
 */
export function touchSlopPx(options) {
  return dpToPx(options.dp ?? ANDROID_TOUCH_SLOP_DP, options.densityDpi);
}

/**
 * Validate a pointer sample list and return copies sorted by time.
 * @param {Array<{t: number, x: number, y: number}>} samples
 * @returns {Array<{t: number, x: number, y: number}>}
 */
export function normalizeSamples(samples) {
  nonEmptyArray(samples, 'samples');
  let previous = -Infinity;
  return samples.map((sample, index) => {
    if (!sample || typeof sample !== 'object') {
      throw new MotionFormatError('sample must be an object', {
        field: `samples[${index}]`,
        value: sample,
      });
    }
    const t = finite(sample.t, `samples[${index}].t`);
    if (t <= previous) {
      throw new MotionFormatError('sample times must strictly increase', {
        field: `samples[${index}].t`,
        value: t,
      });
    }
    previous = t;
    return { t, x: finite(sample.x, `samples[${index}].x`), y: finite(sample.y, `samples[${index}].y`) };
  });
}

/**
 * Solve a small dense linear system with partial pivoting.
 * @param {number[][]} matrix
 * @param {number[]} vector
 * @returns {number[]|null} null when singular
 */
function solve(matrix, vector) {
  const size = vector.length;
  const rows = matrix.map((row, index) => [...row, vector[index]]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    if (Math.abs(rows[pivot][column]) < 1e-12) return null;
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const divisor = rows[column][column];
    for (let index = column; index <= size; index += 1) rows[column][index] /= divisor;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = rows[row][column];
      if (factor === 0) continue;
      for (let index = column; index <= size; index += 1) {
        rows[row][index] -= factor * rows[column][index];
      }
    }
  }
  return rows.map((row) => row[size]);
}

/**
 * Least-squares quadratic fit of one coordinate and its derivative at the last
 * sample, which is the velocity the user actually had when they let go.
 *
 * This is the same estimator Android's `VelocityTracker` uses: fit
 * `x(t) = a t² + b t + c` over the most recent samples and take `b` as the
 * velocity. A quadratic tracks acceleration (a flick that is still speeding up
 * or already slowing), while a plain first/last difference is dominated by the
 * last two noisy samples.
 *
 * @param {Array<{t: number, x: number, y: number}>} samples
 * @param {{horizonMs?: number, strategy?: 'quadratic'|'linear'}} [options]
 * @returns {{vx: number, vy: number, speed: number, samplesUsed: number,
 *   strategy: 'quadratic'|'linear'|'difference'}}
 */
export function estimateVelocity(samples, options = {}) {
  const points = normalizeSamples(samples);
  if (points.length < 2) {
    throw new MotionFormatError('velocity needs at least two samples', {
      field: 'samples',
      value: points.length,
    });
  }
  const horizon = positive(options.horizonMs ?? 100, 'horizonMs');
  const latest = points[points.length - 1].t;
  const window = points.filter((sample) => sample.t >= latest - horizon);
  const used = window.length >= 2 ? window : points.slice(-2);
  const strategy = options.strategy ?? 'quadratic';

  if (used.length === 2 || strategy === 'linear') {
    const first = used[0];
    const last = used[used.length - 1];
    const seconds = (last.t - first.t) / 1000;
    if (seconds <= 0) {
      throw new MotionRangeError('samples must span a positive time', {
        field: 'samples',
        value: latest,
      });
    }
    return {
      vx: (last.x - first.x) / seconds,
      vy: (last.y - first.y) / seconds,
      speed: Math.hypot(last.x - first.x, last.y - first.y) / seconds,
      samplesUsed: used.length,
      strategy: 'difference',
    };
  }

  // Local time in seconds, zero at the last sample. This keeps the normal
  // equations well conditioned for millisecond timestamps.
  const local = used.map((sample) => ({ t: (sample.t - latest) / 1000, x: sample.x, y: sample.y }));
  const sums = [0, 0, 0, 0, 0];
  let sumX = 0;
  let sumT1X = 0;
  let sumT2X = 0;
  let sumY = 0;
  let sumT1Y = 0;
  let sumT2Y = 0;
  for (const point of local) {
    const t2 = point.t * point.t;
    sums[0] += 1;
    sums[1] += point.t;
    sums[2] += t2;
    sums[3] += t2 * point.t;
    sums[4] += t2 * t2;
    sumX += point.x;
    sumT1X += point.t * point.x;
    sumT2X += t2 * point.x;
    sumY += point.y;
    sumT1Y += point.t * point.y;
    sumT2Y += t2 * point.y;
  }
  const matrix = [
    [sums[0], sums[1], sums[2]],
    [sums[1], sums[2], sums[3]],
    [sums[2], sums[3], sums[4]],
  ];
  const fitX = solve(matrix, [sumX, sumT1X, sumT2X]);
  const fitY = solve(matrix, [sumY, sumT1Y, sumT2Y]);
  if (!fitX || !fitY) {
    return estimateVelocity(used, { horizonMs: horizon, strategy: 'linear' });
  }
  // Coefficients are [c, b, a] in time-from-end; velocity at t = 0 is b.
  const vx = fitX[1];
  const vy = fitY[1];
  return { vx, vy, speed: Math.hypot(vx, vy), samplesUsed: used.length, strategy: 'quadratic' };
}

/**
 * Stateful wrapper around `estimateVelocity` for a live pointer stream.
 * @param {{horizonMs?: number, maxSamples?: number}} [options]
 * @returns {{add: (sample: {t: number, x: number, y: number}) => void,
 *   velocity: () => ReturnType<typeof estimateVelocity>,
 *   clear: () => void, samples: () => Array<{t: number, x: number, y: number}>}}
 */
export function createVelocityTracker(options = {}) {
  const horizon = options.horizonMs ?? 100;
  const maxSamples = integer(options.maxSamples ?? 20, 'maxSamples');
  let points = [];
  return {
    add(sample) {
      points.push(sample);
      if (points.length > maxSamples) points.shift();
      const latest = sample.t;
      points = points.filter((point, index) =>
        index === points.length - 1 || point.t >= latest - horizon);
    },
    velocity() {
      return estimateVelocity(points, { horizonMs: horizon });
    },
    clear() {
      points = [];
    },
    samples() {
      return [...points];
    },
  };
}

/**
 * Distance a fling still travels under Apple's per-millisecond decay
 * `v(t) = v₀ · r^t`.
 *
 * Summing the geometric series gives `d = (v₀/1000) · r / (1 - r)`. At 1000
 * points/s with `r = 0.998` that is 499 points.
 *
 * @param {{velocity: number, decelerationRate?: number}} options
 * @returns {number} pixels
 */
export function projectFlingDistance(options) {
  const rate = finite(options.decelerationRate ?? DECELERATION_NORMAL, 'decelerationRate');
  if (rate <= 0 || rate >= 1) {
    throw new MotionRangeError('decelerationRate must be in (0, 1)', {
      field: 'decelerationRate',
      value: rate,
    });
  }
  return (finite(options.velocity, 'velocity') / 1000) * rate / (1 - rate);
}

/**
 * Position of a decaying fling at a given time.
 * @param {{velocity: number, timeMs: number, decelerationRate?: number}} options
 * @returns {number} pixels
 */
export function flingPosition(options) {
  const rate = finite(options.decelerationRate ?? DECELERATION_NORMAL, 'decelerationRate');
  if (rate <= 0 || rate >= 1) {
    throw new MotionRangeError('decelerationRate must be in (0, 1)', {
      field: 'decelerationRate',
      value: rate,
    });
  }
  const time = nonNegative(options.timeMs, 'timeMs');
  if (time === 0) return 0;
  return (finite(options.velocity, 'velocity') / 1000) *
    (rate * (1 - rate ** time)) / (1 - rate);
}

/**
 * Time for a fling to decay below a speed threshold.
 * @param {{velocity: number, decelerationRate?: number, threshold?: number}} options
 * @returns {number} milliseconds
 */
export function flingDurationMs(options) {
  const rate = finite(options.decelerationRate ?? DECELERATION_NORMAL, 'decelerationRate');
  if (rate <= 0 || rate >= 1) {
    throw new MotionRangeError('decelerationRate must be in (0, 1)', {
      field: 'decelerationRate',
      value: rate,
    });
  }
  const threshold = positive(options.threshold ?? 1, 'threshold');
  const speed = Math.abs(finite(options.velocity, 'velocity'));
  if (speed <= threshold) return 0;
  return Math.log(threshold / speed) / Math.log(rate);
}

/**
 * Continuous exponential friction model: `v(t) = v₀ e^{-t/τ}` and
 * `d(∞) = v₀ τ`. This is the form used when the deceleration is expressed as
 * a time constant rather than a per-frame multiplier.
 * @param {number} velocity
 * @param {number} tauS
 * @returns {number} pixels
 */
export function exponentialFlingDistance(velocity, tauS) {
  return finite(velocity, 'velocity') * positive(tauS, 'tauS');
}

/**
 * iOS-style rubber banding: resistance grows with displacement, so the edge
 * can be pulled but never torn off.
 *
 * `offset = (1 - 1/(d·c/D + 1)) · D`, which asymptotes to `D` as `d → ∞`.
 * The input `distance` must be the overscroll past the edge (non-negative);
 * callers mirror it for the opposite edge.
 *
 * @param {{distance: number, dimension: number, coefficient?: number}} options
 * @returns {number} the resisted distance
 */
export function rubberBand(options) {
  const distance = nonNegative(options.distance, 'distance');
  const dimension = positive(options.dimension, 'dimension');
  const coefficient = positive(options.coefficient ?? RUBBER_BAND_COEFFICIENT, 'coefficient');
  return (1 - 1 / ((distance * coefficient) / dimension + 1)) * dimension;
}

/**
 * Inverse rubber band: the raw drag that produces a displayed offset. Used to
 * keep a drag continuous when it re-enters the content area.
 * @param {{offset: number, dimension: number, coefficient?: number}} options
 * @returns {number}
 */
export function rubberBandInverse(options) {
  const offset = nonNegative(options.offset, 'offset');
  const dimension = positive(options.dimension, 'dimension');
  const coefficient = positive(options.coefficient ?? RUBBER_BAND_COEFFICIENT, 'coefficient');
  if (offset >= dimension) {
    throw new MotionRangeError('offset must be smaller than dimension', {
      field: 'offset',
      value: offset,
    });
  }
  return (dimension * offset) / (coefficient * (dimension - offset));
}

/**
 * Where a fling lands, clamped to a range.
 * @param {{start: number, velocity: number, decelerationRate?: number,
 *   min?: number, max?: number}} options
 * @returns {number}
 */
export function projectedEnd(options) {
  const start = finite(options.start, 'start');
  const distance = projectFlingDistance({
    velocity: options.velocity,
    decelerationRate: options.decelerationRate,
  });
  const end = start + distance;
  const min = options.min ?? -Infinity;
  const max = options.max ?? Infinity;
  return Math.min(max, Math.max(min, end));
}

/**
 * Snap to the nearest stop, with velocity projecting the travel first.
 *
 * A list that snaps purely to the nearest item feels sticky; projecting the
 * fling first and then snapping makes a short flick advance exactly one item.
 *
 * @param {{value: number, stops: number[], velocity?: number,
 *   decelerationRate?: number, max?: number, min?: number}} options
 * @returns {{value: number, index: number, projected: number}}
 */
export function snapToNearest(options) {
  const stops = nonEmptyArray(options.stops, 'stops').map((stop, index) =>
    finite(stop, `stops[${index}]`));
  const projected = options.velocity
    ? projectedEnd({
      start: options.value,
      velocity: options.velocity,
      decelerationRate: options.decelerationRate,
      min: options.min,
      max: options.max,
    })
    : finite(options.value, 'value');
  let index = 0;
  let best = Infinity;
  for (const [candidate, stop] of stops.entries()) {
    const distance = Math.abs(stop - projected);
    if (distance < best) {
      best = distance;
      index = candidate;
    }
  }
  return { value: stops[index], index, projected };
}

/**
 * Decide whether a pointer stream is a tap, and why not when it is not.
 * @param {{samples: Array<{t: number, x: number, y: number}>, slopPx?: number,
 *   maxDurationMs?: number}} options
 * @returns {{tap: boolean, reason: 'tap'|'moved'|'too-long'|'no-samples',
 *   durationMs: number, distance: number}}
 */
export function detectTap(options) {
  if (!Array.isArray(options.samples) || options.samples.length === 0) {
    return { tap: false, reason: 'no-samples', durationMs: 0, distance: 0 };
  }
  const points = normalizeSamples(options.samples);
  const first = points[0];
  const last = points[points.length - 1];
  const durationMs = last.t - first.t;
  const slop = positive(options.slopPx ?? IOS_TOUCH_SLOP_PT, 'slopPx');
  const maxDuration = positive(options.maxDurationMs ?? 400, 'maxDurationMs');
  let distance = 0;
  for (const point of points) {
    distance = Math.max(distance, Math.hypot(point.x - first.x, point.y - first.y));
  }
  if (distance > slop) return { tap: false, reason: 'moved', durationMs, distance };
  if (durationMs > maxDuration) return { tap: false, reason: 'too-long', durationMs, distance };
  return { tap: true, reason: 'tap', durationMs, distance };
}

/**
 * Axis lock for a two-dimensional pan.
 *
 * Real touch streams wobble, so the axis is chosen once the movement exceeds
 * the slop and then held until release. Without the lock a diagonal drag
 * alternates between horizontal and vertical scrolling and both look broken.
 *
 * @param {{dx: number, dy: number, slopPx: number}} options
 * @returns {{axis: 'x'|'y'|null, distance: number, locked: boolean}}
 */
export function axisLock(options) {
  const dx = finite(options.dx, 'dx');
  const dy = finite(options.dy, 'dy');
  const slop = positive(options.slopPx, 'slopPx');
  const distance = Math.hypot(dx, dy);
  if (distance < slop) return { axis: null, distance, locked: false };
  return {
    axis: Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y',
    distance,
    locked: true,
  };
}

/**
 * Two-pointer pinch/rotate/translate decomposition.
 *
 * Anchors at the midpoint of the two pointers, which is what makes a pinch
 * feel like it is scaling the content under the hand rather than around the
 * view's origin.
 *
 * @param {{previous: Array<{x: number, y: number}>, current: Array<{x: number, y: number}>}} options
 * @returns {{scale: number, rotationRad: number, rotationDeg: number,
 *   translation: {x: number, y: number}, anchor: {x: number, y: number}}}
 */
export function pinchTransform(options) {
  const previous = options.previous;
  const current = options.current;
  for (const [name, points] of [['previous', previous], ['current', current]]) {
    if (!Array.isArray(points) || points.length !== 2) {
      throw new MotionFormatError(`${name} must be two pointers`, { field: name, value: points });
    }
  }
  const pair = (points) => points.map((point, index) => ({
    x: finite(point.x, `${index}.x`),
    y: finite(point.y, `${index}.y`),
  }));
  const [a0, b0] = pair(previous);
  const [a1, b1] = pair(current);
  const dx0 = b0.x - a0.x;
  const dy0 = b0.y - a0.y;
  const dx1 = b1.x - a1.x;
  const dy1 = b1.y - a1.y;
  const length0 = Math.hypot(dx0, dy0);
  const length1 = Math.hypot(dx1, dy1);
  if (length0 === 0) {
    throw new MotionRangeError('previous pointers must not coincide', { field: 'previous' });
  }
  let rotation = Math.atan2(dy1, dx1) - Math.atan2(dy0, dx0);
  while (rotation > Math.PI) rotation -= 2 * Math.PI;
  while (rotation < -Math.PI) rotation += 2 * Math.PI;
  const midpoint = (left, right) => ({ x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 });
  const before = midpoint(a0, b0);
  const after = midpoint(a1, b1);
  return {
    scale: length1 / length0,
    rotationRad: rotation,
    rotationDeg: (rotation * 180) / Math.PI,
    translation: { x: after.x - before.x, y: after.y - before.y },
    anchor: after,
  };
}
