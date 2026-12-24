/**
 * Portable WebSocket (RFC 6455) frames, handshake and connection object.
 *
 * The module is transport-free: it speaks bytes to any object that implements
 * the `socket.js` contract (`write(bytes)`, `feed(bytes)` and the usual
 * `data`/`end`/`close`/`error` events). HTTP upgrades are handled by
 * `http.js`, which hands the post-header bytes to `acceptWebSocket()`.
 *
 * Supported: text/binary messages, fragmentation, ping/pong, close
 * handshakes, client and server roles, masking, subprotocol negotiation,
 * payload limits and permessage-deflate. Not supported: HTTP/2 WebSockets and
 * TLS (bind a TLS transport that exposes the same socket contract instead).
 *
 * Masking is literally XOR: `payload[i] ^= mask[i & 3]`, repeated from a
 * fresh four-byte key for every client frame.
 */

import {
  base64Decode, base64Encode, concatBytes, toBytes, utf8Encode,
} from './bytes.js';
import { latin1Encode, parseHttpResponseHead } from './http.js';
import { deflateRaw, inflateRaw } from './zlib.js';
import { sha1 } from './hash.js';
import { randomBytes } from './random.js';
import { EventEmitter } from './socket.js';

export const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const WEBSOCKET_VERSION = '13';

/** Frame opcodes. */
export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

/** `readyState` values, matching the browser and `ws`. */
export const READY_STATE = Object.freeze({
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
});

const EMPTY = new Uint8Array(0);
const DEFAULT_MAX_PAYLOAD = 64 * 1024 * 1024;

/** A frame, handshake or transport failure. */
export class WebSocketError extends Error {
  /**
   * @param {number} code close code (1002/1007/1009/...) or HTTP status
   * @param {string} [message]
   * @param {{status?:number, cause?:Error}} [options]
   */
  constructor(code, message, options = {}) {
    super(message || 'WebSocket error');
    this.name = 'WebSocketError';
    this.code = code;
    this.status = options.status == null ? null : options.status;
    if (options.cause) this.cause = options.cause;
  }
}

/** @param {number} code @returns {boolean} */
export function isValidCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code >= 3000 && code <= 4999) return true;
  if (code < 1000 || code > 1014) return false;
  return code !== 1004 && code !== 1005 && code !== 1006;
}

/**
 * Strict UTF-8 decode. Returns `null` for overlong, truncated, surrogate or
 * out-of-range sequences instead of silently replacing them.
 * @param {Uint8Array} bytes
 * @returns {string|null}
 */
export function decodeUtf8Strict(bytes) {
  let out = '';
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index++];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      continue;
    }
    let need;
    let minimum;
    let code;
    if ((first & 0xe0) === 0xc0) {
      need = 1;
      code = first & 0x1f;
      minimum = 0x80;
    } else if ((first & 0xf0) === 0xe0) {
      need = 2;
      code = first & 0x0f;
      minimum = 0x800;
    } else if ((first & 0xf8) === 0xf0) {
      need = 3;
      code = first & 0x07;
      minimum = 0x10000;
    } else {
      return null;
    }
    if (index + need > bytes.length) return null;
    for (let i = 0; i < need; i++) {
      const byte = bytes[index++];
      if ((byte & 0xc0) !== 0x80) return null;
      code = (code << 6) | (byte & 0x3f);
    }
    if (code < minimum || code > 0x10ffff) return null;
    if (code >= 0xd800 && code <= 0xdfff) return null;
    if (code >= 0x10000) {
      const offset = code - 0x10000;
      out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

/**
 * XOR a payload with a four-byte masking key.
 * @param {Uint8Array} payload
 * @param {Uint8Array} mask
 * @param {number} [offset]
 * @returns {Uint8Array}
 */
export function applyMask(payload, mask, offset = 0) {
  const out = new Uint8Array(payload.length);
  for (let i = 0; i < payload.length; i++) {
    out[i] = payload[i] ^ mask[(offset + i) & 3];
  }
  return out;
}

/**
 * Encode one frame.
 * @param {{fin?:boolean, opcode:number, payload?:Uint8Array|number[],
 *   mask?:Uint8Array|null, rsv1?:boolean}} frame
 * @returns {Uint8Array}
 */
export function encodeFrame(frame) {
  const fin = frame.fin !== false;
  const opcode = Number(frame.opcode);
  if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0xf) {
    throw new WebSocketError(1002, `Invalid opcode: ${frame.opcode}`);
  }
  const payload = toBytes(frame.payload);
  const masked = frame.mask != null;
  if (masked && frame.mask.length !== 4) {
    throw new WebSocketError(1002, 'Masking key must be four bytes');
  }
  const control = (opcode & 0x8) !== 0;
  if (control && payload.length > 125) {
    throw new WebSocketError(1002, 'Control frame payload exceeds 125 bytes');
  }
  if (control && !fin) {
    throw new WebSocketError(1002, 'Control frames cannot be fragmented');
  }
  const length = payload.length;
  let headerLength = 2;
  if (length > 0xffff) headerLength += 8;
  else if (length > 125) headerLength += 2;
  if (masked) headerLength += 4;
  const out = new Uint8Array(headerLength + length);
  out[0] = (fin ? 0x80 : 0) | (frame.rsv1 ? 0x40 : 0) | opcode;
  let offset = 2;
  if (length > 0xffff) {
    out[1] = 127;
    const high = (length / 0x100000000) | 0;
    let low = length % 0x100000000;
    for (let i = 7; i >= 4; i--) {
      out[offset + i] = low % 256;
      low = (low / 256) | 0;
    }
    let highRest = high;
    for (let i = 3; i >= 0; i--) {
      out[offset + i] = highRest % 256;
      highRest = (highRest / 256) | 0;
    }
    offset += 8;
  } else if (length > 125) {
    out[1] = 126;
    out[offset] = (length >> 8) & 0xff;
    out[offset + 1] = length & 0xff;
    offset += 2;
  } else {
    out[1] = length;
  }
  if (masked) {
    out[1] |= 0x80;
    out.set(frame.mask, offset);
    offset += 4;
    for (let i = 0; i < length; i++) {
      out[offset + i] = payload[i] ^ frame.mask[i & 3];
    }
  } else {
    out.set(payload, offset);
  }
  return out;
}

/**
 * Decode one frame from the front of `bytes`.
 * @param {Uint8Array} bytes
 * @returns {{fin:boolean, rsv1:boolean, rsv2:boolean, rsv3:boolean,
 *   opcode:number, masked:boolean, payload:Uint8Array, consumed:number}|null}
 *   null when more bytes are needed
 */
export function decodeFrame(bytes) {
  if (bytes.length < 2) return null;
  const first = bytes[0];
  const second = bytes[1];
  const fin = (first & 0x80) !== 0;
  const rsv1 = (first & 0x40) !== 0;
  const rsv2 = (first & 0x20) !== 0;
  const rsv3 = (first & 0x10) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (bytes.length < offset + 2) return null;
    length = (bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;
  } else if (length === 127) {
    if (bytes.length < offset + 8) return null;
    let high = 0;
    for (let i = 0; i < 4; i++) high = high * 256 + bytes[offset + i];
    let low = 0;
    for (let i = 4; i < 8; i++) low = low * 256 + bytes[offset + i];
    if (high > 0x1fffff) throw new WebSocketError(1009, 'Frame payload is too large');
    length = high * 0x100000000 + low;
    offset += 8;
  }
  let mask = null;
  if (masked) {
    if (bytes.length < offset + 4) return null;
    mask = bytes.subarray(offset, offset + 4);
    offset += 4;
  }
  if (bytes.length < offset + length) return null;
  let payload = bytes.subarray(offset, offset + length);
  if (masked) payload = applyMask(payload, mask);
  return { fin, rsv1, rsv2, rsv3, opcode, masked, payload, consumed: offset + length };
}

/**
 * Compute the `Sec-WebSocket-Accept` value for a client key.
 * @param {string} key
 * @returns {string}
 */
export function computeAcceptKey(key) {
  return base64Encode(sha1(utf8Encode(`${key}${WEBSOCKET_GUID}`)));
}

/**
 * RFC 7692 `permessage-deflate` negotiation and codec helpers.
 *
 * A sender transmits a complete raw DEFLATE stream; a receiver appends the
 * RFC tail before inflating. The tail used here also terminates a stream that
 * ended at a sync-flush boundary, so payloads produced by zlib/`ws` decode.
 */
export const PERMESSAGE_DEFLATE = 'permessage-deflate';

const INFLATE_TAIL = Uint8Array.of(0, 0, 0xff, 0xff, 0x01, 0, 0, 0xff, 0xff);

/** @param {Uint8Array} payload @returns {Uint8Array} */
export function deflateMessage(payload) {
  return deflateRaw(payload);
}

/**
 * Inflate one `permessage-deflate` payload.
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
export function inflateMessage(payload) {
  const bytes = toBytes(payload);
  return inflateRaw(concatBytes(bytes, INFLATE_TAIL)).data;
}

/**
 * Parse a `Sec-WebSocket-Extensions` header into offers.
 * @param {string} header
 * @returns {Array<{name:string, params:Map<string,string|null>}>}
 */
export function parseExtensions(header) {
  const offers = [];
  if (!header) return offers;
  for (const part of String(header).split(',')) {
    const pieces = part.split(';').map((piece) => piece.trim()).filter(Boolean);
    if (pieces.length === 0) continue;
    const name = pieces[0].toLowerCase();
    if (!isToken(name)) throw new WebSocketError(400, `Invalid extension: ${name}`, { status: 400 });
    const params = new Map();
    for (let i = 1; i < pieces.length; i++) {
      const piece = pieces[i];
      const equals = piece.indexOf('=');
      const key = (equals < 0 ? piece : piece.slice(0, equals)).trim().toLowerCase();
      let value = equals < 0 ? null : piece.slice(equals + 1).trim();
      if (value != null) {
        if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        if (!/^\d+$/.test(value)) {
          throw new WebSocketError(400, `Invalid extension parameter: ${piece}`, { status: 400 });
        }
      }
      if (!isToken(key)) {
        throw new WebSocketError(400, `Invalid extension parameter: ${piece}`, { status: 400 });
      }
      params.set(key, value);
    }
    offers.push({ name, params });
  }
  return offers;
}

/** @param {any} value @returns {boolean} */
function deflateEnabled(value) {
  return value === true || (value != null && typeof value === 'object');
}

/** @param {any} value @returns {object} */
function deflateSettings(value) {
  return value != null && typeof value === 'object' ? value : {};
}

/**
 * Server-side negotiation. Returns the response extension text (or null) and
 * the decoder settings.
 * @param {string} header
 * @param {any} option `perMessageDeflate` option
 * @returns {{extension:string, threshold:number, reset:boolean}|null}
 */
export function negotiatePerMessageDeflate(header, option) {
  if (!deflateEnabled(option)) return null;
  const offers = parseExtensions(header).filter((offer) => offer.name === PERMESSAGE_DEFLATE);
  if (offers.length === 0) return null;
  const settings = deflateSettings(option);
  const parts = [PERMESSAGE_DEFLATE];
  // We always reset the inflater per message, so both sides must not carry
  // context. Both parameters are legal in a server response.
  parts.push('server_no_context_takeover');
  parts.push('client_no_context_takeover');
  const threshold = settings.threshold == null ? 0 : Number(settings.threshold);
  return {
    extension: parts.join('; '),
    threshold: Number.isFinite(threshold) && threshold >= 0 ? threshold : 0,
    reset: true,
  };
}

/**
 * Client-side validation of a server extension response.
 * @param {string} header
 * @param {boolean} offered
 * @returns {{extension:string, threshold:number, reset:boolean}|null}
 */
export function acceptPerMessageDeflateResponse(header, offered) {
  if (!header) return null;
  const extensions = parseExtensions(header);
  if (extensions.length === 0) return null;
  if (!offered) {
    throw new WebSocketError(1002, 'Server selected an extension that was not offered');
  }
  for (const extension of extensions) {
    if (extension.name !== PERMESSAGE_DEFLATE) {
      throw new WebSocketError(1002, `Unsupported extension: ${extension.name}`);
    }
    if (!extension.params.has('server_no_context_takeover')) {
      // Without a per-message reset we cannot rebuild the inflate dictionary.
      throw new WebSocketError(1002,
        'permessage-deflate requires server_no_context_takeover');
    }
  }
  return {
    extension: PERMESSAGE_DEFLATE,
    threshold: 0,
    reset: true,
  };
}

/** @param {Uint8Array} payload @param {number} code @param {string} reason */
function closePayload(code, reason) {
  const text = utf8Encode(reason || '');
  const truncated = text.length > 123 ? text.subarray(0, 123) : text;
  const out = new Uint8Array(2 + truncated.length);
  out[0] = (code >> 8) & 0xff;
  out[1] = code & 0xff;
  out.set(truncated, 2);
  return out;
}

// ------------------------------------------------------------------ connection

/**
 * A WebSocket connection over a `socket.js` transport.
 *
 * Events: `open`, `message(data, isBinary)`, `ping(bytes)`, `pong(bytes)`,
 * `close(code, reason)` and `error(error)`.
 */
export class WebSocket extends EventEmitter {
  /**
   * @param {object} socket `socket.js` Socket (or compatible)
   * @param {{role?:'client'|'server', protocol?:string, maxPayload?:number,
   *   deferOpen?:boolean, perMessageDeflate?:boolean|object,
   *   extensions?:string}} [options]
   */
  constructor(socket, options = {}) {
    super();
    if (!socket || typeof socket.write !== 'function') {
      throw new TypeError('WebSocket requires a socket with write(bytes)');
    }
    this.socket = socket;
    this.role = options.role === 'client' ? 'client' : 'server';
    this.protocol = options.protocol || '';
    this.extensions = '';
    this.perMessageDeflate = deflateEnabled(options.perMessageDeflate);
    this.deflateThreshold = 0;
    if (this.perMessageDeflate) {
      this.extensions = options.extensions || PERMESSAGE_DEFLATE;
      const settings = deflateSettings(options.perMessageDeflate);
      const threshold = settings.threshold == null ? 0 : Number(settings.threshold);
      this.deflateThreshold = Number.isFinite(threshold) && threshold >= 0 ? threshold : 0;
    }
    this.maxPayload = options.maxPayload == null
      ? DEFAULT_MAX_PAYLOAD
      : Number(options.maxPayload);
    this.readyState = READY_STATE.OPEN;
    this.bufferedAmount = 0;
    this._buffer = EMPTY;
    this._fragments = null;
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;
    this._fragmentCompressed = false;
    this._closeSent = false;
    this._closeReceived = false;
    this._closeEmitted = false;
    this._closeCode = 1006;
    this._closeReason = '';
    this._errorEmitted = false;
    this._openEmitted = false;
    this._detached = false;

    this._onData = (chunk) => this._receive(chunk);
    this._onEnd = () => this._abnormalClose(1006, 'Connection ended');
    this._onError = (error) => this._socketFailure(error);
    this._onClose = () => this._socketClosed();
    socket.on('data', this._onData);
    socket.on('end', this._onEnd);
    socket.on('error', this._onError);
    socket.on('close', this._onClose);

    if (options.deferOpen !== false) this._scheduleOpen();
  }

  get isOpen() {
    return this.readyState === READY_STATE.OPEN;
  }

  get isClosed() {
    return this.readyState === READY_STATE.CLOSED;
  }

  _scheduleOpen() {
    Promise.resolve().then(() => Promise.resolve()).then(() => {
      if (this._openEmitted || this.readyState === READY_STATE.CLOSED) return;
      this._openEmitted = true;
      this.emit('open');
    });
  }

  /**
   * Send a text or binary message.
   * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data
   * @param {{binary?:boolean, fin?:boolean}|function} [options]
   * @param {function} [callback]
   * @returns {boolean}
   */
  send(data, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const settings = options || {};
    if (this.readyState !== READY_STATE.OPEN) {
      throw new WebSocketError(1006, 'WebSocket is not open');
    }
    const binary = typeof data === 'string' ? false : settings.binary !== false;
    const opcode = binary ? OPCODE.BINARY : OPCODE.TEXT;
    let payload = binary ? toBytes(data) : utf8Encode(String(data));
    let compressed = false;
    if (this.perMessageDeflate && settings.compress !== false &&
        payload.length >= this.deflateThreshold) {
      payload = deflateMessage(payload);
      compressed = true;
    }
    this._sendFrame(settings.fin !== false, opcode, payload, compressed);
    if (typeof callback === 'function') callback();
    return true;
  }

  /** @param {string|Uint8Array} [data] */
  ping(data) {
    this._sendControl(OPCODE.PING, data);
    return this;
  }

  /** @param {string|Uint8Array} [data] */
  pong(data) {
    this._sendControl(OPCODE.PONG, data);
    return this;
  }

  /**
   * Start (or answer) the closing handshake.
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code, reason) {
    if (this.readyState === READY_STATE.CLOSED || this.readyState === READY_STATE.CLOSING) {
      return this;
    }
    let payload = EMPTY;
    if (code !== undefined) {
      if (!isValidCloseCode(code)) {
        throw new WebSocketError(1002, `Invalid close code: ${code}`);
      }
      payload = closePayload(code, reason || '');
      this._closeCode = code;
      this._closeReason = reason || '';
    } else {
      this._closeCode = 1005;
      this._closeReason = '';
    }
    this.readyState = READY_STATE.CLOSING;
    this._closeSent = true;
    try {
      this._sendFrame(true, OPCODE.CLOSE, payload);
    } catch {
      this._finishClose();
      return this;
    }
    if (this._closeReceived) this._finishClose();
    return this;
  }

  /** Drop the connection without a closing handshake. */
  terminate() {
    if (this.readyState === READY_STATE.CLOSED) return this;
    this._closeCode = this._closeCode || 1006;
    this._detach();
    this.readyState = READY_STATE.CLOSED;
    if (typeof this.socket.destroy === 'function') this.socket.destroy();
    else if (typeof this.socket.end === 'function') this.socket.end();
    this._emitClose();
    return this;
  }

  /** @param {number} opcode @param {any} data */
  _sendControl(opcode, data) {
    if (this.readyState !== READY_STATE.OPEN) {
      throw new WebSocketError(1006, 'WebSocket is not open');
    }
    const payload = data == null
      ? EMPTY
      : (typeof data === 'string' ? utf8Encode(data) : toBytes(data));
    if (payload.length > 125) {
      throw new WebSocketError(1002, 'Control frame payload exceeds 125 bytes');
    }
    this._sendFrame(true, opcode, payload);
    return this;
  }

  /** @param {boolean} fin @param {number} opcode @param {Uint8Array} payload
   *  @param {boolean} [compressed] */
  _sendFrame(fin, opcode, payload, compressed = false) {
    const mask = this.role === 'client' ? randomBytes(4) : null;
    this.socket.write(encodeFrame({ fin, opcode, payload, mask, rsv1: compressed }));
    return this;
  }

  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} chunk */
  _receive(chunk) {
    if (this.readyState === READY_STATE.CLOSED) return;
    const bytes = toBytes(chunk);
    if (bytes.length === 0) return;
    this._buffer = this._buffer.length === 0 ? bytes : concatBytes(this._buffer, bytes);
    while (this.readyState !== READY_STATE.CLOSED) {
      let frame;
      try {
        frame = decodeFrame(this._buffer);
      } catch (error) {
        this._protocolFailure(error);
        return;
      }
      if (!frame) return;
      this._buffer = this._buffer.subarray(frame.consumed);
      try {
        this._handleFrame(frame);
      } catch (error) {
        this._protocolFailure(error);
        return;
      }
    }
  }

  /** @param {object} frame */
  _handleFrame(frame) {
    if (frame.rsv2 || frame.rsv3) {
      throw new WebSocketError(1002, 'Reserved frame bits are set');
    }
    const control = (frame.opcode & 0x8) !== 0;
    if (frame.rsv1) {
      if (!this.perMessageDeflate) {
        throw new WebSocketError(1002, 'Compressed frame without a negotiated extension');
      }
      if (control) throw new WebSocketError(1002, 'Control frames cannot be compressed');
      if (frame.opcode === OPCODE.CONTINUATION) {
        throw new WebSocketError(1002, 'RSV1 is only valid on the first frame of a message');
      }
      if (this._fragments !== null) {
        throw new WebSocketError(1002, 'New data frame during a fragmented message');
      }
    }
    if (this.role === 'server' && !frame.masked) {
      throw new WebSocketError(1002, 'Client frames must be masked');
    }
    if (this.role === 'client' && frame.masked) {
      throw new WebSocketError(1002, 'Server frames must not be masked');
    }
    if (control) {
      if (!frame.fin) throw new WebSocketError(1002, 'Fragmented control frame');
      if (frame.payload.length > 125) {
        throw new WebSocketError(1002, 'Control frame payload exceeds 125 bytes');
      }
      this._handleControl(frame.opcode, frame.payload);
      return;
    }
    if (frame.payload.length > this.maxPayload) {
      throw new WebSocketError(1009, 'Message exceeds maxPayload');
    }
    if (frame.opcode === OPCODE.TEXT || frame.opcode === OPCODE.BINARY) {
      if (this._fragments !== null) {
        throw new WebSocketError(1002, 'New data frame during a fragmented message');
      }
      if (frame.fin) {
        this._emitMessage(frame.opcode, frame.payload, frame.rsv1);
        return;
      }
      this._fragments = [frame.payload];
      this._fragmentOpcode = frame.opcode;
      this._fragmentBytes = frame.payload.length;
      this._fragmentCompressed = frame.rsv1;
      return;
    }
    if (frame.opcode === OPCODE.CONTINUATION) {
      if (this._fragments === null) {
        throw new WebSocketError(1002, 'Continuation frame without a message');
      }
      this._fragmentBytes += frame.payload.length;
      if (this._fragmentBytes > this.maxPayload) {
        throw new WebSocketError(1009, 'Message exceeds maxPayload');
      }
      this._fragments.push(frame.payload);
      if (frame.fin) {
        const opcode = this._fragmentOpcode;
        const compressed = this._fragmentCompressed;
        const payload = concatBytes(...this._fragments);
        this._fragments = null;
        this._fragmentOpcode = 0;
        this._fragmentBytes = 0;
        this._fragmentCompressed = false;
        this._emitMessage(opcode, payload, compressed);
      }
      return;
    }
    throw new WebSocketError(1002, `Unknown opcode: ${frame.opcode}`);
  }

  /** @param {number} opcode @param {Uint8Array} payload */
  _handleControl(opcode, payload) {
    if (opcode === OPCODE.PING) {
      this.emit('ping', Uint8Array.from(payload));
      if (this.readyState === READY_STATE.OPEN) this._sendFrame(true, OPCODE.PONG, payload);
      return;
    }
    if (opcode === OPCODE.PONG) {
      this.emit('pong', Uint8Array.from(payload));
      return;
    }
    if (opcode === OPCODE.CLOSE) {
      this._handleClose(payload);
      return;
    }
    throw new WebSocketError(1002, `Unknown control opcode: ${opcode}`);
  }

  /** @param {Uint8Array} payload */
  _handleClose(payload) {
    if (payload.length === 1) throw new WebSocketError(1002, 'Invalid close frame length');
    let code = 1005;
    let reason = '';
    if (payload.length >= 2) {
      code = (payload[0] << 8) | payload[1];
      if (!isValidCloseCode(code)) {
        throw new WebSocketError(1002, `Invalid close code: ${code}`);
      }
      reason = decodeUtf8Strict(payload.subarray(2));
      if (reason === null) throw new WebSocketError(1007, 'Invalid UTF-8 in close reason');
    }
    this._closeReceived = true;
    this._closeCode = code;
    this._closeReason = reason;
    if (!this._closeSent) {
      this._closeSent = true;
      this.readyState = READY_STATE.CLOSING;
      this._sendFrame(true, OPCODE.CLOSE, payload);
    }
    this._finishClose();
  }

  /** @param {number} opcode @param {Uint8Array} payload
   *  @param {boolean} [compressed] */
  _emitMessage(opcode, payload, compressed = false) {
    if (compressed) {
      try {
        payload = inflateMessage(payload);
      } catch (error) {
        this._protocolFailure(new WebSocketError(1002,
          `Invalid compressed message: ${error.message}`));
        return;
      }
      if (payload.length > this.maxPayload) {
        this._protocolFailure(new WebSocketError(1009, 'Message exceeds maxPayload'));
        return;
      }
    }
    if (opcode === OPCODE.TEXT) {
      const text = decodeUtf8Strict(payload);
      if (text === null) {
        this._protocolFailure(new WebSocketError(1007, 'Invalid UTF-8 in text message'));
        return;
      }
      this.emit('message', text, false);
      return;
    }
    this.emit('message', Uint8Array.from(payload), true);
  }

  /** @param {Error} error */
  _protocolFailure(error) {
    const code = error instanceof WebSocketError ? error.code : 1002;
    if (this.readyState === READY_STATE.CLOSED) return;
    if (!this._errorEmitted) {
      this._errorEmitted = true;
      this.emit('error', error instanceof Error ? error : new WebSocketError(code, String(error)));
    }
    if (!this._closeSent) {
      this._closeSent = true;
      this._closeCode = code;
      this._closeReason = error.message || '';
      try {
        this._sendFrame(true, OPCODE.CLOSE, closePayload(code, error.message || ''));
      } catch {
        // The transport is already unusable; fall through to close.
      }
    }
    this.readyState = READY_STATE.CLOSING;
    this._finishClose();
  }

  /** @param {Error} error */
  _socketFailure(error) {
    if (!this._errorEmitted) {
      this._errorEmitted = true;
      this.emit('error', error);
    }
    this._abnormalClose(1006, 'Connection error');
  }

  /** @param {number} code @param {string} reason */
  _abnormalClose(code, reason) {
    if (this.readyState === READY_STATE.CLOSED) return;
    this._closeCode = code;
    this._closeReason = reason;
    this._detach();
    this.readyState = READY_STATE.CLOSED;
    if (typeof this.socket.destroy === 'function') this.socket.destroy();
    this._emitClose();
  }

  _socketClosed() {
    if (this.readyState === READY_STATE.CLOSED && this._closeEmitted) return;
    this._detach();
    this.readyState = READY_STATE.CLOSED;
    this._emitClose();
  }

  _finishClose() {
    if (this.readyState === READY_STATE.CLOSED) return;
    this._detach();
    this.readyState = READY_STATE.CLOSED;
    if (typeof this.socket.end === 'function') this.socket.end();
    else if (typeof this.socket.destroy === 'function') this.socket.destroy();
    this._emitClose();
  }

  _emitClose() {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.emit('close', this._closeCode, this._closeReason);
  }

  _detach() {
    if (this._detached) return;
    this._detached = true;
    if (typeof this.socket.off === 'function') {
      this.socket.off('data', this._onData);
      this.socket.off('end', this._onEnd);
      this.socket.off('error', this._onError);
      this.socket.off('close', this._onClose);
    }
  }
}

// ------------------------------------------------------------------- handshake

/** @param {any} value @returns {boolean} */
function isBytes(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** @param {string|string[]|null|undefined} value @returns {string[]} */
function splitTokens(value) {
  if (value == null) return [];
  const text = Array.isArray(value) ? value.join(',') : String(value);
  const out = [];
  for (const part of text.split(',')) {
    const token = part.trim();
    if (token) out.push(token);
  }
  return out;
}

/** @param {object} headers @param {string} name @returns {string} */
function headerValue(headers, name) {
  const value = headers ? headers[name] : undefined;
  if (Array.isArray(value)) return value.join(', ');
  return value == null ? '' : String(value);
}

/** @param {string} text @returns {boolean} */
function isToken(text) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(text);
}

/** @param {object} req */
function validateUpgradeRequest(req) {
  if (!req || req.method !== 'GET') {
    throw new WebSocketError(400, 'WebSocket upgrade requires GET', { status: 400 });
  }
  if (!(req.httpVersionMajor === 1 && req.httpVersionMinor >= 1)) {
    throw new WebSocketError(400, 'WebSocket upgrade requires HTTP/1.1', { status: 400 });
  }
  const upgrade = splitTokens(headerValue(req.headers, 'upgrade')).map((token) => token.toLowerCase());
  if (!upgrade.includes('websocket')) {
    throw new WebSocketError(400, 'Missing Upgrade: websocket', { status: 400 });
  }
  const connection = splitTokens(headerValue(req.headers, 'connection')).map((token) => token.toLowerCase());
  if (!connection.includes('upgrade')) {
    throw new WebSocketError(400, 'Missing Connection: Upgrade', { status: 400 });
  }
  const version = headerValue(req.headers, 'sec-websocket-version').trim();
  if (version !== WEBSOCKET_VERSION) {
    throw new WebSocketError(426, `Unsupported WebSocket version: ${version || 'none'}`, {
      status: 426,
      headers: { 'sec-websocket-version': WEBSOCKET_VERSION },
    });
  }
  const key = headerValue(req.headers, 'sec-websocket-key').trim();
  if (!key) throw new WebSocketError(400, 'Missing Sec-WebSocket-Key', { status: 400 });
  let decoded;
  try {
    decoded = base64Decode(key);
  } catch {
    decoded = EMPTY;
  }
  if (decoded.length !== 16) {
    throw new WebSocketError(400, 'Invalid Sec-WebSocket-Key', { status: 400 });
  }
  return key;
}

/** @param {object} options @param {string[]} requested @param {object} req */
function negotiateProtocol(options, requested, req) {
  if (typeof options.handleProtocols === 'function') {
    const chosen = options.handleProtocols(requested, req);
    if (chosen == null || chosen === '') return '';
    if (!requested.includes(chosen)) {
      throw new WebSocketError(400, `Protocol was not requested: ${chosen}`, { status: 400 });
    }
    return String(chosen);
  }
  const offered = options.protocols == null
    ? []
    : (Array.isArray(options.protocols) ? options.protocols : String(options.protocols).split(','))
      .map((value) => String(value).trim())
      .filter(Boolean);
  if (offered.length === 0) return '';
  for (const protocol of requested) {
    if (offered.includes(protocol)) return protocol;
  }
  if (options.requireProtocol === true) {
    throw new WebSocketError(400, 'No requested subprotocol is supported', { status: 400 });
  }
  return '';
}

/** @param {object|Map|Array<[string,string]>} headers @returns {string} */
function serializeExtraHeaders(headers) {
  let text = '';
  const add = (name, value) => {
    const key = String(name);
    if (!isToken(key)) throw new WebSocketError(400, `Invalid header name: ${key}`, { status: 400 });
    for (const item of (Array.isArray(value) ? value : [value])) {
      const textValue = String(item);
      if (/[\r\n\0]/.test(textValue)) {
        throw new WebSocketError(400, `Invalid header value for ${key}`, { status: 400 });
      }
      text += `${key}: ${textValue}\r\n`;
    }
  };
  if (headers instanceof Map) {
    for (const [name, value] of headers) add(name, value);
  } else if (Array.isArray(headers)) {
    for (const pair of headers) add(pair[0], pair[1]);
  } else if (headers) {
    for (const name of Object.keys(headers)) add(name, headers[name]);
  }
  return text;
}

/**
 * Complete the server side of an upgrade that `http.js` has already parsed.
 *
 * `head` is any bytes received after the request headers; they are fed into
 * the new connection so frames that raced the handshake are not lost.
 *
 * @param {object} req `IncomingMessage`
 * @param {object} socket `socket.js` Socket
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|object} [head]
 * @param {{protocols?:string|string[], handleProtocols?:function,
 *   headers?:object, maxPayload?:number, requireProtocol?:boolean,
 *   origin?:string|string[]|function}} [options]
 * @returns {WebSocket}
 */
export function acceptWebSocket(req, socket, head, options = {}) {
  if (head && typeof head === 'object' && !isBytes(head)) {
    options = head;
    head = EMPTY;
  }
  if (!socket || typeof socket.write !== 'function') {
    throw new TypeError('acceptWebSocket requires a socket with write(bytes)');
  }
  const key = validateUpgradeRequest(req);
  const requested = splitTokens(headerValue(req.headers, 'sec-websocket-protocol'));
  for (const protocol of requested) {
    if (!isToken(protocol)) {
      throw new WebSocketError(400, `Invalid subprotocol: ${protocol}`, { status: 400 });
    }
  }
  if (options.origin != null) {
    const origin = headerValue(req.headers, 'origin');
    if (typeof options.origin === 'function') {
      if (!options.origin(origin, req)) {
        throw new WebSocketError(403, 'Origin not allowed', { status: 403 });
      }
    } else {
      const allowed = Array.isArray(options.origin) ? options.origin : [options.origin];
      if (origin && !allowed.includes(origin)) {
        throw new WebSocketError(403, 'Origin not allowed', { status: 403 });
      }
    }
  }
  const protocol = negotiateProtocol(options, requested, req);
  const maxPayload = options.maxPayload == null ? DEFAULT_MAX_PAYLOAD : Number(options.maxPayload);
  const deflate = negotiatePerMessageDeflate(
    headerValue(req.headers, 'sec-websocket-extensions'),
    options.perMessageDeflate,
  );
  let response = 'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${computeAcceptKey(key)}\r\n`;
  if (protocol) response += `Sec-WebSocket-Protocol: ${protocol}\r\n`;
  if (deflate) response += `Sec-WebSocket-Extensions: ${deflate.extension}\r\n`;
  response += serializeExtraHeaders(options.headers);
  response += '\r\n';
  socket.write(latin1Encode(response));
  const ws = new WebSocket(socket, {
    role: 'server',
    protocol,
    maxPayload,
    perMessageDeflate: deflate ? { threshold: deflate.threshold } : false,
    extensions: deflate ? deflate.extension : '',
  });
  const pending = head == null ? EMPTY : toBytes(head);
  if (pending.length > 0) Promise.resolve().then(() => ws._receive(pending));
  return ws;
}

/**
 * Parse a `ws://` or `wss://` URL into the parts used by the handshake.
 * @param {string} input
 */
export function parseWebSocketUrl(input) {
  const text = String(input);
  const match = /^(wss?):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(text);
  if (!match) throw new WebSocketError(1002, `Invalid WebSocket URL: ${text}`);
  const secure = match[1].toLowerCase() === 'wss';
  const authority = match[2];
  const path = match[3] || '/';
  const search = match[4] || '';
  let hostname = authority;
  let port = secure ? 443 : 80;
  if (authority[0] === '[') {
    const close = authority.indexOf(']');
    if (close < 0) throw new WebSocketError(1002, `Invalid WebSocket host: ${authority}`);
    hostname = authority.slice(0, close + 1);
    if (authority[close + 1] === ':') port = Number(authority.slice(close + 2));
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      hostname = authority.slice(0, colon);
      port = Number(authority.slice(colon + 1));
    }
  }
  if (!hostname) throw new WebSocketError(1002, `Invalid WebSocket host: ${authority}`);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new WebSocketError(1002, `Invalid WebSocket port: ${authority}`);
  }
  return { secure, host: authority, hostname, port, path, search, resource: path + search, protocol: secure ? 'wss:' : 'ws:' };
}

/** @param {Uint8Array} bytes @returns {number} */
function findHeaderEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

/**
 * Open a client connection over an already-connected socket.
 *
 * The socket is supplied by the caller, so this works with `socket.js`, a
 * Node adapter or the in-memory stack. The returned promise resolves after
 * the `101` response has been validated.
 *
 * @param {{socket:object, url:string, protocols?:string|string[],
 *   headers?:object, origin?:string, maxPayload?:number, timeout?:number}} options
 * @returns {Promise<WebSocket>}
 */
export function connectWebSocket(options) {
  if (typeof options === 'string') options = { url: options };
  const socket = options.socket;
  if (!socket || typeof socket.write !== 'function') {
    throw new TypeError('connectWebSocket requires options.socket');
  }
  const url = parseWebSocketUrl(options.url || '/');
  const protocols = options.protocols == null
    ? []
    : (Array.isArray(options.protocols) ? options.protocols : String(options.protocols).split(','))
      .map((value) => String(value).trim())
      .filter(Boolean);
  for (const protocol of protocols) {
    if (!isToken(protocol)) throw new WebSocketError(1002, `Invalid subprotocol: ${protocol}`);
  }
  const key = base64Encode(randomBytes(16));
  const expectedAccept = computeAcceptKey(key);
  let request = `GET ${url.resource} HTTP/1.1\r\n` +
    `Host: ${url.host}\r\n` +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Key: ${key}\r\n` +
    `Sec-WebSocket-Version: ${WEBSOCKET_VERSION}\r\n`;
  if (protocols.length > 0) request += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
  if (options.origin) request += `Origin: ${options.origin}\r\n`;
  const offerDeflate = deflateEnabled(options.perMessageDeflate);
  if (offerDeflate) {
    request += 'Sec-WebSocket-Extensions: permessage-deflate; ' +
      'client_no_context_takeover; server_no_context_takeover\r\n';
  }
  request += serializeExtraHeaders(options.headers);
  request += '\r\n';

  return new Promise((resolve, reject) => {
    let buffer = EMPTY;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (typeof socket.off === 'function') {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      }
      if (timer != null && typeof clearTimeout === 'function') clearTimeout(timer);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof socket.destroy === 'function') socket.destroy();
      reject(error);
    };
    const onError = (error) => fail(error instanceof Error ? error : new Error(String(error)));
    const onClose = () => fail(new WebSocketError(1006, 'Socket closed during handshake'));
    const onData = (chunk) => {
      if (settled) return;
      buffer = buffer.length === 0 ? toBytes(chunk) : concatBytes(buffer, toBytes(chunk));
      const end = findHeaderEnd(buffer);
      if (end < 0) return;
      let head;
      try {
        head = parseHttpResponseHead(buffer.subarray(0, end));
      } catch (error) {
        fail(error);
        return;
      }
      if (head.statusCode !== 101) {
        fail(new WebSocketError(head.statusCode, `Handshake failed: ${head.statusCode} ${head.statusMessage}`, {
          status: head.statusCode,
        }));
        return;
      }
      const upgrade = splitTokens(headerValue(head.headers, 'upgrade')).map((token) => token.toLowerCase());
      const connection = splitTokens(headerValue(head.headers, 'connection')).map((token) => token.toLowerCase());
      if (!upgrade.includes('websocket') || !connection.includes('upgrade')) {
        fail(new WebSocketError(1002, 'Server did not confirm the WebSocket upgrade'));
        return;
      }
      const accept = headerValue(head.headers, 'sec-websocket-accept').trim();
      if (accept !== expectedAccept) {
        fail(new WebSocketError(1002, 'Invalid Sec-WebSocket-Accept'));
        return;
      }
      const protocol = headerValue(head.headers, 'sec-websocket-protocol').trim();
      if (protocol) {
        if (!protocols.includes(protocol)) {
          fail(new WebSocketError(1002, `Server selected an unrequested protocol: ${protocol}`));
          return;
        }
      }
      let deflate = null;
      try {
        deflate = acceptPerMessageDeflateResponse(
          headerValue(head.headers, 'sec-websocket-extensions'),
          offerDeflate,
        );
      } catch (error) {
        fail(error);
        return;
      }
      const leftover = buffer.subarray(end + 4);
      settled = true;
      cleanup();
      let ws;
      try {
        ws = new WebSocket(socket, {
          role: 'client',
          protocol,
          maxPayload: options.maxPayload,
          perMessageDeflate: deflate ? { threshold: 0 } : false,
          extensions: deflate ? deflate.extension : '',
        });
      } catch (error) {
        reject(error);
        return;
      }
      resolve(ws);
      if (leftover.length > 0) Promise.resolve().then(() => ws._receive(leftover));
    };

    if (typeof socket.on !== 'function') {
      reject(new TypeError('connectWebSocket socket must be an EventEmitter'));
      return;
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    if (typeof options.timeout === 'number' && options.timeout > 0 &&
        typeof setTimeout === 'function') {
      timer = setTimeout(() => fail(new WebSocketError(1002, 'Handshake timed out')), options.timeout);
    }
    try {
      socket.write(latin1Encode(request));
    } catch (error) {
      fail(error);
    }
  });
}

// ---------------------------------------------------------------------- server

/** @param {object} socket @param {number} status @param {string} message @param {object} [headers] */
export function rejectUpgrade(socket, status, message, headers) {
  if (!socket || typeof socket.write !== 'function') return;
  const body = latin1Encode(message ? `${message}\n` : '');
  let head = `HTTP/1.1 ${status} ${httpStatusText(status)}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\n`;
  if (headers) head += serializeExtraHeaders(headers);
  head += '\r\n';
  try {
    socket.write(latin1Encode(head));
    socket.write(body);
    if (typeof socket.end === 'function') socket.end();
    else if (typeof socket.destroy === 'function') socket.destroy();
  } catch {
    if (typeof socket.destroy === 'function') socket.destroy();
  }
}

/** @param {number} status @returns {string} */
function httpStatusText(status) {
  return {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    426: 'Upgrade Required',
    500: 'Internal Server Error',
  }[status] || 'Error';
}

/**
 * A WebSocket server that attaches to `HttpServer.onUpgrade`.
 *
 * Events: `connection(ws, req)`, `error(error)`.
 */
export class WebSocketServer extends EventEmitter {
  /**
   * @param {{handler?:function, path?:string|RegExp|function,
   *   protocols?:string|string[], handleProtocols?:function,
   *   maxPayload?:number, verifyClient?:function, origin?:any,
   *   noServer?:boolean}} [options]
   */
  constructor(options = {}) {
    super();
    if (typeof options === 'function') options = { handler: options };
    this.options = options;
    this.handler = options.handler || options.onConnection || null;
    this.path = options.path == null ? undefined : options.path;
    this.clients = new Set();
    this.httpServer = null;
    this._upgradeHandler = null;
  }

  /** @param {object} req @returns {boolean} */
  _matches(req) {
    const path = this.path;
    if (path == null) return true;
    if (typeof path === 'function') return Boolean(path(req));
    if (path instanceof RegExp) return path.test(req.path || req.url || '/');
    return String(path) === (req.path || req.url || '/');
  }

  /**
   * Install this server on an `HttpServer`, preserving any previous upgrade
   * handler for requests this server does not claim.
   * @param {object} httpServer
   * @returns {WebSocketServer}
   */
  attach(httpServer) {
    if (!httpServer || typeof httpServer.connect !== 'function') {
      throw new TypeError('WebSocketServer.attach requires an HttpServer');
    }
    const previous = typeof httpServer.onUpgrade === 'function' ? httpServer.onUpgrade : null;
    httpServer.onUpgrade = (req, socket, head) => {
      if (!this._matches(req)) {
        if (previous) previous(req, socket, head);
        else rejectUpgrade(socket, 404, 'No WebSocket handler for this path');
        return;
      }
      this.handleUpgrade(req, socket, head);
    };
    this.httpServer = httpServer;
    return this;
  }

  /**
   * Validate and accept one upgrade. Used directly by custom `onUpgrade`
   * handlers and by `attach()`.
   * @param {object} req
   * @param {object} socket
   * @param {Uint8Array} [head]
   * @returns {WebSocket|undefined}
   */
  handleUpgrade(req, socket, head) {
    const accept = () => {
      let ws;
      try {
        ws = acceptWebSocket(req, socket, head || EMPTY, this.options);
      } catch (error) {
        if (typeof this.emit === 'function') this.emit('error', error);
        rejectUpgrade(socket, error.status || 400, error.message, error.headers);
        return undefined;
      }
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      this.emit('connection', ws, req);
      if (typeof this.handler === 'function') this.handler(ws, req);
      return ws;
    };
    const verify = this.options.verifyClient;
    if (typeof verify === 'function') {
      let result;
      try {
        result = verify({
          origin: headerValue(req.headers, 'origin'),
          secure: req.secure === true,
          req,
          socket,
        });
      } catch (error) {
        rejectUpgrade(socket, 403, error.message || 'Forbidden');
        return undefined;
      }
      if (result && typeof result.then === 'function') {
        result.then((ok) => {
          if (ok === false) rejectUpgrade(socket, 403, 'Forbidden');
          else accept();
        }, (error) => rejectUpgrade(socket, 403, error && error.message ? error.message : 'Forbidden'));
        return undefined;
      }
      if (result === false) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return undefined;
      }
    }
    return accept();
  }

  /** Start a closing handshake for every client. */
  close(code = 1001, reason = 'Server shutting down') {
    for (const ws of [...this.clients]) {
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    }
    this.clients.clear();
    return this;
  }
}

/** @param {object} [options] @returns {WebSocketServer} */
export function createWebSocketServer(options) {
  return new WebSocketServer(options);
}
