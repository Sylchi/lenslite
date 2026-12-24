/**
 * Owned `file:` URL helpers.
 *
 * VFS paths are plain strings; the only URL operation the tree needs is the
 * bridge to `import.meta.url`. The Web `URL` parser is part of the language
 * environment, so no ambient module is involved.
 */

/**
 * @param {string|URL} input
 * @returns {string}
 */
export function fileURLToPath(input) {
  const url = typeof input === 'string' ? new URL(input) : input;
  if (!url || url.protocol !== 'file:') {
    throw new TypeError(`fileURLToPath: expected a file: URL, got ${url && url.protocol}`);
  }
  let path = decodeURIComponent(url.pathname);
  // A Windows drive is a path segment on the URL side and a drive on the disk.
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  if (url.host) path = `//${url.host}${path}`;
  return path;
}

/**
 * @param {string} path
 * @returns {URL}
 */
export function pathToFileURL(path) {
  let value = String(path).replace(/\\/g, '/');
  if (!value.startsWith('/')) value = `/${value}`;
  const encoded = value.split('/').map((part) => encodeURIComponent(part)).join('/');
  return new URL(`file://${encoded}`);
}
