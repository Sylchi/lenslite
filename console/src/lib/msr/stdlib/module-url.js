/**
 * Module URL resolution for the served module tree.
 *
 * This is pure string arithmetic over paths and URLs. It resolves relative and
 * root-relative module specifiers against the URL of the importing module, keeps
 * absolute URLs as facts, and refuses to walk above the served root. The owned
 * loader and the static server use the same rules, so a specifier that resolves
 * here always addresses a real served file.
 */

/** @param {string} input */
function normalizePath(input) {
  const text = String(input).replace(/\\/g, '/');
  const parts = [];
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) throw new Error(`module specifier escapes root: ${input}`);
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `/${parts.join('/')}`;
}

/** @param {string} spec */
function isRelativeSpecifier(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');
}

/** @param {string} path */
function hasExtension(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0;
}

/**
 * Resolve a module specifier against a path inside the served tree.
 * @param {string} specifier
 * @param {string} [basePath]
 * @returns {string} an absolute path under `/`
 */
export function resolveModulePath(specifier, basePath = '/') {
  const spec = String(specifier).trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) return spec;
  if (!spec.startsWith('/') && !isRelativeSpecifier(spec)) {
    throw new Error(`bare module specifier is not allowed: ${spec}`);
  }
  if (spec.startsWith('/')) {
    const absolute = normalizePath(spec);
    return hasExtension(absolute) ? absolute : `${absolute}.js`;
  }
  const base = normalizePath(basePath);
  const directory = base.endsWith('/') ? base : `${base.slice(0, base.lastIndexOf('/') + 1)}`;
  const resolved = normalizePath(`${directory}${spec}`);
  return hasExtension(resolved) ? resolved : `${resolved}.js`;
}

/**
 * Resolve a module specifier against a full URL.
 * @param {string} specifier
 * @param {string} [baseUrl]
 * @returns {string} an absolute URL, or a root-relative path when the base has no origin
 */
export function resolveModuleUrl(specifier, baseUrl = '/') {
  const spec = String(specifier).trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) return spec;

  const base = String(baseUrl);
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)([^?#]*)/i.exec(base);
  const origin = match ? match[1] : '';
  const basePath = match ? (match[2] || '/') : base.split('?')[0].split('#')[0];
  const resolved = resolveModulePath(spec, basePath || '/');
  return origin ? `${origin}${resolved}` : resolved;
}

/** @param {string} path */
export function isModulePath(path) {
  return /\.(?:m?js|cjs)$/.test(String(path));
}
