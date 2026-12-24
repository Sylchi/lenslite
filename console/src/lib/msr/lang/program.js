/**
 * Source -> merged program, shared by every backend.
 *
 * The backends differ only in the target macro they expose to the C++
 * preprocessor and in the code they emit, so loading/parsing lives here.
 */

import { resolve } from '../platform/path.js';
import { parse } from './parse.js';
import { extensionOf, frontendFor, frontendsOfKind } from './frontends.js';
import { preprocessCppIncludes } from './cppinclude.js';
import { linkEsModules } from './esm-link.js';
import { chooseWorkspace, loadWorkspace, memoryWorkspace } from './workspace.js';
import { mergeModules } from '../mir/merge.js';
import { resolveTarget } from '../target/index.js';
import { bindingsFor } from '../webidl/uefi.js';

const CPP_FRONTEND = frontendsOfKind('cpp')[0];

/**
 * Flatten class methods into the program function list (C++ front-end).
 * @param {any} prog
 */
function flattenClassMethods(prog) {
  const out = prog.functions;
  for (const cls of prog.classes || []) {
    // Class templates are only materialized per specialization; flattening the
    // unbound body would emit methods whose parameter types are still `T`.
    // Explicit/partial specializations are materialized from the concrete
    // reference site as well, which also gives their methods the full
    // `Maybe<void>` owner spelling instead of the bare template name.
    if ((cls.templateParams && cls.templateParams.length) ||
        (cls.specializationArgs && cls.specializationArgs.length)) continue;
    for (const m of cls.members || []) {
      if (m && m.kind === 'function' && m.body) {
        if (!m.owner) m.owner = cls.name;
        out.push(m);
      } else if (m && m.kind === 'ClassDecl') {
        flattenClassMethods({ functions: out, classes: [m] });
      }
    }
  }
}

/**
 * Mark the originating file on declarations so diagnostics can point at it.
 * @param {any[]} nodes @param {string} path
 */
function tagSource(nodes, path) {
  for (const n of nodes || []) {
    if (!n || typeof n !== 'object') continue;
    if (!n.sourcePath) n.sourcePath = path;
    if (n.init && typeof n.init === 'object' && !n.init.sourcePath) n.init.sourcePath = path;
  }
}

/** @param {any} prog */
function programDefaultPath(prog) {
  const first = (prog?.functions || [])[0];
  return first?.sourcePath || first?.file || 'module';
}

/**
 * Parse and merge several source files into one program.
 *
 * C++ inputs are preprocessed against a single in-memory workspace. Header
 * order is dependency-first and each file is parsed at most once.
 *
 * `opts.sources` (Map<path, text> or [{name, text}]) replaces the filesystem
 * workspace entirely: every build input and include comes from memory, and no
 * source file is read (or written) during the build.
 *
 * @param {string[]} paths
 * @param {{target?: string, includeDirs?: string[], defines?: Record<string, string|number>,
 *          workspace?: any, workspaceRoot?: string, sources?: Map<string,string>|{name:string,text:string}[],
 *          fs?: any, progress?: boolean|Function}} [opts]
 */
export function loadProgram(paths, opts = {}) {
  /** @type {any[]} */
  const functions = [];
  /** @type {any[]} */
  const classes = [];
  /** @type {any[]} */
  const fields = [];
  /** @type {{path: string, functions: number}[]} */
  const files = [];
  /** Parsed front-end outputs, kept for binding declarations. @type {any[]} */
  const parsedPrograms = [];
  let anyCpp = false;
  let anyRust = false;
  let anyMs = false;
  let includeResolved = 0;
  let includeSkipped = 0;
  let branchesDropped = 0;
  /** @type {Set<string>} */
  const macros = new Set();
  /** @type {Map<string,string>} File-scope C++ type aliases. */
  const typeAliases = new Map();
  /** @type {Set<string>} Function-pointer typedef aliases. */
  const fnPtrTypes = new Set();
  /** @type {Set<string>} */
  const parsed = new Set();

  /** @type {((msg: string) => void) | null} */
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
  const started = Date.now();

  // The build's only read phase: load the whole source workspace into memory.
  // With `opts.sources` there is no read phase at all — the entries are the
  // source stream.
  const workspace = opts.workspace
    ? opts.workspace
    : opts.sources
      ? memoryWorkspace(opts.sources)
      : (() => {
          const wsRoot = opts.workspaceRoot
            ? { root: opts.workspaceRoot, recursive: true }
            : chooseWorkspace(paths, { fs: opts.fs });
          return loadWorkspace(wsRoot.root, {
            recursive: wsRoot.recursive,
            extraPaths: paths,
            fs: opts.fs,
            onProgress: report
              ? ({ files, bytes, elapsedMs }) => report(
                  `load ${files} files, ${(bytes / 1048676).toFixed(1)} MiB, ${elapsedMs} ms`)
              : undefined,
          });
        })();
  // Include directories participate in resolution like source dirs, so their
  // content must be inside the one workspace map (the preprocessor only reads
  // from it). Merge any `opts.includeDirs` the main root doesn't cover: these
  // are dependency trees (e.g. `deps/zlib`) whose headers must be visible even
  // when the source files live spread across unrelated directory roots and the
  // chosen workspace cannot contain them.
  if (!opts.workspace && opts.includeDirs && opts.includeDirs.length) {
    for (const inc of opts.includeDirs) {
      if (!resolve(inc).startsWith(resolve(workspace.root) + '/')) {
        const incWs = loadWorkspace(resolve(inc), { recursive: true, fs: opts.fs });
        for (const [p, text] of incWs.files) workspace.files.set(p, text);
        if (report) report(`workspace += ${inc}: ${incWs.files.size} files`);
      }
    }
  }
  if (report) {
    report(`workspace ${workspace.root}: ${workspace.files.size} files, ` +
      `${(workspace.bytes / 1048576).toFixed(1)} MiB loaded in ${Date.now() - started} ms`);
  }

  // Direct IR inputs already are MIR: parse each one and merge, skipping the
  // shared AST entirely. Mixing them with source files is rejected because
  // there is no source-level declaration to bind against.
  const irPaths = paths.filter((p) => frontendFor(p)?.direct);
  if (irPaths.length) {
    const sources = paths.filter((p) => !frontendFor(p)?.direct);
    if (sources.length) {
      throw new Error('cannot mix IR module inputs (.ll/.ptx/.spv) with source files ' +
        `in one build (${irPaths[0]} and ${sources[0]})`);
    }
    const modules = [];
    for (const p of irPaths) {
      const abs = resolve(p);
      const frontend = frontendFor(p);
      let text = workspace.files.get(abs);
      // SPIR-V is a binary container. Disk-backed builds re-read it as bytes;
      // in-memory callers may pass a Uint8Array directly in the source map.
      if (extensionOf(p) === '.spv' && !(text instanceof Uint8Array)) {
        if (opts.fs && typeof opts.fs.readFileSync === 'function') {
          text = opts.fs.readFileSync(abs);
        } else if (typeof text === 'string') {
          text = Buffer.from(text, 'latin1');
        }
      }
      if (text === undefined) throw new Error(`input not found in workspace: ${p}`);
      const module = frontend.parse(text, abs, {
        target: opts.target,
        name: abs.split('/').pop(),
      });
      if (!module || module.kind !== 'MIRModule') {
        throw new Error(`${frontend.id}: ${p} did not produce a MIR module`);
      }
      modules.push(module);
      files.push({ path: abs, functions: module.functions.length });
      if (report) report(`ir ${frontend.id}: ${p} (${module.functions.length} functions)`);
    }
    const merged = mergeModules(modules, { name: modules[0].name || 'module' });
    return {
      kind: 'Program',
      functions: [],
      classes: [],
      fields: [],
      files,
      lang: frontendFor(irPaths[0]).id,
      mirModule: merged,
    };
  }

  const cppPaths = paths.filter((p) => frontendFor(p)?.kind === 'cpp');
  const otherPaths = paths.filter((p) => frontendFor(p)?.kind !== 'cpp');
  anyMs = paths.some((p) => frontendFor(p)?.kind === 'metalscript');
  /**
   * Runtime bindings are only built when a JavaScript input can use them. The
   * target OS gates firmware-only interfaces (`uefi.*`); user WebIDL layers on
   * top of the built-in schema.
   */
  let jsBindings = null;
  if (anyMs) {
    let os = null;
    try { os = resolveTarget(opts.target || undefined).os; } catch { os = null; }
    const webidl = Array.isArray(opts.webidl) ? opts.webidl : [];
    jsBindings = bindingsFor({ os }, webidl);
  }

  if (cppPaths.length) {
    anyCpp = true;
    const t1 = Date.now();
    const expanded = preprocessCppIncludes(cppPaths, {
      includeDirs: opts.includeDirs,
      defines: opts.defines,
      target: opts.target || 'x86_64',
      workspace,
    });
    includeResolved += expanded.resolved;
    includeSkipped += expanded.skipped;
    branchesDropped += expanded.branchesDropped || 0;
    for (const name of expanded.macros) macros.add(name);
    if (report) {
      report(`preprocess ${cppPaths.length} TUs -> ${expanded.files.length} files, ` +
        `${expanded.resolved} includes in ${Date.now() - t1} ms`);
    }
    const t2 = Date.now();
    let done = 0;
    for (const file of expanded.files) {
      if (parsed.has(file.path)) continue;
      parsed.add(file.path);
      const prog = CPP_FRONTEND.parse(file.text, file.path, { typeAliases });
      parsedPrograms.push(prog);
      flattenClassMethods(prog);
      if (prog.typeAliases) for (const [k, v] of prog.typeAliases) typeAliases.set(k, v);
      if (prog.fnPtrTypes) for (const t of prog.fnPtrTypes) fnPtrTypes.add(t);
      tagSource(prog.functions, file.path);
      tagSource(prog.classes, file.path);
      tagSource(prog.fields, file.path);
      functions.push(...prog.functions);
      classes.push(...prog.classes);
      fields.push(...prog.fields);
      files.push({ path: file.path, functions: prog.functions.length });
      done++;
      if (report && (done % 250 === 0 || done === expanded.files.length)) {
        report(`parse ${done}/${expanded.files.length} files, ${Date.now() - t2} ms`);
      }
    }
  }

  // Metalscript inputs are ESM modules. The linker loads their static import
  // closure from the same in-memory workspace and returns one shared AST;
  // imported files need not appear in the command line.
  const msPaths = otherPaths.filter((p) => frontendFor(p)?.kind === 'metalscript');
  if (msPaths.length) {
    const linked = linkEsModules(msPaths.map((p) => resolve(p)), {
      workspace,
      bindings: jsBindings,
      report,
    });
    for (const p of msPaths) {
      parsed.add(p);
      parsed.add(resolve(p));
    }
    for (const module of linked.modules) parsed.add(module.id);
    for (const prog of linked.programs) parsedPrograms.push(prog);
    flattenClassMethods({ functions, classes: linked.classes });
    for (const prog of linked.programs) {
      tagSource(prog.functions, prog.module?.id || programDefaultPath(prog));
      tagSource(prog.classes, prog.module?.id || programDefaultPath(prog));
      tagSource(prog.fields, prog.module?.id || programDefaultPath(prog));
    }
    functions.push(...linked.functions);
    classes.push(...linked.classes);
    fields.push(...linked.fields);
    files.push(...linked.files);
  }

  for (const p of otherPaths) {
    if (frontendFor(p)?.kind === 'metalscript' || parsed.has(p)) continue;
    parsed.add(p);
    const abs = resolve(p);
    const src = workspace.files.get(abs);
    if (src === undefined) throw new Error(`input not found in workspace: ${p}`);
    const frontend = frontendFor(p);
    if (frontend?.kind === 'rust') anyRust = true;
    const prog = frontend
      ? frontend.parse(src, abs, { bindings: jsBindings })
      : parse(src, abs);
    parsedPrograms.push(prog);
    flattenClassMethods(prog);
    tagSource(prog.functions, abs);
    tagSource(prog.classes, abs);
    tagSource(prog.fields, abs);
    functions.push(...prog.functions);
    classes.push(...prog.classes);
    fields.push(...prog.fields);
    files.push({ path: abs, functions: prog.functions.length });
  }
  const program = {
    kind: 'Program', functions, classes, fields, files,
    lang: anyCpp ? 'cpp' : anyRust ? 'rust' : anyMs ? 'metalscript' : 'java',
  };
  if (anyCpp) {
    program.includes = { resolved: includeResolved, skipped: includeSkipped, branchesDropped };
    program.macros = macros;
    program.typeAliases = typeAliases;
    program.fnPtrTypes = fnPtrTypes;
  }
  if (anyMs) {
    const mains = functions.filter((f) => f && f.name === 'main');
    if (mains.length > 1) {
      const where = mains.map((f) => f.sourcePath || '<input>').join(', ');
      throw new Error(`multiple Metalscript entry points define 'main' (${where}); ` +
        'keep top-level statements and any main function in one file');
    }
    // Runtime declarations referenced by the binding table. Deduplicated by
    // symbol and signature so two files cannot declare conflicting types.
    const decls = new Map();
    for (const prog of parsedPrograms) {
      for (const d of prog.bindings || []) {
        const key = `${d.symbol}\u0000${d.ret}\u0000${(d.params || []).join(',')}\u0000${d.varargs ? 1 : 0}`;
        decls.set(key, d);
      }
    }
    program.bindings = [...decls.values()];
    if (opts.webidl && opts.webidl.length) {
      program.webidl = opts.webidl.map((w) => w.path || w.name || '<webidl>');
    }
  }
  return program;
}
