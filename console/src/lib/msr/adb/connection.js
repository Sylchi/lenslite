/**
 * ADB transport and stream multiplexing.
 *
 * `AdbConnection` owns one already-connected duplex stream (a TCP socket in
 * `tcp.ms`, or an in-memory pair in tests).  It performs the CNXN/AUTH
 * handshake, then routes OKAY/WRTE/CLSE packets to `AdbStream` objects by
 * local id.  A stream is an ADB service such as `shell,v2,raw:...`, `sync:` or
 * `exec:...`.
 *
 * This mirrors the client side of the protocol without an adb server: there is
 * no smart socket, no daemon and no subprocess.
 */

import {
  AdbError, AdbPacketReader, ADB_AUTH, ADB_COMMAND, ADB_DEFAULT_FEATURES,
  ADB_MAX_PAYLOAD, ADB_VERSION, adbHostBanner, encodeAdbPacket, parseAdbBanner,
} from './protocol.js';
import { adbPublicKeyPayload, signAdbToken } from './auth.js';
import { toBytes, utf8Decode, utf8Encode } from '../stdlib/bytes.js';

/**
 * Race a promise against a timer without keeping the event loop alive.
 * @template T
 * @param {Promise<T>} promise
 * @param {number|undefined} ms
 * @param {string} message
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, message) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const timerPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new AdbError(message, { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([promise, timerPromise]).finally(() => clearTimeout(timer));
}

/** @typedef {(chunk: Uint8Array) => void} DataListener */

/** One ADB service connection. */
export class AdbStream {
  /**
   * @param {AdbConnection} connection
   * @param {number} localId
   * @param {string} service
   */
  constructor(connection, localId, service) {
    this.connection = connection;
    this.localId = localId;
    this.service = service;
    /** @type {number} */
    this.remoteId = 0;
    /** @type {Uint8Array[]} */
    this.chunks = [];
    /** @type {{resolve: Function, reject: Function, timer?: any}[]} */
    this.waiters = [];
    this.ready = false;
    this.closed = false;
    /** @type {Error|null} */
    this.error = null;
    /** @type {{resolve: Function, reject: Function} | null} */
    this.readyWaiter = null;
    /** @type {Promise<void>|null} */
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyWaiter = { resolve, reject };
    });
    // Avoid an unhandled rejection when a service is closed before opening and
    // the caller never observed readiness.
    this.readyPromise.catch(() => {});
  }

  /** @param {number} remoteId */
  _onOkay(remoteId) {
    if (!this.ready) {
      this.remoteId = remoteId >>> 0;
      this.ready = true;
      this.readyWaiter?.resolve();
      this.readyWaiter = null;
    } else if (this.remoteId === 0) {
      this.remoteId = remoteId >>> 0;
    }
  }

  /** @param {Uint8Array} payload */
  _onData(payload) {
    if (this.closed) return;
    if (payload.length === 0) return;
    this.chunks.push(toBytes(payload));
    this._wake();
  }

  /** @param {number} [remoteId] */
  _onClose(remoteId) {
    if (this.closed) return;
    this.closed = true;
    if (!this.ready) {
      this.error = new AdbError(`ADB service "${this.service}" closed before opening`,
        { code: 'EOPEN' });
      this.readyWaiter?.reject(this.error);
      this.readyWaiter = null;
    }
    this._wake();
  }

  /** @param {Error} error */
  _onError(error) {
    if (this.closed) return;
    this.error = error;
    this.closed = true;
    if (!this.ready) {
      this.readyWaiter?.reject(error);
      this.readyWaiter = null;
    }
    this._wake();
  }

  _wake() {
    if (this.waiters.length === 0) return;
    const remaining = [];
    for (const waiter of this.waiters) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      if (this.chunks.length > 0) {
        waiter.resolve(this._shiftChunk(waiter.max));
      } else if (this.closed) {
        if (this.error) waiter.reject(this.error);
        else waiter.resolve(null);
      } else {
        remaining.push(waiter);
      }
    }
    this.waiters = remaining;
  }

  /** @param {number} max @returns {Uint8Array} */
  _shiftChunk(max = Number.POSITIVE_INFINITY) {
    const chunk = this.chunks[0];
    if (max >= chunk.length) {
      this.chunks.shift();
      return chunk;
    }
    this.chunks[0] = chunk.subarray(max);
    return chunk.subarray(0, max);
  }

  /**
   * Wait until the device has acknowledged the service.
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   */
  waitReady(timeoutMs) {
    return withTimeout(this.readyPromise, timeoutMs,
      `timed out opening ADB service "${this.service}"`);
  }

  /**
   * Read the next chunk, or `null` when the service closes.
   * @param {{max?: number, timeout?: number}} [options]
   * @returns {Promise<Uint8Array|null>}
   */
  async read(options = {}) {
    const max = options.max ?? Number.POSITIVE_INFINITY;
    if (this.chunks.length > 0) return this._shiftChunk(max);
    if (this.closed) {
      if (this.error) throw this.error;
      return null;
    }
    return new Promise((resolve, reject) => {
      /** @type {{resolve: Function, reject: Function, max: number, timer?: any}} */
      const waiter = { resolve, reject, max };
      if (options.timeout && options.timeout > 0) {
        waiter.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
          reject(new AdbError(`timed out reading from ADB service "${this.service}"`,
            { code: 'ETIMEDOUT' }));
        }, options.timeout);
      }
      this.waiters.push(waiter);
    });
  }

  /**
   * Read exactly `length` bytes.  Throws if the service closes early.
   * @param {number} length
   * @param {number} [timeoutMs]
   * @returns {Promise<Uint8Array>}
   */
  async readExactly(length, timeoutMs) {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const chunk = await this.read({ max: length - offset, timeout: timeoutMs });
      if (!chunk) {
        throw new AdbError(
          `ADB service "${this.service}" closed after ${offset} of ${length} bytes`);
      }
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  /**
   * Collect the entire service output.
   * @param {{timeout?: number}} [options]
   * @returns {Promise<Uint8Array>}
   */
  async collect(options = {}) {
    const parts = [];
    let total = 0;
    const deadline = options.timeout && options.timeout > 0
      ? Date.now() + options.timeout : 0;
    while (true) {
      const remaining = deadline ? Math.max(1, deadline - Date.now()) : undefined;
      const chunk = await this.read({ timeout: remaining });
      if (!chunk) break;
      parts.push(chunk);
      total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  /**
   * Write raw bytes to the service.  ADB chunks them at the negotiated payload
   * size; callers see a single logical write.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} data
   * @returns {Promise<void>}
   */
  async write(data) {
    if (!this.ready) await this.waitReady();
    const bytes = toBytes(data);
    const limit = this.connection.maxPayload;
    for (let offset = 0; offset < bytes.length; offset += limit) {
      await this.connection.send(ADB_COMMAND.WRTE, this.localId, this.remoteId,
        bytes.subarray(offset, Math.min(bytes.length, offset + limit)));
    }
  }

  /** Send CLSE for this stream. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.ready) {
        await this.connection.send(ADB_COMMAND.CLSE, this.localId, this.remoteId);
      }
    } catch {
      // The transport may already be gone; closing is best-effort.
    }
    this._wake();
  }

  /** @returns {AsyncGenerator<Uint8Array>} */
  async *[Symbol.asyncIterator]() {
    while (true) {
      const chunk = await this.read();
      if (!chunk) return;
      yield chunk;
    }
  }
}

/**
 * One authenticated ADB transport.
 */
export class AdbConnection {
  /**
   * @param {import('../runtime/pipe.js').Duplex} stream
   * @param {{maxPayload?: number, key?: import('./auth.js').AdbKey,
   *   identity?: string, features?: string[], log?: (message: string) => void}} [options]
   */
  constructor(stream, options = {}) {
    this.stream = stream;
    this.maxPayload = options.maxPayload ?? ADB_MAX_PAYLOAD;
    this.deviceMaxPayload = this.maxPayload;
    this.key = options.key;
    this.identity = options.identity;
    this.features = options.features || ADB_DEFAULT_FEATURES;
    this.log = options.log || (() => {});
    this.reader = new AdbPacketReader({ maxPayload: this.maxPayload });
    this.streams = new Map();
    this.nextId = 1;
    this.controls = [];
    this.controlWaiters = [];
    /** @type {AdbError|Error|null} */
    this.failure = null;
    this.ready = false;
    this.banner = null;
    this.deviceInfo = null;
    this.writeChain = Promise.resolve();

    stream.on('data', (chunk) => this._onData(chunk));
    stream.on('error', (error) => this._fail(error));
    stream.on('close', () => this._fail(new AdbError('ADB connection closed', { code: 'ECONNRESET' })));
    stream.on('end', () => this._fail(new AdbError('ADB connection ended', { code: 'ECONNRESET' })));
    stream.on('drain', () => {});
  }

  /** @param {Uint8Array|Buffer} chunk */
  _onData(chunk) {
    try {
      for (const packet of this.reader.push(chunk)) this._dispatch(packet);
    } catch (error) {
      this._fail(error);
    }
  }

  /** @param {ReturnType<import('./protocol.js').decodeAdbPacket>} packet */
  _dispatch(packet) {
    if (this.failure) return;
    switch (packet.command) {
      case ADB_COMMAND.CNXN:
      case ADB_COMMAND.AUTH:
        this._control(packet);
        return;
      case ADB_COMMAND.OKAY: {
        const stream = this.streams.get(packet.arg1);
        stream?._onOkay(packet.arg0);
        return;
      }
      case ADB_COMMAND.WRTE: {
        const stream = this.streams.get(packet.arg1);
        stream?._onData(packet.payload);
        return;
      }
      case ADB_COMMAND.CLSE: {
        const stream = this.streams.get(packet.arg1);
        if (stream) {
          stream._onClose(packet.arg0);
          this.streams.delete(stream.localId);
        }
        return;
      }
      case ADB_COMMAND.STLS:
        this._fail(new AdbError('the device requires ADB TLS pairing, which is not supported'));
        return;
      default:
        this.log(`adb: ignoring ${packet.command.toString(16)} packet`);
    }
  }

  /** @param {Error} error */
  _fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.controlWaiters) waiter.reject(error);
    this.controlWaiters = [];
    for (const stream of this.streams.values()) stream._onError(error);
    this.streams.clear();
    try {
      this.stream.destroy?.();
    } catch {
      // Ignore a double destroy.
    }
  }

  /** @param {ReturnType<import('./protocol.js').decodeAdbPacket>} packet */
  _control(packet) {
    if (this.controlWaiters.length > 0) {
      const waiter = this.controlWaiters.shift();
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.resolve(packet);
      return;
    }
    this.controls.push(packet);
  }

  /**
   * @param {number} [timeoutMs]
   * @returns {Promise<ReturnType<import('./protocol.js').decodeAdbPacket>>}
   */
  _nextControl(timeoutMs) {
    if (this.controls.length > 0) return Promise.resolve(this.controls.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      /** @type {{resolve: Function, reject: Function, timer?: any}} */
      const waiter = { resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.controlWaiters = this.controlWaiters.filter((candidate) => candidate !== waiter);
          reject(new AdbError('timed out waiting for the ADB handshake', { code: 'ETIMEDOUT' }));
        }, timeoutMs);
      }
      this.controlWaiters.push(waiter);
    });
  }

  /**
   * Send one packet, serializing concurrent writers so packets never interleave.
   * @param {number} command
   * @param {number} arg0
   * @param {number} arg1
   * @param {Uint8Array|string} [payload]
   * @param {{checksum?: number}} [options]
   * @returns {Promise<void>}
   */
  send(command, arg0, arg1, payload = new Uint8Array(0), options = {}) {
    if (this.failure) return Promise.reject(this.failure);
    const packet = encodeAdbPacket(command, arg0, arg1, payload, options);
    const run = this.writeChain.then(() => new Promise((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      this.stream.write(packet, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }));
    this.writeChain = run.catch(() => {});
    return run;
  }

  /**
   * CNXN + AUTH handshake.  Sends a signature first and the public key only if
   * the device asks a second time (the normal "allow USB debugging?" prompt).
   * @param {{timeout?: number}} [options]
   * @returns {Promise<void>}
   */
  async connect(options = {}) {
    const timeoutMs = options.timeout ?? 15000;
    if (!this.key) throw new AdbError('ADB authentication needs an RSA key');
    await this.send(ADB_COMMAND.CNXN, ADB_VERSION, this.maxPayload,
      utf8Encode(adbHostBanner(this.features)));
    let signed = false;
    let offeredKey = false;
    while (true) {
      const packet = await this._nextControl(timeoutMs);
      if (packet.command === ADB_COMMAND.CNXN) {
        this.banner = utf8Decode(packet.payload);
        this.deviceInfo = parseAdbBanner(packet.payload);
        const deviceMax = packet.arg1 >>> 0;
        if (deviceMax > 0 && deviceMax < this.maxPayload) this.maxPayload = deviceMax;
        this.ready = true;
        return;
      }
      if (packet.command !== ADB_COMMAND.AUTH) {
        throw new AdbError(`unexpected ${packet.command.toString(16)} packet during handshake`);
      }
      if (packet.arg0 === ADB_AUTH.TOKEN) {
        if (!signed) {
          signed = true;
          await this.send(ADB_COMMAND.AUTH, ADB_AUTH.SIGNATURE, 0,
            signAdbToken(this.key, packet.payload));
          continue;
        }
        if (!offeredKey) {
          offeredKey = true;
          await this.send(ADB_COMMAND.AUTH, ADB_AUTH.RSAPUBLICKEY, 0,
            adbPublicKeyPayload(this.key, this.identity));
          continue;
        }
        throw new AdbError(
          'ADB authentication failed: the device did not accept this key. ' +
          'Accept the debugging prompt on the device, or copy the public key ' +
          'into /data/misc/adb/adb_keys.');
      }
      throw new AdbError(`unexpected AUTH type ${packet.arg0}`);
    }
  }

  /** @returns {number} */
  _allocateId() {
    let id = this.nextId;
    while (id === 0 || this.streams.has(id)) id = (id + 1) >>> 0;
    this.nextId = (id + 1) >>> 0;
    return id;
  }

  /**
   * Open a service (`shell:...`, `shell,v2,raw:...`, `exec:...`, `sync:`).
   * @param {string} service
   * @param {{timeout?: number}} [options]
   * @returns {Promise<AdbStream>}
   */
  async openService(service, options = {}) {
    if (!this.ready) throw new AdbError('ADB connection is not ready');
    const stream = new AdbStream(this, this._allocateId(), service);
    this.streams.set(stream.localId, stream);
    try {
      await this.send(ADB_COMMAND.OPEN, stream.localId, 0, utf8Encode(service));
      await stream.waitReady(options.timeout ?? 15000);
      return stream;
    } catch (error) {
      this.streams.delete(stream.localId);
      throw error;
    }
  }

  /** Human-readable device banner, e.g. `device::ro.product.name=...`. */
  get serial() {
    return this.deviceInfo?.properties['ro.serialno'] || null;
  }

  /** Close every open stream and the underlying transport. */
  async close() {
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) {
      await stream.close();
    }
    try {
      this.stream.end?.();
    } catch {
      // Ignore close races.
    }
    this.failure = this.failure || new AdbError('ADB connection closed', { code: 'ECLOSED' });
    for (const waiter of this.controlWaiters) waiter.reject(this.failure);
    this.controlWaiters = [];
  }
}
