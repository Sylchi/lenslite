/**
 * Deterministic scheduling over `Function` descriptors.
 *
 * There is no timer, sleep or clock read here. A caller supplies the current
 * time and an explicit schedule value; `advanceSchedule` returns the next
 * schedule value plus the functions that ran and the deadlines they missed.
 * That makes a frame callback, an SDMA completion, a Wi-Fi RX event and a
 * firmware tick the same shape: input plus prior schedule state in, output plus
 * next schedule state out.
 */

import { invokeFunction } from './function.js';

/** Raised when a scheduled value is not a callable descriptor. */
export class ScheduleError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ScheduleError';
  }
}

function finite(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new ScheduleError(`${field} must be finite`);
  return number;
}

/** An empty schedule value. @returns {{tasks: any[], seq: number}} */
export function createSchedule() {
  return { tasks: [], seq: 0 };
}

/**
 * Add a callable to a schedule value without mutating it.
 *
 * `fn.schedule` supplies `periodMs`, `deadlineMs`, `phaseMs` and `priority`.
 * Explicit options override those fields. A larger priority runs first at the
 * same timestamp.
 *
 * @param {any} state
 * @param {any} fn
 * @param {{now?: number, periodMs?: number|null, deadlineMs?: number,
 *   phaseMs?: number, priority?: number, id?: string}} [options]
 * @returns {any} the next schedule value
 */
export function addTask(state, fn, options = {}) {
  if (!fn || typeof fn.invoke !== 'function') {
    throw new ScheduleError('scheduled value must be a Function descriptor');
  }
  const meta = fn.schedule || {};
  const now = finite(options.now ?? meta.now ?? 0, 'now');
  const period = options.periodMs === undefined
    ? meta.periodMs : options.periodMs;
  const periodMs = period === null || period === undefined
    ? null : finite(period, 'periodMs');
  if (periodMs !== null && periodMs <= 0) {
    throw new ScheduleError('periodMs must be positive');
  }
  const deadline = options.deadlineMs === undefined
    ? meta.deadlineMs : options.deadlineMs;
  const phase = finite(options.phaseMs ?? meta.phaseMs ?? 0, 'phaseMs');
  const next = deadline === undefined || deadline === null
    ? now + phase : finite(deadline, 'deadlineMs');

  const seq = state.seq;
  const task = {
    seq,
    id: options.id || fn.id || fn.name || `#${seq}`,
    fn,
    periodMs,
    priority: finite(options.priority ?? meta.priority ?? 0, 'priority'),
    next,
    last: null,
    missed: 0,
  };
  return { tasks: [...state.tasks, task], seq: seq + 1 };
}

/**
 * Remove a callable by descriptor or id without mutating the input.
 * @param {any} state @param {any} fnOrId
 * @returns {any} the next schedule value
 */
export function removeTask(state, fnOrId) {
  const target = typeof fnOrId === 'string' ? fnOrId
    : fnOrId && (fnOrId.id || fnOrId.name);
  const tasks = state.tasks.filter((task) => task.fn !== fnOrId && task.id !== target);
  return { tasks, seq: state.seq };
}

/**
 * Flat periodic scheduler entry: state plus scalar inputs, no options object.
 * @param {any} state @param {any} fn @param {number} now @param {number} periodMs
 * @param {number} [priority]
 */
export function schedulePeriodic(state, fn, now, periodMs, priority = 0) {
  return addTask(state, fn, { now, periodMs, priority });
}

/**
 * Flat one-shot scheduler entry: state plus scalar inputs, no options object.
 * @param {any} state @param {any} fn @param {number} now @param {number} [priority]
 */
export function scheduleOnce(state, fn, now, priority = 0) {
  return addTask(state, fn, { now, periodMs: null, priority });
}

/** Earliest deadline in a schedule value, or `null` when it is empty. */
export function nextDeadline(state) {
  let earliest = null;
  for (const task of state.tasks) {
    if (task.next === Infinity) continue;
    if (earliest === null || task.next < earliest) earliest = task.next;
  }
  return earliest;
}

/**
 * Run every task due at `now` and return the next schedule value.
 *
 * @param {any} state
 * @param {number} now caller-supplied time
 * @returns {{state: any, now: number, ran: any[], missed: any[]}}
 */
export function advanceSchedule(state, now) {
  const time = finite(now, 'now');
  const tasks = state.tasks.map((task) => ({ ...task }));
  const due = tasks.filter((task) => time >= task.next).sort((a, b) =>
    (b.priority - a.priority) || (a.next - b.next) || (a.seq - b.seq));
  const ran = [];
  const missed = [];

  for (const task of due) {
    if (task.periodMs !== null && time > task.next) {
      const intervals = Math.floor((time - task.next) / task.periodMs);
      task.missed += intervals;
      task.next += intervals * task.periodMs;
      missed.push({ id: task.id, intervals });
    }
    const context = {
      id: task.id,
      next: task.next,
      periodMs: task.periodMs,
      missed: task.missed,
    };
    const result = invokeFunction(task.fn, [time, context]);
    ran.push({ id: task.id, result });
    task.last = time;
    task.next = task.periodMs === null ? Infinity : task.next + task.periodMs;
  }
  return { state: { tasks, seq: state.seq }, now: time, ran, missed };
}
