/**
 * Minimal WHATWG-shaped `URL` for runtimes that do not provide one.
 *
 * The compiler needs URLs for two things: resolving `import.meta.url` against
 * a relative module path, and carrying a remote source URL. This implements
 * the fields those uses read (`protocol`, `host`, `hostname`, `port`,
 * `pathname`, `search`, `hash`, `href`, `origin`) plus a small
 * `URLSearchParams`. It is not a complete browser parser.
 */

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*:)/;

/** @param {string} path @returns {string} */
function normalizePath(path) {
  const trailing = path.endsWith('/');
  const absolute = path.startsWith('/');
  /** @type {string[]} */
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  let out = parts.join('/');
  if (absolute) out = `/${out}`;
  if (out && trailing) out += '/';
  if (!out) out = absolute ? '/' : '';
  return out;
}

/** @param {string} text @returns {string} */
function encodeHash(text) {
  return text.replace(/[^\x21-\x7e]/g, (ch) => encodeURIComponent(ch));
}

export class URLSearchParams {
  /** @param {string|Record<string,string>|URLSearchParams} [init] */
  constructor(init = '') {
    /** @type {Array<[string,string]>} */
    this._entries = [];
    if (typeof init === 'string') {
      const text = init.replace(/^\?/, '');
      if (!text) return;
      for (const pair of text.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const key = eq < 0 ? pair : pair.slice(0, eq);
        const value = eq < 0 ? '' : pair.slice(eq + 1);
        this._entries.push([decodeURIComponent(key.replace(/\+/g, ' ')),
          decodeURIComponent(value.replace(/\+/g, ' '))]);
      }
    } else if (init instanceof URLSearchParams) {
      this._entries = [...init._entries];
    } else if (init) {
      for (const [key, value] of Object.entries(init)) this._entries.push([String(key), String(value)]);
    }
  }

  /** @param {string} name @returns {string|null} */
  get(name) {
    const found = this._entries.find(([key]) => key === name);
    return found ? found[1] : null;
  }

  /** @param {string} name @returns {string[]} */
  getAll(name) {
    return this._entries.filter(([key]) => key === name).map(([, value]) => value);
  }

  /** @param {string} name @param {string} value */
  set(name, value) {
    let replaced = false;
    this._entries = this._entries.filter(([key]) => {
      if (key !== name) return true;
      if (!replaced) {
        replaced = true;
        return true;
      }
      return false;
    });
    if (replaced) {
      const found = this._entries.find(([key]) => key === name);
      if (found) found[1] = String(value);
    } else {
      this._entries.push([String(name), String(value)]);
    }
  }

  /** @param {string} name @param {string} value */
  append(name, value) {
    this._entries.push([String(name), String(value)]);
  }

  /** @param {string} name */
  delete(name) {
    this._entries = this._entries.filter(([key]) => key !== name);
  }

  /** @returns {string} */
  toString() {
    return this._entries.map(([key, value]) =>
      `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  }

  [Symbol.iterator]() {
    return this._entries[Symbol.iterator]();
  }
}

export class URL {
  /**
   * @param {string|URL} input
   * @param {string|URL} [base]
   */
  constructor(input, base) {
    let text = typeof input === 'string' ? input : String(input.href || input);
    if (!SCHEME.test(text)) {
      if (base == null) throw new TypeError(`Invalid URL: ${text}`);
      const b = base instanceof URL ? base : new URL(String(base));
      if (text.startsWith('//')) {
        text = `${b.protocol}${text}`;
      } else if (text.startsWith('/')) {
        text = `${b.protocol}//${b.host}${normalizePath(text)}`;
      } else if (text.startsWith('?')) {
        text = `${b.protocol}//${b.host}${b.pathname}${text}`;
      } else if (text.startsWith('#')) {
        text = `${b.protocol}//${b.host}${b.pathname}${b.search}${text}`;
      } else {
        const dir = b.pathname.replace(/[^/]*$/, '');
        text = `${b.protocol}//${b.host}${normalizePath(dir + text)}`;
      }
    }

    const match = /^([A-Za-z][A-Za-z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(text);
    if (!match) throw new TypeError(`Invalid URL: ${text}`);
    this.protocol = match[1].toLowerCase();
    const authority = match[2] || '';
    this.pathname = normalizePath(match[3] || (authority ? '/' : '')) || (authority ? '/' : '');
    this.search = match[4] || '';
    this.hash = match[5] || '';

    let username = '';
    let password = '';
    let hostPart = authority;
    const at = authority.lastIndexOf('@');
    if (at >= 0) {
      const credentials = authority.slice(0, at);
      hostPart = authority.slice(at + 1);
      const colon = credentials.indexOf(':');
      username = colon < 0 ? credentials : credentials.slice(0, colon);
      password = colon < 0 ? '' : credentials.slice(colon + 1);
    }
    this.username = username;
    this.password = password;

    let hostname = hostPart;
    let port = '';
    if (hostPart.startsWith('[')) {
      const end = hostPart.indexOf(']');
      if (end >= 0) {
        hostname = hostPart.slice(0, end + 1);
        if (hostPart[end + 1] === ':') port = hostPart.slice(end + 2);
      }
    } else {
      const colon = hostPart.lastIndexOf(':');
      if (colon >= 0) {
        hostname = hostPart.slice(0, colon);
        port = hostPart.slice(colon + 1);
      }
    }
    this.hostname = hostname;
    this.port = port;
    this.host = port ? `${hostname}:${port}` : hostname;
    this.origin = authority ? `${this.protocol}//${this.host}` : 'null';
    this.searchParams = new URLSearchParams(this.search);
    this.href = this.toString();
  }

  /** @returns {string} */
  toString() {
    const credentials = this.username || this.password
      ? `${this.username}${this.password ? `:${this.password}` : ''}@`
      : '';
    const authority = this.host || this.protocol === 'file:' ? `//${credentials}${this.host}` : '//';
    return `${this.protocol}${authority}${encodeHash(this.pathname)}${this.search}${this.hash}`;
  }

  /** @returns {string} */
  toJSON() {
    return this.toString();
  }

  /**
   * @param {string|URL} input
   * @param {string|URL} [base]
   * @returns {boolean}
   */
  static canParse(input, base) {
    try {
      new URL(input, base);
      return true;
    } catch {
      return false;
    }
  }
}
