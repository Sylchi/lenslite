/**
 * Owned QUIC v1 (RFC 9000/9001) varints, packet headers, frame codec and
 * connection/stream state.
 *
 * This module is transport-neutral: a connection is created with a
 * `write(packet)` sink and fed inbound packets through `receive()`, so the same
 * code runs over UDP, a test loop or an in-memory pair. It deliberately does
 * not claim a TLS handshake: keys for Handshake and 1-RTT are supplied by the
 * caller, and only Initial secrets are derived from a Destination Connection
 * ID. RFC 9001 AES-128-GCM packet protection and AES-ECB header protection are
 * implemented by `encodePacket()`/`decodePacket()`; the unprotected codec stays
 * available and unchanged.
 *
 * Implemented: variable-length integers, long and short headers, transport
 * parameters, ACK/STREAM/CRYPTO/flow-control/connection-close frames, stream
 * lifecycle and flow-control accounting, RFC 9001 packet/header protection,
 * key-phase updates, and `createQuicPair()` loopback.
 */

import { EventEmitter } from '../runtime/pipe.js';
import './libm.js';
import { hash as hashDigest, hkdfExpand, hkdfExtract } from './crypto.js';
import { aesEncryptBlock, aesGcmDecrypt, aesGcmEncrypt } from './aes.js';
import {
  bytesEqual, concatBytes, hexToBytes, toBytes, utf8Decode, utf8Encode,
} from './bytes.js';

export const VERSION_1 = 0x00000001;

/** @enum {number} */
export const FRAME = Object.freeze({
  PADDING: 0x00,
  PING: 0x01,
  ACK: 0x02,
  ACK_ECN: 0x03,
  RESET_STREAM: 0x04,
  STOP_SENDING: 0x05,
  CRYPTO: 0x06,
  NEW_TOKEN: 0x07,
  STREAM: 0x08,
  MAX_DATA: 0x10,
  MAX_STREAM_DATA: 0x11,
  MAX_STREAMS_BIDI: 0x12,
  MAX_STREAMS_UNI: 0x13,
  DATA_BLOCKED: 0x14,
  STREAM_DATA_BLOCKED: 0x15,
  STREAMS_BLOCKED_BIDI: 0x16,
  STREAMS_BLOCKED_UNI: 0x17,
  NEW_CONNECTION_ID: 0x18,
  RETIRE_CONNECTION_ID: 0x19,
  PATH_CHALLENGE: 0x1a,
  PATH_RESPONSE: 0x1b,
  CONNECTION_CLOSE: 0x1c,
  CONNECTION_CLOSE_APPLICATION: 0x1d,
  HANDSHAKE_DONE: 0x1e,
});

/** STREAM frame flag bits. */
export const STREAM_FLAG = Object.freeze({ FIN: 0x01, LEN: 0x02, OFF: 0x04 });

/** @enum {number} */
export const ERROR = Object.freeze({
  NO_ERROR: 0x0,
  INTERNAL_ERROR: 0x1,
  CONNECTION_REFUSED: 0x2,
  FLOW_CONTROL_ERROR: 0x3,
  STREAM_LIMIT_ERROR: 0x4,
  STREAM_STATE_ERROR: 0x5,
  FINAL_SIZE_ERROR: 0x6,
  FRAME_ENCODING_ERROR: 0x7,
  TRANSPORT_PARAMETER_ERROR: 0x8,
  CONNECTION_ID_LIMIT_ERROR: 0x9,
  PROTOCOL_VIOLATION: 0xa,
  INVALID_TOKEN: 0xb,
  APPLICATION_ERROR: 0xc,
  CRYPTO_BUFFER_EXCEEDED: 0xd,
  KEY_UPDATE_ERROR: 0xe,
  AEAD_LIMIT_REACHED: 0xf,
  NO_VIABLE_PATH: 0x10,
});

/** Transport parameter identifiers (RFC 9000 §18.2). */
export const TP = Object.freeze({
  ORIGINAL_DESTINATION_CONNECTION_ID: 0x00,
  MAX_IDLE_TIMEOUT: 0x01,
  STATELESS_RESET_TOKEN: 0x02,
  MAX_UDP_PAYLOAD_SIZE: 0x03,
  INITIAL_MAX_DATA: 0x04,
  INITIAL_MAX_STREAM_DATA_BIDI_LOCAL: 0x05,
  INITIAL_MAX_STREAM_DATA_BIDI_REMOTE: 0x06,
  INITIAL_MAX_STREAM_DATA_UNI: 0x07,
  INITIAL_MAX_STREAMS_BIDI: 0x08,
  INITIAL_MAX_STREAMS_UNI: 0x09,
  ACK_DELAY_EXPONENT: 0x0a,
  MAX_ACK_DELAY: 0x0b,
  DISABLE_ACTIVE_MIGRATION: 0x0c,
  PREFERRED_ADDRESS: 0x0d,
  ACTIVE_CONNECTION_ID_LIMIT: 0x0e,
  INITIAL_SOURCE_CONNECTION_ID: 0x0f,
  RETRY_SOURCE_CONNECTION_ID: 0x10,
});

const MAX_VARINT = Number.MAX_SAFE_INTEGER;
const EMPTY = new Uint8Array(0);

/** AEAD_AES_128_GCM uses a 16-byte tag (RFC 9001 §5.3). */
export const AEAD_TAG_LENGTH = 16;
/** AES-based header protection samples 16 ciphertext bytes (RFC 9001 §5.4.2). */
export const HEADER_PROTECTION_SAMPLE_LENGTH = 16;
/** RFC 9001 §5.2 initial salt (the QUIC v1 value from the RFC, not its draft). */
export const INITIAL_SALT = '38762cf7f55934b34d179ae6a4c80cadccbb7f0a';
const TLS_LABEL_PREFIX = 'tls13 ';

/* ------------------------------------------------------------------ varints */

/** @param {number|bigint} value @returns {number} encoded length in bytes */
export function varintLength(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_VARINT) {
    throw new RangeError(`quic: varint out of range: ${value}`);
  }
  if (n < 2 ** 6) return 1;
  if (n < 2 ** 14) return 2;
  if (n < 2 ** 30) return 4;
  return 8;
}

/**
 * Encode a QUIC variable-length integer (RFC 9000 §16).
 * @param {number|bigint} value
 * @returns {Uint8Array}
 */
export function encodeVarint(value) {
  const n = Number(value);
  const length = varintLength(n);
  const out = new Uint8Array(length);
  const prefix = length === 1 ? 0 : length === 2 ? 0x40 : length === 4 ? 0x80 : 0xc0;
  out[0] = prefix;
  let rest = n;
  for (let i = length - 1; i >= 0; i--) {
    out[i] |= rest % 256;
    rest = (rest - (rest % 256)) / 256;
  }
  return out;
}

/** @param {number[]} out @param {number|bigint} value */
function pushVarint(out, value) {
  const bytes = encodeVarint(value);
  for (const byte of bytes) out.push(byte);
}

/**
 * Decode one QUIC variable-length integer.
 * @param {Uint8Array|number[]} input
 * @param {number} [offset]
 * @returns {{value: number, length: number}}
 */
export function decodeVarint(input, offset = 0) {
  const data = toBytes(input);
  if (offset >= data.length) throw new Error('quic: truncated varint');
  const first = data[offset];
  const length = 1 << (first >> 6);
  if (offset + length > data.length) throw new Error('quic: truncated varint');
  let value = first & 0x3f;
  for (let i = 1; i < length; i++) value = value * 256 + data[offset + i];
  return { value, length };
}

/* ------------------------------------------------------------------ headers */

/** @param {number} value @param {number} length @returns {Uint8Array} */
export function encodePacketNumber(value, length = 4) {
  if (![1, 2, 3, 4].includes(length)) throw new RangeError('quic: invalid packet number length');
  const out = new Uint8Array(length);
  let rest = Number(value);
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = (rest - (rest % 256)) / 256;
  }
  return out;
}

/**
 * Reconstruct a full packet number from the largest seen and a truncated one.
 * @param {number} largest
 * @param {number} truncated
 * @param {number} length
 * @returns {number}
 */
export function decodePacketNumber(largest, truncated, length) {
  const expected = largest + 1;
  const window = 2 ** (length * 8);
  const half = window / 2;
  const mask = window - 1;
  const candidate = (expected & ~mask) | truncated;
  if (candidate <= expected - half) return candidate + window;
  if (candidate > expected + half) return candidate - window;
  return candidate;
}

/** @typedef {'initial'|'0rtt'|'handshake'|'retry'} LongPacketType */
const LONG_TYPE = ['initial', '0rtt', 'handshake', 'retry'];
const LONG_TYPE_BITS = { initial: 0, '0rtt': 1, handshake: 2, retry: 3 };

/**
 * Encode an unprotected QUIC long-header packet.
 * @param {{
 *   type: LongPacketType, version?: number, dcid: Uint8Array, scid: Uint8Array,
 *   token?: Uint8Array, packetNumber?: number, packetNumberLength?: number,
 *   payload?: Uint8Array,
 * }} packet
 * @returns {Uint8Array}
 */
export function encodeLongHeader(packet) {
  const type = packet.type || 'initial';
  const bits = LONG_TYPE_BITS[type];
  if (bits == null) throw new Error(`quic: unknown long packet type ${type}`);
  const dcid = toBytes(packet.dcid);
  const scid = toBytes(packet.scid);
  const token = toBytes(packet.token);
  const pnLength = packet.packetNumberLength || 4;
  const pn = encodePacketNumber(packet.packetNumber || 0, pnLength);
  const payload = toBytes(packet.payload);
  const out = [];
  out.push(0xc0 | (bits << 4) | (pnLength - 1));
  const version = packet.version == null ? VERSION_1 : packet.version >>> 0;
  out.push((version >>> 24) & 0xff, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff);
  out.push(dcid.length, ...dcid);
  out.push(scid.length, ...scid);
  if (type === 'retry') {
    return Uint8Array.from(out.concat([...token, ...payload]));
  }
  if (type === 'initial') {
    pushVarint(out, token.length);
    for (const byte of token) out.push(byte);
  }
  pushVarint(out, pn.length + payload.length);
  for (const byte of pn) out.push(byte);
  for (const byte of payload) out.push(byte);
  return Uint8Array.from(out);
}

/**
 * Encode an unprotected unbalanced short-header packet.
 * @param {{dcid: Uint8Array, packetNumber?: number, packetNumberLength?: number,
 *   keyPhase?: number, spin?: number, payload?: Uint8Array}} packet
 * @returns {Uint8Array}
 */
export function encodeShortHeader(packet) {
  const dcid = toBytes(packet.dcid);
  const pnLength = packet.packetNumberLength || 4;
  const pn = encodePacketNumber(packet.packetNumber || 0, pnLength);
  const payload = toBytes(packet.payload);
  const out = new Uint8Array(1 + dcid.length + pn.length + payload.length);
  out[0] = 0x40 | (packet.spin ? 0x20 : 0) | (packet.keyPhase ? 0x04 : 0) | (pnLength - 1);
  out.set(dcid, 1);
  out.set(pn, 1 + dcid.length);
  out.set(payload, 1 + dcid.length + pn.length);
  return out;
}

/**
 * Decode a long header. Header protection is not applied, so this expects a
 * packet whose length and packet-number fields are visible.
 * @param {Uint8Array|number[]} input
 * @returns {any}
 */
export function decodeLongHeader(input) {
  const data = toBytes(input);
  if (data.length < 7) throw new Error('quic: truncated long header');
  if (!(data[0] & 0x80)) throw new Error('quic: not a long header');
  const type = LONG_TYPE[(data[0] >> 4) & 0x03];
  const version = ((data[1] << 24) | (data[2] << 16) | (data[3] << 8) | data[4]) >>> 0;
  const dcidLength = data[5];
  let offset = 6;
  if (offset + dcidLength + 1 > data.length) throw new Error('quic: truncated connection id');
  const dcid = data.subarray(offset, offset + dcidLength);
  offset += dcidLength;
  const scidLength = data[offset++];
  if (offset + scidLength > data.length) throw new Error('quic: truncated connection id');
  const scid = data.subarray(offset, offset + scidLength);
  offset += scidLength;

  let token = EMPTY;
  let packetNumber = null;
  let packetNumberLength = 0;
  let payload = EMPTY;
  let length = 0;
  if (type === 'retry') {
    token = data.subarray(offset);
    offset = data.length;
  } else {
    if (type === 'initial') {
      const decodedToken = decodeVarint(data, offset);
      token = data.subarray(decodedToken.length + offset, decodedToken.length + offset + decodedToken.value);
      offset += decodedToken.length + decodedToken.value;
    }
    const decodedLength = decodeVarint(data, offset);
    length = decodedLength.value;
    offset += decodedLength.length;
    packetNumberLength = (data[0] & 0x03) + 1;
    if (offset + length > data.length) throw new Error('quic: truncated long packet payload');
    packetNumber = decodePacketNumber(0, readBigEndian(data.subarray(offset, offset + packetNumberLength)), packetNumberLength);
    payload = data.subarray(offset + packetNumberLength, offset + length);
    offset += length;
  }
  return {
    form: 'long', type, version, dcid, scid, token, packetNumber,
    packetNumberLength, payload, length, headerLength: offset, bytes: offset,
  };
}

/**
 * Decode a short header. The destination connection ID is not carried in the
 * packet, so the caller supplies the length it negotiated.
 * @param {Uint8Array|number[]} input
 * @param {number} dcidLength
 * @returns {any}
 */
export function decodeShortHeader(input, dcidLength) {
  const data = toBytes(input);
  if (data.length < 1 + dcidLength + 1) throw new Error('quic: truncated short header');
  if (data[0] & 0x80) throw new Error('quic: not a short header');
  const packetNumberLength = (data[0] & 0x03) + 1;
  const dcid = data.subarray(1, 1 + dcidLength);
  const pnStart = 1 + dcidLength;
  if (pnStart + packetNumberLength > data.length) throw new Error('quic: truncated packet number');
  const packetNumber = readBigEndian(data.subarray(pnStart, pnStart + packetNumberLength));
  return {
    form: 'short',
    dcid,
    spin: !!(data[0] & 0x20),
    keyPhase: !!(data[0] & 0x04),
    packetNumberLength,
    packetNumber,
    payload: data.subarray(pnStart + packetNumberLength),
    headerLength: pnStart + packetNumberLength,
    bytes: data.length,
  };
}

/** @param {Uint8Array} bytes @returns {number} */
function readBigEndian(bytes) {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

/* ------------------------------------------------------------------- frames */

/**
 * Encode one frame.
 * @param {any} frame
 * @returns {Uint8Array}
 */
export function encodeFrame(frame) {
  const out = [];
  switch (frame.type) {
    case FRAME.PADDING:
      for (let i = 0; i < (frame.length == null ? 1 : frame.length); i++) out.push(0);
      break;
    case FRAME.PING:
      out.push(FRAME.PING);
      break;
    case FRAME.ACK:
    case FRAME.ACK_ECN: {
      out.push(frame.type);
      pushVarint(out, frame.largest);
      pushVarint(out, frame.delay || 0);
      const ranges = frame.ranges || [];
      pushVarint(out, ranges.length);
      pushVarint(out, frame.firstRange || 0);
      for (const [gap, length] of ranges) {
        pushVarint(out, gap);
        pushVarint(out, length);
      }
      if (frame.type === FRAME.ACK_ECN) {
        pushVarint(out, frame.ect0 || 0);
        pushVarint(out, frame.ect1 || 0);
        pushVarint(out, frame.ce || 0);
      }
      break;
    }
    case FRAME.RESET_STREAM:
      out.push(frame.type);
      pushVarint(out, frame.streamId);
      pushVarint(out, frame.errorCode);
      pushVarint(out, frame.finalSize);
      break;
    case FRAME.STOP_SENDING:
      out.push(frame.type);
      pushVarint(out, frame.streamId);
      pushVarint(out, frame.errorCode);
      break;
    case FRAME.CRYPTO:
      out.push(frame.type);
      pushVarint(out, frame.offset);
      pushVarint(out, frame.data.length);
      for (const byte of frame.data) out.push(byte);
      break;
    case FRAME.NEW_TOKEN:
      out.push(frame.type);
      pushVarint(out, frame.token.length);
      for (const byte of frame.token) out.push(byte);
      break;
    case FRAME.STREAM:
    case 0x09:
    case 0x0a:
    case 0x0b:
    case 0x0c:
    case 0x0d:
    case 0x0e:
    case 0x0f: {
      const flags = (frame.fin ? STREAM_FLAG.FIN : 0) | STREAM_FLAG.LEN |
        (frame.offset ? STREAM_FLAG.OFF : 0);
      out.push(FRAME.STREAM | flags);
      pushVarint(out, frame.streamId);
      if (frame.offset) pushVarint(out, frame.offset);
      pushVarint(out, frame.data.length);
      for (const byte of frame.data) out.push(byte);
      break;
    }
    case FRAME.MAX_DATA:
      out.push(frame.type);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.MAX_STREAM_DATA:
      out.push(frame.type);
      pushVarint(out, frame.streamId);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.MAX_STREAMS_BIDI:
    case FRAME.MAX_STREAMS_UNI:
      out.push(frame.type);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.DATA_BLOCKED:
      out.push(frame.type);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.STREAM_DATA_BLOCKED:
      out.push(frame.type);
      pushVarint(out, frame.streamId);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.STREAMS_BLOCKED_BIDI:
    case FRAME.STREAMS_BLOCKED_UNI:
      out.push(frame.type);
      pushVarint(out, frame.maximum);
      break;
    case FRAME.NEW_CONNECTION_ID:
      out.push(frame.type);
      pushVarint(out, frame.sequence);
      pushVarint(out, frame.retirePriorTo || 0);
      out.push(frame.connectionId.length);
      for (const byte of frame.connectionId) out.push(byte);
      for (const byte of frame.token) out.push(byte);
      break;
    case FRAME.RETIRE_CONNECTION_ID:
      out.push(frame.type);
      pushVarint(out, frame.sequence);
      break;
    case FRAME.PATH_CHALLENGE:
    case FRAME.PATH_RESPONSE:
      out.push(frame.type);
      for (const byte of frame.data) out.push(byte);
      break;
    case FRAME.CONNECTION_CLOSE:
    case FRAME.CONNECTION_CLOSE_APPLICATION: {
      out.push(frame.type);
      pushVarint(out, frame.errorCode || 0);
      if (frame.type === FRAME.CONNECTION_CLOSE) pushVarint(out, frame.frameType || 0);
      const reason = typeof frame.reason === 'string'
        ? utf8Encode(frame.reason) : toBytes(frame.reason);
      pushVarint(out, reason.length);
      for (const byte of reason) out.push(byte);
      break;
    }
    case FRAME.HANDSHAKE_DONE:
      out.push(FRAME.HANDSHAKE_DONE);
      break;
    default:
      throw new Error(`quic: cannot encode frame type 0x${Number(frame.type).toString(16)}`);
  }
  return Uint8Array.from(out);
}

/**
 * Decode one frame at `offset`.
 * @param {Uint8Array|number[]} input
 * @param {number} [offset]
 * @returns {{frame: any, bytes: number}}
 */
export function decodeFrame(input, offset = 0) {
  const data = toBytes(input);
  if (offset >= data.length) throw new Error('quic: truncated frame');
  const type = data[offset];
  let cursor = offset + 1;
  /** @param {number} [bits] */
  const varint = (bits) => {
    if (bits != null) return { value: data[cursor] & ((1 << bits) - 1), length: 1 };
    const decoded = decodeVarint(data, cursor);
    cursor += decoded.length;
    return decoded;
  };
  const bytesAt = (length) => {
    if (cursor + length > data.length) throw new Error('quic: truncated frame payload');
    const value = data.subarray(cursor, cursor + length);
    cursor += length;
    return value;
  };
  const frame = { type };
  if (type === FRAME.PADDING) {
    let length = 0;
    while (offset + length < data.length && data[offset + length] === 0) length++;
    frame.length = length;
    return { frame, bytes: offset + length };
  }
  switch (type) {
    case FRAME.PING:
    case FRAME.HANDSHAKE_DONE:
      break;
    case FRAME.ACK:
    case FRAME.ACK_ECN: {
      frame.largest = varint().value;
      frame.delay = varint().value;
      const rangeCount = varint().value;
      frame.firstRange = varint().value;
      frame.ranges = [];
      for (let i = 0; i < rangeCount; i++) {
        frame.ranges.push([varint().value, varint().value]);
      }
      if (type === FRAME.ACK_ECN) {
        frame.ect0 = varint().value;
        frame.ect1 = varint().value;
        frame.ce = varint().value;
      }
      break;
    }
    case FRAME.RESET_STREAM:
      frame.streamId = varint().value;
      frame.errorCode = varint().value;
      frame.finalSize = varint().value;
      break;
    case FRAME.STOP_SENDING:
      frame.streamId = varint().value;
      frame.errorCode = varint().value;
      break;
    case FRAME.CRYPTO: {
      frame.offset = varint().value;
      const length = varint().value;
      frame.data = bytesAt(length);
      break;
    }
    case FRAME.NEW_TOKEN: {
      const length = varint().value;
      frame.token = bytesAt(length);
      break;
    }
    default:
      if (type >= 0x08 && type <= 0x0f) {
        const flags = type & 0x07;
        frame.type = FRAME.STREAM;
        frame.fin = !!(flags & STREAM_FLAG.FIN);
        frame.streamId = varint().value;
        frame.offset = flags & STREAM_FLAG.OFF ? varint().value : 0;
        const length = flags & STREAM_FLAG.LEN ? varint().value : data.length - cursor;
        frame.data = bytesAt(length);
        break;
      }
      switch (type) {
        case FRAME.MAX_DATA:
          frame.maximum = varint().value;
          break;
        case FRAME.MAX_STREAM_DATA:
          frame.streamId = varint().value;
          frame.maximum = varint().value;
          break;
        case FRAME.MAX_STREAMS_BIDI:
        case FRAME.MAX_STREAMS_UNI:
        case FRAME.DATA_BLOCKED:
        case FRAME.STREAMS_BLOCKED_BIDI:
        case FRAME.STREAMS_BLOCKED_UNI:
          frame.maximum = varint().value;
          break;
        case FRAME.STREAM_DATA_BLOCKED:
          frame.streamId = varint().value;
          frame.maximum = varint().value;
          break;
        case FRAME.NEW_CONNECTION_ID: {
          frame.sequence = varint().value;
          frame.retirePriorTo = varint().value;
          const length = data[cursor++];
          frame.connectionId = bytesAt(length);
          frame.token = bytesAt(16);
          break;
        }
        case FRAME.RETIRE_CONNECTION_ID:
          frame.sequence = varint().value;
          break;
        case FRAME.PATH_CHALLENGE:
        case FRAME.PATH_RESPONSE:
          frame.data = bytesAt(8);
          break;
        case FRAME.CONNECTION_CLOSE:
        case FRAME.CONNECTION_CLOSE_APPLICATION: {
          frame.errorCode = varint().value;
          if (type === FRAME.CONNECTION_CLOSE) frame.frameType = varint().value;
          const length = varint().value;
          frame.reason = bytesAt(length);
          break;
        }
        default:
          throw new Error(`quic: unknown frame type 0x${type.toString(16)}`);
      }
  }
  return { frame, bytes: cursor - offset };
}

/**
 * Decode a payload into a list of frames.
 * @param {Uint8Array|number[]} input
 * @returns {any[]}
 */
export function decodeFrames(input) {
  const data = toBytes(input);
  const frames = [];
  let offset = 0;
  while (offset < data.length) {
    const { frame, bytes } = decodeFrame(data, offset);
    frames.push(frame);
    offset += bytes;
  }
  return frames;
}

/* ------------------------------------------------------ transport parameters */

/**
 * @param {Array<[number, number|Uint8Array]>|Record<number, number|Uint8Array>} parameters
 * @returns {Uint8Array}
 */
export function encodeTransportParameters(parameters) {
  const list = Array.isArray(parameters) ? parameters : Object.entries(parameters);
  const out = [];
  for (const [rawId, value] of list) {
    const id = Number(rawId);
    const bytes = typeof value === 'number' ? encodeVarint(value) : toBytes(value);
    pushVarint(out, id);
    pushVarint(out, bytes.length);
    for (const byte of bytes) out.push(byte);
  }
  return Uint8Array.from(out);
}

/**
 * @param {Uint8Array|number[]} input
 * @returns {Array<[number, Uint8Array]>}
 */
export function decodeTransportParameters(input) {
  const data = toBytes(input);
  const out = [];
  let offset = 0;
  while (offset < data.length) {
    const id = decodeVarint(data, offset);
    offset += id.length;
    const length = decodeVarint(data, offset);
    offset += length.length;
    if (offset + length.value > data.length) throw new Error('quic: truncated transport parameter');
    out.push([id.value, data.subarray(offset, offset + length.value)]);
    offset += length.value;
  }
  return out;
}

/** @param {Uint8Array} bytes @returns {number} */
export function transportParameterNumber(bytes) {
  return decodeVarint(bytes, 0).value;
}

/* ------------------------------------------------- key derivation (RFC 9001) */

/**
 * TLS 1.3 HKDF-Expand-Label with an empty context, as required by RFC 9001
 * §5.1. The default prefix and hash are the QUIC v1 values; callers supplying
 * Handshake/1-RTT secrets can override them for a different TLS version.
 * @param {Uint8Array|number[]} secret
 * @param {string} label
 * @param {number} length
 * @param {{hash?: string, labelPrefix?: string, context?: any}} [options]
 * @returns {Uint8Array}
 */
export function hkdfExpandLabel(secret, label, length, options = {}) {
  const total = Number(length);
  if (!Number.isInteger(total) || total < 0 || total > 0xffff) {
    throw new RangeError(`quic: invalid HKDF-Expand-Label length ${length}`);
  }
  const prefix = options.labelPrefix == null ? TLS_LABEL_PREFIX : String(options.labelPrefix);
  const name = utf8Encode(`${prefix}${String(label)}`);
  const context = toBytes(options.context);
  if (name.length > 255 || context.length > 255) {
    throw new RangeError('quic: HKDF-Expand-Label name or context exceeds 255 bytes');
  }
  // HkdfLabel: uint16 length, opaque label<7..255>, opaque context<0..255>.
  const info = concatBytes(
    Uint8Array.of(total >> 8, total & 0xff, name.length), name,
    Uint8Array.of(context.length), context,
  );
  return hkdfExpand(options.hash || 'sha256', toBytes(secret), info, total);
}

/**
 * Derive AEAD, IV and header-protection keys from an arbitrary traffic secret.
 * This is the Handshake/1-RTT entry point: the secret comes from the caller,
 * there is no TLS handshake in this library.
 * @param {Uint8Array|number[]} secret
 * @param {{keyLength?: number, ivLength?: number, hpLength?: number, hash?: string,
 *   labelPrefix?: string, keyPhase?: number, nextKey?: Function}} [options]
 */
export function keysFromSecret(secret, options = {}) {
  const secretBytes = toBytes(secret);
  if (!secretBytes.length) throw new Error('quic: empty traffic secret');
  const keyLength = options.keyLength == null ? 16 : Number(options.keyLength);
  const ivLength = options.ivLength == null ? 12 : Number(options.ivLength);
  const hpLength = options.hpLength == null ? 16 : Number(options.hpLength);
  for (const [name, value] of [['key', keyLength], ['iv', ivLength], ['hp', hpLength]]) {
    if (!Number.isInteger(value) || value < 1 || value > 255) {
      throw new RangeError(`quic: invalid ${name} length ${value}`);
    }
  }
  const settings = {
    hash: options.hash || 'sha256',
    labelPrefix: options.labelPrefix == null ? TLS_LABEL_PREFIX : options.labelPrefix,
  };
  const expand = (label, size) => hkdfExpandLabel(secretBytes, label, size, settings);
  const keys = {
    secret: secretBytes,
    key: expand('quic key', keyLength),
    iv: expand('quic iv', ivLength),
    hp: expand('quic hp', hpLength),
    hash: settings.hash,
    labelPrefix: settings.labelPrefix,
    keyPhase: options.keyPhase == null ? 0 : Number(options.keyPhase),
  };
  keys.headerProtection = keys.hp;
  if (typeof options.nextKey === 'function') keys.nextKey = options.nextKey;
  return keys;
}

/**
 * Derive the QUIC v1 Initial secrets from the client's destination connection
 * ID (RFC 9001 §5.2). The returned client/server entries are complete keys
 * objects suitable for `encodePacket()`/`decodePacket()`.
 * @param {Uint8Array|number[]} dcid
 * @param {{salt?: any, hash?: string, labelPrefix?: string}} [options]
 * @returns {{initialSecret: Uint8Array, client: any, server: any}}
 */
export function initialSecrets(dcid, options = {}) {
  const salt = options.salt == null ? hexToBytes(INITIAL_SALT) : toBytes(options.salt);
  const hash = options.hash || 'sha256';
  const initialSecret = hkdfExtract(hash, salt, toBytes(dcid));
  const secretLength = hashDigest(String(hash).toLowerCase(), EMPTY).length;
  const derive = (label) => keysFromSecret(
    hkdfExpandLabel(initialSecret, label, secretLength, options),
    { ...options, hash },
  );
  return { initialSecret, client: derive('client in'), server: derive('server in') };
}

/**
 * RFC 9001 §6.1 key update: expand "quic ku" from the current secret and
 * derive a new key/IV. The header-protection key is unchanged by a key update,
 * and the key phase bit toggles. Pass this as `nextKey` to enable automatic
 * key-phase resolution in `decodePacket()`.
 * @param {any} keys
 */
export function updateProtectionKeys(keys, options = {}) {
  if (!keys || !toBytes(keys.secret).length) {
    throw new Error('quic: key update requires the current traffic secret');
  }
  const hash = keys.hash || options.hash || 'sha256';
  const labelPrefix = keys.labelPrefix == null ? options.labelPrefix : keys.labelPrefix;
  const length = hashDigest(String(hash).toLowerCase(), EMPTY).length;
  const nextSecret = hkdfExpandLabel(keys.secret, 'quic ku', length, { hash, labelPrefix });
  const updated = keysFromSecret(nextSecret, {
    hash,
    labelPrefix,
    keyLength: toBytes(keys.key).length,
    ivLength: toBytes(keys.iv).length,
    hpLength: toBytes(keys.hp).length,
    keyPhase: (Number(keys.keyPhase || 0) + 1) & 1,
    nextKey: keys.nextKey,
  });
  updated.hp = Uint8Array.from(toBytes(keys.hp));
  updated.headerProtection = updated.hp;
  return updated;
}

/**
 * Accept either `{keys}` or a keys object passed directly as the options
 * argument, with `packet.keys` as the last resort.
 * @param {any} packet @param {any} options @returns {any}
 */
function resolveKeys(packet, options) {
  if (options.keys) return requireKeys(options.keys);
  if (options.key && options.iv && options.hp) return requireKeys(options);
  return requireKeys(packet.keys);
}

/** @param {any} keys @returns {any} */
function requireKeys(keys) {
  if (!keys || !keys.key || !keys.iv || !keys.hp) {
    throw new Error('quic: missing packet protection keys (key, iv, hp required)');
  }
  const key = toBytes(keys.key);
  const iv = toBytes(keys.iv);
  const hp = toBytes(keys.hp);
  if (iv.length < 8) throw new RangeError('quic: packet protection IV must be at least 8 bytes');
  const keyPhase = keys.keyPhase === 0 || keys.keyPhase === 1 ? keys.keyPhase : 0;
  return { ...keys, key, iv, hp, headerProtection: hp, keyPhase };
}

/** @param {any} keys @param {number} phase @returns {any} */
function keysForPhase(keys, phase) {
  const target = Number(phase);
  if (target !== 0 && target !== 1) throw new Error(`quic: invalid key phase ${phase}`);
  let current = requireKeys(keys);
  let currentPhase = current.keyPhase;
  for (let i = 0; i < 4 && currentPhase !== target; i++) {
    if (typeof current.nextKey !== 'function') {
      throw new Error(`quic: unknown key phase ${target}`);
    }
    const next = current.nextKey(current, currentPhase);
    const normalized = requireKeys(next);
    currentPhase = next && (next.keyPhase === 0 || next.keyPhase === 1)
      ? next.keyPhase : (currentPhase + 1) & 1;
    current = { ...normalized, keyPhase: currentPhase };
  }
  if (currentPhase !== target) throw new Error(`quic: unknown key phase ${target}`);
  return current;
}

/* --------------------------------------------------------- packet protection */

/**
 * Form the AEAD nonce by XORing the IV with the full packet number, right-
 * aligned in network byte order (RFC 9001 §5.3).
 * @param {any} iv @param {number} packetNumber @returns {Uint8Array}
 */
export function packetNonce(iv, packetNumber) {
  const nonce = Uint8Array.from(toBytes(iv));
  const value = Number(packetNumber);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`quic: invalid packet number ${packetNumber}`);
  }
  const width = nonce.length < 8 ? nonce.length : 8;
  for (let i = 0; i < width; i++) {
    const shift = 8 * (width - 1 - i);
    nonce[nonce.length - width + i] ^= Math.floor(value / (2 ** shift)) % 256;
  }
  return nonce;
}

/**
 * AES-GCM protect a QUIC payload and append the 16-byte AEAD tag.
 * @param {any} payload plaintext frames
 * @param {any} aad the unprotected header through the packet number
 * @param {any} keys keys object with `key` and `iv`
 * @param {number} packetNumber full reconstructed packet number
 */
export function protectPayload(payload, aad, keys, packetNumber) {
  const material = requireKeys(keys);
  const sealed = aesGcmEncrypt(
    material.key, packetNonce(material.iv, packetNumber), toBytes(payload), toBytes(aad),
  );
  return concatBytes(sealed.ciphertext, sealed.tag);
}

/**
 * Verify and decrypt a protected QUIC payload. Tampering fails loudly.
 * @param {any} protectedPayload ciphertext followed by the 16-byte tag
 * @param {any} aad the unprotected header through the packet number
 * @param {any} keys keys object with `key` and `iv`
 * @param {number} packetNumber full reconstructed packet number
 */
export function unprotectPayload(protectedPayload, aad, keys, packetNumber) {
  const material = requireKeys(keys);
  const data = toBytes(protectedPayload);
  if (data.length < AEAD_TAG_LENGTH) throw new Error('quic: truncated protected payload');
  const ciphertext = data.subarray(0, data.length - AEAD_TAG_LENGTH);
  const tag = data.subarray(data.length - AEAD_TAG_LENGTH);
  try {
    return aesGcmDecrypt(
      material.key, packetNonce(material.iv, packetNumber), ciphertext, tag, toBytes(aad),
    );
  } catch (error) {
    throw new Error(`quic: packet authentication failed (${error && error.message ? error.message : error})`);
  }
}

/**
 * Generate the first five bytes of the AES-ECB header-protection mask.
 * @param {any} hpKey @param {any} sample 16 ciphertext bytes
 */
export function headerProtectionMask(hpKey, sample) {
  const bytes = toBytes(sample);
  if (bytes.length < HEADER_PROTECTION_SAMPLE_LENGTH) {
    throw new Error('quic: truncated header protection sample');
  }
  return aesEncryptBlock(toBytes(hpKey), bytes.subarray(0, HEADER_PROTECTION_SAMPLE_LENGTH))
    .subarray(0, 5);
}

/**
 * Offset of the packet number in a header. For long headers this parses up to
 * the Length field; for short headers the caller supplies the DCID length.
 * @param {any} packet @param {{dcidLength?: number}} [options]
 */
export function packetNumberOffset(packet, options = {}) {
  const data = toBytes(packet);
  if (!(data[0] & 0x80)) {
    const dcidLength = options.dcidLength == null ? 0 : Number(options.dcidLength);
    if (!Number.isInteger(dcidLength) || dcidLength < 0 || dcidLength > 20) {
      throw new RangeError(`quic: invalid destination connection id length ${dcidLength}`);
    }
    return 1 + dcidLength;
  }
  if (data.length < 7) throw new Error('quic: truncated long header');
  const type = (data[0] >> 4) & 0x03;
  if (type === 3) throw new Error('quic: Retry packets have no protected header');
  let offset = 6 + data[5];
  if (offset >= data.length) throw new Error('quic: truncated connection id');
  offset += 1 + data[offset];
  if (type === 0) {
    const token = decodeVarint(data, offset);
    offset += token.length + token.value;
  }
  const length = decodeVarint(data, offset);
  offset += length.length;
  if (offset >= data.length) throw new Error('quic: truncated packet number');
  return offset;
}

/**
 * The 16 ciphertext bytes sampled for header protection: four bytes after the
 * start of the packet number field (RFC 9001 §5.4.2).
 * @param {any} packet @param {number} pnOffset @returns {Uint8Array}
 */
export function protectionSample(packet, pnOffset) {
  const data = toBytes(packet);
  const start = Number(pnOffset) + 4;
  if (!Number.isInteger(start) || start + HEADER_PROTECTION_SAMPLE_LENGTH > data.length) {
    throw new Error('quic: truncated header protection sample');
  }
  return data.subarray(start, start + HEADER_PROTECTION_SAMPLE_LENGTH);
}

/** @param {boolean} long @returns {number} */
function firstByteMaskBits(long) {
  return long ? 0x0f : 0x1f;
}

/**
 * Apply AES-based header protection to a packet whose payload is already
 * protected. Mutates a copy only.
 * @param {any} packet unprotected header + protected payload
 * @param {any} hpKey header-protection key
 * @param {{pnOffset?: number, dcidLength?: number}} [options]
 * @returns {Uint8Array}
 */
export function applyHeaderProtection(packet, hpKey, options = {}) {
  const data = Uint8Array.from(toBytes(packet));
  if (!data.length) throw new Error('quic: empty packet');
  const pnOffset = options.pnOffset == null
    ? packetNumberOffset(data, options) : Number(options.pnOffset);
  const mask = headerProtectionMask(hpKey, protectionSample(data, pnOffset));
  const pnLength = (data[0] & 0x03) + 1;
  if (pnOffset + pnLength > data.length) throw new Error('quic: truncated packet number');
  const bits = firstByteMaskBits((data[0] & 0x80) !== 0);
  data[0] ^= mask[0] & bits;
  for (let i = 0; i < pnLength; i++) data[pnOffset + i] ^= mask[i + 1];
  return data;
}

/**
 * Remove AES-based header protection. Returns the packet with a visible
 * packet number; the payload is still protected.
 * @param {any} packet @param {any} hpKey
 * @param {{pnOffset?: number, dcidLength?: number}} [options]
 * @returns {Uint8Array}
 */
export function removeHeaderProtection(packet, hpKey, options = {}) {
  return unprotectHeader(packet, hpKey, options).packet;
}

/** @returns {{packet: Uint8Array, pnOffset: number, pnLength: number,
 *   truncatedPacketNumber: number, mask: Uint8Array, sample: Uint8Array}} */
function unprotectHeader(packet, hpKey, options = {}) {
  const data = Uint8Array.from(toBytes(packet));
  if (!data.length) throw new Error('quic: empty packet');
  const long = (data[0] & 0x80) !== 0;
  const pnOffset = options.pnOffset == null
    ? packetNumberOffset(data, options) : Number(options.pnOffset);
  const sample = protectionSample(data, pnOffset);
  const mask = headerProtectionMask(hpKey, sample);
  const bits = firstByteMaskBits(long);
  const firstByte = data[0] ^ (mask[0] & bits);
  const pnLength = (firstByte & 0x03) + 1;
  if (pnOffset + pnLength > data.length) throw new Error('quic: truncated packet number');
  data[0] = firstByte;
  for (let i = 0; i < pnLength; i++) data[pnOffset + i] ^= mask[i + 1];
  return {
    packet: data,
    pnOffset,
    pnLength,
    truncatedPacketNumber: readBigEndian(data.subarray(pnOffset, pnOffset + pnLength)),
    mask,
    sample,
  };
}

/**
 * Protect a complete QUIC packet: AEAD over the unprotected header, then
 * header protection over the first byte and packet number.
 * @param {{form?: 'long'|'short', type?: LongPacketType, version?: number,
 *   dcid?: Uint8Array, scid?: Uint8Array, token?: Uint8Array,
 *   packetNumber?: number, packetNumberLength?: number, keyPhase?: number,
 *   spin?: number, payload?: Uint8Array}} packet
 * @param {{keys?: any, keyPhase?: number}} [options]
 * @returns {Uint8Array}
 */
export function encodePacket(packet, options = {}) {
  const baseKeys = resolveKeys(packet, options);
  const plaintext = toBytes(packet.payload);
  const form = packet.form === 'short' || (packet.form == null && !packet.type)
    ? 'short' : 'long';
  const packetNumber = Number(packet.packetNumber || 0);
  let header;
  let pnOffset;
  let material = baseKeys;
  if (form === 'long') {
    if ((packet.type || 'initial') === 'retry') {
      throw new Error('quic: Retry packets are not protected');
    }
    const pnLength = packet.packetNumberLength || 4;
    // The Length field counts ciphertext plus the AEAD tag, so build the
    // header with a payload of the final protected size before encrypting.
    const template = encodeLongHeader({
      ...packet,
      payload: new Uint8Array(plaintext.length + AEAD_TAG_LENGTH),
    });
    pnOffset = packetNumberOffset(template);
    header = template.subarray(0, pnOffset + pnLength);
  } else {
    const keyPhase = options.keyPhase == null
      ? (packet.keyPhase === 1 || packet.keyPhase === true ? 1 : 0)
      : Number(options.keyPhase);
    material = keysForPhase(baseKeys, keyPhase);
    const shortPacket = encodeShortHeader({
      ...packet,
      keyPhase: keyPhase === 1,
      payload: plaintext,
    });
    pnOffset = 1 + toBytes(packet.dcid).length;
    header = shortPacket.subarray(0, pnOffset + (packet.packetNumberLength || 4));
  }
  const sealed = protectPayload(plaintext, header, material, packetNumber);
  return applyHeaderProtection(concatBytes(header, sealed), baseKeys.hp, {
    pnOffset, long: form === 'long',
  });
}

/**
 * Remove header and packet protection from a QUIC packet. Replays and
 * tampering (header bytes, ciphertext or tag) fail loudly.
 * @param {any} packet
 * @param {{keys?: any, dcidLength?: number, largestPacketNumber?: number,
 *   pnOffset?: number}} [options]
 * @returns {any} decoded header plus the plaintext `payload`
 */
export function decodePacket(packet, options = {}) {
  const data = Uint8Array.from(toBytes(packet));
  const baseKeys = resolveKeys(packet, options);
  if (!data.length) throw new Error('quic: empty packet');
  const long = (data[0] & 0x80) !== 0;
  const pnOffset = options.pnOffset == null
    ? packetNumberOffset(data, options) : Number(options.pnOffset);
  const header = unprotectHeader(data, baseKeys.hp, { pnOffset });
  const unprotected = header.packet;
  const packetNumber = decodePacketNumber(
    options.largestPacketNumber == null ? 0 : Number(options.largestPacketNumber),
    header.truncatedPacketNumber,
    header.pnLength,
  );
  const decoded = long
    ? decodeLongHeader(unprotected)
    : decodeShortHeader(unprotected, options.dcidLength == null ? 0 : Number(options.dcidLength));
  const keyPhase = long ? 0 : (unprotected[0] & 0x04 ? 1 : 0);
  const material = long ? baseKeys : keysForPhase(baseKeys, keyPhase);
  // decodeLongHeader().headerLength spans the whole packet; the AEAD AAD ends
  // at the last packet-number byte for both header forms.
  const headerEnd = pnOffset + header.pnLength;
  const protectedPayload = unprotected.subarray(headerEnd);
  const payload = unprotectPayload(
    protectedPayload, unprotected.subarray(0, headerEnd), material, packetNumber,
  );
  return {
    ...decoded,
    headerLength: headerEnd,
    packetNumber,
    truncatedPacketNumber: header.truncatedPacketNumber,
    packetNumberLength: header.pnLength,
    payload,
    protectedPayload,
    keyPhase,
    mask: header.mask,
    sample: header.sample,
    keys: material,
  };
}

/* ------------------------------------------------------------------- streams */

let nextConnectionTag = 1;

export class QuicStream extends EventEmitter {
  /**
   * @param {QuicConnection} connection
   * @param {number} id
   * @param {{local?: boolean, uni?: boolean}} [options]
   */
  constructor(connection, id, options = {}) {
    super();
    this.connection = connection;
    this.id = id;
    this.local = !!options.local;
    this.uni = !!options.uni;
    this.sendOffset = 0;
    this.recvOffset = 0;
    this.sendMax = connection.maxStreamData;
    this.finSent = false;
    this.finReceived = false;
    this.resetCode = 0;
    this.closed = false;
  }

  /** @param {Uint8Array|string} chunk @returns {this} */
  write(chunk) {
    if (this.closed) throw new Error('quic: stream is closed');
    if (this.finSent) throw new Error('quic: stream is already finished');
    const data = typeof chunk === 'string' ? utf8Encode(chunk) : toBytes(chunk);
    let offset = 0;
    while (offset < data.length) {
      const end = offset + 1024 < data.length ? offset + 1024 : data.length;
      const part = data.subarray(offset, end);
      if (this.sendOffset + part.length > this.sendMax) {
        throw new Error(`quic: stream ${this.id} exceeds flow-control limit`);
      }
      this.connection.sendFrames([{
        type: FRAME.STREAM, streamId: this.id, offset: this.sendOffset, data: part, fin: false,
      }]);
      this.sendOffset += part.length;
      offset = end;
    }
    return this;
  }

  /** @returns {this} */
  end() {
    if (this.finSent) return this;
    this.connection.sendFrames([{
      type: FRAME.STREAM, streamId: this.id, offset: this.sendOffset, data: EMPTY, fin: true,
    }]);
    this.finSent = true;
    this.closed = true;
    this.emit('finish');
    return this;
  }

  /** @param {number} code */
  reset(code = ERROR.NO_ERROR) {
    if (this.closed) return this;
    this.resetCode = code;
    this.closed = true;
    this.connection.sendFrames([{
      type: FRAME.RESET_STREAM, streamId: this.id, errorCode: code, finalSize: this.sendOffset,
    }]);
    this.emit('reset', code);
    return this;
  }

  /** @param {number} code */
  stopSending(code = ERROR.NO_ERROR) {
    this.connection.sendFrames([{
      type: FRAME.STOP_SENDING, streamId: this.id, errorCode: code,
    }]);
    return this;
  }

  toJSON() {
    return { id: this.id, local: this.local, uni: this.uni, sendOffset: this.sendOffset, recvOffset: this.recvOffset };
  }
}

/* --------------------------------------------------------------- connections */

export class QuicConnection extends EventEmitter {
  /**
   * @param {{
   *   role?: 'client'|'server', dcid?: Uint8Array, scid?: Uint8Array,
   *   peerCid?: Uint8Array, transport?: {write: (packet: Uint8Array) => any},
   *   maxData?: number, maxStreamData?: number, maxStreamsBidi?: number,
   *   maxStreamsUni?: number, version?: number,
   *   sendKeys?: any, recvKeys?: any, protectionKeys?: any,
   *   keyPhase?: number, nextKey?: Function,
   * }} options
   */
  constructor(options = {}) {
    super();
    this.role = options.role === 'server' ? 'server' : 'client';
    this.version = options.version == null ? VERSION_1 : options.version >>> 0;
    this.dcid = toBytes(options.dcid);
    this.scid = toBytes(options.scid);
    this.peerCid = toBytes(options.peerCid);
    this.transport = options.transport || { write: () => 0 };
    const sharedKeys = options.protectionKeys;
    this.sendKeys = options.sendKeys || sharedKeys || null;
    this.recvKeys = options.recvKeys || sharedKeys || null;
    if (typeof options.nextKey === 'function') {
      if (this.sendKeys) this.sendKeys = { ...this.sendKeys, nextKey: options.nextKey };
      if (this.recvKeys) this.recvKeys = { ...this.recvKeys, nextKey: options.nextKey };
    }
    this.keyPhase = options.keyPhase == null ? 0 : Number(options.keyPhase);
    this.maxData = options.maxData == null ? 1048576 : options.maxData;
    this.maxStreamData = options.maxStreamData == null ? 262144 : options.maxStreamData;
    this.maxStreamsBidi = options.maxStreamsBidi == null ? 100 : options.maxStreamsBidi;
    this.maxStreamsUni = options.maxStreamsUni == null ? 100 : options.maxStreamsUni;
    this.peerMaxData = this.maxData;
    this.peerMaxStreamsBidi = this.maxStreamsBidi;
    this.peerMaxStreamsUni = this.maxStreamsUni;
    this.streams = new Map();
    this.cryptoData = EMPTY;
    this.cryptoOffset = 0;
    this.largestReceived = -1;
    this.nextPacketNumber = 0;
    this.nextBidi = this.role === 'client' ? 0 : 1;
    this.nextUni = this.role === 'client' ? 2 : 3;
    this.bytesSent = 0;
    this.bytesReceived = 0;
    this.closed = false;
    this.tag = nextConnectionTag++;
    this.secrets = initialSecrets(options.initialDcid == null ? this.dcid : options.initialDcid);
  }

  /** @returns {this} */
  start() {
    this.emit('ready');
    return this;
  }

  /**
   * Open a locally initiated stream.
   * @param {{uni?: boolean}} [options]
   * @returns {QuicStream}
   */
  openStream(options = {}) {
    const uni = !!options.uni;
    const limit = uni ? this.peerMaxStreamsUni : this.peerMaxStreamsBidi;
    const used = [...this.streams.values()].filter((stream) => stream.local && stream.uni === uni).length;
    if (used >= limit) throw new Error(`quic: ${uni ? 'unidirectional' : 'bidirectional'} stream limit reached`);
    const id = uni ? this.nextUni : this.nextBidi;
    if (uni) this.nextUni += 4;
    else this.nextBidi += 4;
    const stream = new QuicStream(this, id, { local: true, uni });
    this.streams.set(id, stream);
    return stream;
  }

  /** @param {number} id @returns {QuicStream|undefined} */
  stream(id) {
    return this.streams.get(Number(id));
  }

  /**
   * Encode a list of frames into a short-header packet and write it.
   * @param {any[]} frames
   * @returns {number}
   */
  sendFrames(frames) {
    if (this.closed) return 0;
    const payload = concatBytes(...frames.map((frame) => encodeFrame(frame)));
    const dcid = this.peerCid.length ? this.peerCid : this.dcid;
    const packetNumber = this.nextPacketNumber++;
    const packet = this.sendKeys
      ? encodePacket({
        form: 'short', dcid, packetNumber, packetNumberLength: 4,
        keyPhase: this.keyPhase, payload,
      }, { keys: this.sendKeys, keyPhase: this.keyPhase })
      : encodeShortHeader({
        dcid, packetNumber, packetNumberLength: 4, payload,
      });
    this.bytesSent += packet.length;
    this.transport.write(packet);
    return packet.length;
  }

  /**
   * Feed one packet into the connection.
   * @param {Uint8Array|number[]} packet
   * @returns {this}
   */
  receive(packet) {
    const data = toBytes(packet);
    this.bytesReceived += data.length;
    const header = this.recvKeys
      ? decodePacket(data, {
        keys: this.recvKeys,
        dcidLength: this.scid.length,
        largestPacketNumber: this.largestReceived,
      })
      : data[0] & 0x80
        ? decodeLongHeader(data)
        : decodeShortHeader(data, this.scid.length);
    if (header.dcid && this.scid.length && !bytesEqual(header.dcid, this.scid)) {
      throw new Error('quic: packet destination connection id does not match');
    }
    if (header.packetNumber != null) {
      if (header.packetNumber <= this.largestReceived) {
        // Replayed or reordered packet: acknowledge nothing and drop it.
        return this;
      }
      this.largestReceived = header.packetNumber;
    }
    for (const frame of decodeFrames(header.payload)) this._handleFrame(frame);
    return this;
  }

  /** @param {any} frame */
  _handleFrame(frame) {
    switch (frame.type) {
      case FRAME.PADDING:
      case FRAME.DATA_BLOCKED:
      case FRAME.STREAM_DATA_BLOCKED:
      case FRAME.STREAMS_BLOCKED_BIDI:
      case FRAME.STREAMS_BLOCKED_UNI:
        break;
      case FRAME.PING:
        this.emit('ping');
        break;
      case FRAME.ACK:
      case FRAME.ACK_ECN:
        this.emit('ack', frame);
        break;
      case FRAME.CRYPTO:
        if (frame.offset !== this.cryptoOffset) {
          throw new Error(`quic: CRYPTO gap at ${frame.offset}, expected ${this.cryptoOffset}`);
        }
        this.cryptoOffset += frame.data.length;
        this.cryptoData = concatBytes(this.cryptoData, frame.data);
        this.emit('crypto', frame.data, frame.offset);
        break;
      case FRAME.STREAM:
        this._handleStreamFrame(frame);
        break;
      case FRAME.RESET_STREAM: {
        const stream = this.streams.get(frame.streamId);
        if (!stream) throw new Error(`quic: RESET_STREAM for unknown stream ${frame.streamId}`);
        stream.closed = true;
        stream.resetCode = frame.errorCode;
        stream.emit('reset', frame.errorCode);
        this.emit('streamReset', stream, frame.errorCode);
        break;
      }
      case FRAME.STOP_SENDING: {
        const stream = this.streams.get(frame.streamId);
        if (stream) stream.emit('stopSending', frame.errorCode);
        this.emit('stopSending', frame.streamId, frame.errorCode);
        break;
      }
      case FRAME.MAX_DATA:
        this.peerMaxData = frame.maximum;
        this.emit('maxData', frame.maximum);
        break;
      case FRAME.MAX_STREAM_DATA: {
        const stream = this.streams.get(frame.streamId);
        if (stream) stream.sendMax = frame.maximum;
        break;
      }
      case FRAME.MAX_STREAMS_BIDI:
        this.peerMaxStreamsBidi = frame.maximum;
        break;
      case FRAME.MAX_STREAMS_UNI:
        this.peerMaxStreamsUni = frame.maximum;
        break;
      case FRAME.NEW_CONNECTION_ID:
        this.emit('connectionId', frame);
        break;
      case FRAME.RETIRE_CONNECTION_ID:
        this.emit('retireConnectionId', frame.sequence);
        break;
      case FRAME.PATH_CHALLENGE:
        this.sendFrames([{ type: FRAME.PATH_RESPONSE, data: frame.data }]);
        this.emit('pathChallenge', frame.data);
        break;
      case FRAME.PATH_RESPONSE:
        this.emit('pathResponse', frame.data);
        break;
      case FRAME.CONNECTION_CLOSE:
      case FRAME.CONNECTION_CLOSE_APPLICATION:
        this.closed = true;
        this.emit('close', {
          errorCode: frame.errorCode,
          reason: utf8DecodeSafe(frame.reason),
          frameType: frame.frameType,
        });
        break;
      case FRAME.HANDSHAKE_DONE:
        this.emit('handshakeDone');
        break;
      case FRAME.NEW_TOKEN:
        this.emit('token', frame.token);
        break;
      default:
        this.emit('frame', frame);
        break;
    }
  }

  /** @param {any} frame */
  _handleStreamFrame(frame) {
    let stream = this.streams.get(frame.streamId);
    if (!stream) {
      const localInitiated = this.role === 'client'
        ? (frame.streamId & 0x01) === 0
        : (frame.streamId & 0x01) === 1;
      if (localInitiated) throw new Error(`quic: data for unknown local stream ${frame.streamId}`);
      if (frame.offset !== 0) throw new Error('quic: first STREAM frame must start at offset 0');
      stream = new QuicStream(this, frame.streamId, {
        local: false,
        uni: (frame.streamId & 0x02) !== 0,
      });
      this.streams.set(frame.streamId, stream);
      this.emit('stream', stream, { id: frame.streamId, uni: stream.uni });
      stream.emit('open');
    }
    if (frame.offset !== stream.recvOffset) {
      throw new Error(`quic: stream ${frame.streamId} gap at ${frame.offset}, expected ${stream.recvOffset}`);
    }
    if (frame.data.length) {
      stream.recvOffset += frame.data.length;
      stream.emit('data', frame.data);
      this.emit('streamData', stream, frame.data);
    }
    if (frame.fin) {
      stream.finReceived = true;
      stream.emit('end');
      this.emit('streamEnd', stream);
    }
  }

  /** @param {number} code @param {string} [reason] */
  close(code = ERROR.NO_ERROR, reason = '') {
    if (this.closed) return this;
    this.closed = true;
    const dcid = this.peerCid.length ? this.peerCid : this.dcid;
    const packetNumber = this.nextPacketNumber++;
    const payload = encodeFrame({ type: FRAME.CONNECTION_CLOSE, errorCode: code, reason });
    const packet = this.sendKeys
      ? encodePacket({
        form: 'short', dcid, packetNumber, packetNumberLength: 4,
        keyPhase: this.keyPhase, payload,
      }, { keys: this.sendKeys, keyPhase: this.keyPhase })
      : encodeShortHeader({
        dcid, packetNumber, packetNumberLength: 4, payload,
      });
    this.transport.write(packet);
    this.emit('close', { errorCode: code, reason, local: true });
    return this;
  }
}

/** @param {Uint8Array} bytes @returns {string} */
function utf8DecodeSafe(bytes) {
  try {
    return utf8Decode(toBytes(bytes));
  } catch {
    return '';
  }
}

/**
 * Two connections wired to each other, for tests and deterministic loopback.
 * @param {{client?: any, server?: any}} [options]
 * @returns {{client: QuicConnection, server: QuicConnection, drain: () => void}}
 */
export function createQuicPair(options = {}) {
  const clientCid = Uint8Array.of(0x11, 0x22, 0x33, 0x44);
  const serverCid = Uint8Array.of(0x55, 0x66, 0x77, 0x88);
  let clientIn = [];
  let serverIn = [];
  const client = new QuicConnection({
    ...(options.client || {}),
    role: 'client',
    scid: clientCid,
    peerCid: serverCid,
    dcid: serverCid,
    transport: { write: (packet) => { serverIn.push(Uint8Array.from(packet)); } },
  });
  const server = new QuicConnection({
    ...(options.server || {}),
    role: 'server',
    scid: serverCid,
    peerCid: clientCid,
    dcid: clientCid,
    initialDcid: serverCid,
    transport: { write: (packet) => { clientIn.push(Uint8Array.from(packet)); } },
  });
  const transfer = (queue, target) => {
    while (queue.length) target.receive(queue.shift());
  };
  return {
    client,
    server,
    drain: () => {
      for (let i = 0; i < 32; i++) {
        const before = clientIn.length + serverIn.length;
        transfer(serverIn, server);
        transfer(clientIn, client);
        if (clientIn.length + serverIn.length === before) break;
      }
    },
  };
}
