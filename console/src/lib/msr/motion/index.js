/**
 * Motion math: easing, springs, interpolation, frame pacing and gestures.
 *
 * This is the timing and touch layer behind an animation system. It answers
 * three questions:
 *
 * - What shape should the value follow? (`easing.js`, `spring.js`)
 * - How do I interpolate without breaking under a variable frame rate?
 *   (`interpolate.js`)
 * - Did the frame actually arrive on time, and why did the drag feel wrong?
 *   (`timeline.js`, `gesture.js`)
 *
 * Everything is pure arithmetic over numbers and plain objects. There is no
 * scheduler, no clock, no DOM and no renderer: callers supply timestamps and
 * frame deltas and receive values back.
 *
 * ```js
 * import { cubicBezier, springState, jankStats, estimateVelocity } from './lib/motion/index.js';
 * ```
 */

export { MotionError, MotionFormatError, MotionRangeError } from '../errors.js';
export * from './easing.js';
export * from './spring.js';
export * from './interpolate.js';
export * from './timeline.js';
export * from './gesture.js';
