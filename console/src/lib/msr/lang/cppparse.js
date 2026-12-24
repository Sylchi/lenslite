/** Minimal C++ parser — pure JS for Skia → AArch64.
 *
 * Produces the same node shapes as lib/lang/parse.js so the existing
 * AArch64 codegen can consume the AST directly.
 */
import { lexCpp } from './cpplex.js';
import { debug } from '../debug.js';

const TYPE_KEYWORDS = new Set([
  'void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double',
  'signed', 'unsigned', 'auto', 'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  // Fixed-width integers from <stdint.h>. That header is intentionally not
  // resolved (it is a standard C header), so the parser must recognise the
  // spellings directly or `uint64_t x;` is misread as a nested declaration.
  'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t',
  'int64_t', 'uint64_t', 'intmax_t', 'uintmax_t',
  'int_least8_t', 'uint_least8_t', 'int_least16_t', 'uint_least16_t',
  'int_least32_t', 'uint_least32_t', 'int_least64_t', 'uint_least64_t',
  'int_fast8_t', 'uint_fast8_t', 'int_fast16_t', 'uint_fast16_t',
  'int_fast32_t', 'uint_fast32_t', 'int_fast64_t', 'uint_fast64_t',
  'const', 'static', 'inline', 'constexpr', 'volatile', 'register', 'extern', 'struct', 'class', 'enum',
  'union', 'typename', 'virtual', 'explicit', 'friend', 'mutable',
  'restrict', '__restrict', '__restrict__',
  'typeof', '__typeof__', '__typeof',
]);

const STMT_KEYWORDS = new Set([
  'if', 'else', 'while', 'for', 'do', 'switch', 'case', 'default', 'return',
  'break', 'continue', 'goto', 'throw', 'try', 'catch', 'delete', 'new',
  'asm', '__asm__',
]);

/** Top-level keywords that never start a variable declaration. */
const NON_DECL_KEYWORDS = new Set([
  'using', 'typedef', 'static_assert', 'namespace', 'template', 'friend',
  'public', 'private', 'protected', 'operator', 'concept', 'requires',
]);

/** Tokens that end a declaration header (assignment ops, separators). */
const DECL_STOP_OPS = new Set([
  '=', ';', ',', '[',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=',
  // Shift operators are never part of a type spelling at top level (template
  // arguments are consumed by parseTemplateArgs). Without these,
  // `std::cerr << f(1) << "x";` is misread as declaring `f` with type
  // `std::cerr<<`.
  '<<', '>>',
]);

/** Assignment operators. Shared: `parseAssign` runs for every expression. */
const ASSIGN_OPS = ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='];

/**
 * Operator lists for the binary-precedence ladder. These are module-level
 * constants so parsing an expression allocates only AST nodes, not a fresh
 * array at each of the ten precedence levels.
 */
const BIN_OR = ['||'];
const BIN_AND = ['&&'];
const BIN_BITOR = ['|'];
const BIN_BITXOR = ['^'];
const BIN_BITAND = ['&'];
const BIN_EQUALITY = ['==', '!='];
const BIN_RELATIONAL = ['<', '>', '<=', '>='];
const BIN_SHIFT = ['<<', '>>'];
const BIN_ADDITIVE = ['+', '-'];
const BIN_MULTIPLICATIVE = ['*', '/', '%'];

/** Operator tokens that can start the operand after a cast. */
const CAST_EXPR_START_OPS = new Set(['(', '{', '!', '~']);

/** Operators that can never appear inside a cast type. */
const CAST_REJECT_OPS = new Set([
  '|', '^', '+', '-', '/', '%', '<<', '>>', '<', '>', '<=', '>=',
  '==', '!=', '=', '?', '.', '!', '~',
]);

/** Built-in function-style casts: `static_cast<T>(x)` and friends. */
const BUILTIN_CAST_FUNCTIONS = new Set([
  'static_cast', 'const_cast', 'reinterpret_cast', 'dynamic_cast',
]);

/** Compiler annotations that can appear before a top-level declaration. */
const TOP_LEVEL_NOISE = new Set([
  '__attribute__', '__declspec', 'asmlinkage',
  '__init', '__initdata', '__initconst', '__exit', '__exitdata',
  '__used', '__maybe_unused', '__unused', '__always_inline', 'noinline',
  '__noinline', '__weak', '__cold', '__hot', '__pure', '__noreturn',
  '__visible', '__section', 'fastcall', '__fastcall', '__noclone', '__naked',
  '__flatten', '__alias', '__no_sanitize_address', '__no_stack_protector',
  '__counted_by', '__designated_init', '__annotate', '__kprobes',
  '__ro_after_init',
]);

/** Attribute spellings with an optional parenthesised payload. */
const ATTRIBUTE_NOISE = new Set(['__attribute__', '__declspec']);

/**
 * Placeholder token for a skipped template argument list (`Foo<...>`). It must
 * be distinct from any real identifier, or a parameter named `T` in a return
 * type would be dropped along with it.
 */
const TEMPLATE_ARG_PLACEHOLDER = '\u0001TARGS\u0001';

/**
 * @param {string} src
 * @param {string|null} [filePath]
 */
export function parseCpp(src, filePath = null, opts = {}) {
  const toks = lexCpp(src);
  // Most translation units contain no compiler-annotation keywords at all, so
  // a fast source scan avoids walking (and potentially copying) the token array.
  const clean = NOISE_RE.test(src) ? stripCompilerNoise(toks) : toks;
  return new CppParser(clean, filePath, opts).parseProgram();
}

/** Identifiers that are pure compiler annotations and never affect codegen. */
const NOISE_CONVENTIONS = new Set([
  '__cdecl', '_cdecl', '__stdcall', '_stdcall', '__fastcall', '_fastcall',
  '__thiscall', '_thiscall', '__vectorcall', '_vectorcall',
  '__extension__', 'asmlinkage',
]);

/** Cheap source-level pre-check for anything `stripCompilerNoise` would touch. */
const NOISE_RE = new RegExp(
  ['__attribute__', '__declspec', ...NOISE_CONVENTIONS].join('|'),
);

/**
 * Remove GNU/MS compiler annotations from the token stream. They are not part
 * of the language the parser models, but they appear in every real-world
 * header (often in the middle of a declarator), so filtering them once is much
 * simpler and more reliable than teaching every production about them.
 *
 * `__attribute__((...))` and `__declspec(...)` are removed together with their
 * parenthesised payload; bare calling-convention keywords are removed alone.
 *
 * @param {{kind: string, value: string, line: number}[]} toks
 */
function stripCompilerNoise(toks) {
  /** @type {{kind: string, value: string, line: number}[]|null} */
  let out = null;
  const n = toks.length;
  let i = 0;
  while (i < n) {
    const t = toks[i];
    if (t.kind !== 'ident') {
      if (out !== null) out.push(t);
      i++;
      continue;
    }
    const v = t.value;
    if (v === '__attribute__' || v === '__declspec') {
      // First removed token: copy the prefix once, then keep appending.
      if (out === null) out = toks.slice(0, i);
      i++;
      if (toks[i] && toks[i].value === '(') {
        let depth = 0;
        do {
          if (toks[i].value === '(') depth++;
          else if (toks[i].value === ')') depth--;
          i++;
        } while (depth > 0 && i < n);
      }
      continue;
    }
    if (NOISE_CONVENTIONS.has(v)) {
      if (out === null) out = toks.slice(0, i);
      i++;
      // `__extension__ ({ ... })` and similar statement-expressions keep their
      // payload, so only drop the bare keyword. A following `(...)` for these
      // conventions is an attribute-style argument list and is also dropped.
      if (v !== '__extension__' && toks[i] && toks[i].value === '(') {
        let depth = 0;
        do {
          if (toks[i].value === '(') depth++;
          else if (toks[i].value === ')') depth--;
          i++;
        } while (depth > 0 && i < n);
      }
      continue;
    }
    if (out !== null) out.push(t);
    i++;
  }
  // Clean translation units (the common case) share the lexer's array instead
  // of allocating a full copy.
  return out === null ? toks : out;
}

class CppParser {
  constructor(toks, filePath, opts = {}) {
    this.toks = toks;
    this.i = 0;
    this.filePath = filePath;
    /** @type {Map<string,string>} */
    this.seedTypeAliases = opts.typeAliases || null;
    this.templateDepth = 0;
    /** Lazily built, one entry per token: index of the `>` that closes a `<`. */
    this.tplMatch = null;
    // Namespaces are flattened for codegen, but a fully-qualified spelling is
    // kept on each class so equally-named classes in different namespaces
    // (`v8::String` vs `v8::internal::String`) can be told apart.
    this.nsPrefix = '';
    // Set when any `static` local declaration is parsed. Codegen can then skip
    // the whole-AST walk that reserves persistent storage for them.
    this.hasStaticLocal = false;
    // Set when the translation unit contains a lambda. Codegen only needs to
    // walk bodies to register lambdas when one was actually parsed.
    this.hasLambda = false;
    // Per-body flags, innermost last. A function body containing a static
    // local or lambda marks its own node (and every enclosing body) so codegen
    // can skip walking bodies that cannot contain either.
    /** @type {{hasStaticLocal: boolean, hasLambda: boolean}[]} */
    this.bodyFlagStack = [];
    // File-scope `using Alias = T;` / `typedef T Alias;`. Codegen needs these
    // to resolve spellings such as `AtomicWord*` against `Atomic64*`.
    /** @type {Map<string,string>} */
    this.globalTypeAliases = new Map(this.seedTypeAliases || []);
    // File-scope alias templates: `template <class T> using A = B<T>;`. The
    // target keeps the template parameters, so codegen expands the alias after
    // binding the concrete arguments at each use site.
    /** @type {Map<string,{params:string[],packs:string[],target:string}>} */
    this.templateAliases = new Map();
    // Function-pointer typedef aliases (`typedef int (*llhttp_cb)(llhttp_t*);`).
    // Call sites through a member/variable of such a type emit an indirect
    // call, and the field type stays distinct from plain data pointers.
    /** @type {Set<string>} */
    this.globalFnPtrTypes = new Set();
    // Local class/struct definitions (`struct { ... } a, b;`) parsed inside a
    // function body. They are appended to the program's class list so the
    // object model can lay them out.
    /** @type {any[]} */
    this.localClasses = [];
    this.anonTypeCounter = 0;
  }

  /** Start collecting static-local/lambda flags for a function body. */
  pushBodyFlags() {
    this.bodyFlagStack.push({ hasStaticLocal: false, hasLambda: false });
  }

  /**
   * Attach the flags collected while parsing a function or lambda body to its
   * node and propagate them to any enclosing body.
   * @param {any} node
   */
  popBodyFlags(node) {
    const flags = this.bodyFlagStack.pop();
    if (!flags) return node;
    node.hasStaticLocal = flags.hasStaticLocal;
    node.hasLambda = flags.hasLambda;
    const parent = this.bodyFlagStack[this.bodyFlagStack.length - 1];
    if (parent) {
      if (flags.hasStaticLocal) parent.hasStaticLocal = true;
      if (flags.hasLambda) parent.hasLambda = true;
    }
    return node;
  }

  /** Record a static local in the current body and the translation unit. */
  noteStaticLocal() {
    this.hasStaticLocal = true;
    const flags = this.bodyFlagStack[this.bodyFlagStack.length - 1];
    if (flags) flags.hasStaticLocal = true;
  }

  /** Record a lambda in the current body and the translation unit. */
  noteLambda() {
    this.hasLambda = true;
    const flags = this.bodyFlagStack[this.bodyFlagStack.length - 1];
    if (flags) flags.hasLambda = true;
  }

  /** Append a parsed namespace name to the current namespace prefix. */
  pushNamespace(name) {
    const clean = String(name || '').replace(/\s*::\s*/g, '::').replace(/^::|::$/g, '');
    if (!clean) return this.nsPrefix;
    const prev = this.nsPrefix;
    this.nsPrefix = prev ? `${prev}::${clean}` : clean;
    return prev;
  }

  /** Parse `namespace [inline] name[::name...]` up to `{`/`;`. */
  parseNamespaceHead() {
    if (this.at('inline')) this.next();
    const parts = [];
    while (!this.at('{') && !this.at(';') && !this.atEof()) {
      if (this.at('::')) { this.next(); continue; }
      if (this.tok.kind === 'ident') { parts.push(this.next().value); continue; }
      // Attributes or aliases: let the caller's recovery skip the rest.
      break;
    }
    return parts.join('::');
  }

  /** Attach namespace/qualified metadata to a parsed class declaration. */
  annotateClass(cls) {
    if (!cls || cls.kind !== 'ClassDecl' || !cls.name || cls.name === 'anonymous') return cls;
    cls.namespace = this.nsPrefix || null;
    cls.qualifiedName = this.nsPrefix ? `${this.nsPrefix}::${cls.name}` : cls.name;
    return cls;
  }

  get tok() { return this.toks[this.i]; }
  peek(k = 1) { return this.toks[Math.min(this.i + k, this.toks.length - 1)]; }
  at(v) {
    const t = this.toks[this.i];
    return !!t && t.value === v && t.kind !== 'str' && t.kind !== 'char';
  }
  atKind(k) { return !!this.tok && this.tok.kind === k; }
  next() { return this.toks[this.i++]; }
  eat(v) { if (this.at(v)) { this.i++; return true; } return false; }
  expect(v) {
    if (!this.at(v)) this.fail(`expected '${v}' but got '${this.tok && this.tok.value}'`);
    return this.next();
  }
  fail(msg) {
    const line = this.tok ? this.tok.line : -1;
    const e = new Error(`C++ parse error${this.filePath ? ` (${this.filePath})` : ''}: ${msg} at line ${line}`);
    e.line = line;
    throw e;
  }
  atEof() { return !this.tok || this.tok.kind === 'eof'; }

  /** Skip a balanced group starting at the current open token. */
  skipBalanced(open, close) {
    if (!this.at(open)) return;
    let depth = 0;
    do {
      if (this.at(open)) depth++;
      else if (open === '<' && this.at('>>')) {
        // C++11: `>>` closes two nested template argument lists.
        depth -= 2;
        this.next();
        continue;
      } else if (this.at(close)) depth--;
      this.next();
    } while (depth > 0 && !this.atEof());
  }

  /**
   * Parse a template parameter list (`<typename T, class U = int, int N>`) and
   * return the parameter names. Default arguments and variadic packs are
   * tolerated; only the declared names matter for later substitution.
   * @returns {string[]}
   */
  parseTemplateParams(info = null) {
    if (!this.at('<')) return [];
    this.next();
    const names = [];
    /** Names of variadic parameters (`typename... Ts`). */
    const packs = [];
    let depth = 1;
    let part = [];
    const flush = () => {
      const eq = part.indexOf('=');
      const before = eq >= 0 ? part.slice(0, eq) : part;
      for (let i = before.length - 1; i >= 0; i--) {
        const t = before[i];
        if (/^[A-Za-z_]\w*$/.test(t) && t !== 'typename' && t !== 'class') {
          names.push(t);
          if (before.includes('...')) packs.push(t);
          break;
        }
      }
      part = [];
    };
    while (!this.atEof() && depth > 0) {
      if (this.at('<')) { depth++; part.push(this.next().value); continue; }
      if (this.at('>>')) {
        this.next();
        depth--;
        if (depth === 0) { flush(); break; }
        part.push('>');
        depth--;
        if (depth === 0) { flush(); break; }
        part.push('>');
        continue;
      }
      if (this.at('>')) {
        depth--;
        this.next();
        if (depth === 0) { flush(); break; }
        part.push('>');
        continue;
      }
      if (this.at(',') && depth === 1) { this.next(); flush(); continue; }
      part.push(this.next().value);
    }
    if (info) info.packs = packs;
    return names;
  }

  /**
   * Index of the `>`/`>>` token that closes the `<` at `start`, or -1 when it
   * never closes. Built lazily in one pass: real-world headers contain many
   * comparison `<` tokens, and scanning forward from each one is quadratic.
   * @param {number} start
   * @returns {number}
   */
  templateArgsEnd(start) {
    let match = this.tplMatch;
    if (match === null) {
      const toks = this.toks;
      const n = toks.length;
      match = new Int32Array(n);
      match.fill(-1);
      /** @type {number[]} */
      const stack = [];
      for (let i = 0; i < n; i++) {
        const t = toks[i];
        // `at()` ignores literals whose decoded value happens to be `<`.
        if (t.kind === 'str' || t.kind === 'char') continue;
        const v = t.value;
        if (v === '<') stack.push(i);
        else if (v === '>') {
          const open = stack.pop();
          if (open !== undefined) match[open] = i;
        } else if (v === '>>') {
          const a = stack.pop();
          if (a !== undefined) match[a] = i;
          const b = stack.pop();
          if (b !== undefined) match[b] = i;
        }
      }
      this.tplMatch = match;
    }
    return match[start];
  }

  /**
   * Heuristic check that tokens between `<` and its matching `>` can plausibly
   * be template arguments. `templateArgsEnd` only matches brackets, so an
   * expression like `amount < 127) ... >>` can otherwise masquerade as a
   * template-id and swallow the rest of a statement.
   * @param {number} start index of `<`
   * @param {number} close index of the matching `>`
   */
  templateArgsLookValid(start, close) {
    if (close < 0) return false;
    for (let i = start + 1; i < close; i++) {
      const t = this.toks[i];
      if (!t) return false;
      if (t.kind === 'str' || t.kind === 'char') continue;
      switch (t.value) {
        case ';': case '{': case '}': case ')': case '=':
        case 'if': case 'else': case 'return': case 'while': case 'for':
        case 'switch': case 'break': case 'continue': case 'new': case 'delete':
          return false;
        default:
          break;
      }
    }
    return true;
  }

  /** Parse template arguments like <Type1, Type2, ...> and return the string representation. */  parseTemplateArgs() {
    if (!this.at('<')) return '';
    this.next(); // consume '<'
    const args = [];
    let depth = 1;
    let currentArg = [];
    
    while (!this.atEof() && depth > 0) {
      if (this.at('<')) {
        depth++;
        currentArg.push(this.next().value);
      } else if (this.at('>>')) {
        // Handle >> as two > tokens (C++11 and later)
        this.next(); // consume '>>'
        // First >
        depth--;
        if (depth > 0) currentArg.push('>');
        else {
          args.push(currentArg.join('').trim());
          break;
        }
        // Second >
        depth--;
        if (depth > 0) currentArg.push('>');
        else {
          args.push(currentArg.join('').trim());
          break;
        }
      } else if (this.at('>')) {
        depth--;
        if (depth > 0) currentArg.push(this.next().value);
        else {
          this.next(); // consume final '>'
          args.push(currentArg.join('').trim());
          break;
        }
      } else if (this.at(',') && depth === 1) {
        args.push(currentArg.join('').trim());
        currentArg = [];
        this.next(); // consume ','
      } else {
        currentArg.push(this.next().value);
      }
    }
    
    return '<' + args.join(', ') + '>';
  }

  /** Skip a preprocessor directive line (#include, #define, ...). */
  skipDirective() {
    // lexer drops '#' as an op and keeps the directive name as ident
    if (this.at('#')) this.next();
    while (!this.atEof() && this.tok.line === this.toks[this.i - 1]?.line && this.tok.value !== '\n') {
      // token line tracking: consume until line changes
      const line = this.tok.line;
      while (!this.atEof() && this.tok.line === line) this.next();
      break;
    }
  }

  parseProgram() {
    const functions = [];
    const classes = [];
    const fields = [];
    while (!this.atEof()) {
      if (this.at(';')) { this.next(); continue; }
      if (this.at('#')) { this.skipDirective(); continue; }
      if (this.at('namespace')) {
        this.next();
        const nsName = this.parseNamespaceHead();
        if (this.eat('{')) {
          // parse inside namespace as program body
          const prevPrefix = this.pushNamespace(nsName);
          const inner = this.parseProgramBody();
          this.nsPrefix = prevPrefix;
          functions.push(...inner.functions);
          classes.push(...inner.classes);
          fields.push(...inner.fields);
          this.eat('}');
        } else {
          while (!this.at(';') && !this.atEof()) this.next();
        }
        continue;
      }
      if (this.at('asm') || this.at('__asm__')) {
        this.next();
        while (!this.at(';') && !this.at('{') && !this.atEof()) {
          if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
          if (this.at('{')) { this.skipBalanced('{', '}'); break; }
          this.next();
        }
        if (this.at(';')) this.next();
        continue;
      }
      if (this.at('extern') && this.peek().kind === 'str') {
        this.next(); // extern
        this.next(); // "C"
        if (this.eat('{')) {
          const inner = this.parseProgramBody();
          functions.push(...inner.functions);
          classes.push(...inner.classes);
          fields.push(...inner.fields);
          this.eat('}');
        }
        continue;
      }
      const before = this.i;
      try {
        this.parseTopLevel(functions, classes, fields);
      } catch (e) {
        // Permissive recovery: skip one token and keep going.
        if (this.i <= before) this.next();
      }
    }
    return {
      kind: 'Program', functions, classes: [...classes, ...this.localClasses], fields,
      typeAliases: this.globalTypeAliases,
      fnPtrTypes: this.globalFnPtrTypes,
      templateAliases: this.templateAliases,
      hasStaticLocal: this.hasStaticLocal,
      hasLambda: this.hasLambda,
    };
  }

  parseProgramBody() {
    const functions = [], classes = [], fields = [];
    while (!this.atEof() && !this.at('}')) {
      if (this.at(';')) { this.next(); continue; }
      if (this.at('#')) { this.skipDirective(); continue; }
      if (this.at('namespace')) {
        this.next();
        const nsName = this.parseNamespaceHead();
        if (this.eat('{')) {
          const prevPrefix = this.pushNamespace(nsName);
          const inner = this.parseProgramBody();
          this.nsPrefix = prevPrefix;
          functions.push(...inner.functions);
          classes.push(...inner.classes);
          fields.push(...inner.fields);
          this.eat('}');
        } else {
          while (!this.at(';') && !this.atEof()) this.next();
        }
        continue;
      }
      if (this.at('asm') || this.at('__asm__')) {
        this.next();
        while (!this.at(';') && !this.at('{') && !this.atEof()) {
          if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
          if (this.at('{')) { this.skipBalanced('{', '}'); break; }
          this.next();
        }
        if (this.at(';')) this.next();
        continue;
      }
      // `extern "C" { ... }`: parse the block as ordinary top-level code.
      // Without this the trailing `{}` makes skipDeclaration() swallow the
      // whole linkage block, silently dropping every declaration inside it.
      if (this.at('extern') && this.peek().kind === 'str') {
        this.next(); // extern
        this.next(); // "C"
        if (this.eat('{')) {
          const inner = this.parseProgramBody();
          functions.push(...inner.functions);
          classes.push(...inner.classes);
          fields.push(...inner.fields);
          this.eat('}');
        }
        // A declaration form (`extern "C" void f();`) falls through into the
        // normal top-level dispatch below.
        continue;
      }
      const before = this.i;
      try {
        this.parseTopLevel(functions, classes, fields);
      } catch (e) {
        if (debug('DEBUG_PARSE')) {
          process.stderr.write(`parseTopLevel skipped at line ${this.tok && this.tok.line}: ${e && e.message}\n`);
          if (e && e.stack) process.stderr.write(`${e.stack}\n`);
        }
        if (this.i <= before) this.next();
      }
    }
    return { functions, classes, fields };
  }

  parseTopLevel(functions, classes, fields) {
    const startI = this.i;
    // `_Pragma("...")` is an operator, not a declaration; it has no trailing
    // semicolon. Skipping to the next semicolon would swallow the following
    // declaration (simdjson puts one directly before its size constants).
    if (this.at('_Pragma') || this.at('__pragma')) {
      this.next();
      if (this.at('(')) this.skipBalanced('(', ')');
      return;
    }
    // File-scope type aliases are not declarations of storage, but overload
    // resolution needs to see through them.
    if (this.at('using') || this.at('typedef')) {
      const alias = this.parseUsingStatement();
      if (alias && alias.kind === 'using') {
        this.globalTypeAliases.set(alias.alias, alias.target);
      } else if (alias && alias.kind === 'class') {
        // `typedef enum { ... } Name;` defines a named type whose enumerators
        // are visible at namespace scope.
        classes.push(alias.cls);
      }
      return;
    }
    // skip common gcc attributes/qualifiers at top level
    while (this.tok.kind === 'ident' && TOP_LEVEL_NOISE.has(this.tok.value)) {
      this.next();
      if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
      continue;
    }
    // template<...>, possibly nested for out-of-class member templates:
    //   template <typename T> template <int N> void Class<T>::method() {}
    let templateParams = null;
    let templateParamPacks = null;
    while (this.at('template')) {
      this.next();
      const tpInfo = {};
      const tparams = this.at('<') ? this.parseTemplateParams(tpInfo) : [];
      if (tparams && tparams.length) {
        templateParams = (templateParams || []).concat(tparams);
        templateParamPacks = (templateParamPacks || []).concat(tpInfo.packs || []);
      }
      // skip attributes after template params
      while (this.tok.kind === 'ident' && ATTRIBUTE_NOISE.has(this.tok.value)) {
        this.next();
        if (this.at('(')) this.skipBalanced('(', ')');
      }
      // C++20 requires-clause: `template <typename T> requires(...) ...`.
      while (this.at('requires')) {
        this.next();
        if (this.at('(')) this.skipBalanced('(', ')');
        else if (this.at('{')) this.skipBalanced('{', '}');
      }
    }
    if (this.at('class') || this.at('struct') || this.at('union') || this.at('enum')) {
      const cls = this.parseClass();
      if (cls) {
        if (templateParams) cls.templateParams = templateParams;
        if (templateParamPacks && templateParamPacks.length) {
          cls.templateParamPacks = templateParamPacks;
        }
        classes.push(cls);
        // A definition may declare variables after the closing brace:
        // `struct { int x, y; } pt = { 1, 2 };` or `struct S {...} s;`.
        // parseClass() consumes a trailing `;` only when there is no
        // declarator, so a `}` before the current identifier means the name
        // belongs to this definition.
        const hasDeclarator = this.tok.kind === 'ident' &&
          this.tok.value !== ';' && this.tok.value !== '}' &&
          this.toks[this.i - 1]?.value !== ';';
        if (hasDeclarator) {
          let typeName = cls.name;
          if (!typeName || typeName === 'anonymous') {
            typeName = `__anon_${cls.keyword || 'struct'}_` +
              `${this.tok.line}_${this.anonTypeCounter++}`;
            cls.name = typeName;
          }
          for (;;) {
            if (this.tok.kind !== 'ident') break;
            const line = this.tok.line;
            const name = this.next().value;
            let isArray = false;
            let multiDim = false;
            const arrayDims = [];
            if (this.at('[')) {
              isArray = true;
              while (this.at('[')) {
                this.next();
                const dim = this.at(']') ? null : this.parseExpr();
                this.expect(']');
                arrayDims.push(dim);
              }
              multiDim = arrayDims.length > 1;
            }
            let init = null;
            if (this.eat('=')) init = this.parseArgExpr();
            else if (!isArray && this.at('{')) init = this.parseBraceInit();
            fields.push({
              kind: 'vardecl', name, type: typeName, rawType: typeName,
              init,
              isArray: isArray || undefined,
              multiDim: multiDim || undefined,
              arrayDims: arrayDims.length ? arrayDims : undefined,
              arraySize: arrayDims[0] || undefined,
              line,
              isGlobal: true,
            });
            if (!this.eat(',')) break;
          }
          this.eat(';');
          return;
        }
        return;
      }
      this.i = startI + 1;
      return;
    }
    // skip attributes again if any
    while (this.tok.kind === 'ident' && TOP_LEVEL_NOISE.has(this.tok.value)) {
      this.next();
      if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
    }
    // Alias template: `template <class T> using A = B<T>;`. The template
    // parameters stay symbolic; codegen substitutes them at each use.
    if (templateParams && (this.at('using') || this.at('typedef'))) {
      const alias = this.parseUsingStatement();
      if (alias && alias.kind === 'using') {
        this.templateAliases.set(alias.alias, {
          params: templateParams,
          packs: templateParamPacks || [],
          target: alias.target,
        });
      }
      return;
    }
    // A function definition or declaration: [type] name ( ... ) { ... } | ;
    const declStart = this.i;
    const fn = this.tryParseFunction();
    if (fn && !fn.body && this.paramsLookLikeExpressions(fn.params, classes, fields)) {
      // `Type name(expr, ...);` was parsed as a prototype whose "parameter
      // types" are actually constructor arguments. Rewind and read it as a
      // global variable with a constructor initializer.
      this.i = declStart;
    } else if (fn) {
      if (templateParams) fn.templateParams = templateParams;
      if (templateParamPacks && templateParamPacks.length) {
        fn.templateParamPacks = templateParamPacks;
      }
      if (fn.body) functions.push(fn);
      else fields.push(fn); // prototype -> field-ish, ignore
      return;
    }
    // Otherwise try a global variable declaration (`int g = 10;`,
    // `long long table[8];`). Everything else is skipped.
    const globalDecl = this.tryParseGlobalDecl();
    if (globalDecl) {
      const list = globalDecl.kind === 'vardeclGroup' ? globalDecl.decls : [globalDecl];
      for (const d of list) {
        if (!d || d.kind !== 'vardecl') continue;
        fields.push(templateParams
          ? {
            ...d, isGlobal: true, templateParams,
            ...(templateParamPacks && templateParamPacks.length
              ? { templateParamPacks } : {}),
          }
          : { ...d, isGlobal: true });
      }
      return;
    }
    this.skipDeclaration();
  }

  /**
   * Decide whether a bodiless `Type name(...)` candidate is really a global
   * variable with a constructor call. This is the classic C++ ambiguity; the
   * parser resolves it from what it has already seen: arguments that are enum
   * enumerators or previously declared globals are values, not parameter
   * types, so the declaration cannot be a function prototype.
   * @param {any[]} params @param {any[]} classes @param {any[]} fields
   */
  paramsLookLikeExpressions(params, classes, fields) {
    for (const p of params || []) {
      const type = String(p && p.type || '').trim();
      // Not a type at all (`1`, `"x"`, `a + b`).
      if (!/^[A-Za-z_]/.test(type)) return true;
      // A qualified value (`E::A`) is left behind as `E::` by parseParams.
      if (/::\s*$/.test(type)) return true;
      // A bare identifier that names a known value cannot be a type.
      if (/^[A-Za-z_]\w*$/.test(type)) {
        for (const c of classes || []) {
          if (!c || c.keyword !== 'enum') continue;
          for (const m of c.members || []) {
            if (m && m.kind === 'enumerator' && m.name === type) return true;
          }
        }
        for (const f of fields || []) {
          if (f && f.kind === 'vardecl' && f.name === type) return true;
        }
      }
    }
    return false;
  }

  /**
   * Parse a top-level variable declaration. Returns null for directives such
   * as `using namespace ...` that share the `type name` shape.
   * @returns {any|null}
   */
  tryParseGlobalDecl() {
    const t = this.tok;
    if (t.kind !== 'ident') return null;
    if (NON_DECL_KEYWORDS.has(t.value)) return null;
    return this.tryParseLocalDecl(true);
  }

  skipDeclaration() {
    const startI = this.i;
    // skip attributes
    while (!this.atEof()) {
      if (this.tok.kind === 'ident' && (this.tok.value === '__attribute__' || this.tok.value === '__declspec')) {
        this.next();
        if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
        continue;
      }
      break;
    }
    let depth = 0;
    while (!this.atEof()) {
      if (this.at('{')) { this.skipBalanced('{', '}'); if (depth === 0) return; continue; }
      if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
      if (this.at('[')) { this.skipBalanced('[', ']'); continue; }
      if (this.at(';')) { this.next(); return; }
      if (this.at('}')) { this.i = Math.max(startI + 1, this.i); return; }
      this.next();
    }
  }

  parseClass() {
    const kw = this.next().value; // class/struct/union/enum

    // Scoped enums: `enum class Name` / `enum struct Name`.
    let enumScoped = false;
    if (kw === 'enum' && (this.at('class') || this.at('struct'))) { enumScoped = true; this.next(); }

    // Skip macros/attributes between class keyword and class name
    // Common patterns: class SK_API ClassName, class __attribute__(...) ClassName
    while (!this.atEof()) {
      if (this.tok.kind !== 'ident') break;
      
      // Handle __attribute__((...)) or __declspec(...)
      if (this.tok.value === '__attribute__' || this.tok.value === '__declspec') {
        this.next();
        if (this.at('(')) this.skipBalanced('(', ')');
        continue;
      }
      
      // All-caps identifiers are likely visibility macros (SK_API, ...) when
      // they are followed by the real class name. Single-letter names (A, B,
      // C, T) are legitimate class names and must not be swallowed.
      if (
        this.tok.value.length >= 2 &&
        /^[A-Z][A-Z0-9_]*$/.test(this.tok.value) &&
        this.peek().kind === 'ident' &&
        this.peek().value !== 'final'
      ) {
        this.next();
        continue;
      }
      
      break;
    }
    
    // Now parse the actual class name
    let name = '';
    if (this.tok.kind === 'ident') name = this.next().value;
    while (this.at('::')) { this.next(); if (this.tok.kind === 'ident') name += '::' + this.next().value; }

    // Class template specialization-id: `struct P<T*>`, `struct P<int>`.
    // Keep the pattern so codegen can choose between the primary template and
    // partial specializations instead of letting the last one win.
    let specializationArgs = null;
    if (this.at('<')) {
      specializationArgs = splitTemplateArgs(this.parseTemplateArgs());
    }

    // `class X final : public Y` — `final`/`sealed` appear before the base
    // clause and must not make the parser skip the base list.
    while (this.at('final') || this.at('sealed')) this.next();
    
    // Parse base class specifications (e.g., : public Base, protected Other)
    const bases = [];
    if (kw === 'enum' && this.at(':')) {
      // Enums may declare an underlying type; it does not participate in the
      // object layout (all enum values are integers here).
      while (!this.at('{') && !this.at(';') && !this.atEof()) this.next();
    }
    if (this.at(':')) {
      this.next(); // consume ':'
      while (!this.at('{') && !this.at(';') && !this.atEof()) {
        // Parse access specifier
        let access = 'private'; // default for class
        if (kw === 'struct') access = 'public'; // default for struct
        if (this.at('public') || this.at('protected') || this.at('private')) {
          access = this.next().value;
        }
        // Parse base class name
        if (this.at('::')) this.next();
        if (this.tok.kind === 'ident') {
          let baseName = this.next().value;
          while (this.at('::')) {
            this.next();
            if (this.tok.kind === 'ident') baseName += '::' + this.next().value;
          }
          // Keep template arguments: `Base<T>` must stay distinct from `Base`.
          if (this.at('<')) baseName += this.parseTemplateArgs();
          bases.push({ name: baseName, access });
        }
        // Skip comma if more bases
        if (this.at(',')) this.next();
        else break;
      }
    }
    
    // Skip any remaining attributes until {
    while (!this.at('{') && !this.at(';') && !this.atEof()) this.next();
    if (!this.eat('{')) return null;
    if (kw === 'enum') {
      // Enumerators are compile-time integer constants. Keep the value
      // expression so references to earlier enumerators and simple constant
      // expressions resolve in codegen.
      const members = [];
      while (!this.at('}') && !this.atEof()) {
        if (this.tok.kind !== 'ident') { this.next(); continue; }
        const ename = this.next().value;
        let value = null;
        if (this.eat('=')) value = this.parseArgExpr();
        members.push({ kind: 'enumerator', name: ename, value });
        if (!this.eat(',')) {
          while (!this.at('}') && !this.atEof() && !this.at(',')) this.next();
          this.eat(',');
        }
      }
      this.eat('}');
      if (this.at(';')) this.next();
      return this.annotateClass({ kind: 'ClassDecl', name: name || 'anonymous', keyword: 'enum', scoped: enumScoped, bases: [], members });
    }
    const members = [];
    while (!this.at('}') && !this.atEof()) {
      const before = this.i;
      try {
        if (this.at('public') || this.at('private') || this.at('protected')) {
          this.next(); this.eat(':'); continue;
        }
        if (this.at(';')) { this.next(); continue; }
        // Friend declarations and type aliases are not data members. A friend
        // function may be *defined* inline (`friend bool operator==(A, A) {
        // ... }`); its closing brace must not terminate the class body.
        if (this.at('friend')) {
          while (!this.atEof()) {
            if (this.at(';')) { this.next(); break; }
            if (this.at('{')) {
              this.skipBalanced('{', '}');
              this.eat(';');
              break;
            }
            if (this.at('}')) break;
            this.next();
          }
          continue;
        }
        if (this.at('using') || this.at('typedef')) {
          this.skipUntil(';', '}');
          this.eat(';');
          continue;
        }
        // Parse the template prefix and attach the parameters to the following
        // member. A following `friend` (no member) falls through to
        // skipDeclaration. Nested `template<...> template<...>` prefixes are
        // merged (out-of-class member templates, C++11+).
        if (this.at('template')) {
          let tparams = null;
          let tparamPacks = null;
          while (this.at('template')) {
            this.next();
            const tpInfo = {};
            const next = this.at('<') ? this.parseTemplateParams(tpInfo) : [];
            if (next && next.length) {
              tparams = (tparams || []).concat(next);
              tparamPacks = (tparamPacks || []).concat(tpInfo.packs || []);
            }
          }
          if (this.at('class') || this.at('struct') || this.at('union') || this.at('enum')) {
            const nested = this.parseClass();
            if (nested) {
              nested.templateParams = tparams;
              if (tparamPacks && tparamPacks.length) {
                nested.templateParamPacks = tparamPacks;
              }
              members.push(nested);
            }
            continue;
          }
          const tfn = this.tryParseFunction(name);
          if (tfn) {
            tfn.templateParams = tparams;
            if (tparamPacks && tparamPacks.length) {
              tfn.templateParamPacks = tparamPacks;
            }
            if (tfn.kind === 'function' && name) tfn.owner = name;
            members.push(tfn);
            continue;
          }
          this.skipDeclaration();
          continue;
        }
        if (this.at('class') || this.at('struct') || this.at('union') || this.at('enum')) {
          // Only a real definition is a nested member. `struct A* next;` is a
          // field whose type is an elaborated class name, and `struct A;` is a
          // forward declaration, so both must fall through instead of being
          // swallowed by parseClass.
          let k = 1;
          if (this.at('enum') &&
              (this.peek(1).value === 'class' || this.peek(1).value === 'struct')) k = 2;
          let isDef = false;
          if (this.peek(k).value === '{') isDef = true;
          else if (this.peek(k).kind === 'ident' &&
                   (this.peek(k + 1).value === '{' || this.peek(k + 1).value === ':')) {
            isDef = true;
          } else if (this.peek(k).kind === 'ident' && this.peek(k + 1).value === '<') {
            const end = this.templateArgsEnd(this.i + k + 1);
            isDef = end > 0 &&
              (this.toks[end + 1]?.value === '{' || this.toks[end + 1]?.value === ':');
          }
          if (isDef) {
            const nested = this.parseClass();
            if (nested) {
              // `union { ... } name;` defines an unnamed union and one field of
              // that type. Keep both: the nested type is addressable by the
              // declarator name and the field occupies storage in the parent.
              if ((!nested.name || nested.name === 'anonymous') &&
                  this.tok.kind === 'ident' && this.tok.value !== ';' &&
                  // parseClass() already consumes a trailing `;`. If that is
                  // the token before us, this was a bare `union { ... };` with
                  // no declarator, so the current identifier belongs to the
                  // next member rather than naming this aggregate.
                  this.toks[this.i - 1]?.value !== ';') {
                const declName = this.tok.value;
                nested.name = declName;
                members.push(nested);
                const field = {
                  kind: 'field', name: declName, type: declName,
                  rawType: declName, line: nested.line,
                };
                if (this.at('[')) {
                  // Arrays of anonymous aggregates are rare; keep the extent
                  // so layout reserves the right storage.
                  this.next();
                  if (this.tok.kind === 'num') {
                    field.isArray = true;
                    field.arraySize = this.tok.value;
                  }
                  this.skipBalanced('[', ']');
                }
                members.push(field);
                if (this.at(';')) this.next();
                continue;
              }
              members.push(nested);
            }
            continue;
          }
          if (this.peek(k).kind === 'ident' && this.peek(k + 1).value === ';') {
            this.skipUntil(';', '}');
            this.eat(';');
            continue;
          }
        }
        // Destructor: virtual ~ClassName() { body } or ~ClassName() { body }
        // Check for destructor BEFORE tryParseFunction
        let isVirtual = false;
        if (this.at('virtual')) {
          isVirtual = true;
          this.next();
        }
        
        if (this.at('~')) {
          this.next(); // consume '~'
          if (this.tok.kind === 'ident' && this.tok.value === name) {
            this.next();
            if (this.at('(')) {
              const params = this.parseParams();
              if (params) {
                // Check for override, final, const after parameter list
                let isOverride = false;
                let isFinal = false;
                let isConst = false;
                while (!this.at('{') && !this.at(';') && !this.atEof()) {
                  if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
                  if (this.at('override')) { isOverride = true; this.next(); continue; }
                  if (this.at('final')) { isFinal = true; this.next(); continue; }
                  if (this.at('const')) { isConst = true; this.next(); continue; }
                  this.next();
                }
                
                // Handle both declaration (;) and definition ({...})
                let body = null;
                let decl = false;
                if (this.eat(';')) {
                  decl = true;
                } else if (this.at('{')) {
                  this.pushBodyFlags();
                  body = this.parseBlock();
                }
                
                if (body || decl) {
                  const fn = { kind: 'function', name: '~' + name, params, retType: 'void', body, decl, mods: [], line: this.tok.line, isDestructor: true, owner: name };
                  if (params.variadic) fn.variadic = true;
                  if (body) this.popBodyFlags(fn);
                  if (isVirtual) fn.isVirtual = true;
                  if (isOverride) fn.isOverride = true;
                  if (isFinal) fn.isFinal = true;
                  if (isConst) fn.isConst = true;
                  members.push(fn);
                  continue;
                }
              }
            }
          }
        } else if (isVirtual) {
          // We saw 'virtual' but no '~', so this isn't a destructor
          // We need to backtrack
          this.i -= 1; // put 'virtual' back
          isVirtual = false;
        }
        
        // `normalizeType()` strips specifiers, so remember them before parsing.
        const looksStatic = this.at('static') || this.at('constexpr');
        const fn = this.tryParseFunction(name);
        if (fn) {
          if (fn.kind === 'function' && name) fn.owner = name;
          members.push(fn);
          continue;
        }
        // Bitfields: `unsigned flags : 3;`. The backend stores each field in
        // its own word; the width is retained for masking/truncation.
        const bf = this.tryParseBitfield();
        if (bf) {
          members.push(...bf);
          continue;
        }
        // field: type name[, name...] [= init] ; (reuse the local decl heuristic)
        const field = this.tryParseLocalDecl();
        const fieldDecls = field
          ? (field.kind === 'vardeclGroup' ? field.decls : field.kind === 'vardecl' ? [field] : [])
          : [];
        if (fieldDecls.length) {
          // Static / constexpr data members do not occupy per-instance space.
          const isStatic = looksStatic ||
            fieldDecls.some((d) => d.isStatic ||
              /\b(?:static|constexpr)\b/.test(d.type || ''));
          for (const d of fieldDecls) {
            let ftype = d.type || 'int';
            if (isStatic) {
              ftype = ftype.replace(/^(?:static|inline|constexpr|mutable)\s+/, '').trim();
            }
            const field = { kind: 'field', name: d.name, type: ftype, rawType: d.rawType || ftype, init: d.init, isStatic };
            // Fixed-size member arrays (`T arr[N]`) keep their shape so the
            // backend can allocate and index them instead of treating the
            // field as a single scalar pointer.
            if (d.isArray) {
              field.isArray = true;
              field.arraySize = d.arraySize;
              if (d.arrayDims) field.arrayDims = d.arrayDims;
              if (d.multiDim) field.multiDim = true;
            }
            members.push(field);
          }
          continue;
        }
        this.skipUntil(';', '}');
        if (this.at(';')) this.next();
        else if (!this.at('}') && !this.atEof()) this.next();
      } catch (e) {
        if (this.i <= before) this.next();
      }
    }
    this.eat('}');
    if (this.at(';')) this.next();
    return this.annotateClass({ kind: 'ClassDecl', name: name || 'anonymous', keyword: kw, bases, members, isUnion: kw === 'union' || undefined, specializationArgs });
  }

  /**
   * Parse one or more bitfield declarators: `unsigned a : 3, b : 5;`.
   * Anonymous padding bitfields (`unsigned : 3;`) are skipped.
   * @returns {any[]|null}
   */
  tryParseBitfield() {
    const startI = this.i;
    const parts = [];
    while (!this.atEof()) {
      if (this.at(';') || this.at('{') || this.at('}') || this.at('(') ||
          this.at('=') || this.at(',')) {
        this.i = startI;
        return null;
      }
      if (this.at(':')) break;
      parts.push(this.next().value);
      if (parts.length > 8) { this.i = startI; return null; }
    }
    if (!this.at(':') || parts.length < 2) { this.i = startI; return null; }
    const firstName = parts[parts.length - 1];
    if (!/^[A-Za-z_]\w*$/.test(firstName)) { this.i = startI; return null; }
    const rawType = parts.slice(0, -1).join(' ').trim();
    const type = normalizeType(rawType);
    const out = [];
    let curName = firstName;
    for (;;) {
      this.expect(':');
      let widthExpr = null;
      try { widthExpr = this.parseArgExpr(); } catch { widthExpr = null; }
      out.push({ kind: 'field', name: curName, type, rawType, bitWidth: widthExpr, isBitfield: true });
      if (!this.eat(',')) break;
      // Another declarator: `name : width` (the type is shared).
      if (this.tok.kind !== 'ident') { this.i = startI; return null; }
      curName = this.next().value;
    }
    this.eat(';');
    return out;
  }

  /** Try to parse `ret name(params) [const] { body }` or `... ;` */
  tryParseFunction(className = null) {
    const startI = this.i;

    // Leading C++ attributes: [[nodiscard]], [[deprecated]], ...
    while (this.at('[') && this.peek().value === '[') this.skipBalanced('[', ']');

    // Member-function specifiers that may precede the return type.
    let isVirtual = false;
    let isStatic = false;
    for (;;) {
      if (this.at('virtual')) { isVirtual = true; this.next(); continue; }
      if (this.at('static')) { isStatic = true; this.next(); continue; }
      if (this.at('inline') || this.at('constexpr') || this.at('explicit') || this.at('mutable')) {
        this.next();
        continue;
      }
      break;
    }

    // gather return type tokens until '(' of the parameter list
    const typeParts = [];
    while (!this.atEof()) {
      if (this.at(';') || this.at('{') || this.at('}')) { this.i = startI; return null; }
      if (this.at('(')) break;
      // `=` normally starts a variable initializer, but it is part of the
      // operator name in `Type& operator=(...)`.
      if (this.at('=') && !typeParts.includes('operator')) { this.i = startI; return null; }
      if (this.at('<')) {
        // After the `operator` keyword, `<` is the operator symbol itself
        // (`operator<`, `operator<=`, `operator<<`), not a template argument
        // list. Treating it as one swallows the following declarations.
        if (typeParts.includes('operator')) {
          typeParts.push(this.next().value);
          continue;
        }
        this.skipBalanced('<', '>'); typeParts.push(TEMPLATE_ARG_PLACEHOLDER); continue;
      }
      if (this.at('[')) {
        // `[[attribute]]` is not an array declarator.
        const isAttribute = this.peek().value === '[';
        this.skipBalanced('[', ']');
        if (!isAttribute) typeParts.push('[]');
        continue;
      }
      const t = this.next();
      typeParts.push(t.value);
    }
    if (!this.at('(')) { this.i = startI; return null; }
    // The identifier before '(' is the function name (unless it's a call).
    // Ensure we saw at least one type-ish token before the name.
    if (typeParts.length < 1) { this.i = startI; return null; }

    // Operator overloads: `Ret operator<symbol>(params)`. The symbol may be a
    // reserved token (+, =, ==, [], ...), so it cannot be treated as a name.
    const opIdx = typeParts.indexOf('operator');
    let name;
    let retType;
    let isConstructor = false;
    let isDestructor = false;
    let owner = null;
    // Out-of-class destructor: `Class::~Class(...)` and the template spelling
    // `Class<T>::~Class(...)`. The tilde cannot be part of a function name, so
    // it needs its own path; otherwise the owner is lost and the body cannot
    // resolve implicit member accesses.
    const tildeIdx = typeParts.lastIndexOf('~');
    if (tildeIdx >= 2 && tildeIdx === typeParts.length - 2 &&
        typeParts[tildeIdx - 1] === '::' &&
        /^[A-Za-z_]\w*$/.test(typeParts[tildeIdx + 1] || '')) {
      let end = tildeIdx - 2;
      if (typeParts[end] === TEMPLATE_ARG_PLACEHOLDER && end >= 1) end -= 1;
      owner = typeParts[end];
      let start = end;
      while (start >= 2 && typeParts[start - 1] === '::') start -= 2;
      name = '~' + typeParts[tildeIdx + 1];
      retType = 'void';
      isDestructor = true;
    } else if (opIdx >= 0) {
      name = 'operator' + typeParts.slice(opIdx + 1).join('');
      // Out-of-class operator definition: `Ret Class::operator...(...)`. The
      // qualifier sits immediately before the `operator` keyword and is the
      // owner, not part of the return type.
      let retParts = typeParts.slice(0, opIdx);
      if (opIdx >= 2 && typeParts[opIdx - 1] === '::') {
        let end = opIdx - 2;
        if (typeParts[end] === TEMPLATE_ARG_PLACEHOLDER && end >= 1) end -= 1;
        owner = typeParts[end];
        let start = end;
        while (start >= 2 && typeParts[start - 1] === '::') start -= 2;
        retParts = typeParts.slice(0, start);
      }
      // `operator()(params)`: the first `(...)` is the operator symbol itself,
      // not the parameter list. Consume it and name the function `operator()`.
      if (name === 'operator' && this.at('(')) {
        let depth = 0;
        let j = this.i;
        for (; j < this.toks.length; j++) {
          const v = this.toks[j].value;
          if (v === '(') depth++;
          else if (v === ')') { depth--; if (depth === 0) break; }
        }
        if (this.toks[j + 1] && this.toks[j + 1].value === '(') {
          this.i = j + 1;
          name = 'operator()';
        }
      }
      retType = normalizeType(retParts.filter((p) => p !== TEMPLATE_ARG_PLACEHOLDER).join(' ')) || 'void';
    } else {
      // Out-of-class definition: `Ret Class::method(...)` (possibly namespace
      // qualified). The qualifier is the token chain ending just before the
      // function name, so `std::string name(...)` is not a method.
      let retParts = typeParts.slice(0, -1);
      if (typeParts.length >= 3 && typeParts[typeParts.length - 2] === '::') {
        let end = typeParts.length - 3;
        // A template argument list is compressed to the placeholder, so
        // `Class<T>::method` looks like [..., 'Class', <placeholder>, '::', 'method'];
        // the owner is the token before the placeholder.
        if (typeParts[end] === TEMPLATE_ARG_PLACEHOLDER && end >= 1) end -= 1;
        owner = typeParts[end];
        let start = end;
        while (start >= 2 && typeParts[start - 1] === '::') start -= 2;
        retParts = typeParts.slice(0, start);
      }

      name = typeParts[typeParts.length - 1];
      if (!/^[A-Za-z_]\w*$/.test(name)) { this.i = startI; return null; }

      // Constructor: name matches class name and no return type
      isConstructor = (!!className && name === className && typeParts.length === 1) ||
        (!className && !!owner && name === owner && retParts.length === 0);
      if (!isConstructor && retParts.length < 1) { this.i = startI; return null; }

      retType = isConstructor ? 'void' : (retParts.filter((p) => p !== TEMPLATE_ARG_PLACEHOLDER).join(' ') || 'int');
    }
    const params = this.parseParams();
    if (!params) { this.i = startI; return null; }

    // Constructor initializer list: `: Base(x), field(y) { ... }`. Capture it
    // instead of discarding the tokens; codegen lowers the base constructor
    // call and the member writes before the body.
    /** @type {{name:string, args:any[], init?:any}[]} */
    const ctorInits = [];
    if (this.at(':')) {
      this.next();
      while (!this.at('{') && !this.at(';') && !this.atEof()) {
        let name = '';
        while (this.tok.kind === 'ident' || this.tok.value === '::') {
          name += this.tok.value;
          this.next();
        }
        if (!name) break;
        if (this.at('(')) {
          ctorInits.push({ name, args: this.parseArgs() });
        } else if (this.at('{')) {
          ctorInits.push({ name, args: [], init: this.parseBraceInit() });
        } else {
          break;
        }
        if (this.eat(',')) continue;
        break;
      }
    }

    // Check for override, final, const, noexcept, etc. after parameter list
    let isOverride = false;
    let isFinal = false;
    let isConst = false;
    while (!this.at('{') && !this.at(';') && !this.atEof()) {
      if (this.at('(')) { this.skipBalanced('(', ')'); continue; }
      if (this.at('override')) { isOverride = true; this.next(); continue; }
      if (this.at('final')) { isFinal = true; this.next(); continue; }
      if (this.at('const')) { isConst = true; this.next(); continue; }
      this.next();
    }
    
    if (this.eat(';')) {
      const fn = { kind: 'function', name, params, retType, body: null, decl: true, isConstructor, mods: isStatic ? ['static'] : [] };
      if (params.variadic) fn.variadic = true;
      if (owner) fn.owner = owner;
      if (isDestructor) fn.isDestructor = true;
      if (isVirtual) fn.isVirtual = true;
      if (isOverride) fn.isOverride = true;
      if (isFinal) fn.isFinal = true;
      if (isConst) fn.isConst = true;
      if (ctorInits.length) fn.ctorInits = ctorInits;
      return fn;
    }
    if (!this.at('{')) { this.i = startI; return null; }
    this.pushBodyFlags();
    const body = this.parseBlock();
    const fn = { kind: 'function', name, params, retType, body, mods: isStatic ? ['static'] : [], line: this.tok.line, isConstructor };
    if (params.variadic) fn.variadic = true;
    this.popBodyFlags(fn);
    if (owner) fn.owner = owner;
    if (isDestructor) fn.isDestructor = true;
    if (isVirtual) fn.isVirtual = true;
    if (isOverride) fn.isOverride = true;
    if (isFinal) fn.isFinal = true;
    if (isConst) fn.isConst = true;
    if (ctorInits.length) fn.ctorInits = ctorInits;
    return fn;
  }

  parseParams() {
    this.expect('(');
    const params = [];
    while (!this.at(')') && !this.atEof()) {
      if (this.at('...')) { this.next(); params.variadic = true; break; }
      // gather type + name until ',' or ')'; a top-level '=' starts a default
      // argument expression (which may itself contain commas in parens).
      const parts = [];
      let depth = 0;
      let defaultExpr = null;
      while (!this.atEof()) {
        if (depth === 0 && (this.at(',') || this.at(')'))) break;
        if (depth === 0 && this.at('=')) {
          this.next();
          defaultExpr = this.parseArgExpr();
          break;
        }
        if (this.at('>>') && depth >= 2) {
          // C++11: `>>` closes two template argument lists.
          depth -= 2;
          parts.push(this.next().value);
          continue;
        }
        if (this.at('(') || this.at('<') || this.at('[')) depth++;
        if (this.at(')') || this.at('>') || this.at(']')) depth--;
        parts.push(this.next().value);
      }
      // split: last ident is the name, rest is type
      let name = '_' + params.length, type = 'int';
      const fp = fnPtrDeclaratorParts(parts);
      if (fp) {
        const param = {
          name: fp.name,
          type: normalizeType(fp.ret.join(' ')) || 'int',
          rawType: fnPtrRawType(fp.ret, splitTokenGroups(fp.params)),
          isFnPtr: true,
        };
        if (defaultExpr) param.default = defaultExpr;
        params.push(param);
        if (!this.eat(',')) break;
        continue;
      }
      const last = parts[parts.length - 1];
      if (parts.length >= 2 && /^[A-Za-z_]\w*$/.test(last)) {
        name = last;
        type = parts.slice(0, -1).filter((p) => p !== 'const').join(' ');
      } else {
        type = parts.join(' ');
      }
      const param = { name, type: normalizeType(type) };
      // Keep the pre-normalisation spelling: fixed-width typedefs and
      // signedness (`uint64_t` vs `long`) matter for overload ranking even
      // though codegen treats both as machine words.
      param.rawType = type;
      if (defaultExpr) param.default = defaultExpr;
      params.push(param);
      if (!this.eat(',')) break;
    }
    this.eat(')');
    // C spells "no parameters" as `(void)`; it is not a void-typed parameter.
    if (params.length === 1 && params[0].type === 'void' &&
        params[0].name === '_0') {
      params.length = 0;
    }
    return params;
  }

  parseBlock() {
    this.expect('{');
    const body = [];
    while (!this.at('}') && !this.atEof()) {
      const before = this.i;
      try {
        const s = this.parseStatement();
        if (s) body.push(s);
      } catch (e) {
        if (this.i <= before) this.next();
      }
    }
    this.eat('}');
    return { kind: 'block', body };
  }

  parseStatement() {
    if (this.at('{')) return this.parseBlock();
    if (this.at(';')) { this.next(); return null; }
    if (this.at('#')) { this.skipDirective(); return null; }
    if (this.at('using') || this.at('typedef')) {
      const alias = this.parseUsingStatement();
      return alias && alias.kind === 'using' ? alias : null;
    }
    if (this.at('static_assert') || this.at('_Static_assert')) {
      this.next();
      if (this.at('(')) this.skipBalanced('(', ')');
      this.eat(';');
      return null;
    }
    if (this.at('if')) return this.parseIf();
    if (this.at('while')) return this.parseWhile();
    if (this.at('do')) return this.parseDoWhile();
    if (this.at('for')) return this.parseFor();
    if (this.at('switch')) return this.parseSwitch();
    if (this.at('return')) {
      this.next();
      let value = null;
      if (!this.at(';')) value = this.parseExpr();
      this.eat(';');
      return { kind: 'return', value, line: this.tok.line };
    }
    if (this.at('break')) { this.next(); this.eat(';'); return { kind: 'break' }; }
    if (this.at('continue')) { this.next(); this.eat(';'); return { kind: 'continue' }; }
    // C `goto label;` (also C++). The target is a `labeled` statement in the
    // same function; codegen emits a branch to the matching asm label.
    if (this.at('goto')) {
      const line = this.tok.line;
      this.next();
      const label = this.tok.kind === 'ident' ? this.next().value : '';
      this.eat(';');
      return { kind: 'goto', label, line };
    }
    if (this.at('throw')) {
      this.next();
      let value = null;
      if (!this.at(';')) value = this.parseExpr();
      this.eat(';');
      return { kind: 'throw', value };
    }
    if (this.at('try')) {
      this.next();
      const body = this.parseBlock();
      const catches = [];
      while (this.at('catch')) {
        this.next();
        let param = null;
        if (this.at('(')) {
          this.next();
          // Parse catch parameter: type name
          const type = this.tok.kind === 'ident' ? this.next().value : 'int';
          const name = this.tok.kind === 'ident' ? this.next().value : 'e';
          param = { type, name };
          this.expect(')');
        }
        const catchBody = this.parseBlock();
        catches.push({ kind: 'catch', param, body: catchBody });
      }
      let finalizer = null;
      if (this.at('finally')) { this.next(); finalizer = this.parseBlock(); }
      return { kind: 'try', body, catches, finalizer };
    }
    if (this.at('case') || this.at('default')) return this.parseCase();
    // Local class/enum definition (`struct Helper : Base { ... };`). It must
    // not be mistaken for a variable declaration, or the struct body's `}`
    // would terminate the enclosing function early. An elaborated type
    // specifier (`struct stat st;`) is still a declaration, so only consume
    // the class when a `{` or base-clause follows the name.
    if (this.at('class') || this.at('struct') || this.at('union') || this.at('enum')) {
      let k = 1;
      if (this.at('enum') && (this.peek(1).value === 'class' || this.peek(1).value === 'struct')) k = 2;
      let isDef = false;
      if (this.peek(k).value === '{') isDef = true;
      else if (this.peek(k).kind === 'ident' &&
               (this.peek(k + 1).value === '{' || this.peek(k + 1).value === ':')) {
        isDef = true;
      }
      if (isDef) {
        const cls = this.parseClass();
        if (cls) {
          // A local definition may declare one or more variables:
          // `struct { int base, len; } best, cur;`. parseClass() consumes a
          // trailing `;` when there is no declarator; otherwise the next
          // identifier is the first variable name.
          const hasDeclarator = this.tok.kind === 'ident' &&
            this.tok.value !== ';' && this.tok.value !== '}' &&
            this.toks[this.i - 1]?.value !== ';';
          if (hasDeclarator) {
            let typeName = cls.name;
            if (!typeName || typeName === 'anonymous') {
              typeName = `__anon_${cls.keyword || 'struct'}_` +
                `${this.tok.line}_${this.anonTypeCounter++}`;
              cls.name = typeName;
            }
            this.localClasses.push(cls);
            const decls = [];
            for (;;) {
              if (this.tok.kind !== 'ident') break;
              const name = this.next().value;
              let isArray = false;
              let multiDim = false;
              const arrayDims = [];
              if (this.at('[')) {
                isArray = true;
                while (this.at('[')) {
                  this.next();
                  const dim = this.at(']') ? null : this.parseExpr();
                  this.expect(']');
                  arrayDims.push(dim);
                }
                multiDim = arrayDims.length > 1;
              }
              let init = null;
              if (this.eat('=')) init = this.parseArgExpr();
              else if (!isArray && this.at('{')) init = this.parseBraceInit();
              decls.push({
                kind: 'vardecl', name, type: typeName, rawType: typeName,
                init,
                isArray: isArray || undefined,
                multiDim: multiDim || undefined,
                arrayDims: arrayDims.length ? arrayDims : undefined,
                arraySize: arrayDims[0] || undefined,
                line: this.tok.line,
              });
              if (!this.eat(',')) break;
            }
            this.eat(';');
            return decls.length === 1 ? decls[0] : { kind: 'vardeclGroup', decls };
          }
          // A named local class is still a type the body may use.
          if (cls.name && cls.name !== 'anonymous') this.localClasses.push(cls);
        }
        return null;
      }
    }
    // Label: ident ':' (but not '::')
    if (this.tok.kind === 'ident' && this.peek().value === ':' && this.peek(2).value !== ':') {
      const label = this.next().value;
      this.next();
      // A label may sit just before the closing brace (`done: }`), in which
      // case it has no following statement.
      if (this.at('}') || this.atEof()) return { kind: 'labeled', label, body: null };
      const body = this.parseStatement();
      return { kind: 'labeled', label, body };
    }
    // local declaration: type name ...
    const decl = this.tryParseLocalDecl();
    if (decl) return decl;
    // expression statement
    const e = this.parseExpr();
    this.eat(';');
    return { kind: 'expr', expr: e, line: this.tok.line };
  }

  /**
   * Parse a local `using Alias = Type;` / `typedef Type Alias;` statement.
   * Namespace/using-declarations have no runtime effect and yield null. Type
   * aliases are kept so codegen can resolve `Alias::member` spellings.
   * @returns {any|null}
   */
  parseUsingStatement() {
    const line = this.tok.line;
    const kw = this.next().value;
    if (kw === 'using' && this.at('namespace')) {
      this.skipUntil(';', '}');
      this.eat(';');
      return null;
    }
    // `typedef enum { ... } Name;` (also struct/union/class) introduces both a
    // type and its members. The generic token collector below discards the
    // braced body, which loses enumerators such as ICU's `UCOL_PRIMARY`, so
    // parse the definition and adopt the trailing declarator as its name.
    if (kw === 'typedef' && (this.at('enum') || this.at('class') ||
        this.at('struct') || this.at('union'))) {
      const save = this.i;
      const cls = this.parseClass();
      if (cls) {
        let alias = null;
        if (this.tok.kind === 'ident') {
          alias = this.next().value;
          while (this.at('::')) {
            this.next();
            if (this.tok.kind === 'ident') alias += '::' + this.next().value;
          }
        }
        // Consume pointer/reference declarator suffixes and any trailing
        // declarators (`typedef struct {...} A, *PA;`). Only the first name is
        // useful as the type name.
        while (!this.at(';') && !this.atEof() && !this.at('}')) this.next();
        this.eat(';');
        if (alias && (!cls.name || cls.name === 'anonymous')) cls.name = alias;
        // `typedef struct Tag {...} Alias;` with both spellings: codegen
        // resolves member access through the *alias* param spelling, so the
        // alias must be registered for the tag-named class.
        else if (alias && cls.name && alias !== cls.name) {
          this.globalTypeAliases.set(alias, cls.name);
        }
        return { kind: 'class', cls, line };
      }
      this.i = save;
    }
    const parts = [];
    let depth = 0;
    while (!this.atEof()) {
      if (this.at(';') && depth === 0) break;
      if (this.at('}') && depth === 0) break;
      if (this.at('{')) { this.skipBalanced('{', '}'); continue; }
      const t = this.next();
      if (t.value === '<') depth++;
      else if (t.value === '>') depth--;
      else if (t.value === '>>') depth = Math.max(0, depth - 2);
      parts.push(t.value);
    }
    this.eat(';');
    // Join tokens with a space so multi-word spellings survive as type
    // spellings (`typedef unsigned char Byte;` must not become
    // `unsignedchar`). Template punctuation is tightened below.
    const normalize = (tokens) => tokens.join(' ')
      .replace(/\s*::\s*/g, '::')
      .replace(/\s*<\s*/g, '<')
      .replace(/\s*>\s*/g, '>')
      .replace(/\s*,\s*/g, ', ');
    if (kw === 'using') {
      const eq = parts.indexOf('=');
      if (eq > 0 && eq < parts.length - 1) {
        const alias = parts.slice(0, eq).join('');
        if (/^[A-Za-z_]\w*$/.test(alias)) {
          return { kind: 'using', alias, target: normalize(parts.slice(eq + 1)), line };
        }
      }
      return null;
    }
    // typedef: normally the alias is the final identifier token — except
    // function-pointer typedefs `RET (*ALIAS)(PARAMS)`, whose last token is
    // `)`. Record a concrete `Ret (*)(types)` target so type resolution can
    // recover the signature instead of collapsing the alias to `void*`.
    const fp = fnPtrDeclaratorParts(parts);
    if (fp) {
      const target = fnPtrRawType(fp.ret, splitTokenGroups(fp.params));
      this.globalFnPtrTypes.add(fp.name);
      return {
        kind: 'using', alias: fp.name, target, isFnPtr: true, line,
      };
    }
    // Function-type typedefs (`typedef void *DynBufReallocFunc(void *, ...);`)
    // are not pointers themselves, but `Alias *` is a function pointer. Treat
    // the alias as a function-pointer spelling so member calls through
    // `Alias *field` lower to an indirect call.
    const fnType = functionTypeDeclaratorParts(parts);
    if (fnType) {
      this.globalFnPtrTypes.add(fnType.name);
      return {
        kind: 'using', alias: fnType.name,
        target: fnPtrRawType(fnType.ret, splitTokenGroups(fnType.params)),
        isFnPtr: true, line,
      };
    }
    const alias = parts[parts.length - 1];
    if (alias && /^[A-Za-z_]\w*$/.test(alias)) {
      // Drop an elaborated type keyword: C/C++ spell the same struct/enum as
      // both `struct S_s` and `S_s`, and codegen flattens classes/enums to
      // their tag names, so `typedef struct S_s S_t;` must alias `S_t` to
      // `S_s`, not to the glued `structS_s`.
      while (parts.length > 2 &&
          /^(?:struct|class|union|enum)$/.test(String(parts[0]))) {
        parts.shift();
      }
      return { kind: 'using', alias, target: normalize(parts.slice(0, -1)), line };
    }
    return null;
  }

  tryParseLocalDecl(allowQualified = false) {
    const startI = this.i;
    // C++17 structured binding: `auto [a, b] = obj;` (also `const auto&`).
    const sb = this.tryParseStructuredBinding();
    if (sb) return sb;
    // A declaration starts with a type name; a leading '*'/'&' is a deref or
    // address-of expression (`*p = 7`), never a declaration.
    const first = this.tok;
    if (first.kind !== 'ident') return null;
    if (STMT_KEYWORDS.has(first.value)) return null;
    const parts = [];
    // consume type tokens
    while (!this.atEof()) {
      if (DECL_STOP_OPS.has(this.tok.value)) break;
      if (this.at('(')) {
        // Function-pointer declarator: `Ret (*name)(params)`. The pointer
        // parentheses make this otherwise look like a call expression.
        let k = 1;
        while (this.peek(k).value === '*' || this.peek(k).value === '&') k++;
        if (this.peek(k).kind === 'ident' &&
            this.peek(k + 1).value === ')' &&
            this.peek(k + 2).value === '(') {
          this.next(); // '('
          let stars = '';
          while (this.at('*') || this.at('&')) {
            if (this.next().value === '*') stars += '*';
          }
          const fpName = this.next().value;
          this.expect(')');
          let fnParams = null;
          if (this.at('(')) {
            const save = this.i;
            try {
              fnParams = this.parseParams();
            } catch {
              this.i = save;
              fnParams = null;
            }
          }
          const retText = parts.join(' ').trim();
          const rawType = fnParams
            ? `${retText} (*)(${fnParams
              .map((p) => p.rawType || p.type).join(', ')})`
            : null;
          let init = null;
          if (this.eat('=')) init = this.parseArgExpr();
          this.eat(';');
          return {
            kind: 'vardecl',
            name: fpName,
            type: normalizeType(parts.join(' ')) + stars,
            rawType: rawType || undefined,
            init,
            isFnPtr: true,
            line: this.tok.line,
          };
        }
        // Check if this is a constructor call: Type name(args)
        if (parts.length >= 2) {
          const name = parts[parts.length - 1];
          const typeName = parts.slice(0, -1).join(' ');
          // `ns::func(args)` is a qualified call, not `type name(args)`.
          const qualifiedCall = parts[parts.length - 2] === '::';
          // Look ahead to see if this matches the constructor pattern
          if (!qualifiedCall && /^[A-Za-z_]\w*$/.test(name)) {
            const ctorType = normalizeType(typeName);
            // `void f(...);` is a function declaration, not a variable. This
            // shape is produced by macro-expanded static assertions. Skip the
            // whole declarator (including array extents) before it leaks into
            // the enclosing statement list.
            if (ctorType === 'void') {
              this.skipBalanced('(', ')');
              this.eat(';');
              return { kind: 'vardeclGroup', decls: [] };
            }
            // This is a constructor declaration
            this.expect('(');
            const args = [];
            while (!this.at(')') && !this.atEof()) {
              args.push(this.parseArgExpr());
              if (!this.eat(',')) break;
            }
            this.eat(')');
            this.eat(';');
            return {
              kind: 'vardecl',
              name,
              type: ctorType,
              init: { kind: 'call', callee: { kind: 'var', name: ctorType }, args, isNew: true },
              line: this.tok.line,
            };
          }
        }
        // Function-like: not a declaration. Restore the cursor so the caller
        // can parse it as a call expression (`FOO(x)` macros included).
        this.i = startI;
        return null;
      }
      if (this.at('{')) {
        // An aggregate definition inside the type specifier:
        // `struct { int x, y; } pt;` or `static const struct S { ... } s = ...`.
        // The brace does not end the declarator scan: it introduces the type,
        // so parse the body, adopt its name, then consume the first
        // declarator. Without this the definition is skipped and the
        // variables after the closing brace have no type.
        let kwIndex = -1;
        for (let k = startI; k < this.i; k++) {
          const v = this.toks[k] && this.toks[k].value;
          if (v === 'class' || v === 'struct' || v === 'union' || v === 'enum') {
            kwIndex = k;
            break;
          }
        }
        if (kwIndex >= 0) {
          this.i = kwIndex;
          const cls = this.parseClass();
          if (cls) {
            let typeName = cls.name;
            if (!typeName || typeName === 'anonymous') {
              typeName = `__anon_${cls.keyword || 'struct'}_` +
                `${this.tok.line}_${this.anonTypeCounter++}`;
              cls.name = typeName;
            }
            this.localClasses.push(cls);
            if (this.tok.kind === 'ident' && this.tok.value !== ';' &&
                this.tok.value !== '}') {
              parts.push(typeName, this.next().value);
              break;
            }
            // A bare definition declares no object.
            this.eat(';');
            return { kind: 'vardeclGroup', decls: [] };
          }
          this.i = startI;
          return null;
        }
        // Direct-list initialization (`T v{1, 2}`): the brace follows a
        // complete type/name pair, so it terminates the declarator scan.
        if (parts.length >= 2) break;
        this.i = startI;
        return null;
      }
      // Allow :: for namespace qualification (e.g., std::unique_ptr)
      if (this.at('::')) {
        parts.push(this.next().value);
        continue;
      }
      if (this.at('.') || this.at('->')) { this.i = startI; return null; }
      // Handle template syntax <...>
      if (this.at('<')) {
        // An unclosed `<` can only end at EOF, where the trailing check
        // rejects the declaration anyway; failing here skips the scan.
        if (this.templateArgsEnd(this.i) < 0) { this.i = startI; return null; }
        const templateArgs = this.parseTemplateArgs();
        if (templateArgs) {
          parts.push(templateArgs);
          continue;
        }
      }
      parts.push(this.next().value);
      if (parts.length > 16) break; // increased limit for complex template types
    }
    if (!parts.length || !(this.at('=') || this.at(';') || this.at(',') ||
        this.at('[') || this.at('{'))) {
      this.i = startI; return null;
    }
    // A declaration needs both a type and a name (`x = 1` is an assignment).
    if (parts.length < 2) { this.i = startI; return null; }
    let name = parts[parts.length - 1];
    if (!/^[A-Za-z_]\w*$/.test(name)) { this.i = startI; return null; }
    // Out-of-class static member definition: `Type Class::name`. The class
    // qualifier is not part of the type and must be kept as the owner.
    let owner = null;
    let typeParts = parts.slice(0, -1);
    if (parts.length >= 3 && parts[parts.length - 2] === '::') {
      // `Type Class::member` is an out-of-class static definition, valid only
      // at namespace scope. Elsewhere it is `Class::member` as an expression.
      if (!allowQualified) { this.i = startI; return null; }
      owner = parts[parts.length - 3];
      typeParts = parts.slice(0, -3);
    }
    const rawType = typeParts.join(' ').trim();
    const type = normalizeType(rawType);
    const baseParts = declarationBaseParts(typeParts);
    const baseRaw = baseParts.join(' ').trim();
    const isStaticLocal = /\bstatic\b/.test(typeParts.join(' '));
    if (isStaticLocal) this.noteStaticLocal();
    const isExternLocal = /\bextern\b/.test(typeParts.join(' '));
    /** @type {any[]} */
    const decls = [];
    let curName = name;
    let curType = type;
    let curRaw = rawType;
    for (;;) {
      // Array declarator (`T a[N]`, `T a[] = {...}`, `T a[N][M]`). Keep every
      // dimension so the backend can compute row strides for nested indexing.
      let arraySize = null;
      let isArray = false;
      let multiDim = false;
      /** @type {any[]} */
      const arrayDims = [];
      if (this.at('[')) {
        isArray = true;
        while (this.at('[')) {
          this.next();
          const dim = this.at(']') ? null : this.parseExpr();
          this.expect(']');
          arrayDims.push(dim);
        }
        arraySize = arrayDims[0] || null;
        multiDim = arrayDims.length > 1;
      }
      let init = null;
      if (this.eat('=')) init = this.parseArgExpr();
      // Direct-list-initialization: `T v{1, 2}` yields the same initializer
      // node as `T v = {1, 2}`, so aggregates and containers handle both.
      else if (!isArray && this.at('{')) init = this.parseBraceInit();
      decls.push({
        kind: 'vardecl',
        name: curName,
        type: curType,
        rawType: curRaw,
        init,
        isArray: isArray || undefined,
        multiDim: multiDim || undefined,
        arrayDims: arrayDims.length ? arrayDims : undefined,
        arraySize: arraySize || undefined,
        isStatic: isStaticLocal || undefined,
        isExtern: isExternLocal || undefined,
        owner: owner || undefined,
        line: this.tok.line,
      });
      if (!this.eat(',')) break;
      // Additional declarator: optional pointer/ref qualifiers then a name.
      const extra = [];
      while (!this.atEof() && !DECL_STOP_OPS.has(this.tok.value)) {
        extra.push(this.next().value);
      }
      const last = extra[extra.length - 1];
      if (!last || !/^[A-Za-z_]\w*$/.test(last)) break;
      curName = last;
      curType = normalizeType([baseRaw, ...extra.slice(0, -1)].join(' '));
      curRaw = [baseRaw, ...extra.slice(0, -1)].join(' ').trim();
    }
    this.eat(';');
    return decls.length === 1 ? decls[0] : { kind: 'vardeclGroup', decls };
  }

  /**
   * Heuristic for C++ condition declarations (`if (T* p = expr)`,
   * `while (const E* p = expr)`): at least two identifiers before a top-level
   * `=`. Plain assignments such as `while (x = next())` have one.
   * @returns {boolean}
   */
  looksLikeConditionDecl() {
    let idents = 0;
    let depth = 0;
    for (let k = 0; k < 64; k++) {
      const t = this.peek(k);
      if (!t || t.kind === 'eof') return false;
      const v = t.value;
      if (v === ')') return false;
      if (v === ';') return idents >= 2;
      if (v === '=') return idents >= 2;
      if (['==', '!=', '<=', '>=', '&&', '||', '+', '-', '/', '%', '?',
        '.', '->', '<<', '>>', '|', '^', '!', '~'].includes(v)) return false;
      if (v === '(' || v === '[' || v === '{') return false;
      if (depth === 0 && t.kind === 'ident') idents++;
      if (v === '<') depth++;
      else if (v === '>') depth = Math.max(0, depth - 1);
    }
    return false;
  }

  parseIf() {
    this.next();
    // `if constexpr (cond)` and `if consteval` use the same statement shape;
    // the condition is folded like any other compile-time expression.
    if (this.at('constexpr') || this.at('consteval')) this.next();
    this.expect('(');
    // C++17 condition declarations: `if (T x = expr)` and
    // `if (T x = expr; cond)`.
    let init = null;
    let cond;
    const looksDecl = this.looksLikeConditionDecl();
    if (looksDecl) {
      init = this.tryParseLocalDeclNoSemi(true);
      if (init) {
        if (this.at(';')) {
          this.next();
          cond = this.parseExpr();
        } else if (init.kind === 'vardecl') {
          cond = { kind: 'var', name: init.name, line: init.line };
        } else {
          cond = { kind: 'var', name: init.decls[0].name, line: init.line };
        }
      }
    }
    if (!init) {
      cond = this.parseExpr();
    }
    this.expect(')');
    const then = this.parseStatement();
    let els = null;
    if (this.at('else')) { this.next(); els = this.parseStatement(); }
    return { kind: 'if', cond, init, then, else: els };
  }

  parseWhile() {
    this.next();
    this.expect('(');
    // `while (const Element* prior = iter.prev())`: the declaration is
    // re-evaluated before every condition test.
    let init = null;
    let cond;
    if (this.looksLikeConditionDecl()) {
      init = this.tryParseLocalDeclNoSemi(true);
      if (init) {
        if (this.at(';')) {
          this.next();
          cond = this.parseExpr();
        } else if (init.kind === 'vardecl') {
          cond = { kind: 'var', name: init.name, line: init.line };
        } else {
          cond = { kind: 'var', name: init.decls[0].name, line: init.line };
        }
      }
    }
    if (!init) cond = this.parseExpr();
    this.expect(')');
    const body = this.parseStatement();
    return { kind: 'while', cond, init, body };
  }

  parseDoWhile() {
    this.next();
    const body = this.parseStatement();
    this.expect('while');
    this.expect('(');
    const cond = this.parseExpr();
    this.expect(')');
    this.eat(';');
    return { kind: 'dowhile', cond, body };
  }

  parseFor() {
    this.next();
    this.expect('(');
    // Range-for: `for (const auto& x : container)`. Detect a top-level `:`
    // before the first `;` (tokens like `::` are a single token).
    let rangeColon = -1;
    let depth = 0;
    for (let j = this.i; j < this.toks.length; j++) {
      const v = this.toks[j].value;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') { if (depth === 0) break; depth--; }
      else if (v === ';' && depth === 0) break;
      else if (v === ':' && depth === 0) { rangeColon = j; break; }
    }
    if (rangeColon >= 0) {
      const parts = [];
      while (this.i < rangeColon && !this.atEof()) parts.push(this.next().value);
      let name = parts.length ? parts[parts.length - 1] : '';
      if (!/^[A-Za-z_]\w*$/.test(name)) name = `__it${this.i}`;
      // The declaration is everything before the name: `const auto&`, `int`,
      // `P*`. Record the reference binding separately so codegen can alias the
      // element instead of copying it.
      const spec = parts.slice(0, -1);
      const byRef = spec.some((v) => v === '&' || v === '&&');
      const declParts = spec.filter((v) => v !== '&' && v !== '&&');
      const declType = declParts.length ? normalizeType(declParts.join(' ')) : 'auto';
      this.expect(':');
      const range = this.parseArgExpr();
      this.expect(')');
      const body = this.parseStatement();
      return {
        kind: 'forRange', name, range, byRef, declType,
        start: { kind: 'num', value: 0 },
        end: { kind: 'num', value: 0 },
        inclusive: false, body,
      };
    }
    // for (init; cond; step)
    let init = null;
    if (!this.at(';')) {
      const d = this.tryParseLocalDeclNoSemi();
      if (d) init = d;
      else { init = { kind: 'expr', expr: this.parseExpr() }; this.eat(';'); }
    } else this.next();
    let cond = null;
    if (!this.at(';')) cond = this.parseExpr();
    this.expect(';');
    let step = null;
    if (!this.at(')')) step = { kind: 'expr', expr: this.parseExpr() };
    this.expect(')');
    const body = this.parseStatement();
    return { kind: 'for', init, cond, step, body };
  }

  /**
   * Parse a C++17 structured binding declaration: `auto [a, b] = expr;`.
   * Only the `auto` form is valid C++; cv-qualifiers and reference markers
   * before the bracket select by-value vs. by-reference binding.
   * @returns {any|null}
   */
  tryParseStructuredBinding() {
    const startI = this.i;
    // Scan the prefix before `[` without materialising it: the only facts the
    // parser needs are whether `auto` and a reference marker appeared. Prefixes
    // may also contain macros or leftover attribute tokens (`NON_CONST_ONLY
    // auto [a, b]`, `]] auto [a, b]`), which the permissive parser tolerates.
    let hasAuto = false;
    let isRef = false;
    let count = 0;
    while (!this.atEof()) {
      const v = this.tok.value;
      if (v === '[') break;
      if (v === ';' || v === '=' || v === '(' || v === ')' ||
          v === '{' || v === '}' || v === ',' || v === '.' || v === '->') {
        this.i = startI;
        return null;
      }
      if (v === 'auto') hasAuto = true;
      else if (v === '&' || v === '&&') isRef = true;
      this.next();
      if (++count > 8) { this.i = startI; return null; }
    }
    if (!this.at('[') || !hasAuto) { this.i = startI; return null; }
    this.next(); // '['
    const names = [];
    while (!this.at(']') && !this.atEof()) {
      if (this.tok.kind !== 'ident') { this.i = startI; return null; }
      names.push(this.next().value);
      if (!this.eat(',')) break;
    }
    if (!names.length || !this.eat(']')) { this.i = startI; return null; }
    let init = null;
    if (this.eat('=')) init = this.parseArgExpr();
    else if (this.at('{')) init = this.parsePrimary();
    this.eat(';');
    return { kind: 'structuredbind', names, init, isRef, line: this.tok.line };
  }

  tryParseLocalDeclNoSemi(stopAtSemi = false) {
    const startI = this.i;
    const parts = [];
    while (!this.atEof()) {
      if (DECL_STOP_OPS.has(this.tok.value)) break;
      if (this.at('(') || this.at('{')) { this.i = startI; return null; }
      if (this.at('.') || this.at('->') || this.at('::')) { this.i = startI; return null; }
      parts.push(this.next().value);
      if (parts.length > 8) break;
    }
    if (!parts.length || !(this.at('=') || this.at(';') || this.at(',') || this.at('['))) {
      this.i = startI; return null;
    }
    if (parts.length < 2) { this.i = startI; return null; }
    const name = parts[parts.length - 1];
    if (!/^[A-Za-z_]\w*$/.test(name)) { this.i = startI; return null; }
    const rawType = parts.slice(0, -1).join(' ').trim();
    const type = normalizeType(rawType);
    const baseRaw = declarationBaseParts(parts.slice(0, -1)).join(' ').trim();
    const decls = [];
    let curName = name;
    let curType = type;
    let curRaw = rawType;
    for (;;) {
      while (this.at('[')) this.skipBalanced('[', ']');
      let init = null;
      if (this.eat('=')) init = this.parseArgExpr();
      decls.push({ kind: 'vardecl', name: curName, type: curType, rawType: curRaw, init });
      if (!this.eat(',')) break;
      // Additional declarator: optional pointer/ref qualifiers then a name.
      const extra = [];
      while (!this.atEof() && !DECL_STOP_OPS.has(this.tok.value)) {
        extra.push(this.next().value);
      }
      const last = extra[extra.length - 1];
      if (!last || !/^[A-Za-z_]\w*$/.test(last)) break;
      curName = last;
      curType = normalizeType([baseRaw, ...extra.slice(0, -1)].join(' '));
      curRaw = [baseRaw, ...extra.slice(0, -1)].join(' ').trim();
    }
    if (!stopAtSemi) this.eat(';');
    return decls.length === 1 ? decls[0] : { kind: 'vardeclGroup', decls };
  }

  parseSwitch() {
    this.next();
    this.expect('(');
    const disc = this.parseArgExpr();
    this.expect(')');
    this.expect('{');
    const clauses = [];
    while (!this.at('}') && !this.atEof()) {
      if (this.at('case')) {
        this.next();
        const test = this.parseArgExpr();
        this.expect(':');
        const body = this.parseSwitchBody();
        clauses.push({ tests: [test], body: { kind: 'block', body } });
      } else if (this.at('default')) {
        this.next(); this.expect(':');
        const body = this.parseSwitchBody();
        clauses.push({ tests: [], body: { kind: 'block', body } });
      } else { this.next(); }
    }
    this.eat('}');
    return { kind: 'switch', disc, clauses };
  }

  /**
   * Parse statements in a switch clause until the next `case`, `default`, or
   * closing brace. Individual statement failures are tolerated so a single
   * unsupported construct (e.g. a debug macro with a trailing semicolon in its
   * arguments) cannot discard the whole switch.
   */
  parseSwitchBody() {
    const body = [];
    while (!this.at('case') && !this.at('default') && !this.at('}') && !this.atEof()) {
      const before = this.i;
      try {
        if (this.at('{')) body.push(this.parseBlock());
        else { const st = this.parseStatement(); if (st) body.push(st); }
      } catch (e) {
        if (this.i <= before) this.next();
      }
    }
    return body;
  }

  parseCase() {
    // handled by parseSwitch; standalone case -> skip to ':'
    this.skipUntil(':', '}');
    this.eat(':');
    return null;
  }

  skipUntil(v, stop2) {
    let depth = 0;
    while (!this.atEof()) {
      if (depth === 0 && (this.at(v) || (stop2 && this.at(stop2)))) return;
      if (this.at('(') || this.at('{') || this.at('[')) depth++;
      if (this.at(')') || this.at('}') || this.at(']')) depth--;
      this.next();
    }
  }

  // --- expressions ---------------------------------------------------------

  parseExpr() {
    const first = this.parseArgExpr();
    if (!this.at(',')) return first;
    const items = [first];
    while (this.eat(',')) items.push(this.parseArgExpr());
    return { kind: 'sequence', items, line: first.line };
  }

  /** An expression that must stop before a top-level `,` (call/array args). */
  parseArgExpr() {
    return this.parseAssign();
  }

  parseAssign() {
    const left = this.parseTernary();
    const t = this.tok;
    if (t.kind === 'op' && ASSIGN_OPS.includes(t.value)) {
      const op = this.next().value;
      const value = this.parseAssign();
      return { kind: 'assign', op, target: left, value, line: this.tok.line };
    }
    return left;
  }

  parseTernary() {
    const cond = this.parseLogicalOr();
    if (this.at('?')) {
      this.next();
      const then = this.parseExpr();
      this.expect(':');
      const els = this.parseAssign();
      return { kind: 'cond', cond, then, else: els };
    }
    return cond;
  }

  binLevel(ops, nextFn) {
    let left = nextFn.call(this);
    let t = this.tok;
    while (t.kind === 'op' && ops.includes(t.value)) {
      const op = t.value;
      this.i++;
      const right = nextFn.call(this);
      left = { kind: 'binary', op, left, right };
      t = this.tok;
    }
    return left;
  }

  parseLogicalOr() { return this.binLevel(BIN_OR, this.parseLogicalAnd); }
  parseLogicalAnd() { return this.binLevel(BIN_AND, this.parseBitOr); }
  parseBitOr() { return this.binLevel(BIN_BITOR, this.parseBitXor); }
  parseBitXor() { return this.binLevel(BIN_BITXOR, this.parseBitAnd); }
  parseBitAnd() { return this.binLevel(BIN_BITAND, this.parseEquality); }
  parseEquality() { return this.binLevel(BIN_EQUALITY, this.parseRelational); }
  parseRelational() { return this.binLevel(BIN_RELATIONAL, this.parseShift); }
  parseShift() { return this.binLevel(BIN_SHIFT, this.parseAdditive); }
  parseAdditive() { return this.binLevel(BIN_ADDITIVE, this.parseMultiplicative); }
  parseMultiplicative() { return this.binLevel(BIN_MULTIPLICATIVE, this.parseUnary); }

  /**
   * Tentatively parse a C-style cast prefix `(Type)` before a unary operand.
   * Returns the cast node or null, restoring the cursor when it is just a
   * parenthesized expression such as `(x) + 1`.
   * @returns {any|null}
   */
  tryParseCastPrefix() {
    const start = this.i;
    this.next(); // '('
    const parts = [];
    let typeish = false;
    while (!this.atEof() && !this.at(')')) {
      if (this.at('<')) {
        // Inside the parentheses a `<` is usually a comparison (`(a < b)`),
        // not a template argument list. Reject up front when the `<` never
        // closes or the token after its close cannot continue a cast type —
        // either way the scan below would run into unrelated code and fail
        // far away from here.
        const close = this.templateArgsEnd(this.i);
        const after = close >= 0 ? this.toks[close + 1] : null;
        const canTail = !!after && (
          (after.kind !== 'str' && after.kind !== 'char' && after.value === ')') ||
          after.value === '::' || after.value === '*' || after.value === '&' ||
          after.value === '&&' || after.value === '<' ||
          /^[A-Za-z_]\w*$/.test(after.value)
        );
        if (!canTail) { this.i = start; return null; }
        parts.push(this.parseTemplateArgs()); typeish = true; continue;
      }
      const v = this.tok.value;
      if (/^[A-Za-z_]\w*$/.test(v)) {
        if (TYPE_KEYWORDS.has(v) || this.globalTypeAliases.has(v) ||
            /^u?int\d+_t$/.test(v) ||
            /^(size_t|ssize_t|intptr_t|uintptr_t|ptrdiff_t|wchar_t|char\d+_t|u?intmax_t)$/.test(v)) {
          typeish = true;
        }
        parts.push(v);
        this.next();
        continue;
      }
      if (v === '::' || v === '*' || v === '&' || v === '&&') {
        if (v !== '::') typeish = true;
        parts.push(v);
        this.next();
        continue;
      }
      this.i = start;
      return null;
    }
    if (!this.at(')') || parts.length === 0) { this.i = start; return null; }

    // `(std::numeric_limits<T>::max)()` parenthesises the function name to
    // dodge object-like `min`/`max` macros. The parenthesised text is a value,
    // not a cast type.
    const lastPart = parts[parts.length - 1];
    if (parts.includes('numeric_limits') &&
        /^(?:max|min|lowest|epsilon|infinity|quiet_NaN|signaling_NaN|denorm_min|round_error)$/.test(lastPart)) {
      this.i = start;
      return null;
    }

    // Reject expression-shaped parenthesized groups: `(c & kMask)`, `(a * b)`,
    // `(x << 2)`. A cast type may only contain a type name (possibly
    // qualified/templated), cv-qualifiers, and trailing `*`/`&`.
    let nonKeywordIdents = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (CAST_REJECT_OPS.has(p)) {
        this.i = start;
        return null;
      }
      if (p === '*' || p === '&' || p === '&&') {
        const next = parts[i + 1];
        if (next && /^[A-Za-z_]\w*$/.test(next) &&
            !TYPE_KEYWORDS.has(next) && !this.globalTypeAliases.has(next)) {
          this.i = start;
          return null;
        }
        continue;
      }
      if (/^[A-Za-z_]\w*$/.test(p) && !TYPE_KEYWORDS.has(p) &&
          !this.globalTypeAliases.has(p) &&
          !/^u?int\d+_t$/.test(p) &&
          !/^(size_t|ssize_t|intptr_t|uintptr_t|ptrdiff_t|wchar_t|char\d+_t|u?intmax_t)$/.test(p)) {
        nonKeywordIdents++;
        // `Foo::Bar` is qualified; two bare names in a row are not a type.
        if (nonKeywordIdents > 1 && parts[i - 1] !== '::') {
          this.i = start;
          return null;
        }
      }
    }

    if (!typeish) {
      // `(x)` may be a cast of an operand or a parenthesized value. Only accept
      // it when the token after `)` cannot continue a binary expression.
      const after = this.peek(1);
      const startsExpr = after && (
        after.kind === 'ident' || after.kind === 'num' || after.kind === 'str' ||
        after.kind === 'char' || CAST_EXPR_START_OPS.has(after.value)
      );
      if (!startsExpr) { this.i = start; return null; }
    }
    const type = normalizeType(parts.join(' '));
    this.next(); // ')'
    const operand = this.parseUnary();
    return { kind: 'cast', type, operand, line: this.tok.line };
  }

  /**
   * Try to read `( type-name )` for `sizeof`/`alignof`. Returns the type text
   * or null (with the cursor restored) when the parenthesised text is an
   * ordinary expression.
   * @returns {string|null}
   */
  tryParseSizeofTypeName() {
    const start = this.i;
    if (!this.at('(')) return null;
    this.next();
    const parts = [];
    let angle = 0;
    while (!this.atEof()) {
      const v = this.tok.value;
      if (v === ')' && angle === 0) break;
      if (this.tok.kind === 'ident' || v === '::' || v === '*' || v === '&') {
        parts.push(v); this.next(); continue;
      }
      if (v === '<') { angle++; parts.push(v); this.next(); continue; }
      if (v === '>') {
        if (angle === 0) break;
        angle--; parts.push(v); this.next(); continue;
      }
      if ((v === ',' || this.tok.kind === 'num') && angle > 0) {
        parts.push(v); this.next(); continue;
      }
      this.i = start;
      return null;
    }
    if (!this.at(')') || !parts.length) { this.i = start; return null; }
    this.next();
    return normalizeType(parts.join(' '));
  }

  parseUnary() {
    // `offsetof(type, member)` and `__builtin_offsetof(type, member)`. These
    // normally come from <stddef.h>, which is a standard header that is not
    // resolved, so recognise the macro spelling here. The member designator is
    // kept as text and resolved against the class layout during lowering.
    if (this.at('offsetof') || this.at('__builtin_offsetof')) {
      const line = this.tok.line;
      this.next();
      this.expect('(');
      const typeParts = [];
      let angle = 0;
      let depth = 0;
      while (!this.atEof()) {
        const v = this.tok.value;
        if (v === ',' && angle === 0 && depth === 0) break;
        if (v === '<') angle++;
        else if (v === '>') angle--;
        else if (v === '(') depth++;
        else if (v === ')') {
          if (depth === 0) break;
          depth--;
        }
        typeParts.push(v);
        this.next();
      }
      const typeText = normalizeType(typeParts.join(' '));
      this.expect(',');
      const memberParts = [];
      depth = 0;
      while (!this.atEof() && !(this.at(')') && depth === 0)) {
        if (this.at('(') || this.at('[')) depth++;
        else if (this.at(')') || this.at(']')) depth--;
        memberParts.push(this.tok.value);
        this.next();
      }
      this.expect(')');
      return {
        kind: 'offsetof', typeText, member: memberParts.join(''), line,
      };
    }
    // `sizeof(...)` / `sizeof x` / `alignof(...)` are resolved by codegen from
    // the operand's type (all scalar values are one 64-bit word here).
    if (this.at('sizeof') || this.at('alignof')) {
      const isAlign = this.at('alignof');
      this.next();
      // `sizeof...(Pack)` is the number of elements in a template parameter
      // pack. It can only be folded once the template is instantiated.
      if (this.at('...')) {
        this.next();
        this.expect('(');
        let pack = '';
        if (this.tok.kind === 'ident') pack = this.next().value;
        this.expect(')');
        return { kind: 'sizeofPack', name: pack, line: this.tok.line };
      }
      let operand = null;
      let typeText = null;
      if (this.at('(')) {
        typeText = this.tryParseSizeofTypeName();
        if (!typeText) {
          this.next();
          operand = this.parseExpr();
          this.expect(')');
        }
      } else {
        operand = this.parseUnary();
      }
      return { kind: 'sizeof', operand, typeText, alignof: isAlign, line: this.tok.line };
    }
    // `delete p;` / `delete[] p;`. The runtime has no free list, so codegen
    // evaluates the operand for its side effects and releases nothing.
    if (this.at('delete')) {
      const line = this.tok.line;
      this.next();
      let array = false;
      if (this.at('[')) {
        this.next();
        if (this.at(']')) this.next();
        array = true;
      }
      const operand = this.parseUnary();
      return { kind: 'delete', operand, array, line };
    }
    const ops = ['!', '~', '-', '+', '*', '&', '++', '--'];
    if (this.tok.kind === 'op' && ops.includes(this.tok.value)) {
      const op = this.next().value;
      const operand = this.parseUnary();
      return { kind: 'unary', op, operand, prefix: true };
    }
    if (this.at('(')) {
      const save = this.i;
      const cast = this.tryParseCastPrefix();
      if (cast) return cast;
      this.i = save;
    }
    if (this.at('new')) {
      this.next();
      // Placement new: `new(std::nothrow) T[size]` / `new(ptr) T(args)`. The
      // parenthesised expression list is not the allocated type or its
      // constructor arguments; skip it before reading the type. Detect it by
      // requiring a type-ish token after the closing `)`, so `new (T)` (a
      // parenthesised type) still falls through to the normal path.
      if (this.at('(')) {
        const placementSave = this.i;
        try {
          const placement = this.parseArgs();
          if (this.tok.kind === 'ident' || this.at('::') || this.at('[')) {
            // Placement arguments do not affect allocation in this runtime;
            // the storage comes from the allocator either way.
            void placement;
          } else {
            this.i = placementSave;
          }
        } catch {
          this.i = placementSave;
        }
      }
      // new Type[expr] / new Type(args) / new Type{args} / new Type
      // Template argument lists may contain commas and parenthesised
      // declarators (e.g. function-pointer parameters), so track angle depth
      // instead of stopping at the first ',' or '('.
      const parts = [];
      let angle = 0;
      while (!this.atEof()) {
        const v = this.tok.value;
        if (angle === 0 && (v === '(' || v === '[' || v === '{' ||
            v === ';' || v === ',' || v === ')')) break;
        if (v === '<') angle++;
        else if (v === '>' && angle > 0) angle--;
        parts.push(this.next().value);
      }
      const type = normalizeType(parts.join(' '));
      if (this.at('[')) {
        this.next(); const n = this.at(']') ? null : this.parseArgExpr(); if (this.at(']')) this.next();
        let init = null;
        if (this.at('{')) init = this.parseBraceInit();
        return { kind: 'newarray', type, size: n, init };
      }
      if (this.at('(')) {
        const args = this.parseArgs();
        return { kind: 'new', type, args, isNew: true };
      }
      if (this.at('{')) {
        const init = this.parseBraceInit();
        return { kind: 'new', type, args: init.elems, brace: true, isNew: true };
      }
      return { kind: 'new', type, args: [], isNew: true };
    }
    return this.parsePostfix();
  }

  /**
   * Consume the symbol after the `operator` keyword in an explicit call.
   * @returns {string}
   */
  parseOperatorSymbol() {
    if (this.at('(') && this.peek().value === ')') { this.next(); this.next(); return '()'; }
    if (this.at('[') && this.peek().value === ']') { this.next(); this.next(); return '[]'; }
    return this.next().value || '';
  }

  parsePostfix() {
    let e = this.parsePrimary();
    for (;;) {
      if (this.at('(')) {
        const args = this.parseArgs();
        e = { kind: 'call', callee: e, args, line: this.tok.line };
        continue;
      }
      if (this.at('[')) {
        this.next();
        const index = this.parseArgExpr();
        this.expect(']');
        e = { kind: 'index', object: e, index };
        continue;
      }
      if (this.at('.') || this.at('->')) {
        this.next();
        // C++ `obj.template member<T>()` disambiguator in dependent contexts.
        if (this.at('template')) this.next();
        let name = this.next().value;
        // Explicit operator call: `a.operator+(b)`, `a.operator[](i)`.
        if (name === 'operator') name += this.parseOperatorSymbol();
        if (this.at('(')) {
          const args = this.parseArgs();
          e = { kind: 'call', callee: { kind: 'member', object: e, name }, args };
        } else {
          e = { kind: 'member', object: e, name };
        }
        continue;
      }
      if (this.at('++') || this.at('--')) {
        const op = this.next().value;
        e = { kind: 'postinc', op: op === '++' ? '++' : '--', operand: e };
        continue;
      }
      if (this.at('::')) {
        this.next();
        if (this.at('template')) this.next();
        let name = this.next().value;
        // Qualified template name: `std::numeric_limits<uint64_t>::max()`.
        // Without this the `<` below parses as a comparison.
        if (this.at('<')) {
          const save = this.i;
          try {
            const targs = this.parseTemplateArgs();
            if (targs) name += targs;
            else this.i = save;
          } catch (err) { this.i = save; }
        }
        e = { kind: 'member', object: e, name };
        continue;
      }
      // Explicit template arguments on a call: `Fn<int>(x)` / `SkTFitsIn<T>(v)`,
      // or a qualified template-id: `SmallOrderedHashTable<T>::kGrowthHack`.
      // Only treated as a template argument list when it closes immediately
      // before `(` or `::`, which keeps `a < b > (c)` (rare) from being the
      // common case.
      if (this.at('<') && (e.kind === 'var' || e.kind === 'member')) {
        const save = this.i;
        // A `<` in an expression is usually a comparison. Find the matching
        // close first and only build template arguments when they are followed
        // by `(` or `::`; otherwise the code below restores the cursor anyway.
        // This avoids scanning (and discarding) to a far-away `>`.
        const close = this.templateArgsEnd(this.i);
        const after = close >= 0 ? this.toks[close + 1] : null;
        const plausible = this.templateArgsLookValid(this.i, close);
        // A template-id used as a *value* (a function/constructor reference
        // passed as an argument, e.g. `MakeExtendedVectorIfAnnotation<T,
        // true>`) is followed by an argument/initializer terminator rather
        // than `(` or `::`.
        const valueEnd = !!after && (
          after.value === ',' || after.value === ')' || after.value === '}' ||
          after.value === ']' || after.value === ';' || after.value === '=');
        const accepts = plausible && after && after.kind !== 'str' && after.kind !== 'char' &&
          (after.value === '(' || after.value === '::' || valueEnd);
        if (accepts) {
          try {
            const targs = this.parseTemplateArgs();
            if (targs && this.at('::')) {
              // Keep the instantiated spelling so `Class<Arg>::member` resolves
              // against the right specialization.
              e = { ...e, name: `${e.name}${targs}` };
              continue;
            }
            if (valueEnd && targs) {
              // Keep the base name; codegen resolves and specializes it.
              e = { ...e, templateArgs: targs };
              continue;
            }
            if (this.at('(') && targs) {
              // `static_cast<T>(x)` and friends are type conversions, not calls.
              if (BUILTIN_CAST_FUNCTIONS.has(e.name)) {
                const args = this.parseArgs();
                // Template-argument tokens are rendered without spaces, so
                // `const volatile AtomicWord*` arrives as
                // `constvolatileAtomicWord*`. Separate qualifier keywords again
                // before the type is used. Repeated passes are needed because a
                // later qualifier is not preceded by a word boundary until the
                // previous one has been split off.
                let type = targs.replace(/^</, '').replace(/>$/, '').trim();
                const qualRe = /(^|[^A-Za-z0-9_])(constexpr|volatile|const|static|mutable|register|typename|class)(?=[A-Za-z_])/g;
                for (let prev = null; prev !== type;) {
                  prev = type;
                  type = type.replace(qualRe, '$1$2 ');
                }
                e = { kind: 'cast', type, operand: args[0], line: this.tok.line };
                continue;
              }
              const args = this.parseArgs();
              e = { kind: 'call', callee: e, args, templateArgs: targs, line: this.tok.line };
              continue;
            }
          } catch (err) { /* fall through to comparison parsing */ }
        }
        this.i = save;
      }
      // Brace construction: `Type{a, b}` behaves like `Type(a, b)`.
      // A qualified name such as `detail::tag{}` parses as a member; use its
      // final component as the type so the braces are consumed.
      if (this.at('{') && (e.kind === 'var' || e.kind === 'member')) {
        const init = this.parseBraceInit();
        e = { kind: 'new', type: e.name, args: init.elems, brace: true };
        continue;
      }
      break;
    }
    return e;
  }

  parseArgs() {
    this.expect('(');
    const args = [];
    while (!this.at(')') && !this.atEof()) {
      const arg = this.parseArgExpr();
      // Pack expansion: `std::forward<Args>(args)...` passes one argument per
      // pack element. The code generator only needs the underlying expression.
      if (this.at('...')) this.next();
      args.push(arg);
      if (!this.eat(',')) break;
    }
    this.expect(')');
    return args;
  }

  /** `{ e1, e2, ... }` initializer list, including C designators. */
  parseBraceInit() {
    this.expect('{');
    const elems = [];
    while (!this.at('}') && !this.atEof()) {
      if (this.at('.') && this.peek(1).kind === 'ident') {
        // C struct designator: `.field = value`.
        this.next();
        const field = this.next().value;
        this.expect('=');
        const value = this.at('{') ? this.parseBraceInit() : this.parseArgExpr();
        elems.push({ kind: 'designator', field, value, line: this.tok.line });
      } else if (this.at('[')) {
        // C array designator: `[index] = value` or `[lo ... hi] = value`.
        this.next();
        const index = this.parseArgExpr();
        let rangeEnd = null;
        if (this.at('...')) {
          this.next();
          rangeEnd = this.parseArgExpr();
        }
        this.expect(']');
        this.expect('=');
        const value = this.at('{') ? this.parseBraceInit() : this.parseArgExpr();
        elems.push({ kind: 'designator', index, rangeEnd, value, line: this.tok.line });
      } else if (this.at('{')) {
        elems.push(this.parseBraceInit());
      } else {
        elems.push(this.parseArgExpr());
        // Pack expansion: `{regs...}`.
        if (this.at('...')) this.next();
      }
      if (!this.eat(',')) break;
    }
    this.expect('}');
    return { kind: 'arrayinit', elems };
  }

  /** Numeric literal node, preserving floating-point values. */
  numNode(text, line) {
    let s = String(text);
    if (s.indexOf('_') !== -1) s = s.replace(/_/g, '');
    const hex = s.length > 1 && s.charCodeAt(0) === 48 &&
      (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88); // 0x / 0X
    // C99 hexadecimal floating constant: `0x1.8p3`, `0x1p63`. The exponent is
    // binary and mandatory only when there is a fraction; accepting it in both
    // forms keeps `0x1p0` working as the standard spells it.
    const hexFloat = hex &&
      (s.indexOf('.') !== -1 || s.indexOf('p') !== -1 || s.indexOf('P') !== -1);
    if (hexFloat) return { kind: 'num', value: parseHexFloat(s), float: true, line };
    const isFloat = !hex &&
      (s.indexOf('.') !== -1 || s.indexOf('e') !== -1 || s.indexOf('E') !== -1);
    if (isFloat) {
      // Lexing already strips numeric suffixes, but callers may pass raw text.
      if (s.length > 1) {
        const last = s.charCodeAt(s.length - 1);
        if (last === 70 || last === 102 || last === 68 || last === 100 ||
            last === 76 || last === 108) s = s.slice(0, -1);
      }
      return { kind: 'num', value: parseFloat(s), float: true, line };
    }
    const node = { kind: 'num', value: parseCPPNumber(s), line };
    // A 64-bit integer such as `0xffffffffffffffff` is not representable as a
    // double (it rounds to 2^64), so keep the exact value for the backend's
    // immediate/data emitters. `value` stays a Number for the many places that
    // use literals as array sizes and enum ordinals.
    const big = parseCPPIntegerBig(s);
    if (big !== null && (big > BigInt(Number.MAX_SAFE_INTEGER) ||
        big < -BigInt(Number.MAX_SAFE_INTEGER))) {
      node.big = big;
    }
    return node;
  }

  /**
   * Parse a lambda expression. Non-capturing lambdas become ordinary
   * functions; a lambda with an explicit capture list records each capture as
   * `{name, byRef}` so codegen can build a closure environment.
   * @returns {any}
   */
  parseLambda() {
    const line = this.tok.line;
    this.noteLambda();
    const captures = [];
    if (this.at('[')) {
      this.next();
      while (!this.at(']') && !this.atEof()) {
        if (this.eat(',')) continue;
        if (this.at('&')) {
          this.next();
          // `[&]` (default by-reference capture) has no explicit name.
          if (this.at(']') || this.at(',')) {
            captures.push({ name: '&', byRef: true, default: true });
            continue;
          }
          const name = this.next().value;
          if (name) captures.push({ name, byRef: true });
          continue;
        }
        if (this.at('=')) {
          this.next();
          captures.push({ name: '=', byRef: false, default: true });
          continue;
        }
        const name = this.next().value;
        if (name) captures.push({ name, byRef: false });
      }
      this.expect(']');
    }
    const params = [];
    if (this.at('(')) {
      this.next();
      while (!this.at(')') && !this.atEof()) {
        const parts = [];
        let depth = 0;
        while (!this.atEof() && !(depth === 0 && (this.at(',') || this.at(')')))) {
          const v = this.next().value;
          if (v === '(' || v === '[' || v === '{') depth++;
          else if (v === ')' || v === ']' || v === '}') depth--;
          parts.push(v);
        }
        if (parts.length) {
          const last = parts[parts.length - 1];
          const isName = /^[A-Za-z_]\w*$/.test(last);
          const name = isName ? last : `__p${params.length}`;
          const type = normalizeType((isName ? parts.slice(0, -1) : parts).join(' '));
          params.push({ name, type });
        }
        if (!this.eat(',')) break;
      }
      this.expect(')');
    }
    // Late specifiers and trailing return type.
    while (this.at('mutable') || this.at('constexpr') || this.at('noexcept') ||
           this.at('const') || this.at('consteval')) this.next();
    let retType = null;
    if (this.at('->')) {
      this.next();
      const parts = [];
      while (!this.at('{') && !this.at(';') && !this.atEof()) parts.push(this.next().value);
      retType = normalizeType(parts.join(' '));
    }
    let body = null;
    if (this.at('{')) {
      this.pushBodyFlags();
      body = this.parseBlock();
    } else this.eat(';');
    const node = { kind: 'lambda', params, body, captures, retType, line };
    if (body) this.popBodyFlags(node);
    return node;
  }

  parsePrimary() {
    const t = this.tok;
    // Leading global-scope qualifier: `::Foo::kBar`. Namespaces are flattened,
    // so dropping the `::` and parsing the qualified name is equivalent.
    if (this.at('::')) { this.next(); return this.parsePrimary(); }
    if (t.kind === 'num') { this.next(); return this.numNode(t.value, t.line); }
    if (t.kind === 'str') {
      // C++ concatenates adjacent string literals at translation time. This is
      // common in macro-generated messages (`__FILE__ ":" STRINGIFY(__LINE__)`).
      this.next();
      let value = t.value;
      while (this.tok.kind === 'str') value += this.next().value;
      return { kind: 'str', value, line: t.line };
    }
    if (t.kind === 'char') { this.next(); return { kind: 'num', value: t.value.charCodeAt(0) || 0, line: t.line }; }
    if (this.at('(')) {
      this.next();
      const e = this.parseExpr();
      this.expect(')');
      return e;
    }
    if (this.at('{')) {
      // braced init list -> array init
      return this.parseBraceInit();
    }
    if (this.at('[')) {
      // Lambda expression: `[capture](params) specifiers -> ret { body }`.
      return this.parseLambda();
    }
    if (t.kind === 'ident') {
      this.next();
      // In a dependent context `typename T::type` is a type name, but in an
      // expression (constructor initializers, casts) the `typename` keyword is
      // only a disambiguator. Skip it and parse the qualified name normally.
      if (t.value === 'typename') return this.parsePrimary();
      if (t.value === 'requires') {
        // C++20 requires-expression. It only computes a compile-time boolean;
        // treat it as satisfied and skip the (unevaluated) requirement body.
        while (this.at('requires')) this.next();
        if (this.at('(')) this.skipBalanced('(', ')');
        if (this.at('{')) this.skipBalanced('{', '}');
        return { kind: 'num', value: 1, line: t.line };
      }
      if (t.value === 'true') return { kind: 'num', value: 1 };
      if (t.value === 'false') return { kind: 'num', value: 0 };
      if (t.value === 'nullptr' || t.value === 'NULL') return { kind: 'num', value: 0 };
      if (t.value === 'this') return { kind: 'var', name: 'this' };
      if (t.value === '__asm__' || t.value === 'asm') {
        while (this.tok.kind === 'ident' && (this.tok.value === 'volatile' || this.tok.value === '__volatile__' || this.tok.value === 'inline')) this.next();
        if (this.at('(')) { this.skipBalanced('(', ')'); }
        return { kind: 'asm', line: t.line };
      }
      if (t.value === '__builtin_expect' || t.value === '__builtin_constant_p') {
        if (this.at('(')) {
          this.next();
          const e = this.parseExpr();
          if (this.at(',')) { this.next(); this.parseExpr(); }
          this.expect(')');
          return e;
        }
        return { kind: 'num', value: 1 };
      }
      if (t.value === '__builtin_unreachable') {
        if (this.at('(')) { this.skipBalanced('(', ')'); }
        return { kind: 'num', value: 0 };
      }
      if (t.value.startsWith('__builtin_')) {
        // Keep the arguments: some builtins have exact lowering (ctz, clz,
        // popcount, memcpy aliases). Unknown ones still fail loudly in codegen.
        const args = [];
        if (this.at('(')) {
          this.next();
          while (!this.at(')') && !this.atEof()) {
            args.push(this.parseArgExpr());
            if (!this.eat(',')) break;
          }
          this.eat(')');
        }
        return { kind: 'builtin', name: t.value, args, line: t.line };
      }
      if (t.value === 'likely' || t.value === 'unlikely') {
        if (this.at('(')) {
          this.next();
          const e = this.parseExpr();
          this.expect(')');
          return e;
        }
        return { kind: 'num', value: 1 };
      }
      return { kind: 'var', name: t.value, line: t.line };
    }
    // Unknown token: keep parsing, but mark it so codegen refuses to emit a
    // silently wrong value for it.
    this.next();
    return { kind: 'opaque', token: t.value, line: t.line };
  }
}

/**
 * Memoised `normalizeType` results. Headers repeat the same spellings (and
 * template instantiations) thousands of times, and normalisation is pure, so a
 * small bounded cache avoids running the regexes again for each occurrence.
 * @type {Map<string,string>}
 */
const NORMALIZE_CACHE = new Map();
const NORMALIZE_CACHE_MAX = 4096;

/**
 * Split declaration specifiers from the first declarator's leading
 * pointer/reference tokens. `Bytef *scan, *strend;` shares the specifier
 * `Bytef`; each declarator contributes its own `*`.
 * @param {string[]} parts
 */
function declarationBaseParts(parts) {
  const out = parts.slice();
  while (out.length) {
    const t = out[out.length - 1];
    if (t === '*' || t === '&' || t === '&&' ||
        t === 'const' || t === 'volatile') {
      out.pop();
      continue;
    }
    break;
  }
  return out;
}

/**
 * Recognise an inline function-pointer declarator in a token list:
 * `Ret ( * [const] NAME ) ( params )`. Returns its pieces, or null when the
 * tokens do not spell one. Keeping this shape lets the middle end recover a
 * concrete signature instead of collapsing it to `void*`.
 * @param {string[]} parts
 */
function fnPtrDeclaratorParts(parts) {
  for (let k = 0; k + 4 < parts.length; k++) {
    if (parts[k] !== '(' || parts[k + 1] !== '*') continue;
    let n = k + 2;
    while (parts[n] === 'const' || parts[n] === 'volatile') n++;
    const name = parts[n];
    if (!/^[A-Za-z_]\w*$/.test(String(name)) || parts[n + 1] !== ')') continue;
    if (parts[n + 2] !== '(') continue;
    let depth = 0;
    let close = -1;
    for (let i = n + 2; i < parts.length; i++) {
      if (parts[i] === '(') depth++;
      else if (parts[i] === ')') {
        depth--;
        if (depth === 0) { close = i; break; }
      }
    }
    if (close < 0) continue;
    return {
      name,
      ret: parts.slice(0, k),
      params: parts.slice(n + 3, close),
    };
  }
  return null;
}

/**
 * Split a function-type declarator (`typedef Ret Name(params);`) into its
 * alias name, return-type tokens and parameter tokens. Unlike
 * {@link fnPtrDeclaratorParts} the declarator has no `(*name)` group: the
 * alias names a function type, and `Name *` is the function pointer.
 * @param {string[]} parts
 */
function functionTypeDeclaratorParts(parts) {
  const last = parts.length - 1;
  if (last < 2 || parts[last] !== ')') return null;
  let depth = 0;
  let open = -1;
  for (let i = last; i >= 0; i--) {
    if (parts[i] === ')') depth++;
    else if (parts[i] === '(') {
      depth--;
      if (depth === 0) { open = i; break; }
    }
  }
  if (open < 1) return null;
  const name = parts[open - 1];
  if (!/^[A-Za-z_]\w*$/.test(String(name))) return null;
  return {
    name,
    ret: parts.slice(0, open - 1),
    params: parts.slice(open + 1, last),
  };
}

/** Split a token list on top-level commas. */
function splitTokenGroups(tokens) {
  const out = [];
  let depth = 0;
  /** @type {string[]} */
  let cur = [];
  for (const t of tokens) {
    if (t === '(' || t === '<' || t === '[') depth++;
    else if (t === ')' || t === '>' || t === ']') depth--;
    if (t === ',' && depth === 0) {
      if (cur.length) out.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Canonical `Ret (*)(types)` spelling for an inline function pointer. Parameter
 * names are dropped; the middle end only needs the signature.
 * @param {string[]} retParts @param {string[][]} paramGroups
 */
function fnPtrRawType(retParts, paramGroups) {
  const ret = retParts.join(' ').trim() || 'void';
  const params = paramGroups.map((g) => {
    const toks = g.slice();
    const last = String(toks[toks.length - 1]);
    const prev = String(toks[toks.length - 2] || '');
    const isTypeWord = TYPE_KEYWORDS.has(last) ||
      /^(?:const|volatile|struct|class|union|enum|typename)$/.test(last);
    // An elaborated or qualified type ends in an identifier that is itself
    // the type (`struct Foo`, `const Foo`), so that name must stay.
    const prevIsQualifier =
      /^(?:const|volatile|struct|class|union|enum|typename)$/.test(prev);
    // Drop a trailing parameter name: `int count` and `Foo *value` carry a
    // name after a type or a pointer/reference marker, while `unsigned long`
    // and `struct Foo` are just types.
    if (toks.length >= 2 && /^[A-Za-z_]\w*$/.test(last) && !isTypeWord &&
        (prev === '*' || prev === '&' || prev === '&&' || !prevIsQualifier)) {
      toks.pop();
    }
    return toks.join(' ').trim();
  }).filter(Boolean);
  return `${ret} (*)(${params.join(', ')})`;
}

function normalizeType(t) {
  const cached = NORMALIZE_CACHE.get(t);
  if (cached !== undefined) return cached;
  const result = computeNormalizedType(t);
  if (NORMALIZE_CACHE.size >= NORMALIZE_CACHE_MAX) NORMALIZE_CACHE.clear();
  NORMALIZE_CACHE.set(t, result);
  return result;
}

function computeNormalizedType(t) {
  // Preserve template types as-is (e.g., std::unique_ptr<int>)
  if (t.includes('<') && t.includes('>')) {
    // Clean up spacing: remove spaces around :: and inside <>
    return t
      .replace(/\s*::\s*/g, '::')
      .replace(/\s*<\s*/g, '<')
      .replace(/\s*>\s*/g, '>')
      .replace(/\s*,\s*/g, ', ')
      .trim();
  }
  
  const s = t.replace(/\b(const|constexpr|volatile|static|inline|virtual|explicit|mutable|register|extern)\b/g, '').trim();
  // Elaborated record spellings (`struct S_s*`) name the same record as the
  // bare tag (`S_s*`); codegen registers classes/enums under the tag name only.
  const s2 = s.replace(/^\s*(?:struct|class|union|enum)\s+(?=[A-Za-z_])/, '').trim();
  const low = s2.toLowerCase();
  // Pointers and references carry semantic information for codegen (address
  // arithmetic vs integer arithmetic), so keep them on the normalised type.
  const ptrDepth = (s.match(/\*/g) || []).length;
  const refDepth = (s.match(/&/g) || []).length;
  /** @type {string} */
  let base;
  // Match whole words only to avoid false positives like 'Point' matching 'int'
  if (/\bchar\b/.test(low)) base = 'char';
  else if (/\bbool\b/.test(low)) base = 'int';
  else if (/\b(float|double)\b/.test(low)) base = 'float';
  else if (/\blong\b/.test(low)) base = 'long';
  else if (/\b(int|short)\b/.test(low)) base = 'int';
  else if (/\bstring\b/.test(low)) base = 'string';
  // Preserve class names (e.g., 'Box', 'Point') for field resolution.
  else base = s2.replace(/[*&\s]+/g, '').trim();
  if (ptrDepth > 0 || refDepth > 0) {
    // Keep `char` visible so `char*` still maps to the string type.
    const elem = /\bchar\b/.test(low) ? 'char' : /\bbool\b/.test(low) ? 'bool' : base;
    // References stay distinct from pointers: `T&` aliases its referent,
    // `T*` stores an address. Codegen needs to tell them apart.
    return elem + '*'.repeat(ptrDepth) + '&'.repeat(refDepth);
  }
  return base;
}

/** Split a rendered template argument list (`<int, T*>`) at top-level commas. */
function splitTemplateArgs(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('<') || !s.endsWith('>')) return [];
  const inner = s.slice(1, -1);
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '<') depth++;
    else if (c === '>') depth--;
    if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Value of a C99 hexadecimal floating constant (`0x1.8p3`). JavaScript's
 * `parseFloat` does not understand this form, so split the mantissa and apply
 * the binary exponent explicitly.
 * @param {string} s @returns {number}
 */
function parseHexFloat(s) {
  let str = String(s).replace(/[_']/g, '');
  let sign = 1;
  if (str[0] === '+' || str[0] === '-') {
    if (str[0] === '-') sign = -1;
    str = str.slice(1);
  }
  // Numeric suffixes are stripped by the lexer; callers passing raw text may
  // still include a trailing `f`/`l` after the exponent.
  const m = /^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?(?:[pP]([+-]?\d+))?[fFlL]?$/.exec(str);
  if (!m) return NaN;
  let mant = m[1] ? parseInt(m[1], 16) : 0;
  const frac = m[2] || '';
  for (let k = 0; k < frac.length; k++) {
    mant += parseInt(frac[k], 16) / Math.pow(16, k + 1);
  }
  const exp = m[3] ? parseInt(m[3], 10) : 0;
  return sign * mant * Math.pow(2, exp);
}

function parseCPPNumber(s) {
  let str = s;
  if (str.indexOf('_') !== -1) str = str.replace(/_/g, '');
  if (str.length > 1 && str.charCodeAt(0) === 48) {
    const c1 = str.charCodeAt(1);
    if (c1 === 120 || c1 === 88) return parseInt(str.slice(2), 16); // 0x / 0X
    if (c1 === 98 || c1 === 66) return parseInt(str.slice(2), 2); // 0b / 0B
    if (c1 >= 48 && c1 <= 55 && /^0[0-7]+$/.test(str)) return parseInt(str, 8);
  }
  // Fast path for the overwhelmingly common plain decimal integer.
  let allDigits = str.length > 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) { allDigits = false; break; }
  }
  if (allDigits) return parseInt(str, 10) || 0;
  if (str.indexOf('.') !== -1 || str.indexOf('e') !== -1 || str.indexOf('E') !== -1) {
    return Math.trunc(parseFloat(str));
  }
  return parseInt(str, 10) || 0;
}

/**
 * Exact value of an integer literal, or null when `s` is not one. Unlike
 * `parseCPPNumber`, this keeps all 64 bits: `0xffffffffffffffff` yields
 * 18446744073709551615n rather than rounding to 2^64.
 * @param {string} s @returns {bigint|null}
 */
function parseCPPIntegerBig(s) {
  let str = s;
  if (str.indexOf('_') !== -1) str = str.replace(/_/g, '');
  if (!str) return null;
  if (str.length > 1 && str.charCodeAt(0) === 48) {
    const c1 = str.charCodeAt(1);
    if (c1 === 120 || c1 === 88) {
      return /^[0-9a-fA-F]+$/.test(str.slice(2)) ? BigInt(str) : null;
    }
    if (c1 === 98 || c1 === 66) {
      return /^[01]+$/.test(str.slice(2)) ? BigInt(str) : null;
    }
    if (c1 >= 48 && c1 <= 55 && /^0[0-7]+$/.test(str)) {
      return BigInt('0o' + str.slice(1));
    }
  }
  return /^[0-9]+$/.test(str) ? BigInt(str) : null;
}
