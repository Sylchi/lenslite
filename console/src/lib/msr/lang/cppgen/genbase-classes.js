/**
 * Class layout: field flattening, base offsets, member arrays, vtables and instance placement.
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
  substType,
  substTypes,
  substInjectedClassName,
  bindTemplateArgs,
  collectTemplateUseTypes,
  collectTypeUses,
  matchTemplatePattern,
  templatePatternScore,
  templateUses,
  isRefType,
  stripRefType,
  typeOfName,
  isCharElemType,
  hasTopLevelPointerOrRef,
} from './shared.js';

export const GenBaseClasses = {
  /**
   * Collect names declared inside a lambda body (parameters, locals, loop
   * variables, structured bindings and nested-lambda parameters). Used to
   * work out which names a default capture (`[=]`/`[&]`) must capture.
   * @param {any} node @param {Set<string>} [out]
   * @returns {Set<string>}
   */
  collectDeclaredNames(node, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) this.collectDeclaredNames(x, out);
      return out;
    }
    if (node.kind === 'vardecl' && node.name) out.add(node.name);
    if (node.kind === 'vardeclGroup') {
      for (const d of node.decls || []) this.collectDeclaredNames(d, out);
    }
    if (node.kind === 'destructure' || node.kind === 'structuredbind') {
      for (const n of node.names || []) out.add(n.name || n);
    }
    if (node.kind === 'catch' && node.name) out.add(node.name);
    if (Array.isArray(node.params)) {
      for (const p of node.params) if (p && p.name) out.add(p.name);
    }
    for (const k in node) {
      if (k === 'captures') continue;
      this.collectDeclaredNames(node[k], out);
    }
    return out;
  },

  /**
   * Collect every `var` name referenced by an expression/statement tree.
   * @param {any} node @param {Set<string>} [out]
   * @returns {Set<string>}
   */
  collectVarRefs(node, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) this.collectVarRefs(x, out);
      return out;
    }
    if (node.kind === 'var' && node.name) out.add(node.name);
    for (const k in node) {
      if (k === 'captures') continue;
      this.collectVarRefs(node[k], out);
    }
    return out;
  },

  /**
   * Find every `Template<Args>` specialization used by a type string in the
   * program and materialize a concrete class for it. Specializations can nest,
   * so this runs to a fixpoint (an instantiated class may itself use another
   * template).
   * @param {any} program @param {Map<string, any>} classMap
   * @param {Map<string, any>} templateClasses
   * @param {Map<string, any[]>} [partialTemplates]
   * @param {Map<string, any>} [explicitTemplates]
   */
  instantiateTemplateClasses(program, classMap, templateClasses,
    partialTemplates = new Map(), explicitTemplates = new Map()) {
    if (templateClasses.size === 0 && partialTemplates.size === 0 &&
        explicitTemplates.size === 0) return;
    const types = collectTemplateUseTypes(program);

    let changed = true;
    while (changed) {
      changed = false;
      for (let ti = 0; ti < types.length; ti++) {
        for (const use of templateUses(types[ti])) {
          const simple = use.base.replace(/^.*::/, '');
          const name = `${use.base}<${use.args.join(', ')}>`;
          if (!templateClasses.has(simple) && !templateClasses.has(use.base) &&
              !partialTemplates.has(simple) && !partialTemplates.has(use.base) &&
              !explicitTemplates.has(name)) continue;
          if (classMap.has(name)) continue;
          const inst = this.instantiateTemplateClass(
            use.base, use.args, templateClasses, name, partialTemplates, explicitTemplates);
          if (!inst) continue;
          classMap.set(name, inst);
          collectTypeUses(inst, types);
          changed = true;
        }
      }
    }
  },

  /**
   * Clone a class template with its parameters substituted and register the
   * resulting methods so the code generator emits them. A matching partial
   * specialization takes precedence over the primary template; an explicit
   * specialization wins over both.
   * @param {string} base @param {string[]} args
   * @param {Map<string, any>} templateClasses @param {string} name
   * @param {Map<string, any[]>} [partialTemplates]
   * @param {Map<string, any>} [explicitTemplates]
   * @returns {any|null}
   */
  instantiateTemplateClass(base, args, templateClasses, name,
    partialTemplates = new Map(), explicitTemplates = new Map()) {
    const simple = base.replace(/^.*::/, '');
    let tpl = explicitTemplates.get(name) || null;
    /** @type {Record<string,string>|null} */
    let matched = null;
    if (!tpl) {
      const candidates = (partialTemplates.get(simple) || [])
        .concat(partialTemplates.get(base) || []);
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
      if (best) { tpl = best.cand; matched = best.bindings; }
      else tpl = templateClasses.get(simple) || templateClasses.get(base) || null;
    }
    if (!tpl) return null;
    const params = tpl.templateParams || [];
    /** @type {Record<string,string>} */
    const map = matched || {};
    /** @type {Record<string,string[]>} */
    let packs = {};
    if (!matched) {
      const bound = bindTemplateArgs(params, args, tpl.templateParamPacks);
      Object.assign(map, bound.map);
      packs = bound.packs;
    }

    const inst = substTypes(tpl, map, packs);
    inst.name = name;
    inst.templateParams = null;
    inst.isInstantiation = true;
    for (const b of inst.bases || []) b.name = substType(b.name, map, packs);
    // C++'s injected-class-name: inside `template <class T> struct optional`,
    // the bare spelling `optional` denotes the current specialization. The
    // parser normalises it without arguments, so rewrite it to the concrete
    // name after the normal substitutions.
    substInjectedClassName(inst, simple || base, name);

    const rename = (cls, ownerName) => {
      for (const m of cls.members || []) {
        if (!m) continue;
        if (m.kind === 'function') {
          m.owner = ownerName;
          if (m.isConstructor) m.name = ownerName;
          else if (m.isDestructor) m.name = '~' + ownerName;
        } else if (m.kind === 'ClassDecl') {
          rename(m, m.name);
        }
      }
    };
    rename(inst, name);
    this.registerClassMethods(inst);
    return inst;
  },

  /** Add an instantiated class's method bodies to the function table. */

  registerClassMethods(cls) {
    for (const m of cls.members || []) {
      if (!m) continue;
      if (m.kind === 'function' && m.body) {
        this.registerFunction(m);
      } else if (m.kind === 'ClassDecl') {
        this.registerClassMethods(m);
      }
    }
  },

  /** @param {string} name @returns {number} field count for a class, or 0 */

  classFieldCount(name) {
    const f = this.classFields.get(name);
    return f ? f.length : 0;
  },

  /**
   * Name -> {field, index} for one class, rebuilt when the backing field array
   * changes. Member access is a very hot path and the layouts are arrays; a
   * linear scan per `obj.field` is exactly the pointer chase this cache
   * removes without changing the layout representation.
   * @param {string} className
   * @returns {Map<string, {field: any, index: number}>|null}
   */
  classFieldIndex(className) {
    const fields = this.classFields.get(className);
    if (!fields) return null;
    let cache = this.classFieldIndexCache;
    if (!cache) cache = this.classFieldIndexCache = new Map();
    let entry = cache.get(className);
    if (!entry || entry.fields !== fields || entry.length !== fields.length) {
      const index = new Map();
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        if (field && !index.has(field.name)) index.set(field.name, { field, index: i });
      }
      entry = { fields, length: fields.length, index };
      cache.set(className, entry);
    }
    return entry.index;
  },

  /** @param {string} className @param {string} fieldName @returns {string|null} */

  classFieldRawType(className, fieldName) {
    const hit = this.classFieldIndex(className)?.get(fieldName);
    return hit ? hit.field.rawType || hit.field.type || 'int' : null;
  },

  /** Full layout record for a field (type plus array shape), or null. */

  classFieldInfo(className, fieldName) {
    const hit = this.classFieldIndex(className)?.get(fieldName);
    return hit ? hit.field : null;
  },

  /**
   * Codegen type of a class field. Used so member reads/compounds use float
   * arithmetic where the field is a double, and pointer scaling where it is a
   * pointer.
   * @param {string} className @param {string} fieldName @returns {string}
   */
  classFieldType(className, fieldName) {
    const info = this.classFieldInfo(className, fieldName);
    if (info && info.isArray) return 'ptr';
    const raw = this.classFieldRawType(className, fieldName);
    return raw ? typeOfName(raw) : 'int';
  },

  /** True when the class declares any constructor. @param {string} className */

  classHasUserCtor(className) {
    const cls = this.classMap && this.classMap.get(className);
    if (!cls) return false;
    return (cls.members || []).some((m) => m.kind === 'function' && m.isConstructor);
  },

  /**
   * Shape of a fixed-size member array. Elements are whole class instances
   * (`P arr[N]`) or one word each (`P* arr[N]`, primitives). Throws for shapes
   * the backend cannot lay out, instead of misindexing them.
   * @param {{name:string,type:string,isArray?:boolean,arraySize?:any,init?:any}} f
   * @param {string|null} [ownerClass]
   */
  memberArrayShape(f, ownerClass = null) {
    if (!f || !f.isArray) return null;
    const base = this.baseTypeName(f.type);
    const spelling = this.declarationSpelling(f.rawType || f.type);
    const isCharElem = !hasTopLevelPointerOrRef(spelling) && isCharElemType(spelling);
    const elemClass = this.classOfType(f.type);
    // Integer arrays keep their C width (2 bytes for 16-bit, 4 bytes for
    // 32-bit) so a typed pointer into them (`unsigned short *lens`,
    // `uint32_t *midstate`) indexes the same layout the member access uses.
    // Wider integers stay word-sized.
    const elemBits = this.cIntBits(spelling);
    const elemSize = isCharElem ? 1
      : (elemClass ? this.instanceSize(elemClass)
        : (elemBits === 16 || elemBits === 32 ? elemBits / 8 : 8));
    /** @param {any} dim @returns {number|null} */
    const dimValue = (dim) => {
      // An omitted dimension (`T x[]`) is flexible: zero declared elements.
      if (!dim) return 0;
      if (dim.kind === 'num') return Math.max(0, Math.trunc(dim.value));
      const v = this.constExprValue(dim, new Set(), ownerClass);
      if (v !== null) return Math.max(0, v);
      if (ownerClass && dim.kind === 'var') {
        const own = this.staticFieldInit(ownerClass, dim.name);
        if (own) {
          const sv = this.constExprValue(own, new Set(), ownerClass);
          if (sv !== null) return Math.max(0, sv);
        }
      }
      return null;
    };
    const dims = [];
    if (f.arrayDims && f.arrayDims.length) {
      for (const dim of f.arrayDims) {
        const v = dimValue(dim);
        if (v === null) {
          throw new CompileError(
            `member array '${f.name}' must have a constant size`, f);
        }
        dims.push(v);
      }
    } else if (f.arraySize) {
      const v = dimValue(f.arraySize);
      if (v === null) {
        throw new CompileError(
          `member array '${f.name}' must have a constant size`, f);
      }
      dims.push(v);
    }
    if (!dims.length) {
      // Flexible array member (`T x[]`): no declared length. The field still
      // holds a pointer; leave zero elements to allocate and step by one
      // element when indexing.
      return {
        count: 0, total: 0, rowSize: elemSize, dims: [], elemClass, elemSize,
        isPointerArray: !elemClass && !isCharElem,
      };
    }
    // A multi-dimensional array is laid out flat. `count` is the first
    // dimension (used by range-for); `total` is every element, and `rowSize`
    // is the stride of one first-level subscript so `arr[i][j]` walks rows
    // rather than treating `arr[i]` as a scalar word.
    const count = dims[0];
    const total = dims.reduce((n, d) => n * d, 1);
    const rowSize = dims.slice(1).reduce((n, d) => n * d, 1) * elemSize;
    return {
      count, total, rowSize, dims, elemClass, elemSize,
      isPointerArray: !elemClass && !isCharElem,
    };
  },

  /**
   * Walk the class tree and record the field layout for each named class.
   * Shared between the code generators: the collection walk, enum/template
   * registration, field flattening, base offsets and static-member storage are
   * target-independent. Instruction selection never appears here; anything a
   * backend does differently between this call and emission either goes
   * through an existing per-target hook or belongs in that backend's
   * instruction passes, not in a private copy of this method.
   * @param {any} program
   */
  buildClassLayout(program) {
    // Collect every named class (including nested ones). Class templates are
    // kept aside: their bodies contain unbound parameters and only become
    // concrete when a specialization such as `Box<int>` is used.
    const classMap = new Map();
    /** @type {Map<string, any>} Fully-qualified name -> declaration. Namespaces
     * are flattened in `classMap`, so this keeps `v8::String` distinct from
     * `v8::internal::String` when folding qualified constants. */
    const qualifiedClassMap = new Map();
    /** @type {Map<string, any>} */
    const templateClasses = new Map();
    /** @type {Map<string, any[]>} */
    const partialTemplates = new Map();
    /** @type {Map<string, any>} */
    const explicitTemplates = new Map();
    // Template definitions stay out of `classMap` (they are unbound), but
    // constants of a template base such as `BasicSlotSet<kTaggedSize>` are
    // still needed when folding a derived class's constants.
    this.classTemplateDefs = templateClasses;
    this.partialTemplateDefs = partialTemplates;
    this.explicitTemplateDefs = explicitTemplates;
    /** @type {Map<string, any>} */
    this.enumDecls = new Map();
    /** @type {any[]} */
    this.enumList = [];
    /** @type {Map<string, number>} */
    this.enumValues = new Map();
    /** @type {Map<string, any>} */
    this.enumMemberTypes = new Map();
    // Unqualified enumerator name -> enum declaration, or `null` when the
    // spelling is ambiguous across enums. Overload resolution needs the enum
    // type of an unscoped constant (`kArrayBufferExtensionTag`).
    /** @type {Map<string, any>} */
    this.enumBareTypes = new Map();
    // Bare names of top-level declarations. A nested class with the same name
    // (`WeakObjects::Local`, `StackGuard::ThreadLocal`) must not shadow the
    // top-level one in a flat map, or a value field named `Local` will resolve
    // to the wrong declaration. Those nested classes are keyed by their
    // qualified name instead.
    /** @type {Set<string>} */
    const topLevelNames = new Set();
    for (const c of program.classes || []) {
      if (c && c.kind === 'ClassDecl' && c.keyword !== 'enum' && c.name) {
        topLevelNames.add(c.name);
      }
    }
    const walk = (cls, parent = null) => {
      if (!cls || cls.kind !== 'ClassDecl') return;
      if (cls.keyword === 'enum') {
        // Anonymous enums (`enum { A, B };`) all carry the synthetic name
        // `anonymous`, so keep them in an ordered list instead of a map keyed
        // by name; otherwise only the last one's constants survive.
        if (cls.name && cls.name !== 'anonymous') this.enumDecls.set(cls.name, cls);
        if (parent) cls.ownerClass = parent;
        this.enumList.push(cls);
        return;
      }
      if (cls.name) {
        if (cls.qualifiedName) qualifiedClassMap.set(cls.qualifiedName, cls);
        const hasParams = !!(cls.templateParams && cls.templateParams.length);
        const hasArgs = !!(cls.specializationArgs && cls.specializationArgs.length);
        if (hasParams && hasArgs) {
          const list = partialTemplates.get(cls.name) || [];
          list.push(cls);
          partialTemplates.set(cls.name, list);
        } else if (hasParams) {
          templateClasses.set(cls.name, cls);
        } else if (hasArgs) {
          // `template <> struct P<int>` is an explicit specialization.
          explicitTemplates.set(`${cls.name}<${cls.specializationArgs.join(', ')}>`, cls);
        } else {
          const key = parent && topLevelNames.has(cls.name)
            ? (cls.qualifiedName || cls.name)
            : cls.name;
          // The first class of a simple name keeps the plain key so ordinary
          // method lookup works. A later class with the same simple name lives
          // under its qualified spelling (`absl::Mutex` vs.
          // `v8::base::Mutex`), which is what qualified field types use.
          const existing = classMap.get(key);
          if (existing && existing !== cls) {
            classMap.set(cls.qualifiedName || cls.name, cls);
          } else {
            classMap.set(key, cls);
          }
        }
      }
      if (cls.templateParams && cls.templateParams.length) return;
      for (const m of cls.members || []) {
        if (m && m.kind === 'ClassDecl') {
          // A nested class's fully-qualified spelling includes its enclosing
          // class, not just the namespace.
          if (m.name && m.name !== 'anonymous' && cls.name &&
              cls.name !== 'anonymous') {
            m.qualifiedName = `${cls.qualifiedName || cls.name}::${m.name}`;
          }
          // Keep the owner fully qualified: short names collide across
          // namespaces (`v8::internal::DebugInfo` vs. `v8::internal::wasm::
          // DebugInfo`), and an enum must fold its constants against the
          // class that actually declares them.
          walk(m, cls.qualifiedName || cls.name || parent);
        }
      }
    };
    for (const c of program.classes || []) walk(c);
    // Enum initialisers may name static class constants; make the class map
    // visible while their values are folded.
    this.classMap = classMap;
    this.qualifiedClassMap = qualifiedClassMap;
    this.resolveEnumValues();

    // Materialize every class-template specialization referenced by a type.
    this.instantiateTemplateClasses(
      program, classMap, templateClasses, partialTemplates, explicitTemplates);
    this.classMap = classMap;
    this.qualifiedClassMap = qualifiedClassMap;

    // Own fields, then flatten base-class fields in front of them so derived
    // layouts start with the full base prefix. Multiple bases are laid out in
    // declaration order. A secondary base subobject begins where its flattened
    // fields begin; calls to its methods adjust `this` by that offset (see
    // `baseSubobjectOffset`).
    const ownFields = new Map();
    for (const [name, cls] of classMap) {
      /** @type {{name:string, type:string, isArray?:boolean, arraySize?:any, init?:any}[]} */
      const fields = [];
      for (const m of cls.members || []) {
        // Static / constexpr data members do not occupy instance space.
        if (m && m.kind === 'field' && !m.isStatic) {
          // Reference members are stored as the referent address in one word,
          // like a pointer. The constructor initializer list binds them.
          /** @type {{name:string, type:string, isArray?:boolean, arraySize?:any, init?:any}} */
          const f = { name: m.name, type: m.type || 'int', rawType: m.rawType || m.type || 'int' };
          if (m.isArray) {
            f.isArray = true;
            f.arraySize = m.arraySize;
            f.arrayDims = m.arrayDims;
            f.init = m.init;
            if (m.multiDim) f.multiDim = true;
          }
          fields.push(f);
        }
      }
      ownFields.set(name, fields);
    }
    const flatCache = new Map();
    const flat = (name, seen = new Set()) => {
      if (flatCache.has(name)) return flatCache.get(name);
      if (seen.has(name)) return [];
      seen.add(name);
      const cls = classMap.get(name);
      /** @type {{name:string, type:string}[]} */
      let fields = [];
      if (cls && cls.bases && cls.bases.length > 0) {
        for (const b of cls.bases) {
          for (const f of flat(b.name, seen)) {
            if (!fields.some((x) => x.name === f.name)) fields.push(f);
          }
        }
      }
      fields = fields.concat(ownFields.get(name) || []);
      flatCache.set(name, fields);
      return fields;
    };
    for (const name of classMap.keys()) {
      this.classFields.set(name, flat(name));
    }

    // Record where each direct base subobject begins inside its derived class,
    // following the same de-duplicated field order as `flat()` above.
    this.baseOffsets = new Map();
    for (const name of classMap.keys()) {
      const cls = classMap.get(name);
      const map = new Map();
      if (cls && cls.bases && cls.bases.length) {
        const seen = new Set();
        let count = 0;
        for (const b of cls.bases) {
          if (!b || typeof b.name !== 'string') continue;
          if (!map.has(b.name)) map.set(b.name, count * 8);
          for (const f of flat(b.name)) {
            if (!seen.has(f.name)) { seen.add(f.name); count++; }
          }
        }
      }
      this.baseOffsets.set(name, map);
    }

    // Static data members live in global storage. An out-of-class definition
    // (`long long C::count = 7;`) supplies the storage; otherwise synthesize a
    // private global so the member still has a home.
    this.staticMembers = new Map();
    for (const [name, cls] of classMap) {
      for (const m of cls.members || []) {
        if (!m || m.kind !== 'field' || !m.isStatic) continue;
        if (isRefType(m.type)) {
          throw new CompileError(`reference member '${name}::${m.name}' is not supported`, m);
        }
        const key = `__static_${name}_${m.name}`;
        const ps = program.fields || (program.fields = []);
        let def = ps.find((d) => d && d.kind === 'vardecl' && d.isGlobal &&
          (d.storageKey === key || (d.owner === name && d.name === m.name)));
        if (def) {
          def.storageKey = key;
          if (m.isArray) {
            def.isArray = true;
            def.arraySize = m.arraySize;
            def.arrayDims = m.arrayDims;
            def.multiDim = m.multiDim;
            def.type = m.type || def.type;
          }
        } else {
          def = {
            kind: 'vardecl', name, type: m.type || 'int', init: m.init || null,
            isGlobal: true, syntheticStatic: true, storageKey: key,
            owner: name, memberName: m.name,
            isArray: !!m.isArray, arraySize: m.arraySize || null,
            arrayDims: m.arrayDims || null, multiDim: !!m.multiDim,
          };
          ps.push(def);
        }
        this.staticMembers.set(`${name}::${m.name}`, {
          cls: name, name: m.name, type: m.type || 'int', key,
          isArray: !!m.isArray, arraySize: m.arraySize || null,
          arrayDims: m.arrayDims || null, multiDim: !!m.multiDim,
        });
      }
    }

    // Fold constant static-member initialisers (`static const int k =
    // Base::kOther + 1`) to immediates. They may refer to other static
    // constants of the same class or a base without qualification, which the
    // global initialiser (which has no owning class) could not resolve.
    for (const sm of this.staticMembers.values()) {
      const def = (program.fields || []).find(
        (d) => d && d.storageKey === sm.key && d.kind === 'vardecl');
      if (!def || !def.init || def.isArray) continue;
      const v = this.constExprValue(def.init, new Set(), sm.cls);
      if (debug('DEBUG_CONST') && sm.name === 'kMaxSize') {
        process.stderr.write(`KMAXSIZE init=${JSON.stringify(def.init)}\n`);
      }
      if (debug('DEBUG_CONST') && sm.name === 'OrderedHashTableMinSize') {
        process.stderr.write(`OHTMIN init=${JSON.stringify(def.init)}\n`);
      }
      if (debug('DEBUG_CONST')) {
        process.stderr.write(`CONST ${sm.cls}::${sm.name} = ${v}\n`);
      }
      if (v !== null) {
        // A folded initialiser may be a floating-point constant (`0.25`);
        // keep that information so the global is emitted as an f64 bit pattern
        // rather than passed to the integer immediate encoder.
        const isFloat = !!(def.init && def.init.float) ||
          /(?:^|\s)(?:float|double)\b/.test(String(def.type || ''));
        def.init = isFloat
          ? { kind: 'num', value: v, float: true, line: def.init.line || def.line }
          : { kind: 'num', value: v, line: def.init.line || def.line };
      }
    }

    // Build vtable info for each class.
    // vtableInfo: Map<className, { methods: [{name, sig, impl}], hasVtable: bool }>
    this.vtableInfo = new Map();

    /** @type {Set<string>} classes currently being walked, to break cycles. */
    const buildingVtable = new Set();
    const buildVtable = (className) => {
      if (this.vtableInfo.has(className)) return this.vtableInfo.get(className);

      const cls = classMap.get(className);
      if (!cls) {
        const empty = { methods: [], hasVtable: false };
        this.vtableInfo.set(className, empty);
        return empty;
      }

      // Malformed or mutually-recursive class graphs must not recurse forever.
      // Treat the back-edge as having no inherited virtuals.
      if (buildingVtable.has(className)) {
        return { methods: [], hasVtable: false };
      }
      buildingVtable.add(className);

      // Start with parent's vtable (inheritance).
      let methods = [];
      if (cls.bases && cls.bases.length > 0) {
        // Single inheritance for now
        const parentInfo = buildVtable(cls.bases[0].name);
        methods = parentInfo.methods.map((x) => ({ ...x }));
      }

      // Add or override this class's virtual methods. A slot is keyed by
      // (name, parameter signature), so overloaded virtuals get independent
      // slots instead of sharing whichever definition was seen last.
      for (const m of cls.members || []) {
        if (!m || m.kind !== 'function') continue;
        const sig = functionSig(m);
        const existingIdx = methods.findIndex(
          (x) => x.name === m.name && x.sig === sig);
        // A method is virtual if it is marked virtual/override *or* it matches
        // a virtual method inherited from a base class. C++ does not require
        // the `override` keyword; a matching signature silently overrides.
        if (!(m.isVirtual || m.isOverride || existingIdx >= 0)) continue;
        const impl = {
          name: m.name,
          sig,
          impl: m.symbol || symbolName(m.owner, m.name),
          isDestructor: m.isDestructor || false,
        };
        if (existingIdx >= 0) {
          methods[existingIdx] = impl; // override
        } else {
          methods.push(impl); // new virtual method / overloaded slot
        }
      }

      const info = { methods, hasVtable: methods.length > 0 };
      this.vtableInfo.set(className, info);
      buildingVtable.delete(className);
      return info;
    };

    for (const className of classMap.keys()) buildVtable(className);

    // Class instantiation above registers methods directly with the overload
    // table; rebuild the bare-name index now that every class member is known.
    this.rebuildMethodIndex();
  },

  /** @param {string} name @returns {number} field offset in bytes, or -1 */

  classFieldOffset(className, fieldName) {
    const f = this.classFields.get(className);
    if (!f) return -1;
    const info = this.vtableInfo && this.vtableInfo.get(className);
    const vtableOffset = (info && info.hasVtable) ? 8 : 0;
    // A union's members all alias the same storage: every field lives at the
    // start of the union object (unions have no vtable, so that is offset 0).
    if (this.isUnionClass(className)) return vtableOffset;
    const hit = this.classFieldIndex(className)?.get(fieldName);
    return hit ? vtableOffset + hit.index * 8 : -1;
  },

  /**
   * True when `className` was declared with the `union` keyword (including
   * anonymous unions named by their declarator). All fields of a union alias
   * one storage word, and class-valued members are stored inline rather than
   * as out-of-line child objects.
   * @param {string} className @returns {boolean}
   */
  isUnionClass(className) {
    if (!className || !this.classMap) return false;
    const cls = this.classMap.get(className) ||
      this.classMap.get(this.resolveClassType(className) || '');
    return !!(cls && cls.isUnion);
  },

  /**
   * Byte offset of the `baseName` subobject inside `className`. The primary
   * base sits at 0; a secondary base starts after the flattened fields of the
   * bases declared before it. Returns 0 when the base is not in the hierarchy.
   * @param {string} className @param {string} baseName @returns {number}
   */
  baseSubobjectOffset(className, baseName) {
    if (!className || !baseName || className === baseName) return 0;
    const seen = new Set();
    const walk = (cur) => {
      if (seen.has(cur)) return null;
      seen.add(cur);
      const map = this.baseOffsets && this.baseOffsets.get(cur);
      if (!map) return null;
      const cls = this.classMap && this.classMap.get(cur);
      for (const b of (cls && cls.bases) || []) {
        if (!b || typeof b.name !== 'string') continue;
        const own = map.get(b.name) || 0;
        if (b.name === baseName) return own;
        const sub = walk(b.name);
        if (sub !== null) return own + sub;
      }
      return null;
    };
    const off = walk(className);
    return off === null ? 0 : off;
  },

  /**
   * Resolve a static data member by class (walking base classes).
   * @param {string|null} clsName @param {string} fieldName
   * @returns {{cls:string,name:string,type:string,key:string}|null}
   */
  staticMemberFor(clsName, fieldName) {
    let cur = clsName;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const s = this.staticMembers && this.staticMembers.get(`${cur}::${fieldName}`);
      if (s) return s;
      const cls = this.classMap && this.classMap.get(cur);
      cur = cls && cls.bases && cls.bases[0] ? cls.bases[0].name : null;
    }
    return null;
  },

  classHasVtable(className) {
    const info = this.vtableInfo && this.vtableInfo.get(className);
    return info ? info.hasVtable : false;
  },

  /**
   * Size in bytes of an instance of `className`, including the vtable pointer
   * slot when the class (or a base) is polymorphic.
   * @param {string} className
   * @returns {number}
   */
  instanceSize(className) {
    // A union's aliased members share one word of storage.
    const n = this.isUnionClass(className)
      ? 1
      : Math.max(1, this.classFieldCount(className));
    return (this.classHasVtable(className) ? n + 1 : n) * 8;
  },

  /**
   * Allocate an instance without running its constructor, but with default
   * instances for its class-valued fields. Leaves the object pointer in x0.
   * @param {string} className @param {Fn} fn
   */
  emitAllocateInstance(className, fn) {
    const a = this.a;
    a.movImm(0, this.instanceSize(className));
    a.bl('__malloc');
    this.emitVtableInit(className);
    this.emitInitClassFields(className, fn);
    this.emitInitMemberArrays(className, fn);
  },

  /**
   * Brace construction (`Type{a, b, ...}`) for an aggregate: allocate the
   * object and store each argument into the matching field in layout order.
   * @param {any} e @param {Fn} fn
   */
  emitAggregateInit(e, fn) {
    this.emitAllocateInstance(e.type, fn);
    const objSlot = fn.alloc(`__obj${this.labelSeq++}`, 'int');
    this.sturLocal(0, objSlot);
    this.fillBracedFieldsInto(e.type, e.args || [], fn, objSlot);
    this.ldLocal(0, objSlot);
    return 'int';
  },

  /**
   * Deep-copy a class value: allocate a fresh instance and copy the source
   * object into it. Result pointer in x0.
   * @param {string} className @param {any} src @param {Fn} fn
   */
  emitCloneClassExpr(className, src, fn) {
    const a = this.a;
    this.objectAddress(src, fn);
    a.emit(this.enc.strPre(0, 31, -16));         // [sp] = source address
    this.emitAllocateInstance(className, fn);
    const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
    this.sturLocal(0, ds);
    a.emit(this.enc.ldr(1, 31, 0));
    const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
    this.sturLocal(1, ss);
    a.emit(this.enc.addImm(31, 31, 16));
    this.emitDeepCopyInto(className, ds, ss, fn);
    this.ldLocal(0, ds);
  },

  /**
   * Clone a class value stored in a local slot. Result pointer in x0.
   * @param {string} className @param {number} slot @param {Fn} fn
   */
  emitCloneClassSlot(className, slot, fn) {
    const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
    this.ldLocal(0, slot);
    this.sturLocal(0, ss);
    this.emitAllocateInstance(className, fn);
    const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
    this.sturLocal(0, ds);
    this.emitDeepCopyInto(className, ds, ss, fn);
    this.ldLocal(0, ds);
  },

  /**
   * Copy a class value into an existing object held in a stack slot.
   * Used for C++ copy assignment (`a = b`) and by-value parameters.
   * @param {string} className @param {number} slot @param {any} src @param {Fn} fn
   */
  emitCopyIntoSlot(className, slot, src, fn) {
    const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
    this.ldLocal(0, slot);
    this.sturLocal(0, ds);
    this.objectAddress(src, fn);
    const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
    this.sturLocal(0, ss);
    this.emitDeepCopyInto(className, ds, ss, fn);
    this.ldLocal(0, ds);
  },

  /** @param {string} className @returns {{name:string,type:string}[]} */

  classValueFields(className) {
    const fields = this.classFields.get(className) || [];
    return fields.filter((f) => {
      if (f.isArray) return false;
      const cls = this.valueClassName(f.type);
      // Union-valued members are inline aliasing storage, not child objects.
      return !!cls && !this.isUnionClass(cls);
    });
  },

  /** True when array elements of `className` need per-element setup. */

  classNeedsElementInit(className) {
    const fields = this.classFields.get(className) || [];
    return this.classHasVtable(className) || this.classValueFields(className).length > 0 ||
      fields.some((f) => f.isArray);
  },

  isVirtualMethod(methodName) {
    if (!this.vtableInfo) return false;
    for (const info of this.vtableInfo.values()) {
      for (const m of info.methods) {
        if (m.name === methodName) return true;
      }
    }
    return false;
  },

  /** @param {string} s */

  patchVtables() {
    if (!this.vtableInfo || !this.vtableOffsets) return;

    const a = this.a;
    for (const [className, info] of this.vtableInfo) {
      if (!info.hasVtable) continue;
      const vtableOffset = this.vtableOffsets.get(className);
      if (vtableOffset === undefined) continue;

      // Get the absolute address of the vtable in memory
      const vtableAddr = this.dataVaddr + vtableOffset;

      // Patch each vtable entry with the function address
      for (let i = 0; i < info.methods.length; i++) {
        const method = info.methods[i];
        const mangledName = mangle(method.impl);
        const fnAddr = a.labels.get(mangledName);

        if (fnAddr !== undefined) {
          // Calculate absolute address (labels are byte offsets on x86,
          // 32-bit word indices on a64).
          const absAddr = this.base + (a.bytes ? fnAddr : fnAddr * 4);
          // Patch the vtable entry at vtableAddr + i*8
          const entryOffset = vtableOffset + i * 8;
          // We need to write this to the data buffer, but it's not created yet
          // We'll store the patch info and apply it when creating the final buffer
          // Store both the finalizing value and the symbol. The relocatable
          // link path uses `symbol`; the direct path writes `value` now.
          if (!this.vtablePatches) this.vtablePatches = [];
          this.vtablePatches.push({ offset: entryOffset, value: absAddr, symbol: mangledName });
        }
      }
    }
  },

  /** Apply vtable patches to the data buffer. */

  applyVtablePatches(dataBuffer, opts = {}) {
    if (!this.vtablePatches) return;
    // In relocatable mode the link stage owns the final addresses; leaving the
    // slots zero and exporting relocations is what keeps the data segment
    // movable.
    if (opts.relocatable) return;
    for (const patch of this.vtablePatches) {
      // Write 64-bit address (little-endian)
      dataBuffer.writeBigUInt64LE(BigInt(patch.value), patch.offset);
    }
  },

  /**
   * Class value type of an assignment target, or null. Only inline values
   * (array elements, class-valued fields, `*p`) are returned; class pointers
   * have pointer type and are stored as a single word.
   * @param {any} t @param {Fn} fn @returns {string|null}
   */
  classValueOfTarget(t, fn) {
    if (!t) return null;
    if (t.kind === 'index') return this.pointerClassOf(t.object, fn);
    if (t.kind === 'member') {
      const cls = this.objectClass(t.object, fn);
      const raw = cls ? this.classFieldRawType(cls, t.name) : null;
      return raw ? this.valueClassName(raw) : null;
    }
    if (t.kind === 'unary' && t.op === '*') return this.objectClass(t, fn);
    if (t.kind === 'call') {
      const inner = this.refReturnInner(t, fn);
      return inner ? this.valueClassName(inner) : null;
    }
    return null;
  },

  /**
   * True when `e` denotes a class object value (not a pointer or array).
   * @param {any} e @param {Fn} fn
   */
  isClassValueExpr(e, fn) {
    if (!e) return false;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (!v || !v.class || v.isArray || v.isPointerArray) return false;
      // A reference to a class object is an alias for the object, even though
      // its slot holds an address (and so is typed `ptr`).
      if (v.isRef) return true;
      return v.type !== 'ptr';
    }
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      if (!cls) return false;
      const info = this.classFieldInfo(cls, e.name);
      if (!info || info.isArray) return false;
      return !!this.valueClassName(info.type) && !this.pointerClassName(info.type);
    }
    // `*this` (and `*ptr`) names a class value, so `*this += x` must dispatch
    // to the class's user-defined assignment operator.
    if (e.kind === 'unary' && e.op === '*') return !!this.objectClass(e, fn);
    return false;
  },

  /**
   * Emit `obj.operator->()` for a class value such as `std::optional<T>`,
   * `std::unique_ptr<T>` or an iterator. On success the pointee address is in
   * x0 and the pointee class name is returned; null means the built-in
   * pointer-member path applies.
   * @param {any} object @param {Fn} fn @returns {string|null}
   */
  classArrowPointee(object, fn) {
    const cls = this.objectClass(object, fn);
    if (!cls || !this.isClassValueExpr(object, fn)) return null;
    const arrows = this.findMethodCandidates(cls, 'operator->');
    if (!arrows.length) return null;
    const target = this.selectOverload(arrows, [], fn, `operator-> '${cls}'`);
    if (!target) return null;
    const rt = String(target.retType || '');
    const pointee = this.pointerClassName(rt) || this.classTypeName(rt);
    if (!pointee) return null;
    this.call({
      kind: 'call',
      callee: { kind: 'member', object, name: 'operator->' },
      args: [],
      line: object.line,
    }, fn);
    return pointee;
  },

  /**
   * Emit `obj[idx]` as `obj.operator[](idx)` when the object is a class value
   * with a user-defined subscript operator. Returns the referent type for a
   * reference-returning operator, or null when the built-in indexing applies.
   * @param {any} e @param {Fn} fn @param {boolean} wantAddress
   * @returns {string|null}
   */
  classSubscript(e, fn, wantAddress) {
    const cls = this.objectClass(e.object, fn);
    if (!cls || !this.isClassValueExpr(e.object, fn)) return null;
    if (!this.findMethodCandidates(cls, 'operator[]').length) return null;
    const ce = {
      kind: 'call',
      callee: { kind: 'member', object: e.object, name: 'operator[]' },
      args: [e.index], line: e.line,
    };
    const refInner = this.refReturnInner(ce, fn);
    this.call(ce, fn);
    if (wantAddress) {
      if (!refInner) {
        throw new CompileError(
          'operator[] must return a reference to be used as an lvalue', e);
      }
      return refInner;
    }
    // Scalar reference value-read: an integer referent (`Vec<int>`'s
    // `T& operator[]`) reads its narrow C width because the backing heap
    // array is 4-byte; everything else is one word.
    if (refInner && !this.valueClassName(refInner)) {
      this.emitElemLoad(0, 0, 0, this.elemStorageWidth(refInner));
    }
    return refInner || 'int';
  },

  /**
   * Emit `*obj` as `obj.operator*()` when the operand is a class value with a
   * user-defined dereference operator. Returns the referent type, or null to
   * use built-in pointer dereference.
   * @param {any} operand @param {Fn} fn @returns {string|null}
   */
  classDeref(operand, fn) {
    const cls = this.objectClass(operand, fn);
    if (!cls || !this.isClassValueExpr(operand, fn)) return null;
    if (!this.findMethodCandidates(cls, 'operator*').length) return null;
    const ce = {
      kind: 'call',
      callee: { kind: 'member', object: operand, name: 'operator*' },
      args: [],
      line: operand.line,
    };
    const refInner = this.refReturnInner(ce, fn);
    this.call(ce, fn);
    if (refInner && !this.valueClassName(refInner)) {
      this.emitElemLoad(0, 0, 0, this.elemStorageWidth(refInner));
    }
    return refInner || 'int';
  },

  /**
   * Class whose instance a pointer expression points at, or null.
   * @param {any} e @param {Fn} fn @returns {string|null}
   */
  pointerClassOf(e, fn) {
    if (!e) return null;
    switch (e.kind) {
      case 'var': {
        const v = fn.lookup(e.name);
        if (v && v.elemClass) return v.elemClass;
        const g = this.globals.get(e.name);
        if (g && g.elemClass) return g.elemClass;
        if (fn.owner) {
          const info = this.classFieldInfo(fn.owner, e.name);
          if (info && info.isArray) {
            return this.classOfType(info.type) || this.pointerClassName(info.type);
          }
          const raw = this.classFieldRawType(fn.owner, e.name);
          if (raw) return this.pointerClassName(raw);
        }
        return null;
      }
      case 'index':
        // Multi-dimensional class arrays: `t[0]` is a row of class elements
        // and `t[0][1]` is a class element; the element class of every
        // subscript level is the array's element class, so recursively
        // resolve the container.
        return this.pointerClassOf(e.object, fn);
      case 'member': {
        const cls = this.objectClass(e.object, fn);
        if (!cls) return null;
        const info = this.classFieldInfo(cls, e.name);
        if (info && info.isArray) {
          return this.classOfType(info.type) || this.pointerClassName(info.type);
        }
        const raw = this.classFieldRawType(cls, e.name);
        return raw ? this.pointerClassName(raw) : null;
      }
      case 'new':
      case 'newarray':
        return this.classOfType(e.type);
      case 'call': {
        if (this.isMoveForwardCall(e)) {
          return this.pointerClassOf(e.args[0], fn);
        }
        const raw0 = this.callReturnRaw(e, fn);
        const raw = raw0 && isRefType(raw0) ? stripRefType(raw0) : raw0;
        return raw ? this.pointerClassName(raw) : null;
      }
      case 'cast':
        return this.pointerClassName(e.type);
      case 'unary':
        if (e.op === '&') return this.objectClass(e.operand, fn);
        if (e.op === '*') {
          const raw = this.exprRawType(e.operand, fn);
          if (raw) {
            const cls = this.pointeeClassName(raw);
            if (cls) return cls;
          }
        }
        return null;
      case 'binary': {
        const lt = this.exprType(e.left, fn);
        const rt = this.exprType(e.right, fn);
        if (lt === 'ptr') return this.pointerClassOf(e.left, fn);
        if (rt === 'ptr') return this.pointerClassOf(e.right, fn);
        return null;
      }
      default:
        return null;
    }
  },

  /** Materialise field layout for a late-instantiated specialization. */

  ensureClassLayout(name) {
    if (!this.classFields || this.classFields.has(name)) return;
    const cls = this.classMap && this.classMap.get(name);
    if (!cls) return;
    // Mark as in progress to break cycles in malformed inheritance graphs.
    this.classFields.set(name, []);
    const fields = [];
    for (const b of cls.bases || []) {
      const bname = this.resolveClassType(b && b.name);
      if (!bname) continue;
      this.ensureClassLayout(bname);
      for (const f of this.classFields.get(bname) || []) {
        if (!fields.some((x) => x.name === f.name)) fields.push(f);
      }
    }
    for (const m of cls.members || []) {
      if (!m || m.kind !== 'field' || m.isStatic) continue;
      const f = { name: m.name, type: m.type || 'int', rawType: m.rawType || m.type || 'int' };
      if (m.isArray) {
        f.isArray = true;
        f.arraySize = m.arraySize;
        f.init = m.init;
      }
      fields.push(f);
    }
    this.classFields.set(name, fields);
  },

  /**
   * Vtable slot for a method. Overloaded virtuals need the parameter signature
   * as well as the name; when no method node is supplied, fall back to the
   * first slot with that name.
   * @param {string} className @param {string} methodName @param {any} [method]
   * @returns {number} slot index, or -1
   */
  vtableSlotIndex(className, methodName, method) {
    const info = this.vtableInfo && this.vtableInfo.get(className);
    if (!info) return -1;
    const sig = method && method.kind ? functionSig(method) : null;
    if (sig !== null) {
      for (let i = 0; i < info.methods.length; i++) {
        if (info.methods[i].name === methodName && info.methods[i].sig === sig) return i;
      }
    }
    for (let i = 0; i < info.methods.length; i++) {
      if (info.methods[i].name === methodName) return i;
    }
    return -1;
  },

  /**
   * Fill a class instance with braced arguments in layout order. The object
   * address is read from `objSlot` (a stack slot). Scalar fields store
   * directly; member arrays are filled element-by-element; class-valued
   * fields build a fresh instance from a nested brace list (or copy an
   * existing object) and deep-copy into their pre-allocated slot.
   * @param {string} cls @param {any[]} args @param {Fn} fn @param {number} objSlot
   */
  fillBracedFieldsInto(cls, args, fn, objSlot) {
    const a = this.a;
    const fields = this.classFields.get(cls) || [];
    // C designators (`.field = value`) can initialise fields out of order.
    // Normalise to a field-index map first; plain values keep their position.
    const byField = new Map();
    let cursor = 0;
    for (const arg of args) {
      if (arg && arg.kind === 'designator' && arg.field) {
        const idx = fields.findIndex((f) => f.name === arg.field);
        if (idx >= 0) cursor = idx;
        byField.set(cursor, arg.value);
        cursor++;
      } else {
        byField.set(cursor, arg);
        cursor++;
      }
    }
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const off = this.classFieldOffset(cls, f.name);
      if (f.isArray) {
        if (byField.has(i)) {
          // Brace initializer for a fixed-size member array: the array was
          // allocated with the object, so fill its elements.
          const arg = byField.get(i);
          const shape = this.memberArrayShape(f, cls);
          const elems = [];
          const flatten = (node) => {
            if (node && node.kind === 'designator') {
              flatten(node.value);
            } else if (node && node.kind === 'arrayinit') {
              for (const x of node.elems || node.items || []) flatten(x);
            } else {
              elems.push(node);
            }
          };
          if (arg && arg.kind === 'arrayinit') flatten(arg);
          else if (arg) elems.push(arg);
          const charElem = this.isCharElemDecl(f.rawType || f.type);
          for (let k = 0; k < elems.length; k++) {
            this.expr(elems[k], fn);
            this.ldLocal(1, objSlot);
            a.emit(this.enc.ldr(1, 1, off));
            if (k) a.emit(this.enc.addImm(1, 1, k * shape.elemSize));
            if (charElem) a.emit(this.enc.strb(0, 1, 0));
            else a.emit(this.enc.str(0, 1, 0));
          }
        }
        continue;
      }
      const nested = this.valueClassName(f.type);
      if (nested) {
        if (byField.has(i)) {
          const arg = byField.get(i);
          if (this.isUnionClass(nested)) {
            // Inline union member: there is no child slot. Evaluate the
            // initializer (a fresh aggregate for braces) and copy the aliased
            // word directly into the parent's storage.
            if (arg && arg.kind === 'arrayinit') {
              this.emitAggregateInit({ type: nested, args: arg.elems || arg.items || [] }, fn);
            } else {
              this.expr(arg, fn);
            }
            const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
            this.sturLocal(0, ss);
            const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
            this.ldLocal(0, objSlot);
            if (off > 0) a.emit(this.enc.addImm(0, 0, off));
            this.sturLocal(0, ds);
            this.emitDeepCopyInto(nested, ds, ss, fn);
          } else if (arg && arg.kind === 'arrayinit') {
            // Braced initializer for a nested aggregate object: build a fresh
            // instance (recursively braced fields), then copy it field-wise
            // into the child slot — same value semantics as a single field.
            this.emitAggregateInit({ type: nested, args: arg.elems || arg.items || [] }, fn);
            // x0 holds the source; stash it before extracting the child
            // address from the outer object.
            const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
            this.sturLocal(0, ss);
            const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
            this.ldLocal(0, objSlot);
            a.emit(this.enc.ldr(0, 0, off));
            this.sturLocal(0, ds);
            this.emitDeepCopyInto(nested, ds, ss, fn);
          } else {
            this.objectAddress(arg, fn);
            // x0 holds the source; stash it before extracting the child
            // address from the outer object.
            const ss = fn.alloc(`__src${this.labelSeq++}`, 'int');
            this.sturLocal(0, ss);
            const ds = fn.alloc(`__dst${this.labelSeq++}`, 'int');
            this.ldLocal(0, objSlot);
            a.emit(this.enc.ldr(0, 0, off));
            this.sturLocal(0, ds);
            this.emitDeepCopyInto(nested, ds, ss, fn);
          }
        }
        continue;
      }
      if (byField.has(i)) {
        this.expr(byField.get(i), fn);
        this.ldLocal(1, objSlot);
        a.emit(this.enc.str(0, 1, off));
      }
    }
  },
};
