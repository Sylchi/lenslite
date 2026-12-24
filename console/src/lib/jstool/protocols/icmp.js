// icmp.js — PURE JS ICMPv4 — RFC 792 — NO node:net
// Internet Control Message Protocol. Encode/decode + checksum over
// Uint8Array/DataView memory. Strict fail-closed validation.
//
// RFC excerpt — pasted verbatim, not paraphrased (rfcs/rfc792.txt §3.1):
//   The ICMP messages typically report errors in the processing of
//   datagrams.  To avoid the infinite regress of messages about
//   messages etc., no ICMP messages are sent about ICMP messages.
// And §3.1 (message format):
//     0                   1                   2                   3
//     0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |     Type      |     Code      |          Checksum             |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |     identifier               |       sequence number          |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//
// @lastVerified 2026-09-14 — ken — RFC 792 §2, §3.1, §3.1.2

export const RFC = 'RFC 792';

// RFC 792 §3.1.2 — "The checksum is the 16-bit one's complement of the
// one's complement sum of the ICMP message starting with the ICMP Type."
export const ICMP_HEADER_LEN = 4; // RFC 792 §3.1 — Type, Code, Checksum

// RFC 792 §1 — message types (the "Type" field values)
export const TYPE = {
  ECHO_REPLY: 0, // RFC 792 §3.1 Echo Reply
  DEST_UNREACHABLE: 3, // RFC 792 §3.1 Destination Unreachable
  SOURCE_QUENCH: 4, // RFC 792 §3.1 Source Quench
  REDIRECT: 5, // RFC 792 §3.1 Redirect
  ECHO: 8, // RFC 792 §3.1 Echo
  TIME_EXCEEDED: 11, // RFC 792 §3.1 Time Exceeded
  PARAMETER_PROBLEM: 12, // RFC 792 §3.1 Parameter Problem
  TIMESTAMP: 13, // RFC 792 §3.1 Timestamp
  TIMESTAMP_REPLY: 14, // RFC 792 §3.1 Timestamp Reply
  INFO_REQUEST: 15, // RFC 792 §3.1 Information Request
  INFO_REPLY: 16, // RFC 792 §3.1 Information Reply
};

// RFC 792 §3.1 — the error report types carry "Internet Header + 64 bits"
// of the original datagram; the echo/timestamp types carry an identifier
// and a sequence number.
const ERROR_TYPES = new Set([
  TYPE.DEST_UNREACHABLE,
  TYPE.SOURCE_QUENCH,
  TYPE.REDIRECT,
  TYPE.TIME_EXCEEDED,
  TYPE.PARAMETER_PROBLEM,
]);
const ECHO_TYPES = new Set([TYPE.ECHO, TYPE.ECHO_REPLY]);

// RFC 792 §3.1 — Identifier (2 octets) + Sequence Number (2 octets)
export const ECHO_EXTRA_LEN = 4;

/**
 * Coerce input to Uint8Array — strict: throw on anything not byte memory.
 * @param {Uint8Array|ArrayBuffer|number[]|string} d
 * @returns {Uint8Array}
 * @throws {TypeError} when the input is not byte-compatible
 */

// Pure-JS UTF-8 (qjs has no TextEncoder/TextDecoder; browsers prefer native)
function utf8(s) {
  const bytes = [];
  for (const ch of String(s)) {
    let cp = ch.codePointAt(0);
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(bytes);
}
function utf8Decode(u8) {
  const out = [];
  for (let i = 0; i < u8.length; i++) {
    const b = u8[i];
    if (b < 0x80) out.push(String.fromCharCode(b));
    else if ((b & 0xe0) === 0xc0) out.push(String.fromCharCode(((b & 0x1f) << 6) | (u8[++i] & 0x3f)));
    else if ((b & 0xf0) === 0xe0) out.push(String.fromCharCode(((b & 0x0f) << 12) | ((u8[++i] & 0x3f) << 6) | (u8[++i] & 0x3f)));
    else if ((b & 0xf8) === 0xf0) { const cp = ((b & 0x07) << 18) | ((u8[i + 1] & 0x3f) << 12) | ((u8[i + 2] & 0x3f) << 6) | (u8[i + 3] & 0x3f); out.push(String.fromCodePoint(cp)); i += 3; }
  }
  return out.join('');
}

function toU8(d) {
  if (d instanceof Uint8Array) return d;
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  if (typeof d === 'string') return utf8(d);
  throw new TypeError('icmp: not byte memory (want Uint8Array/ArrayBuffer)');
}

/**
 * 16-bit one's-complement checksum over whole bytes (RFC 792 §3.1.2).
 * @param {Uint8Array} u8
 * @returns {number} 0..0xFFFF — the complemented sum
 */
export function icmpChecksum(u8) {
  let sum = 0;
  for (let i = 0; i < u8.length; i += 2) {
    const word = (u8[i] << 8) | (i + 1 < u8.length ? u8[i + 1] : 0);
    sum += word;
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return (~sum) & 0xffff;
}

/**
 * Encode an ICMP message. `data` is opaque bytes after the 4-byte header.
 * Unlike echo/error, echo convenience constructors exist below.
 * RFC 792 §3.1 — Type (1 octet), Code (1 octet), Checksum (2 octets).
 * @param {{type: number, code?: number, data?: Uint8Array|ArrayBuffer|string}} p
 * @returns {Uint8Array} the complete ICMP message with computed checksum
 * @throws {RangeError} if type/code out of range
 */
export function encodeIcmp(p) {
  const type = p.type | 0;
  const code = (p.code === undefined ? 0 : p.code) | 0;
  if (type < 0 || type > 0xff) throw new RangeError(`icmp: type ${type} out of 0..255`);
  if (code < 0 || code > 0xff) throw new RangeError(`icmp: code ${code} out of 0..255`);
  const data = toU8(p.data ?? new Uint8Array(0));
  const out = new Uint8Array(ICMP_HEADER_LEN + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, type);
  dv.setUint8(1, code);
  out.set(data, ICMP_HEADER_LEN);
  dv.setUint16(2, icmpChecksum(out), false); // RFC 792 §3.1.2
  return out;
}

/**
 * Encode an Echo or Echo Reply message with its structured extra bytes.
 * RFC 792 §3.1 Echo — Identifier (2 octets) + Sequence Number (2 octets) + data.
 * @param {{reply?: boolean, identifier?: number, sequence?: number, data?: Uint8Array|ArrayBuffer|string}} p
 * @returns {Uint8Array}
 */
export function encodeEcho(p) {
  const type = p.reply ? TYPE.ECHO_REPLY : TYPE.ECHO;
  const identifier = (p.identifier || 0) & 0xffff;
  const sequence = (p.sequence || 0) & 0xffff;
  const data = toU8(p.data ?? new Uint8Array(0));
  const out = new Uint8Array(ICMP_HEADER_LEN + ECHO_EXTRA_LEN + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, type);
  dv.setUint8(1, 0);
  dv.setUint16(2, 0, false); // zeroed; filled below
  dv.setUint16(4, identifier, false);
  dv.setUint16(6, sequence, false);
  out.set(data, ICMP_HEADER_LEN + ECHO_EXTRA_LEN);
  dv.setUint16(2, icmpChecksum(out), false);
  return out;
}

/**
 * Encode an error report: ICMP header + "Internet Header + 64 bits" of the
 * original datagram, the minimum that a host needs to match the message.
 * RFC 792 §3.1 + §3.1.2.
 * @param {{type: number, code?: number, originalDatagram: Uint8Array|ArrayBuffer}} p
 * @returns {Uint8Array}
 * @throws {TypeError} if originalDatagram is not byte memory
 * @throws {RangeError} if type is not an error-report type
 */
export function encodeIcmpError(p) {
  if (!ERROR_TYPES.has(p.type)) {
    throw new RangeError(`icmp: ${p.type} is not an error-report type (3,4,5,11,12)`);
  }
  const original = toU8(p.originalDatagram);
  // RFC 792 §3.1 — "Internet Header + 64 bits of Data Datagram"
  const trailer = original.slice(0, Math.min(20, original.length) + 8).slice(0);
  return encodeIcmp({ type: p.type, code: p.code ?? 0, data: trailer });
}

/**
 * Decode an ICMP message strictly. Fails closed on any inconsistency.
 * RFC 792 §3.1 — header layout; §1 — enumerated types.
 * @param {Uint8Array|ArrayBuffer} buf - >= 4 bytes
 * @returns {{type: number, code: number, checksum: number, checksumValid: boolean,
 *            payload: Uint8Array, identifier?: number, sequence?: number}}
 * @throws {RangeError} if truncated or header/type inconsistency
 * @throws {TypeError} if buf is not byte memory
 */
export function decodeIcmp(buf) {
  const u8 = toU8(buf);
  if (u8.length < ICMP_HEADER_LEN) {
    throw new RangeError(`icmp: truncated — need ${ICMP_HEADER_LEN}, got ${u8.length}`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const type = dv.getUint8(0);
  const code = dv.getUint8(1);
  const checksum = dv.getUint16(2, false);
  if (!Object.prototype.hasOwnProperty.call(TYPE, Object.keys(TYPE).find((k) => TYPE[k] === type))) {
    throw new Error(`icmp: unknown type ${type}`);
  }
  if (code > 0xff) throw new RangeError('icmp: code out of 0..255'); // always false for uint8; kept honest
  const out = {
    type,
    code,
    checksum,
    checksumValid: icmpChecksum(u8) === 0,
    payload: u8.slice(ICMP_HEADER_LEN),
  };
  if (ECHO_TYPES.has(type) || type === TYPE.TIMESTAMP || type === TYPE.TIMESTAMP_REPLY) {
    // RFC 792 §3.1 — echo has an identifier + sequence after the header
    if (u8.length < ICMP_HEADER_LEN + ECHO_EXTRA_LEN) {
      throw new RangeError(`icmp: echo needs ${ICMP_HEADER_LEN + ECHO_EXTRA_LEN} bytes, got ${u8.length}`);
    }
    out.identifier = dv.getUint16(4, false);
    out.sequence = dv.getUint16(6, false);
  }
  return out;
}

/**
 * Classifier gate — cheap structural sniffer. NEVER decodes (decode is the
 * strict path). Returns true when the bytes plausibly begin an ICMP message.
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {boolean}
 */
export function classifyIcmp(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < ICMP_HEADER_LEN) return false;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const type = dv.getUint8(0);
    if (!Object.prototype.hasOwnProperty.call(TYPE, Object.keys(TYPE).find((k) => TYPE[k] === type))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const classify = classifyIcmp;

/**
 * Pure echo responder: raw bytes in, echo-reply bytes out (or null when the
 * message is not an echo). RFC 792 §3.1 — the relay must swap Type and keep
 * the identifier, sequence and data.
 * @param {Uint8Array|ArrayBuffer} raw
 * @returns {Uint8Array|null}
 */
export function echoReplyFor(raw) {
  const u8 = toU8(raw);
  if (u8.length < ICMP_HEADER_LEN + ECHO_EXTRA_LEN) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint8(0) !== TYPE.ECHO) return null;
  const identifier = dv.getUint16(4, false);
  const sequence = dv.getUint16(6, false);
  return encodeEcho({ reply: true, identifier, sequence, data: u8.slice(ICMP_HEADER_LEN + ECHO_EXTRA_LEN) });
}

/** Bidirectional ICMP socket over raw bytes — the pointer decides, not sniffing. */
export class IcmpSocket {
  constructor() {
    this.onMessageCb = null;
  }

  onMessage(fn) {
    this.onMessageCb = fn;
  }

  /** @param {{type: number, code?: number, data?: Uint8Array|ArrayBuffer|string}} p */
  send(p) {
    return encodeIcmp(p);
  }

  sendEcho(p) {
    return encodeEcho(p);
  }

  /** @param {Uint8Array|ArrayBuffer} raw */
  receive(raw) {
    const d = decodeIcmp(raw);
    if (this.onMessageCb) this.onMessageCb(d.type, d.payload, d);
    return d;
  }
}

/** Pure ICMP responder over raw bytes. */
export class IcmpServer extends IcmpSocket {
  /**
   * Handle a datagram: echo -> echo reply bytes; others -> null (drop).
   * @param {Uint8Array|ArrayBuffer} raw
   * @returns {Uint8Array|null}
   */
  async handle(raw) {
    const u8 = toU8(raw);
    let resp = null;
    if (this.onMessageCb) {
      resp = await this.onMessageCb(decodeIcmp(u8));
    }
    return resp || echoReplyFor(u8);
  }
}

export const IcmpClient = IcmpSocket;

export default { RFC, TYPE, ICMP_HEADER_LEN, encodeIcmp, encodeEcho, encodeIcmpError, decodeIcmp, classify: classifyIcmp, classifyIcmp, icmpChecksum, echoReplyFor, IcmpSocket, IcmpServer, IcmpClient };

// ——— inline self-test (no framework, no imports) ———
// Runs with: node src/protocols/icmp.js   (before node --test)
// main-module gate: runs under `node <file>.js` and `bin/qjs <file>.js`
// (and skips when imported by another module, e.g. the canvas-os route loader)
const isMainRun = () => {
  if (typeof process !== 'undefined' && process.argv && process.argv[1]) return import.meta.url.endsWith(String(process.argv[1]).split('/').pop());
  if (typeof scriptArgs !== 'undefined') return import.meta.url.endsWith(String(scriptArgs[0] || '').split('/').pop());
  return false;
};
if (isMainRun()) {
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

  // 1. valid echo round-trip
  const echo = encodeEcho({ identifier: 0x1234, sequence: 7, data: 'hello' });
  const d1 = decodeIcmp(echo);
  assert(d1.type === TYPE.ECHO, 'echo type');
  assert(d1.identifier === 0x1234, 'echo identifier');
  assert(d1.sequence === 7, 'echo sequence');
  assert(d1.checksumValid, 'echo checksum valid');
  assert(utf8Decode(d1.payload.slice(4)) === 'hello', 'echo data');

  // 2. echo reply from echo
  const reply = echoReplyFor(echo);
  assert(reply && decodeIcmp(reply).type === TYPE.ECHO_REPLY, 'echoReplyFor type');
  assert(reply && decodeIcmp(reply).identifier === 0x1234, 'echoReplyFor identifier');
  assert(reply && decodeIcmp(reply).checksumValid, 'echoReplyFor checksum');

  // 3. truncated header throws RangeError
  let threw = false;
  try { decodeIcmp(new Uint8Array([8, 0])); } catch (e) { threw = e instanceof RangeError; }
  assert(threw, 'truncated throws RangeError');

  // 4. empty buffer throws RangeError
  threw = false;
  try { decodeIcmp(new Uint8Array(0)); } catch (e) { threw = e instanceof RangeError; }
  assert(threw, 'empty throws RangeError');

  // 5. unknown type fails closed
  threw = false;
  try { decodeIcmp(new Uint8Array([99, 0, 0xff, 0xff])); } catch (e) { threw = true; }
  assert(threw, 'unknown type throws');

  // 6. type mismatch fails typecheck
  threw = false;
  try { toU8(42); } catch (e) { threw = e instanceof TypeError; }
  assert(threw, 'toU8 rejects number');

  // 7. error report carries IP header trailer (RFC 792 §3.1)
  const original = new Uint8Array(64); // pretend an IP datagram
  const err = encodeIcmpError({ type: TYPE.TIME_EXCEEDED, code: 0, originalDatagram: original });
  const d7 = decodeIcmp(err);
  assert(d7.type === TYPE.TIME_EXCEEDED, 'error type');
  assert(d7.checksumValid, 'error checksum');
  assert(d7.payload.length === 28, 'error carries IP hdr + 64 bits');
  assert(classifyIcmp(err) === true, 'classify true');
  assert(classifyIcmp(new Uint8Array([9, 9])) === false, 'classify rejects junk');

  // 8. decode rejects ArrayBuffer? (accepts it — coerce) and replies to echo
  assert(decodeIcmp(echo.buffer).identifier === 0x1234, 'ArrayBuffer accepted');

  console.log('icmp.js self-test passed');
}