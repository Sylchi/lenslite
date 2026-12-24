/**
 * Owned `Worker` and `parentPort` API.
 *
 * There is no compile/runtime split here. The binary is only an entry point;
 * this module is the worker. It owns the message port, module loading and
 * lifecycle in pure JS, so the same behavior runs in the freestanding image,
 * under the bootstrap and inside tests. No external thread API is consulted and
 * no capability is probed: importing this file *is* installing the worker.
 *
 * The worker URL is resolved through `platform/url.ms`; no ambient module is
 * named here. A script can import this module directly for syntax checks, so
 * registering a handler before a worker is active must queue it, not throw.
 */

import { invokeFunction } from './function.js';
import { EventEmitter } from './pipe.js';
import { fileURLToPath } from '../platform/url.js';

/** @param {string|URL} filename */
function workerPath(filename) {
  if (typeof filename === 'string' && !filename.startsWith('file:') && !filename.startsWith('./')) {
    return filename;
  }
  try {
    return fileURLToPath(filename);
  } catch {
    return String(filename);
  }
}

/** @type {any} */
let activePort = null;

/**
 * Handlers registered before a loopback worker exists. A worker script can be
 * imported directly (for syntax checking), so registering must not throw.
 * @type {{event: string, fn: Function, once: boolean}[]}
 */
const pendingHandlers = [];

/** @param {any} port */
function activate(port) {
  activePort = port;
  while (pendingHandlers.length) {
    const { event, fn, once } = pendingHandlers.shift();
    if (once) port.once(event, fn);
    else port.on(event, fn);
  }
}

/** @param {string} event @param {Function} fn @param {boolean} once */
function register(event, fn, once) {
  if (activePort) {
    if (once) activePort.once(event, fn);
    else activePort.on(event, fn);
  } else {
    pendingHandlers.push({ event, fn, once });
  }
}

/**
 * The port a worker module listens on. It is always the owned port: inside a
 * worker it forwards to the activating loopback worker, and before one exists
 * it queues handlers for the module that is about to start.
 */
export const parentPort = {
  /** @param {string} event @param {Function} fn */
  on(event, fn) {
    register(event, fn, false);
    return this;
  },
  /** @param {string} event @param {Function} fn */
  once(event, fn) {
    register(event, fn, true);
    return this;
  },
  /** @param {string} [_event] @param {Function} [fn] */
  off(event, fn) {
    if (!activePort) return this;
    activePort.off(event, fn);
    return this;
  },
  /** @param {any} value */
  postMessage(value) {
    if (!activePort) return;
    activePort.postMessage(value);
  },
};

/** In-thread worker with the owned message surface. */
class LoopbackWorker {
  /** @param {string|URL} filename @param {Worker} parent */
  constructor(filename, parent) {
    this.parent = parent;
    this._handlers = [];
    this._closed = false;
    this.port = {
      /** @param {string} event @param {Function} fn */
      on: (event, fn) => {
        if (event === 'message') this._handlers.push(fn);
        return this.port;
      },
      /** @param {string} event @param {Function} fn */
      once: (event, fn) => {
        if (event !== 'message') return this.port;
        const wrapper = (value) => {
          this.port.off('message', wrapper);
          invokeFunction(fn, [value]);
        };
        this._handlers.push(wrapper);
        return this.port;
      },
      /** @param {string} [_event] @param {Function} [fn] */
      off: (_event, fn) => {
        const index = this._handlers.indexOf(fn);
        if (index >= 0) this._handlers.splice(index, 1);
        return this.port;
      },
      /** @param {any} value */
      postMessage: (value) => {
        // A message produced by the worker reaches the parent asynchronously,
        // matching a real message port without introducing a timer.
        Promise.resolve().then(() => {
          if (!this._closed) this.parent.emit('message', value);
        });
      },
    };
    this._start(filename);
  }

  /** @param {string|URL} filename */
  async _start(filename) {
    activate(this.port);
    this.parent.emit('online');
    try {
      await import(workerPath(filename));
    } catch (error) {
      this.parent.emit('error', error);
    }
  }

  /** @param {any} value */
  postMessage(value) {
    Promise.resolve().then(() => {
      if (this._closed) return;
      for (const fn of [...this._handlers]) invokeFunction(fn, [value]);
    });
  }

  terminate() {
    this._closed = true;
    if (activePort === this.port) activePort = null;
    this.parent.emit('exit', 0);
  }
}

/** The owned worker: a message port plus an owned module load. */
export class Worker extends EventEmitter {
  /** @param {string|URL} filename @param {any} [options] */
  constructor(filename, options = {}) {
    super();
    this.options = options;
    this._impl = new LoopbackWorker(filename, this);
  }

  /** @param {any} value */
  postMessage(value) {
    this._impl.postMessage(value);
  }

  /** @returns {Promise<number>} */
  async terminate() {
    try {
      const result = this._impl.terminate();
      return result && typeof result.then === 'function' ? await result : 0;
    } catch {
      return 0;
    }
  }
}

/**
 * Bookkeeping hint for the owned worker pool. The owned worker is pure JS, so
 * the real limit is memory, not an external thread API; 16 is a deliberate cap for
 * callers that want a finite number to schedule against.
 */
const OWNED_WORKER_SLOTS = 16;

/** @returns {number} the owned worker slots advertised to callers */
export function threadsAvailable() {
  return OWNED_WORKER_SLOTS;
}
