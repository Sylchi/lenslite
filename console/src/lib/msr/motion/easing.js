/**
 * Easing curves: the shape of a single animated property over normalized time.
 *
 * An easing function maps progress `t ∈ [0, 1]` to an output value. It is not
 * required to stay inside `[0, 1]`: "back" and "elastic" overshoot on purpose,
 * which is what makes a motion feel lively rather than mechanical.
 *
 * Three families live here:
 *
 * - Polynomial, exponential and trigonometric curves, the classic Penner set.
 * - CSS `cubic-bezier(x1, y1, x2, y2)`, solved numerically for `t` on the x
 *   axis and evaluated on the y axis. The solver is Newton-Raphson with a
 *   bisection fallback, so it is monotonic and cannot diverge.
 * - CSS `steps(n, position)`, which holds discrete values.
 *
 * All functions clamp their input to `[0, 1]`; the output is unclamped so
 * overshoot survives.
 */

import { MotionFormatError, MotionRangeError } from '../errors.js';
import { integer, inRange } from './validate.js';

/** Progress clamped to the unit interval. @param {number} t @returns {number} */
function unit(t) {
  if (typeof t !== 'number' || Number.isNaN(t)) {
    throw new MotionFormatError('progress must be a number', { field: 't', value: t });
  }
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/**
 * Evaluate one axis of a cubic Bezier with endpoints at 0 and 1.
 *
 * The control points are `(0, 0)`, `(a1, a2)`, `(1, 1)`, so the polynomial is
 * `3(1-t)²t·a1 + 3(1-t)t²·a2 + t³`. This is the curve CSS uses for easing.
 *
 * @param {number} t
 * @param {number} a1
 * @param {number} a2
 * @returns {number}
 */
function cubicComponent(t, a1, a2) {
  const inverse = 1 - t;
  return 3 * inverse * inverse * t * a1 + 3 * inverse * t * t * a2 + t * t * t;
}

/**
 * Derivative of `cubicComponent` with respect to `t`.
 * @param {number} t
 * @param {number} a1
 * @param {number} a2
 * @returns {number}
 */
function cubicComponentSlope(t, a1, a2) {
  const inverse = 1 - t;
  return 3 * inverse * inverse * a1 +
    6 * inverse * t * (a2 - a1) +
    3 * t * t * (1 - a2);
}

/**
 * Solve `x(t) = x` for the Bezier time parameter.
 *
 * Newton-Raphson converges in a handful of iterations when the slope is well
 * conditioned; when it is not (a vertical segment near an endpoint), the
 * bracket is bisected instead. Both paths keep the invariant `lo ≤ t ≤ hi`.
 *
 * @param {number} x
 * @param {number} x1
 * @param {number} x2
 * @param {{epsilon?: number, maxIterations?: number}} [options]
 * @returns {number}
 */
export function solveCubicBezierT(x, x1, x2, options = {}) {
  const target = inRange(x, 0, 1, 'x');
  const epsilon = options.epsilon ?? 1e-7;
  const maxIterations = options.maxIterations ?? 24;
  if (target === 0 || target === 1) return target;

  let lower = 0;
  let upper = 1;
  let t = target;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    const value = cubicComponent(t, x1, x2);
    const error = value - target;
    if (Math.abs(error) < epsilon) return t;
    if (error > 0) upper = t;
    else lower = t;
    const slope = cubicComponentSlope(t, x1, x2);
    if (Math.abs(slope) < 1e-6) break;
    const next = t - error / slope;
    if (next <= lower || next >= upper) break;
    t = next;
  }
  // Bisection fallback: 30 halvings resolve the bracket well below 1e-7.
  for (let iteration = 0; iteration < 40; iteration += 1) {
    t = (lower + upper) / 2;
    const error = cubicComponent(t, x1, x2) - target;
    if (Math.abs(error) < epsilon) return t;
    if (error > 0) upper = t;
    else lower = t;
  }
  return t;
}

/**
 * CSS `cubic-bezier(x1, y1, x2, y2)`.
 *
 * `x1` and `x2` must be inside `[0, 1]` or the curve is not a function of
 * progress; `y1` and `y2` may leave the interval to produce overshoot.
 *
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @returns {(t: number) => number}
 */
export function cubicBezier(x1, y1, x2, y2) {
  inRange(x1, 0, 1, 'x1');
  inRange(x2, 0, 1, 'x2');
  return (t) => {
    const progress = unit(t);
    if (progress === 0 || progress === 1) return progress;
    return cubicComponent(solveCubicBezierT(progress, x1, x2), y1, y2);
  };
}

/**
 * Named curves, matching the CSS keywords and the Penner families.
 *
 * `ease` is not symmetric: it accelerates faster than it decelerates, which is
 * why it reads as "snappy".
 */
export const NAMED_EASINGS = Object.freeze({
  linear: (t) => unit(t),
  ease: cubicBezier(0.25, 0.1, 0.25, 1),
  'ease-in': cubicBezier(0.42, 0, 1, 1),
  'ease-out': cubicBezier(0, 0, 0.58, 1),
  'ease-in-out': cubicBezier(0.42, 0, 0.58, 1),
});

/** @param {number} t @returns {number} */
export function easeInQuad(t) {
  const x = unit(t);
  return x * x;
}

/** @param {number} t @returns {number} */
export function easeOutQuad(t) {
  const x = unit(t);
  return 1 - (1 - x) * (1 - x);
}

/** @param {number} t @returns {number} */
export function easeInOutQuad(t) {
  const x = unit(t);
  return x < 0.5 ? 2 * x * x : 1 - ((-2 * x + 2) ** 2) / 2;
}

/** @param {number} t @returns {number} */
export function easeInCubic(t) {
  const x = unit(t);
  return x ** 3;
}

/** @param {number} t @returns {number} */
export function easeOutCubic(t) {
  const x = unit(t);
  return 1 - (1 - x) ** 3;
}

/** @param {number} t @returns {number} */
export function easeInOutCubic(t) {
  const x = unit(t);
  return x < 0.5 ? 4 * x ** 3 : 1 - ((-2 * x + 2) ** 3) / 2;
}

/** @param {number} t @returns {number} */
export function easeInQuart(t) {
  return unit(t) ** 4;
}

/** @param {number} t @returns {number} */
export function easeOutQuart(t) {
  return 1 - (1 - unit(t)) ** 4;
}

/** @param {number} t @returns {number} */
export function easeInOutQuart(t) {
  const x = unit(t);
  return x < 0.5 ? 8 * x ** 4 : 1 - ((-2 * x + 2) ** 4) / 2;
}

/** @param {number} t @returns {number} */
export function easeInQuint(t) {
  return unit(t) ** 5;
}

/** @param {number} t @returns {number} */
export function easeOutQuint(t) {
  return 1 - (1 - unit(t)) ** 5;
}

/** @param {number} t @returns {number} */
export function easeInOutQuint(t) {
  const x = unit(t);
  return x < 0.5 ? 16 * x ** 5 : 1 - ((-2 * x + 2) ** 5) / 2;
}

/** @param {number} t @returns {number} */
export function easeInSine(t) {
  return 1 - Math.cos((unit(t) * Math.PI) / 2);
}

/** @param {number} t @returns {number} */
export function easeOutSine(t) {
  return Math.sin((unit(t) * Math.PI) / 2);
}

/** @param {number} t @returns {number} */
export function easeInOutSine(t) {
  return -(Math.cos(Math.PI * unit(t)) - 1) / 2;
}

/**
 * Exponential in-curve. `2^(10(t-1))` ten-times slower at the start.
 * @param {number} t @returns {number}
 */
export function easeInExpo(t) {
  const x = unit(t);
  return x === 0 ? 0 : 2 ** (10 * x - 10);
}

/** @param {number} t @returns {number} */
export function easeOutExpo(t) {
  const x = unit(t);
  return x === 1 ? 1 : 1 - 2 ** (-10 * x);
}

/** @param {number} t @returns {number} */
export function easeInOutExpo(t) {
  const x = unit(t);
  if (x === 0) return 0;
  if (x === 1) return 1;
  return x < 0.5 ? 2 ** (20 * x - 10) / 2 : (2 - 2 ** (-20 * x + 10)) / 2;
}

/**
 * Circular in-curve: `1 - sqrt(1 - t²)`, the unit circle's upper-left arc.
 * @param {number} t @returns {number}
 */
export function easeInCirc(t) {
  const x = unit(t);
  return 1 - Math.sqrt(1 - x * x);
}

/** @param {number} t @returns {number} */
export function easeOutCirc(t) {
  const x = unit(t);
  return Math.sqrt(1 - (x - 1) ** 2);
}

/** @param {number} t @returns {number} */
export function easeInOutCirc(t) {
  const x = unit(t);
  return x < 0.5
    ? (1 - Math.sqrt(1 - (2 * x) ** 2)) / 2
    : (Math.sqrt(1 - (-2 * x + 2) ** 2) + 1) / 2;
}

/** Overshoot constant for the "back" curves: c1 = 1.70158. */
export const BACK_OVERSHOOT = 1.70158;

/**
 * Anticipation: the value first moves backwards, then overshoots.
 * @param {number} t
 * @param {number} [overshoot]
 * @returns {number}
 */
export function easeInBack(t, overshoot = BACK_OVERSHOOT) {
  const x = unit(t);
  const c = overshoot + 1;
  return c * x ** 3 - overshoot * x ** 2;
}

/** @param {number} t @param {number} [overshoot] @returns {number} */
export function easeOutBack(t, overshoot = BACK_OVERSHOOT) {
  const x = unit(t) - 1;
  const c = overshoot + 1;
  return 1 + c * x ** 3 + overshoot * x ** 2;
}

/** @param {number} t @param {number} [overshoot] @returns {number} */
export function easeInOutBack(t, overshoot = BACK_OVERSHOOT) {
  const x = unit(t);
  const c = overshoot * 1.525;
  return x < 0.5
    ? ((2 * x) ** 2 * ((c + 1) * 2 * x - c)) / 2
    : ((2 * x - 2) ** 2 * ((c + 1) * (x * 2 - 2) + c) + 2) / 2;
}

/**
 * Elastic in-curve: an exponentially decaying sine, oscillating below zero
 * before it starts moving forward.
 * @param {number} t
 * @returns {number}
 */
export function easeInElastic(t) {
  const x = unit(t);
  if (x === 0 || x === 1) return x;
  return -(2 ** (10 * x - 10)) * Math.sin((x * 10 - 10.75) * ((2 * Math.PI) / 3));
}

/** @param {number} t @returns {number} */
export function easeOutElastic(t) {
  const x = unit(t);
  if (x === 0 || x === 1) return x;
  return 2 ** (-10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
}

/** @param {number} t @returns {number} */
export function easeInOutElastic(t) {
  const x = unit(t);
  if (x === 0 || x === 1) return x;
  return x < 0.5
    ? -(2 ** (20 * x - 10) * Math.sin((20 * x - 11.125) * ((2 * Math.PI) / 4.5))) / 2
    : (2 ** (-20 * x + 10) * Math.sin((20 * x - 11.125) * ((2 * Math.PI) / 4.5))) / 2 + 1;
}

/** @param {number} t @returns {number} */
export function easeInBounce(t) {
  return 1 - easeOutBounce(1 - unit(t));
}

/** @param {number} t @returns {number} */
export function easeOutBounce(t) {
  const x = unit(t);
  const n = 7.5625;
  const d = 2.75;
  if (x < 1 / d) return n * x * x;
  if (x < 2 / d) {
    const y = x - 1.5 / d;
    return n * y * y + 0.75;
  }
  if (x < 2.5 / d) {
    const y = x - 2.25 / d;
    return n * y * y + 0.9375;
  }
  const y = x - 2.625 / d;
  return n * y * y + 0.984375;
}

/** @param {number} t @returns {number} */
export function easeInOutBounce(t) {
  const x = unit(t);
  return x < 0.5
    ? (1 - easeOutBounce(1 - 2 * x)) / 2
    : (1 + easeOutBounce(2 * x - 1)) / 2;
}

/**
 * `steps(n, position)` from CSS Easing Functions Level 1.
 *
 * - `jump-start` (alias `start`) jumps at the start of every interval, so the
 *   first output is `1/n`.
 * - `jump-end` (alias `end`) jumps at the end, so the last output is `1`.
 * - `jump-none` spreads `n - 1` jumps and hits both endpoints.
 * - `jump-both` spreads `n` jumps and neither endpoint is held.
 *
 * @param {number} count
 * @param {'start'|'end'|'jump-start'|'jump-end'|'jump-none'|'jump-both'} [position]
 * @returns {(t: number) => number}
 */
export function steps(count, position = 'end') {
  const n = integer(count, 'count');
  if (n < 1) {
    throw new MotionRangeError('count must be at least 1', { field: 'count', value: n });
  }
  const kind = position === 'start' ? 'jump-start' : position === 'end' ? 'jump-end' : position;
  if (!['jump-start', 'jump-end', 'jump-none', 'jump-both'].includes(kind)) {
    throw new MotionFormatError(
      'position must be start, end, jump-start, jump-end, jump-none or jump-both',
      { field: 'position', value: position },
    );
  }
  if (kind === 'jump-none' && n < 2) {
    throw new MotionRangeError('jump-none needs at least two steps', { field: 'count', value: n });
  }
  const jumps = kind === 'jump-both' ? n + 1 : n;
  const offset = kind === 'jump-start' || kind === 'jump-both' ? 1 : 0;
  return (t) => {
    const x = unit(t);
    const index = Math.min(Math.floor(x * n) + offset, jumps);
    const divisor = kind === 'jump-none' ? n - 1 : jumps;
    return Math.min(index / divisor, 1);
  };
}

/**
 * Resolve a named easing or a `[x1, y1, x2, y2]` control-point array.
 * @param {string|number[]} spec
 * @returns {(t: number) => number}
 */
export function easingFunction(spec) {
  if (typeof spec === 'string') {
    const named = NAMED_EASINGS[spec];
    if (!named) {
      throw new MotionFormatError('unknown easing name', { field: 'easing', value: spec });
    }
    return named;
  }
  if (Array.isArray(spec) && spec.length === 4) {
    return cubicBezier(spec[0], spec[1], spec[2], spec[3]);
  }
  throw new MotionFormatError('easing must be a name or four control points', {
    field: 'easing',
    value: spec,
  });
}

/**
 * The velocity of an easing curve, `d(value)/dt`, by central difference.
 *
 * Useful for handing the instantaneous speed of an eased property to a
 * physics system, or for drawing motion trails.
 *
 * @param {(t: number) => number} easing
 * @param {number} t
 * @param {number} [h]
 * @returns {number}
 */
export function easingVelocity(easing, t, h = 1e-4) {
  const x = unit(t);
  const left = Math.max(0, x - h);
  const right = Math.min(1, x + h);
  return (easing(right) - easing(left)) / (right - left);
}

/**
 * The value at which an easing curve reaches its maximum, sampled at
 * `resolution` points. Handy for sizing the padding an overshoot needs.
 * @param {(t: number) => number} easing
 * @param {number} [resolution]
 * @returns {{t: number, value: number}}
 */
export function easingPeak(easing, resolution = 1000) {
  const samples = integer(resolution, 'resolution');
  if (samples < 2) {
    throw new MotionRangeError('resolution must be at least 2', {
      field: 'resolution',
      value: samples,
    });
  }
  let bestT = 0;
  let bestValue = easing(0);
  for (let index = 1; index <= samples; index += 1) {
    const t = index / samples;
    const value = easing(t);
    if (value > bestValue) {
      bestValue = value;
      bestT = t;
    }
  }
  return { t: bestT, value: bestValue };
}
