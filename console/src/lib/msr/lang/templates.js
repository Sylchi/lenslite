/**
 * Shared C++ template expansion over the common AST.
 *
 * The native AST back ends used to materialise class specialisations inside
 * `generate()`. Doing the same transformation as a front-end pass means every
 * consumer — MIR lowering today, the AST back ends as they are retired — sees
 * concrete declarations and never has to understand template syntax.
 *
 * This module owns only the AST rewrite: it clones a template with its
 * parameters substituted, renames members (`Box<T>` -> `Box<int>`) and appends
 * the result to `program.classes`. Function templates are specialised at call
 * resolution because their arguments are inferred from the call site; see
 * `specializeFunctionTemplate`.
 */

import {
  bindTemplateArgs, collectTemplateUseTypes, collectTypeUses, matchTemplatePattern,
  templatePatternScore, substType, substTypes, substInjectedClassName, templateUses,
} from './cppgen/shared.js';

/**
 * @typedef {Object} TemplateDecls
 * @property {Map<string, any>} classes      primary class templates
 * @property {Map<string, any[]>} partials   partial specialisations
 * @property {Map<string, any>} explicit     explicit specialisations
 * @property {Set<string>} concrete          names already concrete
 */

/**
 * Partition class declarations into primaries, partial/explicit
 * specialisations and ordinary concrete classes.
 * @param {any} program
 * @returns {TemplateDecls}
 */
export function collectClassTemplates(program) {
  /** @type {Map<string, any>} */
  const classes = new Map();
  /** @type {Map<string, any[]>} */
  const partials = new Map();
  /** @type {Map<string, any>} */
  const explicit = new Map();
  /** @type {Set<string>} */
  const concrete = new Set();

  const walk = (nodes) => {
    for (const c of nodes || []) {
      if (!c || c.kind !== 'ClassDecl' || c.keyword === 'enum') continue;
      if (c.name) {
        const hasParams = !!(c.templateParams && c.templateParams.length);
        const hasArgs = !!(c.specializationArgs && c.specializationArgs.length);
        if (hasParams && hasArgs) {
          const list = partials.get(c.name) || [];
          list.push(c);
          partials.set(c.name, list);
        } else if (hasParams) {
          if (!classes.has(c.name)) classes.set(c.name, c);
        } else if (hasArgs) {
          explicit.set(`${c.name}<${c.specializationArgs.join(', ')}>`, c);
        } else {
          concrete.add(c.name);
          if (c.qualifiedName) concrete.add(c.qualifiedName);
        }
      }
      walk(c.members);
    }
  };
  walk(program.classes);
  return { classes, partials, explicit, concrete };
}

/**
 * Choose the declaration to instantiate: an explicit specialisation wins,
 * then the most specific matching partial specialisation, then the primary.
 * @param {string} base @param {string[]} args @param {string} name
 * @param {TemplateDecls} decls
 * @returns {{tpl: any, bindings: Record<string,string>|null}|null}
 */
export function selectClassTemplate(base, args, name, decls) {
  const simple = base.replace(/^.*::/, '');
  const explicit = decls.explicit.get(name);
  if (explicit) return { tpl: explicit, bindings: null };

  const candidates = (decls.partials.get(simple) || [])
    .concat(decls.partials.get(base) || []);
  let best = null;
  let bestScore = -1;
  for (const cand of candidates) {
    const params = cand.templateParams || [];
    const patterns = cand.specializationArgs || [];
    if (patterns.length !== args.length) continue;
    /** @type {Record<string,string>} */
    const bindings = {};
    let ok = true;
    for (let i = 0; i < patterns.length; i++) {
      if (!matchTemplatePattern(patterns[i], args[i], params, bindings)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const score = patterns.reduce(
      (n, p) => n + templatePatternScore(p, params), 0);
    if (score > bestScore) { bestScore = score; best = { cand, bindings }; }
  }
  if (best) return { tpl: best.cand, bindings: best.bindings };

  const tpl = decls.classes.get(simple) || decls.classes.get(base) || null;
  return tpl ? { tpl, bindings: null } : null;
}

/**
 * Clone `tpl` with concrete template arguments substituted.
 * @param {any} tpl @param {string} base @param {string[]} args
 * @param {string} name @param {Record<string,string>|null} bindings
 * @returns {any}
 */
export function instantiateClassTemplate(tpl, base, args, name, bindings = null) {
  const params = tpl.templateParams || [];
  /** @type {Record<string,string>} */
  const map = bindings ? { ...bindings } : {};
  /** @type {Record<string,string[]>} */
  let packs = {};
  if (!bindings) {
    const bound = bindTemplateArgs(params, args, tpl.templateParamPacks);
    Object.assign(map, bound.map);
    packs = bound.packs;
  }

  const inst = substTypes(tpl, map, packs);
  inst.name = name;
  // A cloned template inherits the primary's `qualifiedName`; leaving it in
  // place would make every specialization share one classMap key (and one
  // struct identity), so `Box<long long*>` would reuse `Box<long long>`'s
  // layout. The concrete name is the unique key.
  if (inst.qualifiedName) inst.qualifiedName = name;
  inst.templateParams = null;
  inst.isInstantiation = true;
  for (const b of inst.bases || []) {
    if (b && typeof b.name === 'string') b.name = substType(b.name, map, packs);
  }
  // C++'s injected-class-name: inside `template <class T> struct optional`,
  // the bare spelling `optional` denotes the current specialization.
  const simple = base.replace(/^.*::/, '');
  substInjectedClassName(inst, simple || base, name);
  renameMembers(inst, name);
  return inst;
}

/** Point constructors/destructors and nested members at the concrete name. */
function renameMembers(cls, ownerName) {
  for (const m of cls.members || []) {
    if (!m) continue;
    if (m.kind === 'function') {
      m.owner = ownerName;
      if (m.isConstructor) m.name = ownerName;
      else if (m.isDestructor) m.name = '~' + ownerName;
    } else if (m.kind === 'ClassDecl') {
      if (m.qualifiedName) m.qualifiedName = `${ownerName}::${m.name}`;
      renameMembers(m, m.name);
    }
  }
}

/**
 * Materialise every class-template specialisation mentioned by a type in the
 * program, to a fixpoint: an instantiated class may itself use another
 * template (`Derived<int> : Base<int>`).
 *
 * Mutates `program.classes` by appending concrete declarations. Returns the
 * list of added classes so callers can register their methods.
 *
 * @param {any} program
 * @param {{decls?: TemplateDecls}} [opts]
 * @returns {{added: any[], decls: TemplateDecls}}
 */
export function expandClassTemplates(program, opts = {}) {
  const decls = opts.decls || collectClassTemplates(program);
  const types = collectTemplateUseTypes(program);

  /** @type {any[]} */
  const added = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let ti = 0; ti < types.length; ti++) {
      for (const use of templateUses(types[ti])) {
        const simple = use.base.replace(/^.*::/, '');
        const name = `${use.base}<${use.args.join(', ')}>`;
        if (!decls.classes.has(simple) && !decls.classes.has(use.base) &&
            !decls.partials.has(simple) && !decls.partials.has(use.base) &&
            !decls.explicit.has(name)) continue;
        if (decls.concrete.has(name)) continue;
        const choice = selectClassTemplate(use.base, use.args, name, decls);
        if (!choice) continue;
        const inst = instantiateClassTemplate(
          choice.tpl, use.base, use.args, name, choice.bindings);
        decls.concrete.add(name);
        (program.classes || (program.classes = [])).push(inst);
        added.push(inst);
        collectTypeUses(inst, types);
        changed = true;
      }
    }
  }
  return { added, decls };
}

/**
 * Clone a function template with concrete type arguments substituted, ready
 * to be registered as an ordinary function. The caller owns naming/handles.
 *
 * @param {any} target @param {string[]} typeArgs
 * @param {(type: string) => string} mangleName
 * @returns {{node: any, concreteName: string}}
 */
export function specializeFunctionTemplate(target, typeArgs, mangleName) {
  const params = target.templateParams || [];
  const bound = bindTemplateArgs(params, typeArgs || [], target.templateParamPacks);
  const map = bound.map;
  const packs = bound.packs;
  const keyName = `${target.name}__${params.map((p) => mangleName(map[p])).join('__')}`;
  const inst = substTypes(target, map, packs);
  inst.name = keyName;
  inst.templateParams = null;
  inst.isInstantiation = true;
  return { node: inst, concreteName: keyName };
}
