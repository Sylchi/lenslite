// url.js — NATIVE URL, PURE JS, NO node:url, NO WHATWG DEP
// Runs anywhere: browser, ELF-emulator, node-less. RFC3986-ish.

export class URL {
  constructor(input, base) {
    if (base) input = resolveBase(input, base);
    this._parse(String(input));
  }
  _parse(s) {
    // protocol://host/path?query#hash  OR  /path?query#hash  OR  path
    this.href = s;
    this.protocol = '';
    this.username = '';
    this.password = '';
    this.host = '';
    this.hostname = '';
    this.port = '';
    this.pathname = '';
    this.search = '';
    this.hash = '';
    this.origin = 'null';

    let rest = s;
    // hash
    const hi = rest.indexOf('#');
    if (hi !== -1) { this.hash = rest.slice(hi); rest = rest.slice(0, hi); }
    // search
    const qi = rest.indexOf('?');
    if (qi !== -1) { this.search = rest.slice(qi); rest = rest.slice(0, qi); }
    // protocol
    const pm = rest.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (pm) {
      this.protocol = pm[1].toLowerCase() + ':';
      rest = rest.slice(pm[0].length);
    }
    // //host
    if (rest.startsWith('//')) {
      rest = rest.slice(2);
      const slash = rest.search(/[\/]/);
      let authority = slash === -1 ? rest : rest.slice(0, slash);
      rest = slash === -1 ? '' : rest.slice(slash);
      // userinfo@
      const at = authority.lastIndexOf('@');
      if (at !== -1) {
        const ui = authority.slice(0, at);
        authority = authority.slice(at + 1);
        const colon = ui.indexOf(':');
        if (colon !== -1) { this.username = decode(ui.slice(0, colon)); this.password = decode(ui.slice(colon + 1)); }
        else this.username = decode(ui);
      }
      // host:port
      // ipv6 [::1]
      if (authority.startsWith('[')) {
        const ce = authority.indexOf(']');
        this.hostname = authority.slice(0, ce + 1);
        const remain = authority.slice(ce + 1);
        if (remain.startsWith(':')) this.port = remain.slice(1);
        this.host = this.hostname + (this.port ? ':' + this.port : '');
      } else {
        const cp = authority.lastIndexOf(':');
        // only port if after colon is digits
        if (cp !== -1 && /^\d+$/.test(authority.slice(cp + 1))) {
          this.hostname = authority.slice(0, cp);
          this.port = authority.slice(cp + 1);
          this.host = authority;
        } else {
          this.hostname = authority;
          this.host = authority;
        }
      }
      if (this.protocol && this.hostname) this.origin = `${this.protocol}//${this.host}`;
    }
    this.pathname = rest || (this.host ? '/' : '');
    if (this.pathname && !this.pathname.startsWith('/') && this.host) this.pathname = '/' + this.pathname;
    // normalize . and ..
    this.pathname = normalizePath(this.pathname);
    this.href = this.toString();
    this.searchParams = new URLSearchParams(this.search.startsWith('?') ? this.search.slice(1) : this.search);
  }
  toString() {
    let s = '';
    if (this.protocol) s += this.protocol;
    if (this.host) s += '//' + (this.username ? encode(this.username) + (this.password ? ':' + encode(this.password) : '') + '@' : '') + this.host;
    s += this.pathname || '/';
    s += this.search || '';
    s += this.hash || '';
    return s;
  }
  get hostWithPort() { return this.host; }
}

export class URLSearchParams {
  constructor(qs = '') {
    this._m = new Map();
    if (!qs) return;
    for (const part of qs.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const k = decode(eq === -1 ? part : part.slice(0, eq));
      const v = decode(eq === -1 ? '' : part.slice(eq + 1));
      if (!this._m.has(k)) this._m.set(k, []);
      this._m.get(k).push(v);
    }
  }
  get(k) { const a = this._m.get(k); return a ? a[0] : null; }
  getAll(k) { return this._m.get(k) || []; }
  has(k) { return this._m.has(k); }
  set(k, v) { this._m.set(k, [String(v)]); }
  append(k, v) { if (!this._m.has(k)) this._m.set(k, []); this._m.get(k).push(String(v)); }
  delete(k) { this._m.delete(k); }
  toString() {
    const out = [];
    for (const [k, vals] of this._m) for (const v of vals) out.push(encode(k) + '=' + encode(v));
    return out.join('&');
  }
  *entries() { for (const [k, vals] of this._m) for (const v of vals) yield [k, v]; }
  *keys() { for (const k of this._m.keys()) yield k; }
  *values() { for (const vals of this._m.values()) for (const v of vals) yield v; }
  [Symbol.iterator]() { return this.entries(); }
}

function decode(s) { try { return decodeURIComponent(s.replace(/\+/g,' ')); } catch { return s; } }
function encode(s) { return encodeURIComponent(s); }

function normalizePath(p) {
  if (!p) return '/';
  const isAbs = p.startsWith('/');
  const parts = p.split('/');
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (out.length) out.pop(); continue; }
    out.push(seg);
  }
  let r = (isAbs ? '/' : '') + out.join('/');
  if (p.endsWith('/') && r !== '/' ) r += '/';
  return r || '/';
}

function resolveBase(input, base) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return input;
  if (input.startsWith('//')) {
    const b = new URL(base);
    return b.protocol + input;
  }
  if (input.startsWith('/')) {
    const b = new URL(base);
    return b.protocol + '//' + b.host + input;
  }
  if (input.startsWith('#') || input.startsWith('?')) return base + input;
  // relative path
  const b = new URL(base);
  const dir = b.pathname.endsWith('/') ? b.pathname : b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
  return b.protocol + '//' + b.host + dir + input;
}

export function parseURL(s, base) { return new URL(s, base); }
