/**
 * Express-compatible middleware and routing over the portable HTTP server.
 *
 * This is an owned implementation, not a wrapper: middleware runs through one
 * dispatcher, routes compile to anchored regular expressions, errors use the
 * `(err, req, res, next)` shape and responses expose the usual
 * `status`/`set`/`send`/`json` helpers.
 *
 * The module is deliberately transport-free. `createServer(app)` returns the
 * `HttpServer` from `http.js`; bind it to a socket-like transport with
 * `server.connect({ write(bytes) { ... } })`. Static-file helpers (`static`,
 * `sendFile`) take an injected VFS adapter instead of importing a filesystem module, so
 * they work with `createMemoryFs()`, a mounted VFS or any `statSync`/
 * `readFileSync` implementation.
 */

import {
  HttpError, contentTypeMatches, createHttpServer, latin1Decode, parseQueryString,
  serializeCookie, statusMessage,
} from './http.js';
import { toBytes, utf8Decode, utf8Encode } from './bytes.js';

const METHODS = [
  'get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace', 'connect',
];
const EMPTY = new Uint8Array(0);
const DEFAULT_LIMIT = 100 * 1024;

/** @param {any} value @returns {boolean} */
function isPromise(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function';
}

/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Flatten arrays of handlers recursively. */
function flattenHandlers(input, out = []) {
  for (const item of input) {
    if (Array.isArray(item)) flattenHandlers(item, out);
    else if (item != null) out.push(item);
  }
  return out;
}

/** @param {number} code */
function validStatus(code) {
  return Number.isInteger(code) && code >= 100 && code <= 999;
}

/** @param {string} path */
function normalizeRoutePath(path) {
  if (path == null || path === '') return '/';
  if (path instanceof RegExp) return path;
  if (typeof path !== 'string') throw new TypeError('Route path must be a string or RegExp');
  if (path[0] !== '/') throw new TypeError(`Route path must start with "/": ${path}`);
  if (path.length > 1) {
    let end = path.length;
    while (end > 1 && path[end - 1] === '/') end--;
    return path.slice(0, end);
  }
  return path;
}

/** @param {string} segment */
function parseParamSegment(segment) {
  let index = 1;
  while (index < segment.length && /[A-Za-z0-9_]/.test(segment[index])) index++;
  const name = segment.slice(1, index);
  if (!name) throw new TypeError(`Invalid route parameter: ${segment}`);
  let optional = false;
  let pattern = null;
  if (segment[index] === '?') {
    optional = true;
    index++;
  }
  if (segment[index] === '(') {
    let depth = 1;
    let end = index + 1;
    while (end < segment.length && depth > 0) {
      if (segment[end] === '\\') end += 2;
      else {
        if (segment[end] === '(') depth++;
        else if (segment[end] === ')') depth--;
        end++;
      }
    }
    if (depth !== 0) throw new TypeError(`Unbalanced parameter pattern: ${segment}`);
    pattern = segment.slice(index + 1, end - 1);
    index = end;
    if (segment[index] === '?') {
      optional = true;
      index++;
    }
  }
  if (index !== segment.length) throw new TypeError(`Unsupported route segment: ${segment}`);
  return { name, optional, pattern };
}

/**
 * Compile a path to a regular expression and a list of parameter names.
 * Supported syntax: literal segments, `:name`, `:name?`, `:name(pattern)`,
 * `*` and RegExp routes.
 */
function compilePath(path, options) {
  if (path instanceof RegExp) {
    const flags = path.flags.includes('g') ? path.flags.replace(/g/g, '') : path.flags;
    return {
      regexp: new RegExp(path.source, flags),
      keys: [],
      raw: path,
      root: false,
    };
  }
  const normalized = normalizeRoutePath(path);
  const root = normalized === '/';
  const segments = root ? [] : normalized.slice(1).split('/');
  const keys = [];
  let source = '';
  for (const segment of segments) {
    if (!segment) continue;
    if (segment === '*') {
      keys.push({ name: String(keys.length), wildcard: true });
      source += '/(.*)';
    } else if (segment[0] === ':') {
      const param = parseParamSegment(segment);
      const capture = param.pattern ? `(${param.pattern})` : '([^/]+)';
      if (param.optional) source += `(?:/${capture})?`;
      else source += `/${capture}`;
      keys.push({ name: param.name, optional: param.optional });
    } else {
      source += `/${escapeRegExp(segment)}`;
    }
  }
  if (root) {
    source = options.end ? '/$' : '';
  } else if (options.end) {
    source += options.strict ? '$' : '/?$';
  } else {
    source += '(?=/|$)';
  }
  const flags = options.sensitive ? '' : 'i';
  return { regexp: new RegExp(`^${source}`, flags), keys, raw: normalized, root };
}

/** @param {string} value @param {boolean} strict */
function decodeParams(value, strict) {
  try {
    return decodeURIComponent(value);
  } catch {
    if (strict) throw new HttpError(400, `Failed to decode param: ${value}`);
    return value;
  }
}

/** @param {object} layer @param {string} path @returns {{params:object, matched:string}|null} */
function matchLayer(layer, path) {
  const match = layer.matcher.regexp.exec(path);
  if (!match) return null;
  if (match.index !== 0) return null;
  const matched = match[0] || '';
  if (!layer.end && matched && !layer.matcher.root) {
    const next = path[matched.length];
    if (next && next !== '/') return null;
  }
  const params = Object.create(null);
  if (layer.matcher.keys.length > 0) {
    for (let i = 0; i < layer.matcher.keys.length; i++) {
      const raw = match[i + 1];
      if (raw == null) continue;
      params[layer.matcher.keys[i].name] = decodeParams(raw, layer.strict);
    }
  } else if (layer.matcher.raw instanceof RegExp) {
    for (let i = 1; i < match.length; i++) {
      if (match[i] != null) params[i - 1] = decodeParams(match[i], layer.strict);
    }
  }
  return { params, matched };
}

/** @param {string} base @param {string} mount */
function joinBase(base, mount) {
  if (!mount || mount === '/') return base || '';
  if (!base) return mount;
  return `${base}${mount}`;
}

function splitUrl(url) {
  const question = url.indexOf('?');
  if (question < 0) return { path: url, search: '' };
  return { path: url.slice(0, question), search: url.slice(question) };
}

/**
 * Temporarily strip a `use()` mount prefix, mirroring Express's `req.url` and
 * `req.baseUrl` behaviour. The returned object restores the prior state.
 */
function enterMount(req, layer, matched) {
  const saved = {
    url: req.url, path: req.path, search: req.search, baseUrl: req.baseUrl, params: req.params,
  };
  if (!layer.end && !layer.matcher.root) {
    const mount = matched;
    if (mount) {
      const target = splitUrl(req.url);
      let rest = target.path.slice(mount.length);
      if (!rest) rest = '/';
      else if (rest[0] !== '/') rest = `/${rest}`;
      req.url = rest + target.search;
      req.path = rest;
      req.search = target.search;
      req.baseUrl = joinBase(req.baseUrl, mount);
    }
  }
  return saved;
}

/** @param {object} req @param {object} saved */
function restoreMount(req, saved) {
  req.url = saved.url;
  req.path = saved.path;
  req.search = saved.search;
  req.baseUrl = saved.baseUrl;
  req.params = saved.params;
}

/** @param {object} parent @param {object} own */
function mergeParams(parent, own) {
  const out = Object.create(null);
  if (parent) for (const key of Object.keys(parent)) out[key] = parent[key];
  if (own) for (const key of Object.keys(own)) out[key] = own[key];
  return out;
}

/** A route with method-specific handler lists. */
class Route {
  /** @param {string|RegExp} path */
  constructor(path) {
    this.path = path;
    this.methods = Object.create(null);
    this.handlers = [];
  }

  /** @param {string} method @param {any[]} input */
  _add(method, input) {
    const handlers = flattenHandlers(input);
    if (handlers.length === 0) throw new TypeError('Route needs at least one handler');
    for (const handler of handlers) {
      if (typeof handler !== 'function') throw new TypeError('Route handler must be a function');
      this.handlers.push({ method, handler });
    }
    this.methods[method] = true;
    return this;
  }

  /** @param {string} method */
  handlersFor(method) {
    const lower = method.toLowerCase();
    const allowGet = lower === 'head' && !this.methods.head;
    const out = [];
    for (const entry of this.handlers) {
      if (entry.method === 'all' || entry.method === lower ||
          (allowGet && entry.method === 'get')) {
        out.push(entry.handler);
      }
    }
    return out;
  }
}

for (const method of METHODS) {
  Route.prototype[method] = function addMethodHandler(...handlers) {
    return this._add(method, handlers);
  };
}
Route.prototype.all = function addAllHandler(...handlers) {
  return this._add('all', handlers);
};

/**
 * Run one layer's handlers, switching between normal and error middleware as
 * `next()` is called. A thrown exception or rejected promise becomes `next(err)`.
 */
function runHandlers(handlers, initialError, req, res, done) {
  let index = 0;
  let error = initialError || null;
  function step(nextError) {
    if (nextError === 'route' || nextError === 'router') return done(nextError);
    error = nextError || null;
    while (index < handlers.length) {
      const handler = handlers[index++];
      if (typeof handler !== 'function') continue;
      const wantsError = handler.length === 4;
      if (error && !wantsError) continue;
      if (!error && wantsError) continue;
      let called = false;
      const next = (value) => {
        if (called) return;
        called = true;
        if (value === 'route' || value === 'router') done(value);
        else step(value);
      };
      try {
        const result = error
          ? handler(error, req, res, next)
          : handler(req, res, next);
        if (isPromise(result)) {
          result.catch((failure) => {
            if (called) return;
            called = true;
            step(failure || new Error('Middleware rejected'));
          });
        }
      } catch (failure) {
        if (!called) {
          called = true;
          step(failure);
        }
      }
      return;
    }
    done(error);
  }
  step(initialError || null);
}

/** Run route/parameter callbacks for the parameter names present in a match. */
function runParams(router, req, res, params, done) {
  const names = Object.keys(params);
  const cache = req._paramCalled || (req._paramCalled = Object.create(null));
  let index = 0;
  let finished = false;
  const finish = (error) => {
    if (finished) return;
    finished = true;
    done(error);
  };
  function nextName(error) {
    if (error) return finish(error);
    while (index < names.length) {
      const name = names[index++];
      const value = params[name];
      if (value == null || cache[name]) continue;
      const callbacks = router.params[name];
      if (!callbacks || callbacks.length === 0) continue;
      cache[name] = true;
      let callbackIndex = 0;
      function nextCallback(callbackError) {
        if (callbackError) return finish(callbackError);
        while (callbackIndex < callbacks.length) {
          const callback = callbacks[callbackIndex++];
          let called = false;
          const next = (value) => {
            if (called) return;
            called = true;
            nextCallback(value);
          };
          try {
            const result = callback(req, res, next, value, name);
            if (isPromise(result)) {
              result.catch((failure) => {
                if (called) return;
                called = true;
                nextCallback(failure || new Error('Param callback rejected'));
              });
            }
          } catch (failure) {
            if (!called) {
              called = true;
              nextCallback(failure);
            }
          }
          return;
        }
        nextName();
      }
      nextCallback();
      return;
    }
    finish();
  }
  nextName();
}

/** @param {object} router @param {object} req @param {object} res @param {function} out */
function dispatchRouter(router, req, res, out) {
  const method = String(req.method || 'GET').toLowerCase();
  const savedParams = req.params;
  const parentParams = router.mergeParams ? (req.params || Object.create(null)) : Object.create(null);
  let index = 0;
  let error = null;
  let done = false;

  function finish(failure) {
    if (done) return;
    done = true;
    req.params = savedParams;
    out(failure || null);
  }

  function nextLayer() {
    if (done) return;
    while (index < router.stack.length) {
      const layer = router.stack[index++];
      let match;
      try {
        const path = req.path || splitUrl(req.url || '/').path;
        match = matchLayer(layer, path);
      } catch (failure) {
        error = failure;
        continue;
      }
      if (!match) continue;
      let handlers;
      if (layer.route) {
        handlers = layer.route.handlersFor(method);
        if (handlers.length === 0) continue;
      } else {
        handlers = layer.handlers;
      }
      const layerParams = mergeParams(parentParams, match.params);
      const saved = enterMount(req, layer, match.matched);
      req.params = layerParams;
      runParams(router, req, res, layerParams, (paramError) => {
        if (paramError) {
          restoreMount(req, saved);
          if (paramError === 'router') return finish();
          error = paramError === 'route' ? null : paramError;
          nextLayer();
          return;
        }
        runHandlers(handlers, error, req, res, (handlerError) => {
          restoreMount(req, saved);
          if (handlerError === 'router') return finish();
          if (handlerError === 'route') {
            error = null;
            return nextLayer();
          }
          error = handlerError || null;
          nextLayer();
        });
      });
      return;
    }
    finish(error);
  }

  nextLayer();
}

/** @param {object} app @param {Error} [error] @param {object|null} req @param {object} res */
function finalHandler(app, error, req, res) {
  if (!req || !res) return;
  if (res.headersSent) {
    if (!res.finished) res.end();
    return;
  }
  const status = error
    ? (validStatus(error.status || error.statusCode) ? (error.status || error.statusCode) : 500)
    : 404;
  let message;
  if (error) {
    if (error.expose === false || (status >= 500 && app.settings.env !== 'development')) {
      message = statusMessage(status);
    } else {
      message = error.message || statusMessage(status);
    }
  } else {
    message = `Cannot ${req.method} ${req.originalUrl || req.url}`;
  }
  if (error && error.headers) applyHeaders(res, error.headers);
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(utf8Encode(message).length));
  res.end(req.method === 'HEAD' ? undefined : message);
}

/** @param {object} res @param {object|Map} headers */
function applyHeaders(res, headers) {
  if (headers instanceof Map) {
    for (const [name, value] of headers) res.setHeader(name, value);
  } else {
    for (const name of Object.keys(headers)) res.setHeader(name, headers[name]);
  }
}

/** @param {object} router @param {string|RegExp} path @param {any[]} input @param {boolean} end */
function addLayer(router, path, input, end) {
  const handlers = flattenHandlers(input);
  if (handlers.length === 0) throw new TypeError('Route needs at least one handler');
  for (const handler of handlers) {
    if (typeof handler !== 'function') throw new TypeError('Middleware must be a function');
  }
  const matcher = compilePath(path, {
    end,
    strict: router.strict === true,
    sensitive: router.caseSensitive === true,
  });
  const layer = {
    path: matcher.raw,
    matcher,
    end,
    strict: router.strict === true,
    handlers,
    route: null,
  };
  router.stack.push(layer);
  return layer;
}

/** @param {object} router @param {string|RegExp} path @param {any[]} input */
function addRoute(router, path, input) {
  const matcher = compilePath(path, {
    end: true,
    strict: router.strict === true,
    sensitive: router.caseSensitive === true,
  });
  const route = new Route(path);
  const layer = {
    path: matcher.raw,
    matcher,
    end: true,
    strict: router.strict === true,
    handlers: [],
    route,
  };
  router.stack.push(layer);
  return route;
}

/** @param {object} router */
function installRouterMethods(router) {
  router.use = function use(path, ...rest) {
    let mount = path;
    let input = rest;
    if (typeof path === 'function' || Array.isArray(path) || (path && path._isRouter)) {
      mount = '/';
      input = [path, ...rest];
    }
    addLayer(router, mount, input, false);
    return router;
  };

  router.route = function route(path) {
    return addRoute(router, path, []);
  };

  router.param = function param(name, callback) {
    const key = String(name).replace(/^:/, '');
    if (!key || !/^[A-Za-z0-9_]+$/.test(key)) {
      throw new TypeError(`Invalid param name: ${name}`);
    }
    if (typeof callback !== 'function') throw new TypeError('Param callback must be a function');
    if (!router.params[key]) router.params[key] = [];
    router.params[key].push(callback);
    return router;
  };

  for (const method of METHODS) {
    router[method] = function routeMethod(path, ...handlers) {
      const route = addRoute(router, path, handlers);
      route[method](...handlers);
      return router;
    };
  }
  router.all = function routeAll(path, ...handlers) {
    const route = addRoute(router, path, handlers);
    route.all(...handlers);
    return router;
  };
}

/** Create a callable Express-style router. */
export function Router(options = {}) {
  const router = function routerEntry(req, res, next) {
    return router.handle(req, res, next);
  };
  router._isRouter = true;
  router._isApplication = false;
  router.stack = [];
  router.params = Object.create(null);
  router.caseSensitive = options.caseSensitive === true;
  router.strict = options.strict === true;
  router.mergeParams = options.mergeParams === true;
  router.handle = function handle(req, res, out) {
    dispatchRouter(router, req, res, out || ((error) => {
      if (error) throw error;
    }));
  };
  installRouterMethods(router);
  return router;
}

/** Alias matching the lowercase factory style used elsewhere in the repo. */
export const createRouter = Router;

/** Create an Express-style application. */
export function createApplication() {
  const app = function application(req, res, next) {
    return app.handle(req, res, next);
  };
  app._isRouter = true;
  app._isApplication = true;
  app.stack = [];
  app.params = Object.create(null);
  app.caseSensitive = false;
  app.strict = false;
  app.mergeParams = false;
  app.locals = Object.create(null);
  app.settings = Object.create(null);
  app.settings.env = 'development';
  app.settings['x-powered-by'] = true;
  app.settings['case sensitive routing'] = false;
  app.settings['strict routing'] = false;
  installRouterMethods(app);

  app.set = function set(name, value) {
    if (arguments.length === 1) return app.settings[name];
    app.settings[name] = value;
    if (name === 'case sensitive routing') app.caseSensitive = value === true;
    if (name === 'strict routing') app.strict = value === true;
    return app;
  };
  app.enable = function enable(name) {
    return app.set(name, true);
  };
  app.disable = function disable(name) {
    return app.set(name, false);
  };
  app.enabled = function enabled(name) {
    return Boolean(app.settings[name]);
  };
  app.disabled = function disabled(name) {
    return !app.settings[name];
  };

  app.get = function get(path, ...handlers) {
    if (handlers.length === 0) return app.settings[path];
    const route = addRoute(app, path, handlers);
    route.get(...handlers);
    return app;
  };

  app.handle = function handle(req, res, out) {
    if (!req.app) req.app = app;
    enhanceRequest(req);
    enhanceResponse(res);
    const done = out || ((error) => finalHandler(app, error, req, res));
    dispatchRouter(app, req, res, done);
  };
  return app;
}

/** @param {string|null|undefined} value @returns {Array<{range:string, q:number}>} */
function parseAcceptHeader(value) {
  const out = [];
  if (!value) return out;
  for (const part of String(value).split(',')) {
    const pieces = part.split(';');
    const range = pieces[0].trim().toLowerCase();
    if (!range) continue;
    let q = 1;
    for (let i = 1; i < pieces.length; i++) {
      const option = pieces[i].trim();
      if (option.startsWith('q=')) {
        const parsed = Number(option.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    out.push({ range, q });
  }
  return out;
}

/** @param {string} range @param {string} offer @returns {boolean} */
function acceptRangeMatches(range, offer) {
  let type = offer;
  if (!type.includes('/')) type = MIME_TYPES[type] || type;
  if (!type.includes('/')) return false;
  const rangeSlash = range.indexOf('/');
  if (rangeSlash < 0) return range === type;
  const offerSlash = type.indexOf('/');
  const rangeMajor = range.slice(0, rangeSlash);
  const rangeMinor = range.slice(rangeSlash + 1);
  const offerMajor = type.slice(0, offerSlash);
  const offerMinor = type.slice(offerSlash + 1);
  if (rangeMajor !== '*' && rangeMajor !== offerMajor) return false;
  if (rangeMinor === '*') return true;
  if (rangeMinor.startsWith('*+')) return offerMinor.endsWith(rangeMinor.slice(1));
  return rangeMinor === offerMinor;
}

/** @param {object} req @param {string[]} types */
function requestAccepts(req, types) {
  const accept = parseAcceptHeader(req.headers && req.headers.accept);
  if (!accept.length) return types.length ? types[0] : ['*/*'];
  if (types.length === 0) {
    return accept.map((entry) => entry.range);
  }
  let best = null;
  let bestQ = 0;
  for (const type of types) {
    let quality = 0;
    for (const entry of accept) {
      if (entry.q > quality && acceptRangeMatches(entry.range, type)) quality = entry.q;
    }
    if (quality > bestQ) {
      best = type;
      bestQ = quality;
    }
  }
  return best || false;
}

/** @param {object} req */
function enhanceRequest(req) {
  if (req._express) return;
  req._express = true;
  if (!req.params) req.params = Object.create(null);
  if (!req.query) req.query = Object.create(null);
  req.get = function get(name) {
    const lower = String(name).toLowerCase();
    if (lower === 'referer' || lower === 'referrer') {
      return req.headers.referer == null ? req.headers.referrer : req.headers.referer;
    }
    return req.headers[lower];
  };
  req.header = req.get;
  req.accepts = function accepts(...types) {
    return requestAccepts(req, flattenHandlers(types));
  };
  req.is = function is(type) {
    return contentTypeMatches(req.headers['content-type'], type);
  };
  req.param = function param(name, defaultValue) {
    if (req.params && Object.prototype.hasOwnProperty.call(req.params, name)) return req.params[name];
    if (req.body && typeof req.body === 'object' && !ArrayBuffer.isView(req.body) &&
        Object.prototype.hasOwnProperty.call(req.body, name)) {
      return req.body[name];
    }
    if (req.query && Object.prototype.hasOwnProperty.call(req.query, name)) return req.query[name];
    return defaultValue;
  };
  req.protocol = req.protocol || 'http';
  req.secure = req.protocol === 'https';
  req.ip = req.ip || '';
  req.ips = req.ips || [];
  req.xhr = String(req.get('x-requested-with') || '').toLowerCase() === 'xmlhttprequest';
}

const MIME_TYPES = Object.freeze({
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  text: 'text/plain',
  json: 'application/json',
  map: 'application/json',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  xml: 'application/xml',
  csv: 'text/csv',
  md: 'text/markdown',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  bin: 'application/octet-stream',
  zip: 'application/zip',
  gz: 'application/gzip',
  br: 'application/octet-stream',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  webmanifest: 'application/manifest+json',
});

/** @param {object} res */
function enhanceResponse(res) {
  if (res._express) return;
  res._express = true;
  if (!res.locals) res.locals = Object.create(null);
  res.app = res.req && res.req.app;
  res.status = function status(code) {
    if (!validStatus(Number(code))) throw new RangeError(`Invalid status code: ${code}`);
    res.statusCode = Number(code);
    return res;
  };
  res.set = function set(field, value) {
    if (field && typeof field === 'object') {
      for (const name of Object.keys(field)) res.setHeader(name, field[name]);
    } else {
      res.setHeader(field, value);
    }
    return res;
  };
  res.header = res.set;
  res.get = function get(field) {
    return res.getHeader(field);
  };
  res.append = function append(field, value) {
    res.appendHeader(field, value);
    return res;
  };
  res.type = function type(value) {
    if (value == null) return res.getHeader('content-type');
    const text = String(value);
    let resolved = text;
    if (!text.includes('/')) {
      const extension = text.replace(/^\./, '').toLowerCase();
      resolved = MIME_TYPES[extension] || 'application/octet-stream';
    }
    res.setHeader('content-type', resolved);
    return res;
  };
  res.contentType = res.type;
  res.location = function location(url) {
    res.setHeader('location', String(url));
    return res;
  };
  res.vary = function vary(field) {
    const current = res.getHeader('vary');
    const values = current
      ? (Array.isArray(current) ? current.join(',') : String(current)).split(',').map((item) => item.trim())
      : [];
    const lower = values.map((item) => item.toLowerCase());
    for (const name of String(field).split(',')) {
      const cleaned = name.trim();
      if (cleaned && !lower.includes(cleaned.toLowerCase())) values.push(cleaned);
    }
    res.setHeader('vary', values.join(', '));
    return res;
  };
  res.send = function send(body) {
    if (body === undefined || body === null) return res.end();
    if (typeof body === 'object' && !(body instanceof Uint8Array) &&
        !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) {
      return res.json(body);
    }
    if (typeof body === 'string' || typeof body === 'number' || typeof body === 'boolean') {
      if (!res.getHeader('content-type')) {
        res.setHeader('content-type', 'text/html; charset=utf-8');
      } else {
        ensureCharset(res);
      }
      return res.end(body);
    }
    if (!res.getHeader('content-type')) {
      res.setHeader('content-type', 'application/octet-stream');
    }
    return res.end(body);
  };
  res.json = function json(value, replacer, spaces) {
    if (!res.getHeader('content-type')) {
      res.setHeader('content-type', 'application/json; charset=utf-8');
    }
    const text = JSON.stringify(value, replacer, spaces);
    if (text === undefined) return res.end();
    return res.end(text);
  };
  res.sendStatus = function sendStatus(code) {
    const status = Number(code);
    if (!validStatus(status)) throw new RangeError(`Invalid status code: ${code}`);
    res.statusCode = status;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    return res.end(statusMessage(status));
  };
  res.redirect = function redirect(statusOrUrl, maybeUrl) {
    let status = 302;
    let url = statusOrUrl;
    if (maybeUrl !== undefined) {
      status = Number(statusOrUrl);
      url = maybeUrl;
    }
    if (!validStatus(status)) throw new RangeError(`Invalid redirect status: ${status}`);
    res.statusCode = status;
    res.setHeader('location', String(url));
    if (!res.getHeader('content-type')) {
      res.setHeader('content-type', 'text/plain; charset=utf-8');
    }
    return res.end(`Redirecting to ${url}`);
  };
  res.cookie = function cookie(name, value, options = {}) {
    res.appendHeader('set-cookie', serializeCookie(name, value, options));
    return res;
  };
  res.clearCookie = function clearCookie(name, options = {}) {
    return res.cookie(name, '', { ...options, expires: new Date(1), maxAge: 0 });
  };
  res.attachment = function attachment(filename) {
    if (filename) {
      const extension = String(filename).split('.').pop();
      res.type(extension);
      res.setHeader('content-disposition',
        `attachment; filename="${String(filename).replace(/"/g, '\\"')}"`);
    } else {
      res.setHeader('content-disposition', 'attachment');
    }
    return res;
  };
  res.sendFile = function sendFile(filePath, options = {}) {
    return sendFileResponse(res.req, res, filePath, options);
  };
  res.links = function links(values) {
    const parts = [];
    for (const rel of Object.keys(values)) parts.push(`<${values[rel]}>; rel="${rel}"`);
    res.setHeader('link', parts.join(', '));
    return res;
  };
  res.format = function format(options) {
    const keys = Object.keys(options).filter((key) => key !== 'default');
    const chosen = requestAccepts(res.req, keys);
    res.vary('accept');
    if (chosen) {
      res.type(chosen);
      return options[chosen](res.req, res);
    }
    if (typeof options.default === 'function') return options.default(res.req, res);
    res.statusCode = 406;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    return res.end('Not Acceptable');
  };
}

/** @param {object} res */
function ensureCharset(res) {
  const value = res.getHeader('content-type');
  if (typeof value === 'string' && /^text\//i.test(value) && !/charset=/i.test(value)) {
    res.setHeader('content-type', `${value}; charset=utf-8`);
  }
}

// ----------------------------------------------------------- static files

const TEXT_MIME_EXTENSIONS = new Set([
  'html', 'htm', 'css', 'js', 'mjs', 'json', 'map', 'xml', 'csv', 'md', 'svg',
]);

/** @param {string} filePath @returns {string} */
function mimeTypeFor(filePath) {
  const name = String(filePath).toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const extension = name.slice(dot + 1);
  const type = MIME_TYPES[extension] || 'application/octet-stream';
  if (TEXT_MIME_EXTENSIONS.has(extension) && !/charset=/i.test(type)) {
    return `${type}; charset=utf-8`;
  }
  return type;
}

/** @param {string} path @returns {string} */
function decodePathComponent(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    throw new HttpError(400, `Malformed URL path: ${path}`);
  }
}

/** @param {string} path @returns {string[]} */
function pathSegments(path) {
  const decoded = decodePathComponent(path);
  if (decoded.includes('\0')) throw new HttpError(400, 'Invalid path');
  const segments = decoded.split('/');
  const out = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw new HttpError(403, 'Path traversal is not allowed');
    out.push(segment);
  }
  return out;
}

/** @param {string} root @param {string} urlPath @returns {string} */
function resolveStaticPath(root, urlPath) {
  const base = String(root || '/').replace(/\/+$/, '') || '/';
  const segments = pathSegments(urlPath);
  const joined = base === '/' ? `/${segments.join('/')}` : `${base}/${segments.join('/')}`;
  return joined.replace(/\/+$/, '') || '/';
}

/** @param {string} path @returns {string} */
function normalizeFilePath(path) {
  const segments = pathSegments(path);
  return `/${segments.join('/')}`;
}

/** @param {object} req @param {object} options @returns {object|null} */
function filesystemFor(req, options) {
  if (options && options.fs) return options.fs;
  const app = req && req.app;
  if (app) {
    const fs = app.settings && app.settings.fs;
    if (fs) return fs;
    if (app.locals && app.locals.fs) return app.locals.fs;
  }
  return null;
}

/** @param {object} options @returns {object} */
function requireFilesystem(req, options) {
  const fs = filesystemFor(req, options);
  if (!fs || typeof fs.statSync !== 'function' || typeof fs.readFileSync !== 'function') {
    throw new TypeError(
      'sendFile requires a VFS adapter: pass { fs } (for example createMemoryFs() ' +
      'or lib/vfs/node.ms) or set app.set("fs", fs)',
    );
  }
  return fs;
}

/** @param {object} stat @param {boolean} strong @returns {string} */
function fileEtag(stat, strong) {
  const tag = `${stat.size.toString(16)}-${(stat.mtimeMs || 0).toString(16)}`;
  return strong ? `"${tag}"` : `W/"${tag}"`;
}

/** @param {object} req @param {string} etag @param {number} mtimeMs @returns {boolean} */
function notModified(req, etag, mtimeMs) {
  const headers = req.headers || {};
  const ifNoneMatch = headers['if-none-match'];
  if (ifNoneMatch) {
    const values = String(ifNoneMatch).split(',').map((value) => value.trim());
    if (values.includes('*') || values.includes(etag)) return true;
  }
  const since = headers['if-modified-since'];
  if (since && mtimeMs) {
    const parsed = Date.parse(since);
    if (Number.isFinite(parsed) && (mtimeMs - (mtimeMs % 1000)) <= parsed) return true;
  }
  return false;
}

/**
 * Parse one `Range: bytes=...` header.
 * @param {string} value
 * @param {number} size
 * @returns {{start:number, end:number}|null} null when unsatisfiable
 */
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
  if (!match) return null;
  const startText = match[1];
  const endText = match[2];
  if (!startText && !endText) return null;
  let start;
  let end;
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = suffix >= size ? 0 : size - suffix;
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (end >= size) end = size - 1;
  }
  if (start > end || start >= size) return null;
  return { start, end };
}

/**
 * Send one file from an injected VFS. Returns the response.
 * @param {object} req
 * @param {object} res
 * @param {string} filePath
 * @param {{fs?:object, root?:string, headers?:object, maxAge?:number,
 *   etag?:boolean|string, lastModified?:boolean, cacheControl?:boolean,
 *   download?:boolean}} [options]
 */
export function sendFileResponse(req, res, filePath, options = {}) {
  const fs = requireFilesystem(req, options);
  const root = options.root;
  const target = root
    ? resolveStaticPath(root, filePath)
    : normalizeFilePath(filePath);
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat) throw new HttpError(404, `File not found: ${target}`);
  if (!stat.isFile()) throw new HttpError(404, `Not a file: ${target}`);

  res.setHeader('content-type', mimeTypeFor(target));
  res.setHeader('accept-ranges', 'bytes');
  const etagEnabled = options.etag !== false;
  const strong = options.etag === 'strong';
  const etag = etagEnabled ? fileEtag(stat, strong) : null;
  if (etag) res.setHeader('etag', etag);
  if (options.lastModified !== false && stat.mtimeMs) {
    res.setHeader('last-modified', new Date(stat.mtimeMs).toUTCString());
  }
  if (options.cacheControl !== false && options.maxAge != null) {
    const seconds = Number(options.maxAge);
    if (Number.isFinite(seconds) && seconds >= 0) {
      res.setHeader('cache-control', `public, max-age=${seconds}`);
    }
  }
  if (options.download) {
    const name = target.split('/').pop() || 'download';
    res.setHeader('content-disposition',
      `attachment; filename="${name.replace(/"/g, '\\"')}"`);
  }
  if (options.headers) {
    for (const name of Object.keys(options.headers)) res.setHeader(name, options.headers[name]);
  }
  if (typeof options.setHeaders === 'function') options.setHeaders(res, target, stat);

  if (etag && notModified(req, etag, stat.mtimeMs)) {
    res.statusCode = 304;
    return res.end();
  }

  let body = toBytes(fs.readFileSync(target));
  const rangeHeader = req.headers && req.headers.range;
  if (rangeHeader && options.ranges !== false) {
    const range = parseRange(rangeHeader, stat.size);
    if (!range) {
      res.statusCode = 416;
      res.setHeader('content-range', `bytes */${stat.size}`);
      return res.end();
    }
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${range.start}-${range.end}/${stat.size}`);
    body = body.subarray(range.start, range.end + 1);
  }
  res.setHeader('content-length', String(body.length));
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
}

/**
 * Create `express.static()` middleware backed by an injected VFS.
 *
 * @param {string} root
 * @param {{fs?:object, index?:string|string[]|false, extensions?:string[],
 *   fallthrough?:boolean, dotfiles?:'allow'|'deny'|'ignore', maxAge?:number,
 *   etag?:boolean|string, lastModified?:boolean, redirect?:boolean,
 *   setHeaders?:function, ranges?:boolean, headers?:object}} [options]
 */
export function staticFiles(root, options = {}) {
  if (typeof root !== 'string') throw new TypeError('static root must be a string');
  const settings = { ...options };
  const fs = settings.fs;
  if (!fs) {
    throw new TypeError(
      'static() requires a VFS adapter: pass { fs } (for example createMemoryFs()) ' +
      'or set it later with app.set("fs", fs)',
    );
  }
  const index = settings.index === false
    ? []
    : (Array.isArray(settings.index)
      ? settings.index
      : [settings.index || 'index.html']);
  const extensions = Array.isArray(settings.extensions) ? settings.extensions : [];
  const fallthrough = settings.fallthrough !== false;
  const dotfiles = settings.dotfiles || 'ignore';

  return function staticMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let target;
    try {
      const segments = pathSegments(req.path || '/');
      if (dotfiles !== 'allow' && segments.some((segment) => segment.startsWith('.'))) {
        if (dotfiles === 'deny') throw new HttpError(403, 'Dotfiles are not served');
        return next();
      }
      target = resolveStaticPath(root, req.path || '/');
      let stat = fs.statSync(target, { throwIfNoEntry: false });
      if (!stat && extensions.length > 0) {
        for (const extension of extensions) {
          const candidate = `${target}.${String(extension).replace(/^\./, '')}`;
          const found = fs.statSync(candidate, { throwIfNoEntry: false });
          if (found && found.isFile()) {
            target = candidate;
            stat = found;
            break;
          }
        }
      }
      if (!stat) {
        if (fallthrough) return next();
        throw new HttpError(404, `Not found: ${req.path}`);
      }
      if (stat.isDirectory()) {
        const hadSlash = String(req.path || '/').endsWith('/');
        if (!hadSlash && settings.redirect !== false) {
          res.statusCode = 301;
          res.setHeader('location', `${req.path}/`);
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          return res.end(`Redirecting to ${req.path}/`);
        }
        let served = false;
        for (const name of index) {
          const candidate = `${target.replace(/\/+$/, '')}/${name}`;
          const found = fs.statSync(candidate, { throwIfNoEntry: false });
          if (found && found.isFile()) {
            target = candidate;
            stat = found;
            served = true;
            break;
          }
        }
        if (!served) {
          if (fallthrough) return next();
          throw new HttpError(404, `No index file in ${req.path}`);
        }
      }
      sendFileResponse(req, res, target, {
        ...settings,
        fs,
        root: '/',
        ranges: settings.ranges,
      });
      return undefined;
    } catch (error) {
      if (error instanceof HttpError) {
        if (fallthrough && error.status === 404) return next();
        return next(error);
      }
      return next(error);
    }
  };
}

/** @param {object} req @param {string|number|undefined} value @returns {number} */
function byteLimit(value) {
  if (value == null) return DEFAULT_LIMIT;
  if (typeof value === 'number') return value;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(String(value));
  if (!match) throw new TypeError(`Invalid body limit: ${value}`);
  const amount = Number(match[1]);
  const unit = (match[2] || 'b').toLowerCase();
  if (unit === 'gb') return amount * 1024 * 1024 * 1024;
  if (unit === 'mb') return amount * 1024 * 1024;
  if (unit === 'kb') return amount * 1024;
  return amount;
}

/** @param {object} req @param {string|string[]|function} type */
function requestTypeMatches(req, type) {
  if (typeof type === 'function') return Boolean(type(req));
  return contentTypeMatches(req.headers['content-type'], type);
}

/** @param {Uint8Array} bytes @param {string} charset */
function decodeBody(bytes, charset) {
  if (charset && charset.toLowerCase() !== 'utf-8' && charset.toLowerCase() !== 'utf8') {
    return latin1Decode(bytes);
  }
  return utf8Decode(bytes);
}

/** @param {object|null} error */
function bodyParseError(error) {
  const wrapped = new HttpError(400, `Invalid JSON body: ${error.message}`, {
    type: 'entity.parse.failed',
    expose: true,
  });
  wrapped.body = error.message;
  return wrapped;
}

/** @param {string} rawName */
function parseBracketKey(rawName) {
  const first = rawName.indexOf('[');
  if (first < 0) return [rawName];
  const base = rawName.slice(0, first);
  const rest = rawName.slice(first);
  const tokens = base ? [base] : [];
  const pattern = /\[([^\]]*)\]/g;
  let match;
  let consumed = 0;
  while ((match = pattern.exec(rest))) {
    if (match.index !== consumed) return [rawName];
    tokens.push(match[1]);
    consumed = match.index + match[0].length;
  }
  return consumed === rest.length ? tokens : [rawName];
}

/** @param {object} target @param {string[]} tokens @param {string} value */
function setBracketValue(target, tokens, value) {
  if (!tokens.length) return;
  for (const token of tokens) {
    if (token === '__proto__' || token === 'constructor' || token === 'prototype') return;
  }
  let object = target;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const last = i === tokens.length - 1;
    if (last) {
      if (token === '' || /^\d+$/.test(token)) {
        if (!Array.isArray(object)) return;
        if (token === '') object.push(value);
        else object[Number(token)] = value;
      } else if (Object.prototype.hasOwnProperty.call(object, token)) {
        const existing = object[token];
        object[token] = Array.isArray(existing) ? [...existing, value] : [existing, value];
      } else {
        object[token] = value;
      }
      return;
    }
    const next = tokens[i + 1];
    const wantsArray = next === '' || /^\d+$/.test(next);
    if (token === '' || /^\d+$/.test(token)) {
      if (!Array.isArray(object)) return;
      if (token === '') {
        const created = object.length;
        object.push(wantsArray ? [] : {});
        object = object[created];
      } else {
        const index = Number(token);
        if (object[index] == null || typeof object[index] !== 'object') {
          object[index] = wantsArray ? [] : {};
        }
        object = object[index];
      }
    } else {
      if (object[token] == null || typeof object[token] !== 'object') {
        object[token] = wantsArray ? [] : {};
      }
      object = object[token];
    }
  }
}

/** @param {string} text @returns {object} */
function parseExtendedUrlencoded(text) {
  const out = {};
  for (const part of text.split('&')) {
    if (!part) continue;
    const equals = part.indexOf('=');
    const rawName = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? '' : part.slice(equals + 1);
    let name;
    let value;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      name = rawName.replace(/\+/g, ' ');
      value = rawValue.replace(/\+/g, ' ');
    }
    setBracketValue(out, parseBracketKey(name), value);
  }
  return out;
}

/** @param {string} kind @param {object} options */
function createBodyParser(kind, options = {}) {
  const limit = byteLimit(options.limit);
  const type = options.type;
  return function bodyParser(req, res, next) {
    if (req._body) return next();
    if (type != null && !requestTypeMatches(req, type)) return next();
    if (type == null) {
      const defaultType = kind === 'json' ? 'application/json'
        : kind === 'urlencoded' ? 'application/x-www-form-urlencoded'
          : kind === 'text' ? 'text/plain' : 'application/octet-stream';
      if (!contentTypeMatches(req.headers['content-type'], defaultType)) return next();
    }
    const bytes = req.rawBody == null ? EMPTY : toBytes(req.rawBody);
    if (bytes.length > limit) {
      return next(new HttpError(413, 'Request body is too large', {
        type: 'entity.too.large',
        expose: true,
      }));
    }
    const contentType = String(req.headers['content-type'] || '');
    const charsetMatch = /charset\s*=\s*([^;]+)/i.exec(contentType);
    const charset = charsetMatch ? charsetMatch[1].trim().toLowerCase() : 'utf-8';
    try {
      if (typeof options.verify === 'function') options.verify(req, res, bytes, charset);
      if (kind === 'json') {
        if (bytes.length === 0) {
          req.body = {};
        } else {
          const text = decodeBody(bytes, charset);
          if (options.strict !== false && !/^\s*[\[{]/.test(text)) {
            throw new Error('JSON body must be an object or array');
          }
          req.body = JSON.parse(text, options.reviver);
        }
      } else if (kind === 'urlencoded') {
        const text = decodeBody(bytes, charset);
        req.body = options.extended === false ? parseQueryString(text) : parseExtendedUrlencoded(text);
      } else if (kind === 'text') {
        req.body = bytes.length === 0 ? '' : decodeBody(bytes, charset || options.defaultCharset || 'utf-8');
      } else {
        req.body = bytes;
      }
      req._body = true;
      next();
    } catch (error) {
      if (error instanceof HttpError) return next(error);
      next(kind === 'json' ? bodyParseError(error) : new HttpError(400, `Invalid ${kind} body`, {
        type: 'entity.parse.failed',
        expose: true,
      }));
    }
  };
}

/** JSON body parser. */
export function json(options) {
  return createBodyParser('json', options);
}

/** URL-encoded body parser. */
export function urlencoded(options = {}) {
  return createBodyParser('urlencoded', options);
}

/** Text body parser. */
export function text(options = {}) {
  return createBodyParser('text', options);
}

/** Raw-bytes body parser. */
export function raw(options = {}) {
  return createBodyParser('raw', options);
}

/** Express-compatible body parser namespace. */
export const bodyParser = Object.freeze({ json, urlencoded, text, raw });

/** Build an HTTP server around an application. */
export function createServer(app, options) {
  return createHttpServer(app, options);
}

const express = createApplication;
express.Router = Router;
express.createRouter = createRouter;
express.createApplication = createApplication;
express.createServer = createServer;
express.json = json;
express.urlencoded = urlencoded;
express.text = text;
express.raw = raw;
express.bodyParser = bodyParser;
express.static = staticFiles;
express.sendFile = sendFileResponse;

export { staticFiles as static };
export default express;


