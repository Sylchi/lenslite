/**
 * MIR -> PTX text generator.
 *
 * MIR integer values are 64-bit slots in the native back ends: narrow loads
 * sign- or zero-extend, narrow stores truncate, arithmetic runs on the full
 * register. The PTX emitter keeps the same model: every integer/pointer value
 * lives in a `.b64` virtual register, while floats use `.f32`/`.f64`.
 *
 * Pointers are generic 64-bit addresses. `alloca` slots become `.local`
 * storage converted with `cvta.local.u64`; globals and functions are addressed
 * with `mov.u64`. This is the same "one generic address space" model MIR uses,
 * so `gep`, calls and casts stay plain 64-bit arithmetic.
 *
 * Unsupported constructs fail with a `MirCodegenError` naming the instruction:
 * aggregate loads/stores, floating remainder, variadic calls and indirect
 * calls are not representable in PTX without a device runtime.
 *
 * This module is portable and performs no I/O.
 */

import { MirCodegenError } from '../errors.js';
import { findEntry } from '../mir/emit.js';
import { flattenInitializer } from '../mir/initdata.js';
import {
  typeAlign, typeWidth, isAggregate, isFloat, isPtr, isVoid, typeName,
} from '../mir/types.js';
import { instructionType } from '../mir/ir.js';

const VERSION = '7.0';
const TARGET = 'sm_70';

/* ------------------------------------------------------------------ names */

/** PTX identifiers are `[A-Za-z_$][A-Za-z0-9_$]*`. @param {string} name */
function sanitize(name) {
  const out = String(name).replace(/[^A-Za-z0-9_$]/g, '_');
  return /^[A-Za-z_$]/.test(out) ? out : `a${out}`;
}

/** @param {string} label */
function labelName(label) {
  return `.L_${sanitize(label)}`;
}

/** @param {any} t */
function isSigned(t) {
  return !!t && /^i\d+$/.test(t.kind);
}

/** @param {any} t @returns {number} */
function scalarBits(t) {
  if (!t) return 64;
  if (isPtr(t) || t.kind === 'func' || t.kind === 'i64' || t.kind === 'u64') return 64;
  if (t.kind === 'f64') return 64;
  if (t.kind === 'f32') return 32;
  if (t.kind === 'i32') return 32;
  if (t.kind === 'i16') return 16;
  if (t.kind === 'i8' || t.kind === 'u8' || t.kind === 'i1') return 8;
  return 64;
}

/** PTX `.param`/`ld.param`/`st.param` type for one MIR value type. @param {any} t */
function paramType(t) {
  if (t && t.kind === 'f32') return '.f32';
  if (t && t.kind === 'f64') return '.f64';
  return '.b64';
}

/* ------------------------------------------------------------ registers  */

const TEMP_B64 = 8;
const TEMP_B32 = 4;
const TEMP_U16 = 4;

/** Per-function emission state. @param {any} fn @param {Map<string, any>} declares */
function makeContext(fn, declares) {
  /** @type {Map<string, any>} */
  const defs = new Map();
  /** @type {Map<string, any>} */
  const types = new Map();
  /** @type {Map<string, {kind: 'b64'|'f32'|'f64', name: string}>} */
  const regs = new Map();

  const params = fn.params || [];
  for (const p of params) {
    types.set(p.id, p.type);
  }
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      if (!ins.id) continue;
      const t = instructionType(ins);
      if (!t || isVoid(t)) continue;
      types.set(ins.id, t);
      defs.set(ins.id, ins);
    }
  }

  let b64 = 0;
  let f32 = 0;
  let f64 = 0;
  for (const [id, t] of types) {
    if (t && t.kind === 'f32') {
      regs.set(id, { kind: 'f32', name: `%f${f32++}` });
    } else if (t && t.kind === 'f64') {
      regs.set(id, { kind: 'f64', name: `%fd${f64++}` });
    } else {
      regs.set(id, { kind: 'b64', name: `%rd${b64++}` });
    }
  }

  // Edge copies and address arithmetic share a small scratch pool. The
  // emitter never needs more than one live scratch at a time per kind.
  let tempUses = 0;
  const temp64 = () => `%rd${b64 + (tempUses++ % TEMP_B64)}`;
  const tempB32 = () => `%rwt${tempUses++ % TEMP_B32}`;
  const tempU16 = () => `%rs${tempUses++ % TEMP_U16}`;

  // Predicate registers: one per comparison/conditional plus a few scratches.
  let preds = 0;
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      if (ins.op === 'icmp' || ins.op === 'fcmp' || ins.op === 'select') preds++;
    }
    if (b.term && b.term.op === 'condbr') preds++;
  }
  preds += 4;
  let predUse = 0;
  const pred = () => `%p${predUse++ % preds}`;

  // Alloca slots.
  /** @type {Map<string, string>} */
  const slots = new Map();
  let slotIndex = 0;
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      if (ins.op === 'alloca') slots.set(ins.id, `__msr_slot_${slotIndex++}`);
    }
  }

  /** @type {Map<string, any[]>} */
  const phis = new Map();
  for (const b of fn.blocks) {
    phis.set(b.label, b.instrs.filter((ins) => ins.op === 'phi'));
  }

  return {
    fn, defs, types, regs, slots, phis, declares,
    b64Count: b64, f32Count: f32, f64Count: f64, predCount: preds,
    callIndex: 0,
    temp64, tempB32, tempU16, pred,
  };
}

/** @param {string} id @param {any} ctx */
function regOf(id, ctx) {
  const r = ctx.regs.get(id);
  if (!r) throw new MirCodegenError(`ptx codegen: no register for ${id}`, ctx.fn);
  return r.name;
}

/** @param {string} id @param {any} ctx */
function typeOf(id, ctx) {
  const t = ctx.types.get(id);
  if (!t) throw new MirCodegenError(`ptx codegen: no type for ${id}`, ctx.fn);
  return t;
}

/* ------------------------------------------------------------- constants */

/** @param {any} value @param {any} type */
function intConst(value, type) {
  if (type && isPtr(type)) return '0';
  const bits = BigInt.asUintN(64, BigInt(value ?? 0));
  return `0x${bits.toString(16)}`;
}

/** @param {any} value @returns {string} */
function f64Const(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, Number(value) || 0, false);
  const bits = new DataView(buf).getBigUint64(0, false);
  return `0d${bits.toString(16).padStart(16, '0')}`;
}

/** @param {any} value @returns {string} */
function f32Const(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, Number(value) || 0, false);
  const bits = new DataView(buf).getUint32(0, false);
  return `0f${bits.toString(16).padStart(8, '0')}`;
}

/* -------------------------------------------------------------- globals  */

/** @param {any} g @param {(s: string) => void} push */
function emitGlobal(g, push) {
  const name = sanitize(g.name);
  const align = Math.max(1, typeAlign(g.type));
  if (g.external || g.linkage === 'external') {
    push(`.extern .global .align ${align} .b8 ${name}[${Math.max(1, typeWidth(g.type))}];`);
    return;
  }
  const width = g.kind === 'bytes'
    ? Math.max(1, g.count ?? (typeWidth(g.type) || String(g.bytes || '').length + 1))
    : Math.max(1, typeWidth(g.type));
  const bytes = flattenInitializer(
    g.kind === 'bytes' ? { kind: 'bytes', value: g.bytes || '' } : g.init,
    g.type, width, 'ptx');
  const list = [...bytes].join(', ');
  push(`.global .align ${align} .b8 ${name}[${width}] = { ${list} };`);
}

/* ------------------------------------------------------------ functions  */

/** @param {any} t */
function regDecl(suffix, count, prefix) {
  return count > 0 ? `.reg ${suffix} ${prefix}<${count}>;` : null;
}

/** PTX sign/zero extension of a 64-bit register from `bits`. @param {string} dst @param {string} src @param {number} bits @param {boolean} signed */
function narrow(dst, src, bits, signed) {
  if (bits >= 64) return [`mov.b64 ${dst}, ${src};`];
  const shift = 64 - bits;
  if (!signed) {
    const mask = ((1n << BigInt(bits)) - 1n).toString(16);
    return [`and.b64 ${dst}, ${src}, 0x${mask};`];
  }
  return [
    `shl.b64 ${dst}, ${src}, ${shift};`,
    `shr.s64 ${dst}, ${dst}, ${shift};`,
  ];
}

/**
 * Emit one function definition.
 * @param {any} fn @param {boolean} isEntry @param {boolean} hasBody
 * @param {(s: string) => void} push @param {Map<string, any>} declares
 */
function emitFunction(fn, isEntry, hasBody, push, declares) {
  const ctx = makeContext(fn, declares);
  const params = fn.params || [];
  const ret = fn.retType;
  const retParam = !isEntry && ret && !isVoid(ret) ? 'retval' : null;

  const paramList = params.map(
    (p, i) => `.param ${paramType(p.type)} p${i}`).join(', ');
  if (hasBody) {
    push('');
    if (isEntry) {
      push(`.visible .entry ${sanitize(fn.name)}(${paramList}) {`);
    } else {
      const head = retParam ? `(.param ${paramType(ret)} ${retParam}) ` : '';
      push(`.visible .func ${head}${sanitize(fn.name)}(${paramList}) {`);
    }
  } else {
    const head = retParam ? `(.param ${paramType(ret)} ${retParam}) ` : '';
    push(`.extern .func ${head}${sanitize(fn.name)}(${paramList});`);
    return;
  }

  for (const line of [
    regDecl('.b64', ctx.b64Count + TEMP_B64, '%rd'),
    regDecl('.b32', TEMP_B32, '%rwt'),
    regDecl('.u16', TEMP_U16, '%rs'),
    regDecl('.f32', ctx.f32Count, '%f'),
    regDecl('.f64', ctx.f64Count, '%fd'),
    regDecl('.pred', ctx.predCount, '%p'),
  ]) {
    if (line) push(`  ${line}`);
  }
  for (const [id, slot] of ctx.slots) {
    const t = ctx.defs.get(id)?.type || { kind: 'i8' };
    const size = Math.max(1, typeWidth(t));
    push(`  .local .align ${Math.max(1, typeAlign(t))} .b8 ${slot}[${size}];`);
  }

  // Kernel/device parameters arrive in the param space.
  params.forEach((p, i) => {
    const r = regOf(p.id, ctx);
    push(`  ld.param${paramType(p.type)} ${r}, [p${i}];`);
  });

  for (const b of fn.blocks) {
    push(`${labelName(b.label)}:`);
    for (const ins of b.instrs) emitInstruction(ins, ctx, push);
    emitTerminator(b, ctx, retParam, push);
  }

  push('}');
}

/**
 * Emit one straight-line MIR instruction.
 * @param {any} ins @param {any} ctx @param {(s: string) => void} push
 */
function emitInstruction(ins, ctx, push) {
  const dst = ins.id ? regOf(ins.id, ctx) : null;
  switch (ins.op) {
    case 'const': {
      if (isFloat(ins.type)) {
        push(`  mov.${ins.type.kind} ${dst}, ${ins.type.kind === 'f64'
          ? f64Const(ins.value) : f32Const(ins.value)};`);
      } else {
        push(`  mov.u64 ${dst}, ${intConst(ins.value, ins.type)};`);
      }
      return;
    }
    case 'addr':
      push(`  mov.u64 ${dst}, ${sanitize(ins.global)};`);
      return;
    case 'funcaddr':
      push(`  mov.u64 ${dst}, ${sanitize(ins.func)};`);
      return;
    case 'alloca': {
      const slot = ctx.slots.get(ins.id);
      if (!slot) throw new MirCodegenError('ptx codegen: alloca without slot', ctx.fn);
      push(`  cvta.local.u64 ${dst}, ${slot};`);
      return;
    }
    case 'load': {
      if (isAggregate(ins.type)) {
        throw new MirCodegenError(
          `ptx codegen: load of aggregate ${typeName(ins.type)}`, ctx.fn);
      }
      const ptr = regOf(ins.ptr, ctx);
      if (isFloat(ins.type)) {
        push(`  ld.${ins.type.kind} ${dst}, [${ptr}];`);
        return;
      }
      const bits = scalarBits(ins.type);
      if (bits === 64) {
        push(`  ld.u64 ${dst}, [${ptr}];`);
        return;
      }
      const narrowReg = bits <= 16 ? ctx.tempU16() : ctx.tempB32();
      push(`  ld.u${bits} ${narrowReg}, [${ptr}];`);
      push(`  cvt.u64.${bits <= 16 ? 'u16' : 'u32'} ${dst}, ${narrowReg};`);
      if (isSigned(ins.type)) {
        for (const line of narrow(dst, dst, bits, true)) push(`  ${line}`);
      }
      return;
    }
    case 'store': {
      const vt = typeOf(ins.value, ctx);
      if (isAggregate(vt)) {
        throw new MirCodegenError(
          `ptx codegen: store of aggregate ${typeName(vt)}`, ctx.fn);
      }
      const ptr = regOf(ins.ptr, ctx);
      const val = regOf(ins.value, ctx);
      if (isFloat(vt)) {
        push(`  st.${vt.kind} [${ptr}], ${val};`);
        return;
      }
      const bits = scalarBits(vt);
      if (bits === 64) {
        push(`  st.u64 [${ptr}], ${val};`);
        return;
      }
      const narrowReg = bits <= 16 ? ctx.tempU16() : ctx.tempB32();
      push(`  cvt.${bits <= 16 ? 'u16' : 'u32'}.u64 ${narrowReg}, ${val};`);
      push(`  st.${bits === 8 ? 'u8' : bits === 16 ? 'u16' : 'u32'} ` +
        `[${ptr}], ${narrowReg};`);
      return;
    }
    case 'gep': {
      const base = regOf(ins.base, ctx);
      const index = regOf(ins.index, ctx);
      const stride = Math.max(1, typeWidth(ins.elemType));
      if (stride === 1) {
        push(`  add.u64 ${dst}, ${base}, ${index};`);
      } else if ((stride & (stride - 1)) === 0) {
        let sh = 0;
        while ((1 << sh) < stride) sh++;
        const off = ctx.temp64();
        push(`  shl.b64 ${off}, ${index}, ${sh};`);
        push(`  add.u64 ${dst}, ${base}, ${off};`);
      } else {
        const off = ctx.temp64();
        push(`  mul.lo.u64 ${off}, ${index}, ${stride};`);
        push(`  add.u64 ${dst}, ${base}, ${off};`);
      }
      return;
    }
    case 'binop':
      emitBinop(ins, ctx, dst, push);
      return;
    case 'unop':
      emitUnop(ins, ctx, dst, push);
      return;
    case 'icmp':
      emitCompare(ins, ctx, dst, false, push);
      return;
    case 'fcmp':
      emitCompare(ins, ctx, dst, true, push);
      return;
    case 'cast':
      emitCast(ins, ctx, dst, push);
      return;
    case 'call':
      emitCall(ins, ctx, push);
      return;
    case 'select': {
      const cond = regOf(ins.cond, ctx);
      const p = ctx.pred();
      push(`  setp.ne.u64 ${p}, ${cond}, 0;`);
      const suffix = isFloat(ins.type) ? ins.type.kind : 'b64';
      push(`  selp.${suffix} ${dst}, ${regOf(ins.left, ctx)}, ` +
        `${regOf(ins.right, ctx)}, ${p};`);
      return;
    }
    case 'phi':
      // Materialized on each incoming edge by emitTerminator.
      return;
    default:
      throw new MirCodegenError(
        `ptx codegen: unhandled instruction '${ins.op}'`, ctx.fn);
  }
}

/** @param {any} ins @param {any} ctx @param {string} dst @param {(s: string) => void} push */
function emitBinop(ins, ctx, dst, push) {
  const type = ins.type;
  const left = regOf(ins.left, ctx);
  const right = regOf(ins.right, ctx);
  if (isFloat(type)) {
    const suffix = type.kind;
    switch (ins.binop) {
      case 'add': push(`  add.${suffix} ${dst}, ${left}, ${right};`); return;
      case 'sub': push(`  sub.${suffix} ${dst}, ${left}, ${right};`); return;
      case 'mul': push(`  mul.${suffix} ${dst}, ${left}, ${right};`); return;
      case 'fdiv': push(`  div.${suffix} ${dst}, ${left}, ${right};`); return;
      default:
        throw new MirCodegenError(
          `ptx codegen: unsupported float binop '${ins.binop}'`, ctx.fn);
    }
  }
  const s = isSigned(type) ? 's' : 'u';
  switch (ins.binop) {
    case 'add': push(`  add.${s}64 ${dst}, ${left}, ${right};`); return;
    case 'sub': push(`  sub.${s}64 ${dst}, ${left}, ${right};`); return;
    case 'mul': push(`  mul.lo.${s}64 ${dst}, ${left}, ${right};`); return;
    case 'sdiv': push(`  div.s64 ${dst}, ${left}, ${right};`); return;
    case 'udiv': push(`  div.u64 ${dst}, ${left}, ${right};`); return;
    case 'srem': push(`  rem.s64 ${dst}, ${left}, ${right};`); return;
    case 'urem': push(`  rem.u64 ${dst}, ${left}, ${right};`); return;
    case 'shl': push(`  shl.b64 ${dst}, ${left}, ${right};`); return;
    case 'ashr': push(`  shr.s64 ${dst}, ${left}, ${right};`); return;
    case 'lshr': push(`  shr.u64 ${dst}, ${left}, ${right};`); return;
    case 'and': push(`  and.b64 ${dst}, ${left}, ${right};`); return;
    case 'or': push(`  or.b64 ${dst}, ${left}, ${right};`); return;
    case 'xor': push(`  xor.b64 ${dst}, ${left}, ${right};`); return;
    default:
      throw new MirCodegenError(
        `ptx codegen: unsupported binop '${ins.binop}'`, ctx.fn);
  }
}

/** @param {any} ins @param {any} ctx @param {string} dst @param {(s: string) => void} push */
function emitUnop(ins, ctx, dst, push) {
  const src = regOf(ins.operand, ctx);
  if (ins.unop === 'neg') {
    push(isFloat(ins.type)
      ? `  neg.${ins.type.kind} ${dst}, ${src};`
      : `  neg.s64 ${dst}, ${src};`);
    return;
  }
  if (ins.unop === 'not') {
    push(`  not.b64 ${dst}, ${src};`);
    return;
  }
  throw new MirCodegenError(
    `ptx codegen: unsupported unop '${ins.unop}'`, ctx.fn);
}

/** @param {any} ins @param {any} ctx @param {string} dst @param {boolean} float @param {(s: string) => void} push */
function emitCompare(ins, ctx, dst, float, push) {
  const left = regOf(ins.left, ctx);
  const right = regOf(ins.right, ctx);
  const p = ctx.pred();
  const cmp = float
    ? ({ oeq: 'eq', one: 'ne', olt: 'lt', ole: 'le', ogt: 'gt', oge: 'ge',
        ord: 'num', uno: 'nan' })[ins.pred]
    : ({ eq: 'eq', ne: 'ne', slt: 'lt', sle: 'le', sgt: 'gt', sge: 'ge',
        ult: 'lt', ule: 'le', ugt: 'gt', uge: 'ge' })[ins.pred];
  if (!cmp) {
    throw new MirCodegenError(
      `ptx codegen: unsupported ${float ? 'fcmp' : 'icmp'} predicate '${ins.pred}'`,
      ctx.fn);
  }
  const type = float
    ? ins.left && typeOf(ins.left, ctx).kind
    : (isSigned(typeOf(ins.left, ctx)) ? 's64' : 'u64');
  push(`  setp.${cmp}.${type} ${p}, ${left}, ${right};`);
  push(`  selp.b64 ${dst}, 1, 0, ${p};`);
}

/** @param {any} ins @param {any} ctx @param {string} dst @param {(s: string) => void} push */
function emitCast(ins, ctx, dst, push) {
  const src = regOf(ins.value, ctx);
  const from = ins.from;
  const to = ins.to;
  const fromFloat = isFloat(from);
  const toFloat = isFloat(to);

  switch (ins.cast) {
    case 'bitcast':
      if (fromFloat && toFloat) {
        if (from.kind === to.kind) push(`  mov.b${scalarBits(to)} ${dst}, ${src};`);
        else if (to.kind === 'f64') push(`  cvt.f64.f32 ${dst}, ${src};`);
        else push(`  cvt.f32.f64 ${dst}, ${src};`);
      } else if (fromFloat !== toFloat) {
        if (fromFloat) {
          if (from.kind === 'f64') push(`  mov.b64 ${dst}, ${src};`);
          else {
            const t = ctx.tempB32();
            push(`  mov.b32 ${t}, ${src};`);
            push(`  cvt.u64.u32 ${dst}, ${t};`);
          }
        } else if (to.kind === 'f64') {
          push(`  mov.b64 ${dst}, ${src};`);
        } else {
          const t = ctx.tempB32();
          push(`  cvt.u32.u64 ${t}, ${src};`);
          push(`  mov.b32 ${dst}, ${t};`);
        }
      } else {
        push(`  mov.b64 ${dst}, ${src};`);
      }
      return;
    case 'trunc':
      for (const line of narrow(dst, src, scalarBits(to), isSigned(to))) push(`  ${line}`);
      return;
    case 'zext':
      for (const line of narrow(dst, src, scalarBits(from), false)) push(`  ${line}`);
      return;
    case 'sext':
      for (const line of narrow(dst, src, scalarBits(from), true)) push(`  ${line}`);
      return;
    case 'ptrtoint': case 'inttoptr':
      push(`  mov.b64 ${dst}, ${src};`);
      return;
    case 'sitofp':
      push(`  cvt.rn.${to.kind}.s64 ${dst}, ${src};`);
      return;
    case 'uitofp':
      push(`  cvt.rn.${to.kind}.u64 ${dst}, ${src};`);
      return;
    case 'fptosi':
      push(`  cvt.rzi.s64.${from.kind} ${dst}, ${src};`);
      return;
    case 'fptoui':
      push(`  cvt.rzi.u64.${from.kind} ${dst}, ${src};`);
      return;
    case 'fpext':
      push(`  cvt.f64.f32 ${dst}, ${src};`);
      return;
    case 'fptrunc':
      push(`  cvt.f32.f64 ${dst}, ${src};`);
      return;
    default:
      throw new MirCodegenError(
        `ptx codegen: unsupported cast '${ins.cast}'`, ctx.fn);
  }
}

/** @param {any} ins @param {any} ctx @param {(s: string) => void} push */
function emitCall(ins, ctx, push) {
  if (ins.calleeValue) {
    throw new MirCodegenError(
      'ptx codegen: indirect calls are not representable in PTX', ctx.fn);
  }
  const callee = String(ins.callee);
  const signature = ctx.declares?.get(callee);
  if (signature?.varargs) {
    throw new MirCodegenError(
      `ptx codegen: variadic call to '${callee}' is not representable in PTX`,
      ctx.fn);
  }
  const args = ins.args || [];
  const names = [];
  args.forEach((arg, i) => {
    const t = typeOf(arg, ctx);
    const name = `__p${ctx.callIndex}_${i}`;
    names.push(name);
    push(`  .param ${paramType(t)} ${name};`);
    push(`  st.param${paramType(t)} [${name}], ${regOf(arg, ctx)};`);
  });
  const retVoid = !ins.retType || isVoid(ins.retType);
  const retName = `__r${ctx.callIndex}`;
  if (!retVoid) {
    push(`  .param ${paramType(ins.retType)} ${retName};`);
    push(`  call.uni (${retName}), ${sanitize(callee)}, (${names.join(', ')});`);
    push(`  ld.param${paramType(ins.retType)} ${regOf(ins.id, ctx)}, [${retName}];`);
  } else {
    push(`  call.uni ${sanitize(callee)}${names.length ? `, (${names.join(', ')})` : ''};`);
  }
  ctx.callIndex++;
}

/** @param {any} b @param {any} ctx @param {string|null} retParam @param {(s: string) => void} push */
function emitTerminator(b, ctx, retParam, push) {
  const term = b.term;
  if (!term) throw new MirCodegenError(
    `ptx codegen: block '${b.label}' has no terminator`, ctx.fn);
  switch (term.op) {
    case 'br':
      emitEdgeMoves(b.label, term.target, ctx, push);
      push(`  bra ${labelName(term.target)};`);
      return;
    case 'condbr': {
      const cond = regOf(term.cond, ctx);
      const p = ctx.pred();
      push(`  setp.ne.u64 ${p}, ${cond}, 0;`);
      emitConditionalEdges(b.label, term.then, term.else, p, ctx, push);
      return;
    }
    case 'ret':
      if (retParam && term.value) {
        const type = typeOf(term.value, ctx);
        push(`  st.param${paramType(type)} [${retParam}], ` +
          `${regOf(term.value, ctx)};`);
      }
      push('  ret;');
      return;
    case 'unreachable':
      push('  trap;');
      return;
    default:
      throw new MirCodegenError(
        `ptx codegen: unknown terminator '${term.op}'`, ctx.fn);
  }
}

/** @param {string} from @param {string} to @param {any} ctx @param {(s: string) => void} push */
function emitEdgeMoves(from, to, ctx, push) {
  const moves = [];
  for (const phi of ctx.phis.get(to) || []) {
    const inc = (phi.incoming || []).find((x) => x.block === from);
    if (!inc) continue;
    moves.push({ dst: regOf(phi.id, ctx), src: regOf(inc.value, ctx) });
  }
  emitParallelMoves(moves, ctx, push);
}

/**
 * Emit a parallel copy. A cycle is broken through one scratch register:
 * `tmp = src; dst = tmp` keeps the original value alive.
 * @param {{dst: string, src: string}[]} moves @param {any} ctx @param {(s: string) => void} push
 */
function emitParallelMoves(moves, ctx, push) {
  const pending = moves.filter((m) => m.dst !== m.src);
  while (pending.length) {
    const safe = pending.findIndex(
      (m) => !pending.some((o) => o !== m && o.src === m.dst));
    if (safe >= 0) {
      const m = pending[safe];
      push(`  mov.b64 ${m.dst}, ${m.src};`);
      pending.splice(safe, 1);
      continue;
    }
    const m = pending[0];
    const tmp = ctx.temp64();
    push(`  mov.b64 ${tmp}, ${m.src};`);
    m.src = tmp;
  }
}

/** @param {string} from @param {string} thenLabel @param {string} elseLabel @param {string} p @param {any} ctx @param {(s: string) => void} push */
function emitConditionalEdges(from, thenLabel, elseLabel, p, ctx, push) {
  const thenEdge = `${labelName(from)}_then`;
  const thenMoves = hasEdgeMoves(from, thenLabel, ctx);
  if (thenMoves) {
    push(`  @${p} bra ${thenEdge};`);
  } else {
    push(`  @${p} bra ${labelName(thenLabel)};`);
  }
  emitEdgeMoves(from, elseLabel, ctx, push);
  push(`  bra ${labelName(elseLabel)};`);
  if (thenMoves) {
    push(`${thenEdge}:`);
    emitEdgeMoves(from, thenLabel, ctx, push);
    push(`  bra ${labelName(thenLabel)};`);
  }
}

/** @param {string} from @param {string} to @param {any} ctx */
function hasEdgeMoves(from, to, ctx) {
  return (ctx.phis.get(to) || []).some(
    (phi) => (phi.incoming || []).some((x) => x.block === from));
}

/* --------------------------------------------------------------- driver  */

/**
 * Compile one lowered MIR module into PTX text.
 * @param {any} module verified MIR module
 * @param {{entryName?: string}} [opts]
 */
export function generatePTX(module, opts = {}) {
  const entry = findEntry(module, opts.entryName);
  const declares = new Map((module.declares || []).map((d) => [d.name, d]));
  const out = [];
  const push = (s) => out.push(s);

  push('// generated by msr');
  push(`.version ${VERSION}`);
  push(`.target ${TARGET}`);
  push('.address_size 64');
  push('');

  for (const g of module.globals || []) emitGlobal(g, push);
  if (module.globals?.length) push('');

  for (const d of module.declares || []) {
    const head = d.retType && !isVoid(d.retType)
      ? `(.param ${paramType(d.retType)} retval) ` : '';
    push(`.extern .func ${head}${sanitize(d.name)}(${(d.params || []).map(
      (p, i) => `.param ${paramType(p)} p${i}`).join(', ')});`);
  }
  if (module.declares?.length) push('');

  for (const fn of module.functions || []) {
    emitFunction(fn, fn === entry, true, push, declares);
  }
  push('');

  return {
    ptx: out.join('\n') + '\n',
    module,
    entryName: entry.name,
    functions: (module.functions || []).map((f) => f.name),
    strings: (module.globals || []).filter((g) => g.kind === 'bytes').length,
  };
}
