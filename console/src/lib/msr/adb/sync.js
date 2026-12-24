/**
 * Legacy ADB SYNC file protocol.
 *
 * `sync:` services exchange 8-byte headers (`id`, value) followed by optional
 * payload.  This is the v1 protocol, which every adbd understands:
 *
 *   STAT path        -> STAT mode size mtime            (or FAIL message)
 *   LIST path        -> DENT mode size mtime name ... DONE
 *   SEND path,mode   -> DATA ... DONE mtime -> OKAY|FAIL
 *   RECV path        -> DATA ... DONE
 *   QUIT
 *
 * Paths are raw bytes, not NUL-terminated.  A DATA payload is at most 64 KiB.
 * The newer SND2/RCV2/STA2/ LST2 variants are deliberately not used so the
 * client works with older devices too.
 */

import { concatBytes, toBytes, utf8Decode, utf8Encode } from '../stdlib/bytes.js';
import { AdbError, readU32, writeU32 } from './protocol.js';

export class SyncError extends AdbError {
  /** @param {string} message @param {{cause?: unknown, code?: string}} [info] */
  constructor(message, info = {}) {
    super(message, info);
    this.name = 'SyncError';
  }
}

export const SYNC_DATA_MAX = 64 * 1024;

export const SYNC_ID = Object.freeze({
  STAT: 'STAT',
  LIST: 'LIST',
  SEND: 'SEND',
  RECV: 'RECV',
  DATA: 'DATA',
  DONE: 'DONE',
  OKAY: 'OKAY',
  FAIL: 'FAIL',
  QUIT: 'QUIT',
});

/** @param {string} id @returns {Uint8Array} */
function idBytes(id) {
  if (id.length !== 4) throw new SyncError(`invalid SYNC id "${id}"`);
  return utf8Encode(id);
}

/** @param {Uint8Array} bytes @returns {string} */
function bytesId(bytes) {
  return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
}

/**
 * Encode a SYNC request header (`id` + path length) and path.
 * @param {string} id
 * @param {string} path
 * @returns {Uint8Array}
 */
export function encodeSyncRequest(id, path = '') {
  const data = utf8Encode(path);
  const out = new Uint8Array(8 + data.length);
  out.set(idBytes(id), 0);
  writeU32(out, 4, data.length);
  out.set(data, 8);
  return out;
}

/**
 * Encode a SYNC DATA or DONE record.
 * @param {string} id
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number} value
 * @returns {Uint8Array}
 */
export function encodeSyncData(id, value) {
  if (id === SYNC_ID.DATA) {
    const data = toBytes(value);
    if (data.length > SYNC_DATA_MAX) {
      throw new SyncError(`SYNC DATA payload is ${data.length} bytes (max ${SYNC_DATA_MAX})`);
    }
    const out = new Uint8Array(8 + data.length);
    out.set(idBytes(id), 0);
    writeU32(out, 4, data.length);
    out.set(data, 8);
    return out;
  }
  const out = new Uint8Array(8);
  out.set(idBytes(id), 0);
  writeU32(out, 4, Number(value) >>> 0);
  return out;
}

/**
 * Decode an 8-byte SYNC header.
 * @param {Uint8Array} bytes
 * @returns {{id: string, value: number}}
 */
export function decodeSyncHeader(bytes) {
  const data = toBytes(bytes);
  if (data.length < 8) throw new SyncError('truncated SYNC header');
  const id = bytesId(data);
  if (!/^[A-Z0-9]{4}$/.test(id)) throw new SyncError(`invalid SYNC id bytes ${id}`);
  return { id, value: readU32(data, 4) };
}

/**
 * A SYNC v1 client over an already-open `sync:` stream.
 */
export class SyncClient {
  /** @param {import('./connection.js').AdbStream} stream */
  constructor(stream) {
    this.stream = stream;
    this.closed = false;
  }

  /** @param {string} id @param {string} path */
  async _request(id, path = '') {
    await this.stream.write(encodeSyncRequest(id, path));
  }

  /** @returns {Promise<{id: string, value: number}>} */
  async _header() {
    return decodeSyncHeader(await this.stream.readExactly(8));
  }

  /** @param {number} length @returns {Promise<string>} */
  async _failure(length) {
    const message = await this.stream.readExactly(length);
    return utf8Decode(message).replace(/\0+$/, '');
  }

  /** @param {string} path @returns {Promise<{mode: number, size: number, mtime: number}>} */
  async stat(path) {
    await this._request(SYNC_ID.STAT, path);
    const header = await this._header();
    if (header.id === SYNC_ID.FAIL) {
      throw new SyncError(await this._failure(header.value), { code: 'ENOENT' });
    }
    if (header.id !== SYNC_ID.STAT) {
      throw new SyncError(`unexpected SYNC response ${header.id} to STAT`);
    }
    const rest = await this.stream.readExactly(8);
    return { mode: header.value, size: readU32(rest, 0), mtime: readU32(rest, 4) };
  }

  /**
   * @param {string} path
   * @returns {Promise<{name: string, mode: number, size: number, mtime: number}[]>}
   */
  async list(path) {
    await this._request(SYNC_ID.LIST, path);
    const entries = [];
    while (true) {
      const header = await this._header();
      if (header.id === SYNC_ID.DONE) return entries;
      if (header.id === SYNC_ID.FAIL) {
        throw new SyncError(await this._failure(header.value), { code: 'ENOENT' });
      }
      if (header.id !== 'DENT') {
        throw new SyncError(`unexpected SYNC response ${header.id} to LIST`);
      }
      const rest = await this.stream.readExactly(12);
      const size = readU32(rest, 0);
      const mtime = readU32(rest, 4);
      const nameLength = readU32(rest, 8);
      if (nameLength > 4096) throw new SyncError(`SYNC directory name is ${nameLength} bytes`);
      const name = utf8Decode(await this.stream.readExactly(nameLength));
      entries.push({ name, mode: header.value, size, mtime });
    }
  }

  /**
   * Push one file.
   * @param {string} path
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} data
   * @param {{mode?: number, mtime?: number}} [options]
   */
  async push(path, data, options = {}) {
    const bytes = toBytes(data);
    const mode = options.mode ?? 0o100644;
    const mtime = options.mtime ?? Math.floor(Date.now() / 1000);
    await this._request(SYNC_ID.SEND, `${path},${mode >>> 0}`);
    for (let offset = 0; offset < bytes.length; offset += SYNC_DATA_MAX) {
      await this.stream.write(encodeSyncData(SYNC_ID.DATA,
        bytes.subarray(offset, Math.min(bytes.length, offset + SYNC_DATA_MAX))));
    }
    await this.stream.write(encodeSyncData(SYNC_ID.DONE, mtime));
    const header = await this._header();
    if (header.id === SYNC_ID.FAIL) {
      throw new SyncError(await this._failure(header.value));
    }
    if (header.id !== SYNC_ID.OKAY) {
      throw new SyncError(`unexpected SYNC response ${header.id} to SEND`);
    }
  }

  /** @param {string} path @returns {Promise<Uint8Array>} */
  async pull(path) {
    await this._request(SYNC_ID.RECV, path);
    const parts = [];
    while (true) {
      const header = await this._header();
      if (header.id === SYNC_ID.DONE) return concatBytes(...parts);
      if (header.id === SYNC_ID.FAIL) {
        throw new SyncError(await this._failure(header.value));
      }
      if (header.id !== SYNC_ID.DATA) {
        throw new SyncError(`unexpected SYNC response ${header.id} to RECV`);
      }
      if (header.value > SYNC_DATA_MAX) {
        throw new SyncError(`SYNC DATA payload is ${header.value} bytes (max ${SYNC_DATA_MAX})`);
      }
      parts.push(await this.stream.readExactly(header.value));
    }
  }

  /** Send QUIT and close the underlying stream. */
  async quit() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this._request(SYNC_ID.QUIT, '');
    } finally {
      await this.stream.close();
    }
  }
}
