/**
 * Portable HTTP/1.1 messages and a transport-neutral server.
 *
 * The server owns request parsing, body framing, keep-alive and response
 * serialization, but no external sockets. A caller supplies a transport with
 * `write(bytes)` and optional `close()`; `netstack.js`, a Node adapter or a
 * test harness can drive the same connection object.
 *
 * Supported: HTTP/1.0 and HTTP/1.1 request/status lines, repeated headers,
 * `Content-Length`, chunked request bodies, trailers, `Expect: 100-continue`,
 * keep-alive and pipelined requests. Compression codings, HTTP/2 and TLS are
 * deliberately out of scope; unsupported transfer codings fail with a 501.
 */

import { concatBytes, toBytes, utf8Decode, utf8Encode } from './bytes.js';
import { Socket } from './socket.js';

export const STATUS_CODES = Object.freeze({
  100: 'Continue',
  101: 'Switching Protocols',
  102: 'Processing',
  103: 'Early Hints',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  203: 'Non-Authoritative Information',
  204: 'No Content',
  205: 'Reset Content',
  206: 'Partial Content',
  207: 'Multi-Status',
  208: 'Already Reported',
  226: 'IM Used',
  300: 'Multiple Choices',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  305: 'Use Proxy',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  417: 'Expectation Failed',
  418: "I'm a Teapot",
  421: 'Misdirected Request',
  422: 'Unprocessable Entity',
  423: 'Locked',
  424: 'Failed Dependency',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates',
  507: 'Insufficient Storage',
  508: 'Loop Detected',
  510: 'Not Extended',
  511: 'Network Authentication Required',
});

const EMPTY = new Uint8Array(0);
const CRLF = Uint8Array.of(13, 10);
const HEADER_END = Uint8Array.of(13, 10);
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** @param {number} status @returns {string} */
export function statusMessage(status) {
  return STATUS_CODES[status] || 'Unknown Status';
}

/** An error that already carries the HTTP status a server should use. */
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} [message]
   * @param {{code?:string, headers?:object, type?:string, expose?:boolean}} [options]
   */
  constructor(status, message, options = {}) {
    super(message || statusMessage(status));
    this.name = 'HttpError';
    this.status = status;
    this.statusCode = status;
    this.code = options.code;
    this.type = options.type;
    this.headers = options.headers;
    this.expose = options.expose == null ? status < 500 : options.expose;
  }
}

/** @param {string} text @returns {Uint8Array} */
export function latin1Encode(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** @param {Uint8Array} bytes @param {number} [start] @param {number} [end] */
export function latin1Decode(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** @param {string} name */
export function isToken(name) {
  return typeof name === 'string' && TOKEN.test(name);
}

/** @param {string} name */
function validateHeaderName(name) {
  if (!isToken(name)) throw new HttpError(400, `Invalid header name: ${name}`);
}

/** @param {string} value */
function validateHeaderValue(value) {
  if (/[\r\n\0]/.test(value)) throw new HttpError(400, 'Invalid header value');
}

/** @param {Uint8Array} bytes @returns {number} */
export function findHeaderEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

/** @param {Uint8Array} bytes @param {number} start @returns {number} */
export function findCrlf(bytes, start) {
  for (let i = start; i + 1 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  }
  return -1;
}

/** @param {string} value @returns {string} */
function trimOws(value) {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
}

/**
 * Parse an `application/x-www-form-urlencoded` string. Repeated keys become
 * arrays. Invalid percent escapes are kept verbatim rather than throwing.
 * @param {string} text
 * @returns {Record<string, string|string[]>}
 */
export function parseQueryString(text) {
  const out = {};
  if (!text) return out;
  for (const part of String(text).split('&')) {
    if (!part) continue;
    const equals = part.indexOf('=');
    const rawKey = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? '' : part.slice(equals + 1);
    const key = decodeComponent(rawKey.replace(/\+/g, ' '));
    const value = decodeComponent(rawValue.replace(/\+/g, ' '));
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      const current = out[key];
      setOwn(out, key, Array.isArray(current) ? [...current, value] : [current, value]);
    } else {
      setOwn(out, key, value);
    }
  }
  return out;
}

/** Define an own property without exposing the `__proto__` setter. */
function setOwn(object, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(object, key, {
      value, enumerable: true, configurable: true, writable: true,
    });
  } else {
    object[key] = value;
  }
}

/** @param {string} text @returns {string} */
function decodeComponent(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Parse a Cookie request header into a plain object.
 * @param {string|null|undefined} header
 * @returns {Record<string, string>}
 */
export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const name = part.slice(0, equals).trim();
    if (!name) continue;
    const value = part.slice(equals + 1).trim();
    setOwn(out, name, decodeComponent(value));
  }
  return out;
}

/**
 * Serialize one Set-Cookie value.
 * @param {string} name
 * @param {string|number|boolean} value
 * @param {object} [options]
 * @returns {string}
 */
export function serializeCookie(name, value, options = {}) {
  validateHeaderName(name);
  const encode = options.encode !== false;
  const text = encode ? encodeURIComponent(String(value)) : String(value);
  let out = `${name}=${text}`;
  if (options.maxAge != null) out += `; Max-Age=${Number(options.maxAge)}`;
  if (options.domain) out += `; Domain=${options.domain}`;
  if (options.path) out += `; Path=${options.path}`;
  if (options.expires instanceof Date) out += `; Expires=${options.expires.toUTCString()}`;
  if (options.httpOnly) out += '; HttpOnly';
  if (options.secure) out += '; Secure';
  if (options.partitioned) out += '; Partitioned';
  if (options.priority) out += `; Priority=${options.priority}`;
  if (options.sameSite) {
    out += `; SameSite=${options.sameSite === true ? 'Strict' : options.sameSite}`;
  }
  return out;
}

/**
 * Parse a request head without its terminating blank line.
 * @param {string|Uint8Array} input
 * @returns {{method:string, target:string, httpVersion:string,
 *   httpVersionMajor:number, httpVersionMinor:number,
 *   headers:Record<string,string|string[]>, rawHeaders:string[]}}
 */
export function parseHttpRequestHead(input) {
  const text = typeof input === 'string' ? input : latin1Decode(input);
  const lines = text.split('\r\n');
  if (lines.some((line) => line.includes('\r') || line.includes('\n'))) {
    throw new HttpError(400, 'Malformed request head');
  }
  const requestLine = lines.shift() || '';
  const parts = requestLine.split(' ');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new HttpError(400, 'Malformed request line');
  }
  const [method, target, httpVersion] = parts;
  if (!isToken(method)) throw new HttpError(400, 'Invalid request method');
  const version = parseHttpVersion(httpVersion);
  const headers = parseHeaderLines(lines);
  return { method, target, httpVersion, ...version, ...headers };
}

/**
 * Parse a response head without its terminating blank line.
 * @param {string|Uint8Array} input
 */
export function parseHttpResponseHead(input) {
  const text = typeof input === 'string' ? input : latin1Decode(input);
  const lines = text.split('\r\n');
  const statusLine = lines.shift() || '';
  const first = statusLine.indexOf(' ');
  const second = statusLine.indexOf(' ', first + 1);
  if (first < 0) throw new HttpError(400, 'Malformed status line');
  const httpVersion = statusLine.slice(0, first);
  const version = parseHttpVersion(httpVersion);
  const codeText = second < 0 ? statusLine.slice(first + 1) : statusLine.slice(first + 1, second);
  const statusCode = Number(codeText);
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999) {
    throw new HttpError(400, 'Invalid response status');
  }
  const statusMessage = second < 0 ? '' : statusLine.slice(second + 1);
  const headers = parseHeaderLines(lines);
  return { httpVersion, ...version, statusCode, statusMessage, ...headers };
}

/** @param {string} text */
function parseHttpVersion(text) {
  const match = /^HTTP\/(\d)\.(\d)$/.exec(text);
  if (!match) throw new HttpError(400, 'Malformed HTTP version');
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== 1) throw new HttpError(505, `Unsupported HTTP version: ${text}`);
  return { httpVersionMajor: major, httpVersionMinor: minor };
}

/** @param {string[]} lines */
function parseHeaderLines(lines) {
  const headers = Object.create(null);
  const rawHeaders = [];
  for (const line of lines) {
    if (!line) continue;
    if (line[0] === ' ' || line[0] === '\t') {
      throw new HttpError(400, 'Obsolete header folding is not supported');
    }
    const colon = line.indexOf(':');
    if (colon <= 0) throw new HttpError(400, 'Malformed header');
    const name = line.slice(0, colon);
    validateHeaderName(name);
    const value = trimOws(line.slice(colon + 1));
    if (/[\0\r\n]/.test(value)) throw new HttpError(400, 'Invalid header value');
    rawHeaders.push(name, value);
    const lower = name.toLowerCase();
    if (!(lower in headers)) {
      headers[lower] = value;
    } else if (lower === 'cookie') {
      headers[lower] += `; ${value}`;
    } else {
      headers[lower] += `, ${value}`;
    }
  }
  return { headers, rawHeaders };
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} value @param {string} [encoding] */
function chunkBytes(value, encoding) {
  if (value == null) return EMPTY;
  if (typeof value === 'string') {
    return encoding === 'latin1' || encoding === 'binary' ? latin1Encode(value) : utf8Encode(value);
  }
  if (typeof value === 'number') return utf8Encode(String(value));
  return toBytes(value);
}

/** @param {object|Map<string, any>|Array<[string, any]>|null|undefined} input */
function headerMap(input) {
  const map = new Map();
  const add = (name, value) => {
    validateHeaderName(name);
    const values = Array.isArray(value) ? value : [value];
    const lower = name.toLowerCase();
    for (const item of values) {
      const text = String(item);
      validateHeaderValue(text);
      const entry = map.get(lower) || { name, values: [] };
      entry.values.push(text);
      map.set(lower, entry);
    }
  };
  if (input instanceof Map) {
    for (const [name, value] of input) add(name, value);
  } else if (Array.isArray(input)) {
    for (const pair of input) add(pair[0], pair[1]);
  } else if (input) {
    for (const name of Object.keys(input)) add(name, input[name]);
  }
  return map;
}

/** @param {Map<string, {name:string, values:string[]}>} map @returns {Uint8Array} */
function serializeHeaderMap(map) {
  let text = '';
  for (const entry of map.values()) {
    for (const value of entry.values) text += `${entry.name}: ${value}\r\n`;
  }
  return latin1Encode(text);
}

/**
 * Build a complete HTTP/1.x request message.
 * @param {{method?:string, path?:string, url?:string, httpVersion?:string,
 *   headers?:object, body?:any}} [options]
 * @returns {Uint8Array}
 */
export function buildHttpRequest(options = {}) {
  const method = options.method || 'GET';
  const target = options.path || options.url || '/';
  const version = options.httpVersion || '1.1';
  if (!isToken(method)) throw new TypeError(`Invalid HTTP method: ${method}`);
  const body = chunkBytes(options.body);
  const headers = headerMap(options.headers);
  if (body.length > 0 && !headers.has('content-length') && !headers.has('transfer-encoding')) {
    headers.set('content-length', { name: 'Content-Length', values: [String(body.length)] });
  }
  const head = latin1Encode(`${method} ${target} HTTP/${version}\r\n`);
  return concatBytes(head, serializeHeaderMap(headers), HEADER_END, body);
}

/**
 * Build a complete in-memory HTTP/1.x response message.
 * @param {{statusCode?:number, statusMessage?:string, httpVersion?:string,
 *   headers?:object, body?:any, head?:boolean, method?:string,
 *   keepAlive?:boolean}} [options]
 * @returns {Uint8Array}
 */
export function buildHttpResponse(options = {}) {
  const statusCode = options.statusCode == null ? 200 : Number(options.statusCode);
  const status = statusMessage(statusCode);
  const version = options.httpVersion || '1.1';
  const body = chunkBytes(options.body);
  const headers = headerMap(options.headers);
  const noBody = options.head === true || options.method === 'HEAD' || !statusAllowsBody(statusCode);
  if (statusAllowsBody(statusCode) && !headers.has('content-length') &&
      !headers.has('transfer-encoding')) {
    headers.set('content-length', { name: 'Content-Length', values: [String(body.length)] });
  }
  if (options.keepAlive === false && !headers.has('connection')) {
    headers.set('connection', { name: 'Connection', values: ['close'] });
  }
  const head = latin1Encode(`HTTP/${version} ${statusCode} ${options.statusMessage || status}\r\n`);
  return concatBytes(head, serializeHeaderMap(headers), HEADER_END, noBody ? EMPTY : body);
}

/** @param {number} status @returns {boolean} */
function statusAllowsBody(status) {
  return status >= 200 && status !== 204 && status !== 205 && status !== 304;
}

/**
 * Split a request target into the path and query components without
 * normalising it. Absolute-form targets keep their authority.
 * @param {string} target
 * @returns {{path:string, query:string, search:string, protocol:string, host:string}}
 */
export function parseRequestTarget(target) {
  if (target === '*') return { path: '*', query: '', search: '', protocol: 'http', host: '' };
  let rest = target;
  let protocol = 'http';
  let host = '';
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(rest);
  if (scheme) {
    protocol = scheme[1].toLowerCase();
    rest = rest.slice(scheme[0].length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      host = rest;
      rest = '/';
    } else {
      host = rest.slice(0, slash);
      rest = rest.slice(slash);
    }
  }
  if (rest[0] !== '/') {
    return { path: rest, query: '', search: '', protocol, host: host || rest };
  }
  const hash = rest.indexOf('#');
  if (hash >= 0) rest = rest.slice(0, hash);
  const question = rest.indexOf('?');
  if (question < 0) return { path: rest, query: '', search: '', protocol, host };
  const query = rest.slice(question + 1);
  return { path: rest.slice(0, question), query, search: `?${query}`, protocol, host };
}

/** @param {string} host */
function hostnameOf(host) {
  if (!host) return '';
  if (host[0] === '[') {
    const close = host.indexOf(']');
    return close < 0 ? host : host.slice(0, close + 1);
  }
  const colon = host.lastIndexOf(':');
  if (colon < 0) return host;
  return host.slice(0, colon);
}

/** @param {string|null|undefined} value @returns {string} */
function firstHeaderValue(value) {
  if (Array.isArray(value)) return value[0] || '';
  return value == null ? '' : String(value);
}

/** An HTTP request with Express-compatible request helpers. */
export class IncomingMessage {
  /**
   * @param {object} head parsed request head
   * @param {Uint8Array} body
   * @param {object} [options]
   */
  constructor(head, body, options = {}) {
    const target = parseRequestTarget(head.target);
    this.method = head.method;
    this.url = head.target;
    this.originalUrl = head.target;
    this.httpVersion = `${head.httpVersionMajor}.${head.httpVersionMinor}`;
    this.httpVersionMajor = head.httpVersionMajor;
    this.httpVersionMinor = head.httpVersionMinor;
    this.headers = head.headers;
    this.rawHeaders = head.rawHeaders;
    this.path = target.path;
    this.query = parseQueryString(target.query);
    this.search = target.search;
    this.protocol = options.encrypted ? 'https' : target.protocol;
    this.secure = this.protocol === 'https';
    this.host = target.host || firstHeaderValue(this.headers.host);
    this.hostname = hostnameOf(this.host);
    this.ip = options.remoteAddress || '';
    this.ips = [];
    this.rawBody = body;
    this.bodyLength = body.length;
    this.complete = true;
    this.aborted = false;
    this.upgrade = options.upgrade === true;
    this.params = Object.create(null);
    this.baseUrl = '';
    this.route = undefined;
    this.app = undefined;
    this.locals = Object.create(null);
    this.xhr = String(this.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
  }

  /**
   * Return a request header by case-insensitive name.
   * @param {string} name
   */
  get(name) {
    const lower = String(name).toLowerCase();
    if (lower === 'referer' || lower === 'referrer') {
      return this.headers.referer == null ? this.headers.referrer : this.headers.referer;
    }
    return this.headers[lower];
  }

  /** @param {string} name */
  header(name) {
    return this.get(name);
  }

  /** @param {string} type */
  is(type) {
    return contentTypeMatches(this.headers['content-type'], type);
  }
}

/** @param {string|null|undefined} header @param {string|string[]} type @returns {boolean} */
export function contentTypeMatches(header, type) {
  if (!header) return false;
  const value = String(header).split(';')[0].trim().toLowerCase();
  const patterns = Array.isArray(type) ? type : [type];
  for (const pattern of patterns) {
    if (typeof pattern === 'function') {
      if (pattern({ headers: { 'content-type': header } })) return true;
      continue;
    }
    const text = String(pattern).toLowerCase().trim();
    if (!text) continue;
    if (text === '*/*') return true;
    if (text.includes('/')) {
      if (globsToType(value, text)) return true;
      continue;
    }
    if (text === 'json' && (value === 'application/json' || value.endsWith('+json'))) return true;
    if (text === 'text' && value.startsWith('text/')) return true;
    if (text === 'html' && value === 'text/html') return true;
    if (text === 'xml' && (value === 'application/xml' || value === 'text/xml' ||
        value.endsWith('+xml'))) return true;
    if (text === 'urlencoded' && value === 'application/x-www-form-urlencoded') return true;
    if (text === 'bin' && value === 'application/octet-stream') return true;
  }
  return false;
}

/** @param {string} value @param {string} pattern */
function globsToType(value, pattern) {
  const slash = pattern.indexOf('/');
  const major = pattern.slice(0, slash);
  const minor = pattern.slice(slash + 1);
  const valueSlash = value.indexOf('/');
  if (valueSlash < 0) return false;
  const valueMajor = value.slice(0, valueSlash);
  const valueMinor = value.slice(valueSlash + 1);
  if (major !== '*' && major !== valueMajor) return false;
  if (minor === '*') return true;
  if (minor[0] === '*' && minor.length > 1) return valueMinor.endsWith(minor.slice(1));
  return minor === valueMinor;
}

/** @param {object} head @param {object} options */
function requestFraming(head, options) {
  const headers = head.headers;
  const transfer = headers['transfer-encoding'];
  const length = headers['content-length'];
  if (transfer && length) {
    throw new HttpError(400, 'Content-Length and Transfer-Encoding cannot be combined');
  }
  if (transfer) {
    const tokens = String(transfer).split(',').map((value) => value.trim().toLowerCase());
    if (tokens.length === 0 || tokens[tokens.length - 1] !== 'chunked' ||
        tokens.some((token) => token !== 'chunked')) {
      throw new HttpError(501, 'Unsupported transfer coding');
    }
    return { chunked: true, contentLength: null };
  }
  if (length != null) {
    const text = String(length).trim();
    if (!/^\d+$/.test(text)) throw new HttpError(400, 'Invalid Content-Length');
    const value = Number(text);
    if (!Number.isSafeInteger(value)) throw new HttpError(413, 'Content-Length is too large');
    if (value > options.maxBodyBytes) throw new HttpError(413, 'Request body is too large');
    return { chunked: false, contentLength: value };
  }
  return { chunked: false, contentLength: 0 };
}

/** @param {Uint8Array} buffer @param {number} maxBody @returns {{body:Uint8Array, consumed:number}|null} */
/**
 * Decode a chunked body from the front of `buffer`.
 * @param {Uint8Array} buffer
 * @param {number} [maxBody]
 * @returns {{body:Uint8Array, consumed:number}|null} null when incomplete
 */
export function parseChunkedBody(buffer, maxBody = Infinity) {
  const parts = [];
  let total = 0;
  let offset = 0;
  while (true) {
    const lineEnd = findCrlf(buffer, offset);
    if (lineEnd < 0) return null;
    const line = latin1Decode(buffer, offset, lineEnd);
    const semi = line.indexOf(';');
    const sizeText = (semi < 0 ? line : line.slice(0, semi)).trim();
    if (!/^[0-9A-Fa-f]+$/.test(sizeText)) throw new HttpError(400, 'Invalid chunk size');
    const size = parseInt(sizeText, 16);
    offset = lineEnd + 2;
    if (size === 0) {
      while (true) {
        const trailerEnd = findCrlf(buffer, offset);
        if (trailerEnd < 0) return null;
        const trailer = latin1Decode(buffer, offset, trailerEnd);
        offset = trailerEnd + 2;
        if (!trailer) return { body: concatBytes(...parts), consumed: offset };
        if (trailer.length > 16384) throw new HttpError(431, 'Trailer section is too large');
      }
    }
    if (buffer.length < offset + size + 2) return null;
    total += size;
    if (total > maxBody) throw new HttpError(413, 'Request body is too large');
    parts.push(buffer.subarray(offset, offset + size));
    offset += size;
    if (buffer[offset] !== 13 || buffer[offset + 1] !== 10) {
      throw new HttpError(400, 'Invalid chunk framing');
    }
    offset += 2;
  }
}

/** @param {object} head @returns {boolean} */
function isUpgradeRequest(head) {
  const connection = String(head.headers.connection || '').toLowerCase();
  if (!connection.split(',').some((token) => token.trim() === 'upgrade')) return false;
  return Boolean(head.headers.upgrade && String(head.headers.upgrade).trim());
}

/** @param {object} head @param {object} options @returns {boolean} */
function requestKeepAlive(head, options) {
  if (options.keepAlive === false) return false;
  const connection = String(head.headers.connection || '').toLowerCase();
  if (head.httpVersionMajor === 1 && head.httpVersionMinor === 0) {
    return connection.split(',').some((token) => token.trim() === 'keep-alive');
  }
  return !connection.split(',').some((token) => token.trim() === 'close');
}

/** HTTP response with Express-compatible status/header primitives. */
export class ServerResponse {
  /**
   * @param {IncomingMessage} req
   * @param {HttpConnection} connection
   */
  constructor(req, connection) {
    this.req = req;
    this.connection = connection;
    this.statusCode = 200;
    this.statusMessage = undefined;
    this.headersSent = false;
    this.finished = false;
    this.writableEnded = false;
    this.locals = Object.create(null);
    this._headers = new Map();
    this._keepAlive = req.keepAlive !== false;
    this._closeAfter = false;
    this._chunked = false;
    this._bodyAllowed = statusAllowsBody(this.statusCode) && req.method !== 'HEAD';
  }

  /** @param {string} name @param {any} value */
  setHeader(name, value) {
    if (this.headersSent) throw new Error('Headers already sent');
    validateHeaderName(name);
    const values = (Array.isArray(value) ? value : [value]).map((item) => String(item));
    for (const item of values) validateHeaderValue(item);
    this._headers.set(String(name).toLowerCase(), { name: String(name), values });
    return this;
  }

  /** @param {string} name @param {any} value */
  appendHeader(name, value) {
    if (this.headersSent) throw new Error('Headers already sent');
    const existing = this._headers.get(String(name).toLowerCase());
    if (!existing) return this.setHeader(name, value);
    const values = (Array.isArray(value) ? value : [value]).map((item) => String(item));
    for (const item of values) validateHeaderValue(item);
    existing.values.push(...values);
    return this;
  }

  /** @param {string} name */
  getHeader(name) {
    const entry = this._headers.get(String(name).toLowerCase());
    if (!entry) return undefined;
    return entry.values.length === 1 ? entry.values[0] : entry.values.slice();
  }

  /** @param {string} name */
  hasHeader(name) {
    return this._headers.has(String(name).toLowerCase());
  }

  /** @param {string} name */
  removeHeader(name) {
    if (this.headersSent) throw new Error('Headers already sent');
    this._headers.delete(String(name).toLowerCase());
  }

  getHeaderNames() {
    return [...this._headers.values()].map((entry) => entry.name);
  }

  getHeaders() {
    const out = Object.create(null);
    for (const [lower, entry] of this._headers) {
      out[lower] = entry.values.length === 1 ? entry.values[0] : entry.values.slice();
    }
    return out;
  }

  /**
   * Set a status and optional headers. Headers are flushed by the first
   * `write()` or `end()`.
   * @param {number} statusCode
   * @param {string|object} [statusMessage]
   * @param {object|Array<[string, any]>} [headers]
   */
  writeHead(statusCode, statusMessage, headers) {
    if (this.headersSent) throw new Error('Headers already sent');
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      headers = statusMessage;
      statusMessage = undefined;
    }
    this.statusCode = Number(statusCode);
    if (!Number.isInteger(this.statusCode) || this.statusCode < 100 || this.statusCode > 999) {
      throw new RangeError(`Invalid status code: ${statusCode}`);
    }
    this.statusMessage = statusMessage || STATUS_CODES[this.statusCode] || 'Unknown Status';
    if (headers) {
      if (Array.isArray(headers)) {
        for (const pair of headers) this.setHeader(pair[0], pair[1]);
      } else {
        for (const name of Object.keys(headers)) this.setHeader(name, headers[name]);
      }
    }
    return this;
  }

  /** Send buffered headers before the body. */
  flushHeaders() {
    if (!this.headersSent) this._writeHead(null);
  }

  /** @param {any} chunk @param {string} [encoding] @returns {boolean} */
  write(chunk, encoding) {
    if (this.finished) throw new Error('Response already finished');
    const bytes = chunkBytes(chunk, encoding);
    if (!this.headersSent) this._writeHead(null);
    if (this._bodyAllowed && bytes.length > 0) this._writeBody(bytes);
    return true;
  }

  /**
   * Finish the response. When headers have not been sent yet, the body length
   * is known here and a single Content-Length is emitted.
   * @param {any} [chunk]
   * @param {string} [encoding]
   */
  end(chunk, encoding) {
    if (this.finished) return this;
    const bytes = chunk == null ? EMPTY : chunkBytes(chunk, encoding);
    if (!this.headersSent) {
      this._writeHead(bytes.length);
      if (this._bodyAllowed && bytes.length > 0) {
        if (this._chunked) this._writeChunk(bytes);
        else this.connection.write(bytes);
      }
      if (this._chunked && this._bodyAllowed) this.connection.write(latin1Encode('0\r\n\r\n'));
    } else {
      if (this._bodyAllowed && bytes.length > 0) {
        if (this._chunked) this._writeChunk(bytes);
        else this.connection.write(bytes);
      }
      if (this._chunked && this._bodyAllowed) this.connection.write(latin1Encode('0\r\n\r\n'));
    }
    this._finish();
    return this;
  }

  /**
   * Send the head. `knownLength` is the body length when `end()` is driving
   * the response, or null when `write()` is streaming.
   * @param {number|null} knownLength
   */
  _writeHead(knownLength) {
    if (this.headersSent) return;
    const req = this.req;
    const connectionHeader = String(this.getHeader('connection') || '').toLowerCase();
    if (connectionHeader.split(',').some((token) => token.trim() === 'close')) {
      this._keepAlive = false;
      this._closeAfter = true;
    }
    if (connectionHeader.split(',').some((token) => token.trim() === 'keep-alive')) {
      this._keepAlive = true;
    }
    const bodyAllowed = statusAllowsBody(this.statusCode);
    this._bodyAllowed = bodyAllowed && req.method !== 'HEAD';
    const transfer = this.getHeader('transfer-encoding');
    let contentLength = this.getHeader('content-length');
    if (!bodyAllowed) {
      // 204/205/304 responses never carry a body. HEAD may still advertise
      // the length of the representation that GET would return.
      if (req.method === 'HEAD' && contentLength == null && transfer == null && knownLength != null) {
        this.setHeader('content-length', String(knownLength));
      }
    } else if (contentLength == null && transfer == null) {
      if (knownLength != null) {
        this.setHeader('content-length', String(knownLength));
        contentLength = String(knownLength);
      } else if (this._keepAlive && req.httpVersionMajor === 1 && req.httpVersionMinor === 1) {
        this.setHeader('transfer-encoding', 'chunked');
        this._chunked = true;
      } else {
        this._keepAlive = false;
        this._closeAfter = true;
      }
    }
    if (transfer && String(transfer).toLowerCase().includes('chunked') && bodyAllowed) {
      this._chunked = true;
    }
    if (!this._keepAlive) {
      this.setHeader('connection', 'close');
    } else if (req.httpVersionMajor === 1 && req.httpVersionMinor === 0 && !this.hasHeader('connection')) {
      this.setHeader('connection', 'keep-alive');
    }
    const status = this.statusMessage || statusMessage(this.statusCode);
    const head = latin1Encode(`HTTP/${req.httpVersion} ${this.statusCode} ${status}\r\n`);
    this.headersSent = true;
    this.connection.write(concatBytes(head, serializeHeaderMap(this._headers), HEADER_END));
  }

  /** @param {Uint8Array} bytes */
  _writeBody(bytes) {
    if (this._chunked) this._writeChunk(bytes);
    else this.connection.write(bytes);
  }

  /** @param {Uint8Array} bytes */
  _writeChunk(bytes) {
    this.connection.write(latin1Encode(`${bytes.length.toString(16)}\r\n`));
    this.connection.write(bytes);
    this.connection.write(CRLF);
  }

  /**
   * Start a server-sent events stream (`text/event-stream`).
   *
   * ```js
   * const stream = res.sse();
   * stream.send({ tick: 1 });
   * stream.event('done', 'bye');
   * ```
   *
   * @param {{headers?:object, retry?:number, status?:number}} [options]
   * @returns {EventStream}
   */
  sse(options = {}) {
    if (this.headersSent) throw new Error('SSE headers already sent');
    if (options.status != null) this.statusCode = Number(options.status);
    if (!this.hasHeader('content-type')) {
      this.setHeader('content-type', 'text/event-stream; charset=utf-8');
    }
    if (!this.hasHeader('cache-control')) this.setHeader('cache-control', 'no-cache');
    if (!this.hasHeader('x-accel-buffering')) this.setHeader('x-accel-buffering', 'no');
    if (options.headers) {
      for (const name of Object.keys(options.headers)) this.setHeader(name, options.headers[name]);
    }
    this.flushHeaders();
    return new EventStream(this, { retry: options.retry });
  }

  _finish() {
    if (this.finished) return;
    this.finished = true;
    this.writableEnded = true;
    this.connection._responseFinished(this, this._keepAlive && !this._closeAfter);
  }
}

/**
 * A `text/event-stream` writer over one `ServerResponse`.
 *
 * Events follow the WHATWG EventSource wire format: `data`, `event`, `id`,
 * `retry` and comment lines, terminated by a blank line. `send()` JSON-encodes
 * objects so callers can stream structured updates without hand-writing the
 * framing.
 */
export class EventStream {
  /** @param {ServerResponse} res @param {{retry?:number}} [options] */
  constructor(res, options = {}) {
    if (!res || typeof res.write !== 'function') {
      throw new TypeError('EventStream requires a ServerResponse');
    }
    this.res = res;
    this.closed = false;
    this.eventName = '';
    this.lastId = null;
    this.retryMs = null;
    this._heartbeat = null;
    if (typeof options.retry === 'number' && options.retry >= 0) this.retry(options.retry);
    const socket = res.req && (res.req.socket || res.req.connection);
    if (socket && typeof socket.on === 'function') {
      socket.on('close', () => {
        this.closed = true;
      });
    }
  }

  /**
   * Write one event.
   * @param {any} data string, bytes, object (JSON) or array of lines
   * @param {{event?:string, id?:string|number, retry?:number}} [options]
   * @returns {EventStream}
   */
  send(data, options = {}) {
    if (this.closed) return this;
    let frame = '';
    if (options.event != null) frame += `event: ${singleLine(options.event)}\n`;
    if (options.id != null) {
      this.lastId = String(options.id);
      frame += `id: ${singleLine(options.id)}\n`;
    }
    if (options.retry != null) this.retryMs = Number(options.retry);
    if (this.retryMs != null && options.retry != null) {
      frame += `retry: ${this.retryMs}\n`;
      this.retryMs = null;
    }
    const text = typeof data === 'string' || typeof data === 'number' ||
      typeof data === 'boolean'
      ? String(data)
      : (isBytes(data) ? latin1Decode(toBytes(data)) : JSON.stringify(data));
    if (text !== undefined) {
      const body = Array.isArray(data) ? data.map((line) => String(line)).join('\n') : String(text);
      for (const line of body.split(/\r\n|\r|\n/)) frame += `data: ${line}\n`;
    }
    frame += '\n';
    this.res.write(frame);
    return this;
  }

  /**
   * Write a named event.
   * @param {string} name
   * @param {any} data
   * @param {{id?:string|number}} [options]
   */
  event(name, data, options = {}) {
    return this.send(data, { ...options, event: name });
  }

  /** Write a comment line (used as a keep-alive heartbeat). */
  comment(text = '') {
    if (this.closed) return this;
    this.res.write(`: ${singleLine(text)}\n\n`);
    return this;
  }

  /** Set the client reconnect delay in milliseconds. */
  retry(ms) {
    if (this.closed) return this;
    const value = truncateNumber(Number(ms));
    if (!Number.isFinite(value) || value < 0) throw new RangeError(`Invalid retry: ${ms}`);
    this.retryMs = value;
    this.res.write(`retry: ${value}\n\n`);
    return this;
  }

  /**
   * Write an empty comment on an interval to keep proxies from timing out.
   * Returns a stop function; requires host timers.
   * @param {number} ms
   */
  heartbeat(ms = 15000) {
    if (typeof setInterval !== 'function') return () => {};
    this.stopHeartbeat();
    this._heartbeat = setInterval(() => {
      if (this.closed) this.stopHeartbeat();
      else this.comment('keep-alive');
    }, ms);
    if (this._heartbeat && typeof this._heartbeat.unref === 'function') {
      this._heartbeat.unref();
    }
    return () => this.stopHeartbeat();
  }

  stopHeartbeat() {
    if (this._heartbeat != null && typeof clearInterval === 'function') {
      clearInterval(this._heartbeat);
    }
    this._heartbeat = null;
    return this;
  }

  /** End the stream and release the response. */
  close() {
    if (this.closed) return this;
    this.closed = true;
    this.stopHeartbeat();
    if (!this.res.finished) this.res.end();
    return this;
  }
}

/** @param {any} value @returns {string} */
function singleLine(value) {
  return String(value).replace(/[\r\n]+/g, ' ');
}

/** @param {any} value @returns {boolean} */
function isBytes(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** @param {number} value @returns {number} */
function truncateNumber(value) {
  if (!Number.isFinite(value)) return value;
  return value < 0 ? -(((-value) - ((-value) % 1))) : value - (value % 1);
}

/**
 * One transport-backed HTTP connection. Feed bytes with `receive()`; parsed
 * requests are passed to the server handler and responses are written back
 * through the transport.
 */
export class HttpConnection {
  /** @param {HttpServer} server @param {object} transport */
  constructor(server, transport) {
    if (!transport || typeof transport.write !== 'function') {
      throw new TypeError('HTTP transport must implement write(bytes)');
    }
    this.server = server;
    this.transport = transport;
    this.buffer = EMPTY;
    this.closed = false;
    this.busy = false;
    this._head = null;
    this._response = null;
    this._pumping = false;
    this.socket = null;
  }

  /**
   * Add bytes from the transport. May be called with a partial request.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} chunk
   */
  receive(chunk) {
    if (this.socket) {
      this.socket.feed(toBytes(chunk));
      return;
    }
    if (this.closed) return;
    const bytes = toBytes(chunk);
    if (bytes.length === 0) return;
    this.buffer = this.buffer.length === 0 ? bytes : concatBytes(this.buffer, bytes);
    this._pump();
  }

  /** @param {Uint8Array} data */
  write(data) {
    if (!this.closed) this.transport.write(data);
  }

  /** Ask the transport to close and stop parsing. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = EMPTY;
    this._head = null;
    this._response = null;
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.destroy();
      return;
    }
    if (typeof this.transport.close === 'function') this.transport.close();
    else if (typeof this.transport.destroy === 'function') this.transport.destroy();
  }

  end() {
    this.close();
  }

  _pump() {
    if (this._pumping || this.closed) return;
    this._pumping = true;
    try {
      while (!this.closed && !this.busy) {
        if (!this._head) {
          const end = findHeaderEnd(this.buffer);
          if (end < 0) {
            if (this.buffer.length > this.server.maxHeaderBytes) {
              throw new HttpError(431, 'Request head is too large');
            }
            return;
          }
          if (end > this.server.maxHeaderBytes) {
            throw new HttpError(431, 'Request head is too large');
          }
          const headBytes = this.buffer.subarray(0, end);
          this.buffer = this.buffer.subarray(end + 4);
          const head = parseHttpRequestHead(headBytes);
          const framing = requestFraming(head, this.server);
          this._head = { head, framing };
          const expect = String(head.headers.expect || '').toLowerCase();
          if (expect.includes('100-continue') && head.httpVersionMajor === 1 &&
              head.httpVersionMinor === 1) {
            this.transport.write(latin1Encode('HTTP/1.1 100 Continue\r\n\r\n'));
          }
        }
        const { head, framing } = this._head;
        let body = EMPTY;
        if (framing.chunked) {
          const parsed = parseChunkedBody(this.buffer, this.server.maxBodyBytes);
          if (!parsed) return;
          body = parsed.body;
          this.buffer = this.buffer.subarray(parsed.consumed);
        } else if (framing.contentLength > 0) {
          if (this.buffer.length < framing.contentLength) return;
          body = this.buffer.subarray(0, framing.contentLength);
          this.buffer = this.buffer.subarray(framing.contentLength);
        }
        this._head = null;
        this._dispatch(head, body);
      }
    } catch (error) {
      this._protocolError(error);
    } finally {
      this._pumping = false;
    }
  }

  /** @param {object} head @param {Uint8Array} body */
  _dispatch(head, body) {
    if (isUpgradeRequest(head) && typeof this.server.onUpgrade === 'function') {
      this._upgrade(head, body);
      return;
    }
    let res = null;
    try {
      const req = new IncomingMessage(head, body, {
        remoteAddress: this.transport.remoteAddress || this.transport.remoteAddr || '',
        encrypted: this.transport.encrypted === true,
      });
      req.socket = this.transport;
      req.connection = this.transport;
      req.keepAlive = requestKeepAlive(head, this.server);
      res = new ServerResponse(req, this);
      req.res = res;
      this._response = res;
      this.busy = true;
      const result = this.server.handler(req, res);
      if (result && typeof result.then === 'function') {
        result.catch((error) => this._failure(error, req, res));
      }
    } catch (error) {
      this._failure(error, res ? res.req : null, res);
    }
  }

  /**
   * Hand the transport to an upgrade handler (WebSocket, HTTP/2 preface,
   * custom protocol). HTTP parsing stops; later bytes go to the socket.
   * @param {object} head
   * @param {Uint8Array} body
   */
  _upgrade(head, body) {
    const transport = this.transport;
    const server = this.server;
    const leftover = this.buffer;
    this.buffer = EMPTY;
    this._head = null;
    this._response = null;
    this.busy = true;

    const socket = new Socket({
      write(bytes) {
        if (transport && typeof transport.write === 'function') transport.write(bytes);
      },
      end() {
        if (typeof transport.end === 'function') transport.end();
        else if (typeof transport.close === 'function') transport.close();
      },
      close() {
        if (typeof transport.close === 'function') transport.close();
        else if (typeof transport.destroy === 'function') transport.destroy();
      },
      remoteAddress: transport.remoteAddress || transport.remoteAddr || '',
      remotePort: transport.remotePort,
      localAddress: transport.localAddress || '',
      localPort: transport.localPort,
      encrypted: transport.encrypted === true,
    });
    socket.on('close', () => {
      this.socket = null;
      this.closed = true;
    });
    this.socket = socket;

    const req = new IncomingMessage(head, body, {
      remoteAddress: socket.remoteAddress,
      encrypted: socket.encrypted,
      upgrade: true,
    });
    req.socket = socket;
    req.connection = socket;
    req.keepAlive = false;
    try {
      server.onUpgrade(req, socket, leftover);
    } catch (error) {
      this._notifyError(error, req);
      socket.destroy(error);
    }
  }

  /** @param {ServerResponse} response @param {boolean} keepAlive */
  _responseFinished(response, keepAlive) {    if (this._response === response) this._response = null;
    this.busy = false;
    if (!keepAlive) {
      this.close();
      return;
    }
    this._pump();
  }

  /** @param {Error} error @param {IncomingMessage|null} req @param {ServerResponse|null} res */
  _failure(error, req, res) {
    this._notifyError(error, req);
    if (res && res.finished) return;
    if (res && !res.headersSent) {
      const status = httpStatus(error);
      res.statusCode = status;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      const message = httpMessage(error, status);
      res.end(req && req.method === 'HEAD' ? undefined : message);
      return;
    }
    if (res && res.headersSent) {
      res.end();
      this.close();
      return;
    }
    this._protocolError(error);
  }

  /** @param {Error} error */
  _protocolError(error) {
    this._notifyError(error, this._response ? this._response.req : null);
    const status = httpStatus(error);
    const message = httpMessage(error, status);
    const res = this._response;
    if (res && !res.headersSent && !res.finished) {
      res.statusCode = status;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('connection', 'close');
      res.end(res.req.method === 'HEAD' ? undefined : message);
      return;
    }
    if (this.closed || !this.transport) return;
    try {
      this.transport.write(buildHttpResponse({
        statusCode: status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: `${message}\n`,
        keepAlive: false,
      }));
    } catch {
      // The transport already failed; closing is the only observable result.
    }
    this.close();
  }

  /** @param {Error} error @param {IncomingMessage|null} req */
  _notifyError(error, req) {
    if (typeof this.server.onError === 'function') {
      try {
        this.server.onError(error, req, this._response);
      } catch {
        // An error observer must not break the connection state machine.
      }
    }
  }
}

/** @param {Error} error @returns {number} */
function httpStatus(error) {
  const status = error && (error.status || error.statusCode);
  return Number.isInteger(status) && status >= 100 && status <= 999 ? status : 500;
}

/** @param {Error} error @param {number} status @returns {string} */
function httpMessage(error, status) {
  if (status >= 500 && (!error || error.expose !== true)) return 'Internal Server Error';
  if (error && error.expose !== false && error.message) return error.message;
  if (status < 500 && STATUS_CODES[status]) return STATUS_CODES[status];
  return 'Internal Server Error';
}

/** @param {IncomingMessage} req @param {ServerResponse} res */
function defaultRequestHandler(req, res) {
  res.statusCode = 404;
  const message = `Cannot ${req.method} ${req.url}`;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(req.method === 'HEAD' ? undefined : message);
}

/** A transport-neutral HTTP server. */
export class HttpServer {
  /**
   * @param {function(IncomingMessage, ServerResponse): any} handler
   * @param {{maxHeaderBytes?:number, maxBodyBytes?:number, keepAlive?:boolean,
   *   onError?:function, onUpgrade?:function}} [options]
   */
  constructor(handler, options = {}) {
    if (handler && typeof handler === 'object' && typeof handler !== 'function') {
      options = handler;
      handler = options.handler;
    }
    if (typeof handler !== 'function') {
      if (typeof options.onUpgrade === 'function') handler = defaultRequestHandler;
      else throw new TypeError('HttpServer requires a request handler');
    }
    this.handler = handler;
    this.maxHeaderBytes = options.maxHeaderBytes == null ? 16384 : Number(options.maxHeaderBytes);
    this.maxBodyBytes = options.maxBodyBytes == null ? 1048576 : Number(options.maxBodyBytes);
    this.keepAlive = options.keepAlive !== false;
    this.onError = typeof options.onError === 'function' ? options.onError : null;
    this.onUpgrade = typeof options.onUpgrade === 'function' ? options.onUpgrade : null;
  }

  /**
   * Bind one transport. The transport only needs `write(bytes)` and an
   * optional `close()`; remote address and TLS state are read when present.
   * @param {object} transport
   * @returns {HttpConnection}
   */
  connect(transport) {
    return new HttpConnection(this, transport);
  }

  /** Alias for `connect()`. */
  handle(transport) {
    return this.connect(transport);
  }
}

/** @param {function} handler @param {object} [options] @returns {HttpServer} */
export function createHttpServer(handler, options) {
  return new HttpServer(handler, options);
}

/**
 * Start a server-sent events stream on a response.
 * @param {ServerResponse} res
 * @param {object} [options]
 * @returns {EventStream}
 */
export function createEventStream(res, options) {
  return res.sse(options);
}


