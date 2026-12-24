/**
 * Owned CommonJS-style module registry.
 *
 * The owned runtime does not get `require()` from an external loader: there is
 * no ambient filesystem or compiled module authority. This module supplies the
 * same *calling convention* from an explicit registry:
 *
 *   - modules are already-loaded ESM values registered by canonical specifier
 *     (`registerModule`) or produced on first use (`registerFactory`);
 *   - relative and absolute requests are resolved against an explicit base
 *     (`createRequire(import.meta.url)`), never against an ambient cwd;
 *   - nothing here reads the filesystem, installs a global at import time, or
 *     names a native module.
 *
 * A runtime that *does* have a CommonJS loader can bridge it in with
 * {@link setFallback}. The fallback is the only path that can produce a value
 * the registry does not own, and it runs at the `lib/platform/` edge, not in
 * this module. That is what lets qnode expose `qnode:jit` or a builtin the
 * owned set does not cover while a browser keeps a closed, deterministic
 * registry.
 *
 * The loader is intentionally small. It does not implement `node_modules`
 * traversal, package.json, JSON modules or circular dependencies: this tree is
 * ESM and its modules are statically imported. What it implements is the part
 * that matters for portability — a synchronous `require(id)` over a table the
 * embedder fills.
 */

/**
 * The request could not be satisfied by the owned registry or its fallback.
 *
 * `code` mirrors Node's `MODULE_NOT_FOUND` so callers that branch on it keep
 * working. `available` is a snapshot of the registry for diagnostics; it is
 * not part of the message contract.
 */
export class ModuleNotFoundError extends Error {
  /**
   * @param {string} request the specifier as the caller wrote it
   * @param {string|null} base the base directory, or null when unknown
   * @param {string[]} available registered specifiers
   * @param {unknown} [cause] the native loader's error, when there was one
   */
  constructor(request, base, available, cause) {
    const where = base ? ` from '${base}'` : '';
    let message = `Cannot find module '${request}'${where}`;
    if (cause && cause.message) message += `\nNative loader said: ${cause.message}`;
    if (available.length) message += `\nOwned modules: ${available.join(', ')}`;
    super(message);
    this.name = 'ModuleNotFoundError';
    this.code = 'MODULE_NOT_FOUND';
    this.request = request;
    this.base = base;
    this.available = available;
    if (cause !== undefined) this.cause = cause;
  }
}

/** @type {Map<string, any>} */
const values = new Map();

/** @type {Map<string, () => any>} */
const factories = new Map();

/** @type {((id: string, request: string, base: string|null) => any)|null} */
let fallback = null;

/** @param {string} id @returns {string} */
function canonical(id) {
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('module specifier must be a non-empty string');
  }
  // `node:fs` and `fs` name the same builtin in Node. Other schemes
  // (`qnode:`, `qjs:`) are native namespaces and keep their prefix.
  return id.startsWith('node:') ? id.slice(5) : id;
}

/** @param {string} path @returns {string} */
function normalizePath(path) {
  const absolute = path.startsWith('/');
  /** @type {string[]} */
  const parts = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join('/');
  if (absolute) return `/${joined}`;
  return joined || '.';
}

/** @param {string} path @returns {string} */
function dirnamePath(path) {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return '.';
  if (slash === 0) return '/';
  return path.slice(0, slash);
}

/** @param {string} request @returns {boolean} */
function isPathRequest(request) {
  return request === '.' || request === '..' ||
    request.startsWith('./') || request.startsWith('../') ||
    request.startsWith('/');
}

/**
 * Turn a `createRequire` argument into a base directory.
 *
 * A file URL (`import.meta.url`) is the normal input. A path is treated as a
 * filename, so its directory is the base; a trailing slash marks a directory,
 * matching Node's `createRequire`.
 *
 * @param {string|URL|null|undefined} from
 * @returns {string}
 */
function baseOf(from) {
  if (from == null) return '/';
  let raw = typeof from === 'string' ? from : String(from.href || from);
  if (raw === '') return '/';
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    const url = new URL(raw);
    if (url.protocol !== 'file:') {
      throw new TypeError(`createRequire: only file: URLs have a module base, got ${url.protocol}`);
    }
    raw = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
  }
  const resolved = normalizePath(raw);
  if (raw.endsWith('/')) return resolved;
  return dirnamePath(resolved);
}

/** @param {string} base @param {string} request @returns {string} */
function resolveRequest(base, request) {
  if (!isPathRequest(request)) return request;
  if (!base) {
    throw new TypeError(`Cannot resolve '${request}' without a module base`);
  }
  const joined = request.startsWith('/') ? request : `${base}/${request}`;
  return normalizePath(joined);
}

/**
 * Candidate keys for a resolved request, most specific first. The explicit
 * `.ms` extension is the tree's module format; `.mjs`/`.js`/`.cjs` stay
 * accepted. `index` files are the directory form.
 * @param {string} id @returns {string[]}
 */
function candidates(id) {
  const out = [id, `${id}.ms`, `${id}.mjs`, `${id}.js`, `${id}.cjs`];
  for (const ext of ['.ms', '.mjs', '.js', '.cjs']) out.push(`${id}/index${ext}`);
  return out;
}

/** @param {string} id @returns {boolean} */
function registered(id) {
  return values.has(id) || factories.has(id);
}

/** @returns {string[]} */
export function moduleIds() {
  return [...new Set([...values.keys(), ...factories.keys()])].sort();
}

/**
 * Whether a specifier is registered. A fallback is not consulted: this
 * answers "does the owned table satisfy it".
 * @param {string} id
 * @returns {boolean}
 */
export function hasModule(id) {
  return registered(canonical(id));
}

/**
 * Register an already-evaluated module namespace.
 *
 * `registerModule('crypto', crypto)` makes `require('crypto')` and
 * `require('node:crypto')` return that value. Registering the same id again
 * replaces it.
 *
 * @param {string} id
 * @param {any} value
 * @returns {any} the registered value
 */
export function registerModule(id, value) {
  const key = canonical(id);
  factories.delete(key);
  values.set(key, value);
  return value;
}

/**
 * Register a module computed on first use, then cached.
 *
 * The factory must be synchronous: `require()` is. A factory that needs a machine
 * capability should be registered by the native adapter, not here.
 *
 * @param {string} id
 * @param {() => any} factory
 * @returns {void}
 */
export function registerFactory(id, factory) {
  if (typeof factory !== 'function') {
    throw new TypeError('registerFactory: factory must be a function');
  }
  const key = canonical(id);
  values.delete(key);
  factories.set(key, factory);
}

/**
 * Remove a registration. Useful for tests and for an embedder that reloads a
 * capability set.
 * @param {string} id
 * @returns {boolean} whether anything was registered
 */
export function unregisterModule(id) {
  const key = canonical(id);
  const value = values.delete(key);
  const factory = factories.delete(key);
  return value || factory;
}

/**
 * Install the fallback loader used for specifiers the owned registry does not
 * satisfy.
 *
 * The callback returns the module value, or `undefined` to decline. It may
 * throw; the thrown error is attached to {@link ModuleNotFoundError#cause} so
 * the fallback's diagnostics are not lost. Only `lib/platform/native-modules.ms`
 * installs a fallback.
 *
 * @param {((id: string, request: string, base: string|null) => any)|null} fn
 * @returns {((id: string, request: string, base: string|null) => any)|null}
 *          the previous fallback, so a caller (or a test) can restore it
 */
export function setFallback(fn) {
  const previous = fallback;
  fallback = typeof fn === 'function' ? fn : null;
  return previous;
}

/** @returns {boolean} whether a fallback is installed */
export function hasFallback() {
  return fallback !== null;
}

/**
 * @param {string} id
 * @param {string} request
 * @param {string|null} base
 * @returns {any}
 */
function loadValue(id, request, base) {
  if (values.has(id)) return values.get(id);
  const factory = factories.get(id);
  if (factory) {
    const value = factory();
    values.set(id, value);
    factories.delete(id);
    return value;
  }
  if (fallback) {
    let value;
    try {
      value = fallback(id, request, base);
    } catch (error) {
      throw new ModuleNotFoundError(request, base, moduleIds(), error);
    }
    if (value !== undefined) {
      values.set(id, value);
      return value;
    }
  }
  throw new ModuleNotFoundError(request, base, moduleIds());
}

/**
 * @param {string} base
 * @param {string} request
 * @returns {any}
 */
function loadRequest(base, request) {
  const id = resolveRequest(base, canonical(request));
  const pathLike = isPathRequest(canonical(request));
  for (const candidate of candidates(id)) {
    if (registered(candidate)) return loadValue(candidate, request, base);
  }
  if (pathLike) throw new ModuleNotFoundError(request, base, moduleIds());
  return loadValue(id, request, base);
}

/**
 * Resolve a request to the specifier that `require` would use, without
 * evaluating a lazy factory. Throws when nothing owns it and no fallback
 * is installed.
 * @param {string} base
 * @param {string} request
 * @returns {string}
 */
function resolveRegistered(base, request) {
  const id = resolveRequest(base, canonical(request));
  const pathLike = isPathRequest(canonical(request));
  for (const candidate of candidates(id)) {
    if (registered(candidate)) return candidate;
  }
  if (pathLike || !fallback) throw new ModuleNotFoundError(request, base, moduleIds());
  return id;
}

/**
 * Create a `require` function with an explicit module base.
 *
 * ```js
 * import { createRequire } from '../lib/runtime/require.ms';
 * const require = createRequire(import.meta.url);
 * const { createHash } = require('crypto');
 * ```
 *
 * @param {string|URL} [from] a file URL or a filename; defaults to `/`
 * @returns {((request: string) => any) & {resolve: (request: string) => string,
 *          base: string, __msr: true}}
 */
export function createRequire(from) {
  return createRequireFromBase(baseOf(from));
}

/**
 * @param {string} base
 * @returns {((request: string) => any) & {resolve: (request: string) => string,
 *          base: string, __msr: true}}
 */
function createRequireFromBase(base) {
  const require = /** @type {any} */ ((request) => loadRequest(base, request));
  require.resolve = (request) => resolveRegistered(base, request);
  require.base = base;
  require.__msr = true;
  return require;
}

/**
 * Require a specifier from the root base. This is the named `require` for code
 * that does not need a relative base.
 * @param {string} request
 * @returns {any}
 */
export function requireModule(request) {
  return loadRequest('/', request);
}

/**
 * Interpret an explicit base option. Unlike `createRequire`, a path here is a
 * directory, not a filename; a file URL is still accepted.
 * @param {string|URL|undefined} value
 * @returns {string}
 */
function directoryBase(value) {
  if (value == null) return '/';
  if (typeof value === 'string' && value.startsWith('/')) return normalizePath(value);
  return baseOf(value);
}

/**
 * Install `require` on a target object, by default `globalThis`.
 *
 * An existing `require` is left alone: the native loader is richer than
 * this registry, and clobbering it would break embedder code. Pass `force` to
 * replace it with the owned loader. This function is never called at import
 * time; the browser entry (or an embedder) calls it explicitly.
 *
 * @param {any} [target]
 * @param {{base?: string|URL, force?: boolean}} [options]
 * @returns {any} the installed (or existing) require
 */
export function installRequire(target = globalThis, options = {}) {
  const existing = target.require;
  if (!options.force && typeof existing === 'function' && existing.__msr !== true) {
    return existing;
  }
  if (!options.force && existing && existing.__msr === true) return existing;
  const require = createRequireFromBase(directoryBase(options.base));
  target.require = require;
  return require;
}
