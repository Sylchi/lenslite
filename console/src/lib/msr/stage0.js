/**
 * Portable stage-0 orchestration.
 *
 * Everything here is environment-neutral: it consumes an in-memory scan,
 * parses build files, scans source declarations, resolves the graph and can
 * encode a complete image. The only filesystem/git work lives in the Node
 * wrappers (`compiler.ms`, `scan.ms`, `image.ms`).
 */

import { parseBlueprint } from './bp.js';
import { scanSource, scanProto } from './src.js';
import { resolveGraph } from './resolve.js';
import { StrTab } from './format.js';
import { encodeImage } from './image-core.js';
import { scanSources } from './scan-core.js';
import { VERSION } from './version.js';
import { toBytes, utf8Decode } from './stdlib/bytes.js';

const TOOL = 'msr';

/**
 * Decode text from the byte shapes used by the scanner.
 * @param {Uint8Array|ArrayBuffer|string|null|undefined} data
 * @returns {string}
 */
export function textOf(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data;
  return utf8Decode(toBytes(data));
}

/**
 * Extract the `package` attribute from an AndroidManifest.xml buffer.
 * @param {Uint8Array|string} data
 * @returns {string}
 */
export function manifestPackage(data) {
  const text = textOf(data).slice(0, 65536);
  const m = /\bpackage\s*=\s*"([^"]+)"/.exec(text);
  return m ? m[1] : '';
}

/**
 * Parse every `Android.bp` file in a scan.
 * @param {import('./scan.ms').RepoScan} scan
 * @returns {{ bpFiles: {file: string, modules: any[], errors: any[], vars: any}[], bpParseErrors: number }}
 */
export function scanBuildFiles(scan) {
  const bpFiles = [];
  let bpParseErrors = 0;
  for (const f of scan.files) {
    if (f.ext !== '.bp' || !f.data) continue;
    const parsed = parseBlueprint(textOf(f.data), f.rel);
    bpParseErrors += parsed.errors.length;
    bpFiles.push({
      file: f.rel,
      modules: parsed.modules,
      errors: parsed.errors,
      vars: parsed.vars,
    });
  }
  return { bpFiles, bpParseErrors };
}

/**
 * Scan Java/Kotlin/AIDL/proto declarations and Android manifests.
 * @param {import('./scan.ms').RepoScan} scan
 * @returns {{ srcInfo: Map<number, any>, manifests: number, manifestWithPackage: number }}
 */
export function scanDeclarations(scan) {
  const srcInfo = new Map();
  let manifests = 0;
  let manifestWithPackage = 0;
  for (const f of scan.files) {
    if (!f.data || !f.text) continue;
    if (f.manifest) {
      manifests++;
      if (manifestPackage(f.data)) manifestWithPackage++;
      continue;
    }
    let info = null;
    if (f.ext === '.java') info = scanSource(textOf(f.data), 'java');
    else if (f.ext === '.kt') info = scanSource(textOf(f.data), 'kotlin');
    else if (f.ext === '.aidl') info = scanSource(textOf(f.data), 'aidl');
    else if (f.ext === '.proto') info = scanProto(textOf(f.data));
    if (info) srcInfo.set(f.id, info);
  }
  return { srcInfo, manifests, manifestWithPackage };
}

/**
 * Stage 1 + 2 of the pipeline over an already-materialised scan: parse build
 * files, scan declarations and resolve the graph.
 *
 * @param {import('./scan.ms').RepoScan} scan
 * @param {{ repoPrefix?: string }} [opts]
 */
export function analyzeScan(scan, opts = {}) {
  const { bpFiles, bpParseErrors } = scanBuildFiles(scan);
  const { srcInfo, manifests, manifestWithPackage } = scanDeclarations(scan);
  const graph = resolveGraph(scan, bpFiles, srcInfo, {
    repoPrefix: opts.repoPrefix || 'frameworks/base',
  });
  return { bpFiles, bpParseErrors, srcInfo, manifests, manifestWithPackage, graph };
}

/**
 * Build the image metadata record.
 *
 * @param {import('./scan.ms').RepoScan} scan
 * @param {any} graph
 * @param {ReturnType<typeof analyzeScan>} analysis
 * @param {{ root?: string, git?: string, builtAt?: string,
 *           tool?: string, version?: string }} [opts]
 */
export function buildMetadata(scan, graph, analysis, opts = {}) {
  const { srcInfo, bpFiles, bpParseErrors, manifests, manifestWithPackage } = analysis;
  return {
    tool: opts.tool || TOOL,
    version: opts.version || VERSION,
    format: 1,
    root: opts.root || scan.root,
    git: opts.git || '',
    builtAt: opts.builtAt || new Date().toISOString(),
    counts: {
      files: scan.files.length,
      bytes: scan.totalBytes,
      modules: graph.modules.length,
      edges:
        graph.moduleEdges.length +
        graph.moduleFileEdges.length +
        graph.fileEdges.length +
        graph.pkgEdges.length,
      packages: graph.packages.length,
      sources: srcInfo.size,
      manifests,
      manifestsWithPackage: manifestWithPackage,
      bpFiles: bpFiles.length,
      bpParseErrors,
    },
    graph: graph.stats,
    byExt: Object.fromEntries(
      Object.entries(scan.byExt).sort((a, b) => b[1].bytes - a[1].bytes),
    ),
  };
}

/**
 * Run the complete stage-0 pipeline over a scan and encode the image in
 * memory. This is the browser path; the Node CLI uses `analyzeScan` +
 * `writeImage` to stream instead.
 *
 * @param {import('./scan.ms').RepoScan} scan
 * @param {{ root?: string, git?: string, builtAt?: string, tool?: string,
 *           version?: string, repoPrefix?: string }} [opts]
 * @returns {{
 *   scan: import('./scan.ms').RepoScan,
 *   graph: any,
 *   srcInfo: Map<number, any>,
 *   bpFiles: any[],
 *   bpParseErrors: number,
 *   manifests: number,
 *   manifestWithPackage: number,
 *   meta: Record<string, any>,
 *   image: Uint8Array,
 *   written: { bytes: number, blobBytes: number, deduped: number,
 *              sections: Record<string, any>, sha1: string },
 * }}
 */
export function compileScan(scan, opts = {}) {
  const analysis = analyzeScan(scan, opts);
  const strtab = new StrTab();
  const meta = buildMetadata(scan, analysis.graph, analysis, opts);
  const encoded = encodeImage({
    scan,
    graph: analysis.graph,
    strtab,
    meta,
    srcInfo: analysis.srcInfo,
  });
  return {
    scan,
    graph: analysis.graph,
    srcInfo: analysis.srcInfo,
    bpFiles: analysis.bpFiles,
    bpParseErrors: analysis.bpParseErrors,
    manifests: analysis.manifests,
    manifestWithPackage: analysis.manifestWithPackage,
    meta,
    image: encoded.image,
    written: {
      bytes: encoded.bytes,
      blobBytes: encoded.blobBytes,
      deduped: encoded.deduped,
      sections: encoded.sections,
      sha1: encoded.sha1,
    },
  };
}

/**
 * Ingest an in-memory source map and produce image bytes. Nothing touches the
 * filesystem, which keeps GitHub snapshots and browser builds disk-free.
 *
 * @param {string} root virtual root label
 * @param {Map<string, any>|Record<string, any>} sources
 * @param {{ keepContent?: boolean, root?: string, git?: string,
 *           builtAt?: string, tool?: string,
 *           version?: string, repoPrefix?: string }} [opts]
 */
export function compileSources(root, sources, opts = {}) {
  const scan = scanSources(root, sources, {
    keepContent: opts.keepContent !== false,
  });
  return compileScan(scan, { ...opts, root: opts.root || root });
}
