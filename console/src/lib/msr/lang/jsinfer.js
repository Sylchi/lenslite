/**
 * JavaScript type inference and runtime-binding rewriting.
 *
 * JavaScript has no type annotations, so the front end computes a small,
 * deliberately conservative type per parameter, local and return value:
 *
 *   long, unsigned long, double, bool, char*, void*
 *
 * A value that stays unknown after the fixed-point pass defaults to `long`,
 * which matches the MIR's own default. JavaScript numbers are not C integers:
 * `/` always yields `double`, `+` concatenates when either side is a string,
 * and comparisons yield `bool`.
 *
 * The same pass expands WebIDL-bound runtime calls into MIR calls. Expansion
 * happens after inference because the print helpers are chosen per argument
 * type (`__print_str` / `__print_int` / `__print_float`).
 */

/** Owned backing functions whose result is an explicit JS string descriptor. */
const JS_STRING_RETURNS = [
  '__strCharAt', '__strSlice', '__strSubstr', '__strLowerCase',
  '__strUpperCase', '__strTrim', '__jsToString',
  '__regexExec', '__regexMatch', '__regexReplace',
];
/** Owned backing that returns an array of JS string descriptors. */
const JS_STRING_ARRAY_RETURNS = ['__regexSplit'];

/** @param {string|null} t */
function isString(t) { return t === 'char*'; }
/** @param {string|null} t */
function isNumeric(t) {
  return t === 'long' || t === 'unsigned long' || t === 'double' ||
    t === 'bool' || t === 'float';
}
/** @param {string|null} t */
function isPointer(t) { return t === 'char*' || t === 'void*'; }

/**
 * Least common type. Strings win over numbers because `+` is concatenation;
 * doubles win over integers; pointers win over integers.
 * @param {string|null} a @param {string|null} b
 * @returns {string|null}
 */
function joinType(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  if (a === b) return a;
  if (isString(a) || isString(b)) return 'char*';
  if (a === 'void*' || b === 'void*') return 'void*';
  if (a === 'double' || b === 'double' || a === 'float' || b === 'float') {
    return 'double';
  }
  if (isNumeric(a) && isNumeric(b)) return 'long';
  if (isPointer(a)) return a;
  if (isPointer(b)) return b;
  return a;
}

/** An IDL `any` return carries no static type. @param {string} t */
function concrete(t) {
  return !t || t === 'any' || t === 'void' ? null : t;
}

class JsTyper {
  /**
   * @param {any} program
   * @param {any} bindings
   * @param {{file?: string|null}} [opts]
   */
  constructor(program, bindings, opts = {}) {
    this.program = program;
    this.bindings = bindings;
    this.file = opts.file || null;
    /** @type {Map<string, any>} */
    this.fns = new Map();
    /** Local names bound directly to a hoisted function, e.g. an arrow. */
    this.valueAliases = new Map();
    const addFn = (fn) => {
      if (!fn || fn.kind !== 'function') return;
      const key = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      this.fns.set(key, {
        node: fn,
        params: (fn.params || []).map((p) => p.type || null),
        ret: null,
        hasValueReturn: false,
        env: null,
      });
    };
    for (const fn of program.functions || []) addFn(fn);
    // Class methods are not flattened into program.functions until after the
    // ESM link step, so infer their types here from the class declarations.
    const addClassMethods = (classes) => {
      for (const cls of classes || []) {
        for (const m of cls.members || []) {
          if (m && m.kind === 'function') addFn(m);
          else if (m && m.kind === 'ClassDecl') addClassMethods([m]);
        }
      }
    };
    addClassMethods(program.classes);
    /** @type {any} */
    this.info = null;
    /** @type {Map<string,string|null>[]} */
    this.scopes = [new Map()];
    /** Types of locals seen in the current function, kept across scope pops. */
    this.activeTypes = new Map();
    this.changed = false;
  }

  fail(msg, node) {
    const where = this.file ? ` in ${this.file}` : '';
    const line = node && node.line ? ` at ${node.line}:1` : '';
    const err = new SyntaxError(`${msg}${where}${line}`);
    if (node && node.line) err.line = node.line;
    if (this.file) err.file = this.file;
    throw err;
  }

  // ------------------------------------------------------------------ run

  run() {
    for (let i = 0; i < 10; i++) {
      this.changed = false;
      for (const info of this.fns.values()) this.analyzeFn(info);
      if (!this.changed) break;
    }

    // The owned JS backing returns explicit string descriptors. Their bodies
    // build them through `__stringFromCode`; pin the signatures so callers pick
    // the string print/comparison path instead of defaulting to an integer.
    for (const info of this.fns.values()) {
      for (let i = 0; i < info.params.length; i++) {
        if (!info.params[i]) info.params[i] = 'long';
      }
      if (JS_STRING_RETURNS.some((name) => String(info.node.name).endsWith(name)) ||
          info.node.retType === 'string' || info.node.rawRetType === 'string' ||
          (info.node.name === 'exec' && info.node.owner === '__OwnedRegExp')) {
        info.ret = 'char*';
      }
      if (String(info.node.name).endsWith('__jsToString') && info.params[0]) {
        info.params[0] = 'char*';
      }
      const isRegex = [
        '__regexTest', '__regexExec', '__regexMatch', '__regexSearch',
        '__regexReplace', '__regexSplit',
      ].some((name) => String(info.node.name).endsWith(name));
      if (isRegex) {
        for (let i = 0; i < Math.min(3, info.params.length); i++) {
          info.params[i] = 'char*';
        }
        if (String(info.node.name).endsWith('__regexReplace') && info.params[3]) {
          info.params[3] = 'char*';
        }
        if (String(info.node.name).endsWith('__regexSplit')) {
          info.ret = 'string*';
        }
      }
      if (info.node.syntheticMain) info.ret = 'long';
      if (!info.ret) info.ret = info.hasValueReturn ? 'long' : 'void';
    }

    for (const info of this.fns.values()) {
      const params = info.node.params || [];
      for (let i = 0; i < params.length; i++) {
        params[i].type = info.params[i];
        params[i].rawType = info.params[i];
      }
      info.node.retType = info.ret;
      info.node.rawRetType = info.ret;
    }

    for (const info of this.fns.values()) this.rewriteFn(info);
  }

  analyzeFn(info) {
    this.info = info;
    this.scopes = [new Map()];
    this.activeTypes = new Map();
    const params = info.node.params || [];
    for (let i = 0; i < params.length; i++) {
      this.scopes[0].set(params[i].name, info.params[i] || null);
      this.activeTypes.set(params[i].name, info.params[i] || null);
    }
    this.walkStmt(info.node.body);
    info.env = new Map(this.activeTypes);
    // Builtins such as `__stringLength(s)` constrain a parameter through
    // `joinVar`; fold that fact back into the function signature before the
    // next inference round so lowering sees the same descriptor type.
    const fnParams = info.node.params || [];
    for (let i = 0; i < fnParams.length; i++) {
      const t = this.activeTypes.get(fnParams[i].name);
      if (t && t !== info.params[i]) {
        const next = joinType(info.params[i], t);
        if (next !== info.params[i]) {
          info.params[i] = next;
          this.changed = true;
        }
      }
    }
  }

  // --------------------------------------------------------------- scopes

  pushScope() { this.scopes.push(new Map()); }
  popScope() { this.scopes.pop(); }

  lookup(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].has(name)) return this.scopes[i].get(name);
    }
    return undefined;
  }

  findScope(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].has(name)) return this.scopes[i];
    }
    return null;
  }

  declareVar(name, type) {
    const scope = this.scopes[this.scopes.length - 1];
    if (!scope.has(name)) {
      scope.set(name, type || null);
      this.activeTypes.set(name, type || null);
      if (type) this.changed = true;
      return;
    }
    this.joinVar(name, type);
  }

  joinVar(name, type) {
    if (type == null) return;
    const scope = this.findScope(name);
    const target = scope || this.scopes[0];
    const old = scope ? scope.get(name) : null;
    const next = joinType(old, type);
    if (next !== old) {
      target.set(name, next);
      this.activeTypes.set(name, next);
      this.changed = true;
    }
  }

  // ----------------------------------------------------------- statements

  walkStmt(node) {
    if (!node) return;
    switch (node.kind) {
      case 'block':
        this.pushScope();
        for (const s of node.body || []) this.walkStmt(s);
        this.popScope();
        return;
      case 'vardecl': {
        const t = node.init ? this.inferExpr(node.init) : null;
        if (t && t !== 'void') node._jsType = t;
        // `const add = (a,b) => ...` is parsed as a binding of the hoisted
        // function name. Keep that identity so a call stays direct instead of
        // becoming an indirect call through a local function pointer.
        if (node.init && node.init.kind === 'var' && this.fns.has(node.init.name)) {
          this.valueAliases.set(node.name, node.init.name);
        }
        this.declareVar(node.name, t);
        return;
      }
      case 'expr':
        this.inferExpr(node.expr);
        return;
      case 'if':
        this.inferExpr(node.cond);
        if (node.init) this.walkStmt(node.init);
        this.walkStmt(node.then);
        if (node.else) this.walkStmt(node.else);
        return;
      case 'while':
        if (node.init) this.walkStmt(node.init);
        this.inferExpr(node.cond);
        this.walkStmt(node.body);
        return;
      case 'dowhile':
        this.walkStmt(node.body);
        this.inferExpr(node.cond);
        return;
      case 'for':
        this.pushScope();
        if (node.init) this.walkStmt(node.init);
        if (node.cond) this.inferExpr(node.cond);
        this.walkStmt(node.body);
        if (node.step) this.walkStmt(node.step);
        this.popScope();
        return;
      case 'forRange':
        this.pushScope();
        this.declareVar(node.name, 'long');
        if (node.start) this.inferExpr(node.start);
        if (node.end) this.inferExpr(node.end);
        this.walkStmt(node.body);
        this.popScope();
        return;
      case 'return':
        this.info.hasValueReturn = this.info.hasValueReturn || !!node.value;
        if (node.value) {
          const t = this.inferExpr(node.value);
          if (t) {
            const next = joinType(this.info.ret, t);
            if (next !== this.info.ret) {
              this.info.ret = next;
              this.changed = true;
            }
          }
        }
        return;
      case 'break':
      case 'continue':
      case 'skipped':
        return;
      case 'switch':
      case 'match':
      default:
        // Walk generic children so nested expressions are still typed.
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) {
            for (const item of value) {
              if (item && typeof item === 'object' && item.kind) this.walkStmt(item);
            }
          } else if (value && typeof value === 'object' && value.kind) {
            this.walkStmt(value);
          }
        }
    }
  }

  // ---------------------------------------------------------- expressions

  /** @returns {string|null} */
  inferExpr(node) {
    if (!node) return null;
    switch (node.kind) {
      case 'num':
        if (node.bool) return 'bool';
        return node.float ? 'double' : 'long';
      case 'str': return 'char*';
      case 'var': return concrete(this.lookup(node.name));
      case 'unary': {
        const t = this.inferExpr(node.operand);
        return node.op === '!' ? 'bool' : t;
      }
      case 'preinc':
      case 'postinc':
        return this.inferExpr(node.operand);
      case 'binary': {
        const l = this.inferExpr(node.left);
        const r = this.inferExpr(node.right);
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||', 'instanceof'].includes(node.op)) {
          return 'bool';
        }
        if (node.op === '/') return 'double';
        if (node.op === '+' && (isString(l) || isString(r))) return 'char*';
        if (['<<', '>>', '>>>', '&', '|', '^'].includes(node.op)) return 'long';
        return joinType(l, r) || 'long';
      }
      case 'assign': {
        const t = this.inferExpr(node.value);
        this.constrainTarget(node.target, t);
        return t;
      }
      case 'cond': {
        this.inferExpr(node.cond);
        return joinType(this.inferExpr(node.then), this.inferExpr(node.else));
      }
      case 'cast': return concrete(node.type) || 'long';
      case 'call': return this.inferCall(node);
      case 'dynamicimport':
        if (node.specifier) this.inferExpr(node.specifier);
        return null;
      case 'importmeta':
        return node.property === 'url' || node.property === 'path' ||
          node.property === 'id' || node.property === 'lang' ? 'char*' : 'long';
      case 'builtinCall': return this.inferBuiltinCall(node);
      case 'builtin': {
        const args = node.args || [];
        for (const arg of args) this.inferExpr(arg);
        // Owned backing for the JS string descriptor. There is no char type:
        // `str[i]` is an ASCII byte and `str.length` is an explicit field.
        if (node.name === '__stringLength' && args[0] && args[0].kind === 'var') {
          this.joinVar(args[0].name, 'char*');
        }
        if (node.name === '__stringFromCode') return 'char*';
        if (node.name === '__stringLength') return 'long';
        return null;
      }
      case 'attributeRef': return concrete(node.binding.type);
      case 'index': {
        this.inferExpr(node.object);
        this.inferExpr(node.index);
        return null;
      }
      case 'member': {
        this.inferExpr(node.object);
        return null;
      }
      case 'seq': {
        let last = null;
        for (const e of node.exprs || []) last = this.inferExpr(e);
        return last;
      }
      case 'arrayinit': {
        for (const item of node.items || node.elems || []) this.inferExpr(item);
        return null;
      }
      case 'newarray': {
        for (const arg of node.args || []) this.inferExpr(arg);
        if (node.size) this.inferExpr(node.size);
        if (node.init) this.inferExpr(node.init);
        // A typed array is a pointer to its explicit element storage; the
        // element count lives in the header emitted by the lowerer.
        return node.type ? `${node.type}*` : 'void*';
      }
      case 'structinit': {
        for (const f of node.fields || []) this.inferExpr(f.value);
        return node.type || null;
      }
      default:
        return null;
    }
  }

  inferCall(node) {
    const callee = node.callee;
    const args = node.args || [];
    if (callee && callee.kind === 'var' && this.fns.has(callee.name)) {
      const info = this.fns.get(callee.name);
      for (let i = 0; i < args.length; i++) {
        const t = this.inferExpr(args[i]);
        if (i < info.params.length && t) {
          const next = joinType(info.params[i], t);
          if (next !== info.params[i]) {
            info.params[i] = next;
            this.changed = true;
          }
        }
        // A bare identifier argument adopts the parameter's type, which is how
        // `function f(x) { document.write(x); }` learns that `x` is a string.
        if (args[i].kind === 'var' && i < info.params.length) {
          this.joinVar(args[i].name, info.params[i]);
        }
      }
      return concrete(info.ret);
    }
    if (callee && callee.kind === 'member') this.inferExpr(callee.object);
    for (const a of args) this.inferExpr(a);
    return null;
  }

  inferBuiltinCall(node) {
    const b = node.binding;
    const args = node.args || [];
    for (const a of args) this.inferExpr(a);
    if (b.returnFirst) return args.length ? this.inferExpr(args[0]) : null;
    if (b.builtin) {
      // Bubble a concrete parameter type into a bare identifier argument.
      const params = b.params || [];
      for (let i = 0; i < args.length && i < params.length; i++) {
        const pt = concrete(params[i].type);
        if (pt && args[i].kind === 'var') this.joinVar(args[i].name, pt);
        else if (pt && args[i].kind === 'binary' && args[i].op === '+') {
          this.inferExpr(args[i]);
        }
      }
      return null;
    }
    const params = b.params || [];
    for (let i = 0; i < args.length; i++) {
      const p = params[Math.min(i, params.length - 1)];
      const pt = p ? concrete(p.type) : null;
      if (pt && args[i].kind === 'var') this.joinVar(args[i].name, pt);
    }
    return concrete(b.ret);
  }

  constrainTarget(target, type) {
    if (!target) return;
    if (target.kind === 'var') {
      this.joinVar(target.name, type);
      return;
    }
    if (target.kind === 'attributeRef') return;
    this.inferExpr(target);
  }

  // ------------------------------------------------------------- rewrite

  rewriteFn(info) {
    this.info = info;
    const env = new Map(info.env || []);
    const params = info.node.params || [];
    for (const p of params) env.set(p.name, p.type);
    this.scopes = [env];
    this.rewriteStmt(info.node.body);
  }

  rewriteStmt(node) {
    if (!node) return;
    switch (node.kind) {
      case 'block':
        for (const s of node.body || []) this.rewriteStmt(s);
        return;
      case 'vardecl': {
        if (node.init) node.init = this.rewriteExpr(node.init);
        const t = node._jsType || this.lookup(node.name) ||
          (node.init ? this.exprType(node.init) : null);
        if (t && t !== 'any' && t !== 'void') {
          node.type = t;
          node.rawType = t;
        }
        return;
      }
      case 'expr':
        node.expr = this.rewriteExpr(node.expr);
        return;
      case 'if':
        node.cond = this.rewriteExpr(node.cond);
        if (node.init) this.rewriteStmt(node.init);
        this.rewriteStmt(node.then);
        if (node.else) this.rewriteStmt(node.else);
        return;
      case 'while':
        if (node.init) this.rewriteStmt(node.init);
        node.cond = this.rewriteExpr(node.cond);
        this.rewriteStmt(node.body);
        return;
      case 'dowhile':
        this.rewriteStmt(node.body);
        node.cond = this.rewriteExpr(node.cond);
        return;
      case 'for':
        if (node.init) this.rewriteStmt(node.init);
        if (node.cond) node.cond = this.rewriteExpr(node.cond);
        this.rewriteStmt(node.body);
        if (node.step) this.rewriteStmt(node.step);
        return;
      case 'forRange':
        if (node.start) node.start = this.rewriteExpr(node.start);
        if (node.end) node.end = this.rewriteExpr(node.end);
        this.rewriteStmt(node.body);
        return;
      case 'return':
        if (node.value) node.value = this.rewriteExpr(node.value);
        return;
      default:
        return;
    }
  }

  /** @returns {any} */
  rewriteExpr(node) {
    if (!node) return node;
    switch (node.kind) {
      case 'builtin': {
        if (node.args) node.args = node.args.map((a) => this.rewriteExpr(a));
        return node;
      }
      case 'builtinCall':
        return this.expandBuiltin(node);
      case 'attributeRef':
        return this.readAttribute(node);
      case 'assign':
        if (node.target && node.target.kind === 'attributeRef') {
          return this.assignAttribute(node);
        }
        node.target = this.rewriteTarget(node.target);
        node.value = this.rewriteExpr(node.value);
        return node;
      case 'binary': {
        node.left = this.rewriteExpr(node.left);
        node.right = this.rewriteExpr(node.right);
        if (node.floatDiv && node.op === '/') {
          node.left = this.ensureDouble(node.left);
          node.right = this.ensureDouble(node.right);
        }
        return node;
      }
      case 'unary':
      case 'preinc':
      case 'postinc':
        node.operand = this.rewriteExpr(node.operand);
        return node;
      case 'cond':
        node.cond = this.rewriteExpr(node.cond);
        node.then = this.rewriteExpr(node.then);
        node.else = this.rewriteExpr(node.else);
        return node;
      case 'call':
        if (node.callee && node.callee.kind === 'member') {
          node.callee.object = this.rewriteExpr(node.callee.object);
        } else {
          node.callee = this.rewriteExpr(node.callee);
        }
        node.args = (node.args || []).map((a) => this.rewriteExpr(a));
        if (node.callee && node.callee.kind === 'var' &&
            JS_STRING_ARRAY_RETURNS.some((n) => String(node.callee.name).endsWith(n))) {
          node._jsArray = true;
        }
        return node;
      case 'dynamicimport':
        if (node.specifier) node.specifier = this.rewriteExpr(node.specifier);
        return node;
      case 'importmeta':
        return node;
      case 'member':
        node.object = this.rewriteExpr(node.object);
        return node;
      case 'index':
        node.object = this.rewriteExpr(node.object);
        node.index = this.rewriteExpr(node.index);
        return node;
      case 'seq':
        node.exprs = (node.exprs || []).map((e) => this.rewriteExpr(e));
        return node;
      case 'arrayinit':
        node.items = (node.items || []).map((e) => this.rewriteExpr(e));
        node.exprs = node.items;
        return node;
      case 'newarray':
        if (node.size) node.size = this.rewriteExpr(node.size);
        if (node.init) node.init = this.rewriteExpr(node.init);
        return node;
      case 'structinit':
        for (const f of node.fields || []) f.value = this.rewriteExpr(f.value);
        return node;
      case 'cast':
        node.operand = this.rewriteExpr(node.operand);
        return node;
      case 'var': {
        const alias = this.valueAliases.get(node.name);
        if (alias) node.name = alias;
        return node;
      }
      default:
        return node;
    }
  }

  rewriteTarget(target) {
    if (!target) return target;
    if (target.kind === 'member') {
      target.object = this.rewriteExpr(target.object);
      return target;
    }
    if (target.kind === 'index') {
      target.object = this.rewriteExpr(target.object);
      target.index = this.rewriteExpr(target.index);
      return target;
    }
    return this.rewriteExpr(target);
  }

  ensureDouble(node) {
    const t = this.exprType(node);
    if (t === 'double' || t === 'float') return node;
    return { kind: 'cast', type: 'double', operand: node, line: node.line };
  }

  // ----------------------------------------------------------- expansion

  call(name, args, line, type = null) {
    const node = { kind: 'call', callee: { kind: 'var', name }, args, line };
    if (type) node._jsType = type;
    return node;
  }

  printOne(arg, line) {
    const t = this.exprType(arg);
    let name;
    if (t === 'double' || t === 'float') name = '__print_float';
    else if (t === 'char*') name = '__print_str';
    else name = '__print_int';
    return this.call(name, [arg], line);
  }

  printSpace(line) {
    return this.call('__print_str', [{ kind: 'str', value: ' ', line }], line);
  }

  printNewline(line) {
    return this.call('__println', [], line);
  }

  /**
   * Expand a `[Builtin=...]` operation. `println` writes each argument, a
   * space between arguments, then a newline, matching `console.log`.
   */
  expandPrint(args, builtin, node) {
    const exprs = [];
    for (let i = 0; i < args.length; i++) {
      exprs.push(this.printOne(args[i], node.line));
      if (i < args.length - 1) exprs.push(this.printSpace(node.line));
    }
    if (builtin === 'println' || builtin === 'log') exprs.push(this.printNewline(node.line));
    if (!exprs.length) {
      return { kind: 'num', value: 0, line: node.line };
    }
    if (exprs.length === 1) return exprs[0];
    return { kind: 'seq', exprs, line: node.line };
  }

  expandBuiltin(node) {
    const b = node.binding;
    const args = (node.args || []).map((a) => this.rewriteExpr(a));
    if (b.returnFirst) {
      if (!args.length) {
        return { kind: 'num', value: 0, line: node.line };
      }
      return args[0];
    }
    if (b.builtin) return this.expandPrint(args, b.builtin, node);
    if (b.symbol) {
      return this.call(b.symbol, args, node.line, concrete(b.ret));
    }
    this.fail(`binding '${b.path}' cannot be called`, node);
    return node;
  }

  readAttribute(node) {
    const b = node.binding;
    if (b.getSymbol) {
      return this.call(b.getSymbol, [], node.line, concrete(b.type));
    }
    if (b.getBuiltin) {
      this.fail(`attribute '${b.path}' is not readable`, node);
    }
    // Runtime object handle: an opaque pointer. Chained member calls are resolved
    // by the parser before reaching this point.
    return {
      kind: 'cast', type: 'void*',
      operand: { kind: 'num', value: 0, line: node.line },
      line: node.line,
    };
  }

  assignAttribute(node) {
    const target = node.target;
    const b = target.binding;
    if (node.op !== '=') {
      this.fail(`compound assignment to runtime attribute '${b.path}' is not supported`, node);
    }
    const value = this.rewriteExpr(node.value);
    if (b.builtin) return this.expandPrint([value], b.builtin, node);
    if (b.setSymbol) return this.call(b.setSymbol, [value], node.line);
    this.fail(`runtime attribute '${b.path}' is not writable`, node);
    return node;
  }

  // -------------------------------------------------------- pure type of

  /** Type of an already-rewritten expression, without side effects. */
  exprType(node) {
    if (!node) return null;
    switch (node.kind) {
      case 'num': return node.bool ? 'bool' : node.float ? 'double' : 'long';
      case 'str': return 'char*';
      case 'dynamicimport': return null;
      case 'importmeta':
        return node.property === 'url' || node.property === 'path' ||
          node.property === 'id' || node.property === 'lang' ||
          node.property === 'name' ? 'char*' : 'long';
      case 'var': return concrete(this.lookup(node.name));
      case 'cast': return concrete(node.type);
      case 'unary': return node.op === '!' ? 'bool' : this.exprType(node.operand);
      case 'preinc':
      case 'postinc': return this.exprType(node.operand);
      case 'binary': {
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||', 'instanceof'].includes(node.op)) {
          return 'bool';
        }
        if (node.op === '/') return 'double';
        const l = this.exprType(node.left);
        const r = this.exprType(node.right);
        if (node.op === '+' && (isString(l) || isString(r))) return 'char*';
        return joinType(l, r) || 'long';
      }
      case 'assign': return this.exprType(node.value);
      case 'cond': return joinType(this.exprType(node.then), this.exprType(node.else));
      case 'call': {
        if (node._jsType) return concrete(node._jsType);
        if (node.callee && node.callee.kind === 'var') {
          if (JS_STRING_RETURNS.some((name) => String(node.callee.name).endsWith(name))) {
            return 'char*';
          }
          if (JS_STRING_ARRAY_RETURNS.some((name) => String(node.callee.name).endsWith(name))) {
            return 'string*';
          }
          if (this.fns.has(node.callee.name)) {
            return concrete(this.fns.get(node.callee.name).ret);
          }
        } else if (node.callee && node.callee.kind === 'member') {
          // The owned regex class is the only method returning a string
          // descriptor whose result reaches an untyped `console.log` here.
          const name = node.callee.name;
          if (name === 'exec' && this.fns.has('__OwnedRegExp.exec')) {
            return concrete(this.fns.get('__OwnedRegExp.exec').ret);
          }
        }
        return null;
      }
      case 'index': {
        const t = this.exprType(node.object);
        if (t === 'string*') return 'char*';
        if (this.exprType(node.index) == null) return null;
        return 'long';
      }
      case 'seq': {
        const exprs = node.exprs || [];
        return exprs.length ? this.exprType(exprs[exprs.length - 1]) : null;
      }
      default:
        return null;
    }
  }
}

/**
 * Infer types, set function signatures and rewrite runtime-bound calls.
 * @param {any} program @param {any} bindings @param {{file?: string|null}} [opts]
 */
export function resolveJsTypes(program, bindings, opts = {}) {
  new JsTyper(program, bindings, opts).run();
}
