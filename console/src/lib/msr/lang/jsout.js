/**
 * Shared AST -> ESM JavaScript emitter.
 *
 * Consumes the common Program shape produced by lib/lang/parse.js (Java/Kotlin)
 * and emits one ES module per translation unit. The mapping is source-level and
 * lossless where Java semantics demand it:
 *
 *   - classes/enums/interfaces -> exported classes; interface default methods
 *     survive, abstract members vanish (duck typing)
 *   - generics, annotations, modifiers -> stripped (annotations are recorded on
 *     nodes for annotation-processing passes, e.g. Lombok)
 *   - constructors -> `constructor`, static initializers -> `static { }` blocks
 *   - lambdas -> arrow functions, method references -> __mref
 *   - Java char literals are numbers; charAt/length()/equals/hashCode/isEmpty/
 *     compareTo are rewritten to their JS equivalents or runtime helpers
 *   - null/true/false literals carry nullLit/trueLit/falseLit flags so they
 *     survive as JS null/true/false rather than 0/1
 *   - primitive array allocations map to typed arrays (int -> Int32Array, ...)
 *
 * Name resolution (imports, same-package classes, static imports) is supplied by
 * the caller through `bindings`: a Map of simple name -> { mod, sym, alias }
 * plus `classExports` for modules that re-export static members.
 */

const PRIMITIVE_ARR = {
  int: 'Int32Array', long: 'Float64Array', byte: 'Int8Array',
  short: 'Int16Array', char: 'Uint16Array', float: 'Float32Array',
  double: 'Float64Array',
};

const indent = (n, s) => s.split('\n').map((l) => ' '.repeat(n) + l).join('\n');

// JS reserved words get a trailing underscore. Built once.
const RESERVED_JS = new Set(['default', 'case', 'new', 'delete', 'class', 'function',
  'return', 'var', 'let', 'const', 'if', 'else', 'for', 'while', 'do', 'switch',
  'try', 'catch', 'finally', 'throw', 'in', 'of', 'instanceof', 'typeof', 'void',
  'this', 'super', 'break', 'continue', 'static', 'public', 'private', 'boolean',
  'int', 'long', 'short', 'byte', 'char', 'float', 'double', 'import', 'export',
  'extends', 'implements', 'interface', 'package', 'abstract', 'native', 'final',
  'get', 'set', 'value', 'arguments', 'await', 'async', 'yield']);

/** Collect every locally-declared name in a method body (vardecls, lambda/catch/
 *  for-each params) so bare references to them are not mistaken for field reads. */
function collectLocals(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const x of node) collectLocals(x, out); return; }
  switch (node.kind) {
    case 'vardecl': if (node.name) out.add(node.name); break;
    case 'foreach': if (node.name) out.add(node.name); break;
    case 'lambda': for (const p of node.params || []) if (p && p.name) out.add(p.name); break;
  }
  if (node.param && node.param.name) out.add(node.param.name);
  if (node.resources) for (const r of node.resources) if (r && r.name) out.add(r.name);
  for (const k in node) {
    if (k === 'kind' || k === 'name' || k === 'line') continue;
    collectLocals(node[k], out);
  }
}

class Emitter {
  constructor(opts = {}) {
    this.bindings = opts.bindings || new Map();
    this.exportedMembers = opts.exportedMembers || new Map();
    this.out = [];
    this.indentLevel = 0;
    // Per-method local scope + current class static/instance member sets, used
    // to disambiguate bare references (local vs field vs static member).
    this.localScope = new Set();
    this.classCtx = null;
    this.usedNames = new Set();
    this.declared = new Set();
    this.inStaticInit = false;
  }

  line(s = '') { this.out.push(s ? '  '.repeat(this.indentLevel) + s : ''); }

  emitProgram(ast) {
    const seen = new Set();
    for (const b of this.bindings.values()) {
      if (!b.importDecl) continue;
      const key = `${b.mod}:${b.sym}:${b.alias || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.line(`import { ${b.sym}${b.alias && b.alias !== b.sym ? ` as ${b.alias}` : ''} } from '${b.mod}';`);
    }
    if (this.out.length) this.line();
    for (const c of ast.classes || []) {
      this.emitClass(c);
      const members = this.exportedMembers.get(c.name);
      if (members && members.size) {
        for (const m of members) {
          // Skip names already exported as a (flattened nested) class.
          if (this.declared.has(m)) continue;
          this.line(`export const ${m} = ${c.name}.${m};`);
        }
        this.line();
      }
    }
    return this.out.join('\n') + '\n';
  }

  // ---------------------------------------------------------------- classes

  emitClass(c, alias) {
    if (!c || c.kind !== 'ClassDecl') return;
    const kw = c.keyword;
    const mods = c.mods || [];
    const isInterface = kw === 'interface';
    const isEnum = kw === 'enum';
    const isAnon = c.name === '$anon' || !c.name;

    if (isAnon) {
      // Anonymous class expression body, emitted inline by the caller.
      this.emitClassBody(c.members, c);
      return;
    }

    const ext = (c.superTypes || [])[0];
    // Strip generic type args (`Mesh<Model>` -> `Mesh`) before resolving.
    const extName = ext ? String(ext).replace(/<.*>/, '') : null;
    const extRef = extName ? this.ref(extName) : null;
    const head = [];
    if (isInterface) head.push('class');
    else head.push('class');
    const nestedRenames = this.nestedRenames(c);
    this.declared.add(alias || c.name);
    const nameLine = `${head[0]} ${alias || c.name}${extRef ? ` extends ${extRef}` : ''}`;

    this.line(`export ${nameLine} {`);
    this.indentLevel++;
    this.emitMembers(c.members, c, { isEnum, isInterface, nested: nestedRenames });
    this.indentLevel--;
    this.line('}');
    this.line();

    // Nested classes were flattened into members as ClassDecl nodes; re-emit
    // them as top-level declarations in this module.
    for (const m of c.members || []) {
      if (m && m.kind === 'ClassDecl' && m.name && m.name !== '$anon') {
        this.declared.add(nestedRenames.get(m.name) || m.name);
        this.line();
        this.emitClass(m, nestedRenames.get(m.name) || m.name);
      }
    }
  }

  // Nested class simple names collide across outer classes (e.g. several
  // `Row`s in DBTableID). The first occurrence keeps its name; later ones
  // are renamed to Outer_Inner and aliased in the owner's classCtx.
  nestedRenames(c) {
    const map = new Map();
    for (const m of c.members || []) {
      if (m && m.kind === 'ClassDecl' && m.name && m.name !== '$anon') {
        if (this.usedNames.has(m.name)) map.set(m.name, `${c.name}_${m.name}`);
        this.usedNames.add(m.name);
      }
    }
    return map;
  }



  emitMembers(members, owner, opts = {}) {
    const fields = (members || []).filter((m) => m && m.kind === 'field');
    const funcs = (members || []).filter((m) => m && m.kind === 'function');
    const ctors = funcs.filter((m) => m.isConstructor);
    const enumerators = (members || []).filter((m) => m && m.kind === 'enumerator');

    // Class context for bare-reference disambiguation.
    const prevCtx = this.classCtx;
    const instanceFields = new Set();
    const staticFields = new Set();
    const staticMethods = new Set();
    const instanceMethods = new Set();
    for (const f of fields) {
      if ((f.mods || []).includes('static')) staticFields.add(f.name);
      else instanceFields.add(f.name);
    }
    for (const fn of funcs) {
      if (fn.isConstructor || fn.name.endsWith('$clinit') || fn.name.endsWith('$init')) continue;
      if ((fn.mods || []).includes('static')) staticMethods.add(fn.name);
      else instanceMethods.add(fn.name);
    }
    // Enum constants are static fields of the enum class.
    for (const e of enumerators) staticFields.add(e.name);
    // Lombok @Slf4j generates a static `log` field.
    if ((owner.annotations || []).some((a) => a === 'Slf4j')) staticFields.add('log');
    this.classCtx = { name: owner.name, instanceFields, staticFields, staticMethods, instanceMethods, nested: opts.nested || null };
    this.localScope = new Set(); // field initializers see no method locals

    // Enum constants.
    if (opts.isEnum && enumerators.length) {
      for (const e of enumerators) {
        // The instance carries its Java name so name() works.
        this.line(`static ${this.jsName(e.name)} = Object.assign(new ${owner.name}(), { __enumName: ${JSON.stringify(e.name)} });`);
      }
      this.line('name() { return this.__enumName; }');
      this.line(`static values() { return [${enumerators.map((e) => `${owner.name}.${this.jsName(e.name)}`).join(', ')}]; }`);
      this.line();
    }

    // Fields.
    for (const f of fields) {
      const isStatic = (f.mods || []).includes('static');
      const init = f.init ? this.expr(f.init) : (f.type && f.type.startsWith('int') ? '0' : null);
      if (isStatic && init !== null && !opts.isEnum) {
        // JVM semantics: a static field initializer runs on first active use,
        // not at class load. Eager evaluation breaks circular imports
        // (TDZ); a lazy getter reproduces the JVM's init-on-first-touch.
        const jn = this.jsName(f.name);
        this.line(`static __f_${jn}_done = false;`);
        this.line(`static get ${jn}() {`);
        this.indentLevel++;
        this.line(`if (!${owner.name}.__f_${jn}_done) { ${owner.name}.__f_${jn}_done = true; ${owner.name}.__f_${jn} = ${init}; }`);
        this.line(`return ${owner.name}.__f_${jn};`);
        this.indentLevel--;
        this.line('}');
        this.line(`static set ${jn}(v) { ${owner.name}.__f_${jn} = v; ${owner.name}.__f_${jn}_done = true; }`);
      } else if (isStatic && !opts.isEnum) {
        // No initializer: the field may be assigned in a static block. Reading
        // it must still trigger <clinit> (JVM init-on-first-active-use).
        const jn = this.jsName(f.name);
        this.line(`static __f_${jn};`);
        this.line(`static get ${jn}() {`);
        this.indentLevel++;
        this.line(`${owner.name}.__clinit();`);
        this.line(`return ${owner.name}.__f_${jn};`);
        this.indentLevel--;
        this.line('}');
        this.line(`static set ${jn}(v) { ${owner.name}.__clinit(); ${owner.name}.__f_${jn} = v; }`);
      } else {
        this.line(`${isStatic ? 'static ' : ''}${this.jsName(f.name)}${init !== null ? ` = ${init}` : ''};`);
      }
    }
    if (fields.length) this.line();

    // Lombok @With: fluent wither methods returning a copy with one field set.
    const hasWith = (owner.annotations || []).some((a) => a === 'With' || String(a).startsWith('With('));
    if (hasWith) {
      for (const f of fields) {
        if ((f.mods || []).includes('static')) continue;
        const cap = f.name.charAt(0).toUpperCase() + f.name.slice(1);
        this.line(`with${cap}(v) {`);
        this.indentLevel++;
        this.line(`const c = Object.assign(Object.create(Object.getPrototypeOf(this)), this);`);
        this.line(`c.${this.jsName(f.name)} = v;`);
        this.line('return c;');
        this.indentLevel--;
        this.line('}');
        this.line();
      }
    }

    // Lombok @Slf4j: the `log` field is generated at compile time.
    if ((owner.annotations || []).some((a) => a === 'Slf4j')) {
      this.line('static log = {');
      this.indentLevel++;
      for (const m of ['trace', 'debug', 'info', 'warn', 'error']) this.line(`${m}() {},`);
      this.indentLevel--;
      this.line('};');
      this.line();
    }

    // Lombok @Data/@Getter/@Setter: emit the accessors Java would generate.
    const hasLGet = (owner.annotations || []).some((a) => a === 'Data' || a === 'Getter' || String(a).startsWith('Getter(') || String(a).startsWith('Data('));
    const hasLSet = hasLGet || (owner.annotations || []).some((a) => a === 'Data' || a === 'Setter' || String(a).startsWith('Setter('));
    if (hasLGet || hasLSet) {
      const existing = new Set(funcs.map((fn) => fn.name));
      for (const f of fields) {
        if ((f.mods || []).includes('static')) continue;
        const cap = f.name.charAt(0).toUpperCase() + f.name.slice(1);
        const gname = (f.type === 'boolean' || f.type === 'Boolean') ? `is${cap}` : `get${cap}`;
        if (hasLGet && !existing.has(gname) && !existing.has(`get${cap}`)) {
          this.line(`${gname}() {`);
          this.indentLevel++;
          this.line(`return this.${this.jsName(f.name)};`);
          this.indentLevel--;
          this.line('}');
          this.line();
        }
        const sname = `set${cap}`;
        if (hasLSet && !existing.has(sname)) {
          this.line(`${sname}(v) {`);
          this.indentLevel++;
          this.line(`this.${this.jsName(f.name)} = v;`);
          this.indentLevel--;
          this.line('}');
          this.line();
        }
      }
    }

    // Field annotation metadata: lets the test runner initialize @Mock
    // fields and Guice resolve @Inject fields without Java reflection.
    const annFields = fields.filter((f) => !(f.mods || []).includes('static') && (f.annotations || []).length);
    if (annFields.length) {
      this.line('static __fieldAnns = {');
      for (const f of annFields) {
        const t = (f.type || '').replace(/\[\]$/, '');
        const b = this.bindings.get(t);
        let ctor = b && !b.iface ? `, ctor: () => ${this.jsName(b.alias || b.sym)}` : '';
        if (!ctor && this.declared.has(t)) ctor = `, ctor: () => ${t}`;
        this.line(`  ${this.jsName(f.name)}: { type: ${JSON.stringify(t)}, anns: ${JSON.stringify(f.annotations.map(String))}${ctor} },`);
      }
      this.line('};');
      this.line();
    }

    // Constructor parameter metadata: lets the test runner build @Inject
    // fields by resolving parameter types against the test's mock fields.
    if (ctors.length) {
      this.line('static __ctorParams = {');
      for (const c of ctors) {
        const ps = (c.params || []).map((p) => {
          const t = String(p.type || '').replace(/<.*>/, '').replace(/\[\]$/, '').split('.').pop();
          const b = this.bindings.get(t);
          const ctor = b && !b.iface ? `, ctor: () => ${this.jsName(b.alias || b.sym)}` : '';
          return `{ type: ${JSON.stringify(t)}${ctor} }`;
        });
        this.line(`  ${(c.params || []).length}: [${ps.join(', ')}],`);
      }
      this.line('};');
      this.line();
    }

    // Lombok @AllArgsConstructor: synthesize the constructor when the source
    // declares none (Lombok generates it at compile time).
    if (!ctors.length && (owner.annotations || []).some((a) => a === 'AllArgsConstructor')) {
      const instFields = fields.filter((m) => m && m.kind === 'field' && !(m.mods || []).includes('static'));
      ctors.push({
        isConstructor: true,
        mods: [],
        params: instFields.map((f, i) => ({ name: `a${i}`, type: f.type || 'Object' })),
        body: { kind: 'block', body: instFields.map((f, i) => ({
          kind: 'assign',
          target: { kind: 'member', object: { kind: 'var', name: 'this' }, name: this.jsName(f.name), isMethod: false },
          op: '=',
          value: { kind: 'var', name: `a${i}` },
        })) },
      });
    }

    // Constructors: JS allows exactly one; Java overloads dispatch by
    // arity + runtime arg type, each body becoming a __ctor$arity method.
    this.emitCtors(ctors, owner, fields);

    // Static initializers become a lazy `__clinit` static method, mirroring
    // Java's <clinit> which runs on first active use (not at class load).
    // This avoids TDZ errors from circular imports during module evaluation.
    const prevScope = this.localScope;
    const clinit = funcs.find((fn) => fn.name.endsWith('$clinit'));
    this.line('static __clinitDone = false;');
    this.line(`static __clinit() {`);
    this.indentLevel++;
    this.line(`if (${owner.name}.__clinitDone) return;`);
    this.line(`${owner.name}.__clinitDone = true;`);
    this.localScope = new Set();
    if (clinit) collectLocals(clinit.body, this.localScope);
    this.inStaticInit = true;
    if (clinit) for (const s of (clinit.body && clinit.body.body) || []) this.stmt(s);
    this.inStaticInit = false;
    this.localScope = prevScope;
    this.indentLevel--;
    this.line('}');
    this.line();

    // Methods (skip interface abstract members: empty body, no 'default').
    const byName = new Map();
    for (const fn of funcs) {
      if (fn.isConstructor || fn.name.endsWith('$clinit')) continue;
      const key = fn.name;
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(fn);
    }
    for (const [name, ovs] of byName) {
      this.emitMethodGroup(name, ovs, owner, opts);
    }
    this.classCtx = prevCtx;
  }

  /** Rewrite Java constructor-chaining `this(args)` calls to the emitted
   *  per-overload `__ctor<idx>` names (idx resolved by argument count). */
  rewriteThisCalls(node, arityIdx, seen = new Set()) {
    if (!node || typeof node !== 'object' || seen.has(node)) return node;
    seen.add(node);
    if (node.kind === 'call' && node.callee && node.callee.kind === 'var' && node.callee.name === 'this') {
      const idx = arityIdx.get((node.args || []).length);
      if (idx !== undefined) {
        node.callee = { kind: 'member', object: { kind: 'var', name: 'this' }, name: `__ctor${idx}`, isMethod: true };
      } else if ((node.args || []).length > 0) {
        // No Java constructor of this arity (Lombok-generated): assign the
        // args positionally to the class's instance fields.
        node.callee = { kind: 'member', object: { kind: 'var', name: 'this' }, name: `__chain${node.args.length}`, isMethod: true };
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'line') continue;
      const v = node[k];
      if (Array.isArray(v)) node[k] = v.map((x) => this.rewriteThisCalls(x, arityIdx, seen));
      else if (v && typeof v === 'object') node[k] = this.rewriteThisCalls(v, arityIdx, seen);
    }
    return node;
  }

  /** Arity of `this(...)` chaining in a constructor body, if any. */
  collectChainArity(ctor) {
    const stmts = (ctor.body && ctor.body.body) || [];
    let found = 0;
    const walk = (n) => {
      if (!n || typeof n !== 'object' || found) return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (n.kind === 'call' && n.callee && n.callee.kind === 'var' && n.callee.name === 'this' && (n.args || []).length > 0) { found = n.args.length; return; }
      for (const k of Object.keys(n)) { if (k !== 'line') walk(n[k]); }
    };
    walk(stmts);
    return found;
  }

  emitCtors(ctors, owner, fields = []) {
    const hasSuper = !!(owner && (owner.superTypes || []).length);
    const initMembers = ((owner && owner.members) || [])
      .filter((m) => m && m.kind === 'function' && m.name.endsWith('$init'));
    if (!ctors.length) {
      if (hasSuper) {
        this.line('constructor() {');
        this.indentLevel++;
        this.line('super();');
        for (const m of initMembers) this.line(`this.${this.jsName(m.name)}();`);
        this.indentLevel--;
        this.line('}');
        this.line();
      }
      return;
    }
    if (ctors.length === 1) {
      const ctor = ctors[0];
      const params = this.params(ctor.params);
      // Lombok-generated constructor stand-in for `this(...)` chaining.
      const chainArity = this.collectChainArity(ctor);
      if (chainArity) {
        const names = [];
        for (let a = 0; a < chainArity; a++) names.push(`a${a}`);
        this.line(`__chain${chainArity}(${names.join(', ')}) {`);
        this.indentLevel++;
        const instFields = fields.filter((m) => m && m.kind === 'field' && !(m.mods || []).includes('static'));
        for (let a = 0; a < chainArity && a < instFields.length; a++) {
          this.line(`this.${this.jsName(instFields[a].name)} = a${a};`);
          this.line(`if (typeof a${a} === 'function') a${a}.test = a${a};`);
        }
        this.indentLevel--;
        this.line('}');
        this.line();
      }
      this.line(`constructor(${params}) {`);
      this.indentLevel++;
      const stmts = (ctor.body && ctor.body.body) || [];
      this.rewriteThisCalls(stmts, new Map([[ctor.params.length, 0]]));
      let i = 0;
      if (stmts[0] && stmts[0].kind === 'expr' && stmts[0].expr &&
          stmts[0].expr.kind === 'call' && stmts[0].expr.callee &&
          stmts[0].expr.callee.kind === 'var' && stmts[0].expr.callee.name === 'super') {
        this.line(`super(${stmts[0].expr.args.map((a) => this.expr(a)).join(', ')});`);
        i = 1;
      } else if (hasSuper) {
        this.line('super(...arguments);');
      }
      for (const m of initMembers) this.line(`this.${this.jsName(m.name)}();`);
      const prevScope = this.localScope;
      this.localScope = new Set();
      for (const p of ctor.params || []) if (p && p.name) this.localScope.add(p.name);
      collectLocals(ctor.body, this.localScope);
      for (; i < stmts.length; i++) this.stmt(stmts[i]);
      this.localScope = prevScope;
      this.indentLevel--;
      this.line('}');
      this.line();
      return;
    }
    // Multiple constructors: dispatcher + per-overload bodies.
    const superOf = (ctor) => {
      const stmts = (ctor.body && ctor.body.body) || [];
      if (stmts[0] && stmts[0].kind === 'expr' && stmts[0].expr &&
          stmts[0].expr.kind === 'call' && stmts[0].expr.callee &&
          stmts[0].expr.callee.kind === 'var' && stmts[0].expr.callee.name === 'super') {
        return stmts[0].expr.args.map((a) => this.expr(a)).join(', ');
      }
      return null;
    };
    this.line('constructor(...__args) {');
    this.indentLevel++;
    this.line('let __done = false;');
    ctors.forEach((ctor, idx) => {
      const arity = ctor.params.length;
      const checks = ctor.params.map((p, i) => this.typeCheck(p, `__args[${i}]`)).filter(Boolean);
      const guard = checks.length ? checks.join(' && ') : `__args.length === ${arity}`;
      this.line(`if (!__done && ${guard}) {`);
      this.indentLevel++;
      const superCall = superOf(ctor);
      if (hasSuper) this.line(`super(${superCall || '...__args'});`);
      for (const m of initMembers) this.line(`this.${this.jsName(m.name)}();`);
      this.line('__done = true;');
      this.line(`this.__ctor${idx}(...__args);`);
      this.indentLevel--;
      this.line('}');
    });
    if (hasSuper) this.line('if (!__done) super(...__args);');
    this.indentLevel--;
    this.line('}');
    this.line();
    // Per-overload bodies (super call and instance inits handled by dispatcher).
    const arityIdx = new Map();
    ctors.forEach((ctor, idx) => { if (!arityIdx.has(ctor.params.length)) arityIdx.set(ctor.params.length, idx); });
    ctors.forEach((ctor, idx) => {
      const stmts = (ctor.body && ctor.body.body) || [];
      this.rewriteThisCalls(stmts, arityIdx);
      let i = 0;
      if (superOf(ctor) !== null) i = 1;
      this.line(`__ctor${idx}(${this.params(ctor.params)}) {`);
      this.indentLevel++;
      const prevScope = this.localScope;
      this.localScope = new Set();
      for (const p of ctor.params || []) if (p && p.name) this.localScope.add(p.name);
      collectLocals(ctor.body, this.localScope);
      for (; i < stmts.length; i++) this.stmt(stmts[i]);
      this.localScope = prevScope;
      this.indentLevel--;
      this.line('}');
      this.line();
    });
  }

  emitMethodGroup(name, ovs, owner, opts) {
    if (ovs.length === 1) {
      const fn = ovs[0];
      const isStatic = (fn.mods || []).includes('static');
      const params = this.params(fn.params);
      const star = fn.mods && fn.mods.includes('synchronized') ? '' : '';
      this.line(`${isStatic ? 'static ' : ''}${star}${this.jsName(name)}(${params}) {`);
      this.indentLevel++;
      if (isStatic) this.line(`${owner.name}.__clinit();`);
      const prevScope = this.localScope;
      this.localScope = new Set();
      for (const p of fn.params || []) if (p && p.name) this.localScope.add(p.name);
      collectLocals(fn.body, this.localScope);
      for (const s of (fn.body && fn.body.body) || []) this.stmt(s);
      this.localScope = prevScope;
      this.indentLevel--;
      this.line('}');
      this.line();
      return;
    }
    // Overloads: dispatch on arity, then on argument runtime type.
    // All-static overload groups get a static dispatcher (Java resolves
    // static calls through the class, not an instance).
    const allStatic = ovs.every((fn) => (fn.mods || []).includes('static'));
    const recv = allStatic ? `${owner.name}.${this.jsName(name)}` : `this.${this.jsName(name)}`;
    this.line(`${allStatic ? 'static ' : ''}${this.jsName(name)}(...__args) {`);
    this.indentLevel++;
    const byArity = new Map();
    for (const fn of ovs) {
      const a = fn.params.length;
      if (!byArity.has(a)) byArity.set(a, []);
      byArity.get(a).push(fn);
    }
    for (const [arity, fns] of byArity) {
      this.line(`if (__args.length === ${arity}) {`);
      this.indentLevel++;
      for (const fn of fns) {
        const checks = fn.params.map((p, i) => this.typeCheck(p, `__args[${i}]`));
        const cond = checks.filter(Boolean);
        if (!cond.length) {
          this.line(`return ${recv}$${arity}(...__args);`);
        } else {
          this.line(`if (${cond.join(' && ')}) return ${recv}$${arity}(...__args);`);
        }
      }
      this.indentLevel--;
      this.line('}');
    }
    this.indentLevel--;
    this.line('}');
    this.line();
    // Emit each overload as a suffixed private method.
    const prevScope = this.localScope;
    for (const fn of ovs) {
      const isStatic = (fn.mods || []).includes('static');
      const params = this.params(fn.params);
      this.line(`${isStatic ? 'static ' : ''}${this.jsName(fn.name)}$${fn.params.length}(${params}) {`);
      this.indentLevel++;
      if (isStatic) this.line(`${owner.name}.__clinit();`);
      this.localScope = new Set();
      for (const p of fn.params || []) if (p && p.name) this.localScope.add(p.name);
      collectLocals(fn.body, this.localScope);
      for (const s of (fn.body && fn.body.body) || []) this.stmt(s);
      this.localScope = prevScope;
      this.indentLevel--; 
      this.line('}');
      this.line();
    }
  }

  typeCheck(p, argExpr) {
    const t = (p.type || '').replace(/\[\]$/, '');
    if (!t) return null;
    if (['int', 'long', 'short', 'byte', 'char', 'float', 'double'].includes(t)) {
      return `typeof ${argExpr} === 'number'`;
    }
    if (t === 'boolean') return `typeof ${argExpr} === 'boolean'`;
    if (t === 'String') return `typeof ${argExpr} === 'string'`;
    // Reference types: when the class is imported and is not an interface, it
    // is a real JS class, so instanceof distinguishes overloads at runtime.
    const b = this.bindings.get(t);
    if (b && !b.iface) return `${argExpr} instanceof ${this.jsName(b.alias || b.sym)}`;
    return null; // interfaces and unknown types: not distinguishable here
  }

  params(params) {
    return (params || []).map((p) => this.jsName(p.name || p)).join(', ');
  }

  jsName(name) {
    if (!name) name = '';
    return RESERVED_JS.has(name) ? `${name}_` : name;
  }

  // ------------------------------------------------------------ statements

  stmt(s) {
    if (!s) return;
    switch (s.kind) {
      case 'block':
        this.line('{');
        this.indentLevel++;
        for (const x of s.body || []) this.stmt(x);
        this.indentLevel--;
        this.line('}');
        break;
      case 'expr':
        this.line(`${this.expr(s.expr)};`);
        break;
      case 'vardecl': {
        const kw = 'let';
        this.line(`${kw} ${this.jsName(s.name)}${s.init ? ` = ${this.expr(s.init)}` : ''};`);
        break;
      }
      case 'vardeclGroup':
        for (const d of s.decls || []) this.stmt(d);
        break;
      case 'assign': {
        const target = this.expr(s.target);
        const op = s.op === '=' ? '=' : s.op;
        this.line(`${target} ${op} ${this.expr(s.value)};`);
        break;
      }
      case 'if':
        this.line(`if (${this.expr(s.cond)})`);
        this.stmtBody(s.then);
        if (s.else) {
          this.line('else');
          this.stmtBody(s.else);
        }
        break;
      case 'while':
        this.line(`while (${this.expr(s.cond)})`);
        this.stmtBody(s.body);
        break;
      case 'dowhile':
        this.line('do');
        this.stmtBody(s.body);
        this.line(`while (${this.expr(s.cond)});`);
        break;
      case 'for': {
        const init = s.init ? this.initExpr(s.init) : '';
        const cond = s.cond ? this.expr(s.cond) : '';
        const step = s.step ? this.initExpr(s.step) : '';
        this.line(`for (${init}; ${cond}; ${step})`);
        this.stmtBody(s.body);
        break;
      }
      case 'foreach':
        this.line(`for (const ${this.jsName(s.name)} of ${this.expr(s.iter)})`);
        this.stmtBody(s.body);
        break;
      case 'return':
        this.line(`return${s.value ? ` ${this.expr(s.value)}` : ''};`);
        break;
      case 'throw':
        this.line(`throw ${this.expr(s.value)};`);
        break;
      case 'break':
        this.line('break;');
        break;
      case 'continue':
        this.line('continue;');
        break;
      case 'try': {
        const res = s.resources || [];
        // Java scopes try-with-resources resources to the statement. Wrap the
        // whole statement in a JS block so `const` resources stay scoped there
        // and repeated declarations in sibling blocks never collide.
        if (res.length) { this.line('{'); this.indentLevel++; }
        for (const r of res) {
          this.line(`const ${this.jsName(r.name)} = ${r.init ? this.expr(r.init) : 'null'};`);
        }
        this.line('try {');
        this.indentLevel++;
        for (const x of s.body.body || []) this.stmt(x);
        this.indentLevel--;
        this.line('}');
        const catches = s.catches || [];
        if (catches.length <= 1) {
          for (const c of catches) {
            this.line(`catch (${c.param ? this.jsName(c.param.name) : '__e'})`);
            this.stmtBody(c);
          }
        } else {
          // Java allows several catch clauses; JS allows one. Dispatch on the
          // exception type with instanceof, in declaration order.
          const pName = this.jsName(catches[0].param ? catches[0].param.name : '__e');
          this.line(`catch (${pName}) {`);
          this.indentLevel++;
          catches.forEach((c, i) => {
            const name = this.jsName(c.param ? c.param.name : '__e');
            const type = c.param && c.param.type;
            const guard = `${pName} instanceof ${this.ref(type)}`;
            this.line(i === 0 ? `if (${type ? guard : 'true'})` : `else if (${type ? guard : 'true'})`);
            this.line('{');
            this.indentLevel++;
            if (name !== pName) this.line(`const ${name} = ${pName};`);
            for (const x of c.body || []) this.stmt(x);
            this.indentLevel--;
            this.line('}');
          });
          this.line(`else throw ${pName};`);
          this.indentLevel--;
          this.line('}');
        }
        if (s.finalizer) {
          this.line('finally');
          this.stmtBody(s.finalizer);
        } else if (res.length) {
          this.line('finally');
          this.line('{');
          this.indentLevel++;
          for (const r of res) this.line(`${this.ref(r.name)}.close();`);
          this.indentLevel--;
          this.line('}');
        }
        if (res.length) { this.indentLevel--; this.line('}'); }
        break;
      }
      case 'switch': {
        this.line(`switch (${this.expr(s.disc)}) {`);
        this.indentLevel++;
        for (const cl of s.clauses || []) {
          if (cl.kind === 'case') {
            if (cl.test) {
              for (const t of cl.tests || [cl.test]) {
                // Bare identifiers used as enum-constant case labels may not be
                // in scope (Java resolves them against the subject's enum type);
                // guard them so an unknown constant simply never matches.
                if ((t.kind === 'ident' || t.kind === 'var') && !this.bindings.has(t.name) && !this.localScope.has(t.name)) {
                  this.line(`case (typeof ${t.name} === 'undefined' ? null : ${t.name}):`);
                } else {
                  this.line(`case ${this.expr(t)}:`);
                }
              }
            } else {
              this.line('default:');
            }
            this.indentLevel++;
            for (const x of cl.body || []) this.stmt(x);
            this.indentLevel--;
          }
        }
        this.indentLevel--;
        this.line('}');
        break;
      }
      case 'labeled':
        this.line(`${s.label}:`);
        this.stmtBody(s.body);
        break;
      case 'seq':
        for (const e of s.exprs || []) this.line(`${this.expr(e)};`);
        break;
      default:
        this.line(`/* unhandled stmt ${s.kind} */;`);
    }
  }

  stmtBody(s) {
    if (s && s.kind === 'block') {
      this.line('{');
      this.indentLevel++;
      for (const x of s.body || []) this.stmt(x);
      this.indentLevel--;
      this.line('}');
    } else if (s) {
      this.stmt(s);
    } else {
      this.line(';');
    }
  }

  initExpr(n) {
    if (!n) return '';
    if (n.kind === 'vardecl') return `let ${this.jsName(n.name)} = ${n.init ? this.expr(n.init) : 'undefined'}`;
    if (n.kind === 'vardeclGroup') {
      return (n.decls || []).map((d, i) => {
        const base = this.initExpr(d);
        return i === 0 ? base : base.replace(/^let /, '');
      }).join(', ');
    }
    if (n.kind === 'expr') return this.expr(n.expr);
    if (n.kind === 'seq') return (n.exprs || []).map((e) => this.expr(e)).join(', ');
    return this.expr(n);
  }

  // ---------------------------------------------------------- expressions

  expr(n) {
    if (!n) return '';
    switch (n.kind) {
      case 'num':
        if (n.nullLit) return 'null';
        if (n.trueLit) return 'true';
        if (n.falseLit) return 'false';
        return String(n.value);
      case 'str':
        return JSON.stringify(n.value);
      case 'var':
        return this.ref(n.name);
      case 'binary':
        if (n.op === '/') {
          // Java integer division truncates toward zero; float division does not.
          const l = this.expr(n.left);
          const r = this.expr(n.right);
          if (this.isFloatExpr(n.left) || this.isFloatExpr(n.right)) return `(${l} / ${r})`;
          return `(Math.trunc(${l} / ${r}))`;
        }
        return `(${this.expr(n.left)} ${n.op} ${this.expr(n.right)})`;
      case 'unary':
        return `(${n.op}${this.expr(n.operand)})`;
      case 'preinc':
      case 'postinc':
        return `(${this.expr(n.operand)}${n.op})`;
      case 'cond':
        return `(${this.expr(n.cond)} ? ${this.expr(n.then)} : ${this.expr(n.else)})`;
      case 'cast': {
        const t = (n.type || '').replace(/\[\]$/, '');
        const operand = this.expr(n.operand);
        if (t === 'byte') return `(((${operand}) << 24) >> 24)`;
        if (t === 'short') return `(((${operand}) << 16) >> 16)`;
        if (t === 'char') return `((${operand}) & 0xffff)`;
        if (t === 'int') return `((${operand}) | 0)`;
        if (t === 'long' || t === 'float' || t === 'double') return operand;
        return operand; // reference cast: erased
      }
      case 'instanceof':
        return `(${this.expr(n.operand)} instanceof ${this.ref(String(n.type).replace(/\[\]$/, ''))})`;
      case 'assign':
        return `(${this.expr(n.target)} ${n.op} ${this.expr(n.value)})`;
      case 'index':
        return `${this.expr(n.object)}[${this.expr(n.index)}]`;
      case 'member': {
        const obj = this.expr(n.object);
        const name = n.name;
        // Java String/char idioms.
        if (name === 'length' && n.isMethod) return `${obj}.length`;
        // Class literal `Foo.class` -> a Class-like token (resource loading).
        if (name === 'class' && !n.isMethod) return `(${obj}).class`;
        return `${obj}.${this.jsName(name)}`;
      }
      case 'call': {
        const callee = n.callee;
        // Method-call rewrites on known receivers.
        if (callee && callee.kind === 'member') {
          const obj = this.expr(callee.object);
          const name = callee.name;
          const args = (n.args || []).map((a) => this.expr(a)).join(', ');
          if (name === 'length') return `${obj}.length`;
          if (name === 'charAt') return `${obj}.charCodeAt(${args})`;
          if (obj === 'super') return `super.${this.jsName(name)}(${args})`;
          if (name === 'equals') return `__eq(${obj}, ${args})`;
          if (name === 'equalsIgnoreCase') return `__eqIgnoreCase(${obj}, ${args})`;
          if (name === 'compareTo') return `__cmp(${obj}, ${args})`;
          if (name === 'hashCode') return `__hash(${obj})`;
          if (name === 'isEmpty') return `__isEmpty(${obj})`;
          if (name === 'getBytes') return `__getBytes(${obj})`;
          // Normal method call: build from obj directly. Falling through to the
          // generic path below would re-walk the object subtree (exponential
          // on deep fluent chains).
          return `${obj}.${this.jsName(name)}(${args})`;
        }
        if (n.isNew) {
          const args = (n.args || []).map((a) => this.expr(a)).join(', ');
          if (n.anon && n.anon.length) {
            const base = this.ref(callee.name);
            return `new (class extends ${base} { ${this.anonMembers(n.anon)} })(${args})`;
          }
          return `new ${this.ref(callee.name)}(${args})`;
        }
        return `${this.expr(callee)}(${(n.args || []).map((a) => this.expr(a)).join(', ')})`;
      }
      case 'arraytype':
        // Array type in expression position (e.g. `T[].class`): erase to base.
        return this.expr(n.base);
      case 'newarray': {
        const t = n.type || '';
        if (n.init) return `[${n.init.items.map((i) => this.expr(i)).join(', ')}]`;
        const arr = PRIMITIVE_ARR[t.replace(/\[\]$/, '')];
        const size = this.expr(n.size);
        if (arr) return `new ${arr}(${size})`;
        if (t === 'boolean') return `new Array(${size})`;
        return `new Array(${size})`;
      }
      case 'arrayinit':
        return `[${n.items.map((i) => this.expr(i)).join(', ')}]`;
      case 'lambda': {
        const params = (n.params || []).map((p) => this.jsName(p.name)).join(', ');
        const body = n.body;
        const stmts = (body && body.body) || [];
        if (stmts.length === 1 && stmts[0].kind === 'return') {
          return `(${params}) => ${this.expr(stmts[0].value)}`;
        }
        return `(${params}) => ${this.blockExpr(body)}`;
      }
      case 'methodref':
        return `__mref(${n.object ? this.expr(n.object) : null}, ${JSON.stringify(n.name)})`;
      case 'seq':
        return (n.exprs || []).map((e) => this.expr(e)).join(', ');
      case 'spread':
        return `...${this.expr(n.operand)}`;
      default:
        return `/* unhandled expr ${n.kind} */`;
    }
  }

  blockExpr(body) {
    const stmts = (body && body.body) || [];
    if (!stmts.length) return '{}';
    const inner = stmts.map((s) => this.stmtToString(s)).join('\n');
    return `{\n${indent(2, inner)}\n}`;
  }

  stmtToString(s) {
    const save = this.out;
    this.out = [];
    this.stmt(s);
    const r = this.out.join('\n');
    this.out = save;
    return r;
  }

  anonMembers(members) {
    // Anonymous class members: emit as class-body methods.
    let code = '';
    for (const m of members || []) {
      if (!m || m.kind !== 'function') continue;
      if (m.isConstructor) continue;
      const isStatic = (m.mods || []).includes('static');
      code += `${isStatic ? 'static ' : ''}${this.jsName(m.name)}(${this.params(m.params)}) {\n`;
      const save = this.out;
      this.out = [];
      for (const s of (m.body && m.body.body) || []) this.stmt(s);
      const captured = this.out.join('\n');
      this.out = save;
      code += indent(2, captured) + '\n}\n';
    }
    return code;
  }

  ref(name) {
    if (name === 'this' || name === 'super') return name;
    const b = this.bindings.get(name);
    if (b) return b.alias || b.sym || this.jsName(name);
    // Local variables/params shadow fields and static members.
    if (this.localScope.has(name)) return this.jsName(name);
    const cc = this.classCtx;
    if (cc) {
      if (cc.instanceFields.has(name)) return `this.${this.jsName(name)}`;
      if (cc.staticFields.has(name) || cc.staticMethods.has(name)) {
        return `${cc.name}.${this.jsName(name)}`;
      }
      if (cc.instanceMethods.has(name)) return `this.${this.jsName(name)}`;
    }
    if (cc && cc.nested && cc.nested.has(name)) return cc.nested.get(name);
    return this.jsName(name);
  }

  /** True when an expression is float/double-typed (so `/` is float division). */
  isFloatExpr(n) {
    if (!n || typeof n !== 'object') return false;
    switch (n.kind) {
      case 'num': return !!n.float;
      case 'member':
        return !!(n.object && n.object.kind === 'var' && n.object.name === 'Math'
          && (n.name === 'PI' || n.name === 'E'));
      case 'call': {
        const c = n.callee;
        if (c && c.kind === 'member' && c.object && c.object.kind === 'var' && c.object.name === 'Math') {
          return ['sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'cbrt',
            'log', 'log10', 'exp', 'expm1', 'log1p', 'hypot', 'random', 'pow',
            'sinh', 'cosh', 'tanh', 'toRadians', 'toDegrees'].includes(c.name);
        }
        return false;
      }
      case 'cast': {
        const t = (n.type || '').replace(/\[\]$/, '');
        return t === 'float' || t === 'double';
      }
      case 'binary': return this.isFloatExpr(n.left) || this.isFloatExpr(n.right);
      case 'unary': case 'postinc': case 'preinc': return this.isFloatExpr(n.operand);
      case 'paren': return this.isFloatExpr(n.operand);
      default: return false;
    }
  }

}

/**
 * Emit one module.
 * @param {object} ast Program node from lib/lang/parse.js
 * @param {{bindings?: Map<string, {mod: string, sym: string, alias?: string}>}} opts
 * @returns {string}
 */
export function emitModule(ast, opts = {}) {
  const e = new Emitter(opts);
  return e.emitProgram(ast);
}