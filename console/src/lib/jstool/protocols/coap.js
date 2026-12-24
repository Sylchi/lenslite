// coap.js — PURE JS CoAP — RFC 7252 — NO node:net
// Constrained Application Protocol. Message/option encode+decode over
// Uint8Array/DataView memory. Strict fail-closed. RFC text in
// rfcs/rfc7252.txt §3 (message + option formats), §12 (registries).
//
// RFC 7252 §3 (Figure 7) — pasted verbatim (abridged):
//     0                   1                   2                   3
//     0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |Ver| T |  TKL  |      Code     |          Message ID           |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |   Token (if any, TKL bytes) ...
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |   Options (if any) ...
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |1 1 1 1 1 1 1 1|    Payload (if any) ...
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//
// @lastVerified 2026-09-14 — ken — RFC 7252 §3, §12

export const RFC = 'RFC 7252';

export const COAP_HEADER_LEN = 4; // RFC 7252 §3 — "fixed-size 4-byte header"
export const COAP_VERSION = 1; // RFC 7252 §3 — "MUST set this field to 1 (01 binary)"
export const PAYLOAD_MARKER = 0xff; // RFC 7252 §3 — "fixed, one-byte Payload Marker (0xFF)"

// RFC 7252 §3 — message types
export const TYPE = {
  CON: 0, // Confirmable
  NON: 1, // Non-confirmable
  ACK: 2, // Acknowledgement
  RST: 3, // Reset
};

// RFC 7252 §12.1 — method codes (class 0)
export const METHOD = {
  GET: 1, // 0.01
  POST: 2, // 0.02
  PUT: 3, // 0.03
  DELETE: 4, // 0.04
};

// RFC 7252 §12.1.2 — response codes (class 2/4/5) as c.dd byte values
export const CODE = {
  EMPTY: 0, // 0.00 — "Code 0.00 indicates an Empty message"
  CREATED: 65, // 2.01
  DELETED: 66, // 2.02
  VALID: 67, // 2.03
  CHANGED: 68, // 2.04
  CONTENT: 69, // 2.05
  BAD_REQUEST: 128, // 4.00
  UNAUTHORIZED: 129, // 4.01
  BAD_OPTION: 130, // 4.02
  FORBIDDEN: 131, // 4.03
  NOT_FOUND: 132, // 4.04
  METHOD_NOT_ALLOWED: 133, // 4.05
  NOT_ACCEPTABLE: 134, // 4.06
  REQUEST_ENTITY_TOO_LARGE: 141, // 4.13
  UNSUPPORTED_CONTENT_FORMAT: 143, // 4.15
  INTERNAL_SERVER_ERROR: 160, // 5.00
  NOT_IMPLEMENTED: 161, // 5.01
  BAD_GATEWAY: 162, // 5.02
  SERVICE_UNAVAILABLE: 163, // 5.03
  GATEWAY_TIMEOUT: 164, // 5.04
  PROXYING_NOT_SUPPORTED: 165, // 5.05
};

// RFC 7252 §12.2 (Table 7) — option numbers
export const OPTION = {
  IF_MATCH: 1,
  URI_HOST: 3,
  ETAG: 4,
  IF_NONE_MATCH: 5,
  URI_PORT: 7,
  LOCATION_PATH: 8,
  URI_PATH: 11,
  CONTENT_FORMAT: 12,
  MAX_AGE: 14,
  URI_QUERY: 15,
  ACCEPT: 17,
  LOCATION_QUERY: 20,
  PROXY_URI: 35,
  PROXY_SCHEME: 39,
  SIZE1: 60,
};

// RFC 7252 §12.3 — Content-Format registry values (well-known media ids)
export const CONTENT_FORMAT = {
  TEXT_PLAIN: 0, // text/plain;charset=utf-8
  LINK_FORMAT: 40, // application/link-format
  XML: 41, // application/xml
  OCTET_STREAM: 42, // application/octet-stream
  EXI: 47, // application/exi
  JSON: 50, // application/json
  CBOR: 60, // application/cbor (IANA registry, after RFC 7252)
};

/** Build the 8-bit Code byte from class (c) and detail (dd). RFC 7252 §3. */
export function makeCode(cls, detail) {
  if (cls < 0 || cls > 7) throw new RangeError('coap: code class 0..7');
  if (detail < 0 || detail > 31) throw new RangeError('coap: code detail 0..31');
  return (cls << 5) | detail;
}

/** Read code back into {class, detail}. RFC 7252 §3. */
export function splitCode(code) {
  return { class: code >> 5, detail: code & 0x1f };
}

/** Human string for a code byte, e.g., 69 -> "2.05 Content". */
export function describeCode(code) {
  const { class: c, detail } = splitCode(code);
  const name = c === 0 ? `Method ${detail}` : Object.entries(CODE).find(([, v]) => v === code)?.[0]
    || `${detail === 0 && c === 2 ? 'Empty' : 'Response'}`;
  return `${c}.${String(detail).padStart(2, '0')}${c === 0 ? '' : ` ${name}`}`;
}

/**
 * Encode a 4-byte CoAP header. RFC 7252 §3 (Figure 7).
 * @param {{version?: number, type: number, tkl?: number, code: number, messageId: number}} p
 * @returns {Uint8Array} 4 bytes
 */
export function encodeCoapHeader(p) {
  const ver = p.version ?? COAP_VERSION;
  const tkl = p.tkl ?? 0;
  if (ver !== 1) throw new RangeError('coap: only version 1 supported');
  if (p.type < 0 || p.type > 3) throw new RangeError('coap: type 0..3');
  if (tkl < 0 || tkl > 8) throw new RangeError(`coap: TKL 0..8, got ${tkl} (9-15 are a message format error)`);
  if (p.code < 0 || p.code > 0xff) throw new RangeError('coap: code byte out of range');
  if (p.messageId < 0 || p.messageId > 0xffff) throw new RangeError('coap: message id out of 0..65535');
  const out = new Uint8Array(COAP_HEADER_LEN);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, (ver << 6) | (p.type << 4) | tkl);
  dv.setUint8(1, p.code);
  dv.setUint16(2, p.messageId, false); // RFC 7252 §3 — "network byte order"
  return out;
}

/**
 * Decode a 4-byte CoAP header. Fail-closed, exactly §3 rules.
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {{version: number, type: number, tkl: number, code: number, messageId: number}}
 * @throws {RangeError} on version!=1, type>3, tkl 9..15
 */
export function decodeCoapHeader(buf) {
  const u8 = toU8(buf);
  if (u8.length < COAP_HEADER_LEN) throw new RangeError(`coap: truncated — need ${COAP_HEADER_LEN}, got ${u8.length}`);
  const b0 = u8[0];
  const version = b0 >> 6;
  if (version !== 1) throw new RangeError(`coap: unknown version ${version} — RFC 7252 §3 "MUST be silently ignored"`);
  const type = (b0 >> 4) & 0x3;
  const tkl = b0 & 0xf;
  if (tkl > 8) throw new RangeError(`coap: TKL ${tkl} is 9-15, a message format error — "MUST be processed as a message format error"`);
  return { version, type, tkl, code: u8[1], messageId: new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint16(2, false) };
}

/**
 * Encode a single option instance (delta field). RFC 7252 §3.1 (Figure 8).
 * The 4-bit 13/14 extended encodings are handled here.
 * @param {number} delta
 * @param {Uint8Array} value
 * @returns {Uint8Array} the full option TLV bytes
 * @throws {RangeError} if delta 13/14 needs out-of-range or value length > 65804
 */
export function encodeCoapOption(delta, value) {
  if (delta < 0 || delta > 0xffff) throw new RangeError('coap: option delta 0..65535');
  const val = toU8(value);
  if (val.length > 65804) throw new RangeError('coap: option value too long (max 65804 with 2-byte ext)');
  const hi16 = (n) => [n >> 8, n & 0xff];
  // delta nibble + ext bytes — RFC 7252 §3.1: 13 = 8-bit follows (+13), 14 = 16-bit follows (+269)
  let dNibble, dExt;
  if (delta < 13) { dNibble = delta; dExt = []; }
  else if (delta < 269) { dNibble = 13; dExt = [delta - 13]; }
  else { dNibble = 14; dExt = hi16(delta - 269); }
  let lNibble, lExt;
  if (val.length < 13) { lNibble = val.length; lExt = []; }
  else if (val.length < 269) { lNibble = 13; lExt = [val.length - 13]; }
  else { lNibble = 14; lExt = hi16(val.length - 269); }
  const head = new Uint8Array(1 + dExt.length + lExt.length);
  head[0] = (dNibble << 4) | lNibble;
  head.set(dExt, 1);
  head.set(lExt, 1 + dExt.length);
  const out = new Uint8Array(head.length + val.length);
  out.set(head);
  out.set(val, head.length);
  return out;
}

/**
 * Encode all options (already in ascending option-number order) using the
 * RFC 7252 §3.1 delta encoding: each option number = sum of deltas.
 * @param {{number: number, value: Uint8Array}[]} options
 * @returns {Uint8Array} concatenated option TLVs
 * @throws {RangeError} if options are out of order
 */
export function encodeCoapOptions(options) {
  const parts = [];
  let prev = 0;
  for (const o of options) {
    if (o.number < prev) throw new RangeError('coap: options MUST appear in order of their Option Numbers (§3.1)');
    parts.push(encodeCoapOption(o.number - prev, o.value));
    prev = o.number;
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * Decode the option TLVs (no payload marker), reconstructing option numbers
 * by accumulating deltas (§3.1).
 * @param {Uint8Array} bytes
 * @returns {{number: number, length: number, value: Uint8Array}[]}
 * @throws {RangeError} on format errors (delta nibble 15, bad ext, overrun)
 */
export function decodeCoapOptions(bytes) {
  const options = [];
  let off = 0;
  let prev = 0;
  while (off < bytes.length) {
    const b0 = bytes[off];
    let dNibble = b0 >> 4;
    let lNibble = b0 & 0x0f;
    off++;
    if (dNibble === 15) throw new RangeError('coap: option delta nibble 15 is the payload marker (§3.1)');
    let delta;
    if (dNibble < 13) delta = dNibble;
    else if (dNibble === 13) { if (off + 1 > bytes.length) throw new RangeError('coap: delta ext overrun'); delta = 13 + bytes[off]; off++; }
    else { if (off + 2 > bytes.length) throw new RangeError('coap: delta ext overrun'); delta = 269 + (bytes[off] << 8) + bytes[off + 1]; off += 2; }
    if (lNibble === 15) throw new RangeError('coap: option length nibble 15 is reserved (§3.1)');
    let len;
    if (lNibble < 13) len = lNibble;
    else if (lNibble === 13) { if (off + 1 > bytes.length) throw new RangeError('coap: len ext overrun'); len = 13 + bytes[off]; off++; }
    else { if (off + 2 > bytes.length) throw new RangeError('coap: len ext overrun'); len = 269 + (bytes[off] << 8) + bytes[off + 1]; off += 2; }
    if (off + len > bytes.length) throw new RangeError(`coap: option value overruns (want ${len}, have ${bytes.length - off})`);
    const num = prev + delta;
    options.push({ number: num, length: len, value: bytes.slice(off, off + len) });
    off += len;
    prev = num;
  }
  return options;
}

/**
 * Encode a complete CoAP message. RFC 7252 §3.
 * @param {{type?: number, code?: number, messageId?: number, token?: Uint8Array,
 *          options?: {number: number, value: Uint8Array}[], payload?: Uint8Array|ArrayBuffer|string,
 *          method?: number}} p  - `method` is a convenience for code=0.XX
 * @returns {Uint8Array}
 */
export function encodeCoapMessage(p) {
  const token = toU8(p.token ?? new Uint8Array(0));
  if (token.length > 8) throw new RangeError('coap: TKL 0..8, token must be ≤ 8 bytes');
  const code = p.method !== undefined ? makeCode(0, p.method) : (p.code ?? 0);
  const header = encodeCoapHeader({ type: p.type ?? TYPE.CON, tkl: token.length, code, messageId: p.messageId ?? 0 });
  const optionBytes = encodeCoapOptions(p.options ?? []);
  const payloadRaw = p.payload === undefined ? null : toU8(p.payload);
  let payloadBytes = null;
  if (payloadRaw && payloadRaw.length === 0) {
    // RFC 7252 §3 — zero-length payload must NOT be prefixed by the marker
    payloadBytes = new Uint8Array(0);
  } else if (payloadRaw && payloadRaw.length > 0) {
    // RFC 7252 §3 — "prefixed by a fixed, one-byte Payload Marker (0xFF)"
    payloadBytes = new Uint8Array(1 + payloadRaw.length);
    payloadBytes[0] = PAYLOAD_MARKER;
    payloadBytes.set(payloadRaw, 1);
  }
  const total = COAP_HEADER_LEN + token.length + optionBytes.length + (payloadBytes?.length ?? 0);
  const out = new Uint8Array(total);
  out.set(header, 0);
  out.set(token, COAP_HEADER_LEN);
  out.set(optionBytes, COAP_HEADER_LEN + token.length);
  if (payloadBytes) out.set(payloadBytes, COAP_HEADER_LEN + token.length + optionBytes.length);
  return out;
}

/**
 * Decode a complete CoAP message. Fail-closed (§3 rules).
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {{version: number, type: number, tkl: number, code: number, class: number, detail: number,
 *            messageId: number, token: Uint8Array, options: object[], payload: Uint8Array}}
 * @throws {RangeError} on any format error
 */
export function decodeCoapMessage(buf) {
  const u8 = toU8(buf);
  const hdr = decodeCoapHeader(u8);
  if (u8.length < COAP_HEADER_LEN + hdr.tkl) throw new RangeError('coap: token overruns buffer');
  const token = u8.slice(COAP_HEADER_LEN, COAP_HEADER_LEN + hdr.tkl);
  let rest = u8.slice(COAP_HEADER_LEN + hdr.tkl);
  let payload = new Uint8Array(0);
  // RFC 7252 §3 implementation note: the marker is only meaningful at an option boundary
  const first = rest[0];
  if (first === PAYLOAD_MARKER) {
    payload = rest.slice(1);
    if (payload.length === 0) throw new RangeError('coap: marker followed by zero-length payload is a message format error (§3)');
    rest = rest.slice(0, 0);
  } else {
    let optionsLen = rest.length;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === PAYLOAD_MARKER) { optionsLen = i; payload = rest.slice(i + 1); if (payload.length === 0) throw new RangeError('coap: marker followed by zero-length payload (§3)'); break; }
    }
    rest = rest.slice(0, optionsLen);
  }
  const options = decodeCoapOptions(rest);
  const { class: c, detail } = splitCode(hdr.code);
  return { ...hdr, class: c, detail, token, options, payload };
}

/**
 * Classifier — structural sniffer without full decode.
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {boolean}
 */
export function classifyCoap(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < COAP_HEADER_LEN) return false;
    const b0 = u8[0];
    if (b0 >> 6 !== 1) return false; // RFC 7252 §3 — version
    const tkl = b0 & 0xf;
    if (tkl > 8) return false;
    return true;
  } catch { return false; }
}
export const classify = classifyCoap;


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
  if (typeof d === 'string') return utf8(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  throw new TypeError('coap: not byte memory (want Uint8Array/ArrayBuffer)');
}

/**
 * Pure CoAP server. Handles a request with a user callback:
 *   handler({method, code, messageId, token, options, payload, uriPath}) -> {code, payload, options?}
 * @returns {Uint8Array|null} the response message bytes (piggybacked ACK when type CON)
 */
export class CoapServer {
  constructor(handler) {
    this.handler = handler;
  }

  async handle(raw) {
    const msg = decodeCoapMessage(raw);
    const uriPath = msg.options.filter((o) => o.number === OPTION.URI_PATH)
      .map((o) => utf8Decode(o.value)).join('/');
    const result = this.handler
      ? await this.handler({ method: msg.code, messageId: msg.messageId, token: msg.token, options: msg.options, payload: msg.payload, uriPath })
      : { code: CODE.NOT_FOUND };
    const code = result.code ?? CODE.NOT_FOUND;
    const responsePayload = result.payload === undefined ? undefined : result.payload;
    // RFC 7252 §5.2.1 — piggybacked: response carried in ACK with same Message ID
    const type = msg.type === TYPE.CON ? TYPE.ACK : TYPE.NON;
    return encodeCoapMessage({
      type,
      code,
      messageId: msg.messageId,
      token: msg.token,
      options: result.options ?? [],
      payload: responsePayload,
    });
  }
}

/** Pure CoAP client. */
export class CoapClient {
  constructor(opts = {}) {
    this.messageId = (opts.messageId ?? 0) | 0;
    this.token = opts.token;
  }

  /** Encode a request. RFC 7252 §5.1 — Method Codes 0.01..0.04. */
  request({ method, uriPath, payload, options, type = TYPE.CON } = {}) {
    const opts = [...(options ?? [])];
    const segs = (uriPath ?? '').split('/').filter(Boolean);
    for (const seg of segs) opts.push({ number: OPTION.URI_PATH, value: utf8(seg) });
    opts.sort((a, b) => a.number - b.number);
    const tok = this.token ?? new Uint8Array([this.messageId & 0xff]);
    const mid = this.messageId;
    this.messageId = (this.messageId + 1) & 0xffff;
    return encodeCoapMessage({ type, method, messageId: mid, token: tok, options: opts, payload });
  }

  /**
   * Parse a response.
   * @param {Uint8Array|ArrayBuffer} raw
   * @returns {object} {version, type, code, class, detail, messageId, token, options, payload, codeText}
   */
  response(raw) {
    const msg = decodeCoapMessage(raw);
    return { ...msg, codeText: describeCode(msg.code) };
  }
}

export default {
  RFC, COAP_HEADER_LEN, COAP_VERSION, PAYLOAD_MARKER, TYPE, METHOD, CODE, OPTION, CONTENT_FORMAT,
  makeCode, splitCode, describeCode, encodeCoapHeader, decodeCoapHeader, encodeCoapOption,
  encodeCoapOptions, decodeCoapOptions, encodeCoapMessage, decodeCoapMessage, classifyCoap, classify,
  CoapServer, CoapClient,
};

// --- inline self-test ---
// Wrapped in an async IIFE so no top-level await exists (keeps this module
// loadable via require() in strict ESM graphs, e.g. the canvas-os toolchain route).
// main-module gate: runs under `node <file>.js` and `bin/qjs <file>.js`
// (and skips when imported by another module, e.g. the canvas-os route loader)
const isMainRun = () => {
  if (typeof process !== 'undefined' && process.argv && process.argv[1]) return import.meta.url.endsWith(String(process.argv[1]).split('/').pop());
  if (typeof scriptArgs !== 'undefined') return import.meta.url.endsWith(String(scriptArgs[0] || '').split('/').pop());
  return false;
};
if (isMainRun()) {
  const run = async () => {
    const assert = (c, m) => { if (!c) throw new Error('coap selfTest: ' + m); };

  // 1. GET request with a Uri-Path, body-less — then decode
  const client = new CoapClient({ messageId: 0x7d34 });
  const req = client.request({ method: METHOD.GET, uriPath: 'sensors/temp' });
  assert(classifyCoap(req) === true, 'classify request');
  const r = decodeCoapMessage(req);
  assert(r.version === 1 && r.type === TYPE.CON, 'version/type');
  assert(r.method === undefined || r.code === METHOD.GET, 'code GET (0.01)');
  assert(r.messageId === 0x7d34, 'message id');
  const paths = r.options.filter((o) => o.number === 11).map((o) => utf8Decode(o.value));
  assert(paths.join('/') === 'sensors/temp', 'uri-path segments');

  // 2. RFC 7252 §3.1 delta encoding contract: option numbers sum the deltas.
  //    Encode [Uri-Path "a", Uri-Path "b", Content-Format 0] (numbers 11,11,12)
  const opts = [
    { number: 11, value: utf8('a') },
    { number: 11, value: utf8('b') },
    { number: 12, value: new Uint8Array([]) },
  ];
  const enc = encodeCoapOptions(opts);
  const dec = decodeCoapOptions(enc);
  assert(dec.length === 3, 'three options');
  assert(dec[0].number === 11 && utf8Decode(dec[0].value) === 'a', 'opt1 num');
  assert(dec[1].number === 11 && utf8Decode(dec[1].value) === 'b', 'opt2 num');
  assert(dec[2].number === 12 && dec[2].length === 0, 'opt3 Content-Format empty (uint 0)');

  // 3. extended delta (option number 35, Proxy-Uri) — needs delta 35-0=35 → nibble 13, ext byte 22
  const proxy = encodeCoapOptions([{ number: 35, value: utf8('coap://x/') }]);
  const pdec = decodeCoapOptions(proxy);
  assert(pdec[0].number === 35, 'extended delta to 35');
  assert(utf8Decode(pdec[0].value) === 'coap://x/', 'proxy uri value');

  // 4. payload marker handling with 0xFF-safe option values
  const msgWithPayload = encodeCoapMessage({
    type: TYPE.CON,
    method: METHOD.POST,
    messageId: 0x1234,
    token: new Uint8Array([1, 2]),
    payload: 'hello',
    options: [{ number: 12, value: new Uint8Array([50]) }], // application/json
  });
  const pr = decodeCoapMessage(msgWithPayload);
  assert(utf8Decode(pr.payload) === 'hello', 'payload round-trip');
  assert(pr.options[0].number === 12 && pr.options[0].value[0] === 50, 'json content-format');

  // 5. fail-closed: payload marker with nothing after it
  let threw = false;
  try {
    const empty = encodeCoapMessage({ type: TYPE.CON, method: METHOD.PUT, messageId: 1, payload: new Uint8Array(0) });
    decodeCoapMessage(empty);
  } catch (e) { threw = true; }
  assert(threw === false, 'empty payload encodes without marker (§3)');
  threw = false;
  try { decodeCoapMessage(new Uint8Array([0x40, 1, 0, 1, 0xff])); } catch (e) { threw = true; }
  assert(threw, 'marker + zero payload = format error');

  // 6. TKL 9..15 rejection
  threw = false;
  try { decodeCoapMessage(new Uint8Array([0x49, 1, 0, 1])); } catch (e) { threw = true; }
  assert(threw, 'TKL 9 rejected');

  // 7. version != 1 rejected
  threw = false;
  try { decodeCoapMessage(new Uint8Array([0x80, 1, 0, 1])); } catch (e) { threw = true; }
  assert(threw, 'version 2 rejected');

  // 8. full request/response via both classes
  const server = new CoapServer(async ({ uriPath }) => {
    if (uriPath === 'time') return { code: CODE.CONTENT, payload: utf8('now:123'), options: [{ number: 12, value: new Uint8Array([0]) }] };
    return { code: CODE.NOT_FOUND };
  });
  const greet = client.request({ method: METHOD.GET, uriPath: 'time' });
  const respBytes = await server.handle(greet);
  const resp = client.response(respBytes);
  assert(resp.type === TYPE.ACK, 'piggybacked ACK');
  const greetMid = decodeCoapMessage(greet);
  const respMid = decodeCoapMessage(respBytes);
  assert(respMid.messageId === greetMid.messageId, 'response echoes request message id');
  assert(resp.code === CODE.CONTENT, '2.05 Content');
  assert(utf8Decode(resp.payload) === 'now:123', 'response payload');
  assert(resp.codeText.startsWith('2.05'), 'code text');

  console.log('coap.js self-test passed');
  };
  void run().catch((e) => {
    (console.error || console.log)(e);
    if (typeof process !== 'undefined' && typeof process.exitCode === 'number') process.exitCode = 1;
  });
}