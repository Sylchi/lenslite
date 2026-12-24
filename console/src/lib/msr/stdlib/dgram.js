/**
 * Owned UDP sockets with a Node-compatible `dgram` surface.
 *
 * The wire codec lives in `./udp.js`; this module owns the socket lifecycle.
 * When the machine provides a datagram capability, bind/send/receive go through
 * it. Otherwise the same API runs on an in-process datagram bus with identical
 * ordering, which is what a browser or a replay uses.
 *
 * Node's event style is preserved: `message`, `listening`, `close` and `error`.
 * A native socket needs `pump()` (or `start()`) to drain received datagrams;
 * the in-process bus delivers on the next microtask.
 */

import { EventEmitter } from '../runtime/pipe.js';
import { requireCapability } from '../platform/capabilities.js';
import { toBytes, utf8Encode } from './bytes.js';

/** @type {Map<string, DatagramSocket[]>|null} */
let bus = null;
let ephemeral = 40000;

/** @returns {any|null} */
function machineNet() {
  try {
    const net = requireCapability('net');
    return net && typeof net.udpBind === 'function' ? net : null;
  } catch {
    return null;
  }
}

/** @param {string} family @param {number} port */
function busKey(family, port) {
  return `${family}:${Number(port)}`;
}

/** @returns {Map<string, DatagramSocket[]>} */
function memoryBus() {
  return bus || (bus = new Map());
}

/** @param {() => void} fn */
function later(fn) {
  if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else Promise.resolve().then(fn);
}

export class DatagramSocket extends EventEmitter {
  /**
   * @param {{type?: 'udp4'|'udp6', reuseAddr?: boolean}} [options]
   * @param {(message: Uint8Array, rinfo: {address: string, family: string, port: number, size: number}) => void} [listener]
   */
  constructor(options = {}, listener) {
    super();
    const type = options.type === 'udp6' ? 'udp6' : 'udp4';
    this.type = type;
    this.family = type === 'udp6' ? 'IPv6' : 'IPv4';
    this._net = machineNet();
    this._fd = -1;
    this._bound = false;
    this._closed = false;
    this._address = type === 'udp6' ? '::' : '0.0.0.0';
    this._port = 0;
    this._timer = null;
    if (typeof listener === 'function') this.on('message', listener);
  }

  /**
   * Bind to a local port. `bind(callback)` and `bind(port, callback)` are
   * accepted as well as `bind(port, address, callback)`.
   * @param {number|string|Function} [port]
   * @param {string|Function} [address]
   * @param {Function} [callback]
   * @returns {this}
   */
  bind(port, address, callback) {
    if (this._bound) throw new Error('dgram: socket is already bound');
    let host = this._address;
    let localPort = 0;
    if (typeof port === 'function') {
      callback = port;
    } else if (typeof port === 'string') {
      host = port;
    } else if (port != null) {
      localPort = Number(port);
      if (typeof address === 'function') callback = address;
      else if (typeof address === 'string') host = address;
    }
    if (typeof address === 'function') callback = address;
    if (localPort < 0 || localPort > 65535) throw new RangeError('dgram: invalid port');

    if (this._net) {
      const fd = this._net.udpBind(host, localPort);
      if (fd < 0) throw new Error(`dgram: cannot bind ${host}:${localPort}`);
      this._fd = fd;
      const local = this._net.udpLocal(fd);
      if (local) {
        this._address = local.host;
        this._port = local.port;
      } else {
        this._port = localPort;
      }
    } else {
      if (localPort === 0) localPort = ephemeral++;
      this._port = localPort;
      const key = busKey(this.family, this._port);
      const list = memoryBus().get(key) || [];
      list.push(this);
      memoryBus().set(key, list);
    }
    this._bound = true;
    this.emit('listening');
    if (typeof callback === 'function') later(() => callback());
    return this;
  }

  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string|number[]} message
   * @param {number} [offset]
   * @param {number} [length]
   * @param {number|string} [port]
   * @param {string|Function} [address]
   * @param {Function} [callback]
   * @returns {number}
   */
  send(message, offset, length, port, address, callback) {
    if (this._closed) throw new Error('dgram: socket is closed');
    if (!this._bound) this.bind(0);
    let bytes = typeof message === 'string' ? utf8Encode(message) : toBytes(message);
    let targetPort = 0;
    let targetHost = this.family === 'IPv6' ? '::1' : '127.0.0.1';
    let done = null;

    if (typeof offset === 'number' && typeof length === 'number' &&
        (typeof port === 'number' || typeof port === 'string')) {
      bytes = bytes.subarray(Number(offset), Number(offset) + Number(length));
      targetPort = Number(port);
      if (typeof address === 'string') targetHost = address;
      else if (typeof address === 'function') done = address;
    } else {
      targetPort = Number(offset);
      if (typeof length === 'string') targetHost = length;
      else if (typeof length === 'function') done = length;
      if (typeof port === 'function') done = port;
      else if (typeof port === 'string') targetHost = port;
    }
    if (typeof callback === 'function') done = callback;
    if (!Number.isFinite(targetPort) || targetPort < 0 || targetPort > 65535) {
      const error = new RangeError('dgram: invalid destination port');
      if (done) later(() => done(error));
      throw error;
    }

    if (this._net) {
      const sent = this._net.udpSend(this._fd, targetHost, targetPort, bytes);
      if (sent < 0) {
        const error = new Error(`dgram: cannot send to ${targetHost}:${targetPort}`);
        if (done) later(() => done(error));
        this.emit('error', error);
        return 0;
      }
      if (done) later(() => done(null, sent));
      return sent;
    }

    const key = busKey(this.family, targetPort);
    const peers = memoryBus().get(key) || [];
    const packet = Uint8Array.from(bytes);
    later(() => {
      const rinfo = {
        address: targetHost,
        family: this.family,
        port: this._port,
        size: packet.length,
      };
      for (const peer of peers) {
        if (!peer._closed) peer.emit('message', Uint8Array.from(packet), { ...rinfo });
      }
    });
    if (done) later(() => done(null, packet.length));
    return packet.length;
  }

  /** Drain every datagram currently queued on a native socket. */
  pump() {
    if (!this._net || this._fd < 0 || this._closed) return 0;
    let count = 0;
    for (;;) {
      const packet = this._net.udpRecv(this._fd, 65536, 0);
      if (!packet) break;
      count++;
      this.emit('message', packet.data, {
        address: packet.host,
        family: this.family,
        port: packet.port,
        size: packet.data.length,
      });
    }
    return count;
  }

  /** Start a best-effort receive timer when the runtime provides one. */
  start(interval = 1) {
    if (this._timer || typeof setInterval !== 'function') return this;
    this._timer = setInterval(() => this.pump(), interval);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    return this;
  }

  stop() {
    if (this._timer && typeof clearInterval === 'function') clearInterval(this._timer);
    this._timer = null;
    return this;
  }

  address() {
    if (!this._bound || this._closed) throw new Error('dgram: socket is not bound');
    return { address: this._address, family: this.family, port: this._port };
  }

  setBroadcast() { return this; }
  setTTL() { return this; }
  setMulticastTTL() { return this; }
  setMulticastLoopback() { return this; }
  addMembership() { return this; }
  dropMembership() { return this; }
  ref() { return this; }
  unref() { return this; }

  /** @param {Function} [callback] */
  close(callback) {
    if (this._closed) {
      if (callback) later(callback);
      return this;
    }
    this._closed = true;
    this.stop();
    if (this._net && this._fd >= 0) {
      try { this._net.close(this._fd); } catch { /* already gone */ }
      this._fd = -1;
    } else if (this._port) {
      const key = busKey(this.family, this._port);
      const list = memoryBus().get(key);
      if (list) {
        const next = list.filter((item) => item !== this);
        if (next.length) memoryBus().set(key, next);
        else memoryBus().delete(key);
      }
    }
    this.emit('close');
    if (typeof callback === 'function') later(callback);
    return this;
  }
}

/**
 * @param {{type?: 'udp4'|'udp6', reuseAddr?: boolean}} [options]
 * @param {Function} [listener]
 * @returns {DatagramSocket}
 */
export function createSocket(options = {}, listener) {
  return new DatagramSocket(options, listener);
}

/** Test hook: drop every in-process binding. */
export function resetLoopback() {
  bus = null;
  ephemeral = 40000;
}
