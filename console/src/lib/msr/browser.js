/**
 * Owned module-graph entry point.
 *
 * This is the public graph served from `/lib/browser.js` by our own static
 * server and loaded by our own module runtime. It installs owned byte/process
 * shims and reaches every compiler module through relative imports. Nothing in
 * this graph needs a foreign loader, a compiled runtime or an ambient module
 * authority: the source is ours, the transport is owned TCP/IP, and resolution
 * stays inside the served tree.
 *
 * Typical use:
 *
 *   import { buildInMemory, downloadElf, compileInMemory, downloadImage }
 *     from './lib/browser.js';
 *
 *   const sources = new Map([
 *     ['src/main.cpp', 'int main() { return 0; }'],
 *   ]);
 *   const { bytes } = await buildInMemory(sources, { target: 'x86_64' });
 *   downloadElf(bytes, 'app.elf');
 *
 *   const tree = await compileInMemory(sources, { root: '/src' });
 *   downloadImage(tree.bytes, 'tree.msr.img');
 *
 * Neither entry touches the filesystem or writes an artifact; both return the
 * finished bytes to the caller.
 */

import './platform/browser-globals.js';
import { installOwnedModules } from './platform/owned-modules.js';
import { installRequire } from './runtime/require.js';
import { frontendFor } from './lang/frontends.js';

// The browser has no CommonJS loader, so the owned registry is the only
// `require`. Registering is explicit and has no effect on the lexer/parser;
// installing the global is what makes `require('crypto')` work in a module
// that was written for a machine runtime.
installOwnedModules();
installRequire();

/** Header extensions stay in the workspace but are not build inputs. */
const HEADER_EXT = new Set(['.h', '.hh', '.hpp', '.hxx', '.h++']);

/** Directories that never contain build inputs. */
const SKIP_DIRS = new Set([
  '.git', '.repo', '.hg', '.svn', '.cache', '.idea', '.gradle',
  'node_modules', 'out', '__pycache__',
]);

/** @param {string} path */
function isHeader(path) {
  const slash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  return dot > slash && HEADER_EXT.has(path.slice(dot).toLowerCase());
}

/** @param {string} path */
function inSkippedDir(path) {
  return path.split('/').some((part) => SKIP_DIRS.has(part));
}

/**
 * Choose translation units from a source map. Headers and unknown extensions
 * are kept for includes but not compiled on their own.
 *
 * @param {Map<string, any>} files
 * @returns {string[]}
 */
export function selectSources(files) {
  const out = [];
  for (const path of files.keys()) {
    if (inSkippedDir(path)) continue;
    if (!frontendFor(path)) continue;
    if (isHeader(path)) continue;
    out.push(path);
  }
  return out.sort();
}

/**
 * Normalise the accepted source shapes into a Map.
 * @param {Map<string, any>|Record<string, any>|{name: string, text: any}[]} sources
 * @returns {Map<string, any>}
 */
export function toSourceMap(sources) {
  if (sources instanceof Map) return new Map(sources);
  if (Array.isArray(sources)) {
    return new Map(sources.map((entry) => [entry.name, entry.text]));
  }
  if (sources && typeof sources === 'object') return new Map(Object.entries(sources));
  throw new TypeError('sources must be a Map, object or {name,text}[]');
}

/**
 * Load and configure one target. The imports are deliberately dynamic so the
 * byte/process shims are installed before any encoder module evaluates.
 * @param {string} target
 */
async function backendFor(target) {
  if (target === 'x86_64' || target === 'x86-64' || target === 'amd64') {
    const [{ createBackend }, { generate }, { writerFor, TEXT_BASE }, { TARGETS }] =
      await Promise.all([
        import('./lang/build.js'),
        import('./x86_64/codegen.js'),
        import('./lang/elf.js'),
        import('./target/index.js'),
      ]);
    return { id: 'x86_64', build: createBackend({
      target: 'x86_64',
      generate,
      writeElf64: writerFor(TARGETS.x86_64.elfMachine),
      textBase: TEXT_BASE,
      machine: TARGETS.x86_64.elfMachine,
      relocatable: true,
    }).build, kind: 'elf' };
  }
  if (target === 'aarch64' || target === 'arm64') {
    const [{ createBackend }, { generate }, { writerFor, TEXT_BASE }, { TARGETS }] =
      await Promise.all([
        import('./lang/build.js'),
        import('./a64/codegen.js'),
        import('./lang/elf.js'),
        import('./target/index.js'),
      ]);
    return { id: 'aarch64', build: createBackend({
      target: 'aarch64',
      generate,
      writeElf64: writerFor(TARGETS.aarch64.elfMachine),
      textBase: TEXT_BASE,
      machine: TARGETS.aarch64.elfMachine,
      relocatable: true,
    }).build, kind: 'elf' };
  }
  if (target === 'wasm32' || target === 'wasm32-wasi') {
    const { build } = await import('./wasm/build.js');
    return { id: target, build, kind: 'wasm' };
  }
  throw new Error(`unknown browser target: ${target}`);
}

/**
 * Compile an in-memory source tree.
 *
 * @param {Map<string, any>|Record<string, any>|{name: string, text: any}[]} sources
 * @param {{target?: string, paths?: string[], entryName?: string,
 *          includeDirs?: string[], defines?: Record<string, string|number>,
 *          permissive?: boolean, kernel?: boolean, wasi?: boolean,
 *          progress?: boolean|Function}} [opts]
 * @returns {Promise<{bytes: Uint8Array, artifact: Uint8Array, kind: string,
 *                    target: string, program: any, gen: any}>}
 */
export async function buildInMemory(sources, opts = {}) {
  const files = toSourceMap(sources);
  const paths = opts.paths ? [...opts.paths] : selectSources(files);
  if (paths.length === 0) {
    throw new Error('buildInMemory: no translation units selected; pass opts.paths ' +
      'or include a .c/.cpp/.java/.kt/.rs file');
  }
  const target = opts.target || 'x86_64';
  const backend = await backendFor(target);
  const result = backend.build(paths, { ...opts, sources: files });
  const artifact = backend.kind === 'wasm' ? result.wasm : result.elf;
  if (!artifact) throw new Error(`buildInMemory: ${target} produced no ${backend.kind} artifact`);
  const bytes = artifact instanceof Uint8Array
    ? new Uint8Array(artifact.buffer, artifact.byteOffset, artifact.byteLength)
    : Uint8Array.from(artifact);
  return { ...result, bytes, artifact: bytes, kind: backend.kind, target: backend.id };
}

/**
 * Compile an in-memory source tree into a stage-0 `.msr.img` byte image.
 *
 * This is the browser counterpart of `msr compile`: it scans the supplied
 * files, parses build files, resolves the graph and seals the image entirely
 * in memory. No `node:*` module participates.
 *
 * @param {Map<string, any>|Record<string, any>|{name: string, text: any}[]} sources
 * @param {{root?: string, keepContent?: boolean, repoPrefix?: string,
 *          git?: string, builtAt?: string, tool?: string,
 *          version?: string}} [opts]
 * @returns {Promise<{bytes: Uint8Array, image: Uint8Array, kind: 'image',
 *                    sha1: string, scan: any, graph: any, meta: any,
 *                    written: any}>}
 */
export async function compileInMemory(sources, opts = {}) {
  const files = toSourceMap(sources);
  if (files.size === 0) throw new Error('compileInMemory: source map is empty');
  const root = opts.root || '/';
  const { compileSources } = await import('./stage0.js');
  const result = compileSources(root, files, opts);
  const bytes = result.image instanceof Uint8Array
    ? new Uint8Array(result.image.buffer, result.image.byteOffset, result.image.byteLength)
    : Uint8Array.from(result.image);
  return { ...result, image: bytes, bytes, kind: 'image', sha1: result.written.sha1 };
}

/**
 * Trigger a browser download without requiring Node. Returns `false` when no
 * DOM is present (for example when the same module runs under Node).
 *
 * @param {Uint8Array} bytes
 * @param {string} filename
 * @param {string} mime
 * @returns {boolean}
 */
function downloadBytes(bytes, filename, mime) {
  const doc = globalThis.document;
  const urlApi = globalThis.URL;
  if (!doc || !urlApi || typeof urlApi.createObjectURL !== 'function') return false;
  const blob = new Blob([bytes], { type: mime });
  const url = urlApi.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  urlApi.revokeObjectURL(url);
  return true;
}

/**
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @param {string} [mime]
 * @returns {boolean}
 */
export function downloadElf(bytes, filename = 'a.out', mime = 'application/x-executable') {
  return downloadBytes(bytes, filename, mime);
}

/**
 * Download a stage-0 image produced by `compileInMemory`.
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @param {string} [mime]
 * @returns {boolean}
 */
export function downloadImage(bytes, filename = 'tree.msr.img', mime = 'application/octet-stream') {
  return downloadBytes(bytes, filename, mime);
}
