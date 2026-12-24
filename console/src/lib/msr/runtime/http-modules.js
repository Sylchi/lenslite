/**
 * Owned loader for the module graph served over our TCP/IP stack.
 *
 * It fetches one module at a time through an injected `fetch`, extracts every
 * literal import specifier with a strings/comments-aware scan, resolves each
 * specifier against the importing module's URL, and repeats until the graph is
 * closed. No external loader, ambient filesystem or compiled browser is used.
 */

import { utf8Decode } from '../stdlib/bytes.js';
import { resolveModuleUrl } from '../stdlib/module-url.js';

function isIdentStart(c) { return !!c && /[A-Za-z_$]/.test(c); }
function isIdent(c) { return !!c && /[A-Za-z0-9_$]/.test(c); }

/** @param {string} source */
export function collectModuleSpecifiers(source) {
  const out = new Set();
  const text = String(source);
  let i = 0;
  const n = text.length;

  const skipComments = () => {
    let changed = true;
    while (changed) {
      changed = false;
      while (i < n && /\s/.test(text[i])) i += 1;
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < n && text[i] !== '\n') i += 1;
        changed = true;
      } else if (text[i] === '/' && text[i + 1] === '*') {
        i += 2;
        while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
        i += 2;
        changed = true;
      }
    }
  };
  const readString = () => {
    const quote = text[i];
    i += 1;
    let value = '';
    while (i < n) {
      const c = text[i];
      i += 1;
      if (c === quote) break;
      if (c === '\\') {
        value += c;
        if (i < n) value += text[i];
        if (i < n) i += 1;
        continue;
      }
      value += c;
    }
    return value;
  };
  const skipString = () => {
    const quote = text[i];
    i += 1;
    while (i < n) {
      const c = text[i];
      i += 1;
      if (c === '\\') { if (i < n) i += 1; continue; }
      if (c === quote) break;
    }
  };
  const readWord = () => {
    const start = i;
    while (i < n && isIdent(text[i])) i += 1;
    return text.slice(start, i);
  };
  const scanToFrom = () => {
    skipComments();
    while (i < n) {
      if (text[i] === ';') return;
      if (isIdentStart(text[i])) {
        if (readWord() === 'from') {
          skipComments();
          if (text[i] === '"' || text[i] === "'") out.add(readString());
          return;
        }
        continue;
      }
      if (text[i] === '"' || text[i] === "'" || text[i] === '`') skipString();
      else i += 1;
      skipComments();
    }
  };

  while (i < n) {
    skipComments();
    if (i >= n) break;
    if (text[i] === '"' || text[i] === "'" || text[i] === '`') { skipString(); continue; }
    if (!isIdentStart(text[i])) { i += 1; continue; }
    const word = readWord();
    if (word === 'import') {
      skipComments();
      if (text[i] === '(') {
        i += 1;
        skipComments();
        if (text[i] === '"' || text[i] === "'") out.add(readString());
        continue;
      }
      if (text[i] === '.') continue;
      if (text[i] === '"' || text[i] === "'") { out.add(readString()); continue; }
      scanToFrom();
      continue;
    }
    if (word === 'export') scanToFrom();
  }
  return [...out];
}

/**
 * Fetch the full static/dynamic literal import graph rooted at `entryUrl`.
 *
 * @param {string} entryUrl
 * @param {{fetch: function, fetchOptions?: object, maxModules?: number}} options
 */
export async function loadModuleGraph(entryUrl, options = {}) {
  const fetch = options.fetch;
  if (typeof fetch !== 'function') throw new TypeError('loadModuleGraph requires an owned fetch');
  const maxModules = options.maxModules ?? 4096;
  /** @type {Map<string, any>} */
  const modules = new Map();
  const pending = [String(entryUrl)];

  while (pending.length) {
    const url = pending.shift();
    if (modules.has(url)) continue;
    if (modules.size >= maxModules) throw new Error(`module graph exceeded ${maxModules} modules`);
    let response;
    try {
      response = await fetch(url, options.fetchOptions || {});
    } catch (error) {
      const message = `fetch ${url}: ${error && error.message ? error.message : error}`;
      const wrapped = new Error(message);
      if (error && error.stack) wrapped.stack = `${message}\n${error.stack}`;
      throw wrapped;
    }
    const status = Number(response.status ?? response.statusCode ?? 0);
    if (status !== 0 && (status < 200 || status >= 300)) {
      throw new Error(`fetch ${url}: HTTP ${status}`);
    }
    const bytes = response.text ? null : await response.bytes();
    const text = response.text
      ? await response.text()
      : utf8Decode(bytes);
    const specifiers = collectModuleSpecifiers(text);
    modules.set(url, {
      url,
      response,
      text,
      specifiers,
      imports: specifiers.map((specifier) => resolveModuleUrl(specifier, url)),
    });
    for (const dependency of specifiers) pending.push(resolveModuleUrl(dependency, url));
  }

  return {
    modules,
    urls: [...modules.keys()],
    resolve(specifier, baseUrl) { return resolveModuleUrl(specifier, baseUrl || entryUrl); },
  };
}
