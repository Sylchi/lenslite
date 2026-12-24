/**
 * Explicit clock.
 *
 * Time is data that callers advance. Nothing here reads a machine timer: TLS
 * validation, TCP retransmission, frame pacing and the scheduler all consume
 * the same value, so one advance drives every protocol that asked for time.
 */

/** An explicit monotonic clock value with observers. */
export class Clock {
  /** @param {number} [start] */
  constructor(start = 0) {
    this.value = Number(start);
    if (!Number.isFinite(this.value)) throw new RangeError('clock start must be finite');
    /** @type {Set<(now: number) => void>} */
    this.observers = new Set();
  }

  /** Current clock value. */
  read() {
    return this.value;
  }

  /** Current clock value; alias for protocol code that asks for `now()`. */
  now() {
    return this.value;
  }

  /**
   * Move time forward and notify observers.
   * @param {number} deltaMs
   */
  advance(deltaMs) {
    const delta = Number(deltaMs);
    if (!Number.isFinite(delta) || delta < 0) {
      throw new RangeError('clock.advance requires a non-negative finite delta');
    }
    this.value += delta;
    for (const observer of [...this.observers]) observer(this.value);
    return this.value;
  }

  /**
   * Observe clock advances. Returns an unsubscribe function.
   * @param {(now: number) => void} observer
   */
  observe(observer) {
    if (typeof observer !== 'function') throw new TypeError('clock observer must be a function');
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  toJSON() {
    return { now: this.value };
  }
}

/** @param {number} [start] */
export function createClock(start = 0) {
  return new Clock(start);
}

/**
 * Advance a clock and run one explicit step at the new value.
 * @param {Clock} clock @param {number} deltaMs @param {(now:number)=>any} step
 */
export function tickClock(clock, deltaMs, step) {
  const now = clock.advance(deltaMs);
  return step ? step(now) : now;
}
