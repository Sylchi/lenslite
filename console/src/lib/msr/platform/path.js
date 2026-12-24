/**
 * Path operations for the portable core.
 *
 * Browser builds cannot statically import `node:path`, so the compiler core
 * talks to this module instead. A pure POSIX implementation is the default.
 * Node entry points install `node:path` at startup via
 * {@link usePathImplementation}, which keeps native Windows path semantics
 * while keeping the core self-contained.
 *
 * `sep` is a live binding: importers that read it inside a function see the
 * value installed by the Node adapter.
 */

import { cwd } from './env.js';

const SLASH = 47;
const DOT = 46;

/** @param {unknown} value @param {string} name */
function validateString(value, name) {
  if (typeof value !== 'string') {
    throw new TypeError(`The "${name}" argument must be of type string. Received ${typeof value}`);
  }
}

/** Directory separator for the active implementation. */
export let sep = '/';

/** Path-list separator, the value Node exposes as `path.delimiter`. */
export const delimiter = ':';

/**
 * Read the active separator through a function so callers that must not copy a
 * live binding (the single-file browser bundle) still see the installed value.
 * @returns {string}
 */
export function separator() {
  return sep;
}

/** @type {any} */
let active = null;

/**
 * Install an OS-aware implementation (the Node adapter does this with
 * `node:path`). Passing `null` restores the pure POSIX implementation.
 * @param {any} impl
 */
export function usePathImplementation(impl) {
  active = impl || null;
  sep = active && typeof active.sep === 'string' ? active.sep : '/';
}

// ------------------------------------------------------------ pure POSIX core

/** @param {string} p */
function pureIsAbsolute(p) {
  return p.length > 0 && p.charCodeAt(0) === SLASH;
}

/** @param {string} p */
function pureNormalize(p) {
  if (p.length === 0) return '.';
  const absolute = p.charCodeAt(0) === SLASH;
  const trailing = p.charCodeAt(p.length - 1) === SLASH;
  /** @type {string[]} */
  const parts = [];
  for (const part of p.split('/')) {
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
  if (!out) out = absolute ? '/' : '.';
  // Node keeps the trailing slash when the result is the relative `.`:
  // `normalize('a/../')` is `./`, not `.`. An absolute `/` is already a
  // trailing separator and must not become `//`.
  if (trailing && out !== '/') out += '/';
  return out;
}

/** @param {...string} args */
function pureResolve(...args) {
  let resolved = '';
  let absolute = false;
  for (let i = args.length - 1; i >= -1 && !absolute; i--) {
    const part = i >= 0 ? args[i] : cwd();
    if (part.length === 0) continue;
    resolved = resolved ? `${part}/${resolved}` : part;
    absolute = part.charCodeAt(0) === SLASH;
  }
  return pureNormalize(absolute ? resolved : `/${resolved}`);
}

/** @param {...string} args */
function pureJoin(...args) {
  const joined = args.filter((arg) => arg.length > 0).join('/');
  return pureNormalize(joined || '.');
}

/** @param {string} p */
function pureDirname(p) {
  if (p.length === 0) return '.';
  const hasRoot = p.charCodeAt(0) === SLASH;
  let end = -1;
  let matchedSlash = true;
  for (let i = p.length - 1; i >= 1; i--) {
    if (p.charCodeAt(i) === SLASH) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? '/' : '.';
  return p.slice(0, end);
}

/** @param {string} p @param {string} [suffix] */
function pureBasename(p, suffix) {
  let start = 0;
  let end = -1;
  let matchedSlash = true;
  for (let i = p.length - 1; i >= 0; i--) {
    if (p.charCodeAt(i) === SLASH) {
      if (!matchedSlash) {
        start = i + 1;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return '';
  let name = p.slice(start, end);
  if (suffix && name.endsWith(suffix) && name.length > suffix.length) {
    name = name.slice(0, -suffix.length);
  }
  return name;
}

/** @param {string} p */
function pureExtname(p) {
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = p.length - 1; i >= 0; i--) {
    const code = p.charCodeAt(i);
    if (code === SLASH) {
      if (!matchedSlash) {
        startPart = i + 1;
        break;
      }
      continue;
    }
    if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
    if (code === DOT) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (startDot === -1 || end === -1 || preDotState === 0 ||
      (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
    return '';
  }
  return p.slice(startDot, end);
}

/** @param {string} from @param {string} to */
function pureRelative(from, to) {
  const a = pureResolve(from).split('/').filter(Boolean);
  const b = pureResolve(to).split('/').filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const parts = [];
  for (let j = i; j < a.length; j++) parts.push('..');
  parts.push(...b.slice(i));
  return parts.join('/');
}

// ---------------------------------------------------------- public dispatch

/** @param {string} p */
export function isAbsolute(p) {
  validateString(p, 'path');
  return active ? active.isAbsolute(p) : pureIsAbsolute(p);
}

/** @param {string} p */
export function normalize(p) {
  validateString(p, 'path');
  return active ? active.normalize(p) : pureNormalize(p);
}

/** @param {...string} args */
export function resolve(...args) {
  for (const arg of args) validateString(arg, 'path');
  return active ? active.resolve(...args) : pureResolve(...args);
}

/** @param {...string} args */
export function join(...args) {
  for (const arg of args) validateString(arg, 'path');
  return active ? active.join(...args) : pureJoin(...args);
}

/** @param {string} p */
export function dirname(p) {
  validateString(p, 'path');
  return active ? active.dirname(p) : pureDirname(p);
}

/** @param {string} p @param {string} [suffix] */
export function basename(p, suffix) {
  validateString(p, 'path');
  return active ? active.basename(p, suffix) : pureBasename(p, suffix);
}

/** @param {string} p */
export function extname(p) {
  validateString(p, 'path');
  return active ? active.extname(p) : pureExtname(p);
}

/** @param {string} from @param {string} to */
export function relative(from, to) {
  validateString(from, 'path');
  validateString(to, 'path');
  return active ? active.relative(from, to) : pureRelative(from, to);
}

/** The pure POSIX implementation, exposed for tests and embedders. */
export const posix = Object.freeze({
  sep: '/',
  isAbsolute: pureIsAbsolute,
  normalize: pureNormalize,
  resolve: pureResolve,
  join: pureJoin,
  dirname: pureDirname,
  basename: pureBasename,
  extname: pureExtname,
  relative: pureRelative,
});
