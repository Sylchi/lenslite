/**
 * Portable stage-0 scan core.
 *
 * The filesystem walk lives in `scan.ms` (disk-backed); this module classifies
 * already-materialised entries and handles in-memory source maps. It is shared
 * by the disk scanner and the browser compile entry.
 */

import { extname, join } from './platform/path.js';
import { digest64, sha1, sha1Hex } from './stdlib/hash.js';

/** Extensions we always treat as text. */
const TEXT_EXT = new Set([
  '.java', '.kt', '.kts', '.bp', '.mk', '.aidl', '.proto', '.xml', '.json',
  '.txt', '.md', '.aconfig', '.kl', '.s', '.cc', '.cpp', '.c', '.h', '.hpp',
  '.rs', '.go', '.py', '.sh', '.bat', '.ps1', '.html', '.css', '.js', '.mjs',
  '.ts', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties',
  '.rc', '.te', '.tidy', '.pro', '.map', '.gradle', '.csv', '.gitignore',
]);

/** Extensions we treat as compilable/parseable source. */
const SOURCE_EXT = new Set([
  '.java', '.kt', '.aidl', '.proto', '.bp', '.cc', '.cpp', '.c', '.h', '.hpp',
  '.rs', '.s',
]);

const EMPTY = new Uint8Array(0);

/**
 * Decide text vs binary without external tools.
 * @param {Uint8Array|null} b
 * @param {string} ext
 * @returns {boolean}
 */
export function sniffText(b, ext) {
  if (!b || b.length === 0) return true;
  if (TEXT_EXT.has(ext)) {
    // Reject files that claim a text extension but contain NULs.
    const n = Math.min(b.length, 8192);
    for (let i = 0; i < n; i++) if (b[i] === 0) return false;
    return true;
  }
  const n = Math.min(b.length, 4096);
  for (let i = 0; i < n; i++) if (b[i] === 0) return false;
  return true;
}

/**
 * Convert a source-map value to bytes without requiring a Buffer global.
 * @param {Uint8Array|ArrayBuffer|string|number[]|null|undefined} value
 * @returns {Uint8Array}
 */
export function toBytes(value) {
  if (value == null) return EMPTY;
  if (typeof value === 'string') {
    if (typeof Buffer !== 'undefined') return Buffer.from(value, 'utf8');
    return new TextEncoder().encode(value);
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return Uint8Array.from(value);
}

/**
 * @typedef {Object} ScanInput
 * @property {string} rel
 * @property {string} abs
 * @property {string} [ext]
 * @property {Uint8Array|null} data
 * @property {number} mtimeMs
 * @property {number} mode
 * @property {boolean} symlink
 * @property {boolean} broken
 */

/**
 * Classify already-read entries into the shape `resolveGraph`/`writeImage`
 * consume. Shared by the filesystem walk and in-memory snapshots.
 *
 * @param {string} root
 * @param {ScanInput[]} entries
 * @param {boolean} keepContent
 * @returns {import('./scan.ms').RepoScan}
 */
export function classify(root, entries, keepContent) {
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  /** @type {import('./scan.ms').FileEntry[]} */
  const files = new Array(entries.length);
  const byPath = new Map();
  /** @type {Record<string, {files: number, bytes: number}>} */
  const byExt = {};
  let totalBytes = 0;

  for (let i = 0; i < entries.length; i++) {
    const input = entries[i];
    const { rel } = input;
    const ext = input.ext ?? extname(rel).toLowerCase();
    const data = keepContent ? input.data : null;

    const digest = sha1(data && data.length ? data : EMPTY);
    const size = data ? data.length : 0;
    const text = !input.broken && sniffText(data, ext);

    /** @type {import('./scan.ms').FileEntry} */
    const entry = {
      id: i,
      rel,
      abs: input.abs,
      ext,
      size,
      data,
      hash: sha1Hex(digest),
      hash64: digest64(digest),
      mtimeMs: input.mtimeMs || 0,
      mode: input.mode || 0,
      text,
      source: SOURCE_EXT.has(ext) && text,
      symlink: input.symlink,
      broken: input.broken,
      manifest: rel.endsWith('AndroidManifest.xml'),
    };

    files[i] = entry;
    byPath.set(rel, i);
    totalBytes += size;

    const bucket = (byExt[ext] ||= { files: 0, bytes: 0 });
    bucket.files++;
    bucket.bytes += size;
  }

  return { root, files, byPath, totalBytes, byExt, stats: { dirs: 0, symlinks: 0, broken: 0 } };
}

/**
 * Ingest an in-memory source map (`rel -> bytes|string`) without touching the
 * filesystem. The map is already the source stream.
 *
 * @param {string} root virtual root label
 * @param {Map<string, Uint8Array|ArrayBuffer|string>|Record<string, any>} sources
 * @param {{ keepContent?: boolean }} [opts]
 * @returns {import('./scan.ms').RepoScan}
 */
export function scanSources(root, sources, opts = {}) {
  /** @type {ScanInput[]} */
  const entries = [];
  const iterable = sources instanceof Map ? sources : Object.entries(sources || {});
  for (const [raw, value] of iterable) {
    const rel = String(raw).replace(/\\/g, '/').replace(/^\.?\//, '');
    entries.push({
      rel,
      abs: join(root, rel),
      data: toBytes(value),
      mtimeMs: 0,
      mode: 0o644,
      symlink: false,
      broken: false,
    });
  }
  return classify(root, entries, opts.keepContent !== false);
}

export { TEXT_EXT, SOURCE_EXT };
