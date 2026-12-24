// http2.js — PURE JS HTTP/2 — RFC 9113 — NO node:http2, NO OS
// Real HPACK (RFC 7541 via ./hpack.js): dynamic table, incremental indexing,
// Huffman decode. Binary framing with strict length/stream/flag validation,
// connection preface, SETTINGS/PING/GOAWAY/RST_STREAM/WINDOW_UPDATE,
// HEADERS+CONTINUATION reassembly, padding, basic flow control.
// All Uint8Array/DataView + pure utf8 — runs in browser/VM/qjs.

import { Hpack, utf8, utf8Decode } from './hpack.js';

export const FRAME = { DATA:0x0, HEADERS:0x1, PRIORITY:0x2, RST_STREAM:0x3, SETTINGS:0x4, PUSH_PROMISE:0x5, PING:0x6, GOAWAY:0x7, WINDOW_UPDATE:0x8, CONTINUATION:0x9 };
export const FLAG = { END_STREAM:0x1, ACK:0x1, END_HEADERS:0x4, PADDED:0x8, PRIORITY:0x20 };
export const SETTINGS_ID = { HEADER_TABLE_SIZE:0x1, ENABLE_PUSH:0x2, MAX_CONCURRENT_STREAMS:0x3, INITIAL_WINDOW_SIZE:0x4, MAX_FRAME_SIZE:0x5, MAX_HEADER_LIST_SIZE:0x6 };
export const ERROR = { NO_ERROR:0x0, PROTOCOL_ERROR:0x1, INTERNAL_ERROR:0x2, FLOW_CONTROL_ERROR:0x3, SETTINGS_TIMEOUT:0x4, STREAM_CLOSED:0x5, FRAME_SIZE_ERROR:0x6, REFUSED_STREAM:0x7, CANCEL:0x8, COMPRESSION_ERROR:0x9, CONNECT_ERROR:0xa, ENHANCE_YOUR_CALM:0xb, INADEQUATE_SECURITY:0xc, HTTP_1_1_REQUIRED:0xd };

export const PREFACE = utf8('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
const CRLF = '\r\n';
const DEF_MAX_FRAME = 16384;
export const DEFAULTS = { MAX_FRAME_SIZE: DEF_MAX_FRAME, INITIAL_WINDOW_SIZE: 65535, HEADER_TABLE_SIZE: 4096, CONN_WINDOW: 65535 };

export function encodeFrame({ type, flags=0, streamId=0, payload=null }) {
  const p = payload ? toU8(payload) : new Uint8Array(0);
  if (p.length > 0xffffff) throw new Error('http2 frame too large');
  if (streamId < 0 || streamId > 0x7fffffff) throw new Error('http2 bad streamId');
  const buf = new Uint8Array(9 + p.length);
  buf[0] = (p.length >>> 16) & 0xFF;
  buf[1] = (p.length >>> 8) & 0xFF;
  buf[2] = p.length & 0xFF;
  buf[3] = type & 0xFF;
  buf[4] = flags & 0xFF;
  buf[5] = (streamId >>> 24) & 0x7F;
  buf[6] = (streamId >>> 16) & 0xFF;
  buf[7] = (streamId >>> 8) & 0xFF;
  buf[8] = streamId & 0xFF;
  if (p.length) buf.set(p, 9);
  return buf;
}

export function decodeFrame(buf, offset=0) {
  const u8 = toU8(buf);
  if (offset + 9 > u8.length) throw new Error('http2 frame too short');
  const len = (u8[offset] << 16) | (u8[offset + 1] << 8) | u8[offset + 2];
  const type = u8[offset + 3];
  const flags = u8[offset + 4];
  const streamId = ((u8[offset + 5] & 0x7F) << 24) | (u8[offset + 6] << 16) | (u8[offset + 7] << 8) | u8[offset + 8];
  if (offset + 9 + len > u8.length) throw new Error('http2 frame payload truncation');
  return { len, type, flags, streamId, payload: u8.slice(offset + 9, offset + 9 + len), totalLength: 9 + len };
}

// RFC 9113 §4.1/§6 frame-level validation. Returns error code or null (type *in* range, no frame error for unknown types).
export function validateFrame(f, maxFrame = DEF_MAX_FRAME) {
  if (f.type > 0x9) return null; // unknown types ignored
  if (f.len > maxFrame) return ERROR.FRAME_SIZE_ERROR;
  switch (f.type) {
    case FRAME.DATA: if (f.streamId === 0) return ERROR.PROTOCOL_ERROR; break;
    case FRAME.HEADERS: if (f.streamId === 0) return ERROR.PROTOCOL_ERROR; break;
    case FRAME.PRIORITY: if (f.streamId === 0 || f.len !== 5) return ERROR.PROTOCOL_ERROR; break;
    case FRAME.RST_STREAM: if (f.streamId === 0 || f.len !== 4) return ERROR.PROTOCOL_ERROR; break;
    case FRAME.SETTINGS:
      if (f.streamId !== 0) return ERROR.PROTOCOL_ERROR;
      if (f.len % 6 !== 0) return ERROR.FRAME_SIZE_ERROR;
      if ((f.flags & FLAG.ACK) && f.len !== 0) return ERROR.FRAME_SIZE_ERROR;
      break;
    case FRAME.PUSH_PROMISE: if (f.streamId === 0) return ERROR.PROTOCOL_ERROR; break;
    case FRAME.PING: if (f.streamId !== 0 || f.len !== 8) return ERROR.FRAME_SIZE_ERROR; break;
    case FRAME.GOAWAY: if (f.streamId !== 0 || f.len < 8) return ERROR.FRAME_SIZE_ERROR; break;
    case FRAME.WINDOW_UPDATE: if (f.len !== 4) return ERROR.FRAME_SIZE_ERROR; break;
    case FRAME.CONTINUATION: if (f.streamId === 0) return ERROR.PROTOCOL_ERROR; break;
  }
  return null;
}

export function decodeFrames(buf, maxFrame = DEF_MAX_FRAME) {
  const u8 = toU8(buf);
  const out = [];
  let off = 0;
  if (u8.length >= PREFACE.length) {
    let isPreface = true;
    for (let i = 0; i < PREFACE.length; i++) if (u8[i] !== PREFACE[i]) { isPreface = false; break; }
    if (isPreface) off = PREFACE.length;
  }
  while (off + 9 <= u8.length) {
    const f = decodeFrame(u8, off);
    const err = validateFrame(f, maxFrame);
    if (err !== null) throw new Http2Error('connection error', err);
    out.push(f);
    off += f.totalLength;
  }
  return { frames: out, leftover: u8.slice(off), startOffset: off };
}
class Http2Error extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}
export function http2Error(msg, code) { return new Http2Error(msg, code); }

function parseSettingsPayload(payload) {
  const out = {};
  for (let i = 0; i + 6 <= payload.length; i += 6) {
    const id = (payload[i] << 8) | payload[i + 1];
    const val = ((payload[i + 2] << 24) | (payload[i + 3] << 16) | (payload[i + 4] << 8) | payload[i + 5]) >>> 0;
    out[id] = val;
  }
  return out;
}
function settingsBytes(settings) {
  const out = [];
  for (const [k, v] of Object.entries(settings)) {
    const id = typeof k === 'string' ? (SETTINGS_ID[k] ?? parseInt(k, 10)) : k;
    out.push(((id >>> 8) & 0xFF), (id & 0xFF), ((v >>> 24) & 0xFF), ((v >>> 16) & 0xFF), ((v >>> 8) & 0xFF), (v & 0xFF));
  }
  return Uint8Array.from(out);
}

// strip PADDED prefix/suffix; returns payload data
function stripPadding(f) {
  if (!(f.flags & FLAG.PADDED)) return { data: f.payload, padLen: 0 };
  const padLen = f.payload[0];
  if (padLen >= f.payload.length) return { data: new Uint8Array(0), padLen };
  return { data: f.payload.slice(1, f.payload.length - padLen), padLen };
}

export { hpackEncode as encodeHeaders, hpackDecode as decodeHeaders };
function hpackEncode(headers, enc) { return (enc || new Hpack()).encode(headers); }
function hpackDecode(buf, dec) { return (dec || new Hpack()).decode(buf); }

// ——— SERVER ———
export class Http2Server {
  constructor(handler, opts = {}) {
    this.handler = handler || (async () => ({ status: 404, body: 'not found' }));
    this.decoder = new Hpack();
    this.encoder = new Hpack();
    this.streams = new Map();
    this.maxFrame = DEFAULTS.MAX_FRAME_SIZE;
    this.connWindow = DEFAULTS.CONN_WINDOW;
    this.defWindow = DEFAULTS.INITIAL_WINDOW_SIZE;
    this.goaway = null;
  }
  async handle(rawBytes) {
    const u8 = toU8(rawBytes);
    const responses = [];
    let offset = 0;
    let hasPreface = false;
    // connection preface (client magic)
    if (u8.length >= PREFACE.length) {
      hasPreface = true;
      for (let i = 0; i < PREFACE.length; i++) if (u8[i] !== PREFACE[i]) { hasPreface = false; break; }
      if (hasPreface) offset = PREFACE.length;
    }
    if (hasPreface && this.goaway === null) {
      responses.push(encodeFrame({ type: FRAME.SETTINGS, flags: 0, streamId: 0, payload: settingsBytes({ MAX_CONCURRENT_STREAMS: 100, INITIAL_WINDOW_SIZE: DEFAULTS.INITIAL_WINDOW_SIZE, MAX_FRAME_SIZE: DEF_MAX_FRAME }) }));
    }
    if (this.goaway !== null) { // closing after GOAWAY: only accept GOAWAY/PING
      return concat(responses);
    }
    const frames = [];
    while (offset + 9 <= u8.length) {
      const f = decodeFrame(u8, offset);
      const err = validateFrame(f, this.maxFrame);
      if (err !== null) { this.goaway = err; responses.push(goawayFrame(this.goaway)); return concat(responses); }
      frames.push(f);
      offset += f.totalLength;
    }
    // process in order
    for (const f of frames) {
      const cErr = this._onFrame(f, responses);
      if (cErr !== null) { this.goaway = cErr; responses.push(goawayFrame(cErr)); return concat(responses); }
    }
    // flush any handler results
    if (this._pending !== undefined) {
      const pendings = this._pending; this._pending = undefined;
      for (const { streamId, reqObj } of pendings) {
        const res = await this._dispatch(reqObj, streamId);
        responses.push(...res);
      }
    }
    return concat(responses);
  }

  _onFrame(f, responses) {
    if (f.type === FRAME.SETTINGS) {
      if (f.flags & FLAG.ACK) return null;
      const s = parseSettingsPayload(f.payload);
      if (s[5] !== undefined && (s[5] < 16384 || s[5] > 16777215)) return ERROR.PROTOCOL_ERROR;
      if (s[5]) this.maxFrame = s[5];
      if (s[4] !== undefined) this.defWindow = s[4];
      if (s[1]) this.decoder.setProtocolMax(s[1]);
      responses.push(encodeFrame({ type: FRAME.SETTINGS, flags: FLAG.ACK, streamId: 0 }));
      return null;
    }
    if (f.type === FRAME.PING) {
      if (f.flags & FLAG.ACK) return null;
      responses.push(encodeFrame({ type: FRAME.PING, flags: FLAG.ACK, streamId: 0, payload: f.payload }));
      return null;
    }
    if (f.type === FRAME.GOAWAY) { this.goaway = ERROR.NO_ERROR; return null; }
    if (f.type === FRAME.RST_STREAM) { this.streams.delete(f.streamId); return null; }
    if (f.type === FRAME.WINDOW_UPDATE) {
      const inc = readU32(f.payload) & 0x7fffffff;
      const st = this.streams.get(f.streamId);
      if (st) st.window += inc;
      return null;
    }
    if (f.type === FRAME.DATA) {
      const st = this._stream(f.streamId);
      const { data } = stripPadding(f);
      if (data.length > st.window || data.length > this.connWindow) return ERROR.FLOW_CONTROL_ERROR;
      st.window -= data.length; this.connWindow -= data.length;
      const nb = new Uint8Array(st.buf.length + data.length);
      nb.set(st.buf, 0); nb.set(data, st.buf.length); st.buf = nb;
      if (f.flags & FLAG.END_STREAM) st.ended = true;
      // credit consumption back (loopback: we consume immediately)
      responses.push(encodeFrame({ type: FRAME.WINDOW_UPDATE, streamId: 0, payload: u32be(data.length) }));
      responses.push(encodeFrame({ type: FRAME.WINDOW_UPDATE, streamId: f.streamId, payload: u32be(data.length) }));
      if (st.ended) return this._queueDispatch(this._reqObj(st), f.streamId);
      return null;
    }
    if (f.type === FRAME.HEADERS) {
      const st = this._stream(f.streamId);
      if (f.flags & FLAG.END_STREAM) st.ended = true; // stream may end even mid header block
      let hb = f.payload;
      if (f.flags & FLAG.PADDED) hb = stripPadding(f).data;
      if (f.flags & FLAG.END_HEADERS) {
        try { st.hdrs = this.decoder.decode(hb); } catch (e) { return ERROR.COMPRESSION_ERROR; }
        if (st.ended) return this._queueDispatch(this._reqObj(st), f.streamId);
      } else {
        st.frag = hb;
      }
      return null;
    }
    if (f.type === FRAME.CONTINUATION) {
      const st = this.streams.get(f.streamId);
      if (!st || st.frag === undefined) return ERROR.PROTOCOL_ERROR;
      st.frag = concat([st.frag, f.payload]);
      if (f.flags & FLAG.END_HEADERS) {
        const hb = st.frag; st.frag = undefined;
        try { st.hdrs = this.decoder.decode(hb); } catch (e) { return ERROR.COMPRESSION_ERROR; }
        if (st.ended) return this._queueDispatch(this._reqObj(st), f.streamId);
      }
      return null;
    }
    // PRIORITY / PUSH_PROMISE: parse-and-ignore (PUSH never enabled)
    return null;
  }

  _stream(id) {
    let st = this.streams.get(id);
    if (!st) {
      st = { id, hdrs: null, frag: undefined, buf: new Uint8Array(0), ended: false, window: this.defWindow };
      this.streams.set(id, st);
    }
    return st;
  }
  _reqObj(st) {
    const h = {};
    for (const [k, v] of st.hdrs || []) h[k] = v;
    const method = h[':method'] || 'GET';
    const path = h[':path'] || '/';
    return {
      method, path, pathname: path.split('?')[0], scheme: h[':scheme'] || 'https',
      authority: h[':authority'] || h['host'] || 'localhost', headers: h,
      body: st.buf, bodyText: utf8Decode(st.buf), streamId: st.id,
    };
  }
  _queueDispatch(reqObj, streamId) {
    if (this._pending === undefined) this._pending = [];
    this._pending.push({ streamId, reqObj });
    return null;
  }
  async _dispatch(reqObj, streamId) {
    let res;
    try { res = await this.handler(reqObj); } catch (e) { res = { headers: { ':status': '500' }, body: String(e && e.message || e) }; }
    const resHeaders = normalizeResHeaders(res);
    const resBody = toU8(res.body != null ? res.body : '');
    const hdrPayload = this.encoder.encode(Object.entries(resHeaders));
    const frames = [];
    const MAX = this.maxFrame;
    // HEADERS (+ CONTINUATION while > MAX_FRAME_SIZE), then DATA (+END_STREAM)
    let first = true;
    let hLeft = hdrPayload;
    while (true) {
      const chunk = hLeft.slice(0, Math.min(hLeft.length, MAX));
      hLeft = hLeft.slice(chunk.length);
      const isLast = hLeft.length === 0;
      let flags = 0;
      if (isLast) flags = FLAG.END_HEADERS | (resBody.length ? 0 : FLAG.END_STREAM);
      frames.push(encodeFrame({ type: first ? FRAME.HEADERS : FRAME.CONTINUATION, flags, streamId, payload: chunk }));
      first = false;
      if (isLast) break;
    }
    for (let o = 0; o < resBody.length; o += MAX) {
      const chunk = resBody.slice(o, o + MAX);
      const last = o + chunk.length >= resBody.length;
      frames.push(encodeFrame({ type: FRAME.DATA, flags: last ? FLAG.END_STREAM : 0, streamId, payload: chunk }));
    }
    return frames;
  }
}

// ——— CLIENT ———
export class Http2Client {
  constructor(server) {
    this.server = server; // Http2Server instance or fn(Uint8Array)->Uint8Array|Promise
    this.encoder = new Hpack();
    this.decoder = new Hpack();
    this.streamId = 1;
    this.settingsSent = false;
    this.pendingSettings = {};
    this.handler = typeof server === 'function' ? server : (b) => server.handle(b);
  }
  async request({ method = 'GET', path = '/', headers = {}, body = null, scheme = 'https', authority = 'localhost' }) {
    const b = body != null ? toU8(body) : new Uint8Array(0);
    const reqHdrs = [
      [':method', method.toUpperCase()],
      [':scheme', scheme],
      [':path', path],
      [':authority', authority],
    ];
    for (const [k, v] of Object.entries(lowerKeys(headers))) reqHdrs.push([k, v]);
    const hdrPayload = this.encoder.encode(reqHdrs);
    const MAX = this.maxFrame || DEFAULTS.MAX_FRAME_SIZE;
    const frames = [];
    if (!this.settingsSent) {
      frames.push(PREFACE);
      this.pendingSettings = { MAX_CONCURRENT_STREAMS: 100, INITIAL_WINDOW_SIZE: DEFAULTS.INITIAL_WINDOW_SIZE };
      frames.push(encodeFrame({ type: FRAME.SETTINGS, flags: 0, streamId: 0, payload: settingsBytes(this.pendingSettings) }));
      this.settingsSent = true;
    }
    if (this.pendingAck) {
      frames.push(encodeFrame({ type: FRAME.SETTINGS, flags: FLAG.ACK, streamId: 0 }));
      this.pendingAck = false;
    }
    const sid = this.streamId; this.streamId += 2;
    // HEADERS block with CONTINUATION if large; END_STREAM on last block frame when no body
    let first = true;
    let hLeft = hdrPayload;
    while (true) {
      const chunk = hLeft.slice(0, Math.min(hLeft.length, MAX));
      hLeft = hLeft.slice(chunk.length);
      const isLast = hLeft.length === 0;
      let flags = 0;
      if (first && isLast) { flags = FLAG.END_HEADERS; }
      else if (!first && isLast) { flags = FLAG.END_HEADERS; }
      if (isLast && b.length === 0) flags |= FLAG.END_STREAM;
      frames.push(encodeFrame({ type: first ? FRAME.HEADERS : FRAME.CONTINUATION, flags, streamId: sid, payload: chunk }));
      first = false;
      if (isLast) break;
    }
    if (b.length) frames.push(encodeFrame({ type: FRAME.DATA, flags: FLAG.END_STREAM, streamId: sid, payload: b }));
    const raw = await this.handler(concat(frames));
    return this._consume(raw, sid);
  }
  async _consume(rawRes, sid) {
    const { frames } = decodeFrames(rawRes, this.maxFrame || DEFAULTS.MAX_FRAME_SIZE);
    const hdrList = [];
    let frag = new Uint8Array(0);
    let body = new Uint8Array(0);
    for (const f of frames) {
      if (f.type === FRAME.SETTINGS && !(f.flags & FLAG.ACK)) {
        const s = parseSettingsPayload(f.payload);
        if (s[SETTINGS_ID.MAX_FRAME_SIZE]) this.maxFrame = s[SETTINGS_ID.MAX_FRAME_SIZE];
        this.pendingAck = true; // ack on next request
      }
      if (f.type === FRAME.RST_STREAM && f.streamId === sid) {
        throw http2Error('stream reset', readU32(f.payload));
      }
      if (f.type === FRAME.GOAWAY) { throw http2Error('goaway', readU32(f.payload)); }
      if (f.streamId !== sid) continue;
      if (f.type === FRAME.HEADERS || f.type === FRAME.CONTINUATION) {
        frag = concat([frag, stripPadding(f).data]);
        if (f.flags & FLAG.END_HEADERS) {
          for (const [k, v] of this.decoder.decode(frag)) hdrList.push([k, v]);
          frag = new Uint8Array(0);
        }
      } else if (f.type === FRAME.DATA) {
        body = concat([body, stripPadding(f).data]);
      }
    }
    const h = {};
    for (const [k, v] of hdrList) h[k] = v;
    const status = h[':status'] ? parseInt(h[':status'], 10) : 200;
    return {
      status, statusText: '', headers: h, body,
      bodyText: utf8Decode(body),
      json() { try { return JSON.parse(utf8Decode(body)); } catch { return null; } },
      raw: rawRes,
    };
  }
  get(path, h = {}) { return this.request({ method: 'GET', path, headers: h }); }
  post(path, body, h = {}) { return this.request({ method: 'POST', path, headers: h, body }); }
  put(path, body, h = {}) { return this.request({ method: 'PUT', path, headers: h, body }); }
  delete(path, h = {}) { return this.request({ method: 'DELETE', path, headers: h }); }
}

export function classifyHttp2(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < 9) return false;
    let off = 0;
    if (u8.length >= PREFACE.length) {
      let isP = true;
      for (let i = 0; i < PREFACE.length; i++) if (u8[i] !== PREFACE[i]) { isP = false; break; }
      if (isP) off = PREFACE.length;
    }
    let n = 0;
    while (off + 9 <= u8.length) {
      const len = (u8[off] << 16) | (u8[off + 1] << 8) | u8[off + 2];
      const type = u8[off + 3];
      const flags = u8[off + 4];
      const sid = ((u8[off + 5] & 0x7F) << 24) | (u8[off + 6] << 16) | (u8[off + 7] << 8) | u8[off + 8];
      if (len > DEF_MAX_FRAME) return false;
      if (validateFrame({ len, type, flags, streamId: sid }, DEF_MAX_FRAME) !== null) return false;
      if (off + 9 + len > u8.length) break; // truncated trailing frame: prefix is plausible
      off += 9 + len;
      n++;
      if (n > 64) break;
    }
    return n >= 1;
  } catch { return false; }
}
export const classify = classifyHttp2;

function goawayFrame(code) {
  // RFC 9113 §6.8: GOAWAY payload = lastStreamId(4) + errorCode(4) [+ debug]
  const p = new Uint8Array(8);
  p.set(u32be(0), 0);
  p.set(u32be(code), 4);
  return encodeFrame({ type: FRAME.GOAWAY, flags: 0, streamId: 0, payload: p });
}
function readU32(p) { return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0; }
function u32be(v) { return Uint8Array.from([(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF]); }
function normalizeResHeaders(res) {
  const hdrs = res.headers ? lowerKeys(res.headers) : {};
  hdrs[':status'] = String(res.status ?? (res.headers && res.headers[':status']) ?? 200);
  if (!hdrs['content-type']) hdrs['content-type'] = 'text/plain; charset=utf-8';
  return hdrs;
}
function lowerKeys(o) {
  const r = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === ':status') { r[':status'] = String(v); continue; }
    r[k.toLowerCase()] = String(v);
  }
  return r;
}
function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('http2.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('http2.js');
  return false;
}

function hx(hex) { const o = new Uint8Array(hex.length / 2); for (let i = 0; i < hex.length; i += 2) o[i / 2] = parseInt(hex.slice(i, i + 2), 16); return o; }

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    // frame codec
    const f = encodeFrame({ type: FRAME.HEADERS, flags: FLAG.END_HEADERS, streamId: 3, payload: hx('8286 8441 8c'.replace(/ /g, '')) });
    const d = decodeFrames(f);
    assert(d.frames.length === 1 && d.frames[0].type === FRAME.HEADERS && d.frames[0].streamId === 3 && d.frames[0].flags === FLAG.END_HEADERS && d.frames[0].len === 5, 'frame round-trip');
    // RFC 9113 §6.5.2: SETTINGS payload must be multiple of 6
    let threw = false;
    try { decodeFrames(encodeFrame({ type: FRAME.SETTINGS, payload: hx('0001') })); } catch { threw = true; }
    assert(threw, 'SETTINGS non-multiple-of-6 rejected');
    // RFC 9113 §4.2: frames larger than MAX_FRAME_SIZE rejected
    threw = false;
    try { decodeFrames(encodeFrame({ type: FRAME.DATA, streamId: 1, payload: new Uint8Array(DEF_MAX_FRAME + 1) })); } catch { threw = true; }
    assert(threw, 'oversize DATA rejected');
    // PING must be 8 bytes
    threw = false;
    try { decodeFrames(encodeFrame({ type: FRAME.PING, payload: hx('1234') })); } catch { threw = true; }
    assert(threw, 'PING != 8 rejected');
    // server/client POST round-trip over pure bytes
    let seen = null;
    const server = new Http2Server(async ({ method, pathname, bodyText, headers }) => {
      seen = { method, pathname, bodyText, ua: headers['user-agent'] };
      return { status: 201, body: JSON.stringify({ ok: true, echo: bodyText }), headers: { 'content-type': 'application/json', 'x-powered-by': 'pure-js' } };
    });
    const client = new Http2Client(server);
    const res = await client.post('/api/echo', 'héllo', { 'user-agent': 'canvas-os', 'x-multi-lower': 1 });
    assert(res.status === 201 && res.json().echo === 'héllo', 'client response json');
    assert(seen.method === 'POST' && seen.pathname === '/api/echo' && seen.ua === 'canvas-os', 'server saw request');
    assert(res.headers[':status'] === '201' && res.headers['x-powered-by'] === 'pure-js', 'response headers');
    // query round-trip, GET
    const r2 = await client.get('/hello?x=1&y=%20');
    assert(r2.json() && r2.json().echo === '', 'GET round-trip');
    // server response header block split into CONTINUATION; client reassembles
    const bigServer = new Http2Server(async () => ({ status: 200, body: 'ok', headers: { 'x-big': 'z'.repeat(40000) } }));
    const bigClient = new Http2Client(bigServer);
    const rbig = await bigClient.get('/big');
    assert(rbig.headers['x-big'] === 'z'.repeat(40000), 'client reassembles split response headers');
    // HEADERS on stream 0 → protocol error → GOAWAY
    const bad = encodeFrame({ type: FRAME.HEADERS, flags: FLAG.END_HEADERS, streamId: 0, payload: hx('8286 8441 0a'.replace(/ /g, '')) });
    const server2 = new Http2Server();
    const resp = server2.handle(bad);
    const { frames } = decodeFrames(await resp);
    assert(frames.some((x) => x.type === FRAME.GOAWAY), 'GOAWAY on stream-0 HEADERS');
    // CONTINUATION reassembly: HEADERS(no END_HEADERS) + many CONTINUATION frames
    const bigVal = 'y'.repeat(60000);
    let sawBig = null;
    const contServer = new Http2Server(async (r) => { sawBig = r.headers['x-big']; return { status: 200, body: 'ok' }; });
    const blk = new Hpack().encode([[':method','GET'],[':scheme','https'],[':path','/cont'],[':authority','x'],['x-big', bigVal]]);
    const chunks = [];
    for (let o = 0; o < blk.length; o += 1500) chunks.push(blk.slice(o, o + 1500));
    const contFrames = chunks.map((c, i) => encodeFrame({
      type: i === 0 ? FRAME.HEADERS : FRAME.CONTINUATION,
      flags: (i === 0 ? FLAG.END_STREAM : 0) | (i === chunks.length - 1 ? FLAG.END_HEADERS : 0),
      streamId: 1, payload: c,
    }));
    const cresp = await contServer.handle(concat(contFrames));
    assert(decodeFrames(cresp).frames.length >= 1, 'continuation accepted');
    assert(sawBig === bigVal, 'continuation header reassembled');
    // huffman-decode a request: HPACK value Huffman-encoded must be handled
    const hc = new Hpack();
    const ok = hc.decode(hx('8286 8441 8cf1 e3c2 e5f2 3a6b a0ab 90f4 ff'.replace(/ /g, '')));
    assert(ok[3][1] === 'www.example.com', 'server huffman decode');
    // classify
    assert(classifyHttp2(encodeFrame({ type: FRAME.SETTINGS, streamId: 0, payload: new Uint8Array(0) })) === true, 'classify frame');
    assert(classifyHttp2(new Uint8Array([1, 2, 3, 4])) === false, 'classify junk');
    console.log('http2 self-test passed');
  } catch (e) { console.log('http2 self-test FAILED:', e && e.message ? e.message : e); }
}

export default { encodeFrame, decodeFrame, decodeFrames, classify: classifyHttp2, classifyHttp2, Http2Server, Http2Client, FRAME, FLAG, SETTINGS_ID, ERROR, PREFACE };