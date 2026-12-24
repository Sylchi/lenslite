/**
 * Torque front end for msr.
 *
 * V8's object model, builtins and class layouts are described in Torque
 * (`.tq`) and normally materialised by the C++ `torque` executable at build
 * time.  msr has no external toolchain, so the same job is done here: lex
 * and parse the whole Torque grammar, build the declaration model, and emit
 * the `torque-generated/...` headers and per-file class layouts that the rest
 * of V8 expects.
 *
 * The grammar mirrors deps/v8/src/torque/torque-parser.cc.  Parsing is a hand
 * written recursive descent parser with local backtracking, because the
 * original grammar is an Earley grammar and a few constructs (generic argument
 * lists vs. comparisons, struct literals vs. blocks) need lookahead.
 */

/* ------------------------------------------------------------------------- *
 * Lexer
 * ------------------------------------------------------------------------- */

export const T = {
  ID: 'id',
  INT: 'int',
  FLOAT: 'float',
  STR: 'str',
  PUNCT: 'punct',
  INTRINSIC: 'intrinsic',
  EOF: 'eof',
};

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentPart(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isDigit(c) {
  return c >= 48 && c <= 57;
}

function isHexDigit(c) {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/**
 * @typedef {{t: string, v: string, start: number, end: number, line: number, col: number}} Token
 */

/**
 * Tokenize a Torque source file.
 *
 * `>>` and `>>>` are intentionally *not* emitted as single tokens: the same
 * characters close nested generic argument lists, so the parser recomposes
 * shift operators from adjacent `>` tokens.
 *
 * @param {string} src
 * @returns {{tokens: Token[], lines: number[]}}
 */
export function tokenizeTorque(src) {
  /** @type {Token[]} */
  const tokens = [];
  /** @type {number[]} */
  const lines = [0];
  const n = src.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  function push(t, v, start, end) {
    tokens.push({ t, v, start, end, line, col: start - lineStart + 1 });
  }

  while (i < n) {
    const c = src.charCodeAt(i);
    // Whitespace.
    if (c === 32 || c === 9 || c === 13 || c === 10) {
      if (c === 10) {
        line++;
        lineStart = i + 1;
        lines.push(i + 1);
      }
      i++;
      continue;
    }
    // Comments.
    if (c === 47 && i + 1 < n) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        i += 2;
        while (i < n && src.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (d === 42) {
        i += 2;
        while (i + 1 < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
          if (src.charCodeAt(i) === 10) {
            line++;
            lineStart = i + 1;
            lines.push(i + 1);
          }
          i++;
        }
        i = Math.min(n, i + 2);
        continue;
      }
    }
    const start = i;
    // Identifiers and keywords.
    if (isIdentStart(c)) {
      i++;
      while (i < n && isIdentPart(src.charCodeAt(i))) i++;
      // `js-implicit` is a single token in the Torque grammar even though it
      // contains a hyphen.
      if (
        i - start === 2 &&
        src.charCodeAt(start) === 106 && src.charCodeAt(start + 1) === 115 &&
        src.startsWith('-implicit', i) &&
        !isIdentPart(src.charCodeAt(i + 9))
      ) {
        i += 9;
      }
      push(T.ID, src.slice(start, i), start, i);
      continue;
    }
    // Intrinsic names: `%Foo`, no whitespace between `%` and the name.
    if (c === 37 && i + 1 < n && isIdentStart(src.charCodeAt(i + 1))) {
      i += 2;
      while (i < n && isIdentPart(src.charCodeAt(i))) i++;
      push(T.INTRINSIC, src.slice(start + 1, i), start, i);
      continue;
    }
    // Numbers.  A leading `-` is a unary operator; the original grammar folds
    // it into the literal, which is equivalent for our purposes.
    if (isDigit(c) || (c === 46 && i + 1 < n && isDigit(src.charCodeAt(i + 1)))) {
      if (c === 48 && i + 1 < n && (src.charCodeAt(i + 1) | 32) === 120) {
        i += 2;
        while (i < n && isHexDigit(src.charCodeAt(i))) i++;
        push(T.INT, src.slice(start, i), start, i);
        continue;
      }
      let isFloat = false;
      while (i < n && isDigit(src.charCodeAt(i))) i++;
      if (i < n && src.charCodeAt(i) === 46) {
        isFloat = true;
        i++;
        while (i < n && isDigit(src.charCodeAt(i))) i++;
      }
      if (i < n && (src.charCodeAt(i) | 32) === 101) {
        isFloat = true;
        i++;
        if (i < n && (src.charCodeAt(i) === 43 || src.charCodeAt(i) === 45)) i++;
        while (i < n && isDigit(src.charCodeAt(i))) i++;
      }
      push(isFloat ? T.FLOAT : T.INT, src.slice(start, i), start, i);
      continue;
    }
    // Strings.
    if (c === 34 || c === 39) {
      const quote = c;
      i++;
      while (i < n) {
        const d = src.charCodeAt(i);
        if (d === 92) {
          i += 2;
          continue;
        }
        if (d === quote) {
          i++;
          break;
        }
        if (d === 10) break;
        i++;
      }
      push(T.STR, src.slice(start, i), start, i);
      continue;
    }
    // Punctuation / operators, longest match first.  `>` always stays single.
    const three = src.slice(i, i + 3);
    if (three === '>>>=' || three === '>>=' || three === '<<=' || three === '...') {
      i += 3;
      push(T.PUNCT, three, start, i);
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' ||
      two === '&&' || two === '||' || two === '++' || two === '--' ||
      two === '+=' || two === '-=' || two === '*=' || two === '/=' ||
      two === '%=' || two === '&=' || two === '|=' || two === '^=' ||
      two === '->' || two === '=>' || two === '<<' || two === '::'
    ) {
      i += 2;
      push(T.PUNCT, two, start, i);
      continue;
    }
    i++;
    push(T.PUNCT, src[start], start, i);
  }
  tokens.push({ t: T.EOF, v: '', start: n, end: n, line, col: n - lineStart + 1 });
  return { tokens, lines };
}

/** Strip the surrounding quotes and decode the escapes Torque allows. */
export function unquote(raw) {
  if (raw.length < 2) return raw;
  const body = raw.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\' || i + 1 >= body.length) {
      out += c;
      continue;
    }
    const d = body[++i];
    switch (d) {
      case 'n': out += '\n'; break;
      case 't': out += '\t'; break;
      case 'r': out += '\r'; break;
      case '0': out += '\0'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case '\'': out += '\''; break;
      default: out += d; break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------- *
 * Errors
 * ------------------------------------------------------------------------- */

export class TorqueError extends Error {
  /**
   * @param {string} message
   * @param {string} filename
   * @param {number} line
   * @param {number} col
   */
  constructor(message, filename, line, col) {
    super(`${filename}:${line}:${col}: ${message}`);
    this.name = 'TorqueError';
    this.torqueMessage = message;
    this.filename = filename;
    this.line = line;
    this.col = col;
  }
}

/* ------------------------------------------------------------------------- *
 * Parser
 * ------------------------------------------------------------------------- */

const ASSIGN_OPS = new Set([
  '=', '*=', '/=', '%=', '+=', '-=', '<<=', '>>=', '>>>=', '&=', '^=', '|=',
]);

export class TorqueParser {
  /**
   * @param {string} src
   * @param {string} [filename]
   */
  constructor(src, filename = '<torque>') {
    this.filename = filename;
    this.src = src;
    const { tokens, lines } = tokenizeTorque(src);
    this.tokens = tokens;
    this.lines = lines;
    this.pos = 0;
  }

  /* -- token helpers -- */

  peek(off = 0) {
    const p = this.pos + off;
    return p < this.tokens.length ? this.tokens[p] : this.tokens[this.tokens.length - 1];
  }

  next() {
    return this.tokens[this.pos++];
  }

  at(v) {
    const t = this.peek();
    return (t.t === T.PUNCT || t.t === T.ID) && t.v === v;
  }

  atId(v) {
    const t = this.peek();
    return t.t === T.ID && t.v === v;
  }

  atPunct(v) {
    const t = this.peek();
    return t.t === T.PUNCT && t.v === v;
  }

  eatId(v) {
    if (this.atId(v)) {
      this.pos++;
      return true;
    }
    return false;
  }

  eatPunct(v) {
    if (this.atPunct(v)) {
      this.pos++;
      return true;
    }
    return false;
  }

  expectPunct(v) {
    if (!this.eatPunct(v)) this.fail(`expected '${v}'`);
  }

  expectId(v) {
    if (!this.eatId(v)) this.fail(`expected '${v}'`);
  }

  expectName(what = 'identifier') {
    const t = this.peek();
    if (t.t !== T.ID) this.fail(`expected ${what}`);
    this.pos++;
    return { kind: 'Identifier', value: t.v, line: t.line, col: t.col, pos: t.start };
  }

  fail(message) {
    const t = this.peek();
    throw new TorqueError(
      `${message} (found '${t.v || 'end of file'}')`,
      this.filename, t.line, t.col,
    );
  }

  /** Run `fn`, restoring the token position if it throws. */
  attempt(fn) {
    const saved = this.pos;
    try {
      return fn();
    } catch (e) {
      if (e instanceof TorqueError) {
        this.pos = saved;
        return null;
      }
      throw e;
    }
  }

  /* -- entry point -- */

  parseFile() {
    const declarations = [];
    while (this.peek().t !== T.EOF) {
      const decls = this.parseDeclaration();
      for (const d of decls) declarations.push(d);
    }
    return { kind: 'File', filename: this.filename, declarations };
  }

  parseStringLiteralValue() {
    const t = this.peek();
    if (t.t !== T.STR) this.fail('expected string literal');
    this.pos++;
    return unquote(t.v);
  }

  /* -- annotations -- */

  parseAnnotations() {
    const out = [];
    while (this.atPunct('@')) {
      const at = this.next();
      const name = this.expectName('annotation name').value;
      let param = null;
      if (this.eatPunct('(')) {
        const t = this.peek();
        if (t.t === T.INT) {
          this.pos++;
          param = { isInt: true, intValue: parseInt(t.v, 16), stringValue: t.v };
        } else if (t.t === T.STR) {
          this.pos++;
          param = { isInt: false, stringValue: unquote(t.v) };
        } else {
          param = { isInt: false, stringValue: this.expectName('annotation parameter').value };
        }
        this.expectPunct(')');
      }
      out.push({ kind: 'Annotation', name, param, line: at.line, col: at.col });
    }
    return out;
  }

  /* -- type expressions -- */

  parseType() {
    const first = this.parseSimpleType();
    if (!this.atPunct('|')) return first;
    const types = [first];
    while (this.eatPunct('|')) types.push(this.parseSimpleType());
    return { kind: 'UnionType', types };
  }

  parseSimpleType() {
    if (this.atPunct('(')) {
      this.next();
      const t = this.parseType();
      this.expectPunct(')');
      return t;
    }
    if (this.atId('builtin') && this.peek(1).t === T.PUNCT && this.peek(1).v === '(') {
      this.next();
      this.next();
      const params = this.parseTypeListUntil(')');
      this.expectPunct(')');
      this.expectPunct('=>');
      return { kind: 'FunctionType', params, returnType: this.parseSimpleType() };
    }
    let isConst = false;
    if (this.atId('const') && this.peek(1).t === T.PUNCT && this.peek(1).v === '&') {
      this.next();
      isConst = true;
    }
    if (this.eatPunct('&')) {
      return { kind: 'ReferenceType', const: isConst, type: this.parseSimpleType() };
    }
    return this.parseBasicType();
  }

  parseBasicType() {
    const ns = this.parseNamespaceQualification();
    let isConstexpr = false;
    if (this.eatId('constexpr')) isConstexpr = true;
    const name = this.expectName('type name');
    const args = this.parseGenericArguments() || [];
    return {
      kind: 'BasicType',
      namespace: ns,
      name: name.value,
      constexpr: isConstexpr,
      args,
      line: name.line,
      col: name.col,
    };
  }

  /** `::`? then zero or more `id::` pairs. */
  parseNamespaceQualification() {
    const ns = [];
    this.eatPunct('::');
    while (this.peek().t === T.ID && this.peek(1).t === T.PUNCT && this.peek(1).v === '::') {
      ns.push(this.next().v);
      this.next();
    }
    return ns;
  }

  /** Parse a comma separated list of types, stopping before `close`. */
  parseTypeListUntil(close) {
    const out = [];
    if (this.atPunct(close)) return out;
    out.push(this.parseType());
    while (this.eatPunct(',')) {
      if (this.atPunct(close)) break;
      out.push(this.parseType());
    }
    return out;
  }

  /* -- generic parameters -- */

  parseGenericParameters() {
    if (!this.atPunct('<')) return [];
    this.next();
    const params = [];
    if (!this.atPunct('>')) {
      do {
        const name = this.expectName('generic parameter');
        this.expectPunct(':');
        this.expectId('type');
        let constraint = null;
        if (this.eatId('extends')) constraint = this.parseType();
        params.push({ name: name.value, constraint });
        if (!this.eatPunct(',')) break;
      } while (!this.atPunct('>'));
    }
    this.expectPunct('>');
    return params;
  }

  parseGenericArguments() {
    if (!this.atPunct('<')) return null;
    const saved = this.pos;
    const parsed = this.attempt(() => {
      this.next();
      const list = this.parseTypeListUntil('>');
      this.expectPunct('>');
      return list;
    });
    if (parsed === null) this.pos = saved;
    return parsed;
  }

  /* -- parameter lists -- */

  parseImplicitParameters() {
    // The grammar spells the implicit list as `(implicit ...)`, i.e. the
    // opening paren comes first.
    if (!this.atPunct('(')) return null;
    const kindTok = this.peek(1);
    if (!(kindTok.t === T.ID && (kindTok.v === 'implicit' || kindTok.v === 'js-implicit'))) {
      return null;
    }
    this.next(); // '('
    const kind = this.next().v;
    const params = [];
    if (!this.atPunct(')')) {
      do {
        params.push(this.parseNameAndType());
        if (!this.eatPunct(',')) break;
      } while (!this.atPunct(')'));
    }
    this.expectPunct(')');
    return { kind, params };
  }

  parseNameAndType() {
    const name = this.expectName('parameter name');
    this.expectPunct(':');
    const type = this.parseType();
    return { name: name.value, type, line: name.line, col: name.col };
  }

  /**
   * Named parameter list: `implicit? ( a: A, b: B, ... rest )`.
   * @param {boolean} allowVarargs
   */
  parseNamedParameterList(allowVarargs = true) {
    const implicit = this.parseImplicitParameters();
    this.expectPunct('(');
    const params = [];
    let hasVarargs = false;
    let varargName = null;
    while (!this.atPunct(')')) {
      if (this.atPunct('...')) {
        this.next();
        hasVarargs = true;
        if (allowVarargs && this.peek().t === T.ID) varargName = this.next().v;
        break;
      }
      params.push(this.parseNameAndType());
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct(')');
    return { implicit, params, hasVarargs, varargName };
  }

  /** Type-only parameter list used by `extern` declarations. */
  parseTypeParameterList() {
    const implicit = this.parseImplicitParameters();
    this.expectPunct('(');
    const params = [];
    let hasVarargs = false;
    while (!this.atPunct(')')) {
      if (this.atPunct('...')) {
        this.next();
        hasVarargs = true;
        break;
      }
      params.push({ name: null, type: this.parseType() });
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct(')');
    return { implicit, params, hasVarargs, varargName: null };
  }

  /** `: type` or missing (void). */
  parseReturnType() {
    if (this.eatPunct(':')) return this.parseType();
    return { kind: 'BasicType', namespace: [], name: 'void', constexpr: false, args: [] };
  }

  parseLabelList() {
    if (!this.eatId('labels')) return [];
    const labels = [];
    do {
      const name = this.expectName('label');
      let types = [];
      if (this.eatPunct('(')) {
        types = this.parseTypeListUntil(')');
        this.expectPunct(')');
      }
      labels.push({ name: name.value, types });
      if (!this.eatPunct(',')) break;
    } while (true);
    return labels;
  }

  /* -- declarations -- */

  parseDeclaration() {
    const annotations = this.parseAnnotations();
    const t = this.peek();
    if (t.t === T.PUNCT && t.v === '#') return [this.parseCppInclude()];
    if (t.t !== T.ID) this.fail('expected declaration');
    switch (t.v) {
      case 'const':
        return [this.parseConst(annotations)];
      case 'extern':
        return [this.parseExtern(annotations)];
      case 'class':
      case 'shape': {
        const kw = this.next().v;
        return [this.parseClass(annotations, { isExtern: false, isTransient: false, keyword: kw })];
      }
      case 'struct':
        return [this.parseStruct(annotations)];
      case 'bitfield':
        return [this.parseBitFieldStruct()];
      case 'type':
        return [this.parseTypeDeclaration(annotations, false)];
      case 'intrinsic':
        return [this.parseIntrinsic(annotations)];
      case 'enum':
        return [this.parseEnum(annotations, false)];
      case 'namespace':
        return [this.parseNamespace()];
      case 'import': {
        this.next();
        return [{ kind: 'Import', path: this.parseStringLiteralValue(), line: t.line, col: t.col }];
      }
      case 'transient': {
        const isTransient = true;
        this.next();
        if (this.atId('class') || this.atId('shape')) {
          const kw = this.next().v;
          return [this.parseClass(annotations, { isExtern: false, isTransient, keyword: kw })];
        }
        if (this.atId('type')) return [this.parseTypeDeclaration(annotations, isTransient)];
        this.fail('expected declaration after transient');
        break;
      }
      case 'transitioning':
      case 'operator':
      case 'macro':
      case 'builtin':
      case 'javascript': {
        // `transitioning` can introduce either a macro/builtin or a
        // specialization.  Look past it to decide.
        let off = 0;
        if (t.v === 'transitioning') off = 1;
        const after = this.peek(off);
        if (after.t === T.ID && after.v === 'operator') off++;
        const kw = this.peek(off);
        if (
          kw.t === T.ID &&
          (kw.v === 'macro' || kw.v === 'builtin' || kw.v === 'javascript')
        ) {
          return [this.parseCallable(annotations)];
        }
        const spec = this.attempt(() => this.parseSpecialization(annotations));
        if (spec) return [spec];
        return [this.parseCallable(annotations)];
      }
      default:
        break;
    }
    // A specialization: `name<Args>(params): Ret { ... }`.
    const spec = this.attempt(() => this.parseSpecialization(annotations));
    if (spec) return [spec];
    this.fail('expected declaration');
  }

  parseConst(annotations) {
    const start = this.next(); // const
    const name = this.expectName('const name');
    this.expectPunct(':');
    const type = this.parseType();
    if (this.eatId('generates')) {
      const literal = this.parseStringLiteralValue();
      this.expectPunct(';');
      return {
        kind: 'ExternConst', name: name.value, type, literal,
        annotations, line: start.line, col: start.col,
      };
    }
    this.expectPunct('=');
    const value = this.parseExpression();
    this.expectPunct(';');
    return {
      kind: 'Const', name: name.value, type, value,
      annotations, line: start.line, col: start.col,
    };
  }

  parseExtern(annotations) {
    const start = this.next(); // extern
    if (this.eatId('enum')) return this.parseEnumBody(annotations, true, start);

    let isTransient = false;
    if (this.eatId('transient')) isTransient = true;
    if (this.atId('class') || this.atId('shape')) {
      const kw = this.next().v;
      return this.parseClass(annotations, { isExtern: true, isTransient, keyword: kw });
    }
    if (isTransient) this.fail('expected class after extern transient');

    const transitioning = this.eatId('transitioning');
    const javascriptLinkage = this.eatId('javascript');
    let op = null;
    if (this.eatId('operator')) op = this.parseStringLiteralValue();
    if (this.atId('macro')) {
      this.next();

      // Optional external assembler qualification, e.g. `CodeStubAssembler::`.
      let assembler = 'CodeStubAssembler';
      if (
        this.peek().t === T.ID &&
        this.peek(1).t === T.PUNCT && this.peek(1).v === '::' &&
        this.peek(2).t === T.ID
      ) {
        const save = this.pos;
        const qual = this.next().v;
        this.next();
        const nm = this.peek();
        const after = this.peek(1);
        if (nm.t === T.ID && (after.v === '(' || after.v === '<' || after.v === ':')) {
          assembler = qual;
        } else {
          this.pos = save;
        }
      }
      const name = this.expectName('macro name');
      const generics = this.parseGenericParameters();
      const params = this.parseTypeParameterList();
      const returnType = this.parseReturnType();
      const labels = this.parseLabelList();
      this.expectPunct(';');
      return {
        kind: 'ExternalMacro', name: name.value, assembler, transitioning, op,
        generics, params, returnType, labels, annotations,
        line: start.line, col: start.col,
      };
    }
    if (this.atId('builtin')) {
      this.next();
      const name = this.expectName('builtin name');
      const generics = this.parseGenericParameters();
      const params = this.parseTypeParameterList();
      const returnType = this.parseReturnType();
      this.expectPunct(';');
      return {
        kind: 'ExternalBuiltin', name: name.value, transitioning, javascriptLinkage,
        generics, params, returnType, annotations, line: start.line, col: start.col,
      };
    }
    if (this.atId('runtime')) {
      this.next();
      const name = this.expectName('runtime name');
      const params = this.parseTypeParameterList();
      const returnType = this.parseReturnType();
      this.expectPunct(';');
      return {
        kind: 'ExternalRuntime', name: name.value, transitioning,
        params, returnType, annotations, line: start.line, col: start.col,
      };
    }
    this.fail('expected extern declaration');
  }

  parseClass(annotations, { isExtern, isTransient, keyword }) {
    const start = this.peek();
    const name = this.expectName('class name');
    this.expectId('extends');
    const superType = this.parseType();
    let generates = null;
    if (this.eatId('generates')) generates = this.parseStringLiteralValue();
    const body = this.parseOptionalClassBody();
    return {
      kind: 'Class',
      name: name.value,
      annotations,
      isExtern,
      isTransient,
      keyword,
      superType,
      generates,
      hasBody: body !== null,
      methods: body ? body.methods : [],
      fields: body ? body.fields : [],
      line: start.line,
      col: start.col,
    };
  }

  parseOptionalClassBody() {
    if (!this.atPunct('{')) {
      this.expectPunct(';');
      return null;
    }
    this.expectPunct('{');
    const methods = [];
    const fields = [];
    while (!this.atPunct('}')) {
      const anns = this.parseAnnotations();
      if (this.looksLikeMethod()) {
        methods.push(this.parseMethod(anns));
      } else {
        fields.push(this.parseClassField(anns));
      }
    }
    this.expectPunct('}');
    return { methods, fields };
  }

  looksLikeMethod() {
    if (this.atId('macro') || this.atId('transitioning') || this.atId('operator')) return true;
    return false;
  }

  parseMethod(annotations = []) {
    const start = this.peek();
    const transitioning = this.eatId('transitioning');
    let op = null;
    if (this.eatId('operator')) op = this.parseStringLiteralValue();
    this.expectId('macro');
    const name = this.expectName('method name');
    const generics = this.parseGenericParameters();
    const params = this.parseNamedParameterList(false);
    const returnType = this.parseReturnType();
    const labels = this.parseLabelList();
    const body = this.parseBlock();
    return {
      kind: 'Method', name: name.value, generics, params, returnType, labels,
      transitioning, op, body, annotations, line: start.line, col: start.col,
    };
  }

  parseStruct(annotations) {
    const start = this.next(); // struct
    const name = this.expectName('struct name');
    const generics = this.parseGenericParameters();
    this.expectPunct('{');
    const methods = [];
    const fields = [];
    while (!this.atPunct('}')) {
      const anns = this.parseAnnotations();
      if (this.looksLikeMethod()) {
        methods.push(this.parseMethod(anns));
      } else {
        const constQualified = this.eatId('const');
        const fname = this.expectName('field name');
        this.expectPunct(':');
        const type = this.parseType();
        this.expectPunct(';');
        fields.push({
          name: fname.value, type, constQualified, annotations: anns,
          line: fname.line, col: fname.col,
        });
      }
    }
    this.expectPunct('}');
    return {
      kind: 'Struct', name: name.value, annotations, generics, methods, fields,
      line: start.line, col: start.col,
    };
  }

  parseBitFieldStruct() {
    const start = this.next(); // bitfield
    this.expectId('struct');
    const name = this.expectName('bitfield struct name');
    this.expectId('extends');
    const parent = this.parseType();
    this.expectPunct('{');
    const fields = [];
    while (!this.atPunct('}')) {
      const anns = this.parseAnnotations();
      const fname = this.expectName('field name');
      this.expectPunct(':');
      const type = this.parseType();
      this.expectPunct(':');
      const bits = this.peek();
      if (bits.t !== T.INT) this.fail('expected bit width');
      this.pos++;
      this.expectId('bit');
      this.expectPunct(';');
      fields.push({
        name: fname.value, type, bits: parseInt(bits.v, 0), annotations: anns,
        line: fname.line, col: fname.col,
      });
    }
    this.expectPunct('}');
    return {
      kind: 'BitFieldStruct', name: name.value, parent, fields,
      line: start.line, col: start.col,
    };
  }

  parseTypeDeclaration(annotations, isTransient) {
    const start = this.next(); // type
    const name = this.expectName('type name');
    if (this.eatPunct('=')) {
      const type = this.parseType();
      this.expectPunct(';');
      return {
        kind: 'TypeAlias', name: name.value, type, annotations,
        line: start.line, col: start.col,
      };
    }
    const generics = this.parseGenericParameters();
    let extendsType = null;
    if (this.eatId('extends')) extendsType = this.parseType();
    let generates = null;
    if (this.eatId('generates')) generates = this.parseStringLiteralValue();
    let constexprGenerates = null;
    if (this.eatId('constexpr')) constexprGenerates = this.parseStringLiteralValue();
    this.expectPunct(';');
    return {
      kind: 'AbstractType',
      name: name.value,
      annotations,
      isTransient,
      generics,
      extends: extendsType,
      generates,
      constexprGenerates,
      line: start.line,
      col: start.col,
    };
  }

  parseIntrinsic(annotations) {
    const start = this.next(); // intrinsic
    const t = this.peek();
    if (t.t !== T.INTRINSIC) this.fail('expected intrinsic name');
    this.pos++;
    const name = t.v;
    const generics = this.parseGenericParameters();
    const params = this.parseNamedParameterList(false);
    const returnType = this.parseReturnType();
    let body = null;
    if (this.atPunct(';')) this.next();
    else body = this.parseBlock();
    return {
      kind: 'Intrinsic', name, generics, params, returnType, body, annotations,
      line: start.line, col: start.col,
    };
  }

  parseCallable(annotations) {
    const start = this.peek();
    const transitioning = this.eatId('transitioning');
    let op = null;
    if (this.eatId('operator')) op = this.parseStringLiteralValue();
    const javascriptLinkage = this.eatId('javascript');
    if (this.eatId('macro')) {
      const name = this.expectName('macro name');
      const generics = this.parseGenericParameters();
      const params = this.parseNamedParameterList(false);
      const returnType = this.parseReturnType();
      const labels = this.parseLabelList();
      let body = null;
      if (this.atPunct(';')) this.next();
      else body = this.parseBlock();
      return {
        kind: 'Macro', name: name.value, annotations, transitioning, op,
        javascriptLinkage, generics, params, returnType, labels, body,
        line: start.line, col: start.col,
      };
    }
    if (this.eatId('builtin')) {
      const name = this.expectName('builtin name');
      const generics = this.parseGenericParameters();
      const params = this.parseNamedParameterList(true);
      const returnType = this.parseReturnType();
      let body = null;
      if (this.atPunct(';')) this.next();
      else body = this.parseBlock();
      return {
        kind: 'Builtin', name: name.value, annotations, transitioning,
        javascriptLinkage, generics, params, returnType, body,
        line: start.line, col: start.col,
      };
    }
    this.fail('expected macro or builtin');
  }

  parseSpecialization(annotations) {
    const start = this.peek();
    const transitioning = this.eatId('transitioning');
    const name = this.expectName('specialization name');
    const genericArguments = this.parseGenericArguments();
    if (!genericArguments) this.fail('expected generic arguments');
    const params = this.parseNamedParameterList(true);
    const returnType = this.parseReturnType();
    const labels = this.parseLabelList();
    const body = this.parseBlock();
    return {
      kind: 'Specialization', name: name.value, annotations, transitioning,
      genericArguments, params, returnType, labels, body,
      line: start.line, col: start.col,
    };
  }

  parseEnum(annotations, isExtern) {
    const start = this.next(); // enum
    return this.parseEnumBody(annotations, isExtern, start);
  }

  parseEnumBody(annotations, isExtern, start) {
    const name = this.expectName('enum name');
    let extendsType = null;
    if (this.eatId('extends')) extendsType = this.parseType();
    let constexprGenerates = null;
    if (this.eatId('constexpr')) constexprGenerates = this.parseStringLiteralValue();
    this.expectPunct('{');
    const entries = [];
    while (!this.atPunct('}')) {
      const entryAnnotations = this.parseAnnotations();
      if (this.atPunct('...')) break;
      const ename = this.expectName('enum entry');
      let type = null;
      if (this.eatPunct(':')) type = this.parseType();
      entries.push({
        name: ename.value, type, annotations: entryAnnotations,
        line: ename.line, col: ename.col,
      });
      if (!this.eatPunct(',')) break;
    }
    if (this.atPunct('...')) this.next();
    this.expectPunct('}');
    return {
      kind: 'Enum', name: name.value, annotations, isExtern, extends: extendsType,
      constexprGenerates, entries, line: start.line, col: start.col,
    };
  }

  parseNamespace() {
    const start = this.next(); // namespace
    const name = this.expectName('namespace name');
    this.expectPunct('{');
    const declarations = [];
    while (!this.atPunct('}')) {
      const decls = this.parseDeclaration();
      for (const d of decls) declarations.push(d);
    }
    this.expectPunct('}');
    return {
      kind: 'Namespace', name: name.value, declarations,
      line: start.line, col: start.col,
    };
  }

  parseCppInclude() {
    const start = this.next(); // '#'
    this.expectId('include');
    let selector = 'any';
    if (this.eatPunct('[')) {
      selector = this.parseStringLiteralValue();
      this.expectPunct(']');
    }
    const path = this.parseStringLiteralValue();
    return {
      kind: 'CppInclude', path, selector,
      line: start.line, col: start.col,
    };
  }

  /* -- class fields -- */

  parseClassField(annotations = this.parseAnnotations()) {
    const start = this.peek();
    const weak = this.eatId('weak');
    const constQualified = this.eatId('const');
    const name = this.expectName('field name');
    const optional = this.eatPunct('?');
    let index = null;
    if (this.eatPunct('[')) {
      index = this.parseExpression();
      this.expectPunct(']');
    }
    this.expectPunct(':');
    const type = this.parseType();
    this.expectPunct(';');
    return {
      kind: 'Field',
      name: name.value,
      type,
      annotations,
      weak,
      constQualified,
      optional,
      index,
      line: start.line,
      col: start.col,
    };
  }

  /* -- statements -- */

  parseBlock() {
    const deferred = this.eatId('deferred');
    const start = this.peek();
    this.expectPunct('{');
    const statements = [];
    while (!this.atPunct('}')) {
      const annotations = this.parseAnnotations();
      const stmt = this.parseStatement();
      statements.push(annotations.length ? { kind: 'ConditionalStatement', annotations, statement: stmt } : stmt);
    }
    this.expectPunct('}');
    return {
      kind: 'Block', statements, deferred,
      line: start.line, col: start.col,
    };
  }

  parseStatement() {
    const t = this.peek();
    if (t.t === T.PUNCT && t.v === '{') return this.parseBlock();
    if (t.t !== T.ID) return this.parseExpressionStatement();
    switch (t.v) {
      case 'deferred':
        return this.parseBlock();
      case 'if': return this.parseIf();
      case 'typeswitch': return this.parseTypeswitch();
      case 'try': return this.parseTry();
      case 'dcheck':
      case 'check':
      case 'sbxcheck':
      case 'static_assert':
        return this.parseAssert();
      case 'while': return this.parseWhile();
      case 'for': return this.parseFor();
      case 'let':
      case 'const':
        return this.parseVarDeclaration();
      case 'return': {
        this.next();
        let value = null;
        if (!this.atPunct(';')) value = this.parseExpression();
        this.expectPunct(';');
        return { kind: 'Return', value, line: t.line, col: t.col };
      }
      case 'tail': {
        this.next();
        const call = this.parseCallExpression();
        this.expectPunct(';');
        return { kind: 'TailCall', call, line: t.line, col: t.col };
      }
      case 'break':
        this.next();
        this.expectPunct(';');
        return { kind: 'Break', line: t.line, col: t.col };
      case 'continue':
        this.next();
        this.expectPunct(';');
        return { kind: 'Continue', line: t.line, col: t.col };
      case 'goto': {
        this.next();
        const label = this.expectName('label');
        let args = [];
        if (this.atPunct('(')) args = this.parseArgumentList();
        this.expectPunct(';');
        return { kind: 'Goto', label: label.value, args, line: t.line, col: t.col };
      }
      case 'debug':
      case 'unreachable':
        this.next();
        this.expectPunct(';');
        return { kind: 'Debug', debugKind: t.v, line: t.line, col: t.col };
      default:
        return this.parseExpressionStatement();
    }
  }

  parseExpressionStatement() {
    const start = this.peek();
    const expression = this.parseExpression();
    this.expectPunct(';');
    return { kind: 'ExpressionStatement', expression, line: start.line, col: start.col };
  }

  parseVarDeclaration() {
    const start = this.next(); // let/const
    const name = this.expectName('variable name');
    let type = null;
    if (this.eatPunct(':')) type = this.parseType();
    let value = null;
    if (this.eatPunct('=')) value = this.parseExpression();
    this.expectPunct(';');
    return {
      kind: 'VarDeclaration', mutable: start.v === 'let', name: name.value, type, value,
      line: start.line, col: start.col,
    };
  }

  parseIf() {
    const start = this.next(); // if
    const isConstexpr = this.eatId('constexpr');
    this.expectPunct('(');
    const condition = this.parseExpression();
    this.expectPunct(')');
    const thenBranch = this.parseStatement();
    let elseBranch = null;
    if (this.eatId('else')) elseBranch = this.parseStatement();
    return {
      kind: 'If', isConstexpr, condition, thenBranch, elseBranch,
      line: start.line, col: start.col,
    };
  }

  parseTypeswitch() {
    const start = this.next(); // typeswitch
    this.expectPunct('(');
    const subject = this.parseExpression();
    this.expectPunct(')');
    this.expectPunct('{');
    const cases = [];
    while (!this.atPunct('}')) {
      const annotations = this.parseAnnotations();
      this.expectId('case');
      this.expectPunct('(');
      let name = null;
      if (this.peek().t === T.ID && this.peek(1).t === T.PUNCT && this.peek(1).v === ':') {
        name = this.next().v;
        this.next();
      }
      const type = this.parseType();
      this.expectPunct(')');
      this.expectPunct(':');
      const body = this.parseBlock();
      cases.push({ name, type, body, annotations });
    }
    this.expectPunct('}');
    return { kind: 'Typeswitch', subject, cases, line: start.line, col: start.col };
  }

  parseTry() {
    const start = this.next(); // try
    const body = this.parseBlock();
    const handlers = [];
    while (this.atId('label') || this.atId('catch')) {
      const hstart = this.next();
      if (hstart.v === 'label') {
        const label = this.expectName('label');
        let params = { implicit: null, params: [], hasVarargs: false, varargName: null };
        if (this.atPunct('(')) params = this.parseNamedParameterList(false);
        const block = this.parseBlock();
        handlers.push({ handlerKind: 'label', label: label.value, params, block, line: hstart.line, col: hstart.col });
      } else {
        this.expectPunct('(');
        const names = [];
        if (!this.atPunct(')')) {
          do {
            names.push(this.expectName('catch variable').value);
            if (!this.eatPunct(',')) break;
          } while (!this.atPunct(')'));
        }
        this.expectPunct(')');
        const block = this.parseBlock();
        handlers.push({ handlerKind: 'catch', names, block, line: hstart.line, col: hstart.col });
      }
    }
    return { kind: 'Try', body, handlers, line: start.line, col: start.col };
  }

  parseAssert() {
    const start = this.next();
    this.expectPunct('(');
    const expression = this.parseExpression();
    this.expectPunct(')');
    this.expectPunct(';');
    return {
      kind: 'Assert', assertKind: start.v, expression,
      line: start.line, col: start.col,
    };
  }

  parseWhile() {
    const start = this.next();
    this.expectPunct('(');
    const condition = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'While', condition, body, line: start.line, col: start.col };
  }

  parseFor() {
    const start = this.next();
    this.expectPunct('(');
    let initializer = null;
    if (!this.atPunct(';')) initializer = this.parseVarDeclaration();
    else this.next();
    let condition = null;
    if (!this.atPunct(';')) condition = this.parseExpression();
    this.expectPunct(';');
    let action = null;
    if (!this.atPunct(')')) action = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return {
      kind: 'For', initializer, condition, action, body,
      line: start.line, col: start.col,
    };
  }

  /* -- expressions -- */

  parseExpression() {
    return this.parseAssignment();
  }

  parseAssignment() {
    const left = this.parseConditional();
    const t = this.peek();
    if (t.t === T.PUNCT && ASSIGN_OPS.has(t.v)) {
      this.next();
      const value = this.parseAssignment();
      return { kind: 'Assignment', target: left, op: t.v, value };
    }
    return left;
  }

  parseConditional() {
    const condition = this.parseLogicalOr();
    if (!this.eatPunct('?')) return condition;
    const ifTrue = this.parseExpression();
    this.expectPunct(':');
    const ifFalse = this.parseConditional();
    return { kind: 'Conditional', condition, ifTrue, ifFalse };
  }

  parseLogicalOr() {
    let left = this.parseLogicalAnd();
    while (this.eatPunct('||')) {
      left = { kind: 'LogicalOr', left, right: this.parseLogicalAnd() };
    }
    return left;
  }

  parseLogicalAnd() {
    let left = this.parseBitwise();
    while (this.eatPunct('&&')) {
      left = { kind: 'LogicalAnd', left, right: this.parseBitwise() };
    }
    return left;
  }

  parseBitwise() {
    let left = this.parseEquality();
    while (this.atPunct('&') || this.atPunct('|') || this.atPunct('^')) {
      const op = this.next().v;
      left = { kind: 'Binary', op, left, right: this.parseEquality() };
    }
    return left;
  }

  parseEquality() {
    let left = this.parseRelational();
    while (this.atPunct('==') || this.atPunct('!=')) {
      const op = this.next().v;
      left = { kind: 'Binary', op, left, right: this.parseRelational() };
    }
    return left;
  }

  parseRelational() {
    const left = this.parseShift();
    if (
      this.atPunct('<') || this.atPunct('>') ||
      this.atPunct('<=') || this.atPunct('>=')
    ) {
      const op = this.next().v;
      return { kind: 'Binary', op, left, right: this.parseShift() };
    }
    return left;
  }

  /** Recompose `>>`/`>>>` from adjacent `>` tokens. */
  peekShiftOperator() {
    const t = this.peek();
    if (t.t !== T.PUNCT) return null;
    if (t.v === '<<') return { op: '<<', count: 1 };
    if (t.v !== '>') return null;
    const t1 = this.peek(1);
    if (t1.t === T.PUNCT && t1.v === '>' && t.end === t1.start) {
      const t2 = this.peek(2);
      if (t2.t === T.PUNCT && t2.v === '>' && t1.end === t2.start) {
        return { op: '>>>', count: 3 };
      }
      return { op: '>>', count: 2 };
    }
    return null;
  }

  parseShift() {
    let left = this.parseAdditive();
    while (true) {
      const shift = this.peekShiftOperator();
      if (!shift) break;
      this.pos += shift.count;
      left = { kind: 'Binary', op: shift.op, left, right: this.parseAdditive() };
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.atPunct('+') || this.atPunct('-')) {
      const op = this.next().v;
      left = { kind: 'Binary', op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.atPunct('*') || this.atPunct('/') || this.atPunct('%')) {
      const op = this.next().v;
      left = { kind: 'Binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  parseUnary() {
    if (
      this.atPunct('+') || this.atPunct('-') || this.atPunct('!') ||
      this.atPunct('~') || this.atPunct('&')
    ) {
      const op = this.next().v;
      return { kind: 'Unary', op, expression: this.parseUnary() };
    }
    if (this.atPunct('*')) {
      this.next();
      return { kind: 'Dereference', expression: this.parseUnary() };
    }
    if (this.atPunct('...')) {
      this.next();
      return { kind: 'Spread', expression: this.parseUnary() };
    }
    if (this.atPunct('++') || this.atPunct('--')) {
      const op = this.next().v;
      return { kind: 'IncDec', op, prefix: true, expression: this.parseUnary() };
    }
    let e = this.parsePostfix();
    if (this.atPunct('++') || this.atPunct('--')) {
      const op = this.next().v;
      e = { kind: 'IncDec', op, prefix: false, expression: e };
    }
    return e;
  }

  /** `a.b`, `a->b`, `a[expr]`, `a(args)`, `a.b(args)`; left to right. */
  parsePostfix() {
    let e = this.parsePrimary();
    while (true) {
      if (this.atPunct('.')) {
        this.next();
        const name = this.expectName('field name');
        if (this.atPunct('(')) {
          const args = this.parseArgumentList();
          const otherwise = this.parseOtherwise();
          e = { kind: 'CallMethod', target: e, name: name.value, args, otherwise };
        } else {
          e = { kind: 'FieldAccess', object: e, name: name.value };
        }
        continue;
      }
      if (this.atPunct('->')) {
        this.next();
        const name = this.expectName('field name');
        e = { kind: 'ReferenceFieldAccess', object: e, name: name.value };
        continue;
      }
      if (this.atPunct('[')) {
        this.next();
        const index = this.parseExpression();
        this.expectPunct(']');
        e = { kind: 'ElementAccess', object: e, index };
        continue;
      }
      if (this.atPunct('(')) {
        const args = this.parseArgumentList();
        const otherwise = this.parseOtherwise();
        e = { kind: 'Call', callee: e, args, otherwise };
        continue;
      }
      break;
    }
    return e;
  }

  parsePrimary() {
    const t = this.peek();
    if (t.t === T.INT) {
      this.pos++;
      return { kind: 'Int', raw: t.v, value: parseTorqueInteger(t.v) };
    }
    if (t.t === T.FLOAT) {
      this.pos++;
      return { kind: 'Float', raw: t.v, value: Number(t.v) };
    }
    if (t.t === T.STR) {
      this.pos++;
      return { kind: 'String', raw: t.v, value: unquote(t.v) };
    }
    if (t.t === T.INTRINSIC) {
      this.pos++;
      const args = this.parseGenericArguments() || [];
      const callArgs = this.parseArgumentList();
      return { kind: 'IntrinsicCall', name: t.v, genericArguments: args, args: callArgs };
    }
    if (t.t === T.PUNCT && t.v === '(') {
      this.next();
      const e = this.parseExpression();
      this.expectPunct(')');
      return e;
    }
    if (t.t === T.ID && t.v === 'new') {
      return this.parseNew();
    }
    if (t.t === T.ID) {
      const id = this.parseIdentifierExpression();
      if (this.atPunct('{')) {
        // `Type{ field: value, ... }`
        const type = {
          kind: 'BasicType',
          namespace: id.namespace,
          name: id.name,
          constexpr: false,
          args: id.genericArguments,
        };
        const initializers = this.parseInitializerList();
        return { kind: 'Struct', type, initializers };
      }
      return id;
    }
    if (t.t === T.PUNCT && t.v === '::') {
      const id = this.parseIdentifierExpression();
      if (this.atPunct('{')) {
        const type = {
          kind: 'BasicType', namespace: id.namespace, name: id.name,
          constexpr: false, args: id.genericArguments,
        };
        return { kind: 'Struct', type, initializers: this.parseInitializerList() };
      }
      return id;
    }
    this.fail('expected expression');
  }

  parseIdentifierExpression() {
    const ns = this.parseNamespaceQualification();
    const name = this.expectName();
    const genericArguments = this.parseGenericArguments();
    return {
      kind: 'Identifier',
      namespace: ns,
      name: name.value,
      genericArguments: genericArguments || [],
      line: name.line,
      col: name.col,
    };
  }

  /** A plain call used by `tail`: identifier expression + arguments. */
  parseCallExpression() {
    const callee = this.parseIdentifierExpression();
    const args = this.parseArgumentList();
    const otherwise = this.parseOtherwise();
    return { kind: 'Call', callee, args, otherwise };
  }

  parseNew() {
    const start = this.next(); // new
    let pretenured = false;
    if (this.atPunct('(') && this.peek(1).t === T.ID && this.peek(1).v === 'Pretenured') {
      this.pos += 3; // ( Pretenured )
      pretenured = true;
    }
    let clearPadding = false;
    if (this.atPunct('(') && this.peek(1).t === T.ID && this.peek(1).v === 'ClearPadding') {
      this.pos += 3; // ( ClearPadding )
      clearPadding = true;
    }
    const type = this.parseBasicType();
    const initializers = this.parseInitializerList();
    return {
      kind: 'New', type, initializers, pretenured, clearPadding,
      line: start.line, col: start.col,
    };
  }

  parseInitializerList() {
    this.expectPunct('{');
    const entries = [];
    while (!this.atPunct('}')) {
      if (this.peek().t === T.ID && this.peek(1).t === T.PUNCT && this.peek(1).v === ':') {
        const name = this.next().v;
        this.next();
        entries.push({ name, value: this.parseExpression() });
      } else {
        entries.push({ name: null, value: this.parseExpression() });
      }
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct('}');
    return entries;
  }

  parseArgumentList() {
    this.expectPunct('(');
    const args = [];
    while (!this.atPunct(')')) {
      args.push(this.parseExpression());
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct(')');
    return args;
  }

  /**
   * `otherwise Label, OtherLabel` (bare identifiers) or arbitrary atomar
   * statements separated by commas.
   */
  parseOtherwise() {
    if (!this.eatId('otherwise')) return [];
    const out = [];
    do {
      out.push(this.parseAtomarForOtherwise());
      if (!this.eatPunct(',')) break;
    } while (true);
    return out;
  }

  parseAtomarForOtherwise() {
    const t = this.peek();
    if (t.t === T.ID) {
      switch (t.v) {
        case 'return': {
          this.next();
          const value = this.atPunct(',') || this.atPunct(';') || this.atPunct(')') ? null : this.parseExpression();
          return { kind: 'Return', value };
        }
        case 'break':
          this.next();
          return { kind: 'Break' };
        case 'continue':
          this.next();
          return { kind: 'Continue' };
        case 'goto': {
          this.next();
          const label = this.expectName('label');
          let args = [];
          if (this.atPunct('(')) args = this.parseArgumentList();
          return { kind: 'Goto', label: label.value, args };
        }
        case 'tail': {
          this.next();
          return { kind: 'TailCall', call: this.parseCallExpression() };
        }
        default:
          break;
      }
    }
    return { kind: 'ExpressionStatement', expression: this.parseExpression() };
  }
}

/** Parse an integer literal, including negative hex folded by callers. */
export function parseTorqueInteger(raw) {
  try {
    return Number(BigInt(raw));
  } catch {
    return parseInt(raw, 0);
  }
}

/**
 * Parse a single Torque file.
 * @param {string} src
 * @param {string} [filename]
 */
export function parseTorque(src, filename) {
  const parser = new TorqueParser(src, filename);
  return parser.parseFile();
}
