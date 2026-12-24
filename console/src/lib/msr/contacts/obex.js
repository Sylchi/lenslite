/**
 * OBEX (IrOBEX 1.5) packet codec and stream framing.
 *
 * OBEX is the object-exchange protocol underneath Bluetooth PBAP, OPP and FTP.
 * This module owns the packet layer only: opcodes, response codes, header
 * encoding classes (1/2/4-byte and Unicode lengths), body reassembly and a
 * `feed()` parser for byte streams such as RFCOMM.
 *
 * ```js
 * const [packet] = new ObexParser().feed(bytes);
 * getObexHeader(packet, OBEX_HEADER.NAME);   // 'pb.vcf'
 * ```
 *
 * PBAP-specific headers and application parameters live in `pbap.js`.
 */

import { concatBytes, toBytes, utf8Decode, utf8Encode } from '../stdlib/bytes.js';
import { EventEmitter } from '../stdlib/socket.js';

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

export class ObexError extends Error {
  /** @param {string} message @param {{offset?: number}} [info] */
  constructor(message, info = {}) {
    super(info.offset === undefined ? message : `${message} (at byte ${info.offset})`);
    this.name = 'ObexError';
    this.offset = info.offset;
  }
}

export const OBEX_OPCODE = Object.freeze({
  CONNECT: 0x80,
  DISCONNECT: 0x81,
  PUT: 0x02,
  GET: 0x03,
  ABORT: 0x7f,
  SETPATH: 0x85,
  SESSION: 0x87,
  CONTINUE: 0x90,
});

export const OBEX_RESPONSE = Object.freeze({
  CONTINUE: 0x10,
  SUCCESS: 0x20,
  CREATED: 0x21,
  ACCEPTED: 0x22,
  NO_CONTENT: 0x23,
  BAD_REQUEST: 0x40,
  NOT_IMPLEMENTED: 0x41,
  FORBIDDEN: 0x43,
  NOT_FOUND: 0x44,
  CONFLICT: 0x46,
  LENGTH_REQUIRED: 0x4a,
  PRECONDITION_FAILED: 0x4c,
  REQUEST_ENTITY_TOO_LARGE: 0x4d,
  UNSUPPORTED_MEDIA_TYPE: 0x4e,
  INTERNAL_SERVER_ERROR: 0x4f,
  DATABASE_FULL: 0x50,
  DATABASE_LOCKED: 0x51,
});

export const OBEX_HEADER = Object.freeze({
  COUNT: 0x00,
  NAME: 0x01,
  TYPE: 0x02,
  LENGTH: 0x03,
  TIME: 0x04,
  DESCRIPTION: 0x05,
  TARGET: 0x06,
  HTTP: 0x07,
  BODY: 0x48,
  END_OF_BODY: 0x49,
  WHO: 0x4a,
  CONNECTION_ID: 0x4b,
  APP_PARAMETERS: 0x4c,
  AUTH_CHALLENGE: 0x4d,
  AUTH_RESPONSE: 0x4e,
  CREATOR_ID: 0x4f,
  WAN_UUID: 0x50,
  OBJECT_CLASS: 0x51,
  SESSION_PARAMETERS: 0x52,
  SESSION_SEQUENCE_NUMBER: 0x93,
  USER_NAME: 0x35,
});

const HEADER_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(OBEX_HEADER).map(([name, id]) => [id, name]),
));

/**
 * Wire encoding for well-known headers. Unknown IDs are treated as byte
 * strings with the length class encoded in the ID.
 */
const HEADER_CODEC = Object.freeze({
  [OBEX_HEADER.COUNT]: 'uint32',
  [OBEX_HEADER.NAME]: 'utf16',
  [OBEX_HEADER.TYPE]: 'ascii',
  [OBEX_HEADER.LENGTH]: 'uint32',
  [OBEX_HEADER.TIME]: 'uint32',
  [OBEX_HEADER.DESCRIPTION]: 'utf16',
  [OBEX_HEADER.TARGET]: 'bytes',
  [OBEX_HEADER.HTTP]: 'utf16',
  [OBEX_HEADER.BODY]: 'bytes',
  [OBEX_HEADER.END_OF_BODY]: 'bytes',
  [OBEX_HEADER.WHO]: 'bytes',
  [OBEX_HEADER.CONNECTION_ID]: 'uint32',
  [OBEX_HEADER.APP_PARAMETERS]: 'bytes',
  [OBEX_HEADER.AUTH_CHALLENGE]: 'bytes',
  [OBEX_HEADER.AUTH_RESPONSE]: 'bytes',
  [OBEX_HEADER.CREATOR_ID]: 'bytes',
  [OBEX_HEADER.WAN_UUID]: 'bytes',
  [OBEX_HEADER.OBJECT_CLASS]: 'bytes',
  [OBEX_HEADER.SESSION_PARAMETERS]: 'bytes',
  [OBEX_HEADER.SESSION_SEQUENCE_NUMBER]: 'uint32',
  [OBEX_HEADER.USER_NAME]: 'utf16',
});

const HEADER_IDS_BY_NAME = Object.freeze(Object.fromEntries(
  Object.entries(OBEX_HEADER).map(([name, id]) => [name.replace(/_/g, ''), id]),
));

/** @param {string|number} name @returns {number} */
export function obexHeaderId(name) {
  if (typeof name === 'number') return name;
  const upper = String(name).replace(/[^A-Za-z]/g, '').toUpperCase();
  if (upper in HEADER_IDS_BY_NAME) return HEADER_IDS_BY_NAME[upper];
  if (/^0X[0-9A-F]+$/i.test(String(name))) return Number.parseInt(String(name), 16);
  if (/^\d+$/.test(String(name))) return Number.parseInt(String(name), 10);
  throw new ObexError(`unknown OBEX header "${name}"`);
}

/** @param {number} id @returns {string} */
export function obexHeaderName(id) {
  return HEADER_NAMES[id] || `0x${id.toString(16).padStart(2, '0')}`;
}

/** @param {Uint8Array} bytes @returns {string} */
export function decodeUtf16Be(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  return out;
}

/** @param {string} text @returns {Uint8Array} */
export function encodeUtf16Be(text) {
  const source = String(text);
  const out = new Uint8Array(source.length * 2);
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    out[i * 2] = code >> 8;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

/**
 * Encode a complete header, choosing the length class from the ID.
 * @param {number} id
 * @param {string|number|Uint8Array|ArrayBufferView|number[]} value
 * @returns {Uint8Array}
 */
export function encodeObexHeader(id, value) {
  const codec = HEADER_CODEC[id] || (id >= 0xc0 ? 'utf16' : 'bytes');
  let payload;
  if (codec === 'utf16') {
    payload = encodeUtf16Be(String(value));
  } else if (codec === 'ascii') {
    payload = utf8Encode(String(value));
  } else if (codec === 'uint32') {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0 || number > 0xffffffff) {
      throw new ObexError(`header ${obexHeaderName(id)} needs a uint32 (got ${value})`);
    }
    payload = Uint8Array.from([
      (number >>> 24) & 0xff, (number >>> 16) & 0xff, (number >>> 8) & 0xff, number & 0xff,
    ]);
  } else {
    payload = typeof value === 'string' ? utf8Encode(value) : toBytes(value);
  }
  const headerId = id;
  let header;
  if (headerId < 0x40) {
    header = new Uint8Array(3 + payload.length);
    header[0] = headerId;
    header[1] = (payload.length >> 8) & 0xff;
    header[2] = payload.length & 0xff;
    header.set(payload, 3);
  } else if (headerId < 0x80) {
    if (payload.length > 0xff) throw new ObexError('1-byte-length header value is too long');
    header = new Uint8Array(2 + payload.length);
    header[0] = headerId;
    header[1] = payload.length;
    header.set(payload, 2);
  } else if (headerId < 0xc0) {
    header = new Uint8Array(5 + payload.length);
    header[0] = headerId;
    header.set([
      (payload.length >>> 24) & 0xff, (payload.length >>> 16) & 0xff,
      (payload.length >>> 8) & 0xff, payload.length & 0xff,
    ], 1);
    header.set(payload, 5);
  } else {
    if (payload.length > 0xffff) throw new ObexError('Unicode header value is too long');
    header = new Uint8Array(3 + payload.length);
    header[0] = headerId;
    header[1] = (payload.length >> 8) & 0xff;
    header[2] = payload.length & 0xff;
    header.set(payload, 3);
  }
  return header;
}

/**
 * Decode one header starting at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{id: number, name: string, value: any, bytes: Uint8Array, length: number}}
 */
export function decodeObexHeader(bytes, offset = 0) {
  if (offset + 1 > bytes.length) throw new ObexError('truncated OBEX header', { offset });
  const rawId = bytes[offset];
  const canonical = rawId;
  let lengthSize;
  let length;
  if (rawId < 0x40) {
    lengthSize = 2;
    if (offset + 3 > bytes.length) throw new ObexError('truncated OBEX header length', { offset });
    length = (bytes[offset + 1] << 8) | bytes[offset + 2];
  } else if (rawId < 0x80) {
    lengthSize = 1;
    if (offset + 2 > bytes.length) throw new ObexError('truncated OBEX header length', { offset });
    length = bytes[offset + 1];
  } else if (rawId < 0xc0) {
    lengthSize = 4;
    if (offset + 5 > bytes.length) throw new ObexError('truncated OBEX header length', { offset });
    length = ((bytes[offset + 1] << 24) | (bytes[offset + 2] << 16)
      | (bytes[offset + 3] << 8) | bytes[offset + 4]) >>> 0;
  } else {
    lengthSize = 2;
    if (offset + 3 > bytes.length) throw new ObexError('truncated OBEX header length', { offset });
    length = (bytes[offset + 1] << 8) | bytes[offset + 2];
  }
  const start = offset + 1 + lengthSize;
  const end = start + length;
  if (end > bytes.length) throw new ObexError('truncated OBEX header value', { offset });
  const payload = bytes.subarray(start, end);
  const codec = HEADER_CODEC[canonical] || (canonical >= 0xc0 ? 'utf16' : 'bytes');
  let value;
  if (codec === 'utf16') value = decodeUtf16Be(payload);
  else if (codec === 'ascii') value = utf8Decode(payload);
  else if (codec === 'uint32') {
    if (payload.length !== 4) {
      throw new ObexError(`header ${obexHeaderName(canonical)} must be 4 bytes`, { offset });
    }
    value = ((payload[0] << 24) | (payload[1] << 16) | (payload[2] << 8) | payload[3]) >>> 0;
  } else value = payload;
  return {
    id: canonical,
    name: obexHeaderName(canonical),
    value,
    bytes: payload,
    length: 1 + lengthSize + length,
  };
}

/**
 * @param {Record<string|number, any>} headers
 * @returns {Uint8Array}
 */
export function encodeObexHeaders(headers) {
  const parts = [];
  for (const key of Object.keys(headers)) {
    const id = obexHeaderId(key);
    const value = headers[key];
    if (value === undefined || value === null) continue;
    const multiple = Array.isArray(value)
      && value.every((item) => typeof item === 'string' || item instanceof Uint8Array);
    for (const item of multiple ? value : [value]) {
      parts.push(encodeObexHeader(id, item));
    }
  }
  return concatBytes(...parts);
}

/**
 * @param {Uint8Array|ArrayBufferView|number[]} input
 * @param {{offset?: number, length?: number}} [options]
 * @returns {Array<{id: number, name: string, value: any, bytes: Uint8Array}>}
 */
export function decodeObexHeaders(input, options = {}) {
  const bytes = toBytes(input);
  const start = options.offset || 0;
  const end = options.length === undefined ? bytes.length : start + options.length;
  const headers = [];
  let offset = start;
  while (offset < end) {
    const header = decodeObexHeader(bytes, offset);
    if (offset + header.length > end) throw new ObexError('header crosses the packet boundary', { offset });
    headers.push(header);
    offset += header.length;
  }
  return headers;
}

/**
 * @typedef {Object} ObexPacket
 * @property {number} opcode first byte as sent
 * @property {number} code opcode without the final bit
 * @property {boolean} isResponse
 * @property {number} length total packet length
 * @property {object} headers numeric ID -> first value
 * @property {Array<{id: number, name: string, value: any, bytes: Uint8Array}>} headerList
 * @property {Uint8Array} body concatenated BODY/END_OF_BODY
 */

/** @param {number} opcode @returns {boolean} */
export function isObexResponse(opcode) {
  if ((opcode & 0x80) === 0) return false;
  const code = opcode & 0x7f;
  return code >= 0x10 && code < 0x60;
}

/**
 * Encode an OBEX packet. Provide `opcode` for requests or `code` for
 * responses; `headers` may use symbolic names.
 *
 * CONNECT carries version/flags/max-packet-size before the headers and
 * SETPATH carries flags/constants, as the protocol defines.
 *
 * @param {{opcode?: number, code?: number, headers?: Record<string, any>,
 *   body?: Uint8Array|string, version?: number, flags?: number,
 *   maxPacketSize?: number, constants?: number}} packet
 * @returns {Uint8Array}
 */
export function encodeObexPacket(packet) {
  const isResponse = packet.opcode === undefined;
  let opcode;
  if (!isResponse) opcode = Number(packet.opcode);
  else if (packet.code !== undefined) opcode = 0x80 | (Number(packet.code) & 0x7f);
  else throw new ObexError('packet needs an opcode or response code');
  if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0xff) {
    throw new ObexError(`invalid OBEX opcode ${opcode}`);
  }
  const headers = { ...(packet.headers || {}) };
  if (packet.body !== undefined && headers.BODY === undefined && headers.body === undefined) {
    headers.BODY = packet.body;
  }
  // BODY uses the 1-byte length class, so longer bodies become several
  // headers. Reassembly is the peer's job (and `parseObexPacket` does it).
  for (const key of ['BODY', 'body']) {
    const value = headers[key];
    if (value instanceof Uint8Array && value.length > 0xff) {
      const chunks = [];
      for (let offset = 0; offset < value.length; offset += 0xff) {
        chunks.push(value.subarray(offset, offset + 0xff));
      }
      headers[key] = chunks;
    }
  }
  const encodedHeaders = encodeObexHeaders(headers);
  let prefix = [];
  if (!isResponse && opcode === OBEX_OPCODE.CONNECT) {
    const max = packet.maxPacketSize === undefined ? 0x4000 : Number(packet.maxPacketSize);
    if (!Number.isInteger(max) || max < 0 || max > 0xffff) {
      throw new ObexError(`invalid max packet size ${max}`);
    }
    prefix = [
      packet.version === undefined ? 0x10 : Number(packet.version) & 0xff,
      packet.flags === undefined ? 0 : Number(packet.flags) & 0xff,
      (max >> 8) & 0xff, max & 0xff,
    ];
  } else if (!isResponse && opcode === OBEX_OPCODE.SETPATH) {
    prefix = [
      packet.flags === undefined ? 0 : Number(packet.flags) & 0xff,
      packet.constants === undefined ? 0 : Number(packet.constants) & 0xff,
    ];
  }
  const total = 3 + prefix.length + encodedHeaders.length;
  if (total > 0xffff) throw new ObexError(`OBEX packet is too large (${total} bytes)`);
  const output = new Uint8Array(total);
  output[0] = opcode;
  output[1] = (total >> 8) & 0xff;
  output[2] = total & 0xff;
  output.set(prefix, 3);
  output.set(encodedHeaders, 3 + prefix.length);
  return output;
}

/**
 * Parse one complete OBEX packet. Trailing bytes are rejected unless
 * `allowTrailing` is set.
 *
 * @param {Uint8Array|ArrayBufferView|number[]} input
 * @param {{allowTrailing?: boolean}} [options]
 * @returns {ObexPacket}
 */
export function parseObexPacket(input, options = {}) {
  const bytes = toBytes(input);
  if (bytes.length < 3) throw new ObexError('OBEX packet is shorter than its 3-byte header');
  const total = readU16BE(bytes, 1);
  if (total < 3) throw new ObexError(`invalid OBEX packet length ${total}`);
  if (total > bytes.length) throw new ObexError(`truncated OBEX packet: need ${total}, have ${bytes.length}`);
  if (!options.allowTrailing && total !== bytes.length) {
    throw new ObexError(`OBEX packet has ${bytes.length - total} trailing bytes`);
  }
  const opcode = bytes[0];
  const isResponse = isObexResponse(opcode);
  let prefixLength = 0;
  let version;
  let flags;
  let maxPacketSize;
  let constants;
  if (!isResponse && opcode === OBEX_OPCODE.CONNECT) {
    if (total < 7) throw new ObexError('CONNECT packet is shorter than its 4-byte header');
    version = bytes[3];
    flags = bytes[4];
    maxPacketSize = readU16BE(bytes, 5);
    prefixLength = 4;
  } else if (!isResponse && opcode === OBEX_OPCODE.SETPATH) {
    if (total < 5) throw new ObexError('SETPATH packet is shorter than its 2-byte header');
    flags = bytes[3];
    constants = bytes[4];
    prefixLength = 2;
  }
  const headerList = decodeObexHeaders(bytes, {
    offset: 3 + prefixLength,
    length: total - 3 - prefixLength,
  });
  /** @type {Record<number, any>} */
  const headers = {};
  for (const header of headerList) {
    if (headers[header.id] === undefined) headers[header.id] = header.value;
  }
  const bodyParts = headerList
    .filter((header) => header.id === OBEX_HEADER.BODY || header.id === OBEX_HEADER.END_OF_BODY)
    .map((header) => header.bytes);
  return {
    opcode,
    code: opcode & 0x7f,
    isResponse,
    length: total,
    version,
    flags,
    maxPacketSize,
    constants,
    headers,
    headerList,
    body: concatBytes(...bodyParts),
  };
}

/**
 * First header value by numeric ID or symbolic name.
 * @param {ObexPacket} packet
 * @param {string|number} name
 * @returns {any}
 */
export function getObexHeader(packet, name) {
  const id = obexHeaderId(name);
  for (const header of packet.headerList || []) {
    if (header.id === id) return header.value;
  }
  return undefined;
}

/**
 * Incremental parser for OBEX byte streams.
 *
 * ```js
 * const parser = new ObexParser();
 * parser.feed(chunk);            // returns every complete packet so far
 * ```
 */
export class ObexParser {
  constructor() {
    this.buffer = new Uint8Array(0);
  }

  /** @param {Uint8Array|ArrayBufferView|number[]} chunk @returns {ObexPacket[]} */
  feed(chunk) {
    this.buffer = concatBytes(this.buffer, toBytes(chunk));
    const packets = [];
    while (this.buffer.length >= 3) {
      const total = readU16BE(this.buffer, 1);
      if (total < 3) throw new ObexError(`invalid OBEX packet length ${total}`);
      if (this.buffer.length < total) break;
      packets.push(parseObexPacket(this.buffer.subarray(0, total)));
      this.buffer = this.buffer.subarray(total);
    }
    return packets;
  }

  /** @returns {Uint8Array} bytes buffered for an incomplete packet */
  pending() {
    return this.buffer;
  }
}

/**
 * OBEX connection over an arbitrary byte sink. Incoming bytes are parsed into
 * `packet` events; outgoing packets are framed and passed to `write`.
 */
export class ObexConnection extends EventEmitter {
  /** @param {{write: (bytes: Uint8Array) => void, parser?: ObexParser}} options */
  constructor(options = {}) {
    super();
    if (typeof options.write !== 'function') throw new ObexError('ObexConnection needs a write() sink');
    this.write = options.write;
    this.parser = options.parser || new ObexParser();
  }

  /** @param {Uint8Array|ArrayBufferView|number[]} chunk */
  feed(chunk) {
    for (const packet of this.parser.feed(chunk)) this.emit('packet', packet);
  }

  /** @param {ObexPacket|{opcode?: number, code?: number, headers?: object, body?: any}} packet */
  send(packet) {
    const bytes = packet instanceof Uint8Array ? packet : encodeObexPacket(packet);
    this.write(bytes);
    return bytes;
  }
}
