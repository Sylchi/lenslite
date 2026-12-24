/**
 * WebIDL parser.
 *
 * WebIDL is the runtime ABI description for the JavaScript front end: an
 * interface operation becomes a syscall or runtime call, and an attribute
 * becomes a property of a runtime-backed object. It is also the source language
 * for the browser surfaces described by the HTML and Web IDL standards, so the
 * parser accepts the full grammar used by those documents rather than only the
 * subset needed by the built-in UEFI schema.
 *
 * Supported:
 *   - `[ExtendedAttr, ExtendedAttr=Value, Attr=Name(args)]` on definitions,
 *     members and types;
 *   - `interface`, `partial interface`, `interface mixin`,
 *     `partial interface mixin`, `namespace`, `dictionary`,
 *     `partial dictionary`, `enum`, `typedef`, `callback`,
 *     `callback interface`;
 *   - `Name includes Mixin;` and `Name implements Other;`;
 *   - `readonly`, `static`, `inherit` attributes;
 *   - `const T NAME = value;` (numeric, string and identifier values);
 *   - `constructor(params);`, `stringifier`, `jsonifier`;
 *   - regular, `getter`, `setter` and `deleter` operations, including the
 *     anonymous spelling (`setter undefined (DOMString name, T value);`);
 *   - `iterable<T>`, `maplike<K,V>`, `setlike<T>`;
 *   - primitive/DOM string/`any`/`object`/sequence/record/Promise/FrozenArray/
 *     ObservableArray/union types, nullable and optional parameters, variadic
 *     parameters (`T... name`) and dictionary defaults (`= {}`).
 *
 * The parser never guesses: constructs it does not understand fail with a
 * file/line diagnostic. Extended attributes are preserved verbatim so a
 * consumer (the generator, the binder) can interpret the ones it knows and
 * ignore the rest.
 */

import { lexWebIdl } from './lex.js';

/** Extended attributes that change code generation; everything else is kept. */
const KNOWN_EXTENDED = new Set([
  'Symbol', 'Builtin', 'Path', 'ReturnFirst', 'Variadic', 'Constructor',
  'Getter', 'Setter', 'NoReturn', 'Target',
]);

/** @typedef {{name: string, value: string|null}} ExtendedAttr */
/** @typedef {{kind: string, name: string|null, type: string, params?: any[],
 *             readonly?: boolean, static?: boolean, getter?: boolean,
 *             setter?: boolean, deleter?: boolean, stringifier?: boolean,
 *             extended?: ExtendedAttr[], typeExtended?: ExtendedAttr[],
 *             value?: any, base?: string|null, required?: boolean,
 *             keyType?: string, valueType?: string}} IdlMember */
/** @typedef {{kind: 'interface'|'namespace'|'dictionary'|'enum'|'typedef'|'callback'|'includes',
 *             name: string, base?: string|null, members: IdlMember[],
 *             extended: ExtendedAttr[], mixin?: boolean, partial?: boolean,
 *             target?: string, type?: string}} IdlDefinition */

/**
 * @param {string} src
 * @param {string} [filePath]
 * @returns {{definitions: IdlDefinition[], typedefs: Map<string,string>,
 *            enums: Map<string,string[]>, extended: ExtendedAttr[]}}
 */
export function parseWebIdl(src, filePath = null) {
  const tokens = lexWebIdl(src, filePath);
  let pos = 0;

  const peek = (n = 0) => tokens[Math.min(pos + n, tokens.length - 1)];
  const next = () => tokens[Math.min(pos++, tokens.length - 1)];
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
    if (!isIdent()) fail(`expected ${what}, got '${peek().value || peek().kind}'`);
    return next();
  };

  const typedefs = new Map();
  const enums = new Map();

  /** Render one token for a preserved raw value. */
  function tokenText(tok) {
    return tok.kind === 'str' ? JSON.stringify(tok.value) : tok.value;
  }

  /**
   * Reconstruct tokens as source-like text: identifiers and literals are
   * separated by a space, punctuation is attached to its neighbours. This is
   * enough to preserve an extended attribute value or constant expression
   * exactly as a reader would expect to see it.
   * @param {import('./lex.js').IdlToken[]} parts
   */
  function joinTokens(parts) {
    let out = '';
    let previousWord = false;
    for (const tok of parts) {
      const word = tok.kind === 'ident' || tok.kind === 'num' || tok.kind === 'str';
      if (out && word && previousWord) out += ' ';
      out += tokenText(tok);
      previousWord = word;
    }
    return out;
  }

  /**
   * Collect the tokens of one balanced group. `(` `[` `{` nest; the closing
   * punctuation of the enclosing construct stops collection at depth zero.
   * @param {string[]} stops
   */
  function collectGroup(stops) {
    const parts = [];
    let depth = 0;
    while (peek().kind !== 'eof') {
      const tok = peek();
      if (depth === 0 && tok.kind === 'op' && stops.includes(tok.value)) break;
      if (tok.kind === 'op' && (tok.value === '(' || tok.value === '[' || tok.value === '{')) {
        depth++;
      } else if (tok.kind === 'op' && (tok.value === ')' || tok.value === ']' || tok.value === '}')) {
        if (depth === 0) break;
        depth--;
      }
      parts.push(next());
    }
    return parts;
  }

  /** Parse `[a, b=c]`. @returns {ExtendedAttr[]} */
  function parseExtended() {
    if (!isOp('[')) return [];
    next();
    const attrs = [];
    while (!isOp(']')) {
      if (peek().kind === 'eof') fail('unterminated extended attribute list');
      const name = expectIdent('extended attribute name').value;
      let value = null;
      if (eatOp('=')) {
        value = joinTokens(collectGroup([',', ']']));
        if (!value) fail('expected an extended attribute value', peek());
      }
      attrs.push({ name, value });
      if (!eatOp(',')) break;
    }
    expectOp(']');
    return attrs;
  }

  /**
   * Parse an IDL type. Returns the canonical spelling; leading type-level
   * extended attributes are also returned so a generator can keep
   * `[LegacyNullToEmptyString] DOMString` distinguishable from `DOMString`.
   *
   * @returns {{type: string, extended: ExtendedAttr[]}}
   */
  function parseTypeDetailed() {
    const extended = [];
    while (isOp('[')) extended.push(...parseExtended());
    let type = parseTypeCore();
    // `?` and `[]` bind to the whole preceding type, including unions.
    while (isOp('?')) { next(); type += '?'; }
    while (isOp('[')) { next(); expectOp(']'); type += '[]'; }
    return { type, extended };
  }

  /** @returns {string} */
  function parseType() {
    return parseTypeDetailed().type;
  }

  /** @returns {string} */
  function parseTypeCore() {
    if (isOp('(')) {
      next();
      const parts = [];
      while (!isOp(')')) {
        if (isOp('|') || isOp(',')) { next(); continue; }
        if (isKw('or')) { next(); continue; }
        if (peek().kind === 'eof') fail('unterminated union type');
        parts.push(parseType());
      }
      expectOp(')');
      if (!parts.length) fail('empty union type', peek());
      return parts.join('|');
    }
    if (isOp('?')) {
      next();
      return `${parseType()}?`;
    }
    if (isKw('sequence') || isKw('FrozenArray') || isKw('ObservableArray')) {
      const kind = next().value;
      expectOp('<');
      const inner = parseType();
      expectOp('>');
      return `${kind}<${inner}>`;
    }
    if (isKw('record')) {
      next();
      expectOp('<');
      const key = parseType();
      expectOp(',');
      const value = parseType();
      expectOp('>');
      return `record<${key}, ${value}>`;
    }
    if (isKw('Promise')) {
      next();
      expectOp('<');
      const inner = parseType();
      expectOp('>');
      return `Promise<${inner}>`;
    }
    // `unrestricted float` / `unrestricted double`.
    if (isKw('unrestricted')) {
      next();
      if (!isKw('float') && !isKw('double')) {
        fail('expected float or double after unrestricted', peek());
      }
      return `unrestricted ${next().value}`;
    }
    // `unsigned short`, `unsigned long`, `unsigned long long`, `long long`.
    if (isKw('unsigned') || isKw('short') || isKw('long')) {
      const words = [];
      if (isKw('unsigned')) words.push(next().value);
      if (isKw('short')) {
        words.push(next().value);
      } else if (isKw('long')) {
        words.push(next().value);
        if (isKw('long')) words.push(next().value);
      } else {
        fail('expected short or long after unsigned', peek());
      }
      return words.join(' ');
    }
    const tok = peek();
    const word = expectIdent('type name').value;
    switch (word) {
      case 'void': case 'boolean': case 'byte': case 'octet': case 'short':
      case 'float': case 'double': case 'any': case 'object':
      case 'DOMString': case 'USVString': case 'ByteString': case 'bigint':
      case 'undefined': case 'symbol':
        break;
      default:
        // Named type: typedef, dictionary or interface name.
        break;
    }
    void tok;
    return typedefs.get(word) || word;
  }

  /** Skip a default value expression (literal, list or dictionary). */
  function skipDefaultValue() {
    if (isOp('[') || isOp('{') || isOp('(')) {
      const open = next().value;
      const close = open === '[' ? ']' : open === '{' ? '}' : ')';
      let depth = 1;
      while (depth > 0) {
        const t = next();
        if (t.kind === 'eof') fail(`unterminated '${open}' in default value`, t);
        if (t.kind === 'op' && t.value === open) depth++;
        else if (t.kind === 'op' && t.value === close) depth--;
      }
      return;
    }
    // A single literal token (possibly signed).
    if (isOp('-') || isOp('+')) next();
    if (peek().kind === 'eof') fail('expected a default value');
    next();
  }

  /** Parse `Type name`, with `Type... name` and `optional`, `= default`. */
  function parseParam() {
    const tok = peek();
    const extended = parseExtended();
    const optional = !!eatKw('optional');
    const { type, extended: typeExtended } = parseTypeDetailed();
    let variadic = false;
    if (isOp('...')) { next(); variadic = true; }
    let name = null;
    if (isIdent()) name = next().value;
    else if (!variadic) fail('expected parameter name', peek());
    let hasDefault = false;
    if (eatOp('=')) {
      hasDefault = true;
      skipDefaultValue();
    }
    return {
      name, type, optional, variadic, hasDefault, extended, typeExtended,
      line: tok.line,
    };
  }

  function parseParams() {
    expectOp('(');
    const params = [];
    if (!isOp(')')) {
      while (!isOp(')')) {
        params.push(parseParam());
        if (!eatOp(',')) break;
      }
    }
    expectOp(')');
    return params;
  }

  /** Parse `iterable<T>`, `maplike<K,V>` and `setlike<T>` declarations. */
  function parseCollection(kind, extended) {
    expectOp('<');
    const first = parseType();
    let second = null;
    if (eatOp(',')) second = parseType();
    expectOp('>');
    expectOp(';');
    return {
      kind, name: kind, type: second ? `${first}, ${second}` : first,
      keyType: kind === 'iterable' || kind === 'setlike' ? first : first,
      valueType: second || null, extended,
    };
  }

  /** Parse members of an interface/dictionary up to `}`. */
  function parseMembers(kind) {
    expectOp('{');
    const members = [];
    while (!isOp('}')) {
      if (peek().kind === 'eof') fail('unterminated interface body');
      const extended = parseExtended();
      if (isOp(';')) { next(); continue; }
      if (isOp('}')) break;

      if (kind === 'dictionary' && eatKw('required')) {
        const { type, extended: typeExtended } = parseTypeDetailed();
        const name = expectIdent('dictionary member name').value;
        let hasDefault = false;
        if (eatOp('=')) { hasDefault = true; skipDefaultValue(); }
        expectOp(';');
        members.push({
          kind: 'member', name, type, required: true, hasDefault, extended,
          typeExtended,
        });
        continue;
      }

      if (eatKw('const')) {
        const { type, extended: typeExtended } = parseTypeDetailed();
        const name = expectIdent('constant name').value;
        expectOp('=');
        const value = joinTokens(collectGroup([';']));
        expectOp(';');
        members.push({ kind: 'const', name, type, value, extended, typeExtended });
        continue;
      }
      if (eatKw('constructor')) {
        members.push({
          kind: 'constructor', name: 'constructor', type: 'void',
          params: parseParams(), extended,
        });
        expectOp(';');
        continue;
      }

      // A dictionary has members, never operations: `Type name [= default];`.
      // `required` members were handled above.
      if (kind === 'dictionary') {
        const { type, extended: typeExtended } = parseTypeDetailed();
        const name = expectIdent('dictionary member name').value;
        let hasDefault = false;
        if (eatOp('=')) { hasDefault = true; skipDefaultValue(); }
        expectOp(';');
        members.push({
          kind: 'member', name, type, required: false, hasDefault, extended,
          typeExtended,
        });
        continue;
      }

      let special = null;
      if (isKw('stringifier') || isKw('jsonifier')) {
        special = next().value;
        if (eatOp(';')) {
          members.push({
            kind: 'operation', name: special, type: 'DOMString',
            params: [], stringifier: special === 'stringifier', extended,
          });
          continue;
        }
      } else if (isKw('getter') || isKw('setter') || isKw('deleter')) {
        special = next().value;
      } else if (isKw('static')) {
        special = next().value;
        if (isKw('readonly')) { next(); special = 'static readonly'; }
      } else if (isKw('readonly')) {
        special = next().value;
      } else if (isKw('inherit')) {
        special = next().value;
      }

      if (eatKw('attribute')) {
        const { type, extended: typeExtended } = parseTypeDetailed();
        const name = expectIdent('attribute name').value;
        // WebIDL permits an explicit `setter`/`creator` suffix in old drafts.
        if (isKw('setter')) next();
        if (isKw('creator')) next();
        if (isKw('deleter')) next();
        expectOp(';');
        members.push({
          kind: 'attribute', name, type,
          readonly: special === 'readonly' || special === 'static readonly',
          static: special === 'static' || special === 'static readonly',
          getter: true,
          setter: !(special === 'readonly' || special === 'static readonly'),
          stringifier: special === 'stringifier',
          extended, typeExtended,
        });
        continue;
      }

      if (special === 'iterable' || special === 'maplike' || special === 'setlike') {
        // Not reachable: these words were consumed below.
        fail(`unexpected ${special}`, peek());
      }
      if (kind !== 'dictionary' &&
          (isKw('iterable') || isKw('maplike') || isKw('setlike'))) {
        const collection = next().value;
        const member = parseCollection(collection, extended);
        member.readonly = special === 'readonly';
        members.push(member);
        continue;
      }

      // Operation: `[special] ReturnType [name](params);`
      const { type, extended: typeExtended } = parseTypeDetailed();
      let name = null;
      if (isIdent() && isOp('(', 1)) name = next().value;
      else if (isIdent() && !special) {
        // A named operation whose parameter list begins with an extended
        // attribute, e.g. `f([XAttr] long x)`.
        name = next().value;
      }
      const params = parseParams();
      expectOp(';');
      members.push({
        kind: 'operation', name, type, params,
        static: special === 'static' || special === 'static readonly',
        getter: special === 'getter',
        setter: special === 'setter',
        deleter: special === 'deleter',
        stringifier: special === 'stringifier',
        extended, typeExtended,
      });
    }
    expectOp('}');
    return members;
  }

  /** @type {IdlDefinition[]} */
  const definitions = [];
  let partial = false;

  while (peek().kind !== 'eof') {
    const extended = parseExtended();
    if (eatOp(';')) continue;
    const tok = peek();
    if (eatKw('partial')) partial = true;

    if (eatKw('interface')) {
      let mixin = false;
      if (eatKw('mixin')) mixin = true;
      const name = expectIdent('interface name').value;
      let base = null;
      if (eatOp(':')) base = expectIdent('base interface name').value;
      const members = parseMembers('interface');
      expectOp(';');
      definitions.push({
        kind: 'interface', name, base, members, extended, mixin, partial,
      });
      partial = false;
      continue;
    }
    if (eatKw('namespace')) {
      const name = expectIdent('namespace name').value;
      const members = parseMembers('namespace');
      expectOp(';');
      definitions.push({
        kind: 'namespace', name, members, extended, partial,
      });
      partial = false;
      continue;
    }
    if (eatKw('dictionary')) {
      const name = expectIdent('dictionary name').value;
      let base = null;
      if (eatOp(':')) base = expectIdent('base dictionary name').value;
      const members = parseMembers('dictionary');
      expectOp(';');
      definitions.push({
        kind: 'dictionary', name, base, members, extended, partial,
      });
      partial = false;
      continue;
    }
    if (eatKw('enum')) {
      const name = expectIdent('enum name').value;
      expectOp('{');
      const values = [];
      while (!isOp('}')) {
        if (peek().kind !== 'str') fail('enum values must be strings', peek());
        values.push(String(next().value));
        if (!eatOp(',')) break;
      }
      expectOp('}');
      expectOp(';');
      enums.set(name, values);
      definitions.push({
        kind: 'enum', name, members: values.map((value) => ({ kind: 'value', name: value })),
        extended,
      });
      continue;
    }
    if (eatKw('typedef')) {
      const { type, extended: typeExtended } = parseTypeDetailed();
      const name = expectIdent('typedef name').value;
      expectOp(';');
      typedefs.set(name, type);
      definitions.push({
        kind: 'typedef', name, type, members: [], extended, typeExtended,
        partial,
      });
      partial = false;
      continue;
    }
    if (eatKw('callback')) {
      if (eatKw('interface')) {
        const name = expectIdent('callback interface name').value;
        let base = null;
        if (eatOp(':')) base = expectIdent('base interface name').value;
        const members = parseMembers('interface');
        expectOp(';');
        definitions.push({
          kind: 'interface', name, base, members, extended,
          callback: true, partial,
        });
        partial = false;
        continue;
      }
      const name = expectIdent('callback name').value;
      expectOp('=');
      let type = 'void';
      if (isKw('void') || !isOp('(')) type = parseType();
      const params = parseParams();
      expectOp(';');
      definitions.push({
        kind: 'callback', name, type,
        members: [{ kind: 'operation', name, type, params }],
        extended, partial,
      });
      partial = false;
      continue;
    }
    if (isIdent() && (isKw('includes', 1) || isKw('implements', 1))) {
      const target = next().value;
      const relation = next().value;
      const mixin = expectIdent(`${relation} name`).value;
      expectOp(';');
      definitions.push({
        kind: 'includes', name: target, target, type: relation,
        mixin, members: [], extended,
      });
      continue;
    }
    void tok;
    fail(`unsupported WebIDL definition '${peek().value || peek().kind}'`, tok);
  }

  return { definitions, typedefs, enums, extended: [] };
}

export { KNOWN_EXTENDED };
