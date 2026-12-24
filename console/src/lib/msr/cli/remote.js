/**
 * CLI glue for remote source inputs.
 *
 * `compile` and `build` accept GitHub URLs anywhere they accept a path. This
 * module turns each URL into an in-memory source map and leaves ordinary paths
 * untouched, so a mixed argument list keeps working.
 *
 * Virtual paths live under `/msr/remote/<owner>/<repo>/...`; they never exist
 * on disk, but the workspace and preprocessor treat them like absolute paths,
 * so relative includes and `#include "..."` resolve inside the snapshot.
 */

import { posix } from '../platform/path.js';
import { isGitHubUrl, fetchGitHub, describeGitHubSource } from '../remote/github.js';
import { env } from '../debug.js';
import { FRONTENDS } from '../lang/frontends.js';

/**
 * Header extensions that belong in the include path but are not translation
 * units when a repository is selected as a whole.
 */
const HEADER_EXT = new Set(['.h', '.hh', '.hpp', '.hxx', '.h++']);

/** Extensions `build` accepts as an explicit source when auto-selecting. */
const BUILD_EXT = new Set(
  FRONTENDS.flatMap((frontend) => frontend.extensions)
    .map((ext) => ext.toLowerCase())
    .filter((ext) => !HEADER_EXT.has(ext)),
);

/** Root virtual path for one repository snapshot. */
export function virtualRoot(source) {
  return `/msr/remote/${source.owner}/${source.repo}`;
}

/**
 * Remote download options from CLI flags and the diagnostic environment.
 * @param {Record<string, string|boolean>} flags
 */
export function remoteOptions(flags) {
  return {
    ref: flags.ref === undefined || flags.ref === true ? undefined : String(flags.ref),
    path: flags.path === undefined || flags.path === true ? undefined : String(flags.path),
    codeloadBase: env('GITHUB_CODELOAD') || undefined,
    token: env('GITHUB_TOKEN') || undefined,
  };
}

/**
 * Resolve every positional input, downloading GitHub URLs into memory.
 *
 * @param {string[]} inputs
 * @param {Record<string, string|boolean>} flags
 * @param {(msg: string) => void} [log]
 * @returns {Promise<{paths: string[], remotes: (import('../remote/github.js').GitHubSource & {virtualRoot: string})[]}>}
 */
export async function resolveSourceInputs(inputs, flags, log = () => {}) {
  const opts = remoteOptions(flags);
  const paths = [];
  const remotes = [];
  for (const input of inputs) {
    if (!isGitHubUrl(input)) {
      paths.push(input);
      continue;
    }
    const source = await fetchGitHub(input, { ...opts, log });
    source.virtualRoot = virtualRoot(source);
    log(`  remote: ${describeGitHubSource(source)} (${source.filesCount} files, ` +
      `${(source.bytes / 1048576).toFixed(2)} MiB, in memory)`);
    const selected = source.subpath;
    paths.push(selected ? `${source.virtualRoot}/${selected}` : source.virtualRoot);
    remotes.push(source);
  }
  return { paths, remotes };
}

/**
 * Slice one snapshot into the tree `compile` should ingest. A selected file
 * narrows the root to its directory; a selected directory becomes the root.
 *
 * @param {import('../remote/github.js').GitHubSource & {virtualRoot: string}} source
 * @param {string} [selected]
 * @returns {{root: string, sources: Map<string, Buffer>, prefix: string}}
 */
export function remoteCompileTree(source, selected = source.subpath) {
  let prefix = String(selected || '').replace(/^\/+|\/+$/g, '');
  if (prefix && source.files.has(prefix)) prefix = posix.dirname(prefix);
  if (prefix === '.') prefix = '';
  const lead = prefix ? `${prefix}/` : '';
  const sources = new Map();
  for (const [rel, data] of source.files) {
    if (lead && !rel.startsWith(lead)) continue;
    sources.set(lead ? rel.slice(lead.length) : rel, data);
  }
  return {
    root: `${source.virtualRoot}${prefix ? `/${prefix}` : ''}`,
    sources,
    prefix,
  };
}

/**
 * Choose the build inputs for one snapshot.
 *
 * A URL that names a file (`/tree/<ref>/src/app.cpp` or `--path src/app.cpp`)
 * selects exactly that file. A URL that names a directory selects every
 * translation unit below it; a bare repository URL selects every translation
 * unit in the snapshot. Headers are never auto-selected, but they remain in
 * the in-memory workspace so includes resolve.
 *
 * @param {import('../remote/github.js').GitHubSource & {virtualRoot: string}} source
 * @param {string} [selected]
 * @returns {{paths: string[], root: string, prefix: string}}
 */
export function remoteBuildSelection(source, selected = source.subpath) {
  const prefix = String(selected || '').replace(/^\/+|\/+$/g, '');
  const lead = prefix ? `${prefix}/` : '';
  const extOf = (path) => {
    const dot = path.lastIndexOf('.');
    return dot > path.lastIndexOf('/') ? path.slice(dot).toLowerCase() : '';
  };

  let paths;
  if (prefix && source.files.has(prefix)) {
    paths = [`${source.virtualRoot}/${prefix}`];
  } else {
    paths = [];
    for (const rel of source.files.keys()) {
      if (lead && !rel.startsWith(lead)) continue;
      if (!BUILD_EXT.has(extOf(rel))) continue;
      paths.push(`${source.virtualRoot}/${rel}`);
    }
  }

  if (!paths.length) {
    const where = prefix ? ` under ${prefix}` : '';
    throw new Error(`no buildable source files${where} in ${source.owner}/${source.repo}`);
  }
  return {
    paths: paths.sort(),
    root: `${source.virtualRoot}${prefix ? `/${prefix}` : ''}`,
    prefix,
  };
}

/**
 * All text files from every snapshot, keyed by virtual absolute path. Passing
 * this as `opts.sources` to a backend keeps the build entirely in memory while
 * still letting the preprocessor resolve headers anywhere in the snapshot.
 *
 * @param {(import('../remote/github.js').GitHubSource & {virtualRoot: string})[]} remotes
 * @returns {Map<string, string>}
 */
export function remoteBuildSources(remotes) {
  const sources = new Map();
  for (const source of remotes) {
    for (const [rel, data] of source.files) {
      if (isBinary(data)) continue;
      sources.set(`${source.virtualRoot}/${rel}`, data.toString('utf8'));
    }
  }
  return sources;
}

/**
 * Heuristic binary check: a NUL byte in the first 8 KiB. Generated source
 * files and headers are text; images, archives and object files are not.
 * @param {Buffer} data
 */
function isBinary(data) {
  return data.subarray(0, Math.min(data.length, 8192)).includes(0);
}
