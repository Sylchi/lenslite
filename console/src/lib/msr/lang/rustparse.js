/**
 * Rust front end for the shared AST.
 *
 * The parser deliberately targets the same node shapes as `cppparse.js` and
 * `parse.js` rather than inventing a Rust-specific IR. Anything it accepts can
 * therefore be lowered by `lib/mir/lower.js` (and, where the node shapes are
 * general enough, by the AST back ends too).
 *
 * Supported surface (first slice):
 *   - `fn` items, `pub`/`unsafe`/`const`/`async` qualifiers, attributes
 *   - `struct` definitions, `impl` blocks with associated functions and
 *     `self`/`&self` methods
 *   - `const`/`static` items and `let` bindings (simple identifiers)
 *   - `if`/`else if`/`else`, `while`, `loop`, `for x in a..b`
 *   - `break`, `continue`, `return`, expression statements
 *   - literals, paths, calls, indexing, field access, `as` casts, unary and
 *     binary operators, compound assignment
 *   - `println!`/`print!`/`panic!` macro expansion to the shared print calls
 *
 * Rejected with a line-numbered error: generics in value position, traits,
 * enums, `match`, closures, `?`, tuple/pattern destructuring, and struct
 * literals. Those need MIR features that do not exist yet.
 */

import { lexRust } from './rustlex.js';

/** Rust primitive types mapped onto the C-like spellings the MIR understands. */
const PRIMITIVES = new Map(Object.entries({
  i8: 'signed char',
  i16: 'short',
  i32: 'int',
  i64: 'long',
  i128: 'long',
  isize: 'long',
  u8: 'unsigned char',
  u16: 'unsigned short',
  u32: 'unsigned int',
  u64: 'unsigned long',
  u128: 'unsigned long',
  usize: 'unsigned long',
  f32: 'float',
  f64: 'double',
  bool: 'bool',
  char: 'int',
  str: 'char*',
  String: 'char*',
  c_char: 'char',
  c_int: 'int',
  c_uint: 'unsigned int',
  c_long: 'long',
  c_ulong: 'unsigned long',
}));

const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=',
]);

/** Binary precedence, lowest first. */
const PRECEDENCE = new Map(Object.entries({
  '||': 1,
  '&&': 2,
  '|': 3,
  '^': 4,
  '&': 5,
  '==': 6, '!=': 6,
  '<': 7, '>': 7, '<=': 7, '>=': 7,
  '<<': 8, '>>': 8,
  '+': 9, '-': 9,
  '*': 10, '/': 10, '%': 10,
}));

const KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
]);

/** @param {string} s */
function isUpperStart(s) {
  return !!s && s[0] >= 'A' && s[0] <= 'Z';
}

/** @param {any} node @param {any} tok */
function at(node, tok) {
  if (tok && tok.line != null) node.line = tok.line;
  return node;
}

/**
 * @param {string} src
 * @param {string} [filePath]
 * @returns {{kind: 'Program', lang: 'rust', functions: any[], classes: any[], fields: any[], files: any[]}}
 */
export function parseRust(src, filePath = null) {
  const tokens = lexRust(src, filePath);
  let pos = 0;

  const peek = (n = 0) => tokens[Math.min(pos + n, tokens.length - 1)];
  const next = () => tokens[pos++];
  const isOp = (value, n = 0) => peek(n).kind === 'op' && peek(n).value === value;
  const isKw = (value, n = 0) => peek(n).kind === 'ident' && peek(n).value === value;
  const isIdent = (n = 0) => peek(n).kind === 'ident';

  const fail = (msg, tok = peek()) => {
    const where = filePath ? ` in ${filePath}` : '';
    const err = new SyntaxError(`${msg}${where} at ${tok.line}:${tok.col}`);
    err.line = tok.line;
    err.col = tok.col;
    err.file = filePath;
    throw err;
  };

  const eatOp = (value) => {
    if (!isOp(value)) return null;
    return next();
  };
  const expectOp = (value) => {
    if (!isOp(value)) fail(`expected '${value}', got '${peek().value || peek().kind}'`);
    return next();
  };
  const eatKw = (value) => {
    if (!isKw(value)) return null;
    return next();
  };
  const expectKw = (value) => {
    if (!isKw(value)) fail(`expected '${value}', got '${peek().value || peek().kind}'`);
    return next();
  };
  const expectIdent = (what = 'identifier') => {
    if (!isIdent()) fail(`expected ${what}, got '${peek().value || peek().kind}'`);
    return next();
  };

  // ------------------------------------------------------------------ items

  /** Skip a bracketed/braced/parenthesised token tree. */
  function skipBalanced(open, close) {
    expectOp(open);
    let depth = 1;
    while (depth > 0) {
      const t = next();
      if (t.kind === 'eof') fail(`unterminated '${open}'`, t);
      if (t.kind === 'op' && t.value === open) depth++;
      else if (t.kind === 'op' && t.value === close) depth--;
    }
  }

  /** Skip `#[...]` / `#![...]` attributes. */
  function skipAttributes() {
    while (isOp('#')) {
      next();
      if (isOp('!')) next();
      if (!isOp('[')) fail('expected attribute body');
      skipBalanced('[', ']');
    }
  }

  /** Parse `pub`, `pub(crate)`, etc. Returns true when present. */
  function parseVisibility() {
    if (!isKw('pub')) return false;
    next();
    if (isOp('(')) skipBalanced('(', ')');
    return true;
  }

  /** Skip a `where` clause up to the body or semicolon. */
  function skipWhere() {
    if (!isKw('where')) return;
    next();
    while (!isOp('{') && !isOp(';') && peek().kind !== 'eof') next();
  }

  /** Skip generic parameter/argument lists `<...>` (kept for syntax only). */
  function skipGenerics() {
    if (!isOp('<')) return;
    let depth = 0;
    do {
      const t = next();
      if (t.kind === 'eof') fail('unterminated generic list', t);
      if (t.kind === 'op' && t.value === '<') depth++;
      else if (t.kind === 'op' && t.value === '>') depth--;
      else if (t.kind === 'op' && t.value === '>>') depth -= 2;
    } while (depth > 0);
  }

  /** Skip a `use`/`mod`/`type` item body. */
  function skipItemTail() {
    while (peek().kind !== 'eof') {
      if (isOp(';')) { next(); return; }
      if (isOp('{')) { skipBalanced('{', '}'); return; }
      if (isOp('(')) { skipBalanced('(', ')'); continue; }
      if (isOp('[')) { skipBalanced('[', ']'); continue; }
      if (isOp('}')) return;
      next();
    }
  }

  /** @param {string[]} path */
  function parseTypePath() {
    const parts = [];
    if (eatOp('::')) { /* leading global path */ }
    parts.push(expectIdent('type name').value);
    while (isOp('::')) {
      next();
      parts.push(expectIdent('type name').value);
    }
    return parts.join('::');
  }

  /**
   * Parse a type and return the C-like spelling used by the shared AST.
   * @returns {string}
   */
  function parseType() {
    const tok = peek();
    if (isOp('&')) {
      next();
      if (peek().kind === 'lifetime') next();
      eatKw('mut');
      const inner = parseType();
      if (inner === 'str') return 'char*';
      return `${inner}*`;
    }
    if (isOp('*')) {
      next();
      eatKw('const') || eatKw('mut');
      return `${parseType()}*`;
    }
    if (isOp('(')) {
      next();
      if (isOp(')')) { next(); return 'void'; }
      // Tuple types are not representable as a single MIR value yet.
      const first = parseType();
      if (!isOp(',')) {
        expectOp(')');
        return first;
      }
      fail('tuple types are not supported', tok);
    }
    if (isOp('[')) {
      next();
      const elem = parseType();
      if (eatOp(';')) {
        const count = parseExpr();
        expectOp(']');
        return `${elem}[${count.value}]`;
      }
      expectOp(']');
      return `${elem}*`;
    }
    if (isOp('!')) { next(); return 'void'; }
    if (isKw('impl') || isKw('dyn')) fail('trait objects are not supported', peek());
    if (isKw('fn')) {
      // Function pointer type: `fn(A, B) -> R`.
      next();
      skipBalanced('(', ')');
      if (eatOp('->')) parseType();
      return 'void*';
    }
    if (isKw('_')) fail("the inferred type '_' is not supported here", peek());
    const path = parseTypePath();
    if (isOp('<')) {
      // Generic instantiations are not monomorphised yet.
      fail(`generic type '${path}<...>' is not supported`, tok);
    }
    if (path === '()') return 'void';
    if (path === 'str') return 'char*';
    return PRIMITIVES.get(path) || path;
  }

  /** Parse `[mut] name: Type`. */
  function parseParam() {
    const tok = peek();
    if (isKw('self')) {
      next();
      return at({ name: 'self', type: 'Self', rawType: 'Self' }, tok);
    }
    if (isOp('&')) {
      next();
      if (peek().kind === 'lifetime') next();
      const mut = !!eatKw('mut');
      if (isKw('self')) {
        next();
        return at({ name: 'self', type: 'Self*', rawType: 'Self*', byRef: true }, tok);
      }
      const name = expectIdent('parameter name').value;
      expectOp(':');
      const inner = parseType();
      if (mut) eatKw('mut');
      return at({ name, type: `${inner}*`, rawType: `${inner}*`, byRef: true }, tok);
    }
    if (isKw('mut')) next();
    const name = expectIdent('parameter name').value;
    expectOp(':');
    const type = parseType();
    return at({ name, type, rawType: type }, tok);
  }

  /**
   * Parse a `fn` item.
   * @param {{owner?: string, genericOwner?: string}} [ctx]
   */
  function parseFunction(ctx = {}) {
    const start = expectKw('fn');
    const name = expectIdent('function name').value;
    skipGenerics();
    expectOp('(');
    const params = [];
    if (!isOp(')')) {
      do {
        if (isOp(')')) break;
        params.push(parseParam());
      } while (eatOp(','));
    }
    expectOp(')');
    let retType = 'void';
    if (eatOp('->')) retType = parseType();
    skipWhere();
    if (isOp(';')) {
      next();
      fail(`function '${name}' has no body`, start);
    }
    const body = parseBlock();
    const owner = ctx.owner;
    if (owner) {
      // `Self` in a method signature means the owner type.
      for (const p of params) {
        if (p.type === 'Self*') { p.type = `${owner}*`; p.rawType = `${owner}*`; }
        else if (p.type === 'Self') { p.type = owner; p.rawType = owner; }
      }
      if (retType === 'Self') retType = owner;
      else if (retType === 'Self*') retType = `${owner}*`;
      // The shared AST models the receiver as an implicit `this`; Rust spells
      // it `self`. Drop the explicit parameter and rewrite body references so
      // the normal method-call lowering applies.
      const selfAt = params.findIndex((p) => p.name === 'self');
      const hadSelf = selfAt >= 0;
      if (hadSelf) {
        params.splice(selfAt, 1);
      }
      rewriteSelf(body, owner);
      // Rust methods without a receiver are associated functions, which the
      // shared AST models as static.
      if (!hadSelf) ctx.isStatic = true;
    }
    return at({
      kind: 'function',
      name,
      params,
      retType,
      body,
      mods: ctx.isStatic ? ['static'] : [],
      isStatic: owner ? !!ctx.isStatic : false,
      owner: owner || undefined,
      isConstructor: false,
      hasStaticLocal: false,
      hasLambda: false,
    }, start);
  }

  /** Parse a braced struct definition into a class node. */
  function parseStruct() {
    const start = expectKw('struct');
    const name = expectIdent('struct name').value;
    skipGenerics();
    skipWhere();
    if (!isOp('{')) {
      if (isOp('(')) {
        fail(`tuple struct '${name}' is not supported`, start);
      }
      // Unit struct: no storage, but a usable name.
      expectOp(';');
      return at({
        kind: 'ClassDecl', name, keyword: 'struct', bases: [],
        members: [], specializationArgs: null, namespace: null, qualifiedName: name,
      }, start);
    }
    expectOp('{');
    const members = [];
    while (!isOp('}')) {
      skipAttributes();
      if (isOp('}')) break;
      parseVisibility();
      const fieldTok = peek();
      const fieldName = expectIdent('field name').value;
      expectOp(':');
      const type = parseType();
      members.push(at({
        kind: 'field', name: fieldName, type, rawType: type,
        init: null, isStatic: false,
      }, fieldTok));
      if (!eatOp(',')) break;
    }
    expectOp('}');
    return at({
      kind: 'ClassDecl', name, keyword: 'struct', bases: [],
      members, specializationArgs: null, namespace: null, qualifiedName: name,
    }, start);
  }

  /** Parse an `impl Type { ... }` block and attach methods to the class. */
  function parseImpl(classes) {
    const start = expectKw('impl');
    skipGenerics();
    const typeName = parseType();
    if (isKw('for')) {
      fail('trait impls are not supported yet', start);
    }
    skipWhere();
    const cls = classes.find((c) => c.name === typeName);
    if (!cls) fail(`impl for unknown type '${typeName}'`, start);
    expectOp('{');
    while (!isOp('}')) {
      skipAttributes();
      if (isOp('}')) break;
      parseVisibility();
      // Optional qualifiers such as `unsafe fn`.
      while (isKw('unsafe') || isKw('const') || isKw('async') || isKw('extern')) {
        next();
        if (peek().kind === 'str') next();
      }
      if (!isKw('fn')) {
        // Associated consts/types are skipped for now.
        skipItemTail();
        continue;
      }
      const fn = parseFunction({ owner: typeName });
      cls.members.push(fn);
    }
    expectOp('}');
  }

  /** Parse `const NAME: Type = expr;` / `static [mut] NAME: Type = expr;`. */
  function parseConstItem(isStatic) {
    const start = next(); // const/static
    eatKw('mut');
    const name = expectIdent('name').value;
    expectOp(':');
    const type = parseType();
    expectOp('=');
    const init = parseExpr();
    expectOp(';');
    return at({
      kind: 'vardecl', name, type, rawType: isStatic ? `static ${type}` : type,
      init, isStatic, isGlobal: true,
    }, start);
  }

  /** Parse one top-level item, appending to `out`. */
  function parseItem(out) {
    skipAttributes();
    const tok = peek();
    parseVisibility();
    while ((isKw('unsafe') || isKw('async') || isKw('extern') ||
            (isKw('const') && isKw('fn', 1)))) {
      const kw = peek().value;
      next();
      if (kw === 'extern' && peek().kind === 'str') next();
    }
    if (isOp('{')) {
      // `extern { ... }` declaration block.
      skipItemTail();
      return true;
    }
    if (isKw('fn')) {
      out.functions.push(parseFunction());
      return true;
    }
    if (isKw('struct')) {
      out.classes.push(parseStruct());
      return true;
    }
    if (isKw('impl')) {
      parseImpl(out.classes);
      return true;
    }
    if (isKw('const') || isKw('static')) {
      const isStatic = isKw('static');
      out.fields.push(parseConstItem(isStatic));
      return true;
    }
    if (isKw('use') || isKw('mod') || isKw('type') || isKw('extern') ||
        isKw('trait') || isKw('macro_rules')) {
      skipItemTail();
      return true;
    }
    if (isKw('enum')) fail('enums are not supported yet', tok);
    if (isKw('union')) fail('unions are not supported yet', tok);
    if (isOp(';')) { next(); return true; }
    fail(`unsupported item '${peek().value || peek().kind}'`);
  }

  // ------------------------------------------------------------- statements

  /** @returns {any} */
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
   * Parse one statement. Returns an array because macro expansion can produce
   * several statements.
   * @returns {any[]}
   */
  function parseStatement() {
    skipAttributes();
    const tok = peek();
    if (isOp(';')) { next(); return []; }

    if (isKw('let')) {
      next();
      eatKw('mut');
      if (isOp('(') || isOp('{')) fail('destructuring patterns are not supported', tok);
      const name = expectIdent('binding name').value;
      let type = null;
      if (eatOp(':')) type = parseType();
      let init = null;
      if (eatOp('=')) {
        init = parseExpr();
        if (isOp('{')) {
          fail('struct literals are not supported yet; assign fields one by one', tok);
        }
      }
      // `let ... else { ... }` is rejected by the grammar above if present.
      if (isKw('else')) fail('let-else is not supported', tok);
      expectOp(';');
      return [at({
        kind: 'vardecl', name, type: type || undefined,
        rawType: type || undefined, init,
      }, tok)];
    }

    if (isKw('if')) return [parseIfStatement()];
    if (isKw('while')) {
      next();
      const cond = parseExpr();
      const body = parseBlock();
      return [at({ kind: 'while', cond, init: null, body }, tok)];
    }
    if (isKw('loop')) {
      next();
      const body = parseBlock();
      return [at({
        kind: 'while', cond: at({ kind: 'num', value: 1 }, tok),
        init: null, body,
      }, tok)];
    }
    if (isKw('for')) {
      next();
      if (isKw('mut')) next();
      const name = expectIdent('loop variable').value;
      expectKw('in');
      const start = parseExpr();
      let end = null;
      let inclusive = false;
      let down = false;
      if (isOp('..') || isOp('..=')) {
        inclusive = peek().value === '..=';
        next();
        end = parseExpr();
      } else if (isOp('rev')) {
        fail('iterator adapters are not supported', tok);
      } else {
        fail('only `for x in a..b` ranges are supported', tok);
      }
      const body = parseBlock();
      return [at({
        kind: 'forRange', name, start, end, inclusive, down, body,
      }, tok)];
    }
    if (isKw('return')) {
      next();
      let value = null;
      if (!isOp(';') && !isOp('}')) value = parseExpr();
      eatOp(';');
      return [at({ kind: 'return', value }, tok)];
    }
    if (isKw('break')) {
      next();
      if (peek().kind === 'lifetime') fail('labeled break is not supported', tok);
      if (!isOp(';') && !isOp('}')) fail('`break value` is not supported', tok);
      eatOp(';');
      return [at({ kind: 'break' }, tok)];
    }
    if (isKw('continue')) {
      next();
      if (peek().kind === 'lifetime') fail('labeled continue is not supported', tok);
      eatOp(';');
      return [at({ kind: 'continue' }, tok)];
    }
    if (isKw('match')) {
      const m = parseMatch(tok);
      eatOp(';');
      return [m];
    }
    if (isKw('unsafe')) {
      next();
      if (isOp('{')) return [parseBlock()];
      fail('unsupported unsafe item', tok);
    }
    // Nested item declarations.
    if (isKw('fn') || isKw('struct') || isKw('impl') || isKw('const') ||
        isKw('static') || isKw('use')) {
      fail('nested items are not supported', tok);
    }
    if (peek().kind === 'lifetime' && isOp(':', 1)) {
      fail('labeled blocks are not supported', tok);
    }

    // Macro statement or ordinary expression statement.
    if (isIdent() && isOp('!', 1)) {
      const name = next().value;
      next(); // '!'
      const args = parseMacroArgs();
      const expanded = expandMacro(name, args, tok);
      if (expanded) {
        eatOp(';');
        return expanded;
      }
    }

    const expr = parseExpr();
    if (isOp('{')) fail('struct literals are not supported yet; assign fields one by one', tok);
    if (eatOp(';')) return [at({ kind: 'expr', expr }, tok)];
    // A trailing expression is the block's value. The caller (parseFunction)
    // has already parsed the return type, so expose it as a return statement
    // only when it is not the unit value.
    if (isOp('}')) {
      return [at({ kind: 'expr', expr, tail: true }, tok)];
    }
    expectOp(';');
    return [at({ kind: 'expr', expr }, tok)];
  }

  /**
   * Parse `match expr { pat => body, ... }`.
   *
   * Patterns are limited to integer, char and bool literals, `|` alternatives,
   * and `_`. Each arm keeps its statements in `body` and an optional tail
   * `value`, so the MIR lowerer can use the same node for statement and
   * expression positions.
   * @param {any} tok
   */
  function parseMatch(tok) {
    expectKw('match');
    const disc = parseExpr();
    expectOp('{');
    const arms = [];
    while (!isOp('}')) {
      skipAttributes();
      const { tests, wildcard } = parsePatternList();
      if (isKw('if')) fail('match guards are not supported yet', peek());
      expectOp('=>');
      let body;
      let value = null;
      const blockBody = isOp('{');
      if (blockBody) {
        body = parseBlock();
        const last = body.body[body.body.length - 1];
        if (last && last.kind === 'expr' && last.tail) {
          value = last.expr;
          body.body.pop();
        }
      } else if (isKw('break') || isKw('continue') || isKw('return')) {
        // Rust allows control-flow keywords as match arms (`3 => continue,`).
        const kw = next();
        let value = null;
        if (kw.value === 'return' && !isOp(',') && !isOp(';') && !isOp('}')) {
          value = parseExpr();
        }
        if (kw.value !== 'return' && peek().kind === 'lifetime') {
          fail(`labeled ${kw.value} is not supported`, kw);
        }
        eatOp(';');
        body = at({
          kind: 'block',
          body: [at({ kind: kw.value, value }, kw)],
        }, tok);
      } else if (isIdent() && isOp('!', 1)) {
        // Macro invocation as an arm body (`1 => println!("low")`).
        body = at({ kind: 'block', body: parseStatement() }, tok);
      } else {
        value = parseExpr();
        body = at({ kind: 'block', body: [] }, tok);
      }
      arms.push(at({ tests, wildcard, body, value }, tok));
      if (!eatOp(',') && !blockBody) {
        if (!isOp('}')) fail("expected ',' or '}' after match arm", peek());
      }
    }
    expectOp('}');
    return at({ kind: 'match', disc, arms }, tok);
  }

  /** Parse `pattern | pattern | ...` or `_`. */
  function parsePatternList() {
    if (isKw('_')) {
      next();
      return { tests: [], wildcard: true };
    }
    const tests = [];
    for (;;) {
      tests.push(parseMatchPattern());
      if (!eatOp('|')) break;
    }
    return { tests, wildcard: false };
  }

  /** Parse one literal pattern. */
  function parseMatchPattern() {
    const tok = peek();
    let negate = false;
    if (isOp('-')) { next(); negate = true; }
    if (peek().kind === 'num' || peek().kind === 'char') {
      const t = next();
      if (t.kind === 'char') {
        const cp = (t.value || '\0').codePointAt(0) || 0;
        return at({ kind: 'num', value: negate ? -cp : cp, char: true }, t);
      }
      const n = parseNumber(t.value, t);
      if (negate) n.value = -n.value;
      return n;
    }
    if (isKw('true') || isKw('false')) {
      const t = next();
      return at({ kind: 'num', value: t.value === 'true' ? 1 : 0, bool: true }, t);
    }
    if (negate) fail('expected a numeric pattern after `-`', tok);
    if (isIdent()) fail(`match pattern '${peek().value}' is not supported yet`, peek());
    fail('unsupported match pattern', tok);
  }

  function parseIfStatement() {
    const start = expectKw('if');
    // `if let` is not supported.
    if (isKw('let')) fail('if-let is not supported', start);
    const cond = parseExpr();
    const then = parseBlock();
    let els = null;
    if (eatKw('else')) {
      if (isKw('if')) els = parseIfStatement();
      else if (isOp('{')) els = parseBlock();
      else fail('expected `if` or a block after `else`', peek());
    }
    return at({ kind: 'if', cond, init: null, then, else: els }, start);
  }

  // ------------------------------------------------------------ expressions

  /** Parse comma-separated macro arguments without a leading `(`. */
  function parseMacroArgs() {
    const open = expectOp('(');
    const args = [];
    if (!isOp(')')) {
      while (!isOp(')')) {
        args.push(parseExpr());
        if (!eatOp(',')) break;
      }
    }
    if (!isOp(')')) fail('expected `)` to close macro invocation', open);
    next();
    return args;
  }

  /**
   * Expand a supported macro into statement nodes.
   * @param {string} name @param {any[]} args @param {any} tok
   * @returns {any[]|null}
   */
  function expandMacro(name, args, tok) {
    if (name === 'println' || name === 'print') {
      const nl = name === 'println';
      if (!args.length) {
        return nl ? [at({
          kind: 'expr',
          expr: at({ kind: 'call', callee: at({ kind: 'var', name: 'println' }, tok), args: [] }, tok),
        }, tok)] : [];
      }
      const first = args[0];
      if (!first || first.kind !== 'str') {
        fail(`${name}! needs a string literal format`, tok);
      }
      const pieces = splitFormat(first.value || '', args.slice(1), tok);
      const out = [];
      for (const piece of pieces) {
        if (piece.kind === 'text') {
          if (!piece.value) continue;
          out.push(at({
            kind: 'expr',
            expr: at({
              kind: 'call',
              callee: at({ kind: 'var', name: 'print' }, tok),
              args: [at({ kind: 'str', value: piece.value }, tok)],
            }, tok),
          }, tok));
        } else {
          out.push(at({
            kind: 'expr',
            expr: at({
              kind: 'call',
              callee: at({ kind: 'var', name: 'print' }, tok),
              args: [piece.expr],
            }, tok),
          }, tok));
        }
      }
      if (nl) {
        out.push(at({
          kind: 'expr',
          expr: at({ kind: 'call', callee: at({ kind: 'var', name: 'println' }, tok), args: [] }, tok),
        }, tok));
      }
      return out;
    }
    if (name === 'panic' || name === 'unreachable' || name === 'todo') {
      const out = [];
      if (args.length && args[0].kind === 'str') {
        out.push(at({
          kind: 'expr',
          expr: at({
            kind: 'call',
            callee: at({ kind: 'var', name: 'print' }, tok),
            args: [args[0]],
          }, tok),
        }, tok));
      }
      out.push(at({
        kind: 'expr',
        expr: at({ kind: 'call', callee: at({ kind: 'var', name: 'abort' }, tok), args: [] }, tok),
      }, tok));
      return out;
    }
    fail(`unsupported macro '${name}!'`, tok);
  }

  /**
   * Split a Rust format string into text and expression pieces. Every
   * `{...}` placeholder consumes the next argument; `{{`/`}}` are escapes.
   * @param {string} fmt @param {any[]} args @param {any} tok
   */
  function splitFormat(fmt, args, tok) {
    const out = [];
    let text = '';
    let argi = 0;
    for (let i = 0; i < fmt.length; i++) {
      const ch = fmt[i];
      if (ch === '{' && fmt[i + 1] === '{') { text += '{'; i++; continue; }
      if (ch === '}' && fmt[i + 1] === '}') { text += '}'; i++; continue; }
      if (ch === '{') {
        const close = fmt.indexOf('}', i + 1);
        if (close < 0) fail('unterminated format placeholder', tok);
        if (text) { out.push({ kind: 'text', value: text }); text = ''; }
        const spec = fmt.slice(i + 1, close);
        let index = argi;
        // `{0}` / `{1:?}` positional references are accepted.
        const m = spec.match(/^(\d+)(?::.*)?$/);
        if (m) index = Number(m[1]);
        if (index >= args.length) {
          fail('format string has more placeholders than arguments', tok);
        }
        out.push({ kind: 'arg', expr: args[index] });
        if (!m) argi++;
        i = close;
        continue;
      }
      if (ch === '}') fail('unmatched `}` in format string', tok);
      text += ch;
    }
    if (text) out.push({ kind: 'text', value: text });
    return out;
  }

  /** @param {string} value */
  function parseNumber(value, tok) {
    const t = tok;
    const radix = t.radix || 10;
    let n;
    if (t.float) n = Number(value);
    else if (radix === 10) n = Number(value);
    else n = parseInt(value, radix);
    if (!Number.isFinite(n)) fail(`invalid numeric literal '${t.raw || value}'`, tok);
    return at({ kind: 'num', value: n, float: !!t.float }, tok);
  }

  /**
   * Parse `Point { x: 1, y }` into a struct-init node. Field shorthand and
   * arbitrary field order are supported; `..base` is rejected until the MIR
   * has a struct-copy initializer.
   * @param {any} nameNode @param {any} tok
   */
  function parseStructLiteral(nameNode, tok) {
    const type = nameNode.name;
    expectOp('{');
    const fields = [];
    while (!isOp('}')) {
      if (isOp('..')) fail('struct update syntax is not supported yet', peek());
      const nameTok = expectIdent('field name');
      let value;
      if (eatOp(':')) {
        value = parseExpr();
      } else {
        value = at({ kind: 'var', name: nameTok.value }, nameTok);
      }
      fields.push({ name: nameTok.value, value });
      if (!eatOp(',')) {
        if (!isOp('}')) fail("expected ',' or '}' in struct literal", peek());
      }
    }
    expectOp('}');
    return at({ kind: 'structinit', type, fields }, tok);
  }

  /** Parse a path expression (`a`, `a::b`, `Self::new`). */
  function parsePathExpr() {
    const tok = expectIdent('identifier');
    if (tok.value === 'true') return at({ kind: 'num', value: 1, bool: true }, tok);
    if (tok.value === 'false') return at({ kind: 'num', value: 0, bool: true }, tok);
    let node = at({ kind: 'var', name: tok.value }, tok);
    while (isOp('::')) {
      next();
      // Turbofish `::<T>` is not supported.
      if (isOp('<')) fail('generic function calls are not supported', tok);
      const name = expectIdent('path segment').value;
      node = at({ kind: 'member', object: node, name, separator: '::' }, tok);
    }
    return node;
  }

  /** @returns {any} */
  function parsePrimary() {
    const tok = peek();
    if (tok.kind === 'num') {
      next();
      return parseNumber(tok.value, tok);
    }
    if (tok.kind === 'str') {
      next();
      return at({ kind: 'str', value: tok.value }, tok);
    }
    if (tok.kind === 'char') {
      next();
      const cp = (tok.value || '\0').codePointAt(0) || 0;
      return at({ kind: 'num', value: cp, char: true }, tok);
    }
    if (isOp('(')) {
      next();
      // Unit value `()`.
      if (isOp(')')) { next(); return at({ kind: 'num', value: 0, unit: true }, tok); }
      const e = parseExpr();
      // Tuples are not supported.
      if (isOp(',')) fail('tuples are not supported', tok);
      expectOp(')');
      return e;
    }
    if (isOp('[')) {
      next();
      const items = [];
      if (!isOp(']')) {
        do {
          if (isOp(']')) break;
          items.push(parseExpr());
        } while (eatOp(','));
      }
      expectOp(']');
      return at({ kind: 'arrayinit', items, exprs: items }, tok);
    }
    if (isKw('if')) {
      // `if` as an expression (only simple then/else values for now).
      next();
      const cond = parseExpr();
      const thenTok = expectOp('{');
      const then = parseExpr();
      expectOp('}');
      expectKw('else');
      let els;
      if (isKw('if')) els = parsePrimary();
      else {
        expectOp('{');
        els = parseExpr();
        expectOp('}');
      }
      return at({ kind: 'cond', cond, then, else: els }, thenTok);
    }
    if (isKw('match')) return parseMatch(tok);
    if (isKw('loop') || isKw('while') || isKw('for')) {
      fail('loop expressions are only supported as statements', tok);
    }
    if (isKw('move')) {
      next();
      if (isOp('|') || isOp('||')) fail('closures are not supported', tok);
      fail('unsupported expression', tok);
    }
    if (isOp('|') || isOp('||')) fail('closures are not supported', tok);
    if (isIdent()) {
      // `Self` in expression position is the owner type name; callers that
      // need it rewrite the node. `self` is an ordinary value here.
      if (isKw('return') || isKw('break') || isKw('continue')) {
        fail('unexpected statement keyword in expression', tok);
      }
      return parsePathExpr();
    }
    fail(`unsupported expression starting with '${tok.value || tok.kind}'`, tok);
  }

  /** @returns {any} */
  function parsePostfix() {
    let node = parsePrimary();
    for (;;) {
      if (isOp('{') && node.kind === 'var' && isUpperStart(node.name)) {
        node = parseStructLiteral(node, node);
        continue;
      }
      if (isOp('(')) {
        next();
        const args = [];
        if (!isOp(')')) {
          do {
            if (isOp(')')) break;
            args.push(parseExpr());
          } while (eatOp(','));
        }
        expectOp(')');
        node = at({ kind: 'call', callee: node, args, isNew: false }, node);
        continue;
      }
      if (isOp('[')) {
        next();
        const index = parseExpr();
        expectOp(']');
        node = at({ kind: 'index', object: node, index }, node);
        continue;
      }
      if (isOp('.')) {
        next();
        // Tuple field access (`.0`) and method names are both identifiers or
        // numeric tokens; only named fields are supported.
        const tok = peek();
        if (tok.kind === 'num') fail('tuple field access is not supported', tok);
        const name = expectIdent('field or method name').value;
        if (isOp('(')) {
          next();
          const args = [];
          if (!isOp(')')) {
            do {
              if (isOp(')')) break;
              args.push(parseExpr());
            } while (eatOp(','));
          }
          expectOp(')');
          node = at({ kind: 'call', callee: at({ kind: 'member', object: node, name }, tok), args }, tok);
        } else {
          node = at({ kind: 'member', object: node, name }, tok);
        }
        continue;
      }
      if (isOp('?')) fail("the '?' operator is not supported", peek());
      break;
    }
    return node;
  }

  /** @returns {any} */
  function parseUnary() {
    const tok = peek();
    if (isOp('-') || isOp('!') || isOp('*')) {
      next();
      return at({ kind: 'unary', op: tok.value, operand: parseUnary(), prefix: true }, tok);
    }
    if (isOp('&')) {
      next();
      eatKw('mut');
      return at({ kind: 'unary', op: '&', operand: parseUnary(), prefix: true }, tok);
    }
    let node = parsePostfix();
    // `expr as Type` binds tighter than the binary operators.
    while (isKw('as')) {
      const atTok = next();
      const type = parseType();
      node = at({ kind: 'cast', type, operand: node }, atTok);
    }
    return node;
  }

  /**
   * Pratt expression parser.
   * @param {number} [minPrec]
   * @returns {any}
   */
  function parseExpr(minPrec = 0) {
    let left = parseUnary();
    for (;;) {
      const tok = peek();
      if (tok.kind !== 'op') break;
      if (ASSIGN_OPS.has(tok.value)) {
        if (minPrec > 0) break;
        next();
        const value = parseExpr(0);
        left = at({ kind: 'assign', op: tok.value, target: left, value }, tok);
        continue;
      }
      const prec = PRECEDENCE.get(tok.value);
      if (prec === undefined || prec < minPrec) break;
      next();
      const right = parseExpr(prec + 1);
      left = at({ kind: 'binary', op: tok.value, left, right }, tok);
    }
    return left;
  }

  // ------------------------------------------------------------------- main

  const out = {
    kind: 'Program',
    lang: 'rust',
    functions: [],
    classes: [],
    fields: [],
    files: [],
  };

  while (peek().kind !== 'eof') {
    parseItem(out);
  }

  // A block's tail expression is the function's implicit return.
  for (const fn of out.functions) markTailReturn(fn.body, fn.retType);
  for (const cls of out.classes) {
    for (const m of cls.members || []) {
      if (m.kind === 'function') markTailReturn(m.body, m.retType);
    }
  }

  return out;
}

/**
 * Rewrite `self` value references in a Rust method body to the shared AST's
 * implicit `this` receiver.
 * @param {any} node
 */
function rewriteSelf(node, owner) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) rewriteSelf(item, owner);
    return;
  }
  if (node.kind === 'var' && node.name === 'self') node.name = 'this';
  else if (node.kind === 'var' && node.name === 'Self' && owner) node.name = owner;
  if (node.kind === 'cast' && typeof node.type === 'string') {
    node.type = node.type.replace(/\bSelf\b/g, owner);
  }
  if (node.kind === 'structinit' && node.type === 'Self' && owner) {
    node.type = owner;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'name' || !value || typeof value !== 'object') continue;
    rewriteSelf(value, owner);
  }
}

/**
 * Convert a block's tail expression into a `return` when the function returns
 * a value. Rust's implicit tail is the only place a statement list produces a
 * value, so this is a syntax-directed rewrite rather than type inference.
 * @param {any} node @param {string} retType
 */
function markTailReturn(node, retType) {
  if (!node || typeof node !== 'object') return;
  if (node.kind === 'block') {
    const body = node.body || [];
    const last = body[body.length - 1];
    if (last && last.kind === 'expr' && last.tail) {
      if (retType && retType !== 'void') {
        body[body.length - 1] = {
          kind: 'return', value: last.expr, line: last.line,
        };
      }
      delete last.tail;
    } else if (last && last.kind === 'match' &&
               retType && retType !== 'void' &&
               (last.arms || []).some((a) => a.value)) {
      // A match in tail position is the block's value.
      body[body.length - 1] = {
        kind: 'return', value: last, line: last.line,
      };
    }
    for (const s of body) markTailReturn(s, retType);
    return;
  }
  if (node.kind === 'if') {
    markTailReturn(node.then, retType);
    markTailReturn(node.else, retType);
    return;
  }
  if (node.kind === 'while' || node.kind === 'forRange') {
    markTailReturn(node.body, retType);
  }
}
