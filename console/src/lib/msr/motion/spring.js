/**
 * Spring dynamics: the closed-form solution of a damped harmonic oscillator.
 *
 * A spring is the difference between motion that *looks* alive and motion that
 * looks timed. Duration-based easing always reaches its target at exactly
 * `t = 1`; a spring arrives when the physics says so, overshoots if it is
 * underdamped, and — critically — can be interrupted mid-flight and continue
 * from its current position and velocity. That last property is what makes a
 * dragged, released and caught control feel attached to the finger.
 *
 * The equation of motion for mass `m`, stiffness `k` and damping `c` is
 *
 *   m x'' + c x' + k x = 0
 *
 * with natural frequency `ω₀ = √(k/m)` and damping ratio `ζ = c / (2√(km))`.
 * `ζ < 1` oscillates, `ζ = 1` is critically damped (the fastest approach with
 * no overshoot) and `ζ > 1` oozes in without crossing the target.
 *
 * Here `x` is the displacement from the target, so progress is `1 - x/x₀`.
 */

import { MotionFormatError, MotionRangeError } from '../errors.js';
import { finite, nonNegative, positive } from './validate.js';

/** Below this displacement the spring is considered at rest. */
export const DEFAULT_REST_DELTA = 0.001;

/** Below this speed (units per second) the spring is considered at rest. */
export const DEFAULT_REST_SPEED = 0.001;

/**
 * Damping ratio from a `bounce` value in `[-1, 1]`.
 *
 * `bounce = 0` is critically damped, positive values underdamp (overshoot)
 * and negative values overdamp. The negative branch is compressed because the
 * useful range of overdamping is much wider than the useful range of
 * overshoot.
 *
 * @param {number} bounce
 * @returns {number}
 */
export function dampingRatioFromBounce(bounce) {
  const value = finite(bounce, 'bounce');
  if (value < -1 || value > 1) {
    throw new MotionRangeError('bounce must be between -1 and 1', {
      field: 'bounce',
      value,
    });
  }
  return value >= 0 ? 1 - value : 1 / (1 - value);
}

/**
 * Damping ratio from an explicit percentage of critical damping.
 * @param {number} percent
 * @returns {number}
 */
export function dampingRatioFromPercent(percent) {
  return positive(percent, 'percent') / 100;
}

/**
 * Build explicit physical parameters from a perceptual duration and bounce.
 *
 * `duration` sets the undamped period, `ω₀ = 2π / duration`, so a shorter
 * duration is a stiffer spring. It is *not* the settling time when the spring
 * oscillates: `settlingDuration()` reports the real one.
 *
 * @param {{durationS: number, bounce?: number, mass?: number}} options
 * @returns {{stiffness: number, damping: number, mass: number,
 *   dampingRatio: number, naturalFrequency: number}}
 */
export function springParameters(options) {
  const duration = positive(options.durationS, 'durationS');
  const mass = positive(options.mass ?? 1, 'mass');
  const ratio = dampingRatioFromBounce(options.bounce ?? 0);
  const naturalFrequency = (2 * Math.PI) / duration;
  const stiffness = mass * naturalFrequency ** 2;
  const damping = 2 * ratio * Math.sqrt(stiffness * mass);
  return { stiffness, damping, mass, dampingRatio: ratio, naturalFrequency };
}

/**
 * Validate and normalize a spring configuration.
 * @param {{stiffness?: number, damping?: number, mass?: number,
 *   dampingRatio?: number, naturalFrequency?: number}} config
 * @returns {{stiffness: number, damping: number, mass: number,
 *   dampingRatio: number, naturalFrequency: number}}
 */
export function normalizeSpring(config = {}) {
  const mass = positive(config.mass ?? 1, 'mass');
  let stiffness = config.stiffness;
  let damping = config.damping;
  if (stiffness === undefined) {
    if (config.naturalFrequency === undefined) {
      throw new MotionFormatError('a spring needs stiffness or naturalFrequency', {
        field: 'stiffness',
      });
    }
    stiffness = mass * positive(config.naturalFrequency, 'naturalFrequency') ** 2;
  }
  stiffness = positive(stiffness, 'stiffness');
  const naturalFrequency = Math.sqrt(stiffness / mass);
  if (damping === undefined) {
    const ratio = config.dampingRatio ?? 1;
    if (ratio <= 0) {
      throw new MotionRangeError('dampingRatio must be greater than zero', {
        field: 'dampingRatio',
        value: ratio,
      });
    }
    damping = 2 * ratio * Math.sqrt(stiffness * mass);
  }
  damping = positive(damping, 'damping');
  return {
    stiffness,
    damping,
    mass,
    naturalFrequency,
    dampingRatio: damping / (2 * Math.sqrt(stiffness * mass)),
  };
}

/**
 * Closed-form position and velocity of a unit-step spring.
 *
 * Displacement is solved for a step from 0 to 1, so `value` is directly the
 * interpolated result. `initialVelocity` is in target-units per second.
 *
 * @param {{stiffness?: number, damping?: number, mass?: number,
 *   dampingRatio?: number, naturalFrequency?: number, from?: number, to?: number,
 *   initialVelocity?: number}} config
 * @param {number} timeS
 * @returns {{value: number, velocity: number}}
 */
export function springState(config, timeS) {
  const spring = normalizeSpring(config);
  const time = nonNegative(timeS, 'timeS');
  const from = finite(config.from ?? 0, 'from');
  const to = finite(config.to ?? 1, 'to');
  const span = to - from;
  const v0 = finite(config.initialVelocity ?? 0, 'initialVelocity');
  if (span === 0) return { value: from, velocity: 0 };

  const omega = spring.naturalFrequency;
  const zeta = spring.dampingRatio;
  const x0 = -span;
  const u0 = v0;

  let x;
  let dx;
  if (Math.abs(zeta - 1) < 1e-9) {
    // Critically damped: x = e^{-ωt}(x0 + (u0 + ω x0) t).
    const envelope = Math.exp(-omega * time);
    const slope = u0 + omega * x0;
    x = envelope * (x0 + slope * time);
    dx = envelope * (slope - omega * (x0 + slope * time));
  } else if (zeta < 1) {
    const damped = omega * Math.sqrt(1 - zeta * zeta);
    const envelope = Math.exp(-zeta * omega * time);
    const cosine = Math.cos(damped * time);
    const sine = Math.sin(damped * time);
    x = envelope * (x0 * cosine + ((u0 + zeta * omega * x0) / damped) * sine);
    dx = envelope * (
      -zeta * omega * (x0 * cosine + ((u0 + zeta * omega * x0) / damped) * sine) +
      (-x0 * damped * sine + (u0 + zeta * omega * x0) * cosine)
    );
  } else {
    const root = omega * Math.sqrt(zeta * zeta - 1);
    const r1 = -zeta * omega + root;
    const r2 = -zeta * omega - root;
    const a = (u0 - r2 * x0) / (r1 - r2);
    const b = (x0 * r1 - u0) / (r1 - r2);
    const e1 = Math.exp(r1 * time);
    const e2 = Math.exp(r2 * time);
    x = a * e1 + b * e2;
    dx = a * r1 * e1 + b * r2 * e2;
  }

  return { value: to + x, velocity: dx };
}

/**
 * Normalized progress of a spring, in target units of the from→to span.
 * @param {Parameters<typeof springState>[0]} config
 * @param {number} timeS
 * @returns {number}
 */
export function springProgress(config, timeS) {
  const from = config.from ?? 0;
  const to = config.to ?? 1;
  return (springState(config, timeS).value - from) / (to - from);
}

/**
 * Whether the spring has effectively stopped at `timeS`.
 * @param {Parameters<typeof springState>[0]} config
 * @param {number} timeS
 * @param {{restDelta?: number, restSpeed?: number}} [thresholds]
 * @returns {boolean}
 */
export function springAtRest(config, timeS, thresholds = {}) {
  const restDelta = thresholds.restDelta ?? DEFAULT_REST_DELTA;
  const restSpeed = thresholds.restSpeed ?? DEFAULT_REST_SPEED;
  const state = springState(config, timeS);
  const target = config.to ?? 1;
  const span = Math.abs((config.to ?? 1) - (config.from ?? 0)) || 1;
  return Math.abs(state.value - target) <= restDelta * span &&
    Math.abs(state.velocity) <= restSpeed * span;
}

/**
 * Envelope-based settling time: when the remaining displacement *and* the
 * remaining speed first fall below their thresholds and stay there.
 *
 * For an underdamped spring both envelopes decay as `e^{-ζω₀t}`, so
 *
 *   t_settle ≈ max(ln(A / restDelta), ln(A ω₀ / restSpeed)) / (ζ ω₀)
 *
 * with `A` the initial envelope amplitude. The speed term matters: a spring
 * can be within a millimetre of its target while still moving fast enough to
 * be visible. Critically and overdamped springs use the slower of their two
 * modes. This is an estimate; `springAtRest()` is the exact predicate for a
 * sampled simulation.
 *
 * @param {Parameters<typeof springState>[0]} config
 * @param {{restDelta?: number, restSpeed?: number}} [thresholds]
 * @returns {number} seconds
 */
export function settlingDuration(config, thresholds = {}) {
  const spring = normalizeSpring(config);
  const restDelta = positive(thresholds.restDelta ?? DEFAULT_REST_DELTA, 'restDelta');
  const restSpeed = positive(thresholds.restSpeed ?? DEFAULT_REST_SPEED, 'restSpeed');
  const zeta = spring.dampingRatio;
  const omega = spring.naturalFrequency;
  const v0 = Math.abs(finite(config.initialVelocity ?? 0, 'initialVelocity'));
  const decay = zeta >= 1 ? omega * (zeta - Math.sqrt(zeta * zeta - 1)) : zeta * omega;
  const damped = omega * Math.sqrt(Math.max(0, 1 - zeta * zeta));
  const amplitude = Math.hypot(1, (v0 + zeta * omega) / (damped || omega));
  return Math.max(
    Math.log(amplitude / restDelta),
    Math.log((amplitude * omega) / restSpeed),
  ) / decay;
}

/**
 * Semi-implicit Euler integration for variable frame times.
 *
 * The closed form is exact, but a UI often has to advance a spring by whatever
 * the frame delta happened to be, and may need to change stiffness mid-flight.
 * Substepping keeps `ω₀ Δt` small enough for stability; the returned state can
 * be fed back in as the next `from`/`initialVelocity`.
 *
 * @param {{value: number, velocity: number}} state
 * @param {{stiffness?: number, damping?: number, mass?: number,
 *   dampingRatio?: number, naturalFrequency?: number}} config
 * @param {number} deltaS
 * @param {number} [target]
 * @returns {{value: number, velocity: number, substeps: number}}
 */
export function integrateSpring(state, config, deltaS, target = 0) {
  const spring = normalizeSpring(config);
  const dt = nonNegative(deltaS, 'deltaS');
  const goal = finite(target, 'target');
  if (dt === 0) return { value: state.value, velocity: state.velocity, substeps: 0 };

  const step = 0.05 / spring.naturalFrequency;
  const substeps = Math.min(512, Math.max(1, Math.ceil(dt / step)));
  const h = dt / substeps;
  let value = finite(state.value, 'state.value');
  let velocity = finite(state.velocity, 'state.velocity');
  for (let index = 0; index < substeps; index += 1) {
    const acceleration = (-spring.stiffness * (value - goal) - spring.damping * velocity) /
      spring.mass;
    velocity += acceleration * h;
    value += velocity * h;
  }
  return { value, velocity, substeps };
}

/**
 * Sample a spring into a table of `[t, value]` pairs, stopping when it rests.
 *
 * @param {Parameters<typeof springState>[0]} config
 * @param {{stepS?: number, maxS?: number}} [options]
 * @returns {Array<[number, number]>}
 */
export function springCurve(config, options = {}) {
  const step = positive(options.stepS ?? 1 / 240, 'stepS');
  const max = positive(options.maxS ?? 10, 'maxS');
  const samples = [];
  for (let time = 0; time <= max; time += step) {
    samples.push([time, springState(config, time).value]);
    if (springAtRest(config, time)) break;
  }
  return samples;
}

/**
 * The overshoot of a spring as a fraction of the travel.
 *
 * For `ζ < 1` the first peak of a step response occurs at
 * `t = π / ω_d` and reaches `exp(-ζπ / √(1 - ζ²))` above the target.
 *
 * @param {number} dampingRatio
 * @returns {number}
 */
export function overshootFraction(dampingRatio) {
  const zeta = positive(dampingRatio, 'dampingRatio');
  if (zeta >= 1) return 0;
  return Math.exp((-zeta * Math.PI) / Math.sqrt(1 - zeta * zeta));
}

/**
 * Time of the first peak of an underdamped step response, `π / ω_d`.
 * @param {number} naturalFrequency
 * @param {number} dampingRatio
 * @returns {number} seconds
 */
export function peakTimeS(naturalFrequency, dampingRatio) {
  const omega = positive(naturalFrequency, 'naturalFrequency');
  const zeta = positive(dampingRatio, 'dampingRatio');
  if (zeta >= 1) {
    throw new MotionRangeError('peak time only exists for underdamped springs', {
      field: 'dampingRatio',
      value: zeta,
    });
  }
  return Math.PI / (omega * Math.sqrt(1 - zeta * zeta));
}
