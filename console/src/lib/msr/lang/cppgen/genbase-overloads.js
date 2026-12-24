/**
 * Overload resolution, method lookup and template specialization.
 *
 * Mixin for {@link GenBase}; the bodies are the same code that lived in the
 * single class before the split. The importing shell fixes the attach order.
 */

import { debug } from '../../debug.js';
import {
  CompileError,
  Fn,
  mangle,
  symbolName,
  functionSig,
  addOverloadCandidate,
  substType,
  substTypes,
  bindTemplateArgs,
  templateArgFromPattern,
  splitTypeArgs,
  normalizeRet,
  stripRefType,
} from './shared.js';

export const GenBaseOverloads = {
  /**
   * Add a function discovered after the initial table was built (a template
   * class method, for example) and keep overload symbols coherent.
   * @param {any} f
   */
  registerFunction(f) {
    const reg = addOverloadCandidate(this.fns, this.retTypes, this.fnGroups, f) || f;
    this.indexMethod(reg);
    this.findMethodCache.clear();
  },

  /** Index one owner-qualified function for bare-name fallback lookup. */

  candidatesFor(owner, name) {
    const key = owner ? symbolName(owner, name) : mangle(name);
    const g = this.fnGroups.get(key);
    if (g) return g.candidates;
    const f = this.fns.get(key);
    return f ? [f] : [];
  },

  /**
   * Legacy bare-name lookup across methods: Java/Kotlin statics are commonly
   * called without their class, and the old flattened table exposed every
   * method under its bare name. Keep that fallback, but return all overload
   * candidates instead of whichever one happened to be registered last.
   * @param {string} name
   */
  lookupMethodCandidates(name) {
    if (!this.methodNameIndex) this.rebuildMethodIndex();
    return this.methodNameIndex.get(String(name)) || [];
  },

  /** True when `derived` is `base` or inherits from it (single inheritance). */

  isDerivedClass(derived, base) {
    if (!derived || !base) return false;
    if (derived === base) return true;
    let cur = derived;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const cls = this.classMap && this.classMap.get(cur);
      const parent = cls && cls.bases && cls.bases[0] && cls.bases[0].name;
      if (parent === base) return true;
      cur = parent;
    }
    return false;
  },

  /**
   * Make overload descriptors agree on string classes. A local declared
   * `std::string` records `class = 'string'`, while the parameter spelling
   * describes as the dedicated string word class; both must rank as a match.
   * @param {any} d @returns {any}
   */
  normalizeDescriptor(d) {
    if (d && d.kind === 'class' && this.isStringClassType(d.cls)) {
      return { kind: 'string', base: d.cls, raw: d.raw, isRef: !!d.isRef, isPtr: false };
    }
    return d;
  },

  /**
   * Descriptor for a declared parameter, preferring the substituted spelling
   * when a cloned template specialization still carries the raw one.
   * @param {any} candidate @param {string} type @param {string} fallbackType
   */
  paramDescriptor(candidate, type, fallbackType) {
    let d = this.typeDescriptor(type);
    const tps = candidate && candidate.templateParams;
    if (fallbackType && (d.kind === 'unknown' ||
        (tps && tps.length && d.base && tps.includes(d.base)))) {
      const sub = this.typeDescriptor(fallbackType);
      if (sub.kind !== 'unknown') d = sub;
    }
    if (tps && tps.length && d.base && tps.includes(d.base)) {
      return { kind: 'any', base: d.base, raw: d.raw, isRef: d.isRef, isPtr: d.isPtr };
    }
    return d;
  },

  arityMatches(candidate, args) {
    const params = candidate.params || [];
    const required = params.filter((p) => !(p && p.default)).length;
    const variadic = !!candidate.variadic ||
      params.some((p) => String((p && p.type) || '').includes('...'));
    if (args.length < required) return false;
    return variadic || args.length <= params.length;
  },

  /**
   * Pick the best overload for the call-site arguments. Ties with distinct
   * signatures are a hard error rather than a silent first-match.
   *
   * Viability and scoring go through `typeDescriptor` (owned by the
   * subclasses) and the shared descriptor helpers, so architecture-specific
   * type rules still apply.
   * @param {any[]} candidates @param {any[]} args @param {Fn} fn
   * @param {string} where @param {string|string[]|null} [explicitTargs]
   */
  selectOverload(candidates, args, fn, where, explicitTargs = null) {
    const viable = (candidates || []).filter((c) => {
      if (!c || !this.arityMatches(c, args)) return false;
      const params = c.params || [];
      // Every argument must be convertible to its parameter. A zero score is
      // "cannot bind" (e.g. an int passed where a class reference is needed),
      // so such a candidate is not viable at all.
      return args.every((arg, i) => {
        const p = params[i] || (params.length &&
          String(params[params.length - 1].type || '').includes('...')
          ? params[params.length - 1] : null);
        // Extra arguments to a variadic function have no declared parameter;
        // they are passed as raw words, so any value binds.
        if (!p && c.variadic && i >= params.length) return true;
        return this.matchParameter(this.paramDescriptor(c, p && (p.rawType || p.type), p && p.type),
          this.exprDescriptor(arg, fn)) > 0;
      });
    });
    if (!viable.length) {
      if (debug('DEBUG_CALL')) {
        for (const c of candidates || []) {
          const params = c.params || [];
          process.stderr.write(`  no viable ${where} '${c.name || c.owner}': arity=${this.arityMatches(c, args)}\n`);
          args.forEach((arg, i) => {
            const p = params[i];
            const pd = this.paramDescriptor(c, p && (p.rawType || p.type), p && p.type);
            const ad = this.exprDescriptor(arg, fn);
            let s = 0;
            try { s = this.matchParameter(pd, ad); } catch (e) { s = `ERR ${e.message}`; }
            process.stderr.write(`    arg${i} pd=${JSON.stringify(pd)} ad=${JSON.stringify(ad)} s=${s}\n`);
          });
        }
      }
      return null;
    }
    // A dependent (template-parameter) argument has no concrete type until
    // instantiation. C++ defers overload resolution in that case, so a tie
    // between candidates is not an error here; keep the best-scoring one.
    const hasUnknownArg = args.some(
      (arg) => this.exprDescriptor(arg, fn).kind === 'unknown');
    let best = viable[0];
    let bestScore = -Infinity;
    let ambiguous = false;
    for (const c of viable) {
      const params = c.params || [];
      let score = 0;
      for (let i = 0; i < args.length; i++) {
        const p = params[i] || (params[params.length - 1] &&
          String(params[params.length - 1].type || '').includes('...')
          ? params[params.length - 1] : null);
        if (!p && c.variadic && i >= params.length) {
          score += 1;
          continue;
        }
        const pd = this.paramDescriptor(c, p && (p.rawType || p.type), p && p.type);
        const ad = this.exprDescriptor(args[i], fn);
        let s = this.matchParameter(pd, ad);
        if (debug('DEBUG_PD')) {
          process.stderr.write(`pd ${functionSig(c)} i=${i} pd=${JSON.stringify(pd)} ad=${JSON.stringify(ad)} s=${s}\n`);
        }
        // We do not model move semantics. When an rvalue-reference overload ties
        // with its `const T&` counterpart (`StrongAlias(T&&)` vs
        // `StrongAlias(const T&)`), prefer the lvalue-reference form instead of
        // reporting a false ambiguity.
        if (p && /&&/.test(String(p.type || ''))) s -= 1;
        // Exact spelling beats a same-ranked promotion (int vs long, etc.).
        // A member type spelled qualified at the call site
        // (`Alias::flag_type`) still matches the unqualified declaration
        // (`flag_type`) inside the class.
        if (pd.base && ad.base && (pd.base === ad.base ||
            this.canonicalNumericBase(pd.base) === this.canonicalNumericBase(ad.base) ||
            ad.base.endsWith('::' + pd.base))) s += 2;
        score += s;
      }
      // Prefer a concrete function over a template with the same score.
      if (c.templateParams && c.templateParams.length) score -= 3;
      // Prefer a definition over a mere declaration.
      if (!c.body) score -= 1;
      if (debug('DEBUG_SCORES')) {
        process.stderr.write(`score ${functionSig(c)}${c.body ? '' : ' (decl)'}[${(c.params || []).map((p) => (p.rawType ? p.rawType + '|' : '') + p.type).join(',')}] = ${score}\n`);
      }
      if (score > bestScore) {
        best = c;
        bestScore = score;
        ambiguous = false;
      } else if (score === bestScore && c !== best &&
                 functionSig(c) !== functionSig(best)) {
        ambiguous = true;
      }
    }
    if (ambiguous && !hasUnknownArg) {
      // Permissive mode keeps the best-scoring candidate instead of refusing
      // the whole translation unit; strict mode still reports the ambiguity.
      if (this.strict) {
        if (debug('DEBUG_OVERLOAD')) {
          const sigs = viable.map((c) => `${functionSig(c)}${c.body ? '' : ' (decl)'}[${(c.params || []).map((p) => (p.rawType ? p.rawType + '|' : '') + p.type).join(',')}]`);
          process.stderr.write(`ambiguous ${where} at line ${args[0] && args[0].line} in ${fn && fn.owner ? fn.owner + '::' : ''}${fn && fn.name}: ${sigs.join(' | ')}\n`);
          for (const a of args) process.stderr.write(`  arg ${JSON.stringify(this.exprDescriptor(a, fn))}\n`);
        }
        throw new CompileError(`ambiguous call to overloaded ${where}`, {
          line: args[0] && args[0].line,
        });
      }
    }
    if (best.templateParams && best.templateParams.length) {
      const inferred = this.inferTemplateArgs(best, args, fn);
      const explicit = Array.isArray(explicitTargs)
        ? explicitTargs
        : (typeof explicitTargs === 'string' && explicitTargs.length
          ? splitTypeArgs(explicitTargs.replace(/^\s*</, '').replace(/>\s*$/, ''))
          : []);
      // C++ permits leading template arguments to be supplied explicitly and
      // the rest inferred from the call.
      for (let i = 0; i < explicit.length && i < inferred.length; i++) {
        if (explicit[i]) inferred[i] = explicit[i];
      }
      best = this.specializeFunction(best, inferred);
    }
    return best;
  },

  /**
   * True when `cls` has a single-argument constructor that accepts `arg`,
   * making an implicit conversion from `arg` to `cls` legal in overload
   * resolution (`std::string` from a string literal, for example).
   * @param {string} cls @param {any} arg
   */
  hasConvertingCtor(cls, arg) {
    if (!cls || !arg || arg.kind === 'unknown' || arg.kind === 'class') return false;
    if (this._conversionDepth) return false;
    if (debug('DEBUG_CONV')) {
      this._hccDepth = (this._hccDepth || 0) + 1;
      if (this._hccDepth > 30) {
        process.stderr.write(`HCC-DEEP cls=${cls} arg=${arg.kind}\n`);
        throw new Error('hasConvertingCtor recursion');
      }
    }
    try {
      return !!this.selectConvertingCtor(cls, arg, null);
    } finally {
      if (debug('DEBUG_CONV')) this._hccDepth--;
    }
  },

  /**
   * Resolve a user-defined binary operator (`a + b` -> `operator+`).
   *
   * A member operator is called with the left operand as `this`; a free
   * operator is called with both operands. Returning null means "no user
   * operator applies", so the built-in string/pointer/numeric lowering runs.
   *
   * @param {string} op @param {any} left @param {any} right @param {Fn} fn
   * @returns {{target:any, member:boolean}|null}
   */
  resolveOperatorOverload(op, left, right, fn) {
    if (!this.classFields || this.classFields.size === 0) return null;
    if (debug('COUNT_OP')) {
      this._opCount = (this._opCount || 0) + 1;
      if (this._opCount % 10000 === 0) process.stderr.write(`OPCALL ${this._opCount} ${op} ${left && left.kind}/${right && right.kind}\n`);
    }
    const leftClass = this.objectClass(left, fn) ||
      this.classTypeName(this.exprType(left, fn));
    const rightClass = this.objectClass(right, fn) ||
      this.classTypeName(this.exprType(right, fn));
    // C++ only considers a user-defined operator when at least one operand is
    // a class (or enum) type. Without this guard `a.x + b.x` inside
    // `operator+` would recursively call the operator with two ints.
    if (!leftClass && !rightClass) return null;
    // User-defined operators require at least one operand with class or enum
    // type. A pointer to a class (`External*`, descriptor `classptr`) is not a
    // class type: `val_ == nullptr` is a built-in pointer comparison, not a
    // call to a same-named member operator. The mini-STL `std::string`
    // describes as `kind: 'string'` once normalised; it is a real class whose
    // comparison operators must still be considered. Plain C strings also
    // describe as `string`, but with a `char*` base, and stay non-class.
    const nonClassOperatorKind = (d) => !d ||
      (d.kind !== 'class' && d.kind !== 'enum' &&
       !(d.kind === 'string' && !d.isPtr && this.isStringClassType(d.base)));
    if (nonClassOperatorKind(this.exprDescriptor(left, fn)) &&
        nonClassOperatorKind(this.exprDescriptor(right, fn))) {
      return null;
    }
    if (leftClass) {
      const methods = this.findMethodCandidates(leftClass, 'operator' + op);
      if (methods.length) {
        const target = this.selectOverload(methods, [right], fn, `operator '${op}'`);
        if (target) return { target, member: true };
      }
    }
    const free = this.candidatesFor(null, 'operator' + op);
    if (debug('DEBUG_CONV')) process.stderr.write(`OVLOOK op=${op} leftClass=${leftClass} free=${free.length} key=${mangle('operator' + op)}\n`);
    if (free.length) {
      const target = this.selectOverload(free, [left, right], fn, `operator '${op}'`);
      if (target) return { target, member: false };
    }
    return null;
  },

  /**
   * Pick a one-argument constructor of `cls` that accepts `arg` by implicit
   * conversion. Copy/move constructors (class-typed parameters) are excluded:
   * they do not convert a non-class argument, and allowing them here would
   * recurse when the constructor itself is emitted.
   * @param {string} cls @param {any} arg @param {Fn|null} fn
   * @returns {any|null}
   */
  selectConvertingCtor(cls, arg, fn) {
    if (!cls || !arg || arg.kind === 'unknown' || arg.kind === 'class') return null;
    if (!this.classFields || !this.classFields.has(cls)) return null;
    const ctors = [];
    for (const c of this.candidatesFor(cls, cls)) {
      if (!c || !c.isConstructor) continue;
      const ps = c.params || [];
      if (ps.length !== 1) continue;
      const rawT = ps[0].rawType || ps[0].type;
      const normT = ps[0].type;
      const pd = this.paramDescriptor(c, rawT, normT);
      if (pd.kind === 'class' || (pd.kind === 'classptr' && pd.isRef)) continue;
      // A copy/move constructor's parameter names the class itself (possibly
      // spelled with the template's unsubstituted name). It is not a
      // conversion from some other type; selecting it would re-enter this
      // same conversion forever.
      const paramClass = this.resolveClassType(stripRefType(normT)) ||
        this.resolveClassType(stripRefType(rawT));
      if (paramClass && this.isDerivedClass(paramClass, cls)) continue;
      // The parameter may spell the same class template before its
      // specialization has been materialised (`ReturnValue<T>` vs.
      // `ReturnValue<int>`), so compare template base names too. Selecting a
      // copy/move constructor here would re-enter conversion forever.
      const baseOf = (t) => String(t || '')
        .replace(/<.*$/, '').replace(/^.*::/, '').trim();
      if (baseOf(stripRefType(normT)) === baseOf(cls) ||
          baseOf(stripRefType(rawT)) === baseOf(cls)) continue;
      ctors.push(c);
    }
    if (!ctors.length) return null;
    this._conversionDepth = (this._conversionDepth || 0) + 1;
    try {
      const chosen = this.selectOverload(ctors, [arg], fn, `constructor '${cls}'`);
      if (debug('DEBUG_CONV')) process.stderr.write(`SELCONV cls=${cls} arg=${arg&&arg.kind} chosen=${chosen && chosen.name} params=${chosen && JSON.stringify((chosen.params||[]).map(p=>p.type))}\n`);
      return chosen;
    } finally {
      this._conversionDepth--;
    }
  },

  /**
   * Resolve the symbol for a class's constructor, instantiating a forwarding
   * constructor template (`template <typename... Args> Ctor(Args&&...)`) when
   * the class itself is concrete.
   * @param {string} className @param {any[]} args @param {Fn} fn
   * @returns {string|null}
   */
  resolveCtorSymbol(className, args, fn) {
    if (!className) return null;
    const cands = this.candidatesFor(className, className);
    if (debug('DEBUG_CTOR')) {
      process.stderr.write('RESOLVECTOR ' + className + ' args=' + JSON.stringify((args || []).map((a) => a && a.kind)) +
        ' cands=' + JSON.stringify(cands.map((c) => (c.owner || '') + '::' + c.name + '(' + (c.params || []).map((p) => p.type).join(',') + ')')) + '\n');
    }
    const ctor = this.selectOverload(
      cands, args || [], fn,
      `constructor '${className}'`);
    if (!ctor) return null;
    return ctor.symbol || symbolName(ctor.owner, ctor.name);
  },

  /**
   * Find every implemented method with a name in a class or its bases.
   * Results are cached per `class::method` pair for the top-level call; the
   * recursive base walk shares the `seen` set and is not cached.
   * @param {string} className @param {string} methodName @param {Set<string>} [seen]
   */
  findMethodCandidates(className, methodName, seen = new Set()) {
    if (!className || seen.has(className) || !this.classMap) return [];
    const cacheable = seen.size === 0;
    /** @type {string|null} */
    let cacheKey = null;
    if (cacheable) {
      cacheKey = `${className}\0${methodName}`;
      const hit = this.findMethodCache.get(cacheKey);
      if (hit) return hit;
    }
    seen.add(className);
    const cls = this.classMap.get(className);
    if (!cls) return [];
    const out = [];
    const push = (m) => {
      if (m && !out.includes(m)) out.push(m);
    };
    for (const m of cls.members || []) {
      if (m && m.kind === 'function' && m.name === methodName && m.body) push(m);
    }
    for (const m of this.candidatesFor(className, methodName)) {
      if (m && m.body) push(m);
    }
    if (out.length === 0 && cls.bases && cls.bases.length > 0) {
      // No declaration here: search every base. A secondary base's methods are
      // callable after adjusting `this` to its subobject offset.
      for (const b of cls.bases) {
        if (!b || typeof b.name !== 'string') continue;
        for (const m of this.findMethodCandidates(b.name, methodName, seen)) {
          if (!out.includes(m)) out.push(m);
        }
      }
    }
    if (cacheKey !== null) this.findMethodCache.set(cacheKey, out);
    return out;
  },

  /**
   * Find a flattened class method by its bare name.
   * @param {string} name
   */
  lookupMethod(name) {
    for (const f of this.fns.values()) {
      if (f.name === name && f.owner) return f;
    }
    return null;
  },

  /**
   * Infer concrete template arguments for a call from the declared parameter
   * types and the argument expressions at the call site.
   * @param {any} target @param {any[]} args @param {Fn} fn
   * @returns {string[]}
   */
  inferTemplateArgs(target, args, fn) {
    const params = target.templateParams || [];
    const packNames = new Set(target.templateParamPacks || params.packs || []);
    /** @type {Record<string,string>} */
    const map = {};
    const decls = target.params || [];
    for (let pi = 0; pi < decls.length; pi++) {
      const ptype = decls[pi] && decls[pi].type;
      if (!ptype || !args || !args[pi]) continue;
      let concrete = this.inferExprType(args[pi], fn);
      if (!concrete || concrete === 'int' || concrete === 'ptr') continue;
      // Strip parameters already inferred from earlier arguments so a
      // `Pair<K, V>` parameter can bind both names in turn.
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
    const out = [];
    for (const tp of params) out.push(map[tp] || 'int');
    return out;
  },

  /**
   * Instantiate a function template for concrete type arguments and register
   * the specialization so it is emitted later in the same pass.
   * @param {any} target @param {string[]} typeArgs @returns {any}
   */
  specializeFunction(target, typeArgs) {
    const params = target.templateParams || [];
    /** @type {Record<string,string>} */
    const map = {};
    const bound = bindTemplateArgs(params, typeArgs || [], target.templateParamPacks);
    Object.assign(map, bound.map);
    const packs = bound.packs;

    // Cache by (template identity, concrete arguments) so repeated call sites
    // reuse one specialization instead of minting a fresh copy each time.
    // Without this, every call to a template adds another function body to
    // the emission queue, which explodes on large headers.
    if (!this.fnSpecializations) this.fnSpecializations = new Map();
    const cacheKey = `${target.symbol || target.name}|${params.map((p) => map[p]).join(',')}`;
    const cached = this.fnSpecializations.get(cacheKey);
    if (cached) return cached;

    const keyName = `${target.name}__${params.map((p) => mangle(map[p])).join('__')}`;
    const baseSymbol = target.owner ? symbolName(target.owner, keyName) : mangle(keyName);
    let symbol = baseSymbol;
    let n = 2;
    while (this.fns.has(symbol) && this.fns.get(symbol) !== target) {
      symbol = `${baseSymbol}__${n++}`;
    }
    const existing = this.fns.get(symbol);
    if (existing) {
      this.fnSpecializations.set(cacheKey, existing);
      return existing;
    }

    const inst = substTypes(target, map, packs);
    inst.name = keyName;
    inst.symbol = symbol;
    inst.templateParams = null;
    inst.isInstantiation = true;
    this.fns.set(symbol, inst);
    this.retTypes.set(symbol, normalizeRet(inst.retType));
    this.fnSpecializations.set(cacheKey, inst);
    this.indexMethod(inst);
    // The original template body was never scanned: lambdas inside a
    // specialization are cloned AST nodes without a registered function yet.
    this.registerLambdas(this.program || { fields: [] }, inst);
    return inst;
  },

  /**
   * Find a method declaration (body may be absent) for `methodName` in
   * `className` or its bases. Used to synthesize a stub when only a prototype
   * is available, which is the common case for header-only translation units.
   * @param {string} className @param {string} methodName
   * @param {Set<string>} [seen]
   * @returns {any|null}
   */
  findDeclaredMethod(className, methodName, seen = new Set()) {
    if (!className || seen.has(className) || !this.classMap) return null;
    seen.add(className);
    const cls = this.classMap.get(className);
    if (!cls) return null;
    for (const m of cls.members || []) {
      if (m && m.kind === 'function' && m.name === methodName) return m;
    }
    const declared = this.candidatesFor(className, methodName).find((m) => m);
    if (declared) return declared;
    if (cls.bases && cls.bases.length > 0) {
      return this.findDeclaredMethod(cls.bases[0].name, methodName, seen);
    }
    return null;
  },

  /**
   * Register a bodyless function as a stub returning 0 so calls to it link.
   * @param {any} decl @param {string} methodName
   * @param {boolean} [allowInStrict] permit the stub in strict mode (used for
   *   inherited declarations, whose bodies may live in another translation
   *   unit that this build cannot see)
   * @returns {string} label
   */
  makeStub(decl, methodName, allowInStrict = false) {
    if (this.strict && !allowInStrict) {
      throw new CompileError(`undefined function '${methodName}' (no body in this build)`, decl);
    }
    const retType = normalizeRet(decl && decl.retType);
    const stubName = mangle(`__stub_${(decl && decl.owner) || ''}_${methodName}`);
    if (!this.fns.has(stubName)) {
      const body = { kind: 'block', body: [] };
      if (retType === 'void') body.body.push({ kind: 'return', value: null });
      else body.body.push({ kind: 'return', value: { kind: 'num', value: 0 } });
      const stub = {
        kind: 'function',
        name: stubName,
        params: [],
        retType: retType === 'void' ? 'void' : retType,
        body,
        mods: [],
        line: decl && decl.line,
      };
      this.fns.set(stubName, stub);
      this.retTypes.set(stubName, retType);
    }
    if (!this.stubNames.has(stubName)) {
      this.stubNames.add(stubName);
      this.stubbed.push({ name: stubName, reason: 'declared but not defined in this build' });
    }
    return stubName;
  },

  /**
   * Find an implemented method named `methodName` in `className` or its bases.
   * @param {string} className @param {string} methodName
   * @param {Set<string>} [seen]
   * @returns {any|null}
   */
  findMethod(className, methodName, seen = new Set()) {
    if (!className || seen.has(className) || !this.classMap) return null;
    seen.add(className);
    const cls = this.classMap.get(className);
    if (!cls) return null;
    for (const m of cls.members || []) {
      if (m && m.kind === 'function' && m.name === methodName && m.body) return m;
    }
    // Out-of-class definition (`Ret Class::method(...)`): the body lives in the
    // function table rather than in the class's member list.
    const defined = this.candidatesFor(className, methodName).find((m) => m && m.body);
    if (defined) return defined;
    if (cls.bases && cls.bases.length > 0) {
      return this.findMethod(cls.bases[0].name, methodName, seen);
    }
    return null;
  },

  /** Emit a minimal function body that returns 0 (used for unresolved externs). */

  emitStubFunction() {
    const a = this.a;
    a.emit(this.enc.stpPre(29, 30, 31, -16));
    a.emit(this.enc.addImm(29, 31, 0));
    a.movImm(0, 0);
    a.emit(this.enc.ldpPost(29, 30, 31, 16));
    a.emit(this.enc.ret());
  },

  /**
   * Emit a call to a resolved operator overload. Returns the normalised result
   * type (`int` for class-valued results, which are carried as pointers).
   * @param {{target:any, member:boolean}} ov @param {any} e @param {Fn} fn
   */
  emitOperatorOverload(ov, e, fn) {
    const a = this.a;
    const target = ov.target;
    if (debug('DEBUG_CONV')) process.stderr.write(`OV op=${e.op} target=${target.owner}::${target.name} params=${JSON.stringify((target.params||[]).map(p=>p.type))} member=${ov.member}\n`);
    if (ov.member) this.emitArgs([e.right], target.params, fn, e.left);
    else this.emitArgs([e.left, e.right], target.params, fn);
    a.bl(target.symbol || symbolName(target.owner, target.name));
    this.emitStackCleanup();
    return this.retOf(target);
  },

  /** Score one argument against one declared parameter. */

  matchParameter(param, arg) {
    if (!param || param.kind === 'unknown' || param.kind === 'any') return 1;
    // An expression whose static type we could not work out can bind to
    // anything, so it must not make a candidate non-viable.
    if (!arg || arg.kind === 'unknown') return 1;
    if (param.kind === 'class') {
      if (arg.kind === 'class' && this.isDerivedClass(arg.cls, param.cls)) return 5;
      if (arg.kind === 'classptr' && arg.isRef &&
          this.isDerivedClass(arg.cls, param.cls)) return 3;
      if (this.hasConvertingCtor(param.cls, arg)) return 2;
      return 0;
    }
    if (param.kind === 'classptr') {
      if (arg.kind === 'class') {
        // `T&` binds an lvalue; `T*` requires an explicit address.
        return param.isRef && this.isDerivedClass(arg.cls, param.cls) ? 5 : 0;
      }
      if (param.isRef && arg.kind !== 'classptr' &&
          this.hasConvertingCtor(param.cls, arg)) {
        return 2;
      }
      if (arg.kind === 'classptr' || arg.kind === 'ptr') {
        if (!arg.cls) return param.base === 'void' ? 2 : 1;
        if (this.isDerivedClass(arg.cls, param.cls)) return 4;
        if (this.isDerivedClass(param.cls, arg.cls)) return 3;
        return 1;
      }
      if (arg.kind === 'cstr' && param.cls === 'char') return 3;
      if (arg.zero) return 2;
      return 0;
    }
    if (param.kind === 'cstr') {
      if (arg.kind === 'string') return 5;
      if (arg.kind === 'cstr') return 4;
      if (arg.kind === 'ptr' &&
          typeof arg.base === 'string' && /char/.test(arg.base.replace(/\s+/g, ''))) {
        return 3;
      }
      if (arg.zero) return 2;
      return 0;
    }
    if (param.kind === 'string') {
      if (arg.kind === 'string') {
        // A raw C string literal converts to `std::string`, but an overload
        // taking a `const char*` binds it directly and must win.
        if (this.isStringClassType(param.base) && arg.base &&
            !this.isStringClassType(arg.base) && arg.base !== param.base) {
          return 2;
        }
        return 5;
      }
      if (arg.kind === 'cstr') return 3;
      if (arg.zero) return 1;
      return 0;
    }
    if (param.kind === 'float') {
      if (arg.kind === 'float') return 5;
      if (arg.kind === 'int') return 2;
      return 0;
    }
    if (param.kind === 'enum') {
      if (arg.kind === 'enum') return arg.cls === param.cls ? 6 : 1;
      // A scoped enum (`enum class`) does not implicitly convert from int.
      if (arg.kind === 'int') return param.scoped ? 0 : 2;
      if (arg.zero) return 1;
      return 0;
    }
    if (param.kind === 'int') {
      if (arg.kind === 'int') return 5;
      if (arg.kind === 'float') return 2;
      // Unscoped C/C++ enums implicitly convert to their underlying integer
      // type; a scoped `enum class` does not.
      if (arg.kind === 'enum') return arg.scoped ? 0 : 3;
      if (arg.kind === 'ptr' || arg.kind === 'classptr' || arg.kind === 'cstr') return 1;
      return 0;
    }
    if (param.kind === 'ptr') {
      if (arg.kind === 'ptr' || arg.kind === 'classptr') {
        // Prefer a pointer to exactly the same type over any other pointer,
        // which decides between overloads such as `Atomic8*`/`Atomic16*`.
        if (param.base && arg.base && param.base === arg.base) return 6;
        if (param.base === 'void' || arg.base === 'void') return 2;
        return 3;
      }
      if (arg.kind === 'cstr') return 3;
      if (arg.zero) return 2;
      if (arg.kind === 'class') return 1;
      return 0;
    }
    return 1;
  },

  /** Check whether an argument list can bind to a candidate's parameters. */

  resolveCallTarget(c, args, fn, where, templateArgs = null) {
    if (!c) return null;
    if (c.kind === 'var') {
      if (fn.owner) {
        const methods = this.findMethodCandidates(fn.owner, c.name);
        if (methods.length) return this.selectOverload(methods, args, fn, `method '${c.name}'`, templateArgs);
      }
      const free = this.candidatesFor(null, c.name);
      if (free.length) return this.selectOverload(free, args, fn, `function '${c.name}'`, templateArgs);
      const methods = this.lookupMethodCandidates(c.name);
      if (methods.length) return this.selectOverload(methods, args, fn, `method '${c.name}'`, templateArgs);
      return null;
    }
    if (c.kind === 'member') {
      const cls = this.objectClass(c.object, fn);
      if (cls) {
        const methods = this.findMethodCandidates(cls, c.name);
        if (methods.length) return this.selectOverload(methods, args, fn, `method '${c.name}'`, templateArgs);
      }
      if (c.object && c.object.kind === 'var' && this.classMap &&
          this.classMap.has(c.object.name)) {
        const methods = this.findMethodCandidates(c.object.name, c.name);
        if (methods.length) return this.selectOverload(methods, args, fn, `method '${c.name}'`, templateArgs);
      }
      const free = this.candidatesFor(null, c.name);
      if (free.length) return this.selectOverload(free, args, fn, `function '${c.name}'`, templateArgs);
      const methods = this.lookupMethodCandidates(c.name);
      if (methods.length) return this.selectOverload(methods, args, fn, `method '${c.name}'`, templateArgs);
    }
    return null;
  },

  /** Fold a template argument spelled as a named constant to its value. */

  foldTemplateArg(arg) {
    const s = String(arg || '').trim();
    if (!s || /^-?\d+$/.test(s)) return s;
    const v = this.constExprValue({ kind: 'var', name: s, line: 0 }, new Set());
    if (v !== null && v !== undefined) return String(v);
    // Non-type arguments may be integer expressions after substitution
    // (`priority_tag<N - 1>` becomes `priority_tag<1-1>`). Folding them
    // matters: an unfolded `1-1-1-…` spelling instantiates a fresh class at
    // every level and never terminates.
    const arith = this.evalIntExprText(s);
    return arith === null ? s : String(arith);
  },

  /** Rebuild the bare-name method index from the current function table. */

  rebuildMethodIndex() {
    /** @type {Map<string, any[]>} */
    const index = new Map();
    for (const f of this.fns.values()) {
      if (!f || !f.owner || !f.name) continue;
      let list = index.get(f.name);
      if (!list) {
        list = [];
        index.set(f.name, list);
      }
      if (!list.includes(f)) list.push(f);
    }
    this.methodNameIndex = index;
    this.findMethodCache.clear();
  },

  indexMethod(f) {
    if (!this.methodNameIndex || !f || !f.owner || !f.name) return;
    let list = this.methodNameIndex.get(f.name);
    if (!list) {
      list = [];
      this.methodNameIndex.set(f.name, list);
    }
    if (!list.includes(f)) list.push(f);
  },
};
