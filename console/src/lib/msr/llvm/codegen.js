/**
 * MIR -> LLVM IR text generator.
 *
 * The shared MIR is already in SSA form with explicit allocas, so this module
 * is mostly a textual translation of the MIR op set into LLVM IR. Unsigned MIR
 * integer types keep their spelling side (`u8`/`u64` emit under `i#`; the
 * signedness lives in the op names: `sdiv` vs `udiv` and so on). Aggregates
 * are named (`%name = type ...`) so recursive pointer graphs stay
 * representable under LLVM's structural type rules.
 *
 * Contract:
 *   - every MIR `addr`/`funcaddr`/`const` folds into an inline LLVM operand
 *     (`@symbol`, or a literal), because LLVM has no SSA temporaries for symbol
 *     references or anonymous constants,
 *   - `phi` keeps its predecessor labels,
 *   - one textual statement per MIR instruction, so the emitted module
 *     round-trips through `lib/llvm/parse.js` unchanged.
 *
 * This module is portable and performs no I/O.
 */

import { MirCodegenError } from '../errors.js';
import { collectTypes, findEntry, typeKey } from '../mir/emit.js';
import {
  typeAlign, typeWidth, isFloat, isAggregate, isPtr, isVoid, pointee, typeName,
  initializableFields,
} from '../mir/types.js';
import { instructionType } from '../mir/ir.js';

/* ------------------------------------------------------------------ names */

/** Symbol body characters LLVM textual ids allow. @param {string} s */
function sanitizeBody(s) {
  const out = String(s).replace(/[^A-Za-z0-9$._-]/g, '_');
  return /^[A-Za-z$._-]/.test(out) ? out : `a${out}`;
}

/**
 * `@ident` or a quoted `"@..."` per LLVM textual id rules.
 * @param {string} name
 */
function symbol(name) {
  const s = String(name);
  if (/^[A-Za-z$._-][A-Za-z$._0-9-]*$/.test(s)) return `@${s}`;
  let body = '';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (ch === '"' || ch === '\\' || code < 0x20 || code > 0x7e) {
      body += `\\${code.toString(16).padStart(2, '0')}`;
    } else {
      body += ch;
    }
  }
  return `@"${body}"`;
}

/* ------------------------------------------------------------ type table  */

/**
 * LLVM has no structural aggregate types: each distinct aggregate field list
 * becomes one named `%type`. `order` streams first-use order for emission.
 */
class TypeTable {
  constructor() {
    /** @type {any[]} ordered struct types */
    this.order = [];
    /** @type {Map<string, string>} key -> textual name (without `%`) */
    this.names = new Map();
    this.next = 0;
  }

  /**
   * Named-type reference, registering the type on first use.
   * @param {any} t
   * @returns {string} e.g. `%Point`
   */
  ref(t) {
    const key = typeKey(t);
    let name = this.names.get(key);
    if (!name) {
      const base = sanitizeBody(t.name || 'anon');
      name = t.identity ? base : `${base}.${this.next++}`;
      while ([...this.names.values()].includes(name)) {
        name = `${base}.${this.next++}`;
      }
      this.names.set(key, name);
      this.order.push(t);
    }
    return `%${name}`;
  }
}

/** @param {any} t @returns {number} scalar/pointer bit width */
function widthOf(t) {
  switch (t.kind) {
    case 'i1': return 1;
    case 'i8': case 'u8': return 8;
    case 'i16': return 16;
    case 'i32': return 32;
    case 'i64': case 'u64': case 'ptr': case 'func': return 64;
    default: return 64;
  }
}

/**
 * LLVM textual grammar for one MIR type.
 * @param {any} t @param {any} types
 */
function mapType(t, types) {
  if (!t || isVoid(t)) return 'void';
  switch (t.kind) {
    case 'i1': case 'i8': case 'u8': case 'i16': case 'i32': case 'i64':
    case 'u64':
      return `i${widthOf(t)}`;
    case 'f32': return 'float';
    case 'f64': return 'double';
    case 'ptr':
      // Opaque pointers: the pointed-to type lives only in load/store/gep and
      // function signatures. (Typed-pointer syntax `i8*` is not accepted by
      // LLVM 15+.)
      return 'ptr';
    case 'array':
      return `[${t.count} x ${mapType(t.elem, types)}]`;
    case 'struct':
      return types.ref(t);
    case 'func':
      return `${mapType(t.ret, types)} (${(t.params || []).map(
        (p) => mapType(p, types)).join(', ')})`;
    default:
      throw new MirCodegenError(`llvm codegen: cannot map type ${typeName(t)}`);
  }
}

/* ------------------------------------------------------------ constants   */

/** LLVM `0x` textual hex float: f64 bit pattern, 16 hex digits */
function floatHex(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, Number(value) || 0, false);
  const bits = new DataView(buf).getBigUint64(0, false);
  return '0x' + bits.toString(16).padStart(16, '0');
}

/**
 * Inline text for one MIR scalar/pointer constant of that type.
 * @param {any} value @param {any} type
 */
function scalarConst(value, type) {
  if (isPtr(type)) return 'null';
  if (isFloat(type)) return floatHex(value ?? 0);
  if (type.kind === 'i1') return Number(value) ? 'true' : 'false';
  const v = BigInt(value ?? 0);
  if (type.kind.startsWith('u')) {
    return BigInt.asUintN(type.kind === 'u8' ? 8 : 64, v).toString();
  }
  return String(v);
}

/** Zero initializer syntax for `type`. @param {any} type */
function zeroOf(type) {
  if (isFloat(type)) return '0.000000e+00';
  if (isPtr(type)) return 'null';
  if (isAggregate(type)) return 'zeroinitializer';
  if (type.kind === 'i1') return 'false';
  return '0';
}

/** UTF-8 bytes of a JS string. @param {string} s @returns {Uint8Array} */
function utf8Bytes(s) {
  const out = [];
  for (const ch of String(s)) {
    let cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      cp -= 0x10000;
      out.push(
        0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * LLVM textual `c"..."` bytes literal truncated to one byte-per-slot storage.
 * Every byte outside `room` is a zero pad the LLVM parser adds itself.
 * @param {string} value @param {number} room byte capacity
 */
function bytesText(value, room) {
  const bytes = utf8Bytes(value);
  const kept = [...bytes.slice(0, Math.max(0, room - 1)), 0];
  return `c"${kept.map((b) => escapeByte(b)).join('')}"`;
}

/** One-byte escape for the textual bytes literal. @param {number} b */
function escapeByte(b) {
  if (b >= 0x20 && b <= 0x7e && b !== 0x22 && b !== 0x5c) {
    return String.fromCharCode(b);
  }
  return `\\${b.toString(16).padStart(2, '0')}`;
}

/**
 * Typed-position constant text (global initializers and nested arrays).
 * @param {any} init @param {any} type @param {any} types
 */
function constText(init, type, types) {
  if (!init || init.kind === 'zero') return zeroOf(type);
  switch (init.kind) {
    case 'int': case 'float':
      return scalarConst(init.value, type);
    case 'bytes': {
      // Byte-string slots are zero-padded to the array's byte count.
      return bytesText(String(init.value || ''), Math.max(1, type.count ?? 0));
    }
    case 'addr':
      return `ptr ${symbol(init.global)}`;
    case 'func':
      return `ptr ${symbol(init.name)}`;
    case 'array': {
      const out = (init.elems || []).map(
        (e) => constText(e, type.elem, types));
      return `[${type.count} x ${mapType(type.elem, types)}] [${out.join(', ')}]`;
    }
    case 'struct': {
      const fields = type.fields || [];
      const offsets = fields.map((f) => f.offset);
      if (new Set(offsets).size !== offsets.length) {
        // Union-style layout: LLVM stores that image byte-wise (see the
        // named-type emission in generateLLVM). Pointer/function references
        // cannot appear inside a byte image, so those fail loudly.
        const size = Math.max(1, type.size ?? 0);
        const raw = rawByteImage(init, type, size);
        if (!raw) {
          throw new MirCodegenError(
            `llvm codegen: ${typeName(type)} initializer references a ` +
            'pointer/function inside a union layout (not representable in ' +
            'LLVM byte-image form)');
        }
        const bytes = [...raw].map((b) => String(b)).join(', ');
        return `{ [${size} x i8] [${bytes}] }`;
      }
      return structInit(init, type, types);
    }
    default:
      throw new MirCodegenError(`llvm codegen: bad init '${init.kind}'`);
  }
}

/**
 * Structured (non-overlapping) initializer: LLVM's textual list covers every
 * field, while MIR covers only the first field of each offset. Vtable slots
 * and union alias copies stay zero-filled.
 * @param {any} init @param {any} type @param {any} types
 */
function structInit(init, type, types) {
  const slots = initializableFields(type);
  return `{ ${(type.fields || []).map((f) => {
    const k = slots.findIndex((x) => x.offset === f.offset);
    const e = k >= 0 ? (init.elems || [])[k] : null;
    return e ? constText(e, f.type, types) : zeroOf(f.type);
  }).join(', ')} }`;
}

/**
 * Flatten a MIR global initializer into `width` little-endian bytes.
 * Returns null when the initializer holds a pointer/function reference that
 * LLVM cannot express as raw bytes.
 * @param {any} init @param {any} type @param {number} width
 * @returns {Uint8Array|null}
 */
function rawByteImage(init, type, width) {
  const buf = new Uint8Array(width);
  const write = (v, off) => {
    const len = Math.min(8, width - off);
    for (let i = 0; i < len; i++) {
      buf[off + i] = Number((v >> BigInt(8 * i)) & 0xffn);
    }
  };
  const fill = (init, type, off) => {
    const kind = init?.kind ?? 'zero';
    switch (kind) {
      case 'zero': return true;
      case 'int': {
        if (!isIntType(type)) return false;
        write(BigInt.asUintN(typeWidth(type) * 8, BigInt(init.value ?? 0)), off);
        return true;
      }
      case 'float': {
        const view = new DataView(new ArrayBuffer(8));
        view.setFloat64(0, Number(init.value ?? 0), true);
        for (let i = 0; i < Math.min(typeWidth(type), 8); i++) {
          buf[off + i] = view.getUint8(i);
        }
        return true;
      }
      case 'bytes': {
        const bytes = utf8Bytes(String(init.value || ''));
        const n = Math.min(bytes.length, Math.max(0, width - off));
        for (let i = 0; i < n; i++) buf[off + i] = bytes[i];
        return true;
      }
      case 'addr': case 'func':
        return false;
      case 'array': {
        const step = type.elem ? typeWidth(type.elem) : 1;
        return (init.elems || []).every(
          (e, i) => fill(e, type.elem, off + i * step));
      }
      case 'struct': {
        const slots = initializableFields(type);
        return slots.every(
          (f, i) => fill((init.elems || [])[i], f.type, off + f.offset));
      }
      default:
        return false;
    }
  };
  return fill(init, type, 0) ? buf : null;
}

/** @param {any} t */
function isIntType(t) {
  return !!t && /^[iu]\d+$/.test(t.kind);
}

/* ---------------------------------------------------------------- entities */

/**
 * Compile one lowered MIR module into LLVM IR text.
 * @param {any} module verified MIR module
 * @param {{entryName?: string}} [opts]
 */
export function generateLLVM(module, opts = {}) {
  const types = new TypeTable();
  for (const t of collectTypes(module)) types.ref(t);

  const entry = findEntry(module, opts.entryName);

  /** @type {string[]} */
  const out = [];
  /** @param {string} s */
  const push = (s) => out.push(s);

  push(`; generated by msr: ${module.name || 'module'}`);
  push(`; target: ${module.target?.arch ?? '?'} w${module.target?.wordBits}` +
    ` p${module.target?.pointerBits} ${module.target?.endian}`);
  push('; opaque-pointer syntax; aggregate types stream first.');
  if (module.init) {
    push(`; module init @${module.init} runs before entry (msr runtime); ` +
      'IR consumers must call it explicitly.');
  }
  push('');

  for (const t of types.order) {
    const fields = t.fields || [];
    const offsets = fields.map((f) => f.offset);
    const overlapping = new Set(offsets).size !== offsets.length;
    let inner;
    if (overlapping) {
      // LLVM has no union layouts: overlapping alias fields flatten into a
      // raw byte image of the MIR layout. Loads and stores of the struct stay
      // byte-compatible through their single named type.
      inner = `[${Math.max(1, t.size ?? 0)} x i8]`;
    } else {
      inner = fields.map((f) => mapType(f.type, types)).join(', ');
    }
    // Packed MIR layouts are <{...}>; LLVM natural layouts are {...}.
    const braces = t.packed && !overlapping ? '<{ %b }>' : '{ %b }';
    push(`${types.ref(t)} = type ${braces.replace('%b', inner)}`);
  }
  if (types.order.length) push('');

  for (const g of module.globals || []) emitGlobal(g, types, push);
  if (module.globals?.length) push('');

  for (const d of module.declares || []) {
    const params = d.params.map((p) => mapType(p, types));
    if (d.varargs) params.push('...');
    push(`declare ${mapType(d.retType, types)} ${symbol(d.name)}(` +
      `${params.join(', ')})`);
  }
  push('');
  push(`; entry ${symbol(entry.name)}`);
  push('');
  const declares = new Map((module.declares || []).map((d) => [d.name, d]));
  for (const fn of module.functions) emitFunction(fn, types, push, declares);
  push('');

  return {
    llvm: out.join('\n') + '\n',
    module,
    entryName: entry.name,
    functions: (module.functions || []).map((f) => f.name),
    strings: (module.globals || []).filter((g) => g.kind === 'bytes').length,
  };
}

/**
 * Emit one global storage slot.
 * @param {any} g @param {any} types @param {(s: string) => void} push
 */
function emitGlobal(g, types, push) {
  const kw = g.kind === 'constant' ? 'constant' : 'global';
  let ty = mapType(g.type, types);

  if (g.external || g.linkage === 'external') {
    push(`@${body(g.name)} = external ${kw} ${ty}`);
    return;
  }
  let init;
  if (g.kind === 'bytes' && typeof g.bytes === 'string') {
    const length = g.count ?? (typeWidth(g.type) || g.bytes.length + 1);
    // String slots print their own `[N x i8]` type even when the MIR slot
    // carries a scalar `i8` type with the byte count beside it.
    ty = `[${length} x i8]`;
    init = bytesText(g.bytes, length);
  } else if (g.init) {
    init = constText(g.init, g.type, types);
  } else {
    init = zeroOf(g.type);
  }
  push(`@${body(g.name)} = ${kw} ${ty} ${init}, align ${typeAlign(g.type)}`);
}

/** Unquoted symbol body (already known safe in most callers). */
function body(name) {
  return symbol(String(name)).slice(1);
}

/* ------------------------------------------------------------- functions  */

/** Per-function emission state. @param {any} fn @param {any} types @param {Map<string, any>} declares */
function makeContext(fn, types, declares) {
  /** @type {Map<string, any>} */
  const defTypes = new Map();
  /** @type {Map<string, any>} */
  const defs = new Map();
  for (const p of fn.params || []) defTypes.set(p.id, p.type);
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      const t = instructionType(ins);
      defTypes.set(ins.id, t);
      defs.set(ins.id, ins);
    }
  }
  // LLVM textual labels must not collide with local value names. All MIR ids
  // are `%<digits>`/`%argN`, and block labels are mapped in one namespace.
  const labels = new Map();
  const used = new Set((fn.params || []).map((p) => p.id.slice(1)));
  let next = 0;
  for (const b of fn.blocks) {
    const clean = sanitizeBody(b.label);
    let name = /^[A-Za-z$._-][A-Za-z0-9$._-]*$/.test(b.label) && !used.has(clean)
      ? clean : `bb${next++}`;
    while (used.has(name)) name = `bb${next++}`;
    labels.set(b.label, name);
    used.add(name);
  }
  // LLVM textual IR requires unnamed temporaries to be numbered strictly in
  // order of appearance. MIR's entry-block alloca splicing breaks that, so
  // every defined value gets its LLVM name in textual emission order (block
  // list order first, then instruction order).
  const names = new Map();
  let tmp = 0;
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      if (ins.op === 'addr' || ins.op === 'funcaddr' || ins.op === 'const') {
        continue; // folded into inline operands, never a textual definition
      }
      const t = instructionType(ins);
      if (t && !isVoid(t)) names.set(ins.id, `%${tmp++}`);
    }
  }
  return { fn, types, defTypes, defs, labels, declares, names };
}

/**
 * Mapped LLVM textual name for a defined MIR value id.
 * @param {string} id @param {any} ctx
 */
function nameOf(id, ctx) {
  const n = ctx.names.get(id);
  if (n === undefined) {
    throw new MirCodegenError(`llvm codegen: value ${id} has no textual slot`, ctx.fn);
  }
  return n;
}

/** @param {string} label @param {any} ctx */
function labelOf(label, ctx) {
  const name = ctx.labels.get(label);
  if (!name) {
    throw new MirCodegenError(`llvm codegen: unknown block '${label}'`, ctx.fn);
  }
  return name;
}

/**
 * LLVM operand text for a MIR value id: symbol refs and constants inline.
 * @param {string} id @param {any} ctx
 */
function val(id, ctx) {
  const ins = ctx.defs.get(id);
  if (!ins) {
    // Parameter ids name themselves; anything else is verifier-rejected.
    return id.startsWith('%arg') ? id : ctx.names.get(id) || id;
  }
  switch (ins.op) {
    case 'addr': return symbol(ins.global);
    case 'funcaddr': return symbol(ins.func);
    case 'const': return scalarConst(ins.value, ins.type);
    default: return ctx.names.get(id) || id;
  }
}

/**
 * Emit one function definition.
 * @param {any} fn @param {any} types @param {(s: string) => void} push
 */
function emitFunction(fn, types, push, declares) {
  const ctx = makeContext(fn, types, declares);
  const params = (fn.params || []).map(
    (p) => `${mapType(p.type, types)} ${p.id}`);
  push(`define ${mapType(fn.retType, types)} ${symbol(fn.name)}(` +
    `${params.join(', ')}) {`);
  for (const b of fn.blocks) {
    push(`${ctx.labels.get(b.label)}:`);
    for (const ins of b.instrs) emitInstruction(ins, ctx, push);
    emitTerminator(b.term, ctx, push);
  }
  push('}');
  push('');
}

/**
 * Emit one straight-line MIR instruction.
 * @param {any} ins @param {any} ctx @param {(s: string) => void} push
 */
function emitInstruction(ins, ctx, push) {
  const { types } = ctx;
  const id = ins.id;
  switch (ins.op) {
    case 'addr': case 'funcaddr': case 'const':
      // Inline operand envelope values: folded into uses via `val()`.
      return;
    case 'store':
      push(`  store ${mapType(storeType(ins, ctx), types)} ${val(ins.value, ctx)}, ptr ${val(ins.ptr, ctx)}, align ${typeAlign(storeType(ins, ctx))}`);
      return;
    case 'alloca':
      push(`  ${nameOf(ins.id, ctx)} = alloca ${mapType(ins.type, types)}, align ${typeAlign(ins.type)}`);
      return;
    case 'load':
      push(`  ${nameOf(ins.id, ctx)} = load ${mapType(ins.type, types)}, ptr ${val(ins.ptr, ctx)}, align ${typeAlign(ins.type)}`);
      return;
    case 'binop':
      push(`  ${nameOf(ins.id, ctx)} = ${ins.binop} ${mapType(ins.type, types)} ${val(ins.left, ctx)}, ${val(ins.right, ctx)}`);
      return;
    case 'unop':
      emitUnop(ins, ctx, push);
      return;
    case 'icmp':
      push(`  ${nameOf(ins.id, ctx)} = icmp ${ins.pred} ${mapType(operandType(ins.left, ctx), types)} ${val(ins.left, ctx)}, ${val(ins.right, ctx)}`);
      return;
    case 'fcmp':
      push(`  ${nameOf(ins.id, ctx)} = fcmp ${ins.pred} ${mapType(operandType(ins.left, ctx), types)} ${val(ins.left, ctx)}, ${val(ins.right, ctx)}`);
      return;
    case 'cast':
      push(`  ${nameOf(ins.id, ctx)} = ${ins.cast} ${mapType(ins.from, types)} ${val(ins.value, ctx)} to ${mapType(ins.to, types)}`);
      return;
    case 'gep':
      push(`  ${nameOf(ins.id, ctx)} = getelementptr ${mapType(ins.elemType, types)}, ptr ${val(ins.base, ctx)}, ${mapType(operandType(ins.index, ctx), types)} ${val(ins.index, ctx)}`);
      return;
    case 'call':
      emitCall(ins, ctx, push);
      return;
    case 'phi': {
      const incoming = (ins.incoming || []).map(
        (x) => `[ ${val(x.value, ctx)}, %${labelOf(x.block, ctx)} ]`);
      push(`  ${nameOf(ins.id, ctx)} = phi ${mapType(ins.type, types)} ${incoming.join(', ')}`);
      return;
    }
    case 'select': {
      const t = mapType(ins.type, types);
      push(`  ${nameOf(ins.id, ctx)} = select i1 ${val(ins.cond, ctx)}, ${t} ${val(ins.left, ctx)}, ${t} ${val(ins.right, ctx)}`);
      return;
    }
    default:
      throw new MirCodegenError(
        `llvm codegen: unhandled instruction '${ins.op}'`, ctx.fn);
  }
}

/** @param {any} ins @param {any} ctx @param {(s: string) => void} push */
function emitUnop(ins, ctx, push) {
  const { types } = ctx;
  const t = mapType(ins.type, types);
  const x = val(ins.operand, ctx);
  if (ins.unop === 'neg') {
    // LLVM has no `neg`: subtract from zero (or fneg for floats).
    push(isFloat(ins.type)
      ? `  ${nameOf(ins.id, ctx)} = fneg ${t} ${x}`
      : `  ${nameOf(ins.id, ctx)} = sub ${t} 0, ${x}`);
    return;
  }
  // `not` is XOR with all ones.
  const one = ins.type.kind === 'i1' ? 'true' : '-1';
  push(`  ${nameOf(ins.id, ctx)} = xor ${t} ${x}, ${one}`);
}

/** @param {any} ins @param {any} ctx @param {(s: string) => void} push */
function emitCall(ins, ctx, push) {
  const { types } = ctx;
  const ret = mapType(ins.retType, types);
  const args = (ins.args || [])
    .map((a, i) => argText(a, ins, i, ctx));
  const callee = ins.calleeValue
    ? `ptr ${val(ins.calleeValue, ctx)}`
    : symbol(ins.callee);
  push(ins.retType.kind === 'void'
    ? `  call ${ret} ${callee}(${args.join(', ')})`
    : `  ${nameOf(ins.id, ctx)} = call ${ret} ${callee}(${args.join(', ')})`);
}

/**
 * Typed operand for a call argument. Fixed parameters take their declared
 * types; variadic position arguments take the value's own type.
 * @param {string} a @param {any} ins @param {number} i @param {any} ctx
 */
function argText(a, ins, i, ctx) {
  const { types } = ctx;
  // Fixed parameters take their declared type; variadic positions take the
  // value's own type.
  const declared = !ins.calleeValue ? ctx.declares.get(ins.callee) : null;
  const sig = (declared && declared.params && declared.params[i]) ||
    ctx.defTypes.get(a);
  if (!sig) {
    throw new MirCodegenError(
      `llvm codegen: no type for call argument ${i}`, ctx.fn);
  }
  return `${mapType(sig, types)} ${val(a, ctx)}`;
}

/** @param {string} id @param {any} ctx */
function operandType(id, ctx) {
  const t = ctx.defTypes.get(id);
  if (!t) throw new MirCodegenError(`llvm codegen: no type for ${id}`, ctx.fn);
  return t;
}

/** Store's type is its pointee. @param {any} ins @param {any} ctx */
function storeType(ins, ctx) {
  return pointee(operandType(ins.ptr, ctx));
}

/**
 * Emit one terminator.
 * @param {any} term @param {any} ctx @param {(s: string) => void} push
 */
function emitTerminator(term, ctx, push) {
  switch (term.op) {
    case 'br':
      push(`  br label %${labelOf(term.target, ctx)}`);
      return;
    case 'condbr':
      push(`  br i1 ${val(term.cond, ctx)}, label %${labelOf(term.then, ctx)}, label %${labelOf(term.else, ctx)}`);
      return;
    case 'ret':
      push(term.value
        ? `  ret ${mapType(ctx.fn.retType, ctx.types)} ${val(term.value, ctx)}`
        : '  ret void');
      return;
    case 'unreachable':
      push('  unreachable');
      return;
    default:
      throw new MirCodegenError(
        `llvm codegen: unknown terminator '${term.op}'`, ctx.fn);
  }
}
