'use strict';
/* Browser-native custom container worker.
 *
 * Runs a deployment's server.js directly in a normal Web Worker using small
 * browser shims for the Node APIs that containers commonly use (http, fs, path,
 * process, console). No Node runtime or WASM JS runtime is involved: the
 * browser's own JavaScript engine, timers, URL, TextEncoder and fetch do the
 * work. HTTP requests are posted in by the page runtime and answered back over
 * the same worker channel. */
let env = {};
let port = 0;
let handlers = [];
let files = Object.create(null);
let nextServerId = 1;
let outText = '';

function post(msg) {
  try { self.postMessage(msg); } catch (e) { /* closed */ }
}

function clock() {
  return new Date().toISOString().slice(11, 19);
}

function emitLog(level, args) {
  const text = args.map((x) => {
    if (typeof x === 'string') return x;
    try { return typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x); } catch (e) { return String(x); }
  }).join(' ');
  post({ type: 'log', line: clock() + '  ' + text });
}

function decode64(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encode64(u8) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
  }
  return btoa(bin);
}

function textBytes(value) {
  if (value == null) return new Uint8Array();
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new TextEncoder().encode(String(value));
}

function normPath(p) {
  const parts = [];
  for (const seg of String(p == null ? '/' : p).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

/* Tiny Node Buffer-compatible shim (Uint8Array subclass). */
class BufferShim extends Uint8Array {
  static from(value, encoding) {
    if (typeof value === 'string') {
      if (encoding === 'base64') return new BufferShim(decode64(value));
      if (encoding === 'hex') {
        const out = new Uint8Array(Math.floor(value.length / 2));
        for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
        return new BufferShim(out);
      }
      return new BufferShim(new TextEncoder().encode(value));
    }
    if (value instanceof Uint8Array) return new BufferShim(value);
    if (value instanceof ArrayBuffer) return new BufferShim(new Uint8Array(value));
    if (ArrayBuffer.isView(value)) return new BufferShim(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    if (Array.isArray(value)) return new BufferShim(value);
    return new BufferShim();
  }
  static alloc(size, fill) {
    const out = new BufferShim(Number(size) || 0);
    if (fill != null) out.fill(typeof fill === 'string' ? fill.charCodeAt(0) : Number(fill) || 0);
    return out;
  }
  static allocUnsafe(size) { return new BufferShim(Number(size) || 0); }
  static concat(list, totalLength) {
    const arrs = (list || []).map((x) => (typeof x === 'string' ? BufferShim.from(x) : BufferShim.from(x)));
    const total = totalLength != null ? Number(totalLength) : arrs.reduce((n, a) => n + a.length, 0);
    const out = new BufferShim(total);
    let off = 0;
    for (const a of arrs) {
      if (off >= total) break;
      const slice = a.subarray(0, Math.max(0, total - off));
      out.set(slice, off);
      off += slice.length;
    }
    return out;
  }
  static isBuffer(x) { return x instanceof BufferShim || x instanceof Uint8Array; }
  static byteLength(value, encoding) {
    if (typeof value === 'string') return BufferShim.from(value, encoding).length;
    return value && value.byteLength != null ? value.byteLength : 0;
  }
  toString(encoding) {
    if (encoding === 'base64') return encode64(this);
    if (encoding === 'hex') {
      let s = '';
      for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, '0');
      return s;
    }
    if (encoding === 'binary' || encoding === 'latin1') {
      let s = '';
      for (let i = 0; i < this.length; i++) s += String.fromCharCode(this[i]);
      return s;
    }
    return new TextDecoder().decode(this);
  }
  write(text, offset, length, encoding) {
    const bytes = BufferShim.from(String(text), typeof length === 'string' ? length : encoding);
    const off = Number(offset) || 0;
    const len = typeof length === 'number' ? length : bytes.length;
    this.set(bytes.subarray(0, Math.min(len, this.length - off)), off);
    return Math.min(len, this.length - off);
  }
}
const Buffer = BufferShim;

function dirname(p) {
  const parts = String(p || '/').split('/').filter(Boolean);
  parts.pop();
  return '/' + parts.join('/');
}

function emitFs(op, path, value) {
  post({ type: 'fs', op, path: normPath(path), value });
}

const fsShim = {
  readFileSync(p, enc) {
    const abs = normPath(p);
    if (!(abs in files)) {
      const e = new Error("ENOENT: no such file or directory, open '" + p + "'");
      e.code = 'ENOENT';
      throw e;
    }
    const data = files[abs];
    if (enc) return data;
    return new TextEncoder().encode(data);
  },
  writeFileSync(p, data) {
    const abs = normPath(p);
    const text = typeof data === 'string' ? data : new TextDecoder().decode(textBytes(data));
    files[abs] = text;
    emitFs('write', abs, text);
  },
  appendFileSync(p, data) {
    const abs = normPath(p);
    const add = typeof data === 'string' ? data : new TextDecoder().decode(textBytes(data));
    files[abs] = (files[abs] || '') + add;
    emitFs('write', abs, files[abs]);
  },
  existsSync(p) {
    const abs = normPath(p);
    if (abs in files) return true;
    const prefix = abs === '/' ? '/' : abs + '/';
    return Object.keys(files).some((k) => k.startsWith(prefix));
  },
  readdirSync(p) {
    const abs = normPath(p);
    const prefix = abs === '/' ? '/' : abs + '/';
    const out = new Set();
    for (const k of Object.keys(files)) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (!rest) continue;
      const i = rest.indexOf('/');
      out.add(i < 0 ? rest : rest.slice(0, i));
    }
    return Array.from(out);
  },
  statSync(p) {
    const abs = normPath(p);
    const isFile = abs in files;
    const prefix = abs === '/' ? '/' : abs + '/';
    const isDir = !isFile && Object.keys(files).some((k) => k.startsWith(prefix));
    if (!isFile && !isDir) {
      const e = new Error("ENOENT: no such file or directory, stat '" + p + "'");
      e.code = 'ENOENT';
      throw e;
    }
    return { isDirectory: () => isDir, isFile: () => isFile, size: isFile ? files[abs].length : 0 };
  },
  mkdirSync(p) { /* directories are implicit in the flat map */ },
  unlinkSync(p) {
    const abs = normPath(p);
    delete files[abs];
    emitFs('delete', abs);
  },
  rmSync(p, opts) {
    const abs = normPath(p);
    const prefix = abs === '/' ? '/' : abs + '/';
    for (const k of Object.keys(files)) {
      if (k === abs || (opts && opts.recursive && k.startsWith(prefix))) {
        delete files[k];
        emitFs('delete', k);
      }
    }
  },
};

const pathShim = {
  sep: '/',
  posix: null,
  join(...xs) { return normPath(xs.filter((x) => x != null && x !== '').join('/')); },
  resolve(...xs) {
    let out = processShim.cwd();
    for (const x of xs) {
      if (x == null || x === '') continue;
      out = String(x).startsWith('/') ? String(x) : out + '/' + x;
    }
    return normPath(out);
  },
  normalize(p) { return normPath(p); },
  basename(p, ext) {
    let b = String(p || '').split('/').filter(Boolean).pop() || '';
    if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length);
    return b;
  },
  dirname(p) { return dirname(p); },
  extname(p) {
    const b = String(p || '').split('/').pop() || '';
    const i = b.lastIndexOf('.');
    return i > 0 ? b.slice(i) : '';
  },
  relative(_from, to) { return String(to || ''); },
};
pathShim.posix = pathShim;

const osShim = {
  platform: () => 'linux',
  arch: () => 'amd64',
  type: () => 'Linux',
  release: () => '6.8.0-lenslite',
  hostname: () => 'lenslite',
  cpus: () => [{ model: 'browser worker vCPU', speed: 2400 }],
  totalmem: () => 8 * 1073741824,
  freemem: () => 4 * 1073741824,
  homedir: () => '/work',
  tmpdir: () => '/work',
  EOL: '\n',
  uptime: () => Math.floor(performance.now() / 1000),
};

const processShim = {
  env: {},
  argv: ['node', '/work/server.js'],
  argv0: 'node',
  version: 'v22.0-browser-worker',
  versions: { node: '22.0-browser-worker', v8: 'browser' },
  platform: 'linux',
  arch: 'amd64',
  pid: 1,
  cwd: () => '/work',
  exitCode: 0,
  hrtime: { bigint: () => BigInt(Math.round(performance.now() * 1e6)) },
  cpuUsage: () => ({ user: 0, system: 0 }),
  memoryUsage: () => ({ rss: 64 * 1048576, heapUsed: 24 * 1048576 }),
  uptime: () => Math.round(performance.now() / 1000),
  exit(code) { post({ type: 'exit', code: Number(code) || 0 }); },
  nextTick(fn, ...args) { queueMicrotask(() => fn(...args)); },
  on() {},
};

function makeRequestShim(req, onData, onEnd) {
  let sent = false;
  const deliver = () => {
    if (sent) return;
    sent = true;
    const bytes = req.body || new Uint8Array();
    if (bytes.length) onData(bytes);
    onEnd();
  };
  queueMicrotask(deliver);
  return {
    method: req.method || 'GET',
    url: req.path || '/',
    headers: req.headers || {},
    on(ev, fn) {
      if (ev === 'data') onData = fn;
      else if (ev === 'end') onEnd = fn;
      return this;
    },
  };
}

function makeResponseShim(done) {
  const chunks = [];
  let headers = {};
  let status = 200;
  return {
    statusCode: 200,
    headersSent: false,
    writeHead(code, hdrs) {
      status = Number(code) || 200;
      this.statusCode = status;
      if (hdrs && typeof hdrs === 'object') headers = Object.assign({}, headers, hdrs);
      this.headersSent = true;
      return this;
    },
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    write(chunk) {
      if (chunk != null) chunks.push(textBytes(chunk));
      return true;
    },
    end(chunk) {
      if (chunk != null) chunks.push(textBytes(chunk));
      let total = 0;
      for (const c of chunks) total += c.length;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.length; }
      done(status, headers, out);
    },
  };
}

function createServer(handler) {
  const id = nextServerId++;
  const entry = { id, handler, listening: false, closed: false };
  handlers.push(entry);
  return {
    listen(p, hostOrCb, maybeCb) {
      const cb = typeof hostOrCb === 'function' ? hostOrCb : maybeCb;
      entry.listening = true;
      port = Number(p) || port || 0;
      post({ type: 'listening', port });
      if (typeof cb === 'function') queueMicrotask(() => cb());
      return this;
    },
    close(cb) { entry.closed = true; if (cb) queueMicrotask(cb); return this; },
    address() { return { port, address: '127.0.0.1' }; },
  };
}

function findHandler() {
  return handlers.find((h) => h.listening && !h.closed) || handlers[0] || null;
}

function httpRequest(target, options, callback, bodyParts) {
  const opts = typeof options === 'function' ? {} : (options || {});
  const callbackFn = typeof options === 'function' ? options : callback;
  let url = target;
  if (typeof target === 'object' && target !== null) {
    const host = target.hostname || target.host || '127.0.0.1';
    const port = target.port ? ':' + target.port : '';
    url = (target.protocol || 'http:') + '//' + host + port + (target.path || '/');
  }
  url = String(url || '');
  const id = 'h' + (++nextServerId);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const body = bodyParts.length ? BufferShim.concat(bodyParts) : null;
    pendingHttpGet.set(id, (res) => {
      if (typeof callbackFn === 'function') callbackFn(res);
    });
    post({
      type: 'http-get', id, url,
      options: { method: opts.method || (target && target.method) || 'GET', headers: opts.headers || (target && target.headers) || {} },
      body: body ? encode64(body) : '',
    });
  };
  const req = {
    method: opts.method || (target && target.method) || 'GET',
    headers: opts.headers || (target && target.headers) || {},
    on(event, fn) {
      if (event === 'error') this._onError = fn;
      return this;
    },
    write(chunk) { if (chunk != null) bodyParts.push(textBytes(chunk)); return true; },
    end(chunk) { if (chunk != null) bodyParts.push(textBytes(chunk)); finish(); },
    destroy() {},
  };
  return req;
}
const httpShim = {
  createServer: createServer,
  request(target, options, cb) {
    return httpRequest(target, options, cb, []);
  },
  get(target, options, cb) {
    const req = httpRequest(target, options, cb, []);
    req.end();
    return req;
  },
};
const pendingHttpGet = new Map();

class FetchHeaders {
  constructor(init) {
    this._map = new Map();
    if (!init) return;
    if (typeof init.forEach === 'function') {
      init.forEach((v, k) => this.append(k, v));
      return;
    }
    if (Array.isArray(init)) {
      for (const pair of init) if (pair && pair.length >= 2) this.append(pair[0], pair[1]);
      return;
    }
    if (typeof init === 'object') {
      for (const k of Object.keys(init)) {
        const v = init[k];
        if (v != null) this.append(k, Array.isArray(v) ? v.join(', ') : String(v));
      }
    }
  }
  append(name, value) {
    const k = String(name).toLowerCase();
    const v = String(value);
    this._map.set(k, this._map.has(k) ? this._map.get(k) + ', ' + v : v);
  }
  set(name, value) { this._map.set(String(name).toLowerCase(), String(value)); }
  get(name) {
    const v = this._map.get(String(name).toLowerCase());
    return v === undefined ? null : v;
  }
  has(name) { return this._map.has(String(name).toLowerCase()); }
  delete(name) { this._map.delete(String(name).toLowerCase()); }
  forEach(cb, thisArg) { for (const [k, v] of this._map) cb.call(thisArg, v, k, this); }
  entries() { return this._map.entries(); }
  keys() { return this._map.keys(); }
  values() { return this._map.values(); }
  [Symbol.iterator]() { return this._map.entries(); }
}

class FetchResponse {
  constructor(status, headers, bytes) {
    this.status = Number(status) || 0;
    this.statusText = '';
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = headers instanceof FetchHeaders ? headers : new FetchHeaders(headers || {});
    this._bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array();
    this.bodyUsed = false;
  }
  async arrayBuffer() {
    this.bodyUsed = true;
    return this._bytes.slice().buffer;
  }
  async text() {
    this.bodyUsed = true;
    return new TextDecoder().decode(this._bytes);
  }
  async json() {
    return JSON.parse(await this.text());
  }
  async blob() {
    this.bodyUsed = true;
    return new Blob([this._bytes], { type: this.headers.get('content-type') || '' });
  }
}

function isInternalFetchUrl(raw) {
  const text = String(raw || '');
  if (!text) return true;
  if (text.startsWith('/')) return true;
  let u;
  try {
    u = new URL(text, 'http://mesh.lenslite.local/');
  } catch (e) {
    return true;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.pathname.startsWith('/__')) return true;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'mesh' || host === 'mesh.lenslite.local' || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (!host.includes('.')) return true;
  return host.endsWith('.mesh.lenslite.local') || host.endsWith('.cluster.local') || host.endsWith('.svc') ||
    host.endsWith('.svc.mesh') || host.endsWith('.pod.mesh');
}

let nextFetchId = 0;
const pendingFetches = new Map();

async function fetchShim(input, init) {
  const opts = init || {};
  const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (!isInternalFetchUrl(raw)) return fetch(input, init);
  const method = String(opts.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
  const headers = {};
  const addHeaders = (h) => {
    if (!h) return;
    if (typeof h.forEach === 'function') {
      h.forEach((v, k) => { headers[k] = String(v); });
      return;
    }
    if (Array.isArray(h)) {
      for (const pair of h) if (pair && pair.length >= 2) headers[pair[0]] = String(pair[1]);
      return;
    }
    if (typeof h === 'object')
      for (const k of Object.keys(h)) if (h[k] != null) headers[k] = String(h[k]);
  };
  if (input && typeof input === 'object' && input.headers) addHeaders(input.headers);
  addHeaders(opts.headers);
  let body = new Uint8Array();
  try {
    if (opts.body != null) body = textBytes(opts.body);
    else if (input && typeof input === 'object' && input.body != null && typeof input.arrayBuffer === 'function' && method !== 'GET' && method !== 'HEAD')
      body = new Uint8Array(await input.arrayBuffer());
  } catch (e) { /* empty body */ }
  const id = 'f' + (++nextFetchId);
  return await new Promise((resolve, reject) => {
    pendingFetches.set(id, { resolve, reject });
    post({
      type: 'http-get', id, url: raw,
      options: { method, headers },
      body: body.length ? encode64(body) : '',
    });
  });
}

const makeRequire = (fromDir) => {
  const req = (spec) => {
    if (spec === 'fs' || spec === 'node:fs') return fsShim;
    if (spec === 'path' || spec === 'node:path') return pathShim;
    if (spec === 'os' || spec === 'node:os') return osShim;
    if (spec === 'http' || spec === 'node:http' || spec === 'https' || spec === 'node:https') return httpShim;
    if (spec === 'process' || spec === 'node:process') return processShim;
    if (spec === 'buffer' || spec === 'node:buffer') return { Buffer };
    let file = String(spec);
    if (!file.startsWith('/')) {
      const base = normPath(fromDir + '/' + file);
      file = [base, base + '.js', base + '.json'].find((p) => p in files) || base;
    }
    if (!(file in files)) throw new Error("Cannot find module '" + spec + "' in browser worker");
    const src = files[file];
    if (file.endsWith('.json')) return JSON.parse(src);
    const mod = { exports: {} };
    runSource(src, file, mod, mod.exports);
    return mod.exports;
  };
  req.resolve = (spec) => String(spec);
  return req;
};

function runSource(src, filename, mod, exports) {
  const dir = dirname(filename);
  const req = makeRequire(dir);
  const cons = { log: (...a) => emitLog('log', a), info: (...a) => emitLog('info', a), warn: (...a) => emitLog('warn', a), error: (...a) => emitLog('error', a), debug: (...a) => emitLog('debug', a), dir: (x) => emitLog('log', [x]) };
  const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
  const fn = new AsyncFunction('console', 'require', 'module', 'exports', 'process', '__filename', '__dirname', 'Buffer', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'fetch', 'structuredClone', src);
  return fn(cons, req, mod, exports, processShim, filename, dir, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, TextEncoder, TextDecoder, fetchShim, structuredClone);
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'init') {
    env = Object.assign({}, msg.env || {});
    processShim.env = env;
    port = Number(env.PORT || 0);
    files = Object.assign(Object.create(null), msg.files || {});
    try {
      const mod = { exports: {} };
      await runSource(String(msg.code || ''), '/work/server.js', mod, mod.exports);
    } catch (e) {
      emitLog('error', [e && e.stack ? e.stack : String(e)]);
      post({ type: 'exit', code: 1 });
    }
    return;
  }
  if (msg.type === 'request') {
    const entry = findHandler();
    if (!entry) {
      post({ type: 'response', id: msg.id, status: 503, headers: { 'content-type': 'application/json' }, body: encode64(textBytes(JSON.stringify({ error: 'server is not listening' }))) });
      return;
    }
    let finished = false;
    const done = (status, headers, bytes) => {
      if (finished) return;
      finished = true;
      post({ type: 'response', id: msg.id, status, headers, body: encode64(bytes) });
    };
    let onData = () => {};
    let onEnd = () => {};
    const req = makeRequestShim({ method: msg.method, path: msg.path, headers: msg.headers, body: decode64(msg.body) }, (c) => onData(c), () => onEnd());
    // Wire the temporary callbacks after makeRequestShim returns; Data/end are
    // delivered on a microtask, so reassigning before that is safe.
    const reqObj = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      on(event, fn) {
        if (event === 'data') onData = fn;
        else if (event === 'end') onEnd = fn;
        return this;
      },
      onData(fn) { onData = fn; },
    };
    // Deliver body after the handler has attached listeners.
    const res = makeResponseShim(done);
    try {
      entry.handler(reqObj, res);
      const bytes = decode64(msg.body);
      queueMicrotask(() => {
        if (bytes.length) onData(bytes);
        onEnd();
      });
    } catch (e) {
      emitLog('error', [e && e.stack ? e.stack : String(e)]);
      done(500, { 'content-type': 'application/json' }, textBytes(JSON.stringify({ error: String(e && e.message ? e.message : e) })));
    }
    return;
  }
  if (msg.type === 'http-get-response') {
    const pendingFetch = pendingFetches.get(msg.id);
    if (pendingFetch) {
      pendingFetches.delete(msg.id);
      pendingFetch.resolve(new FetchResponse(msg.status || 502, msg.headers || {}, decode64(msg.body || '')));
      return;
    }
    const cb = pendingHttpGet.get(msg.id);
    pendingHttpGet.delete(msg.id);
    if (!cb) return;
    const body = decode64(msg.body);
    const res = {
      statusCode: msg.status || 502,
      statusMessage: '',
      headers: msg.headers || {},
      on(ev, fn) {
        if (ev === 'data' && body.length) queueMicrotask(() => fn(body));
        if (ev === 'end') queueMicrotask(fn);
        return this;
      },
    };
    cb(res);
    return;
  }
  if (msg.type === 'terminate') {
    for (const [, pending] of pendingFetches) {
      try { pending.reject(new Error('worker terminated')); } catch (e) { /* ignore */ }
    }
    pendingFetches.clear();
    self.close();
  }
};
