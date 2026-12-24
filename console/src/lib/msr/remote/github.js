/**
 * GitHub source input: resolve a repository URL to an in-memory source map.
 *
 * `msr compile`/`build` normally read a directory or file path. This module
 * lets the same commands accept `https://github.com/<owner>/<repo>` instead:
 *
 *   1. parse the URL (optional `/tree/<ref>/<subpath>`);
 *   2. download `codeload.github.com/<owner>/<repo>/tar.gz/<ref>` with the
 *      owned `fetch` capability (no git, no npm package, no archive tool);
 *   3. extract the tar.gz in-process into `Map<repo-relative path, Buffer>`.
 *
 * Nothing is written to disk. The archive is the source snapshot for the
 * latest commit of the requested ref (GitHub's `HEAD` by default), which is
 * the shallow-clone shape: one commit, no history, no `.git` directory.
 *
 * Extraction is deliberately conservative: absolute paths, `..` segments,
 * symlinks, hardlinks and device nodes are rejected or skipped. A source tree
 * is data, never executable content chosen by the archive.
 *
 * Nothing here is in the default build path for local inputs; it only runs
 * when the user supplies a GitHub URL.
 */

import { gunzipSync } from '../platform/zlib.js';
import { URL as OwnedURL } from '../platform/url-class.js';
import { requireCapability } from '../platform/capabilities.js';
import { concatBytes } from '../stdlib/bytes.js';

const CODELOAD = 'https://codeload.github.com';
const USER_AGENT = 'msr (+https://github.com/)';

/**
 * @typedef {Object} GitHubSource
 * @property {string} owner
 * @property {string} repo
 * @property {string} ref
 * @property {string} subpath
 * @property {string} url          canonical web URL
 * @property {Map<string, Buffer>} files  repo-relative path -> bytes
 * @property {number} filesCount
 * @property {number} bytes
 * @property {number} skipped
 */

/** @param {string} input @returns {boolean} */
export function isGitHubUrl(input) {
  return parseGitHubUrl(input) !== null;
}

/**
 * Parse the supported GitHub URL shapes:
 *
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   https://github.com/owner/repo/tree/<ref>/<subpath>
 *   https://github.com/owner/repo/commit/<sha>
 *   git@github.com:owner/repo.git
 *   github.com/owner/repo
 *
 * A ref containing `/` is ambiguous inside `/tree/`; pass `--ref` for those.
 *
 * @param {string} input
 * @returns {{owner: string, repo: string, ref: string|null, subpath: string, url: string}|null}
 */
export function parseGitHubUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  let text = input.trim();
  if (/^git@github\.com:/i.test(text)) {
    text = `https://github.com/${text.replace(/^git@github\.com:/i, '')}`;
  } else if (/^github\.com\//i.test(text)) {
    text = `https://${text}`;
  }
  let parsed;
  try {
    parsed = new OwnedURL(text);
  } catch {
    return null;
  }
  if (!/^(www\.)?github\.com$/i.test(parsed.hostname)) return null;
  const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;

  let ref = null;
  let subpath = '';
  if (parts[2] === 'tree' && parts[3]) {
    ref = parts[3];
    subpath = parts.slice(4).join('/');
  } else if (parts[2] === 'commit' && parts[3]) {
    ref = parts[3];
  }

  const canonical = `https://github.com/${owner}/${repo}` +
    (ref ? `/tree/${ref}${subpath ? `/${subpath}` : ''}` : '');
  return { owner, repo, ref, subpath, url: canonical };
}

/**
 * Map a GitHub file page to the raw bytes behind it.
 *
 * Document navigation starts with a `github.com/.../blob/...` URL; the renderer
 * needs the file bytes, not GitHub's application shell. The raw host is still
 * part of GitHub and is reached through the same owned fetch. Other URLs pass
 * through unchanged.
 *
 * @param {string} input
 * @returns {string}
 */
export function githubRawUrl(input) {
  let text = String(input ?? '').trim();
  if (/^github\.com\//i.test(text)) text = `https://${text}`;
  let parsed;
  try {
    parsed = new OwnedURL(text);
  } catch {
    return text;
  }
  if (!/^(www\.)?github\.com$/i.test(parsed.hostname)) return text;

  let parts;
  try {
    parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return text;
  }
  if (parts.length < 5 || (parts[2] !== 'blob' && parts[2] !== 'raw')) return text;
  const [owner, repo, , ref, ...path] = parts;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || !ref) {
    return text;
  }
  const rawPath = [owner, repo, ref, ...path].map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${rawPath}${parsed.search || ''}`;
}

/** Encode a ref without losing `/` separators. @param {string} ref */
function encodeRef(ref) {
  return ref.split('/').map(encodeURIComponent).join('/');
}

/**
 * Download a repository snapshot into memory.
 *
 * @param {string} input
 * @param {{
 *   ref?: string, path?: string, codeloadBase?: string, token?: string,
 *   fetch?: typeof fetch, log?: (msg: string) => void,
 * }} [opts]
 * @returns {Promise<GitHubSource>}
 */
export async function fetchGitHub(input, opts = {}) {
  const parsed = parseGitHubUrl(input);
  if (!parsed) throw new Error(`not a GitHub URL: ${input}`);
  const ref = String(opts.ref || parsed.ref || 'HEAD');
  const subpath = String(opts.path || parsed.subpath || '').replace(/^\/+|\/+$/g, '');
  const base = String(opts.codeloadBase || CODELOAD).replace(/\/+$/, '');
  const archiveUrl = `${base}/${parsed.owner}/${parsed.repo}/tar.gz/${encodeRef(ref)}`;
  const token = opts.token;
  const doFetch = opts.fetch || requireCapability('fetch');
  if (typeof doFetch !== 'function') {
    throw new Error('fetchGitHub requires an owned fetch capability');
  }
  const headers = { 'user-agent': USER_AGENT, accept: 'application/x-gzip' };
  if (token) headers.authorization = `Bearer ${token}`;

  opts.log?.(`  fetch: ${archiveUrl}`);
  const res = await doFetch(archiveUrl, { headers, redirect: 'follow' });
  if (!res.ok) {
    throw new Error(
      `GitHub download failed: HTTP ${res.status} ${res.statusText} for ${archiveUrl}`,
    );
  }

  const extracted = await readTarGz(new Uint8Array(await res.arrayBuffer()));
  let bytes = 0;
  for (const data of extracted.files.values()) bytes += data.length;

  return {
    ...parsed,
    ref,
    subpath,
    files: extracted.files,
    filesCount: extracted.files.size,
    bytes,
    skipped: extracted.skipped,
  };
}

// ---------------------------------------------------------------------- tar

const BLOCK = 512;

/** Async reader that turns a byte stream into exact-size reads. */
class ByteReader {
  /** @param {AsyncIterable<Buffer|Uint8Array>|Iterable<Buffer|Uint8Array>} source */
  constructor(source) {
    this.iterator = source[Symbol.asyncIterator]
      ? source[Symbol.asyncIterator]()
      : source[Symbol.iterator]();
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0);
    this.done = false;
  }

  /** @returns {Promise<boolean>} */
  async fill() {
    while (!this.done) {
      const { value, done } = await this.iterator.next();
      if (done) {
        this.done = true;
        return false;
      }
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      return true;
    }
    return false;
  }

  /** @param {number} n @returns {Promise<Buffer>} */
  async read(n) {
    while (this.buffer.length < n && !this.done) await this.fill();
    const take = Math.min(n, this.buffer.length);
    const out = this.buffer.subarray(0, take);
    this.buffer = this.buffer.subarray(take);
    return out;
  }
}

/** @param {Buffer} field */
function tarNumber(field) {
  // GNU base-256 encoding for large values.
  if (field[0] & 0x80) {
    let value = BigInt(field[0] & 0x7f);
    for (let i = 1; i < field.length; i++) value = value * 256n + BigInt(field[i]);
    return Number(value);
  }
  const text = field.toString('utf8').replace(/\0.*$/s, '').trim();
  return text ? parseInt(text, 8) : 0;
}

/** @param {Buffer} block */
function tarString(block, start, length) {
  return block.toString('utf8', start, start + length).replace(/\0.*$/s, '');
}

/**
 * Parse one 512-byte tar header.
 * @param {Buffer} block
 * @returns {{name: string, mode: number, size: number, type: string, linkname: string}|null}
 */
function parseTarHeader(block) {
  const name = tarString(block, 0, 100);
  const prefix = tarString(block, 345, 155);
  const fullName = prefix ? `${prefix}/${name}` : name;
  if (!fullName) return null;
  return {
    name: fullName,
    mode: tarNumber(block.subarray(100, 108)),
    size: tarNumber(block.subarray(124, 136)),
    type: String.fromCharCode(block[156] || 0x30),
    linkname: tarString(block, 157, 100),
  };
}

/** @param {Buffer} data */
function parsePax(data) {
  /** @type {Record<string,string>} */
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(data.toString('utf8', offset, space));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return out;
}

/**
 * Strip the single top-level directory GitHub adds, validate the remainder and
 * return a POSIX-relative path. Throws on traversal or absolute paths.
 * @param {string} name @param {boolean} stripRoot
 */
function safeRelative(name, stripRoot) {
  const slash = name.replace(/\\/g, '/');
  if (slash.startsWith('/') || /^[A-Za-z]:\//.test(slash)) {
    throw new Error(`absolute tar path: ${name}`);
  }
  const parts = [];
  for (const part of slash.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error(`unsafe tar path: ${name}`);
    if (part.includes('\0')) throw new Error('unsafe tar path: NUL byte');
    parts.push(part);
  }
  if (stripRoot && parts.length) parts.shift();
  return parts.join('/');
}

const padLength = (size) => (BLOCK - (size % BLOCK)) % BLOCK;

/**
 * Read a tar.gz archive into a path -> bytes map.
 *
 * @param {Buffer|Uint8Array|AsyncIterable<Buffer|Uint8Array>} source
 * @param {{stripRoot?: boolean}} [opts]
 * @returns {Promise<{files: Map<string, Buffer>, dirs: number, skipped: number}>}
 */
export async function readTarGz(source, opts = {}) {
  const stripRoot = opts.stripRoot !== false;
  /** @type {Map<string, Buffer>} */
  const files = new Map();

  let reader;
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
    reader = new ByteReader([gunzipSync(source)]);
  } else if (source && typeof source.getReader === 'function') {
    // A web ReadableStream; collect it before inflating because the tar
    // reader needs random access to the whole archive anyway.
    const chunks = [];
    const streamReader = source.getReader();
    for (;;) {
      const { done, value } = await streamReader.read();
      if (done) break;
      chunks.push(value);
    }
    reader = new ByteReader([gunzipSync(concatBytes(...chunks))]);
  } else if (source && typeof source[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of source) chunks.push(chunk);
    reader = new ByteReader([gunzipSync(concatBytes(...chunks))]);
  } else if (source && typeof source.pipe === 'function') {
    // Fall back to a Node-style readable. `gunzipSync` still drives the
    // decompression; only collection is stream-specific.
    const chunks = [];
    await new Promise((resolve, reject) => {
      source.on('data', (chunk) => chunks.push(chunk));
      source.once('end', resolve);
      source.once('error', reject);
    });
    reader = new ByteReader([gunzipSync(concatBytes(...chunks))]);
  } else {
    reader = new ByteReader(source);
  }

  let dirs = 0;
  let skipped = 0;
  /** @type {Record<string,string>} */
  let pax = {};
  let longName = null;

  for (;;) {
    const header = await reader.read(BLOCK);
    if (header.length === 0) break;
    if (header.length < BLOCK) throw new Error('truncated tar header');
    if (header.every((byte) => byte === 0)) break;

    const entry = parseTarHeader(header);
    if (!entry) break;
    let { name, size, type } = entry;
    if (pax.path) name = pax.path;
    if (pax.size) size = Number(pax.size);
    if (longName) name = longName;

    if (type === 'x' || type === 'g') {
      const data = await reader.read(size);
      if (data.length < size) throw new Error('truncated tar extended header');
      await reader.read(padLength(size));
      if (type === 'x') pax = parsePax(data);
      continue;
    }
    if (type === 'L') {
      const data = await reader.read(size);
      if (data.length < size) throw new Error('truncated GNU long name');
      await reader.read(padLength(size));
      longName = data.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'K') {
      await reader.read(size + padLength(size));
      continue;
    }

    const rel = safeRelative(name, stripRoot);
    if (type === '5' || rel.endsWith('/')) {
      if (rel) dirs++;
      await reader.read(padLength(size));
    } else if (type === '0' || type === '\0' || type === '7') {
      const data = await reader.read(size);
      if (data.length < size) throw new Error(`truncated tar entry: ${name}`);
      await reader.read(padLength(size));
      if (rel) files.set(rel, data);
      else skipped++;
    } else {
      // Symlinks, hardlinks, character/block devices and FIFOs are not source
      // files, so they are dropped rather than recreated.
      await reader.read(size + padLength(size));
      skipped++;
    }

    pax = {};
    longName = null;
  }

  return { files, dirs, skipped };
}

/** Human-readable label for logs. @param {GitHubSource} source */
export function describeGitHubSource(source) {
  const ref = source.ref ? `@${source.ref}` : '';
  return `${source.owner}/${source.repo}${ref}`;
}
