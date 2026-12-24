/**
 * Target-independent MIR type system.
 *
 * The MIR has no language-specific types: Java/Kotlin `int`, C++ `long long`
 * and Go `int64` all lower to `i64`; `String` and `char*` lower to `ptr<i8>`.
 * Aggregates are explicit so a later object-model lowering can carry class
 * layouts without leaking front-end syntax into the back ends.
 */

const cache = new Map();

/** @param {any} t */
function freeze(t) {
  return Object.freeze(t);
}

function intern(key, make) {
  let t = cache.get(key);
  if (!t) {
    t = freeze(make());
    cache.set(key, t);
  }
  return t;
}

function alignTo(n, a) {
  return a <= 1 ? n : Math.ceil(n / a) * a;
}

export const T = freeze({
  void: freeze({ kind: 'void' }),
  i1: freeze({ kind: 'i1', bits: 1, signed: false }),
  i8: freeze({ kind: 'i8', bits: 8, signed: true }),
  i16: freeze({ kind: 'i16', bits: 16, signed: true }),
  i32: freeze({ kind: 'i32', bits: 32, signed: true }),
  i64: freeze({ kind: 'i64', bits: 64, signed: true }),
  u8: freeze({ kind: 'u8', bits: 8, signed: false }),
  u64: freeze({ kind: 'u64', bits: 64, signed: false }),
  f32: freeze({ kind: 'f32', bits: 32 }),
  f64: freeze({ kind: 'f64', bits: 64 }),
});

/** @param {any} elem */
export function ptr(elem) {
  const key = `p:${typeKey(elem)}`;
  return intern(key, () => ({ kind: 'ptr', elem }));
}

/** @param {number} count @param {any} elem */
export function array(count, elem) {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`MIR array count must be a non-negative integer, got ${count}`);
  }
  const key = `a:${count}:${typeKey(elem)}`;
  return intern(key, () => ({ kind: 'array', count, elem }));
}

/**
 * Lay out fields naturally (each field aligned to its own alignment). Shared
 * by literal `struct()` types and the named class types created by the object
 * model, so both use exactly the same rules.
 * @param {{name: string, type: any}[]} fields
 * @param {{packed?: boolean}} [opts]
 */
export function layoutStruct(fields, opts = {}) {
  const laid = [];
  let off = 0;
  let align = 1;
  for (const f of fields) {
    const fa = opts.packed ? 1 : typeAlign(f.type);
    const fw = typeWidth(f.type);
    off = alignTo(off, fa);
    laid.push({ name: f.name, type: f.type, offset: off });
    off += fw;
    align = Math.max(align, fa);
  }
  return { fields: laid, size: alignTo(off, align), align, packed: !!opts.packed };
}

/**
 * @param {string} name
 * @param {{name: string, type: any}[]} fields
 * @param {{packed?: boolean}} [opts]
 */
export function struct(name, fields, opts = {}) {
  const { fields: laid, size, align, packed } = layoutStruct(fields, opts);
  const key = `s:${name}:${laid.map((f) => `${f.name}=${f.offset}:${typeKey(f.type)}`).join(',')}`;
  return intern(key, () => ({
    kind: 'struct', name, fields: laid, size, align, packed,
  }));
}

/**
 * Install an already-laid-out field list (used for class/union layouts whose
 * offsets are computed by the object-model pass).
 * @param {any} t @param {any[]} fields @param {number} size @param {number} align
 */
export function defineStructLayout(t, fields, size, align) {
  t.fields = fields;
  t.size = size;
  t.align = align;
  return t;
}

/**
 * A named aggregate whose identity is its class name, not its field list.
 * Class layouts are filled in after every class shell exists, which keeps
 * mutually-recursive pointer fields (`struct A { B* b; }`,
 * `struct B { A* a; }`) representable: `ptr<classType('B'))` is stable before
 * B's fields are known.
 *
 * The shell is intentionally mutable; `defineStruct` populates it once.
 * @param {string} name
 */
export function classType(name) {
  const key = `c:${name}`;
  let t = cache.get(key);
  if (!t) {
    t = {
      kind: 'struct', name, fields: [], size: 0, align: 1,
      identity: true, packed: false,
    };
    cache.set(key, t);
  }
  return t;
}

/**
 * Populate a named class type created by `classType`.
 * @param {any} t
 * @param {{name: string, type: any}[]} fields
 * @param {{packed?: boolean}} [opts]
 */
export function defineStruct(t, fields, opts = {}) {
  const { fields: laid, size, align, packed } = layoutStruct(fields, opts);
  t.fields = laid;
  t.size = size;
  t.align = align;
  t.packed = packed;
  return t;
}

/** @param {any[]} params @param {any} ret @param {boolean} [varargs] */
export function func(params, ret, varargs = false) {
  const key = `f:${params.map(typeKey).join(',')}->${typeKey(ret)}${varargs ? '...' : ''}`;
  return intern(key, () => ({ kind: 'func', params, ret, varargs }));
}

/** @param {any} t */
export function typeKey(t) {
  if (!t) return '?';
  switch (t.kind) {
    case 'ptr': return `p:${typeKey(t.elem)}`;
    case 'array': return `a:${t.count}:${typeKey(t.elem)}`;
    case 'struct':
      // Named class types keep identity by name so recursive pointer graphs
      // stay equal even though their fields are populated in a later pass.
      if (t.identity) return `c:${t.name}`;
      return `s:${t.name}:${(t.fields || []).map(
        (f) => `${f.name}=${f.offset}:${typeKey(f.type)}`).join(',')}`;
    case 'func':
      return `f:${(t.params || []).map(typeKey).join(',')}->${typeKey(t.ret)}${t.varargs ? '...' : ''}`;
    default:
      // Enum constants are integer-sized but distinct for overload ranking.
      return t.enumName ? `e:${t.enumName}` : t.kind;
  }
}

/** @param {any} a @param {any} b */
export function sameType(a, b) {
  if (a === b) return true;
  return typeKey(a) === typeKey(b);
}

/** Size in bytes. Pointers and function references are word-sized. */
export function typeWidth(t) {
  if (!t) return 0;
  switch (t.kind) {
    case 'void': return 0;
    case 'i1': case 'i8': case 'u8': return 1;
    case 'i16': return 2;
    case 'i32': case 'f32': return 4;
    case 'i64': case 'u64': case 'f64': return 8;
    case 'ptr': case 'func': return 8;
    case 'array': return t.count * typeWidth(t.elem);
    case 'struct': return t.size ?? 0;
    default:
      throw new Error(`MIR: no width for type ${typeName(t)}`);
  }
}

/** Natural alignment in bytes (capped at the target word size). */
export function typeAlign(t) {
  if (!t) return 1;
  if (t.kind === 'struct') return t.align ?? 1;
  if (t.kind === 'array') return typeAlign(t.elem);
  return Math.max(1, Math.min(8, typeWidth(t)));
}

export function isVoid(t) { return !!t && t.kind === 'void'; }
export function isInt(t) { return !!t && /^[iu]\d+$/.test(t.kind); }
export function isFloat(t) { return !!t && (t.kind === 'f32' || t.kind === 'f64'); }
export function isPtr(t) { return !!t && t.kind === 'ptr'; }
export function isAggregate(t) { return !!t && (t.kind === 'array' || t.kind === 'struct'); }
export function pointee(t) {
  if (!isPtr(t)) throw new Error(`MIR: ${typeName(t)} is not a pointer`);
  return t.elem;
}

/** @param {any} t */
export function typeName(t) {
  if (!t) return '?';
  switch (t.kind) {
    case 'ptr': return `ptr<${typeName(t.elem)}>`;
    case 'array': return `${typeName(t.elem)}[${t.count}]`;
    case 'struct': return t.name || 'struct';
    case 'func':
      return `fn(${(t.params || []).map(typeName).join(', ')}) -> ${typeName(t.ret)}`;
    default: return t.kind;
  }
}

/** True when `t` can be used as a first-class MIR value. */
/**
 * Whether an integer-like type is interpreted as unsigned by comparisons,
 * division and widening.
 * @param {any} t
 * @returns {boolean}
 */
export function isUnsigned(t) {
  if (!t) return false;
  if (t.kind === 'u8' || t.kind === 'u64') return true;
  if (t.kind === 'i1') return true;
  if (t.kind === 'ptr' || t.kind === 'func') return true;
  return t.signed === false;
}

/**
 * Fields that a brace initializer actually initializes. Union members share
 * one offset; only the first member of each offset group is an initializer
 * slot, while the aliases stay addressable for field access.
 * @param {any} type
 * @returns {any[]}
 */
export function initializableFields(type) {
  const out = [];
  for (const f of type.fields || []) {
    if (f.name === '$vtable') continue;
    if (out.some((g) => g.offset === f.offset)) continue;
    out.push(f);
  }
  return out;
}

export function isValueType(t) {
  return !!t && !isVoid(t);
}
