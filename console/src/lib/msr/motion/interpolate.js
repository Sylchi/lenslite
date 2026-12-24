/**
 * Interpolation primitives and keyframe tracks.
 *
 * The central idea is that an animation is a function from time to value, and
 * almost every bug in "smooth" motion comes from mixing time bases: a per-frame
 * `lerp(a, b, 0.1)` is frame-rate dependent, while `1 - exp(-λ Δt)` is not.
 * Both are here, with the difference documented rather than hidden.
 */

import { MotionFormatError, MotionRangeError } from '../errors.js';
import { finite, inRange, nonEmptyArray, positive } from './validate.js';

/**
 * Linear interpolation, unclamped. `t = 0` returns `a`, `t = 1` returns `b`.
 * @param {number} a
 * @param {number} b
 * @param {number} t
 * @returns {number}
 */
export function lerp(a, b, t) {
  return finite(a, 'a') + (finite(b, 'b') - a) * finite(t, 't');
}

/**
 * Clamp to `[min, max]`.
 * @param {number} value
 * @param {number} [min]
 * @param {number} [max]
 * @returns {number}
 */
export function clamp(value, min = 0, max = 1) {
  finite(value, 'value');
  finite(min, 'min');
  finite(max, 'max');
  if (min > max) {
    throw new MotionRangeError('min must not exceed max', { field: 'min', value: [min, max] });
  }
  return value < min ? min : value > max ? max : value;
}

/** @param {number} value @returns {number} */
export function clamp01(value) {
  return clamp(value, 0, 1);
}

/**
 * Where `value` sits between `a` and `b`, as an unclamped ratio.
 * @param {number} a
 * @param {number} b
 * @param {number} value
 * @returns {number}
 */
export function inverseLerp(a, b, value) {
  const start = finite(a, 'a');
  const end = finite(b, 'b');
  if (start === end) {
    throw new MotionRangeError('a and b must differ', { field: 'a', value: start });
  }
  return (finite(value, 'value') - start) / (end - start);
}

/**
 * Map a value from one range to another, clamped by default.
 * @param {{value: number, from: [number, number], to: [number, number],
 *   clamp?: boolean}} options
 * @returns {number}
 */
export function remap(options) {
  const [fromLow, fromHigh] = options.from;
  const [toLow, toHigh] = options.to;
  const ratio = inverseLerp(fromLow, fromHigh, options.value);
  const mapped = toLow + (toHigh - toLow) * ratio;
  return options.clamp === false ? mapped : clamp(mapped, Math.min(toLow, toHigh), Math.max(toLow, toHigh));
}

/**
 * Hermite smoothstep: `3t² - 2t³`. Zero slope at both ends.
 * @param {number} t
 * @returns {number}
 */
export function smoothstep(t) {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
}

/**
 * Perlin's smootherstep: `6t⁵ - 15t⁴ + 10t³`. Zero first and second
 * derivatives at both ends, so acceleration does not jump at the endpoints.
 * @param {number} t
 * @returns {number}
 */
export function smootherstep(t) {
  const x = clamp01(t);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/**
 * Frame-rate-independent exponential approach.
 *
 * Each frame moves a `1 - e^{-λ Δt}` fraction of the remaining distance. The
 * result is identical for any subdivision of the same wall-clock interval,
 * which per-frame `lerp(a, b, 0.1)` is not.
 *
 * @param {number} current
 * @param {number} target
 * @param {number} lambda per-second approach rate
 * @param {number} deltaS
 * @returns {number}
 */
export function damp(current, target, lambda, deltaS) {
  const rate = positive(lambda, 'lambda');
  const dt = positive(deltaS, 'deltaS');
  return lerp(current, target, 1 - Math.exp(-rate * dt));
}

/**
 * Shortest-path interpolation between two angles in radians.
 * @param {number} from
 * @param {number} to
 * @param {number} t
 * @returns {number}
 */
export function lerpAngle(from, to, t) {
  const start = finite(from, 'from');
  const end = finite(to, 'to');
  let delta = (end - start) % (2 * Math.PI);
  if (delta > Math.PI) delta -= 2 * Math.PI;
  if (delta < -Math.PI) delta += 2 * Math.PI;
  return start + delta * finite(t, 't');
}

/**
 * Shortest-path interpolation between two angles in degrees.
 * @param {number} from
 * @param {number} to
 * @param {number} t
 * @returns {number}
 */
export function lerpAngleDeg(from, to, t) {
  return (lerpAngle(from * Math.PI / 180, to * Math.PI / 180, t) * 180) / Math.PI;
}

/**
 * Component-wise vector interpolation.
 * @param {number[]} from
 * @param {number[]} to
 * @param {number} t
 * @returns {number[]}
 */
export function lerpVector(from, to, t) {
  nonEmptyArray(from, 'from');
  nonEmptyArray(to, 'to');
  if (from.length !== to.length) {
    throw new MotionFormatError('vectors must have the same length', {
      field: 'length',
      value: [from.length, to.length],
    });
  }
  return from.map((value, index) => lerp(value, to[index], t));
}

/**
 * Normalized weights that sum to one, for a list of non-negative weights.
 * @param {number[]} weights
 * @returns {number[]}
 */
export function normalizeWeights(weights) {
  nonEmptyArray(weights, 'weights');
  let total = 0;
  for (const [index, weight] of weights.entries()) {
    if (finite(weight, `weights[${index}]`) < 0) {
      throw new MotionRangeError('weights must not be negative', {
        field: `weights[${index}]`,
        value: weight,
      });
    }
    total += weight;
  }
  if (total <= 0) {
    throw new MotionRangeError('weights must not all be zero', { field: 'weights' });
  }
  return weights.map((weight) => weight / total);
}

/**
 * Weighted average of values.
 * @param {number[]} values
 * @param {number[]} [weights] defaults to equal weights
 * @returns {number}
 */
export function mix(values, weights = values.map(() => 1)) {
  nonEmptyArray(values, 'values');
  if (values.length !== weights.length) {
    throw new MotionFormatError('values and weights must have the same length', {
      field: 'length',
      value: [values.length, weights.length],
    });
  }
  const normalized = normalizeWeights(weights);
  let total = 0;
  for (const [index, value] of values.entries()) {
    total += finite(value, `values[${index}]`) * normalized[index];
  }
  return total;
}

/**
 * Sample a keyframe track.
 *
 * Keys are `{at, value, easing?}` with `at` in `[0, 1]` and strictly
 * increasing. The easing applies to the segment that *starts* at that key, so
 * each interval can have its own shape. Values may be numbers or arrays.
 *
 * @param {Array<{at: number, value: number|number[], easing?: (t: number) => number}>} keys
 * @param {number} progress
 * @returns {number|number[]}
 */
export function keyframes(keys, progress) {
  nonEmptyArray(keys, 'keys');
  let previous = -Infinity;
  for (const [index, key] of keys.entries()) {
    const at = inRange(key.at, 0, 1, `keys[${index}].at`);
    if (at <= previous) {
      throw new MotionFormatError('keyframe positions must strictly increase', {
        field: `keys[${index}].at`,
        value: at,
      });
    }
    previous = at;
  }
  const t = clamp01(progress);
  if (t <= keys[0].at) return keys[0].value;
  const last = keys[keys.length - 1];
  if (t >= last.at) return last.value;

  let index = 0;
  while (index < keys.length - 1 && t > keys[index + 1].at) index += 1;
  const left = keys[index];
  const right = keys[index + 1];
  const span = right.at - left.at;
  const local = span === 0 ? 1 : (t - left.at) / span;
  const eased = left.easing ? left.easing(local) : local;

  if (Array.isArray(left.value) || Array.isArray(right.value)) {
    if (!Array.isArray(left.value) || !Array.isArray(right.value) ||
      left.value.length !== right.value.length) {
      throw new MotionFormatError('keyframe array values must have equal lengths', {
        field: `keys[${index}]`,
      });
    }
    return left.value.map((value, component) => lerp(value, right.value[component], eased));
  }
  return lerp(left.value, right.value, eased);
}

/**
 * Sample a keyframe track and report which segment produced the value.
 * @param {Parameters<typeof keyframes>[0]} keys
 * @param {number} progress
 * @returns {{value: number|number[], index: number, local: number}}
 */
export function keyframeAt(keys, progress) {
  const t = clamp01(progress);
  let index = 0;
  while (index < keys.length - 2 && t > keys[index + 1].at) index += 1;
  const left = keys[index];
  const right = keys[index + 1] ?? left;
  const span = right.at - left.at;
  return {
    value: keyframes(keys, t),
    index,
    local: span > 0 ? clamp01((t - left.at) / span) : 1,
  };
}
