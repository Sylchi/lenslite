/**
 * ADB wire protocol: packet framing, command ids and authentication opcodes.
 *
 * The protocol is a 24-byte little-endian header followed by a payload:
 *
 *   command, arg0, arg1, data_length, checksum, magic
 *
 * `magic` is `command ^ 0xffffffff`.  Protocol version 0x01000001 introduced
 * "skip checksum", so a checksum of zero is accepted from modern adbd; both
 * values are accepted here.  This module is pure data handling and has no
 * socket or process dependency, which keeps it easy to unit-test and reuse from a
 * future ADB server implementation.
 */

import { toBytes, utf8Decode, utf8Encode } from '../stdlib/bytes.js';

export class AdbError extends Error {
  /**
   * @param {string} message
   * @param {{cause?: unknown, code?: string}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'AdbError';
    if (info.cause !== undefined) this.cause = info.cause;
    if (info.code !== undefined) this.code = info.code;
  }
}

/** @param {string} id @returns {number} */
function commandId(id) {
  if (id.length !== 4) throw new AdbError(`ADB command must be 4 characters: ${id}`);
  return (id.charCodeAt(0) | (id.charCodeAt(1) << 8) |
    (id.charCodeAt(2) << 16) | (id.charCodeAt(3) << 24)) >>> 0;
}

export const ADB_COMMAND = Object.freeze({
  SYNC: commandId('SYNC'),
  CNXN: commandId('CNXN'),
  OPEN: commandId('OPEN'),
  OKAY: commandId('OKAY'),
  CLSE: commandId('CLSE'),
  WRTE: commandId('WRTE'),
  AUTH: commandId('AUTH'),
  STLS: commandId('STLS'),
});

/** @param {number} command @returns {string} */
export function adbCommandName(command) {
  for (const [name, value] of Object.entries(ADB_COMMAND)) {
    if (value === command) return name;
  }
  return `0x${(command >>> 0).toString(16).padStart(8, '0')}`;
}

export const ADB_AUTH = Object.freeze({
  TOKEN: 1,
  SIGNATURE: 2,
  RSAPUBLICKEY: 3,
});

export const ADB_VERSION_MIN = 0x01000000;
export const ADB_VERSION_SKIP_CHECKSUM = 0x01000001;
export const ADB_VERSION = ADB_VERSION_SKIP_CHECKSUM;
export const ADB_HEADER_SIZE = 24;
export const ADB_MAX_PAYLOAD_V1 = 4 * 1024;
export const ADB_MAX_PAYLOAD = 1024 * 1024;
export const ADB_TOKEN_SIZE = 20;

/**
 * Host features advertised in the CNXN banner.  Only `shell_v2` is truthful:
 * `cmd`, `stat_v2`, `ls_v2` and the compressed sync variants are not used, so
 * advertising them would let the device assume capabilities this client does
 * not implement.
 */
export const ADB_DEFAULT_FEATURES = Object.freeze(['shell_v2']);

/** @param {Uint8Array} payload @returns {number} */
export function adbChecksum(payload) {
  let sum = 0;
  for (let i = 0; i < payload.length; i++) sum = (sum + payload[i]) >>> 0;
  return sum;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
export function readU32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} out @param {number} offset @param {number} value */
export function writeU32(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

/**
 * Encode one ADB packet.
 *
 * @param {number} command
 * @param {number} arg0
 * @param {number} arg1
 * @param {Uint8Array|string} [payload]
 * @param {{checksum?: number}} [options]
 * @returns {Uint8Array}
 */
export function encodeAdbPacket(command, arg0, arg1, payload = new Uint8Array(0), options = {}) {
  const data = typeof payload === 'string' ? utf8Encode(payload) : toBytes(payload);
  const out = new Uint8Array(ADB_HEADER_SIZE + data.length);
  writeU32(out, 0, command >>> 0);
  writeU32(out, 4, arg0 >>> 0);
  writeU32(out, 8, arg1 >>> 0);
  writeU32(out, 12, data.length);
  writeU32(out, 16, options.checksum === undefined ? adbChecksum(data) : options.checksum >>> 0);
  writeU32(out, 20, (command ^ 0xffffffff) >>> 0);
  out.set(data, ADB_HEADER_SIZE);
  return out;
}

/**
 * Decode one complete packet from a byte array.
 *
 * @param {Uint8Array} bytes
 * @param {{maxPayload?: number}} [options]
 * @returns {{command: number, arg0: number, arg1: number, checksum: number,
 *   payload: Uint8Array, length: number}}
 */
export function decodeAdbPacket(bytes, options = {}) {
  const data = toBytes(bytes);
  if (data.length < ADB_HEADER_SIZE) throw new AdbError('truncated ADB packet header');
  const command = readU32(data, 0);
  const arg0 = readU32(data, 4);
  const arg1 = readU32(data, 8);
  const length = readU32(data, 12);
  const checksum = readU32(data, 16);
  const magic = readU32(data, 20);
  if (((magic ^ 0xffffffff) >>> 0) !== command) {
    throw new AdbError(`bad ADB packet magic for ${adbCommandName(command)}`);
  }
  const maxPayload = options.maxPayload ?? ADB_MAX_PAYLOAD;
  if (length > maxPayload) {
    throw new AdbError(`ADB packet payload is ${length} bytes (max ${maxPayload})`);
  }
  if (data.length < ADB_HEADER_SIZE + length) throw new AdbError('truncated ADB packet payload');
  const payload = data.slice(ADB_HEADER_SIZE, ADB_HEADER_SIZE + length);
  if (checksum !== 0 && checksum !== adbChecksum(payload)) {
    throw new AdbError(`bad ADB packet checksum for ${adbCommandName(command)}`);
  }
  return { command, arg0, arg1, checksum, payload, length: ADB_HEADER_SIZE + length };
}

/**
 * Incremental packet reader.  TCP delivers arbitrary slices, so callers push
 * every chunk and receive the packets that became complete.
 */
export class AdbPacketReader {
  /** @param {{maxPayload?: number}} [options] */
  constructor(options = {}) {
    this.maxPayload = options.maxPayload ?? ADB_MAX_PAYLOAD;
    /** @type {Uint8Array} */
    this.buffer = new Uint8Array(0);
  }

  /**
   * Append a chunk and return every complete packet.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} chunk
   * @returns {ReturnType<typeof decodeAdbPacket>[]}
   */
  push(chunk) {
    const incoming = toBytes(chunk);
    if (incoming.length === 0) return [];
    const merged = new Uint8Array(this.buffer.length + incoming.length);
    merged.set(this.buffer, 0);
    merged.set(incoming, this.buffer.length);
    this.buffer = merged;

    const packets = [];
    let offset = 0;
    while (this.buffer.length - offset >= ADB_HEADER_SIZE) {
      const length = readU32(this.buffer, offset + 12);
      if (length > this.maxPayload) {
        throw new AdbError(`ADB packet payload is ${length} bytes (max ${this.maxPayload})`);
      }
      const total = ADB_HEADER_SIZE + length;
      if (this.buffer.length - offset < total) break;
      packets.push(decodeAdbPacket(this.buffer.subarray(offset, offset + total), {
        maxPayload: this.maxPayload,
      }));
      offset += total;
    }
    if (offset > 0) this.buffer = this.buffer.slice(offset);
    return packets;
  }
}

/**
 * Build the host connection banner: `host::features=...`.
 * @param {string[]|string} [features]
 * @returns {string}
 */
export function adbHostBanner(features = ADB_DEFAULT_FEATURES) {
  const list = Array.isArray(features) ? features.join(',') : String(features || '');
  return `host::features=${list}`;
}

/**
 * Parse a device banner (`device::ro.product.name=...;features=...`).
 * @param {Uint8Array|string} payload
 * @returns {{kind: string, properties: Record<string, string>, features: string[]}}
 */
export function parseAdbBanner(payload) {
  const text = typeof payload === 'string' ? payload : utf8Decode(payload);
  const [kind = '', body = ''] = text.split('::', 2);
  /** @type {Record<string, string>} */
  const properties = {};
  let features = [];
  for (const part of body.split(';')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) {
      properties[part] = '';
      continue;
    }
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === 'features') features = value.split(',').filter(Boolean);
    else properties[key] = value;
  }
  return { kind, properties, features };
}
