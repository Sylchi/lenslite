/**
 * Portable HTTP/1.x client.
 *
 * The client is transport-free in the same way as `http.js`: it writes bytes
 * to a `socket.js`-compatible object (`write(bytes)` plus `data`/`end`/
 * `close`/`error` events) and parses the response incrementally. `requestHttp`
 * resolves when the response head is available; `fetchHttp` waits for the body.
 *
 * ```js
 * const res = await fetchHttp({
 *   url: 'http://10.0.0.2/status',
 *   connect: ({ hostname, port }) => connectTcp(stack, {
 *     dst: hostname, dstPort: port, srcPort: 40000,
 *   }),
 * });
 * console.log(res.statusCode, await res.json());
 * ```
 *
 * Chunked, `Content-Length` and read-until-close responses are all supported.
 * There is no connection pool: pass a new socket per request, or reuse one
 * yourself when the response is complete.
 */

import {
  HttpError, buildHttpRequest, findCrlf, findHeaderEnd, latin1Decode,
  parseHttpResponseHead,
} from './http.js';
import { concatBytes, toBytes, utf8Decode, utf8Encode } from './bytes.js';
import { EventEmitter } from './socket.js';

const EMPTY = new Uint8Array(0);
const DEFAULT_MAX_BODY = 64 * 1024 * 1024;

/** @param {any} value @returns {boolean} */
function isBytes(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** @param {object} headers @param {string} name @returns {string} */
function headerText(headers, name) {
  const value = headers[name];
  if (value == null) return '';
  return Array.isArray(value) ? value.join(', ') : String(value);
}

/**
 * Parse an `http://` or `https://` URL into request components.
 * @param {string} input
 * @returns {{protocol:string, secure:boolean, host:string, hostname:string,
 *   port:number, path:string, search:string, resource:string, href:string}}
 */
export function parseHttpUrl(input) {
  const text = String(input);
  const match = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(?:#.*)?$/i.exec(text);
  if (!match) throw new TypeError(`Invalid HTTP URL: ${text}`);
  const protocol = match[1].toLowerCase();
  const secure = protocol === 'https';
  const authority = match[2];
  if (!authority) throw new TypeError(`Invalid HTTP URL: ${text}`);
  const path = match[3] || '/';
  const search = match[4] || '';
  let hostname = authority;
  let port = secure ? 443 : 80;
  if (authority[0] === '[') {
    const close = authority.indexOf(']');
    if (close < 0) throw new TypeError(`Invalid HTTP URL: ${text}`);
    hostname = authority.slice(0, close + 1);
    if (authority[close + 1] === ':') port = Number(authority.slice(close + 2));
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      hostname = authority.slice(0, colon);
      port = Number(authority.slice(colon + 1));
    }
  }
  if (!hostname) throw new TypeError(`Invalid HTTP URL: ${text}`);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError(`Invalid HTTP URL port: ${authority}`);
  }
  return {
    protocol,
    secure,
    host: authority,
    hostname,
    port,
    path,
    search,
    resource: path + search,
    href: text,
  };
}

/**
 * A response whose body is decoded incrementally.
 *
 * The object is an `EventEmitter` (`data`, `end`, `close`, `error`) and also
 * retains the full body. `done` resolves when the body is complete.
 */
export class HttpClientResponse extends EventEmitter {
  /** @param {object} head @param {object} options */
  constructor(head, options = {}) {
    super();
    this.httpVersion = `${head.httpVersionMajor}.${head.httpVersionMinor}`;
    this.httpVersionMajor = head.httpVersionMajor;
    this.httpVersionMinor = head.httpVersionMinor;
    this.statusCode = head.statusCode;
    this.statusMessage = head.statusMessage;
    this.headers = head.headers;
    this.rawHeaders = head.rawHeaders;
    this.url = options.url || '';
    this.method = options.method || 'GET';
    this.complete = false;
    this.aborted = false;
    this.body = null;
    this._chunks = [];
    this._bytes = 0;
    this._maxBodyBytes = options.maxBodyBytes == null
      ? DEFAULT_MAX_BODY
      : Number(options.maxBodyBytes);
    this.done = new Promise((resolve, reject) => {
      this._resolveDone = resolve;
      this._rejectDone = reject;
    });
    // Avoid an unhandled rejection when a streaming caller never awaits.
    this.done.catch(() => {});
  }

  get ok() {
    return this.statusCode >= 200 && this.statusCode < 300;
  }

  /** @param {string} name */
  getHeader(name) {
    const value = this.headers[String(name).toLowerCase()];
    return value == null ? undefined : value;
  }

  /** @param {Uint8Array} chunk */
  _push(chunk) {
    if (chunk.length === 0) return;
    this._bytes += chunk.length;
    if (this._bytes > this._maxBodyBytes) {
      this._fail(new HttpError(413, 'Response body is too large'));
      return;
    }
    this._chunks.push(Uint8Array.from(chunk));
    this.emit('data', chunk);
  }

  /** @param {Error} [error] */
  _finish(error) {
    if (this.complete || this.aborted) return;
    if (error) {
      this._fail(error);
      return;
    }
    this.complete = true;
    this.body = concatBytes(...this._chunks);
    this._chunks = [];
    this.emit('end');
    this.emit('close', false);
    this._resolveDone(this);
  }

  /** @param {Error} error */
  _fail(error) {
    if (this.complete || this.aborted) return;
    this.aborted = true;
    this.emit('error', error);
    this.emit('close', true);
    this._rejectDone(error);
  }

  /** @returns {Promise<Uint8Array>} */
  bytes() {
    return this.done.then(() => this.body);
  }

  /** @returns {Promise<ArrayBuffer>} */
  async arrayBuffer() {
    const body = await this.bytes();
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
  }

  /** @returns {Promise<string>} */
  text() {
    return this.done.then(() => utf8Decode(this.body));
  }

  /** @returns {Promise<any>} */
  json() {
    return this.text().then((text) => JSON.parse(text));
  }
}

/** @param {any} body @param {object} headers @returns {Uint8Array} */
function requestBody(body, headers) {
  if (body == null) return EMPTY;
  if (typeof body === 'string') return utf8Encode(body);
  if (isBytes(body)) return toBytes(body);
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
  if (typeof body === 'object' && !hasContentType) {
    headers['content-type'] = 'application/json; charset=utf-8';
  }
  return utf8Encode(JSON.stringify(body));
}

/** @param {object} state @param {function} emit @returns {boolean} complete */
function consumeChunks(state, emit) {
  let buffer = state.buffer;
  let offset = 0;
  while (true) {
    const lineEnd = findCrlf(buffer, offset);
    if (lineEnd < 0) break;
    const line = latin1Decode(buffer, offset, lineEnd);
    const semi = line.indexOf(';');
    const sizeText = (semi < 0 ? line : line.slice(0, semi)).trim();
    if (!/^[0-9A-Fa-f]+$/.test(sizeText)) {
      throw new HttpError(400, 'Invalid chunk size');
    }
    const size = parseInt(sizeText, 16);
    if (size === 0) {
      let trailer = lineEnd + 2;
      while (true) {
        const trailerEnd = findCrlf(buffer, trailer);
        if (trailerEnd < 0) {
          state.buffer = buffer.subarray(offset);
          return false;
        }
        const text = latin1Decode(buffer, trailer, trailerEnd);
        trailer = trailerEnd + 2;
        if (!text) {
          state.buffer = buffer.subarray(trailer);
          return true;
        }
        if (text.length > 16384) throw new HttpError(431, 'Trailer section is too large');
      }
    }
    const dataStart = lineEnd + 2;
    if (buffer.length < dataStart + size + 2) break;
    if (buffer[dataStart + size] !== 13 || buffer[dataStart + size + 1] !== 10) {
      throw new HttpError(400, 'Invalid chunk framing');
    }
    state.total += size;
    if (state.total > state.maxBody) throw new HttpError(413, 'Response body is too large');
    emit(buffer.subarray(dataStart, dataStart + size));
    offset = dataStart + size + 2;
  }
  state.buffer = buffer.subarray(offset);
  return false;
}

/**
 * Send one request over an already-connected socket.
 *
 * Resolves when the response head has been parsed. Await `response.done` (or
 * use `fetchHttp`) for the complete body.
 *
 * @param {{url?:string, socket?:object, connect?:function, method?:string,
 *   path?:string, headers?:object, body?:any, timeout?:number,
 *   maxBodyBytes?:number, httpVersion?:string, keepAlive?:boolean}} options
 * @returns {Promise<HttpClientResponse>}
 */
export async function requestHttp(options) {
  if (typeof options === 'string') options = { url: options };
  if (!options || typeof options !== 'object') throw new TypeError('requestHttp requires options');
  const url = options.url && /^https?:\/\//i.test(String(options.url))
    ? parseHttpUrl(options.url)
    : null;
  const method = String(options.method || 'GET').toUpperCase();
  const target = options.path || (url ? url.resource : String(options.url || '/'));
  const headers = { ...(options.headers || {}) };
  const lower = Object.create(null);
  for (const name of Object.keys(headers)) lower[name.toLowerCase()] = name;
  const setDefault = (name, value) => {
    if (!(name in lower)) headers[name] = value;
  };
  setDefault('host', options.host || (url ? url.host : 'localhost'));
  setDefault('accept', '*/*');
  setDefault('user-agent', 'msr-http/1.0');
  setDefault('connection', options.keepAlive ? 'keep-alive' : 'close');
  const body = requestBody(options.body, headers);
  if (body.length > 0) setDefault('content-length', String(body.length));

  let socket = options.socket;
  if (!socket) {
    if (typeof options.connect !== 'function') {
      throw new TypeError('requestHttp requires options.socket or options.connect');
    }
    socket = await options.connect({
      url: options.url,
      host: options.host || (url && url.host),
      hostname: url && url.hostname,
      port: url && url.port,
      secure: Boolean(url && url.secure),
      method,
      path: target,
    });
  }
  if (!socket || typeof socket.write !== 'function' || typeof socket.on !== 'function') {
    throw new TypeError('requestHttp socket must implement write(bytes) and EventEmitter');
  }

  const requestBytes = buildHttpRequest({
    method,
    path: target,
    httpVersion: options.httpVersion || '1.1',
    headers,
    body,
  });
  const maxBodyBytes = options.maxBodyBytes == null
    ? DEFAULT_MAX_BODY
    : Number(options.maxBodyBytes);

  return new Promise((resolve, reject) => {
    let buffer = EMPTY;
    let head = null;
    let response = null;
    let mode = 'none';
    let remaining = 0;
    let settled = false;
    let finished = false;
    let timer = null;
    const chunkState = { buffer: EMPTY, total: 0, maxBody: maxBodyBytes };

    const cleanup = () => {
      if (typeof socket.off === 'function') {
        socket.off('data', onData);
        socket.off('end', onEnd);
        socket.off('close', onClose);
        socket.off('error', onError);
      }
      if (timer != null && typeof clearTimeout === 'function') clearTimeout(timer);
    };
    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (typeof socket.destroy === 'function') socket.destroy();
      if (response) response._fail(error);
      if (!settled) {
        settled = true;
        reject(error);
      }
    };

    const startResponse = (parsed) => {
      head = parsed;
      response = new HttpClientResponse(parsed, {
        url: options.url,
        method,
        maxBodyBytes,
      });
      const status = parsed.statusCode;
      const noBody = method === 'HEAD' || status === 204 || status === 205 ||
        status === 304 || (status >= 100 && status < 200);
      if (noBody) {
        mode = 'none';
      } else if (headerText(parsed.headers, 'transfer-encoding').toLowerCase().includes('chunked')) {
        mode = 'chunked';
        chunkState.buffer = EMPTY;
      } else if (parsed.headers['content-length'] != null) {
        const length = Number(headerText(parsed.headers, 'content-length'));
        if (!Number.isInteger(length) || length < 0) {
          throw new HttpError(400, 'Invalid Content-Length');
        }
        mode = 'length';
        remaining = length;
      } else {
        mode = 'close';
        remaining = Infinity;
      }
      settled = true;
      resolve(response);
      if (mode === 'none') {
        response._finish();
        finished = true;
        cleanup();
      }
    };

    const consumeBody = () => {
      if (!response || finished) return;
      if (mode === 'length') {
        if (buffer.length > 0 && remaining > 0) {
          const take = MathMin(buffer.length, remaining);
          response._push(buffer.subarray(0, take));
          buffer = buffer.subarray(take);
          remaining -= take;
        }
        if (remaining === 0) {
          finished = true;
          cleanup();
          response._finish();
        }
        return;
      }
      if (mode === 'chunked') {
        chunkState.buffer = chunkState.buffer.length === 0
          ? buffer
          : concatBytes(chunkState.buffer, buffer);
        buffer = EMPTY;
        const done = consumeChunks(chunkState, (chunk) => response._push(chunk));
        chunkState.done = done;
        if (done) {
          finished = true;
          cleanup();
          response._finish();
        }
        return;
      }
      if (mode === 'close' && buffer.length > 0) {
        response._push(buffer);
        buffer = EMPTY;
      }
    };

    const onData = (chunk) => {
      if (finished) return;
      try {
        buffer = buffer.length === 0 ? toBytes(chunk) : concatBytes(buffer, toBytes(chunk));
        while (!head) {
          const end = findHeaderEnd(buffer);
          if (end < 0) {
            if (buffer.length > 65536) throw new HttpError(431, 'Response head is too large');
            return;
          }
          const bytes = buffer.subarray(0, end);
          buffer = buffer.subarray(end + 4);
          const parsed = parseHttpResponseHead(bytes);
          if (parsed.statusCode >= 100 && parsed.statusCode < 200 && parsed.statusCode !== 101) {
            continue;
          }
          startResponse(parsed);
          if (finished) return;
        }
        consumeBody();
      } catch (error) {
        fail(error);
      }
    };
    const onEnd = () => {
      if (finished) return;
      if (!head) {
        fail(new HttpError(0, 'Connection ended before response headers'));
        return;
      }
      if (mode === 'close') {
        consumeBody();
        finished = true;
        cleanup();
        response._finish();
        return;
      }
      if (mode === 'length' && remaining > 0) {
        fail(new HttpError(0, `Response ended with ${remaining} bytes missing`));
        return;
      }
      if (mode === 'chunked' && !chunkState.done) {
        consumeBody();
        if (!chunkState.done) {
          fail(new HttpError(0, 'Response ended in the middle of a chunked body'));
          return;
        }
      }
      response._finish();
      finished = true;
      cleanup();
    };
    const onClose = () => {
      if (finished) return;
      onEnd();
    };
    const onError = (error) => fail(error instanceof Error ? error : new Error(String(error)));

    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('close', onClose);
    socket.on('error', onError);
    if (typeof options.timeout === 'number' && options.timeout > 0 &&
        typeof setTimeout === 'function') {
      timer = setTimeout(() => {
        fail(new HttpError(0, `Request timed out after ${options.timeout}ms`));
      }, options.timeout);
    }
    try {
      socket.write(requestBytes);
    } catch (error) {
      fail(error);
    }
  });
}

/** @param {number} a @param {number} b @returns {number} */
function MathMin(a, b) {
  return a < b ? a : b;
}

/**
 * Send a request and wait for the whole response body.
 * @param {string|object} input URL or options accepted by `requestHttp`
 * @param {object} [options]
 * @returns {Promise<HttpClientResponse>}
 */
export async function fetchHttp(input, options = {}) {
  const merged = typeof input === 'string'
    ? { ...options, url: input }
    : { ...(input || {}), ...options };
  const response = await requestHttp(merged);
  await response.done;
  return response;
}

/**
 * A small client that remembers a `connect` factory, base URL and headers.
 */
export class HttpClient {
  /** @param {{connect?:function, baseUrl?:string, headers?:object,
   *   timeout?:number, maxBodyBytes?:number}} [options] */
  constructor(options = {}) {
    this.connect = typeof options.connect === 'function' ? options.connect : null;
    this.baseUrl = options.baseUrl ? String(options.baseUrl).replace(/\/+$/, '') : '';
    this.headers = { ...(options.headers || {}) };
    this.timeout = options.timeout;
    this.maxBodyBytes = options.maxBodyBytes;
  }

  /** @param {object} options @returns {Promise<HttpClientResponse>} */
  request(options = {}) {
    const merged = { ...options };
    merged.headers = { ...this.headers, ...(options.headers || {}) };
    if (merged.timeout == null) merged.timeout = this.timeout;
    if (merged.maxBodyBytes == null) merged.maxBodyBytes = this.maxBodyBytes;
    if (merged.connect == null && this.connect) merged.connect = this.connect;
    if (this.baseUrl && merged.url && !/^https?:\/\//i.test(String(merged.url))) {
      merged.url = `${this.baseUrl}${String(merged.url).startsWith('/') ? '' : '/'}${merged.url}`;
    }
    return requestHttp(merged);
  }

  /** @param {string} url @param {object} [options] @returns {Promise<HttpClientResponse>} */
  fetch(url, options = {}) {
    return this.request({ ...options, url });
  }

  /** @param {string} url @param {object} [options] */
  get(url, options = {}) {
    return this.request({ ...options, url, method: 'GET' });
  }

  /** @param {string} url @param {any} [body] @param {object} [options] */
  post(url, body, options = {}) {
    return this.request({ ...options, url, method: 'POST', body });
  }

  /** @param {string} url @param {any} [body] @param {object} [options] */
  put(url, body, options = {}) {
    return this.request({ ...options, url, method: 'PUT', body });
  }

  /** @param {string} url @param {any} [body] @param {object} [options] */
  patch(url, body, options = {}) {
    return this.request({ ...options, url, method: 'PATCH', body });
  }

  /** @param {string} url @param {object} [options] */
  delete(url, options = {}) {
    return this.request({ ...options, url, method: 'DELETE' });
  }

  /** @param {string} url @param {object} [options] */
  head(url, options = {}) {
    return this.request({ ...options, url, method: 'HEAD' });
  }

  /** No pooled connections are held, so this is a no-op. */
  close() {
    return this;
  }
}

/** @param {object} [options] @returns {HttpClient} */
export function createHttpClient(options) {
  return new HttpClient(options);
}
