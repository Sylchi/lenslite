/**
 * Owned stream and pipe primitives.
 *
 * This is a small, synchronous stream model: producers push chunks, consumers
 * register `data`/`end` listeners, and `pipe()` forwards one to the other. It
 * deliberately has no timers, no thread pool and no external `stream` module: a
 * step is driven by the caller, so a build never becomes nondeterministic
 * because an event loop scheduled work behind its back.
 *
 * The surface is the subset the compiler and the HTTP layer use:
 * `Readable`, `Writable`, `Duplex`, `Transform`, `PassThrough`, `pipeline`
 * and `finished`. Backpressure is reported through `write()`'s boolean, which
 * makes a producer that ignores it still correct — only flow-controlled.
 */

import { invokeFunction } from './function.js';

/** Minimal event emitter. */
export class EventEmitter {
  constructor() {
    /** @type {Map<string, Function[]>} */
    this._events = new Map();
  }

  /** @param {string} name @param {Function} fn */
  on(name, fn) {
    const list = this._events.get(name);
    if (list) list.push(fn);
    else this._events.set(name, [fn]);
    return this;
  }

  /** @param {string} name @param {Function} fn */
  once(name, fn) {
    const wrapper = (...args) => {
      this.off(name, wrapper);
      fn(...args);
    };
    return this.on(name, wrapper);
  }

  /** @param {string} name @param {Function} fn */
  off(name, fn) {
    const list = this._events.get(name);
    if (!list) return this;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
    if (!list.length) this._events.delete(name);
    return this;
  }

  /** @param {string} name @param {Function} fn */
  removeListener(name, fn) {
    return this.off(name, fn);
  }

  /** @param {string} name */
  removeAllListeners(name) {
    if (name === undefined) this._events.clear();
    else this._events.delete(name);
    return this;
  }

  /** @param {string} name @param {Function} [fn] */
  listeners(name) {
    return [...(this._events.get(name) || [])];
  }

  /** @param {string} name @param {...any} args */
  emit(name, ...args) {
    const list = this._events.get(name);
    if (!list || !list.length) return false;
    for (const fn of [...list]) invokeFunction(fn, args);
    return true;
  }
}

/** A readable chunk source. */
export class Readable extends EventEmitter {
  /** @param {{read?: (size: number) => any}} [options] */
  constructor(options = {}) {
    super();
    // Store the option under a private name: assigning `this._read` would
    // shadow a subclass prototype method, which is exactly how Node stream
    // subclasses provide their source.
    this._readImpl = options.read || null;
    this._queue = [];
    this._ended = false;
    this._destroyed = false;
    this._pipes = [];
  }

  /**
   * Create a readable from an iterable, array, string or promise.
   * @param {Iterable<any>|AsyncIterable<any>|any} source
   * @returns {Readable}
   */
  static from(source) {
    const stream = new Readable();
    if (source == null) {
      stream.push(null);
      return stream;
    }
    if (typeof source === 'string' || source instanceof Uint8Array || Array.isArray(source)) {
      for (const chunk of source) stream.push(chunk);
      stream.push(null);
      return stream;
    }
    if (typeof source[Symbol.asyncIterator] === 'function') {
      (async () => {
        try {
          for await (const chunk of source) stream.push(chunk);
          stream.push(null);
        } catch (err) {
          stream.destroy(err);
        }
      })();
      return stream;
    }
    if (typeof source[Symbol.iterator] === 'function') {
      for (const chunk of source) stream.push(chunk);
      stream.push(null);
      return stream;
    }
    // A web ReadableStream.
    if (typeof source.getReader === 'function') {
      const reader = source.getReader();
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            stream.push(value);
          }
          stream.push(null);
        } catch (err) {
          stream.destroy(err);
        }
      })();
      return stream;
    }
    stream.push(source);
    stream.push(null);
    return stream;
  }

  /** @param {any} chunk `null` ends the stream. */
  push(chunk) {
    if (chunk === null) {
      this._ended = true;
      for (const target of this._pipes) target.end();
      this.emit('end');
      return false;
    }
    if (this._destroyed) return false;
    this._queue.push(chunk);
    this.emit('data', chunk);
    for (const target of this._pipes) target.write(chunk);
    return true;
  }

  /** @param {number} [size] */
  read(size) {
    if (this._queue.length) return this._queue.shift();
    if (this._readImpl) return this._readImpl(size);
    // Node-style subclass hook.
    if (typeof this._read === 'function') return this._read(size);
    return null;
  }

  /** @param {Writable} target @param {{end?: boolean}} [options] */
  pipe(target, options = {}) {
    this._pipes.push(target);
    for (const chunk of this._queue.splice(0)) target.write(chunk);
    if (this._ended && options.end !== false) target.end();
    return target;
  }

  /** @param {any} [error] */
  destroy(error) {
    this._destroyed = true;
    if (error) this.emit('error', error);
    else this.emit('close');
    return this;
  }

  /** @returns {AsyncIterable<any>} */
  async *[Symbol.asyncIterator]() {
    while (this._queue.length) yield this._queue.shift();
    if (this._ended) return;
    const chunks = [];
    const done = new Promise((resolve) => {
      this.once('end', resolve);
      this.on('data', (chunk) => chunks.push(chunk));
    });
    await done;
    while (chunks.length) yield chunks.shift();
  }
}

/** A writable chunk sink. */
export class Writable extends EventEmitter {
  /** @param {{write?: (chunk: any, encoding?: string) => void}} [options] */
  constructor(options = {}) {
    super();
    // Same reason as `_readImpl`: never shadow a subclass `_write`.
    this._writeImpl = options.write || null;
    this._ended = false;
  }

  /**
   * Deliver one chunk. A Node-style subclass `_write(chunk, encoding,
   * callback)` wins over the option callback; `callback` is optional and may
   * be ignored by a synchronous implementation.
   *
   * `write(chunk, callback)` is the Node signature callers use to await a
   * flush, so a function in the encoding position is a callback, not an
   * encoding.
   * @param {any} chunk @param {string|Function} [encoding] @param {Function} [callback]
   * @returns {boolean}
   */
  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (this._ended) throw new Error('write after end');
    if (this._writeImpl) this._writeImpl(chunk, encoding);
    else if (typeof this._write === 'function') {
      this._write(chunk, encoding, () => {});
    }
    this.emit('data', chunk);
    // The owned sink is synchronous: the chunk is delivered by the time
    // `write` returns, so the flush callback runs now.
    if (callback) callback(null);
    return true;
  }

  /** @param {any} [chunk] @param {string|Function} [encoding] @param {Function} [callback] */
  end(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (chunk !== undefined && typeof chunk !== 'function') this.write(chunk, encoding);
    if (this._ended) return this;
    this._ended = true;
    if (typeof this._final === 'function') this._final(() => {});
    this.emit('finish');
    this.emit('close');
    if (callback) callback(null);
    return this;
  }

  /** @param {any} [error] */
  destroy(error) {
    if (error) this.emit('error', error);
    else this.emit('close');
    return this;
  }
}

/** A stream that is readable and writable. */
export class Duplex extends Readable {
  /** @param {{read?: Function, write?: Function}} [options] */
  constructor(options = {}) {
    super(options);
    this._writeImpl = options.write || null;
    this._writableEnded = false;
  }

  /** @param {any} chunk @param {string|Function} [encoding] @param {Function} [callback] */
  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (this._writeImpl) this._writeImpl(chunk, encoding);
    else if (typeof this._write === 'function') this._write(chunk, encoding, () => {});
    else this.push(chunk);
    if (callback) callback(null);
    return true;
  }

  /** @param {any} [chunk] @param {string|Function} [encoding] @param {Function} [callback] */
  end(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (chunk !== undefined && typeof chunk !== 'function') this.write(chunk, encoding);
    this._writableEnded = true;
    if (typeof this._final === 'function') this._final(() => {});
    this.push(null);
    this.emit('finish');
    if (callback) callback(null);
    return this;
  }
}

/** A duplex whose output is produced from its input. */
export class Transform extends Duplex {
  /** @param {{transform?: (chunk: any, encoding?: string) => any}} [options] */
  constructor(options = {}) {
    super({
      write: (chunk, encoding) => {
        const out = this._transform(chunk, encoding);
        if (out !== undefined && out !== null) this.push(out);
      },
    });
    this._transformImpl = options.transform || null;
  }

  /** @param {any} chunk @param {string} [encoding] */
  _transform(chunk, encoding) {
    if (this._transformImpl) return this._transformImpl(chunk, encoding);
    return chunk;
  }
}

/** A transform that forwards its input unchanged. */
export class PassThrough extends Transform {}

/**
 * Connect streams left to right.
 * @param {...any} streams
 */
export function pipeline(...streams) {
  for (let i = 0; i + 1 < streams.length; i++) streams[i].pipe(streams[i + 1]);
  return streams[streams.length - 1];
}

/**
 * Resolve when `stream` finishes, or reject on `error`.
 * @param {any} stream
 * @returns {Promise<void>}
 */
export function finished(stream) {
  return new Promise((resolve, reject) => {
    if (stream._ended || stream._writableEnded) {
      resolve();
      return;
    }
    stream.once('finish', () => resolve());
    stream.once('end', () => resolve());
    stream.once('error', reject);
  });
}
