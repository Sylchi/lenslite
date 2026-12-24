/**
 * AST -> MIR lowering.
 *
 * This is the shared middle end. It consumes the common Program shape produced
 * by lib/lang/parse.js (Java/Kotlin) and lib/lang/cppparse.js (C/C++), and it
 * knows nothing about AArch64, x86-64 or the ELF writers.
 *
 * First slice scope (deliberately strict, never silently wrong):
 *   - scalar locals/params/globals, pointers, arrays, strings
 *   - arithmetic, comparisons, short-circuit &&/||, ternary
 *   - if/while/do/for/range-for/switch, break/continue/return
 *   - direct calls, a small builtin runtime surface, heap arrays
 *   - lowering failures are MIRError with a line number
 *
 * Since the first slice this also lowers: struct/class layout and field
 * access, constructors (including init lists and default arguments),
 * functional construction (`P p = P(...)`), virtual dispatch, aggregate
 * pass/return by value, goto, static members and locals, aggregates as
 * compile-time global initializers, C++ lambdas/closures (captureless,
 * explicit and default captures, `[this]`, nested and copied closures), and
 * user-defined operator dispatch (binary, subscript, dereference, conversion,
 * increment/decrement and assignment operators), C++17 structured
 * bindings (by value and `auto&`), C++ references (reference parameters
 * receive the referent address; local `T&`/`auto&` declarations alias their
 * referent), and overload resolution for free functions, constructors and
 * methods. Java enhanced for-loops lower through the same typed loops; Java
 * arrays allocate an element-count word before their data so the loop can
 * recover the length.
 *
 * Not lowered yet (each rejects with MIRError, never a guess):
 * exceptions/tables, templates in MIR, GC/managed objects.
 */

import {
  T, ptr, array, func, typeKey, typeWidth, typeAlign, sameType, pointee,
  isInt, isFloat, isPtr, isVoid, typeName, struct,
  classType, defineStruct, defineStructLayout, initializableFields,
} from './types.js';
import { createModule, createFunction, Builder } from './ir.js';
import {
  expandClassTemplates, specializeFunctionTemplate,
} from '../lang/templates.js';
import { mangle, substType, templateArgFromPattern } from '../lang/cppcodegen.js';
import { env as switchValue } from '../debug.js';

export class MIRError extends Error {
  /** @param {string} message @param {any} [node] @param {string} [fn] */
  constructor(message, node = null, fn = '') {
    const lineNo = nodeLine(node);
    const line = lineNo != null ? `:${lineNo}` : '';
    super(`${fn ? `${fn}${line}: ` : line ? `${line.slice(1)}: ` : ''}${message}`);
    this.name = 'MIRError';
    this.node = node;
    this.line = lineNo;
    this.functionName = fn || null;
    this.file = node && (node.sourcePath || node.file) || null;
  }
}

/** Find the nearest source line on a node or one of its syntactic children. */
function nodeLine(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (node.line != null) return node.line;
  for (const key of ['object', 'target', 'callee', 'operand', 'expr', 'value',
    'left', 'right', 'cond', 'then', 'else', 'init', 'body']) {
    const child = node[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      const l = nodeLine(child, depth + 1);
      if (l != null) return l;
    }
  }
  return null;
}

const VOID_PTR = ptr(T.void);
const STRING = ptr(T.i8);
/**
 * JavaScript string value: an explicit byte slice. `len` is a UTF-8 byte
 * count, so `.length` is a load and concatenation knows the exact size to
 * reserve. C/C++ strings stay bare `ptr<i8>` (NUL-terminated); only the JS
 * front end opts into the pair.
 */
const JS_STRING = struct('__js_string', [
  { name: 'data', type: STRING },
  { name: 'len', type: T.i64 },
]);

/**
 * True for the postfix spelling of `operator++`/`operator--`. The parser
 * gives both forms the same name; the postfix one is the version with the
 * dummy `int` parameter.
 * @param {any} node
 */
function isPostfixOperator(node) {
  return !!node &&
    (node.name === 'operator++' || node.name === 'operator--') &&
    (node.params || []).length === 1;
}

/**
 * Canonical function key. Postfix increment/decrement gets a distinct suffix
 * because C++ declares prefix and postfix with the same name; without it the
 * two definitions collide in the single-signature function map.
 * @param {string|null} owner @param {any} node
 */
function functionCanonical(owner, node) {
  const name = `${node.name}${isPostfixOperator(node) ? '$post' : ''}`;
  return owner ? `${owner}.${name}` : name;
}

/**
 * Normalised source spelling of one declared parameter, used to tell true
 * overloads apart from redeclarations. Top-level cv-qualifiers and whitespace
 * do not distinguish overloads.
 * @param {any} p
 */
function paramSpelling(p) {
  return String((p && (p.rawType || p.type)) || 'int')
    .replace(/\b(?:const|volatile|register|mutable|static|constexpr)\b/g, '')
    .replace(/\s+/g, '')
    .trim() || 'int';
}

/**
 * Signature suffix for an overload group. MIR names are internal, so a
 * readable sanitised spelling is enough; `mangle`-style hex escapes keep
 * `int*`, `int&` and `int` distinct.
 * @param {any[]} params
 */
function sourceSignature(params) {
  const parts = (params || []).map((p) =>
    paramSpelling(p).replace(/[^A-Za-z0-9_]/g,
      (c) => `_${c.charCodeAt(0).toString(16)}_`));
  return parts.length ? parts.join('__') : 'void';
}

/**
 * Split a comma-separated type list, respecting nested `()`, `<>` and `[]`.
 * @param {string} text
 * @returns {string[]}
 */
function splitTypeList(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '<' || c === '[') depth++;
    else if (c === ')' || c === '>' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

/** C library spellings that map onto the freestanding runtime. */
const LIBC_ALIASES = {
  malloc: '__malloc', calloc: '__calloc', realloc: '__realloc', free: '__free',
  memset: '__memset', memcpy: '__memcpy', memmove: '__memmove', memcmp: '__memcmp',
  strlen: '__strlen', strcmp: '__strcmp', strcpy: '__strcpy',
  strchr: '__strchr', strrchr: '__strrchr', strstr: '__strstr',
  strncpy: '__strncpy', strncmp: '__strncmp', memchr: '__memchr',
  strcat: '__strcat_c', strncat: '__strncat', strdup: '__strdup',
  atoi: '__atoi', atol: '__atol', strtol: '__strtol',
  abs: '__abs', labs: '__labs',
  open: '__open', read: '__read', write: '__write', close: '__close',
  lseek: '__lseek', mkdir: '__mkdir', unlink: '__unlink',
  fstat: '__fstat', stat: '__stat', lstat: '__lstat',
  fcntl: '__fcntl',
  strerror: '__strerror',
  snprintf: '__snprintf', vsnprintf: '__vsnprintf', sprintf: '__sprintf',
  abort: '__abort',
};

/** GCC/Clang builtins with an exact freestanding-runtime lowering. */
const BUILTIN_CALLS = {
  __builtin_ctz: { name: '__ctz64', params: [T.i64], ret: T.i64 },
  __builtin_ctzl: { name: '__ctz64', params: [T.i64], ret: T.i64 },
  __builtin_ctzll: { name: '__ctz64', params: [T.i64], ret: T.i64 },
  __builtin_clz: { name: '__clz64', params: [T.i64], ret: T.i64 },
  __builtin_clzl: { name: '__clz64', params: [T.i64], ret: T.i64 },
  __builtin_clzll: { name: '__clz64', params: [T.i64], ret: T.i64 },
  __builtin_popcount: { name: '__popcount64', params: [T.i64], ret: T.i64 },
  __builtin_popcountl: { name: '__popcount64', params: [T.i64], ret: T.i64 },
  __builtin_popcountll: { name: '__popcount64', params: [T.i64], ret: T.i64 },
  __builtin_bswap16: { name: '__bswap16', params: [T.i64], ret: T.i64 },
  __builtin_bswap32: { name: '__bswap32', params: [T.i64], ret: T.i64 },
  __builtin_bswap64: { name: '__bswap64', params: [T.i64], ret: T.i64 },
  __builtin_memcpy: { name: '__memcpy', params: [VOID_PTR, VOID_PTR, T.i64], ret: VOID_PTR },
  __builtin_memmove: { name: '__memmove', params: [VOID_PTR, VOID_PTR, T.i64], ret: VOID_PTR },
  __builtin_memset: { name: '__memset', params: [VOID_PTR, T.i64, T.i64], ret: VOID_PTR },
  __builtin_memcmp: { name: '__memcmp', params: [VOID_PTR, VOID_PTR, T.i64], ret: T.i64 },
  __builtin_strlen: { name: '__strlen', params: [STRING], ret: T.i64 },
  __builtin_strcmp: { name: '__strcmp', params: [STRING, STRING], ret: T.i64 },
  __builtin_strcpy: { name: '__strcpy', params: [STRING, STRING], ret: STRING },
  __builtin_trap: { name: '__abort', params: [], ret: T.void },
};

/**
 * AST expression kinds. In value position (`a ? b : c`, expression-bodied
 * functions) a node may be a bare expression rather than a statement wrapper.
 */
const EXPR_KINDS = new Set([
  'num', 'str', 'var', 'binary', 'unary', 'cond', 'call', 'cast', 'preinc',
  'postinc', 'assign', 'index', 'member', 'newarray', 'arrayinit', 'sizeof',
  'seq', 'notnull', 'instanceof', 'lambda', 'methodref', 'new', 'delete',
  'spread', 'builtin', 'opaque', 'asm', 'sizeofPack',
  'offsetof',
]);


/** Memoised spellings: type text is pure input and MIR types are interned. */
const MIR_TYPE_CACHE = new Map();
const MIR_TYPE_NONE = Symbol('none');
/** Sentinel for cached "no such class / no such type" answers. */
const NO_TYPE = Symbol('no-type');

/** C-like type text -> MIR type. Unknown/class types become opaque pointers. */
export function mirType(text) {
  if (!text) return null;
  const key = String(text);
  const hit = MIR_TYPE_CACHE.get(key);
  if (hit !== undefined) return hit === MIR_TYPE_NONE ? null : hit;
  const value = mirTypeUncached(key);
  MIR_TYPE_CACHE.set(key, value === null ? MIR_TYPE_NONE : value);
  return value;
}

/** @param {string} text */
function mirTypeUncached(text) {
  let s = String(text).trim();
  s = s.replace(/\b(constexpr|const|volatile|static|extern|thread_local|inline|mutable|register|signed|typename|struct|class)\b/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  s = s.replace(/\s*::\s*/g, '::');
  if (s === 'auto' || s === 'decltype(auto)') return null;

  // References are pointers in the MIR; assignment semantics are preserved by
  // the front-end lowering, not by the type system.
  if (s.endsWith('&')) {
    const base = mirType(s.slice(0, -1));
    return ptr(base || T.void);
  }
  // Pointer declarators, including `char **`.
  if (s.endsWith('*')) {
    const base = mirType(s.slice(0, -1).trim());
    return ptr(base || T.void);
  }
  // Arrays: `T[N]` is an aggregate, `T[]` is a pointer (Java/C decay).
  const m = s.match(/^(.*?)\[\s*(\d*)\s*\]$/);
  if (m) {
    const elem = mirType(m[1]) || T.void;
    return m[2] ? array(Number(m[2]), elem) : ptr(elem);
  }
  // C++ `std::array<T, N>` is a fixed-size aggregate for lowering purposes.
  const sa = s.match(/^(?:std\s*::\s*)?array\s*<\s*(.*?)\s*,\s*(\d+)\s*>$/);
  if (sa) {
    const elem = mirType(sa[1]) || T.void;
    return array(Number(sa[2]), elem);
  }
  // Function pointer / parenthesised declarator: keep it opaque for now.
  if (s.includes('(')) return VOID_PTR;

  const last = s.split(/[\s:]+/).filter(Boolean).pop() || s;
  const low = last.toLowerCase();
  // `std::string_view` is a non-owning byte span; the runtime surface treats
  // it like a C string.
  if (low === 'string_view') return STRING;
  const unsigned = /\bunsigned\b/.test(s) ||
    low === 'size_t' || low === 'uintptr_t' || low === 'uint8_t' ||
    low === 'uint8' || /^uint(16|32|64)/.test(low);
  // The C++ front end normalises multi-word builtins without spaces
  // (`unsigned long` -> `unsignedlong`); recover the two-word spelling.
  const compact = low.match(/^(unsigned|signed)?(char|short|int|long|longlong)$/);
  if (compact) {
    const isUnsigned = compact[1] === 'unsigned' ||
      (compact[1] == null && unsigned);
    if (compact[2] === 'char') return isUnsigned ? T.u8 : T.i8;
    return isUnsigned ? T.u64 : T.i64;
  }
  if (low === 'void') return T.void;
  if (low === 'bool' || low === 'boolean') return T.i1;
  // Owned typed arrays use short element spellings. They must resolve to real
  // scalar MIR types so their count headers and element stores have the right
  // width; an opaque pointer here would silently make every element 1 byte.
  if (low === 'u8') return T.u8;
  if (low === 'i8') return T.i8;
  if (low === 'u16' || low === 'i16') return T.i16;
  if (low === 'u32' || low === 'i32') return T.i32;
  if (low === 'char' || low === 'byte' ||
      low === 'int8' || low === 'int8_t' || low === 'uint8' || low === 'uint8_t') {
    return unsigned ? T.u8 : T.i8;
  }
  if (low === 'float' || low === 'float32' || low === 'f32') return T.f32;
  if (low === 'double' || low === 'float64' || low === 'f64' ||
      low === 'longdouble') return T.f64;
  if (low === 'int' || low === 'long' || low === 'short' || low === 'size_t' ||
      low === 'ssize_t' || low === 'ptrdiff_t' || low === 'intptr_t' ||
      low === 'uintptr_t' || low === 'off_t' || low === 'time_t' ||
      low === 'clock_t' || low === 'dev_t' || low === 'ino_t' ||
      low === 'mode_t' || low === 'pid_t' || low === 'uid_t' ||
      low === 'gid_t' || low === 'suseconds_t' || low === 'rlim_t' ||
      /^(u?int(16|32|64)(_t)?)$/.test(low) ||
      low === 'unsigned' || low === 'integer' || low === 'number') {
    return unsigned ? T.u64 : T.i64;
  }
  if (low === 'string' || low === 'str' || low === 'charsequence') return STRING;
  if (low === 'unit' || low === 'nil') return T.void;
  // Everything else (classes, interfaces, template types) is an opaque pointer.
  return VOID_PTR;
}

function isStringType(t) {
  return isJsString(t) || (!!t && isPtr(t) && t.elem && t.elem.kind === 'i8');
}

/** True for the explicit `(ptr, len)` JavaScript string pair. @param {any} t */
function isJsString(t) {
  return !!t && t.kind === 'struct' && t.name === '__js_string';
}

/** A distinct integer type for each enum, used for overload ranking. */
function enumType(name) {
  return Object.freeze({ kind: 'i64', bits: 64, signed: true, enumName: name });
}

function isNumeric(t) {
  return isInt(t) || isFloat(t);
}

/**
 * The declared type of a variable/field. The C++ front end keeps the spelling
 * in `rawType` (e.g. `double`, `unsigned long`, `char *`) while normalising
 * `type`, so prefer `rawType` and apply explicit array dimensions.
 * @param {any} node
 */
function declMirType(node) {
  if (!node) return null;
  const base = mirType(node.rawType || node.type);
  const spelling = String(node.rawType || node.type || '');
  if (node.isArray && !/[\[\]]/.test(spelling)) {
    const dims = node.arrayDims && node.arrayDims.length
      ? node.arrayDims
      : (node.arraySize ? [node.arraySize] : null);
    if (dims) {
      let t = base || T.void;
      for (let i = dims.length - 1; i >= 0; i--) {
        const d = dims[i];
        if (d && d.kind === 'num' && Number.isInteger(d.value) && d.value >= 0) {
          t = array(d.value, t);
        } else {
          // Variable-length array: addressable storage, pointer element type.
          t = ptr(t);
        }
      }
      return t;
    }
  }
  return base;
}

/** Both front ends use different field names for literal array elements. */
function arrayInitItems(node) {
  if (!node) return [];
  return node.items || node.elems || [];
}


function alignTo(n, a) {
  return a <= 1 ? n : Math.ceil(n / a) * a;
}

/** ------------------------------------------------------------------ builtins */

const BUILTINS = [
  ['__print_str', [STRING], T.void],
  ['__println_str', [STRING], T.void],
  ['__print_int', [T.i64], T.void],
  ['__println_int', [T.i64], T.void],
  ['__print_uint', [T.i64], T.void],
  ['__println_uint', [T.i64], T.void],
  ['__println_char', [T.i64], T.void],
  ['__print_float', [T.f64], T.void],
  ['__println_float', [T.f64], T.void],
  ['__print_char', [T.i64], T.void],
  ['__println', [], T.void],
  ['__strcat', [STRING, STRING], STRING],
  ['__stralloc', [T.i64], STRING],
  ['__js_strcmp', [STRING, T.i64, STRING, T.i64], T.i64],
  ['__intcat', [STRING, T.i64], STRING],
  ['__floatcat', [STRING, T.f64], STRING],
  ['__strcmp', [STRING, STRING], T.i64],
  ['__strlen', [STRING], T.i64],
  ['__malloc', [T.i64], ptr(T.i8)],
  ['__calloc', [T.i64, T.i64], ptr(T.i8)],
  ['__realloc', [VOID_PTR, T.i64], ptr(T.i8)],
  ['__free', [VOID_PTR], T.void],
  ['__memset', [VOID_PTR, T.i64, T.i64], VOID_PTR],
  ['__memcpy', [VOID_PTR, VOID_PTR, T.i64], VOID_PTR],
  ['__memmove', [VOID_PTR, VOID_PTR, T.i64], VOID_PTR],
  ['__memcmp', [VOID_PTR, VOID_PTR, T.i64], T.i64],
  ['__strcpy', [STRING, STRING], STRING],
  ['__strchr', [STRING, T.i64], STRING],
  ['__strrchr', [STRING, T.i64], STRING],
  ['__strstr', [STRING, STRING], STRING],
  ['__strncpy', [STRING, STRING, T.i64], STRING],
  ['__strncmp', [STRING, STRING, T.i64], T.i64],
  ['__memchr', [VOID_PTR, T.i64, T.i64], VOID_PTR],
  ['__strcat_c', [STRING, STRING], STRING],
  ['__strncat', [STRING, STRING, T.i64], STRING],
  ['__strdup', [STRING], STRING],
  ['__atoi', [STRING], T.i64],
  ['__atol', [STRING], T.i64],
  ['__strtol', [STRING, VOID_PTR, T.i64], T.i64],
  ['__abs', [T.i64], T.i64],
  ['__labs', [T.i64], T.i64],
  ['__open', [STRING, T.i64, T.i64], T.i64],
  ['__read', [T.i64, VOID_PTR, T.i64], T.i64],
  ['__write', [T.i64, VOID_PTR, T.i64], T.i64],
  ['__close', [T.i64], T.i64],
  ['__lseek', [T.i64, T.i64, T.i64], T.i64],
  ['__fcntl', [T.i64, T.i64], T.i64, true],
  ['__strerror', [T.i64], STRING],
  ['__mkdir', [STRING, T.i64], T.i64],
  ['__unlink', [STRING], T.i64],
  ['__fstat', [T.i64, VOID_PTR], T.i64],
  ['__stat', [STRING, VOID_PTR], T.i64],
  ['__lstat', [STRING, VOID_PTR], T.i64],
  ['__snprintf', [STRING, T.i64, STRING], T.i64, true],
  ['__vsnprintf', [STRING, T.i64, STRING, VOID_PTR], T.i64],
  ['__sprintf', [STRING, STRING], T.i64, true],
  ['__ctz64', [T.i64], T.i64],
  ['__clz64', [T.i64], T.i64],
  ['__popcount64', [T.i64], T.i64],
  ['__bswap16', [T.i64], T.i64],
  ['__bswap32', [T.i64], T.i64],
  ['__bswap64', [T.i64], T.i64],
  ['__abort', [], T.void],
  ['__puts', [STRING], T.i64],
  ['__putchar', [T.i64], T.i64],
  ['__printf', [STRING], T.i64, true],
  ['exit', [T.i64], T.void],
];

/** ------------------------------------------------------------------ lowering */

class Lowerer {
  /**
   * @param {any} program
   * @param {{name?: string, strict?: boolean, target?: any}} [opts]
   */
  constructor(program, opts = {}) {
    this.program = program;
    this.opts = opts;
    this.strict = opts.strict !== false;
    this.module = createModule(opts.name || this.defaultName(program), opts.target || {});
    /** @type {Map<string, any>} */
    this.globals = new Map();
    /** @type {Map<any, any>} static-local declaration node -> global */
    this.staticLocals = new Map();
    /** @type {Map<string, any>} */
    this.functions = new Map();
    /**
     * C++ default-argument expressions per functions-map key, in source-param
     * order: `null` where a parameter has no default. Calls may evaluate these
     * at the call site, exactly like the AST back ends' `emitArgs`.
     * @type {Map<string, any[]>}
     */
    this.defaults = new Map();
    /** Source of `__lambda_N` / `__clo_N` names, matching the AST back ends. */
    this.lambdaSeq = 0;
    /**
     * Heap closure layouts, keyed by the closure struct name (`__clo_N`);
     * each value is the registered lambda def envelope (see
     * `registerLambda`), whose `cloType`/`caps` describe the block layout.
     * @type {Map<string, any>}
     */
    this.cloTypes = new Map();
    /** @type {Map<string, any>} */
    this.declares = new Map();
    /**
     * Functions declared by the source but never defined. Strict mode fails a
     * call that needs one; permissive mode links it through a `return 0` stub.
     * @type {Map<string, {owner: string|null, reason: string}>}
     */
    this.undefinedFunctions = new Map();
    /** Emitted stub functions, surfaced as `gen.stubbed` by every back end. */
    this.stubs = [];
    /** @type {Map<string, any>} */
    this.stubFunctions = new Map();
    /** Base-subobject offsets, keyed `<derived key>\0<base name>`. */
    this.baseOffsets = new Map();
    /** @type {Map<string, any>} */
    this.strings = new Map();
    /** @type {Map<string, any>} interned `(ptr, len)` descriptors for JS */
    this.jsStrings = new Map();
    /** @type {{global: any, node: any}[]} */
    this.pendingInits = [];
    /** @type {Map<string, {node: any, owner: string|null, canonical: string, params: any[], ret: any}>} */
    this.defs = new Map();
    /**
     * Overload candidates keyed by their source linkage group (`name` for a
     * free function, `Owner.name` for a method). A group with one candidate
     * keeps the historical canonical name; a group with several gets a
     * signature suffix per candidate.
     * @type {Map<string, any[]>}
     */
    this.overloadGroups = new Map();
    /** @type {Map<string, any[]>} owner class name -> its candidates */
    this.ownerCandidates = new Map();
    /**
     * Method candidates by bare source name, used when a call's receiver type
     * is not statically known and the old flattened `obj.method` path applies.
     * @type {Map<string, any[]>}
     */
    this.methodNameCandidates = new Map();
    /** @type {WeakMap<any, any>} declaration node -> overload candidate */
    this.nodeCandidate = new WeakMap();
    /**
     * Uninstantiated function templates by linkage key (`name`, or
     * `Owner.name`). A call materialises a concrete specialization through
     * `specializeTemplateCall`.
     * @type {Map<string, {node: any, owner: string|null}>}
     */
    this.templateFunctions = new Map();
    /**
     * Call-site specializations already materialised, keyed by
     * `owner|template|types`.
     * @type {Map<string, {canonical: string, sig: any, def: any}>}
     */
    this.fnSpecializations = new Map();
    /** @type {Map<string, any>} simple class name -> ClassDecl */
    this.classMap = new Map();
    /**
     * Uninstantiated class templates by simple name. They are not registered
     * as concrete classes (their fields use parameter types), but type
     * resolution must still recognise their template-ids to reject them with
     * a clear error rather than an opaque pointer.
     * @type {Map<string, any>}
     */
    this.templateClasses = new Map();
    /** @type {Map<string, any>} class name -> named MIR struct type */
    this.classTypes = new Map();
    /** @type {Map<string, {fields: any[], struct: any, hasVtable: boolean, vtable: any}>} */
    this.classLayouts = new Map();
    /** @type {Map<string, {methods: any[], hasVtable: boolean, global: any|null}>} */
    this.vtables = new Map();
    /** @type {Map<string, string>} typedef alias -> spelling */
    this.typeAliases = program.typeAliases instanceof Map
      ? program.typeAliases : new Map(program.typeAliases || []);
    /** @type {Map<string, number>} enumerator name -> constant value */
    this.enumValues = new Map();
    /** @type {Map<string, any>} enum name -> distinct integer type */
    this.enumTypes = new Map();
    /** @type {Map<string, string>} enumerator spelling -> enum name */
    this.enumMembers = new Map();
    /** @type {Set<string>} typedef names known to declare function pointers */
    this.fnPtrTypes = program.fnPtrTypes instanceof Set
      ? program.fnPtrTypes : new Set(program.fnPtrTypes || []);
    /** @type {any} */
    this.cur = null;
    /** @type {Map<string, any>} spelling -> resolved type (or NO_TYPE) */
    this.typeCache = new Map();
    /** @type {Map<string, any>} spelling -> class record (or NO_TYPE) */
    this.classNameCache = new Map();
    /** @type {Map<any, Set<string>>} function node -> goto labels */
    this.functionLabels = new Map();
  }

  defaultName(program) {
    const first = (program.files || [])[0];
    if (first && first.path) return first.path.replace(/^.*[\\/]/, '');
    return 'module';
  }

  // ------------------------------------------------------------ object model

  /** True for the C++ front end (classes are values, not references). */
  get isCpp() {
    return this.program.typeAliases instanceof Map ||
      (this.program.classes || []).some(
        (c) => c && c.keyword && c.keyword !== 'class' && c.keyword !== 'interface');
  }

  /**
   * True for the JavaScript front end. JS strings lower to the explicit
   * `(ptr, len)` pair; every other language keeps bare C strings.
   */
  get isJs() {
    return this.program.lang === 'metalscript';
  }

  /**
   * True for the Java/Kotlin front end. A program parsed directly (unit tests)
   * carries no `lang`, so the shared Java/Kotlin shapes are the non-C++ ones;
   * Rust marks itself explicitly.
   */
  get isJava() {
    if (this.program.lang) return this.program.lang === 'java';
    return !this.isCpp;
  }

  /** Collect every concrete class declaration before any type is resolved. */
  collectClasses() {
    const walk = (classes, parent = null) => {
      for (const c of classes || []) {
        if (!c || c.kind !== 'ClassDecl') continue;
        if (c.keyword === 'enum') {
          if (c.name && !this.enumTypes.has(c.name)) {
            this.enumTypes.set(c.name, enumType(c.name));
          }
          let next = 0;
          for (const m of c.members || []) {
            if (!m || m.kind !== 'enumerator') continue;
            const explicit = m.value ? this.constInt(m.value) : null;
            const value = explicit == null ? next : explicit;
            this.enumValues.set(m.name, value);
            if (c.name) {
              this.enumValues.set(`${c.name}::${m.name}`, value);
              this.enumMembers.set(m.name, c.name);
              this.enumMembers.set(`${c.name}::${m.name}`, c.name);
            }
            next = value + 1;
          }
          continue;
        }
        const hasParams = !!(c.templateParams && c.templateParams.length);
        if (hasParams && c.name) {
          if (!this.templateClasses.has(c.name)) {
            this.templateClasses.set(c.name, c);
          }
        }
        if (!hasParams && c.name) {
          const key = c.qualifiedName || (parent ? `${parent}::${c.name}` : c.name);
          const rec = { node: c, key, name: c.name };
          // First declaration of a simple name wins; qualified spellings stay
          // addressable for namespaces with colliding short names.
          if (!this.classMap.has(c.name)) this.classMap.set(c.name, rec);
          if (!this.classMap.has(key)) this.classMap.set(key, rec);
          if (!this.classTypes.has(key)) this.classTypes.set(key, classType(key));
          rec.type = this.classTypes.get(key);
        }
        walk((c.members || []).filter((m) => m && m.kind === 'ClassDecl'),
          c.qualifiedName || (parent ? `${parent}::${c.name}` : c.name));
      }
    };
    walk(this.program.classes);
  }

  /** @param {string} name */
  lookupClass(name) {
    if (!name) return null;
    const key = String(name);
    const hit = this.classNameCache.get(key);
    if (hit !== undefined) return hit === NO_TYPE ? null : hit;
    const s = key.trim().replace(/^::/, '');
    const direct = this.classMap.get(s);
    if (direct) {
      this.classNameCache.set(key, direct);
      return direct;
    }
    const last = s.split('::').filter(Boolean).pop();
    const found = (last ? this.classMap.get(last) : null) || null;
    this.classNameCache.set(key, found === null ? NO_TYPE : found);
    return found;
  }

  /** @param {string} name */
  classStruct(name) {
    const rec = this.lookupClass(name);
    return rec ? rec.type : null;
  }

  /** @param {any} node */
  isStaticFunction(node) {
    return !!(node && (node.isStatic || (node.mods || []).includes('static')));
  }

  /**
   * True when a source parameter is a C++ reference (`T&` / `T&&`). MIR passes
   * the referent address; the callee binds an `isRef` local that loads
   * through it, so writes reach the caller's object.
   * @param {any} p
   */
  paramIsRef(p) {
    if (!p) return false;
    const spelling = String(p.rawType || p.type || '').replace(/\s+/g, ' ').trim();
    return /&\s*$/.test(spelling);
  }

  /**
   * Reference flags behind a function-pointer initializer, so an indirect call
   * can marshal reference arguments. Only the forms with a known signature are
   * recorded: lambdas and named functions.
   * @param {any} node
   * @returns {boolean[]|null}
   */
  functionPtrRefParams(node) {
    if (!node) return null;
    if (node.kind === 'lambda') {
      const def = this.registerLambda(node);
      return def.refParams || null;
    }
    if (node.kind === 'var' && !this.lookup(node.name)) {
      const sig = this.signaturesLookup(node.name);
      return sig && sig.refParams ? sig.refParams : null;
    }
    return null;
  }

  /**
   * Resolve a declared type spelling to MIR, aware of classes and typedefs.
   * In C++ a class name is an inline aggregate; in Java/Kotlin it is a
   * reference. Explicit `*`/`&` always produce a pointer.
   * @param {string} text
   * @param {Set<string>} [seen]
   */
  resolveType(text, seen = new Set(), node = null) {
    if (!text) return null;
    // Alias-cycle guards are context-dependent; only cache top-level calls.
    if (seen.size !== 0) return this.resolveTypeUncached(text, seen, node);
    const key = String(text);
    const hit = this.typeCache.get(key);
    if (hit !== undefined) return hit === NO_TYPE ? null : hit;
    const value = this.resolveTypeUncached(key, seen, node);
    this.typeCache.set(key, value === null ? NO_TYPE : value);
    return value;
  }

  /** @param {string} text @param {Set<string>} seen @param {any} node */
  resolveTypeUncached(text, seen, node) {
    let s = String(text).trim();
    s = s.replace(/\b(constexpr|const|volatile|static|extern|thread_local|inline|mutable|register|typename|struct|class|enum)\b/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s) return null;
    s = s.replace(/\s*::\s*/g, '::');
    if (s === 'auto' || s === 'decltype(auto)') return null;
    // JavaScript has one string type: the explicit `(ptr, len)` UTF-8 slice.
    // Runtime-binding declarations are typed separately (`mirType`), so runtime
    // symbols such as `__print_str` keep their bare `char*` signature.
    if (this.isJs) {
      const bare = s.replace(/\s+/g, '').toLowerCase();
      if (bare === 'char*' || bare === 'string' || bare === 'str' ||
          bare === 'charsequence') {
        return JS_STRING;
      }
    }
    const enumName = s.split('::').filter(Boolean).pop();
    if (enumName && this.enumTypes.has(enumName)) return this.enumTypes.get(enumName);
    if (s.includes('<')) {
      s = s.replace(/\s*<\s*/g, '<').replace(/\s*,\s*/g, ', ').replace(/\s*>\s*/g, '>');
    }

    // An rvalue reference (`T&&`) denotes the same referent type as `T&`; the
    // extra `&` must not nest one pointer inside another.
    if (s.endsWith('&&')) {
      const base = this.resolveType(s.slice(0, -2), seen, node);
      return ptr(base || T.void);
    }
    if (s.endsWith('&')) {
      const base = this.resolveType(s.slice(0, -1), seen, node);
      return ptr(base || T.void);
    }
    if (s.endsWith('*')) {
      const base = this.resolveType(s.slice(0, -1), seen, node);
      return ptr(base || T.void);
    }
    const m = s.match(/^(.*?)\[\s*(\d*)\s*\]$/);
    if (m) {
      const elem = this.resolveType(m[1], seen, node) || T.void;
      return m[2] ? array(Number(m[2]), elem) : ptr(elem);
    }
    // A concrete class — including a materialised template specialization —
    // already has a layout. Try it before the template-id rejection so
    // `Box<int>` resolves once `expandClassTemplates` has cloned it.
    const concrete = this.lookupClass(s);
    if (concrete) return this.isCpp ? concrete.type : ptr(concrete.type);
    // A template-id naming one of this program's own class templates has no
    // materialised layout. Reject it explicitly instead of falling through to
    // an opaque pointer that later fails as a non-object.
    const tplId = s.match(/^([^<]+)</);
    if (tplId) {
      const base = tplId[1].trim().split('::').filter(Boolean).pop() || '';
      if (this.templateClasses.has(base)) {
        throw this.err(`class template '${s}' is not lowered in MIR yet`, node);
      }
    }
    // Inline function-pointer declarators (`Ret (*)(params)`) carry a concrete
    // signature once the front end keeps the spelling. A typed pointer lets
    // indirect calls marshal reference arguments and lets an overloaded
    // function be resolved when its address is taken.
    const fp = s.match(/^(.*?)\s*\(\s*\*\s*\)\s*\((.*)\)$/);
    if (fp) {
      const ret = this.resolveType(fp[1], seen, node) || T.void;
      const params = splitTypeList(fp[2])
        .filter((p) => p && p !== 'void')
        .map((p) => this.resolveType(p, seen, node) || T.i64);
      return ptr(func(params, ret));
    }
    // Parenthesised function-pointer declarators stay opaque for now.
    if (s.includes('(')) return VOID_PTR;
    // Typedefs resolve before the opaque function-pointer fallback: a typedef
    // alias now records a concrete `Ret (*)(types)` target, so it can recover
    // the signature. Aliases whose target is not a signature still resolve to
    // their underlying type.
    const alias = this.typeAliases.get(s);
    if (alias && !seen.has(s)) {
      seen.add(s);
      const resolved = this.resolveType(alias, seen, node);
      if (resolved) return resolved;
    }
    // Function-pointer typedefs without a recorded signature stay opaque.
    if (this.fnPtrTypes.has(s)) return VOID_PTR;

    return mirType(s);
  }

  /** Fold an integer constant expression, including enumerators. */
  constInt(node) {
    if (!node) return null;
    switch (node.kind) {
      case 'num': return Number.isFinite(node.value) ? node.value : null;
      case 'var': return this.enumValues.has(node.name)
        ? this.enumValues.get(node.name) : null;
      case 'cast': return this.constInt(node.operand);
      case 'unary': {
        const v = this.constInt(node.operand);
        if (v == null) return null;
        if (node.op === '-') return -v;
        if (node.op === '+') return v;
        if (node.op === '~') return ~v;
        return null;
      }
      case 'binary': {
        const a = this.constInt(node.left);
        const b = this.constInt(node.right);
        if (a == null || b == null) return null;
        switch (node.op) {
          case '+': return a + b;
          case '-': return a - b;
          case '*': return a * b;
          case '/': return b === 0 ? null : Math.trunc(a / b);
          case '%': return b === 0 ? null : a % b;
          case '<<': return a << b;
          case '>>': return a >> b;
          case '|': return a | b;
          case '&': return a & b;
          case '^': return a ^ b;
          default: return null;
        }
      }
      default: return null;
    }
  }

  /** Declared type of a variable/field, including array dimensions. */
  declaredType(node) {
    if (!node) return null;
    const base = this.resolveType(node.rawType || node.type, new Set(), node);
    const spelling = String(node.rawType || node.type || '');
    if (node.isArray && !/[\[\]]/.test(spelling)) {
      const dims = node.arrayDims && node.arrayDims.length
        ? node.arrayDims
        : (node.arraySize ? [node.arraySize] : null);
      if (dims) {
        let t = base || T.void;
        for (let i = dims.length - 1; i >= 0; i--) {
          const d = dims[i];
          if (d && d.kind === 'num' && Number.isInteger(d.value) && d.value >= 0) {
            t = array(d.value, t);
          } else if (node.isGlobal) {
            // Unsized global: the aggregate initializer supplies the count.
            t = array(0, t);
          } else {
            // Unsized local: a string or brace initializer supplies the
            // extent (`uint8_t table[] = { ... };`).
            const init = i === dims.length - 1 || i === 0
              ? node.init : null;
            let count = 0;
            if (init && init.kind === 'str') {
              count = Buffer.byteLength(String(init.value || ''), 'utf8') + 1;
            } else if (init && init.kind === 'arrayinit') {
              count = arrayInitItems(init).length;
            }
            t = count > 0 ? array(count, t) : ptr(t);
          }
        }
        return t;
      }
    }
    return base;
  }

  /** @param {any} node */
  fieldType(node) {
    return this.declaredType(node) || T.i64;
  }

  /** Signature discriminator for overloaded virtual slots. */
  methodSig(node) {
    return (node.params || []).map((p) => typeKey(this.declaredType(p) || T.i64)).join(',');
  }

  /**
   * Build field layouts first (with one hidden vtable slot when needed), then
   * vtable globals. Called before functions are lowered so signatures can use
   * the final aggregate types.
   */
  buildClassLayouts() {
    const records = [];
    const seen = new Set();
    for (const rec of this.classMap.values()) {
      if (seen.has(rec.key)) continue;
      seen.add(rec.key);
      records.push(rec);
    }

    // Vtables are independent of field layout: compute them first so class
    // layout knows whether offset 0 is reserved for the vtable pointer.
    const buildVtable = (rec, stack = new Set()) => {
      if (!rec) return { methods: [], hasVtable: false };
      if (this.vtables.has(rec.key)) return this.vtables.get(rec.key);
      if (stack.has(rec.key)) return { methods: [], hasVtable: false };
      stack.add(rec.key);
      const cls = rec.node;
      let methods = [];
      const baseRec = cls.bases && cls.bases.length
        ? this.lookupClass(cls.bases[0].name) : null;
      if (baseRec) {
        const inherited = buildVtable(baseRec, stack);
        methods = inherited.methods.map((m) => ({ ...m }));
      }
      for (const m of cls.members || []) {
        if (!m || m.kind !== 'function' || m.isConstructor ||
            this.isStaticFunction(m)) continue;
        const cand = this.nodeCandidate.get(m);
        const sig = cand ? cand.sigKey : this.methodSig(m);
        const idx = methods.findIndex((x) => x.name === m.name && x.sig === sig);
        const virtual = !!(m.isVirtual || m.isOverride || idx >= 0);
        if (!virtual) continue;
        const impl = cand ? cand.canonical : `${rec.name}.${m.name}`;
        if (idx >= 0) methods[idx] = { name: m.name, sig, impl };
        else methods.push({ name: m.name, sig, impl });
      }
      const info = { methods, hasVtable: methods.length > 0 };
      this.vtables.set(rec.key, info);
      stack.delete(rec.key);
      return info;
    };
    for (const rec of records) buildVtable(rec);

    // Explicit offset layout: base-first flattening, natural alignment, and
    // anonymous union/struct flattening (the parser represents unions as
    // nested ClassDecl nodes, not as fields).
    const alignUp = (n, a) => (a <= 1 ? n : Math.ceil(n / a) * a);
    const inlineLayout = (clsNode, stack) => {
      const isUnion = clsNode.keyword === 'union';
      let fields = [];
      let end = 0;
      let align = 1;
      for (const m of clsNode.members || []) {
        if (!m) continue;
        if (m.kind === 'field') {
          if (m.isStatic) continue;
          const type = this.fieldType(m);
          ensureTypeLayout(type, null, stack);
          const fa = typeAlign(type);
          const fw = typeWidth(type);
          const off = isUnion ? 0 : alignUp(end, fa);
          fields.push({
            name: m.name, type, offset: off,
            init: m.init || null, node: m, owner: clsNode.name,
          });
          end = isUnion ? Math.max(end, fw) : off + fw;
          align = Math.max(align, fa);
          continue;
        }
        if (m.kind === 'ClassDecl') {
          const anonymous = !m.name || m.name === 'anonymous' ||
            m.name.startsWith('anonymous');
          if (!anonymous) continue;
          const sub = inlineLayout(m, stack);
          const off = isUnion ? 0 : alignUp(end, sub.align);
          for (const f of sub.fields) {
            if (!fields.some((x) => x.name === f.name)) {
              fields.push({ ...f, offset: off + f.offset });
            }
          }
          end = isUnion ? Math.max(end, sub.size) : Math.max(end, off + sub.size);
          align = Math.max(align, sub.align);
        }
      }
      return { fields, size: alignUp(end, align), align };
    };

    const laidCache = new Map();
    let layoutRec = null;
    let finishLayout = null;
    const ensureTypeLayout = (type, excludeKey, stack) => {
      if (!type) return;
      if (type.kind === 'array') {
        ensureTypeLayout(type.elem, excludeKey, stack);
        return;
      }
      if (type.kind !== 'struct' || !type.identity) return;
      const rr = this.lookupClass(type.name);
      if (!rr || rr.key === excludeKey ||
          (stack && stack.has(rr.key))) return;
      // A field whose type is another aggregate needs that aggregate's real
      // size before the parent field offset is computed. `layoutRec` only
      // caches the raw field list, so publish the nested layout here too.
      if (!this.classLayouts.has(rr.key)) finishLayout(rr, stack || new Set());
    };
    layoutRec = (rec, stack = new Set()) => {
      if (!rec) return { fields: [], size: 0, align: 1 };
      if (laidCache.has(rec.key)) return laidCache.get(rec.key);
      if (stack.has(rec.key)) return { fields: [], size: 0, align: 1 };
      stack.add(rec.key);
      const cls = rec.node;
      const vt = this.vtables.get(rec.key) || { methods: [], hasVtable: false };
      if (cls.keyword === 'union') {
        const laid = inlineLayout(cls, stack);
        laidCache.set(rec.key, laid);
        stack.delete(rec.key);
        return laid;
      }
      let fields = [];
      let end = 0;
      let align = 1;
      let baseHasVtable = false;
      for (const b of cls.bases || []) {
        const br = this.lookupClass(b && b.name);
        if (!br) continue;
        const bl = layoutRec(br, stack);
        const baseVt = !!((this.vtables.get(br.key) || {}).hasVtable);
        // A polymorphic derived class puts its vtable pointer in front of a
        // non-polymorphic base subobject.
        const shift = vt.hasVtable && !baseVt ? 8 : 0;
        // Each base occupies its own subobject; only the first starts at zero.
        const baseOff = alignUp(end, bl.align) + shift;
        this.baseOffsets.set(`${rec.key}\0${br.name}`, baseOff);
        if (b && b.name) this.baseOffsets.set(`${rec.key}\0${b.name}`, baseOff);
        baseHasVtable = baseHasVtable || baseVt;
        for (const f of bl.fields) {
          if (f.name === '$vtable') continue;
          if (!fields.some((x) => x.name === f.name)) {
            fields.push({ ...f, offset: f.offset + baseOff });
          }
        }
        end = Math.max(end, baseOff + bl.size);
        align = Math.max(align, bl.align);
      }
      if (vt.hasVtable) {
        if (!baseHasVtable) end = Math.max(end, 8);
        align = Math.max(align, 8);
      }
      for (const m of cls.members || []) {
        if (!m) continue;
        if (m.kind === 'field') {
          if (m.isStatic) continue;
          const type = this.fieldType(m);
          ensureTypeLayout(type, rec.key, stack);
          const fa = typeAlign(type);
          const fw = typeWidth(type);
          const off = alignUp(end, fa);
          fields.push({
            name: m.name, type, offset: off,
            init: m.init || null, node: m, owner: rec.name,
          });
          end = off + fw;
          align = Math.max(align, fa);
          continue;
        }
        if (m.kind === 'ClassDecl') {
          const anonymous = !m.name || m.name === 'anonymous' ||
            m.name.startsWith('anonymous');
          if (!anonymous) continue;
          const sub = inlineLayout(m);
          const off = alignUp(end, sub.align);
          for (const f of sub.fields) {
            if (!fields.some((x) => x.name === f.name)) {
              fields.push({ ...f, offset: off + f.offset });
            }
          }
          end = Math.max(end, off + sub.size);
          align = Math.max(align, sub.align);
        }
      }
      const laid = { fields, size: alignUp(end, align), align };
      laidCache.set(rec.key, laid);
      stack.delete(rec.key);
      return laid;
    };

    finishLayout = (rec, stack = new Set()) => {
      if (!rec || this.classLayouts.has(rec.key)) {
        return this.classLayouts.get(rec && rec.key) || { fields: [] };
      }
      const vt = this.vtables.get(rec.key) || { methods: [], hasVtable: false };
      const laid = layoutRec(rec, stack);
      const all = [];
      if (vt.hasVtable) {
        all.push({ name: '$vtable', type: ptr(T.i8), offset: 0 });
      }
      for (const f of laid.fields) {
        all.push({
          name: f.name, type: f.type, offset: f.offset,
        });
      }
      defineStructLayout(rec.type, all, laid.size, laid.align);
      if (switchValue('DEBUG_MIR_LAYOUT') && rec.name === switchValue('DEBUG_MIR_LAYOUT')) {
        console.error('LAYOUT', rec.key, rec.type.size,
          all.map((f) => `${f.name}@${f.offset}:${typeName(f.type)}`).join(' '));
      }
      const entry = {
        rec, fields: laid.fields, struct: rec.type,
        hasVtable: vt.hasVtable, vtable: vt,
      };
      this.classLayouts.set(rec.key, entry);
      return entry;
    };

    for (const rec of records) {
      finishLayout(rec);
    }

    // Vtable storage: an array of pointer-sized slots. The entries are function
    // addresses (`{kind:'func'}` initializers) patched by a back end.
    for (const rec of records) {
      const vt = this.vtables.get(rec.key);
      if (!vt || !vt.hasVtable) continue;
      const name = `__vtable_${rec.name.replace(/[^\w]/g, '_')}`;
      const g = {
        name,
        linkage: 'internal',
        kind: 'array',
        type: array(vt.methods.length, ptr(T.i8)),
        count: 1,
        align: 8,
        vtableFor: rec.name,
        init: {
          kind: 'array',
          elems: vt.methods.map((m) => ({ kind: 'func', name: m.impl })),
        },
      };
      this.module.globals.push(g);
      vt.global = g;
    }
  }

  /** @param {string} className */
  classLayout(className) {
    const rec = this.lookupClass(className);
    return rec ? this.classLayouts.get(rec.key) || null : null;
  }

  /**
   * Byte offset of the `toName` base subobject inside a `fromName` object.
   * Walks the recorded per-class base offsets so nested multiple inheritance
   * accumulates correctly. @param {string} fromName @param {string} toName
   * @returns {number}
   */
  baseOffsetBetween(fromName, toName) {
    if (!fromName || !toName || fromName === toName) return 0;
    const start = this.lookupClass(fromName);
    if (!start) return 0;
    const seen = new Set();
    const walk = (rec, acc) => {
      if (!rec || seen.has(rec.key)) return null;
      seen.add(rec.key);
      for (const b of rec.node.bases || []) {
        const br = this.lookupClass(b && b.name);
        if (!br) continue;
        const off = this.baseOffsets.get(`${rec.key}\0${br.name}`) || 0;
        const total = acc + off;
        if (br.name === toName || br.key === toName) return total;
        const nested = walk(br, total);
        if (nested != null) return nested;
      }
      return null;
    };
    const found = walk(start, 0);
    return found == null ? 0 : found;
  }

  /** @param {string} className @param {string} field */
  fieldInfo(className, field) {
    const layout = this.classLayout(className);
    if (!layout) return null;
    return layout.fields.find((f) => f.name === field) || null;
  }

  /**
   * Resolve a static data member, including one inherited from a base class.
   * Static members live in `this.globals` under `Owner.name`, never in the
   * instance layout. `D::count` therefore finds `C.count` when `D : C`.
   * @param {string} className @param {string} field
   * @returns {any|null}
   */
  findStaticField(className, field) {
    const seen = new Set();
    const walk = (name) => {
      const rec = this.lookupClass(name);
      if (!rec || seen.has(rec.key)) return null;
      seen.add(rec.key);
      const g = this.findGlobal(`${rec.name}.${field}`);
      if (g) return g;
      for (const b of rec.node.bases || []) {
        if (!b || !b.name) continue;
        const inherited = walk(b.name);
        if (inherited) return inherited;
      }
      return null;
    };
    return walk(className);
  }

  /**
   * Record the source default-argument expressions of a definition or
   * declaration, keyed like `this.functions` so call sites can fill them.
   * @param {string} key @param {any[]|undefined} sourceParams
   */
  rememberDefaults(key, sourceParams) {
    if (!Array.isArray(sourceParams) || this.defaults.has(key)) return;
    if (!sourceParams.some((p) => p && p.default)) return;
    this.defaults.set(key, sourceParams.map((p) => (p && p.default) || null));
  }

  /**
   * Fill omitted trailing C++ default arguments. `defaults[i]` is the default
   * expression for parameter `i`, or `null` when that parameter has none; a
   * gap means the call is not fillable and is reported by the caller's normal
   * arity check.
   * @param {any[]|null} [defaults] @param {any[]} args
   * @returns {any[]|null} the filled source expression list, or null
   */
  fillParamsDefaults(defaults, args) {
    if (!Array.isArray(defaults) || args.length >= defaults.length) return null;
    for (let i = args.length; i < defaults.length; i++) {
      if (!defaults[i]) return null;
    }
    return [...args, ...defaults.slice(args.length)];
  }

  /**
   * Defaults recorded under a `this.functions` key, if any.
   * @param {string} key @param {any[]} args
   * @returns {any[]|null}
   */
  fillDefaults(key, args) {
    const d = this.defaults.get(key) || null;
    return this.fillParamsDefaults(d, args);
  }

  /**
   * Overload candidates for `owner.name` declared by `className` or a base.
   * Derived declarations hide a base declaration with the same source
   * signature (an override); distinct base overloads stay visible.
   * @param {string} className @param {string} name
   * @returns {any[]}
   */
  methodCandidates(className, name) {
    const out = [];
    const sigs = new Set();
    const seen = new Set();
    const walk = (cn) => {
      const rec = this.lookupClass(cn);
      if (!rec || seen.has(rec.key)) return;
      seen.add(rec.key);
      for (const m of rec.node.members || []) {
        if (!m || m.kind !== 'function' || m.name !== name || m.isConstructor) {
          continue;
        }
        const cand = this.nodeCandidate.get(m);
        if (!cand || sigs.has(cand.sigKey)) continue;
        sigs.add(cand.sigKey);
        out.push(cand);
      }
      for (const b of rec.node.bases || []) walk(b && b.name);
    };
    walk(className);
    return out;
  }

  /**
   * Constructor candidates declared directly by a class. Constructors are not
   * inherited, so no base walk is needed.
   * @param {string} className @returns {any[]}
   */
  constructorCandidates(className) {
    const rec = this.lookupClass(className);
    if (!rec) return [];
    const out = [];
    for (const m of rec.node.members || []) {
      if (!m || m.kind !== 'function' || !m.isConstructor) continue;
      const cand = this.nodeCandidate.get(m);
      if (cand) out.push(cand);
    }
    return out;
  }

  /**
   * True when `className` is `base` or derives from it.
   * @param {string} className @param {string} base
   */
  classDerivesFrom(className, base) {
    if (!className || !base) return false;
    if (className === base) return true;
    const seen = new Set();
    const walk = (cn) => {
      const rec = this.lookupClass(cn);
      if (!rec || seen.has(rec.key)) return false;
      seen.add(rec.key);
      for (const b of rec.node.bases || []) {
        if (!b || !b.name) continue;
        if (b.name === base || walk(b.name)) return true;
      }
      return false;
    };
    return walk(className);
  }

  /**
   * Score one call argument against one declared parameter. Higher is better;
   * `null` means the argument cannot bind at all. MIR collapses integer
   * widths, so `int`/`long` overloads tie here and are reported as ambiguous
   * instead of silently picking one.
   * @param {any} argType @param {any} paramType
   * @param {boolean} [isRef] @param {any} [argNode]
   * @returns {number|null}
   */
  typeMatchScore(argType, paramType, isRef = false, argNode = null) {
    if (!paramType) return 0;
    if (isRef && isPtr(paramType)) {
      const target = pointee(paramType);
      let s = argType ? this.typeMatchScore(argType, target, false, argNode) : 0;
      if (s == null) return null;
      // An lvalue binds more naturally to `T&` than to a by-value overload.
      if (this.isLValueNode(argNode)) s += 1;
      return s;
    }
    if (!argType) return 0;
    if (sameType(argType, paramType)) return 4;
    const ai = isInt(argType);
    const pi = isInt(paramType);
    if (ai && pi) return 2;
    if (isFloat(argType) && isFloat(paramType)) return 2;
    if (ai && isFloat(paramType)) return 1;
    if (isFloat(argType) && pi) return 0;
    if (argType.kind === 'array' && isPtr(paramType)) {
      const pe = pointee(paramType);
      if (sameType(argType.elem, pe)) return 3;
      if (isVoid(pe)) return 2;
      return 1;
    }
    if (isPtr(argType) && isPtr(paramType)) {
      const ae = pointee(argType);
      const pe = pointee(paramType);
      if (sameType(ae, pe)) return 4;
      if (isVoid(pe)) return 2;
      if (isVoid(ae)) return 1;
      if (ae.kind === 'struct' && pe.kind === 'struct' &&
          this.classDerivesFrom(ae.name, pe.name)) return 3;
      if ((ae.kind === 'i8' || ae.kind === 'u8') &&
          (pe.kind === 'i8' || pe.kind === 'u8')) return 2;
      return null;
    }
    if (ai && isPtr(paramType)) return 1; // null pointer constant
    if (isPtr(argType) && pi) return 0;
    if (argType.kind === 'struct' && paramType.kind === 'struct') {
      if (argType.name === paramType.name) return 4;
      if (this.classDerivesFrom(argType.name, paramType.name)) return 3;
      return null;
    }
    // A non-class argument can bind to a class parameter through a
    // single-argument converting constructor (`std::map<std::string, int>`'s
    // `operator[](std::string)` called with `"a"`). Rank the conversion below
    // every direct match so a `const char*` overload still wins.
    if (paramType.kind === 'struct' && argNode && !this._conversionDepth) {
      this._conversionDepth = (this._conversionDepth || 0) + 1;
      let convertible;
      try {
        convertible = !!this.resolveConstructor(
          paramType.name, [argNode], argNode, true);
      } finally {
        this._conversionDepth--;
      }
      if (convertible) return 1;
    }
    return null;
  }

  /**
   * Score one candidate against call-site argument nodes. Returns null when
   * the candidate cannot accept the call; otherwise the summed match score,
   * preferring the overload that needs no default filling.
   * @param {any} cand @param {any[]} argNodes
   * @returns {{score: number, exact: boolean}|null}
   */
  scoreCandidate(cand, argNodes) {
    const ps = cand.sourceParams || [];
    const argc = argNodes.length;
    const exact = argc === ps.length;
    if (!exact) {
      if (argc > ps.length) return null;
      for (let i = argc; i < ps.length; i++) {
        if (!(ps[i] && ps[i].default)) return null;
      }
    }
    let score = 0;
    for (let i = 0; i < argc; i++) {
      const isRef = !!(cand.sourceRefs && cand.sourceRefs[i]);
      const pt = this.declaredType(ps[i]) || T.i64;
      const at = this.inferType(argNodes[i]);
      const s = this.typeMatchScore(at, pt, isRef, argNodes[i]);
      if (s == null) return null;
      score += s;
    }
    // An exact-arity overload wins over one that needs a default filled.
    return { score: exact ? score : score - 0.5, exact };
  }

  /**
   * Choose one candidate. Exact arity beats default filling; among applicable
   * candidates the highest MIR-type score wins. A tie is an error because the
   * MIR cannot encode the source distinction (for example `int` vs `long`).
   * @param {any[]} cands @param {any[]} argNodes @param {any} node
   * @param {string} what @param {boolean} [optional] return null instead of
   *   throwing when no candidate accepts the arguments
   * @returns {any|null}
   */
  selectCandidate(cands, argNodes, node, what, optional = false) {
    if (!cands || !cands.length) return null;
    const scored = [];
    for (const c of cands) {
      const r = this.scoreCandidate(c, argNodes || []);
      if (r) scored.push({ cand: c, ...r });
    }
    if (!scored.length) {
      if (optional) return null;
      throw this.err(
        `no overload of ${what} accepts ${(argNodes || []).length} argument(s)`,
        node);
    }
    const exact = scored.filter((s) => s.exact);
    const pool = exact.length ? exact : scored;
    let best = -Infinity;
    for (const s of pool) if (s.score > best) best = s.score;
    const winners = pool.filter((s) => s.score === best);
    if (winners.length > 1) {
      const names = winners.map((w) => w.cand.canonical).join(', ');
      throw this.err(`ambiguous call to ${what}: ${names}`, node);
    }
    return winners[0].cand;
  }

  /**
   * Resolve an instance method call. Returns null when the class has no such
   * method at all; throws when the call is ambiguous.
   * @param {string} className @param {string} name @param {any[]} argNodes
   * @param {any} node @param {boolean} [optional]
   * @returns {any|null}
   */
  resolveMethod(className, name, argNodes, node, optional = false) {
    const cands = this.methodCandidates(className, name);
    if (!cands.length) return null;
    const cand = this.selectCandidate(
      cands, argNodes, node, `'${className}.${name}'`, optional);
    if (!cand) return null;
    const rec = this.lookupClass(cand.owner || className);
    return { ...cand, rec };
  }

  /**
   * Resolve a constructor call. Returns null when the class declares no
   * constructor; throws when the call is ambiguous or no overload matches.
   * @param {string} className @param {any[]} argNodes @param {any} node
   * @param {boolean} [optional]
   * @returns {any|null}
   */
  resolveConstructor(className, argNodes, node, optional = false) {
    const cands = this.constructorCandidates(className);
    if (!cands.length) return null;
    const cand = this.selectCandidate(
      cands, argNodes, node, `'${className}' constructor`, optional);
    if (!cand) return null;
    const rec = this.lookupClass(className);
    return { ...cand, rec };
  }

  /**
   * Resolve a free (non-member) function call by source name.
   * @param {string} name @param {any[]} argNodes @param {any} node
   * @param {boolean} [optional]
   * @returns {any|null}
   */
  resolveFree(name, argNodes, node, optional = false) {
    const group = this.overloadGroups.get(name);
    if (!group) return null;
    return this.selectCandidate(group, argNodes, node, `'${name}'`, optional);
  }

  /**
   * Flattened method lookup by bare name for a receiver whose static type is
   * unknown; the receiver is prepended to `argNodes`.
   * @param {string} name @param {any[]} argNodes @param {any} node
   * @returns {any|null}
   */
  resolveMethodByName(name, argNodes, node) {
    const list = this.methodNameCandidates.get(name);
    if (!list || !list.length) return null;
    // The first argument is the receiver; candidates describe source
    // parameters, which do not include the implicit `this` slot.
    const cand = this.selectCandidate(
      list, argNodes.slice(1), node, `'${name}'`);
    const rec = this.lookupClass(cand.owner || '');
    return { ...cand, rec };
  }

  /**
   * Find an uninstantiated member function template in `className` or a base.
   * @param {string} className @param {string} name
   * @param {Set<string>} [seen]
   * @returns {{node: any, owner: string|null}|null}
   */
  findMethodTemplate(className, name, seen = new Set()) {
    if (!className || seen.has(className)) return null;
    seen.add(className);
    const direct = this.templateFunctions.get(`${className}.${name}`);
    if (direct) return direct;
    const rec = this.lookupClass(className);
    for (const b of (rec && rec.node.bases) || []) {
      const hit = this.findMethodTemplate(b && b.name, name, seen);
      if (hit) return hit;
    }
    return null;
  }

  // ------------------------------------------------------ function templates

  /**
   * Materialise a function template for one call site. Repeated calls with the
   * same inferred arguments reuse the same specialization.
   *
   * @param {{node: any, owner: string|null}} entry
   * @param {any[]} argNodes
   * @param {any} at
   * @returns {{canonical: string, sig: any, def: any}}
   */
  specializeTemplateCall(entry, argNodes, at) {
    const target = entry.node;
    const owner = entry.owner || null;
    const types = this.inferTemplateTypeArgs(target, argNodes);
    const cacheKey = `${owner || ''}|${target.name}|${types.join(',')}`;
    const cached = this.fnSpecializations.get(cacheKey);
    if (cached) {
      const rec = owner ? this.lookupClass(owner) : null;
      return { ...cached, def: rec ? { ...cached.def, rec } : cached.def };
    }

    const { node } = specializeFunctionTemplate(target, types, mangle);
    const sourceParams = node.params || [];
    const declared = sourceParams.map((p, i) => ({
      name: p.name || `arg${i}`,
      type: this.declaredType(p) || T.i64,
    }));
    const params = [];
    if (owner && !this.isStaticFunction(node)) {
      const rec = this.lookupClass(owner);
      params.push({ name: 'this', type: ptr(rec ? rec.type : VOID_PTR) });
    }
    params.push(...declared);
    const sourceRefs = sourceParams.map((p) => this.paramIsRef(p));
    const refParams = [
      ...(params.length > declared.length ? [false] : []),
      ...sourceRefs,
    ];
    const ret = this.resolveType(node.retType, new Set(), node) || T.void;
    const groupKey = owner ? `${owner}.${target.name}` : target.name;
    let canonical = groupKey;
    if (this.overloadGroups.has(groupKey) || this.functions.has(groupKey)) {
      const base = `${groupKey}__${sourceSignature(sourceParams)}`;
      canonical = base;
      let n = 2;
      while (this.functions.has(canonical)) canonical = `${base}__${n++}`;
    }
    const sig = {
      name: canonical, params: params.map((p) => p.type), retType: ret,
      varargs: false, refParams, overloaded: false,
    };
    const def = {
      node, owner, canonical, params, ret, refParams,
      sourceParams, sourceRefs,
      sigKey: `${sourceSignature(sourceParams)}|` +
        sourceRefs.map((r) => (r ? '1' : '0')).join(''),
      bareName: target.name,
      groupKey,
      isCtor: !!node.isConstructor,
      isStatic: this.isStaticFunction(node),
      defaults: sourceParams.map((p) => (p && p.default) || null),
    };
    this.nodeCandidate.set(node, def);
    this.functions.set(canonical, sig);
    this.declares.delete(canonical);
    this.rememberDefaults(canonical, sourceParams);
    if (node.body) this.defs.set(canonical, def);
    else this.addDeclare(canonical, sig.params, ret);

    let group = this.overloadGroups.get(groupKey);
    if (!group) {
      group = [];
      this.overloadGroups.set(groupKey, group);
    }
    group.push(def);
    if (owner) {
      let owned = this.ownerCandidates.get(owner);
      if (!owned) {
        owned = [];
        this.ownerCandidates.set(owner, owned);
      }
      owned.push(def);
    }

    const result = { canonical, sig, def };
    this.fnSpecializations.set(cacheKey, result);
    const rec = owner ? this.lookupClass(owner) : null;
    return rec ? { ...result, def: { ...def, rec } } : result;
  }

  /**
   * Infer concrete template type arguments from a call's source-level argument
   * types. MIR collapses integer widths, so the spelling is only as precise as
   * the lowered type; class and pointer arguments keep their identities.
   * @param {any} target @param {any[]} argNodes
   * @returns {string[]}
   */
  inferTemplateTypeArgs(target, argNodes) {
    const params = target.templateParams || [];
    const packNames = new Set(target.templateParamPacks || params.packs || []);
    /** @type {Record<string,string>} */
    const map = {};
    const decls = target.params || [];
    for (let pi = 0; pi < decls.length && pi < (argNodes || []).length; pi++) {
      const ptype = decls[pi] && decls[pi].type;
      if (!ptype) continue;
      const concrete = this.sourceTypeOf(argNodes[pi]);
      if (!concrete) continue;
      let pattern = String(ptype);
      for (const [name, value] of Object.entries(map)) {
        pattern = substType(pattern, { [name]: value });
      }
      for (const tp of params) {
        if (packNames.has(tp) || map[tp] !== undefined) continue;
        const value = templateArgFromPattern(pattern, tp, concrete);
        if (value) map[tp] = value;
      }
    }
    return params.map((tp) => map[tp] || 'int');
  }

  /** Source spelling for a lowered type, used only for template inference. */
  sourceSpelling(t) {
    if (!t) return null;
    switch (t.kind) {
      case 'i1': return 'bool';
      case 'i8': case 'u8':
        return t.kind === 'u8' ? 'unsigned char' : 'char';
      case 'i16': case 'u16':
        return t.kind === 'u16' ? 'unsigned short' : 'short';
      case 'i32': case 'u32':
        return t.kind === 'u32' ? 'unsigned int' : 'int';
      case 'i64': case 'u64':
        return t.kind === 'u64' ? 'unsigned long long' : 'int';
      case 'f32': return 'float';
      case 'f64': return 'double';
      case 'ptr': {
        const elem = this.sourceSpelling(t.elem);
        return elem ? `${elem}*` : 'void*';
      }
      case 'array': {
        const elem = this.sourceSpelling(t.elem);
        return elem ? `${elem}*` : 'void*';
      }
      case 'struct': return t.name || null;
      case 'void': return 'void';
      default: return null;
    }
  }

  /**
   * Source-level type of a call argument, preferring an explicit cast spelling
   * and falling back to the lowered type.
   * @param {any} node
   * @returns {string|null}
   */
  sourceTypeOf(node) {
    if (!node) return null;
    if (node.kind === 'cast' && (node.type || node.castType)) {
      return String(node.type || node.castType);
    }
    if (node.kind === 'num') return node.float ? 'double' : 'int';
    if (node.kind === 'char') return 'char';
    if (node.kind === 'str') return 'char*';
    return this.sourceSpelling(this.inferType(node));
  }

  /**
   * Canonical name to use when a function is referenced as a value rather
   * than called. A single-candidate group keeps its bare name; an overloaded
   * group is resolved against the expected function-pointer type, and fails
   * when that is not enough to choose.
   * @param {string} name @param {any} expected @param {any} node
   * @returns {string}
   */
  functionAddressName(name, expected, node) {
    const group = this.overloadGroups.get(name);
    if (!group || group.length <= 1) {
      return group && group.length === 1 ? group[0].canonical : name;
    }
    const ft = expected && isPtr(expected) && expected.elem &&
      expected.elem.kind === 'func' ? expected.elem : null;
    if (ft) {
      const scored = [];
      for (const c of group) {
        const ps = c.sourceParams || [];
        if (ps.length !== ft.params.length) continue;
        let score = 0;
        let ok = true;
        for (let i = 0; i < ps.length; i++) {
          const pt = this.declaredType(ps[i]) || T.i64;
          const s = this.typeMatchScore(ft.params[i], pt);
          if (s == null) { ok = false; break; }
          score += s;
        }
        if (ok) scored.push({ cand: c, score });
      }
      let best = -Infinity;
      for (const s of scored) if (s.score > best) best = s.score;
      const winners = scored.filter((s) => s.score === best);
      if (winners.length === 1) return winners[0].cand.canonical;
    }
    throw this.err(`overloaded function '${name}' is used as a value`, node);
  }

  /** @param {string} className @param {string} name */
  vtableIndex(className, canonical) {
    const rec = this.lookupClass(className);
    if (!rec) return -1;
    // Walk to the class that introduced the slot, then index the derived
    // vtable (which starts with the base's slots in the same order).
    const info = this.vtables.get(rec.key);
    if (!info) return -1;
    return info.methods.findIndex((m) => m.impl === canonical);
  }

  lower() {
    // Template specialisations are a front-end rewrite: materialise every
    // concrete class used by a type before registering classes and functions.
    expandClassTemplates(this.program);
    this.collectClasses();
    this.declareBuiltins();
    // Functions are collected before class layouts so vtable entries can name
    // the final (possibly signature-suffixed) canonical overload.
    this.collectFunctions();
    this.buildClassLayouts();
    this.collectGlobals();
    for (const def of this.defs.values()) this.lowerFunction(def);
    if (this.pendingInits.length) this.lowerGlobalInit();
    this.module.declares = [...this.declares.values()].sort((a, b) => a.name.localeCompare(b.name));
    this.module.stubs = this.stubs;
    return this.module;
  }

  declareBuiltins() {
    for (const [name, params, ret, varargs] of BUILTINS) {
      this.addDeclare(name, params, ret, !!varargs);
    }
    // Runtime bindings from the JavaScript front end (WebIDL operations mapped to
    // runtime symbols). They are declarations, not undefined bodies: the MIR
    // links the symbol and the backend supplies its label.
    for (const b of this.program.bindings || []) {
      if (!b || !b.symbol) continue;
      const params = (b.params || []).map((t) => mirType(t) || T.i64);
      const ret = mirType(b.ret) || T.void;
      this.addDeclare(b.symbol, params, ret, !!b.varargs);
    }
    // C streams are external globals supplied by the platform layer. A back
    // end resolves the symbol; the MIR only records its type. `errno` is the
    // same shape: a mutable integer owned by the runtime.
    for (const [name, type] of [
      ['stdin', STRING], ['stdout', STRING], ['stderr', STRING],
      ['errno', T.i64],
    ]) {
      if (this.globals.has(name)) continue;
      const g = {
        name, linkage: 'external', kind: 'scalar', type,
        count: 1, align: 8, external: true,
      };
      this.globals.set(name, g);
      this.module.globals.push(g);
    }
  }

  /** @param {string} name @param {any[]} params @param {any} ret @param {boolean} [varargs] */
  addDeclare(name, params, ret, varargs = false) {
    if (this.declares.has(name)) return;
    const decl = { name, params, retType: ret, varargs };
    this.declares.set(name, decl);
    if (!this.functions.has(name)) {
      this.functions.set(name, { name, params, retType: ret, varargs, declared: true });
    }
  }

  collectFunctions() {
    const seen = new Set();
    /** @type {any[]} */
    const entries = [];
    const add = (node, owner) => {
      if (!node || node.kind !== 'function' || seen.has(node)) return;
      seen.add(node);
      // An uninstantiated template has no concrete signature. Record it by
      // linkage key so a call can materialise the right specialization; mapping
      // `T` to an opaque pointer would silently mis-lower the call.
      if (node.templateParams && node.templateParams.length) {
        const own = node.owner || owner || null;
        const key = own ? `${own}.${node.name}` : node.name;
        if (!this.templateFunctions.has(key)) {
          this.templateFunctions.set(key, { node, owner: own });
        }
        return;
      }
      const own = node.owner || owner || null;
      const groupKey = functionCanonical(own, node);
      const sourceParams = node.params || [];
      const declared = sourceParams.map((p, i) => ({
        name: p.name || `arg${i}`,
        type: this.declaredType(p) || T.i64,
      }));
      const params = [];
      // Instance methods (including constructors) take the object pointer as
      // an explicit first parameter, exactly like the flattened AST back ends.
      if (own && !this.isStaticFunction(node)) {
        const rec = this.lookupClass(own);
        params.push({ name: 'this', type: ptr(rec ? rec.type : VOID_PTR) });
      }
      params.push(...declared);
      // Reference flags stay aligned with `params`, including the implicit
      // `this` slot, so call sites can pass referent addresses.
      const sourceRefs = sourceParams.map((p) => this.paramIsRef(p));
      const refParams = [
        ...(params.length > declared.length ? [false] : []),
        ...sourceRefs,
      ];
      const ret = this.resolveType(node.retType, new Set(), node) || T.void;
      entries.push({
        node, owner: own, groupKey, sourceParams, sourceRefs,
        params, refParams, ret,
        // Redeclarations share a slot; distinct spellings are real overloads
        // even when they collapse onto one MIR type (int vs long).
        sigKey: `${sourceSignature(sourceParams)}|` +
          sourceRefs.map((r) => (r ? '1' : '0')).join(''),
        bareName: isPostfixOperator(node) ? `${node.name}$post` : node.name,
        isCtor: !!node.isConstructor,
        isStatic: this.isStaticFunction(node),
        defaults: sourceParams.map((p) => (p && p.default) || null),
      });
    };

    for (const f of this.program.functions || []) add(f, f.owner || null);
    const walk = (classes) => {
      for (const c of classes || []) {
        // Members of an uninstantiated class template use parameter types;
        // they only become concrete when a specialization is materialised.
        if (c.templateParams && c.templateParams.length) continue;
        for (const m of c.members || []) {
          if (m && m.kind === 'function') add(m, c.name);
          else if (m && m.kind === 'ClassDecl') walk([m]);
        }
      }
    };
    walk(this.program.classes);

    // Merge redeclarations first so the group size reflects real overloads.
    /** @type {Map<string, any[]>} */
    const groups = new Map();
    for (const e of entries) {
      let g = groups.get(e.groupKey);
      if (!g) {
        g = [];
        groups.set(e.groupKey, g);
      }
      const same = g.find((x) => x.sigKey === e.sigKey);
      if (same) {
        // A definition wins over a prototype; keep the first body otherwise.
        if (!same.node.body && e.node.body) g[g.indexOf(same)] = e;
        continue;
      }
      g.push(e);
    }

    for (const [groupKey, list] of groups) {
      const multiple = list.length > 1;
      const used = new Set();
      for (const e of list) {
        let canonical = groupKey;
        if (multiple) {
          const base = `${groupKey}__${sourceSignature(e.sourceParams)}`;
          canonical = base;
          let n = 2;
          while (used.has(canonical)) canonical = `${base}__${n++}`;
        }
        used.add(canonical);
        e.canonical = canonical;
        this.nodeCandidate.set(e.node, e);
        const sig = {
          name: canonical, params: e.params.map((p) => p.type),
          retType: e.ret, varargs: false, refParams: e.refParams,
          overloaded: multiple,
        };
        this.functions.set(canonical, sig);
        this.declares.delete(canonical);
        this.rememberDefaults(canonical, e.sourceParams);
        if (e.node.body) {
          this.defs.set(canonical, {
            node: e.node, owner: e.owner, canonical,
            params: e.params, ret: e.ret, refParams: e.refParams,
          });
        } else {
          this.addDeclare(canonical, sig.params, e.ret);
          this.undefinedFunctions.set(canonical, {
            owner: e.owner, reason: 'declared but not defined in this build',
          });
        }
      }
      this.overloadGroups.set(groupKey, list);

      const first = list[0];
      const firstSig = this.functions.get(first.canonical);
      const groupSig = { ...firstSig, name: groupKey, overloaded: multiple };
      // Keep a representative under the group key so existence checks
      // (`signaturesLookup`) still see overloaded names.
      if (!this.functions.has(groupKey) || this.functions.get(groupKey).declared) {
        this.functions.set(groupKey, groupSig);
      }
      this.declares.delete(groupKey);

      // Bare-name resolution matches the existing backends' flattened model.
      const bareName = first.bareName;
      if (bareName !== groupKey &&
          (!this.functions.has(bareName) ||
           this.functions.get(bareName).declared)) {
        this.functions.set(bareName, { ...groupSig, name: bareName });
        this.rememberDefaults(bareName, first.sourceParams);
      }
      this.declares.delete(bareName);

      if (first.owner) {
        let owned = this.ownerCandidates.get(first.owner);
        if (!owned) {
          owned = [];
          this.ownerCandidates.set(first.owner, owned);
        }
        for (const e of list) owned.push(e);
      }
      if (!first.isCtor) {
        let named = this.methodNameCandidates.get(first.bareName);
        if (!named) {
          named = [];
          this.methodNameCandidates.set(first.bareName, named);
        }
        for (const e of list) if (!named.includes(e)) named.push(e);
      }
    }
  }

  collectGlobals() {
    for (const { node: f, owner } of collectFieldNodes(this.program)) {
      // The C++ front end keeps bodyless free-function prototypes in
      // `program.fields`. They are declarations with no storage; treating one
      // as a global would give the function name a data symbol that shadows
      // its text symbol in the link lookup (`missing` became a zero word).
      if (f.kind === 'function') continue;
      const name = owner ? `${owner}.${f.name}` : f.name;
      if (this.globals.has(name)) continue;
      // A declaration with no storage (`extern const char x[];`) is resolved
      // to the real definition in another translation unit; skip it rather
      // than inventing a zero-length definition that shadows that storage.
      if (f.isExtern && !f.init) continue;
      let type = this.declaredType(f) || T.i64;
      // An out-of-class definition with no initializer (`constexpr char C::x[];`)
      // is a declaration of storage defined elsewhere; the in-class
      // declaration carries the initializer and supplies the extent.
      if (type.kind === 'array' && type.count === 0 && !f.init) continue;
      if (type.kind === 'array' && type.count === 0) {
        type = this.inferArrayType(type, f.init, f);
      }
      const rec = f.type ? this.lookupClass(String(f.type).replace(/^const\s+/, '')) : null;
      const g = {
        name,
        linkage: 'internal',
        kind: type.kind === 'array' ? 'array' : type.kind === 'struct' ? 'struct' : 'scalar',
        type,
        count: 1,
        align: typeAlign(type),
      };
      if (f.init) {
        if (f.init.kind === 'arrayinit' || type.kind === 'array' || type.kind === 'struct') {
          g.init = this.constGlobalInit(type, f.init, f, rec);
        } else {
          const c = constValue(f.init);
          if (c !== null && typeof c === 'number') {
            g.init = { kind: isFloat(type) ? 'float' : 'int', value: c };
          } else if (c !== null && c.string !== undefined && isStringType(type)) {
            const sg = this.stringGlobal(c.string);
            g.init = { kind: 'addr', global: sg.name };
          } else if (f.init.kind === 'call' && f.init.isNew && type.kind === 'struct') {
            g.init = { kind: 'zero' };
            this.pendingInits.push({ global: g, node: f.init, construct: true });
          } else {
            this.pendingInits.push({ global: g, node: f.init });
          }
        }
      } else {
        g.init = { kind: 'zero' };
      }
      this.globals.set(name, g);
      this.module.globals.push(g);
    }
    this.collectStaticLocals();
  }

  /**
   * Static locals have one storage per enclosing function. They are globals
   * with internal linkage, initialised once before `main`; the declaration
   * binds a reference local to that storage and never re-runs the initializer.
   */
  collectStaticLocals() {
    for (const def of this.defs.values()) {
      // Static-local discovery and goto-label discovery both walk the whole
      // function body. Do it once here and hand the labels to lowerFunction.
      const labels = new Set();
      this.walkStaticLocals(def.node.body, def, labels);
      this.functionLabels.set(def.node, labels);
    }
  }

  /**
   * @param {any} node @param {any} def @param {Set<string>} labels
   */
  walkStaticLocals(node, def, labels) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) this.walkStaticLocals(n, def, labels);
      return;
    }
    if (node.kind === 'function' || node.kind === 'lambda') return;
    if (node.kind === 'labeled' && node.label) labels.add(node.label);
    if (node.kind === 'vardecl' && node.isStatic && node.name) {
      const name = `${def.canonical}.${node.name}`;
      if (this.globals.has(name)) return;
      let type = this.declaredType(node) || T.i64;
      if (type.kind === 'array' && type.count === 0) {
        if (!node.init) return;
        type = this.inferArrayType(type, node.init, node);
      }
      const g = {
        name,
        linkage: 'internal',
        kind: type.kind === 'array' ? 'array' : type.kind === 'struct' ? 'struct' : 'scalar',
        type,
        count: 1,
        align: typeAlign(type),
      };
      this.initGlobal(g, node, type, null);
      this.globals.set(name, g);
      this.module.globals.push(g);
      this.staticLocals.set(node, g);
      // Keep walking: the initializer may still contain a label.
    }
    for (const k of Object.keys(node)) {
      if (k === 'kind' || k === 'line') continue;
      this.walkStaticLocals(node[k], def, labels);
    }
  }

  /**
   * Give one global its initializer, deferring non-constant expressions to
   * `__global_init`. Shared by file-scope globals and static locals.
   * @param {any} g @param {any} f @param {any} type @param {any} rec
   */
  initGlobal(g, f, type, rec) {
    if (!f.init) {
      g.init = { kind: 'zero' };
      return;
    }
    if (f.init.kind === 'arrayinit' || type.kind === 'array' || type.kind === 'struct') {
      g.init = this.constGlobalInit(type, f.init, f, rec);
      return;
    }
    const c = constValue(f.init);
    if (c !== null && typeof c === 'number') {
      g.init = { kind: isFloat(type) ? 'float' : 'int', value: c };
    } else if (c !== null && c.string !== undefined && isStringType(type)) {
      const sg = this.stringGlobal(c.string);
      g.init = { kind: 'addr', global: sg.name };
    } else if (f.init.kind === 'call' && f.init.isNew && type.kind === 'struct') {
      g.init = { kind: 'zero' };
      this.pendingInits.push({ global: g, node: f.init, construct: true });
    } else {
      this.pendingInits.push({ global: g, node: f.init });
    }
  }

  /**
   * Flatten an initializer list into explicit slot assignments, applying C
   * designators (`[3] = x`, `[1 ... 4] = x`, `.field = x`) to the running
   * position. Later entries overwrite earlier ones at the same slot, which is
   * the C rule for a designator that is repeated or moved backwards.
   * @param {any[]} items
   * @param {any} node
   * @param {(name: string) => number} [fieldIndex]
   * @returns {Map<number, any>}
   */
  initSlots(items, node, fieldIndex = null) {
    /** @type {Map<number, any>} */
    const slots = new Map();
    let next = 0;
    for (const item of items) {
      if (item && item.kind === 'designator') {
        let lo;
        let hi;
        if (item.field !== undefined && item.field !== null) {
          if (!fieldIndex) {
            throw this.err(
              `field designator '.${item.field}' in an array initializer`, item);
          }
          lo = fieldIndex(item.field);
          if (lo < 0) {
            throw this.err(`unknown field '${item.field}' in designator`, item);
          }
          hi = lo;
        } else {
          if (fieldIndex) {
            throw this.err('array designator in a struct initializer', item);
          }
          lo = this.constInt(item.index);
          hi = item.rangeEnd ? this.constInt(item.rangeEnd) : lo;
          if (lo == null || hi == null ||
              !Number.isInteger(lo) || !Number.isInteger(hi) ||
              lo < 0 || hi < lo) {
            throw this.err('array designator index is not a constant range', item);
          }
        }
        for (let i = lo; i <= hi; i++) slots.set(i, item.value);
        next = hi + 1;
      } else {
        slots.set(next++, item);
      }
    }
    return slots;
  }

  /**
   * Infer the outermost (and any nested unsized) array extents from a
   * constant initializer. `char s[] = "hi"` includes the terminator, and a
   * designator extends the extent to its highest index.
   * @param {any} type @param {any} init @param {any} node
   */
  inferArrayType(type, init, node) {
    if (!type || type.kind !== 'array') return type;
    let count = type.count;
    const items = init && init.kind === 'arrayinit' ? arrayInitItems(init) : null;
    if (!count) {
      if (init && init.kind === 'str' && type.elem.kind === 'i8') {
        count = Buffer.byteLength(String(init.value || ''), 'utf8') + 1;
      } else if (items) {
        const slots = this.initSlots(items, node);
        count = slots.size ? Math.max(...slots.keys()) + 1 : 0;
      }
    }
    if (!count) {
      throw new MIRError(
        `cannot infer the length of unsized array '${node && node.name || ''}'`, node, '');
    }
    let elem = type.elem;
    if (elem && elem.kind === 'array') {
      const first0 = items && items.length ? items[0] : init;
      const first = first0 && first0.kind === 'designator' ? first0.value : first0;
      elem = this.inferArrayType(elem, first, node);
    }
    return array(count, elem);
  }

  /**
   * Lower a constant aggregate initializer to the global-data form. Every
   * element is explicit: missing trailing elements become `zero`, so a back
   * end never has to infer C aggregate rules.
   * @param {any} type @param {any} init @param {any} node @param {any} rec
   */
  constGlobalInit(type, init, node, rec = null) {
    if (!init) return { kind: 'zero' };
    if (type.kind === 'array') {
      if (init.kind === 'str' && type.elem.kind === 'i8') {
        return { kind: 'bytes', value: String(init.value || '') };
      }
      if (init.kind !== 'arrayinit') {
        throw new MIRError(
          `non-constant initializer for aggregate '${node.name || ''}'`, node, '');
      }
      const items = arrayInitItems(init);
      const slots = this.initSlots(items, node);
      for (const i of slots.keys()) {
        if (i >= type.count) {
          throw new MIRError(
            `too many initializers for '${node.name || 'array'}' ` +
            `(${i + 1} > ${type.count})`, node, '');
        }
      }
      const elems = [];
      for (let i = 0; i < type.count; i++) {
        elems.push(slots.has(i)
          ? this.constElemInit(type.elem, slots.get(i), node)
          : { kind: 'zero' });
      }
      return { kind: 'array', elems };
    }
    if (type.kind === 'struct') {
      if (init.kind !== 'arrayinit') {
        throw new MIRError(
          `non-constant initializer for aggregate '${node.name || ''}'`, node, '');
      }
      const items = arrayInitItems(init);
      const fields = initializableFields(type);
      if (!fields.length) {
        // An opaque/macro-generated aggregate (`RB_INITIALIZER(tree)`) whose
        // fields the parser never saw. Only an all-zero initializer is safe.
        const allZero = items.every((x0) => {
          const x = x0 && x0.kind === 'designator' ? x0.value : x0;
          if (!x) return true;
          const v = constValue(x);
          return v === 0 || (x.kind === 'var' &&
            ['nullptr', 'NULL', 'null'].includes(x.name));
        });
        if (allZero) return { kind: 'zero' };
        throw new MIRError(
          `initializer for opaque aggregate '${node.name || ''}' needs its layout`,
          node, '');
      }
      const slots = this.initSlots(items, node,
        (name) => fields.findIndex((f) => f.name === name));
      for (const i of slots.keys()) {
        if (i >= fields.length) {
          throw new MIRError(
            `too many initializers for '${node.name || 'struct'}' ` +
            `(${i + 1} > ${fields.length})`, node, '');
        }
      }
      const entries = [];
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (f.name === '$vtable') {
          entries.push({ kind: 'zero' });
          continue;
        }
        if (slots.has(i)) {
          entries.push(this.constElemInit(f.type, slots.get(i), node));
        } else if (f.init) {
          entries.push(this.constElemInit(f.type, f.init, node));
        } else {
          entries.push({ kind: 'zero' });
        }
      }
      return {
        kind: 'struct',
        names: fields.map((f) => f.name),
        elems: entries,
      };
    }
    // A braced scalar initializer (`int x = {3};`) has one element.
    const items = arrayInitItems(init);
    return this.constElemInit(type, items.length ? items[0] : init, node);
  }

  /** @param {any} type @param {any} item @param {any} node */
  constElemInit(type, item, node) {
    if (!item) return { kind: 'zero' };
    if (type && (type.kind === 'array' || type.kind === 'struct')) {
      if (item.kind === 'arrayinit') return this.constGlobalInit(type, item, node);
      if (item.kind === 'str' && type.kind === 'array' && type.elem.kind === 'i8') {
        return { kind: 'bytes', value: String(item.value || '') };
      }
      throw new MIRError(
        `non-constant initializer for ${typeName(type)}`, node, '');
    }
    if (item.kind === 'str') {
      if (isStringType(type)) {
        return { kind: 'addr', global: this.stringGlobal(item.value).name };
      }
      throw new MIRError(
        `string initializer for ${typeName(type)} is not supported`, node, '');
    }
    if (item.kind === 'arrayinit') {
      const items = arrayInitItems(item);
      return this.constElemInit(type, items.length ? items[0] : null, node);
    }
    if (item.kind === 'cast') {
      // A cast of a constant (`(const char *)"x"`, `(unsigned char)1`) does
      // not change the stored bits in the global-data form.
      return this.constElemInit(type, item.operand, node);
    }
    if (item.kind === 'var' &&
        ['nullptr', 'NULL', 'null', 'None'].includes(item.name)) {
      return { kind: 'zero' };
    }
    if (item.kind === 'var') {
      if (this.enumValues.has(item.name)) {
        return { kind: 'int', value: this.enumValues.get(item.name) };
      }
      if (this.functions.has(item.name)) {
        return { kind: 'func', name: item.name };
      }
      if (LIBC_ALIASES[item.name]) {
        return { kind: 'func', name: LIBC_ALIASES[item.name] };
      }
    }
    if (item.kind === 'member') {
      const n = this.memberName(item);
      if (n && this.functions.has(n)) return { kind: 'func', name: n };
    }
    const gi = item.kind === 'var' ? this.globals.get(item.name) : null;
    if (gi) return { kind: 'addr', global: gi.name };
    const folded = this.constInt(item);
    if (folded != null) {
      return { kind: type && isFloat(type) ? 'float' : 'int', value: folded };
    }
    const c = constValue(item);
    if (c !== null && typeof c === 'number') {
      return { kind: type && isFloat(type) ? 'float' : 'int', value: c };
    }
    throw new MIRError(
      `non-constant global initializer (${item.kind})`, item, node.name || '');
  }

  /** @param {string} value */
  stringGlobal(value) {
    const existing = this.strings.get(value);
    if (existing) return existing;
    // JavaScript source is UTF-16 in the runtime, but the image stores UTF-8:
    // `value.length` would undercount every non-ASCII scalar and drop the
    // trailing NUL. The image therefore sizes the buffer in bytes.
    const byteLength = Buffer.byteLength(value, 'utf8');
    const g = {
      name: `.str${this.strings.size}`,
      linkage: 'internal',
      kind: 'bytes',
      type: T.i8,
      count: byteLength + 1,
      bytes: value,
      align: 1,
      init: { kind: 'bytes' },
    };
    this.strings.set(value, g);
    this.module.globals.push(g);
    return g;
  }

  /**
   * Intern the `(ptr, len)` descriptor for a JS literal. The bytes stay in the
   * ordinary string registry; the descriptor is a static global whose
   * initializer points at them. Every use of the literal shares one descriptor,
   * so a literal costs no runtime allocation and `.length` folds to a constant.
   * @param {string} value
   */
  jsStringGlobal(value) {
    const existing = this.jsStrings.get(value);
    if (existing) return existing;
    const bytes = this.stringGlobal(value);
    const g = {
      name: `.jstr${this.jsStrings.size}`,
      linkage: 'internal',
      kind: 'struct',
      type: JS_STRING,
      init: {
        kind: 'struct',
        names: ['data', 'len'],
        elems: [
          { kind: 'addr', global: bytes.name },
          { kind: 'int', value: Buffer.byteLength(value, 'utf8') },
        ],
      },
    };
    this.jsStrings.set(value, g);
    this.module.globals.push(g);
    return g;
  }

  /**
   * A byte-pointer view of a JS string descriptor. Aggregate SSA values
   * already hold an address, but their def type is the struct; field access
   * works in bytes so the address is bitcast to `ptr<i8>` once.
   * @param {any} v
   */
  jsStringAddress(v) {
    const b = this.cur.b;
    if (v.type && v.type.kind === 'struct') {
      const id = b.emit('cast', {
        cast: 'bitcast', from: v.type, to: ptr(T.i8), value: v.id,
      });
      return { id, type: ptr(T.i8) };
    }
    if (v.type && isPtr(v.type) &&
        !(v.type.elem && v.type.elem.kind === 'i8')) {
      const id = b.emit('cast', {
        cast: 'bitcast', from: v.type, to: STRING, value: v.id,
      });
      return { id, type: STRING };
    }
    return { id: v.id, type: STRING };
  }

  /**
   * Address of one field of a JS string descriptor.
   * @param {any} self descriptor value (aggregate: id is its address)
   * @param {number} offset @param {any} type
   */
  jsStringFieldAddr(self, offset, type) {
    const b = this.cur.b;
    const base = this.jsStringAddress(self);
    const idx = this.emitConst(T.i64, offset);
    const p8 = b.emit('gep', {
      base: base.id, index: idx.id, elemType: T.i8,
    });
    const fp = this.coerce({ id: p8, type: ptr(T.i8) }, ptr(type));
    return { ptr: fp.id, type };
  }

  /** Load a field of a JS string descriptor. @param {any} self @param {number} offset @param {any} type */
  jsStringField(self, offset, type) {
    const lv = this.jsStringFieldAddr(self, offset, type);
    const id = this.cur.b.emit('load', { type, ptr: lv.ptr });
    return { id, type };
  }

  /** The byte pointer of a JS string. @param {any} v */
  jsStringData(v) {
    return this.jsStringField(v, 0, STRING);
  }

  /** The UTF-8 byte length of a JS string. @param {any} v */
  jsStringLen(v) {
    return this.jsStringField(v, 8, T.i64);
  }

  /**
   * Build a descriptor in frame storage around an existing byte pointer. Used
   * at the runtime boundary, where the runtime still speaks NUL-terminated
   * `char*`; the scan happens once, at the crossing.
   * @param {any} data pointer value
   */
  jsStringFromCStr(data) {
    const b = this.cur.b;
    const slot = b.emitAlloca(JS_STRING, this.uniq('jsstr'));
    const self = { id: slot, type: ptr(JS_STRING) };
    const df = this.jsStringFieldAddr(self, 0, STRING);
    b.emit('store', { value: data.id, ptr: df.ptr });
    const len = b.emit('call', {
      callee: '__strlen', args: [data.id], retType: T.i64,
    });
    const lf = this.jsStringFieldAddr(self, 8, T.i64);
    b.emit('store', { value: len, ptr: lf.ptr });
    const id = b.emit('load', { type: JS_STRING, ptr: slot });
    return { id, type: JS_STRING };
  }

  /** @param {any} def */
  lowerFunction(def) {
    const fn = createFunction(def.canonical, def.params, def.ret, {
      owner: def.owner,
      source: { line: def.node.line ?? null },
      flags: def.node.mods || [],
    });
    const b = new Builder(fn);
    this.cur = {
      fn, b,
      scopes: [new Map()],
      breakStack: [],
      labels: new Map(),
      owner: def.owner,
      node: def.node,
    };
    b.addBlock('entry');
    b.useBlock('entry');
    if (def.node.body) {
      let names = this.functionLabels.get(def.node);
      if (!names) {
        // Lambdas and synthetic functions registered after collectStaticLocals
        // did not participate in the combined walk.
        names = new Set();
        this.collectLabels(def.node.body, names);
        this.functionLabels.set(def.node, names);
      }
      for (const n of names) {
        const label = `${fn.name}.L${this.cur.labels.size}`;
        b.addBlock(label);
        this.cur.labels.set(n, label);
      }
    }
    const srcParams = new Map();
    for (const p of def.node.params || []) {
      if (p && p.name) srcParams.set(p.name, p);
    }
    for (let pi = 0; pi < fn.params.length; pi++) {
      const p = fn.params[pi];
      if (isVoid(p.type)) throw this.err('parameter has void type', def.node);
      const isRef = !!(def.refParams && def.refParams[pi]);
      if (isRef) {
        // Reference parameters arrive as the referent address. Bind the slot
        // as an `isRef` local so reads load through it and assignments write
        // the caller's object.
        const inner = pointee(p.type);
        this.declareRefLocal(p.name, inner, p.id);
        continue;
      }
      const slot = b.emitAlloca(p.type, p.name);
      b.emit('store', { value: p.id, ptr: slot });
      const src = p.name === 'this' ? null : srcParams.get(p.name);
      const javaArray = !!(this.isJava && src &&
        /\[\]\s*$/.test(String(src.type || '')));
      this.cur.scopes[0].set(p.name, { slot, type: p.type, javaArray });
    }
    if (def.isLambda && def.cloType) this.unpackLambdaEnv(def);
    if (def.node.body) {
      if (def.node.isConstructor) this.lowerCtorInits(def);
      this.lowerStmt(def.node.body);
    }
    if (!b.terminated) {
      if (isVoid(fn.retType)) {
        b.term('ret');
      } else {
        // C/C++ main and Kotlin expression bodies: synthesize a zero return
        // rather than emitting a malformed function.
        const z = this.emitConst(fn.retType, 0);
        b.term('ret', { value: z.id });
      }
    }
    this.module.functions.push(fn);
    this.cur = null;
  }

  /**
   * Unpack a capturing lambda's env block into capture locals at function
   * entry. A parameter with the same name shadows its capture, as in C++ —
   * existing scope entries are left untouched.
   * @param {any} def
   */
  unpackLambdaEnv(def) {
    const b = this.cur.b;
    const envSlot = this.cur.scopes[0].get('__env');
    const env = envSlot
      ? { id: b.emit('load', { type: ptr(def.cloType), ptr: envSlot.slot }),
          type: ptr(def.cloType) }
      : null;
    for (const cap of def.node.lambdaCaptures) {
      if (!env || this.cur.scopes[0].has(cap.name)) continue;
      const lv = this.cloFieldAddr(env, def.cloName, cap, def.node);
      if (cap.byRef) {
        // The capture is a reference: its slot holds the referent address
        // and every use reloads through `isRef` locals.
        const slot = b.emitAlloca(ptr(cap.type), cap.name);
        const addr = b.emit('load', { type: ptr(cap.type), ptr: lv.ptr });
        b.emit('store', { value: addr, ptr: slot });
        this.cur.scopes[0].set(cap.name, { slot, type: cap.type, isRef: true });
      } else {
        const v = b.emit('load', { type: cap.type, ptr: lv.ptr });
        const slot = b.emitAlloca(cap.type, cap.name);
        b.emit('store', { value: v, ptr: slot });
        this.cur.scopes[0].set(cap.name, { slot, type: cap.type });
      }
    }
  }

  lowerGlobalInit() {
    const fn = createFunction('__global_init', [], T.void, {
      flags: ['synthetic'], source: { line: null },
    });
    const b = new Builder(fn);
    this.cur = {
      fn, b, scopes: [new Map()], breakStack: [], labels: new Map(),
      owner: null, node: null,
    };
    b.addBlock('entry');
    b.useBlock('entry');
    for (const { global: g, node, construct } of this.pendingInits) {
      const addr = b.emit('addr', { global: g.name, elemType: g.type });
      if (construct && g.type.kind === 'struct') {
        const self = { id: addr, type: ptr(g.type) };
        this.emitZero(self, g.type);
        this.emitFieldDefaults(self, g.type, node);
        this.emitConstruct(g.type, self, node.args || [], node);
        this.emitVtableInstall(self, g.type);
        continue;
      }
      const v = this.lowerExpr(node, g.type);
      const c = this.coerce(v, g.type);
      b.emit('store', { value: c.id, ptr: addr });
    }
    b.term('ret');
    this.module.functions.push(fn);
    this.module.init = fn.name;
    this.cur = null;
  }

  // ------------------------------------------------------------------ lambdas

  /**
   * C++ lambdas, supporting what the AST back ends support: captureless
   * lambdas become plain functions; capturing lambdas are functions with a
   * hidden `__env` parameter pointing at a heap block of typed fields
   * (function pointer + one field per capture) that the entry unpacks into
   * locals. Default captures (`[=]`, `[&]`) expand to the enclosing names the
   * body actually uses, resolved against the live scope at the point of
   * materialisation — which is where the C++ capture set is fixed too.
   */

  /**
   * Names referenced by a lambda body: everything odr-used in value position,
   * including inside nested lambdas (a nested `[&]` capture only works when
   * the outer default capture is claimed first). Bodies declare their own
   * names, which {@link collectBodyDecls} subtracts.
   * @param {any} node @param {Set<string>} [out] @returns {Set<string>}
   */
  collectRefNames(node, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) this.collectRefNames(x, out);
      return out;
    }
    if (node.kind === 'var') out.add(node.name);
    for (const k of Object.keys(node)) {
      if (k === 'kind' || k === 'line') continue;
      this.collectRefNames(node[k], out);
    }
    return out;
  }

  /**
   * Names declared inside a lambda by plain declarations (locals, for-loop
   * variables), which therefore never need capturing.
   * @param {any} node @param {Set<string>} [out] @returns {Set<string>}
   */
  collectBodyDecls(node, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) this.collectBodyDecls(x, out);
      return out;
    }
    if (node.kind === 'lambda') return out;
    if (node.kind === 'vardecl' && node.name) out.add(node.name);
    for (const k of Object.keys(node)) {
      if (k === 'kind' || k === 'line') continue;
      this.collectBodyDecls(node[k], out);
    }
    return out;
  }

  /**
   * Resolve one capture. `soft` mode returns null for entities that must not
   * be captured (globals, functions, classes, enums); explicit captures
   * reject with a `MIRError` instead.
   * @param {string} name @param {boolean} byRef @param {any} node
   * @param {{soft?: boolean, captureThisFields?: boolean}} [opts]
   */
  resolveCapture(name, byRef, node, opts = {}) {
    if (name === 'this') {
      if (!this.cur.owner) {
        if (opts.soft) return null;
        throw this.err("'this' captured outside an instance method", node);
      }
      const rec = this.lookupClass(this.cur.owner);
      return { name: 'this', byRef: false, type: ptr(rec ? rec.type : VOID_PTR) };
    }
    const local = this.lookup(name);
    if (local) {
      if (!byRef && (local.type.kind === 'struct' || local.type.kind === 'array')) {
        throw this.err(
          `capturing class value '${name}' by value is not supported`, node);
      }
      return { name, byRef, type: local.type };
    }
    if (opts.captureThisFields !== false && this.cur.owner &&
        this.fieldInfo(this.cur.owner, name)) {
      // An instance member read through the implicit `this` capture.
      return this.resolveCapture('this', false, node, opts);
    }
    if (this.findGlobal(name)) return null; // globals need no capture
    if (this.functions.has(name) || this.signaturesLookup(name) ||
        this.lookupClass(name) || this.enumValues.has(name)) return null;
    if (opts.soft) return null;
    throw this.err(`cannot capture '${name}' from this context`, node);
  }

  /**
   * Resolve the full capture list, expanding a default capture (`[=]`, `[&]`)
   * into the names the body uses.
   * @param {any} node
   */
  expandLambdaCaptures(node) {
    const list = node.captures || [];
    const def = list.find((c) => c && c.default);
    const caps = [];
    for (const c of list.filter((x) => !x || !x.default)) {
      const r = this.resolveCapture(c.name, !!c.byRef, node);
      if (r && !caps.some((x) => x.name === r.name)) caps.push(r);
    }
    if (def) {
      const decls = this.collectBodyDecls(node.body);
      for (const p of node.params || []) if (p && p.name) decls.add(p.name);
      for (const name of this.collectRefNames(node.body)) {
        if (decls.has(name)) continue;
        if (caps.some((x) => x.name === name)) continue;
        const r = this.resolveCapture(
          name, !!def.byRef, node,
          { soft: true, captureThisFields: true });
        if (r && !caps.some((x) => x.name === r.name)) caps.push(r);
      }
    }
    return caps;
  }

  /**
   * Register the lambda at its point of first evaluation, which is also where
   * C++ fixes the capture set and where the closure object is created.
   * Returns the lowered-callee description.
   * @param {any} node
   */
  registerLambda(node) {
    if (node.lambdaName) {
      const existing = this.defs.get(node.lambdaName);
      if (existing) return existing;
    }
    if (!this.cur) {
      throw this.err('lambda outside any function context', node);
    }
    const caps = this.expandLambdaCaptures(node);
    const seq = this.lambdaSeq++;
    node.lambdaName = `__lambda_${seq}`;
    node.lambdaCaptures = caps;
    let cloType = null;
    let cloName = null;
    if (caps.length) {
      cloName = `__clo_${node.lambdaName}`;
      cloType = classType(cloName);
      defineStruct(cloType, [
        { name: 'fn', type: ptr(T.i8) },
        ...caps.map((c) => ({
          name: c.name, type: c.byRef ? ptr(c.type) : c.type,
        })),
      ]);
    }
    const capturesThis = caps.some((c) => c.name === 'this');
    const userRefs = (node.params || []).map((p) => this.paramIsRef(p));
    const userParams = (node.params || []).map((p, i) => {
      const t = this.resolveType(p.type);
      if (p.type && !t) {
        throw this.err(
          `lambda parameter type '${p.type}' is not supported`, node);
      }
      return { name: p.name || `arg${i}`, type: t || T.i64 };
    });
    const ret = this.resolveType(node.retType) ||
      this.inferLambdaRet(
        node.body, caps,
        new Map(userParams.map((p) => [p.name, p.type]))) || T.void;
    const params = cloType
      ? [{ name: '__env', type: ptr(cloType) }, ...userParams]
      : userParams;
    const refParams = cloType ? [false, ...userRefs] : userRefs;
    const fnType = func(
      cloType
        ? [ptr(cloType), ...params.slice(1).map((p) => p.type)]
        : params.map((p) => p.type),
      ret);
    const def = {
      node, owner: capturesThis ? this.cur.owner : null,
      canonical: node.lambdaName, params, ret,
      caps, isLambda: true, cloType, cloName, fnType, refParams,
    };
    this.defs.set(node.lambdaName, def);
    if (cloName) this.cloTypes.set(cloName, def);
    this.defs.set(node.lambdaName, def);
    this.functions.set(node.lambdaName, {
      name: node.lambdaName, params: params.map((p) => p.type),
      retType: ret, varargs: false, refParams,
    });
    return def;
  }

  /**
   * Return type for a lambda without a `-> T` trailing form. The ordinary
   * {@link inferType} cannot see the lambda's own parameters, captures and
   * locals (the lambda function does not exist yet when the signature is
   * built), so this infers statically on the AST: a name→type map for body
   * declarations, seeded with the captures and parameters. The first typed
   * `return` wins; a value return with an undecidable type falls back to
   * `i64`, exactly the AST back ends' `normalizeRet` default.
   * @param {any} body @param {any[]} caps @param {Map<string, any>} parameters
   * @returns {any|null}
   */
  inferLambdaRet(body, caps, parameters) {
    const ctx = {
      types: new Map(),
      caps: new Map(caps.map((c) => [c.name, c.type])),
      params: parameters,
    };
    this.collectLambdaBodyTypes(body, ctx);
    let ret = null;
    let sawValue = false;
    const walk = (n) => {
      if (!n || typeof n !== 'object' || ret) return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (n.kind === 'lambda') return;
      if (n.kind === 'return') {
        if (n.value) {
          sawValue = true;
          if (!ret) {
            const t = this.lambdaStaticType(n.value, ctx);
            if (t && !isVoid(t)) ret = t;
          }
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'kind' || k === 'line') continue;
        walk(n[k]);
      }
    };
    walk(body);
    return ret || (sawValue ? T.i64 : null);
  }

  /**
   * Record body-local declaration types in source order for the static
   * lambda inference: declared types directly, and `auto`/deduced spellings
   * from the initializer. Nested lambda bodies declare to their own function
   * and are skipped.
   * @param {any} node @param {any} ctx @param {number} [depth]
   */
  collectLambdaBodyTypes(node, ctx, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 200) return;
    if (Array.isArray(node)) {
      for (const x of node) this.collectLambdaBodyTypes(x, ctx, depth + 1);
      return;
    }
    if (node.kind === 'lambda') return;
    if (node.kind === 'vardecl' && node.name) {
      const t = this.declaredType(node) ||
        (node.init ? this.lambdaStaticType(node.init, ctx) : null);
      if (t) ctx.types.set(node.name, t);
    }
    for (const k of Object.keys(node)) {
      if (k === 'kind' || k === 'line') continue;
      this.collectLambdaBodyTypes(node[k], ctx, depth + 1);
    }
  }

  /**
   * Static type inference inside a lambda body, without emitting and without
   * registering anything (nested lambdas deliberately stay untouched: their
   * capture set is fixed at the inner creation site, not during outer
   * signature inference).
   * @param {any} node @param {any} ctx @param {number} [depth]
   * @returns {any|null}
   */
  lambdaStaticType(node, ctx, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 100) return null;
    switch (node.kind) {
      case 'num': return node.float ? T.f64 : T.i64;
      case 'str': return this.isJs ? JS_STRING : STRING;
      case 'var':
        return ctx.types.get(node.name) || ctx.caps.get(node.name) ||
          ctx.params.get(node.name) || null;
      case 'assign':
        return this.lambdaStaticType(node.target, ctx, depth + 1);
      case 'binary': {
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(node.op)) {
          return T.i1;
        }
        const l = this.lambdaStaticType(node.left, ctx, depth + 1);
        const r = this.lambdaStaticType(node.right, ctx, depth + 1);
        if (node.op === '+' && (isStringType(l) || isStringType(r))) {
          return this.isJs ? JS_STRING : STRING;
        }
        return l && r ? commonType(l, r) : (l || r);
      }
      case 'unary':
        if (node.op === '&') return ptr(T.void);
        return this.lambdaStaticType(node.operand, ctx, depth + 1);
      case 'cond':
        return this.lambdaStaticType(node.then, ctx, depth + 1) ||
          this.lambdaStaticType(node.else, ctx, depth + 1);
      case 'cast':
        return this.resolveType(node.type);
      case 'index': {
        const t = this.lambdaStaticType(node.object, ctx, depth + 1);
        if (isJsString(t)) return T.i8;
        if (t && isPtr(t)) return pointee(t);
        if (t && t.kind === 'array') return t.elem;
        return null;
      }
      default:
        return null;
    }
  }

  /**
   * Address of one field of a closure block (`__clo_N`). The block is a heap
   * blob; field offsets come from the struct layout `registerLambda` built.
   * @param {any} self a value of `ptr<__clo_N>`
   * @param {string} cloName @param {{name: string}} field @param {any} node
   */
  cloFieldAddr(self, cloName, field, node) {
    const b = this.cur.b;
    const clo = this.cloTypes.get(cloName);
    if (!clo) throw this.err(`unknown closure type '${cloName}'`, node);
    const f = clo.cloType.fields.find((x) => x.name === field.name);
    if (!f) throw this.err(`closure '${cloName}' has no field '${field.name}'`, node);
    const base = this.coerce(self, ptr(T.i8));
    const off = this.emitConst(T.i64, f.offset);
    const p8 = b.emit('gep', { base: base.id, index: off.id, elemType: T.i8 });
    const fp = this.coerce({ id: p8, type: ptr(T.i8) }, ptr(f.type));
    return { ptr: fp.id, type: f.type };
  }

  /**
   * Lower a lambda expression in value position: the function address for a
   * captureless lambda, a freshly allocated closure block for a capturing
   * one — same shape the AST back ends' `emitClosure` produces.
   * @param {any} node @param {any} [expected]
   */
  lowerLambda(node, expected = null) {
    void expected;
    const b = this.cur.b;
    const clo = this.registerLambda(node);
    if (!clo.cloType) {
      const id = b.emit('funcaddr', {
        func: node.lambdaName, type: ptr(clo.fnType),
      });
      return { id, type: ptr(clo.fnType) };
    }
    const size = this.emitConst(T.i64, Math.max(clo.cloType.size, 1));
    const raw = b.emit('call', {
      callee: '__malloc', args: [size.id], retType: ptr(T.i8),
    });
    const env = this.coerce({ id: raw, type: ptr(T.i8) }, ptr(clo.cloType));
    const fnLv = this.cloFieldAddr(env, clo.cloName, { name: 'fn' }, node);
    const fnAddr = b.emit('funcaddr', {
      func: node.lambdaName, type: ptr(T.i8),
    });
    b.emit('store', { value: fnAddr, ptr: fnLv.ptr });
    for (const cap of clo.caps) {
      const lv = this.cloFieldAddr(env, clo.cloName, cap, node);
      let v;
      if (cap.name === 'this') {
        v = this.thisPointer(node);
      } else if (cap.byRef) {
        // The closure field stores the referent address, so turn the lvalue
        // into a pointer value (an `isRef` local already yields the referent).
        const ref = this.lowerLValue({ kind: 'var', name: cap.name, line: node.line });
        v = { id: ref.ptr, type: ptr(ref.type) };
      } else {
        v = this.lowerExpr({ kind: 'var', name: cap.name, line: node.line });
      }
      const c = this.coerce(v, lv.type);
      b.emit('store', { value: c.id, ptr: lv.ptr });
    }
    return env;
  }

  /**
   * Invoke a lambda value or an inline callee whose closure/env value was
   * already computed. The capturing form loads the function word from the
   * env block and prepends the env as the hidden first argument.
   * @param {any} clo value from {@link registerLambda}
   * @param {any|null} env closure value, null for captureless
   * @param {any[]} argNodes @param {any} node @param {any} [expected]
   */
  lowerLambdaCall(clo, env, argNodes, node, expected = null) {
    void expected;
    const b = this.cur.b;
    // For capturing closures params[0] is the hidden `__env`; user arguments
    // align with the trailing parameters.
    const userParams = clo.cloType ? clo.params.slice(1) : clo.params;
    const refFlags = clo.refParams || [];
    const offset = clo.cloType ? 1 : 0;
    const argCount = (argNodes || []).length;
    if (argCount !== userParams.length) {
      throw this.err(
        `lambda '${clo.node.lambdaName}' expects ${userParams.length} ` +
        `argument(s), got ${argCount}`, node);
    }
    const args = userParams.map((p, i) => {
      if (refFlags[i + offset]) return this.lowerRefArg(argNodes[i], p.type);
      return this.coerce(this.lowerExpr(argNodes[i], p.type), p.type).id;
    });
    let fnVal;
    if (clo.cloType) {
      args.unshift(this.coerce(env, clo.params[0].type).id);
      const fnLv = this.cloFieldAddr(env, clo.cloName, { name: 'fn' }, node);
      const fn = b.emit('load', { type: ptr(T.i8), ptr: fnLv.ptr });
      fnVal = this.coerce({ id: fn, type: ptr(T.i8) }, ptr(clo.fnType));
    } else {
      const id = b.emit('funcaddr', {
        func: clo.canonical, type: ptr(clo.fnType),
      });
      fnVal = { id, type: ptr(clo.fnType) };
    }
    const callee = b.emit('call', {
      calleeValue: fnVal.id, calleeType: clo.fnType,
      args,
      retType: clo.ret,
    });
    return { id: callee, type: clo.ret };
  }

  // ---------------------------------------------------------------- statements


  err(message, node = null) {
    return new MIRError(message, node, this.cur && this.cur.fn ? this.cur.fn.name : '');
  }

  unsupported(node, what) {
    throw this.err(`MIR does not lower ${what || node.kind} yet`, node);
  }

  /**
   * Handle a call to a declared-but-undefined function. Strict mode fails
   * loudly unless the declaration belongs to a base class (an inherited
   * bodyless method is a legitimate link-time stub); permissive mode always
   * emits a `return 0` body and records it in `gen.stubbed`.
   * @param {string} callee @param {any} node
   */
  checkUndefinedCall(callee, node) {
    const meta = this.undefinedFunctions.get(callee);
    if (!meta) return;
    const callOwner = this.cur && this.cur.owner;
    const inherited = !!(meta.owner && callOwner && meta.owner !== callOwner);
    if (this.strict && !inherited) {
      const kind = meta.owner ? 'method' : 'function';
      throw this.err(`undefined ${kind} '${callee}' (no body in this build)`, node);
    }
    this.emitStub(callee, meta.reason);
  }

  /**
   * Materialise a stub function so the verifier, the linker and `gen.stubbed`
   * agree about a symbol whose body is missing.
   * @param {string} name @param {string} reason
   */
  emitStub(name, reason) {
    if (this.stubFunctions.has(name)) return;
    const sig = this.functions.get(name);
    const params = (sig && sig.params) || [];
    const ret = (sig && sig.retType) || T.i64;
    const fn = createFunction(name, params.map((t, i) => ({ name: `arg${i}`, type: t })), ret, {
      flags: ['synthetic', 'stub'],
    });
    const b = new Builder(fn);
    b.addBlock('entry');
    b.useBlock('entry');
    if (isVoid(ret)) {
      b.term('ret');
    } else {
      const zero = b.emit('const', { type: ret, value: 0 });
      b.term('ret', { value: zero });
    }
    this.module.functions.push(fn);
    this.stubFunctions.set(name, fn);
    this.stubs.push({ name, reason });
  }

  /**
   * Collect `goto` labels in a function body so their blocks exist before the
   * first forward jump is lowered.
   * @param {any} node @param {Set<string>} out
   */
  collectLabels(node, out) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const x of node) this.collectLabels(x, out);
      return;
    }
    if (node.kind === 'function' || node.kind === 'lambda') return;
    if (node.kind === 'labeled' && node.label) out.add(node.label);
    for (const k of Object.keys(node)) {
      if (k === 'kind' || k === 'line' || k === 'label') continue;
      this.collectLabels(node[k], out);
    }
  }

  pushScope() { this.cur.scopes.push(new Map()); }
  popScope() { this.cur.scopes.pop(); }

  /** @param {string} name */
  lookup(name) {
    for (let i = this.cur.scopes.length - 1; i >= 0; i--) {
      const v = this.cur.scopes[i].get(name);
      if (v) return v;
    }
    return null;
  }

  /** @param {string} name */
  findGlobal(name) {
    let g = this.globals.get(name);
    if (g) return g;
    if (this.cur.owner) {
      g = this.globals.get(`${this.cur.owner}.${name}`);
      if (g) return g;
    }
    return null;
  }

  /** @param {string} name @param {any} type */
  declareLocal(name, type) {
    if (isVoid(type)) throw this.err(`local '${name}' has void type`);
    if (isAggregateType(type)) {
      // Aggregates get a slot too; this keeps arrays/structs addressable.
    }
    const slot = this.cur.b.emitAlloca(type, name);
    this.cur.scopes[this.cur.scopes.length - 1].set(name, { slot, type });
    return slot;
  }

  /**
   * Bind a reference local: the slot holds the referent address, and every
   * use loads through it (`isRef` locals).
   * @param {string} name @param {any} type @param {string} addr
   */
  declareRefLocal(name, type, addr) {
    const slot = this.cur.b.emitAlloca(ptr(type), name);
    this.cur.b.emit('store', { value: addr, ptr: slot });
    this.cur.scopes[this.cur.scopes.length - 1].set(name, {
      slot, type, isRef: true,
    });
    return slot;
  }

  /**
   * C++17 structured bindings: `auto [a, b] = obj;` and `auto& [a, b] = obj;`
   * bind each name to the corresponding field of a class value, in declaration
   * order. The initializer is evaluated once; by-value names copy their field,
   * while `auto&` names alias it. Non-class initializers are rejected rather
   * than guessed at (arrays would need an element-count model).
   * @param {any} node
   */
  lowerStructuredBind(node) {
    const b = this.cur.b;
    if (!node.init) throw this.err('structured binding needs an initializer', node);
    const cls = this.valueClassOfExpr(node.init);
    if (!cls) {
      throw this.err('structured binding requires a class object', node);
    }
    const layout = this.classLayout(cls);
    const fields = (layout ? layout.fields : []).filter((f) => f.name !== '$vtable');
    const names = node.names || [];
    if (!names.length) throw this.err('structured binding needs at least one name', node);
    if (names.length > fields.length) {
      throw this.err(
        `structured binding has ${names.length} names but '${cls}' has ${fields.length} fields`,
        node);
    }
    // Evaluate the source exactly once; for an rvalue this materialises a
    // stable temporary, for an lvalue it is the object's own address.
    const base = this.objectAddress(node.init, node);
    for (let i = 0; i < names.length; i++) {
      const f = fields[i];
      const flv = this.fieldLValue(base, f.name, node);
      if (node.isRef) {
        this.declareRefLocal(names[i], f.type, flv.ptr);
        continue;
      }
      const slot = this.declareLocal(names[i], f.type);
      const v = b.emit('load', { type: f.type, ptr: flv.ptr });
      b.emit('store', { value: v, ptr: slot });
    }
  }

  /**
   * True when a call expression's source declaration returns a reference
   * (`T&`). MIR types such a return as `ptr<T>` whose value is the referent
   * address, which `auto& r = f();` must not confuse with a pointer object.
   * @param {any} node
   */
  sourceReturnIsRef(node) {
    if (!node || node.kind !== 'call') return false;
    const argNodes = node.args || [];
    /** @type {any} */
    let cand = null;
    if (node.callee && node.callee.kind === 'member') {
      const cn = this.classOfExpr(node.callee.object);
      if (cn) cand = this.resolveMethod(cn, node.callee.name, argNodes, node);
      if (!cand) {
        const qual = this.classQualifier(node.callee.object);
        const group = qual
          ? this.overloadGroups.get(`${qual.name}.${node.callee.name}`) : null;
        if (group) {
          cand = this.selectCandidate(
            group, argNodes, node, `'${qual.name}.${node.callee.name}'`);
        }
      }
    }
    const name = this.memberName(node.callee);
    if (!cand && name) cand = this.resolveFree(name, argNodes, node);
    if (cand) return /&\s*$/.test(String(cand.node.retType || '').trim());
    if (!name) return false;
    const sig = this.signaturesLookup(name);
    const def = sig && (this.defs.get(sig.name) || this.defs.get(name));
    return !!(def && /&\s*$/.test(String(def.node.retType || '').trim()));
  }

  /**
   * Bind a local reference declaration (`int& r = x;`, `auto& r = a[i];`).
   * The slot holds the referent address; reads load twice and writes go to
   * the referent. A non-lvalue initializer is bound to a stable temporary
   * (matching C++ const-reference lifetime extension), except for a
   * reference-returning call, whose value already is the address.
   * @param {any} node @param {string} spelling
   */
  lowerRefDecl(node, spelling) {
    if (!node.init) {
      throw this.err(`reference '${node.name}' needs an initializer`, node);
    }
    const baseText = spelling.replace(/[&\s]+$/, '');
    const declared = baseText === 'auto'
      ? null : this.resolveType(baseText, new Set(), node);
    if (this.isLValueNode(node.init)) {
      const lv = this.lowerLValue(node.init);
      const referent = declared || lv.type;
      const addr = this.coerce({ id: lv.ptr, type: ptr(lv.type) }, ptr(referent));
      this.declareRefLocal(node.name, referent, addr.id);
      return;
    }
    // `T& r = f();` where `f` returns a reference: the call already yields the
    // referent address, so bind it directly instead of copying the value.
    if (this.sourceReturnIsRef(node.init)) {
      const v = this.lowerCall(node.init);
      if (isPtr(v.type) && !isVoid(pointee(v.type))) {
        const referent = declared || pointee(v.type);
        const addr = this.coerce({ id: v.id, type: v.type }, ptr(referent));
        this.declareRefLocal(node.name, referent, addr.id);
        return;
      }
    }
    const referent = declared || this.inferType(node.init);
    if (!referent || isVoid(referent)) {
      throw this.err(`cannot infer the referent type of '${node.name}'`, node);
    }
    const v = this.lowerExpr(node.init, referent);
    if (isPtr(v.type) && sameType(v.type, ptr(referent))) {
      this.declareRefLocal(node.name, referent, v.id);
      return;
    }
    if (referent.kind === 'struct') {
      const obj = this.objectAddress(node.init, node);
      const addr = this.coerce(obj, ptr(referent));
      this.declareRefLocal(node.name, referent, addr.id);
      return;
    }
    const c = this.coerce(v, referent);
    const slot = this.cur.b.emitAlloca(referent, this.uniq('ref'));
    this.cur.b.emit('store', { value: c.id, ptr: slot });
    this.declareRefLocal(node.name, referent, slot);
  }

  /** @param {any} node @param {any} [expected] */
  lowerStmt(node, expected = null) {
    if (!node) return;
    const b = this.cur.b;
    // Labels start a fresh reachable block even after a terminator; every
    // other statement on a dead path is skipped.
    if (b.terminated && node.kind !== 'labeled') return;
    switch (node.kind) {
      case 'skipped':
        return;
      case 'using':
        if (node.alias && node.target) this.typeAliases.set(node.alias, node.target);
        return;
      case 'block': {
        this.pushScope();
        for (const s of node.body || []) {
          // A terminator only ends the current path. Keep walking so that
          // `goto` labels after a `return` still define their blocks.
          this.lowerStmt(s);
        }
        this.popScope();
        return;
      }
      case 'vardecl': {
        if (node.isStatic) {
          const g = this.staticLocals.get(node);
          if (!g) throw this.err(`unregistered static local '${node.name}'`, node);
          // The reference slot points at the whole object, matching
          // `declareRefLocal` (`ptr<g.type>`); array decay bitcasts it later.
          const addr = b.emit('addr', { global: g.name, elemType: g.type });
          this.declareRefLocal(node.name, g.type, addr);
          return;
        }
        const spelling = String(node.rawType || node.type || '').trim();
        if (/&\s*$/.test(spelling) && !/\[/.test(spelling)) {
          this.lowerRefDecl(node, spelling);
          return;
        }
        const type = this.declType(node);
        const slot = this.declareLocal(node.name, type);
        const jsArray = !!(this.isJs && node.init &&
          (node.init.jsArray || node.init._jsArray));
        if ((this.isJava && /\[\]\s*$/.test(String(node.type || ''))) || jsArray) {
          const entry = this.cur.scopes[this.cur.scopes.length - 1].get(node.name);
          if (entry) entry.javaArray = true;
        }
        if (type.kind === 'struct') {
          // C++ object storage is initialized in place: zero it, apply
          // in-class field initializers, then run the constructor.
          this.emitZero({ id: slot, type: ptr(type) }, type);
          this.emitFieldDefaults({ id: slot, type: ptr(type) }, type, node);
          if (node.init) {
            // A mini-STL vector has no initializer-list constructor: brace
            // initialization constructs it empty and pushes each element.
            if (node.init.kind === 'arrayinit' && this.isVectorType(type)) {
              const self = { id: slot, type: ptr(type) };
              this.emitConstruct(type, self, [], node);
              for (const item of arrayInitItems(node.init)) {
                const found = this.resolveMethod(
                  type.name, 'push_back', [item], node);
                this.emitMethodCall(found, self, [item], node);
              }
              this.emitVtableInstall(self, type);
              return;
            }
            // `new P(...)` and functional construction `P p = P(...)` both
            // construct in place; a call returning the same aggregate (from a
            // function) is copied instead. A class-named function shadows the
            // construction spelling, exactly like a value does.
            let construct = node.init.kind === 'call' && node.init.isNew;
            if (node.init.kind === 'call' && !construct) {
              const cn = this.memberName(node.init.callee);
              if (cn && this.lookupClass(cn)) {
                // A void-returning entry whose first parameter is `ptr<Class>`
                // is the lowered constructor's bare alias, not a shadowing
                // function; anything else that resolves wins the call.
                const sig = this.functions.get(cn);
                const alias = sig && sig.retType.kind === 'void' &&
                  sig.params.length >= 1 && sig.params[0].kind === 'ptr' &&
                  sig.params[0].elem.kind === 'struct' &&
                  sig.params[0].elem.name === cn;
                construct = !sig || alias;
              }
            }
            if (construct) {
              this.emitConstruct(type, { id: slot, type: ptr(type) },
                node.init.args || [], node);
            } else if (node.init.kind === 'arrayinit') {
              this.emitAggregateInit({ id: slot, type: ptr(type) }, type, node.init, node);
            } else if (node.init.kind === 'structinit') {
              this.emitStructInitInto({ id: slot, type: ptr(type) }, type, node.init, node);
            } else {
              // Any other aggregate-valued initializer (a call, an operator
              // expression such as `2 + a`, `c++`, ...) is copied into the
              // new storage. A scalar initializer may still bind through a
              // converting constructor (`std::string s = "hi";`).
              const v = this.lowerExpr(node.init, type);
              if (v.type.kind !== 'struct') {
                if (this.resolveConstructor(type.name, [node.init], node)) {
                  this.emitConstruct(type, { id: slot, type: ptr(type) },
                    [node.init], node);
                  this.emitVtableInstall({ id: slot, type: ptr(type) }, type);
                  return;
                }
                throw this.err(
                  `initializer for object '${node.name}' must construct it`, node);
              }
              const c = this.coerce(v, type);
              b.emit('store', { value: c.id, ptr: slot });
            }
          } else {
            this.emitDefaultConstructor(type, { id: slot, type: ptr(type) }, node);
          }
          this.emitVtableInstall({ id: slot, type: ptr(type) }, type);
          return;
        }
        if (node.init) {
          if (type.kind === 'array' && node.init.kind === 'arrayinit') {
            // C zero-fills unspecified elements, including the gaps left by
            // designators, so clear the storage before assigning slots.
            this.emitZero({ id: slot, type: ptr(type) }, type);
            this.emitAggregateInit(
              { id: slot, type: ptr(type) }, type, node.init, node);
          } else if (node.init.kind === 'arrayinit') {
            // Direct-list-initialisation of a scalar (`int x{5}`).
            const items = arrayInitItems(node.init);
            if (type.kind !== 'struct' && items.length === 1) {
              const v = this.coerce(this.lowerExpr(items[0], type), type);
              b.emit('store', { value: v.id, ptr: slot });
            } else {
              throw this.err(
                `array initializer for non-array '${node.name}'`, node);
            }
          } else {
            const v = this.lowerExpr(node.init, type);
            const c = this.coerce(v, type);
            b.emit('store', { value: c.id, ptr: slot });
            if (type.kind === 'ptr' && type.elem && type.elem.kind === 'func') {
              const refs = this.functionPtrRefParams(node.init);
              const entry = this.cur.scopes[this.cur.scopes.length - 1].get(node.name);
              if (refs && entry) entry.refParams = refs;
            }
          }
        }
        return;
      }
      case 'vardeclGroup':
        for (const d of node.decls || []) this.lowerStmt(d);
        return;
      case 'structuredbind':
        this.lowerStructuredBind(node);
        return;
      case 'assign':
        this.lowerAssign(node);
        return;
      case 'expr': {
        const v = this.lowerExpr(node.expr, expected);
        if (isVoid(v.type)) return;
        return;
      }
      case 'return': {
        if (node.value) {
          // A C++ reference return is declared as `ptr<T>` in MIR, but the
          // returned expression is an lvalue of `T`: return its address, not
          // an `inttoptr` of the loaded value.
          const rt = this.cur.fn.retType;
          if (isPtr(rt) && !isVoid(pointee(rt)) &&
              this.isReferenceReturnTarget(node.value, rt)) {
            const lv = this.lowerLValue(node.value);
            b.term('ret', { value: lv.ptr });
            return;
          }
          const v = this.lowerExpr(node.value, this.cur.fn.retType);
          if (isVoid(this.cur.fn.retType)) {
            if (!isVoid(v.type) && !this.strict) return void b.term('ret');
            if (!isVoid(v.type)) throw this.err('return value in a void function', node);
            b.term('ret');
          } else {
            const c = this.coerce(v, this.cur.fn.retType);
            b.term('ret', { value: c.id });
          }
        } else {
          if (!isVoid(this.cur.fn.retType) && this.strict) {
            throw this.err(`missing return value (expected ${typeName(this.cur.fn.retType)})`, node);
          }
          b.term('ret');
        }
        return;
      }
      case 'if':
        this.lowerIf(node);
        return;
      case 'while':
        this.lowerWhile(node);
        return;
      case 'dowhile':
        this.lowerDoWhile(node);
        return;
      case 'for':
        this.lowerFor(node);
        return;
      case 'forRange':
        this.lowerForRange(node);
        return;
      case 'switch':
        this.lowerSwitch(node);
        return;
      case 'match':
        this.lowerMatch(node, false);
        return;
      case 'break': {
        const t = [...this.cur.breakStack].reverse().find((x) => x.breakTo);
        if (!t) throw this.err('break outside a loop or switch', node);
        b.term('br', { target: t.breakTo });
        return;
      }
      case 'continue': {
        const t = [...this.cur.breakStack].reverse().find((x) => x.continueTo);
        if (!t) throw this.err('continue outside a loop', node);
        b.term('br', { target: t.continueTo });
        return;
      }
      case 'labeled': {
        const target = this.cur.labels.get(node.label);
        if (target) {
          if (!b.current.term) b.term('br', { target });
          b.useBlock(target);
        }
        if (node.body) this.lowerStmt(node.body);
        return;
      }
      case 'goto': {
        const target = this.cur.labels.get(node.label);
        if (!target) throw this.err(`unknown label '${node.label}'`, node);
        b.term('br', { target });
        return;
      }
      case 'throw': {
        if (node.value) this.lowerExpr(node.value);
        b.emit('call', { callee: '__abort', args: [], retType: T.void });
        b.term('unreachable');
        return;
      }
      case 'seq':
        for (const e of node.exprs || []) this.lowerExpr(e);
        return;
      case 'try':
        this.unsupported(node, 'try/catch (exception tables)');
        return;
      case 'foreach':
        this.lowerForeach(node);
        return;
      case 'destructure':
        this.unsupported(node, 'destructuring');
        return;
      case 'opaque':
      case 'asm':
        // `--permissive` skips source the parser could only tokenise
        // (`SKDEBUGCODE(r = 99;)`); strict mode still fails loudly.
        if (!this.strict) return;
        this.unsupported(node);
        return;
      default:
        this.unsupported(node);
    }
  }

  /** @param {any} node */
  declType(node) {
    const spelling = String(node.rawType || node.type || '');
    // `auto*` resolves structurally to `ptr<void>`; the initializer carries
    // the concrete pointee. Let inference win for every `auto` spelling.
    if (!/\bauto\b/.test(spelling)) {
      const declared = this.declaredType(node);
      if (declared) return declared;
    }
    if (node.init) {
      const inferred = this.inferType(node.init);
      if (inferred) return inferred;
    }
    return T.i64;
  }

  /** @param {any} node */
  lowerIf(node) {
    const b = this.cur.b;
    const n = this.uniq('if');
    const thenL = `${n}.then`;
    const elseL = `${n}.else`;
    const joinL = `${n}.end`;
    // `if (int c = expr; cond)` introduces `c` in both arms and the join.
    if (node.init) this.pushScope();
    if (node.init) this.lowerStmt(node.init);
    const cond = this.lowerTruth(node.cond);
    b.term('condbr', { cond, then: thenL, else: node.else ? elseL : joinL });

    b.addBlock(thenL);
    b.useBlock(thenL);
    this.pushScope();
    this.lowerStmt(node.then);
    this.popScope();
    const thenEnds = b.terminated;
    if (!thenEnds) b.term('br', { target: joinL });

    let elseEnds = false;
    if (node.else) {
      b.addBlock(elseL);
      b.useBlock(elseL);
      this.pushScope();
      this.lowerStmt(node.else);
      this.popScope();
      elseEnds = b.terminated;
      if (!elseEnds) b.term('br', { target: joinL });
    }

    if (node.else && thenEnds && elseEnds) {
      // Both arms terminate: no join block, and the code after the if is dead.
      if (node.init) this.popScope();
      return;
    }
    b.addBlock(joinL);
    b.useBlock(joinL);
    if (node.init) this.popScope();
  }

  /** @param {any} node */
  lowerWhile(node) {
    const b = this.cur.b;
    const n = this.uniq('while');
    const condL = `${n}.cond`;
    const bodyL = `${n}.body`;
    const exitL = `${n}.end`;
    b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const cond = this.lowerTruth(node.cond);
    b.term('condbr', { cond, then: bodyL, else: exitL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    this.cur.breakStack.push({ breakTo: exitL, continueTo: condL });
    this.pushScope();
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: condL });

    b.addBlock(exitL);
    b.useBlock(exitL);
  }

  /** @param {any} node */
  lowerDoWhile(node) {
    const b = this.cur.b;
    const n = this.uniq('do');
    const bodyL = `${n}.body`;
    const condL = `${n}.cond`;
    const exitL = `${n}.end`;
    b.term('br', { target: bodyL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    this.cur.breakStack.push({ breakTo: exitL, continueTo: condL });
    this.pushScope();
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const cond = this.lowerTruth(node.cond);
    b.term('condbr', { cond, then: bodyL, else: exitL });

    b.addBlock(exitL);
    b.useBlock(exitL);
  }

  /** @param {any} node */
  lowerFor(node) {
    const b = this.cur.b;
    const n = this.uniq('for');
    const condL = `${n}.cond`;
    const bodyL = `${n}.body`;
    const stepL = `${n}.step`;
    const exitL = `${n}.end`;
    this.pushScope();
    if (node.init) this.lowerStmt(node.init);
    b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const cond = node.cond
      ? this.lowerTruth(node.cond)
      : this.emitConst(T.i1, 1).id;
    b.term('condbr', { cond, then: bodyL, else: exitL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    this.cur.breakStack.push({ breakTo: exitL, continueTo: stepL });
    this.pushScope();
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: stepL });

    b.addBlock(stepL);
    b.useBlock(stepL);
    if (node.step) this.lowerStmt(node.step);
    if (!b.terminated) b.term('br', { target: condL });

    b.addBlock(exitL);
    b.useBlock(exitL);
    this.popScope();
  }

  /**
   * True when an expression names a Java array (the header-carrying layout
   * used by enhanced for-loops). This is deliberately syntactic: iterating an
   * arbitrary pointer would read an unrelated word as the element count.
   * @param {any} node
   */
  javaArrayExpr(node) {
    if (!node) return false;
    if (node._jsArray || node.jsArray) return true;
    const isArrayText = (t) => /\[\]\s*$/.test(String(t || ''));
    if (node.kind === 'newarray') return true;
    if (node.kind === 'var') {
      const local = this.lookup(node.name);
      if (local) return !!local.javaArray;
      const f = this.cur.owner ? this.fieldInfo(this.cur.owner, node.name) : null;
      return !!(f && f.node && (isArrayText(f.node.type) || isArrayText(f.node.rawType)));
    }
    if (node.kind === 'member') {
      const cn = this.classOfExpr(node.object);
      if (!cn) return false;
      const layout = this.classLayout(cn);
      const f = layout && layout.fields.find((x) => x.name === node.name);
      return !!(f && f.node &&
        (isArrayText(f.node.type) || isArrayText(f.node.rawType)));
    }
    return false;
  }

  /**
   * Java enhanced `for (T x : array)`. Java arrays are allocated by
   * `lowerNewArray` with an element-count word immediately before the data
   * pointer, so the loop reads that word once and walks the elements. A
   * fixed-size array value (C/Rust storage) uses its static count instead.
   * Invoking this on anything else is rejected rather than guessed.
   * @param {any} node
   */
  lowerForeach(node) {
    const b = this.cur.b;
    const iterType = this.inferType(node.iter);
    const isJavaArray = (this.isJava || this.isJs) && this.javaArrayExpr(node.iter);
    const it = this.lowerExpr(node.iter);
    let elem = null;
    let count = null;
    if (iterType && iterType.kind === 'array') {
      elem = iterType.elem;
      const c = this.emitConst(T.i64, iterType.count);
      count = c.id;
      // `lowerExpr` decays an array to its first element.
      if (!isPtr(it.type) || !sameType(pointee(it.type), elem)) {
        it = this.coerce(it, ptr(elem));
      }
    } else if (isPtr(it.type) && isJavaArray) {
      elem = pointee(it.type);
      const header = this.coerce({ id: it.id, type: it.type }, ptr(T.i64));
      const minusOne = this.emitConst(T.i64, -1);
      const hp = b.emit('gep', {
        base: header.id, index: minusOne.id, elemType: T.i64,
      });
      const loaded = b.emit('load', { type: T.i64, ptr: hp });
      count = loaded;
    }
    if (!elem || !count) {
      throw this.err(
        'foreach needs a Java array (created with new) or a fixed-size array', node);
    }
    const declared = this.declaredType(node) || elem;
    const n = this.uniq('foreach');
    const condL = `${n}.cond`;
    const bodyL = `${n}.body`;
    const stepL = `${n}.step`;
    const exitL = `${n}.end`;

    this.pushScope();
    const valueSlot = this.declareLocal(node.name, declared);
    if (this.isJava && /\[\]\s*$/.test(String(node.type || ''))) {
      const entry = this.cur.scopes[this.cur.scopes.length - 1].get(node.name);
      if (entry) entry.javaArray = true;
    }
    const indexSlot = b.emitAlloca(T.i64, this.uniq('idx'));
    const zero = this.emitConst(T.i64, 0);
    b.emit('store', { value: zero.id, ptr: indexSlot });
    b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const idx = b.emit('load', { type: T.i64, ptr: indexSlot });
    const cmp = b.emit('icmp', {
      pred: 'slt', type: T.i64, left: idx, right: count,
    });
    b.term('condbr', { cond: cmp, then: bodyL, else: exitL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    const idx2 = b.emit('load', { type: T.i64, ptr: indexSlot });
    const ep = b.emit('gep', { base: it.id, index: idx2, elemType: elem });
    const loaded = b.emit('load', { type: elem, ptr: ep });
    const value = this.coerce({ id: loaded, type: elem }, declared);
    b.emit('store', { value: value.id, ptr: valueSlot });
    this.cur.breakStack.push({ breakTo: exitL, continueTo: stepL });
    this.pushScope();
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: stepL });

    b.addBlock(stepL);
    b.useBlock(stepL);
    const old = b.emit('load', { type: T.i64, ptr: indexSlot });
    const one = this.emitConst(T.i64, 1);
    const next = b.emit('binop', {
      binop: 'add', type: T.i64, left: old, right: one.id,
    });
    b.emit('store', { value: next, ptr: indexSlot });
    b.term('br', { target: condL });

    b.addBlock(exitL);
    b.useBlock(exitL);
    this.popScope();
  }

  /**
   * C++ ranged `for (T x : container)` over a fixed-size array, or over a
   * container whose layout is `{ T* data; long long n; ... }` (the built-in
   * `std::vector` shape). The loop walks indices so both by-value and by-ref
   * bindings receive real element addresses.
   * @param {any} node
   */
  lowerRangeForEach(node) {
    const b = this.cur.b;
    const lv = this.lowerLValue(node.range);
    /** @type {any} */
    let elem = null;
    let count = null;
    let baseId = null;
    if (lv.type && lv.type.kind === 'array') {
      elem = lv.type.elem;
      count = this.emitConst(T.i64, lv.type.count).id;
      baseId = this.coerce(
        { id: lv.ptr, type: ptr(lv.type) }, ptr(elem)).id;
    } else if (lv.type && lv.type.kind === 'struct') {
      const layout = this.classLayout(lv.type.name);
      const dataF = layout && layout.fields.find((f) => f.name === 'data');
      const nF = layout && layout.fields.find((f) => f.name === 'n');
      if (!dataF || !nF) {
        throw this.err(
          'range-for over a class needs a fixed array or a data/size container', node);
      }
      const self = { id: lv.ptr, type: ptr(lv.type) };
      const data = this.loadField(self, 'data', node);
      const n = this.loadField(self, 'n', node);
      if (!isPtr(data.type)) throw this.err('container data is not a pointer', node);
      elem = pointee(data.type);
      count = this.coerce(n, T.i64).id;
      baseId = this.coerce(data, ptr(elem)).id;
    }
    if (!elem || !count || !baseId) {
      throw this.err('range-for needs a fixed array or a data/size container', node);
    }
    const spelling = String(node.declType || '').trim();
    const declared = !spelling || /\bauto\b/.test(spelling)
      ? elem : (this.resolveType(spelling) || elem);
    const n = this.uniq('rangefor');
    const condL = `${n}.cond`;
    const bodyL = `${n}.body`;
    const stepL = `${n}.step`;
    const exitL = `${n}.end`;

    this.pushScope();
    const valueSlot = node.byRef ? null : this.declareLocal(node.name, declared);
    const indexSlot = b.emitAlloca(T.i64, this.uniq('idx'));
    b.emit('store', { value: this.emitConst(T.i64, 0).id, ptr: indexSlot });
    b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const idx = b.emit('load', { type: T.i64, ptr: indexSlot });
    const cmp = b.emit('icmp', {
      pred: 'slt', type: T.i64, left: idx, right: count,
    });
    b.term('condbr', { cond: cmp, then: bodyL, else: exitL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    const idx2 = b.emit('load', { type: T.i64, ptr: indexSlot });
    const ep = b.emit('gep', { base: baseId, index: idx2, elemType: elem });
    this.cur.breakStack.push({ breakTo: exitL, continueTo: stepL });
    this.pushScope();
    if (node.byRef) {
      const addr = this.coerce({ id: ep, type: ptr(elem) }, ptr(declared));
      this.declareRefLocal(node.name, declared, addr.id);
    } else if (isAggregateType(declared)) {
      const dst = this.coerce({ id: valueSlot, type: ptr(declared) }, VOID_PTR);
      const src = this.coerce({ id: ep, type: ptr(elem) }, VOID_PTR);
      const bytes = this.emitConst(T.i64, typeWidth(declared));
      b.emit('call', {
        callee: '__memcpy', args: [dst.id, src.id, bytes.id], retType: VOID_PTR,
      });
    } else {
      const loaded = b.emit('load', { type: elem, ptr: ep });
      const value = this.coerce({ id: loaded, type: elem }, declared);
      b.emit('store', { value: value.id, ptr: valueSlot });
    }
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: stepL });

    b.addBlock(stepL);
    b.useBlock(stepL);
    const old = b.emit('load', { type: T.i64, ptr: indexSlot });
    const next = b.emit('binop', {
      binop: 'add', type: T.i64, left: old,
      right: this.emitConst(T.i64, 1).id,
    });
    b.emit('store', { value: next, ptr: indexSlot });
    b.term('br', { target: condL });

    b.addBlock(exitL);
    b.useBlock(exitL);
    this.popScope();
  }

  /** @param {any} node */
  lowerForRange(node) {
    // C++ `for (T x : range)` reuses the `forRange` node with a `range`
    // expression instead of numeric bounds.
    if (node.range) {
      this.lowerRangeForEach(node);
      return;
    }
    const b = this.cur.b;
    const n = this.uniq('range');
    const condL = `${n}.cond`;
    const bodyL = `${n}.body`;
    const stepL = `${n}.step`;
    const exitL = `${n}.end`;
    this.pushScope();
    const slot = this.declareLocal(node.name, T.i64);
    const start = this.coerce(this.lowerExpr(node.start, T.i64), T.i64);
    b.emit('store', { value: start.id, ptr: slot });
    if (node.end == null) this.unsupported(node, 'open-ended range');
    b.term('br', { target: condL });

    b.addBlock(condL);
    b.useBlock(condL);
    const cur = b.emit('load', { type: T.i64, ptr: slot });
    const end = this.coerce(this.lowerExpr(node.end, T.i64), T.i64);
    const pred = node.down
      ? (node.inclusive ? 'sge' : 'sgt')
      : (node.inclusive ? 'sle' : 'slt');
    const cmp = b.emit('icmp', { pred, type: T.i64, left: cur, right: end.id });
    b.term('condbr', { cond: cmp, then: bodyL, else: exitL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    this.cur.breakStack.push({ breakTo: exitL, continueTo: stepL });
    this.pushScope();
    this.lowerStmt(node.body);
    this.popScope();
    this.cur.breakStack.pop();
    if (!b.terminated) b.term('br', { target: stepL });

    b.addBlock(stepL);
    b.useBlock(stepL);
    const old = b.emit('load', { type: T.i64, ptr: slot });
    let stepVal;
    if (node.step) {
      stepVal = this.coerce(this.lowerExpr(node.step, T.i64), T.i64).id;
    } else {
      stepVal = this.emitConst(T.i64, 1).id;
    }
    const next = b.emit('binop', {
      binop: node.down ? 'sub' : 'add', type: T.i64, left: old, right: stepVal,
    });
    b.emit('store', { value: next, ptr: slot });
    b.term('br', { target: condL });

    b.addBlock(exitL);
    b.useBlock(exitL);
    this.popScope();
  }

  /** @param {any} node */
  lowerSwitch(node) {
    const b = this.cur.b;
    const n = this.uniq('switch');
    const disc = this.lowerExpr(node.disc);
    if (isVoid(disc.type)) throw this.err('switch on a void expression', node.disc);
    const cases = collectSwitchCases(node.clauses || []);
    if (!cases.length) {
      this.lowerStmt({ kind: 'block', body: node.clauses || [] });
      return;
    }
    if (cases.some((c) => c.arm && c.body.length === 0)) {
      this.unsupported(node, 'Java arrow-style switch arms (parser drops the arm body)');
    }

    const exitL = `${n}.end`;
    const caseLabels = cases.map((_, i) => `${n}.case${i}`);
    const defaultIndex = cases.findIndex((c) => c.isDefault);
    const defaultL = defaultIndex >= 0 ? caseLabels[defaultIndex] : `${n}.default`;

    // One dispatch block per test, plus the default target.
    const tests = [];
    for (let i = 0; i < cases.length; i++) {
      for (const t of cases[i].tests) {
        if (t) tests.push({ node: t, caseIndex: i });
      }
    }
    const testLabels = tests.map((_, i) => `${n}.test${i}`);
    if (!tests.length) {
      b.term('br', { target: defaultL });
    } else {
      b.term('br', { target: testLabels[0] });
      for (let i = 0; i < tests.length; i++) {
        b.addBlock(testLabels[i]);
        b.useBlock(testLabels[i]);
        const tv = this.coerce(this.lowerExpr(tests[i].node, disc.type), disc.type);
        const cmp = b.emit('icmp', {
          pred: 'eq', type: disc.type, left: disc.id, right: tv.id,
        });
        const next = i + 1 < tests.length ? testLabels[i + 1] : defaultL;
        b.term('condbr', {
          cond: cmp, then: caseLabels[tests[i].caseIndex], else: next,
        });
      }
    }

    for (let i = 0; i < cases.length; i++) {
      b.addBlock(caseLabels[i]);
      b.useBlock(caseLabels[i]);
      this.cur.breakStack.push({ breakTo: exitL, continueTo: null });
      this.pushScope();
      for (const s of cases[i].body) {
        this.lowerStmt(s);
        if (b.terminated) break;
      }
      this.popScope();
      this.cur.breakStack.pop();
      if (!b.terminated) {
        const next = i + 1 < cases.length ? caseLabels[i + 1] : exitL;
        b.term('br', { target: next });
      }
    }

    if (defaultIndex < 0) {
      b.addBlock(defaultL);
      b.useBlock(defaultL);
      b.term('br', { target: exitL });
    }

    b.addBlock(exitL);
    b.useBlock(exitL);
  }

  /**
   * Lower `match` with literal patterns. The discriminant is evaluated once;
   * each test is a strict equality, and a `_` arm (which must be last) is the
   * fallback. Balanced arm bodies are joined at a single end block.
   *
   * @param {any} node @param {boolean} wantValue @param {any} [expected]
   */
  lowerMatch(node, wantValue, expected = null) {
    const b = this.cur.b;
    const n = this.uniq('match');
    const disc = this.lowerExpr(node.disc);
    if (isVoid(disc.type)) throw this.err('match on a void expression', node.disc);

    let resultType = null;
    if (wantValue) {
      resultType = expected && !isVoid(expected) ? expected : null;
      if (!resultType) {
        for (const arm of node.arms) {
          if (!arm.value) continue;
          const t = this.inferType(arm.value);
          if (t && !isVoid(t)) { resultType = t; break; }
        }
      }
      if (!resultType) throw this.err('match expression has no value', node);
    }
    const slot = wantValue ? b.emitAlloca(resultType, n) : null;

    const endL = `${n}.end`;
    const armLabels = node.arms.map((_, i) => `${n}.arm${i}`);
    const defaultIndex = node.arms.findIndex((a) => a.wildcard);
    if (defaultIndex >= 0 && defaultIndex !== node.arms.length - 1) {
      throw this.err('wildcard match arm must be last', node.arms[defaultIndex]);
    }
    const defaultL = defaultIndex >= 0 ? armLabels[defaultIndex] : `${n}.none`;

    const tests = [];
    node.arms.forEach((arm, i) => {
      for (const t of arm.tests) tests.push({ node: t, arm: i });
    });
    const testLabels = tests.map((_, i) => `${n}.test${i}`);
    if (!tests.length) {
      b.term('br', { target: defaultL });
    } else {
      b.term('br', { target: testLabels[0] });
      for (let i = 0; i < tests.length; i++) {
        b.addBlock(testLabels[i]);
        b.useBlock(testLabels[i]);
        const tv = this.coerce(this.lowerExpr(tests[i].node, disc.type), disc.type);
        const cmp = b.emit('icmp', {
          pred: 'eq', type: disc.type, left: disc.id, right: tv.id,
        });
        const next = i + 1 < tests.length ? testLabels[i + 1] : defaultL;
        b.term('condbr', {
          cond: cmp, then: armLabels[tests[i].arm], else: next,
        });
      }
    }

    for (let i = 0; i < node.arms.length; i++) {
      b.addBlock(armLabels[i]);
      b.useBlock(armLabels[i]);
      this.pushScope();
      for (const s of node.arms[i].body.body || []) {
        this.lowerStmt(s);
        if (b.terminated) break;
      }
      this.popScope();
      if (!b.terminated) {
        const value = node.arms[i].value;
        if (wantValue) {
          const v = this.coerce(this.lowerExpr(value, resultType), resultType);
          b.emit('store', { value: v.id, ptr: slot });
        } else if (value) {
          this.lowerExpr(value);
        }
      }
      if (!b.terminated) b.term('br', { target: endL });
    }

    if (defaultIndex < 0) {
      b.addBlock(defaultL);
      b.useBlock(defaultL);
      if (wantValue) {
        // Rust rejects a non-exhaustive match at compile time; keep the
        // unreachable fallback deterministic instead of reading garbage.
        const z = this.emitConst(resultType, 0);
        b.emit('store', { value: z.id, ptr: slot });
      }
      b.term('br', { target: endL });
    }

    b.addBlock(endL);
    b.useBlock(endL);
    if (!wantValue) return { id: null, type: T.void };
    const id = b.emit('load', { type: resultType, ptr: slot });
    return { id, type: resultType };
  }

  // --------------------------------------------------------------- expressions

  uniq(prefix) {
    this._seq = (this._seq || 0) + 1;
    return `${prefix}${this._seq}`;
  }

  emitConst(type, value) {
    if (type.kind === 'i1') value = value ? 1 : 0;
    const id = this.cur.b.emit('const', { type, value });
    return { id, type };
  }

  /** @param {any} value @param {any} to */
  coerce(value, to) {
    if (!to || isVoid(to)) return value;
    if (!value || isVoid(value.type)) throw this.err(`cannot use a void value as ${typeName(to)}`);
    if (sameType(value.type, to)) return value;
    // JS strings are `(ptr, len)` values; runtime symbols and runtime bindings
    // still take bare `char*`. Unwrapping is a field load, wrapping is one
    // `__strlen` scan at the boundary (the compiler-managed side keeps the
    // exact length from then on).
    if (this.isJs) {
      if (isJsString(to) && !isJsString(value.type)) {
        if (isPtr(value.type) && value.type.elem &&
            value.type.elem.kind === 'i8') {
          return this.jsStringFromCStr(value);
        }
        throw this.err(
          `cannot use ${typeName(value.type)} as a JavaScript string`);
      }
      if (isJsString(value.type) && !isJsString(to)) {
        if (isPtr(to) && to.elem && to.elem.kind === 'i8') {
          return this.jsStringData(value);
        }
        throw this.err(
          `cannot use a JavaScript string as ${typeName(to)}`);
      }
    }
    const op = castOp(value.type, to);
    const id = this.cur.b.emit('cast', { cast: op, from: value.type, to, value: value.id });
    return { id, type: to };
  }

  /**
   * Coerce a value inside a block that has already been terminated. The cast
   * is inserted before the terminator so the SSA definition still dominates
   * every use in the join block.
   * @param {string} blockLabel
   * @param {any} value
   * @param {any} to
   */
  coerceInBlock(blockLabel, value, to) {
    if (!to || isVoid(to) || sameType(value.type, to)) return value;
    const op = castOp(value.type, to);
    const id = this.cur.b.emitInBlock(blockLabel, 'cast', {
      cast: op, from: value.type, to, value: value.id,
    });
    return { id, type: to };
  }

  /**
   * Address of the first element of an array slot. `alloca T[N]` has type
   * `ptr<T[N]>`; indices address `T`, so the pointer is adjusted once here.
   * @param {string} slot
   * @param {any} arrayType
   */
  arrayBase(slot, arrayType) {
    return this.coerce({ id: slot, type: ptr(arrayType) }, ptr(arrayType.elem));
  }

  /** @param {any} value @param {any} node */
  truth(value, node) {
    if (isVoid(value.type)) throw this.err('condition is void', node);
    if (isInt(value.type) && value.type.kind === 'i1') return value.id;
    if (isFloat(value.type)) {
      const zero = this.emitConst(value.type, 0);
      return this.cur.b.emit('fcmp', {
        pred: 'one', type: value.type, left: value.id, right: zero.id,
      });
    }
    if (isPtr(value.type)) {
      const zero = this.emitConst(T.i64, 0);
      const p = this.coerce(zero, value.type);
      return this.cur.b.emit('icmp', {
        pred: 'ne', type: value.type, left: value.id, right: p.id,
      });
    }
    const zero = this.emitConst(value.type, 0);
    return this.cur.b.emit('icmp', {
      pred: 'ne', type: value.type, left: value.id, right: zero.id,
    });
  }

  /**
   * Lower an expression used as a condition. A class value with a conversion
   * operator (`operator bool`) dispatches to it; everything else uses the
   * built-in truthiness test.
   * @param {any} node @returns {string}
   */
  lowerTruth(node) {
    if (this.valueClassOfExpr(node)) {
      const ov = this.emitOperatorCall('operatorbool', node, [], node);
      if (ov) return this.truth(ov, node);
    }
    return this.truth(this.lowerExpr(node, T.i1), node);
  }

  /** @param {any} node @param {any} [expected] */
  lowerExpr(node, expected = null) {
    if (!node) throw this.err('missing expression');
    const b = this.cur.b;
    switch (node.kind) {
      case 'num': {
        let type = expected && (isInt(expected) || isFloat(expected)) ? expected
          : node.float ? T.f64 : T.i64;
        if (isVoid(type)) type = T.i64;
        if (isPtr(type)) {
          const zero = this.emitConst(T.i64, node.value || 0);
          return this.coerce(zero, type);
        }
        // `node.big` keeps the exact spelling of a literal that a double cannot
        // represent (`0xffffffffffffffff`); without it the immediate rounds to
        // 2^64 and truncates to zero.
        return this.emitConst(type, node.big != null ? node.big : node.value);
      }
      case 'str': {
        if (this.isJs) {
          const desc = this.jsStringGlobal(node.value);
          const addr = b.emit('addr', { global: desc.name, elemType: desc.type });
          const id = b.emit('load', { type: desc.type, ptr: addr });
          return { id, type: JS_STRING };
        }
        const g = this.stringGlobal(node.value);
        const id = b.emit('addr', { global: g.name, elemType: g.type });
        return { id, type: STRING };
      }
      case 'var': {
        if (node.name === 'this' && this.cur.owner) {
          return this.thisPointer(node);
        }
        const local = this.lookup(node.name);
        if (local) {
          if (local.type.kind === 'array') {
            // Array-to-pointer decay: the slot address is the first element.
            if (local.isRef) {
              // A reference to an array stores the array's address, so the
              // slot holds `ptr<array>` and decay is a bitcast of that.
              const p = b.emit('load', { type: ptr(local.type), ptr: local.slot });
              return this.coerce({ id: p, type: ptr(local.type) }, ptr(local.type.elem));
            }
            return this.coerce(
              { id: local.slot, type: ptr(local.type) }, ptr(local.type.elem));
          }
          // A by-reference capture (or reference local) holds the referent
          // address in its slot, so a value read loads twice.
          if (local.isRef) {
            const p = b.emit('load', { type: ptr(local.type), ptr: local.slot });
            const id = b.emit('load', { type: local.type, ptr: p });
            return { id, type: local.type };
          }
          const id = b.emit('load', { type: local.type, ptr: local.slot });
          return { id, type: local.type };
        }
        const g = this.findGlobal(node.name);
        if (g) return this.loadGlobal(g);
        if (this.cur.owner) {
          const sf = this.findStaticField(this.cur.owner, node.name);
          if (sf) return this.loadGlobal(sf);
        }
        if (this.cur.owner && this.fieldInfo(this.cur.owner, node.name)) {
          return this.loadField(this.thisPointer(node), node.name, node);
        }
        if (this.enumValues.has(node.name)) {
          return this.emitConst(T.i64, this.enumValues.get(node.name));
        }
        // A function used as a value (`f = twice`, passing a callback).
        const fnName = LIBC_ALIASES[node.name] || node.name;
        if (this.functions.has(fnName) || this.signaturesLookup(fnName)) {
          const target = this.functionAddressName(fnName, expected, node);
          const ftype = expected && isPtr(expected) ? expected : ptr(T.i8);
          const id = b.emit('funcaddr', { func: target, type: ftype });
          return { id, type: ftype };
        }
        throw this.err(`unknown variable '${node.name}'`, node);
      }
      case 'binary':
        return this.lowerBinary(node, expected);
      case 'lambda':
        return this.lowerLambda(node, expected);
      case 'unary':
        return this.lowerUnary(node, expected);
      case 'cond':
        return this.lowerCondExpr(node, expected);
      case 'match':
        return this.lowerMatch(node, true, expected);
      case 'call': {
        const v = this.lowerCall(node, expected);
        // A reference-returning call used as a value loads through the
        // returned address. Lvalue contexts call `lowerCall` directly.
        if (isPtr(v.type) && !isVoid(pointee(v.type)) &&
            this.sourceReturnIsRef(node)) {
          const id = b.emit('load', { type: pointee(v.type), ptr: v.id });
          return { id, type: pointee(v.type) };
        }
        return v;
      }
      case 'cast': {
        const to = this.resolveType(node.type);
        if (!to) throw this.err(`cannot lower cast to '${node.type}'`, node);
        const v = this.lowerExpr(node.operand, to);
        return this.coerce(v, to);
      }
      case 'preinc':
      case 'postinc':
        return this.lowerIncDec(node, expected);
      case 'assign':
        return this.lowerAssign(node);
      case 'index':
        return this.lowerIndex(node, expected);
      case 'member':
        return this.lowerMember(node, expected);
      case 'newarray':
        return this.lowerNewArray(node);
      case 'structinit':
        return this.lowerStructInit(node);
      case 'arrayinit':
        this.unsupported(node, 'standalone array initializer (needs storage)');
        return null;
      case 'sizeof': {
        const t = node.typeText ? this.resolveType(node.typeText)
          : (node.operand ? this.inferType(node.operand) : null);
        if (!t) throw this.err('cannot compute sizeof for an unknown type', node);
        // The shared back ends model every scalar as a 64-bit word, so `float`
        // and `double` are both 8 bytes here (the AST back ends report 8 too).
        const width = typeWidth(t) === 4 && isFloat(t) ? 8 : typeWidth(t);
        const n = node.alignof ? typeAlign(t) : width;
        return this.emitConst(T.i64, n);
      }
      case 'offsetof': {
        const t = this.resolveType(node.typeText);
        if (!t || t.kind !== 'struct') {
          throw this.err(`offsetof on unknown type '${node.typeText}'`, node);
        }
        let layout = this.classLayout(t.name);
        if (!layout) {
          throw this.err(`offsetof: type '${node.typeText}' has no layout`, node);
        }
        let off = 0;
        let fields = layout.fields;
        for (const part of String(node.member || '').split('.').filter(Boolean)) {
          const f = fields.find((x) => x.name === part);
          if (!f) {
            throw this.err(
              `offsetof: no member '${part}' in '${node.typeText}'`, node);
          }
          off += f.offset;
          const inner = f.type.kind === 'struct'
            ? this.classLayout(f.type.name) : null;
          fields = inner ? inner.fields : [];
        }
        return this.emitConst(T.i64, off);
      }
      case 'seq':
      case 'sequence': {
        const items = node.items || node.exprs || [];
        let last = { id: null, type: T.void };
        for (const e of items) last = this.lowerExpr(e);
        return last;
      }
      case 'if':
        return this.lowerIfExpr(node, expected);
      case 'notnull':
        return this.lowerExpr(node.operand, expected);
      case 'new':
        return this.lowerNew(node, expected);
      case 'instanceof':
        return this.lowerInstanceOf(node);
      case 'delete': {
        const v = this.lowerExpr(node.operand || node.value);
        if (v && !isVoid(v.type)) {
          const p = this.coerce(v, VOID_PTR);
          this.cur.b.emit('call', { callee: '__free', args: [p.id], retType: T.void });
        }
        return { id: null, type: T.void };
      }
      case 'methodref':
      case 'spread':
      case 'builtin': {
        if ((node.name === '__builtin_assume_aligned' ||
             node.name === '__builtin_launder') && node.args && node.args[0]) {
          return this.lowerExpr(node.args[0], expected);
        }
        if (node.name === '__builtin_object_size') {
          return this.emitConst(T.i64, -1);
        }
        if (node.name === '__builtin_prefetch') {
          for (const a of node.args || []) this.lowerExpr(a);
          return { id: null, type: T.void };
        }
        // Owned byte length of a JS string descriptor. Inference does not need
        // to know the parameter type for this: the descriptor layout is owned.
        if (node.name === '__stringLength' && node.args && node.args[0]) {
          const v = this.coerce(this.lowerExpr(node.args[0]), JS_STRING);
          return this.jsStringLen(v);
        }
        // Owned `String.fromCharCode(byte)`. JS has no char type: this creates a
        // one-byte string descriptor in frame storage, the same explicit
        // (ptr, len) value every other string uses.
        if (node.name === '__stringFromCode' && node.args && node.args[0]) {
          const b = this.cur.b;
          const c = this.coerce(this.lowerExpr(node.args[0], T.i64), T.i64);
          const byte = this.coerce(c, T.i8);
          const bytes = b.emitAlloca(T.i8, this.uniq('charbyte'));
          b.emit('store', { value: byte.id, ptr: bytes });
          const slot = b.emitAlloca(JS_STRING, this.uniq('charstr'));
          const self = { id: slot, type: ptr(JS_STRING) };
          const df = this.jsStringFieldAddr(self, 0, STRING);
          b.emit('store', { value: bytes, ptr: df.ptr });
          const one = this.emitConst(T.i64, 1);
          const lf = this.jsStringFieldAddr(self, 8, T.i64);
          b.emit('store', { value: one.id, ptr: lf.ptr });
          const id = b.emit('load', { type: JS_STRING, ptr: slot });
          return { id, type: JS_STRING };
        }
        const target = BUILTIN_CALLS[node.name];
        if (target && node.args) {
          const b = this.cur.b;
          const args = node.args.map((a, i) => {
            const want = target.params[i] || T.i64;
            return this.coerce(this.lowerExpr(a, want), want).id;
          });
          const id = b.emit('call', {
            callee: target.name, args, retType: target.ret,
          });
          return { id, type: target.ret };
        }
        this.unsupported(node);
        return null;
      }
      case 'opaque':
      case 'asm':
      case 'sizeofPack':
      case 'switch':
        if (!this.strict && (node.kind === 'opaque' || node.kind === 'asm')) {
          // `--permissive` skips source the parser could only tokenise.
          return this.emitConst(T.i64, 0);
        }
        this.unsupported(node);
        return null;
      default:
        this.unsupported(node);
        return null;
    }
  }

  /** @param {any} g */
  loadGlobal(g) {
    if (g.type.kind === 'array') {
      const addr = this.cur.b.emit('addr', { global: g.name, elemType: g.type.elem });
      return { id: addr, type: ptr(g.type.elem) };
    }
    const addr = this.cur.b.emit('addr', { global: g.name, elemType: g.type });
    const id = this.cur.b.emit('load', { type: g.type, ptr: addr });
    return { id, type: g.type };
  }

  /** @param {any} node @param {any} [expected] */
  lowerBinary(node, expected = null) {
    const b = this.cur.b;
    const op = node.op;

    if (op === '&&' || op === '||') return this.lowerLogical(node, expected);

    // C++ stream insertion (`std::cout << x << std::endl`): lower each
    // insertion to the matching freestanding print routine.
    if (this.isCpp && op === '<<' && this.isStreamExpr(node)) {
      return this.lowerStreamInsert(node);
    }

    // A class operand may define this operator (`a + b` -> `operator+`). The
    // dispatch runs before the built-in string/numeric paths, which then
    // reject class operands as before when no overload exists.
    if (this.binaryHasClassOperand(node.left, node.right)) {
      const ov = this.emitOperatorCall('operator' + op, node.left, [node.right], node);
      if (ov) return ov;
    }

    // String concatenation / comparisons are runtime calls, not integer ops.
    if (op === '+' || op === '==' || op === '!=' ||
        op === '<' || op === '<=' || op === '>' || op === '>=') {
      // A `+` chain of literals is fully known to the compiler; fold it into
      // one registry entry before any storage or runtime call is created.
      if (this.isJs && op === '+') {
        const folded = this.jsConstString(node);
        if (folded !== null) {
          return this.lowerExpr({ kind: 'str', value: folded, line: node.line });
        }
      }
      const l = this.lowerExpr(node.left);
      const r = this.lowerExpr(node.right);
      if (isJsString(l.type) && isJsString(r.type)) {
        if (op === '+') return this.concatValues(l, r);
        return this.lowerJsStringCompare(op, l, r);
      }
      if (op === '+' || op === '==' || op === '!=') {
        if (isStringType(l.type) || isStringType(r.type)) {
          if (op === '+') return this.concatValues(l, r);
          if (isStringType(l.type) === isStringType(r.type)) {
            const cmp = b.emit('call', {
              callee: '__strcmp', args: [
                this.asString(l).id, this.asString(r).id,
              ], retType: T.i64,
            });
            const zero = this.emitConst(T.i64, 0);
            const id = b.emit('icmp', {
              pred: op === '==' ? 'eq' : 'ne', type: T.i64, left: cmp, right: zero.id,
            });
            return { id, type: T.i1 };
          }
        }
      }
      return this.lowerBinaryWith(op, l, r, node, expected);
    }

    const l = this.lowerExpr(node.left);
    const r = this.lowerExpr(node.right);
    return this.lowerBinaryWith(op, l, r, node, expected);
  }

  /**
   * Compile-time folding for a `+` chain whose parts are all string literals.
   * Returns null when any part is dynamic; numeric literals are left to the
   * runtime formatter so JavaScript's number spelling stays authoritative.
   * @param {any} node @returns {string|null}
   */
  jsConstString(node) {
    if (!node) return null;
    if (node.kind === 'str') return node.value;
    if (node.kind === 'binary' && node.op === '+') {
      const l = this.jsConstString(node.left);
      if (l === null) return null;
      const r = this.jsConstString(node.right);
      return r === null ? null : l + r;
    }
    return null;
  }

  /**
   * Concatenate two values, returning a JS `(ptr, len)` descriptor. The byte
   * count is the sum of both parts, so the result is allocated at its exact
   * size rather than into a fixed scratch buffer: no scan, no NUL cap, and no
   * per-allocation header. The data is NUL-terminated only for runtime calls that
   * still speak C strings; the descriptor's `len` never depends on it.
   * @param {any} l @param {any} r
   */
  concatValues(l, r) {
    if (isJsString(l.type) || isJsString(r.type)) {
      return this.concatJsValues(l, r);
    }
    const b = this.cur.b;
    const raw = b.emitAlloca(array(1024, T.i8), this.uniq('concat'));
    const buf = this.coerce({ id: raw, type: ptr(array(1024, T.i8)) }, STRING);
    let cursor = buf.id;
    for (const v of [l, r]) {
      let callee;
      let arg;
      if (isStringType(v.type)) {
        callee = '__strcat';
        arg = v;
      } else if (isFloat(v.type)) {
        callee = '__floatcat';
        arg = this.coerce(v, T.f64);
      } else {
        callee = '__intcat';
        arg = this.coerce(v, T.i64);
      }
      cursor = b.emit('call', {
        callee, args: [cursor, arg.id], retType: STRING,
      });
    }
    return { id: buf.id, type: STRING };
  }

  /**
   * A JS string operand as `(data, len)`. Non-string operands are formatted
   * into a small frame scratch first; the runtime conversion helpers return
   * the cursor, so the length is a subtraction rather than a scan.
   * @param {any} v
   */
  jsStringPart(v) {
    if (isJsString(v.type)) {
      return { data: this.jsStringData(v), len: this.jsStringLen(v) };
    }
    const b = this.cur.b;
    const raw = b.emitAlloca(array(64, T.i8), this.uniq('numstr'));
    const buf = this.coerce({ id: raw, type: ptr(array(64, T.i8)) }, STRING);
    const callee = isFloat(v.type) ? '__floatcat' : '__intcat';
    const arg = isFloat(v.type) ? this.coerce(v, T.f64) : this.coerce(v, T.i64);
    const end = b.emit('call', {
      callee, args: [buf.id, arg.id], retType: STRING,
    });
    const endInt = this.coerce({ id: end, type: STRING }, T.i64);
    const bufInt = this.coerce(buf, T.i64);
    const len = b.emit('binop', {
      binop: 'sub', type: T.i64, left: endInt.id, right: bufInt.id,
    });
    return { data: buf, len: { id: len, type: T.i64 } };
  }

  /** @param {any} l @param {any} r */
  concatJsValues(l, r) {
    const b = this.cur.b;
    const a = this.jsStringPart(l);
    const c = this.jsStringPart(r);
    const total = b.emit('binop', {
      binop: 'add', type: T.i64, left: a.len.id, right: c.len.id,
    });
    const one = this.emitConst(T.i64, 1);
    const need = b.emit('binop', {
      binop: 'add', type: T.i64, left: total, right: one.id,
    });
    const data = b.emit('call', {
      callee: '__stralloc', args: [need], retType: STRING,
    });
    let cursor = data;
    for (const part of [a, c]) {
      b.emit('call', {
        callee: '__memcpy',
        args: [
          this.coerce({ id: cursor, type: STRING }, VOID_PTR).id,
          this.coerce(part.data, VOID_PTR).id,
          part.len.id,
        ],
        retType: VOID_PTR,
      });
      cursor = b.emit('gep', {
        base: cursor, index: part.len.id, elemType: T.i8,
      });
    }
    const zero = this.emitConst(T.i8, 0);
    b.emit('store', { value: zero.id, ptr: cursor });

    const slot = b.emitAlloca(JS_STRING, this.uniq('jsconcat'));
    const self = { id: slot, type: ptr(JS_STRING) };
    const df = this.jsStringFieldAddr(self, 0, STRING);
    b.emit('store', { value: data, ptr: df.ptr });
    const lf = this.jsStringFieldAddr(self, 8, T.i64);
    b.emit('store', { value: total, ptr: lf.ptr });
    const id = b.emit('load', { type: JS_STRING, ptr: slot });
    return { id, type: JS_STRING };
  }

  /**
   * Length-aware lexicographic comparison. The runtime helper walks the two
   * byte slices and uses their lengths as the tie-breaker, so embedded NULs do
   * not truncate the comparison.
   * @param {string} op @param {any} l @param {any} r
   */
  lowerJsStringCompare(op, l, r) {
    const b = this.cur.b;
    const dl = this.jsStringData(l);
    const ll = this.jsStringLen(l);
    const dr = this.jsStringData(r);
    const lr = this.jsStringLen(r);
    const cmp = b.emit('call', {
      callee: '__js_strcmp',
      args: [dl.id, ll.id, dr.id, lr.id],
      retType: T.i64,
    });
    const zero = this.emitConst(T.i64, 0);
    const pred = {
      '==': 'eq', '!=': 'ne', '<': 'slt', '<=': 'sle', '>': 'sgt', '>=': 'sge',
    }[op];
    const id = b.emit('icmp', {
      pred, type: T.i64, left: cmp, right: zero.id,
    });
    return { id, type: T.i1 };
  }

  /** @param {any} v */
  asString(v) {
    if (isJsString(v.type)) return this.jsStringData(v);
    if (isStringType(v.type)) return v;
    const b = this.cur.b;
    const raw = b.emitAlloca(array(256, T.i8), this.uniq('strcat'));
    const buf = this.coerce({ id: raw, type: ptr(array(256, T.i8)) }, STRING);
    let callee;
    let arg;
    if (isFloat(v.type)) {
      callee = '__floatcat';
      arg = this.coerce(v, T.f64);
    } else {
      callee = '__intcat';
      arg = this.coerce(v, T.i64);
    }
    b.emit('call', { callee, args: [buf.id, arg.id], retType: STRING });
    return { id: buf.id, type: STRING };
  }

  /**
   * True when `node` is a standard stream (`std::cout`, `cout`, `std::cerr`,
   * ...) or an insertion chain rooted at one.
   * @param {any} node
   */
  isStreamExpr(node) {
    if (!node) return false;
    const streamName = (name) => /^(?:w?cout|w?cerr|w?clog)$/.test(
      String(name || '').split('.').pop());
    if (node.kind === 'var') return streamName(node.name);
    if (node.kind === 'member') return streamName(this.memberName(node));
    if (node.kind === 'binary' && node.op === '<<') {
      return this.isStreamExpr(node.left);
    }
    return false;
  }

  /**
   * Lower `stream << value` to print calls, emitting nested insertions first
   * so values appear in source order.
   * @param {any} node
   */
  lowerStreamInsert(node) {
    const b = this.cur.b;
    if (node.left && node.left.kind === 'binary' && node.left.op === '<<' &&
        this.isStreamExpr(node.left)) {
      this.lowerStreamInsert(node.left);
    }
    const right = node.right;
    const manip = right && (right.kind === 'var' || right.kind === 'member')
      ? String(this.memberName(right) || right.name || '').split('.').pop()
      : null;
    if (manip === 'endl' || manip === 'flush' || manip === 'ends') {
      if (manip === 'endl') {
        const nl = this.emitConst(T.i64, 10);
        b.emit('call', { callee: '__print_char', args: [nl.id], retType: T.void });
      }
      return { id: this.emitConst(T.i64, 0).id, type: T.i64 };
    }
    const v = this.lowerExpr(right);
    if (isStringType(v.type)) {
      b.emit('call', { callee: '__print_str', args: [v.id], retType: T.void });
    } else if (v.type.kind === 'struct') {
      // `std::string` and other textual classes expose `c_str`.
      const cands = this.methodCandidates(v.type.name, 'c_str');
      if (!cands.length) {
        throw this.err(
          `cannot stream a ${typeName(v.type)} value`, right);
      }
      const sig = this.functions.get(cands[0].canonical);
      // A struct SSA value holds its object address, but its defining
      // instruction is typed as the aggregate. Recover a pointer-typed
      // address from the lvalue (or a fresh temporary) so the call verifies.
      let addr = v.id;
      if (this.isLValueNode(right)) {
        const lv = this.lowerLValue(right);
        if (lv && lv.ptr) addr = lv.ptr;
      } else {
        const slot = b.emitAlloca(v.type, this.uniq('stream'));
        b.emit('store', { value: v.id, ptr: slot });
        addr = slot;
      }
      const ptrArg = this.coerce({ id: addr, type: ptr(v.type) }, ptr(v.type));
      const ret = sig ? sig.retType : STRING;
      const id = b.emit('call', {
        callee: cands[0].canonical, args: [ptrArg.id], retType: ret,
      });
      b.emit('call', {
        callee: '__print_str', args: [this.coerce({ id, type: ret }, STRING).id],
        retType: T.void,
      });
    } else {
      const srcType = String(this.sourceTypeOf(right) || '').trim();
      if (/^(?:const\s+|volatile\s+|register\s+)*char$/.test(srcType)) {
        const c = this.coerce(v, T.i64);
        b.emit('call', { callee: '__print_char', args: [c.id], retType: T.void });
      } else if (isFloat(v.type)) {
        const f = this.coerce(v, T.f64);
        b.emit('call', { callee: '__print_float', args: [f.id], retType: T.void });
      } else {
        const i = this.coerce(v, T.i64);
        const unsigned = isInt(v.type) && v.type.signed === false;
        b.emit('call', {
          callee: unsigned ? '__print_uint' : '__print_int',
          args: [i.id], retType: T.void,
        });
      }
    }
    return { id: this.emitConst(T.i64, 0).id, type: T.i64 };
  }

  /** @param {string} op @param {any} l @param {any} r @param {any} node @param {any} expected */
  lowerBinaryWith(op, l, r, node, expected) {
    const b = this.cur.b;
    if (isVoid(l.type) || isVoid(r.type)) throw this.err(`'${op}' on a void value`, node);

    if (op === '+' || op === '-') {
      const ptrOp = this.ptrArith(op, l, r, node);
      if (ptrOp) return ptrOp;
    }

    const cmp = ['==', '!=', '<', '<=', '>', '>='].includes(op);
    if (cmp) {
      const type = commonType(l.type, r.type);
      const left = this.coerce(l, type);
      const right = this.coerce(r, type);
      if (isFloat(type)) {
        const pred = { '==': 'oeq', '!=': 'one', '<': 'olt', '<=': 'ole', '>': 'ogt', '>=': 'oge' }[op];
        const id = b.emit('fcmp', { pred, type, left: left.id, right: right.id });
        return { id, type: T.i1 };
      }
      if (!isInt(type) && !isPtr(type)) {
        throw this.err(`cannot compare ${typeName(l.type)} with ${typeName(r.type)}`, node);
      }
      const pred = type.signed === false
        ? { '==': 'eq', '!=': 'ne', '<': 'ult', '<=': 'ule', '>': 'ugt', '>=': 'uge' }[op]
        : { '==': 'eq', '!=': 'ne', '<': 'slt', '<=': 'sle', '>': 'sgt', '>=': 'sge' }[op];
      const id = b.emit('icmp', { pred, type, left: left.id, right: right.id });
      return { id, type: T.i1 };
    }

    const binops = {
      '+': 'add', '-': 'sub', '*': 'mul', '/': 'sdiv', '%': 'srem',
      '&': 'and', '|': 'or', '^': 'xor', '<<': 'shl', '>>': 'ashr', '>>>': 'lshr',
    };
    let bop = binops[op];
    if (!bop) throw this.err(`unsupported binary operator '${op}'`, node);
    if (['&', '|', '^', '<<', '>>', '>>>'].includes(op)) {
      if (!isInt(l.type) || !isInt(r.type)) {
        throw this.err(`'${op}' needs integer operands, got ` +
          `${typeName(l.type)} and ${typeName(r.type)}`, node);
      }
    }
    if (op === '%' && (isFloat(l.type) || isFloat(r.type))) bop = 'frem';
    if (!isNumeric(l.type) || !isNumeric(r.type)) {
      throw this.err(`'${op}' needs numeric operands, got ${typeName(l.type)} and ${typeName(r.type)}`, node);
    }
    const type = commonType(l.type, r.type);
    const left = this.coerce(l, type);
    // Shift counts may be any integer; the result is the left operand's type.
    const right = bop === 'shl' || bop === 'ashr' || bop === 'lshr'
      ? this.coerce(r, T.i64) : this.coerce(r, type);
    if (isFloat(type)) {
      if (bop === 'sdiv') bop = 'fdiv';
      if (bop === 'srem') bop = 'frem';
    } else if (isInt(type) && type.signed === false) {
      if (bop === 'sdiv') bop = 'udiv';
      if (bop === 'srem') bop = 'urem';
      // A right shift of an unsigned value is logical.
      if (bop === 'ashr') bop = 'lshr';
    }
    const id = b.emit('binop', { binop: bop, type, left: left.id, right: right.id });
    return { id, type };
  }

  /** Pointer arithmetic: p+n, n+p, p-n, p-q. */
  ptrArith(op, l, r, node) {
    const b = this.cur.b;
    const lp = isPtr(l.type);
    const rp = isPtr(r.type);
    if (!lp && !rp) return null;
    if (op === '+' && lp && isInt(r.type)) {
      const idx = this.coerce(r, T.i64);
      const id = b.emit('gep', { base: l.id, index: idx.id, elemType: pointee(l.type) });
      return { id, type: l.type };
    }
    if (op === '+' && rp && isInt(l.type)) {
      const idx = this.coerce(l, T.i64);
      const id = b.emit('gep', { base: r.id, index: idx.id, elemType: pointee(r.type) });
      return { id, type: r.type };
    }
    if (op === '-' && lp && isInt(r.type)) {
      const idx = this.coerce(r, T.i64);
      const neg = b.emit('unop', { unop: 'neg', type: T.i64, operand: idx.id });
      const id = b.emit('gep', { base: l.id, index: neg, elemType: pointee(l.type) });
      return { id, type: l.type };
    }
    if (op === '-' && lp && rp) {
      // C requires compatible pointed-to types; the front end can spell the
      // same element as `char`/`unsigned char`/a typedef, so compare by width
      // rather than by exact signedness spelling.
      const lw = typeWidth(pointee(l.type)) || 1;
      const rw = typeWidth(pointee(r.type)) || 1;
      if (lw !== rw) {
        throw this.err(
          `pointer difference between ${typeName(l.type)} and ${typeName(r.type)}`, node);
      }
      const li = this.coerce(l, T.i64);
      const ri = this.coerce(r, T.i64);
      const diff = b.emit('binop', { binop: 'sub', type: T.i64, left: li.id, right: ri.id });
      if (lw === 1) return { id: diff, type: T.i64 };
      const sz = this.emitConst(T.i64, lw);
      const id = b.emit('binop', { binop: 'sdiv', type: T.i64, left: diff, right: sz.id });
      return { id, type: T.i64 };
    }
    throw this.err(`unsupported pointer arithmetic '${op}'`, node);
  }

  /** @param {any} node @param {any} [expected] */
  lowerLogical(node, expected = null) {
    const b = this.cur.b;
    const isAnd = node.op === '&&';
    const left = this.lowerTruth(node.left);
    const n = this.uniq(isAnd ? 'and' : 'or');
    const rhsL = `${n}.rhs`;
    const joinL = `${n}.end`;
    const leftBlock = b.current.label;
    const short = this.emitConst(T.i1, isAnd ? 0 : 1).id;
    b.term('condbr', {
      cond: left, then: isAnd ? rhsL : joinL, else: isAnd ? joinL : rhsL,
    });

    b.addBlock(rhsL);
    b.useBlock(rhsL);
    const right = this.lowerTruth(node.right);
    const rhsEnd = b.current.label;
    const rhsTerm = b.terminated ? b.current.term : null;
    if (!rhsTerm) b.term('br', { target: joinL });
    const reachesJoin = !rhsTerm ||
      (rhsTerm.op === 'br' && rhsTerm.target === joinL);

    b.addBlock(joinL);
    b.useBlock(joinL);
    const incoming = [{ value: short, block: leftBlock }];
    if (reachesJoin) incoming.push({ value: right, block: rhsEnd });
    if (incoming.length === 1) return { id: incoming[0].value, type: T.i1 };
    const id = b.emit('phi', { type: T.i1, incoming });
    return { id, type: T.i1 };
  }

  /** @param {any} node @param {any} expected */
  lowerCondExpr(node, expected = null) {
    const b = this.cur.b;
    const n = this.uniq('cond');
    const thenL = `${n}.then`;
    const elseL = `${n}.else`;
    const joinL = `${n}.end`;
    const cond = this.lowerTruth(node.cond);
    b.term('condbr', { cond, then: thenL, else: elseL });

    b.addBlock(thenL);
    b.useBlock(thenL);
    const thenV = this.lowerValueStmt(node.then, null);
    const thenEnds = b.terminated;
    const thenBlock = b.current.label;
    if (!thenEnds) b.term('br', { target: joinL });

    b.addBlock(elseL);
    b.useBlock(elseL);
    const elseV = this.lowerValueStmt(node.else, null);
    const elseEnds = b.terminated;
    const elseBlock = b.current.label;
    if (!elseEnds) b.term('br', { target: joinL });

    let resultType = null;
    {
      const tv = thenV && !isVoid(thenV.type) ? thenV.type : null;
      const ev = elseV && !isVoid(elseV.type) ? elseV.type : null;
      if (tv && ev) resultType = commonType(tv, ev);
      else if (tv) resultType = tv;
      else if (ev) resultType = ev;
      else throw this.err('ternary expression has no value', node);
    }

    b.addBlock(joinL);
    b.useBlock(joinL);
    const entries = [];
    if (!thenEnds && thenV) {
      const c = this.coerceInBlock(thenBlock, thenV, resultType);
      entries.push({ value: c.id, block: thenBlock });
    }
    if (!elseEnds && elseV) {
      const c = this.coerceInBlock(elseBlock, elseV, resultType);
      entries.push({ value: c.id, block: elseBlock });
    }
    if (!entries.length) throw this.err('ternary has no reachable value', node);
    let result;
    if (entries.length === 1) {
      result = { id: entries[0].value, type: resultType };
    } else {
      const id = b.emit('phi', {
        type: resultType,
        incoming: entries.map((e) => ({ value: e.value, block: e.block })),
      });
      result = { id, type: resultType };
    }
    return expected && !isVoid(expected) ? this.coerce(result, expected) : result;
  }

  /** @param {any} node @param {any} expected */
  lowerIfExpr(node, expected = null) {
    const b = this.cur.b;
    const n = this.uniq('ifexpr');
    const thenL = `${n}.then`;
    const elseL = `${n}.else`;
    const joinL = `${n}.end`;
    if (!node.else) throw this.err('if used as an expression without else', node);
    const cond = this.lowerTruth(node.cond);
    b.term('condbr', { cond, then: thenL, else: elseL });

    b.addBlock(thenL);
    b.useBlock(thenL);
    const thenV = this.lowerValueStmt(node.then, null);
    const thenEnds = b.terminated;
    const thenBlock = b.current.label;
    if (!thenEnds) b.term('br', { target: joinL });

    b.addBlock(elseL);
    b.useBlock(elseL);
    const elseV = this.lowerValueStmt(node.else, null);
    const elseEnds = b.terminated;
    const elseBlock = b.current.label;
    if (!elseEnds) b.term('br', { target: joinL });

    let resultType = null;
    {
      const tv = thenV && !isVoid(thenV.type) ? thenV.type : null;
      const ev = elseV && !isVoid(elseV.type) ? elseV.type : null;
      if (tv && ev) resultType = commonType(tv, ev);
      else if (tv) resultType = tv;
      else if (ev) resultType = ev;
      else throw this.err('if expression has no value', node);
    }
    b.addBlock(joinL);
    b.useBlock(joinL);
    const entries = [];
    if (!thenEnds && thenV) {
      const c = this.coerceInBlock(thenBlock, thenV, resultType);
      entries.push({ value: c.id, block: thenBlock });
    }
    if (!elseEnds && elseV) {
      const c = this.coerceInBlock(elseBlock, elseV, resultType);
      entries.push({ value: c.id, block: elseBlock });
    }
    if (!entries.length) throw this.err('if expression has no reachable value', node);
    let result;
    if (entries.length === 1) {
      result = { id: entries[0].value, type: resultType };
    } else {
      const id = b.emit('phi', {
        type: resultType,
        incoming: entries.map((e) => ({ value: e.value, block: e.block })),
      });
      result = { id, type: resultType };
    }
    return expected && !isVoid(expected) ? this.coerce(result, expected) : result;
  }

  /** Lower a statement in value position (Kotlin/C++ expression arms). */
  lowerValueStmt(node, expected = null) {
    if (!node) return null;
    if (EXPR_KINDS.has(node.kind)) return this.lowerExpr(node, expected);
    if (node.kind === 'expr') return this.lowerExpr(node.expr, expected);
    if (node.kind === 'block') {
      let last = { id: null, type: T.void };
      for (const s of node.body || []) {
        if (this.cur.b.terminated) break;
        last = this.lowerValueStmt(s, expected);
      }
      return last;
    }
    if (node.kind === 'if') return this.lowerIfExpr(node, expected);
    if (node.kind === 'return') {
      this.lowerStmt(node);
      return null;
    }
    this.lowerStmt(node);
    return null;
  }

  /** @param {any} node @param {any} [expected] */
  lowerUnary(node, expected = null) {
    const b = this.cur.b;
    const op = node.op;
    if (op === '&') {
      // `&func` is a function designator: emit its address rather than trying
      // to take the address of a variable that does not exist.
      if (node.operand.kind === 'var') {
        const nm = node.operand.name;
        const fnName = LIBC_ALIASES[nm] || nm;
        if (!this.lookup(nm) && !this.findGlobal(nm) &&
            (this.functions.has(fnName) || this.signaturesLookup(fnName))) {
          const target = this.functionAddressName(fnName, expected, node);
          const ftype = expected && isPtr(expected) ? expected : ptr(T.i8);
          const id = b.emit('funcaddr', { func: target, type: ftype });
          return { id, type: ftype };
        }
      }
      const lv = this.lowerLValue(node.operand);
      return { id: lv.ptr, type: ptr(lv.type) };
    }
    if (op === '*') {
      // `*a` on a class value dispatches to `operator*`, which yields a
      // reference; reading through it loads the referent.
      if (this.valueClassOfExpr(node.operand)) {
        const ov = this.emitOperatorCall('operator*', node.operand, [], node);
        if (ov) {
          if (!isPtr(ov.type)) return ov;
          const elem = pointee(ov.type);
          if (isVoid(elem)) return ov;
          if (elem.kind === 'array') {
            return this.coerce(
              { id: ov.id, type: ptr(elem) }, ptr(elem.elem));
          }
          const loaded = b.emit('load', { type: elem, ptr: ov.id });
          return { id: loaded, type: elem };
        }
      }
      const v = this.lowerExpr(node.operand);
      if (!isPtr(v.type)) throw this.err('dereference of a non-pointer', node);
      const elem = pointee(v.type);
      // A function-pointer typedef is represented as `ptr<void>` (the front
      // end keeps only the typedef name). `*fp` is a function designator in C,
      // so it yields the pointer value itself; loading from the function's
      // address would read code memory as data.
      if (isVoid(elem)) return { id: v.id, type: v.type };
      const id = b.emit('load', { type: elem, ptr: v.id });
      return { id, type: elem };
    }
    // A class value may define a unary operator. `operator*` yields a
    // reference and is handled above as an lvalue; the rest return values.
    if (this.valueClassOfExpr(node.operand)) {
      const ov = this.emitOperatorCall('operator' + op, node.operand, [], node);
      if (ov) return ov;
    }
    if (op === '+') return this.lowerExpr(node.operand, expected);
    // Prefix increment/decrement is parsed as a unary operator with a prefix
    // flag; share the read-modify-write path with postfix.
    if (op === '++' || op === '--') {
      return this.lowerIncDec(
        { kind: 'preinc', op, operand: node.operand, line: node.line }, expected);
    }
    if (op === '!') {
      const c = this.lowerTruth(node.operand);
      const one = this.emitConst(T.i1, 1);
      const id = b.emit('binop', { binop: 'xor', type: T.i1, left: c, right: one.id });
      return { id, type: T.i1 };
    }
    const v = this.lowerExpr(node.operand, expected);
    if (isVoid(v.type)) throw this.err(`unary '${op}' on a void value`, node);
    if (op === '-' || op === '~') {
      if (!isNumeric(v.type)) throw this.err(`unary '${op}' needs a number`, node);
      const id = b.emit('unop', { unop: op === '-' ? 'neg' : 'not', type: v.type, operand: v.id });
      return { id, type: v.type };
    }
    this.unsupported(node, `unary '${op}'`);
    return null;
  }

  /** @param {any} node @param {any} [expected] */
  lowerIncDec(node, expected = null) {
    const b = this.cur.b;
    // A class lvalue may define `operator++`/`operator--`. Prefix takes no
    // arguments; the postfix form is the one with the dummy `int` parameter.
    if (this.valueClassOfExpr(node.operand)) {
      const name = node.op === '++' ? 'operator++' : 'operator--';
      const postfix = node.kind === 'postinc';
      const dummy = { kind: 'num', value: 0, line: node.line };
      const ov = this.emitOperatorCall(
        name, node.operand, postfix ? [dummy] : [], node);
      if (ov) return ov;
    }
    const lv = this.lowerLValue(node.operand);
    const old = b.emit('load', { type: lv.type, ptr: lv.ptr });
    let next;
    if (isPtr(lv.type)) {
      const one = this.emitConst(T.i64, 1);
      const idx = node.op === '++' ? one.id : b.emit('unop', { unop: 'neg', type: T.i64, operand: one.id });
      next = b.emit('gep', { base: old, index: idx, elemType: pointee(lv.type) });
    } else if (isFloat(lv.type)) {
      const one = this.emitConst(lv.type, 1);
      next = b.emit('binop', {
        binop: node.op === '++' ? 'add' : 'sub', type: lv.type, left: old, right: one.id,
      });
    } else {
      const one = this.emitConst(lv.type, 1);
      next = b.emit('binop', {
        binop: node.op === '++' ? 'add' : 'sub', type: lv.type, left: old, right: one.id,
      });
    }
    b.emit('store', { value: next, ptr: lv.ptr });
    return { id: node.kind === 'postinc' ? old : next, type: lv.type };
  }

  /** @param {any} node */
  lowerAssign(node) {
    const b = this.cur.b;
    // A class-valued target may define assignment (`operator=`, `operator+=`,
    // ...). The call receives the object as `this` for a member operator or
    // as the first argument for a free one.
    if (this.valueClassOfExpr(node.target)) {
      const ov = this.emitOperatorCall(
        'operator' + node.op, node.target, [node.value], node);
      if (ov) return ov;
    }
    const lv = this.lowerLValue(node.target);
    const rhs = this.lowerExpr(node.value, lv.type);
    if (node.op === '=') {
      const c = this.coerce(rhs, lv.type);
      b.emit('store', { value: c.id, ptr: lv.ptr });
      return c;
    }
    const cur = b.emit('load', { type: lv.type, ptr: lv.ptr });
    const op = node.op.slice(0, -1);
    const combined = this.lowerBinaryWith(op, { id: cur, type: lv.type }, rhs, node, lv.type);
    const c = this.coerce(combined, lv.type);
    b.emit('store', { value: c.id, ptr: lv.ptr });
    return c;
  }

  /** @param {any} node */
  lowerLValue(node) {
    if (!node) throw this.err('missing assignment target');
    const b = this.cur.b;
    switch (node.kind) {
      case 'var': {
        if (node.name === 'this' && this.cur.owner) {
          const self = this.thisPointer(node);
          return { ptr: self.id, type: pointee(self.type) };
        }
        const local = this.lookup(node.name);
        if (local) {
          // A by-reference capture holds the referent address in its slot;
          // the lvalue is that address, not the slot itself.
          if (local.isRef) {
            const id = b.emit('load', { type: ptr(local.type), ptr: local.slot });
            return { ptr: id, type: local.type };
          }
          return { ptr: local.slot, type: local.type };
        }
        const g = this.findGlobal(node.name);
        if (g) {
          const addr = b.emit('addr', { global: g.name, elemType: g.type });
          return { ptr: addr, type: g.type };
        }
        if (this.cur.owner) {
          const sf = this.findStaticField(this.cur.owner, node.name);
          if (sf) {
            const addr = b.emit('addr', { global: sf.name, elemType: sf.type });
            return { ptr: addr, type: sf.type };
          }
        }
        if (this.cur.owner && this.fieldInfo(this.cur.owner, node.name)) {
          return this.fieldLValue(this.thisPointer(node), node.name, node);
        }
        throw this.err(`unknown variable '${node.name}'`, node);
      }
      case 'call': {
        // A reference-returning function yields the referent address directly.
        const v = this.sourceReturnIsRef(node)
          ? this.lowerCall(node) : this.lowerExpr(node);
        if (isPtr(v.type) && !isVoid(pointee(v.type))) {
          return { ptr: v.id, type: pointee(v.type) };
        }
        throw this.err('call result is not an lvalue', node);
      }
      case 'index': {
        if (this.isJs && isJsString(this.inferType(node.object))) {
          throw this.err('JavaScript strings are immutable', node);
        }
        if (this.valueClassOfExpr(node.object)) {
          const ov = this.emitOperatorCall(
            'operator[]', node.object, [node.index], node);
          if (ov) return this.operatorRefLValue(ov, node);
        }
        const base = this.lowerExpr(node.object);
        if (!isPtr(base.type)) {
          throw this.err(`cannot index ${typeName(base.type)}`, node);
        }
        const idx = this.coerce(this.lowerExpr(node.index, T.i64), T.i64);
        const elem = pointee(base.type);
        const ptrId = b.emit('gep', { base: base.id, index: idx.id, elemType: elem });
        return { ptr: ptrId, type: elem };
      }
      case 'unary': {
        if (node.op !== '*') throw this.err('unsupported assignment target', node);
        // `*a` on a class value dispatches to `operator*`.
        if (this.valueClassOfExpr(node.operand)) {
          const ov = this.emitOperatorCall('operator*', node.operand, [], node);
          if (ov) return this.operatorRefLValue(ov, node);
        }
        const v = this.lowerExpr(node.operand);
        if (!isPtr(v.type)) throw this.err('dereference of a non-pointer', node);
        const elem = pointee(v.type);
        // A function-pointer typedef is represented as `ptr<void>` because the
        // front end does not retain the full signature. Dereferencing it loads
        // another opaque pointer rather than a `void` value.
        return { ptr: v.id, type: isVoid(elem) ? VOID_PTR : elem };
      }
      case 'member': {
        const full = this.memberName(node);
        if (full) {
          const g = this.findGlobal(full);
          if (g) {
            const addr = b.emit('addr', { global: g.name, elemType: g.type });
            return { ptr: addr, type: g.type };
          }
        }
        const qual = this.classQualifier(node.object);
        if (qual) {
          const g = this.findGlobal(`${qual.name}.${node.name}`) ||
            this.findStaticField(qual.name, node.name);
          if (!g) throw this.err(
            `unknown static member '${qual.name}.${node.name}'`, node);
          const addr = b.emit('addr', { global: g.name, elemType: g.type });
          return { ptr: addr, type: g.type };
        }
        if (this.isNamespaceQualifier(node.object)) {
          const g = this.findGlobal(node.name);
          if (g) {
            const addr = b.emit('addr', { global: g.name, elemType: g.type });
            return { ptr: addr, type: g.type };
          }
        }
        const recName = this.classOfExpr(node.object);
        if (recName) {
          const sg = this.findStaticField(recName, node.name);
          if (sg) {
            const addr = b.emit('addr', { global: sg.name, elemType: sg.type });
            return { ptr: addr, type: sg.type };
          }
        }
        const self = this.objectAddress(node.object, node);
        return this.fieldLValue(self, node.name, node);
      }
      default:
        this.unsupported(node, 'assignment target');
        return null;
    }
  }

  /** @param {any} node @param {any} expected */
  lowerIndex(node, expected) {
    // A JS string indexes its UTF-8 bytes directly: `s[i]` is a byte load
    // through the descriptor's data pointer, with no scan.
    if (this.isJs) {
      const t = this.inferType(node.object);
      if (t && isStringType(t)) {
        const s = this.coerce(this.lowerExpr(node.object), JS_STRING);
        const data = this.jsStringData(s);
        const idx = this.coerce(this.lowerExpr(node.index, T.i64), T.i64);
        const p = this.cur.b.emit('gep', {
          base: data.id, index: idx.id, elemType: T.i8,
        });
        const id = this.cur.b.emit('load', { type: T.i8, ptr: p });
        return { id, type: T.i8 };
      }
    }
    const lv = this.lowerLValue(node);
    // An array element that is itself an array decays to a pointer to its
    // first element, exactly like a named array in value position.
    if (lv.type.kind === 'array') {
      return this.coerce(
        { id: lv.ptr, type: ptr(lv.type) }, ptr(lv.type.elem));
    }
    const id = this.cur.b.emit('load', { type: lv.type, ptr: lv.ptr });
    return { id, type: lv.type };
  }

  /** @param {any} node */
  memberName(node) {
    if (node.kind === 'var') return node.name;
    if (node.kind === 'member') return `${this.memberName(node.object)}.${node.name}`;
    return null;
  }

  /** @param {any} node @param {any} expected */
  lowerMember(node, expected) {
    // JavaScript string `.length`: literals resolve in the compile-time string
    // registry; a dynamic string carries its byte length in the descriptor, so
    // this is a field load, never a scan.
    if (this.isJs && node.name === 'length') {
      const base = node.object;
      if (base && base.kind === 'str') {
        return this.emitConst(T.i64, Buffer.byteLength(base.value, 'utf8'));
      }
      if (base && isStringType(this.inferType(base))) {
        const v = this.coerce(this.lowerExpr(base), JS_STRING);
        return this.jsStringLen(v);
      }
      // Owned typed arrays carry their element count in the word immediately
      // before the data pointer, the same static shape Java arrays use. It is
      // bookkeeping the compiler emits, not a second copy of the data.
      if (this.javaArrayExpr(base)) {
        const v = this.lowerExpr(base);
        const header = this.coerce(v, ptr(T.i64));
        const minusOne = this.emitConst(T.i64, -1);
        const hp = this.cur.b.emit('gep', {
          base: header.id, index: minusOne.id, elemType: T.i64,
        });
        const id = this.cur.b.emit('load', { type: T.i64, ptr: hp });
        return { id, type: T.i64 };
      }
    }
    const name = this.memberName(node);
    const enumKey = name ? name.replace(/\./g, '::') : null;
    const enumName = enumKey && this.enumMembers.get(enumKey);
    if (enumName) {
      const key = this.enumValues.has(enumKey) ? enumKey : name;
      return this.emitConst(T.i64, this.enumValues.get(key));
    }
    if (name) {
      const g = this.findGlobal(name);
      if (g) return this.loadGlobal(g);
    }
    const qual = this.classQualifier(node.object);
    if (qual) {
      const g = this.findGlobal(`${qual.name}.${node.name}`) ||
        this.findStaticField(qual.name, node.name);
      if (!g) throw this.err(`unknown static member '${qual.name}.${node.name}'`, node);
      return this.loadGlobal(g);
    }
    // `ns::value`: namespace bodies are flattened, so the member access names
    // an ordinary global by its last segment.
    if (this.isNamespaceQualifier(node.object)) {
      const g = this.findGlobal(node.name);
      if (g) return this.loadGlobal(g);
      if (this.enumValues.has(node.name)) {
        return this.emitConst(T.i64, this.enumValues.get(node.name));
      }
    }
    // `a.count` / `p->count` where `count` is static: storage is per class,
    // not per instance, so the object value is irrelevant.
    const recName = this.classOfExpr(node.object);
    if (recName) {
      const sg = this.findStaticField(recName, node.name);
      if (sg) return this.loadGlobal(sg);
    }
    const self = this.objectAddress(node.object, node);
    return this.loadField(self, node.name, node);
  }

  // -------------------------------------------------------- object helpers

  /** The implicit `this` object pointer, loaded from its parameter slot. */
  thisPointer(node) {
    const v = this.lookup('this');
    if (!v) throw this.err("'this' is not available outside an instance method", node);
    const id = this.cur.b.emit('load', { type: v.type, ptr: v.slot });
    return { id, type: v.type };
  }

  /** Detect a class name used as a scope (`Box::x`, `Box.x`, `Box(...)`). */
  classQualifier(node) {
    if (!node) return null;
    if (node.kind === 'var') {
      if (this.lookup(node.name) || this.findGlobal(node.name)) return null;
      const direct = this.lookupClass(node.name);
      if (direct) return direct;
      // A local type alias (`using I = C;`) scopes to the aliased class.
      const resolved = this.resolveType(node.name);
      return resolved && resolved.kind === 'struct' && resolved.identity
        ? this.lookupClass(resolved.name) : null;
    }
    if (node.kind === 'member') {
      const n = this.memberName(node);
      return n ? this.lookupClass(n) : null;
    }
    return null;
  }

  /**
   * True when an expression is a namespace qualifier rather than a value.
   * Namespace bodies are flattened, so `ns::value` parses as a member chain
   * whose leftmost name resolves to no local, global or class.
   * @param {any} node
   */
  isNamespaceQualifier(node) {
    if (!node) return false;
    if (node.kind === 'var') {
      // Namespace bodies are flattened by the parser, so a qualifier is a name
      // that is neither a local, a global, nor a class. It must not consult
      // `resolveType`: unknown type spellings become opaque pointers and would
      // otherwise mask every `ns::name` access.
      if (this.lookup(node.name) || this.findGlobal(node.name)) return false;
      if (this.lookupClass(node.name)) return false;
      return true;
    }
    if (node.kind === 'member') return this.isNamespaceQualifier(node.object);
    return false;
  }

  /** @param {any} t */
  classOfType(t) {
    if (!t) return null;
    if (t.kind === 'struct' && t.identity) return t.name;
    if (isPtr(t) && t.elem && t.elem.kind === 'struct' && t.elem.identity) {
      return t.elem.name;
    }
    return null;
  }

  /**
   * True for the built-in mini-STL vector: a class whose name ends in
   * `vector` and that provides `push_back`.
   * @param {any} t
   */
  isVectorType(t) {
    if (!t || t.kind !== 'struct') return false;
    const base = String(t.name || '').replace(/\s*::\s*/g, '::').replace(/<.*$/, '');
    return /(?:^|::)vector$/.test(base) &&
      this.methodCandidates(t.name, 'push_back').length > 0;
  }

  /** @param {any} node */
  classOfExpr(node) {
    return this.classOfType(this.inferType(node));
  }

  /**
   * Class name when an expression is a class *value* rather than a pointer.
   * Built-in pointer arithmetic and comparisons must win for `T*` operands,
   * so operator dispatch only considers value operands (matching C++).
   * @param {any} node @returns {string|null}
   */
  valueClassOfExpr(node) {
    const t = this.inferType(node);
    return t && t.kind === 'struct' && t.identity ? t.name : null;
  }

  /**
   * Find a free (non-member) operator definition for a call whose operands are
   * `argNodes`. Prefix and postfix increment/decrement share the parser name;
   * their groups are distinguished by the `$post` canonical suffix.
   * @param {string} name @param {any[]} argNodes @param {any} node
   * @returns {any|null}
   */
  findFreeOperator(name, argNodes, node) {
    const cands = [];
    for (const key of [name, `${name}$post`]) {
      const group = this.overloadGroups.get(key);
      if (group) for (const c of group) if (!c.owner) cands.push(c);
    }
    if (!cands.length) return null;
    return this.selectCandidate(cands, argNodes, node, `operator '${name}'`);
  }

  /**
   * Dispatch `target <op> args...` to a user-defined operator: a member
   * operator when the left operand is a class value, otherwise a free
   * operator when one is visible. Returns null so the built-in lowering runs.
   * @param {string} name parser spelling (`operator+`, `operator[]`, ...)
   * @param {any} targetNode @param {any[]} argNodes @param {any} node
   * @returns {any|null}
   */
  emitOperatorCall(name, targetNode, argNodes, node) {
    const cls = this.valueClassOfExpr(targetNode);
    if (cls) {
      const m = this.resolveMethod(cls, name, argNodes, node);
      if (m) {
        const self = this.objectAddress(targetNode, node);
        return this.emitMethodCall(m, self, argNodes, node);
      }
    }
    const operands = [targetNode, ...argNodes];
    const free = this.findFreeOperator(name, operands, node);
    if (free) {
      return this.emitDirectCall(free.canonical, operands, node);
    }
    return null;
  }

  /**
   * True when either binary operand is a class value. C++ only considers a
   * user-defined operator when at least one operand has class (or enum) type;
   * otherwise `a + b` inside `operator+` would recurse on two integers.
   * @param {any} left @param {any} right
   */
  binaryHasClassOperand(left, right) {
    return !!(this.valueClassOfExpr(left) || this.valueClassOfExpr(right));
  }

  /**
   * Turn an operator result into an lvalue. A reference-returning operator
   * (`T& operator[]`, `T& operator*`) yields the referent address; a
   * by-value result gets stable temporary storage so assignment and reads
   * through the same expression are coherent.
   * @param {any} value @param {any} node
   * @returns {{ptr: string, type: any}}
   */
  operatorRefLValue(value, node) {
    const b = this.cur.b;
    if (isPtr(value.type)) {
      const elem = pointee(value.type);
      if (isVoid(elem)) {
        throw this.err('operator returned a void pointer where an lvalue is required', node);
      }
      return { ptr: value.id, type: elem };
    }
    const slot = b.emitAlloca(value.type, this.uniq('optmp'));
    b.emit('store', { value: value.id, ptr: slot });
    return { ptr: slot, type: value.type };
  }

  /**
   * True when a `return` expression denotes an lvalue of the pointee type of
   * a reference return (`T&`). Such a return must produce the address.
   * @param {any} node @param {any} retType
   */
  isReferenceReturnTarget(node, retType) {
    if (!node) return false;
    const t = this.inferType(node);
    if (!t || !sameType(t, pointee(retType))) return false;
    switch (node.kind) {
      case 'var':
        // A function designator is not an lvalue.
        return !(this.functions.has(node.name) ||
          this.signaturesLookup(node.name));
      case 'member':
      case 'index':
        return true;
      case 'unary':
        return node.op === '*';
      default:
        return false;
    }
  }

  /** True when a field declaration spells a function pointer. */
  fieldIsFunctionPointer(field) {
    if (!field) return false;
    const raw = String(
      (field.node && (field.node.rawType || field.node.type)) ||
      field.rawType || (field.type && field.type.kind) || '');
    if (raw.includes('(')) return true;
    const base = raw.replace(/\b(const|volatile|static)\b/g, '')
      .replace(/[*&\s]/g, '');
    return this.fnPtrTypes.has(base);
  }

  /**
   * Call a function pointer stored in an object field (`settings->cb(...)`).
   * The C front end keeps only the typedef name, not the full signature, so
   * the call type is assembled from the argument/value types and the expected
   * result type.
   * @param {any} self @param {any} field @param {any[]} argNodes
   * @param {any} node @param {any} expected
   */
  emitFieldCall(self, field, argNodes, node, expected) {
    const b = this.cur.b;
    const fnVal = this.loadField(self, field.name, node);
    const args = (argNodes || []).map((a) => this.lowerExpr(a));
    const ret = expected && !isVoid(expected) ? expected : T.i64;
    const fnType = func(args.map((a) => a.type), ret);
    const fn = this.coerce(fnVal, ptr(fnType));
    const id = b.emit('call', {
      calleeValue: fn.id,
      calleeType: fnType,
      args: args.map((a) => a.id),
      retType: ret,
    });
    return { id, type: ret };
  }

  /**
   * Address of an object, as `ptr<struct>`. Embedded objects yield their slot
   * address; references/pointers are loaded; `*p`, `a[i]` and nested members
   * all recurse through lvalues.
   * @param {any} node @param {any} at
   */
  objectAddress(node, at = null) {
    const b = this.cur.b;
    if (!node) throw this.err('missing object expression', at);
    if (node.kind === 'var') {
      const local = this.lookup(node.name);
      if (local) {
        if (local.isRef) {
          // A reference local/capture stores the referent address.
          const addr = b.emit('load', { type: ptr(local.type), ptr: local.slot });
          if (isPtr(local.type)) {
            // Reference to a pointer: the object is the pointer's value.
            const id = b.emit('load', { type: local.type, ptr: addr });
            return { id, type: local.type };
          }
          return { id: addr, type: ptr(local.type) };
        }
        if (local.type.kind === 'struct') {
          return { id: local.slot, type: ptr(local.type) };
        }
        if (isPtr(local.type)) {
          const id = b.emit('load', { type: local.type, ptr: local.slot });
          return { id, type: local.type };
        }
        throw this.err(`'${node.name}' is not an object`, node);
      }
      const g = this.findGlobal(node.name);
      if (g) {
        if (g.type.kind === 'struct') {
          const id = b.emit('addr', { global: g.name, elemType: g.type });
          return { id, type: ptr(g.type) };
        }
        if (isPtr(g.type)) {
          const v = this.loadGlobal(g);
          return { id: v.id, type: v.type };
        }
        throw this.err(`'${node.name}' is not an object`, node);
      }
      if (node.name === 'this' && this.cur.owner) return this.thisPointer(node);
      if (this.cur.owner) {
        // A field of the implicit object (`q.x` inside `A::direct`).
        if (this.fieldInfo(this.cur.owner, node.name)) {
          const flv = this.fieldLValue(this.thisPointer(node), node.name, node);
          return { id: flv.ptr, type: ptr(flv.type) };
        }
        const sf = this.findStaticField(this.cur.owner, node.name);
        if (sf) {
          const addr = b.emit('addr', { global: sf.name, elemType: sf.type });
          if (sf.type.kind === 'struct') return { id: addr, type: ptr(sf.type) };
          if (isPtr(sf.type)) return { id: addr, type: sf.type };
        }
      }
      throw this.err(`unknown object '${node.name}'`, node);
    }
    if (node.kind === 'unary' && node.op === '*') {
      const v = this.lowerExpr(node.operand);
      if (!isPtr(v.type)) throw this.err('dereference of a non-pointer', node);
      return { id: v.id, type: v.type };
    }
    if (node.kind === 'index' || node.kind === 'member') {
      const lv = this.lowerLValue(node);
      if (lv.type && lv.type.kind === 'struct') {
        return { id: lv.ptr, type: ptr(lv.type) };
      }
      // A pointer-valued field/element is the object itself, not its slot.
      if (lv.type && isPtr(lv.type)) {
        const id = b.emit('load', { type: lv.type, ptr: lv.ptr });
        return { id, type: lv.type };
      }
      throw this.err(
        `expression of type ${typeName(lv.type)} is not an object`, node);
    }
    if (node.kind === 'call' && this.sourceReturnIsRef(node)) {
      const v = this.lowerCall(node);
      if (isPtr(v.type)) return v;
    }
    const v = this.lowerExpr(node);
    if (isPtr(v.type)) return v;
    // A by-value aggregate result (`make(40).x`, `P(1).x`) lands in a
    // call-local clone, which dies as soon as another call reuses the
    // frame. Copy it into a temporary so field access stays addressable
    // for the rest of the statement.
    if (v.type.kind === 'struct') {
      const slot = b.emitAlloca(v.type, this.uniq('aggtmp'));
      b.emit('store', { value: v.id, ptr: slot });
      return { id: slot, type: ptr(v.type) };
    }
    throw this.err(
      `expression of type ${typeName(v.type)} is not addressable`, node);
  }

  /** @param {any} self @param {string} field @param {any} node */
  fieldLValue(self, field, node) {
    const b = this.cur.b;
    const cn = this.classOfType(self && self.type);
    if (!cn) throw this.err(
      `member '${field}' of non-object type ${typeName(self && self.type)}`, node);
    const rec = this.lookupClass(cn);
    const f = rec && rec.type.fields.find((x) => x.name === field);
    if (!f) {
      // `--permissive` degrades an unknown member to a throwaway word: reads
      // see zero and writes are discarded instead of touching a wrong offset.
      if (!this.strict) {
        const slot = b.emitAlloca(T.i64, this.uniq('unknown_field'));
        const zero = b.emit('const', { type: T.i64, value: 0 });
        b.emit('store', { value: zero, ptr: slot });
        return { ptr: slot, type: T.i64 };
      }
      throw this.err(`unknown member '${field}' of '${cn}'`, node);
    }
    const base = this.coerce(self, ptr(T.i8));
    const off = this.emitConst(T.i64, f.offset);
    const p8 = b.emit('gep', {
      base: base.id, index: off.id, elemType: T.i8,
    });
    const fp = this.coerce({ id: p8, type: ptr(T.i8) }, ptr(f.type));
    return { ptr: fp.id, type: f.type };
  }

  /** @param {any} self @param {string} field @param {any} node */
  loadField(self, field, node) {
    const lv = this.fieldLValue(self, field, node);
    if (lv.type.kind === 'array') {
      return this.coerce(
        { id: lv.ptr, type: ptr(lv.type) }, ptr(lv.type.elem));
    }
    const id = this.cur.b.emit('load', { type: lv.type, ptr: lv.ptr });
    return { id, type: lv.type };
  }

  /** Zero an aggregate slot using the runtime's `__memset(dst, 0, n)`. */
  emitZero(addr, type) {
    const b = this.cur.b;
    const size = Math.max(1, typeWidth(type));
    const dst = this.coerce(addr, VOID_PTR);
    const zero = this.emitConst(T.i64, 0);
    const n = this.emitConst(T.i64, size);
    b.emit('call', {
      callee: '__memset', args: [dst.id, zero.id, n.id], retType: VOID_PTR,
    });
  }

  /**
   * Apply constant in-class field initializers (`int x_ = 3;`) and
   * default-construct class-typed members. C++ constructs base and member
   * subobjects before the constructor body, so a member array of a class with
   * a user constructor gets that constructor run for every element.
   */
  emitFieldDefaults(self, type, node) {
    const rec = this.lookupClass(type.name);
    if (!rec) return;
    const layout = this.classLayouts.get(rec.key);
    if (!layout) return;
    const b = this.cur.b;
    for (const f of layout.fields) {
      if (f.init && f.node) {
        const flv = this.fieldLValue(self, f.name, node);
        if (f.type.kind === 'array' || f.type.kind === 'struct') {
          this.emitAggregateInit(
            { id: flv.ptr, type: ptr(f.type) }, f.type, f.init, node);
          continue;
        }
        const v = this.coerce(this.lowerExpr(f.init, f.type), f.type);
        b.emit('store', { value: v.id, ptr: flv.ptr });
        continue;
      }
      if (f.type.kind === 'array' && f.type.elem.kind === 'struct') {
        const flv = this.fieldLValue(self, f.name, node);
        const base = this.coerce(
          { id: flv.ptr, type: ptr(f.type) }, ptr(f.type.elem));
        for (let i = 0; i < f.type.count; i++) {
          const idx = this.emitConst(T.i64, i);
          const p = b.emit('gep', {
            base: base.id, index: idx.id, elemType: f.type.elem,
          });
          this.emitDefaultObject(
            { id: p, type: ptr(f.type.elem) }, f.type.elem, node);
        }
        continue;
      }
      if (f.type.kind === 'struct') {
        const flv = this.fieldLValue(self, f.name, node);
        this.emitDefaultObject(
          { id: flv.ptr, type: ptr(f.type) }, f.type, node);
      }
    }
  }

  /**
   * Default-initialise one class subobject in place: its own members first,
   * then its user constructor, then its vtable, matching C++ order.
   * @param {any} self pointer value to the subobject
   * @param {any} type class struct
   * @param {any} node
   */
  emitDefaultObject(self, type, node) {
    this.emitFieldDefaults(self, type, node);
    this.emitDefaultConstructor(type, self, node);
    this.emitVtableInstall(self, type);
  }

  /**
   * Construct a temporary of `type` from `argNode` through a converting
   * constructor and return its address, or null when no constructor accepts
   * the argument.
   * @param {any} argNode @param {any} type @param {any} node
   */
  lowerConvertingTemp(argNode, type, node) {
    if (!type || type.kind !== 'struct') return null;
    const ctor = this.resolveConstructor(type.name, [argNode], node, true);
    if (!ctor) return null;
    const slot = this.cur.b.emitAlloca(type, this.uniq('conv'));
    const self = { id: slot, type: ptr(type) };
    this.emitZero(self, type);
    this.emitFieldDefaults(self, type, node);
    this.emitConstruct(type, self, [argNode], node);
    this.emitVtableInstall(self, type);
    return self;
  }

  /**
   * Lower one call argument for a by-value parameter, materialising a
   * converting temporary when a class parameter receives a source value
   * (`std::string` from a string literal).
   * @param {any} argNode @param {any} paramType @param {any} node @returns {string}
   */
  lowerArgValue(argNode, paramType, node) {
    if (paramType && paramType.kind === 'struct') {
      const at = this.inferType(argNode);
      if (at && at.kind !== 'struct') {
        const temp = this.lowerConvertingTemp(argNode, paramType, node);
        if (temp) {
          const b = this.cur.b;
          return b.emit('load', { type: paramType, ptr: temp.id });
        }
      }
    }
    return this.coerce(this.lowerExpr(argNode, paramType), paramType).id;
  }

  /**
   * Store a (possibly nested) local aggregate initializer.
   * @param {any} addr pointer value to the aggregate
   * @param {any} type
   * @param {any} init AST arrayinit/str
   * @param {any} node
   */
  /**
   * Materialise a struct literal: allocate hidden storage, zero it, then
   * evaluate each field into its proper offset. Aggregate values in this MIR
   * are addresses, so the returned value carries the alloca's address.
   * @param {any} node
   */
  lowerStructInit(node) {
    let type = this.resolveType(node.type);
    // In the JS front end a bare class spelling resolves to a reference, just
    // as `new` does. An object literal materialises the referent and yields
    // that same reference, so names are identities rather than copies.
    if (this.isJs && isPtr(type)) type = pointee(type);
    if (!type || type.kind !== 'struct') {
      throw this.err(`struct literal for unknown type '${node.type}'`, node);
    }
    const b = this.cur.b;
    const slot = b.emitAlloca(type, this.uniq('literal'));
    const addr = { id: slot, type: ptr(type) };
    this.emitZero(addr, type);
    this.emitStructInitInto(addr, type, node, node);
    if (this.isJs) return addr;
    // Match the aggregate-value convention used by `load`: the SSA value is a
    // pointer to the storage, not the alloca's own pointer slot.
    const id = b.emit('load', { type, ptr: slot });
    return { id, type };
  }

  /**
   * Store the named fields of a struct literal into existing storage.
   * @param {any} addr @param {any} type @param {any} init @param {any} node
   */
  emitStructInitInto(addr, type, init, node) {
    const b = this.cur.b;
    const rec = this.lookupClass(type.name);
    const fields = (rec ? rec.type : type).fields || [];
    const seen = new Set();
    for (const f of init.fields || []) {
      if (seen.has(f.name)) {
        throw this.err(`field '${f.name}' is specified more than once`, node);
      }
      seen.add(f.name);
      const lv = this.fieldLValue(addr, f.name, node);
      if (f.value && f.value.kind === 'structinit') {
        this.emitStructInitInto({ id: lv.ptr, type: ptr(lv.type) }, lv.type, f.value, f.value);
      } else if (isAggregateType(lv.type)) {
        if (lv.type.kind === 'array') {
          this.emitAggregateInit({ id: lv.ptr, type: ptr(lv.type) }, lv.type, f.value, node);
        } else {
          const v = this.coerce(this.lowerExpr(f.value, lv.type), lv.type);
          b.emit('store', { value: v.id, ptr: lv.ptr });
        }
      } else {
        const v = this.coerce(this.lowerExpr(f.value, lv.type), lv.type);
        b.emit('store', { value: v.id, ptr: lv.ptr });
      }
    }
    // Rust requires every field in a struct literal unless `..base` is used.
    for (const f of fields) {
      if (!seen.has(f.name)) {
        throw this.err(`missing field '${f.name}' in struct literal`, node);
      }
    }
  }

  /**
   * Store one aggregate element or field. A brace literal initializes in place;
   * any other expression of the same aggregate type is copied by value.
   */
  emitAggregateElement(addr, type, item, node) {
    if (item && item.kind === 'arrayinit') {
      this.emitAggregateInit(addr, type, item, node);
      return;
    }
    const value = this.coerce(this.lowerExpr(item, type), type);
    this.cur.b.emit('store', { value: value.id, ptr: addr.id });
  }

  emitAggregateInit(addr, type, init, node) {
    const b = this.cur.b;
    if (!init) return;
    if (type.kind === 'array') {
      if (init.kind === 'str' && type.elem.kind === 'i8') {
        const base = this.coerce(addr, ptr(type.elem));
        const bytes = Buffer.from(String(init.value || ''), 'utf8');
        for (let i = 0; i < Math.min(type.count, bytes.length + 1); i++) {
          const idx = this.emitConst(T.i64, i);
          const p = b.emit('gep', {
            base: base.id, index: idx.id, elemType: type.elem,
          });
          const v = this.emitConst(type.elem, i < bytes.length ? bytes[i] : 0);
          b.emit('store', { value: v.id, ptr: p });
        }
        return;
      }
      if (init.kind !== 'arrayinit') {
        throw this.err('aggregate initializer expected for an array', node);
      }
      const slots = this.initSlots(arrayInitItems(init), node);
      for (const i of slots.keys()) {
        if (i >= type.count) {
          throw this.err(
            `too many initializers (${i + 1} > ${type.count})`, node);
        }
      }
      const base = this.coerce(addr, ptr(type.elem));
      for (const [i, item] of slots) {
        const idx = this.emitConst(T.i64, i);
        const p = b.emit('gep', {
          base: base.id, index: idx.id, elemType: type.elem,
        });
        if (type.elem.kind === 'array' || type.elem.kind === 'struct') {
          this.emitAggregateElement({ id: p, type: ptr(type.elem) },
            type.elem, item, node);
        } else {
          const v = this.coerce(this.lowerExpr(item, type.elem), type.elem);
          b.emit('store', { value: v.id, ptr: p });
        }
      }
      return;
    }
    if (type.kind === 'struct') {
      if (init.kind !== 'arrayinit') {
        throw this.err('aggregate initializer expected for a struct', node);
      }
      const items = arrayInitItems(init);
      const fields = initializableFields(type);
      const slots = this.initSlots(items, node,
        (name) => fields.findIndex((f) => f.name === name));
      for (const i of slots.keys()) {
        if (i >= fields.length) {
          throw this.err(
            `too many initializers (${i + 1} > ${fields.length})`, node);
        }
      }
      for (const [i, item] of slots) {
        const f = fields[i];
        if (f.name === '$vtable') continue;
        const flv = this.fieldLValue(addr, f.name, node);
        if (f.type.kind === 'array' || f.type.kind === 'struct') {
          this.emitAggregateElement({ id: flv.ptr, type: ptr(f.type) },
            f.type, item, node);
        } else {
          const v = this.coerce(this.lowerExpr(item, f.type), f.type);
          b.emit('store', { value: v.id, ptr: flv.ptr });
        }
      }
      return;
    }
    throw this.err(`cannot brace-initialize ${typeName(type)}`, node);
  }

  /**
   * Run `ClassName::ClassName` at an existing object address.
   * @param {any} type class struct
   * @param {any} self pointer value to the object
   * @param {any[]} argNodes
   * @param {any} node
   */
  emitConstruct(type, self, argNodes, node) {
    let ctor = this.resolveConstructor(type.name, argNodes, node);
    if (!ctor) {
      // Constructor templates are not part of the concrete candidate table;
      // materialise one from the call's inferred arguments.
      const entry = this.templateFunctions.get(`${type.name}.${type.name}`);
      if (entry) {
        ctor = this.specializeTemplateCall(entry, argNodes, node).def;
        ctor.rec = this.lookupClass(type.name);
      }
    }
    if (!ctor) {
      // Brace construction without a constructor initializes the aggregate
      // fields positionally (`Rect{1,2,3,4}` / `new Rect{...}`).
      const fields = initializableFields(type);
      if (node && node.brace && argNodes.length && fields.length) {
        const b = this.cur.b;
        argNodes.forEach((a, i) => {
          if (i >= fields.length) {
            throw this.err(
              `too many initializers for '${type.name}'`, node);
          }
          const f = fields[i];
          const flv = this.fieldLValue(self, f.name, node);
          const v = this.coerce(this.lowerExpr(a, f.type), f.type);
          b.emit('store', { value: v.id, ptr: flv.ptr });
        });
        return;
      }
      if (argNodes.length) {
        throw this.err(
          `'${type.name}' has no constructor taking ${argNodes.length} argument(s)`,
          node);
      }
      return;
    }
    // Fill omitted trailing arguments from constructor default arguments.
    const filled = this.fillDefaults(ctor.canonical, argNodes);
    const source = filled || argNodes;
    const sig = this.functions.get(ctor.canonical);
    const refFlags = sig && sig.refParams ? sig.refParams : null;
    const args = source.map((a, i) => {
      const pt = this.declaredType(ctor.node.params[i]) || T.i64;
      const isRef = refFlags
        ? !!refFlags[i + 1]
        : this.paramIsRef(ctor.node.params[i]);
      if (isRef) return this.lowerRefArg(a, pt);
      return this.lowerArgValue(a, pt, node);
    });
    const selfArg = this.coerce(self, ptr(ctor.rec.type));
    this.cur.b.emit('call', {
      callee: ctor.canonical, args: [selfArg.id, ...args], retType: T.void,
    });
  }

  /**
   * Store the class's vtable address into the hidden slot at offset 0. This is
   * what makes virtual dispatch on in-place (stack/global) objects work; `new`
   * used to be the only construction path that installed it.
   * @param {any} self @param {any} type
   */
  emitVtableInstall(self, type) {
    const rec = this.lookupClass(type && type.name);
    if (!rec) return;
    const layout = this.classLayouts.get(rec.key);
    if (!layout || !layout.hasVtable || !layout.vtable.global) return;
    const b = this.cur.b;
    const vtAddr = b.emit('addr', {
      global: layout.vtable.global.name, elemType: T.i8,
    });
    const slot = this.coerce(self, ptr(ptr(T.i8)));
    b.emit('store', { value: vtAddr, ptr: slot.id });
  }

  /** Call a zero-argument constructor if the class declares one. */
  emitDefaultConstructor(type, self, node) {
    const ctor = this.resolveConstructor(type.name, [], node, true);
    if (!ctor) return;
    // A constructor with all-default parameters still counts as the default
    // constructor; fill its trailing arguments at the call site.
    const ctorDefaults = ctor.node.params.map((p) => (p && p.default) || null);
    const defExprs = this.fillParamsDefaults(ctorDefaults, []) || [];
    const sig = this.functions.get(ctor.canonical);
    const refFlags = sig && sig.refParams ? sig.refParams : null;
    const args = defExprs.map((a, i) => {
      const pt = this.declaredType(ctor.node.params[i]) || T.i64;
      const isRef = refFlags
        ? !!refFlags[i + 1]
        : this.paramIsRef(ctor.node.params[i]);
      if (isRef) return this.lowerRefArg(a, pt);
      return this.lowerArgValue(a, pt, node);
    });
    const selfArg = this.coerce(self, ptr(ctor.rec.type));
    this.cur.b.emit('call', {
      callee: ctor.canonical, args: [selfArg.id, ...args], retType: T.void,
    });
  }

  /**
   * Lower a constructor's initializer list (`: Base(x), field(y)`) and the
   * implicit base construction that every derived constructor performs.
   * @param {any} def
   */
  lowerCtorInits(def) {
    const b = this.cur.b;
    const rec = this.lookupClass(def.owner);
    if (!rec) return;
    const self = this.thisPointer(def.node);
    const inits = def.node.ctorInits || [];
    const baseRec = rec.node.bases && rec.node.bases.length
      ? this.lookupClass(rec.node.bases[0].name) : null;
    let baseInit = null;
    if (baseRec) {
      baseInit = inits.find((i) => i.name === baseRec.name ||
        i.name.endsWith(`::${baseRec.name}`)) || null;
      this.emitConstruct(baseRec.type, self, baseInit ? (baseInit.args || []) : [],
        def.node);
    }
    // A derived constructor runs after its base and must publish the derived
    // vtable, matching C++ construction order.
    this.emitVtableInstall(self, rec.type);
    for (const init of inits) {
      if (init === baseInit) continue;
      if (baseRec && (init.name === baseRec.name ||
          init.name.endsWith(`::${baseRec.name}`))) continue;
      const flv = this.fieldLValue(self, init.name, def.node);
      const brace = init.init && init.init.kind === 'arrayinit'
        ? arrayInitItems(init.init) : null;
      const value = brace ? brace[0] : (init.args || [])[0];
      if (!value) {
        throw this.err(
          `constructor initializer for '${init.name}' needs a value`, def.node);
      }
      if (flv.type.kind === 'array' || flv.type.kind === 'struct') {
        this.emitAggregateInit(
          { id: flv.ptr, type: ptr(flv.type) }, flv.type, value, def.node);
      } else {
        const v = this.coerce(this.lowerExpr(value, flv.type), flv.type);
        b.emit('store', { value: v.id, ptr: flv.ptr });
      }
    }
  }

  /** @param {any} node @param {any} expected */
  /**
   * JS `instanceof` over owned representations is a compile-time identity
   * check. Typed arrays are pointers to their element type with a count word;
   * classes are pointers to their static record. The left operand is still
   * lowered so side effects and unresolved names keep their diagnostics.
   * @param {any} node
   */
  lowerInstanceOf(node) {
    this.lowerExpr(node.left);
    const right = node.right || node.candidate;
    const ctor = right && right.kind === 'var' ? right.name
      : right && right.name ? right.name : null;
    const t = this.inferType(node.left);
    const elemNames = {
      Uint8Array: 'u8', Uint8ClampedArray: 'u8', Int8Array: 'i8',
      Uint16Array: 'i16', Int16Array: 'i16',
      Uint32Array: 'i32', Int32Array: 'i32',
      Float32Array: 'f32', Float64Array: 'f64',
    };
    const elem = elemNames[ctor] ? mirType(elemNames[ctor]) : null;
    let yes = false;
    if (elem && isPtr(t)) yes = sameType(t.elem, elem);
    else if (ctor === 'String' && isStringType(t)) yes = true;
    else {
      const rec = this.lookupClass(ctor);
      if (rec && isPtr(t)) yes = sameType(t.elem, rec.type);
    }
    return this.emitConst(T.i1, yes ? 1 : 0);
  }

  lowerNew(node, expected = null) {
    const cn = String(node.type || '').replace(/^.*::/, '');
    const rec = this.lookupClass(cn);
    if (!rec) {
      throw this.err(`cannot construct unknown class '${node.type}'`, node);
    }
    if (node.size && node.brace) this.unsupported(node, 'object array allocation');
    return this.lowerNewObject(rec, node.args || [], node);
  }

  /** @param {any} rec @param {any[]} argNodes @param {any} node */
  lowerNewObject(rec, argNodes, node) {
    const b = this.cur.b;
    const type = rec.type;
    const size = Math.max(8, typeWidth(type));
    const sz = this.emitConst(T.i64, size);
    const raw = b.emit('call', { callee: '__malloc', args: [sz.id], retType: ptr(T.i8) });
    const base = this.coerce({ id: raw, type: ptr(T.i8) }, ptr(type));
    this.emitZero(base, type);
    this.emitVtableInstall(base, type);
    this.emitFieldDefaults(base, type, node);
    this.emitConstruct(type, base, argNodes, node);
    return { id: base.id, type: ptr(type) };
  }

  /** @param {string} className @param {string} name @param {number} argc */
  vtableSlot(className, canonical) {
    const rec = this.lookupClass(className);
    if (!rec) return -1;
    const info = this.vtables.get(rec.key);
    if (!info) return -1;
    return info.methods.findIndex((m) => m.impl === canonical);
  }

  /**
   * Emit a direct or vtable-dispatched instance call.
   * @param {any} found result of findMethod
   * @param {any} self object pointer value
   * @param {any[]} argNodes
   * @param {any} node
   */
  emitMethodCall(found, self, argNodes, node) {
    const b = this.cur.b;
    const method = found.node;
    this.checkUndefinedCall(found.canonical, node);
    // Fill omitted trailing arguments from C++ default arguments before any
    // per-index coercion; the type of argument i is parameter i's type.
    const filled = this.fillDefaults(found.canonical, argNodes);
    const source = filled || argNodes;
    const sig = this.functions.get(found.canonical);
    const selfOffset = this.isStaticFunction(method) ? 0 : 1;
    const refFlags = sig && sig.refParams ? sig.refParams : null;
    const args = source.map((a, i) => {
      const pt = this.declaredType(method.params[i]) || T.i64;
      const isRef = refFlags
        ? !!refFlags[i + selfOffset]
        : this.paramIsRef(method.params[i]);
      if (isRef) return this.lowerRefArg(a, pt);
      return this.lowerArgValue(a, pt, node);
    });
    // A method inherited from a secondary base needs its receiver adjusted to
    // the base subobject, not the derived object's address.
    const selfClass = this.classOfType(self.type) || found.rec.name;
    const baseOff = this.baseOffsetBetween(selfClass, found.rec.name);
    let selfArg;
    if (baseOff) {
      const p8 = this.coerce(self, ptr(T.i8));
      const off = this.emitConst(T.i64, baseOff);
      const addr = b.emit('gep', { base: p8.id, index: off.id, elemType: T.i8 });
      selfArg = this.coerce({ id: addr, type: ptr(T.i8) }, ptr(found.rec.type));
    } else {
      selfArg = this.coerce(self, ptr(found.rec.type));
    }
    const ret = sig ? sig.retType : (this.resolveType(method.retType) || T.void);
    const paramTypes = method.params.map(
      (p) => this.declaredType(p) || T.i64);

    const objectClass = this.classOfType(self.type) || found.rec.name;
    const isVirtual = !!(method.isVirtual || method.isOverride);
    const slot = isVirtual ? this.vtableSlot(objectClass, found.canonical) : -1;
    if (isVirtual && slot >= 0) {
      const p8 = this.coerce(self, ptr(T.i8));
      const vtableSlot = this.coerce(p8, ptr(ptr(T.i8)));
      const vtable = b.emit('load', { type: ptr(T.i8), ptr: vtableSlot.id });
      const slotIdx = this.emitConst(T.i64, slot);
      const entry = b.emit('gep', {
        base: this.coerce({ id: vtable, type: ptr(T.i8) }, ptr(ptr(T.i8))).id,
        index: slotIdx.id,
        elemType: ptr(T.i8),
      });
      const fnRaw = b.emit('load', { type: ptr(T.i8), ptr: entry });
      const fnType = func([ptr(found.rec.type), ...paramTypes], ret);
      const fn = this.coerce({ id: fnRaw, type: ptr(T.i8) }, ptr(fnType));
      const id = b.emit('call', {
        calleeValue: fn.id,
        calleeType: fnType,
        args: [selfArg.id, ...args],
        retType: ret,
      });
      return { id, type: ret };
    }
    const id = b.emit('call', {
      callee: found.canonical, args: [selfArg.id, ...args], retType: ret,
    });
    return { id, type: ret };
  }

  /**
   * Lower a direct call to a known signature, coercing arguments to the
   * declared parameter types.
   * @param {string} callee @param {any[]} argNodes @param {any} node
   * @param {any} expected @param {boolean} prependSelf
   */
  /**
   * True for expression shapes {@link lowerLValue} can address directly.
   * Anything else is an rvalue and must be materialised before it can be
   * passed as a reference.
   * @param {any} node
   */
  isLValueNode(node) {
    if (!node) return false;
    if (node.kind === 'var' || node.kind === 'member' || node.kind === 'index') {
      return true;
    }
    return node.kind === 'unary' && node.op === '*';
  }

  /**
   * Produce the address passed for a reference parameter (`T&`/`T&&`).
   * Lvalues use their own address; rvalues are copied into a temporary slot,
   * mirroring the AST back ends' reference binding.
   * @param {any} argNode @param {any} paramType `ptr<T>`
   */
  lowerRefArg(argNode, paramType) {
    if (!argNode) throw this.err('missing reference argument');
    if (!isPtr(paramType)) {
      throw this.err('reference parameter is not address-typed');
    }
    const b = this.cur.b;
    const inner = pointee(paramType);
    if (inner.kind === 'struct') {
      // A non-class argument (`"key"` for `const std::string&`) binds through
      // a converting constructor temporary, exactly like a by-value argument.
      const at = this.inferType(argNode);
      if (at && at.kind !== 'struct') {
        const temp = this.lowerConvertingTemp(argNode, inner, argNode);
        if (temp) return this.coerce(temp, paramType).id;
      }
      return this.coerce(this.objectAddress(argNode, argNode), paramType).id;
    }
    if (this.isLValueNode(argNode)) {
      const lv = this.lowerLValue(argNode);
      if (lv && lv.ptr) {
        return this.coerce({ id: lv.ptr, type: ptr(lv.type) }, paramType).id;
      }
    }
    const v = this.coerce(this.lowerExpr(argNode, inner), inner);
    const slot = b.emitAlloca(inner, this.uniq('refarg'));
    b.emit('store', { value: v.id, ptr: slot });
    return slot;
  }

  /**
   * Lower `std::sort(first, last[, cmp])` with an inline insertion sort. The
   * element moves are byte copies, so class instances stay at the inline
   * addresses the comparator and `operator<` expect. Mirrors the AST back
   * ends: scalar elements without a comparator use `<`, class elements use
   * their `operator<`, and a third argument is a lambda, free function or
   * function-pointer value.
   * @param {any} node
   */
  lowerSort(node) {
    const b = this.cur.b;
    const argNodes = node.args || [];
    if (argNodes.length < 2) {
      throw this.err('std::sort needs a first and last iterator', node);
    }
    const first = this.lowerExpr(argNodes[0]);
    const last = this.lowerExpr(argNodes[1]);
    if (!isPtr(first.type) || !isPtr(last.type)) {
      throw this.err('std::sort arguments must be pointers or iterators', node);
    }
    const elem = pointee(first.type);
    const elemPtr = ptr(elem);
    const className = this.classOfType(elem);
    const ce = argNodes.length >= 3 ? argNodes[2] : null;
    /** `<functional>` ordering predicates are stateless; `greater` reverses
     * the comparison instead of requiring a callable object. */
    let reversed = false;
    let predicate = false;
    if (ce && ce.kind === 'call' && (!ce.args || !ce.args.length)) {
      const base = (this.memberName(ce.callee) || '').replace(/<.*$/, '');
      const pred = base.replace(/^.*\./, '');
      if (pred === 'greater' || pred === 'less') {
        predicate = true;
        reversed = pred === 'greater';
      }
    }
    /** @type {any} */
    let cmp = null;
    if (!ce || predicate) {
      const cands = className ? this.methodCandidates(className, 'operator<') : [];
      if (cands.length) {
        const cand = cands.find(
          (c) => !(c.templateParams && c.templateParams.length)) || cands[0];
        cmp = {
          kind: 'direct', canonical: cand.canonical, self: true,
          sig: this.functions.get(cand.canonical),
        };
      } else {
        const free = this.resolveFree('operator<', [null, null], node, true);
        if (free) {
          cmp = {
            kind: 'direct', canonical: free.canonical,
            sig: this.functions.get(free.canonical),
          };
        } else if (className) {
          throw this.err(
            `std::sort over class elements requires 'operator<'`, node);
        } else {
          cmp = { kind: 'builtin' };
        }
      }
    } else if (ce.kind === 'lambda') {
      const clo = this.registerLambda(ce);
      if (clo.cloType) {
        throw this.err('std::sort with a capturing comparator is not supported', ce);
      }
      cmp = {
        kind: 'direct', canonical: clo.canonical,
        sig: this.functions.get(clo.canonical),
      };
    } else if (ce.kind === 'var' && !this.lookup(ce.name)) {
      const cand = this.resolveFree(ce.name, [null, null], node, true);
      if (cand) {
        cmp = {
          kind: 'direct', canonical: cand.canonical,
          sig: this.functions.get(cand.canonical),
        };
      }
    }
    if (!cmp) {
      cmp = { kind: 'indirect', value: this.lowerExpr(ce) };
    }
    if (reversed) cmp.reversed = true;

    const n = this.uniq('sort');
    const outerL = `${n}.outer`;
    const bodyL = `${n}.body`;
    const innerL = `${n}.inner`;
    const shiftL = `${n}.shift`;
    const moveL = `${n}.move`;
    const placeL = `${n}.place`;
    const doneL = `${n}.done`;
    const firstSlot = b.emitAlloca(elemPtr, `${n}.first`);
    const lastSlot = b.emitAlloca(elemPtr, `${n}.last`);
    const pSlot = b.emitAlloca(elemPtr, `${n}.p`);
    const qSlot = b.emitAlloca(elemPtr, `${n}.q`);
    const keySlot = b.emitAlloca(elem, `${n}.key`);
    const prevSlot = b.emitAlloca(elem, `${n}.prev`);
    b.emit('store', { value: first.id, ptr: firstSlot });
    b.emit('store', { value: last.id, ptr: lastSlot });
    const one = this.emitConst(T.i64, 1);
    const minusOne = this.emitConst(T.i64, -1);
    const pStart = b.emit('gep', {
      base: first.id, index: one.id, elemType: elem,
    });
    b.emit('store', { value: pStart, ptr: pSlot });
    b.term('br', { target: outerL });

    b.addBlock(outerL);
    b.useBlock(outerL);
    const pCur = b.emit('load', { type: elemPtr, ptr: pSlot });
    const lastCur = b.emit('load', { type: elemPtr, ptr: lastSlot });
    const pDone = b.emit('icmp', {
      pred: 'slt', type: elemPtr, left: pCur, right: lastCur,
    });
    b.term('condbr', { cond: pDone, then: bodyL, else: doneL });

    b.addBlock(bodyL);
    b.useBlock(bodyL);
    // `key = *p`; q starts at p.
    const pKeySrc = b.emit('load', { type: elemPtr, ptr: pSlot });
    const keyVal = b.emit('load', { type: elem, ptr: pKeySrc });
    b.emit('store', { value: keyVal, ptr: keySlot });
    b.emit('store', { value: pKeySrc, ptr: qSlot });
    b.term('br', { target: innerL });

    b.addBlock(innerL);
    b.useBlock(innerL);
    const qCur = b.emit('load', { type: elemPtr, ptr: qSlot });
    const firstCur = b.emit('load', { type: elemPtr, ptr: firstSlot });
    const qAtStart = b.emit('icmp', {
      pred: 'sle', type: elemPtr, left: qCur, right: firstCur,
    });
    b.term('condbr', { cond: qAtStart, then: placeL, else: shiftL });

    b.addBlock(shiftL);
    b.useBlock(shiftL);
    // `prev = *(q - 1)`; shift right while `cmp(key, prev)` holds.
    const qPrev = b.emit('load', { type: elemPtr, ptr: qSlot });
    const prevPtr = b.emit('gep', {
      base: qPrev, index: minusOne.id, elemType: elem,
    });
    const prevVal = b.emit('load', { type: elem, ptr: prevPtr });
    b.emit('store', { value: prevVal, ptr: prevSlot });
    const before = this.emitSortCompare(
      elem, keySlot, prevSlot, cmp, node);
    b.term('condbr', { cond: before, then: moveL, else: placeL });

    b.addBlock(moveL);
    b.useBlock(moveL);
    const qMove = b.emit('load', { type: elemPtr, ptr: qSlot });
    const prevMove = b.emit('load', { type: elem, ptr: prevSlot });
    b.emit('store', { value: prevMove, ptr: qMove });
    const qNext = b.emit('gep', {
      base: qMove, index: minusOne.id, elemType: elem,
    });
    b.emit('store', { value: qNext, ptr: qSlot });
    b.term('br', { target: innerL });

    b.addBlock(placeL);
    b.useBlock(placeL);
    const qPlace = b.emit('load', { type: elemPtr, ptr: qSlot });
    const keyPlace = b.emit('load', { type: elem, ptr: keySlot });
    b.emit('store', { value: keyPlace, ptr: qPlace });
    const pPlace = b.emit('load', { type: elemPtr, ptr: pSlot });
    const pNext = b.emit('gep', {
      base: pPlace, index: one.id, elemType: elem,
    });
    b.emit('store', { value: pNext, ptr: pSlot });
    b.term('br', { target: outerL });

    b.addBlock(doneL);
    b.useBlock(doneL);
    return { id: this.emitConst(T.i64, 0).id, type: T.i64 };
  }

  /**
   * Emit the comparator test for one insertion step: true when `key` must be
   * moved ahead of `prev`. `keySlot`/`prevSlot` hold complete element objects.
   * @param {any} elem @param {number} keySlot @param {number} prevSlot
   * @param {any} cmp @param {any} node @returns {string}
   */
  emitSortCompare(elem, keySlot, prevSlot, cmp, node) {
    const b = this.cur.b;
    const elemPtr = ptr(elem);
    if (cmp.kind === 'builtin') {
      const key = b.emit('load', { type: elem, ptr: keySlot });
      const prev = b.emit('load', { type: elem, ptr: prevSlot });
      const left = cmp.reversed ? prev : key;
      const right = cmp.reversed ? key : prev;
      if (isFloat(elem)) {
        return b.emit('fcmp', { pred: 'lt', type: elem, left, right });
      }
      return b.emit('icmp', { pred: 'slt', type: elem, left, right });
    }
    const loadArg = (i) => {
      const addr = i === 0 ? keySlot : prevSlot;
      if (cmp.kind === 'indirect') return addr;
      const sig = cmp.sig || {};
      const params = sig.params || [];
      const pt = params[i] || elem;
      const isRef = !!(sig.refParams && sig.refParams[i]);
      if (cmp.self && i === 0) {
        return this.coerce({ id: addr, type: elemPtr }, pt).id;
      }
      if (isRef) return this.coerce({ id: addr, type: elemPtr }, pt).id;
      const v = b.emit('load', { type: elem, ptr: addr });
      return this.coerce({ id: v, type: elem }, pt).id;
    };
    if (cmp.kind === 'direct') {
      const sig = cmp.sig || {};
      const ret = sig.retType || T.i64;
      const args = cmp.reversed
        ? [loadArg(1), loadArg(0)] : [loadArg(0), loadArg(1)];
      const id = b.emit('call', {
        callee: cmp.canonical, args, retType: ret,
      });
      return this.sortTruth({ id, type: ret });
    }
    // Call through a function-pointer value.
    const v = cmp.value;
    const fnType = isPtr(v.type) && v.type.elem && v.type.elem.kind === 'func'
      ? v.type.elem : func([elem, elem], T.i64);
    const order = cmp.reversed ? [1, 0] : [0, 1];
    const args = order.map((slot, i) => {
      const pt = fnType.params[i] || elem;
      const addr = slot === 0 ? keySlot : prevSlot;
      const isRef = isPtr(pt);
      if (isRef) return this.coerce({ id: addr, type: elemPtr }, pt).id;
      const val = b.emit('load', { type: elem, ptr: addr });
      return this.coerce({ id: val, type: elem }, pt).id;
    });
    const id = b.emit('call', {
      calleeValue: v.id, calleeType: fnType, args, retType: fnType.ret,
    });
    return this.sortTruth({ id, type: fnType.ret });
  }

  /** Materialise a comparator's 0/1 result as an `i1` condition. */
  sortTruth(v) {
    if (!v.type || v.type.kind === 'i1') return v.id;
    const zero = this.emitConst(
      isFloat(v.type) ? T.f64 : T.i64, 0);
    return this.cur.b.emit('icmp', {
      pred: 'ne', type: isFloat(v.type) ? T.f64 : T.i64,
      left: v.id, right: zero.id,
    });
  }

  emitDirectCall(callee, argNodes, node, expected = null, prependSelf = false) {
    const sig = this.functions.get(callee);
    if (!sig) throw this.err(`call to unknown function '${callee}'`, node);
    this.checkUndefinedCall(callee, node);
    // Fill omitted trailing arguments from C++ default arguments.
    const filled = this.fillDefaults(callee, argNodes || []);
    if (filled) argNodes = filled;
    const refFlags = sig.refParams || [];
    let args = [];
    if (prependSelf) args.push(prependSelf);
    const base = prependSelf ? 1 : 0;
    (argNodes || []).forEach((a, i) => {
      const pi = i + base;
      const pt = pi < sig.params.length ? sig.params[pi] : null;
      if (pt && refFlags[pi]) args.push(this.lowerRefArg(a, pt));
      else args.push(this.lowerArgValue(a, pt, node));
    });
    const id = this.cur.b.emit('call', {
      callee, args, retType: sig.retType, varargs: !!sig.varargs,
    });
    return { id, type: sig.retType };
  }

  /** @param {any} node */
  lowerNewArray(node) {
    const b = this.cur.b;
    if (node.type && /[\[\]]/.test(node.type)) {
      this.unsupported(node, 'nested array allocation');
    }
    // JS string arrays need the front end's descriptor type; numeric typed
    // arrays keep the shared MIR spelling. Both resolve through the same path.
    const elem = (this.isJs && this.resolveType(node.type)) || mirType(node.type) || T.i64;
    const initItems = node.init ? arrayInitItems(node.init) : null;
    let count;
    if (node.init) {
      count = this.emitConst(T.i64, initItems.length);
    } else if (node.size) {
      count = this.coerce(this.lowerExpr(node.size, T.i64), T.i64);
    } else {
      throw this.err('array allocation has no size', node);
    }
    const elemSize = typeWidth(elem) || 1;
    let dataBytes = count.id;
    if (elemSize !== 1) {
      const sz = this.emitConst(T.i64, elemSize);
      dataBytes = b.emit('binop', { binop: 'mul', type: T.i64, left: count.id, right: sz.id });
    }
    // Java arrays carry their element count in a word immediately before the
    // data pointer, so an enhanced for-loop can recover the length without a
    // static size. C/C++ arrays keep their plain layout (they have a fixed
    // count or use pointer arithmetic).
    let totalBytes = dataBytes;
    if (this.isJava || node.jsArray) {
      const headerBytes = this.emitConst(T.i64, 8);
      totalBytes = b.emit('binop', {
        binop: 'add', type: T.i64, left: dataBytes, right: headerBytes.id,
      });
    }
    const raw = b.emit('call', { callee: '__malloc', args: [totalBytes], retType: ptr(T.i8) });
    let base = this.coerce({ id: raw, type: ptr(T.i8) }, ptr(elem));
    if (this.isJava || node.jsArray) {
      const header = this.coerce({ id: raw, type: ptr(T.i8) }, ptr(T.i64));
      b.emit('store', { value: count.id, ptr: header.id });
      const one = this.emitConst(T.i64, 1);
      const data = b.emit('gep', {
        base: header.id, index: one.id, elemType: T.i64,
      });
      base = this.coerce({ id: data, type: ptr(T.i64) }, ptr(elem));
    }
    if (node.init) {
      initItems.forEach((item, i) => {
        const idx = this.emitConst(T.i64, i);
        const slot = b.emit('gep', { base: base.id, index: idx.id, elemType: elem });
        const v = this.coerce(this.lowerExpr(item, elem), elem);
        b.emit('store', { value: v.id, ptr: slot });
      });
    }
    return { id: base.id, type: ptr(elem) };
  }

  /**
   * Call through a function pointer value. When the value has a concrete
   * `ptr<fn(...)>` type the call uses that signature (including its return
   * type and reference-parameter flags); C typedefs stay opaque and assemble
   * a signature from the argument/value types.
   * @param {any} fnVal @param {any[]} argNodes @param {any} node @param {any} expected
   * @param {boolean[]|null} [refParams]
   */
  emitIndirectCall(fnVal, argNodes, node, expected = null, refParams = null) {
    const b = this.cur.b;
    let fnType = null;
    if (isPtr(fnVal.type) && fnVal.type.elem && fnVal.type.elem.kind === 'func') {
      fnType = fnVal.type.elem;
    }
    const ret = fnType ? fnType.ret
      : (expected && !isVoid(expected) ? expected : T.i64);
    let args;
    if (fnType) {
      args = (argNodes || []).map((a, i) => {
        const pt = i < fnType.params.length ? fnType.params[i] : null;
        if (pt && refParams && refParams[i]) return this.lowerRefArg(a, pt);
        const v = this.lowerExpr(a, pt);
        return (pt ? this.coerce(v, pt) : v).id;
      });
    } else {
      const vals = (argNodes || []).map((a) => this.lowerExpr(a));
      fnType = func(vals.map((v) => v.type), ret);
      args = vals.map((v) => v.id);
    }
    const fn = this.coerce(fnVal, ptr(fnType));
    const id = b.emit('call', {
      calleeValue: fn.id,
      calleeType: fnType,
      args,
      retType: ret,
    });
    return { id, type: ret };
  }

  /** @param {any} node @param {any} expected */
  lowerCall(node, expected = null) {
    let name = this.memberName(node.callee);
    // `std::printf`, `std::to_string`, ... parse as a member call over the
    // flattened namespace. Namespace bodies lose their qualifier, so resolve
    // against the last segment.
    if (this.isCpp && node.callee.kind === 'member' &&
        this.isNamespaceQualifier(node.callee.object)) {
      name = node.callee.name;
    }

    // Immediately-invoked lambda: `[](int a){ return a + 1; }(2)`. This must
    // precede the generic pointer-callee path because a capturing lambda's
    // value is its closure block, not a bare function pointer.
    if (node.callee.kind === 'lambda') {
      const clo = this.registerLambda(node.callee);
      const env = clo.cloType
        ? this.lowerLambda(node.callee, null)
        : null;
      return this.lowerLambdaCall(clo, env, node.args || [], node, expected);
    }

    // `std::sort` / `std::stable_sort` are <algorithm> templates with no
    // declared body in the built-in headers; lower them directly, like the
    // AST back ends. The shared insertion sort is stable, so `stable_sort`
    // needs no separate implementation.
    if (this.isCpp && node.callee.kind === 'member' &&
        (node.callee.name === 'sort' || node.callee.name === 'stable_sort') &&
        this.isNamespaceQualifier(node.callee.object)) {
      return this.lowerSort(node);
    }

    if (!name) {
      // `(fnptr_type) expr(...)`, `(*fp)(...)`, `table[i](...)`: the callee is
      // an arbitrary pointer-valued expression.
      return this.emitIndirectCall(
        this.lowerExpr(node.callee), node.args || [], node, expected);
    }

    // A lambda value named by a variable (`auto f = [&](int x){...};
    // f(3);`): the closure pointer is stored in the named slot and calling
    // it loads the function word from the env block.
    if (node.callee.kind === 'var') {
      const local = this.lookup(name);
      const vt = local ? local.type
        : (this.findGlobal(name) ? this.findGlobal(name).type : null);
      const cloName = vt && isPtr(vt) && vt.elem && vt.elem.kind === 'struct'
        ? vt.elem.name : null;
      const clo = cloName ? this.cloTypes.get(cloName) : null;
      if (clo) {
        const b = this.cur.b;
        const env = local
          ? { id: b.emit('load', { type: local.type, ptr: local.slot }),
              type: local.type }
          : this.loadGlobal(this.findGlobal(name));
        return this.lowerLambdaCall(clo, env, node.args || [], node, expected);
      }
    }

    // A function pointer variable called directly (`fp(args)`). Only take this
    // path when no real function of that name is visible.
    if (node.callee.kind === 'var' && !this.signaturesLookup(name)) {
      const local = this.lookup(name);
      const g = local ? null : this.findGlobal(name);
      const vt = local ? local.type : (g ? g.type : null);
      if (vt && isPtr(vt)) {
        return this.emitIndirectCall(
          this.lowerExpr(node.callee), node.args || [], node, expected,
          local && local.refParams);
      }
    }

    if (node.isNew) {
      const rec = this.lookupClass(name);
      if (!rec) throw this.err(`cannot construct unknown class '${name}'`, node);
      return this.lowerNewObject(rec, node.args || [], node);
    }

    // Functional construction (`P p = P();`, `return P(1, 2);`): a bare class
    // name as the callee constructs an object, unless a local, global or
    // function of the same name is in scope.
    if (node.callee.kind === 'var' && !node.args.some((a) => a && a.kind === 'spread')) {
      const shadow = this.lookup(name) || this.findGlobal(name);
      if (!shadow) {
        const rec = this.lookupClass(name);
        if (rec) return this.lowerNewObject(rec, node.args || [], node);
      }
    }

    // Class-qualified static call (`Box::make(1)` / `Box.make(1)`).
    if (node.callee.kind === 'member') {
      const qual = this.classQualifier(node.callee.object);
      if (qual) {
        const canon = `${qual.name}.${node.callee.name}`;
        const group = this.overloadGroups.get(canon);
        if (group) {
          // A qualified call may name a static function (`Box::make(1)`) or,
          // in Rust and the flattened C++ model, an instance method with an
          // explicit receiver (`Point::sum(&p)`). Static candidates see every
          // argument; instance candidates see the receiver as `this`.
          const callArgs = node.args || [];
          const staticCands = group.filter((c) => c.isStatic);
          const instanceCands = group.filter((c) => !c.isStatic);
          let cand = staticCands.length
            ? this.selectCandidate(
              staticCands, callArgs, node, `'${canon}'`, true) : null;
          if (!cand && instanceCands.length) {
            cand = this.selectCandidate(
              instanceCands, callArgs.slice(1), node, `'${canon}'`, true);
          }
          if (!cand) {
            const pool = staticCands.length ? staticCands : instanceCands;
            const poolArgs = staticCands.length ? callArgs : callArgs.slice(1);
            cand = this.selectCandidate(pool, poolArgs, node, `'${canon}'`);
          }
          return this.emitDirectCall(cand.canonical, callArgs, node, expected);
        }
        if (this.functions.has(canon)) {
          return this.emitDirectCall(canon, node.args || [], node, expected);
        }
        const tpl = this.templateFunctions.get(canon);
        if (tpl) {
          const spec = this.specializeTemplateCall(tpl, node.args || [], node);
          return this.emitDirectCall(spec.canonical, node.args || [], node, expected);
        }
      }
      // Instance call with a statically known object type: direct or virtual.
      const cn = this.classOfExpr(node.callee.object);
      if (cn) {
        let found = this.resolveMethod(cn, node.callee.name, node.args || [], node);
        if (!found) {
          const tpl = this.findMethodTemplate(cn, node.callee.name);
          if (tpl) found = this.specializeTemplateCall(tpl, node.args || [], node).def;
        }
        if (found && !this.isStaticFunction(found.node)) {
          const self = this.objectAddress(node.callee.object, node);
          return this.emitMethodCall(found, self, node.args || [], node);
        }
        if (found && this.isStaticFunction(found.node)) {
          // `m.add(0, 1)` where `add` is static: there is no receiver.
          return this.emitDirectCall(
            found.canonical, node.args || [], node, expected);
        }
        // Callback field: `settings->on_message_complete(...)`.
        const layout = this.classLayout(cn);
        const field = layout && layout.fields.find(
          (x) => x.name === node.callee.name);
        if (field && this.fieldIsFunctionPointer(field)) {
          const self = this.objectAddress(node.callee.object, node);
          return this.emitFieldCall(self, field, node.args || [], node, expected);
        }
      }
    }

    // Unqualified instance/static method call inside a member function:
    // the receiver is the implicit `this`.
    if (node.callee.kind === 'var' && this.cur.owner) {
      const rec = this.lookupClass(this.cur.owner);
      let m = rec
        ? this.resolveMethod(rec.name, name, node.args || [], node) : null;
      if (!m) {
        const tpl = this.findMethodTemplate(rec ? rec.name : this.cur.owner, name);
        if (tpl) m = this.specializeTemplateCall(tpl, node.args || [], node).def;
      }
      if (m && !this.isStaticFunction(m.node)) {
        return this.emitMethodCall(m, this.thisPointer(node), node.args || [], node);
      }
      if (m && this.isStaticFunction(m.node)) {
        return this.emitDirectCall(
          m.canonical, node.args || [], node, expected);
      }
    }

    // `<assert.h>` is a standard header and is not resolved, so the macro
    // reaches lowering as an ordinary call. Evaluate the condition and abort
    // on failure, matching the release-mode semantics of a failed assertion.
    if (name === 'assert' || name === '__assert') {
      if (!node.args || !node.args.length) return { id: null, type: T.void };
      const b = this.cur.b;
      const cond = this.lowerTruth(node.args[0]);
      const n = this.uniq('assert');
      const failL = `${n}.fail`;
      const joinL = `${n}.end`;
      b.term('condbr', { cond, then: joinL, else: failL });
      b.addBlock(failL);
      b.useBlock(failL);
      b.emit('call', { callee: '__abort', args: [], retType: T.void });
      b.term('br', { target: joinL });
      b.addBlock(joinL);
      b.useBlock(joinL);
      return { id: null, type: T.void };
    }

    if (name === 'println' || name === 'print' ||
        name === 'System.out.println' || name === 'System.out.print') {
      const nl = name.endsWith('println');
      if (!node.args || node.args.length === 0) {
        this.cur.b.emit('call', {
          callee: nl ? '__println' : '__print_str',
          args: nl ? [] : [this.emitConst(STRING, 0).id],
          retType: T.void,
        });
        return { id: null, type: T.void };
      }
      const v = this.lowerExpr(node.args[0]);
      const srcType = String(this.sourceTypeOf(node.args[0]) || '').trim();
      let callee;
      if (isStringType(v.type)) callee = nl ? '__println_str' : '__print_str';
      else if (isFloat(v.type)) {
        const f = this.coerce(v, T.f64);
        this.cur.b.emit('call', {
          callee: nl ? '__println_float' : '__print_float', args: [f.id], retType: T.void,
        });
        return { id: null, type: T.void };
      } else if (/^(?:const\s+|volatile\s+|register\s+)*char$/.test(srcType)) {
        // A plain `char` is a character, not a number. `unsigned char` and
        // `signed char` keep their numeric meaning.
        const i = this.coerce(v, T.i64);
        this.cur.b.emit('call', {
          callee: nl ? '__println_char' : '__print_char', args: [i.id], retType: T.void,
        });
        return { id: null, type: T.void };
      } else {
        const i = this.coerce(v, T.i64);
        const unsigned = isInt(v.type) && v.type.signed === false && v.type.bits > 1;
        this.cur.b.emit('call', {
          callee: unsigned ? (nl ? '__println_uint' : '__print_uint')
            : (nl ? '__println_int' : '__print_int'),
          args: [i.id], retType: T.void,
        });
        return { id: null, type: T.void };
      }
      this.cur.b.emit('call', { callee, args: [v.id], retType: T.void });
      return { id: null, type: T.void };
    }

    if (name === 'printf' || name === 'System.out.printf') {
      const args = (node.args || []).map((a) => this.lowerExpr(a));
      if (!args.length) throw this.err('printf needs a format', node);
      const fmt = this.coerce(args[0], STRING);
      const rest = args.slice(1).map((a) => {
        if (isFloat(a.type)) return this.coerce(a, T.f64).id;
        if (isPtr(a.type)) return a.id;
        return this.coerce(a, T.i64).id;
      });
      const id = this.cur.b.emit('call', {
        callee: '__printf', args: [fmt.id, ...rest], retType: T.i64, varargs: true,
      });
      return { id, type: T.i64 };
    }

    if (name === 'fprintf' || name === 'vfprintf') {
      // The freestanding runtime has one output surface; the stream argument
      // (stdout/stderr) is accepted and dropped.
      const args = (node.args || []).slice(1).map((a) => this.lowerExpr(a));
      if (!args.length) throw this.err('fprintf needs a format', node);
      const fmt = this.coerce(args[0], STRING);
      const rest = args.slice(1).map((a) => {
        if (isFloat(a.type)) return this.coerce(a, T.f64).id;
        if (isPtr(a.type)) return a.id;
        return this.coerce(a, T.i64).id;
      });
      const id = this.cur.b.emit('call', {
        callee: '__printf', args: [fmt.id, ...rest], retType: T.i64, varargs: true,
      });
      return { id, type: T.i64 };
    }

    if (name === 'puts' || name === 'putchar') {
      const v = this.lowerExpr(node.args[0]);
      const arg = name === 'puts' ? this.coerce(v, STRING) : this.coerce(v, T.i64);
      const ret = name === 'puts' ? T.i64 : T.i64;
      const id = this.cur.b.emit('call', { callee: `__${name}`, args: [arg.id], retType: ret });
      return { id, type: ret };
    }

    const alias = LIBC_ALIASES[name];
    if (alias) {
      return this.emitDirectCall(alias, node.args || [], node, expected);
    }

    /** Source expressions aligned with `args` for reference marshalling. */
    let argNodes = node.args || [];
    /** @type {string} */
    let callee = name;
    /** @type {any} */
    let sig = null;

    // A free function or flattened method name resolves to one overload
    // candidate; the candidate's canonical name is what the back end links.
    const direct = this.resolveFree(name, argNodes, node);
    if (direct) {
      callee = direct.canonical;
      sig = this.functions.get(callee);
    }

    // A static method declared on another class is callable unqualified in the
    // flattened model (`B.main` calling `A.base()` as `base()`).
    if (!sig && node.callee.kind === 'var') {
      const list = this.methodNameCandidates.get(name);
      const statics = list ? list.filter((c) => c.isStatic) : [];
      if (statics.length) {
        const cand = this.selectCandidate(statics, argNodes, node, `'${name}'`);
        callee = cand.canonical;
        sig = this.functions.get(callee);
      }
    }

    // obj.method(...) with an unknown receiver type: fall back to the old
    // flattened model, where the receiver becomes the first argument.
    if (!sig && node.callee.kind === 'member') {
      const bare = node.callee.name;
      const objArgs = [node.callee.object, ...argNodes];
      const found = this.resolveMethodByName(bare, objArgs, node);
      if (found) {
        callee = found.canonical;
        sig = this.functions.get(callee);
        argNodes = objArgs;
      }
    }

    if (!sig) {
      // An extern declared by `addDeclare` (or a non-strict fallback) keeps
      // the historical single-signature path.
      sig = this.signaturesLookup(name);
      if (sig) callee = sig.name || name;
    }

    if (!sig) {
      const tpl = this.templateFunctions.get(name);
      if (tpl && !tpl.owner) {
        const spec = this.specializeTemplateCall(tpl, argNodes, node);
        callee = spec.canonical;
        sig = this.functions.get(callee);
      }
    }

    if (!sig) {
      if (this.strict) throw this.err(`call to unknown function '${name}'`, node);
      const args = argNodes.map((a) => this.lowerExpr(a));
      const params = args.map((a) => a.type);
      const ret = expected || T.i64;
      this.addDeclare(name, params, ret);
      sig = this.signaturesLookup(name);
      callee = name;
      const coerced = args.map((a, i) => {
        if (i >= sig.params.length) return a.id;
        return this.coerce(a, sig.params[i]).id;
      });
      this.emitStub(name, 'unknown function in permissive mode');
      const id = this.cur.b.emit('call', {
        callee, args: coerced, retType: sig.retType, varargs: !!sig.varargs,
      });
      return { id, type: sig.retType };
    }

    if (!sig.varargs && argNodes.length !== sig.params.length) {
      // Fill omitted trailing arguments from C++ default arguments; the
      // defaults were recorded under the same key the signature was found
      // under, so an exact-arity miss never rewrites the argument list.
      const filled = this.fillDefaults(callee, argNodes);
      if (filled) argNodes = filled;
    }
    if (!sig.varargs && argNodes.length !== sig.params.length) {
      throw this.err(
        `'${name}' expects ${sig.params.length} argument(s), got ${argNodes.length}`,
        node);
    }
    const refFlags = sig.refParams || [];
    const coerced = argNodes.map((a, i) => {
      const pt = i < sig.params.length ? sig.params[i] : null;
      try {
        if (pt && refFlags[i]) return this.lowerRefArg(a, pt);
        const v = this.lowerExpr(a, pt);
        return pt ? this.coerce(v, pt).id : v.id;
      } catch (e) {
        throw this.err(`argument ${i} of '${name}': ${e.message}`, a || node);
      }
    });
    const id = this.cur.b.emit('call', {
      callee, args: coerced, retType: sig.retType, varargs: !!sig.varargs,
    });
    return { id, type: sig.retType };
  }

  /** @param {string} name */
  signaturesLookup(name) {
    const exact = this.functions.get(name);
    if (exact) return exact;
    const last = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : null;
    return last ? this.functions.get(last) : null;
  }

  // -------------------------------------------------------------- type helpers

  /** Static type inference without emitting code, for `auto`, sizeof, etc. */
  inferType(node) {
    if (!node) return null;
    switch (node.kind) {
      case 'num': return node.float ? T.f64 : T.i64;
      case 'str': return this.isJs ? JS_STRING : STRING;
      case 'lambda': {
        // `auto f = [...](){...}`: capturing lambdas store their closure
        // pointer; captureless ones store the function address.
        const clo = this.registerLambda(node);
        return clo.cloType ? ptr(clo.cloType) : ptr(clo.fnType);
      }
      case 'var': {
        if (node.name === 'this' && this.cur.owner) {
          const rec = this.lookupClass(this.cur.owner);
          return rec ? ptr(rec.type) : null;
        }
        const local = this.lookup(node.name);
        if (local) return local.type;
        const g = this.findGlobal(node.name);
        if (g) return g.type;
        if (this.cur.owner) {
          const sf = this.findStaticField(this.cur.owner, node.name);
          if (sf) return sf.type;
          const f = this.fieldInfo(this.cur.owner, node.name);
          if (f) return f.type;
        }
        if (this.enumValues.has(node.name)) {
          const en = this.enumMembers.get(node.name);
          return en ? this.enumTypes.get(en) : T.i64;
        }
        return null;
      }
      case 'cast': return this.resolveType(node.type);
      case 'unary': {
        if (node.op === '&') return ptr(this.inferType(node.operand) || T.void);
        if (node.op === '*') {
          const t = this.inferType(node.operand);
          return t && isPtr(t) ? pointee(t) : null;
        }
        if (node.op === '!') return T.i1;
        return this.inferType(node.operand);
      }
      case 'binary': {
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||', 'in'].includes(node.op)) return T.i1;
        const l = this.inferType(node.left);
        const r = this.inferType(node.right);
        if (node.op === '+' && (isStringType(l) || isStringType(r))) {
          return this.isJs ? JS_STRING : STRING;
        }
        if (l && r) return commonType(l, r);
        return l || r;
      }
      case 'cond': return this.inferType(node.then) || this.inferType(node.else);
      case 'if': return this.inferType(node.then);
      case 'call': {
        const name = this.memberName(node.callee);
        if (node.isNew && name) {
          const rec = this.lookupClass(name);
          if (rec) return ptr(rec.type);
        }
        const argNodes = node.args || [];
        if (node.callee.kind === 'member') {
          const cn = this.classOfExpr(node.callee.object);
          if (cn) {
            const m = this.resolveMethod(cn, node.callee.name, argNodes, node, true);
            if (m) return m.ret;
          }
          const qual = this.classQualifier(node.callee.object);
          if (qual) {
            const canon = `${qual.name}.${node.callee.name}`;
            const group = this.overloadGroups.get(canon);
            if (group) {
              const cand = this.selectCandidate(
                group, argNodes, node, `'${canon}'`, true);
              if (cand) return cand.ret;
            }
            const sig = this.functions.get(canon);
            if (sig) return sig.retType;
          }
        }
        if (node.callee.kind === 'var' && this.cur.owner) {
          const rec = this.lookupClass(this.cur.owner);
          const m = rec
            ? this.resolveMethod(rec.name, name, argNodes, node, true) : null;
          if (m) return m.ret;
        }
        const free = name ? this.resolveFree(name, argNodes, node, true) : null;
        if (free) return free.ret;
        const sig = name && this.signaturesLookup(name);
        if (sig) return sig.retType;
        return node.isNew ? ptr(T.void) : null;
      }
      case 'index': {
        const t = this.inferType(node.object);
        if (!t) return null;
        if (isJsString(t)) return T.i8;
        if (t.kind === 'array') return t.elem;
        return isPtr(t) ? pointee(t) : null;
      }
      case 'new': {
        const rec = this.lookupClass(String(node.type || '').replace(/^.*::/, ''));
        return rec ? ptr(rec.type) : ptr(T.void);
      }
      case 'newarray': return ptr(this.resolveType(node.type) || T.i64);
      case 'sizeof': return T.i64;
      case 'offsetof': return T.i64;
      case 'sizeofPack': return T.i64;
      case 'seq': return node.exprs && node.exprs.length
        ? this.inferType(node.exprs[node.exprs.length - 1]) : T.void;
      case 'sequence': return node.items && node.items.length
        ? this.inferType(node.items[node.items.length - 1]) : T.void;
      case 'preinc': case 'postinc': case 'assign': return this.inferType(node.target);
      case 'arrayinit': return null;
      case 'structinit': return this.resolveType(node.type);
      case 'match': {
        for (const arm of node.arms || []) {
          if (!arm.value) continue;
          const t = this.inferType(arm.value);
          if (t && !isVoid(t)) return t;
        }
        return null;
      }
      case 'member': {
        const enKey = String(this.memberName(node) || '').replace(/\./g, '::');
        const en = enKey && this.enumMembers.get(enKey);
        if (en) return this.enumTypes.get(en);
        const g = this.findGlobal(this.memberName(node));
        if (g) return g.type;
        if (this.isNamespaceQualifier(node.object)) {
          const ng = this.findGlobal(node.name);
          if (ng) return ng.type;
        }
        const qual = this.classQualifier(node.object);
        if (qual) {
          const sg = this.findGlobal(`${qual.name}.${node.name}`) ||
            this.findStaticField(qual.name, node.name);
          if (sg) return sg.type;
        }
        const cn = this.classOfExpr(node.object);
        if (cn) {
          const sf = this.findStaticField(cn, node.name);
          if (sf) return sf.type;
          const f = this.fieldInfo(cn, node.name);
          if (f) return f.type;
        }
        return null;
      }
      default: return null;
    }
  }
}

/** @param {any} t */
function isAggregateType(t) {
  return !!t && (t.kind === 'array' || t.kind === 'struct');
}

/** @param {any} a @param {any} b */
function commonType(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (sameType(a, b)) return a;
  if (isFloat(a) || isFloat(b)) {
    return (a.kind === 'f64' || b.kind === 'f64') ? T.f64 : T.f32;
  }
  if (isPtr(a)) return a;
  if (isPtr(b)) return b;
  if (isInt(a) && isInt(b)) {
    const aw = typeWidth(a);
    const bw = typeWidth(b);
    if (aw !== bw) return aw > bw ? a : b;
    if (a.signed === false && b.signed === true) return a;
    if (b.signed === false && a.signed === true) return b;
    return a;
  }
  return a;
}

/** @param {any} from @param {any} to */
function castOp(from, to) {
  if (sameType(from, to)) return 'bitcast';
  if (isInt(from) && isInt(to)) {
    const fw = typeWidth(from);
    const tw = typeWidth(to);
    if (tw < fw) return 'trunc';
    if (tw > fw) return from.signed ? 'sext' : 'zext';
    return 'bitcast';
  }
  if (isInt(from) && isFloat(to)) return from.signed ? 'sitofp' : 'uitofp';
  if (isFloat(from) && isInt(to)) return 'fptosi';
  if (from.kind === 'f32' && to.kind === 'f64') return 'fpext';
  if (from.kind === 'f64' && to.kind === 'f32') return 'fptrunc';
  if (isPtr(from) && isInt(to)) return 'ptrtoint';
  if (isInt(from) && isPtr(to)) return 'inttoptr';
  if (isPtr(from) && isPtr(to)) return 'bitcast';
  if (isFloat(from) && isFloat(to)) return 'bitcast';
  return 'bitcast';
}

/** @param {any} node */
function constValue(node) {
  if (!node) return null;
  if (node.kind === 'num') return node.value;
  if (node.kind === 'str') return { string: node.value };
  if (node.kind === 'unary' && node.op === '-') {
    const v = constValue(node.operand);
    if (typeof v === 'number') return -v;
  }
  if (node.kind === 'cast') return constValue(node.operand);
  return null;
}

/** Collect top-level fields and static class fields. */
function collectFieldNodes(program) {
  /** @type {{node: any, owner: string|null}[]} */
  const out = [];
  // An out-of-class definition (`long long C::count = 2;`) carries its owner
  // on the node itself and supplies the storage and initializer.
  for (const f of program.fields || []) out.push({ node: f, owner: f.owner || null });
  const walk = (classes) => {
    for (const c of classes || []) {
      for (const m of c.members || []) {
        if (m && m.kind === 'field' &&
            (m.isStatic || (m.mods || []).includes('static'))) {
          out.push({ node: m, owner: c.name });
        } else if (m && m.kind === 'ClassDecl') {
          walk([m]);
        }
      }
    }
  };
  walk(program.classes);
  return out;
}

/**
 * Flatten Java-style switch clauses and C++ `{tests, body}` clauses into
 * `{tests, body, isDefault}` records. Kotlin `when` currently loses its
 * conditions in the parser, so it is rejected by the caller.
 * @param {any[]} clauses
 */
function collectSwitchCases(clauses) {
  /** @type {{tests: any[], body: any[], isDefault: boolean}[]} */
  const cases = [];
  let current = null;
  for (const c of clauses) {
    if (!c) continue;
    if (c.tests !== undefined && c.body !== undefined) {
      const body = c.body && c.body.kind === 'block' ? (c.body.body || []) : (c.body || []);
      cases.push({
        tests: (c.tests || []).filter(Boolean),
        body,
        isDefault: (c.tests || []).filter(Boolean).length === 0,
      });
      current = null;
      continue;
    }
    if (c.kind === 'case') {
      current = {
        tests: (c.tests || []).filter(Boolean),
        body: [],
        isDefault: (c.tests || []).filter(Boolean).length === 0,
        arm: !!c.arm,
      };
      cases.push(current);
      continue;
    }
    if (current) current.body.push(c);
  }
  return cases;
}

/**
 * Lower a parsed program to a MIR module.
 * @param {any} program
 * @param {{name?: string, strict?: boolean, target?: any}} [opts]
 */
export function lowerProgram(program, opts = {}) {
  // IR front ends (LLVM IR, PTX, SPIR-V) already produce a MIR module. Keeping
  // the pass-through here means every MIR back end accepts them without
  // knowing which textual/binary format they came from.
  if (program && program.kind === 'MIRModule') return program;
  if (program && program.mirModule) return program.mirModule;
  return new Lowerer(program, opts).lower();
}

export { Lowerer };
