/**
 * Shared scaffolding for MIR-consuming emitters.
 *
 * The native back end, wasm, LLVM, PTX and SPIR-V all need the same two
 * target-independent answers before they can emit anything: which function is
 * the entry, and which aggregate types are reachable from the module. Keeping
 * those rules here means a new back end adds encoding, not a fifth copy of the
 * entry-name policy.
 */

import { MirCodegenError } from '../errors.js';
import { isVoid } from './types.js';

/**
 * Select the entry function. The MIR keeps canonical names (`main` for a free
 * function, `Owner.method` for a method), so the CLI can override it.
 * @param {any} module @param {string} [entryName]
 */
export function findEntry(module, entryName) {
  const fns = module.functions || [];
  if (entryName) {
    const named = fns.find((f) => f.name === entryName);
    if (!named) throw new MirCodegenError(`entry function '${entryName}' not found`);
    return named;
  }
  const main = fns.find((f) => f.name === 'main');
  if (main) return main;
  // Java/Kotlin class entry points are qualified (`Hello.main`, `App::main`).
  // Prefer a static one when both a free and a class `main` exist.
  const qualifiedMain = fns.find((f) => /(?:\.|::)main$/.test(f.name) &&
    (f.flags || []).includes('static'));
  if (qualifiedMain) return qualifiedMain;
  const anyMain = fns.find((f) => /(?:\.|::)main$/.test(f.name));
  if (anyMain) return anyMain;
  const real = fns.filter((f) => !(f.flags || []).includes('synthetic'));
  if (!real.length) throw new MirCodegenError('no function to use as entry');
  return real[0];
}

/**
 * Structural key matching `lib/mir/types.js` typeKey identity semantics, so
 * aggregate types dedupe exactly like the MIR type interner does.
 * @param {any} t
 */
export function typeKey(t) {
  if (!t) return '?';
  switch (t.kind) {
    case 'ptr': return `p:${typeKey(t.elem)}`;
    case 'array': return `a:${t.count}:${typeKey(t.elem)}`;
    case 'struct':
      return t.identity ? `c:${t.name}`
        : `s:${t.name}:${(t.fields || []).map((f) => typeKey(f.type)).join(',')}`;
    case 'func':
      return `f:${(t.params || []).map(typeKey).join(',')}->${typeKey(t.ret)}${t.varargs ? '...' : ''}`;
    default:
      return t.enumName ? `e:${t.enumName}` : t.kind;
  }
}

/**
 * Every aggregate type reachable from the module, in first-use order.
 * @param {any} module
 */
export function collectTypes(module) {
  /** @type {any[]} */
  const out = [];
  const seen = new Set();
  /** @param {any} t */
  const visit = (t) => {
    if (!t || isVoid(t)) return;
    if (t.kind === 'struct') {
      if (!seen.has(typeKey(t))) {
        seen.add(typeKey(t));
        out.push(t);
        for (const f of t.fields || []) visit(f.type);
      }
      return;
    }
    if (t.kind === 'ptr' || t.kind === 'array') {
      visit(t.elem);
      return;
    }
    if (t.kind === 'func') {
      visit(t.ret);
      for (const p of t.params || []) visit(p);
    }
  };

  for (const g of module.globals || []) visit(g.type);
  for (const d of module.declares || []) {
    d.params.forEach(visit);
    visit(d.retType);
  }
  for (const fn of module.functions || []) {
    (fn.params || []).forEach((p) => visit(p.type));
    visit(fn.retType);
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        visit(ins.type);
        visit(ins.to);
        visit(ins.from);
        visit(ins.elemType);
        visit(ins.retType);
        for (const a of ins.args || []) visit(a);
      }
    }
  }
  return out;
}
