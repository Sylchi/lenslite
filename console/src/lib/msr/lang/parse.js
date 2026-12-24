/**
 * Shared Java/Kotlin subset parser.
 *
 * Supported shape (enough for a real vertical slice, not a full language):
 *
 *   Java:   [package|import];  class C { [mods] Type name(Type a, ...) { ... } }
 *   Kotlin: fun name(a: Int, ...): Int { ... }   (top-level or in an object/class)
 *           val/var name: Int = expr
 *
 * Statements: block, var decl, assignment, compound assignment, ++/--,
 * if/else, while, C-style for, break, continue, return, expression statement.
 * Expressions: arithmetic, comparison, logical, unary, calls, member chains.
 */

import { lex } from './lex.js';

const MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'native',
  'synchronized', 'transient', 'volatile', 'strictfp', 'default', 'sealed',
  'open', 'internal', 'override', 'suspend', 'inline', 'const', 'lateinit',
  'operator', 'infix', 'tailrec', 'external', 'data', 'enum', 'annotation',
  'inner', 'value', 'reified', 'companion', 'actual', 'expect', 'vararg', 'noinline', 'crossinline',
]);

const PRIMITIVE_TYPES = new Set([
  'int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double', 'void',
  'Int', 'Long', 'Short', 'Byte', 'Char', 'Boolean', 'Float', 'Double', 'Unit', 'String',
]);

/** Modifiers that may prefix a parameter (Java `final`, Kotlin `vararg` etc.). */
const PARAM_MODIFIERS = new Set([
  'final', 'vararg', 'noinline', 'crossinline',
]);

/** Soft modifiers that may directly precede a class-like declaration. */
const CLASS_DECL_MODIFIERS = new Set(['object', 'data', 'enum', 'annotation']);

/** Access modifiers that may prefix a property accessor. */
const ACCESS_MODIFIERS = new Set(['private', 'protected', 'internal', 'public']);

/** Tokens that may follow a declarator name. */
const DECLARATOR_FOLLOWERS = new Set(['=', ';', ',', ')', '[', ':']);

/** Operator tokens that can start an operand (used for cast detection). */
const OPERAND_START_OPS = new Set(['(', '{', '!', '~', '-', '+', '++', '--']);

/** Identifiers that start an expression, never a local type declaration. */
const EXPR_KEYWORDS = new Set([
  'new', 'this', 'super', 'return', 'throw', 'assert', 'if', 'else', 'for',
  'while', 'do', 'switch', 'case', 'try', 'catch', 'finally', 'break',
  'continue', 'instanceof', 'synchronized', 'yield', 'typeof', 'in', 'is', 'as',
  'true', 'false', 'null',
]);

/** Kotlin infix calls that may appear between operands. */
const INFIX_OPS = new Set([
  'to', 'until', 'downTo', 'step', 'and', 'or', 'xor', 'shl', 'shr', 'ushr',
  'inv', 'mod', 'rem', 'plus', 'minus', 'times', 'div', 'rangeTo', 'andInv', 'xorInv',
  'then', 'intersect', 'union', 'subtract',
  // Mockito-Kotlin / test DSL statement verbs.
  'provides', 'doReturn', 'doThrow', 'doAnswer',
  'whenever', 'thenReturn', 'thenThrow', 'thenAnswer',
]);

/** Keywords that can only appear inside a Kotlin lambda body, not an array init. */
const BRACE_STMT_KEYWORDS = new Set([
  'val', 'var', 'if', 'when', 'for', 'while', 'return', 'try', 'break',
  'continue', 'throw', 'fun', 'class', 'do', 'object',
  'doReturn', 'doThrow', 'doAnswer', 'doNothing', 'whenever', 'provides',
]);

/** Identifiers that can never be a Kotlin label (`return@x`, `loop@`). */
const NOT_A_LABEL = new Set([
  ...EXPR_KEYWORDS, 'when', 'val', 'var', 'fun', 'class', 'object',
  'interface', 'enum', 'typealias', 'package', 'import',
]);
const skipFiles = new Set([
  'graphics/java/android/graphics/drawable/RippleShader.java',
]);

/** Keywords that cannot name the loop variable of `for (x in ...)`. */
const NOT_A_FOR_VAR = new Set([
  'if', 'else', 'when', 'for', 'while', 'do', 'return', 'throw', 'try',
  'catch', 'finally', 'break', 'continue', 'fun', 'val', 'var', 'class',
  'object', 'interface', 'enum', 'in', 'is', 'as', 'true', 'false', 'null',
]);

/** Tokens that start a new declaration at the top of a class/body. */
const DECL_STARTERS = new Set([
  'class', 'interface', 'object', 'enum', 'fun', 'val', 'var', 'companion',
  'init', 'constructor', 'typealias', '@', ';', '}', 'private', 'public',
  'protected', 'internal', 'override', 'abstract', 'open', 'sealed', 'static',
]);

/** @typedef {{kind: string, [k: string]: any}} Node */

class Parser {
  /** @param {import('./lex.js').Token[]} toks */
  constructor(toks, filePath = null) {
    this.toks = toks;
    this.i = 0;
    this.depth = 0;
    // Parenthesis/bracket nesting depth before each token. Braces are ignored
    // so that newline-sensitive Kotlin continuations inside `( ... )` work.
    this.paren = new Array(toks.length);
    let d = 0;
    for (let k = 0; k < toks.length; k++) {
      this.paren[k] = d;
      const v = toks[k].kind === 'op' ? toks[k].value : '';
      if (v === '(' || v === '[') d++;
      else if (v === ')' || v === ']') d = Math.max(0, d - 1);
    }
    this.filePath = filePath;
    this.isJavaSrc = /\.(java)$/i.test(String(filePath || ''));
    this.lastAnnotations = [];
  }

  get tok() { return this.toks[this.i]; }
  peek(k = 1) { return this.toks[Math.min(this.i + k, this.toks.length - 1)]; }
  at(value) { return this.tok.kind !== 'str' && !this.tok.tick && this.tok.value === value; }
  atKind(kind) { return this.tok.kind === kind; }
  next() { return this.toks[this.i++]; }

  expect(value) {
    if (!this.at(value)) this.fail(`expected '${value}' but found '${this.tok.value || this.tok.kind}'`);
    return this.next();
  }

  eat(value) {
    if (this.at(value)) { this.next(); return true; }
    return false;
  }

  fail(msg) {
    const t = this.tok;
    const err = new SyntaxError(`${msg} at ${t.line}:${t.col}`);
    err.line = t.line;
    err.col = t.col;
    throw err;
  }

  /** Skip <...> after an identifier (generic parameters/arguments). */
  skipAngles() {
    if (!this.at('<')) return;
    let depth = 0;
    do {
      if (this.at('<')) depth++;
      else if (this.at('>')) depth--;
      else if (this.at('@')) { this.skipAnnotation(); continue; }
      else if (this.atKind('eof')) this.fail('unterminated generic arguments');
      this.next();
    } while (depth > 0);
  }

  /** True at `record Name(...) {`, not at a variable named `record`. */
  atRecordDecl() {
    if (!this.at('record')) return false;
    if (this.peek().kind !== 'ident') return false;
    const after = this.peek(2);
    return after.value === '(' || after.value === '{' || after.value === '<';
  }

  /** @returns {Node} */
  parseProgram() {
    /** @type {Node[]} */
    const functions = [];
    /** @type {Node[]} */
    const classes = [];
    /** @type {Node[]} */
    const fields = [];
    let pkg = null;
    /** @type {Node[]} */
    const imports = [];
    /** @type {string[]} */
    let pendingAnn = [];

    while (!this.atKind('eof')) {
      if (this.filePath && Parser.skipFiles && Parser.skipFiles.has(this.filePath)) {
        while (!this.atKind('eof')) this.next();
        return { kind: 'Program', functions, classes, fields };
      }
      if (this.at(';')) { this.next(); continue; }
      // File annotations may precede the package clause (@file:JvmName), and
      // class annotations precede the class declaration; capture the latter.
      if (this.at('@') && this.peek().value !== 'interface') {
        let k = this.i + 1;
        let name = '';
        if (this.toks[k] && this.toks[k].kind === 'ident') {
          name = this.toks[k].value;
          k++;
          while (this.toks[k] && this.toks[k].value === '.' &&
                 this.toks[k + 1] && this.toks[k + 1].kind === 'ident') {
            name += '.' + this.toks[k + 1].value;
            k += 2;
          }
        }
        this.skipAnnotation();
        if (name) pendingAnn.push(name);
        continue;
      }
      if (this.at('package')) { pkg = this.parsePackageDirective(); continue; }
      if (this.at('import')) { imports.push(this.parseImportDirective()); continue; }

      const start = this.tok;
      const mods = this.parseModifiers();
      if (this.at('@') && this.peek().value === 'interface') {
        this.parseAnnotationDecl();
        continue;
      }
      if (this.at('class') || this.at('interface') || (!this.isJavaSrc && this.at('object')) || this.at('enum') || this.atRecordDecl()) {
        const node = this.parseClassLike();
        node.annotations = pendingAnn.length ? pendingAnn : this.lastAnnotations;
        pendingAnn = [];
        classes.push(node);
        for (const m of node.members) {
          if (m.kind === 'function') functions.push(m);
          else if (m.kind === 'field') fields.push(m);
        }
        continue;
      }
      if (this.at('fun')) {
        functions.push(this.parseFunction(mods));
        continue;
      }
      if (this.at('typealias')) {
        this.parseTypealias();
        continue;
      }
      if (this.at('val') || this.at('var')) {
        fields.push(this.parseKotlinProperty(mods));
        continue;
      }

      // Java-style member at top level: [mods] Type name(...) {...}
      const m = this.parseJavaMember(mods);
      if (!m) {
        this.fail(`unexpected token '${start.value}' at top level`);
      }
      if (m.kind === 'function') functions.push(m);
      else if (m.kind === 'field') fields.push(m);
      else if (m.kind === 'fieldGroup') fields.push(...m.fields);
    }

    return { kind: 'Program', functions, classes, fields, pkg, imports };
  }

  /** `package a.b.c;` -> 'a.b.c' */
  parsePackageDirective() {
    this.expect('package');
    let name = '';
    while (!this.at(';') && !this.atKind('eof')) { name += this.tok.value; this.next(); }
    this.eat(';');
    return name;
  }

  /** `import [static] a.b.C;` / `import [static] a.b.*;` */
  parseImportDirective() {
    this.expect('import');
    const isStatic = this.at('static') && this.peek().kind === 'ident' &&
      this.toks[this.i + 1].value !== '.' ? (this.next(), true) : false;
    let path = '';
    while (!this.at(';') && !this.atKind('eof')) { path += this.tok.value; this.next(); }
    this.eat(';');
    return { path, static: isStatic, wildcard: path.endsWith('.*') };
  }

  skipToSemicolon() {
    while (!this.atKind('eof') && !this.at(';')) this.next();
    this.eat(';');
  }

  /**
   * Skip an unrecognised class member without eating the enclosing body:
   * stop at a top-level ';' or '}'.
   */
  skipMember() {
    let depth = 0;
    while (!this.atKind('eof')) {
      const v = this.tok.value;
      if (depth === 0 && (v === ';' || v === '}')) break;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      this.next();
    }
    this.eat(';');
  }

  /**
   * Skip a file directive (package/import). Kotlin has no terminating ';', so
   * stop at end of line; Java stops at ';' on the same line.
   */
  skipDirective() {
    const line = this.tok.line;
    while (!this.atKind('eof') && this.tok.line === line && !this.at(';')) this.next();
    this.eat(';');
  }

  /** Skip an annotation type declaration: `@interface Name { ... }`. */
  parseAnnotationDecl() {
    this.expect('@');
    this.expect('interface');
    if (this.atKind('ident')) this.next();
    while (!this.at('{') && !this.atKind('eof')) {
      if (this.at('(')) this.skipBalanced('(', ')');
      else this.next();
    }
    if (this.at('{')) this.skipBalanced('{', '}');
    return { kind: 'skipped' };
  }

  skipAnnotation() {
    this.expect('@');
    if (this.atKind('ident')) this.next();
    // Kotlin use-site target: @file:JvmName, @get:ColorInt
    if (this.at(':') && this.peek().kind === 'ident') { this.next(); this.next(); }
    while (this.at('.') && this.peek().kind === 'ident') { this.next(); this.next(); }
    // Annotation arguments — but not `@Composable () -> Unit` (a function type).
    if (this.at('(')) {
      const close = this.matchParen(this.i);
      const nx = close > 0 ? this.toks[close + 1] : null;
      if (!(nx && nx.value === '->')) this.skipBalanced('(', ')');
    }
  }

  skipBalanced(open, close) {
    this.expect(open);
    let depth = 1;
    while (depth > 0) {
      if (this.atKind('eof')) this.fail(`unterminated '${open}'`);
      if (this.at(open)) depth++;
      else if (this.at(close)) depth--;
      this.next();
    }
  }

  parseModifiers() {
    const mods = [];
    this.lastAnnotations = [];
    for (;;) {
      if (this.at('@') && this.peek().value === 'interface') break;
      if (this.at('@')) {
        // Capture the annotation with its argument text, e.g.
        // `Test(expected = IllegalArgumentException.class)`.
        let k = this.i + 1;
        let name = '';
        if (this.toks[k] && this.toks[k].kind === 'ident') {
          name = this.toks[k].value;
          k++;
          while (this.toks[k] && this.toks[k].value === '.' &&
                 this.toks[k + 1] && this.toks[k + 1].kind === 'ident') {
            name += '.' + this.toks[k + 1].value;
            k += 2;
          }
        }
        if (this.toks[k] && this.toks[k].value === '(') {
          const close = this.matchParen(k);
          if (close > 0) {
            name += this.toks.slice(k, close + 1).map((t) => t.value).join('');
          }
        }
        this.skipAnnotation();
        if (name) this.lastAnnotations.push(name);
        continue;
      }
      // Kotlin `fun interface Foo` — 'fun' is part of the declaration.
      if (this.at('fun') && this.peek().value === 'interface') { mods.push(this.next().value); continue; }
      if (this.tok.kind === 'ident' && MODIFIERS.has(this.tok.value) && !this.isTypePositionAhead()) {
        // 'object'/'data'/'enum' immediately before class-like starts a decl.
        if (CLASS_DECL_MODIFIERS.has(this.tok.value)) {
          const nx = this.peek();
          if (nx.value === 'class' || nx.value === 'interface' || nx.value === 'object') {
            mods.push(this.next().value);
            continue;
          }
        } else {
          mods.push(this.next().value);
          continue;
        }
      }
      break;
    }
    return mods;
  }

  /** Heuristic guard so a field named e.g. 'static' is not eaten. */
  isTypePositionAhead() {
    const nx = this.peek();
    return nx.kind === 'ident' && (nx.value === '(' || nx.value === '=');
  }

  /**
   * True when the current annotation/modifier token still belongs to the class
   * header, i.e. skipping annotations and modifiers leads to `constructor` or
   * a primary-constructor `(`.
   * @returns {boolean}
   */
  headerLeadsToCtor() {
    const MOD = new Set(['private', 'public', 'protected', 'internal', 'actual', 'expect']);
    let k = this.i;
    for (;;) {
      const t = this.toks[k];
      if (!t) return false;
      if (t.kind === 'op' && t.value === '@') {
        k++;
        if (this.toks[k] && this.toks[k].kind === 'ident') k++;
        if (this.toks[k] && this.toks[k].kind === 'op' && this.toks[k].value === '(') {
          let d = 0;
          for (; k < this.toks.length; k++) {
            if (this.toks[k].kind !== 'op') continue;
            const v = this.toks[k].value;
            if (v === '(') d++;
            else if (v === ')') { d--; if (d === 0) { k++; break; } }
          }
        }
        continue;
      }
      if (t.kind === 'ident' && MOD.has(t.value)) { k++; continue; }
      return t.value === 'constructor' || (t.kind === 'op' && t.value === '(');
    }
  }

  parseClassLike() {
    const kw = this.next().value; // class | interface | object | enum
    if (this.at('@')) this.skipAnnotation();
    let nameTok;
    let captured = null;
    if (kw === 'object' && (this.at(':') || this.at('{'))) {
      // Anonymous object: `object : Super { ... }`
      nameTok = { kind: 'ident', value: '$anon', line: this.tok.line };
    } else {
      nameTok = this.next();
      if (nameTok.kind !== 'ident') this.fail(`expected class name, found '${nameTok.value}'`);
      if (this.at('<')) captured = this.captureAngles();
      else this.skipAngles();
    }
    // Skip primary constructor / extends / implements / supertype list, while
    // capturing the Java supertype lists for source-level consumers.
    let lastLine = this.tok.line;
    let headerDepth = 0;
    /** @type {string[]} */
    const supers = [];
    /** @type {string[]} */
    const impls = [];
    let mode = null;
    let cur = '';
    let angle = 0;
    while (!this.atKind('eof')) {
      const v = this.tok.value;
      const op = this.tok.kind === 'op';
      if (headerDepth <= 0 && op && v === '{') break;
      // A declaration without a body ends at the enclosing `}` or `;`.
      if (headerDepth <= 0 && op && (v === '}' || v === ';')) break;
      // Ad-hoc object/class without a body: stop at the next declaration.
      // Annotations/modifiers on their own line may still introduce this
      // class's primary constructor, so look past them before breaking.
      if (headerDepth <= 0 && this.tok.line !== lastLine && DECL_STARTERS.has(v) &&
          !this.headerLeadsToCtor()) break;
      if (this.isJavaSrc && headerDepth <= 0 && !op && v === 'extends' && !mode && !angle) {
        mode = 'super'; this.next(); continue;
      }
      if (this.isJavaSrc && headerDepth <= 0 && !op && v === 'implements') {
        if (mode === 'super' && cur.trim()) supers.push(cur.trim());
        mode = 'impl'; cur = '';
        this.next(); continue;
      }
      if (this.isJavaSrc && mode && op && v === ',' && !angle && !headerDepth) {
        if (cur.trim()) (mode === 'super' ? supers : impls).push(cur.trim());
        cur = '';
        this.next();
        continue;
      }
      if (this.isJavaSrc && mode) {
        if (op && v === '<') { angle++; cur += '<'; }
        else if (op && v === '>') { angle--; cur += '>';
        } else if (this.tok.kind === 'ident' || (op && (v === '.' || v === '?'))) cur += v;
        this.next();
        continue;
      }
      if (op && (v === '(' || v === '<' || v === '[' || v === '{')) headerDepth++;
      else if (op && (v === ')' || v === '>' || v === ']' || v === '}')) headerDepth--;
      lastLine = this.tok.line;
      this.next();
    }
    if (mode && cur.trim()) (mode === 'super' ? supers : impls).push(cur.trim());
    /** @type {Node[]} */
    const members = [];
    if (this.eat('{')) {
      if (kw === 'enum') {
        // Enum constants run up to the first top-level ';' or the closing '}'.
        let depth = 0;
        while (!this.atKind('eof')) {
          if (depth === 0 && (this.at(';') || this.at('}'))) break;
          if (depth === 0 && this.tok.kind === 'ident') {
            members.push({ kind: 'enumerator', name: this.tok.value, line: this.tok.line });
          }
          const v = this.tok.value;
          if (v === '(' || v === '{' || v === '[') depth++;
          else if (v === ')' || v === '}' || v === ']') depth--;
          this.next();
        }
        this.eat(';');
      }
      while (!this.at('}') && !this.atKind('eof')) {
        if (this.at(';')) { this.next(); continue; }
        if (this.at('@') && this.peek().value === 'interface') { this.parseAnnotationDecl(); continue; }
        if (this.at('init') && this.peek().value === '{') {
          this.next();
          members.push({ kind: 'function', name: `${nameTok.value}$init`, params: [], retType: 'void', body: this.parseBlock(), mods: ['static'], owner: nameTok.value, synthetic: true });
          continue;
        }
        if (this.at('companion')) {
          this.next();
          if (this.at('object')) this.next();
          if (this.atKind('ident')) this.next();
          if (this.eat('{')) {
            while (!this.at('}') && !this.atKind('eof')) {
              const m2 = this.parseMemberOrSkip(nameTok.value);
              if (m2 && m2.kind === 'nested') members.push(...m2.decl.members);
              else if (m2) members.push(m2);
            }
            this.expect('}');
          }
          continue;
        }
        if (this.at('static') && this.peek().value === '{') {
          this.next();
          members.push({ kind: 'function', name: `${nameTok.value}$clinit`, params: [], retType: 'void', body: this.parseBlock(), mods: ['static'], owner: nameTok.value, synthetic: true });
          continue;
        }
        const m = this.parseMemberOrSkip(nameTok.value);
        if (m) {
          if (m.kind === 'nested') members.push(...m.decl.members);
          else if (m.kind === 'fieldGroup') members.push(...m.fields);
          else members.push(m);
        }
      }
      this.expect('}');
    }
    return {
      kind: 'ClassDecl', name: nameTok.value, keyword: kw, members,
      typeParams: captured, superTypes: supers, implTypes: impls,
    };
  }

  /** Like skipAngles but returns the generic parameter/argument text. */
  captureAngles() {
    let depth = 0;
    let text = '';
    do {
      const t = this.tok;
      if (t.kind === 'op' && t.value === '<') depth++;
      else if (t.kind === 'op' && t.value === '>') depth--;
      else if (this.at('@')) { this.skipAnnotation(); continue; }
      else if (t.kind === 'eof') this.fail('unterminated generic arguments');
      if (t.kind !== 'eof') text += t.value ?? '';
      this.next();
    } while (depth > 0);
    return text;
  }

  /** @returns {Node|null} */
  parseMemberOrSkip(owner) {
    if (this.at(';')) { this.next(); return null; }
    const mods = this.parseModifiers();
    if (this.at('@') && this.peek().value === 'interface') { this.parseAnnotationDecl(); return null; }
    if (this.at('class') || this.at('interface') || (!this.isJavaSrc && this.at('object')) || this.at('enum') || this.atRecordDecl()) {
      // Return the nested declaration as-is; it stays a member ClassDecl node.
      return this.parseClassLike();
    }
    if (this.at('fun')) return this.parseFunction(mods, owner);
    if (this.at('typealias')) { this.parseTypealias(); return null; }
    if (this.at('val') || this.at('var')) return this.parseKotlinProperty(mods, owner);
    if (this.at('companion')) {
      this.next();
      if (this.at('object')) this.next();
      if (this.atKind('ident')) this.next();
      /** @type {Node[]} */
      const members = [];
      if (this.eat('{')) {
        while (!this.at('}') && !this.atKind('eof')) {
          const m2 = this.parseMemberOrSkip(owner);
          if (m2 && m2.kind === 'nested') members.push(...m2.decl.members);
          else if (m2 && m2.kind === 'fieldGroup') members.push(...m2.fields);
          else if (m2) members.push(m2);
        }
        this.expect('}');
      }
      return { kind: 'nested', decl: { members } };
    }
    // Java instance initializer block: { ... }
    if (this.at('{') && mods.length === 0) {
      const body = this.parseBlock();
      return { kind: 'function', name: `${owner}$init`, params: [], retType: 'void', body, mods: ['static'], owner, synthetic: true };
    }
    if (this.at('constructor')) {
      // Secondary constructor: constructor(...) : this(...) { ... }
      this.next();
      if (this.at('<')) this.skipAngles();
      if (this.at('(')) this.skipBalanced('(', ')');
      // Delegation call: `: this(...)` / `: super(...)`
      if (this.at(':')) {
        this.next();
        if (this.atKind('ident')) this.next();
        if (this.at('.')) { this.next(); if (this.atKind('ident')) this.next(); }
        if (this.at('(')) this.skipBalanced('(', ')');
        if (this.at('?')) this.next();
      }
      let body;
      if (this.at('{')) body = this.parseBlock();
      else body = { kind: 'block', body: [] };
      this.eat(';');
      return { kind: 'function', name: `${owner || 'C'}$ctor`, params: [], retType: 'void', body, mods, owner, synthetic: true };
    }

    const m = this.parseJavaMember(mods, owner);
    if (!m) {
      // Compact record constructor: Name { ... }
      if (this.atKind('ident') && this.peek().value === '{') {
        this.next();
        this.parseBlock();
        return null;
      }
      // Unknown declaration: skip a balanced body or a statement to recover.
      if (this.at('{')) this.parseBlock();
      else this.skipMember();
      return null;
    }
    if (m.kind === 'skipped') return null;
    return m;
  }

  /** Kotlin `typealias Name<T> = Type` (no runtime representation). */
  parseTypealias() {
    this.expect('typealias');
    if (this.atKind('ident')) this.next();
    if (this.at('<')) this.skipAngles();
    if (this.eat('=')) this.parseKotlinType();
    this.eat(';');
  }

  /** @param {string[]} mods */
  parseKotlinProperty(mods, owner = null) {
    this.next(); // val | var
    if (this.at('<')) this.skipAngles();
    // Extension property: `val <T> Receiver<T>.name: Type get() = ...`
    let nameTok = this.next();
    if (nameTok.kind !== 'ident') this.fail(`expected property name, found '${nameTok.value}'`);
    for (;;) {
      if (this.at('<')) { this.skipAngles(); continue; }
      if ((this.at('.') || this.at('?.')) && this.peek().kind === 'ident') {
        this.next();
        nameTok = this.next();
        continue;
      }
      if (this.at('?') && this.peek().value === '.' &&
          this.toks[this.i + 2] && this.toks[this.i + 2].kind === 'ident') {
        this.next(); this.next();
        nameTok = this.next();
        continue;
      }
      break;
    }
    let type = null;
    if (this.eat(':')) type = this.parseKotlinType();
    let init = null;
    if (this.eat('=')) init = this.parseExpr();
    else if (this.at('by')) { this.next(); init = this.parseExpr(); }
    // Property accessors: get() = expr / get() { ... } / set(value) { ... }
    for (;;) {
      const save = this.i;
      while (this.at('@')) this.skipAnnotation();
      while (this.tok.kind === 'ident' &&
             ACCESS_MODIFIERS.has(this.tok.value)) this.next();
      if (!(this.at('get') || this.at('set'))) { this.i = save; break; }
      this.next();
      if (this.at('(')) this.skipBalanced('(', ')');
      if (this.at('=')) { this.next(); this.parseExpr(); }
      else if (this.at('{')) this.parseBlock();
    }
    this.eat(';');
    return { kind: 'field', name: nameTok.value, type, init, owner, mods, line: nameTok.line };
  }

  /** @param {string[]} mods */
  parseFunction(mods, owner = null) {
    this.expect('fun');
    if (this.at('<')) this.skipAngles();
    // Annotations before the receiver: fun @receiver:Foo Int.bar()
    while (this.at('@')) this.skipAnnotation();
    // Parenthesized receiver type: fun <A> (A?).toMaybe().
    if (this.at('(')) {
      this.skipBalanced('(', ')');
      if (this.at('?')) this.next();
      if (this.at('.')) this.next();
    }
    let nameTok = this.next();
    if (nameTok.kind !== 'ident') this.fail(`expected function name, found '${nameTok.value}'`);
    // Extension receiver: fun <T> Map<K, V>.foo() — the last segment is the name.
    let name = nameTok.value;
    while (true) {
      if (this.at('<')) { this.skipAngles(); continue; }
      if ((this.at('.') || this.at('?.')) && this.peek().kind === 'ident') {
        this.next();
        name = this.next().value;
        continue;
      }
      // Nullable receiver split into '?' '.': fun Foo?.bar()
      if (this.at('?') && this.peek().value === '.' &&
          this.toks[this.i + 2] && this.toks[this.i + 2].kind === 'ident') {
        this.next(); this.next();
        name = this.next().value;
        continue;
      }
      break;
    }
    const params = this.parseParams('kotlin');
    let retType = 'void';
    if (this.eat(':')) retType = this.parseKotlinType();
    let body;
    if (this.eat('=')) {
      const expr = this.parseExpr();
      body = { kind: 'block', body: [{ kind: 'return', value: expr, line: nameTok.line }] };
    } else if (this.at('{')) {
      body = this.parseBlock();
    } else {
      this.eat(';');
      body = { kind: 'block', body: [] };
    }
    return {
      kind: 'function', name, params, retType, body,
      mods, owner, line: nameTok.line, synthetic: false,
    };
  }

  /**
   * @param {string[]} mods
   * @returns {Node|null}
   */
  parseJavaMember(mods, owner = null) {
    // Generic method type parameters: <T> T foo(...)
    if (this.at('<')) this.skipAngles();
    // Annotations between type parameters and the return type: <T> @Nullable T foo()
    while (this.at('@')) this.skipAnnotation();
    // Constructor: Name(...) { ... }. Only when the name matches the class;
    // otherwise it is a method and falls through to the parsing below.
    if (this.atKind('ident') && (this.peek().value === '(' || this.peek().value === '<')) {
      const save = this.i;
      const nameTok = this.next();
      const ctor = !owner || nameTok.value === owner;
      if (ctor) this.skipAngles();
      if (ctor && this.at('(')) {
        const params = this.parseParams('java');
        if (this.at('throws')) { this.next(); while (!this.at('{') && !this.at(';') && !this.atKind('eof')) this.next(); }
        if (this.at('{')) {
          const body = this.parseBlock();
          this.eat(';');
          return {
            kind: 'function', name: nameTok.value, isConstructor: true, params,
            retType: owner || nameTok.value, body, mods, owner,
            annotations: this.lastAnnotations, line: nameTok.line, synthetic: false,
          };
        }
      }
      // Not a constructor body — rewind for method/field parsing.
      this.i = save;
    }

    // Field declaration: Type name (= expr)? ;
    const typeSave = this.i;
    const typeName = this.parseType();
    if (!typeName) { this.i = typeSave; return null; }
    if (!this.atKind('ident')) { this.i = typeSave; return null; }
    const nameTok = this.next();
    this.skipAngles();
    if (this.at('(')) {
      const params = this.parseParams('java');
      if (this.at('throws')) { this.next(); while (!this.at('{') && !this.at(';') && !this.atKind('eof')) this.next(); }
      const body = this.at('{') ? this.parseBlock() : { kind: 'block', body: [] };
      this.eat(';');
      return {
        kind: 'function', name: nameTok.value, params, retType: typeName,
        body, mods, owner, annotations: this.lastAnnotations,
        line: nameTok.line, synthetic: false,
      };
    }
    // Field (possibly several comma-separated declarators).
    /** @type {Node[]} */
    const out = [];
    for (;;) {
      let init = null;
      if (this.eat('=')) init = this.at('{') ? this.parseArrayInit() : this.parseExpr();
      out.push({
        kind: 'field', name: nameTok.value, type: typeName, init, owner, mods,
        annotations: this.lastAnnotations,
      });
      if (this.eat(',')) {
        const n2 = this.next();
        if (n2.kind !== 'ident') this.fail('expected field name');
        continue;
      }
      this.eat(';');
      break;
    }
    return out.length === 1 ? out[0] : { kind: 'fieldGroup', fields: out };
  }

  /** Parse a type reference; returns null if the tokens are not a type. */
  /** Type name inside `new`, excluding any array suffix. */
  parseNewType() {
    let base;
    if (this.atKind('ident')) {
      base = this.next().value;
      this.skipAngles();
      while (this.at('.') && this.peek().kind === 'ident' && this.peek().value !== 'class') {
        this.next();
        base += `.${this.next().value}`;
        this.skipAngles();
      }
      return base;
    }
    return null;
  }

  parseType(allowNullable = true) {
    if (this.at('?')) {
      this.next();
      // Wildcard: ? extends Foo / ? super Bar
      if (this.at('extends') || this.at('super')) {
        this.next();
        return this.parseType();
      }
      return '?';
    }
    let base;
    if (this.atKind('ident')) {
      base = this.next().value;
      this.skipAngles();
      // Qualified name: a.b.C
      while (this.at('.') && this.peek().kind === 'ident' && this.peek().value !== 'class') {
        this.next();
        base += `.${this.next().value}`;
        this.skipAngles();
      }
    } else {
      return null;
    }
    for (;;) {
      // Annotated array element: `byte @NonNull [] bytes`.
      if (this.at('@') && this.toks[this.i + 2] && this.toks[this.i + 2].value === '[') {
        this.skipAnnotation();
        continue;
      }
      if (this.at('[') && this.peek().value === ']') { this.next(); this.next(); base += '[]'; continue; }
      break;
    }
    if (this.at('...')) { this.next(); base += '[]'; }
    // Kotlin nullable type suffix: String?. Never consume a ternary '?'.
    if (allowNullable && this.at('?')) this.next();
    return base;
  }

  /** Kotlin type reference, including function types `(A) -> B` and receivers. */
  parseKotlinType() {
    while (this.at('@')) this.skipAnnotation();
    // Declaration-site modifier inside a type: `suspend () -> Unit`.
    if (this.tok.kind === 'ident' && this.tok.value === 'suspend') this.next();
    if (this.at('(')) {
      const close = this.matchParen(this.i);
      if (close > 0 && this.toks[close + 1] && this.toks[close + 1].value === '->') {
        this.i = close + 1;
        this.next(); // '->'
        this.parseKotlinType();
        if (this.at('?')) this.next();
        return 'Fn';
      }
      // Parenthesised function type: (@Composable RowScope.() -> Unit)
      if (close > 0) {
        let depth = 0;
        for (let k = this.i + 1; k < close; k++) {
          const t = this.toks[k];
          if (t.kind !== 'op') continue;
          const v = t.value;
          if (v === '(' || v === '[' || v === '{') depth++;
          else if (v === ')' || v === ']' || v === '}') depth--;
          else if (depth === 0 && v === '->') {
            this.i = close;
            this.next();
            if (this.at('?')) this.next();
            return 'Fn';
          }
        }
      }
      // Parenthesised type: ((Int) -> Unit) / (Foo)
      this.next();
      const inner = this.parseKotlinType();
      this.expect(')');
      if (this.at('?')) this.next();
      return inner || '?';
    }
    const base = this.parseType(false);
    if (!base) return null;
    // Extension function type: Receiver.(Args) -> Ret
    if (this.at('.') && this.peek().value === '(') {
      const save = this.i;
      this.next();
      const close = this.matchParen(this.i);
      if (close > 0 && this.toks[close + 1] && this.toks[close + 1].value === '->') {
        this.i = close + 1;
        this.next();
        this.parseKotlinType();
        if (this.at('?')) this.next();
        return 'Fn';
      }
      this.i = save;
    }
    if (this.at('?')) this.next();
    return base;
  }

  /** @param {'java'|'kotlin'} style */
  parseParams(style) {
    this.expect('(');
    /** @type {{name: string, type: string}[]} */
    const params = [];
    while (!this.at(')')) {
      if (this.atKind('eof')) this.fail('unterminated parameter list');
      // Parameter annotations and modifiers in any order: final @Anno T x.
      for (;;) {
        if (this.at('@')) { this.skipAnnotation(); continue; }
        if (this.atKind('ident') && !this.tok.tick && PARAM_MODIFIERS.has(this.tok.value)) { this.next(); continue; }
        break;
      }
      let name;
      let type;
      if (style === 'java') {
        type = this.parseType();
        if (!type) this.fail('expected parameter type');
        if (this.at('...')) { this.next(); type += '[]'; }
        const n = this.next();
        if (n.kind !== 'ident') this.fail('expected parameter name');
        name = n.value;
        if (this.at('[') && this.peek().value === ']') { this.next(); this.next(); type += '[]'; }
      } else {
        const n = this.next();
        if (n.kind !== 'ident') this.fail('expected parameter name');
        name = n.value;
        type = 'Int';
        if (this.eat(':')) { type = this.parseKotlinType() || 'Int'; }
        // Kotlin default argument value.
        if (this.eat('=')) this.parseExpr();
      }
      params.push({ name, type });
      if (!this.eat(',')) break;
    }
    this.expect(')');
    return params;
  }

  parseBlock() {
    const open = this.expect('{');
    /** @type {Node[]} */
    const body = [];
    while (!this.at('}')) {
      if (this.atKind('eof')) this.fail(`unterminated block starting at ${open.line}:${open.col}`);
      const s = this.parseStatement();
      if (s) body.push(s);
    }
    this.expect('}');
    return { kind: 'block', body };
  }

  /** @returns {Node|null} */
  parseStatement() {
    const t = this.tok;
    if (this.at(';')) { this.next(); return null; }
    if (this.at('{')) {
      // A brace block that starts a statement is a lambda when it declares
      // parameters: `{ _, _ -> }`.
      return this.braceHasTopLevelArrow(this.i) ? this.parseBraceLambda() : this.parseBlock();
    }
    // Label: `name: stmt` or Kotlin `name@ stmt`
    if (t.kind === 'ident' && !NOT_A_LABEL.has(t.value) &&
        this.peek().value === ':' && this.peek(2).value !== ':') {
      const label = this.next().value;
      this.next();
      const body = this.parseStatement();
      return { kind: 'labeled', label, body, line: t.line };
    }
    if (t.kind === 'ident' && !NOT_A_LABEL.has(t.value) &&
        this.peek().value === '@' && this.peek(2).value !== '(') {
      this.next();
      this.next();
      const body = this.parseStatement();
      return { kind: 'labeled', label: t.value, body, line: t.line };
    }
    if (this.at('if') || (this.at('when') && !this.isJavaSrc) || this.at('try')) {
      const node = this.at('if') ? this.parseIf()
        : this.at('when') ? this.parseWhen()
          : this.parseTry();
      return this.parsePostfixFrom(node, true);
    }
    if (this.at('while')) return this.parseWhile();
    if (this.at('do')) return this.parseDoWhile();
    if (this.at('for')) return this.parseFor();
    if (this.at('try')) return this.parseTry();
    // `switch` is not a Kotlin keyword, so only treat it as a statement when
    // it is followed by a selector.
    if (this.at('switch') && this.peek().value === '(') return this.parseSwitch();
    if (this.at('class') || this.at('enum') || this.atRecordDecl()) { this.parseClassLike(); return null; }
    if (this.at('synchronized') && this.peek().value === '(') {
      this.next();
      this.skipBalanced('(', ')');
      return this.parseBlock();
    }
    if (this.at('return')) {
      this.next();
      // Kotlin labelled return: return@forEach
      if (this.at('@') && this.peek().kind === 'ident') { this.next(); this.next(); }
      // Bare `return`: the value must start on the same line as `return`.
      const nx = this.tok;
      const bare = !nx || nx.kind === 'eof' || nx.line > t.line ||
        nx.value === ';' || nx.value === '}' || nx.value === ')' ||
        nx.value === ',' || nx.value === '->';
      const value = bare ? null : this.parseExpr();
      this.eat(';');
      return { kind: 'return', value, line: t.line };
    }
    if (this.at('break')) {
      this.next();
      if (this.at('@') && this.peek().kind === 'ident') { this.next(); this.next(); }
      this.eat(';');
      return { kind: 'break', line: t.line };
    }
    if (this.at('continue')) {
      this.next();
      if (this.at('@') && this.peek().kind === 'ident') { this.next(); this.next(); }
      this.eat(';');
      return { kind: 'continue', line: t.line };
    }
    if (this.at('throw')) {
      this.next();
      const value = this.parseExpr();
      this.eat(';');
      return { kind: 'throw', value, line: t.line };
    }
    if (this.at('assert') && this.peek().value !== '.' && this.peek().value !== '(') { this.next(); const value = this.parseExpr(); if (this.eat(':')) this.parseExpr(); this.eat(';'); return { kind: 'expr', expr: value, line: t.line }; }

    // Local annotations/modifiers.
    while (this.at('@')) this.skipAnnotation();
    if (this.at('final') && (this.peek().kind === 'ident')) this.next();
    // Local class declaration inside a method body.
    if (this.at('class') || this.at('enum') || this.atRecordDecl()) { this.parseClassLike(); return null; }

    // Local function declaration inside a method body.
    if (this.at('fun')) {
      this.parseFunction([], null);
      return null;
    }

    // Kotlin destructuring declaration: val (a, b) = pair
    if ((this.at('val') || this.at('var')) && this.peek().value === '(') {
      this.next();
      this.next(); // '('
      /** @type {Node[]} */
      const names = [];
      while (!this.at(')') && !this.atKind('eof')) {
        const n = this.next();
        if (n.kind !== 'ident') continue;
        names.push({ kind: 'var', name: n.value, line: n.line });
        while (this.at('.') && this.peek().kind === 'ident') { this.next(); this.next(); }
        if (this.eat(':')) this.parseKotlinType();
        if (!this.eat(',')) break;
      }
      this.expect(')');
      let type = null;
      if (this.eat(':')) type = this.parseKotlinType();
      let init = null;
      if (this.eat('=')) init = this.parseExpr();
      this.eat(';');
      return { kind: 'destructure', names, type, init, line: t.line };
    }

    // Local declaration: Java `int x = ...;`, Kotlin `val x = ...` / `var x: Int = ...`
    if ((this.at('val') || this.at('var') || this.at('let')) && this.peek().kind === 'ident') {
      this.next();
      const nameTok = this.next();
      if (nameTok.kind !== 'ident') this.fail('expected local variable name');
      let type = null;
      if (this.eat(':')) type = this.parseKotlinType();
      let init = null;
      if (this.eat('=')) init = this.parseExpr();
      else if (this.at('by')) { this.next(); init = this.parseExpr(); }
      this.eat(';');
      return { kind: 'vardecl', name: nameTok.value, type, init, line: nameTok.line };
    }

    // Java-style local decl: Type name [= expr], ...
    if (this.atKind('ident') && this.looksLikeLocalDecl()) {
      const save = this.i;
      const type = this.parseType();
      if (type && this.atKind('ident')) {
        const decls = this.parseJavaDeclarators(type);
        return decls.length === 1 ? decls[0] : { kind: 'vardeclGroup', decls, line: decls[0].line };
      }
      this.i = save;
    }

    const expr = this.parseExpr();
    if (this.at('=') || this.at('+=') || this.at('-=') || this.at('*=') || this.at('/=') || this.at('%=')) {
      const op = this.next().value;
      const value = this.parseExpr();
      this.eat(';');
      return { kind: 'assign', target: expr, op, value, line: t.line };
    }
    this.eat(';');
    return { kind: 'expr', expr, line: t.line };
  }

  looksLikeLocalDecl() {
    if (this.tok.kind !== 'ident') return false;
    if (EXPR_KEYWORDS.has(this.tok.value)) return false;
    let k = 1;
    // Qualified names: a.b.C<T>.D[]
    for (;;) {
      if (this.peek(k).value === '<') {
        let depth = 0;
        for (; k < 128; k++) {
          const t = this.peek(k);
          if (t.kind === 'eof') return false;
          if (t.value === '<') depth++;
          else if (t.value === '>') { depth--; if (depth === 0) { k++; break; } }
          else if (!(t.kind === 'ident' || t.kind === 'num' || ['.', ',', '?', '[', ']', '@'].includes(t.value))) {
            return false;
          }
        }
        if (depth !== 0) return false;
      }
      if (this.peek(k).value === '.' && this.peek(k + 1).kind === 'ident') {
        const seg = this.peek(k + 1).value;
        if (seg === 'new' || seg === 'class' || seg === 'this' || seg === 'super') return false;
        k += 2;
        continue;
      }
      break;
    }
    while (this.peek(k).value === '[' && this.peek(k + 1).value === ']') k += 2;
    if (this.peek(k).kind !== 'ident') return false;
    // The variable name must be on the same line as the type; otherwise the
    // line starts a new statement (e.g. a `when` arm body followed by a branch).
    // Java allows a newline after a primitive type: `final int\n  x1 = ...`.
    if (this.peek(k).line !== this.tok.line) {
      const PRIMS = new Set(['int', 'long', 'byte', 'short', 'char', 'float', 'double', 'boolean']);
      const after = this.peek(k + 1);
      const crossLine = PRIMS.has(this.tok.value) && ['=', ',', ';'].includes(after.value);
      if (!crossLine) return false;
    }
    // Require a declaration-ish token after the name so that Kotlin's
    // semicolon-free `foo\nbar != baz` is not read as `Foo bar`.
    const after = this.peek(k + 1);
    return DECLARATOR_FOLLOWERS.has(after.value);
  }

  /**
   * Parse comma-separated Java declarators sharing one type, e.g. `a = 1, b`.
   * @param {string} type
   * @returns {Node[]}
   */
  parseJavaDeclarators(type, eatSemi = true) {
    /** @type {Node[]} */
    const out = [];
    for (;;) {
      if (!this.atKind('ident')) this.fail('expected variable name');
      const nameTok = this.next();
      let declType = type;
      while (this.at('[') && this.peek().value === ']') { this.next(); this.next(); declType += '[]'; }
      let init = null;
      if (this.eat('=')) init = this.at('{') ? this.parseArrayInit() : this.parseExpr();
      out.push({ kind: 'vardecl', name: nameTok.value, type: declType, init, line: nameTok.line });
      if (!this.eat(',')) break;
    }
    if (eatSemi) this.eat(';');
    return out;
  }

  isKnownTypeName() { return true; }

  parseIf() {
    const t = this.expect('if');
    this.expect('(');
    const cond = this.parseExpr();
    this.expect(')');
    const then = this.parseStatement();
    let alt = null;
    // `else -> ...` starts the next `when` branch, not an if-else.
    if (this.at('else') && this.peek().value !== '->') { this.next(); alt = this.parseStatement(); }
    return { kind: 'if', cond, then, else: alt, line: t.line };
  }

  parseWhile() {
    const t = this.expect('while');
    this.expect('(');
    const cond = this.parseExpr();
    this.expect(')');
    const body = this.parseStatement();
    return { kind: 'while', cond, body, line: t.line };
  }

  parseDoWhile() {
    const t = this.expect('do');
    const body = this.parseStatement();
    this.expect('while');
    this.expect('(');
    const cond = this.parseExpr();
    this.expect(')');
    this.eat(';');
    return { kind: 'dowhile', cond, body, line: t.line };
  }

  parseFor() {
    const t = this.expect('for');
    this.expect('(');
    // Java enhanced for: for (Type name : iterable)
    {
      const save = this.i;
      while (this.at('@')) this.skipAnnotation();
      if (this.at('final')) this.next();
      const ty = this.atKind('ident') ? this.parseType() : null;
      if (ty && this.atKind('ident')) {
        const n = this.next();
        if (this.at(':')) {
          this.next();
          const iter = this.parseExpr();
          this.expect(')');
          const body = this.parseStatement();
          return { kind: 'foreach', name: n.value, type: ty, iter, body, line: t.line };
        }
      }
      this.i = save;
    }
    // Kotlin range: for (i in a until b) / for (i: Int in ...)
    if (this.atKind('ident') && !NOT_A_FOR_VAR.has(this.tok.value)) {
      const save = this.i;
      const nameTok = this.next();
      if (this.eat(':')) this.parseKotlinType();
      if (this.at('in') && this.peek().value !== '=') {
        this.next(); // 'in'
        return this.parseForRangeRest(nameTok, t);
      }
      this.i = save;
    }
    // Kotlin destructuring: for ((k, v) in map)
    if (this.at('(') && this.matchParen(this.i) > 0 &&
        this.toks[this.matchParen(this.i) + 1] &&
        this.toks[this.matchParen(this.i) + 1].value === 'in') {
      const close = this.matchParen(this.i);
      const nameTok = { value: 'destructured', line: t.line };
      this.i = close + 2; // skip pattern and 'in'
      return this.parseForRangeRest(nameTok, t);
    }

    let init = null;
    if (!this.at(';')) {
      while (this.at('@')) this.skipAnnotation();
      if (this.at('final')) this.next();
      if (this.at('val') || this.at('var')) {
        this.next();
        const n = this.next();
        let type = null;
        if (this.eat(':')) type = this.parseType();
        let v = null;
        if (this.eat('=')) v = this.parseExpr();
        init = { kind: 'vardecl', name: n.value, type, init: v, line: n.line };
      } else if (this.atKind('ident') && this.looksLikeLocalDecl()) {
        const type = this.parseType();
        const decls = this.parseJavaDeclarators(type, false);
        init = decls.length === 1 ? decls[0] : { kind: 'vardeclGroup', decls, line: decls[0].line };
      } else {
        const exprs = [this.parseExpr()];
        while (this.eat(',')) exprs.push(this.parseExpr());
        init = exprs.length === 1
          ? { kind: 'expr', expr: exprs[0], line: t.line }
          : { kind: 'seq', exprs, line: t.line };
      }
    }
    this.expect(';');
    const cond = this.at(';') ? null : this.parseExpr();
    this.expect(';');
    let step = null;
    if (!this.at(')')) {
      const exprs = [this.parseExpr()];
      while (this.eat(',')) exprs.push(this.parseExpr());
      step = exprs.length === 1
        ? { kind: 'expr', expr: exprs[0], line: t.line }
        : { kind: 'seq', exprs, line: t.line };
    }
    this.expect(')');
    const body = this.parseStatement();
    return { kind: 'for', init, cond, step, body, line: t.line };
  }

  /**
   * Rest of a Kotlin `for` header after `name in`: a plain iterable or a range
   * built from `..`/`..<`/`until`/`downTo`, optionally followed by `step`.
   */
  parseForRangeRest(nameTok, t) {
    this.noRangeInfix = true;
    try {
      let start = this.parseExpr();
      let inclusive = true;
      let down = false;
      let endExpr = null;
      let stepExpr = null;
      for (;;) {
        if (this.at('until')) { this.next(); inclusive = false; endExpr = this.parseExpr(); continue; }
        if (this.at('..')) { this.next(); endExpr = this.parseExpr(); continue; }
        if (this.at('..<')) { this.next(); inclusive = false; endExpr = this.parseExpr(); continue; }
        if (this.at('downTo')) { this.next(); down = true; endExpr = this.parseExpr(); continue; }
        if (this.at('step')) { this.next(); stepExpr = this.parseExpr(); continue; }
        break;
      }
      this.expect(')');
      // The loop body is an ordinary statement: ranges like `..<` inside it
      // must parse normally.
      this.noRangeInfix = false;
      const body = this.parseStatement();
      return {
        kind: 'forRange', name: nameTok.value, start, end: endExpr,
        inclusive, down, step: stepExpr, body, line: t.line,
      };
    } finally {
      this.noRangeInfix = false;
    }
  }

  parseTry() {
    const t = this.expect('try');
    // try-with-resources: capture the resource specifications.
    /** @type {{name: string, type: string, init: Node}[]} */
    const resources = [];
    if (this.at('(')) {
      this.next();
      while (!this.at(')') && !this.at('eof')) {
        // Java 9+ effectively-final resource: `try (response)` — bare variable.
        if (this.atKind('ident') &&
            (this.toks[this.i + 1].value === ')' || this.toks[this.i + 1].value === ';')) {
          const nameTok = this.next();
          resources.push({ name: nameTok.value, type: null, init: { kind: 'var', name: nameTok.value, line: nameTok.line } });
          if (this.at(';')) this.next();
          continue;
        }
        const ty = this.parseType();
        if (!this.atKind('ident')) this.fail(`expected resource name but found '${this.tok.value || this.tok.kind}'`);
        const nameTok = this.next();
        let init = null;
        if (this.at('=')) { this.next(); init = this.parseExpr(); }
        resources.push({ name: nameTok.value, type: ty, init });
        if (this.at(';')) this.next();
      }
      this.expect(')');
    }
    const body = this.parseBlock();
    /** @type {Node[]} */
    const catches = [];
    while (this.at('catch')) {
      this.next();
      let param = null;
      if (this.at('(')) {
        const save = this.i;
        this.next();
        const ty = this.parseType();
        if (ty && this.atKind('ident')) param = { type: ty, name: this.next().value };
        this.i = save;
        this.skipBalanced('(', ')');
      }
      const cb = this.parseBlock();
      catches.push({ ...cb, param });
    }
    let finalizer = null;
    if (this.at('finally')) {
      this.next();
      finalizer = this.parseBlock();
    }
    return { kind: 'try', resources, body, catches, finalizer, line: t.line };
  }

  parseSwitch() {
    const t = this.expect('switch');
    this.expect('(');
    const disc = this.parseExpr();
    this.expect(')');
    this.expect('{');
    /** @type {Node[]} */
    const clauses = [];
    while (!this.at('}')) {
      if (this.atKind('eof')) this.fail('unterminated switch');
      if (this.at('case')) {
        this.next();
        this.noLambda = true;
        const tests = [this.parseExpr()];
        while (this.eat(',')) {
          tests.push(this.at('default') ? (this.next(), null) : this.parseExpr());
        }
        this.noLambda = false;
        let arm = false;
        if (this.at('->')) { this.next(); arm = true; this.parseSwitchArm(); }
        else this.expect(':');
        clauses.push({ kind: 'case', tests, test: tests.length === 1 ? tests[0] : null, arm, line: t.line });
        continue;
      }
      if (this.at('default')) {
        this.next();
        if (this.at('->')) { this.next(); this.parseSwitchArm(); }
        else this.expect(':');
        clauses.push({ kind: 'case', test: null, line: t.line });
        continue;
      }
      const s = this.parseStatement();
      if (s) clauses.push(s);
    }
    this.expect('}');
    return { kind: 'switch', disc, clauses, line: t.line };
  }

  /** Kotlin `when` expression. */
  parseWhen() {
    const t = this.expect('when');
    let disc = null;
    if (this.at('(')) {
      this.next();
      // Subject variable declaration: when (val x = expr) { ... }
      if (this.at('val') || this.at('var')) {
        this.next();
        if (this.atKind('ident')) this.next();
        if (this.eat(':')) this.parseKotlinType();
        if (this.eat('=')) disc = this.parseExpr();
      } else {
        disc = this.parseExpr();
      }
      this.expect(')');
    }
    this.expect('{');
    /** @type {Node[]} */
    const clauses = [];
    while (!this.at('}') && !this.atKind('eof')) {
      if (this.at('else')) {
        this.next();
      } else {
        this.parseWhenCondition();
        while (this.eat(',')) this.parseWhenCondition();
      }
      this.expect('->');
      const s = this.parseSwitchArm();
      clauses.push(s || { kind: 'block', body: [] });
      this.eat(';');
    }
    this.expect('}');
    return { kind: 'switch', disc, clauses, when: true, line: t.line };
  }

  /** A single `when` branch condition: value, `in range`, `is Type`, `!in`, `!is`. */
  parseWhenCondition() {
    if (this.at('!') && (this.peek().value === 'is' || this.peek().value === 'in')) this.next();
    if (this.at('is')) {
      this.next();
      this.parseType();
      return;
    }
    if (this.at('in')) {
      this.next();
      const prev = this.noLambda;
      const prevWhen = this.inWhenCondition;
      this.noLambda = true;
      this.inWhenCondition = true;
      try { this.parseExpr(); } finally { this.noLambda = prev; this.inWhenCondition = prevWhen; }
      return;
    }
    this.noLambda = true;
    const prevWhen = this.inWhenCondition;
    this.inWhenCondition = true;
    try {
      this.parseExpr();
    } finally {
      this.noLambda = false;
      this.inWhenCondition = prevWhen;
    }
  }

  /** Body of an arrow-style switch arm: a statement or a block. */
  parseSwitchArm() {    if (this.at('{')) return this.parseBlock();
    const s = this.parseStatement();
    return s || { kind: 'block', body: [] };
  }

  // --- expressions ---------------------------------------------------------

  parseExpr() {
    return this.parseAssignment();
  }

  parseAssignment() {
    const target = this.parseTernary();
    if (this.at('=') || this.at('+=') || this.at('-=') || this.at('*=') || this.at('/=') ||
        this.at('%=') || this.at('|=') || this.at('&=') || this.at('^=') ||
        this.at('<<=') || this.at('>>=') || this.at('>>>=')) {
      const op = this.next().value;
      return { kind: 'assign', target, op, value: this.parseAssignment() };
    }
    return target;
  }

  parseTernary() {
    const cond = this.parseLogicalOr();
    // Kotlin Elvis operator: a ?: b  (binds tighter than assignment)
    if (this.at('?:')) {
      this.next();
      return { kind: 'cond', cond, then: cond, else: this.parseExpr() };
    }
    if (this.at('?')) {
      this.next();
      const a = this.parseExpr();
      this.expect(':');
      const b = this.parseExpr();
      return { kind: 'cond', cond, then: a, else: b };
    }
    return cond;
  }

  parseLogicalOr() {
    let left = this.parseLogicalAnd();
    while (this.at('||')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseLogicalAnd() };
    }
    return left;
  }

  parseLogicalAnd() {
    let left = this.parseBitOr();
    while (this.at('&&')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseBitOr() };
    }
    return left;
  }

  parseBitOr() {
    let left = this.parseBitXor();
    while (this.at('|')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseBitXor() };
    }
    return left;
  }

  parseBitXor() {
    let left = this.parseBitAnd();
    while (this.at('^')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseBitAnd() };
    }
    return left;
  }

  parseBitAnd() {
    let left = this.parseEquality();
    while (this.at('&')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseEquality() };
    }
    return left;
  }

  parseEquality() {
    let left = this.parseRelational();
    while (this.at('==') || this.at('!=') || this.at('===') || this.at('!==')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseRelational() };
    }
    return left;
  }

  parseRelational() {
    let left = this.parseShift();
    for (;;) {
      // Kotlin's `is` / `as` / `in` are newline-sensitive: a new line starts a
      // new statement (e.g. the next `when` branch), never a continuation —
      // except inside parentheses/brackets, where continuation is expected.
      const sameLine = (this.i > 0 && this.tok.line === this.toks[this.i - 1].line) ||
        this.paren[this.i] > 0;
      if (this.at('instanceof')) {
        this.next();
        if (this.at('final')) this.next();
        const type = this.parseType(false);
        // Java 16 pattern: x instanceof Foo foo
        let binding = null;
        if (this.atKind('ident')) binding = this.next().value;
        left = { kind: 'instanceof', operand: left, type, binding };
        continue;
      }
      // Kotlin `is` / `!is` type test and `as` / `as?` cast.
      if (sameLine && (this.at('is') || (this.at('!') && this.peek().value === 'is'))) {
        const save = this.i;
        let negate = false;
        if (this.at('!')) { this.next(); negate = true; }
        this.next();
        const type = this.parseType(false);
        // `expr is Type ->` can start the next `when` clause, not a type test.
        if (this.at('->') && !this.inWhenCondition) { this.i = save; break; }
        const test = { kind: 'instanceof', operand: left, type, binding: null };
        left = negate ? { kind: 'unary', op: '!', operand: test } : test;
        continue;
      }
      // Kotlin membership test: x in list / x !in list.
      if (sameLine && (this.at('in') || (this.at('!') && this.peek().value === 'in'))) {
        let negate = false;
        if (this.at('!')) { this.next(); negate = true; }
        this.next();
        const right = this.parseShift();
        const test = { kind: 'binary', op: 'in', left, right };
        left = negate ? { kind: 'unary', op: '!', operand: test } : test;
        continue;
      }
      if (this.at('<') || this.at('>') || this.at('<=') || this.at('>=')) {
        const op = this.next().value;
        left = { kind: 'binary', op, left, right: this.parseShift() };
        continue;
      }
      break;
    }
    return left;
  }

  /** Shifts are two/three adjacent '<' or '>' tokens (kept split for generics). */
  parseShift() {
    let left = this.parseInfix();
    for (;;) {
      if (this.at('<') && this.peek().value === '<') {
        this.next(); this.next();
        left = { kind: 'binary', op: '<<', left, right: this.parseAdditive() };
        continue;
      }
      if (this.at('>') && this.peek().value === '>') {
        this.next(); this.next();
        let op = '>>';
        if (this.at('>')) { this.next(); op = '>>>'; }
        left = { kind: 'binary', op, left, right: this.parseAdditive() };
        continue;
      }
      break;
    }
    return left;
  }

  /** Kotlin infix calls: `a to b`, `x and y`, `i shl 2`, `a until b`. */
  parseInfix() {
    let left = this.parseAdditive();
    for (;;) {
      if (!this.noRangeInfix && (this.at('..') || this.at('..<'))) {
        const op = this.next().value;
        left = { kind: 'binary', op, left, right: this.parseAdditive() };
        continue;
      }
      if (this.tok.kind !== 'ident') break;
      // An infix call must be on the same line as its left operand (or inside
      // parentheses); otherwise `doReturn(x)` after a statement is not infix.
      if (this.tok.line !== this.toks[this.i - 1].line && this.paren[this.i] === 0) break;
      if (this.noRangeInfix && (this.tok.value === 'until' || this.tok.value === 'downTo' || this.tok.value === 'step')) break;
      if (!INFIX_OPS.has(this.tok.value) && !this.isCustomInfix()) break;
      if (!this.startsOperand(this.peek())) break;
      const name = this.next().value;
      left = {
        kind: 'call',
        callee: { kind: 'member', object: left, name },
        args: [this.parseAdditive()],
        infix: true,
      };
    }
    return left;
  }

  /**
   * True when a binary operator may continue the current expression. Kotlin
   * ends a statement at a newline when the next token could start a new
   * expression, so a leading `+`/`-` on its own line begins a new statement
   * (e.g. the next `when` branch `-1 -> ...`).
   * @returns {boolean}
   */
  binaryContinues() {
    if (this.paren[this.i] > 0) return true;
    return this.i > 0 && this.tok.line === this.toks[this.i - 1].line;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while ((this.at('+') || this.at('-')) && this.binaryContinues()) {
      const op = this.next().value;
      const right = this.parseMultiplicative();
      // Collapse long shader-string concatenation immediately to avoid deep trees
      if (op === '+' && left && left.kind === 'str' && right && right.kind === 'str') {
        left = { kind: 'str', value: left.value + right.value, line: left.line };
        continue;
      }
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.at('*') || this.at('/') || this.at('%')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  parseUnary() {
    // Annotated expression: `icon = @Composable { ... }`.
    if (this.at('@')) { this.skipAnnotation(); return this.parseUnary(); }
    if (this.at('!')) { this.next(); return { kind: 'unary', op: '!', operand: this.parseUnary() }; }
    if (this.at('-')) { this.next(); return { kind: 'unary', op: '-', operand: this.parseUnary() }; }
    if (this.at('~')) { this.next(); return { kind: 'unary', op: '~', operand: this.parseUnary() }; }
    if (this.at('+')) { this.next(); return this.parseUnary(); }
    // Kotlin spread operator in call arguments: *array
    if (this.at('*')) { this.next(); return { kind: 'spread', operand: this.parseUnary() }; }
    if (this.at('++') || this.at('--')) {
      const op = this.next().value;
      return { kind: 'preinc', op, operand: this.parsePostfix() };
    }
    let node = this.parsePostfix();
    // Kotlin casts bind to the prefix expression: `x as Int - 1`.
    while (this.at('as')) {
      this.next();
      if (this.at('?')) this.next();
      const type = this.parseType(false);
      if (this.at('?')) this.next();
      node = { kind: 'cast', type, operand: node };
    }
    return node;
  }

  parsePostfix() {
    return this.parsePostfixFrom(this.parsePrimary(), false);
  }

  /**
   * Continue a postfix chain from an already-parsed expression. This lets
   * control-flow expressions used as statements (`if (..) { .. } else { .. }`
   * followed by `.collect { }`) keep their trailing selectors.
   * @param {Node} start
   * @param {boolean} afterBlock
   * @returns {Node}
   */
  parsePostfixFrom(start, afterBlock) {
    let node = start;
    for (;;) {
      const sameLine = this.i > 0 && this.tok.line === this.toks[this.i - 1].line;
      // A selector on a new line continues the chain only for `.` / `?.`,
      // which cannot begin a new statement.
      if (this.at('.')) {
        this.next();
        if (this.at('new')) {
          // Qualified inner-class allocation: outer.new Inner(args) { ... }
          this.next();
          const type = this.parseType();
          const args = this.at('(') ? this.parseArgs() : [];
          if (this.at('{')) this.skipBalanced('{', '}');
          node = { kind: 'call', callee: { kind: 'member', object: node, name: type }, args, isNew: true };
          continue;
        }
        // Explicit generic method invocation: obj.<T>method(...)
        if (this.at('<')) this.skipAngles();
        const nameTok = this.next();
        if (nameTok.kind !== 'ident') this.fail(`expected member name after '.'`);
        let name = nameTok.value;
        if (this.at('(')) {
          const args = this.parseArgs();
          node = { kind: 'call', callee: { kind: 'member', object: node, name }, args };
        } else {
          node = { kind: 'member', object: node, name };
        }
        continue;
      }
      // A leading `?:` on the next line continues the expression as an Elvis
      // operator: `when (..) { .. }\n    ?: fallback`.
      if (afterBlock && this.at('?:')) {
        this.next();
        node = { kind: 'cond', cond: node, then: node, else: this.parseExpr() };
        continue;
      }
      // A leading `as` on the next line continues the expression (it can never
      // begin a statement), e.g. `when (..) { .. }\n    as T?`.
      if (afterBlock && this.at('as')) {        this.next();
        if (this.at('?')) this.next();
        const type = this.parseType(false);
        if (this.at('?')) this.next();
        node = { kind: 'cast', type, operand: node };
        continue;
      }
      if (this.at('<') && this.angleSuffixIsRef()) {
        // Explicit generic invocation: `getApplicationContext<Context>()`.
        this.skipAngles();
        continue;
      }
      if (this.at('(') && sameLine) {
        const args = this.parseArgs();
        node = { kind: 'call', callee: node, args };
        continue;
      }
      if (this.at('[') && this.peek().value === ']') {
        this.next(); this.next();
        node = { kind: 'arraytype', base: node };
        continue;
      }
      if (this.at('[') && sameLine) {
        this.next();
        const index = this.parseExpr();
        const extra = [];
        while (this.eat(',')) extra.push(this.parseExpr());
        this.expect(']');
        node = extra.length
          ? { kind: 'index', object: node, index, extra }
          : { kind: 'index', object: node, index };
        continue;
      }
      if (this.at('++') || this.at('--')) {
        const op = this.next().value;
        node = { kind: 'postinc', op, operand: node };
        continue;
      }
      if (this.at('!!')) { this.next(); node = { kind: 'notnull', operand: node }; continue; }
      if (this.at('::')) {
        this.next();
        const nameTok = this.next();
        node = { kind: 'methodref', object: node, name: nameTok.value };
        continue;
      }
      // Labeled trailing lambda: `list.forEachIndexed loop@{ i, x -> ... }`.
      if (!this.noLambda && this.tok.kind === 'ident' && this.peek().value === '@' &&
          this.peek(2).value === '{') {
        const label = this.next().value;
        this.next(); // '@'
        const lam = this.parseBraceLambda();
        lam.label = label;
        if (node.kind === 'call') node.args.push(lam);
        else node = { kind: 'call', callee: node, args: [lam] };
        continue;
      }
      // Kotlin trailing lambda: `foo { ... }`, `foo(a) { ... }`, `x.let { ... }`.
      if (this.at('{') && (!this.noLambda || this.inWhenCondition) &&
          (!afterBlock || sameLine)) {
        const lam = this.parseBraceLambda();
        if (node.kind === 'call') node.args.push(lam);
        else node = { kind: 'call', callee: node, args: [lam] };
        continue;
      }
      if (this.at('?.')) {
        this.next();
        const nameTok = this.next();
        let name = nameTok.value;
        if (this.at('(')) {
          const args = this.parseArgs();
          node = { kind: 'call', callee: { kind: 'member', object: node, name }, args };
        } else {
          node = { kind: 'member', object: node, name };
        }
        continue;
      }
      break;
    }
    return node;
  }

  parseArgs() {
    this.expect('(');
    /** @type {Node[]} */
    const args = [];
    while (!this.at(')')) {
      if (this.atKind('eof')) this.fail('unterminated call arguments');
      // Named arguments: name = value
      if (this.atKind('ident') && this.peek().value === '=' && this.peek(2).value !== '=') {
        this.next();
        this.next();
      }
      args.push(this.parseExpr());
      if (!this.eat(',')) break;
    }
    this.expect(')');
    return args;
  }

  parsePrimary() {
    const t = this.tok;
    // Kotlin callable reference: ::foo / ::bar
    if (this.at('::')) {
      this.next();
      const n = this.next();
      return { kind: 'methodref', object: null, name: n.value, line: t.line };
    }
    if (t.kind === 'num') {
      this.next();
      const isFloat = /[.eE]/.test(t.value) && !/^0[xXbB]/.test(t.value);
      return isFloat
        ? { kind: 'num', value: parseNumber(t.value), float: true, line: t.line }
        : { kind: 'num', value: parseNumber(t.value), line: t.line };
    }
    if (t.kind === 'str') {
      this.next();
      // Adjacent string literals concatenate on the same line (a Java idiom);
      // a string on the next line is a separate Kotlin statement.
      let value = t.value;
      while (this.atKind('str') && this.tok.line === t.line) value += this.next().value;
      return { kind: 'str', value, line: t.line };
    }
    // Kotlin brace lambda / Java array initializer shorthand.
    if (this.at('{')) return this.parseBraceOrArrayInit();
    if (t.kind === 'ident') {
      // Class literals / references with type arguments: List<String>::class
      if (this.peek().value === '<' && this.angleSuffixIsRef()) {
        this.next();
        this.skipAngles();
        return { kind: 'var', name: t.value, line: t.line };
      }
      switch (t.tick ? '' : t.value) {
        case 'true': this.next(); return { kind: 'num', value: 1, trueLit: true, line: t.line };
        case 'false': this.next(); return { kind: 'num', value: 0, falseLit: true, line: t.line };
        case 'null': this.next(); return { kind: 'num', value: 0, nullLit: true, line: t.line };
        case 'this':
        case 'super': {
          this.next();
          // Kotlin label reference: this@Outer / super@Base
          if (this.at('@') && this.peek().kind === 'ident') { this.next(); this.next(); }
          // Explicit type argument in a super call: super<Base>.onCreate()
          if (t.value === 'super' && this.at('<')) this.skipAngles();
          return { kind: 'var', name: t.value, line: t.line };
        }
        case 'new': {
          // `new` is a soft keyword in Kotlin: `new to true` is an infix call
          // on an identifier, while `new Foo(..)` is an allocation.
          const n1 = this.peek();
          const n2 = this.peek(2);
          const alloc = n1.kind === 'ident' && n2 &&
            (n2.value === '(' || n2.value === '[' || n2.value === '.' || n2.value === '<');
          if (alloc) return this.parseNew();
          break;
        }
        // `switch` is a soft keyword: only a `switch (..)` is a statement.
        case 'switch':
          if (this.peek().value === '(') return this.parseSwitch();
          break;
        case 'when':
          if (!this.isJavaSrc) return this.parseWhen();
          break;
        case 'if': return this.parseIf();
        case 'try': return this.parseTry();
        case 'object':
          if (!this.isJavaSrc) return this.parseObjectExpr();
          break;
        case 'throw': {
          this.next();
          return { kind: 'throw', value: this.parseExpr(), line: t.line };
        }
        case 'return': {
          this.next();
          if (this.at('@') && this.peek().kind === 'ident') { this.next(); this.next(); }
          // Bare `return` — the expression must start on the same line and not
          // close or continue the enclosing construct.
          const nx = this.tok;
          const bare = !nx || nx.kind === 'eof' || nx.line > t.line ||
            nx.value === '}' || nx.value === ';' || nx.value === ')' ||
            nx.value === ',' || nx.value === '->';
          return { kind: 'return', value: bare ? null : this.parseExpr(), line: t.line };
        }
        default: break;
      }
      this.next();
      // Single-parameter lambda: x -> expr
      if (this.at('->') && !this.noLambda) {
        this.next();
        const body = this.at('{') ? this.parseBlock()
          : { kind: 'block', body: [{ kind: 'return', value: this.parseExpr(), line: t.line }] };
        return { kind: 'lambda', params: [{ kind: 'var', name: t.value, line: t.line }], body, line: t.line };
      }
      // Labeled lambda: `accept@{ startEvent -> ... }`.
      if (this.at('@') && this.peek().value === '{') {
        this.next();
        return this.parseBraceLambda();
      }
      // A following '<' is a comparison here, not generic arguments: generic
      // type arguments only appear in declarations, handled by parseType.
      return { kind: 'var', name: t.value, line: t.line };
    }
    if (this.at('(')) {
      // Lambda: (params) -> body, possibly with no params.
      const close = this.matchParen(this.i);
      if (close > 0 && this.toks[close + 1] && this.toks[close + 1].value === '->' && !this.noLambda) {
        return this.parseLambda(close);
      }
      // Possible cast: (Type) operand. Only when the inside is a plausible
      // type (so `(a < b)` is not mistaken for generics) and an operand follows.
      if (close > 0 && this.startsOperand(this.toks[close + 1]) && this.isTypeRange(this.i + 1, close)) {
        const save = this.i;
        this.next();
        const type = this.parseType();
        if (type && this.i === close && isCastTypeName(type)) {
          this.next();
          return { kind: 'cast', type, operand: this.parseUnary(), line: t.line };
        }
        this.i = save;
      }
      this.next();
      const e = this.parseExpr();
      this.expect(')');
      return e;
    }
    this.fail(`unexpected token '${t.value || t.kind}' in expression`);
  }

  /** True if the '<' at i+1 closes into a `::`, `.class`, or call suffix (type reference). */
  angleSuffixIsRef() {
    let depth = 0;
    for (let k = this.i; k < this.toks.length; k++) {
      const t = this.toks[k];
      if (t.kind !== 'op') continue;
      const v = t.value;
      if (v === '<') depth++;
      else if (v === '>') {
        depth--;
        if (depth === 0) {
          const nx = this.toks[k + 1];
          return !!nx && (nx.value === '::' ||
            (nx.kind === 'op' && (nx.value === '(' || nx.value === '{')) ||
            (nx.value === '.' && this.toks[k + 2] && this.toks[k + 2].value === 'class'));
        }
      } else if (k > this.i && (v === ';' || v === '{' || v === '}')) {
        return false;
      }
    }
    return false;
  }

  /** Index of the ')' matching the '(' at `open`, or -1. */
  matchParen(open) {
    let depth = 0;
    for (let k = open; k < this.toks.length; k++) {
      const t = this.toks[k];
      if (t.kind !== 'op') continue;
      if (t.value === '(') depth++;
      else if (t.value === ')') { depth--; if (depth === 0) return k; }
    }
    return -1;
  }

  /** True if tokens [start, end) can form a type reference. */
  isTypeRange(start, end) {
    let depth = 0;
    let sawIdent = false;
    for (let k = start; k < end; k++) {
      const tok = this.toks[k];
      const v = tok.value;
      if (tok.kind === 'ident') { sawIdent = true; continue; }
      if (v === '<') { depth++; continue; }
      if (v === '>') { depth--; if (depth < 0) return false; continue; }
      if (['.', ',', '?', '[', ']', '&', '@'].includes(v)) continue;
      return false;
    }
    return sawIdent && depth === 0;
  }

  /** Index of the '}' matching the '{' at `open`, or -1. */
  matchBrace(open) {
    let depth = 0;
    for (let k = open; k < this.toks.length; k++) {
      const t = this.toks[k];
      if (t.kind !== 'op') continue;
      if (t.value === '{') depth++;
      else if (t.value === '}') { depth--; if (depth === 0) return k; }
    }
    return -1;
  }

  /**
   * True if tokens [start, end) could be a lambda parameter list
   * (`x`, `x: Int`, `(a, b)`, `vararg xs: T`).
   */
  isParamListRange(start, end) {
    let angle = 0;
    for (let k = start; k < end; k++) {
      const tok = this.toks[k];
      if (tok.kind === 'ident') continue;
      if (tok.kind === 'num' || tok.kind === 'str') return false;
      const v = tok.value;
      if (v === '<') { angle++; continue; }
      if (v === '>') { angle--; continue; }
      if (v === ':' || v === ',' || v === '(' || v === ')' ||
          v === '.' || v === '?' || v === '[' || v === ']' || v === '@' ||
          v === '*' || v === '&' || v === '->') continue;
      return false;
    }
    return angle === 0;
  }

  /**
   * Kotlin brace lambda: `{ ... }`, `{ x -> ... }`, `{ (a, b) -> ... }`.
   * @returns {Node}
   */
  /**
   * True when the brace block starting at token index `i` has a `->` at its
   * own nesting level (i.e. it is a lambda parameter list).
   * @param {number} i
   * @returns {boolean}
   */
  braceHasTopLevelArrow(i) {
    const close = this.matchBrace(i);
    if (close < 0) return false;
    let depth = 0;
    for (let k = i + 1; k < close; k++) {
      const t = this.toks[k];
      if (t.kind !== 'op') continue;
      const v = t.value;
      if (v === '{' || v === '(' || v === '[') depth++;
      else if (v === '}' || v === ')' || v === ']') depth--;
      else if (v === '->' && depth === 0) return true;
    }
    return false;
  }

  parseBraceLambda() {
    const line = this.tok.line;
    const openIdx = this.i;
    const close = this.matchBrace(openIdx);
    let arrow = -1;
    if (close > 0) {
      let depth = 0;
      for (let k = openIdx + 1; k < close; k++) {
        const t = this.toks[k];
        if (t.kind !== 'op') continue;
        const v = t.value;
        if (v === '{' || v === '(' || v === '[' || v === '<') depth++;
        else if (v === '}' || v === ')' || v === ']' || v === '>') depth--;
        else if (v === '->' && depth === 0) { arrow = k; break; }
      }
      if (arrow > 0 && !this.isParamListRange(openIdx + 1, arrow)) arrow = -1;
    }
    /** @type {Node[]} */
    const params = [];
    if (arrow > 0) {
      let angle = 0;
      let nest = 0;
      let inType = false;
      for (let k = openIdx + 1; k < arrow; k++) {
        const tok = this.toks[k];
        const v = tok.value;
        if (v === '(' || v === '[') { nest++; continue; }
        if (v === ')' || v === ']') { nest--; continue; }
        if (v === '<') { angle++; continue; }
        if (v === '>') { if (angle) angle--; continue; }
        if (nest > 0 || angle > 0) continue;
        if (v === ':') { inType = true; continue; }
        if (v === ',') { inType = false; continue; }
        if (v === '@') { inType = true; continue; }
        if (v === '*' || v === '&') continue;
        if (tok.kind === 'ident' && !inType && !PARAM_MODIFIERS.has(v)) {
          params.push({ kind: 'var', name: v, line: tok.line });
        }
      }
      this.i = arrow + 1;
      /** @type {Node[]} */
      const stmts = [];
      while (!this.at('}')) {
        if (this.atKind('eof')) this.fail('unterminated lambda');
        const s = this.parseStatement();
        if (s) stmts.push(s);
      }
      this.expect('}');
      return { kind: 'lambda', params, body: { kind: 'block', body: stmts }, line };
    }
    const body = this.parseBlock();
    return { kind: 'lambda', params, body, line };
  }

  /** Parse a lambda `(a, b) -> expr|{...}` where `close` is its ')' index. */
  parseLambda(close) {    const line = this.tok.line;
    this.next(); // '('
    /** @type {Node[]} */
    const params = [];
    while (this.i < close) {
      const n = this.next();
      if (n.kind === 'ident') params.push({ kind: 'var', name: n.value, line: n.line });
      else this.skipAngles?.();
    }
    this.i = close + 1; // skip ')'
    this.expect('->');
    let body;
    if (this.at('{')) body = this.parseBlock();
    else body = { kind: 'block', body: [{ kind: 'return', value: this.parseExpr(), line }] };
    return { kind: 'lambda', params, body, line };
  }

  /** True if a token can start an expression (used for cast detection). */
  startsOperand(tok) {
    if (!tok) return false;
    if (tok.kind === 'ident' || tok.kind === 'num' || tok.kind === 'str') return true;
    return OPERAND_START_OPS.has(tok.value);
  }

  /**
   * Heuristic for user-declared Kotlin infix functions (`a zip b`,
   * `name isIn set`, `A.B withCases { .. }`). Only fires when the current
   * identifier sits on the same line as an expression that just ended and is
   * followed by something that can start an operand, so ordinary Java/Kotlin
   * declarations (`Foo bar;`) stay untouched.
   * @returns {boolean}
   */
  isCustomInfix() {
    const tok = this.tok;
    if (tok.kind !== 'ident') return false;
    if (NOT_A_LABEL.has(tok.value) || NOT_A_FOR_VAR.has(tok.value)) return false;
    if (this.i === 0) return false;
    const prev = this.toks[this.i - 1];
    if (!prev) return false;
    if (tok.line !== prev.line) return false;
    const endsExpr = prev.kind === 'ident' || prev.kind === 'num' ||
      prev.kind === 'str' || prev.value === ')' || prev.value === ']';
    if (!endsExpr) return false;
    return this.startsOperand(this.peek());
  }

  parseNew() {
    const t = this.expect('new');
    const type = this.parseNewType();
    if (this.at('[')) {
      // Array allocation: new T[n] / new T[]{...}. A leading empty '[]'
      // belongs to the array, not to the element type.
      let size = null;
      let first = true;
      while (this.at('[')) {
        this.next();
        if (!this.at(']')) {
          const dim = this.parseExpr();
          if (first) { size = dim; first = false; }
        }
        this.expect(']');
      }
      let init = null;
      if (this.at('{')) init = this.parseArrayInit();
      return { kind: 'newarray', type, size, init, line: t.line };
    }
    const args = this.at('(') ? this.parseArgs() : [];
    // Anonymous class body: new Foo() { ... }. Capture its members so the
    // source-level back ends can emit them.
    let anon = null;
    if (this.at('{')) {
      anon = [];
      this.next();
      while (!this.at('}') && !this.atKind('eof')) {
        if (this.at(';')) { this.next(); continue; }
        if (this.at('@') && this.peek().value === 'interface') { this.parseAnnotationDecl(); continue; }
        if (this.at('@')) { this.skipAnnotation(); continue; }
        const m = this.parseMemberOrSkip(null);
        if (m) anon.push(m);
      }
      this.expect('}');
    }
    return { kind: 'call', callee: { kind: 'var', name: type, line: t.line }, args, isNew: true, anon };
  }

  /** Kotlin anonymous object expression: `object : Super { ... }`. */
  parseObjectExpr() {
    const t = this.expect('object');
    if (this.at(':')) {
      this.next();
      while (!this.at('{') && !this.atKind('eof')) {
        if (this.at('(')) this.skipBalanced('(', ')');
        else this.next();
      }
    }
    if (this.at('{')) this.skipBalanced('{', '}');
    return { kind: 'num', value: 0, line: t.line };
  }

  /**
   * A '{' in expression position is a Kotlin lambda. Java array-initializer
   * shorthand only occurs in declaration/`new` positions, which call
   * `parseArrayInit()` directly.
   * @returns {Node}
   */
  parseBraceOrArrayInit() {
    return this.parseBraceLambda();
  }

  parseArrayInit() {
    this.expect('{');
    /** @type {Node[]} */
    const items = [];
    while (!this.at('}')) {
      if (this.atKind('eof')) this.fail('unterminated array initializer');
      if (this.at('{')) items.push(this.parseArrayInit());
      else items.push(this.parseExpr());
      if (!this.eat(',')) break;
    }
    this.expect('}');
    return { kind: 'arrayinit', items };
  }
}

/** True if a parsed type string should be treated as a cast type. */
function isCastTypeName(type) {
  if (PRIMITIVE_TYPES.has(type)) return true;
  const last = type.replace(/\[\]$/, '').split('<')[0].split('.').pop();
  return PRIMITIVE_TYPES.has(last) || /^[A-Z_$]/.test(last);
}

Parser.skipFiles = skipFiles;

/** @param {string} s */
function parseNumber(s) {
  if (s.startsWith('0x') || s.startsWith('0X')) return parseInt(s.slice(2), 16);
  if (s.startsWith('0b') || s.startsWith('0B')) return parseInt(s.slice(2), 2);
  if (s.includes('.') || /[eE]/.test(s)) return parseFloat(s.replace(/_/g, ''));
  return parseInt(s, 10);
}

/**
 * @param {string} src
 * @param {string} [filePath]
 * @returns {Node}
 */
export function parse(src, filePath) {
  const parser = new Parser(lex(src), filePath);
  return parser.parseProgram();
}

export { Parser };
