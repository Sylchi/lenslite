/**
 * Portable duplex sockets and a TCP socket adapter.
 *
 * The standard library does not open external sockets. `Socket` is the common
 * byte-stream contract: a transport supplies `write(bytes)` plus optional
 * `end()`/`close()`, and received bytes are handed to `feed()`. `TcpSocket`
 * binds that contract to a `TcpConnection` from `tcp.js`, and `TcpServer`
 * wraps `NetStack.listenTcp`.
 *
 * Events use the familiar readable/writable names: `connect`, `data`, `end`,
 * `finish`, `close` and `error`. Payloads are `Uint8Array`, not `Buffer`.
 */

import { toBytes, utf8Encode } from './bytes.js';

/** Small event emitter used by sockets and WebSocket connections. */
export class EventEmitter {
  constructor() {
    this._events = new Map();
  }

  /** @param {string} name @param {function} listener */
  on(name, listener) {
    if (typeof listener !== 'function') throw new TypeError('Listener must be a function');
    const list = this._events.get(name);
    if (list) list.push(listener);
    else this._events.set(name, [listener]);
    return this;
  }

  /** @param {string} name @param {function} listener */
  addListener(name, listener) {
    return this.on(name, listener);
  }

  /** @param {string} name @param {function} listener */
  once(name, listener) {
    const wrapper = (...args) => {
      this.off(name, wrapper);
      listener(...args);
    };
    wrapper.listener = listener;
    return this.on(name, wrapper);
  }

  /** @param {string} name @param {function} [listener] */
  off(name, listener) {
    const list = this._events.get(name);
    if (!list) return this;
    if (!listener) {
      this._events.delete(name);
      return this;
    }
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this._events.delete(name);
    return this;
  }

  /** @param {string} name @param {function} [listener] */
  removeListener(name, listener) {
    return this.off(name, listener);
  }

  /** @param {string} [name] */
  removeAllListeners(name) {
    if (name == null) this._events.clear();
    else this._events.delete(name);
    return this;
  }

  /** @param {string} name @returns {number} */
  listenerCount(name) {
    const list = this._events.get(name);
    return list ? list.length : 0;
  }

  /** @param {string} name @param {...any} args @returns {boolean} */
  emit(name, ...args) {
    const list = this._events.get(name);
    if (!list || list.length === 0) return false;
    for (const listener of list.slice()) listener(...args);
    return true;
  }
}

/** @param {any} value @param {string} [encoding] @returns {Uint8Array} */
function streamBytes(value, encoding) {
  if (value == null) return new Uint8Array(0);
  if (typeof value === 'string') {
    return encoding === 'latin1' || encoding === 'binary'
      ? Uint8Array.from({ length: value.length }, (_, i) => value.charCodeAt(i) & 0xff)
      : utf8Encode(value);
  }
  if (typeof value === 'number') return utf8Encode(String(value));
  return toBytes(value);
}

/**
 * A transport-backed duplex byte stream.
 *
 * `options.write(bytes)` is required. `options.end()` and `options.close()` are
 * optional. `feed(bytes)` delivers remote bytes; `feedEnd()` marks EOF.
 */
export class Socket extends EventEmitter {
  /** @param {{write:function, end?:function, close?:function,
   *   remoteAddress?:string, remotePort?:number, localAddress?:string,
   *   localPort?:number, encrypted?:boolean}} options */
  constructor(options = {}) {
    super();
    if (typeof options.write !== 'function') {
      throw new TypeError('Socket requires a write(bytes) callback');
    }
    this._writeCallback = options.write;
    this._endCallback = typeof options.end === 'function' ? options.end : null;
    this._closeCallback = typeof options.close === 'function' ? options.close : null;
    this._readQueue = [];
    this._paused = false;
    this._readEnded = false;
    this._writeEnded = false;
    this._endEmitted = false;
    this._closed = false;
    this._destroyed = false;
    this._error = null;
    this.remoteAddress = options.remoteAddress || '';
    this.remotePort = options.remotePort == null ? 0 : Number(options.remotePort);
    this.localAddress = options.localAddress || '';
    this.localPort = options.localPort == null ? 0 : Number(options.localPort);
    this.encrypted = options.encrypted === true;
  }

  get destroyed() {
    return this._closed;
  }

  get readableEnded() {
    return this._readEnded;
  }

  get writableEnded() {
    return this._writeEnded;
  }

  get writable() {
    return !this._closed && !this._writeEnded;
  }

  get readable() {
    return !this._closed && !this._readEnded;
  }

  /** @param {string} name @param {function} listener */
  on(name, listener) {
    super.on(name, listener);
    if (name === 'data' || name === 'end') this._flushRead();
    return this;
  }

  /** @param {any} chunk @param {string} [encoding] @returns {boolean} */
  write(chunk, encoding) {
    if (this._closed || this._writeEnded) {
      const error = new Error('write after end');
      this._error = error;
      this.emit('error', error);
      return false;
    }
    this._writeCallback(streamBytes(chunk, encoding));
    return true;
  }

  /** @param {any} [chunk] @param {string} [encoding] */
  end(chunk, encoding) {
    if (this._writeEnded) return this;
    if (chunk != null) this.write(chunk, encoding);
    this._writeEnded = true;
    this.emit('finish');
    if (this._endCallback) this._endCallback();
    else this.destroy();
    return this;
  }

  /** Compatibility alias for `destroy()`. */
  close(error) {
    return this.destroy(error);
  }

  /** @param {Error} [error] */
  destroy(error) {
    if (this._closed) return this;
    this._closed = true;
    this._destroyed = true;
    this._readQueue = [];
    if (error) {
      this._error = error;
      this.emit('error', error);
    }
    if (this._closeCallback) {
      try {
        this._closeCallback();
      } catch (failure) {
        this._error = failure;
        this.emit('error', failure);
      }
    }
    this.emit('close', Boolean(error));
    return this;
  }

  /**
   * Deliver remote bytes. If nobody is reading (or the socket is paused), the
   * data is buffered until a `data` listener resumes it.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} chunk
   */
  feed(chunk) {
    if (this._closed || this._readEnded) return this;
    const bytes = toBytes(chunk);
    if (bytes.length > 0) this._readQueue.push(bytes);
    this._flushRead();
    return this;
  }

  /** Mark the readable side as ended. */
  feedEnd() {
    if (this._readEnded || this._closed) return this;
    this._readEnded = true;
    this._flushRead();
    return this;
  }

  /** Mark the writable side as ended without closing the transport. */
  finish() {
    if (this._writeEnded) return this;
    this._writeEnded = true;
    this.emit('finish');
    return this;
  }

  pause() {
    this._paused = true;
    return this;
  }

  resume() {
    this._paused = false;
    this._flushRead();
    return this;
  }

  isPaused() {
    return this._paused;
  }

  /** Compatibility no-ops for socket tuning. */
  setNoDelay(value = true) {
    this.noDelay = value !== false;
    return this;
  }

  setKeepAlive(value = true, delay = 0) {
    this.keepAlive = value !== false;
    this.keepAliveDelay = delay;
    return this;
  }

  setTimeout() {
    return this;
  }

  _flushRead() {
    if (this._paused || this._closed) return;
    if (this.listenerCount('data') === 0 && this._readQueue.length > 0) return;
    while (this._readQueue.length > 0) {
      const chunk = this._readQueue.shift();
      this.emit('data', chunk);
      if (this._paused || this._closed) return;
    }
    if (this._readEnded && !this._endEmitted) {
      if (this.listenerCount('end') === 0) return;
      this._endEmitted = true;
      this.emit('end');
    }
  }
}

function addressText(address) {
  if (!address) return '';
  if (address instanceof Uint8Array && address.length === 4) {
    return `${address[0]}.${address[1]}.${address[2]}.${address[3]}`;
  }
  return String(address);
}

/** @param {object} connection @returns {boolean} */
function established(connection) {
  return connection.state === 'ESTABLISHED' || connection.state === 'CLOSE_WAIT';
}

/** A `Socket` over a userspace `TcpConnection`. */
export class TcpSocket extends Socket {
  /**
   * @param {object} connection
   * @param {{writeChunkSize?:number}} [options]
   */
  constructor(connection, options = {}) {
    const state = { connected: established(connection), pending: [], endAfterConnect: false };
    super({
      write(bytes) {
        if (state.connected) connection.sendData(bytes);
        else state.pending.push(bytes);
      },
      end() {
        if (state.connected) connection.close(connection._lastNow || 0);
        else state.endAfterConnect = true;
      },
      close() {
        // A normal close must drain queued bytes and then send FIN. `_closeNow`
        // drops the outbound queue, which truncates large HTTP responses.
        if (typeof connection.close === 'function') {
          connection.close(connection._lastNow || 0);
        } else if (typeof connection._closeNow === 'function') {
          connection._closeNow();
        }
      },
      remoteAddress: addressText(connection.remoteAddress),
      remotePort: connection.remotePort,
      localAddress: addressText(connection.localAddress),
      localPort: connection.localPort,
    });
    this.connection = connection;
    this.writeChunkSize = options.writeChunkSize || connection.mss || 1460;
    const previousConnect = connection.onConnect;
    const previousData = connection.onData;
    const previousEnd = connection.onEnd;
    const previousClose = connection.onClose;
    const previousError = connection.onError;
    connection.onConnect = (conn) => {
      state.connected = true;
      while (state.pending.length > 0) conn.sendData(state.pending.shift());
      if (state.endAfterConnect) conn.close(conn._lastNow || 0);
      if (typeof previousConnect === 'function') previousConnect(conn);
      this.emit('connect');
    };
    connection.onData = (conn, bytes) => {
      if (typeof previousData === 'function') previousData(conn, bytes);
      this.feed(bytes);
      // The TCP endpoint owns its receive window. Draining it here reopens the
      // advertised window; `Socket.feed` keeps the bytes for its own reader.
      if (typeof conn.read === 'function') conn.read();
    };
    connection.onEnd = (conn) => {
      if (typeof previousEnd === 'function') previousEnd(conn);
      this.feedEnd();
    };
    connection.onClose = (conn) => {
      if (typeof previousClose === 'function') previousClose(conn);
      this.destroy();
    };
    connection.onError = (error) => {
      if (typeof previousError === 'function') previousError(error);
      this.destroy(error);
    };
    if (state.connected) {
      Promise.resolve().then(() => {
        if (!this.destroyed) this.emit('connect');
      });
    }
  }

  /** @param {Error} [error] */
  destroy(error) {
    if (error && typeof this.connection._closeNow === 'function') {
      this.connection._closeNow();
    }
    return super.destroy(error);
  }

  /** @param {any} chunk @param {string} [encoding] */
  write(chunk, encoding) {
    return super.write(chunk, encoding);
  }
}

/** A listening TCP server over a `NetStack`. */
export class TcpServer extends EventEmitter {
  /** @param {object} stack @param {object} [options] */
  constructor(stack, options = {}) {
    super();
    if (!stack || typeof stack.listenTcp !== 'function') {
      throw new TypeError('TcpServer requires a NetStack');
    }
    this.stack = stack;
    this.options = options;
    this.listener = null;
  }

  /**
   * @param {number} port
   * @param {function} [onConnection]
   * @returns {TcpServer}
   */
  listen(port, onConnection) {
    if (onConnection) this.on('connection', onConnection);
    if (this.listener) throw new Error('TcpServer is already listening');
    this.listener = this.stack.listenTcp(port, {
      options: this.options.connection || {},
      onConnection: (connection) => {
        const socket = new TcpSocket(connection, this.options);
        this.emit('connection', socket);
      },
    });
    this.port = this.listener.port;
    return this;
  }

  address() {
    return this.listener ? { port: this.listener.port, family: 'inet', address: '0.0.0.0' } : null;
  }

  close(callback) {
    if (this.listener) {
      this.listener.close();
      this.listener = null;
    }
    if (typeof callback === 'function') callback();
    this.emit('close');
    return this;
  }
}

/** @param {object} stack @param {object} [options] @returns {TcpServer} */
export function createTcpServer(stack, options) {
  return new TcpServer(stack, options);
}

/**
 * Open an active TCP connection and wrap it as a socket.
 * @param {object} stack
 * @param {object} options
 * @returns {TcpSocket}
 */
export function connectTcp(stack, options) {
  return new TcpSocket(stack.connectTcp(options), options);
}
