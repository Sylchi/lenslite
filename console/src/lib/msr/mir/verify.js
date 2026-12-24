/**
 * MIR verifier.
 *
 * Checks structure (CFG + terminators), SSA definition/dominance, and operand
 * types. A module that verifies is a valid input for any back end: no back end
 * is allowed to discover a malformed MIR later and guess.
 */

import {
  typeKey, typeName, sameType, pointee, isInt, isFloat, isPtr, isVoid,
  initializableFields,
} from './types.js';
import { instructionProduces, instructionType, instructionUses } from './ir.js';

export class MIRVerifyError extends Error {
  /** @param {string} message @param {string[]} [errors] */
  constructor(message, errors = []) {
    super(message);
    this.name = 'MIRVerifyError';
    this.errors = errors;
  }
}

const ICMP_PREDS = new Set(['eq', 'ne', 'slt', 'sle', 'sgt', 'sge', 'ult', 'ule', 'ugt', 'uge']);
const FCMP_PREDS = new Set(['oeq', 'one', 'olt', 'ole', 'ogt', 'oge', 'ord', 'uno']);
const BINOPS = new Set([
  'add', 'sub', 'mul', 'sdiv', 'udiv', 'srem', 'urem', 'fdiv', 'frem',
  'shl', 'ashr', 'lshr', 'and', 'or', 'xor',
]);
const UNOPS = new Set(['neg', 'not']);
const CAST_OPS = new Set([
  'bitcast', 'trunc', 'zext', 'sext', 'sitofp', 'uitofp', 'fptosi', 'fptoui',
  'fpext', 'fptrunc', 'ptrtoint', 'inttoptr',
]);

/** @param {any} module */
export function verifyModule(module) {
  /** @type {string[]} */
  const errors = [];
  const add = (msg) => {
    if (errors.length < 100) errors.push(msg);
  };

  if (!module || module.kind !== 'MIRModule') {
    add('not a MIR module');
    return { ok: false, errors };
  }
  if (module.version !== 1) add(`unsupported MIR version ${module.version}`);

  const sigs = new Map();
  for (const d of module.declares || []) {
    sigs.set(d.name, { params: d.params || [], retType: d.retType, varargs: !!d.varargs });
  }
  for (const f of module.functions || []) {
    sigs.set(f.name, { params: (f.params || []).map((p) => p.type), retType: f.retType, varargs: false });
  }

  const globalNames = new Set();
  for (const g of module.globals || []) {
    if (!g.name) add('global with empty name');
    if (globalNames.has(g.name)) add(`duplicate global '${g.name}'`);
    globalNames.add(g.name);
    if (!g.type) add(`global '${g.name}' has no type`);
    if (isVoid(g.type)) add(`global '${g.name}' has void type`);
  }

  const fnNames = new Set();
  for (const f of module.functions || []) {
    if (fnNames.has(f.name)) add(`duplicate function '${f.name}'`);
    fnNames.add(f.name);
  }
  for (const g of module.globals || []) {
    if (!g.init) continue;
    checkInitializer(g, g.init, {
      add, globalNames, fnNames, where: `global '${g.name}'`,
    });
  }
  for (const f of module.functions || []) {
    verifyFunction(f, { globalNames, sigs, add });
  }
  if (module.init && !fnNames.has(module.init)) {
    add(`module init '${module.init}' is not a defined function`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Validate the constant-data form of a global initializer.
 * @param {any} g @param {any} init
 * @param {{add: Function, globalNames: Set<string>, fnNames: Set<string>, where: string}} ctx
 */
function checkInitializer(g, init, ctx) {
  const { add, globalNames, fnNames, where } = ctx;
  if (!init || typeof init !== 'object') {
    add(`${where}: malformed initializer`);
    return;
  }
  switch (init.kind) {
    case 'zero': case 'int': case 'float':
      return;
    case 'bytes':
      if (init.value !== undefined && typeof init.value !== 'string') {
        add(`${where}: bytes initializer is not a string`);
      }
      return;
    case 'addr':
      if (!globalNames.has(init.global)) {
        add(`${where}: initializer references unknown global '${init.global}'`);
      }
      return;
    case 'func':
      if (!fnNames.has(init.name)) {
        add(`${where}: initializer references undeclared function '${init.name}'`);
      }
      return;
    case 'array': {
      if (!g.type || g.type.kind !== 'array') {
        add(`${where}: array initializer for ${typeName(g.type)}`);
        break;
      }
      if ((init.elems || []).length !== g.type.count) {
        add(`${where}: array initializer has ${(init.elems || []).length} ` +
          `elements, expected ${g.type.count}`);
      }
      for (const e of init.elems || []) {
        checkInitializer({ ...g, type: g.type.elem }, e, ctx);
      }
      break;
    }
    case 'struct': {
      if (!g.type || g.type.kind !== 'struct') {
        add(`${where}: struct initializer for ${typeName(g.type)}`);
        break;
      }
      const fields = initializableFields(g.type);
      if ((init.elems || []).length !== fields.length) {
        add(`${where}: struct initializer has ${(init.elems || []).length} ` +
          `fields, expected ${fields.length}`);
      }
      fields.forEach((f, i) => {
        checkInitializer({ ...g, type: f.type }, (init.elems || [])[i], ctx);
      });
      break;
    }
    default:
      add(`${where}: unknown initializer kind '${init.kind}'`);
  }
}

/** @param {any} module */
export function verifyOrThrow(module) {
  const r = verifyModule(module);
  if (!r.ok) {
    throw new MIRVerifyError(
      `MIR verification failed:\n  ${r.errors.join('\n  ')}`, r.errors);
  }
  return r;
}

/**
 * @param {any} fn
 * @param {{globalNames: Set<string>, sigs: Map<string, any>, add: (m: string) => void}} ctx
 */
function verifyFunction(fn, ctx) {
  const { add, sigs, globalNames } = ctx;
  const where = `function '${fn.name}'`;
  if (!fn.name) add('function with empty name');
  if (!fn.retType) add(`${where}: missing return type`);
  if (!Array.isArray(fn.blocks) || !fn.blocks.length) {
    add(`${where}: no basic blocks`);
    return;
  }

  /** @type {Map<string, any>} */
  const blocks = new Map();
  for (const b of fn.blocks) {
    if (blocks.has(b.label)) add(`${where}: duplicate block '${b.label}'`);
    blocks.set(b.label, b);
    if (!Array.isArray(b.instrs)) add(`${where}: block '${b.label}' has no instruction list`);
  }
  if (!blocks.has(fn.entry)) add(`${where}: entry block '${fn.entry}' is missing`);

  /** @type {Map<string, {type: any, block: string, index: number}>} */
  const values = new Map();
  for (const p of fn.params || []) {
    if (values.has(p.id)) add(`${where}: duplicate parameter id ${p.id}`);
    if (!p.type || isVoid(p.type)) add(`${where}: parameter ${p.name} has invalid type`);
    values.set(p.id, { type: p.type, block: fn.entry, index: -1 });
  }

  // Pass 1: collect definitions and structural instruction metadata.
  for (const b of fn.blocks) {
    b.instrs.forEach((ins, index) => {
      if (!ins || typeof ins.op !== 'string') {
        add(`${where}: block '${b.label}' has a malformed instruction`);
        return;
      }
      if (instructionProduces(ins.op)) {
        const produces = !(ins.op === 'call' && ins.retType &&
          ins.retType.kind === 'void');
        if (!produces) return;
        if (!ins.id) {
          add(`${where}: '${ins.op}' in '${b.label}' produces a value but has no id`);
        } else if (values.has(ins.id)) {
          add(`${where}: duplicate value ${ins.id} (block '${b.label}')`);
        } else {
          let type;
          try {
            type = instructionType(ins);
          } catch (e) {
            add(`${where}: ${e.message}`);
            return;
          }
          values.set(ins.id, { type, block: b.label, index });
        }
      }
      if (b.term && index === b.instrs.length - 1) {
        // no-op: terminators are stored separately
      }
    });
  }

  // Pass 2: operands, types and per-instruction rules.
  for (const b of fn.blocks) {
    b.instrs.forEach((ins) => {
      checkInstruction(fn, b, ins, values, { add, sigs, globalNames, where });
    });
    checkTerminator(fn, b, values, { add, sigs, where });
  }

  verifyDominance(fn, blocks, values, { add, where });
}

/**
 * @param {any} fn @param {any} b @param {any} ins
 * @param {Map<string, any>} values
 * @param {{add: Function, sigs: Map<string, any>, globalNames: Set<string>, where: string}} ctx
 */
function checkInstruction(fn, b, ins, values, ctx) {
  const { add, sigs, globalNames, where } = ctx;
  const at = () => `${where}:${b.label}: ${ins.op}${ins.id ? ` ${ins.id}` : ''}`;
  const typeOf = (id) => {
    const v = values.get(id);
    if (!v) {
      add(`${at()}: use of undefined value ${id}`);
      return null;
    }
    return v.type;
  };
  const expect = (id, type, label) => {
    const t = typeOf(id);
    if (t && type && !sameType(t, type)) {
      add(`${at()}: ${label} has type ${typeName(t)}, expected ${typeName(type)}`);
    }
  };

  switch (ins.op) {
    case 'alloca':
      if (!ins.type || isVoid(ins.type)) add(`${at()}: alloca of void`);
      break;
    case 'load':
      if (!ins.type || isVoid(ins.type)) add(`${at()}: load of void`);
      else {
        const pt = typeOf(ins.ptr);
        if (pt && (!isPtr(pt) || !sameType(pointee(pt), ins.type))) {
          add(`${at()}: load type ${typeName(ins.type)} does not match ${typeName(pt)}`);
        }
      }
      break;
    case 'store': {
      const vt = typeOf(ins.value);
      const pt = typeOf(ins.ptr);
      if (pt && (!isPtr(pt) || (vt && !sameType(pointee(pt), vt)))) {
        add(`${at()}: store of ${vt ? typeName(vt) : '?'} through ${typeName(pt)}`);
      }
      break;
    }
    case 'const':
      if (!ins.type || isVoid(ins.type)) add(`${at()}: const of void`);
      if (isPtr(ins.type) && ins.value !== 0) {
        add(`${at()}: pointer constant must be null, got ${ins.value}`);
      }
      break;
    case 'binop': {
      if (!BINOPS.has(ins.binop)) add(`${at()}: bad binop '${ins.binop}'`);
      if (!ins.type) { add(`${at()}: missing result type`); break; }
      if (isPtr(ins.type)) {
        add(`${at()}: binop result cannot be a pointer (use gep)`);
        break;
      }
      const lt = typeOf(ins.left);
      const rt = typeOf(ins.right);
      const shift = ins.binop === 'shl' || ins.binop === 'ashr' || ins.binop === 'lshr';
      if (shift) {
        if (lt && !sameType(lt, ins.type)) {
          add(`${at()}: left shift operand ${typeName(lt)} != ${typeName(ins.type)}`);
        }
        if (rt && !isInt(rt)) add(`${at()}: shift count is not an integer`);
      } else {
        if (lt && !sameType(lt, ins.type)) {
          add(`${at()}: left operand ${typeName(lt)} != ${typeName(ins.type)}`);
        }
        if (rt && !sameType(rt, ins.type)) {
          add(`${at()}: right operand ${typeName(rt)} != ${typeName(ins.type)}`);
        }
      }
      break;
    }
    case 'unop':
      if (!UNOPS.has(ins.unop)) add(`${at()}: bad unop '${ins.unop}'`);
      if (!ins.type) add(`${at()}: missing result type`);
      if (isPtr(ins.type)) add(`${at()}: unop result cannot be a pointer`);
      expect(ins.operand, ins.type, 'operand');
      break;
    case 'icmp': {
      const lt = typeOf(ins.left);
      const rt = typeOf(ins.right);
      if (!ICMP_PREDS.has(ins.pred)) add(`${at()}: bad icmp predicate '${ins.pred}'`);
      if (lt && rt && !sameType(lt, rt)) {
        add(`${at()}: icmp operands ${typeName(lt)} vs ${typeName(rt)}`);
      }
      break;
    }
    case 'fcmp': {
      const lt = typeOf(ins.left);
      const rt = typeOf(ins.right);
      if (!FCMP_PREDS.has(ins.pred)) add(`${at()}: bad fcmp predicate '${ins.pred}'`);
      if (lt && rt && !sameType(lt, rt)) {
        add(`${at()}: fcmp operands ${typeName(lt)} vs ${typeName(rt)}`);
      }
      if (lt && !isFloat(lt)) add(`${at()}: fcmp on non-float ${typeName(lt)}`);
      break;
    }
    case 'cast': {
      if (!CAST_OPS.has(ins.cast)) add(`${at()}: bad cast '${ins.cast}'`);
      if (!ins.from) add(`${at()}: cast without source type`);
      if (!ins.to) add(`${at()}: cast without target type`);
      const vt = typeOf(ins.value);
      if (vt && ins.from && !sameType(vt, ins.from)) {
        add(`${at()}: cast source ${typeName(vt)} != ${typeName(ins.from)}`);
      }
      break;
    }
    case 'gep': {
      const bt = typeOf(ins.base);
      if (bt && (!isPtr(bt) || !sameType(pointee(bt), ins.elemType))) {
        add(`${at()}: gep base ${typeName(bt)} has no ${typeName(ins.elemType)} element`);
      }
      const it = typeOf(ins.index);
      if (it && !isInt(it)) add(`${at()}: gep index is not an integer`);
      break;
    }
    case 'addr': {
      if (!globalNames.has(ins.global)) add(`${at()}: unknown global '${ins.global}'`);
      if (!ins.elemType) add(`${at()}: addr without element type`);
      break;
    }
    case 'funcaddr': {
      if (!sigs.has(ins.func)) add(`${at()}: funcaddr of unknown function '${ins.func}'`);
      if (!ins.type || !isPtr(ins.type)) {
        add(`${at()}: funcaddr without a pointer type`);
      }
      break;
    }
    case 'call': {
      if (ins.calleeValue) {
        const ft = typeOf(ins.calleeValue);
        if (!ft || !isPtr(ft) || !ft.elem || ft.elem.kind !== 'func') {
          add(`${at()}: indirect callee is ${typeName(ft)}, expected a function pointer`);
          break;
        }
        const fnType = ft.elem;
        if (!ins.retType || !sameType(ins.retType, fnType.ret)) {
          add(`${at()}: call return ${typeName(ins.retType)} != ${typeName(fnType.ret)}`);
        }
        const args = ins.args || [];
        if (args.length !== fnType.params.length) {
          add(`${at()}: indirect call expects ${fnType.params.length} args, got ${args.length}`);
        }
        const n = Math.min(args.length, fnType.params.length);
        for (let i = 0; i < n; i++) {
          const at2 = typeOf(args[i]);
          if (at2 && !sameType(at2, fnType.params[i])) {
            add(`${at()}: arg ${i} is ${typeName(at2)}, expected ${typeName(fnType.params[i])}`);
          }
        }
        break;
      }
      if (typeof ins.callee !== 'string' || !ins.callee) {
        add(`${at()}: call without a direct callee`);
        break;
      }
      const sig = sigs.get(ins.callee);
      if (!sig) {
        add(`${at()}: call to undeclared function '${ins.callee}'`);
        break;
      }
      if (!ins.retType || !sameType(ins.retType, sig.retType)) {
        add(`${at()}: call return ${typeName(ins.retType)} != ${typeName(sig.retType)}`);
      }
      const args = ins.args || [];
      if (!sig.varargs && args.length !== sig.params.length) {
        add(`${at()}: '${ins.callee}' expects ${sig.params.length} args, got ${args.length}`);
      }
      const n = Math.min(args.length, sig.params.length);
      for (let i = 0; i < n; i++) {
        const at2 = typeOf(args[i]);
        if (at2 && !sameType(at2, sig.params[i])) {
          add(`${at()}: arg ${i} is ${typeName(at2)}, expected ${typeName(sig.params[i])}`);
        }
      }
      break;
    }
    case 'phi': {
      if (!ins.type) { add(`${at()}: phi without type`); break; }
      if (!ins.incoming || !ins.incoming.length) {
        add(`${at()}: phi has no incoming values`);
        break;
      }
      for (const inc of ins.incoming) {
        const t = typeOf(inc.value);
        if (t && !sameType(t, ins.type)) {
          add(`${at()}: phi incoming ${typeName(t)} != ${typeName(ins.type)}`);
        }
      }
      break;
    }
    case 'select': {
      expect(ins.cond, { kind: 'i1' }, 'condition');
      expect(ins.left, ins.type, 'true value');
      expect(ins.right, ins.type, 'false value');
      break;
    }
    case 'br': case 'condbr': case 'ret': case 'unreachable':
      add(`${at()}: terminator in the instruction list`);
      break;
    default:
      add(`${at()}: unknown instruction op '${ins.op}'`);
  }
}

/**
 * @param {any} fn @param {any} b
 * @param {Map<string, any>} values
 * @param {{add: Function, sigs: Map<string, any>, where: string}} ctx
 */
function checkTerminator(fn, b, values, ctx) {
  const { add, where } = ctx;
  const at = `${where}:${b.label}`;
  if (!b.term) {
    add(`${at}: block has no terminator`);
    return;
  }
  const t = b.term;
  const valueType = (id) => {
    const v = values.get(id);
    if (!v) { add(`${at}: terminator uses undefined value ${id}`); return null; }
    return v.type;
  };
  const targetOk = (label) => {
    if (!label) { add(`${at}: terminator target is empty`); return; }
    if (!fn.blocks.some((x) => x.label === label)) {
      add(`${at}: branch to unknown block '${label}'`);
    }
  };
  switch (t.op) {
    case 'br':
      targetOk(t.target);
      break;
    case 'condbr': {
      const ct = valueType(t.cond);
      if (ct && !sameType(ct, { kind: 'i1' })) {
        add(`${at}: condbr condition is ${typeName(ct)}, expected i1`);
      }
      targetOk(t.then);
      targetOk(t.else);
      break;
    }
    case 'ret': {
      const rt = fn.retType;
      if (isVoid(rt)) {
        if (t.value) add(`${at}: void function returns a value`);
      } else if (!t.value) {
        add(`${at}: missing return value (${typeName(rt)})`);
      } else {
        const vt = valueType(t.value);
        if (vt && !sameType(vt, rt)) {
          add(`${at}: return ${typeName(vt)} != ${typeName(rt)}`);
        }
      }
      break;
    }
    case 'unreachable':
      break;
    default:
      add(`${at}: unknown terminator '${t.op}'`);
  }
}

/**
 * @param {any} fn
 * @param {Map<string, any>} blocks
 * @param {Map<string, any>} values
 * @param {{add: Function, where: string}} ctx
 */
function verifyDominance(fn, blocks, values, ctx) {
  const { add, where } = ctx;
  if (!blocks.has(fn.entry)) return;

  const succ = new Map();
  for (const b of fn.blocks) {
    const out = [];
    const t = b.term;
    if (t) {
      if (t.op === 'br') out.push(t.target);
      else if (t.op === 'condbr') out.push(t.then, t.else);
    }
    succ.set(b.label, out.filter((x) => blocks.has(x)));
  }

  // Reachability from entry.
  const reachable = new Set([fn.entry]);
  const work = [fn.entry];
  while (work.length) {
    const cur = work.pop();
    for (const n of succ.get(cur) || []) {
      if (!reachable.has(n)) { reachable.add(n); work.push(n); }
    }
  }

  const preds = new Map();
  for (const label of reachable) preds.set(label, []);
  for (const label of reachable) {
    for (const n of succ.get(label) || []) {
      if (preds.has(n)) preds.get(n).push(label);
    }
  }

  // Dominator sets (simple fixed point; modules here are small enough).
  const dom = new Map();
  for (const label of reachable) {
    dom.set(label, label === fn.entry ? new Set([label]) : new Set(reachable));
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const label of reachable) {
      if (label === fn.entry) continue;
      const ps = preds.get(label) || [];
      let next;
      if (!ps.length) next = new Set([label]);
      else {
        next = new Set(dom.get(ps[0]));
        for (const p of ps.slice(1)) {
          for (const x of [...next]) if (!dom.get(p).has(x)) next.delete(x);
        }
      }
      next.add(label);
      const old = dom.get(label);
      if (next.size !== old.size || [...next].some((x) => !old.has(x))) {
        dom.set(label, next);
        changed = true;
      }
    }
  }
  const dominates = (a, b) => {
    const d = dom.get(b);
    return !!d && d.has(a);
  };

  const defOf = (id) => values.get(id);

  for (const b of fn.blocks) {
    if (!reachable.has(b.label)) continue;
    b.instrs.forEach((ins, index) => {
      const uses = instructionUses(ins);
      if (ins.op === 'phi') {
        for (const inc of ins.incoming || []) {
          const def = defOf(inc.value);
          if (!def) continue;
          if (!blocks.has(inc.block)) {
            add(`${where}:${b.label}: phi incoming from unknown block '${inc.block}'`);
            continue;
          }
          if (!(preds.get(b.label) || []).includes(inc.block)) {
            add(`${where}:${b.label}: phi incoming from non-predecessor '${inc.block}'`);
            continue;
          }
          if (!reachable.has(inc.block)) continue;
          if (def.block !== inc.block && !dominates(def.block, inc.block)) {
            add(`${where}:${b.label}: ${inc.value} does not dominate phi predecessor '${inc.block}'`);
          }
        }
        return;
      }
      for (const id of uses) {
        const def = defOf(id);
        if (!def) continue;
        if (def.block === b.label) {
          if (def.index >= index) {
            add(`${where}:${b.label}: ${id} used before its definition`);
          }
          continue;
        }
        if (!dominates(def.block, b.label)) {
          add(`${where}:${b.label}: ${id} does not dominate this use`);
        }
      }
    });

    const t = b.term;
    if (!t) continue;
    const tUses = t.op === 'condbr' ? [t.cond] : t.op === 'ret' && t.value ? [t.value] : [];
    for (const id of tUses) {
      const def = defOf(id);
      if (!def) continue;
      if (def.block === b.label) {
        if (def.index >= b.instrs.length) {
          add(`${where}:${b.label}: ${id} used before its definition`);
        }
        continue;
      }
      if (!dominates(def.block, b.label)) {
        add(`${where}:${b.label}: ${id} does not dominate the terminator`);
      }
    }
  }
}
