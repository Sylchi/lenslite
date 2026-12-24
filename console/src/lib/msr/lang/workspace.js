/**
 * Whole-workspace loader.
 *
 * A build reads the source tree exactly once and keeps it in memory as a
 * path -> text Map. Every later stage (preprocessor, parser, codegen) works
 * only against that Map; there is no lazy loading, incremental cache, or
 * per-file stat/read during compilation. The only other I/O a build performs
 * is the single write of the finished output image.
 */

import { basename, dirname, extname, resolve, separator } from '../platform/path.js';
import { cwd } from '../platform/env.js';
import { workspaceExtensions } from './frontends.js';

/** File kinds that participate in compilation. Everything else is ignored. */
const SOURCE_EXTS = workspaceExtensions();

/** Directories that never contain compilation inputs (or are generated). */
const SKIP_DIRS = new Set([
  '.git', '.repo', '.hg', '.svn', '.cache', '.idea', '.gradle',
  'node_modules', 'out', 'tmp', '__pycache__',
]);

/**
 * True when `dir` directly contains a child directory named `name`.
 * @param {string} dir @param {string} name @param {any} fs
 */
function hasChildDir(dir, name, fs) {
  try {
    return fs.statSync(resolve(dir, name)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The filesystem adapter is required only for disk-backed workspaces.
 * In-memory builds pass `sources` or `workspace` and never reach this.
 * @param {any} opts
 */
function requireFs(opts) {
  const fs = opts && opts.fs;
  if (!fs || typeof fs.readdirSync !== 'function' ||
      typeof fs.readFileSync !== 'function' || typeof fs.statSync !== 'function') {
    throw new Error(
      'filesystem workspace requires an fs adapter; pass { sources } or { workspace } ' +
      'for an in-memory build');
  }
  return fs;
}

/**
 * Compute the deepest directory containing every input path.
 * @param {string[]} paths @returns {string}
 */
function commonDir(paths) {
  if (paths.length === 0) return cwd();
  const split = (p) => resolve(p).split(separator()).filter(Boolean);
  let prefix = split(paths[0]).slice(0, -1);
  for (let i = 1; i < paths.length; i++) {
    const parts = split(paths[i]).slice(0, -1);
    let n = 0;
    while (n < prefix.length && n < parts.length && prefix[n] === parts[n]) n++;
    prefix = prefix.slice(0, n);
  }
  return separator() + prefix.join(separator());
}

/**
 * Pick the source-tree root that should be loaded into memory.
 *
 * Starts from the deepest common directory of the inputs and ascends while an
 * ancestor looks like a project root (contains `include/` or `src/`). This is
 * what makes Skia's checkout-root includes (`include/core/SkFoo.h`) resolve
 * when the inputs live under `src/`.
 *
 * When no project marker exists (for example a lone file in a scratch
 * directory), the workspace is the inputs' directory and is loaded shallowly
 * rather than recursively walking an arbitrary ancestor.
 *
 * @param {string[]} paths
 * @param {{fs?: any}} [opts]
 * @returns {{root: string, recursive: boolean}}
 */
export function chooseWorkspace(paths, opts = {}) {
  const common = commonDir(paths);
  const fs = opts.fs;
  let dir = common;
  for (let i = 0; i < 10; i++) {
    if (fs && (hasChildDir(dir, 'include', fs) || hasChildDir(dir, 'src', fs))) {
      return { root: dir, recursive: true };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { root: common, recursive: false };
}

/**
 * Backwards-compatible helper returning just the root directory.
 * @param {string[]} paths @returns {string}
 */
export function chooseWorkspaceRoot(paths, opts) {
  return chooseWorkspace(paths, opts).root;
}

/**
 * Shared include-resolution index over an already-loaded file map:
 * flat basename lookup with `include/` then `src/` priority.
 * @param {Map<string, string>} files
 * @returns {{basenames: Map<string, string>, sources: string[]}}
 */
function indexWorkspace(files) {
  const priority = (p) => {
    if (p.includes(`${separator()}include${separator()}`)) return 0;
    if (p.includes(`${separator()}src${separator()}`)) return 1;
    return 2;
  };
  const sorted = [...files.keys()].sort((a, b) => {
    const d = priority(a) - priority(b);
    return d !== 0 ? d : (a < b ? -1 : a > b ? 1 : 0);
  });
  /** @type {Map<string, string>} */
  const basenames = new Map();
  for (const p of sorted) {
    const name = basename(p);
    if (!basenames.has(name)) basenames.set(name, p);
  }
  return { basenames, sources: sorted };
}

/**
 * An all-in-memory workspace: no filesystem walk, no reads. `sources` is a
 * Map<path, text> (keys are resolved to absolute paths; the paths need not
 * exist on disk) or an array of {name, text}. The preprocessor, parser and
 * codegen see exactly the same shape as `loadWorkspace` output.
 *
 * @param {Map<string, string> | {name: string, text: string}[]} sources
 * @returns {{root: string, files: Map<string, string>, basenames: Map<string, string>,
 *            sources: string[], bytes: number}}
 */
export function memoryWorkspace(sources) {
  // Text inputs stay strings; binary direct-IR inputs (.spv) may arrive as a
  // typed array and must not be coerced through UTF-8.
  const keep = (t) => (t instanceof Uint8Array ? t : String(t));
  const files = sources instanceof Map
    ? new Map([...sources].map(([p, t]) => [resolve(p), keep(t)]))
    : new Map((sources || []).map((s) => [resolve(s.name), keep(s.text)]));
  let bytes = 0;
  for (const t of files.values()) bytes += t.length;
  const { basenames, sources: sorted } = indexWorkspace(files);
  // Root: the deepest common directory of the entries ('/' for none).
  const parts = [...files.keys()].map((p) => p.split(separator()));
  const prefix = parts.length
    ? parts.reduce((a, b) => {
        const n = a.findIndex((v, i) => v !== b[i]);
        return n < 0 ? a : a.slice(0, n);
      })
    : [];
  return { root: separator() + prefix.filter(Boolean).join(separator()), files, basenames, sources: sorted, bytes };
}

/**
 * Load every compilation input under `root` into memory.
 *
 * @param {string} root
 * @param {{extraPaths?: string[], onProgress?: (s: {files: number, bytes: number, elapsedMs: number}) => void,
 *          recursive?: boolean, fs?: any}} [opts]
 * @returns {{root: string, files: Map<string, string>, basenames: Map<string, string>,
 *            sources: string[], bytes: number}}
 */
export function loadWorkspace(root, opts = {}) {
  const fs = requireFs(opts);
  const absRoot = resolve(root);
  /** @type {Map<string, string>} */
  const files = new Map();
  let bytes = 0;

  const t0 = Date.now();
  let lastReport = t0;

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = resolve(dir, ent.name);
      if (ent.isDirectory()) {
        if (!opts.recursive) continue;
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!SOURCE_EXTS.has(extname(ent.name))) continue;
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      files.set(full, text);
      bytes += text.length;
      if (opts.onProgress && Date.now() - lastReport >= 500) {
        lastReport = Date.now();
        opts.onProgress({ files: files.size, bytes, elapsedMs: lastReport - t0 });
      }
    }
  };

  walk(absRoot);

  // Inputs outside the chosen root (mixed builds) still get loaded, once.
  for (const p of opts.extraPaths || []) {
    const abs = resolve(p);
    if (files.has(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    files.set(abs, text);
    bytes += text.length;
  }

  // Flat-include lookup: exact-path resolution is tried first, so this only
  // decides the fallback order. Shared with `memoryWorkspace`.
  const { basenames, sources: sorted } = indexWorkspace(files);

  if (opts.onProgress) {
    opts.onProgress({ files: files.size, bytes, elapsedMs: Date.now() - t0 });
  }

  return { root: absRoot, files, basenames, sources: sorted, bytes };
}
