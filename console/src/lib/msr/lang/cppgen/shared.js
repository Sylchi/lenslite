/**
 * Shared C++ frontend helpers and structurally identical lowering, shared by
 * every backend code generator (leaf module - imports only lib/debug.js).
 *
 * The bulk is instruction-free: AST helpers, overload/template handling, data
 * pooling, function metadata and C++ type spelling live here so the
 * architecture backends cannot drift apart on frontend semantics. The class
 * shell that owns the per-backend lowering is lib/lang/cppcodegen.js, which
 * re-exports everything exported here.
 */

import { debug, flag } from '../../debug.js';

/**
 * Shared C++ frontend helpers and structurally identical lowering used by
 * every backend code generator.
 *
 * The bulk is instruction-free: AST helpers, overload/template handling, data
 * pooling, function metadata and C++ type spelling live here so the
 * architecture backends cannot drift apart on frontend semantics. A small set
 * of lowering methods also lives here when the instruction *sequence* is the
 * same on both targets; they emit through the backend's `this.enc` facade, so
 * architecture-specific instruction selection still stays in each `Gen`.
 */


export const PAGE = 0x1000;
export const align = (n, a) => (n + a - 1) & ~(a - 1);

/** Cache sentinel for "not a class" answers on spellings that cannot change. */
export const NO_CLASS = Symbol('no-class');

/**
 * Parse the MSR_ARENA bump-heap size: plain bytes ("1048576") or a
 * suffixed form ("1M", "64m", "2G"). Empty or unparsable -> 0 (disabled).
 */
export function parseArenaBytes(s) {
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmMgG]?)\s*$/.exec(s ?? '');
  if (!m) return 0;
  const unit = { k: 1 << 10, m: 1 << 20, g: 1 << 30 }[m[2].toLowerCase()] ?? 1;
  return Math.floor(Number(m[1]) * unit);
}

/** Comparison operators that are valid on pointer operands. */
export const POINTER_CMP_OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);

/**
 * Freestanding libc surface: these names call the runtime's own routines
 * (memory, string, allocation, process), which are written with the same
 * encoder API over raw syscalls. A user-defined function with the same name
 * always wins. `ret` is the normalized word type of the call result.
 */
export const LIBC_CALLS = new Map([
  ['malloc', { label: '__malloc', ret: 'int' }],
  ['calloc', { label: '__calloc', ret: 'int' }],
  ['realloc', { label: '__realloc', ret: 'int' }],
  ['free', { label: '__free', ret: 'int' }],
  ['memcpy', { label: '__memcpy', ret: 'int' }],
  ['memmove', { label: '__memmove', ret: 'int' }],
  ['memset', { label: '__memset', ret: 'int' }],
  ['memcmp', { label: '__memcmp', ret: 'int' }],
  ['memchr', { label: '__memchr', ret: 'int' }],
  ['strlen', { label: '__strlen', ret: 'int' }],
  ['strcpy', { label: '__strcpy', ret: 'string' }],
  ['strncpy', { label: '__strncpy', ret: 'string' }],
  ['strcat', { label: '__strcat_c', ret: 'string' }],
  ['strncat', { label: '__strncat', ret: 'string' }],
  ['strcmp', { label: '__strcmp', ret: 'int' }],
  ['strncmp', { label: '__strncmp', ret: 'int' }],
  ['strchr', { label: '__strchr', ret: 'int' }],
  ['strrchr', { label: '__strrchr', ret: 'int' }],
  ['strstr', { label: '__strstr', ret: 'int' }],
  ['strdup', { label: '__strdup', ret: 'string' }],
  ['atoi', { label: '__atoi', ret: 'int' }],
  ['atol', { label: '__atol', ret: 'int' }],
  ['strtol', { label: '__strtol', ret: 'int' }],
  ['abs', { label: '__abs', ret: 'int' }],
  ['labs', { label: '__labs', ret: 'int' }],
  ['abort', { label: '__abort', ret: 'int' }],
  ['exit', { label: '__exit', ret: 'int' }],
  // Networking/time syscalls (see lib/x86_64/runtime.js). The backend is
  // Linux-only and freestanding, so these are the raw syscall wrappers.
  ['socket', { label: '__socket', ret: 'int' }],
  ['connect', { label: '__connect', ret: 'int' }],
  ['sendmsg', { label: '__sendmsg', ret: 'int' }],
  ['recvmsg', { label: '__recvmsg', ret: 'int' }],
  ['poll', { label: '__poll', ret: 'int' }],
  ['memfd_create', { label: '__memfd_create', ret: 'int' }],
  ['ftruncate', { label: '__ftruncate', ret: 'int' }],
  ['mmap', { label: '__mmap6', ret: 'int' }],
  ['munmap', { label: '__munmap', ret: 'int' }],
  ['open', { label: '__open', ret: 'int' }],
  ['read', { label: '__read', ret: 'int' }],
  ['write', { label: '__write', ret: 'int' }],
  ['close', { label: '__close', ret: 'int' }],
  ['lseek', { label: '__lseek', ret: 'int' }],
  ['mkdir', { label: '__mkdir', ret: 'int' }],
  ['unlink', { label: '__unlink', ret: 'int' }],
  ['fstat', { label: '__fstat', ret: 'int' }],
  ['stat', { label: '__stat', ret: 'int' }],
  ['lstat', { label: '__lstat', ret: 'int' }],
  ['getdents', { label: '__getdents', ret: 'int' }],
  ['dup2', { label: '__dup2', ret: 'int' }],
  ['dup3', { label: '__dup3', ret: 'int' }],
  ['fcntl', { label: '__fcntl', ret: 'int' }],
  ['sethostname', { label: '__sethostname', ret: 'int' }],
  ['getpid', { label: '__getpid', ret: 'int' }],
  ['sched_yield', { label: '__sched_yield', ret: 'int' }],
  ['prctl', { label: '__prctl', ret: 'int' }],
  ['rt_sigaction', { label: '__rt_sigaction', ret: 'int' }],
  ['readlinkat', { label: '__readlinkat', ret: 'int' }],
  ['socketpair', { label: '__socketpair', ret: 'int' }],
  ['bind', { label: '__bind', ret: 'int' }],
  ['listen', { label: '__listen', ret: 'int' }],
  ['accept', { label: '__accept', ret: 'int' }],
  ['getsockname', { label: '__getsockname', ret: 'int' }],
  ['getpeername', { label: '__getpeername', ret: 'int' }],
  ['sendto', { label: '__sendto', ret: 'int' }],
  ['recvfrom', { label: '__recvfrom', ret: 'int' }],
  ['setsockopt', { label: '__setsockopt', ret: 'int' }],
  ['getsockopt', { label: '__getsockopt', ret: 'int' }],
  ['shutdown', { label: '__shutdown', ret: 'int' }],
  ['ioctl', { label: '__ioctl', ret: 'int' }],
  ['chdir', { label: '__chdir', ret: 'int' }],
  ['mount', { label: '__mount', ret: 'int' }],
  ['umount2', { label: '__umount2', ret: 'int' }],
  ['wait4', { label: '__wait4', ret: 'int' }],
  ['execve', { label: '__execve', ret: 'int' }],
  ['exit_group', { label: '__exit_group', ret: 'int' }],
  ['clock_gettime', { label: '__clock_gettime', ret: 'int' }],
  ['nanosleep', { label: '__nanosleep', ret: 'int' }],
  // Surface runtime aliases. The compiled-in backend is a C header, so its
  // private names must not collide with workspace declarations of the POSIX
  // calls they wrap.
  ['__msr_rt_socket', { label: '__socket', ret: 'int' }],
  ['__msr_rt_connect', { label: '__connect', ret: 'int' }],
  ['__msr_rt_sendmsg', { label: '__sendmsg', ret: 'int' }],
  ['__msr_rt_recvmsg', { label: '__recvmsg', ret: 'int' }],
  ['__msr_rt_poll', { label: '__poll', ret: 'int' }],
  ['__msr_rt_memfd_create', { label: '__memfd_create', ret: 'int' }],
  ['__msr_rt_ftruncate', { label: '__ftruncate', ret: 'int' }],
  ['__msr_rt_mmap', { label: '__mmap6', ret: 'int' }],
  ['__msr_rt_munmap', { label: '__munmap', ret: 'int' }],
  ['__msr_rt_open', { label: '__open', ret: 'int' }],
  ['__msr_rt_read', { label: '__read', ret: 'int' }],
  ['__msr_rt_write', { label: '__write', ret: 'int' }],
  ['__msr_rt_close', { label: '__close', ret: 'int' }],
  ['__msr_rt_malloc', { label: '__malloc', ret: 'int' }],
  ['__msr_rt_free', { label: '__free', ret: 'int' }],
  ['__msr_rt_strlen', { label: '__strlen', ret: 'int' }],
  ['__msr_rt_memcpy', { label: '__memcpy', ret: 'int' }],
  ['__msr_rt_memset', { label: '__memset', ret: 'int' }],
]);

/** Shared empty name set; only ever read. */
export const EMPTY_NAME_SET = new Set();

/** Member names accepted after `std::numeric_limits<T>::`. */
export const NUMERIC_LIMITS_MEMBERS = new Set([
  'min', 'max', 'lowest', 'epsilon', 'infinity', 'quiet_NaN', 'signaling_NaN',
]);

/** Thrown for source constructs the subset does not implement yet. */
export class CompileError extends Error {
  constructor(msg, node) {
    super(node?.line ? `${msg} (line ${node.line})` : msg);
    this.name = 'CompileError';
    this.line = node?.line;
  }
}

/**
 * String/scratch allocator. Pass 1 allocates; pass 2 replays the same offsets so
 * data addresses are stable between the two text passes.
 */
export class DataPool {
  constructor() {
    /** @type {Map<string, number>} */
    this.strings = new Map();
    this.size = 0;
    /** @type {number[]} */
    this.scratches = [];
    this.scratchIndex = 0;
    this.frozen = false;
  }

  /** @param {string} s */
  str(s) {
    const hit = this.strings.get(s);
    if (hit !== undefined) return hit;
    if (this.frozen) throw new Error(`internal: late string allocation ${JSON.stringify(s)}`);
    const off = this.size;
    this.strings.set(s, off);
    this.size += Buffer.byteLength(s, 'utf8') + 1;
    return off;
  }

  /** Reserve zeroed scratch space. @param {number} n */
  scratch(n) {
    if (this.frozen) {
      // The emit pass can take a path the measuring pass did not (for example
      // after late template instantiation changes overload resolution). The
      // data segment is allocated after emission, so extending it here is safe;
      // returning `undefined` would produce a NaN address instead.
      if (this.scratchIndex < this.scratches.length) {
        return this.scratches[this.scratchIndex++];
      }
      const off = align(this.size, 8);
      this.size = off + n;
      this.scratches.push(off);
      this.scratchIndex++;
      return off;
    }
    const off = align(this.size, 8);
    this.size = off + n;
    this.scratches.push(off);
    return off;
  }

  freeze() {
    this.frozen = true;
    this.scratchIndex = 0;
  }

  /**
   * Discard measurements so a probe pass can be replayed after new functions
   * (for example missing-label stubs) were added to the program.
   */
  reset() {
    this.strings.clear();
    this.size = 0;
    this.scratches.length = 0;
    this.scratchIndex = 0;
    this.frozen = false;
  }

  toBuffer() {
    const buf = Buffer.alloc(Math.max(this.size, 1));
    for (const [s, off] of this.strings) buf.write(s, off, 'utf8');
    return buf;
  }
}

/** A single emitted function. */
export class Fn {
  constructor(node) {
    this.node = node;
    this.name = node.name;
    this.symbol = node.symbol || symbolName(node.owner, node.name);
    // Lexical scopes: innermost last. Parameters and the implicit `this` live
    // in the base scope; every `{ ... }` pushes a new one so a block-local
    // declaration shadows (and does not leak past) an outer declaration.
    /** @type {Map<string, {slot: number, type: string}>[]} */
    this.scopes = [new Map()];
    this.slotCount = 0;
    /** @type {{breakLabel: string, continueLabel: string}[]} */
    this.loops = [];
    // C/C++ `goto` targets: source label name -> emitted asm label. Shared by
    // the label definition and every `goto` so forward jumps resolve to the
    // same symbol.
    /** @type {Map<string,string>|null} */
    this.userLabels = null;
    // Overloads share a name; use the unique symbol so epilogues cannot collide.
    this.epilogue = `${this.symbol}$ret`;
  }

  pushScope() {
    this.scopes.push(new Map());
  }

  popScope() {
    if (this.scopes.length > 1) this.scopes.pop();
  }

  /** @param {string} name @param {string} type */
  alloc(name, type) {
    const slot = this.slotCount++;
    this.scopes[this.scopes.length - 1].set(name, { slot, type });
    return slot;
  }

  /**
   * Reserve a contiguous run of frame slots backing a fixed-size local array.
   *
   * This is the register/stack side of the bijective-state model: the array's
   * bytes live in slots [slotCount, slotCount + words) of the caller frame at
   * addresses [rbp - 8*(slotCount + words), rbp - 8*slotCount), addressable
   * through one pointer (the declaration's own slot). No heap, no realloc,
   * recursion gets a fresh set per invocation — and `__malloc` stays out of
   * the hot path entirely.
   *
   * @param {number} bytes unaligned byte count, rounded up to slot words
   * @param {number} [maxWords=8192] hard 64 KiB cap per array
   * @returns {{words: number, bytes: number}|null} null when the array is too
   *   large for a frame slot and the caller should use `__malloc` instead
   */
  allocBytes(bytes, maxWords = 8192) {
    const words = Math.ceil(bytes / 8);
    if (bytes < 0 || words > maxWords) return null;
    this.slotCount += words;
    // The zero-filled memory contract matches the mmap-backed allocator.
    return { words, bytes: words * 8 };
  }

  /** @param {string} name */
  lookup(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v) return v;
    }
    return undefined;
  }
}

/** @param {string} s */
export function mangle(s) {
  // Operator overloads share the `operator` prefix; encoding punctuation as
  // hex keeps `operator==`, `operator+=`, `operator+` and friends distinct.
  return String(s).replace(/[^A-Za-z0-9_]/g,
    (c) => `_${c.charCodeAt(0).toString(16)}_`);
}

/**
 * Linker-visible symbol for a function. Methods use a double-underscore
 * separator so `Class::method` cannot collide with a free function literally
 * named `Class_method` (both exist in Skia).
 * @param {string|undefined} owner @param {string} name
 */
export function symbolName(owner, name) {
  return owner ? `${mangle(owner)}__${mangle(name)}` : mangle(name);
}

/**
 * Linkage key shared by every overload of one function name. Free functions
 * use their bare name; methods include the owner so `A::f` and `B::f` remain
 * separate.
 * @param {any} f
 */
export function functionGroupKey(f) {
  return f.owner ? symbolName(f.owner, f.name) : mangle(f.name);
}

/**
 * Compact parameter signature used to give each overload a distinct symbol.
 * Types are normalised because whitespace and top-level cv-qualifiers do not
 * distinguish overloads in this ABI.
 * @param {any} f
 */
export function functionSig(f) {
  const parts = (f.params || []).map((p) => {
    const t = String((p && (p.rawType || p.type)) || 'int')
      .replace(/\b(?:const|volatile|register|mutable)\b/g, '')
      .replace(/\s+/g, '')
      .trim();
    return mangle(t || 'int');
  });
  return parts.length ? parts.join('__') : 'void';
}

/** True when two declarations describe the same overload slot. */
export function sameOverloadSlot(a, b) {
  const at = !!(a.templateParams && a.templateParams.length);
  const bt = !!(b.templateParams && b.templateParams.length);
  return at === bt && functionSig(a) === functionSig(b);
}

/**
 * Recompute the symbol for every candidate in one overload group. A name with
 * a single declaration keeps its historical symbol so existing vtables and
 * entry points do not move; overloaded names get a signature suffix.
 * @param {Map<string, any>} fns @param {Map<string, string>} retTypes
 * @param {{key:string, candidates:any[], symbols?:Set<string>}} g
 */
export function finalizeOverloadGroup(fns, retTypes, g) {
  const previous = g.symbols || new Set();
  const used = new Set();
  const single = g.candidates.length === 1;
  for (const c of g.candidates) {
    const tpl = !!(c.templateParams && c.templateParams.length);
    let sym = single ? g.key
      : tpl ? `${g.key}__tpl__${functionSig(c)}`
      : `${g.key}__${functionSig(c)}`;
    let unique = sym;
    let n = 2;
    while (used.has(unique)) unique = `${sym}__${n++}`;
    used.add(unique);
    c.symbol = unique;
  }
  for (const sym of previous) {
    if (!used.has(sym)) {
      fns.delete(sym);
      retTypes.delete(sym);
    }
  }
  g.symbols = used;
  for (const c of g.candidates) {
    // A permissive build may have replaced an unresolved symbol (typically an
    // uninstantiated template) with a returning stub. Re-registering the
    // original candidate while emitting would resurrect the missing label and
    // make the fixpoint loop run forever, so keep the stub.
    const prev = fns.get(c.symbol);
    if (prev && prev.isLabelStub && !c.isLabelStub) continue;
    fns.set(c.symbol, c);
    retTypes.set(c.symbol, normalizeRet(c.retType));
  }
}

/**
 * Add one function declaration/definition to the overload table. Redeclarations
 * of the same signature share a slot; a definition wins over a prototype.
 * @param {Map<string, any>} fns @param {Map<string, string>} retTypes
 * @param {Map<string, any>} groups @param {any} f
 */
export function addOverloadCandidate(fns, retTypes, groups, f) {
  const key = functionGroupKey(f);
  let g = groups.get(key);
  if (!g) {
    g = { key, candidates: [], symbols: new Set() };
    groups.set(key, g);
  }
  const same = g.candidates.find((c) => sameOverloadSlot(c, f));
  if (same) {
    if (!same.body && f.body) {
      const i = g.candidates.indexOf(same);
      g.candidates[i] = f;
      finalizeOverloadGroup(fns, retTypes, g);
      return f;
    }
    finalizeOverloadGroup(fns, retTypes, g);
    // A re-instantiated clone of an already-registered function has no symbol
    // of its own; give it the canonical one so call sites that reach it
    // through the class member list emit the right label.
    f.symbol = same.symbol;
    return f;
  }
  g.candidates.push(f);
  finalizeOverloadGroup(fns, retTypes, g);
  return f;
}

/** Build the initial overload table for a parsed program. */
export function buildFunctionTable(program) {
  const fns = new Map();
  const retTypes = new Map();
  const groups = new Map();
  for (const f of program.functions || []) {
    if (!f || f.kind !== 'function') continue;
    addOverloadCandidate(fns, retTypes, groups, f);
  }
  return { fns, retTypes, fnGroups: groups };
}

/** Structural clone that preserves `undefined` values. @param {any} v */
export function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (v && typeof v === 'object') {
    /** @type {Record<string, any>} */
    const o = {};
    for (const k of Object.keys(v)) o[k] = deepClone(v[k]);
    return o;
  }
  return v;
}

/**
 * Bounded caches for the identifier regexes used during template substitution.
 * Instantiating a template reuses the same parameter names many times, so
 * rebuilding and recompiling these `RegExp` objects is pure overhead.
 */
export const NAME_RE_CACHE = new Map();
export const NAME_GLOBAL_RE_CACHE = new Map();
export const PACK_RE_CACHE = new Map();
export const NAME_RE_CACHE_MAX = 1024;

/** @param {string} name @returns {RegExp} */
export function nameRe(name) {
  let re = NAME_RE_CACHE.get(name);
  if (!re) {
    re = new RegExp(`\\b${name}\\b`);
    if (NAME_RE_CACHE.size < NAME_RE_CACHE_MAX) NAME_RE_CACHE.set(name, re);
  }
  return re;
}

/** @param {string} name @returns {RegExp} */
export function nameGlobalRe(name) {
  let re = NAME_GLOBAL_RE_CACHE.get(name);
  if (!re) {
    re = new RegExp(`\\b${name}\\b`, 'g');
    if (NAME_GLOBAL_RE_CACHE.size < NAME_RE_CACHE_MAX) NAME_GLOBAL_RE_CACHE.set(name, re);
  }
  return re;
}

/** @param {string} name @returns {RegExp} */
export function packRe(name) {
  let re = PACK_RE_CACHE.get(name);
  if (!re) {
    re = new RegExp(`\\b${name}\\s*\\.\\.\\.`, 'g');
    if (PACK_RE_CACHE.size < NAME_RE_CACHE_MAX) PACK_RE_CACHE.set(name, re);
  }
  return re;
}

/**
 * Replace whole-identifier template parameters in a C++ type string.
 * `T*` with `{T:'int'}` becomes `int*`.
 * @param {string} type @param {Record<string,string>} map
 */
export function substType(type, map, packs = null) {
  if (typeof type !== 'string') return type;
  let out = type;
  // Expand `Pack...` first so the individual pack name is not then replaced
  // by a single element from the scalar map.
  if (packs) {
    for (const [name, values] of Object.entries(packs)) {
      if (!name) continue;
      out = out.replace(packRe(name),
        () => values.join(', '));
    }
  }
  for (const [name, value] of Object.entries(map)) {
    if (!name) continue;
    out = out.replace(nameGlobalRe(name), () => value);
  }
  return out;
}

/**
 * Clone an AST subtree, substituting template parameter names in every
 * `type` / `retType` field (parameter types, locals, casts, `new`, ...).
 * @param {any} node @param {Record<string,string>} map
 */
export function substTypes(node, map, packs = null) {
  const out = deepClone(node);
  /** Rewrite a value identifier that names a non-type template parameter. */
  const substValueName = (n) => {
    if (n.kind !== 'var') return false;
    if (map[n.name] === undefined) {
      // A qualified template-id used as a value (`SmallOrderedHashTable<T>`)
      // needs its template arguments substituted too.
      if (typeof n.name === 'string' && n.name.includes('<')) {
        const replaced = substType(n.name, map);
        if (replaced !== n.name) { n.name = replaced; return true; }
      }
      return false;
    }
    const text = String(map[n.name]).trim();
    if (!text) return false;
    if (/^-?\d+$/.test(text)) {
      n.kind = 'num';
      n.value = Number(text);
      n.float = false;
      delete n.name;
      return true;
    }
    if (!/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*(?:<.*>)?$/.test(text)) return false;
    if (text.includes('<')) { n.name = text; return true; }
    const parts = text.split('::');
    if (parts.length === 1) { n.name = text; return true; }
    let obj = { kind: 'var', name: parts[0] };
    for (let i = 1; i < parts.length; i++) {
      obj = { kind: 'member', object: obj, name: parts[i] };
    }
    delete n.name;
    Object.assign(n, obj);
    return true;
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    // `sizeof...(Pack)` becomes a literal once the pack arity is known.
    if (n.kind === 'sizeofPack') {
      const values = packs && packs[n.name];
      if (values) {
        n.kind = 'num';
        n.value = values.length;
        n.float = false;
        delete n.name;
      }
      return;
    }
    if (substValueName(n)) return;
    for (const k of Object.keys(n)) {
      const val = n[k];
      if (typeof val === 'string' && (k === 'type' || k === 'retType' || k === 'rawType')) {
        n[k] = substType(val, map, packs);
      } else {
        walk(val);
      }
    }
  };
  walk(out);
  return out;
}

/** Escape a literal string for use inside a RegExp. */
export function escapeRegExpText(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite C++'s injected-class-name inside an instantiated class: within
 * `template <class T> struct optional`, the bare spelling `optional` means the
 * current specialization. It must not match a qualified `std::optional` or an
 * already-parameterised `optional<...>`.
 * @param {any} node @param {string} from @param {string} to
 */
export function substInjectedClassName(node, from, to) {
  if (!from || !to || from === to) return;
  const re = new RegExp(
    `(^|[^A-Za-z0-9_:])${escapeRegExpText(from)}(?![A-Za-z0-9_])(?!\\s*<)`, 'g');
  const seen = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    for (const k of Object.keys(n)) {
      const v = n[k];
      if (typeof v === 'string' && (k === 'type' || k === 'retType' || k === 'rawType')) {
        n[k] = v.replace(re, (m, pre) => pre + to);
      } else {
        walk(v);
      }
    }
  };
  walk(node);
}

/**
 * Bind concrete template arguments to a parameter list, keeping variadic
 * packs as arrays (`{T:'int'}` plus `packs:{Args:['int','char']}`).
 * @param {any[]} params @param {string[]} args
 */
export function bindTemplateArgs(params, args, packList = null) {
  /** @type {Record<string,string>} */
  const map = {};
  /** @type {Record<string,string[]>} */
  const packs = {};
  const packNames = new Set(packList || (params && params.packs) || []);
  let ai = 0;
  for (let i = 0; i < (params || []).length; i++) {
    const p = params[i];
    if (packNames.has(p)) {
      const remaining = params.slice(i + 1).filter((x) => !packNames.has(x)).length;
      const take = Math.max(0, args.length - ai - remaining);
      packs[p] = args.slice(ai, ai + take);
      map[p] = packs[p][0] || 'int';
      ai += take;
    } else {
      map[p] = args[ai++] || 'int';
    }
  }
  return { map, packs };
}

/**
 * Extract a template argument from a parameter type pattern.
 * `Local<T>` matched against `Local<Value>` yields `Value`; a bare `T`
 * yields the whole concrete type.
 * @param {string} pattern @param {string} name @param {string} concrete
 * @returns {string|null}
 */
export function templateArgFromPattern(pattern, name, concrete) {
  const p = String(pattern || '').replace(/\s+/g, ' ').trim();
  const c = String(concrete || '').replace(/\s+/g, ' ').trim();
  const token = nameRe(name);
  if (!p || !c || !token.test(p)) return null;
  // A concrete type still mentioning the parameter cannot bind it.
  if (token.test(c)) return null;
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const capture = escaped.replace(nameGlobalRe(name), '(.+?)');
  const m = new RegExp(`^${capture}$`).exec(c);
  if (m) return m[1].trim();
  return null;
}

/**
 * Split a template argument list on top-level commas.
 * @param {string} s @returns {string[]}
 */
export function splitTypeArgs(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '<' || ch === '(' || ch === '[') depth++;
    else if (ch === '>' || ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Match one partial-specialization argument pattern against a concrete type,
 * binding the specialization's template parameters. Handles wildcards (`T`),
 * pointer/reference suffixes (`T*`, `T&`) and nested template uses
 * (`Box<T>` against `Box<int>`).
 * @param {string} pattern @param {string} arg
 * @param {string[]} params @param {Record<string,string>} bindings
 * @returns {boolean}
 */
export function matchTemplatePattern(pattern, arg, params, bindings) {
  const p = String(pattern || '').replace(/\s+/g, '');
  const a = String(arg || '').replace(/\s+/g, '');
  if (!p || !a) return p === a;
  if (params.includes(p)) {
    if (bindings[p] === undefined) { bindings[p] = a; return true; }
    return bindings[p] === a;
  }
  if (p === a) return true;
  const pi = p.indexOf('<');
  const ai = a.indexOf('<');
  if (pi >= 0 && ai >= 0) {
    const pbase = p.slice(0, pi);
    const abase = a.slice(0, ai);
    if (pbase !== abase) return false;
    const pargs = splitTypeArgs(p.slice(pi + 1, p.lastIndexOf('>')));
    const aargs = splitTypeArgs(a.slice(ai + 1, a.lastIndexOf('>')));
    if (pargs.length !== aargs.length) return false;
    for (let i = 0; i < pargs.length; i++) {
      if (!matchTemplatePattern(pargs[i], aargs[i], params, bindings)) return false;
    }
    return true;
  }
  const last = p.slice(-1);
  if (last === '*' || last === '&') {
    if (a.endsWith(last)) {
      return matchTemplatePattern(p.slice(0, -1), a.slice(0, -1), params, bindings);
    }
    return false;
  }
  return false;
}

/** Specificity of a partial-specialization pattern (more concrete wins). */
export function templatePatternScore(pattern, params) {
  let s = String(pattern || '');
  for (const p of params) s = s.replace(nameGlobalRe(p), '');
  return s.replace(/[\s*&]/g, '').length;
}

/**
 * Find `<...>` template uses in a type string, returning the base name and
 * top-level argument list for each. Nested uses are found as well because the
 * scan keeps descending.
 * @param {string} str @returns {{base:string, args:string[]}[]}
 */
export function templateUses(str) {
  /** @type {{base:string, args:string[]}[]} */
  const uses = [];
  for (let i = 0; i < str.length; i++) {
    if (str[i] !== '<') continue;
    let j = i - 1;
    while (j >= 0 && str[j] === ' ') j--;
    const end = j + 1;
    while (j >= 0 && /[A-Za-z0-9_:]/.test(str[j])) j--;
    const base = str.slice(j + 1, end);
    if (!base) continue;
    let depth = 1;
    let k = i + 1;
    while (k < str.length && depth > 0) {
      if (str[k] === '<') depth++;
      else if (str[k] === '>') depth--;
      k++;
    }
    if (depth !== 0) continue;
    const inner = str.slice(i + 1, k - 1);
    uses.push({ base, args: splitTypeArgs(inner) });
    for (const arg of splitTypeArgs(inner)) {
      for (const nested of templateUses(arg)) uses.push(nested);
    }
  }
  return uses;
}

/**
 * Collect every type string in a program that could name a template
 * specialisation. Unbound template bodies are skipped: their parameter types
 * (`T`) would otherwise materialise nonsense classes such as `Local<T>`.
 *
 * @param {any} program
 * @returns {string[]}
 */
export function collectTemplateUseTypes(program) {
  /** @type {string[]} */
  const types = [];
  for (const c of program.classes || []) {
    if (c.templateParams && c.templateParams.length) continue;
    collectTypeUses(c, types);
  }
  for (const f of program.functions || []) collectTypeUses(f, types);
  for (const f of program.fields || []) collectTypeUses(f, types);
  return types;
}

/**
 * Append the type strings under one AST node to `types`, skipping unbound
 * template bodies.
 *
 * @param {any} node
 * @param {string[]} types
 * @returns {void}
 */
export function collectTypeUses(node, types) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const x of node) collectTypeUses(x, types); return; }
  if (node.templateParams && node.templateParams.length) return;
  if (node.kind === 'ClassDecl' && Array.isArray(node.bases)) {
    for (const b of node.bases) if (b && typeof b.name === 'string') types.push(b.name);
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === 'string' && (k === 'type' || k === 'retType')) types.push(v);
    else collectTypeUses(v, types);
  }
}

/** @param {string} t */
export function normalizeRet(t) {
  if (!t) return 'void';
  if (t === 'void' || t === 'Unit') return 'void';
  if (t === 'String' || t === 'CharSequence') return 'string';
  if (t === 'float' || t === 'double' || t === 'Float' || t === 'Double') return 'float';
  // A `char*`/`const char*` return is a C string pointer, so print it as one.
  if (/^(?:(?:const|volatile|unsigned|signed)\s+)*char\s*(?:const\s*)?\*+$/.test(String(t).trim())) return 'string';
  return 'int';
}

/** IEEE-754 double bit pattern as a 64-bit integer. */
export const F64 = new DataView(new ArrayBuffer(8));
export function f64bits(v) {
  F64.setFloat64(0, v, true);
  return F64.getBigUint64(0, true);
}

/**
 * Element type obtained by dereferencing `type` once. `double*` -> float,
 * `int**` -> ptr, `char*` -> int (char is a word here).
 * @param {string} type
 */
export function pointeeType(type) {
  const s = String(type || '').trim();
  let i = s.indexOf('*');
  if (i < 0) i = s.indexOf('&');
  if (i < 0) return 'int';
  const inner = (s.slice(0, i) + s.slice(i + 1)).trim();
  return typeOfName(inner);
}

/** True when `type` is a C++ reference type (`T&`). @param {string} type */
export function isRefType(type) {
  const s = String(type || '');
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === '&' && depth === 0) return true;
  }
  return false;
}

/** Remove the first reference marker from `type`. @param {string} type */
export function stripRefType(type) {
  const s = String(type || '');
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === '&' && depth === 0) return (s.slice(0, i) + s.slice(i + 1)).trim();
  }
  return s;
}

/**
 * True when a declared C/C++ integer type is unsigned. Used to select `udiv`
 * / logical shifts / unsigned condition codes in the backend.
 * @param {string} type
 */
export function isUnsignedCType(type) {
  const s = String(type || '');
  if (/\bunsigned\b/.test(s)) return true;
  return /\b(?:size_t|uintptr_t|uint(?:8|16|32|64)_t|char8_t|char16_t|char32_t)\b/.test(s);
}

/** @param {string} type */
export function typeOfName(type) {
  if (!type) return 'int';  const s = String(type).trim();
  if (s === 'String' || s === 'CharSequence') return 'string';
  if (s === 'float' || s === 'double' || s === 'Float' || s === 'Double') return 'float';
  // `char*` / `const char*` is the C spelling of a string pointer. The word
  // class also marks byte pointers so `*p` on `unsigned char*` uses a byte
  // load, which is why `unsigned`/`signed` stay in this match.
  if (/^(?:(?:const|volatile|unsigned|signed)\s+)*char\s*(?:const\s*)?\*+$/.test(s)) return 'string';
  // Any pointer, reference or array type is a word-sized address. Markers
  // inside template arguments (`P<int&>`) describe the argument, not the type.
  if (hasTopLevelPointerOrRef(s) || s.endsWith(']')) return 'ptr';
  return 'int';
}

/**
 * True for `unsigned char*` / `signed char*` (a byte buffer), as opposed to a
 * C string (`char*`). Both share the `string` word class so `*p` loads a byte,
 * but overload resolution must treat the former as a pointer, not a string.
 * @param {string|null|undefined} type
 */
export function isBytePointerType(type) {
  const s = String(type || '')
    .replace(/\b(?:const|volatile)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:unsigned|signed) char\s*\*+$/.test(s);
}

/**
 * True when `type` contains a top-level `*` or `&` (not inside `<...>`).
 * @param {string} type
 */
export function hasTopLevelPointerOrRef(type) {
  let depth = 0;
  for (let i = 0; i < type.length; i++) {
    const ch = type[i];
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if ((ch === '*' || ch === '&') && depth === 0) return true;
  }
  return false;
}

/**
 * True when an array's elements are single bytes (`char`, `unsigned char`,
 * `bool`). Such arrays are laid out packed rather than one word per element.
 * @param {string} type
 */
export function isCharElemType(type) {
  const base = String(type || '')
    .replace(/\b(?:const|volatile|static|mutable|register|extern|inline|constexpr)\b/g, '')
    .replace(/[*&\s]+$/, '')
    .trim();
  return base === 'char' || base === 'signed char' || base === 'unsigned char' || base === 'bool';
}

/**
 * Names that can appear in functional-cast position (`int(x)`, `size_t(n)`).
 * @param {string} name
 */
export function isTypeCastName(name) {
  return /^(?:u?int(?:8|16|32|64)_t|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|intmax_t|uintmax_t|wchar_t|char\d+_t)$/.test(name) ||
    /^(?:(?:unsigned|signed|long|short|const|volatile)\s+)*(?:int|char|short|long|float|double|bool|void)$/.test(name) ||
    /^(?:U?LL|U?L|U|UL|I64|U64)$/.test(name);
}

/** @param {string} type */
export function normalizeCastType(t) {
  if (!t) return 'int';
  const s = String(t).trim().toLowerCase();
  if (s === 'double' || s === 'float') return 'float';
  if (s === 'string') return 'string';
  if (s.includes('*')) return 'ptr';
  return 'int';
}

/** @param {any} member */
export function memberChain(member) {
  /** @type {string[]} */
  const out = [];
  let n = member;
  while (n && n.kind === 'member') {
    out.unshift(n.name);
    n = n.object;
  }
  if (n && n.kind === 'var') out.unshift(n.name);
  return out;
}

/**
 * Generate machine code.
 *
 * @param {{functions: any[], fields: any[]}} program
 * @param {{base?: number, entryName?: string}} [opts]
 */
