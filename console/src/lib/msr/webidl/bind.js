/**
 * WebIDL -> runtime binding table.
 *
 * The JavaScript front end never guesses where a runtime object lives. A dotted
 * JavaScript path (`console.log`, `uefi.allocatePool`, `document.body.append`)
 * either matches a binding produced here or the parser treats it as an
 * ordinary JavaScript member access.
 *
 * Extended attributes:
 *   [Path=a.b]         JavaScript path of the interface/namespace
 *   [Symbol=name]      runtime symbol for an operation (or attribute getter)
 *   [SetSymbol=name]   runtime symbol for an attribute setter
 *   [Builtin=println]  expand to the shared print helpers (per argument type)
 *   [GetBuiltin=print] expand an attribute read to the print helpers
 *   [ReturnFirst]      the call yields its first argument (no runtime call)
 *   [Variadic]         accept any number of arguments
 *   [NoReturn]         the runtime symbol returns void even if IDL says not
 *   [Target=uefi]      binding only exists when the target OS matches
 */

import { parseWebIdl } from './parse.js';

/** Runtime symbols the MIR knows how to link. */
export const RUNTIME_SYMBOLS = new Set([
  '__print_str', '__println_str',
  '__print_int', '__println_int',
  '__print_uint', '__println_uint',
  '__print_float', '__println_float',
  '__print_char', '__println_char', '__println',
  '__uefi_alloc', '__uefi_free', '__uefi_write',
  '__uefi_stall', '__uefi_get_time',
  '__uart_write',
  '__gop_clear', '__gop_pixel', '__gop_fill_rect',
  '__gop_width', '__gop_height',
  '__doc_write', '__doc_writeln', '__doc_append', '__doc_clear',
  '__doc_text', '__doc_set_text',
  '__script_document_write', '__script_document_writeln',
  '__script_window_open',
  'exit',
]);

const INT_TYPES = new Set([
  'byte', 'octet', 'short', 'unsigned short',
  'long', 'unsigned long', 'long long', 'unsigned long long', 'bigint',
  'long?', 'unsigned long?',
]);
const FLOAT_TYPES = new Set([
  'float', 'double', 'unrestricted float', 'unrestricted double',
]);
const STRING_TYPES = new Set(['DOMString', 'USVString', 'ByteString']);

/**
 * Map an IDL type spelling to a MIR type name.
 * @param {string} type
 * @param {Map<string,string>} typedefs
 * @returns {string}
 */
export function idlToMir(type, typedefs = new Map()) {
  let t = String(type || 'any').trim();
  if (t.endsWith('?')) t = t.slice(0, -1);
  if (t.endsWith('[]')) return 'void*';
  if (t.startsWith('sequence<') || t.startsWith('record<') ||
      t.startsWith('Promise<')) return 'void*';
  if (typedefs.has(t)) return idlToMir(typedefs.get(t), typedefs);
  if (t === 'void') return 'void';
  if (t === 'boolean') return 'bool';
  if (t === 'any') return 'any';
  if (t === 'object') return 'void*';
  if (INT_TYPES.has(t) || /^unsigned\s/.test(t)) {
    return /^unsigned/.test(t) ? 'unsigned long' : 'long';
  }
  if (FLOAT_TYPES.has(t)) return 'double';
  if (STRING_TYPES.has(t)) return 'char*';
  // Named interface/dictionary/callback type: an opaque handle.
  return 'void*';
}

/** @param {any[]} attrs @param {string} name */
function ext(attrs, name) {
  return (attrs || []).find((a) => a.name === name) || null;
}

/** @param {any[]} attrs @param {string} name */
function extValue(attrs, name) {
  const a = ext(attrs, name);
  return a ? a.value : null;
}

/** @typedef {{path: string, type: string, symbol: string|null,
 *             builtin: string|null, getSymbol: string|null,
 *             getBuiltin: string|null, returnFirst: boolean,
 *             setter: boolean}} AttrBinding */

/**
 * Build a binding table from WebIDL source text.
 *
 * @param {string} source
 * @param {{os?: string, file?: string}} [opts]
 * @returns {{
 *   operations: Map<string, any>,
 *   attributes: Map<string, AttrBinding>,
 *   roots: Set<string>,
 *   declarations: Array<{symbol: string, params: string[], ret: string,
 *                        varargs: boolean}>,
 *   interfaces: Map<string, any>,
 * }}
 */
export function compileWebIdl(source, opts = {}) {
  const parsed = parseWebIdl(source, opts.file || null);
  const os = opts.os || null;
  /** @type {Map<string, any>} */
  const operations = new Map();
  /** @type {Map<string, AttrBinding>} */
  const attributes = new Map();
  /** @type {Map<string, any>} */
  const interfaces = new Map();
  const roots = new Set();
  const declarations = new Map();

  const declare = (symbol, params, ret, varargs) => {
    if (!RUNTIME_SYMBOLS.has(symbol)) {
      throw new SyntaxError(
        `WebIDL binding references unknown runtime symbol '${symbol}'` +
        (opts.file ? ` in ${opts.file}` : ''));
    }
    const key = `${symbol}\u0000${ret}\u0000${params.join(',')}\u0000${varargs ? 1 : 0}`;
    if (!declarations.has(key)) {
      declarations.set(key, { symbol, params, ret, varargs });
    }
    if (symbol === 'exit') return;
  };

  /** Resolve the `[Path]` of an interface, falling back to its name. */
  function pathOf(def) {
    return extValue(def.extended, 'Path') || def.name;
  }

  /** A member is active for this target when `[Target=...]` matches. */
  function active(attrs) {
    const target = extValue(attrs, 'Target');
    return !target || !os || target === os ||
      (os === 'uefi' && target === 'uefi') ||
      (os !== 'uefi' && target === 'native');
  }

  for (const def of parsed.definitions) {
    if (def.kind !== 'interface' && def.kind !== 'namespace') continue;
    if (!active(def.extended)) continue;
    const ifacePath = pathOf(def);
    roots.add(ifacePath.split('.')[0]);
    interfaces.set(def.name, {
      name: def.name, path: ifacePath, kind: def.kind,
      base: def.base || null, extended: def.extended,
    });

    for (const raw of def.members) {
      if (!active(raw.extended || [])) continue;
      if (raw.kind === 'const') continue;

      if (raw.kind === 'attribute') {
        const path = `${ifacePath}.${raw.name}`;
        const type = idlToMir(raw.type, parsed.typedefs);
        const setSymbol = extValue(raw.extended, 'SetSymbol') ||
          extValue(raw.extended, 'Symbol');
        const getSymbol = extValue(raw.extended, 'GetSymbol') ||
          (raw.readonly ? extValue(raw.extended, 'Symbol') : null);
        const setBuiltin = extValue(raw.extended, 'Builtin');
        const getBuiltin = extValue(raw.extended, 'GetBuiltin');
        if (setSymbol) {
          declare(setSymbol, [idlToMir(raw.type, parsed.typedefs)], 'void', false);
        }
        if (getSymbol) declare(getSymbol, [], type, false);
        attributes.set(path, {
          path, type, setSymbol: setSymbol || null,
          builtin: setBuiltin || null,
          getSymbol: getSymbol || null,
          getBuiltin: getBuiltin || null,
          returnFirst: !!ext(raw.extended, 'ReturnFirst'),
          setter: raw.setter !== false && !raw.readonly,
        });
        continue;
      }

      if (raw.kind !== 'operation' && raw.kind !== 'constructor') continue;
      const path = raw.kind === 'constructor'
        ? ifacePath
        : `${ifacePath}.${raw.name}`;
      const params = (raw.params || []).map((p) => ({
        name: p.name,
        type: idlToMir(p.type, parsed.typedefs),
        idlType: p.type,
        optional: !!p.optional,
        variadic: !!p.variadic,
      }));
      const variadic = !!ext(raw.extended, 'Variadic') ||
        params.some((p) => p.variadic);
      const symbol = extValue(raw.extended, 'Symbol');
      const builtin = extValue(raw.extended, 'Builtin');
      const returnFirst = !!ext(raw.extended, 'ReturnFirst');
      let ret = idlToMir(raw.type, parsed.typedefs);
      if (ext(raw.extended, 'NoReturn')) ret = 'void';
      if (raw.kind === 'constructor') ret = 'void*';

      if (symbol) {
        const bad = params.find((p) => p.type === 'any');
        if (bad) {
          throw new SyntaxError(
            `binding '${path}': symbol '${symbol}' cannot take an 'any' ` +
            `parameter '${bad.name}' (use a concrete IDL type)` +
            (opts.file ? ` in ${opts.file}` : ''));
        }
        const fixed = params
          .filter((p) => !p.variadic)
          .map((p) => p.type);
        declare(symbol, fixed, ret, variadic);
      } else if (!builtin && !returnFirst && raw.kind !== 'constructor') {
        throw new SyntaxError(
          `binding '${path}' has no [Symbol], [Builtin] or [ReturnFirst] ` +
          `(nothing to call)` + (opts.file ? ` in ${opts.file}` : ''));
      }

      operations.set(path, {
        path, name: raw.name, kind: raw.kind,
        iface: def.name, ifacePath,
        ret, idlRet: raw.type, params, variadic, symbol: symbol || null,
        builtin: builtin || null, returnFirst,
        ctor: raw.kind === 'constructor',
        extended: raw.extended || [],
      });
    }
  }

  return {
    operations,
    attributes,
    roots,
    declarations: [...declarations.values()],
    interfaces,
  };
}

/**
 * Merge binding tables. Later tables override earlier paths, and declarations
 * are unioned by signature. User WebIDL is layered on top of the built-ins, so
 * an application can point an existing path at another runtime symbol.
 * @param {...any} tables
 */
export function mergeBindings(...tables) {
  const operations = new Map();
  const attributes = new Map();
  const roots = new Set();
  const interfaces = new Map();
  const decl = new Map();
  for (const t of tables) {
    if (!t) continue;
    for (const [k, v] of t.operations) operations.set(k, v);
    for (const [k, v] of t.attributes) attributes.set(k, v);
    for (const r of t.roots) roots.add(r);
    for (const [k, v] of t.interfaces) interfaces.set(k, v);
    for (const d of t.declarations || []) {
      const key = `${d.symbol}\u0000${d.ret}\u0000${d.params.join(',')}\u0000${d.varargs ? 1 : 0}`;
      decl.set(key, d);
    }
  }
  return {
    operations, attributes, roots, interfaces,
    declarations: [...decl.values()],
  };
}
