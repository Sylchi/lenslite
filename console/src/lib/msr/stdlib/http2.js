/**
 * Owned HTTP/2 (RFC 9113) framing, HPACK (RFC 7541) and connection state.
 *
 * The module is transport-neutral: a connection is constructed with a
 * `write(bytes)` sink and fed inbound bytes through `receive()`. That makes it
 * usable over UDP-backed QUIC, a TCP socket, TLS, or an in-memory loopback.
 *
 * Implemented: frame codec, HPACK static/dynamic table with integer, raw and
 * Huffman-coded string literals (RFC 7541 Appendix B), SETTINGS, PING, GOAWAY,
 * WINDOW_UPDATE, RST_STREAM, HEADERS and PUSH_PROMISE (including CONTINUATION),
 * DATA, stream lifecycle, flow-control accounting, client requests, server
 * responses and server push.
 *
 * HPACK compatibility note: the historical two-argument `encodeHeaders()` and
 * `decodeHeaders()` calls keep their raw-literal behaviour. Passing an options
 * object selects Huffman coding (on by default, `huffman: false` disables it);
 * `Http2Connection` always uses that Huffman-aware mode. The low-level
 * `encodeHpackString`/`decodeHpackString` helpers honour the H flag directly.
 *
 * Deliberately not implemented: priorities beyond stream dependency validation
 * and TLS negotiation. Those fail loudly rather than being silently
 * approximated.
 */

import { EventEmitter } from '../runtime/pipe.js';
import { floor, max, min } from './libm.js';
import {
  bytesEqual,
  concatBytes,
  toBytes,
  utf8Decode,
  utf8Encode,
} from './bytes.js';

/** @enum {number} */
export const FRAME = Object.freeze({
  DATA: 0x0,
  HEADERS: 0x1,
  PRIORITY: 0x2,
  RST_STREAM: 0x3,
  SETTINGS: 0x4,
  PUSH_PROMISE: 0x5,
  PING: 0x6,
  GOAWAY: 0x7,
  WINDOW_UPDATE: 0x8,
  CONTINUATION: 0x9,
});

/** @enum {number} */
export const FLAG = Object.freeze({
  END_STREAM: 0x1,
  ACK: 0x1,
  END_HEADERS: 0x4,
  PADDED: 0x8,
  PRIORITY: 0x20,
});

/** @enum {number} */
export const ERROR = Object.freeze({
  NO_ERROR: 0x0,
  PROTOCOL_ERROR: 0x1,
  INTERNAL_ERROR: 0x2,
  FLOW_CONTROL_ERROR: 0x3,
  SETTINGS_TIMEOUT: 0x4,
  STREAM_CLOSED: 0x5,
  FRAME_SIZE_ERROR: 0x6,
  REFUSED_STREAM: 0x7,
  CANCEL: 0x8,
  COMPRESSION_ERROR: 0x9,
  CONNECT_ERROR: 0xa,
  ENHANCE_YOUR_CALM: 0xb,
  INADEQUATE_SECURITY: 0xc,
  HTTP_1_1_REQUIRED: 0xd,
});

/**
 * An HTTP/2 failure with its protocol error code attached.
 *
 * Frame handlers throw this instead of a bare `Error` so callers can react to
 * the right HTTP/2 error code (PROTOCOL_ERROR, REFUSED_STREAM, ...).
 */
export class Http2Error extends Error {
  /**
   * @param {string} message
   * @param {number} [code]
   * @param {number} [streamId]
   */
  constructor(message, code = ERROR.INTERNAL_ERROR, streamId = 0) {
    super(message);
    this.name = 'Http2Error';
    this.code = code;
    this.streamId = streamId;
  }
}

/** @enum {number} */
export const SETTINGS = Object.freeze({
  HEADER_TABLE_SIZE: 0x1,
  ENABLE_PUSH: 0x2,
  MAX_CONCURRENT_STREAMS: 0x3,
  INITIAL_WINDOW_SIZE: 0x4,
  MAX_FRAME_SIZE: 0x5,
  MAX_HEADER_LIST_SIZE: 0x6,
});

/** RFC 7541 Appendix A. */
export const STATIC_TABLE = Object.freeze([
  [':authority', ''],
  [':method', 'GET'],
  [':method', 'POST'],
  [':path', '/'],
  [':path', '/index.html'],
  [':scheme', 'http'],
  [':scheme', 'https'],
  [':status', '200'],
  [':status', '204'],
  [':status', '206'],
  [':status', '304'],
  [':status', '400'],
  [':status', '404'],
  [':status', '500'],
  ['accept-charset', ''],
  ['accept-encoding', 'gzip, deflate'],
  ['accept-language', ''],
  ['accept-ranges', ''],
  ['accept', ''],
  ['access-control-allow-origin', ''],
  ['age', ''],
  ['allow', ''],
  ['authorization', ''],
  ['cache-control', ''],
  ['content-disposition', ''],
  ['content-encoding', ''],
  ['content-language', ''],
  ['content-length', ''],
  ['content-location', ''],
  ['content-range', ''],
  ['content-type', ''],
  ['cookie', ''],
  ['date', ''],
  ['etag', ''],
  ['expect', ''],
  ['expires', ''],
  ['from', ''],
  ['host', ''],
  ['if-match', ''],
  ['if-modified-since', ''],
  ['if-none-match', ''],
  ['if-range', ''],
  ['if-unmodified-since', ''],
  ['last-modified', ''],
  ['link', ''],
  ['location', ''],
  ['max-forwards', ''],
  ['proxy-authenticate', ''],
  ['proxy-authorization', ''],
  ['range', ''],
  ['referer', ''],
  ['refresh', ''],
  ['retry-after', ''],
  ['server', ''],
  ['set-cookie', ''],
  ['strict-transport-security', ''],
  ['transfer-encoding', ''],
  ['user-agent', ''],
  ['vary', ''],
  ['via', ''],
  ['www-authenticate', ''],
]);

const STATIC_INDEX = new Map();
for (let i = 0; i < STATIC_TABLE.length; i++) {
  STATIC_INDEX.set(`${STATIC_TABLE[i][0]}\0${STATIC_TABLE[i][1]}`, i + 1);
}

/** @param {number} value @param {number} prefix @param {number} pattern @param {Uint8Array} out */
function writePrefixed(value, prefix, pattern, out) {
  const max = (1 << prefix) - 1;
  if (value < max) {
    out.push(pattern | value);
    return;
  }
  out.push(pattern | max);
  let rest = value - max;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest = floor(rest / 128);
  }
  out.push(rest);
}

/** @param {number} value @param {number} prefix @param {Uint8Array} out */
function writeInt(value, prefix, out) {
  writePrefixed(value, prefix, 0, out);
}

/** @param {Uint8Array} data @param {number} offset @param {number} prefix */
function readInt(data, offset, prefix) {
  if (offset >= data.length) throw new Error('hpack: truncated integer');
  const max = (1 << prefix) - 1;
  let value = data[offset] & max;
  let cursor = offset + 1;
  if (value < max) return { value, offset: cursor };
  let shift = 0;
  for (;;) {
    if (cursor >= data.length) throw new Error('hpack: truncated integer');
    const byte = data[cursor++];
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) break;
    shift += 7;
    if (shift > 56) throw new Error('hpack: integer overflow');
  }
  return { value, offset: cursor };
}

/**
 * RFC 7541 Appendix B: the complete static Huffman code, indexed by symbol.
 * Each entry is `[code aligned to the LSB, length in bits]`; index 256 is EOS.
 */
export const HUFFMAN_TABLE = Object.freeze([
  [0x1ff8, 13], [0x7fffd8, 23], [0xfffffe2, 28], [0xfffffe3, 28],
  [0xfffffe4, 28], [0xfffffe5, 28], [0xfffffe6, 28], [0xfffffe7, 28],
  [0xfffffe8, 28], [0xffffea, 24], [0x3ffffffc, 30], [0xfffffe9, 28],
  [0xfffffea, 28], [0x3ffffffd, 30], [0xfffffeb, 28], [0xfffffec, 28],
  [0xfffffed, 28], [0xfffffee, 28], [0xfffffef, 28], [0xffffff0, 28],
  [0xffffff1, 28], [0xffffff2, 28], [0x3ffffffe, 30], [0xffffff3, 28],
  [0xffffff4, 28], [0xffffff5, 28], [0xffffff6, 28], [0xffffff7, 28],
  [0xffffff8, 28], [0xffffff9, 28], [0xffffffa, 28], [0xffffffb, 28],
  [0x14, 6], [0x3f8, 10], [0x3f9, 10], [0xffa, 12], [0x1ff9, 13],
  [0x15, 6], [0xf8, 8], [0x7fa, 11], [0x3fa, 10], [0x3fb, 10],
  [0xf9, 8], [0x7fb, 11], [0xfa, 8], [0x16, 6], [0x17, 6],
  [0x18, 6], [0x0, 5], [0x1, 5], [0x2, 5], [0x19, 6],
  [0x1a, 6], [0x1b, 6], [0x1c, 6], [0x1d, 6], [0x1e, 6],
  [0x1f, 6], [0x5c, 7], [0xfb, 8], [0x7ffc, 15], [0x20, 6],
  [0xffb, 12], [0x3fc, 10], [0x1ffa, 13], [0x21, 6], [0x5d, 7],
  [0x5e, 7], [0x5f, 7], [0x60, 7], [0x61, 7], [0x62, 7],
  [0x63, 7], [0x64, 7], [0x65, 7], [0x66, 7], [0x67, 7],
  [0x68, 7], [0x69, 7], [0x6a, 7], [0x6b, 7], [0x6c, 7],
  [0x6d, 7], [0x6e, 7], [0x6f, 7], [0x70, 7], [0x71, 7],
  [0x72, 7], [0xfc, 8], [0x73, 7], [0xfd, 8], [0x1ffb, 13],
  [0x7fff0, 19], [0x1ffc, 13], [0x3ffc, 14], [0x22, 6], [0x7ffd, 15],
  [0x3, 5], [0x23, 6], [0x4, 5], [0x24, 6], [0x5, 5],
  [0x25, 6], [0x26, 6], [0x27, 6], [0x6, 5], [0x74, 7],
  [0x75, 7], [0x28, 6], [0x29, 6], [0x2a, 6], [0x7, 5],
  [0x2b, 6], [0x76, 7], [0x2c, 6], [0x8, 5], [0x9, 5],
  [0x2d, 6], [0x77, 7], [0x78, 7], [0x79, 7], [0x7a, 7],
  [0x7b, 7], [0x7ffe, 15], [0x7fc, 11], [0x3ffd, 14], [0x1ffd, 13],
  [0xffffffc, 28], [0xfffe6, 20], [0x3fffd2, 22], [0xfffe7, 20],
  [0xfffe8, 20], [0x3fffd3, 22], [0x3fffd4, 22], [0x3fffd5, 22],
  [0x7fffd9, 23], [0x3fffd6, 22], [0x7fffda, 23], [0x7fffdb, 23],
  [0x7fffdc, 23], [0x7fffdd, 23], [0x7fffde, 23], [0xffffeb, 24],
  [0x7fffdf, 23], [0xffffec, 24], [0xffffed, 24], [0x3fffd7, 22],
  [0x7fffe0, 23], [0xffffee, 24], [0x7fffe1, 23], [0x7fffe2, 23],
  [0x7fffe3, 23], [0x7fffe4, 23], [0x1fffdc, 21], [0x3fffd8, 22],
  [0x7fffe5, 23], [0x3fffd9, 22], [0x7fffe6, 23], [0x7fffe7, 23],
  [0xffffef, 24], [0x3fffda, 22], [0x1fffdd, 21], [0xfffe9, 20],
  [0x3fffdb, 22], [0x3fffdc, 22], [0x7fffe8, 23], [0x7fffe9, 23],
  [0x1fffde, 21], [0x7fffea, 23], [0x3fffdd, 22], [0x3fffde, 22],
  [0xfffff0, 24], [0x1fffdf, 21], [0x3fffdf, 22], [0x7fffeb, 23],
  [0x7fffec, 23], [0x1fffe0, 21], [0x1fffe1, 21], [0x3fffe0, 22],
  [0x1fffe2, 21], [0x7fffed, 23], [0x3fffe1, 22], [0x7fffee, 23],
  [0x7fffef, 23], [0xfffea, 20], [0x3fffe2, 22], [0x3fffe3, 22],
  [0x3fffe4, 22], [0x7ffff0, 23], [0x3fffe5, 22], [0x3fffe6, 22],
  [0x7ffff1, 23], [0x3ffffe0, 26], [0x3ffffe1, 26], [0xfffeb, 20],
  [0x7fff1, 19], [0x3fffe7, 22], [0x7ffff2, 23], [0x3fffe8, 22],
  [0x1ffffec, 25], [0x3ffffe2, 26], [0x3ffffe3, 26], [0x3ffffe4, 26],
  [0x7ffffde, 27], [0x7ffffdf, 27], [0x3ffffe5, 26], [0xfffff1, 24],
  [0x1ffffed, 25], [0x7fff2, 19], [0x1fffe3, 21], [0x3ffffe6, 26],
  [0x7ffffe0, 27], [0x7ffffe1, 27], [0x3ffffe7, 26], [0x7ffffe2, 27],
  [0xfffff2, 24], [0x1fffe4, 21], [0x1fffe5, 21], [0x3ffffe8, 26],
  [0x3ffffe9, 26], [0xffffffd, 28], [0x7ffffe3, 27], [0x7ffffe4, 27],
  [0x7ffffe5, 27], [0xfffec, 20], [0xfffff3, 24], [0xfffed, 20],
  [0x1fffe6, 21], [0x3fffe9, 22], [0x1fffe7, 21], [0x1fffe8, 21],
  [0x7ffff3, 23], [0x3fffea, 22], [0x3fffeb, 22], [0x1ffffee, 25],
  [0x1ffffef, 25], [0xfffff4, 24], [0xfffff5, 24], [0x3ffffea, 26],
  [0x7ffff4, 23], [0x3ffffeb, 26], [0x7ffffe6, 27], [0x3ffffec, 26],
  [0x3ffffed, 26], [0x7ffffe7, 27], [0x7ffffe8, 27], [0x7ffffe9, 27],
  [0x7ffffea, 27], [0x7ffffeb, 27], [0xffffffe, 28], [0x7ffffec, 27],
  [0x7ffffed, 27], [0x7ffffee, 27], [0x7ffffef, 27], [0x7fffff0, 27],
  [0x3ffffee, 26], [0x3fffffff, 30],
]);

const HUFFMAN_CODES = Uint32Array.from(HUFFMAN_TABLE, (entry) => entry[0]);
const HUFFMAN_LENGTHS = Uint8Array.from(HUFFMAN_TABLE, (entry) => entry[1]);
const HUFFMAN_EOS = 256;
const HUFFMAN_LOOKUP = new Map();
for (let symbol = 0; symbol < HUFFMAN_TABLE.length; symbol++) {
  HUFFMAN_LOOKUP.set(`${HUFFMAN_LENGTHS[symbol]}:${HUFFMAN_CODES[symbol]}`, symbol);
}

/**
 * Huffman-encode octets with the RFC 7541 Appendix B code. Padding uses the
 * most significant bits of EOS (all ones). The EOS symbol itself is never
 * emitted: encoded strings cannot contain it.
 *
 * @param {Uint8Array|number[]|string} input
 * @returns {Uint8Array}
 */
export function huffmanEncode(input) {
  const bytes = typeof input === 'string' ? utf8Encode(input) : toBytes(input);
  const out = [];
  let current = 0;
  let filled = 0;
  const put = (bit) => {
    current = (current << 1) | bit;
    if (++filled === 8) {
      out.push(current & 0xff);
      current = 0;
      filled = 0;
    }
  };
  for (const byte of bytes) {
    const code = HUFFMAN_CODES[byte];
    const length = HUFFMAN_LENGTHS[byte];
    for (let i = length - 1; i >= 0; i--) put((code >>> i) & 1);
  }
  for (; filled > 0; put(1)) { /* EOS prefix padding */ }
  return Uint8Array.from(out);
}

/**
 * Decode a Huffman-coded octet sequence, strictly validating EOS, padding and
 * truncation. A partial code at the end is padding only when it is at most 7
 * ones - the most significant bits of the EOS code.
 *
 * @param {Uint8Array|number[]} bits
 * @returns {Uint8Array}
 */
export function huffmanDecode(bits) {
  const data = toBytes(bits);
  const out = [];
  let code = 0;
  let length = 0;
  for (const byte of data) {
    for (let shift = 7; shift >= 0; shift--) {
      code = (code << 1) | ((byte >>> shift) & 1);
      length++;
      if (length > HUFFMAN_LENGTHS[HUFFMAN_EOS]) {
        throw new Error('hpack: invalid Huffman code');
      }
      const symbol = HUFFMAN_LOOKUP.get(`${length}:${code}`);
      if (symbol === undefined) continue;
      if (symbol === HUFFMAN_EOS) throw new Error('hpack: EOS symbol in Huffman-coded string');
      out.push(symbol);
      code = 0;
      length = 0;
    }
  }
  if (length > 7) throw new Error('hpack: Huffman padding is longer than 7 bits');
  if (length && code !== (1 << length) - 1) {
    throw new Error('hpack: invalid Huffman padding');
  }
  return Uint8Array.from(out);
}

/**
 * @param {string} text
 * @param {Uint8Array} out
 * @param {boolean} [huffman]
 */
function writeString(text, out, huffman = false) {
  const bytes = huffman ? huffmanEncode(text) : utf8Encode(text);
  writePrefixed(bytes.length, 7, huffman ? 0x80 : 0, out);
  for (const byte of bytes) out.push(byte);
}

/**
 * @param {Uint8Array} data
 * @param {number} offset
 * @param {boolean} [huffman] when false, the H flag is rejected (legacy API)
 */
function readString(data, offset, huffman = false) {
  if (offset >= data.length) throw new Error('hpack: truncated string');
  if (data[offset] & 0x80) {
    if (!huffman) {
      throw new Error('hpack: Huffman-coded strings are not supported by this encoder');
    }
    const { value, offset: next } = readInt(data, offset, 7);
    const end = next + value;
    if (end > data.length) throw new Error('hpack: truncated string bytes');
    return { value: utf8Decode(huffmanDecode(data.subarray(next, end))), offset: end };
  }
  const { value, offset: next } = readInt(data, offset, 7);
  const end = next + value;
  if (end > data.length) throw new Error('hpack: truncated string bytes');
  return { value: utf8Decode(data.subarray(next, end)), offset: end };
}

/**
 * Encode one HPACK string literal, including the H flag.
 * @param {string} text @param {boolean} [huffman]
 * @returns {Uint8Array}
 */
export function encodeHpackString(text, huffman = true) {
  const out = [];
  writeString(text, out, huffman);
  return Uint8Array.from(out);
}

/**
 * Decode one HPACK string literal; the H flag in the first octet selects raw
 * or Huffman decoding.
 * @param {Uint8Array} data @param {number} [offset]
 * @returns {{value: string, offset: number}}
 */
export function decodeHpackString(data, offset = 0) {
  return readString(toBytes(data), offset, true);
}

/** HPACK dynamic table with insertion and eviction. */
export class HeaderTable {
  /** @param {number} [maxSize] */
  constructor(maxSize = 4096) {
    this.maxSize = maxSize;
    this.size = 0;
    /** @type {[string, string][]} newest first */
    this.entries = [];
    this.encoder = [];
    this.decoder = [];
  }

  /** @param {string} name @param {string} value */
  add(name, value) {
    this.entries.unshift([name, value]);
    this.size += name.length + value.length + 32;
    while (this.size > this.maxSize && this.entries.length) {
      const [n, v] = this.entries.pop();
      this.size -= n.length + v.length + 32;
    }
  }

  /** @param {number} index @returns {[string, string]|null} */
  get(index) {
    if (index <= 0) return null;
    if (index <= STATIC_TABLE.length) return STATIC_TABLE[index - 1];
    const dynamic = index - STATIC_TABLE.length - 1;
    return this.entries[dynamic] || null;
  }

  /** @param {number} index @param {number} prefix @param {Uint8Array} out */
  writeIndex(index, prefix, out) {
    writePrefixed(index, prefix, 0x80, out);
  }

  /**
   * @param {string} name @param {string} value @param {Uint8Array} out
   * @param {boolean} [index]
   * @param {boolean} [huffman]
   */
  encode(name, value, out, index = true, huffman = false) {
    const exact = STATIC_INDEX.get(`${name}\0${value}`);
    if (exact) {
      this.writeIndex(exact, 7, out);
      return;
    }
    const dynamicExact = this.entries.findIndex(([n, v]) => n === name && v === value);
    if (dynamicExact >= 0) {
      this.writeIndex(STATIC_TABLE.length + 1 + dynamicExact, 7, out);
      return;
    }
    let nameIndex = 0;
    for (let i = 0; i < STATIC_TABLE.length; i++) {
      if (STATIC_TABLE[i][0] === name) { nameIndex = i + 1; break; }
    }
    if (!nameIndex) {
      const dynamicName = this.entries.findIndex(([n]) => n === name);
      if (dynamicName >= 0) nameIndex = STATIC_TABLE.length + 1 + dynamicName;
    }
    if (index) {
      writePrefixed(nameIndex, 6, 0x40, out);
      if (!nameIndex) writeString(name, out, huffman);
      writeString(value, out, huffman);
      this.add(name, value);
    } else {
      writePrefixed(nameIndex, 4, 0x00, out);
      if (!nameIndex) writeString(name, out, huffman);
      writeString(value, out, huffman);
    }
  }

  /**
   * @param {Uint8Array} data @param {number} offset
   * @param {boolean} [huffman]
   */
  decode(data, offset, huffman = false) {
    if (offset >= data.length) throw new Error('hpack: empty header block');
    const byte = data[offset];
    if (byte & 0x80) {
      const { value, offset: next } = readInt(data, offset, 7);
      const entry = this.get(value);
      if (!entry) throw new Error(`hpack: invalid index ${value}`);
      return { name: entry[0], value: entry[1], offset: next };
    }
    if (byte & 0x40) {
      const { value: index, offset: next } = readInt(data, offset, 6);
      let name;
      let cursor = next;
      if (index === 0) ({ value: name, offset: cursor } = readString(data, cursor, huffman));
      else {
        const entry = this.get(index);
        if (!entry) throw new Error(`hpack: invalid name index ${index}`);
        name = entry[0];
      }
      const parsed = readString(data, cursor, huffman);
      this.add(name, parsed.value);
      return { name, value: parsed.value, offset: parsed.offset };
    }
    const prefix = byte & 0x20 ? 5 : 4;
    const { value: index, offset: next } = readInt(data, offset, prefix);
    let name;
    let cursor = next;
    if (index === 0) ({ value: name, offset: cursor } = readString(data, cursor, huffman));
    else {
      const entry = this.get(index);
      if (!entry) throw new Error(`hpack: invalid name index ${index}`);
      name = entry[0];
    }
    const parsed = readString(data, cursor, huffman);
    return { name, value: parsed.value, offset: parsed.offset };
  }
}

/**
 * @param {Record<string, string|string[]>|Array<[string,string]>} headers
 * @param {HeaderTable} [table]
 * @param {{huffman?: boolean}} [options] omitted keeps the legacy raw-literal
 *   API; when supplied, Huffman coding is on unless `huffman: false`.
 * @returns {Uint8Array}
 */
export function encodeHeaders(headers, table = new HeaderTable(), options = null) {
  const out = [];
  const huffman = options ? options.huffman !== false : false;
  const list = Array.isArray(headers)
    ? headers
    : Object.entries(headers).flatMap(([name, value]) =>
      Array.isArray(value) ? value.map((item) => [name, String(item)]) : [[name, String(value)]]);
  // Pseudo-headers precede ordinary headers.
  const ordered = list.filter(([name]) => name.startsWith(':')).concat(list.filter(([name]) => !name.startsWith(':')));
  for (const [name, value] of ordered) {
    table.encode(String(name).toLowerCase(), String(value), out, true, huffman);
  }
  return Uint8Array.from(out);
}

/**
 * @param {Uint8Array} block
 * @param {HeaderTable} [table]
 * @param {{huffman?: boolean}} [options] omitted keeps the legacy raw-literal
 *   API; when supplied, the H flag is honoured (the `huffman` property only
 *   affects encoding and is ignored here).
 * @returns {[string, string][]}
 */
export function decodeHeaders(block, table = new HeaderTable(), options = null) {
  const data = toBytes(block);
  const allowHuffman = options !== null;
  const result = [];
  let offset = 0;
  while (offset < data.length) {
    const entry = table.decode(data, offset, allowHuffman);
    result.push([entry.name, entry.value]);
    offset = entry.offset;
  }
  return result;
}

/** @param {Array<[string,string]>} entries @returns {Record<string, string|string[]>} */
export function headersToObject(entries) {
  const out = Object.create(null);
  for (const [name, value] of entries) {
    if (name === 'set-cookie') {
      if (!out[name]) out[name] = [];
      /** @type {string[]} */ (out[name]).push(value);
    } else {
      out[name] = value;
    }
  }
  return out;
}

/** @param {number} type @param {number} flags @param {number} streamId @param {Uint8Array} [payload] */
export function encodeFrame(type, flags, streamId, payload = new Uint8Array(0)) {
  const body = toBytes(payload);
  if (body.length > 0xffffff) throw new RangeError('http2: frame exceeds 24-bit length');
  const out = new Uint8Array(9 + body.length);
  out[0] = (body.length >>> 16) & 0xff;
  out[1] = (body.length >>> 8) & 0xff;
  out[2] = body.length & 0xff;
  out[3] = type & 0xff;
  out[4] = flags & 0xff;
  out[5] = (streamId >>> 24) & 0x7f;
  out[6] = (streamId >>> 16) & 0xff;
  out[7] = (streamId >>> 8) & 0xff;
  out[8] = streamId & 0xff;
  out.set(body, 9);
  return out;
}

/** @param {Uint8Array} buffer @param {number} [maxFrameSize] */
export function decodeFrame(buffer, maxFrameSize = 16384) {
  const data = toBytes(buffer);
  if (data.length < 9) throw new Error('http2: truncated frame header');
  const length = (data[0] << 16) | (data[1] << 8) | data[2];
  if (length > maxFrameSize) throw new Error(`http2: frame length ${length} exceeds ${maxFrameSize}`);
  if (data.length < 9 + length) throw new Error('http2: truncated frame payload');
  return {
    length,
    type: data[3],
    flags: data[4],
    streamId: ((data[5] & 0x7f) << 24) | (data[6] << 16) | (data[7] << 8) | data[8],
    payload: data.subarray(9, 9 + length),
    bytes: 9 + length,
  };
}

/**
 * Encode a complete PUSH_PROMISE frame (RFC 9113 §6.6). The PADDED flag is set
 * by default; `padding` controls the number of trailing zero octets.
 *
 * @param {number} parentStreamId
 * @param {number} promisedStreamId
 * @param {Record<string, string|string[]>|Array<[string,string]>} headers
 * @param {{padding?: number, padded?: boolean, table?: HeaderTable,
 *   huffman?: boolean}} [options]
 * @returns {Uint8Array}
 */
export function encodePushPromise(parentStreamId, promisedStreamId, headers, options = {}) {
  if (!Number.isInteger(promisedStreamId) || promisedStreamId <= 0
    || promisedStreamId > 0x7fffffff || promisedStreamId % 2 !== 0) {
    throw new Error('http2: invalid promised stream id');
  }
  const padding = options.padding == null ? 0 : options.padding;
  if (!Number.isInteger(padding) || padding < 0 || padding > 255) {
    throw new Error('http2: PUSH_PROMISE padding must be between 0 and 255');
  }
  const padded = options.padded !== false;
  const flags = FLAG.END_HEADERS | (padded ? FLAG.PADDED : 0);
  const table = options.table || new HeaderTable();
  const block = encodeHeaders(headers, table, { huffman: options.huffman !== false });
  const payload = new Uint8Array((padded ? 1 : 0) + 4 + block.length + padding);
  let offset = 0;
  if (padded) payload[offset++] = padding;
  payload[offset++] = (promisedStreamId >>> 24) & 0x7f;
  payload[offset++] = (promisedStreamId >>> 16) & 0xff;
  payload[offset++] = (promisedStreamId >>> 8) & 0xff;
  payload[offset++] = promisedStreamId & 0xff;
  payload.set(block, offset);
  return encodeFrame(FRAME.PUSH_PROMISE, flags, parentStreamId, payload);
}

/**
 * Decode a PUSH_PROMISE payload after its frame header has been read.
 *
 * @param {Uint8Array} payload
 * @param {number} flags
 * @param {HeaderTable} [table]
 * @param {{huffman?: boolean}} [options] reserved for symmetry; the H flag is
 *   always honoured while decoding.
 * @returns {{promisedStreamId: number, headers: [string,string][],
 *   block: Uint8Array, padding: number}}
 */
export function decodePushPromise(payload, flags, table = new HeaderTable(), options = {}) {
  const data = toBytes(payload);
  let padding = 0;
  let offset = 0;
  let end = data.length;
  if (flags & FLAG.PADDED) {
    if (data.length < 1) throw new Error('http2: truncated PUSH_PROMISE padding');
    padding = data[offset++];
    end -= padding;
    if (end < offset + 4) throw new Error('http2: PUSH_PROMISE padding exceeds payload');
  }
  if (end - offset < 4) throw new Error('http2: truncated PUSH_PROMISE');
  const promisedStreamId = (((data[offset] & 0x7f) << 24) | (data[offset + 1] << 16) |
    (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
  offset += 4;
  if (!promisedStreamId || promisedStreamId > 0x7fffffff || promisedStreamId % 2 !== 0) {
    throw new Error('http2: invalid promised stream id');
  }
  const block = data.subarray(offset, end);
  const headers = decodeHeaders(block, table, {});
  return { promisedStreamId, headers, block, padding };
}

/** @param {Array<[number, number]>} settings */
export function encodeSettings(settings = []) {
  const out = new Uint8Array(settings.length * 6);
  let offset = 0;
  for (const [id, value] of settings) {
    out[offset++] = (id >>> 8) & 0xff;
    out[offset++] = id & 0xff;
    out[offset++] = (value >>> 24) & 0xff;
    out[offset++] = (value >>> 16) & 0xff;
    out[offset++] = (value >>> 8) & 0xff;
    out[offset++] = value & 0xff;
  }
  return out;
}

/** @param {Uint8Array} payload */
export function decodeSettings(payload) {
  const data = toBytes(payload);
  if (data.length % 6) throw new Error('http2: SETTINGS payload is not a multiple of 6');
  const out = [];
  for (let offset = 0; offset < data.length; offset += 6) {
    const id = (data[offset] << 8) | data[offset + 1];
    const value = ((data[offset + 2] << 24) | (data[offset + 3] << 16) |
      (data[offset + 4] << 8) | data[offset + 5]) >>> 0;
    out.push([id, value]);
  }
  return out;
}

/** @param {number} streamId @param {number} errorCode */
export function encodeRstStream(streamId, errorCode = ERROR.NO_ERROR) {
  return encodeFrame(FRAME.RST_STREAM, 0, streamId, Uint8Array.of(
    (errorCode >>> 24) & 0xff, (errorCode >>> 16) & 0xff,
    (errorCode >>> 8) & 0xff, errorCode & 0xff));
}

/** @param {number} streamId @param {number} increment */
export function encodeWindowUpdate(streamId, increment) {
  const value = increment & 0x7fffffff;
  return encodeFrame(FRAME.WINDOW_UPDATE, 0, streamId, Uint8Array.of(
    (value >>> 24) & 0xff, (value >>> 16) & 0xff,
    (value >>> 8) & 0xff, value & 0xff));
}

/** @param {number} lastStreamId @param {number} errorCode @param {Uint8Array|string} [debug] */
export function encodeGoAway(lastStreamId, errorCode = ERROR.NO_ERROR, debug = new Uint8Array(0)) {
  const text = typeof debug === 'string' ? utf8Encode(debug) : toBytes(debug);
  const out = new Uint8Array(8 + text.length);
  out[0] = (lastStreamId >>> 24) & 0x7f;
  out[1] = (lastStreamId >>> 16) & 0xff;
  out[2] = (lastStreamId >>> 8) & 0xff;
  out[3] = lastStreamId & 0xff;
  out[4] = (errorCode >>> 24) & 0xff;
  out[5] = (errorCode >>> 16) & 0xff;
  out[6] = (errorCode >>> 8) & 0xff;
  out[7] = errorCode & 0xff;
  out.set(text, 8);
  return encodeFrame(FRAME.GOAWAY, 0, 0, out);
}

/** @param {Uint8Array} payload */
export function decodeGoAway(payload) {
  const data = toBytes(payload);
  if (data.length < 8) throw new Error('http2: truncated GOAWAY');
  return {
    lastStreamId: ((data[0] & 0x7f) << 24) | (data[1] << 16) | (data[2] << 8) | data[3],
    errorCode: ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0,
    debug: data.subarray(8),
  };
}

/**
 * One HTTP/2 stream.
 *
 * Emits `headers`, `data`, `end`, `error` and `close`. Server streams call
 * `respond()`; client streams read `response`.
 */
export class Http2Stream extends EventEmitter {
  /**
   * @param {Http2Connection} connection
   * @param {number} id
   * @param {boolean} local
   */
  constructor(connection, id, local) {
    super();
    this.connection = connection;
    this.id = id;
    this.local = local;
    this.state = local ? 'open' : 'half-closed-remote';
    this.headers = [];
    this.trailers = [];
    this.body = [];
    this.response = null;
    this.errorCode = 0;
    this.closed = false;
  }

  /** @param {Uint8Array} chunk */
  push(chunk) {
    this.body.push(toBytes(chunk));
    this.emit('data', toBytes(chunk));
    return this;
  }

  /** @param {Array<[string,string]>} [trailers] */
  end(trailers) {
    if (this.closed) return this;
    if (trailers && trailers.length) this.connection._sendHeaders(this.id, trailers, FLAG.END_STREAM | FLAG.END_HEADERS);
    else this.connection._sendFrame(FRAME.DATA, FLAG.END_STREAM, this.id, new Uint8Array(0));
    this.state = this.local ? 'closed' : 'half-closed-local';
    this.closed = true;
    this.emit('end');
    this.emit('close');
    return this;
  }

  /** @param {Uint8Array|string} chunk */
  write(chunk) {
    if (this.closed) throw new Error('http2: stream is closed');
    const data = typeof chunk === 'string' ? utf8Encode(chunk) : toBytes(chunk);
    this.connection._sendData(this.id, data, 0);
    return this;
  }

  /**
   * Server response helper.
   * @param {Record<string, string|string[]>|Array<[string,string]>} headers
   * @param {Uint8Array|string} [body]
   */
  respond(headers, body) {
    const entries = Array.isArray(headers) ? headers : Object.entries(headers);
    this.response = headersToObject(entries);
    this.connection._sendHeaders(this.id, entries, body == null ? FLAG.END_HEADERS : FLAG.END_HEADERS);
    if (body != null) {
      const data = typeof body === 'string' ? utf8Encode(body) : toBytes(body);
      this.connection._sendData(this.id, data, FLAG.END_STREAM);
      this.closed = true;
      this.state = 'closed';
    }
    return this;
  }

  /**
   * Send a PUSH_PROMISE on this (peer-initiated) stream. Server-only. Returns
   * the promised stream, on which `respondPush()` can send the response.
   *
   * @param {Record<string, string|string[]>|Array<[string,string]>} headers
   * @param {{promisedStreamId?: number, padding?: number, padded?: boolean,
   *   huffman?: boolean}} [options]
   * @returns {Http2Stream}
   */
  promise(headers, options = {}) {
    return this.connection.pushPromise(this.id, headers, options);
  }

  /**
   * Send the response for a promised stream. This is the same wire operation
   * as `respond()`; the alias documents the push lifecycle.
   * @param {Record<string, string|string[]>|Array<[string,string]>} headers
   * @param {Uint8Array|string} [body]
   */
  respondPush(headers, body) {
    return this.respond(headers, body);
  }

  /** @param {number} code @param {string} [message] */
  reset(code = ERROR.CANCEL, message = '') {
    this.connection._sendFrame(FRAME.RST_STREAM, 0, this.id, encodeRstPayload(code));
    this.errorCode = code;
    this.closed = true;
    this.state = 'closed';
    this.emit('error', new Error(message || `http2: stream reset (${code})`));
    return this;
  }
}

/**
 * @param {Array<[number, number]>} settings @param {number} id
 * @param {number} fallback
 */
function settingValue(settings, id, fallback) {
  for (const [key, value] of settings) if (key === id) return value;
  return fallback;
}

/** @param {number} code */
function encodeRstPayload(code) {
  return Uint8Array.of((code >>> 24) & 0xff, (code >>> 16) & 0xff, (code >>> 8) & 0xff, code & 0xff);
}

/** RFC 9113 §3.4 client connection preface. */
const CLIENT_PREFACE = utf8Encode('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');

/**
 * HTTP/2 connection over a byte sink.
 *
 * @param {{
 *   transport: {write: (bytes: Uint8Array) => any},
 *   role?: 'client'|'server',
 *   settings?: Array<[number, number]>,
 *   tableSize?: number,
 *   huffman?: boolean,
 *   onPush?: (event: {parentStream: Http2Stream, promisedStream: Http2Stream,
 *     headers: [string,string][]}) => void,
 * }} options
 */
export class Http2Connection extends EventEmitter {
  constructor(options) {
    super();
    if (!options || !options.transport || typeof options.transport.write !== 'function') {
      throw new TypeError('http2: transport.write(bytes) is required');
    }
    this.transport = options.transport;
    this.role = options.role === 'server' ? 'server' : 'client';
    this.localSettings = options.settings || [];
    this.remoteSettings = [];
    this.encoderTable = new HeaderTable(options.tableSize || 4096);
    this.decoderTable = new HeaderTable(options.tableSize || 4096);
    this.streams = new Map();
    this._buffer = new Uint8Array(0);
    this._nextStreamId = this.role === 'client' ? 1 : 2;
    this._lastRemoteStreamId = 0;
    this._headersFragment = null;
    this._window = 65535;
    this._peerWindow = 65535;
    this._maxFrameSize = 16384;
    this._closed = false;
    this._started = false;
    this._prefaceSeen = this.role === 'client';
    this._huffman = options.huffman !== false;
    this.onPush = typeof options.onPush === 'function' ? options.onPush : null;
    this._localPushEnabled = settingValue(this.localSettings, SETTINGS.ENABLE_PUSH, 1) !== 0;
    this._peerPushEnabled = true;
    this._localMaxConcurrentStreams = settingValue(
      this.localSettings, SETTINGS.MAX_CONCURRENT_STREAMS, Infinity);
    this._peerMaxConcurrentStreams = Infinity;
    this._nextPushStreamId = 2;
    this._lastRemotePushStreamId = 0;
  }

  /** @param {number} code @param {string} message @param {number} [streamId] */
  _connectionError(code, message, streamId = 0) {
    this.close(code, message);
    throw new Http2Error(message, code, streamId);
  }

  /** @param {number} streamId @param {number} code @param {string} message */
  _streamError(streamId, code, message) {
    this._sendFrame(FRAME.RST_STREAM, 0, streamId, encodeRstPayload(code));
    throw new Http2Error(message, code, streamId);
  }

  /** @returns {number} */
  _activeStreamCount() {
    let count = 0;
    for (const stream of this.streams.values()) {
      if (!stream.closed && stream.state !== 'closed') count++;
    }
    return count;
  }

  /** Send the connection preface and SETTINGS. */
  start() {
    if (this._started) return this;
    this._started = true;
    if (this.role === 'client') this.transport.write(CLIENT_PREFACE);
    this._sendFrame(FRAME.SETTINGS, 0, 0, encodeSettings(this.localSettings));
    return this;
  }

  /** @param {Uint8Array} bytes */
  receive(bytes) {
    const chunk = toBytes(bytes);
    const merged = new Uint8Array(this._buffer.length + chunk.length);
    merged.set(this._buffer, 0);
    merged.set(chunk, this._buffer.length);
    this._buffer = merged;
    if (!this._prefaceSeen) {
      if (this._buffer.length < CLIENT_PREFACE.length) return this;
      if (!bytesEqual(this._buffer.subarray(0, CLIENT_PREFACE.length), CLIENT_PREFACE)) {
        throw new Error('http2: invalid client connection preface');
      }
      this._buffer = this._buffer.subarray(CLIENT_PREFACE.length);
      this._prefaceSeen = true;
    }
    for (;;) {
      if (this._buffer.length < 9) break;
      const length = (this._buffer[0] << 16) | (this._buffer[1] << 8) | this._buffer[2];
      if (this._buffer.length < 9 + length) break;
      const frame = decodeFrame(this._buffer, max(this._maxFrameSize, length));
      this._buffer = this._buffer.subarray(frame.bytes);
      this._handleFrame(frame);
    }
    return this;
  }

  /** @param {Record<string, string|string[]>|Array<[string,string]>} headers */
  request(headers, options = {}) {
    if (this.role !== 'client') throw new Error('http2: request() is client-only');
    const id = this._nextStreamId;
    this._nextStreamId += 2;
    const stream = new Http2Stream(this, id, true);
    this.streams.set(id, stream);
    const entries = Array.isArray(headers) ? headers : Object.entries(headers);
    const body = options.body;
    const flags = FLAG.END_HEADERS | (body == null && options.endStream !== false ? FLAG.END_STREAM : 0);
    this._sendHeaders(id, entries, flags);
    if (body != null) {
      const data = typeof body === 'string' ? utf8Encode(body) : toBytes(body);
      this._sendData(id, data, options.endStream === false ? 0 : FLAG.END_STREAM);
    }
    return stream;
  }

  /**
   * Send a PUSH_PROMISE on an existing peer-initiated stream (server only).
   * The returned stream is the promised stream; respond on it with
   * `respondPush()`.
   *
   * @param {number} parentStreamId
   * @param {Record<string, string|string[]>|Array<[string,string]>} headers
   * @param {{promisedStreamId?: number, padding?: number, padded?: boolean,
   *   huffman?: boolean}} [options]
   * @returns {Http2Stream}
   */
  pushPromise(parentStreamId, headers, options = {}) {
    if (this.role !== 'server') {
      throw new Http2Error('http2: PUSH_PROMISE is server-only', ERROR.PROTOCOL_ERROR, parentStreamId);
    }
    if (!this._peerPushEnabled) {
      throw new Http2Error('http2: peer has ENABLE_PUSH disabled', ERROR.PROTOCOL_ERROR, parentStreamId);
    }
    const parent = this.streams.get(Number(parentStreamId));
    if (!parent) {
      throw new Http2Error(`http2: unknown parent stream ${parentStreamId}`,
        ERROR.PROTOCOL_ERROR, parentStreamId);
    }
    if (parent.local || parent.closed) {
      throw new Http2Error(`http2: cannot push on stream ${parentStreamId}`,
        ERROR.STREAM_CLOSED, parentStreamId);
    }
    const promisedId = options.promisedStreamId == null ? this._nextPushStreamId : options.promisedStreamId;
    this._validatePromisedId(promisedId, true);
    if (this._activeStreamCount() >= this._peerMaxConcurrentStreams) {
      throw new Http2Error('http2: max concurrent streams reached', ERROR.REFUSED_STREAM, promisedId);
    }
    const padding = options.padding == null ? 0 : options.padding;
    const padded = options.padded !== false;
    const preludeLength = (padded ? 1 : 0) + 4;
    if (!Number.isInteger(padding) || padding < 0 || padding > 255
      || preludeLength + padding >= this._maxFrameSize) {
      throw new Http2Error('http2: invalid PUSH_PROMISE padding', ERROR.FRAME_SIZE_ERROR, promisedId);
    }
    const stream = this._reservePromisedStream(promisedId, parent);
    const prelude = new Uint8Array(preludeLength);
    let at = 0;
    if (padded) prelude[at++] = padding;
    prelude[at++] = (promisedId >>> 24) & 0x7f;
    prelude[at++] = (promisedId >>> 16) & 0xff;
    prelude[at++] = (promisedId >>> 8) & 0xff;
    prelude[at++] = promisedId & 0xff;
    const entries = Array.isArray(headers) ? headers : Object.entries(headers);
    const block = encodeHeaders(entries, this.encoderTable, { huffman: this._huffman });
    const suffix = padded ? new Uint8Array(padding) : new Uint8Array(0);
    this._sendHeaderBlock(FRAME.PUSH_PROMISE, parentStreamId, block,
      FLAG.END_HEADERS | (padded ? FLAG.PADDED : 0), prelude, suffix);
    return stream;
  }

  /** @param {number} id @param {boolean} outbound */
  _validatePromisedId(id, outbound = false) {
    const last = outbound ? this._nextPushStreamId - 2 : this._lastRemotePushStreamId;
    if (!Number.isInteger(id) || id <= 0 || id > 0x7fffffff || !(id % 2 === 0)
      || id <= last || this.streams.has(id)) {
      const message = `http2: invalid promised stream id ${id}`;
      if (outbound) throw new Http2Error(message, ERROR.PROTOCOL_ERROR, id);
      this._streamError(id, ERROR.PROTOCOL_ERROR, message);
    }
  }

  /** @param {number} id @param {Http2Stream} parent */
  _reservePromisedStream(id, parent) {
    const stream = new Http2Stream(this, id, true);
    stream.promised = true;
    stream.parentId = parent.id;
    this.streams.set(id, stream);
    this._nextPushStreamId = id + 2;
    return stream;
  }

  /** @param {number} id @returns {Http2Stream|undefined} */
  stream(id) {
    return this.streams.get(Number(id));
  }

  close(errorCode = ERROR.NO_ERROR, message = '') {
    if (this._closed) return this;
    this._closed = true;
    this._sendFrame(FRAME.GOAWAY, 0, 0, encodeGoAwayPayload(this._lastRemoteStreamId, errorCode, message));
    this.emit('close', { errorCode, message });
    return this;
  }

  _sendFrame(type, flags, streamId, payload = new Uint8Array(0)) {
    if (this._closed && type !== FRAME.GOAWAY) return 0;
    const frame = encodeFrame(type, flags, streamId, payload);
    this.transport.write(frame);
    return frame.length;
  }

  _sendData(streamId, data, flags) {
    const bytes = toBytes(data);
    let offset = 0;
    while (offset < bytes.length || (offset === 0 && bytes.length === 0)) {
      const size = min(this._maxFrameSize, bytes.length - offset);
      const end = offset + size >= bytes.length;
      this._sendFrame(FRAME.DATA, end ? flags : 0, streamId, bytes.subarray(offset, offset + size));
      this._peerWindow -= size;
      offset += size;
      if (bytes.length === 0) break;
    }
    return bytes.length;
  }

  _sendHeaders(streamId, entries, flags) {
    const block = encodeHeaders(entries, this.encoderTable, { huffman: this._huffman });
    this._sendHeaderBlock(FRAME.HEADERS, streamId, block, flags);
    return block.length;
  }

  /**
   * Write a header block, splitting it across CONTINUATION frames. `prelude`
   * (PUSH_PROMISE pad length and promised id) and `suffix` (PUSH_PROMISE
   * padding) both belong to the first frame; CONTINUATION frames carry only
   * header-block bytes.
   */
  _sendHeaderBlock(type, streamId, block, flags,
    prelude = new Uint8Array(0), suffix = new Uint8Array(0)) {
    const firstCapacity = this._maxFrameSize - prelude.length - suffix.length;
    if (firstCapacity <= 0) throw new Http2Error('http2: header block does not fit in a frame',
      ERROR.FRAME_SIZE_ERROR, streamId);
    if (block.length <= firstCapacity) {
      this._sendFrame(type, flags, streamId, concatBytes(prelude, block, suffix));
      return block.length;
    }
    const firstChunk = block.subarray(0, firstCapacity);
    this._sendFrame(type, flags & ~FLAG.END_HEADERS, streamId,
      concatBytes(prelude, firstChunk, suffix));
    let offset = firstChunk.length;
    while (offset < block.length) {
      const chunk = block.subarray(offset, min(offset + this._maxFrameSize, block.length));
      offset += chunk.length;
      const last = offset >= block.length;
      this._sendFrame(FRAME.CONTINUATION, last ? (flags & FLAG.END_HEADERS) : 0, streamId, chunk);
    }
    return block.length;
  }

  _handleFrame(frame) {
    switch (frame.type) {
      case FRAME.SETTINGS:
        this._handleSettings(frame);
        break;
      case FRAME.HEADERS:
        this._handleHeaders(frame);
        break;
      case FRAME.CONTINUATION:
        this._handleContinuation(frame);
        break;
      case FRAME.DATA:
        this._handleData(frame);
        break;
      case FRAME.WINDOW_UPDATE:
        this._peerWindow += ((frame.payload[0] << 24) | (frame.payload[1] << 16) |
          (frame.payload[2] << 8) | frame.payload[3]) & 0x7fffffff;
        break;
      case FRAME.PING:
        if (!(frame.flags & FLAG.ACK)) this._sendFrame(FRAME.PING, FLAG.ACK, 0, frame.payload);
        else this.emit('pong', frame.payload);
        break;
      case FRAME.GOAWAY: {
        const info = decodeGoAway(frame.payload);
        this._closed = true;
        this.emit('goaway', info);
        break;
      }
      case FRAME.RST_STREAM: {
        const stream = this.streams.get(frame.streamId);
        if (stream) {
          stream.errorCode = ((frame.payload[0] << 24) | (frame.payload[1] << 16) |
            (frame.payload[2] << 8) | frame.payload[3]) >>> 0;
          stream.closed = true;
          stream.emit('error', new Error(`http2: stream ${frame.streamId} reset (${stream.errorCode})`));
          stream.emit('close');
          this.streams.delete(frame.streamId);
        }
        break;
      }
      case FRAME.PUSH_PROMISE:
        this._handlePushPromise(frame);
        break;
      case FRAME.PRIORITY:
        break;
      default:
        this.emit('frame', frame);
        break;
    }
  }

  _handleSettings(frame) {
    if (frame.flags & FLAG.ACK) {
      this.emit('settings', { ack: true });
      return;
    }
    this.remoteSettings = decodeSettings(frame.payload);
    for (const [id, value] of this.remoteSettings) {
      if (id === SETTINGS.MAX_FRAME_SIZE) this._maxFrameSize = max(16384, value);
      if (id === SETTINGS.INITIAL_WINDOW_SIZE) this._peerWindow = value;
      if (id === SETTINGS.HEADER_TABLE_SIZE) this.encoderTable.maxSize = value;
      if (id === SETTINGS.ENABLE_PUSH) this._peerPushEnabled = value !== 0;
      if (id === SETTINGS.MAX_CONCURRENT_STREAMS) this._peerMaxConcurrentStreams = value;
    }
    this._sendFrame(FRAME.SETTINGS, FLAG.ACK, 0, new Uint8Array(0));
    this.emit('settings', { settings: this.remoteSettings });
  }

  _handleHeaders(frame) {
    const streamId = frame.streamId;
    let payload = frame.payload;
    if (frame.flags & FLAG.PADDED) {
      const pad = payload[0];
      payload = payload.subarray(1, payload.length - pad);
    }
    if (frame.flags & FLAG.PRIORITY) payload = payload.subarray(5);
    if (!(frame.flags & FLAG.END_HEADERS)) {
      this._headersFragment = { type: FRAME.HEADERS, streamId, chunks: [payload], flags: frame.flags };
      return;
    }
    this._deliverHeaders(streamId, payload, frame.flags);
  }

  _handlePushPromise(frame) {
    if (this.role !== 'client') {
      this._connectionError(ERROR.PROTOCOL_ERROR,
        'http2: PUSH_PROMISE is not supported on the server', frame.streamId);
    }
    if (!this._localPushEnabled) {
      this._connectionError(ERROR.PROTOCOL_ERROR,
        'http2: PUSH_PROMISE received with ENABLE_PUSH disabled', frame.streamId);
    }
    let payload = frame.payload;
    if (frame.flags & FLAG.PADDED) {
      if (payload.length < 1) this._streamError(frame.streamId, ERROR.FRAME_SIZE_ERROR,
        'http2: truncated PUSH_PROMISE padding');
      const pad = payload[0];
      payload = payload.subarray(1, payload.length - pad);
      if (payload.length < 4) this._streamError(frame.streamId, ERROR.FRAME_SIZE_ERROR,
        'http2: PUSH_PROMISE padding exceeds payload');
    }
    if (payload.length < 4) this._streamError(frame.streamId, ERROR.FRAME_SIZE_ERROR,
      'http2: truncated PUSH_PROMISE');
    const promisedStreamId = (((payload[0] & 0x7f) << 24) | (payload[1] << 16) |
      (payload[2] << 8) | payload[3]) >>> 0;
    const parentStream = this.streams.get(frame.streamId);
    if (!parentStream) {
      this._streamError(promisedStreamId, ERROR.PROTOCOL_ERROR,
        `http2: PUSH_PROMISE on unknown stream ${frame.streamId}`);
    }
    this._validatePromisedId(promisedStreamId);
    if (this._activeStreamCount() >= this._localMaxConcurrentStreams) {
      this._streamError(promisedStreamId, ERROR.REFUSED_STREAM,
        'http2: max concurrent streams reached');
    }
    const block = payload.subarray(4);
    if (!(frame.flags & FLAG.END_HEADERS)) {
      this._headersFragment = {
        type: FRAME.PUSH_PROMISE, streamId: frame.streamId, promisedStreamId,
        parentStream, chunks: [block], flags: frame.flags,
      };
      return;
    }
    this._deliverPushPromise(parentStream, promisedStreamId, block);
  }

  /**
   * @param {Http2Stream} parentStream
   * @param {number} promisedStreamId
   * @param {Uint8Array} block
   */
  _deliverPushPromise(parentStream, promisedStreamId, block) {
    const entries = decodeHeaders(block, this.decoderTable, {});
    const stream = new Http2Stream(this, promisedStreamId, false);
    stream.promised = true;
    stream.parentId = parentStream.id;
    stream.headers = entries;
    stream.response = headersToObject(entries);
    this.streams.set(promisedStreamId, stream);
    this._lastRemotePushStreamId = promisedStreamId;
    const event = { parentStream, promisedStream: stream, headers: entries };
    parentStream.emit('push', event);
    this.emit('push', event);
    if (this.onPush) this.onPush(event);
  }

  _handleContinuation(frame) {
    const fragment = this._headersFragment;
    if (!fragment || frame.streamId !== fragment.streamId) {
      throw new Error('http2: CONTINUATION without matching HEADERS');
    }
    fragment.chunks.push(frame.payload);
    if (frame.flags & FLAG.END_HEADERS) {
      this._headersFragment = null;
      const block = concatBytes(...fragment.chunks);
      if (fragment.type === FRAME.PUSH_PROMISE) {
        this._deliverPushPromise(fragment.parentStream, fragment.promisedStreamId, block);
      } else {
        this._deliverHeaders(fragment.streamId, block, fragment.flags | FLAG.END_HEADERS);
      }
    }
  }

  _deliverHeaders(streamId, block, flags) {
    const entries = decodeHeaders(block, this.decoderTable, {});
    let stream = this.streams.get(streamId);
    if (!stream) {
      if (this.role === 'server') {
        if (!(streamId & 1)) throw new Error('http2: client stream id must be odd');
        if (streamId <= this._lastRemoteStreamId) throw new Error('http2: stream id went backwards');
        this._lastRemoteStreamId = streamId;
        stream = new Http2Stream(this, streamId, false);
        this.streams.set(streamId, stream);
        stream.emit('headers', headersToObject(entries));
        this.emit('stream', stream, headersToObject(entries));
      } else {
        throw new Error(`http2: response for unknown stream ${streamId}`);
      }
    } else {
      stream.headers = entries;
      stream.response = headersToObject(entries);
      stream.emit('headers', stream.response);
      this.emit('response', stream.response, stream);
    }
    if (flags & FLAG.END_STREAM) this._finishStream(stream);
  }

  _handleData(frame) {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      if (frame.streamId) this._sendFrame(FRAME.RST_STREAM, 0, frame.streamId, encodeRstPayload(ERROR.STREAM_CLOSED));
      return;
    }
    let payload = frame.payload;
    if (frame.flags & FLAG.PADDED) {
      const pad = payload[0];
      payload = payload.subarray(1, payload.length - pad);
    }
    if (payload.length) {
      this._window -= payload.length;
      stream.push(payload);
      if (this._window < 32768) {
        this._sendFrame(FRAME.WINDOW_UPDATE, 0, 0, Uint8Array.of(0, 0, 0x80, 0));
        this._window += 0x8000;
      }
    }
    if (frame.flags & FLAG.END_STREAM) this._finishStream(stream);
  }

  _finishStream(stream) {
    stream.state = stream.local ? 'half-closed-local' : 'half-closed-remote';
    if (stream.closed) return;
    if (!stream.local && !stream.promised) {
      stream.emit('request', headersToObject(stream.headers), concatBytes(...stream.body));
    }
    stream.emit('end');
    this.emit('streamEnd', stream);
  }
}

/** @param {number} lastStreamId @param {number} code @param {string} message */
function encodeGoAwayPayload(lastStreamId, code, message) {
  const text = utf8Encode(message);
  const out = new Uint8Array(8 + text.length);
  out[0] = (lastStreamId >>> 24) & 0x7f;
  out[1] = (lastStreamId >>> 16) & 0xff;
  out[2] = (lastStreamId >>> 8) & 0xff;
  out[3] = lastStreamId & 0xff;
  out[4] = (code >>> 24) & 0xff;
  out[5] = (code >>> 16) & 0xff;
  out[6] = (code >>> 8) & 0xff;
  out[7] = code & 0xff;
  out.set(text, 8);
  return out;
}

/**
 * In-memory paired connections for tests and loopback use.
 * @param {{client?: object, server?: object}} [options]
 * @returns {{client: Http2Connection, server: Http2Connection, drain: () => void}}
 */
export function createHttp2Pair(options = {}) {
  let clientIn = [];
  let serverIn = [];
  const drain = () => {
    while (serverIn.length) {
      const chunk = serverIn.shift();
      server.receive(chunk);
    }
    while (clientIn.length) {
      const chunk = clientIn.shift();
      client.receive(chunk);
    }
  };
  const client = new Http2Connection({
    ...(options.client || {}),
    role: 'client',
    transport: { write: (bytes) => { serverIn.push(Uint8Array.from(bytes)); } },
  });
  const server = new Http2Connection({
    ...(options.server || {}),
    role: 'server',
    transport: { write: (bytes) => { clientIn.push(Uint8Array.from(bytes)); } },
  });
  return {
    client,
    server,
    drain: () => {
      // A write can enqueue a reply, so drain until both queues are empty.
      for (let i = 0; i < 32; i++) {
        const before = serverIn.length + clientIn.length;
        drain();
        if (serverIn.length + clientIn.length === before) break;
      }
    },
  };
}
