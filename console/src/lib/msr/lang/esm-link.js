/**
 * Static ESM linker for Metalscript.
 *
 * The parser emits module facts; this stage turns those facts into the single
 * shared AST that `lib/mir/lower.js` already knows how to lower. Every input is
 * an owned `File` held by the build workspace: specifier resolution is pure
 * path arithmetic over that in-memory map, and no filesystem, URL loader,
 * clock or external module system is consulted.
 *
 * The linker is intentionally static in its module table: `import(specifier)`
 * is an owned lookup resolved against the same in-memory workspace, not an external
 * loader. Static string specifiers are linked at build time; the resulting
 * native artifact contains the whole reachable graph.
 */

import { File } from '../runtime/core.js';
import { Module } from '../runtime/module.js';
import { utf8Encode } from '../stdlib/bytes.js';
import { basename, dirname, resolve } from '../platform/path.js';
import { resolveJsTypes } from './jsinfer.js';
import { parseJs } from './jsparse.js';
import { OWNED_JSRUNTIME_SOURCE } from './js-runtime-source.js';

const SOURCE_EXTS = ['.ms', '.mjs', '.js', '.cjs'];
const JSRUNTIME_ID = 'msr:jsruntime';

/** @param {string} id */
function linkName(id) {
  return String(id).replace(/[^A-Za-z0-9_$]/g, '_');
}

/** @param {string} specifier */
function isPathSpecifier(specifier) {
  return specifier === '.' || specifier === '..' ||
    specifier.startsWith('./') || specifier.startsWith('../') ||
    specifier.startsWith('/');
}

/** @param {string} specifier */
function candidates(specifier) {
  const out = [specifier];
  if (!SOURCE_EXTS.some((ext) => specifier.endsWith(ext))) {
    for (const ext of SOURCE_EXTS) out.push(`${specifier}${ext}`);
  }
  for (const ext of SOURCE_EXTS) out.push(`${specifier}/index${ext}`);
  return out;
}

/**
 * Resolve an ESM specifier against the module's owned `File.path`.
 * @param {Module} module @param {string} specifier @param {any} workspace
 */
function resolveSpecifier(module, specifier, workspace) {
  if (specifier === JSRUNTIME_ID) {
    // Materialise the backing once in the in-memory workspace. It is still an
    // owned File with an explicit path; there is no host module lookup here.
    if (!workspace.files.has(JSRUNTIME_ID)) {
      workspace.files.set(JSRUNTIME_ID, OWNED_JSRUNTIME_SOURCE);
    }
    return JSRUNTIME_ID;
  }
  /** @type {string[]} */
  const bases = isPathSpecifier(specifier)
    ? [dirname(module.id)]
    : [workspace.root || dirname(module.id), dirname(module.id)];
  /** @type {string[]} */
  const seen = [];
  for (const base of bases) {
    for (const candidate of candidates(specifier)) {
      const id = resolve(base, candidate);
      if (!seen.includes(id)) seen.push(id);
    }
  }
  for (const id of seen) {
    if (workspace.files.has(id)) return id;
  }
  throw new Error(`${module.id}: cannot resolve ESM specifier '${specifier}' in the source workspace`);
}

/**
 * Build an owned source `File` from one workspace entry. The text is encoded as
 * bytes once; from here to the parser the module is a byte container.
 * @param {string} id @param {any} workspace
 */
function sourceFile(id, workspace) {
  let text = workspace.files.get(id);
  if (text === undefined) throw new Error(`input not found in workspace: ${id}`);
  if (typeof text !== 'string') {
    // A text front end always sees text; typed-array inputs are a direct-IR
    // concern and never reach this linker.
    text = String(text);
  }
  return new File(utf8Encode(text), basename(id), {
    path: id,
    type: 'text/javascript',
    source: 'workspace',
    format: { lang: 'metalscript' },
  });
}

/** @param {Module} module @param {string} local */
function linkerName(module, local) {
  if (local === 'main' && module.entry) return 'main';
  return `${module.symbol}${linkName(local)}`;
}

/**
 * Walk statement and expression nodes, applying explicit binding rewrites.
 *
 * Rewrites are scope-aware only for local declarations: a local variable that
 * shadows a module export or an import alias is left alone. Namespace imports
 * are rewritten at member sites (`ns.add` becomes the target linker symbol),
 * so no runtime namespace object is needed in a native artifact.
 *
 * @param {any} node
 * @param {Map<string,string>} names
 * @param {Map<string,Module>} namespaces
 * @param {Map<string,Map<string,string>>} namespaceExports
 * @param {Map<string,Set<string>>} [scopes]
 */
function rewriteBindings(node, names, namespaces, namespaceExports,
                         scopes = new Map(), module = null,
                         dynamicAliases = new Map()) {
  if (!node || typeof node !== 'object') return node;

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      node[i] = rewriteBindings(node[i], names, namespaces, namespaceExports,
        scopes, module, dynamicAliases);
    }
    return node;
  }

  /** @param {string} name */
  const shadowed = (name) => {
    for (const scope of scopes.values()) if (scope.has(name)) return true;
    return false;
  };

  if (node.kind === 'member' && node.object) {
    /** @type {Module|null} */
    let target = null;
    if (node.object.kind === 'var' && namespaces.has(node.object.name) &&
        !shadowed(node.object.name)) {
      target = namespaces.get(node.object.name);
    } else if (node.object.kind === 'var' && dynamicAliases.has(node.object.name) &&
               !shadowed(node.object.name)) {
      target = dynamicAliases.get(node.object.name);
    } else if (node.object.kind === 'dynamicimport' && node.object.module) {
      target = node.object.module;
    }
    if (target) {
      const table = namespaceExports.get(target.id);
      const symbol = table && table.get(node.name);
      if (!symbol) {
        throw new Error(`${target.id}: namespace does not export '${node.name}'`);
      }
      return atNode({ kind: 'var', name: symbol }, node);
    }
  }

  if (node.kind === 'dynamicimport') {
    if (!node.module) {
      throw new Error(`dynamic import specifier '${node.specifierText}' is not a module table lookup`);
    }
    // A bare `import("./m.ms")` has no namespace use; its module is linked and
    // initialized through the graph, so the expression has no runtime value.
    return atNode({ kind: 'num', value: 0 }, node);
  }

  if (node.kind === 'importmeta') {
    if (!module) throw new Error('import.meta outside a Module');
    return lowerImportMeta(module, node);
  }

  if (node.kind === 'var' && names.has(node.name) && !shadowed(node.name)) {
    node.name = names.get(node.name);
    return node;
  }

  if (node.kind === 'function') {
    const next = new Map(scopes);
    next.set(`params${next.size}`, new Set((node.params || []).map((p) => p.name)));
    for (const key of Object.keys(node)) {
      if (key === 'params') continue;
      node[key] = rewriteBindings(node[key], names, namespaces, namespaceExports,
        next, module, dynamicAliases);
    }
    return node;
  }

  if (node.kind === 'vardecl') {
    if (node.init && node.init.kind === 'dynamicimport' && node.init.module) {
      dynamicAliases.set(node.name, node.init.module);
      node.init = atNode({ kind: 'num', value: 0 }, node.init);
    }
    const next = new Map(scopes);
    const key = `locals${next.size}`;
    const locals = new Set(next.get(key) || []);
    locals.add(node.name);
    next.set(key, locals);
    node.init = rewriteBindings(node.init, names, namespaces, namespaceExports,
      next, module, dynamicAliases);
    return node;
  }

  if (node.kind === 'block' || node.kind === 'for') {
    const next = new Map(scopes);
    next.set(`scope${next.size}`, new Set());
    for (const key of Object.keys(node)) {
      node[key] = rewriteBindings(node[key], names, namespaces, namespaceExports,
        next, module, dynamicAliases);
    }
    return node;
  }

  for (const key of Object.keys(node)) {
    if (key === 'line' || key === 'col' || key === 'file' || key === 'sourcePath') continue;
    node[key] = rewriteBindings(node[key], names, namespaces, namespaceExports,
      scopes, module, dynamicAliases);
  }
  return node;
}

/** @param {any} node @param {any} source */
function atNode(node, source) {
  if (source.line) node.line = source.line;
  if (source.file) node.file = source.file;
  if (source.sourcePath) node.sourcePath = source.sourcePath;
  return node;
}

/** Visit every AST node exactly once. @param {any} node @param {Function} fn */
function walkAst(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, fn);
    return;
  }
  fn(node);
  for (const key of Object.keys(node)) {
    if (key === 'line' || key === 'col' || key === 'file' ||
        key === 'sourcePath' || key === 'type' || key === 'rawType') continue;
    walkAst(node[key], fn);
  }
}

/**
 * Lower `import.meta` to explicit owned-Module metadata. No URL parser, ambient
 * filesystem or external module object is consulted.
 * @param {Module} module @param {any} node
 */
function lowerImportMeta(module, node) {
  const property = node.property;
  const strings = {
    url: module.id,
    path: module.path,
    id: module.id,
    name: module.name,
    lang: module.lang,
  };
  if (Object.prototype.hasOwnProperty.call(strings, property)) {
    return atNode({ kind: 'str', value: strings[property] }, node);
  }
  if (property === 'entry') {
    return atNode({ kind: 'num', value: module.entry ? 1 : 0, bool: true }, node);
  }
  throw new Error(`${module.id}: import.meta.${property} is not defined by the owned Module`);
}

/**
 * Link one or more entry modules into one shared program.
 * @param {string[]} entryPaths
 * @param {{workspace: any, bindings?: any, report?: Function}} options
 */
export function linkEsModules(entryPaths, options = {}) {
  const workspace = options.workspace;
  if (!workspace || !workspace.files) throw new Error('ESM linking needs an in-memory workspace');
  /** @type {Map<string, Module>} */
  const modules = new Map();
  /** @type {Module[]} */
  const loadOrder = [];
  let ordinal = 0;

  /** @param {string} path @param {boolean} entry */
  const load = (path, entry) => {
    const id = path === JSRUNTIME_ID ? path : resolve(path);
    const existing = modules.get(id);
    if (existing) {
      if (entry) {
        existing.entry = true;
        if (existing.ast && existing.ast.module) existing.ast.module.entry = true;
      }
      return existing;
    }
    const file = sourceFile(id, workspace);
    const index = ordinal++;
    const module = new Module(file, id, {
      lang: 'metalscript',
      kind: 'source',
      entry,
      symbol: `__msr_m${index}_`,
      init: entry ? null : `__msr_m${index}_init`,
    });
    modules.set(id, module);
    const program = parseJs(module, null, { bindings: options.bindings });
    module.dependencies = [];
    /** @type {Map<string, Module>} */
    module.dynamicImports = new Map();
    walkAst(program, (node) => {
      if (node.kind !== 'dynamicimport') return;
      const specifier = node.specifier;
      if (!specifier || specifier.kind !== 'str' ||
          typeof specifier.value !== 'string') {
        throw new Error(`${module.id}: dynamic import specifier must be a string literal in the owned module table`);
      }
      node.specifierText = specifier.value;
      const targetId = resolveSpecifier(module, specifier.value, workspace);
      const target = load(targetId, false);
      node.module = target;
      module.dynamicImports.set(targetId, target);
      if (!module.dependencies.includes(targetId)) {
        module.dependencies.push(targetId);
      }
    });
    for (const imp of program.imports || []) {
      const target = resolveSpecifier(module, imp.specifier, workspace);
      imp.resolved = target;
      if (!module.dependencies.includes(target)) module.dependencies.push(target);
      load(target, false);
    }
    loadOrder.push(module);
    return module;
  };

  const entries = entryPaths.map((p) => load(p, true));
  if (options.report) {
    options.report(`esm: ${modules.size} module(s), ${loadOrder.length} parsed in dependency order`);
  }

  /** @type {Map<string, any>} */
  const exportCache = new Map();

  /** The defining symbol for a name declared in `module`, or null. */
  const localBinding = (module, local) => {
    const fn = (module.ast?.functions || []).find((f) => f.name === local);
    if (fn) return { module, name: linkerName(module, local), kind: 'function' };
    const holder = (module.ast?.functions || []).find(
      (f) => f.syntheticMain || f.moduleInit);
    const decl = (holder?.body?.body || []).find((s) => s.kind === 'vardecl' && s.name === local);
    if (decl) return { module, name: linkerName(module, local), kind: 'variable' };
    return null;
  };

  /** @param {Module} module @param {string} local @param {string[]} stack */
  const resolveLocal = (module, local, stack) => {
    const imp = (module.imports || []).find((i) => i.local === local);
    if (imp && imp.kind !== 'namespace' && imp.kind !== 'side-effect') {
      const target = modules.get(imp.resolved);
      if (!target) throw new Error(`${module.id}: unresolved import '${imp.specifier}'`);
      return resolveExport(target, imp.imported || 'default', stack);
    }
    if (imp && imp.kind === 'namespace') {
      throw new Error(`${module.id}: namespace import '${local}' must be used as ns.name`);
    }
    const binding = localBinding(module, local);
    if (binding) return binding;
    throw new Error(`${module.id}: local binding '${local}' is not defined`);
  };

  /** @param {Module} module @param {string} name @param {string[]} [stack] */
  const resolveExport = (module, name, stack = []) => {
    const key = `${module.id}\u0000${name}`;
    if (exportCache.has(key)) return exportCache.get(key);
    if (stack.includes(key)) {
      // A re-export cycle is normal when the name has a local definition in
      // the chain. A name is an identity, so every module in the cycle resolves
      // to that one linker symbol; no forwarding stub or copy is needed.
      for (const cycleKey of stack) {
        const at = cycleKey.indexOf('\u0000');
        if (cycleKey.slice(at + 1) !== name) continue;
        const owner = modules.get(cycleKey.slice(0, at));
        const binding = owner && localBinding(owner, name);
        if (binding) {
          exportCache.set(key, binding);
          return binding;
        }
      }
      throw new Error(`ESM export cycle while resolving '${name}' from ${module.id}`);
    }
    stack.push(key);
    /** @type {any} */
    let result = null;
    for (const entry of module.exports || []) {
      if (entry.exported !== name) continue;
      if (entry.local) {
        result = resolveLocal(module, entry.local, stack);
      } else if (entry.source) {
        const targetId = resolveSpecifier(module, entry.source, workspace);
        const target = modules.get(targetId);
        if (!target) throw new Error(`${module.id}: unresolved re-export '${entry.source}'`);
        if (entry.all) {
          const table = exportTable(target);
          result = table.get(name) || null;
        } else {
          result = resolveExport(target, entry.imported || name, stack);
        }
      }
      if (result) break;
    }
    if (!result) {
      for (const entry of module.exports || []) {
        if (!entry.all || !entry.source) continue;
        const target = modules.get(resolveSpecifier(module, entry.source, workspace));
        const table = target ? exportTable(target) : null;
        if (table && table.has(name)) {
          result = table.get(name);
          break;
        }
      }
    }
    stack.pop();
    if (!result) throw new Error(`${module.id}: does not export '${name}'`);
    exportCache.set(key, result);
    return result;
  };

  /** @param {Module} module */
  const exportTable = (module) => {
    /** @type {Map<string, any>} */
    const table = new Map();
    for (const entry of module.exports || []) {
      if (entry.kind === 'namespace' && entry.source) {
        throw new Error(`${module.id}: namespace re-exports need a runtime namespace object; use named re-exports`);
      }
      if (entry.all && entry.source) {
        const target = modules.get(resolveSpecifier(module, entry.source, workspace));
        if (!target) continue;
        for (const [name, value] of exportTable(target)) {
          if (name !== 'default') table.set(name, value);
        }
        continue;
      }
      table.set(entry.exported, resolveExport(module, entry.exported));
    }
    return table;
  };

  /** @type {Map<string, Map<string, any>>} */
  const tables = new Map();
  for (const module of modules.values()) tables.set(module.id, exportTable(module));

  // Resolve every import to a linker symbol before rewriting any AST.
  for (const module of modules.values()) {
    /** @type {Map<string,string>} */
    const names = new Map();
    /** @type {Map<string,Module>} */
    const namespaces = new Map();
    module.linkNames = names;
    module.linkNamespaces = namespaces;
    for (const imp of module.imports || []) {
      const target = modules.get(imp.resolved);
      if (!target) continue;
      if (imp.kind === 'side-effect') continue;
      if (imp.kind === 'namespace') {
        namespaces.set(imp.local, target);
        continue;
      }
      const value = resolveExport(target, imp.imported || 'default');
      names.set(imp.local, value.name);
    }
  }

  /** @type {any[]} */
  const fields = [];
  /** @type {any[]} */
  const classes = [];
  /** @type {{field: any, module: Module, renames: Map<string,string>}[]} */
  const pendingFields = [];
  /** @type {any[]} */
  const programs = [];
  /** @type {any[]} */
  const functions = [];
  /** @type {any[]} */
  const files = [];
  /** @type {string[]} */
  const order = [];

  // Dependency cycles are expected: importing both ways means both modules
  // share the same linker symbols, not that the graph is invalid. Only
  // initializer calls need an order, so condense strongly connected components
  // and emit each one in a stable order. Tarjan emits components with their
  // dependencies first.
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {Map<string, number>} */
  const low = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const sccStack = [];
  /** @type {string[][]} */
  const components = [];
  let nextIndex = 0;
  /** @param {string} id */
  const strongConnect = (id) => {
    index.set(id, nextIndex);
    low.set(id, nextIndex);
    nextIndex++;
    sccStack.push(id);
    onStack.add(id);
    for (const depId of modules.get(id)?.dependencies || []) {
      if (!modules.has(depId)) continue;
      if (!index.has(depId)) {
        strongConnect(depId);
        low.set(id, Math.min(low.get(id), low.get(depId)));
      } else if (onStack.has(depId)) {
        low.set(id, Math.min(low.get(id), index.get(depId)));
      }
    }
    if (low.get(id) === index.get(id)) {
      /** @type {string[]} */
      const component = [];
      let member;
      do {
        member = sccStack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== id);
      components.push(component.sort());
    }
  };
  for (const entry of entries) {
    if (!index.has(entry.id)) strongConnect(entry.id);
  }
  for (const component of components) order.push(...component);

  for (const id of order) {
    const module = modules.get(id);
    const program = module.ast;
    /** @type {Map<string,any>} */
    const renames = new Map();
    for (const fn of program.functions || []) {
      const next = linkerName(module, fn.name);
      renames.set(fn.name, next);
      fn.name = next;
      if (fn === program.functions.find((f) => f.moduleInit) ||
          (module.init && fn.name === module.init)) module.init = next;
    }
    if (program.module) program.module.init = module.init;

    // Exported top-level variables become owned globals with linker-unique
    // names. Their initializers move to the field declaration so the global
    // init stage runs them before any module body.
    const holder = (program.functions || []).find(
      (f) => f.syntheticMain || f.moduleInit);
    const body = holder ? holder.body.body : [];
    /** @type {Set<string>} */
    const exportedVars = new Set();
    for (const entry of module.exports || []) {
      if (!entry.local) continue;
      if ((body || []).some((s) => s.kind === 'vardecl' && s.name === entry.local)) {
        exportedVars.add(entry.local);
      }
    }
    for (const name of exportedVars) {
      const decl = body.find((s) => s.kind === 'vardecl' && s.name === name);
      const symbol = linkerName(module, name);
      pendingFields.push({
        field: {
          kind: 'field',
          name: symbol,
          type: decl.type || null,
          rawType: decl.rawType || null,
          init: decl.init || null,
          sourcePath: module.id,
          esmGlobal: true,
        },
        module,
        renames,
      });
      renames.set(name, symbol);
    }
    if (holder) {
      holder.body.body = body.filter(
        (s) => !(s.kind === 'vardecl' && exportedVars.has(s.name)));
    }

    /** @type {Map<string, Map<string,string>>} */
    const namespaceExports = new Map();
    const namespaceTargets = new Set([
      ...module.linkNamespaces.values(),
      ...(module.dynamicImports || new Map()).values(),
    ]);
    for (const target of namespaceTargets) {
      /** @type {Map<string,string>} */
      const table = new Map();
      for (const [name, value] of tables.get(target.id) || []) table.set(name, value.name);
      namespaceExports.set(target.id, table);
    }
    for (const pending of pendingFields.filter((p) => p.module === module)) {
      pending.field.init = rewriteBindings(
        pending.field.init, pending.renames,
        pending.module.linkNamespaces, namespaceExports,
        new Map(), pending.module);
      pending.field.init = rewriteBindings(
        pending.field.init, pending.module.linkNames, new Map(), new Map(),
        new Map(), pending.module);
      fields.push(pending.field);
    }
    for (const fn of program.functions || []) {
      rewriteBindings(fn, renames, module.linkNamespaces, namespaceExports,
        new Map(), module);
    }
    for (const cls of program.classes || []) {
      rewriteBindings(cls, renames, module.linkNamespaces, namespaceExports,
        new Map(), module);
    }

    // Import aliases are rewritten after module-local names so an alias never
    // captures a local declaration with the same spelling.
    for (const fn of program.functions || []) {
      rewriteBindings(fn, module.linkNames, new Map(), new Map(),
        new Map(), module);
    }
    for (const cls of program.classes || []) {
      rewriteBindings(cls, module.linkNames, new Map(), new Map(),
        new Map(), module);
    }

    resolveJsTypes(program, options.bindings, { file: module.id });
    programs.push(program);
    functions.push(...(program.functions || []));
    classes.push(...(program.classes || []));
    files.push({ path: module.id, functions: (program.functions || []).length });
  }

  // Each entry's main calls every non-entry module initializer in dependency
  // order; only one entry main runs in the native artifact.
  for (const entry of entries) {
    const main = (entry.ast.functions || []).find((f) => f.name === 'main');
    if (!main || !main.body || !Array.isArray(main.body.body)) continue;
    /** @type {any[]} */
    const calls = [];
    for (const id of order) {
      if (id === entry.id) continue;
      const dep = modules.get(id);
      if (!dep || !dep.init) continue;
      const fn = (dep.ast.functions || []).find((f) => f.name === dep.init);
      if (!fn) continue;
      calls.push({
        kind: 'expr',
        expr: { kind: 'call', callee: { kind: 'var', name: dep.init }, args: [] },
        esmInit: dep.id,
      });
    }
    if (calls.length) {
      main.body.body = [...calls, ...main.body.body];
      resolveJsTypes(entry.ast, options.bindings, { file: entry.id });
    }
  }

  return {
    kind: 'ESMLink',
    programs,
    functions,
    fields,
    classes,
    files,
    modules: [...modules.values()],
    entries,
    order,
  };
}
