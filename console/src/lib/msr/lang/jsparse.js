/**
 * JavaScript front end for the shared AST.
 *
 * The parser targets the same node shapes as the other front ends, so a
 * JavaScript program lowers through `lib/mir/lower.js` to every native target.
 * It is a real parser, not a source-to-source translator: runtime calls described
 * by WebIDL are resolved against a binding table at parse time.
 *
 * Supported first slice:
 *   - function declarations and top-level statements (the latter become `main`)
 *   - let/const/var with simple identifiers, if/else, while, do/while,
 *     C-style for, break, continue, return
 *   - literals, identifiers, calls, member access, indexing, unary and binary
 *     operators, ternaries, compound assignment, ++/--
 *   - WebIDL-bound runtime objects (`console.log`, `document.write`, `uefi.*`)
 *
 * Static ES modules are parsed as first-class module metadata: `import` and
 * `export` declarations become `program.imports` / `program.exports` records
 * on the owned `Module`, and the linker resolves them against source `File`s.
 * `import("string")` and `import.meta.*` are expressions resolved by the owned
 * linker, not by an external loader. Classes are named static objects: `class`
 * declares a static record with fields and methods, and `new` yields a static
 * reference to it (the compiler chooses the storage). Rejected with a
 * line-numbered diagnostic: inheritance, arrow and generator functions,
 * destructuring, object/array literals, template substitutions, regular
 * expressions, switch/try.
 */

import { File } from '../runtime/core.js';
import { Module } from '../runtime/module.js';
import { utf8Decode } from '../stdlib/bytes.js';
import { lexJs } from './jslex.js';
import { resolveJsTypes } from './jsinfer.js';

const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'return', 'super',
  'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'let', 'static', 'enum', 'await', 'implements', 'interface',
  'package', 'private', 'protected', 'public', 'async', 'of',
]);

const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '&&=', '||=', '??=', '**=',
]);

/** Binary operator precedence; larger binds tighter. */
const PRECEDENCE = new Map([
  ['||', 1], ['&&', 2], ['|', 3], ['^', 4], ['&', 5],
  ['==', 6], ['!=', 6], ['===', 6], ['!==', 6],
  ['<', 7], ['<=', 7], ['>', 7], ['>=', 7], ['instanceof', 7],
  ['<<', 8], ['>>', 8], ['>>>', 8],
  ['+', 9], ['-', 9],
  ['*', 10], ['/', 10], ['%', 10],
  ['**', 11],
]);

/** Build the set of runtime path prefixes (operations, attributes, interfaces). */
function bindingIndex(bindings) {
  const prefixes = new Set();
  const add = (path) => {
    const parts = String(path).split('.');
    for (let i = 1; i <= parts.length; i++) prefixes.add(parts.slice(0, i).join('.'));
  };
  for (const p of bindings.operations.keys()) add(p);
  for (const p of bindings.attributes.keys()) add(p);
  for (const iface of bindings.interfaces.values()) add(iface.path);
  return { prefixes, roots: bindings.roots };
}

/**
 * Normalise the parser input. A `Module` carries its own canonical id and its
 * bytes live in the owned `File`; a bare `File` is interpreted as source too.
 * Neither path reads an ambient filesystem or URL.
 * @param {any} src
 * @param {string|null} filePath
 * @returns {{text: string, path: string|null, module: Module|null}}
 */
function sourceInput(src, filePath) {
  if (src instanceof Module) {
    const text = utf8Decode(src.bytes).replace(/^\uFEFF/, '');
    src.ast = null;
    return { text, path: src.id, module: src };
  }
  if (src instanceof File) {
    const text = utf8Decode(src.bytes).replace(/^\uFEFF/, '');
    return { text, path: src.path || src.name || filePath, module: null };
  }
  return { text: String(src).replace(/^\uFEFF/, ''), path: filePath, module: null };
}

/**
 * Parse JavaScript into the shared AST.
 *
 * @param {string|File|Module} src
 * @param {string} [filePath]
 * @param {{bindings?: any, os?: string, module?: Module}} [opts]
 * @returns {any}
 */
export function parseJs(src, filePath = null, opts = {}) {
  const input = sourceInput(src, filePath);
  src = input.text;
  filePath = input.path;
  const moduleRecord = input.module || opts.module || null;
  const tokens = lexJs(src, filePath);
  const bindings = opts.bindings || {
    operations: new Map(), attributes: new Map(), roots: new Set(),
    interfaces: new Map(), declarations: [],
  };
  /** Owned typed arrays are static contiguous runs with a count word. */
  /** String primitives are byte slices; their methods are owned functions. */
  const STRING_METHODS = {
    charCodeAt: '__strCharCode', charAt: '__strCharAt',
    slice: '__strSlice', substring: '__strSlice', substr: '__strSubstr',
    indexOf: '__strIndexOf', lastIndexOf: '__strLastIndexOf',
    toLowerCase: '__strLowerCase', toUpperCase: '__strUpperCase',
    startsWith: '__strStartsWith', endsWith: '__strEndsWith',
    trim: '__strTrim',
  };

  const TYPED_ARRAY_ELEM = {
    Uint8Array: 'u8', Int8Array: 'i8', Uint8ClampedArray: 'u8',
    Uint16Array: 'u16', Int16Array: 'i16',
    Uint32Array: 'u32', Int32Array: 'i32',
    Float32Array: 'f32', Float64Array: 'f64',
    // An array of owned JS string descriptors. Each element is a (ptr, len)
    // pair, and the count word before the data makes `.length` a load.
    StringArray: 'string',
  };

  const index = bindingIndex(bindings);
  let pos = 0;
  /** Class bodies currently being parsed; `this` is only valid inside one. */
  let classDepth = 0;
  /** @type {any[]} */
  const classes = [];
  /** Arrow functions are hoisted as synthesized function declarations. */
  let arrowCount = 0;
  /** @type {any[]} */
  const synthesized = [];
  /** Owned backing modules requested by syntax sugar in this source file. */
  const runtimeNeeds = new Set();
  let regexClassEmitted = false;

  /** Request a named export from the owned JavaScript runtime backing module. */
  function needRuntime(name) {
    runtimeNeeds.add(name);
    return name;
  }

  /** True for an expression produced by a regex literal. */
  function isRegexExpr(node) {
    return !!(node && node.kind === 'new' && node.type === '__OwnedRegExp');
  }

  /** Emit the single static class that backs every regex literal in this file. */
  function emitRegexClass() {
    if (regexClassEmitted) return;
    regexClassEmitted = true;
    const mk = (name, body) => at({
      kind: 'function', name, owner: '__OwnedRegExp', params: body.params,
      retType: null, rawRetType: null, body: body.block, mods: [],
      isStatic: false, isConstructor: name === '__OwnedRegExp.constructor',
      hasStaticLocal: false, hasLambda: false,
    }, { line: 1 });
    const param = (name) => ({ name, type: 'string', rawType: 'string', line: 1 });
    const ret = (value) => ({ kind: 'return', value, line: 1 });
    const str = (name) => ({ kind: 'var', name, line: 1 });
    const call = (name, args) => ({ kind: 'call', callee: str(needRuntime(name)), args, line: 1 });
    const member = (name) => ({
      kind: 'member', object: { kind: 'var', name: 'this', line: 1 }, name, line: 1,
    });
    const block = (...body) => ({ kind: 'block', body, line: 1 });
    const ctor = mk('__OwnedRegExp.constructor', {
      params: [param('source'), param('flags')],
      block: block(
        at({ kind: 'assign', op: '=', target: member('source'), value: str('source') }, { line: 1 }),
        at({ kind: 'assign', op: '=', target: member('flags'), value: str('flags') }, { line: 1 }),
      ),
    });
    const test = mk('test', {
      params: [param('text')],
      block: block(ret(call('__regexTest', [member('source'), member('flags'), str('text')]))),
    });
    const exec = mk('exec', {
      params: [param('text')],
      block: block(ret(call('__regexExec', [member('source'), member('flags'), str('text')]))),
    });
    exec.retType = 'string';
    exec.rawRetType = 'string';
    classes.push(at({
      kind: 'ClassDecl', keyword: 'class', name: '__OwnedRegExp',
      qualifiedName: '__OwnedRegExp', bases: [],
      members: [
        at({ kind: 'field', name: 'source', type: 'string', rawType: 'string' }, { line: 1 }),
        at({ kind: 'field', name: 'flags', type: 'string', rawType: 'string' }, { line: 1 }),
        ctor, test, exec,
      ],
    }, { line: 1 }));
  }

  const peek = (n = 0) => tokens[Math.min(pos + n, tokens.length - 1)];
  const next = () => tokens[Math.min(pos++, tokens.length - 1)];
  const isOp = (value, n = 0) => peek(n).kind === 'op' && peek(n).value === value;
  const isKw = (value, n = 0) => peek(n).kind === 'ident' && peek(n).value === value;
  const isIdent = (n = 0) => peek(n).kind === 'ident';
  const isIdentLike = (n = 0) => {
    const t = peek(n);
    if (t.kind !== 'ident') return false;
    return !KEYWORDS.has(t.value) || t.value === 'this' ||
      t.value === 'null' || t.value === 'undefined' ||
      t.value === 'true' || t.value === 'false';
  };

  const fail = (msg, tok = peek()) => {
    const where = filePath ? ` in ${filePath}` : '';
    const err = new SyntaxError(`${msg}${where} at ${tok.line}:${tok.col}`);
    err.line = tok.line;
    err.col = tok.col;
    err.file = filePath;
    throw err;
  };
  const at = (node, tok) => {
    node.line = tok.line;
    if (filePath) node.file = filePath;
    return node;
  };
  const eatOp = (value) => (isOp(value) ? next() : null);
  const expectOp = (value) => {
    if (!isOp(value)) fail(`expected '${value}', got '${peek().value || peek().kind}'`);
    return next();
  };
  const eatKw = (value) => (isKw(value) ? next() : null);
  const expectKw = (value) => {
    if (!isKw(value)) fail(`expected '${value}', got '${peek().value || peek().kind}'`);
    return next();
  };
  const expectIdent = (what = 'identifier') => {
    if (!isIdentLike()) fail(`expected ${what}, got '${peek().value || peek().kind}'`);
    return next();
  };

  /** Automatic semicolon insertion. */
  function eatSemicolon() {
    if (eatOp(';')) return;
    if (isOp('}') || peek().kind === 'eof') return;
    if (peek().newlineBefore) return;
    fail(`expected ';', got '${peek().value || peek().kind}'`);
  }

  // ------------------------------------------------------------------ ESM

  /** @returns {string} */
  function parseSpecifier() {
    if (peek().kind !== 'str') {
      fail(`expected a module specifier string, got '${peek().value || peek().kind}'`);
    }
    return next().value;
  }

  /** @returns {{imported: string, local: string}[]} */
  function parseNamedBindings() {
    expectOp('{');
    /** @type {{imported: string, local: string}[]} */
    const out = [];
    while (!isOp('}')) {
      if (peek().kind === 'eof') fail('unterminated named binding list');
      if (isKw('type')) { next(); continue; }
      const imported = expectIdent('binding name').value;
      let local = imported;
      if (eatKw('as')) local = expectIdent('binding name').value;
      out.push({ imported, local });
      if (!eatOp(',')) break;
    }
    expectOp('}');
    return out;
  }

  function parseImportDecl() {
    const start = expectKw('import');
    /** @type {any} */
    const decl = at({ kind: 'import', specifier: '', entries: [] }, start);
    if (isOp('(', 1) || isOp('.', 1)) {
      fail('dynamic import and import.meta are expressions, not declarations', start);
    }

    if (peek().kind === 'str') {
      decl.specifier = parseSpecifier();
      decl.entries.push(at({ kind: 'side-effect' }, start));
      eatSemicolon();
      return decl;
    }

    if (isIdentLike()) {
      const local = expectIdent('default import').value;
      decl.entries.push(at({ kind: 'default', imported: 'default', local }, start));
      if (eatOp(',')) {
        if (isOp('*')) {
          const star = next();
          expectKw('as');
          const ns = expectIdent('namespace import').value;
          decl.entries.push(at({ kind: 'namespace', local: ns }, star));
        } else if (isOp('{')) {
          for (const binding of parseNamedBindings()) {
            decl.entries.push(at({ kind: 'named', ...binding }, start));
          }
        } else {
          fail('expected a named or namespace import after the default import');
        }
      }
    } else if (isOp('*')) {
      const star = next();
      expectKw('as');
      const ns = expectIdent('namespace import').value;
      decl.entries.push(at({ kind: 'namespace', local: ns }, star));
    } else if (isOp('{')) {
      for (const binding of parseNamedBindings()) {
        decl.entries.push(at({ kind: 'named', ...binding }, start));
      }
    } else {
      fail('unsupported import declaration');
    }

    expectKw('from');
    decl.specifier = parseSpecifier();
    eatSemicolon();
    return decl;
  }

  /** @returns {{statements: any[], exports: any[]}} */
  function parseExportDecl() {
    const start = expectKw('export');
    /** @type {any[]} */
    const statements = [];
    /** @type {any[]} */
    const records = [];

    if (eatKw('default')) {
      if (isKw('function')) {
        const fn = parseFunctionDecl({ anonymousName: '__default', isDefault: true });
        statements.push(fn);
        records.push(at({ exported: 'default', local: fn.name, default: true }, start));
      } else {
        // A default expression is a value, not a function. The linker promotes
        // exported top-level variables to globals, so this becomes a normal
        // exported binding with the canonical local name `__default`.
        const value = parseExpression();
        eatSemicolon();
        const decl = at({
          kind: 'vardecl',
          name: '__default',
          init: value,
          type: null,
          rawType: null,
          isDefault: true,
        }, start);
        statements.push(decl);
        records.push(at({ exported: 'default', local: decl.name, default: true }, start));
      }
      return { statements, exports: records };
    }

    if (isOp('*')) {
      const star = next();
      if (eatKw('as')) {
        const exported = expectIdent('namespace export').value;
        expectKw('from');
        records.push(at({ exported, source: parseSpecifier(), kind: 'namespace' }, star));
      } else {
        expectKw('from');
        records.push(at({ exported: '*', source: parseSpecifier(), all: true }, star));
      }
      eatSemicolon();
      return { statements, exports: records };
    }

    if (isOp('{')) {
      const bindings = parseNamedBindings();
      if (eatKw('from')) {
        const source = parseSpecifier();
        for (const b of bindings) {
          records.push(at({ exported: b.local, source, imported: b.imported }, start));
        }
      } else {
        for (const b of bindings) {
          records.push(at({ exported: b.local, local: b.imported }, start));
        }
        eatSemicolon();
      }
      return { statements, exports: records };
    }

    if (isKw('function')) {
      const fn = parseFunctionDecl();
      statements.push(fn);
      records.push(at({ exported: fn.name, local: fn.name }, start));
      return { statements, exports: records };
    }

    if (isKw('let') || isKw('const') || isKw('var')) {
      for (const decl of parseVarDecl(true)) {
        statements.push(decl);
        records.push(at({ exported: decl.name, local: decl.name }, start));
      }
      return { statements, exports: records };
    }

    if (isKw('class')) {
      const cls = parseClassDecl();
      classes.push(cls);
      records.push(at({ exported: cls.name, local: cls.name }, start));
      return { statements: [], exports: records };
    }
    fail('unsupported export declaration', start);
  }

  // ------------------------------------------------------------- statements

  /** @returns {any[]} */
  function parseStatement() {
    const tok = peek();
    if (isOp(';')) { next(); return [at({ kind: 'skipped' }, tok)]; }
    if (isOp('{')) return [parseBlock()];

    if (isKw('let') || isKw('const') || isKw('var')) {
      return parseVarDecl(true);
    }
    if (isKw('function')) {
      fail('nested function declarations are not supported; declare it at the top level', tok);
    }
    if (isKw('if')) return [parseIf()];
    if (isKw('while')) return [parseWhile()];
    if (isKw('do')) return [parseDoWhile()];
    if (isKw('for')) return [parseFor()];
    if (isKw('return')) return [parseReturn()];
    if (isKw('break')) {
      next();
      if (isIdentLike() && !peek().newlineBefore) {
        fail('labeled break is not supported', tok);
      }
      eatSemicolon();
      return [at({ kind: 'break' }, tok)];
    }
    if (isKw('continue')) {
      next();
      if (isIdentLike() && !peek().newlineBefore) {
        fail('labeled continue is not supported', tok);
      }
      eatSemicolon();
      return [at({ kind: 'continue' }, tok)];
    }
    if (isKw('switch')) fail('switch statements are not supported yet', tok);
    if (isKw('try')) fail('try/catch is not supported yet', tok);
    if (isKw('throw')) {
      next();
      const value = isOp(';') || peek().newlineBefore ? null : parseExpression();
      eatSemicolon();
      return [at({ kind: 'throw', value }, tok)];
    }
    if (isKw('class')) fail('classes are not supported yet', tok);
    if ((isKw('import') && !isOp('(', 1) && !isOp('.', 1)) || isKw('export')) {
      fail('import/export declarations are only valid at the top level', tok);
    }
    if (isKw('async')) fail('async functions are not supported', tok);
    if (isKw('debugger')) { next(); eatSemicolon(); return []; }

    const expr = parseExpression();
    if (isOp('{') && expr.kind === 'var') {
      fail('object literals are not supported', tok);
    }
    eatSemicolon();
    return [at({ kind: 'expr', expr }, tok)];
  }

  function parseBlock() {
    const start = expectOp('{');
    const body = [];
    while (!isOp('}')) {
      if (peek().kind === 'eof') fail('unterminated block', start);
      body.push(...parseStatement());
    }
    expectOp('}');
    return at({ kind: 'block', body }, start);
  }

  /**
   * Metalscript permits an optional type spelling on a JS binding. It is only
   * needed where a module-global backing has no constant literal to infer from;
   * the token stream is the same one the C/C++ declaration parser consumes.
   * @returns {string|null}
   */
  function parseVarType() {
    if (!eatOp(':')) return null;
    let text = '';
    while (!isOp('=') && !isOp(',') && !isOp(';') && peek().kind !== 'eof') {
      const tok = next();
      text += tok.value;
    }
    return text || null;
  }

  /** @returns {any[]} */
  function parseVarDecl(withSemi) {
    const start = next(); // let/const/var
    const out = [];
    for (;;) {
      if (isOp('{') || isOp('[')) {
        fail('destructuring declarations are not supported', start);
      }
      const name = expectIdent('binding name').value;
      const type = parseVarType();
      let init = null;
      if (eatOp('=')) init = parseAssignment();
      out.push(at({
        kind: 'vardecl', name, init,
        type, rawType: type,
      }, start));
      if (!eatOp(',')) break;
    }
    if (withSemi) eatSemicolon();
    return out;
  }

  function parseIf() {
    const start = expectKw('if');
    expectOp('(');
    const cond = parseExpression();
    expectOp(')');
    const then = parseStatementAsBlock();
    let els = null;
    if (eatKw('else')) {
      els = isKw('if') ? parseIf() : parseStatementAsBlock();
    }
    return at({ kind: 'if', cond, then, else: els, init: null }, start);
  }

  /** A single statement, or a synthetic block for the branches of if/loops. */
  function parseStatementAsBlock() {
    if (isOp('{')) return parseBlock();
    const tok = peek();
    return at({ kind: 'block', body: parseStatement() }, tok);
  }

  function parseWhile() {
    const start = expectKw('while');
    expectOp('(');
    const cond = parseExpression();
    expectOp(')');
    const body = parseStatementAsBlock();
    return at({ kind: 'while', cond, init: null, body }, start);
  }

  function parseDoWhile() {
    const start = expectKw('do');
    const body = parseStatementAsBlock();
    expectKw('while');
    expectOp('(');
    const cond = parseExpression();
    expectOp(')');
    eatSemicolon();
    return at({ kind: 'dowhile', cond, body }, start);
  }

  function parseFor() {
    const start = expectKw('for');
    if (isKw('await')) fail('for-await is not supported', start);
    expectOp('(');

    // `for (let x of ...)` / `for (x in ...)` are not plain C loops.
    if (isKw('let') || isKw('const') || isKw('var')) {
      const save = pos;
      next();
      if (isIdentLike() && (isKw('of', 1) || isKw('in', 1))) {
        fail('for-of/for-in loops are not supported yet; use an index loop', peek());
      }
      pos = save;
    } else if (isIdentLike() && (isKw('of', 1) || isKw('in', 1))) {
      fail('for-of/for-in loops are not supported yet; use an index loop', peek());
    }

    let init = null;
    if (!isOp(';')) {
      const initTok = peek();
      if (isKw('let') || isKw('const') || isKw('var')) {
        const decls = parseVarDecl(false);
        if (decls.length > 1) fail('multiple declarations in a for-init are not supported', start);
        init = decls[0];
      } else {
        init = at({ kind: 'expr', expr: parseExpression() }, initTok);
      }
    }
    expectOp(';');
    let cond = null;
    if (!isOp(';')) cond = parseExpression();
    expectOp(';');
    let step = null;
    if (!isOp(')')) {
      const stepTok = peek();
      step = at({ kind: 'expr', expr: parseExpression() }, stepTok);
    }
    expectOp(')');
    const body = parseStatementAsBlock();
    return at({ kind: 'for', init, cond, step, body }, start);
  }

  function parseReturn() {
    const start = expectKw('return');
    let value = null;
    if (!isOp(';') && !isOp('}') && !peek().newlineBefore &&
        peek().kind !== 'eof') {
      value = parseExpression();
    }
    eatSemicolon();
    return at({ kind: 'return', value }, start);
  }

  /** Parse a top-level `function name(params) { ... }` declaration. */
  function parseFunctionDecl(options = {}) {
    const startTok = expectKw('function');
    if (isOp('*')) fail('generator functions are not supported', startTok);
    let name;
    if (isIdentLike()) name = next().value;
    else if (options.anonymousName) name = options.anonymousName;
    else fail('expected a function name', peek());
    expectOp('(');
    const params = [];
    if (!isOp(')')) {
      while (!isOp(')')) {
        const rest = !!eatOp('...');
        if (isOp('{') || isOp('[')) {
          fail('destructuring parameters are not supported', peek());
        }
        const p = expectIdent('parameter name');
        params.push({
          name: p.value, type: null, rawType: null, line: p.line, rest,
        });
        if (eatOp('=')) params[params.length - 1].default = parseAssignment();
        if (rest && !isOp(')')) fail('a rest parameter must be last', peek());
        if (!eatOp(',')) break;
      }
    }
    expectOp(')');
    const body = parseBlock();
    return at({
      kind: 'function',
      name,
      params,
      retType: null,
      rawRetType: null,
      body,
      mods: [],
      isStatic: false,
      isConstructor: false,
      hasStaticLocal: false,
      hasLambda: false,
      isDefault: !!options.isDefault,
    }, startTok);
  }

  /**
   * Parse a method body inside a class. MIR adds the implicit `this` parameter
   * for owned functions, so JS methods only declare their explicit parameters.
   * @param {string} name @param {string} owner @param {boolean} isStatic
   * @param {any} startTok
   */
  function parseMethodTail(name, owner, isStatic, startTok) {
    expectOp('(');
    const params = [];
    if (!isOp(')')) {
      while (!isOp(')')) {
        if (isOp('...')) fail('rest parameters are not supported', peek());
        if (isOp('{') || isOp('[')) fail('destructuring parameters are not supported', peek());
        const p = expectIdent('parameter name');
        params.push({ name: p.value, type: null, rawType: null, line: p.line });
        if (eatOp('=')) params[params.length - 1].default = parseAssignment();
        if (!eatOp(',')) break;
      }
    }
    expectOp(')');
    const body = parseBlock();
    const isConstructor = name === 'constructor';
    return at({
      kind: 'function',
      name: isConstructor ? `${owner}.constructor` : name,
      owner,
      params,
      retType: null,
      rawRetType: null,
      body,
      mods: [],
      isStatic,
      isConstructor,
      hasStaticLocal: false,
      hasLambda: false,
    }, startTok);
  }

  /**
   * Parse `class Name [extends Base] { field; method(...) {...} }`.
   * A class is a named static object: its identity is its name, and that name
   * is its address in the static image. There is no dynamic allocation here.
   */
  function parseClassDecl() {
    const startTok = expectKw('class');
    const name = expectIdent('class name').value;
    if (isKw('extends')) fail('class inheritance is not supported yet', peek());
    expectOp('{');
    const members = [];
    classDepth++;
    try {
      while (!isOp('}')) {
        if (peek().kind === 'eof') fail('unterminated class body', startTok);
        if (eatOp(';')) continue;
        const memberStart = peek();
        let isStatic = false;
        if (isKw('static')) { next(); isStatic = true; }
        if (isKw('get') || isKw('set')) fail('accessors are not supported yet', peek());
        const memberName = expectIdent('class member name').value;
        if (isOp('(')) {
          members.push(parseMethodTail(memberName, name, isStatic, memberStart));
          continue;
        }
        if (isOp('=')) fail('class field initializers are not supported yet', peek());
        eatSemicolon();
        members.push(at({ kind: 'field', name: memberName, type: null, rawType: null }, memberStart));
      }
    } finally {
      classDepth--;
    }
    expectOp('}');
    eatSemicolon();
    return at({
      kind: 'ClassDecl', keyword: 'class', name, qualifiedName: name,
      bases: [], members,
    }, startTok);
  }

  /**
   * Build a hoisted function from `params => body` and return a reference to it.
   * A class is a named static object; an arrow is just another named function
   * whose name is its identity and address in the static image.
   */
  function parseArrow(startTok, params) {
    expectOp('=>');
    let body;
    if (isOp('{')) {
      body = parseBlock();
    } else {
      const expr = parseAssignment();
      body = at({ kind: 'block', body: [at({ kind: 'return', value: expr }, startTok)] }, startTok);
    }
    const name = `__arrow_${++arrowCount}`;
    synthesized.push(at({
      kind: 'function', name, params, retType: null, rawRetType: null, body,
      mods: [], isStatic: false, isConstructor: false,
      hasStaticLocal: false, hasLambda: false,
    }, startTok));
    return at({ kind: 'var', name }, startTok);
  }

  // ------------------------------------------------------------ expressions

  function parseExpression() {
    const tok = peek();
    const expr = parseAssignment();
    if (isOp(',')) {
      fail('the comma operator is not supported', tok);
    }
    return expr;
  }

  function parseAssignment() {
    const left = parseConditional();
    const tok = peek();
    if (tok.kind === 'op' && ASSIGN_OPS.has(tok.value)) {
      next();
      if (tok.value === '**=') fail("'**=' is not supported", tok);
      if (tok.value === '??=') fail("'??=' is not supported", tok);
      const value = parseAssignment();
      return at({
        kind: 'assign',
        op: tok.value === '===' ? '=' : tok.value,
        target: left,
        value,
      }, tok);
    }
    return left;
  }

  function parseConditional() {
    const cond = parseBinary(0);
    if (isOp('?')) {
      const tok = next();
      const then = parseAssignment();
      expectOp(':');
      const els = parseAssignment();
      return at({ kind: 'cond', cond, then, else: els }, tok);
    }
    return cond;
  }

  function parseBinary(minPrec) {
    let left = parseUnary();
    for (;;) {
      const tok = peek();
      // `instanceof` is an identifier token in the shared lexer but a binary
      // operator in JavaScript; every other operator here is an `op` token.
      if (tok.kind !== 'op' && tok.value !== 'instanceof') break;
      if (tok.value === 'in') {
        fail(`the '${tok.value}' operator is not supported`, tok);
      }
      const prec = PRECEDENCE.get(tok.value);
      if (prec === undefined || prec < minPrec) break;
      next();
      // `**` is right-associative.
      const right = parseBinary(tok.value === '**' ? prec : prec + 1);
      if (tok.value === '**') fail("the '**' operator is not supported", tok);
      const op = tok.value === '===' ? '==' : tok.value === '!==' ? '!='
        : tok.value;
      if (tok.value === '??') fail("the '??' operator is not supported", tok);
      left = at({
        kind: 'binary', op, left, right,
        floatDiv: tok.value === '/' || undefined,
      }, tok);
    }
    return left;
  }

  function parseUnary() {
    const tok = peek();
    if (tok.kind === 'op' && (tok.value === '!' || tok.value === '-' ||
        tok.value === '+' || tok.value === '~')) {
      next();
      return at({
        kind: 'unary', op: tok.value, operand: parseUnary(), prefix: true,
      }, tok);
    }
    if (isKw('typeof') || isKw('instanceof') || isKw('delete')) {
      fail(`'${tok.value}' is not supported`, tok);
    }
    if (isKw('void')) {
      next();
      const operand = parseUnary();
      return at({
        kind: 'seq',
        exprs: [operand, at({ kind: 'num', value: 0 }, tok)],
      }, tok);
    }
    if (isKw('new')) {
      next();
      const typeTok = expectIdent('class name after new');
      const args = isOp('(') ? parseArgs() : [];
      const elem = TYPED_ARRAY_ELEM[typeTok.value];
      let created;
      if (elem) {
        const first = args[0];
        if (!first) fail('typed array needs a length or initializer', tok);
        created = at({
          kind: 'newarray', type: elem, jsArray: true,
          ...(first.kind === 'arrayinit' ? { init: first } : { size: first }),
        }, tok);
      } else {
        created = at({ kind: 'new', type: typeTok.value, args, isNew: true }, tok);
      }
      // `new T(...).method()` is a postfix chain on the created object, not a
      // statement terminator. Feed it back through the same member/call loop.
      return parsePostfix(created);
    }
    if (isKw('await') || isKw('yield')) {
      fail(`'${tok.value}' is not supported`, tok);
    }
    if (isOp('++') || isOp('--')) {
      const op = next();
      return at({ kind: 'preinc', op: op.value, operand: parseUnary() }, op);
    }
    return parsePostfix();
  }

  /** True when `path` is a runtime root but not a complete binding. */
  function isRuntimePath(path) {
    if (!path) return false;
    return index.roots.has(path.split('.')[0]);
  }

  /** @param {any} [baseNode] An already-parsed primary, e.g. a `new` expression. */
  function parsePostfix(baseNode) {
    let node = baseNode || parsePrimary();
    if (isOp('=>')) fail('arrow functions are not supported', peek());
    let path = node.kind === 'var' && index.roots.has(node.name)
      ? node.name : null;

    for (;;) {
      if (isOp('.')) {
        const dot = next();
        const nameTok = peek();
        if (nameTok.kind !== 'ident') {
          fail('expected a property name after \'.\'', nameTok);
        }
        next();
        const name = nameTok.value;
        const nextPath = path ? `${path}.${name}` : null;

        if (isOp('(')) {
          const args = parseArgs();
          const stringHelper = STRING_METHODS[name];
          if (stringHelper) {
            node = at({
              kind: 'call',
              callee: at({ kind: 'var', name: needRuntime(stringHelper) }, dot),
              args: [node, ...args],
            }, dot);
            path = null;
            continue;
          }
          const regexMethods = {
            replace: '__regexReplace', match: '__regexMatch',
            search: '__regexSearch', split: '__regexSplit',
          };
          const regexMethod = regexMethods[name];
          if (regexMethod && args.length && isRegexExpr(args[0])) {
            const regex = args[0];
            const patternArgs = [regex.args[0], regex.args[1]];
            // Replace/split consume the subject first; match/search consume the
            // compiled pattern first. Keep each backing signature explicit.
            const textFirst = name === 'replace' || name === 'split';
            const callArgs = textFirst
              ? [node, ...patternArgs, ...args.slice(1)]
              : [...patternArgs, node, ...args.slice(1)];
            node = at({
              kind: 'call',
              callee: at({ kind: 'var', name: needRuntime(regexMethod) }, dot),
              args: callArgs,
            }, dot);
            path = null;
            continue;
          }
          if (nextPath && bindings.operations.has(nextPath)) {
            node = at({
              kind: 'builtinCall', binding: bindings.operations.get(nextPath),
              path: nextPath, args,
            }, dot);
          } else if (nextPath && isRuntimePath(nextPath)) {
            fail(`'${nextPath}' is not a bound WebIDL operation`, dot);
          } else {
            node = at({
              kind: 'call',
              callee: at({ kind: 'member', object: node, name }, dot),
              args,
            }, dot);
          }
          path = null;
          continue;
        }

        if (nextPath && bindings.attributes.has(nextPath)) {
          node = at({
            kind: 'attributeRef', binding: bindings.attributes.get(nextPath),
            path: nextPath,
          }, dot);
        } else if (nextPath && isRuntimePath(nextPath) &&
                   !index.prefixes.has(nextPath)) {
          fail(`'${nextPath}' is not a WebIDL binding`, dot);
        } else {
          node = at({ kind: 'member', object: node, name }, dot);
        }
        path = nextPath;
        continue;
      }

      if (isOp('[')) {
        const tok = next();
        const idx = parseExpression();
        expectOp(']');
        node = at({ kind: 'index', object: node, index: idx }, tok);
        path = null;
        continue;
      }

      if (isOp('(')) {
        const tok = peek();
        const args = parseArgs();
        if (path && index.roots.has(path) && bindings.operations.has(path)) {
          node = at({
            kind: 'builtinCall', binding: bindings.operations.get(path),
            path, args,
          }, tok);
        } else if (path && isRuntimePath(path)) {
          fail(`'${path}' is not callable through WebIDL`, tok);
        } else if (node.kind === 'var' && node.name === '__stringFromCode' && args.length === 1) {
          node = at({ kind: 'builtin', name: '__stringFromCode', args }, tok);
        } else if (node.kind === 'var' && node.name === '__stringLength' && args.length === 1) {
          node = at({ kind: 'builtin', name: '__stringLength', args }, tok);
        } else if (node.kind === 'var' && node.name === 'String' && args.length === 1) {
          node = at({
            kind: 'call', callee: at({ kind: 'var', name: needRuntime('__jsToString') }, tok),
            args,
          }, tok);
        } else {
          node = at({ kind: 'call', callee: node, args }, tok);
        }
        path = null;
        continue;
      }

      if (isOp('++') || isOp('--')) {
        const tok = next();
        node = at({ kind: 'postinc', op: tok.value, operand: node }, tok);
        path = null;
        continue;
      }
      break;
    }

    if (path && index.roots.has(path) && node.kind === 'var') {
      fail(`runtime object '${path}' must be used through a WebIDL operation or attribute`, peek());
    }
    return node;
  }

  function parseArgs() {
    expectOp('(');
    const args = [];
    if (!isOp(')')) {
      while (!isOp(')')) {
        args.push(parseAssignment());
        if (!eatOp(',')) break;
      }
    }
    expectOp(')');
    return args;
  }

  function parseNumber(tok) {
    const raw = (tok.raw || tok.value).replace(/n$/, '').replace(/_/g, '');
    const big = tok.bigint ? BigInt(raw) : null;
    let value;
    if (tok.float) value = Number(raw);
    else if ((tok.radix || 10) === 10) value = Number(raw);
    else value = parseInt(raw, tok.radix);
    if (big === null && !Number.isFinite(value)) {
      fail(`invalid numeric literal '${tok.raw || tok.value}'`, tok);
    }
    const node = at({ kind: 'num', value, float: !!tok.float }, tok);
    if (big !== null) node.big = big;
    return node;
  }

  /**
   * Parse a `${...}` body by reusing the whole parser on a small return
   * statement. Templates are sugar for concatenation, not a separate runtime
   * type, so the result is an ordinary expression tree.
   */
  function parseTemplateExpression(part) {
    const probe = parseJs(`return (${part.expr});`, filePath, opts);
    const fn = probe.functions.find((f) => f.syntheticMain) || probe.functions[0];
    const ret = fn && fn.body.body.find((stmt) => stmt.kind === 'return');
    if (!ret || !ret.value) {
      fail(`invalid template substitution '${part.expr}'`,
        { line: part.line, col: part.col, file: filePath });
    }
    return ret.value;
  }

  /** @param {any} tok */
  function parseTemplate(tok) {
    /** @type {any[]} */
    const parts = tok.value;
    let expr = null;
    for (const part of parts) {
      const piece = ('text' in part)
        ? at({ kind: 'str', value: part.text }, tok)
        : parseTemplateExpression(part);
      expr = expr ? at({ kind: 'binary', op: '+', left: expr, right: piece }, tok) : piece;
    }
    return expr || at({ kind: 'str', value: '' }, tok);
  }

  function parsePrimary() {
    const tok = peek();
    if (tok.kind === 'num') { next(); return parseNumber(tok); }
    if (tok.kind === 'str') { next(); return at({ kind: 'str', value: tok.value }, tok); }
    if (tok.kind === 'template') { next(); return parseTemplate(tok); }
    if (tok.kind === 'regex') {
      next();
      emitRegexClass();
      return at({
        kind: 'new', type: '__OwnedRegExp', isNew: true,
        args: [
          at({ kind: 'str', value: tok.value.pattern }, tok),
          at({ kind: 'str', value: tok.value.flags }, tok),
        ],
      }, tok);
    }

    if (isOp('(')) {
      const save = pos;
      next();
      // Try `(a, b) => ...` before treating this as a parenthesised expression.
      const params = [];
      let arrowOk = true;
      while (!isOp(')')) {
        if (!isIdentLike()) { arrowOk = false; break; }
        const p = next();
        const param = { name: p.value, type: null, rawType: null, line: p.line };
        if (eatOp('=')) param.default = parseAssignment();
        params.push(param);
        if (!eatOp(',')) break;
      }
      if (arrowOk && isOp(')') && isOp('=>', 1)) {
        next(); // consume ')'
        return parseArrow(tok, params);
      }
      pos = save;
      next();
      if (isOp(')')) fail('empty parenthesised expressions are not supported', tok);
      const expr = parseExpression();
      expectOp(')');
      return expr;
    }
    if (isOp('[')) {
      next();
      const elems = [];
      while (!isOp(']')) {
        if (peek().kind === 'eof') fail('unterminated array literal', tok);
        elems.push(parseAssignment());
        if (!eatOp(',')) break;
      }
      expectOp(']');
      return at({ kind: 'arrayinit', elems }, tok);
    }
    if (isOp('{')) {
      next();
      const fields = [];
      while (!isOp('}')) {
        if (peek().kind === 'eof') fail('unterminated object literal', tok);
        let name;
        if (peek().kind === 'str' || (peek().kind === 'num')) name = String(next().value);
        else name = expectIdent('object property name').value;
        let value;
        if (eatOp(':')) value = parseAssignment();
        else value = at({ kind: 'var', name }, tok); // shorthand
        fields.push({ name, value });
        if (!eatOp(',')) break;
      }
      expectOp('}');
      // An object literal is a named static object: synthesise its layout so
      // the MIR sees an ordinary struct with one slot per property.
      const type = `__object_${++arrowCount}`;
      classes.push(at({
        kind: 'ClassDecl', keyword: 'class', name: type, qualifiedName: type,
        bases: [],
        members: fields.map((f) => at({
          kind: 'field', name: f.name, type: null, rawType: null,
        }, tok)),
      }, tok));
      return at({ kind: 'structinit', type, fields }, tok);
    }
    if (isOp('`')) fail('template literals are not supported here', tok);
    if (isOp('/')) fail('regular-expression literals are not supported', tok);
    if (isOp('...')) fail('spread syntax is not supported', tok);

    if (isKw('function')) {
      fail('function expressions are not supported; declare a top-level function', tok);
    }
    if (isKw('class') || isKw('super')) {
      fail('classes are not supported yet', tok);
    }
    if (isKw('this')) {
      if (!classDepth) fail("'this' is not supported outside a class method", tok);
      next();
      return at({ kind: 'var', name: 'this' }, tok);
    }
    if (isKw('null') || isKw('undefined')) {
      next();
      return at({ kind: 'num', value: 0, nullish: true }, tok);
    }
    if (isKw('true') || isKw('false')) {
      const t = next();
      return at({ kind: 'num', value: t.value === 'true' ? 1 : 0, bool: true }, t);
    }
    if (isKw('async') || isKw('await') || isKw('yield')) {
      fail(`'${tok.value}' is not supported`, tok);
    }
    if (isKw('import')) {
      next();
      if (isOp('(')) {
        next();
        const specifier = parseExpression();
        expectOp(')');
        return at({ kind: 'dynamicimport', specifier }, tok);
      }
      if (eatOp('.')) {
        if (!eatKw('meta')) fail("expected 'meta' after 'import.'", peek());
        if (!eatOp('.')) fail("expected '.' after 'import.meta'", peek());
        const property = expectIdent('import.meta property');
        return at({ kind: 'importmeta', property: property.value }, tok);
      }
      fail('import declarations are only valid at the top level', tok);
    }
    if (tok.kind === 'ident') {
      if (isOp('=>', 1)) {
        next();
        return parseArrow(tok, [{ name: tok.value, type: null, rawType: null, line: tok.line }]);
      }
      next();
      return at({ kind: 'var', name: tok.value }, tok);
    }
    if (isOp('=>')) fail('arrow functions are not supported', tok);
    fail(`unsupported expression starting with '${tok.value || tok.kind}'`, tok);
  }

  // -------------------------------------------------------------- top level

  const start = peek();
  const functions = [];
  const top = [];
  /** @type {any[]} */
  const imports = [];
  /** @type {any[]} */
  const exports = [];

  while (peek().kind !== 'eof') {
    if (isOp(';')) { next(); continue; }
    if (isKw('function')) {
      functions.push(parseFunctionDecl());
      continue;
    }
    if (isKw('import') && !isOp('(', 1) && !isOp('.', 1)) {
      const decl = parseImportDecl();
      for (const entry of decl.entries) {
        imports.push(at({ ...entry, specifier: decl.specifier }, decl));
      }
      continue;
    }
    if (isKw('export')) {
      const result = parseExportDecl();
      exports.push(...result.exports);
      for (const stmt of result.statements || []) {
        if (stmt.kind === 'function') functions.push(stmt);
        else top.push(stmt);
      }
      continue;
    }
    if (isKw('class')) {
      classes.push(parseClassDecl());
      continue;
    }
    top.push(...parseStatement());
  }

  functions.push(...synthesized);
  for (const name of runtimeNeeds) {
    imports.push(at({
      kind: 'named', imported: name, local: name, specifier: 'msr:jsruntime',
    }, start));
  }

  const library = !!moduleRecord && !moduleRecord.entry;
  if (top.length) {
    if (!library && functions.some((f) => f.name === 'main')) {
      fail("top-level statements and a function named 'main' cannot both define the entry point", start);
    }
    top.push(at({
      kind: 'return',
      value: at({ kind: 'num', value: 0 }, start),
    }, start));
    const initName = library && moduleRecord.init
      ? moduleRecord.init : library ? '__module_init' : 'main';
    functions.push(at({
      kind: 'function',
      name: initName,
      params: [],
      retType: library ? 'void' : 'long',
      rawRetType: library ? 'void' : 'long',
      body: at({ kind: 'block', body: top }, start),
      mods: [],
      isStatic: false,
      isConstructor: false,
      hasStaticLocal: false,
      hasLambda: false,
      syntheticMain: !library,
      moduleInit: library,
    }, start));
  } else if (!library && !functions.length) {
    functions.push(at({
      kind: 'function', name: 'main', params: [], retType: 'long',
      rawRetType: 'long',
      body: at({ kind: 'block', body: [at({
        kind: 'return', value: at({ kind: 'num', value: 0 }, start),
      }, start)] }, start),
      mods: [], isStatic: false, isConstructor: false,
      hasStaticLocal: false, hasLambda: false, syntheticMain: true,
    }, start));
  }

  const program = {
    kind: 'Program',
    lang: 'metalscript',
    functions,
    classes,
    fields: [],
    files: [],
    bindings: bindings.declarations || [],
    imports,
    exports,
    module: moduleRecord ? {
      id: moduleRecord.id,
      entry: moduleRecord.entry,
      symbol: moduleRecord.symbol,
      init: functions.find((f) => f.moduleInit)?.name || null,
    } : null,
  };

  if (moduleRecord) {
    moduleRecord.ast = program;
    moduleRecord.imports = imports;
    moduleRecord.exports = exports;
    if (program.module.init) moduleRecord.init = program.module.init;
  }

  resolveJsTypes(program, bindings, { file: filePath });
  return program;
}
