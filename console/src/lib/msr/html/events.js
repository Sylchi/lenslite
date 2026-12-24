/**
 * DOM events: `EventTarget`, `Event`, `CustomEvent` and the dispatch algorithm.
 *
 * Every `Node` is an `EventTarget`. `dispatchEvent` builds the propagation
 * path from the target up through `parentNode`, runs capture listeners from
 * the root down, invokes both kinds of listener at the target, then bubbles
 * back up when `event.bubbles` is set. `stopPropagation`,
 * `stopImmediatePropagation` and `preventDefault` follow the DOM contract.
 *
 * Listener exceptions propagate to the caller instead of being swallowed, so
 * a broken handler is visible in tests and application code.
 */

import { defineFunction, invokeFunction } from '../runtime/function.js';

export const NONE = 0;
export const CAPTURING_PHASE = 1;
export const AT_TARGET = 2;
export const BUBBLING_PHASE = 3;

/**
 * Owned listener descriptor. A listener is our `Function` with an explicit
 * `event-listener` kind, not an ambient interface. It accepts the same shapes
 * as `defineFunction`: a callable, an object with `handleEvent`, or a flat
 * descriptor with an address.
 *
 * @param {any} handler
 * @param {string} [name]
 */
export function EventListener(handler, name = '') {
  const base = defineFunction(handler);
  const spec = typeof base.options === 'function' ? base.options() : { invoke: base };
  spec.kind = 'event-listener';
  if (name !== '' && name !== undefined && name !== null) {
    spec.id = String(name);
    spec.name = String(name);
    spec.symbol = String(name);
  }
  return defineFunction(spec);
}

/** @typedef {{type:string, callback:Function, capture:boolean, once:boolean, passive:boolean, removed:boolean}} Listener */

export class Event {
  /**
   * @param {string} type
   * @param {{bubbles?:boolean, cancelable?:boolean, composed?:boolean,
   *          timeStamp?:number}} [init]
   */
  constructor(type, init = {}) {
    if (arguments.length === 0) throw new TypeError('Event requires a type');
    /** @type {string} */
    this.type = String(type);
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.composed = Boolean(init.composed);
    /** @type {EventTarget|null} */
    this.target = null;
    /** @type {EventTarget|null} */
    this.currentTarget = null;
    this.eventPhase = NONE;
    this.defaultPrevented = false;
    this.isTrusted = false;
    this.timeStamp = init.timeStamp === undefined ? 0 : Number(init.timeStamp);
    this._stopPropagation = false;
    this._stopImmediate = false;
    this._dispatching = false;
    this._passive = false;
    /** @type {EventTarget[]|null} */
    this._path = null;
  }

  preventDefault() {
    if (this.cancelable && !this._passive) this.defaultPrevented = true;
  }

  stopPropagation() {
    this._stopPropagation = true;
  }

  stopImmediatePropagation() {
    this._stopPropagation = true;
    this._stopImmediate = true;
  }

  /** @returns {EventTarget[]} */
  composedPath() {
    return this._path ? [...this._path] : [];
  }
}

export class CustomEvent extends Event {
  /**
   * @param {string} type
   * @param {{detail?:any, bubbles?:boolean, cancelable?:boolean, composed?:boolean,
   *          timeStamp?:number}} [init]
   */
  constructor(type, init = {}) {
    super(type, init);
    this.detail = init.detail === undefined ? null : init.detail;
  }
}

export class EventTarget {
  constructor() {
    /** @type {Map<string, Listener[]>} */
    this._listeners = new Map();
  }

  /**
   * @param {string} type
   * @param {Function|{handleEvent:Function}|null} callback
   * @param {{capture?:boolean, once?:boolean, passive?:boolean, signal?:any}} [options]
   */
  addEventListener(type, callback, options = {}) {
    if (callback === null || callback === undefined) return;
    const capture = typeof options === 'boolean' ? options : Boolean(options.capture);
    const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
    const passive = typeof options === 'object' && options !== null ? Boolean(options.passive) : false;
    const handler = normalizeCallback(callback);
    const key = String(type);
    let list = this._listeners.get(key);
    if (!list) {
      list = [];
      this._listeners.set(key, list);
    }
    if (list.some((entry) => entry.callback === handler && entry.capture === capture)) return;
    /** @type {Listener} */
    const entry = { type: key, callback: handler, capture, once, passive, removed: false };
    list.push(entry);
    const signal = typeof options === 'object' && options !== null ? options.signal : undefined;
    if (signal) {
      if (signal.aborted) {
        this._removeListener(entry);
        return;
      }
      if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', () => this._removeListener(entry), { once: true });
      }
    }
  }

  /**
   * @param {string} type
   * @param {Function|{handleEvent:Function}|null} callback
   * @param {{capture?:boolean}|boolean} [options]
   */
  removeEventListener(type, callback, options = {}) {
    if (callback === null || callback === undefined) return;
    const capture = typeof options === 'boolean' ? options : Boolean(options.capture);
    const handler = normalizeCallback(callback);
    const list = this._listeners.get(String(type));
    if (!list) return;
    const entry = list.find((item) => item.callback === handler && item.capture === capture);
    if (entry) this._removeListener(entry);
  }

  /**
   * @param {Event} event
   * @returns {boolean} false when a cancelable event was prevented
   */
  dispatchEvent(event) {
    if (!(event instanceof Event)) throw new TypeError('dispatchEvent expects an Event');
    if (event._dispatching) throw new Error(`event "${event.type}" is already being dispatched`);
    event._dispatching = true;
    event.target = this;
    event.defaultPrevented = false;

    /** @type {EventTarget[]} */
    const path = [];
    for (let node = /** @type {any} */ (this); node; node = node.parentNode) path.push(node);
    event._path = path;

    try {
      // Capture: root down to (but not including) the target.
      event.eventPhase = CAPTURING_PHASE;
      for (let i = path.length - 1; i > 0; i--) {
        if (event._stopPropagation) break;
        event.currentTarget = path[i];
        invoke(path[i], event, true);
      }

      // Target: both capture and bubble listeners, in registration order.
      if (!event._stopPropagation) {
        event.eventPhase = AT_TARGET;
        event.currentTarget = this;
        invoke(this, event, null);
      }

      // Bubble: target's parent up to the root, bubble listeners only.
      if (event.bubbles && !event._stopPropagation) {
        event.eventPhase = BUBBLING_PHASE;
        for (let i = 1; i < path.length; i++) {
          if (event._stopPropagation) break;
          event.currentTarget = path[i];
          invoke(path[i], event, false);
        }
      }
    } finally {
      event.eventPhase = NONE;
      event.currentTarget = null;
      event._dispatching = false;
    }
    return !event.defaultPrevented;
  }

  /** @param {Listener} entry */
  _removeListener(entry) {
    entry.removed = true;
    const list = this._listeners.get(entry.type);
    if (!list) return;
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this._listeners.delete(entry.type);
  }
}

/**
 * Dispatch one event at `target`, invoking the listeners matching the phase.
 * `capture` is `true`/`false` for a phase and `null` for the target phase,
 * where both kinds run in registration order.
 *
 * @param {EventTarget} target
 * @param {Event} event
 * @param {boolean|null} capture
 */
function invoke(target, event, capture) {
  const list = target._listeners.get(event.type);
  if (!list || list.length === 0) return;
  for (const entry of [...list]) {
    if (entry.removed) continue;
    if (capture !== null && entry.capture !== capture) continue;
    if (event._stopImmediate) break;
    event._passive = entry.passive;
    try {
      if (entry.once) target._removeListener(entry);
      invokeFunction(entry.callback, [event], target);
    } finally {
      event._passive = false;
    }
  }
}

/** @param {Function|{handleEvent:Function}} callback */
function normalizeCallback(callback) {
  if (typeof callback === 'function') return callback;
  if (callback && typeof callback.invoke === 'function') return callback;
  if (callback && typeof callback.handleEvent === 'function') return defineFunction(callback);
  throw new TypeError('event listener must be a function or an object with handleEvent');
}
