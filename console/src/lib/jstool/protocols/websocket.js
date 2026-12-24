// websocket.js — PURE JS WebSocket — RFC 6455 — NO node:ws, NO OS, NO TextEncoder
// Handshake + framing with strict RFC 6455 validation:
//   - rsv1/2/3 MUST be 0 (no negotiated extensions) else protocol error
//   - unknown/reserved opcodes -> protocol error (3-7, B-F)
//   - control frames (8/9/A) MUST be fin=1 and payload <= 125 bytes
//   - min-length rule: 126/127 extended lengths MUST NOT encode lengths
//     that fit in the shorter forms; 64-bit length MSB MUST be 0
//   - client frames MUST be masked, server frames MUST NOT (mask asymmetry)
//   - fragmentation with CONTINUATION (0), control frames may interject
//   - text messages MUST be valid UTF-8 (RFC 3629) -> closes 1007 otherwise
//   - close frame status-code validation per RFC 6455 7.4.1/7.4.2
// Running as main: prints 'websocket self-test passed' (node + qjs).

import { utf8, utf8Decode } from './hpack.js';
import { hostRandomBytes } from '../../host-entropy.js';

export const OPCODE = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xA };
export const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const CLOSE_CODE = {
  NORMAL: 1000, GOING_AWAY: 1001, PROTOCOL_ERROR: 1002, UNSUPPORTED: 1003,
  INVALID_PAYLOAD: 1007, POLICY: 1008, TOO_BIG: 1009, INTERNAL: 1011,
};

export class WsError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

// closest HTTP status language for connections that never ws'd
function protocolError(msg) { return new WsError(msg, CLOSE_CODE.PROTOCOL_ERROR); }

// ———— pure SHA-1 + b64 (Sec-WebSocket-Accept) ————
function rotl(v, n) { return ((v << n) | (v >>> (32 - n))) >>> 0; }
export function sha1Digest(bytes) {
  const u8 = toU8(bytes);
  const bitLen = u8.length * 8;
  const withPad = Math.ceil((u8.length + 9) / 64) * 64;
  const buf = new Uint8Array(withPad);
  buf.set(u8, 0);
  buf[u8.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 4, bitLen >>> 0, false);
  dv.setUint32(withPad - 8, Math.floor(bitLen / 0x100000000), false);
  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
  const w = new Uint32Array(80);
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6; }
      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false); odv.setUint32(8, h2, false);
  odv.setUint32(12, h3, false); odv.setUint32(16, h4, false);
  return out;
}

function toBase64(bytes) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '', i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += chars[(v >>> 18) & 63] + chars[(v >>> 12) & 63] + chars[(v >>> 6) & 63] + chars[v & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) { const v = bytes[i] << 16; out += chars[(v >>> 18) & 63] + chars[(v >>> 12) & 63] + '=='; }
  else if (rem === 2) { const v = (bytes[i] << 16) | (bytes[i + 1] << 8); out += chars[(v >>> 18) & 63] + chars[(v >>> 12) & 63] + chars[(v >>> 6) & 63] + '='; }
  return out;
}

export function computeAccept(key) {
  return toBase64(sha1Digest(String(key).trim() + WS_MAGIC));
}

function hexOf(u8) { let s = ''; for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0'); return s; }

// ———— handshake codec ————
export function encodeHandshakeRequest({ path = '/', host = 'localhost', key = null, protocols = [], version = 13, headers = {} }) {
  const k = key || toBase64(randomBytes(16));
  let h = `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${k}\r\nSec-WebSocket-Version: ${version}\r\n`;
  if (protocols.length) h += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
  for (const [kk, vv] of Object.entries(headers)) h += `${kk}: ${vv}\r\n`;
  h += '\r\n';
  return { bytes: utf8(h), key: k };
}
export function encodeHandshakeResponse(key, protocol = null, headers = {}) {
  const accept = computeAccept(key);
  let h = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n`;
  if (protocol) h += `Sec-WebSocket-Protocol: ${protocol}\r\n`;
  for (const [k, v] of Object.entries(headers)) h += `${k}: ${v}\r\n`;
  h += '\r\n';
  return utf8(h);
}
export function decodeHandshake(buf) {
  const text = utf8Decode(toU8(buf));
  const headerEnd = text.indexOf('\r\n\r\n');
  if (headerEnd === -1) throw protocolError('handshake incomplete');
  const head = text.slice(0, headerEnd);
  const lines = head.split('\r\n');
  const start = lines[0];
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
  }
  const isResponse = start.startsWith('HTTP/');
  let method, path, status;
  if (isResponse) { const m = start.match(/^HTTP\/1\.1\s+(\d{3})/); status = m ? parseInt(m[1], 10) : 101; }
  else { const m = start.match(/^(\S+)\s+(\S+)\s+HTTP\/1\.1$/); if (!m) throw protocolError('bad request line'); method = m[1]; path = m[2]; }
  return { isResponse, method, path, status, headers, raw: toU8(buf).slice(headerEnd + 4) };
}
export function validateHandshakeRequest(hs) {
  if (hs.isResponse) throw protocolError('expected client handshake');
  if (hs.method !== 'GET') throw protocolError('bad method');
  if ((hs.headers['upgrade'] || '').toLowerCase() !== 'websocket') throw protocolError('bad upgrade');
  if (!/upgrade/i.test(hs.headers['connection'] || '')) throw protocolError('bad connection');
  if (hs.headers['sec-websocket-version'] !== '13') throw protocolError('unsupported version');
  const key = hs.headers['sec-websocket-key'];
  if (!key) throw protocolError('missing sec-websocket-key');
  if (key.length !== 24) throw protocolError('bad key length');
  return key;
}
export function validateHandshakeResponse(hs, expectedAccept, expectedProtocol) {
  if (!hs.isResponse) throw protocolError('expected server handshake');
  if (hs.status !== 101) throw protocolError(`bad status ${hs.status}`);
  if (hs.headers['sec-websocket-accept'] !== expectedAccept) throw protocolError('accept mismatch');
  if (expectedProtocol && hs.headers['sec-websocket-protocol'] !== expectedProtocol) throw protocolError('protocol mismatch');
  return hs;
}

// ———— frame codec ————
function isControl(op) { return op & 0x8; }

export function encodeWsFrame({ opcode = OPCODE.TEXT, payload = null, fin = true, masked = false, maskKey = null, rsv1 = 0, rsv2 = 0, rsv3 = 0 }) {
  if ((opcode & ~0xF) !== 0) throw protocolError('bad opcode');
  if ((opcode >= 0x3 && opcode <= 0x7) || (opcode >= 0xB)) throw protocolError('reserved opcode');
  if (isControl(opcode) && !fin) throw protocolError('control frame fragmented');
  const pay = payload != null ? toU8(payload) : new Uint8Array(0);
  if (isControl(opcode) && pay.length > 125) throw protocolError('control frame too long');
  if (pay.length > 0xFFFFFFFF) throw protocolError('payload too large');
  let headerLen = 2;
  if (pay.length > 125 && pay.length < 65536) headerLen += 2;
  else if (pay.length >= 65536) headerLen += 8;
  if (masked) headerLen += 4;
  const buf = new Uint8Array(headerLen + pay.length);
  buf[0] = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | (rsv2 ? 0x20 : 0) | (rsv3 ? 0x10 : 0) | opcode;
  let p = 1;
  if (pay.length <= 125) { buf[1] = (masked ? 0x80 : 0) | pay.length; p = 2; }
  else if (pay.length < 65536) {
    buf[1] = (masked ? 0x80 : 0) | 126;
    buf[2] = (pay.length >>> 8) & 0xFF; buf[3] = pay.length & 0xFF; p = 4;
  } else {
    buf[1] = (masked ? 0x80 : 0) | 127;
    const dv = new DataView(buf.buffer);
    dv.setUint32(2, 0, false); dv.setUint32(6, pay.length >>> 0, false); p = 10;
  }
  if (masked) {
    const key = maskKey || randomBytes(4);
    if (key.length !== 4) throw protocolError('bad mask key');
    buf.set(key, p); p += 4;
    for (let i = 0; i < pay.length; i++) buf[p + i] = pay[i] ^ key[i % 4];
  } else {
    buf.set(pay, p);
  }
  return buf;
}

// Decodes one frame. Returns null on incomplete/truncated input (streaming),
// throws WsError on a violation. `clientFrame` names the direction:
//   true  = from client (MUST be masked)   -> default, used by the server
//   false = from server (MUST NOT be masked) -> used by the client
export function decodeWsFrame(buf, offset = 0, opts = {}) {
  const u8 = toU8(buf);
  const mode = opts.clientFrame !== undefined ? opts.clientFrame : true;
  if (offset + 2 > u8.length) return null;
  const b0 = u8[offset], b1 = u8[offset + 1];
  const fin = (b0 & 0x80) !== 0, rsv1 = (b0 & 0x40) !== 0, rsv2 = (b0 & 0x20) !== 0, rsv3 = (b0 & 0x10) !== 0;
  const opcode = b0 & 0x0F;
  const masked = (b1 & 0x80) !== 0;
  let payloadLen = b1 & 0x7F;
  let pos = offset + 2;
  const extForm = payloadLen;
  if (payloadLen === 126) {
    if (pos + 2 > u8.length) return null;
    payloadLen = (u8[pos] << 8) | u8[pos + 1]; pos += 2;
    if (payloadLen <= 125) throw protocolError('non-minimal 16-bit length');
  } else if (payloadLen === 127) {
    if (pos + 8 > u8.length) return null;
    if (u8[pos] & 0x80) throw protocolError('64-bit length MSB set');
    const hi = (u8[pos] << 24) | (u8[pos + 1] << 16) | (u8[pos + 2] << 8) | u8[pos + 3];
    if (hi !== 0) throw protocolError('payload > 2^32 unsupported');
    payloadLen = ((u8[pos + 4] << 24) | (u8[pos + 5] << 16) | (u8[pos + 6] << 8) | u8[pos + 7]) >>> 0;
    pos += 8;
    if (payloadLen <= 0xFFFF) throw protocolError('non-minimal 64-bit length');
  }
  if (rsv1 || rsv2 || rsv3) throw protocolError('rsv bits set without extension');
  if (opcode >= 0x3 && opcode <= 0x7) throw protocolError('reserved non-control opcode');
  if (opcode >= 0xB) throw protocolError('reserved control opcode');
  if (isControl(opcode)) {
    if (!fin) throw protocolError('control frame fragmented');
    if (payloadLen > 125) throw protocolError('control frame too long');
  }
  if (mode === true && !masked) throw protocolError('client frame not masked');
  if (mode === false && masked) throw protocolError('server frame masked');
  if (masked) {
    if (pos + 4 > u8.length) return null;
    pos += 4;
  }
  if (pos + payloadLen > u8.length) return null;
  let payload = u8.slice(pos, pos + payloadLen);
  if (masked) {
    const key = u8.slice(pos - 4, pos);
    const decoded = new Uint8Array(payloadLen);
    for (let i = 0; i < payloadLen; i++) decoded[i] = payload[i] ^ key[i % 4];
    payload = decoded;
  }
  return {
    fin, rsv1, rsv2, rsv3, opcode, masked, payloadLen, extForm, payload,
    totalLength: pos + payloadLen - offset,
    isText: opcode === OPCODE.TEXT, isBinary: opcode === OPCODE.BINARY,
    isClose: opcode === OPCODE.CLOSE, isPing: opcode === OPCODE.PING, isPong: opcode === OPCODE.PONG,
  };
}

export function decodeWsFrames(buf, opts = {}) {
  const u8 = toU8(buf);
  const frames = [];
  let off = 0;
  while (off < u8.length) {
    const f = decodeWsFrame(u8, off, opts);
    if (!f) break;
    frames.push(f);
    off += f.totalLength;
  }
  return { frames, leftover: u8.slice(off) };
}

// strict UTF-8 (RFC 3629): rejects overlongs, surrogates, >U+10FFFF, truncated
export function validateUtf8(u8) {
  let i = 0, n = u8.length;
  while (i < n) {
    const b = u8[i];
    if (b < 0x80) { i++; continue; }
    let m, cp;
    if ((b & 0xE0) === 0xC0) { m = 1; cp = b & 0x1F; }
    else if ((b & 0xF0) === 0xE0) { m = 2; cp = b & 0x0F; }
    else if ((b & 0xF8) === 0xF0) { m = 3; cp = b & 0x07; }
    else return false;
    if (i + m >= n + (m === 3 ? 1 : 0)) return false; // continuation(s) missing
    if (i + m > n - 1 && m > 1) return false;
    for (let j = 1; j <= m; j++) {
      if (i + j >= n) return false;
      const c = u8[i + j];
      if ((c & 0xC0) !== 0x80) return false;
      cp = (cp << 6) | (c & 0x3F);
    }
    if ((m === 1 && cp < 0x80) || (m === 2 && cp < 0x800) || (m === 3 && cp < 0x10000)) return false;
    if (cp > 0x10FFFF) return false;
    if (cp >= 0xD800 && cp <= 0xDFFF) return false;
    i += m + 1;
  }
  return true;
}

// ———— close-frame status-code rules (RFC 6455 7.4.1 / 7.4.2) ————
export function validateClosePayload(payload) {
  if (payload.length === 0) return { code: null, reason: '' };
  if (payload.length === 1) throw protocolError('close body length 1');
  const code = (payload[0] << 8) | payload[1];
  const reason = utf8Decode(payload.slice(2));
  if (!(code >= 1000 && code <= 1003) && !(code >= 1007 && code <= 1011) && !(code >= 3000 && code <= 4999)) {
    throw protocolError(`invalid close code ${code}`);
  }
  if (!validateUtf8(payload.slice(2))) throw protocolError('close reason invalid utf8');
  return { code, reason };
}

// ———— framing assembly ————
const MSG_NONE = 0, MSG_TXT = 1, MSG_BIN = 2;

// state machine over frames; returns server-bound reply frames
function pumpFrames(state, frames, handler, out) {
  for (const f of frames) {
    if (f.isPing) {
      out.push(encodeWsFrame({ opcode: OPCODE.PONG, payload: f.payload, fin: true }));
      continue;
    }
    if (f.isPong) continue;
    if (f.isClose) {
      const info = validateClosePayload(f.payload); // throws 1002 on bad code
      out.push(encodeWsFrame({ opcode: OPCODE.CLOSE, payload: f.payload, fin: true, masked: false }));
      state.closed = true;
      if (handler && handler.onClose) { try { handler.onClose(info, { code: info.code ?? 1000 }); } catch { /* peer response */ } }
      continue;
    }
    const isCont = f.opcode === OPCODE.CONTINUATION;
    if (f.opcode === OPCODE.TEXT) {
      if (state.msgType !== MSG_NONE) throw protocolError('new data frame during fragmented message');
      if (f.fin) {
        if (!validateUtf8(f.payload)) throw protocolError('invalid utf8 text');
        dispatchMessage(handler, f.payload, true, out);
        continue;
      }
      if (!validateUtf8(f.payload)) throw protocolError('invalid utf8 text');
      state.msgType = MSG_TXT; state.frag = f.payload.slice();
      continue;
    }
    if (f.opcode === OPCODE.BINARY) {
      if (state.msgType !== MSG_NONE) throw protocolError('new data frame during fragmented message');
      if (f.fin) { dispatchMessage(handler, f.payload, false, out); continue; }
      state.msgType = MSG_BIN; state.frag = f.payload.slice();
      continue;
    }
    if (isCont) {
      if (state.msgType === MSG_NONE) throw protocolError('continuation without message');
      state.frag = concat([state.frag, f.payload]);
      if (f.fin) {
        const isText = state.msgType === MSG_TXT;
        if (isText && !validateUtf8(state.frag)) throw protocolError('invalid utf8 text');
        const msg = state.frag; state.msgType = MSG_NONE; state.frag = new Uint8Array(0);
        dispatchMessage(handler, msg, isText, out);
      }
      continue;
    }
    throw protocolError('unreachable opcode');
  }
}

// dispatch to handler (message + reply callable that queues server frames)
function dispatchMessage(handler, payload, isText, out) {
  if (!handler || !handler.onMessage) return;
  const reply = (data, opts = {}) => {
    const isStr = typeof data === 'string';
    out.push(encodeWsFrame({
      opcode: opts.opcode ?? (isStr ? OPCODE.TEXT : OPCODE.BINARY),
      payload: data, fin: true, masked: false,
    }));
    return data;
  };
  handler.onMessage(isText ? utf8Decode(payload) : payload, reply, { type: isText ? 'text' : 'binary', fin: true });
}

// ———— server ————
export class WebSocketServer {
  constructor({ onMessage, onClose = null, acceptPayloadMax = 0x7FFFFFFF } = {}) {
    this.onMessage = onMessage || null; // (message, reply, {type}) — async allowed
    this.onClose = onClose;
    this.acceptPayloadMax = acceptPayloadMax;
    this.connections = new Map(); // id -> state
    this.nextId = 1;
  }
  // bytes in -> bytes out. Everything inside a single call is processed
  // synchronously (loopback; no real sockets).
  handle(raw, connId = null) {
    const u8 = toU8(raw);
    const isHandshake = u8.length >= 4 && u8[0] === 0x47 && u8[1] === 0x45 && u8[2] === 0x54 && u8[3] === 0x20; // "GET "
    if (isHandshake) {
      const hs = decodeHandshake(u8);
      const key = validateHandshakeRequest(hs);
      const id = connId || String(this.nextId++);
      this.connections.set(id, { msgType: MSG_NONE, frag: new Uint8Array(0), closed: false, handshakeDone: true });
      const resp = encodeHandshakeResponse(key, hs.headers['sec-websocket-protocol'] || null);
      const out = [resp];
      if (hs.raw.length) {
        // frames pipelined with the handshake (rare): process
        const state = this.connections.get(id);
        const { frames, leftover } = decodeWsFrames(hs.raw, { clientFrame: true });
        pumpFrames(state, frames, this, out);
      }
      return concat(out);
    }
    // frames
    const id = connId || (this.connections.size ? [...this.connections.keys()][this.connections.size - 1] : null);
    const state = (id && this.connections.get(id)) || { msgType: MSG_NONE, frag: new Uint8Array(0), closed: false };
    const { frames } = decodeWsFrames(u8, { clientFrame: true });
    const out = [];
    pumpFrames(state, frames, this, out);
    if (id) this.connections.set(id, state);
    return concat(out);
  }
}

// ———— client ————
export class WebSocketClient {
  constructor(server) {
    this.server = server; // WebSocketServer or fn(bytes)->bytes
    this.handshakeKey = null;
    this.connected = false;
    this.handler = typeof server === 'function' ? server : (b) => server.handle(b);
  }
  connect(path = '/', host = 'localhost') {
    const { bytes, key } = encodeHandshakeRequest({ path, host });
    this.handshakeKey = key;
    const resp = this.handler(bytes);
    const hs = decodeHandshake(resp);
    validateHandshakeResponse(hs, computeAccept(this.handshakeKey));
    this.connected = true;
    return resp;
  }
  _roundTrip(frame) {
    const resp = this.handler(frame);
    const { frames } = decodeWsFrames(resp, { clientFrame: false });
    return frames;
  }
  send(data) {
    const isStr = typeof data === 'string';
    const frame = encodeWsFrame({ opcode: isStr ? OPCODE.TEXT : OPCODE.BINARY, payload: data, fin: true, masked: true });
    const frames = this._roundTrip(frame);
    return frames.map((f) => (f.isText ? utf8Decode(f.payload) : f.payload));
  }
  get messages() { return this._lastFrames; }
  ping(data = 'ping') {
    const frame = encodeWsFrame({ opcode: OPCODE.PING, payload: data, masked: true });
    return this._roundTrip(frame);
  }
  close(code = 1000, reason = '') {
    const payload = concat([Uint8Array.from([(code >>> 8) & 0xFF, code & 0xFF]), utf8(reason)]);
    const frame = encodeWsFrame({ opcode: OPCODE.CLOSE, payload, masked: true });
    return this._roundTrip(frame);
  }
}

function randomBytes(n) { return hostRandomBytes(n); }
function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let total = 0; for (const a of arrs) total += a.length; const o = new Uint8Array(total); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }

// ———— self test ————
function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('websocket.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('websocket.js');
  return false;
}
function hx(hex) { const s = String(hex).replace(/\s+/g, ''); const o = new Uint8Array(s.length / 2); for (let i = 0; i < s.length; i += 2) o[i / 2] = parseInt(s.slice(i, i + 2), 16); return o; }

export function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  const h = (s) => hexOf(hx(s));
  // SHA-1 accept vector (RFC 6455 §1.3 / §4.2.2)
  assert(computeAccept('dGhlIHNhbXBsZSBub25jZQ==') === 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=', 'sec-websocket-accept');
  assert(hexOf(sha1Digest(utf8('abc'))) === 'a9993e364706816aba3e25717850c26c9cd0d89d', 'sha1 vector');
  // RFC 6455 §5.7 frame examples
  assert(h('81 05 48 65 6c 6c 6f') === hexOf(encodeWsFrame({ opcode: OPCODE.TEXT, payload: 'Hello' })), 'unmasked Hello');
  assert(h('81 85 37 fa 21 3d 7f 9f 4d 51 58') === hexOf(encodeWsFrame({ opcode: OPCODE.TEXT, payload: 'Hello', masked: true, maskKey: hx('37fa213d') })), 'masked Hello');
  const unm = decodeWsFrame(hx('81 05 48 65 6c 6c 6f'), 0, { clientFrame: false });
  assert(unm && unm.payloadLen === 5 && utf8Decode(unm.payload) === 'Hello', 'decode unmasked');
  const msk = decodeWsFrame(hx('81 85 37 fa 21 3d 7f 9f 4d 51 58'));
  assert(msk && utf8Decode(msk.payload) === 'Hello', 'decode masked');
  // 16-bit and 64-bit lengths
  const f16 = encodeWsFrame({ opcode: OPCODE.BINARY, payload: new Uint8Array(256) });
  assert(f16[1] === 0x7E && f16[2] === 0x01 && f16[3] === 0x00, '16-bit length header');
  const f64 = encodeWsFrame({ opcode: OPCODE.BINARY, payload: new Uint8Array(65536) });
  assert(f64[1] === 0x7F, '64-bit length header');
  const d64 = decodeWsFrame(f64, 0, { clientFrame: false });
  assert(d64 && d64.payloadLen === 65536, '64-bit length decode');
  // strict rejections
  let threw = false;
  try { decodeWsFrame(concat([hx('81 7e 00 7c'), new Uint8Array(124).fill(0x41)])); } catch (e) { threw = e.code === 1002; }
  assert(threw, 'non-minimal 16-bit length rejected');
  threw = false;
  try { decodeWsFrame(concat([hx('89 7e 00 7e'), new Uint8Array(126).fill(0x00)])); } catch (e) { threw = e.code === 1002; }
  assert(threw, 'ping over 125 rejected');
  const rsv = encodeWsFrame({ opcode: OPCODE.TEXT, payload: 'x', rsv1: 1 });
  threw = false;
  try { decodeWsFrame(rsv, 0, { clientFrame: false }); } catch { threw = true; }
  assert(threw, 'rsv bit rejected');
  threw = false;
  try { decodeWsFrame(hx('c0 05 48 65 6c 6c 6f'), 0, { clientFrame: false }); } catch { threw = true; }
  assert(threw, 'reserved opcode rejected');
  // strict utf8
  assert(validateUtf8(utf8('héllo🧵')) === true, 'valid utf8');
  assert(validateUtf8(hx('c0 a0')) === false, 'overlong C0 rejected');
  assert(validateUtf8(hx('ed a0 80')) === false, 'surrogate rejected');
  // close code rules
  assert(validateClosePayload(new Uint8Array(0)).code === null, 'close no code');
  assert(validateClosePayload(hx('03 e8 6f 6b')).code === 1000, 'close 1000 + reason');
  threw = false;
  try { validateClosePayload(hx('03 03')); } catch { threw = true; }
  assert(threw, 'close 771 rejected');
  threw = false;
  try { validateClosePayload(hx('03 ed')); } catch { threw = true; }
  assert(threw, 'close 1005 rejected');
  // fragmented message with interjected ping, via server
  const got = [];
  const server = new WebSocketServer({ onMessage(m, reply) { got.push(m); return reply(JSON.stringify({ echo: m })); } });
  const client = new WebSocketClient(server);
  client.connect('/ws');
  const f1 = encodeWsFrame({ opcode: OPCODE.TEXT, payload: hx('48 65'), fin: false, masked: true });
  const feed = client._roundTrip(f1);
  assert(feed.length === 0, 'fragment half no reply yet');
  client.ping('hi');
  const f2 = encodeWsFrame({ opcode: OPCODE.CONTINUATION, payload: 'llo', fin: true, masked: true });
  const out = client._roundTrip(f2);
  assert(out.length === 1 && utf8Decode(out[0].payload) === JSON.stringify({ echo: 'Hello' }), 'assembled + echo');
  assert(got[0] === 'Hello', 'handler saw Hello');
  // full loopback over server.handle raw bytes
  const client2 = new WebSocketClient((b) => server.handle(b));
  client2.connect('/x');
  const replies2 = client2.send('héllo 🧵');
  assert(replies2.length === 1 && replies2[0] === JSON.stringify({ echo: 'héllo 🧵' }), 'loopback echo');
  const pong = client2.ping('p');
  assert(pong.length === 1 && pong[0].isPong && utf8Decode(pong[0].payload) === 'p', 'pong');
  const cls = client2.close(1000, 'bye');
  assert(cls.length === 1 && cls[0].isClose, 'close echoed');
  return true;
}

if (isMainRun()) {
  try { selfTest(); console.log('websocket self-test passed'); }
  catch (e) { console.log('websocket self-test FAILED:', e && e.message ? e.message : e); }
}

export default {
  computeAccept, sha1Digest, validateUtf8, validateClosePayload,
  encodeHandshakeRequest, encodeHandshakeResponse, decodeHandshake,
  validateHandshakeRequest, validateHandshakeResponse,
  encodeWsFrame, decodeWsFrame, decodeWsFrames, selfTest,
  WebSocketServer, WebSocketClient, OPCODE, WS_MAGIC, CLOSE_CODE,
};