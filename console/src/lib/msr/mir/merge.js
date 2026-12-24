/**
 * Merge several independently parsed MIR modules into one.
 *
 * This is the linking stage for direct IR front ends (LLVM IR, PTX, SPIR-V).
 * It deliberately rejects duplicate definitions instead of silently picking
 * one: the caller must rename symbols (or use a future linker pass) when two
 * inputs really do define the same global.
 */

import { createModule } from './ir.js';

/**
 * @param {any[]} modules
 * @param {{name?: string}} [opts]
 * @returns {any}
 */
export function mergeModules(modules, opts = {}) {
  const live = (modules || []).filter(Boolean);
  if (!live.length) throw new Error('MIR: mergeModules needs at least one module');
  if (live.length === 1) return live[0];
  const first = live[0];
  const out = createModule(opts.name || first.name || 'linked', first.target || {});

  /** @type {Map<string, any>} */
  const globals = new Map();
  /** @type {Map<string, any>} */
  const functions = new Map();
  /** @type {Map<string, any>} */
  const declares = new Map();

  for (const module of live) {
    for (const g of module.globals || []) {
      const prev = globals.get(g.name);
      if (prev && !isExternalGlobal(prev) && !isExternalGlobal(g)) {
        throw new Error(`MIR link: duplicate global '${g.name}'`);
      }
      const chosen = prev && isExternalGlobal(prev) ? g : g;
      globals.set(g.name, chosen);
      if (!prev) out.globals.push(chosen);
      else if (chosen !== prev) out.globals[out.globals.indexOf(prev)] = chosen;
    }
    for (const d of module.declares || []) {
      if (functions.has(d.name)) continue;
      if (!declares.has(d.name)) {
        declares.set(d.name, d);
        out.declares.push(d);
      }
    }
    for (const fn of module.functions || []) {
      if (functions.has(fn.name)) {
        throw new Error(`MIR link: duplicate function '${fn.name}'`);
      }
      functions.set(fn.name, fn);
      declares.delete(fn.name);
      out.functions.push(fn);
    }
  }
  // A definition supersedes a declaration with the same spelling.
  out.declares = out.declares.filter((d) => !functions.has(d.name));
  if (first.init) out.init = first.init;
  return out;
}

/** @param {any} g */
function isExternalGlobal(g) {
  return !!(g && (g.external || g.linkage === 'external'));
}
