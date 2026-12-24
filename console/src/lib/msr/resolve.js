/**
 * Stage 1: graph resolution.
 *
 * Turns the flat file table, parsed Android.bp modules and scanned source
 * declarations into a resolved graph:
 *
 *   module --depends-->  module     (deps, *_libs, defaults, ...)
 *   module --source--->  file       (srcs / hdrs, globs expanded once)
 *   file   --import--->  file       (resolved Java/Kotlin/AIDL import)
 *   file   --import--->  package    (external or unresolved import)
 *
 * All globs are expanded against the already-in-memory file list, so the tree
 * is never walked again.
 */

import { compileGlob, hasWildcard } from './glob.js';
import { flattenStrings } from './bp.js';
import { EDGE, DOMAIN, MF } from './format.js';

/** Properties whose string values name other modules. */
const DEP_PROPS = new Set([
  'deps', 'shared_libs', 'static_libs', 'whole_static_libs', 'header_libs',
  'runtime_libs', 'defaults', 'plugins', 'required', 'libs',
  'system_shared_libs', 'stub_libs', 'api_libs', 'impl_libs', 'java_libs',
  'test_config', 'visibility',
]);

/** Properties whose string values name source files or globs. */
const SRC_PROPS = new Set([
  'srcs', 'hdrs', 'generated_sources', 'generated_headers', 'java_resources',
  'resource_dirs', 'assets', 'data', 'aidl', 'proto',
]);

/** Properties whose values are directories, not files. */
const DIR_PROPS = new Set([
  'include_dirs', 'local_include_dirs', 'export_include_dirs',
  'export_system_include_dirs', 'exclude_srcs', 'exclude_hdrs',
]);

/**
 * @typedef {Object} ResolvedModule
 * @property {number} id
 * @property {string} type
 * @property {string} name
 * @property {string} dir
 * @property {number} fileId
 * @property {number} line
 * @property {number} flags
 * @property {number} propCount
 */

/**
 * @typedef {Object} GraphEdge
 * @property {number} from
 * @property {number} to
 * @property {number} kind
 */

/**
 * Namespaces that are never expected to resolve inside a single repo subtree.
 * @param {string} pkg
 * @returns {boolean}
 */
function isExternalPackage(pkg) {
  return (
    pkg.startsWith('java.') || pkg === 'java' ||
    pkg.startsWith('javax.') || pkg === 'javax' ||
    pkg.startsWith('android.') || pkg === 'android' ||
    pkg.startsWith('androidx.') ||
    pkg.startsWith('kotlin') ||
    pkg.startsWith('dalvik.') ||
    pkg.startsWith('libcore.') ||
    pkg.startsWith('sun.') ||
    pkg.startsWith('junit.') || pkg === 'junit' ||
    pkg.startsWith('org.') ||
    pkg.startsWith('com.google.') ||
    pkg.startsWith('com.squareup.') ||
    pkg.startsWith('dagger') ||
    pkg.startsWith('okhttp3.') ||
    pkg.startsWith('okio.')
  );
}

/**
 * @param {string} p
 * @returns {string}
 */
function dirname(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

/**
 * Resolve a Soong label/value to a module name and optional directory.
 * Handles `:local`, `//path/to/pkg:name`, and bare global names.
 * @param {string} value
 * @param {string} moduleDir
 * @returns {{ dir: string|null, name: string, repoLocal: boolean }}
 */
export function parseLabel(value, moduleDir) {
  if (value.startsWith('//')) {
    const body = value.slice(2);
    const idx = body.lastIndexOf(':');
    if (idx === -1) return { dir: body, name: body.split('/').pop() ?? body, repoLocal: true };
    return { dir: body.slice(0, idx), name: body.slice(idx + 1), repoLocal: true };
  }
  if (value.startsWith(':')) {
    return { dir: moduleDir, name: value.slice(1), repoLocal: true };
  }
  const idx = value.lastIndexOf(':');
  if (idx > 0) {
    return { dir: value.slice(0, idx), name: value.slice(idx + 1), repoLocal: true };
  }
  return { dir: null, name: value, repoLocal: false };
}

/**
 * @param {string} path
 * @returns {string}
 */
function lastProp(path) {
  const i = path.lastIndexOf('.');
  return i === -1 ? path : path.slice(i + 1);
}

/**
 * Build a prefix-index over the sorted file path list so glob expansion is
 * O(log n + candidates) instead of O(files) per pattern.
 */
class PathIndex {
  /** @param {import('./scan.ms').FileEntry[]} files */
  constructor(files) {
    this.paths = files.map((f) => f.rel);
    this.pathToId = new Map();
    for (const f of files) this.pathToId.set(f.rel, f.id);
    this.sorted = this.paths.map((p, i) => [p, i]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    this.stride = this.sorted.map((x) => x[0]);
    /** @type {Map<string, {re: RegExp, literal: boolean}>} */
    this.globCache = new Map();
  }

  /** @param {string} prefix @returns {number} first index >= prefix */
  lowerBound(prefix) {
    let lo = 0;
    let hi = this.stride.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.stride[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** @param {string} prefix @returns {number} first index >= next(prefix) */
  upperBound(prefix) {
    let lo = 0;
    let hi = this.stride.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.stride[mid] <= prefix) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** @param {string} pattern */
  compiled(pattern) {
    let c = this.globCache.get(pattern);
    if (!c) {
      c = compileGlob(pattern);
      this.globCache.set(pattern, c);
    }
    return c;
  }

  /**
   * Expand one glob pattern under a base directory.
   * @param {string} baseDir repo-relative, '' for root
   * @param {string} pattern
   * @param {number[]} out file ids
   */
  expand(baseDir, pattern, out) {
    const start = baseDir ? baseDir + '/' : '';
    if (!hasWildcard(pattern)) {
      const rel = (start + pattern.replace(/^\.\//, '')).replace(/\/+$/, '');
      const id = this.pathToId.get(rel);
      if (id !== undefined) {
        out.push(id);
        return;
      }
      // A directory (resource_dirs, assets, or a srcs entry naming a folder):
      // include every file below it.
      const prefix = rel + '/';
      const lo = this.lowerBound(prefix);
      const hi = this.upperBound(prefix + '\uffff');
      for (let k = lo; k < hi; k++) out.push(this.pathToId.get(this.stride[k]));
      return;
    }

    const { re } = this.compiled(pattern);
    // Literal prefix up to the first wildcard, truncated to a directory.
    const w = pattern.search(/[*?[]/);
    const lit = pattern.slice(0, w);
    const slash = lit.lastIndexOf('/');
    const dirPrefix = slash === -1 ? '' : lit.slice(0, slash + 1);
    const searchPrefix = start + dirPrefix;

    const lo = this.lowerBound(searchPrefix);
    const hi = this.upperBound(searchPrefix + '\uffff');
    for (let k = lo; k < hi; k++) {
      const rel = this.stride[k];
      const sub = rel.slice(start.length);
      if (re.test(sub)) out.push(this.pathToId.get(rel));
    }
  }
}

/**
 * Resolve the whole graph.
 * @param {import('./scan.ms').RepoScan} scan
 * @param {{file: string, modules: import('./bp.js').BpModule[], errors: {line:number,msg:string}[], vars: any}[]} bpFiles
 * @param {Map<number, import('./src.js').SourceInfo>} srcInfo
 * @param {{ repoPrefix?: string }} [opts]
 */
export function resolveGraph(scan, bpFiles, srcInfo, opts = {}) {
  const repoPrefix = opts.repoPrefix || '';
  const pathIndex = new PathIndex(scan.files);

  // ---------------------------------------------------------------- modules
  /** @type {ResolvedModule[]} */
  const modules = [];
  /** @type {Map<string, number[]>} */
  const byName = new Map();
  /** @type {Map<string, number>} */
  const byDirName = new Map();

  for (const bp of bpFiles) {
    const fileId = scan.byPath.get(bp.file);
    const dir = dirname(bp.file);
    for (const m of bp.modules) {
      const flags =
        (m.anonymous ? MF.ANONYMOUS : 0) |
        (m.type.endsWith('_defaults') ? MF.DEFAULTS : 0) |
        (m.type.includes('test') || m.name.startsWith('test_') ? MF.TEST : 0);
      const id = modules.length;
      modules.push({
        id,
        type: m.type,
        name: m.name,
        dir,
        fileId: fileId ?? -1,
        line: m.line,
        flags,
        propCount: Object.keys(m.props).length,
      });
      // Keep a direct back-reference so the property pass cannot confuse two
      // modules that share a name in the same directory.
      m.__id = id;
      let arr = byName.get(m.name);
      if (!arr) byName.set(m.name, (arr = []));
      arr.push(id);
      if (!byDirName.has(`${dir}\0${m.name}`)) byDirName.set(`${dir}\0${m.name}`, id);
    }
  }

  /**
   * @param {{dir: string|null, name: string, repoLocal: boolean}} label
   * @returns {number} module id or -1
   */
  const lookupModule = (label) => {
    if (label.dir !== null) {
      let dir = label.dir;
      if (dir.startsWith(repoPrefix)) dir = dir.slice(repoPrefix.length).replace(/^\//, '');
      const hit = byDirName.get(`${dir}\0${label.name}`);
      if (hit !== undefined) return hit;
      // Fall back to the global name (Soong names are unique in a namespace).
    }
    const list = byName.get(label.name);
    return list && list.length ? list[0] : -1;
  };

  /**
   * Edges are deduplicated with packed numeric keys instead of `${a}:${b}`
   * strings. A whole-tree resolve sees hundreds of thousands of candidate
   * edges; avoiding one string allocation per candidate is a measurable win.
   * The stride covers every id a scan can produce (well under 2^21 files) and
   * stays far below Number.MAX_SAFE_INTEGER even after the kind shift.
   */
  const ID_STRIDE = 0x200000;
  const edgeKey = (from, to, kind) => ((from * ID_STRIDE) + to) * 8 + kind;

  /** @type {GraphEdge[]} */
  const moduleEdges = [];
  const modSeen = new Set();
  const addModuleEdge = (from, to, kind) => {
    if (to < 0 || to === from) return;
    const key = edgeKey(from, to, kind);
    if (modSeen.has(key)) return;
    modSeen.add(key);
    moduleEdges.push({ from, to, kind });
  };

  /** @type {GraphEdge[]} */
  const moduleFileEdges = [];
  const mfSeen = new Set();
  const addModuleFileEdge = (from, to) => {
    if (to < 0) return;
    const key = edgeKey(from, to, 0);
    if (mfSeen.has(key)) return;
    mfSeen.add(key);
    moduleFileEdges.push({ from, to, kind: EDGE.SRC });
  };

  /** @type {GraphEdge[]} */
  const fileEdges = [];
  const fileSeen = new Set();
  const addFileEdge = (from, to, kind) => {
    if (to < 0 || to === from) return;
    const key = edgeKey(from, to, kind);
    if (fileSeen.has(key)) return;
    fileSeen.add(key);
    fileEdges.push({ from, to, kind });
  };

  const stats = {
    bpFiles: bpFiles.length,
    bpErrors: 0,
    modules: modules.length,
    duplicateModuleNames: 0,
    srcEdges: 0,
    depEdges: 0,
    defaultsEdges: 0,
    unresolvedModuleRefs: 0,
    globExpansions: 0,
    globFilesMatched: 0,
    visibilityRefs: 0,
    importEdges: 0,
    importPackageEdges: 0,
    importStar: 0,
    importStatic: 0,
    unresolvedTypeImports: 0,
    externalImports: 0,
    missingInternalImports: 0,
    filesWithPackage: 0,
  };

  for (const m of byName.values()) if (m.length > 1) stats.duplicateModuleNames += m.length - 1;

  for (const bp of bpFiles) stats.bpErrors += bp.errors.length;

  // --------------------------------------------------- module property pass
  /** @type {Map<string, number>} */
  const unresolvedMods = new Map();
  const noteUnresolved = (label) => {
    unresolvedMods.set(label, (unresolvedMods.get(label) || 0) + 1);
  };
  const excludedByModule = new Map();
  const srcByModule = new Map();

  for (const bp of bpFiles) {
    const dir = dirname(bp.file);
    for (const m of bp.modules) {
      const id = m.__id ?? -1;
      if (id < 0) continue;

      /** @type {[string, string][]} */
      const flat = [];
      flattenStrings(m.props, '', flat);

      /** @type {number[]} */
      const srcs = [];
      /** @type {string[]} */
      const excludes = [];

      for (const [path, value] of flat) {
        const prop = lastProp(path);
        if (DEP_PROPS.has(prop)) {
          if (prop === 'visibility') {
            stats.visibilityRefs++;
            continue;
          }
          const label = parseLabel(value, dir);
          const target = lookupModule(label);
          if (target < 0) {
            stats.unresolvedModuleRefs++;
            noteUnresolved(value);
            continue;
          }
          const kind = prop === 'defaults' ? EDGE.DEFAULTS : EDGE.DEP;
          addModuleEdge(id, target, kind);
          if (kind === EDGE.DEFAULTS) stats.defaultsEdges++;
          else stats.depEdges++;
          continue;
        }
        if (DIR_PROPS.has(prop)) {
          if (prop === 'exclude_srcs' || prop === 'exclude_hdrs') excludes.push(value);
          continue;
        }
        if (SRC_PROPS.has(prop)) {
          if (value.startsWith(':') || value.startsWith('//')) {
            const label = parseLabel(value, dir);
            const target = lookupModule(label);
            if (target >= 0) {
              addModuleEdge(id, target, EDGE.SRC);
              stats.srcEdges++;
            } else {
              stats.unresolvedModuleRefs++;
              noteUnresolved(value);
            }
            continue;
          }
          pathIndex.expand(dir, value, srcs);
          stats.globExpansions++;
        }
      }

      if (excludes.length) excludedByModule.set(id, excludes);
      srcByModule.set(id, srcs);
    }
  }

  // Expand excludes and attach module -> file source edges.
  for (const [moduleId, srcs] of srcByModule) {
    const mod = modules[moduleId];
    const excludes = excludedByModule.get(moduleId);
    /** @type {Set<number>} */
    let drop = null;
    if (excludes && excludes.length) {
      drop = new Set();
      for (const pattern of excludes) {
        /** @type {number[]} */
        const hits = [];
        pathIndex.expand(mod.dir, pattern, hits);
        for (const h of hits) drop.add(h);
      }
    }
    let n = 0;
    for (const fileId of srcs) {
      if (drop && drop.has(fileId)) continue;
      addModuleFileEdge(moduleId, fileId);
      n++;
    }
    stats.globFilesMatched += n;
    if (n) modules[moduleId].flags |= MF.HAS_SRCS;
  }

  // ------------------------------------------------------------- import pass
  /** @type {Map<string, number>} fq type -> file id */
  const typeIndex = new Map();
  /** @type {Map<string, number[]>} package -> file ids */
  const pkgIndex = new Map();

  for (const [fileId, info] of srcInfo) {
    for (const t of info.types) {
      if (!info.pkg) continue;
      const fq = `${info.pkg}.${t.name}`;
      if (!typeIndex.has(fq)) typeIndex.set(fq, fileId);
    }
    if (info.pkg) {
      let arr = pkgIndex.get(info.pkg);
      if (!arr) pkgIndex.set(info.pkg, (arr = []));
      arr.push(fileId);
    }
  }

  /** @type {Map<string, number>} */
  const pkgNodes = new Map();
  const pkgList = [];
  /** @param {string} name @returns {number} */
  const pkgNode = (name) => {
    let id = pkgNodes.get(name);
    if (id === undefined) {
      id = pkgList.length;
      pkgNodes.set(name, id);
      pkgList.push(name);
    }
    return id;
  };

  /** @type {GraphEdge[]} */
  const pkgEdges = [];
  const pkgSeen = new Set();
  const addPkgEdge = (from, to, kind) => {
    const key = edgeKey(from, to, kind);
    if (pkgSeen.has(key)) return;
    pkgSeen.add(key);
    pkgEdges.push({ from, to, kind });
  };

  /**
   * Resolve a dotted name against the type index, peeling nested segments.
   * @param {string} name
   * @returns {number} file id or -1
   */
  const lookupType = (name) => {
    let cur = name;
    for (let guard = 0; guard < 8 && cur; guard++) {
      const hit = typeIndex.get(cur);
      if (hit !== undefined) return hit;
      const dot = cur.lastIndexOf('.');
      if (dot === -1) break;
      cur = cur.slice(0, dot);
    }
    return -1;
  };

  /** @type {Map<number, number>} package node -> incoming import count */
  const pkgIncoming = new Map();
  /** @type {Map<string, number>} missing internal package -> import count */
  const missingInternal = new Map();

  for (const [fileId, info] of srcInfo) {
    for (const imp of info.imports) {
      if (imp.star) stats.importStar++;
      if (imp.static) stats.importStatic++;

      let target = -1;
      if (!imp.star) {
        target = lookupType(imp.name);
      }

      if (target >= 0) {
        addFileEdge(fileId, target, EDGE.IMPORT);
        stats.importEdges++;
        continue;
      }

      // On-demand import: point at the package node (bounded edge count).
      // Single-type import that did not resolve: point at its enclosing package.
      if (imp.star) {
        // counted as an on-demand edge below
      } else {
        stats.unresolvedTypeImports++;
      }
      const pkgName = imp.star ? imp.name : imp.name.replace(/\.[^.]+$/, '');
      if (isExternalPackage(pkgName)) {
        stats.externalImports++;
      } else {
        stats.missingInternalImports++;
        stats.unresolvedTypeImports++;
        if (!missingInternal.has(pkgName)) missingInternal.set(pkgName, 0);
        missingInternal.set(pkgName, missingInternal.get(pkgName) + 1);
      }
      const pkgId = pkgNode(pkgName);
      addPkgEdge(fileId, pkgId, EDGE.IMPORT);
      pkgIncoming.set(pkgId, (pkgIncoming.get(pkgId) || 0) + 1);
      stats.importPackageEdges++;
    }

    if (info.pkg && pkgIndex.get(info.pkg)?.length) stats.filesWithPackage++;
  }

  const unresolvedTop = [...pkgIncoming.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([id, count]) => ({ pkg: pkgList[id], count }));

  const missingInternalTop = [...missingInternal.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([pkg, count]) => ({ pkg, count }));

  const unresolvedModuleTop = [...unresolvedMods.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([label, count]) => ({ label, count }));

  return {
    modules,
    moduleEdges,
    moduleFileEdges,
    fileEdges,
    packages: pkgList,
    pkgEdges,
    typeIndex,
    pkgIndex,
    stats: {
      ...stats,
      packageNodes: pkgList.length,
      unresolvedTop,
      missingInternalTop,
      unresolvedModuleTop,
    },
    domains: DOMAIN,
    edgeKinds: EDGE,
  };
}

export { PathIndex, dirname };
