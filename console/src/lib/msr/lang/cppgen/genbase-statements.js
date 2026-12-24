/**
 * Statement, function, global-storage and label bookkeeping shared by both code generators.
 *
 * Mixin for {@link GenBase}; the bodies are the same code that lived in the
 * single class before the split. The importing shell fixes the attach order.
 */

import {
  align,
  EMPTY_NAME_SET,
  CompileError,
  Fn,
  mangle,
  symbolName,
  f64bits,
  pointeeType,
  isRefType,
  stripRefType,
  typeOfName,
} from './shared.js';

export const GenBaseStatements = {
  /**
   * Resolve the shared front half of an assignment. Operator overloads,
   * member/static targets, bare field names inside methods and unresolved
   * globals all stop here; a plain local store falls through to the ISA body.
   *
   * @returns {any|null} the local variable descriptor when the caller should
   * continue, or `null` when this method already handled the assignment
   */
  resolveAssignment(s, fn) {
    const a = this.a;
    if (this.classFields && this.classFields.size &&
        (s.target.kind === 'var' || s.target.kind === 'member') &&
        this.isClassValueExpr(s.target, fn)) {
      const targetClass = this.objectClass(s.target, fn);
      if (targetClass) {
        const methods = this.findMethodCandidates(targetClass, 'operator' + s.op);
        if (methods.length) {
          const target = this.selectOverload(methods, [s.value], fn,
            `operator '${s.op}'`);
          if (target) {
            this.emitArgs([s.value], target.params, fn, s.target);
            a.bl(target.symbol || symbolName(target.owner, target.name));
            this.emitStackCleanup();
            return null;
          }
        }
      }
    }

    if (s.target.kind === 'member') {
      const sm = this.qualifiedStaticMember(s.target, fn);
      if (sm) {
        const g = this.globals.get(sm.key);
        if (g) { this.assignGlobal(s, g, fn); return null; }
      }
      const cls = this.objectClass(s.target.object, fn);
      const off = cls ? this.classFieldOffset(cls, s.target.name) : -1;
      if (off < 0 && cls) {
        const stat = this.staticMemberFor(cls, s.target.name);
        if (stat) {
          const g = this.globals.get(stat.key);
          if (g) { this.assignGlobal(s, g, fn); return null; }
        }
      }
      if (!cls && this.isNamespaceQualifier(s.target.object, fn)) {
        const g = this.globals.get(s.target.name);
        if (g) { this.assignGlobal(s, g, fn); return null; }
      }
      if (off < 0 && this.isCpp()) {
        if (this.strict) {
          this.reportUnknownMember(s, fn);
          throw new CompileError(`assignment to unknown member '${s.target.name}'`, s);
        }
        if (s.value) this.expr(s.value, fn);
        else a.movImm(0, 0);
        return null;
      }
    }

    if (s.target.kind !== 'var') {
      this.assignThroughAddress(s, fn);
      return null;
    }
    const v = fn.lookup(s.target.name);
    if (!v) {
      const g = this.globals.get(s.target.name);
      if (g) { this.assignGlobal(s, g, fn); return null; }
      if (fn.owner) {
        const off = this.classFieldOffset(fn.owner, s.target.name);
        if (off >= 0) {
          s.target = { kind: 'member', object: { kind: 'var', name: 'this' }, name: s.target.name };
          this.assignThroughAddress(s, fn);
          return null;
        }
        const stat = this.staticMemberFor(fn.owner, s.target.name);
        if (stat) {
          const g = this.globals.get(stat.key);
          if (g) { this.assignGlobal(s, g, fn); return null; }
        }
      }
      if (this.isCpp() && !this.strict) { this.expr(s.value, fn); return null; }
      throw new CompileError(`assignment to unknown variable '${s.target.name}'`, s);
    }
    return v;
  },

  /** Optional diagnostic hook before an unresolved member assignment throws. */
  reportUnknownMember() {},

  /**
   * Expand a default lambda capture (`[&]`/`[=]`) into the explicit names the
   * body actually uses from the enclosing scope. Bare member access captures
   * `this`; functions, types, enums and namespace names are not captured.
   * @param {any} lambda @param {string|null} owner
   * @param {Set<string>} globalNames @param {() => Set<string>} enclosingDeclared
   * @returns {string[]}
   */
  defaultCaptureNames(lambda, owner, globalNames, enclosingDeclared) {
    const declared = this.collectDeclaredNames(lambda.body);
    for (const p of lambda.params || []) if (p && p.name) declared.add(p.name);
    const refs = this.collectVarRefs(lambda.body);
    const ownerFields = (owner && this.classFields.get(owner)) || [];
    /** @type {string[]} */
    const out = [];
    let needsThis = false;
    for (const name of refs) {
      if (declared.has(name)) continue;
      if (name === 'this') { needsThis = true; continue; }
      if (this.candidatesFor(null, name).length) continue;
      if (this.lookupMethodCandidates(name).length) continue;
      if (this.classMap && this.classMap.has(name)) continue;
      if (this.enumDecls && this.enumDecls.has(name)) continue;
      if (this.enumValues && this.enumValues.has(name)) continue;
      if (globalNames.has(name)) { out.push(name); continue; }
      if (ownerFields.some((f) => f.name === name)) { needsThis = true; continue; }
      if (this.staticMembers) {
        let isStatic = false;
        for (const key of this.staticMembers.keys()) {
          if (key.endsWith(`::${name}`)) { isStatic = true; break; }
        }
        if (isStatic) { out.push(name); continue; }
      }
      if (enclosingDeclared.has(name)) out.push(name);
    }
    if (needsThis && owner) out.push('this');
    return [...new Set(out)];
  },

  /**
   * Register each lambda body as an ordinary function. A capturing lambda
   * gets a hidden `__env` first parameter and reads its captures from a heap
   * closure object; non-capturing lambdas
   * become plain function addresses.
   */
  registerLambdas(program, onlyFn = null) {
    // The parser records whether the unit contains any lambda. When it does
    // not (the common case), skip walking every function body.
    if (program && program.hasLambda === false) return;
    /** @type {Set<string>} */
    const globalNames = new Set();
    for (const d of (program && program.fields) || []) {
      if (!d || !d.isGlobal) continue;
      if (d.name) globalNames.add(d.name);
      if (d.storageKey) globalNames.add(d.storageKey);
    }
    const scan = (node, owner, declaredNames) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) scan(x, owner, declaredNames); return; }
      if (node.kind === 'lambda') {
        if (node.lambdaName && this.fns.has(node.lambdaName)) return;
        let captures = node.captures || [];
        const def = captures.find((c) => c && c.default);
        if (def) {
          // A default capture stands for every enclosing name the body uses.
          const explicit = captures.filter((c) => !c.default)
            .map((c) => ({ name: c.name, byRef: !!c.byRef }));
          const free = this.defaultCaptureNames(
            node, owner, globalNames, declaredNames());
          captures = explicit.slice();
          for (const name of free) {
            if (captures.some((c) => c.name === name)) continue;
            // `this` is always captured by value, even in a `[&]` lambda.
            captures.push({ name, byRef: name === 'this' ? false : !!def.byRef });
          }
          node.captures = captures;
        }
        const name = `__lambda_${this.lambdaState.seq++}`;
        node.lambdaName = name;
        // A lambda that captures `this` resolves bare member names against the
        // enclosing class. The capture itself lives in a local slot, which
        // fieldAddrViaThis finds through ordinary name lookup.
        const capturesThis = captures.some((c) => c && c.name === 'this');
        const lambdaOwner = capturesThis ? owner : null;
        if (captures.length) {
          // A capturing lambda receives a hidden environment pointer as its
          // first argument and reads its captures from the closure object.
          node.lambdaCaptures = captures.map((c, i) => ({
            name: c.name, byRef: !!c.byRef, index: i,
          }));
          this.registerFunction({
            kind: 'function', name, symbol: name, owner: null,
            enclosingOwner: lambdaOwner,
            params: [{ name: '__env', type: 'void*' }, ...(node.params || [])],
            retType: node.retType || null, body: node.body, isLambda: true,
            hasStaticLocal: node.hasStaticLocal, hasLambda: node.hasLambda,
            lambdaCaptures: node.lambdaCaptures, line: node.line,
          });
        } else {
          this.registerFunction({
            kind: 'function', name, symbol: name, owner: null,
            enclosingOwner: lambdaOwner,
            params: node.params || [], retType: node.retType || null,
            body: node.body, isLambda: true, line: node.line,
            hasStaticLocal: node.hasStaticLocal, hasLambda: node.hasLambda,
          });
        }
        scan(node.body, lambdaOwner || owner, declaredNames);
        return;
      }
      for (const k in node) scan(node[k], owner, declaredNames);
    };
    const fns = onlyFn ? [onlyFn] : [...this.fns.values()];
    for (const f of fns) {
      if (!f) continue;
      // Only bodies that can contain a lambda need to be scanned.
      if (f.hasLambda === false) continue;
      // Most functions contain no capturing lambda at all, so only walk the
      // body for declared names if a default capture actually asks for them.
      let declared = null;
      const declaredNames = () => {
        if (declared === null) {
          declared = this.collectDeclaredNames(f.body);
          for (const p of f.params || []) if (p && p.name) declared.add(p.name);
        }
        return declared;
      };
      scan(f.body, f.owner || f.enclosingOwner, declaredNames);
    }
    // Global/static-member initialisers are emitted by `__global_init`, not by
    // a function body, but they can contain lambdas too.
    if (!onlyFn) {
      for (const d of (program && program.fields) || []) {
        if (!d || !d.init) continue;
        scan(d.init, d.owner || null, () => EMPTY_NAME_SET);
      }
    }
  },

  /**
   * Give every `static` local declaration its own persistent global slot.
   * Called before `__global_init` so initialisers are emitted in order.
   */
  collectStaticLocals() {
    // The parser records whether the translation unit contains any static
    // local. When it does not (the common case), skip walking every function
    // body twice per `generate()` call.
    if (this.program && this.program.hasStaticLocal === false) return;
    let n = 0;
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) { for (const x of node) visit(x); return; }
      if (node.kind === 'vardecl' && node.isStatic) {
        const key = `__staticlocal_${n++}`;
        node.staticKey = key;
        this.addGlobalStorage(key, node);
        return;
      }
      for (const k in node) {
        if (k === 'staticKey') continue;
        visit(node[k]);
      }
    };
    for (const f of this.fns.values()) {
      // Only bodies the parser saw a static local in need this walk.
      if (f.hasStaticLocal === false) continue;
      visit(f.body);
    }
  },

  /**
   * Configure a local or parameter as a C++ reference (`T&`). The slot holds
   * the address of the referent; `class` marks a reference to an object, which
   * reads as the object address rather than a loaded word.
   * @param {{slot:number}} v @param {string} type
   */
  setupRefVar(v, type) {
    if (!v) return;
    const inner = stripRefType(type);
    v.isRef = true;
    v.refValueType = typeOfName(inner);
    const cls = this.valueClassName(inner);
    if (cls) v.class = cls;
    if (!v.class && this.isStreamType(inner)) v.class = 'std::ostream';
    const pcls = this.pointerClassName(inner);
    if (pcls) v.elemClass = pcls;
    if (v.refValueType === 'ptr') v.elemType = pointeeType(inner);
  },

  /**
   * A class-valued container that exposes `size()` and `operator[]`. This is
   * what lets a range-for walk `std::vector`, `std::map`, `std::set`, and the
   * project's own containers without knowing their internal layout.
   * @param {any} e @param {Fn} fn
   * @returns {{cls:string, elemClass:string|null, elemType:string,
   *            elemSize:number}|null}
   */
  rangeContainerInfo(e, fn) {
    const cls = this.objectClass(e, fn);
    if (!cls || !this.isClassValueExpr(e, fn)) return null;
    const subs = this.findMethodCandidates(cls, 'operator[]');
    const sizes = this.findMethodCandidates(cls, 'size');
    if (!subs.length || !sizes.length) return null;
    const sub = this.selectOverload(subs, [{ kind: 'num', value: 0, line: e.line }], fn,
      `operator[] '${cls}'`) || subs[0];
    const raw = sub && sub.retType ? stripRefType(sub.retType) : 'int';
    const elemClass = this.classTypeName(raw) || null;
    return {
      cls,
      elemClass,
      elemType: typeOfName(raw),
      elemSize: elemClass ? this.instanceSize(elemClass) : 8,
    };
  },

  /**
   * Asm label for a C/C++ user label, stable across a forward `goto` and the
   * label's own definition. Created once per function.
   * @param {Fn} fn @param {string} name
   */
  userLabel(fn, name) {
    if (!fn.userLabels) fn.userLabels = new Map();
    let l = fn.userLabels.get(name);
    if (!l) {
      l = `${mangle('ulab_' + name)}$${this.labelSeq++}`;
      fn.userLabels.set(name, l);
    }
    return l;
  },

  /**
   * @param {any} stmt
   * @param {Fn} fn
   */
  emitBlock(stmt, fn) {
    if (!stmt) return;
    if (stmt.kind === 'block') {
      fn.pushScope();
      for (const s of stmt.body) this.emitStmt(s, fn);
      fn.popScope();
      return;
    }
    this.emitStmt(stmt, fn);
  },

  isCpp() {
    return !!(this.program && this.program.lang === 'cpp');
  },

  /**
   * Evaluate a boolean condition. Class values that define `operator bool`
   * (std::optional, smart pointers) are tested through it; everything else
   * uses ordinary truthiness.
   * @param {any} e @param {Fn} fn
   */
  emitCondition(e, fn) {
    const cls = this.objectClass(e, fn);
    if (cls && this.isClassValueExpr(e, fn) &&
        this.findMethodCandidates(cls, 'operatorbool').length) {
      this.call({
        kind: 'call',
        callee: { kind: 'member', object: e, name: 'operatorbool' },
        args: [],
        line: e.line,
      }, fn);
      return;
    }
    this.expr(e, fn);
  },

  /**
   * Static type/class of a name captured by a lambda, looked up in the
   * enclosing function's scope (locals, globals, or bare `this` fields).
   * @param {string} name @param {Fn} fn
   * @returns {{type:string, class:string|null}}
   */
  captureSourceInfo(name, fn) {
    if (name === 'this') return { type: 'ptr', class: fn.owner || null };
    const v = fn.lookup(name);
    if (v) {
      if (v.isRef) {
        if (v.class) return { type: 'int', class: v.class };
        return { type: v.refValueType || v.type || 'int', class: v.elemClass || null };
      }
      if (v.class && v.type !== 'ptr') return { type: 'int', class: v.class };
      return { type: v.type || 'int', class: v.elemClass || null };
    }
    const g = this.globals.get(name);
    if (g) {
      if (g.cls && g.type !== 'ptr') return { type: 'int', class: g.cls };
      return { type: g.type || 'int', class: g.elemClass || null };
    }
    if (fn.owner) {
      const raw = this.classFieldRawType(fn.owner, name);
      if (raw) {
        const type = typeOfName(raw);
        return {
          type,
          class: type === 'ptr'
            ? this.pointerClassName(raw)
            : this.valueClassName(raw),
        };
      }
    }
    return { type: 'int', class: null };
  },

  /** Strip storage qualifiers and pointer/reference suffixes from a type. */

  loadGlobal(g) {
    this.a.addr(0, this.dataVaddr + g.off);
    this.a.emit(this.enc.ldr(0, 0, 0));
  },

  /** Store x0 into a global slot (clobbers x1). */

  storeGlobal(g) {
    const a = this.a;
    a.emit(this.enc.strPre(0, 31, -16));
    a.addr(1, this.dataVaddr + g.off);
    a.emit(this.enc.ldrPost(0, 31, 16));
    a.emit(this.enc.str(0, 1, 0));
  },

  label(hint) {
    return `${mangle(hint)}$${this.labelSeq++}`;
  },

  str(s) {
    return this.pool.str(s);
  },

  /**
   * Assignment to a global variable.
   * @param {any} s @param {any} g @param {Fn} fn
   */
  assignGlobal(s, g, fn) {
    const a = this.a;
    const rawType = ((g.decl && (g.decl.rawType || g.decl.type)) || g.rawType || null);
    if (s.op === '=') {
      const t = this.exprType(s.value, fn);
      this.expr(s.value, fn);
      if (t === 'string') g.type = 'string';
      else if (g.type === 'float') this.coerce(t, 'float');
      else {
        this.coerce(t, 'int');
        this.truncToType(rawType);
      }
      this.storeGlobal(g);
      return;
    }
    if (s.op === '++' || s.op === '--') {
      this.loadGlobal(g);
      const step = this.incrementStep(g);
      if (s.op === '--') a.emit(this.enc.subImm(0, 0, step));
      else a.emit(this.enc.addImm(0, 0, step));
      this.truncToType(rawType);
      this.storeGlobal(g);
      return;
    }
    const op = s.op.slice(0, -1);
    if (g.type === 'float') {
      const vt = this.exprType(s.value, fn);
      this.loadGlobal(g);
      a.emit(this.enc.strPre(0, 31, -16));
      this.expr(s.value, fn);
      this.coerce(vt, 'float');
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));
      a.emit(this.enc.fmovFromGpr(0, 0));
      a.emit(this.enc.fmovFromGpr(1, 1));
      if (op === '+') a.emit(this.enc.fadd(0, 0, 1));
      else if (op === '-') a.emit(this.enc.fsub(0, 0, 1));
      else if (op === '*') a.emit(this.enc.fmul(0, 0, 1));
      else if (op === '/') a.emit(this.enc.fdiv(0, 0, 1));
      else throw new CompileError(`'${s.op}' on a floating point value is not supported`, s);
      a.emit(this.enc.fmovToGpr(0, 0));
      this.storeGlobal(g);
      return;
    }
    if (g.type === 'string') {
      // `char*` word arithmetic (`p += 1` in C), see the local path above.
      if (op === '+' || op === '-') {
        this.loadGlobal(g);
        a.emit(this.enc.strPre(0, 31, -16));
        this.expr(s.value, fn);
        a.emit(this.enc.movReg(1, 0));
        a.emit(this.enc.ldrPost(0, 31, 16));
        this.arith(op, s);
        this.storeGlobal(g);
        return;
      }
      throw new CompileError(`'${s.op}' on a string is not supported`, s);
    }
    this.loadGlobal(g);
    a.emit(this.enc.strPre(0, 31, -16));
    this.expr(s.value, fn);
    a.emit(this.enc.movReg(1, 0));
    a.emit(this.enc.ldrPost(0, 31, 16));
    if ((g.type === 'ptr' || g.elemClass) && (op === '+' || op === '-')) {
      a.movImm(2, this.incrementStep(g));
      a.emit(this.enc.mul(1, 1, 2));
    }
    this.arith(op, s);
    this.truncToType(rawType);
    this.storeGlobal(g);
  },

  /** Print a constant string. @param {string} s */

  emitLiteral(s) {
    if (s.length === 0) return;
    const off = this.str(s);
    this.a.addr(0, this.dataVaddr + off);
    this.a.bl('__print_str');
  },

  /**
   * Static shape of the container in a range-for. Arrays in this backend are
   * heap blocks of whole instances (or one word per element), so a range is
   * just a base pointer plus a constant element count.
   * @param {any} e @param {Fn} fn
   * @returns {{len:number, elemClass:string|null, elemSize:number,
   *            elemType:string, isPointerArray:boolean}|null}
   */
  rangeArrayInfo(e, fn) {
    if (!e) return null;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.isArray) {
        const len = v.arrayLen;
        if (len == null) {
          throw new CompileError(
            `range-for over '${e.name}' needs an array with a constant length`, e);
        }
        const elemClass = v.elemClass || null;
        return {
          len,
          elemClass,
          elemSize: elemClass && !v.isPointerArray
            ? this.instanceSize(elemClass)
            : (v.elemSize != null ? v.elemSize : 8),
          elemType: v.elemType || 'int',
          isPointerArray: !!v.isPointerArray,
        };
      }
      const g = this.globals.get(e.name);
      if (g && g.decl && g.decl.isArray) {
        const len = this.arrayLength(g.decl);
        if (len == null) {
          throw new CompileError(
            `range-for over '${e.name}' needs an array with a constant length`, e);
        }
        const elemClass = this.classOfType(g.decl.type) || null;
        const isPointerArray = !!g.isPointerArray;
        return {
          len,
          elemClass,
          elemSize: elemClass && !isPointerArray
            ? this.instanceSize(elemClass)
            : (g.elemSize != null ? g.elemSize : 8),
          elemType: g.elemType || 'int',
          isPointerArray,
        };
      }
    }
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      const f = cls ? this.classFieldInfo(cls, e.name) : null;
      const shape = f && f.isArray ? this.memberArrayShape(f, cls) : null;
      if (shape) {
        return {
          len: shape.count,
          elemClass: shape.elemClass,
          elemSize: shape.elemSize,
          elemType: typeOfName(f.type),
          isPointerArray: shape.isPointerArray,
        };
      }
    }
    return null;
  },

  /**
   * Reserve one word of storage for a global or static-local declaration.
   * Arrays and class instances keep a pointer in that word and are materialised
   * by `__global_init`.
   * @param {string} key @param {any} d
   */
  addGlobalStorage(key, d) {
    if (isRefType(d.type)) {
      // Namespace-scope references are aliases; the subset has no alias
      // storage, so keep a value slot for the referenced object and let the
      // initialiser materialise it in place.
      d = { ...d, type: String(d.type).replace(/\s*&&?\s*$/, '').trim() || 'int' };
    }
    const existing = this.globals.get(key);
    if (existing) {
      // The same global can be declared more than once (a prototype plus a
      // definition, or a redundant header declaration). They name the same
      // storage, so keep the existing slot and prefer whichever declaration
      // actually carries an initialiser.
      if (!existing.decl.init && d.init) existing.decl = d;
      return;
    }
    const base = this.baseTypeName(d.type);
    const resolved = this.resolveClassType(d.type);
    const cls = (!d.isArray && (resolved || this.classFields.has(base))) ? (resolved || base) : null;
    const off = this.pool.scratch(8);
    // Typedefs may spell the pointee (`Bytef *`); expand before classifying so
    // byte pointers stay one-byte elements.
    const declSpelling = this.expandTypeAliasSpelling(d.type);
    const gtype = typeOfName(declSpelling);
    const elemType = d.isArray ? (this.isCharElemDecl(d.rawType || d.type) ? 'char' : typeOfName(declSpelling))
      : gtype === 'ptr' ? pointeeType(declSpelling) : null;
    const elemClass = d.isArray ? this.classOfType(d.type)
      : gtype === 'ptr' ? this.pointerClassName(declSpelling) : null;
    const info = { name: key, off, type: gtype, decl: d, cls, elemType, elemClass };
    if (d.isArray) {
      info.isPointerArray = elemType === 'ptr' || elemType === 'string';
      info.dimCount = (d.arrayDims && d.arrayDims.length) || 1;
      const pc = this.pointerClassName(d.type);
      if (info.isPointerArray && pc) info.elemClass = pc;
      // Strides for multi-dimensional arrays: `rowSize` steps one first-level
      // subscript (`a[i]`), `elemSize` steps the innermost one (`a[i][j]`).
      info.elemSize = info.elemClass ? this.instanceSize(info.elemClass)
        : this.elemStorageWidth(d.rawType || d.type);
      if (d.multiDim && d.arrayDims && d.arrayDims.length > 1) {
        let stride = 1;
        for (let i = 1; i < d.arrayDims.length; i++) {
          const dim = d.arrayDims[i];
          let v = null;
          if (dim && dim.kind === 'num') v = Math.trunc(dim.value);
          else if (dim) v = this.constExprValue(dim, new Set(), d.owner || null);
          stride *= (v === null ? 1 : Math.max(0, v));
        }
        info.rowSize = stride * info.elemSize;
      }
    }
    this.globals.set(key, info);
    this.globalOrder.push(info);
  },

  /**
   * Reserve one word of zero-initialised storage per global declaration.
   * Arrays and class instances keep a pointer in that word and are materialised
   * by `__global_init` (see emitGlobalInit).
   * @param {any} program
   */
  setupGlobals(program) {
    this.globals = new Map();
    this.globalOrder = [];
    // Give every non-capturing lambda a concrete function body before static
    // locals and global initialisers are collected.
    this.registerLambdas(program);
    for (const d of program.fields || []) {
      if (!d || d.kind !== 'vardecl' || !d.isGlobal) continue;
      // An uninstantiated variable template (`template <typename T> bool V = ...`)
      // has no concrete type yet; it gets its value at each use site.
      if (d.templateParams && d.templateParams.length) continue;
      this.addGlobalStorage(d.storageKey || d.name, d);
    }
    // Function-local statics also live in persistent storage. Reserve their
    // slots now so `__global_init` can zero/initialise them before main.
    this.collectStaticLocals();
  },

  /**
   * Frame-slot allocation for a fixed-size local array. Keeps the exact
   * `__malloc` contract (pointer in x0, zeroed contents, same byte count)
   * without touching the heap.
   * @param {number} bytes @param {Fn} fn
   * @returns {boolean}
   */
  stackAlloc(bytes, fn) {
    fn.frameDisp = null;
    if (bytes > 65536) return false;
    const plan = fn.allocBytes(bytes);
    if (!plan) return false;
    const disp = 8 * this.fn.slotCount;
    fn.frameDisp = disp;
    this.emitFrameArrayBase(disp);
    this.emitZeroSlotRegion(plan);
    this.emitFrameArrayBase(disp); // pointer again: x0 leaves this statement
    return true;
  },

  /**
   * @param {any} s
   * @param {Fn} fn
   */
  emitStmt(s, fn) {
    if (!s) return;
    const a = this.a;
    switch (s.kind) {
      case 'block':
        this.emitBlock(s, fn);
        return;
      case 'using':
        if (!fn.typeAliases) fn.typeAliases = new Map();
        fn.typeAliases.set(s.alias, s.target);
        return;
      case 'vardecl': {
        if (s.isStatic) {
          // Static locals keep their value in the data segment. A scalar or
          // pointer local aliases that storage through a reference-like slot;
          // class values and arrays load the persistent pointer stored there.
          const g = s.staticKey ? this.globals.get(s.staticKey) : null;
          if (!g) throw new CompileError(`static local '${s.name}' has no storage`, s);
          const slot = fn.alloc(s.name, 'ptr');
          const v = fn.lookup(s.name);
          if (g.cls) {
            v.class = g.cls;
            a.addr(0, this.dataVaddr + g.off);
            a.emit(this.enc.ldr(0, 0, 0));
            this.sturLocal(0, slot);
            return;
          }
          if (s.isArray) {
            v.isArray = true;
            v.arrayLen = this.arrayLength(s);
            v.elemType = this.isCharElemDecl(s.rawType || s.type) ? 'char'
              : typeOfName(this.declarationSpelling(s.type));
            v.elemClass = this.classOfType(s.type);
            v.dimCount = (s.arrayDims && s.arrayDims.length) || 1;
            v.isPointerArray = !!g.isPointerArray;
            if (v.isPointerArray && g.elemClass) v.elemClass = g.elemClass;
            a.addr(0, this.dataVaddr + g.off);
            a.emit(this.enc.ldr(0, 0, 0));
            this.sturLocal(0, slot);
            return;
          }
          this.setupRefVar(v, s.type);
          a.addr(0, this.dataVaddr + g.off);
          this.sturLocal(0, slot);
          return;
        }
        if (s.isExtern) {
          throw new CompileError(`extern declaration '${s.name}' inside a function is not supported`, s);
        }
        // The parser normalises `unsigned char *` to `char*`; use the raw
        // spelling, with typedefs expanded, so a byte pointer is not mistaken
        // for a C string.
        const declSpelling = (s.rawType || s.type)
          ? this.expandTypeAliasSpelling(s.rawType || s.type) : null;
        let declType = declSpelling ? typeOfName(declSpelling) : null;
        // Strip pointer/reference/qualifier prefixes to get the base type.
        const baseType = s.type
          ? s.type.replace(/\b(?:const|volatile|static|mutable)\b/g, '').replace(/[*&\s]+$/, '').trim()
          : null;
        const declaredClass = baseType ? this.resolveClassType(baseType) : null;
        const isReference = isRefType(s.type);
        const isAuto = /\bauto\b/.test(s.type || '');
        // `auto x = expr;` takes its type from the initializer. Pointer and
        // reference autos still allocate a word-sized slot.
        if (isAuto && !isReference && !s.isArray && !String(s.type || '').includes('*')) {
          declType = null;
        }
        const slot = fn.alloc(s.name, isReference ? 'ptr' : (declType || 'int'));
        {
          const dv = fn.lookup(s.name);
          // Retain the declared type spelling for overload resolution; the
          // slot's codegen type is only a word class.
          if (dv && s.type && !isAuto) dv.rawType = declSpelling || s.rawType || s.type;
        }
        if (s.isFnPtr || this.fnPtrType(s.rawType || s.type)) {
          const fpv = fn.lookup(s.name);
          if (fpv) fpv.isFnPtr = true;
        }
        if (declType === 'ptr' && !s.isArray && !isReference) {
          const pv = fn.lookup(s.name);
          if (pv) {
            pv.elemType = pointeeType(declSpelling || s.type);
            pv.elemClass = this.pointerClassName(declSpelling || s.type);
            if (isAuto && s.init) {
              pv.elemType = this.elementTypeOf(s.init, fn);
              pv.elemClass = this.pointerClassOf(s.init, fn);
              // Arrow/member access resolves the pointee class through
              // objectClass, which checks `class` as well as `elemClass`.
              pv.class = this.pointerClassOf(s.init, fn) || this.objectClass(s.init, fn);
            }
          }
        }
        if (isReference) {
          const rv = fn.lookup(s.name);
          this.setupRefVar(rv, s.type);
          if (!s.init) {
            throw new CompileError(`reference '${s.name}' needs an initializer`, s);
          }
          if (isAuto) {
            // `auto& r = e` binds to the static type of the initializer.
            const it = this.exprType(s.init, fn);
            const icls = this.objectClass(s.init, fn);
            if (icls) {
              rv.class = icls;
              rv.refValueType = 'int';
            } else {
              rv.refValueType = it;
              if (it === 'ptr') {
                rv.elemType = this.elementTypeOf(s.init, fn);
                rv.elemClass = this.pointerClassOf(s.init, fn);
              }
            }
          }
          this.addrOf(s.init, fn);
          this.sturLocal(0, slot);
          return;
        }

        // C/C++ array declarator: materialise a word-sized heap array and keep
        // its pointer in the local slot. Frame-slot allocation (no heap) when
        // the byte count is a compile-time constant.
        if (s.isArray) {
          this.emitArrayDecl(s, fn, true);
          const av = fn.lookup(s.name);
          if (av) {
            av.type = 'ptr';
            av.isArray = true;
            // When the array lives in the frame, remember where so constant
            // indices can address elements directly instead of reloading the
            // base pointer from this slot.
            av.frameDisp = fn.frameDisp;
            av.arrayLen = this.arrayLength(s);
            av.elemType = this.isCharElemDecl(s.rawType || s.type) ? 'char'
              : typeOfName(this.declarationSpelling(s.type));
            av.elemClass = this.classOfType(s.type);
            av.dimCount = (s.arrayDims && s.arrayDims.length) || 1;
            // Arrays of pointers (`P* arr[N]`): elements are one word each, but
            // indexing must still know the pointee class for `arr[i]->field`.
            av.isPointerArray = av.elemType === 'ptr' || av.elemType === 'string';
            const pc = this.pointerClassName(s.type);
            if (av.isPointerArray && pc) av.elemClass = pc;
            // Strides for multi-dimensional arrays (see addGlobalStorage).
            av.elemSize = av.elemClass ? this.instanceSize(av.elemClass)
              : this.elemStorageWidth(s.rawType || s.type);
            if (s.multiDim && s.arrayDims && s.arrayDims.length > 1) {
              let stride = 1;
              for (let i = 1; i < s.arrayDims.length; i++) {
                const dim = s.arrayDims[i];
                let v = null;
                if (dim && dim.kind === 'num') v = Math.trunc(dim.value);
                else if (dim) v = this.constExprValue(dim, new Set(), s.owner || null);
                stride *= (v === null ? 1 : Math.max(0, v));
              }
              av.rowSize = stride * av.elemSize;
            }
          }
          this.sturLocal(0, slot);
          return;
        }

        // Constructor call: ClassName name(args)
        if (s.init && s.init.kind === 'call' && s.init.isNew) {
          const clsName = declaredClass || (s.init.callee && s.init.callee.name);
          this.emitAllocAndCtor(clsName, s.init.args, fn);
          const v = fn.lookup(s.name);
          if (v && clsName) v.class = clsName;
          this.sturLocal(0, slot);
          return;
        }

        // C++ copy-initialisation from an existing object copies the value; it
        // does not alias the source. References (`P& r = obj`) still alias and
        // were handled above.
        const initClass = s.init ? this.objectClass(s.init, fn) : null;
        const initIsAllocation = s.init &&
          (s.init.kind === 'new' || s.init.kind === 'newarray' || s.init.kind === 'arrayinit');
        const copyClass = declaredClass || (isAuto ? initClass : null);
        // Copy-initialisation from a scalar or string via a converting
        // constructor: `std::string s = "hi";`.
        if (declaredClass && s.init && !initClass && !initIsAllocation &&
            !s.isArray && !isReference && declType !== 'ptr') {
          const ctors = this.candidatesFor(declaredClass, declaredClass)
            .filter((c) => c && c.isConstructor && (c.params || []).length === 1);
          if (ctors.length) {
            this.emitAllocAndCtor(declaredClass, [s.init], fn);
            const v = fn.lookup(s.name);
            if (v) v.class = declaredClass;
            this.sturLocal(0, slot);
            return;
          }
        }
        if (copyClass && declType !== 'ptr' && !s.isArray && !isReference &&
            initClass && !initIsAllocation) {
          this.emitCloneClassExpr(copyClass, s.init, fn);
          const v = fn.lookup(s.name);
          if (v) v.class = copyClass;
          this.sturLocal(0, slot);
          return;
        }

        // List-initialisation of a class (`std::vector<int> v = {1, 2, 3}`
        // or an aggregate `P p = {x, y}`). A vector has no initializer-list
        // constructor in the mini-STL, so construct it empty and push each
        // element; other classes use a matching constructor or aggregate
        // field order.
        if (declaredClass && s.init && s.init.kind === 'arrayinit' &&
            !s.isArray && !isReference && declType !== 'ptr') {
          const elems = s.init.elems || s.init.items || [];
          if (this.isVectorClass(declaredClass)) {
            this.emitAllocAndCtor(declaredClass, [], fn);
            const vv = fn.lookup(s.name);
            if (vv) vv.class = declaredClass;
            this.sturLocal(0, slot);
            for (const elem of elems) {
              this.call({
                kind: 'call',
                callee: {
                  kind: 'member',
                  object: { kind: 'var', name: s.name, line: s.line },
                  name: 'push_back',
                  line: s.line,
                },
                args: [elem],
                line: s.line,
              }, fn);
            }
            return;
          }
          const ctors = this.candidatesFor(declaredClass, declaredClass)
            .filter((c) => c && c.isConstructor);
          const ctor = ctors.length
            ? this.selectOverload(ctors, elems, fn, `constructor '${declaredClass}'`)
            : null;
          if (ctor) {
            this.emitAllocAndCtor(declaredClass, elems, fn, ctor);
          } else {
            this.emitAggregateInit({
              kind: 'new', type: declaredClass, args: elems, brace: true, line: s.line,
            }, fn);
          }
          const vv = fn.lookup(s.name);
          if (vv) vv.class = declaredClass;
          this.sturLocal(0, slot);
          return;
        }

        // Direct-list-initialisation of a scalar (`int x{5}`): the brace
        // holds exactly one value and behaves like `int x = 5`.
        if (!s.isArray && s.init && s.init.kind === 'arrayinit' &&
            !declaredClass && declType !== 'ptr') {
          const elems = s.init.elems || s.init.items || [];
          if (elems.length !== 1) {
            throw new CompileError(
              `cannot initialise '${s.name}' from ${elems.length} values`, s);
          }
          s.init = elems[0];
        }

        if (s.init) {
          this.expr(s.init, fn);
          const t = this.exprType(s.init, fn);
          const v = fn.lookup(s.name);
          if (isAuto && initIsAllocation) {
            // `auto p = new T` / `auto a = new T[n]`: a pointer, not an object.
            if (v) {
              v.type = 'ptr';
              if (initClass) v.elemClass = initClass;
              v.elemType = this.elementTypeOf(s.init, fn);
              v.class = this.pointerClassOf(s.init, fn) || initClass;
            }
          } else if (declType === 'float') {
            this.coerce(t, 'float');
            if (v) v.type = 'float';
          } else if (t === 'string') {
            if (v) v.type = 'string';
          } else if (declType === 'int' && t === 'float') {
            this.coerce(t, 'int');
          } else if (!declType && v) {
            v.type = t;
            const initLambda = s.init.kind === 'lambda' &&
              s.init.captures && s.init.captures.length ? s.init : null;
            const srcVar = s.init.kind === 'var' ? fn.lookup(s.init.name) : null;
            if (initLambda) {
              v.isClosure = true;
              v.closureParams = initLambda.params || [];
              v.closureRet = initLambda.retType || null;
            } else if (srcVar && srcVar.isClosure) {
              v.isClosure = true;
              v.closureParams = srcVar.closureParams;
              v.closureRet = srcVar.closureRet;
            } else if (s.init.kind === 'lambda' || (srcVar && srcVar.isFnPtr)) {
              v.isFnPtr = true;
            }
            if (t === 'ptr') {
              v.elemType = this.elementTypeOf(s.init, fn);
              v.elemClass = this.pointerClassOf(s.init, fn);
              v.class = v.elemClass;
            }
          }
          if (declaredClass && v && declType !== 'ptr') v.class = declaredClass;
          // Java/C allocation into an array-typed spelling (`int[] b = new
          // int[]{5,6}`, `S[] a = new S[3]`): index at the element size so
          // reads/writes match the layout `new` produced.
          if (v && !v.isArray && String(s.rawType || s.type || '').trim().endsWith('[]')) {
            const spell = String(s.rawType || s.type).trim();
            const ec = this.pointerClassOf(s.init, fn) || initClass;
            v.isArray = true;
            if ((v.type === 'ptr' || spell.includes('*')) && ec) {
              v.elemClass = ec;
              v.elemSize = this.instanceSize(ec);
            } else {
              v.elemSize = this.elemStorageWidth(spell);
            }
          }
        } else if (declaredClass) {
          // `Box b;` — allocate an object and run its default constructor.
          this.emitAllocAndCtor(declaredClass, [], fn);
          const v = fn.lookup(s.name);
          if (v) v.class = declaredClass;
        } else {
          a.movImm(0, 0);
        }
        // C integer variables hold the declared width: narrow the promoted
        // rvalue (`unsigned int x = a * b + c`) before storing the word.
        {
          const it = s.init ? this.exprType(s.init, fn) : null;
          if (declType !== 'float' && declType !== 'string' &&
              it !== 'float' && it !== 'string' && !(isAuto && initIsAllocation)) {
            this.truncToType(declSpelling || s.rawType || s.type);
          }
        }
        if (baseType === 'char' && !String(s.type || '').includes('*') &&
            !String(s.type || '').includes('&')) {
          const cv = fn.lookup(s.name);
          if (cv) cv.type = 'char';
        }
        this.sturLocal(0, slot);
        return;
      }
      case 'vardeclGroup':
        for (const d of s.decls) this.emitStmt(d, fn);
        return;
      case 'seq':
        for (const e of s.exprs) this.expr(e, fn);
        return;
      case 'labeled':
        a.label(this.userLabel(fn, s.label));
        if (s.body) this.emitStmt(s.body, fn);
        return;
      case 'goto':
        if (!s.label) throw new CompileError('goto without a label', s);
        a.b(this.userLabel(fn, s.label));
        return;
      case 'destructure': {
        for (const n of (s.names || [])) fn.alloc(n.name || n, 'int');
        return;
      }
      case 'structuredbind': {
        // C++17 `auto [a, b] = obj;` binds each name to the corresponding
        // field of a class value (in declaration order). Evaluate the source
        // once into a temporary, then emit an ordinary declaration per name.
        const init = s.init;
        if (!init) throw new CompileError('structured binding needs an initializer', s);
        const cls = this.objectClass(init, fn) || this.classValueOfTarget(init, fn);
        if (!cls) {
          throw new CompileError('structured binding requires a class object', s);
        }
        const fields = this.classFields.get(cls) || [];
        const names = s.names || [];
        if (names.length > fields.length) {
          throw new CompileError(
            `structured binding has ${names.length} names but '${cls}' has ${fields.length} fields`, s);
        }
        const tmpName = `__sb${this.labelSeq++}`;
        const tmpSlot = fn.alloc(tmpName, 'ptr');
        this.objectAddress(init, fn);
        this.sturLocal(0, tmpSlot);
        const tv = fn.lookup(tmpName);
        if (tv) { tv.class = cls; tv.type = 'ptr'; }
        for (let i = 0; i < names.length; i++) {
          const f = fields[i];
          const member = {
            kind: 'member',
            object: { kind: 'var', name: tmpName, line: s.line },
            name: f.name,
            line: s.line,
          };
          this.emitStmt({
            kind: 'vardecl',
            name: names[i],
            type: s.isRef ? `${f.type}&` : f.type,
            init: member,
            line: s.line,
          }, fn);
        }
        return;
      }
      case 'lambda': {
        const body = s.body && s.body.body ? s.body : { kind: 'block', body: s.body ? [s.body] : [] };
        for (const p of (s.params || [])) fn.alloc(p.name, 'int');
        this.emitBlock(body, fn);
        return;
      }
      case 'try': {
        const catchL = this.label('catch');
        const endL = this.label('endtry');

        // Register catch handler
        a.addr(0, catchL);
        a.bl('__register_handler');

        // Execute try body
        this.emitBlock(s.body, fn);

        // No exception, unregister handler and jump to end
        a.bl('__unregister_handler');
        a.b(endL);

        // Catch handler
        a.label(catchL);

        // Execute catch blocks if there are any
        if (s.catches && s.catches.length > 0) {
          for (const catchClause of s.catches) {
            // Get current exception
            a.bl('__get_exception');
            a.emit(this.enc.cmpImm(0, 0));
            const noExc = this.label('noexc');
            a.bcond(this.enc.COND.EQ, noExc);

            // Bind exception to catch parameter if present
            if (catchClause.param) {
              const slot = fn.alloc(catchClause.param.name, catchClause.param.type || 'int');
              // Store exception pointer in the catch variable
              a.bl('__get_exception');
              this.sturLocal(0, slot);
            }

            // Clear exception before executing catch body
            a.bl('__clear_exception');

            // Execute catch body
            if (catchClause.body) {
              this.emitBlock(catchClause, fn);
            }

            a.b(endL);

            a.label(noExc);
          }
        }

        // Execute finally if present
        if (s.finalizer) {
          this.emitBlock(s.finalizer, fn);
        }

        a.label(endL);
        return;
      }
      case 'catch':
        if (s.body) this.emitBlock(s.body, fn);
        return;
      case 'finally':
        if (s.body) this.emitBlock(s.body, fn);
        return;
      case 'switch': {
        if (!s.clauses || !s.clauses.length) return;
        const endL = this.label('swend');
        const discSlot = fn.alloc(`__sw${this.labelSeq++}`, 'int');
        this.expr(s.disc, fn);
        this.sturLocal(0, discSlot);
        // `break` inside a switch exits the switch, while `continue` still
        // targets the enclosing loop (if any).
        const enclosingContinue = fn.loops.length
          ? fn.loops[fn.loops.length - 1].continueLabel
          : endL;

        // Dispatch first: C++ clause bodies fall through into the next clause
        // once entered, so case tests must not be re-evaluated between bodies.
        const clauses = s.clauses;
        const labels = clauses.map(() => this.label('swcase'));
        let defaultL = endL;
        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci];
          if (clause.tests && clause.tests.length) {
            for (const test of clause.tests) {
              this.expr(test, fn);
              this.ldLocal(1, discSlot);
              a.emit(this.enc.cmpReg(0, 1));
              a.bcond(this.enc.COND.EQ, labels[ci]);
            }
          } else {
            defaultL = labels[ci];
          }
        }
        a.b(defaultL);

        fn.loops.push({ breakLabel: endL, continueLabel: enclosingContinue });
        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci];
          a.label(labels[ci]);
          if (clause.arm) this.emitStmt(clause.arm, fn);
          else this.emitBlock(clause.body || { kind: 'block', body: [] }, fn);
        }
        fn.loops.pop();
        a.label(endL);
        return;
      }
      case 'expr':
        this.expr(s.expr, fn);
        return;
      case 'assign':
        this.assign(s, fn);
        return;
      case 'if': {
        const elseL = this.label('else');
        const endL = this.label('endif');
        if (s.init) fn.pushScope();
        if (s.init) this.emitStmt(s.init, fn);
        this.emitCondition(s.cond, fn);
        a.cbz(0, s.else ? elseL : endL);
        this.emitBlock(s.then, fn);
        if (s.else) {
          a.b(endL);
          a.label(elseL);
          this.emitBlock(s.else, fn);
        }
        a.label(endL);
        if (s.init) fn.popScope();
        return;
      }
      case 'while': {
        const top = this.label('while');
        const end = this.label('endwhile');
        if (s.init) fn.pushScope();
        fn.loops.push({ breakLabel: end, continueLabel: top });
        a.label(top);
        if (s.init) this.emitStmt(s.init, fn);
        this.emitCondition(s.cond, fn);
        a.cbz(0, end);
        this.emitBlock(s.body, fn);
        a.b(top);
        a.label(end);
        fn.loops.pop();
        if (s.init) fn.popScope();
        return;
      }
      case 'dowhile': {
        const top = this.label('do');
        const cont = this.label('docont');
        const end = this.label('enddo');
        fn.loops.push({ breakLabel: end, continueLabel: cont });
        a.label(top);
        this.emitBlock(s.body, fn);
        a.label(cont);
        this.emitCondition(s.cond, fn);
        a.cbnz(0, top);
        a.label(end);
        fn.loops.pop();
        return;
      }
      case 'for': {
        fn.pushScope();
        if (s.init) this.emitStmt(s.init, fn);
        const top = this.label('for');
        const step = this.label('forstep');
        const end = this.label('endfor');
        fn.loops.push({ breakLabel: end, continueLabel: step });
        a.label(top);
        if (s.cond) {
          this.emitCondition(s.cond, fn);
          a.cbz(0, end);
        }
        this.emitBlock(s.body, fn);
        a.label(step);
        if (s.step) this.emitStmt(s.step, fn);
        a.b(top);
        a.label(end);
        fn.loops.pop();
        fn.popScope();
        return;
      }
      case 'forRange': {
        // A C++ array range-for, not the numeric Java/Kotlin range lowering.
        if (s.range) {
          this.emitRangeFor(s, fn);
          return;
        }
        fn.pushScope();
        const slot = fn.alloc(s.name, 'int');
        this.expr(s.start, fn);
        this.sturLocal(0, slot);
        const top = this.label('range');
        const step = this.label('rangestep');
        const end = this.label('endrange');
        fn.loops.push({ breakLabel: end, continueLabel: step });
        a.label(top);
        this.expr(s.end, fn);
        a.emit(this.enc.movReg(1, 0));
        this.ldLocal(0, slot);
        a.emit(this.enc.cmpReg(0, 1));
        a.bcond(s.inclusive ? this.enc.COND.GT : this.enc.COND.GE, end);
        this.emitBlock(s.body, fn);
        a.label(step);
        this.ldLocal(0, slot);
        a.emit(this.enc.addImm(0, 0, 1));
        this.sturLocal(0, slot);
        a.b(top);
        a.label(end);
        fn.loops.pop();
        fn.popScope();
        return;
      }
      case 'break': {
        const loop = fn.loops[fn.loops.length - 1];
        if (!loop) throw new CompileError('break outside loop', s);
        a.b(loop.breakLabel);
        return;
      }
      case 'continue': {
        const loop = fn.loops[fn.loops.length - 1];
        if (!loop) throw new CompileError('continue outside loop', s);
        a.b(loop.continueLabel);
        return;
      }
      case 'return':
        if (s.value) {
          const rtRaw = fn.node && fn.node.retType;
          if (rtRaw && isRefType(rtRaw)) {
            // Returning a reference yields the referent's address.
            this.addrOf(s.value, fn);
          } else {
            const rt = this.retTypes.get(fn.symbol || mangle(fn.name)) || 'int';
            const t = this.expr(s.value, fn);
            if (rt === 'float') this.coerce(t, 'float');
            else if (rt === 'int' && t === 'float') this.coerce(t, 'int');
            else this.truncToType(fn.node && fn.node.retType);
          }
        } else {
          a.movImm(0, 0);
        }
        a.b(fn.epilogue);
        return;
      case 'throw':
        if (s.value) {
          this.expr(s.value, fn);
        } else {
          a.movImm(0, 0);
        }
        a.bl('__throw_exception');
        return;
      default:
        throw new CompileError(`unsupported statement '${s.kind}'`, s);
    }
  },

  /**
   * Assignment through a computed address (array element, pointer deref).
   * @param {any} s @param {Fn} fn
   */
  assignThroughAddress(s, fn) {
    const a = this.a;
    // Compound assignment on a class lvalue (`*this += x`, `v[i] += x`) must
    // dispatch to the class's user-defined operator rather than doing scalar
    // arithmetic on the object pointer.
    if (this.classFields && this.classFields.size &&
        this.isClassValueExpr(s.target, fn)) {
      const targetClass = this.objectClass(s.target, fn);
      if (targetClass) {
        const methods = this.findMethodCandidates(targetClass, 'operator' + s.op);
        if (methods.length) {
          // `++`/`--` through this path carry no right-hand value. Calling a
          // nullary `operator++` with an undefined argument would crash in
          // marshalling, so pass an empty list for those operators.
          const opArgs = s.value ? [s.value] : [];
          const target = this.selectOverload(methods, opArgs, fn,
            `operator '${s.op}'`);
          if (target) {
            this.emitArgs(opArgs, target.params, fn, s.target);
            a.bl(target.symbol || symbolName(target.owner, target.name));
            this.emitStackCleanup();
            return;
          }
        }
      }
    }
    const tt = this.exprType(s.target, fn);
    const isFloat = tt === 'float';
    const isChar = tt === 'char';
    const targetClass = this.pointerClassOf(s.target, fn);
    const isPointer = tt === 'ptr' || !!targetClass;
    const step = isPointer ? this.elementSizeOf(s.target, fn) : 1;
    // Storage width of the pointee for `p[i]` / `*p` lvalues. C-exact for
    // char (1) and 16-bit integer (2) elements; word-sized otherwise.
    const rawElem = this.lvalueElemSize(s.target, fn);
    const elemSz = rawElem !== null ? rawElem : (isChar ? 1 : 8);
    const valueClass = this.classValueOfTarget(s.target, fn);
    const rhsClass = s.value ? this.objectClass(s.value, fn) : null;
    if (valueClass && s.op === '=' && rhsClass &&
        !(s.value.kind === 'new' || s.value.kind === 'newarray' || s.value.kind === 'arrayinit')) {
      // Struct/class copy assignment through an lvalue.
      const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
      this.addrOf(s.target, fn);
      this.sturLocal(0, ds);
      this.objectAddress(s.value, fn);
      const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
      this.sturLocal(0, ss);
      this.emitDeepCopyInto(valueClass, ds, ss, fn);
      return;
    }
    if (valueClass && s.op !== '=') {
      throw new CompileError(`'${s.op}' on a class value is not supported`, s);
    }
    if (s.op === '=') {
      // Direct store into a frame-resident array element (constant index).
      const direct = this.frameArrayElemDisp(s.target, fn, elemSz);
      if (direct !== null) {
        this.expr(s.value, fn);
        const dvt = this.exprType(s.value, fn);
        if (isFloat) this.coerce(dvt, 'float');
        else if (dvt === 'float') this.coerce(dvt, 'int');
        else this.truncIntResult(s.target, fn);
        this.emitFrameElemStore(0, direct, elemSz);
        return;
      }
      this.addrOf(s.target, fn);          // x0 = address
      a.emit(this.enc.strPre(0, 31, -16));
      this.expr(s.value, fn);
      const vt = this.exprType(s.value, fn);
      if (isFloat) this.coerce(vt, 'float');
      else if (vt === 'float') this.coerce(vt, 'int');
      else this.truncIntResult(s.target, fn);
      a.emit(this.enc.ldrPost(1, 31, 16));         // x1 = address
      this.emitElemStore(0, 1, 0, elemSz);
      return;
    }

    if (s.op === '++' || s.op === '--') {
      this.addrOf(s.target, fn);
      a.emit(this.enc.strPre(0, 31, -16));
      this.emitElemLoad(0, 0, 0, elemSz);  // old value
      if (isFloat) {
        a.emit(this.enc.fmovFromGpr(0, 0));
        // A postfix increment used as a value yields the old value.
        if (s.kind === 'postinc') a.emit(this.enc.fmovToGpr(9, 0));
        a.movImm(1, f64bits(1));
        a.emit(this.enc.fmovFromGpr(1, 1));
        if (s.op === '--') a.emit(this.enc.fsub(0, 0, 1));
        else a.emit(this.enc.fadd(0, 0, 1));
        a.emit(this.enc.fmovToGpr(0, 0));
      } else {
        if (s.kind === 'postinc') a.emit(this.enc.movReg(9, 0));
        if (s.op === '--') a.emit(this.enc.subImm(0, 0, step));
        else a.emit(this.enc.addImm(0, 0, step));
        this.truncIntResult(s.target, fn);
      }
      a.emit(this.enc.ldrPost(1, 31, 16));
      this.emitElemStore(0, 1, 0, elemSz);
      if (s.kind === 'postinc') a.emit(this.enc.movReg(0, 9));
      return;
    }

    const op = s.op.slice(0, -1);
    this.addrOf(s.target, fn);
    a.emit(this.enc.strPre(0, 31, -16));           // [sp] = address
    this.emitElemLoad(2, 0, 0, elemSz);   // x2 = old value
    a.emit(this.enc.strPre(2, 31, -16));           // [sp] = old, [sp+16] = address
    this.expr(s.value, fn);
    const vt = this.exprType(s.value, fn);
    if (isFloat) {
      this.coerce(vt, 'float');
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));         // x0 = old
      a.emit(this.enc.fmovFromGpr(0, 0));
      a.emit(this.enc.fmovFromGpr(1, 1));
      if (op === '+') a.emit(this.enc.fadd(0, 0, 1));
      else if (op === '-') a.emit(this.enc.fsub(0, 0, 1));
      else if (op === '*') a.emit(this.enc.fmul(0, 0, 1));
      else if (op === '/') a.emit(this.enc.fdiv(0, 0, 1));
      else throw new CompileError(`'${s.op}' on a floating point value is not supported`, s);
      a.emit(this.enc.fmovToGpr(0, 0));
    } else {
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));         // x0 = old
      if (isPointer && (op === '+' || op === '-')) {
        a.movImm(2, step);
        a.emit(this.enc.mul(1, 1, 2));
      }
      this.arith(op, s);
      this.truncIntResult(s, fn);
    }
    a.emit(this.enc.ldrPost(1, 31, 16));           // x1 = address
    this.emitElemStore(0, 1, 0, elemSz);
  },

  /**
   * Emit a C++ range-for over an array. The container is evaluated once, then
   * the loop variable is either bound as a reference to the element or copied
   * out of it (deep-copied for class elements, matching C++ by-value rules).
   * @param {any} s @param {Fn} fn
   */
  emitRangeFor(s, fn) {
    const a = this.a;
    const info = this.rangeArrayInfo(s.range, fn);
    if (!info) {
      const container = this.rangeContainerInfo(s.range, fn);
      if (container) {
        this.emitRangeForContainer(s, fn, container);
        return;
      }
      throw new CompileError(
        'range-for requires an array with a known length', s.range || s);
    }
    fn.pushScope();
    this.expr(s.range, fn);
    const baseSlot = fn.alloc(`__range${this.labelSeq++}`, 'ptr');
    this.sturLocal(0, baseSlot);

    const byRef = !!s.byRef;
    const declType = s.declType || 'auto';
    const isAuto = /\bauto\b/.test(declType);
    const elementIsClass = !!info.elemClass && !info.isPointerArray;
    const declaredBase = isAuto ? null : this.baseTypeName(declType);
    const declaredIsPointer = !isAuto &&
      (typeOfName(declType) === 'ptr' || String(declType).includes('*'));
    const declaredClass = declaredBase && !declaredIsPointer &&
      this.classFields.has(declaredBase) ? declaredBase : null;
    const varClass = elementIsClass ? (declaredClass || info.elemClass) : null;
    const scalarType = isAuto ? info.elemType : typeOfName(declType);

    const slot = fn.alloc(s.name, byRef ? 'ptr' : (varClass ? 'int' : scalarType));
    const v = fn.lookup(s.name);
    if (v) {
      if (byRef) {
        v.isRef = true;
        v.refValueType = varClass ? 'int' : scalarType;
        if (varClass) v.class = varClass;
        else if (info.isPointerArray && info.elemClass) v.elemClass = info.elemClass;
      } else if (varClass) {
        v.class = varClass;
      } else if (info.isPointerArray && info.elemClass) {
        v.elemClass = info.elemClass;
      }
    }

    const indexSlot = fn.alloc(`__ri${this.labelSeq++}`, 'int');
    const elemSlot = fn.alloc(`__re${this.labelSeq++}`, 'ptr');
    a.movImm(0, 0);
    this.sturLocal(0, indexSlot);

    const top = this.label('range');
    const step = this.label('rangestep');
    const end = this.label('rangeend');
    fn.loops.push({ breakLabel: end, continueLabel: step });
    a.label(top);
    this.ldLocal(0, indexSlot);
    a.movImm(1, info.len);
    a.emit(this.enc.cmpReg(0, 1));
    a.bcond(this.enc.COND.GE, end);

    // x0 = base + index * elementSize
    this.ldLocal(0, baseSlot);
    a.emit(this.enc.strPre(0, 31, -16));
    this.ldLocal(0, indexSlot);
    a.movImm(1, info.elemSize);
    a.emit(this.enc.mul(0, 0, 1));
    a.emit(this.enc.ldrPost(1, 31, 16));
    a.emit(this.enc.addReg(0, 0, 1));
    this.sturLocal(0, elemSlot);

    if (byRef) {
      this.ldLocal(0, elemSlot);
      this.sturLocal(0, slot);
    } else if (varClass) {
      // The copy lives only inside the loop body: frame slot first, heap
      // only for oversized instances.
      const dstSlot = fn.alloc(`__rd${this.labelSeq++}`, 'ptr');
      if (!this.stackAlloc(this.instanceSize(varClass), fn)) {
        a.movImm(0, this.instanceSize(varClass));
        a.bl('__malloc');
      }
      this.sturLocal(0, dstSlot);
      this.emitDeepCopyInto(varClass, dstSlot, elemSlot, fn);
      this.ldLocal(0, dstSlot);
      this.sturLocal(0, slot);
    } else {
      this.ldLocal(0, elemSlot);
      // One element at its C width; a word load would read past a 4-byte
      // element into its neighbour.
      this.emitElemLoad(0, 0, 0, info.elemSize);
      this.sturLocal(0, slot);
    }

    this.emitBlock(s.body, fn);

    a.label(step);
    this.ldLocal(0, indexSlot);
    a.emit(this.enc.addImm(0, 0, 1));
    this.sturLocal(0, indexSlot);
    a.b(top);
    a.label(end);
    fn.loops.pop();
    fn.popScope();
  },

  /**
   * Emit a range-for over a class container (`size()` + `operator[]`).
   * @param {any} s @param {Fn} fn
   * @param {{cls:string, elemClass:string|null, elemType:string,
   *          elemSize:number}} info
   */
  emitRangeForContainer(s, fn, info) {
    const a = this.a;
    fn.pushScope();
    this.expr(s.range, fn);
    const containerName = `__rc${this.labelSeq++}`;
    fn.alloc(containerName, 'int');
    const cv = fn.lookup(containerName);
    cv.class = info.cls;
    this.sturLocal(0, cv.slot);

    const indexName = `__rci${this.labelSeq++}`;
    const indexSlot = fn.alloc(indexName, 'int');
    a.movImm(0, 0);
    this.sturLocal(0, indexSlot);

    const byRef = !!s.byRef;
    const declType = s.declType || 'auto';
    const isAuto = /\bauto\b/.test(declType);
    const declaredBase = isAuto ? null : this.baseTypeName(declType);
    const declaredIsPointer = !isAuto &&
      (typeOfName(declType) === 'ptr' || String(declType).includes('*'));
    const declaredClass = declaredBase && !declaredIsPointer &&
      this.classFields.has(declaredBase) ? declaredBase : null;
    const varClass = info.elemClass ? (declaredClass || info.elemClass) : null;
    const scalarType = isAuto ? info.elemType : typeOfName(declType);

    const slot = fn.alloc(s.name, byRef ? 'ptr' : (varClass ? 'int' : scalarType));
    const v = fn.lookup(s.name);
    if (v) {
      if (byRef) {
        v.isRef = true;
        v.refValueType = varClass ? 'int' : scalarType;
        if (varClass) v.class = varClass;
      } else if (varClass) {
        v.class = varClass;
      }
    }

    const top = this.label('range');
    const step = this.label('rangestep');
    const end = this.label('rangeend');
    fn.loops.push({ breakLabel: end, continueLabel: step });
    a.label(top);

    // size() > index
    this.call({
      kind: 'call',
      callee: { kind: 'member', object: { kind: 'var', name: containerName }, name: 'size' },
      args: [],
      line: s.line,
    }, fn);
    a.emit(this.enc.movReg(1, 0));
    this.ldLocal(0, indexSlot);
    a.emit(this.enc.cmpReg(0, 1));
    a.bcond(this.enc.COND.GE, end);

    // operator[](index) -> address (reference) or value
    const wantAddress = byRef || !!varClass;
    const elemRaw = this.classSubscript({
      kind: 'index',
      object: { kind: 'var', name: containerName },
      index: { kind: 'var', name: indexName },
      line: s.line,
    }, fn, wantAddress);

    if (byRef) {
      this.sturLocal(0, slot);
    } else if (varClass) {
      // The element address must be captured before the destination is
      // allocated: x0 leaves that allocation as the new object pointer.
      // The copy lives only inside the loop body, so it goes in a frame
      // slot (deterministic, zero-filled) with a heap fallback for
      // oversized instances.
      const dstSlot = fn.alloc(`__rcd${this.labelSeq++}`, 'ptr');
      const srcSlot = fn.alloc(`__rcs${this.labelSeq++}`, 'ptr');
      this.sturLocal(0, srcSlot);
      if (!this.stackAlloc(this.instanceSize(varClass), fn)) {
        a.movImm(0, this.instanceSize(varClass));
        a.bl('__malloc');
      }
      this.sturLocal(0, dstSlot);
      this.emitDeepCopyInto(varClass, dstSlot, srcSlot, fn);
      this.ldLocal(0, dstSlot);
      this.sturLocal(0, slot);
    } else {
      // classSubscript already loaded scalar references; a value-returning
      // scalar is in x0 as-is.
      const t = elemRaw || scalarType;
      if (t === 'char') a.emit(this.enc.ldrb(0, 0, 0));
      this.sturLocal(0, slot);
    }

    this.emitBlock(s.body, fn);

    a.label(step);
    this.ldLocal(0, indexSlot);
    a.emit(this.enc.addImm(0, 0, 1));
    this.sturLocal(0, indexSlot);
    a.b(top);
    a.label(end);
    fn.loops.pop();
    fn.popScope();
  },

  /**
   * Materialise a closure object for a capturing lambda: a word for the
   * function address followed by one word per capture. By-value captures copy
   * the current value; by-reference captures store the referent address.
   * Leaves the closure pointer in x0.
   * @param {any} e @param {Fn} fn @returns {'ptr'}
   */
  emitClosure(e, fn) {
    const a = this.a;
    const caps = e.lambdaCaptures || [];
    const cloName = `__clo${this.labelSeq++}`;
    const cloSlot = fn.alloc(cloName, 'ptr');
    a.movImm(0, 8 * (caps.length + 1));
    a.bl('__malloc');
    this.sturLocal(0, cloSlot);
    a.addr(9, e.lambdaName);
    this.ldLocal(0, cloSlot);
    a.emit(this.enc.str(9, 0, 0));
    caps.forEach((cap, i) => {
      const src = this.captureSourceInfo(cap.name, fn);
      cap.type = src.type;
      cap.class = src.class;
      if (!cap.byRef && src.class && src.type !== 'ptr' && src.type !== 'string') {
        throw new CompileError(
          `capturing class value '${cap.name}' by value is not supported`, e);
      }
      this.ldLocal(0, cloSlot);
      a.emit(this.enc.strPre(0, 31, -16));
      const ref = { kind: 'var', name: cap.name, line: e.line };
      if (cap.byRef) this.addrOf(ref, fn);
      else this.expr(ref, fn);
      a.emit(this.enc.ldrPost(9, 31, 16));
      a.emit(this.enc.str(0, 9, 8 * (i + 1)));
    });
    this.ldLocal(0, cloSlot);
    return 'ptr';
  },

  /**
   * Lower `std::sort(first, last, cmp)` with an inline insertion sort that
   * calls the comparator. All loop state lives in frame slots so comparator
   * calls may clobber caller-saved registers. Non-capturing lambdas and plain
   * function names are called directly; other expressions are called through
   * their function-pointer value.
   * @param {any} e @param {Fn} fn @returns {string}
   */
  emitSortWithComparator(e, fn) {
    const a = this.a;
    const ce = e.args.length >= 3 ? e.args[2] : null;
    let sym = null;
    let params = null;
    // Scalar elements with no comparator compare with the built-in `<`
    // instead of requiring an `operator<` overload.
    let builtInCmp = false;
    /** Ordering predicates from <functional>: stateless, so the comparison
     * itself carries their meaning instead of a call. `greater` reverses the
     * operand order, `less` is the default ascending order. */
    let reverseCmp = false;
    /** True when the comparator is one of the stateless `<functional>`
     * ordering predicates, which lowers to the built-in comparison. */
    let predicateCmp = false;
    if (ce && ce.kind === 'call' && (!ce.args || ce.args.length === 0)) {
      const base = (n) => {
        if (!n) return '';
        if (n.kind === 'var') return String(n.name).replace(/<.*$/, '');
        if (n.kind === 'member') {
          const outer = base(n.object);
          return outer ? `${outer}.${String(n.name).replace(/<.*$/, '')}` : '';
        }
        return '';
      };
      const full = base(ce.callee);
      const pred = full.replace(/^.*\./, '');
      if (pred === 'greater' || pred === 'less') {
        predicateCmp = true;
        reverseCmp = pred === 'greater';
      }
    }
    if (!ce || predicateCmp) {
      // No explicit comparator: use the element class's `operator<`.
      const ec = this.pointerClassOf(e.args[0], fn);
      const memberOps = ec ? this.findMethodCandidates(ec, 'operator<') : [];
      if (memberOps.length) {
        const target = memberOps.find(
          (c) => !(c.templateParams && c.templateParams.length)) || memberOps[0];
        sym = target.symbol || symbolName(target.owner, target.name);
        params = target.params || null;
      } else {
        const free = this.candidatesFor(null, 'operator<');
        if (free.length) {
          const target = free.find(
            (c) => !(c.templateParams && c.templateParams.length)) || free[0];
          sym = target.symbol || symbolName(target.owner, target.name);
          params = target.params || null;
        } else if (ec) {
          throw new CompileError(
            `std::sort over class elements requires 'operator<'`, e);
        } else {
          builtInCmp = true;
        }
      }
    } else {
      if (this.closureInfo(ce, fn)) {
        throw new CompileError('std::sort with a capturing comparator is not supported', e);
      }
      if (ce.kind === 'lambda') {
        if (!ce.lambdaName) throw new CompileError('lambda was not registered as a function', ce);
        sym = ce.lambdaName;
        params = ce.params || null;
      } else if (ce.kind === 'var' && !fn.lookup(ce.name)) {
        const cands = this.candidatesFor(null, ce.name);
        if (cands.length) {
          const target = cands.find(
            (c) => !(c.templateParams && c.templateParams.length)) || cands[0];
          sym = target.symbol || symbolName(target.owner, target.name);
          params = target.params || null;
        }
      }
    }

    const firstSlot = fn.alloc(`__sortf${this.labelSeq++}`, 'ptr');
    const lastSlot = fn.alloc(`__sortl${this.labelSeq++}`, 'ptr');
    const pSlot = fn.alloc(`__sortp${this.labelSeq++}`, 'ptr');
    const qSlot = fn.alloc(`__sortq${this.labelSeq++}`, 'ptr');
    const keyName = `__sortk${this.labelSeq++}`;
    const keySlot = fn.alloc(keyName, 'int');
    const prevName = `__sortv${this.labelSeq++}`;
    const prevSlot = fn.alloc(prevName, 'int');
    // Class elements are stored inline at their full instance size. Keep the
    // pivot and previous element in frame scratch so a comparator that takes
    // `const T&` receives a real object address; heap only when the instance
    // exceeds the frame-slot cap.
    const elemClass = this.pointerClassOf(e.args[0], fn);
    const elemSize = elemClass ? this.instanceSize(elemClass)
      : this.elementSizeOf(e.args[0], fn);
    if (elemClass) {
      const kv = fn.lookup(keyName);
      const vv = fn.lookup(prevName);
      if (kv) kv.class = elemClass;
      if (vv) vv.class = elemClass;
      if (!this.stackAlloc(elemSize, fn)) {
        a.movImm(0, elemSize);
        a.bl('__malloc');
      }
      this.sturLocal(0, keySlot);
      if (!this.stackAlloc(elemSize, fn)) {
        a.movImm(0, elemSize);
        a.bl('__malloc');
      }
      this.sturLocal(0, prevSlot);
    }
    this.expr(e.args[0], fn);
    this.sturLocal(0, firstSlot);
    this.expr(e.args[1], fn);
    this.sturLocal(0, lastSlot);
    let cmpSlot = -1;
    if (!sym && !builtInCmp) {
      cmpSlot = fn.alloc(`__sortc${this.labelSeq++}`, 'ptr');
      this.expr(ce, fn);
      this.sturLocal(0, cmpSlot);
    }
    const keyVar = { kind: 'var', name: keyName };
    const prevVar = { kind: 'var', name: prevName };
    /** Copy `elemSize` bytes from `srcReg` to `dstReg`. */
    const copyElem = (dstReg, srcReg) => {
      a.emit(this.enc.movReg(0, dstReg));
      a.emit(this.enc.movReg(1, srcReg));
      a.movImm(2, elemSize);
      a.bl('__memcpy');
    };

    const outer = this.label('s8c');
    const inner = this.label('s8i');
    const place = this.label('s8p');
    const done = this.label('s8d');

    this.ldLocal(3, firstSlot);
    a.emit(this.enc.addImm(3, 3, elemSize));
    this.sturLocal(3, pSlot);
    a.label(outer);
    this.ldLocal(3, pSlot);
    this.ldLocal(4, lastSlot);
    a.emit(this.enc.cmpReg(3, 4));
    a.bcond(this.enc.COND.GE, done);
    this.ldLocal(3, pSlot);
    if (elemClass) {
      this.ldLocal(4, keySlot);
      copyElem(4, 3);
    } else {
      // Load the key at the element's C width (4 for `int*` buffers, 2 for
      // `unsigned short*`).
      this.emitElemLoad(5, 3, 0, elemSize);
      this.sturLocal(5, keySlot);
    }
    this.sturLocal(3, qSlot);
    a.label(inner);
    this.ldLocal(4, qSlot);
    this.ldLocal(3, firstSlot);
    a.emit(this.enc.cmpReg(4, 3));
    a.bcond(this.enc.COND.LE, place);
    this.ldLocal(4, qSlot);
    if (elemClass) {
      a.emit(this.enc.subImm(3, 4, elemSize));
      this.ldLocal(4, prevSlot);
      copyElem(4, 3);
    } else {
      this.emitElemLoad(5, 4, -elemSize, elemSize);
      this.sturLocal(5, prevSlot);
    }
    // Shift `prev` right while cmp(key, prev) is true.
    if (builtInCmp) {
      // Scalar `<` on the word-held keys. Descending order (`greater`)
      // stops the shift as soon as the key is not above the previous value.
      this.ldLocal(0, keySlot);
      this.ldLocal(1, prevSlot);
      a.emit(this.enc.cmpReg(0, 1));
      a.bcond(reverseCmp ? this.enc.COND.LE : this.enc.COND.GE, place);
    } else {
      this.emitArgs(reverseCmp ? [prevVar, keyVar] : [keyVar, prevVar],
        params || [{ type: 'int' }, { type: 'int' }], fn);
      if (sym) {
        a.bl(sym);
      } else {
        this.ldLocal(9, cmpSlot);
        this.emitIndirectCall(9);
      }
      this.emitStackCleanup();
      a.movImm(1, 0);
      a.emit(this.enc.cmpReg(0, 1));
      a.bcond(this.enc.COND.EQ, place);
    }
    this.ldLocal(4, qSlot);
    if (elemClass) {
      this.ldLocal(3, prevSlot);
      copyElem(4, 3);
    } else {
      this.ldLocal(5, prevSlot);
      this.emitElemStore(5, 4, 0, elemSize);
    }
    this.ldLocal(4, qSlot);
    a.emit(this.enc.subImm(4, 4, elemSize));
    this.sturLocal(4, qSlot);
    a.b(inner);
    a.label(place);
    this.ldLocal(4, qSlot);
    if (elemClass) {
      this.ldLocal(3, keySlot);
      copyElem(4, 3);
    } else {
      this.ldLocal(5, keySlot);
      this.emitElemStore(5, 4, 0, elemSize);
    }
    this.ldLocal(3, pSlot);
    a.emit(this.enc.addImm(3, 3, elemSize));
    this.sturLocal(3, pSlot);
    a.b(outer);
    a.label(done);
    a.movImm(0, 0);
    this.emitStackCleanup();
    return 'int';
  },

  /**
   * Expand a C array initializer into explicit `{index, value}` entries.
   * Ordinary values continue from the previous index; `[n] = v` moves the
   * cursor to `n`, and `[lo ... hi] = v` fills an inclusive range.
   * @param {any} init @param {string|null} owner
   * @returns {{index: number, value: any}[]}
   */
  arrayInitEntries(init, owner) {
    const items = init && init.kind === 'arrayinit'
      ? (init.items || init.elems || []) : [];
    const out = [];
    let cursor = 0;
    for (const item of items) {
      if (item && item.kind === 'designator' && item.index) {
        const start = this.constExprValue(item.index, new Set(), owner || null);
        const end = item.rangeEnd
          ? this.constExprValue(item.rangeEnd, new Set(), owner || null) : start;
        if (start === null) {
          out.push({ index: cursor++, value: item.value });
          continue;
        }
        const last = end === null ? start : Math.max(start, end);
        for (let index = start; index <= last; index++) {
          out.push({ index, value: item.value });
        }
        cursor = last + 1;
      } else {
        out.push({ index: cursor++, value: item });
      }
    }
    return out;
  },

  /**
   * Materialise an array declaration, leaving its pointer in x0. Elements are
   * word-sized, matching the rest of this backend.
   * @param {any} decl @param {Fn} fn
   */
  emitArrayDecl(decl, fn, allowStack = false) {
    const a = this.a;
    const base = this.baseTypeName(decl.type);
    const isCharElem = this.isCharElemDecl(decl.rawType || decl.type);
    const elemClass = this.classOfType(decl.type);
    const elemCtor = elemClass && this.classHasUserCtor(elemClass);
    const elemSize = elemClass ? this.instanceSize(elemClass)
      : this.elemStorageWidth(decl.rawType || decl.type);
    // Frame-slot allocation is restricted to scalar element types: their byte
    // sizes are compile-time constants in both passes (class instance sizes
    // can change when a template instantiates late) and indexing keeps the
    // normal pointer-in-slot machinery.
    const stackOK = !elemClass && allowStack;
    const frameAlloc = (bytes) => stackOK && this.stackAlloc(bytes, fn);
    // Multi-dimensional arrays are laid out flat in row-major order. Scalar
    // brace initialisers are flattened to one value per element.
    if (decl.multiDim && !elemClass) {
      const top = decl.init && decl.init.kind === 'arrayinit'
        ? (decl.init.items || decl.init.elems || []) : [];
      const leaf = [];
      const flatten = (node) => {
        if (node && node.kind === 'designator') {
          flatten(node.value);
        } else if (node && (node.kind === 'arrayinit' || node.kind === 'arrayinit')) {
          for (const x of node.elems || node.items || []) flatten(x);
        } else {
          leaf.push(node);
        }
      };
      for (const it of top) flatten(it);
      const dims = (decl.arrayDims || []).map((dim) => {
        if (!dim) return null;
        if (dim.kind === 'num') return Math.max(0, Math.trunc(dim.value));
        const v = this.constExprValue(dim, new Set(), decl.owner || null);
        return v === null ? null : Math.max(0, v);
      });
      const known = dims.filter((d) => d !== null);
      let n = known.reduce((x, d) => x * d, 1);
      if (dims.length && dims[0] === null && top.length) {
        n = top.length * dims.slice(1).reduce((x, d) => x * (d === null ? 1 : d), 1);
      }
      if (!Number.isFinite(n) || n < leaf.length) n = leaf.length;
      if (!frameAlloc(n * elemSize + elemSize)) {
        a.movImm(0, n * elemSize + elemSize);
        a.bl('__malloc');
      }
      a.emit(this.enc.strPre(0, 31, -16));
      for (let i = 0; i < leaf.length; i++) {
        this.expr(leaf[i], fn);
        this.truncToType(decl.rawType || decl.type);
        a.emit(this.enc.ldr(1, 31, 0));
        this.emitElemStore(0, 1, i * elemSize, elemSize);
      }
      a.emit(this.enc.ldrPost(0, 31, 16));
      return;
    }
    if (decl.multiDim) {
      // Multi-dimensional array of class elements: allocate the whole
      // row-major buffer, default-initialise every element (so member arrays
      // and nested objects have storage), then fill the elements that have
      // brace initializers. Elements without an initializer keep their
      // default state, exactly like C++.
      const top = decl.init && decl.init.kind === 'arrayinit'
        ? (decl.init.items || decl.init.elems || []) : [];
      const dims = (decl.arrayDims || []).map((dim) => {
        if (!dim) return null;
        if (dim.kind === 'num') return Math.max(0, Math.trunc(dim.value));
        const v = this.constExprValue(dim, new Set(), decl.owner || null);
        return v === null ? null : Math.max(0, v);
      });
      // Descend from a first-level row brace list to the innermost element
      // brace lists: an element sits `dims.length - 1` levels below a row.
      const gather = (node, depth) => {
        if (depth <= 0 || !node || node.kind !== 'arrayinit') return [node];
        const out = [];
        for (const x of node.elems || node.items || []) {
          out.push(...gather(x, depth - 1));
        }
        return out;
      };
      const inner = Math.max(1,
        dims.slice(1).reduce((x, d) => x * (d === null ? 1 : d), 1));
      const rowCount = dims[0] !== null ? dims[0] : Math.max(1, top.length);
      /** @type {{index:number,node:any}[]} */
      const placements = [];
      for (let r = 0; r < top.length; r++) {
        const elems = gather(top[r], Math.max(0, dims.length - 1));
        for (let k = 0; k < elems.length; k++) {
          placements.push({ index: r * inner + k, node: elems[k] });
        }
      }
      let allocated = Math.max(1, rowCount) * inner;
      for (const p of placements) {
        if (p.index + 1 > allocated) allocated = p.index + 1;
      }
      if (!frameAlloc(allocated * elemSize + elemSize)) {
        a.movImm(0, allocated * elemSize + elemSize);
        a.bl('__malloc');
      }
      a.emit(this.enc.strPre(0, 31, -16));
      // Default-initialise every element: vtable, scalar defaults, member
      // arrays (allocated), nested objects, then a user constructor.
      for (let i = 0; i < allocated; i++) {
        a.emit(this.enc.ldr(0, 31, 0));
        if (i) a.emit(this.enc.addImm(0, 0, i * elemSize));
        this.emitVtableInit(elemClass);
        this.emitInitClassFields(elemClass, fn);
        this.emitInitMemberArrays(elemClass, fn);
        if (elemCtor) this.emitCallCtor(elemClass, [], fn);
      }
      const dstSlot = fn.alloc(`__dst${this.labelSeq++}`, 'ptr');
      for (const p of placements) {
        const el = p.node;
        const args = el && el.kind === 'arrayinit'
          ? (el.elems || el.items || [])
          : (el ? [el] : []);
        // The element storage already exists in the buffer; braced fields are
        // filled directly into it, the same way single-dim arrays initialize
        // their elements.
        a.emit(this.enc.ldr(1, 31, 0));
        if (p.index) a.emit(this.enc.addImm(1, 1, p.index * elemSize));
        this.sturLocal(1, dstSlot);
        this.fillBracedFieldsInto(elemClass, args, fn, dstSlot);
      }
      a.emit(this.enc.ldrPost(0, 31, 16));
      return;
    }
    // `char s[] = "text"` copies the string bytes plus a terminator.
    if (decl.init && decl.init.kind === 'str') {
      if (!isCharElem) {
        throw new CompileError(`string initializer for non-char array '${decl.name}'`, decl);
      }
      const text = String(decl.init.value || '');
      const len = text.length;
      const count = Math.max(len + 1, (decl.arraySize && decl.arraySize.kind === 'num')
        ? Math.trunc(decl.arraySize.value) : 0);
      if (!frameAlloc(count)) {
        a.movImm(0, count);
        a.bl('__malloc');
      }
      const dst = fn.alloc(`__dst${this.labelSeq++}`, 'int');
      this.sturLocal(0, dst);
      this.expr(decl.init, fn);
      const src = fn.alloc(`__src${this.labelSeq++}`, 'int');
      this.sturLocal(0, src);
      for (let i = 0; i <= len; i++) {
        this.ldLocal(0, src);
        a.emit(this.enc.ldrb(0, 0, i));
        this.ldLocal(1, dst);
        a.emit(this.enc.strb(0, 1, i));
      }
      this.ldLocal(0, dst);
      return;
    }
    const items = decl.init && decl.init.kind === 'arrayinit'
      ? (decl.init.items || decl.init.elems || [])
      : null;
    if (decl.init && !items) {
      throw new CompileError(`unsupported initializer for array '${decl.name}'`, decl);
    }

    let literalSize = null;
    if (decl.arraySize) {
      if (decl.arraySize.kind === 'num') {
        literalSize = Math.max(0, Math.trunc(decl.arraySize.value));
      } else {
        // A class-scope constant (`root_names_[kEntriesCount]`): resolve it
        // against the owning class rather than as a free variable.
        const v = this.constExprValue(decl.arraySize, new Set(), decl.owner || null);
        if (v !== null) literalSize = Math.max(0, Math.trunc(v));
      }
    }
    /** Array element size: whole class instances or one word. */
    if (items) {
      const entries = this.arrayInitEntries(decl.init, decl.owner || null);
      const n = Math.max(
        entries.reduce((max, entry) => Math.max(max, entry.index + 1), 0),
        literalSize || 0,
      );
      if (!frameAlloc(n * elemSize + elemSize)) {
        a.movImm(0, n * elemSize + elemSize);
        a.bl('__malloc');
      }
      a.emit(this.enc.strPre(0, 31, -16));
      if (elemClass) {
        for (let i = 0; i < n; i++) {
          a.emit(this.enc.ldr(0, 31, 0));
          if (i > 0) a.emit(this.enc.addImm(0, 0, i * elemSize));
          this.emitVtableInit(elemClass);
          this.emitInitClassFields(elemClass, fn);
          this.emitInitMemberArrays(elemClass, fn);
          if (elemCtor) this.emitCallCtor(elemClass, [], fn);
        }
      }
      for (const entry of entries) {
        const i = entry.index;
        const off = i * elemSize;
        if (elemClass) {
          const arg = entry.value;
          if (arg && arg.kind === 'arrayinit') {
            // Per-element brace initializer: the element storage already
            // exists and has been default-initialised, so fill the fields
            // (scalars, member arrays, nested aggregates) directly into it.
            a.emit(this.enc.ldr(1, 31, 0));
            if (i) a.emit(this.enc.addImm(1, 1, off));
            const elemSlot = fn.alloc(`__elem${this.labelSeq++}`, 'ptr');
            this.sturLocal(1, elemSlot);
            this.fillBracedFieldsInto(elemClass, arg.elems || arg.items || [], fn, elemSlot);
            continue;
          }
          a.emit(this.enc.ldr(0, 31, 0));
          a.emit(this.enc.addImm(0, 0, off));
          const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
          this.sturLocal(0, ds);
          this.objectAddress(arg, fn);
          const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
          this.sturLocal(0, ss);
          this.emitDeepCopyInto(elemClass, ds, ss, fn);
        } else {
          this.expr(entry.value, fn);
          this.truncToType(decl.rawType || decl.type);
          a.emit(this.enc.ldr(1, 31, 0));
          this.emitElemStore(0, 1, off, elemSize);
        }
      }
      a.emit(this.enc.ldrPost(0, 31, 16));
      return;
    }
    if (literalSize !== null) {
      if (!frameAlloc(literalSize * elemSize + elemSize)) {
        a.movImm(0, literalSize * elemSize + elemSize);
        a.bl('__malloc');
      }
      if (elemClass) {
        a.emit(this.enc.strPre(0, 31, -16));
        for (let i = 0; i < literalSize; i++) {
          a.emit(this.enc.ldr(0, 31, 0));
          a.emit(this.enc.addImm(0, 0, i * elemSize));
          this.emitVtableInit(elemClass);
          this.emitInitClassFields(elemClass, fn);
          this.emitInitMemberArrays(elemClass, fn);
          if (elemCtor) this.emitCallCtor(elemClass, [], fn);
        }
        a.emit(this.enc.ldrPost(0, 31, 16));
      }
      return;
    }
    if (decl.arraySize) {
      if (elemClass && this.classNeedsElementInit(elemClass)) {
        throw new CompileError(
          `dynamically sized array '${decl.name}' of '${elemClass}' needs per-element initialization and is not supported`,
          decl);
      }
      this.expr(decl.arraySize, fn);
      a.movImm(1, elemSize);
      a.emit(this.enc.mul(0, 0, 1));
      a.movImm(1, elemSize);
      a.emit(this.enc.addReg(0, 0, 1));
      a.bl('__malloc');
      return;
    }
    // Incomplete array declaration (`extern const uint8_t table[];`). The real
    // definition lives in another translation unit, which we do not link;
    // allocate one element so the symbol has storage and indexing is safe.
    if (!frameAlloc(elemSize)) {
      a.movImm(0, elemSize);
      a.bl('__malloc');
    }
  },

  /**
   * Assign / increment / compound through a C++ reference variable. The slot
   * holds the referent address, so every operation loads that address first.
   * @param {any} s @param {Fn} fn @param {{slot:number, class?:string, refValueType?:string, elemClass?:string|null}} v
   */
  assignToRef(s, fn, v) {
    const a = this.a;

    if (v.class) {
      if (s.op !== '=') {
        throw new CompileError(`'${s.op}' on a reference to '${v.class}' is not supported`, s);
      }
      // `r = other` copies into the referred object; it does not rebind r.
      const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
      this.ldLocal(0, v.slot);
      this.sturLocal(0, ds);
      this.objectAddress(s.value, fn);
      const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
      this.sturLocal(0, ss);
      this.emitDeepCopyInto(v.class, ds, ss, fn);
      return;
    }

    const isFloat = v.refValueType === 'float';
    const rw = isFloat ? 8 : this.elemStorageWidth(v.refValueType || v.type);
    if (s.op === '=') {
      this.expr(s.value, fn);
      const t = this.exprType(s.value, fn);
      if (isFloat) this.coerce(t, 'float');
      else if (t === 'float') this.coerce(t, 'int');
      a.emit(this.enc.strPre(0, 31, -16));
      this.ldLocal(1, v.slot);           // x1 = referent address
      a.emit(this.enc.ldrPost(0, 31, 16));
      this.emitElemStore(0, 1, 0, rw);
      return;
    }

    if (s.op === '++' || s.op === '--') {
      this.ldLocal(1, v.slot);
      a.emit(this.enc.strPre(1, 31, -16));           // [sp] = referent address
      this.emitElemLoad(0, 1, 0, rw);       // old value
      if (isFloat) {
        a.emit(this.enc.fmovFromGpr(0, 0));
        a.movImm(1, f64bits(1));
        a.emit(this.enc.fmovFromGpr(1, 1));
        if (s.op === '--') a.emit(this.enc.fsub(0, 0, 1));
        else a.emit(this.enc.fadd(0, 0, 1));
        a.emit(this.enc.fmovToGpr(0, 0));
      } else {
        const step = this.incrementStep(v);
        if (s.op === '--') a.emit(this.enc.subImm(0, 0, step));
        else a.emit(this.enc.addImm(0, 0, step));
      }
      a.emit(this.enc.ldrPost(1, 31, 16));
      this.emitElemStore(0, 1, 0, rw);
      return;
    }

    const op = s.op.slice(0, -1);
    this.ldLocal(2, v.slot);
    a.emit(this.enc.strPre(2, 31, -16));             // [sp] = referent address
    this.emitElemLoad(2, 2, 0, rw);         // x2 = old value
    a.emit(this.enc.strPre(2, 31, -16));             // [sp] = old, [sp+16] = address
    this.expr(s.value, fn);
    const vt = this.exprType(s.value, fn);
    if (isFloat) {
      this.coerce(vt, 'float');
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));           // x0 = old
      a.emit(this.enc.fmovFromGpr(0, 0));
      a.emit(this.enc.fmovFromGpr(1, 1));
      if (op === '+') a.emit(this.enc.fadd(0, 0, 1));
      else if (op === '-') a.emit(this.enc.fsub(0, 0, 1));
      else if (op === '*') a.emit(this.enc.fmul(0, 0, 1));
      else if (op === '/') a.emit(this.enc.fdiv(0, 0, 1));
      else throw new CompileError(`'${s.op}' on a floating point value is not supported`, s);
      a.emit(this.enc.fmovToGpr(0, 0));
    } else {
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));           // x0 = old
      if ((v.refValueType === 'ptr' || v.elemClass) && (op === '+' || op === '-')) {
        a.movImm(2, this.incrementStep(v));
        a.emit(this.enc.mul(1, 1, 2));
      }
      this.arith(op, s);
      this.truncIntResult(s, fn);
    }
    a.emit(this.enc.ldrPost(1, 31, 16));             // x1 = referent address
    this.emitElemStore(0, 1, 0, rw);
  },

  emitFunction(node) {
    // A reference return is represented by the referent's address in x0.
    // Callers dereference it for value use and keep the address for `&f()`
    // or assignment through the returned lvalue.
    const fn = new Fn(node);
    if (node.owner) fn.owner = node.owner;
    else if (node.enclosingOwner) fn.owner = node.enclosingOwner;
    this.fn = fn;
    const a = this.a;
    const name = node.symbol || symbolName(node.owner, node.name);
    a.label(name);

    a.emit(this.enc.stpPre(29, 30, 31, -16));
    a.emit(this.enc.addImm(29, 31, 0));

    // Methods receive the implicit `this` pointer as their first argument.
    const params = (node.params || []).slice();
    const isMethod = !!node.owner && !node.isLambda &&
      !(node.mods && node.mods.includes('static'));
    if (isMethod) params.unshift({ name: 'this', type: 'int' });
    // Allocate lambda captures before the parameters so a parameter that
    // shadows a capture wins name lookup, as in C++.
    /** @type {number[]} */
    const capSlots = [];
    if (node.lambdaCaptures && node.lambdaCaptures.length) {
      for (const cap of node.lambdaCaptures) {
        const capType = cap.byRef ? 'ptr' : (cap.type || 'int');
        capSlots.push(fn.alloc(cap.name, capType));
        const capVar = fn.lookup(cap.name);
        if (cap.byRef) {
          capVar.isRef = true;
          capVar.refValueType = cap.type || 'int';
          if (cap.type === 'ptr') {
            if (cap.class) capVar.elemClass = cap.class;
          } else if (cap.class) {
            capVar.class = cap.class;
          }
        } else if (cap.class) {
          if (cap.type === 'ptr') capVar.elemClass = cap.class;
          else capVar.class = cap.class;
        }
      }
    }
    const pslots = params.map((p) => fn.alloc(p.name, isRefType(p.type) ? 'ptr' : this.declWordClass(p.rawType || p.type)));

    // Set class property for parameters that are of class (or class-pointer /
    // class-reference) type, so member access can resolve field offsets.
    params.forEach((p, i) => {
      const v = fn.lookup(p.name);
      if (!v || !p.type) return;
      // Keep the declared spelling (typedefs expanded): the normalised `type`
      // is only a codegen word class ('ptr'), but overload resolution and
      // element sizing need the pointee type (`Bytef *` -> `unsigned char *`).
      const declared = this.expandTypeAliasSpelling(p.rawType || p.type);
      v.rawType = declared;
      // A parameter declared with a function-pointer typedef (`in_func in`)
      // is called indirectly, just like an inline `(*)(...)` spelling.
      if (this.fnPtrType(p.rawType || p.type)) v.isFnPtr = true;
      if (isRefType(p.type)) {
        this.setupRefVar(v, p.type);
        return;
      }
      const base = String(p.type)
        .replace(/\b(?:const|volatile|static|mutable)\b/g, '')
        .replace(/[*&\s]+$/, '')
        .trim();
      if (this.classFields.has(base)) v.class = base;
      if (typeOfName(declared) === 'ptr') {
        v.elemType = pointeeType(declared);
        v.elemClass = this.pointerClassName(declared);
      }
    });

    // Frame size is only final after the body declares its locals, so emit a
    // placeholder SUB and patch the immediate once the body is emitted.
    const frameAt = this.framePatchAt();
    a.emit(this.enc.subImm(31, 31, 0));

    params.forEach((p, i) => {
      if (i < 8) {
        this.sturLocal(i, pslots[i]);
      } else {
        // Stack-passed parameter: caller placed it at [sp], which is x29+16.
        a.emit(this.enc.ldr(9, 29, 16 + (i - 8) * 8));
        this.sturLocal(9, pslots[i]);
      }
    });

    // Capturing lambdas: unpack the closure environment into the local slots
    // allocated above so the body's ordinary name lookup finds each capture.
    // By-value captures hold the copied word; by-reference captures hold the
    // referent address.
    if (node.lambdaCaptures && node.lambdaCaptures.length) {
      const env = fn.lookup('__env');
      node.lambdaCaptures.forEach((cap, i) => {
        if (!env) return;
        this.ldLocal(9, env.slot);
        a.emit(this.enc.ldr(9, 9, 8 * (cap.index + 1)));
        this.sturLocal(9, capSlots[i]);
      });
    }

    // C++ passes class values by value. The caller passes a pointer, so clone
    // the object into the callee frame to keep mutations local.
    params.forEach((p, i) => {
      if (!p || p.name === 'this') return;
      const cls = this.valueClassName(p.type);
      if (!cls) return;
      const v = fn.lookup(p.name);
      if (!v) return;
      this.emitCloneClassSlot(cls, v.slot, fn);
      this.sturLocal(0, v.slot);
    });

    // Constructor initializer list and implicit base construction.
    if (node.owner && node.name === node.owner && this.classMap) {
      const cls = this.classMap.get(node.owner);
      const base = cls && cls.bases && cls.bases[0] && cls.bases[0].name;
      const inits = node.ctorInits || [];
      const baseInit = base
        ? inits.find((i) => i.name === base || i.name.endsWith('::' + base))
        : null;
      if (base) {
        const thisVar = fn.lookup('this');
        const ctor = this.resolveCtorSymbol(base, baseInit ? baseInit.args : [], fn);
        if (ctor) {
          if (thisVar) this.ldLocal(0, thisVar.slot);
          if (baseInit) this.emitCallCtor(base, baseInit.args || [], fn);
          else a.bl(ctor);
        }
      }
      // Member initializers (`: x(v)`) run after the base constructor.
      for (const init of inits) {
        if (baseInit && init === baseInit) continue;
        if (init.name === base || (base && init.name.endsWith('::' + base))) continue;
        const off = this.classFieldOffset(node.owner, init.name);
        if (off < 0) {
          throw new CompileError(
            `constructor initializer for unknown member '${init.name}'`, node);
        }
        // Brace-initialised members (`: lo_{low}`) are a single-element
        // initializer list in the common scalar case. Aggregate/array members
        // need more machinery than the field store below provides.
        const braceElems = init.init && init.init.kind === 'arrayinit'
          ? init.init.elems : null;
        if (braceElems && braceElems.length !== 1) {
          throw new CompileError(
            `brace initializer for member '${init.name}' is not supported`, node);
        }
        const val = braceElems ? braceElems[0] : (init.args || [])[0];
        if (!val) throw new CompileError(
          `constructor initializer for '${init.name}' needs a value`, node);
        this.fieldAddrViaThis(off, fn);
        a.emit(this.enc.strPre(0, 31, -16));
        // A reference member stores the referent address, so bind the address
        // rather than the value (mirroring reference locals).
        if (isRefType(this.classFieldRawType(node.owner, init.name))) {
          this.addrOf(val, fn);
        } else {
          const t = this.expr(val, fn);
          const ft = this.classFieldType(node.owner, init.name);
          if (ft === 'float') this.coerce(t, 'float');
          else if (ft === 'int' && t === 'float') this.coerce(t, 'int');
        }
        a.emit(this.enc.ldrPost(9, 31, 16));
        a.emit(this.enc.str(0, 9, 0));
      }
    }

    this.emitBlock(node.body, fn);

    if (this.retTypes.get(name) !== 'void') a.movImm(0, 0);

    a.label(fn.epilogue);
    a.emit(this.enc.addImm(31, 29, 0));      // mov sp, x29
    a.emit(this.enc.ldpPost(29, 30, 31, 16));
    a.emit(this.enc.ret());                  // ret

    const frame = align(8 * Math.max(1, fn.slotCount), 16);
    // Generated state machines (llhttp, re2, protobuf decoders) can have
    // thousands of live temporaries. The frame immediate is ISA-limited;
    // patchFrameSize() splits or rewrites the prologue in the backend.
    if (frame > (1 << 20)) {
      throw new CompileError(`function ${node.name}: frame too large (${frame} bytes)`, node);
    }
    this.patchFrameSize(frameAt, frame);
    this.fn = null;
  },

  /**
   * Emit the address of an lvalue into x0.
   * @param {any} t @param {Fn} fn
   */
  addrOf(t, fn) {
    const a = this.a;
    if (!t) throw new CompileError('address of nothing', t);
    if (t.kind === 'var') {
      const v = fn.lookup(t.name);
      if (v) {
        // A reference's slot already holds the referent address.
        if (v.isRef) { this.ldLocal(0, v.slot); return; }
        // A class-typed local holds a pointer to a heap object, so `&obj` is
        // that pointer, not the address of the stack slot holding it.
        if (v.class) this.ldLocal(0, v.slot);
        else a.emit(this.enc.subImm(0, 29, 8 * (v.slot + 1)));
        return;
      }
      const g = this.globals.get(t.name);
      if (g) {
        if (g.cls) this.loadGlobal(g);
        else a.addr(0, this.dataVaddr + g.off);
        return;
      }
      // `&function` is the function's entry address.
      if (this.isCpp()) {
        const cands = this.candidatesFor(null, t.name);
        if (cands.length) {
          const target = cands.find(
            (c) => !(c.templateParams && c.templateParams.length)) || cands[0];
          a.addr(0, target.symbol || symbolName(target.owner, target.name));
          return;
        }
      }
      if (fn.owner) {
        const off = this.classFieldOffset(fn.owner, t.name);
        if (off >= 0) {
          this.fieldAddrViaThis(off, fn);
          // A class-valued field is represented by a pointer to a child object;
          // `&field` is that object address, not the address of the slot.
          // Inline union members already alias storage: keep the slot address.
          const raw = this.classFieldRawType(fn.owner, t.name);
          const rc = raw ? this.valueClassName(raw) : null;
          if (rc && !this.isUnionClass(rc)) this.a.emit(this.enc.ldr(0, 0, 0));
          return;
        }
        const stat = this.staticMemberFor(fn.owner, t.name);
        if (stat) {
          const g = this.globals.get(stat.key);
          if (g) { a.addr(0, this.dataVaddr + g.off); return; }
        }
      }
      if (this.isCpp() && !this.strict) { a.movImm(0, 0); return; }
      throw new CompileError(`address of unknown variable '${t.name}'`, t);
    }
    if (t.kind === 'member') {
      const sm = this.qualifiedStaticMember(t, fn);
      if (sm) {
        const g = this.globals.get(sm.key);
        if (g) { a.addr(0, this.dataVaddr + g.off); return; }
      }
      const cls = this.objectClass(t.object, fn);
      if (cls) {
        const off = this.classFieldOffset(cls, t.name);
        if (off >= 0) {
          const info = this.classFieldInfo(cls, t.name);
          if (info && info.isArray) { this.ensureMemberArrayAddress(t, fn); return; }
          this.fieldAddrVia(t.object, off, fn);
          // Out-of-line class members are pointers; `&field` loads the child
          // object address. A union member is its own inline storage.
          const raw = this.classFieldRawType(cls, t.name);
          const rc = raw ? this.valueClassName(raw) : null;
          if (rc && !this.isUnionClass(rc)) a.emit(this.enc.ldr(0, 0, 0));
          return;
        }
        const stat = this.staticMemberFor(cls, t.name);
        if (stat) {
          const g = this.globals.get(stat.key);
          if (g) { a.addr(0, this.dataVaddr + g.off); return; }
        }
      }
      if (this.isNamespaceQualifier(t.object, fn)) {
        const g = this.globals.get(t.name);
        if (g) { a.addr(0, this.dataVaddr + g.off); return; }
      }
      // Unknown member: approximating its address with the object base would
      // read/write the wrong field, so strict mode rejects it.
      if (this.isCpp() && !this.strict) { this.expr(t.object, fn); return; }
      throw new CompileError(`unsupported member '${t.name}'`, t);
    }
    if (t.kind === 'index') {
      // A user-defined subscript operator yields the referent address.
      const sub = this.classSubscript(t, fn, true);
      if (sub !== null) return;
      // base + index * elementSize
      const elemSize = this.elementSizeOf(t.object, fn);
      this.emitIndexAddress(t, fn, elemSize);
      return;
    }
    if (t.kind === 'unary' && t.op === '*') {
      this.expr(t.operand, fn);           // the pointer value is the address
      return;
    }
    if (t.kind === 'unary' && t.op === '&') {
      this.addrOf(t.operand, fn);
      return;
    }
    // A reference-returning assignment (`return *this = value;`) yields the
    // address of the assigned lvalue, not the stored value.
    if (t.kind === 'assign') {
      const slot = fn.alloc(`__assignref${this.labelSeq++}`, 'int');
      this.addrOf(t.target, fn);
      this.sturLocal(0, slot);
      this.assignThroughAddress(t, fn);
      this.ldLocal(0, slot);
      return;
    }
    if (t.kind === 'call' && this.refReturnInner(t, fn)) {
      // A reference-returning call already yields the referent address.
      this.call(t, fn);
      return;
    }
    if (t.kind === 'binary' && this.refReturnInner(t, fn)) {
      // A reference-returning operator leaves the referent address as its
      // result; do not run the value-loading `binary`/`expr` path.
      const ov = this.resolveOperatorOverload(t.op, t.left, t.right, fn);
      if (ov) { this.emitOperatorOverload(ov, t, fn); return; }
      this.expr(t, fn);
      return;
    }
    // Permissive C++: `&obj.method()` / `&(a & b)` are not lvalues we model.
    if (this.isCpp() && !this.strict) { this.expr(t, fn); return; }
    throw new CompileError(`cannot take the address of '${t.kind}'`, t);
  },

  /**
   * Base address of a fixed-size member array, allocating the array storage
   * on first use. C code frequently allocates a struct with a raw allocator
   * (`malloc`/`calloc`/`memset`) and then indexes an embedded member array
   * (`s->tree[n]`), which never runs the constructor that normally allocates
   * member arrays; the slot reads as null. Allocate lazily via the same path
   * that constructor-time initialization uses, so bounds and nested element
   * initialization stay identical.
   * @param {any} e @param {Fn} fn
   */
  ensureMemberArrayAddress(e, fn) {
    const a = this.a;
    const cls = this.objectClass(e.object, fn);
    const info = cls ? this.classFieldInfo(cls, e.name) : null;
    const shape = info && info.isArray ? this.memberArrayShape(info, cls) : null;
    const off = cls ? this.classFieldOffset(cls, e.name) : -1;
    if (!shape || off < 0) { this.expr(e, fn); return; }
    const objSlot = fn.alloc(`__maobj${this.labelSeq++}`, 'ptr');
    this.objectAddress(e.object, fn);
    this.sturLocal(0, objSlot);
    if (off > 0) a.emit(this.enc.addImm(0, 0, off));
    a.emit(this.enc.ldr(0, 0, 0));
    const have = this.label('mahave');
    a.emit(this.enc.cmpImm(0, 0));
    a.bcond(this.enc.COND.NE, have);
    this.ldLocal(0, objSlot);
    this.emitInitMemberArrays(cls, fn);
    a.label(have);
    this.ldLocal(0, objSlot);
    if (off > 0) a.emit(this.enc.addImm(0, 0, off));
    a.emit(this.enc.ldr(0, 0, 0));
  },
};
