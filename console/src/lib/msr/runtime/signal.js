/**
 * Owned signal identities and handlers.
 *
 * Signals are not host process events here. Each one is a declared record with
 * a stable id, name and number; a handler is an owned `Function` descriptor with
 * its own identity. `raise()` is an explicit state transition over injected
 * context, so no signal, clock or process table is borrowed from the machine.
 */

import { defineFunction } from './function.js';

/** A declared signal identity. @property {string} id @property {string} name @property {number} number */
export class Signal {
  /** @param {{name:string, number:number, description?:string, catchable?:boolean}} options */
  constructor(options) {
    const name = String(options.name);
    if (!name) throw new Error('signal: name is required');
    const number = Number(options.number);
    if (!Number.isInteger(number) || number < 0) {
      throw new Error(`signal: invalid number for ${name}`);
    }
    this.id = `signal:${name}`;
    this.name = name;
    this.number = number;
    this.description = options.description || '';
    this.catchable = options.catchable !== false;
  }

  toString() { return this.name; }

  toJSON() {
    return {
      id: this.id, name: this.name, number: this.number,
      description: this.description, catchable: this.catchable,
    };
  }
}

const SPECS = [
  ['SIGHUP', 1, 'hangup'],
  ['SIGINT', 2, 'interrupt', true],
  ['SIGQUIT', 3, 'quit'],
  ['SIGILL', 4, 'illegal instruction'],
  ['SIGTRAP', 5, 'trace trap'],
  ['SIGABRT', 6, 'abort'],
  ['SIGBUS', 7, 'bus error'],
  ['SIGFPE', 8, 'floating-point exception'],
  ['SIGKILL', 9, 'cannot be caught', false],
  ['SIGUSR1', 10, 'user-defined 1'],
  ['SIGSEGV', 11, 'segmentation fault'],
  ['SIGUSR2', 12, 'user-defined 2'],
  ['SIGPIPE', 13, 'broken pipe'],
  ['SIGALRM', 14, 'alarm'],
  ['SIGTERM', 15, 'termination', true],
  ['SIGCHLD', 17, 'child state change'],
  ['SIGCONT', 18, 'continue'],
  ['SIGSTOP', 19, 'cannot be caught', false],
  ['SIGTSTP', 20, 'terminal stop', true],
  ['SIGTTIN', 21, 'terminal input'],
  ['SIGTTOU', 22, 'terminal output'],
  ['SIGWINCH', 28, 'terminal resized', true],
];

/** Every declared signal identity, by name. */
export const SIGNALS = Object.freeze(Object.fromEntries(SPECS.map(([name, number, description, catchable]) => [
  name,
  new Signal({ name, number, description, catchable }),
])));

const BY_NUMBER = new Map(SPECS.map(([name]) => [SIGNALS[name].number, SIGNALS[name]]));

/**
 * Resolve a name, number or existing identity to the one declared `Signal`.
 * @param {any} value
 */
export function resolveSignal(value) {
  if (value instanceof Signal) return value;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const found = BY_NUMBER.get(Number(value));
    if (!found) throw new Error(`signal: unknown number ${value}`);
    return found;
  }
  const name = String(value).replace(/^SIG/i, '').toUpperCase();
  const found = SIGNALS[`SIG${name}`];
  if (!found) throw new Error(`signal: unknown name ${value}`);
  return found;
}

/** A handler registration with its own stable identity. */
export class SignalHandler {
  /**
   * @param {{id:string, signal:Signal, handler:any, priority?:number,
   *   once?:boolean, index:number}} options
   */
  constructor(options) {
    this.id = String(options.id);
    this.name = `handler:${options.signal.name}`;
    this.signal = options.signal;
    this.priority = options.priority === undefined ? 0 : Number(options.priority);
    this.once = options.once === true;
    this.index = Number(options.index) || 0;
    this.enabled = true;
    this.fn = defineFunction({
      ...(typeof options.handler === 'function' ? { invoke: options.handler } : options.handler),
      id: this.id,
      name: this.name,
      kind: 'signal-handler',
      effects: ['signal'],
    });
  }

  /** @param {any} context */
  invoke(context) { return this.fn.invoke(context); }

  toJSON() {
    return {
      id: this.id, name: this.name, signal: this.signal.id,
      priority: this.priority, once: this.once, index: this.index,
      enabled: this.enabled,
    };
  }
}

/** Deterministic signal dispatcher over owned `Function` descriptors. */
export class SignalDispatcher {
  /** @param {{id?:string, throwOnError?:boolean}} [options] */
  constructor(options = {}) {
    this.id = options.id || 'signals';
    this.throwOnError = options.throwOnError === true;
    this.handlers = [];
    this.log = [];
    this._sequence = 0;
    this._raiseSequence = 0;
  }

  /**
   * @param {any} signal @param {any} handler
   * @param {{priority?:number, once?:boolean}} [options]
   * @returns {SignalHandler}
   */
  on(signal, handler, options = {}) {
    const declared = resolveSignal(signal);
    if (!declared.catchable) {
      throw new Error(`signal: ${declared.name} cannot be caught`);
    }
    const index = this._sequence++;
    const entry = new SignalHandler({
      id: `${this.id}:${declared.name.toLowerCase()}:${index}`,
      signal: declared,
      handler,
      priority: options.priority,
      once: options.once,
      index,
    });
    this.handlers.push(entry);
    return entry;
  }

  /** @param {any} signal @param {any} handler @param {object} [options] */
  once(signal, handler, options = {}) {
    return this.on(signal, handler, { ...options, once: true });
  }

  /** @param {SignalHandler|string} handler */
  off(handler) {
    const id = handler instanceof SignalHandler ? handler.id : String(handler);
    const before = this.handlers.length;
    this.handlers = this.handlers.filter((entry) => entry.id !== id);
    return this.handlers.length !== before;
  }

  /**
   * Raise a declared signal. Handlers run in priority then registration order.
   * Errors are reported in the record; `throwOnError` makes the first fatal.
   *
   * @param {any} signal
   * @param {{now?:any, [key:string]:any}} [context]
   */
  raise(signal, context = {}) {
    const declared = resolveSignal(signal);
    const selected = this.handlers
      .filter((entry) => entry.enabled && entry.signal === declared)
      .slice()
      .sort((a, b) => b.priority - a.priority || a.index - b.index);
    const results = [];
    const errors = [];
    for (const entry of selected) {
      if (entry.once) this.off(entry);
      try {
        const value = entry.invoke({
          ...context,
          signal: declared,
          now: context.now === undefined ? null : context.now,
          dispatcher: this,
        });
        results.push({ handler: entry.id, value });
      } catch (error) {
        errors.push({ handler: entry.id, error });
      }
    }
    const record = {
      id: `raise:${this.id}:${this._raiseSequence++}`,
      signal: declared,
      now: context.now === undefined ? null : context.now,
      handled: selected.length,
      results,
      errors,
    };
    this.log.push(record);
    if (errors.length > 0 && this.throwOnError) throw errors[0].error;
    return record;
  }

  /** Plain snapshot for tests and serialization. */
  snapshot() {
    return {
      id: this.id,
      handlers: this.handlers.map((entry) => entry.toJSON()),
      raises: this.log.map((entry) => ({
        id: entry.id,
        signal: entry.signal.id,
        now: entry.now,
        handled: entry.handled,
      })),
    };
  }
}

/** @param {{id?:string, throwOnError?:boolean}} [options] */
export function createSignalDispatcher(options = {}) {
  return new SignalDispatcher(options);
}

export default createSignalDispatcher;
