/**
 * Frame pacing and jank measurement.
 *
 * Smoothness is not the average frame rate. A 60 Hz animation that renders
 * every frame in 6 ms looks smooth; the same animation with one 40 ms frame
 * per second looks broken even though its mean rate is still about 59 fps.
 * What the eye tracks is the *distribution* of frame intervals and, above all,
 * the deadlines that were missed.
 *
 * The model here is the standard double-buffered compositor loop:
 *
 * 1. The display asks for a frame every `1000 / refreshHz` milliseconds.
 * 2. The application has until the next vsync to produce it.
 * 3. Work that overruns misses one or more vsyncs, so the previous frame is
 *    shown again — a visible stutter, not a slower average.
 *
 * `jankStats()` turns raw frame times into that vocabulary: budget, dropped
 * vsyncs, jank ratio and percentiles.
 */

import { MotionRangeError } from '../errors.js';
import { finite, integer, nonEmptyArray, positive } from './validate.js';

/** Standard refresh rates, in Hz. */
export const REFRESH_RATES = Object.freeze([60, 90, 120, 144, 165, 240]);

/**
 * Time available to produce one frame at a refresh rate.
 * @param {number} [refreshHz]
 * @returns {number} milliseconds
 */
export function frameBudgetMs(refreshHz = 60) {
  return 1000 / positive(refreshHz, 'refreshHz');
}

/**
 * Nominal frame rate for a mean frame time.
 * @param {number} meanFrameTimeMs
 * @returns {number} Hz
 */
export function frameRateHz(meanFrameTimeMs) {
  return 1000 / positive(meanFrameTimeMs, 'meanFrameTimeMs');
}

/**
 * How many vsync intervals a frame time spans, and therefore how many frames
 * were dropped while it was being produced.
 *
 * A 6 ms frame at 60 Hz spans one interval and drops none; a 40 ms frame spans
 * three intervals and drops two. The `floor` matters: 16.7 ms at a 16.66 ms
 * budget is one late frame, not two.
 *
 * @param {number} frameTimeMs
 * @param {number} budgetMs
 * @returns {{intervals: number, dropped: number}}
 */
export function frameIntervals(frameTimeMs, budgetMs) {
  const time = positive(frameTimeMs, 'frameTimeMs');
  const budget = positive(budgetMs, 'budgetMs');
  const intervals = Math.max(1, Math.ceil(time / budget - 1e-9));
  return { intervals, dropped: intervals - 1 };
}

/**
 * Linear-interpolated percentile of an unsorted sample.
 * @param {number[]} values
 * @param {number} fraction in `[0, 1]`
 * @returns {number}
 */
export function percentile(values, fraction) {
  nonEmptyArray(values, 'values');
  const p = finite(fraction, 'fraction');
  if (p < 0 || p > 1) {
    throw new MotionRangeError('fraction must be between 0 and 1', { field: 'fraction', value: p });
  }
  const sorted = [...values].sort((a, b) => a - b);
  const position = p * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

/**
 * Summarize a sequence of frame times.
 *
 * @param {number[]} frameTimesMs
 * @param {{refreshHz?: number, budgetMs?: number}} [options]
 * @returns {{
 *   count: number, budgetMs: number, meanMs: number, medianMs: number,
 *   p95Ms: number, p99Ms: number, worstMs: number, bestMs: number,
 *   standardDeviationMs: number, fps: number,
 *   droppedFrames: number, droppedRatio: number,
 *   jankFrames: number, jankRatio: number, longestJankMs: number,
 *   smooth: boolean
 * }}
 */
export function jankStats(frameTimesMs, options = {}) {
  nonEmptyArray(frameTimesMs, 'frameTimesMs');
  const times = frameTimesMs.map((value, index) =>
    positive(value, `frameTimesMs[${index}]`));
  const budget = options.budgetMs ?? frameBudgetMs(options.refreshHz ?? 60);

  let total = 0;
  let dropped = 0;
  let jankFrames = 0;
  let longestJank = 0;
  for (const time of times) {
    total += time;
    const { dropped: missed } = frameIntervals(time, budget);
    dropped += missed;
    if (time > budget + 1e-9) {
      jankFrames += 1;
      longestJank = Math.max(longestJank, time);
    }
  }
  const mean = total / times.length;
  let variance = 0;
  for (const time of times) variance += (time - mean) ** 2;
  variance /= times.length;

  return {
    count: times.length,
    budgetMs: budget,
    meanMs: mean,
    medianMs: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    p99Ms: percentile(times, 0.99),
    worstMs: Math.max(...times),
    bestMs: Math.min(...times),
    standardDeviationMs: Math.sqrt(variance),
    fps: 1000 / mean,
    droppedFrames: dropped,
    droppedRatio: dropped / times.length,
    jankFrames,
    jankRatio: jankFrames / times.length,
    longestJankMs: longestJank,
    // A single late frame in a short trace is noise; a tenth of frames late is
    // felt as constant hitching.
    smooth: jankFrames / times.length <= 0.05 && longestJank <= budget * 2,
  };
}

/**
 * Fixed-timestep accumulator with a spiral-of-death guard.
 *
 * Physics wants a fixed `dt`; the display gives a variable one. Accumulate the
 * real delta, run as many whole steps as fit, and expose the remainder as
 * `alpha` so rendering can interpolate between the last two states. The step
 * cap is what stops one long stall from queuing hundreds of catch-up steps and
 * stalling again.
 *
 * @param {{stepMs: number, maxStepsPerFrame?: number}} options
 * @returns {{advance: (deltaMs: number) => {steps: number, alpha: number,
 *   clamped: boolean, accumulatorMs: number}, reset: () => void}}
 */
export function createFixedStepper(options) {
  const step = positive(options.stepMs, 'stepMs');
  const maxSteps = integer(options.maxStepsPerFrame ?? 5, 'maxStepsPerFrame');
  if (maxSteps < 1) {
    throw new MotionRangeError('maxStepsPerFrame must be at least 1', {
      field: 'maxStepsPerFrame',
      value: maxSteps,
    });
  }
  let accumulator = 0;
  return {
    advance(deltaMs) {
      const delta = finite(deltaMs, 'deltaMs');
      if (delta < 0) {
        throw new MotionRangeError('deltaMs must not be negative', {
          field: 'deltaMs',
          value: delta,
        });
      }
      accumulator += delta;
      let steps = Math.floor(accumulator / step);
      let clamped = false;
      if (steps > maxSteps) {
        steps = maxSteps;
        clamped = true;
        // Discard the backlog rather than simulating it: a stall should slow
        // the simulation down, not make it run fast afterwards.
        accumulator = step * maxSteps;
      }
      accumulator -= steps * step;
      return { steps, alpha: accumulator / step, clamped, accumulatorMs: accumulator };
    },
    reset() {
      accumulator = 0;
    },
  };
}

/**
 * Wait time until the next vsync after finishing work early.
 *
 * Finishing in 8 ms of a 16.67 ms budget leaves 8.67 ms of idle time. If the
 * work overruns, the delay is zero and the frame is already late.
 *
 * @param {number} workMs
 * @param {number} [budgetMs]
 * @returns {number} milliseconds, never negative
 */
export function framePacingDelayMs(workMs, budgetMs = frameBudgetMs(60)) {
  return Math.max(0, positive(budgetMs, 'budgetMs') - finite(workMs, 'workMs'));
}

/**
 * Index of the vsync that a timestamp belongs to.
 * @param {number} timeMs
 * @param {number} [refreshHz]
 * @returns {number}
 */
export function vsyncIndex(timeMs, refreshHz = 60) {
  return Math.floor(finite(timeMs, 'timeMs') / frameBudgetMs(refreshHz));
}

/**
 * Attach a timestamp to the next vsync at or after it.
 * @param {number} timeMs
 * @param {number} [refreshHz]
 * @returns {number} milliseconds
 */
export function nextVsyncMs(timeMs, refreshHz = 60) {
  const budget = frameBudgetMs(refreshHz);
  const index = Math.ceil(finite(timeMs, 'timeMs') / budget - 1e-9);
  // Keep zero unsigned: `-0` is a surprising result for a timestamp.
  return index <= 0 ? 0 : index * budget;
}

/**
 * Exponential moving average of frame time, the cheap estimator a scheduler
 * uses to predict whether the next frame will fit.
 *
 * @param {{alpha?: number}} [options]
 * @returns {{update: (frameTimeMs: number) => number, value: () => number}}
 */
export function createFrameTimeEstimator(options = {}) {
  const alpha = finite(options.alpha ?? 0.1, 'alpha');
  if (alpha <= 0 || alpha > 1) {
    throw new MotionRangeError('alpha must be in (0, 1]', { field: 'alpha', value: alpha });
  }
  let estimate = null;
  return {
    update(frameTimeMs) {
      const time = positive(frameTimeMs, 'frameTimeMs');
      estimate = estimate === null ? time : estimate + alpha * (time - estimate);
      return estimate;
    },
    value() {
      return estimate;
    },
  };
}

/**
 * The longest run of frames that all fit inside the budget.
 * @param {number[]} frameTimesMs
 * @param {number} [budgetMs]
 * @returns {number} frames
 */
export function longestSmoothRun(frameTimesMs, budgetMs = frameBudgetMs(60)) {
  nonEmptyArray(frameTimesMs, 'frameTimesMs');
  let best = 0;
  let run = 0;
  for (const [index, time] of frameTimesMs.entries()) {
    positive(time, `frameTimesMs[${index}]`);
    if (time <= budgetMs + 1e-9) {
      run += 1;
      best = Math.max(best, run);
    } else {
      run = 0;
    }
  }
  return best;
}

/**
 * Frame times for a perfectly paced animation, useful as a baseline and in
 * tests.
 * @param {{durationMs: number, refreshHz?: number}} options
 * @returns {number[]}
 */
export function idealFrameTimes(options) {
  const duration = positive(options.durationMs, 'durationMs');
  const budget = frameBudgetMs(options.refreshHz ?? 60);
  const frames = integer(Math.round(duration / budget), 'frames');
  return new Array(frames).fill(budget);
}
