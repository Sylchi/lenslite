/**
 * Textual LLVM IR -> MIR front end.
 *
 * The parser covers the scalar, pointer and aggregate surface that maps
 * directly onto MIR: modules, named types, globals, constant expressions,
 * functions, blocks, arithmetic, comparisons, casts, GEP, calls, phi, select
 * and the brace/switch terminators. Vector and exception instructions are
 * recognised by the grammar but rejected with a line-numbered error; they are
 * never silently approximated.
 *
 * Keeping this as a front end (rather than a second backend pipeline) means
 * every existing MIR target — native ELF, PE, wasm, LLVM IR, PTX, SPIR-V —
 * consumes `.ll` input without a target-specific branch.
 */

import {
  T, ptr, array, struct, func, classType, defineStruct,
  typeWidth, typeAlign,
} from '../mir/types.js';
import { createModule, createFunction, Builder } from '../mir/ir.js';

export class LLVMError extends Error {
  /** @param {string} message @param {string} [file] @param {number} [line] */
  constructor(message, file = '', line = 0) {
    super(`${file || '<llvm>'}:${line || '?'}: ${message}`);
    this.name = 'LLVMError';
    this.file = file || null;
    this.line = line || null;
  }
}

const TYPE_KEYWORDS = new Set([
  'void', 'half', 'bfloat', 'float', 'double', 'fp128', 'x86_fp80',
  'ppc_fp128', 'label', 'metadata', 'token', 'opaque', 'ptr',
  'x86_mmx', 'x86_amx',
]);

const MODIFIERS = new Set([
  'dso_local', 'dso_preemptable', 'local_unnamed_addr', 'unnamed_addr',
  'local_unnamed_address', 'extern_weak', 'thread_local', 'externally_initialized',
  'common', 'appending', 'available_externally', 'linkonce', 'linkonce_odr',
  'weak', 'weak_odr', 'internal', 'private', 'external', 'default', 'hidden',
  'protected', 'dllimport', 'dllexport', 'noundef', 'nocapture', 'noalias',
  'nonnull', 'readonly', 'readnone', 'writeonly', 'argmemonly', 'inreg',
  'byval', 'byref', 'sret', 'align', 'dereferenceable', 'dereferenceable_or_null',
  'swiftself', 'swiftasync', 'swifterror', 'returned', 'immarg', 'nest',
  'noext', 'nofree', 'nosync', 'willreturn', 'mustprogress', 'presplitcoroutine',
  'speculatable', 'sanitize_address', 'sanitize_memory', 'sanitize_thread',
]);

const CALL_MODIFIERS = new Set([
  'fast', 'nnan', 'ninf', 'nsz', 'arcp', 'contract', 'afn', 'reassoc',
  'nuw', 'nsw', 'exact', 'inbounds', 'volatile', 'atomic', 'unordered',
  'monotonic', 'acquire', 'release', 'acq_rel', 'seq_cst', 'syncscope',
  'tail', 'musttail', 'notail', 'alwaysinline', 'noinline', 'nounwind',
  'readonly', 'readnone', 'memory', 'nofree', 'willreturn', 'cold', 'hot',
  'optnone', 'optforfuzzing', 'builtin', 'no-builtin', 'noduplicate',
  'noreturn', 'norecurse', 'nobuiltin', 'nocallback', 'nosync', 'nounwind',
]);

const BINOPS = new Set([
  'add', 'sub', 'mul', 'udiv', 'sdiv', 'urem', 'srem', 'shl', 'lshr',
  'ashr', 'and', 'or', 'xor', 'fadd', 'fsub', 'fmul', 'fdiv', 'frem',
]);

const CAST_OPS = new Set([
  'trunc', 'zext', 'sext', 'fptrunc', 'fpext', 'fptoui', 'fptosi', 'uitofp',
  'sitofp', 'ptrtoint', 'inttoptr', 'bitcast', 'addrspacecast',
]);

const CONST_EXPR_OPS = new Set([
  ...BINOPS, ...CAST_OPS, 'getelementptr', 'icmp', 'fcmp', 'select',
  'extractvalue', 'insertvalue', 'shufflevector', 'extractelement',
  'insertelement', 'blockaddress',
]);

const ICMP_PREDS = new Set(['eq', 'ne', 'slt', 'sle', 'sgt', 'sge', 'ult', 'ule', 'ugt', 'uge']);
const FCMP_PREDS = new Set(['false', 'oeq', 'ogt', 'oge', 'olt', 'ole', 'one', 'ord',
  'ueq', 'ugt', 'uge', 'ult', 'ule', 'une', 'uno', 'true']);

/** LLVM floating predicate -> MIR predicate (unsupported ones are approximated
 * only where LLVM's own ordered/unordered boolean form is expressible). */
const FCMP_MIR = {
  oeq: 'oeq', one: 'one', olt: 'olt', ole: 'ole', ogt: 'ogt', oge: 'oge',
  ord: 'ord', uno: 'uno', ueq: 'oeq', une: 'one', ugt: 'ogt', uge: 'oge',
  ult: 'olt', ule: 'ole',
};

const PTX_FLOAT_KINDS = new Set(['float', 'double', 'half', 'bfloat', 'fp128', 'x86_fp80', 'ppc_fp128']);
const INTEGER_RE = /^i(\d+)$/;

/* ------------------------------------------------------------------ lexer */

/**
 * @typedef {{kind: string, value: string, line: number}} Token
 * @param {string} text
 * @returns {Token[]}
 */
function tokenize(text) {
  const src = String(text);
  const toks = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const isIdentStart = (c) => /[A-Za-z$._]/.test(c);
  const isIdent = (c) => /[A-Za-z0-9$._\-]/.test(c);

  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === ';') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let out = '';
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < n) {
          out += src[j] + src[j + 1];
          j += 2;
        } else out += src[j++];
      }
      toks.push({ kind: 'string', value: out, line });
      i = j + 1;
      continue;
    }
    if (c === 'c' && src[i + 1] === '"') {
      let j = i + 2;
      let out = '';
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < n) {
          // LLVM escapes: \\, \xx (two hex digits), and the C set.
          if (/[0-9A-Fa-f]/.test(src[j + 1]) && /[0-9A-Fa-f]/.test(src[j + 2] || '')) {
            out += String.fromCharCode(parseInt(src.slice(j + 1, j + 3), 16));
            j += 3;
          } else {
            const e = src[j + 1];
            out += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r'
              : e === '0' ? '\0' : e === '\\' ? '\\' : e === '"' ? '"' : e;
            j += 2;
          }
        } else out += src[j++];
      }
      toks.push({ kind: 'cstring', value: out, line });
      i = j + 1;
      continue;
    }
    if (c === '%' || c === '@') {
      const sigil = c;
      let j = i + 1;
      let name = '';
      if (src[j] === '"') {
        j++;
        while (j < n && src[j] !== '"') {
          if (src[j] === '\\' && j + 1 < n) { name += src[j + 1]; j += 2; }
          else name += src[j++];
        }
        j++;
      } else {
        while (j < n && /[A-Za-z0-9$._\-]/.test(src[j])) name += src[j++];
      }
      toks.push({ kind: sigil === '%' ? 'local' : 'global', value: name, line });
      i = j;
      continue;
    }
    if (c === '!') {
      let j = i + 1;
      let name = '';
      while (j < n && /[A-Za-z0-9$._]/.test(src[j])) name += src[j++];
      toks.push({ kind: 'meta', value: name, line });
      i = j;
      continue;
    }
    if (c === '#') {
      let j = i + 1;
      let name = '';
      while (j < n && /[A-Za-z0-9$._]/.test(src[j])) name += src[j++];
      toks.push({ kind: 'attr', value: name, line });
      i = j;
      continue;
    }
    if (c === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      toks.push({ kind: 'punct', value: '...', line });
      i += 3;
      continue;
    }
    const numberStart = /[0-9]/.test(c) ||
      (c === '-' && /[0-9x.]/.test(src[i + 1] || '')) ||
      (c === '+' && /[0-9x.]/.test(src[i + 1] || '')) ||
      (c === '.' && /[0-9]/.test(src[i + 1] || ''));
    if (numberStart) {
      let j = i;
      if (src[j] === '-' || src[j] === '+') j++;
      if (src[j] === '0' && (src[j + 1] === 'x' || src[j + 1] === 'X')) {
        j += 2;
        // LLVM hex float prefixes: 0xK, 0xL, 0xM, 0xH, 0xR, 0xQ, 0xS.
        if (/[KLMHRQSPTUVW]/.test(src[j] || '')) j++;
        while (j < n && /[0-9A-Fa-f]/.test(src[j])) j++;
      } else {
        while (j < n && /[0-9]/.test(src[j])) j++;
        if (src[j] === '.' && /[0-9]/.test(src[j + 1] || '')) {
          j++;
          while (j < n && /[0-9]/.test(src[j])) j++;
        }
        if (src[j] === 'e' || src[j] === 'E') {
          j++;
          if (src[j] === '+' || src[j] === '-') j++;
          while (j < n && /[0-9]/.test(src[j])) j++;
        }
      }
      toks.push({ kind: 'number', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdent(src[j])) j++;
      toks.push({ kind: 'id', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    if ('[]{}()<>,=:*'.includes(c)) {
      toks.push({ kind: 'punct', value: c, line });
      i++;
      continue;
    }
    if (c === '-' || c === '+') {
      toks.push({ kind: 'punct', value: c, line });
      i++;
      continue;
    }
    // Unknown punctuation is kept so the parser can report a useful position.
    toks.push({ kind: 'punct', value: c, line });
    i++;
  }
  toks.push({ kind: 'eof', value: '', line });
  return toks;
}

/* ---------------------------------------------------------------- parser */

class Parser {
  /**
   * @param {string} text
   * @param {string} [file]
   * @param {{target?: any, name?: string}} [opts]
   */
  constructor(text, file = '', opts = {}) {
    this.text = text;
    this.file = file;
    this.opts = opts;
    this.toks = tokenize(text);
    this.pos = 0;
    this.module = createModule(opts.name || 'module', targetFor(opts.target));
    /** @type {Map<string, any>} named type expressions */
    this.typeExprs = new Map();
    /** @type {Map<string, any>} resolved named types */
    this.typeCache = new Map();
    /** @type {Set<string>} names currently being resolved (recursive structs) */
    this.resolving = new Set();
    /** @type {Set<string>} */
    this.declaredFunctions = new Set();
    this.lambda = 0;
    // Private compiler-generated globals must stay unique when several IR
    // modules are linked into one image.
    const base = String(file || 'llvm').split('/').pop().replace(/[^A-Za-z0-9_.]/g, '_');
    this.prefix = `.${base || 'llvm'}`;
  }

  tempName(kind) {
    return `${this.prefix}.${kind}${this.lambda++}`;
  }

  /* ---------------------------------------------------------- token helpers */

  peek(offset = 0) { return this.toks[Math.min(this.pos + offset, this.toks.length - 1)]; }
  next() {
    const t = this.peek();
    if (t.kind !== 'eof') {
      this.pos++;
      this.prev = t;
    }
    return t;
  }
  is(value, offset = 0) { const t = this.peek(offset); return t.value === value; }
  isKind(kind, offset = 0) { return this.peek(offset).kind === kind; }
  eat(value) { if (this.is(value)) { this.pos++; return true; } return false; }
  expect(value) {
    if (!this.eat(value)) throw this.err(`expected '${value}', got '${this.peek().value}'`);
  }
  expectKind(kind) {
    const t = this.next();
    if (t.kind !== kind) throw this.err(`expected ${kind}, got '${t.value}'`, t);
    return t;
  }
  err(message, token = this.peek()) {
    return new LLVMError(message, this.file, token && token.line);
  }
  line() { return this.peek().line; }

  /* ------------------------------------------------------------- top level */

  parseModule() {
    while (!this.isKind('eof')) {
      const t = this.peek();
      if (t.value === 'source_filename' || t.value === 'target' ||
          t.value === 'uselistorder' || t.value === 'uselistorder_bb' ||
          t.value === 'comdat' || t.value === 'module') {
        this.skipLine();
        continue;
      }
      if (t.value === 'attributes') { this.skipLine(); continue; }
      if (t.kind === 'meta') { this.skipLine(); continue; }
      if (t.value === 'define') { this.parseDefine(); continue; }
      if (t.value === 'declare') { this.parseDeclare(); continue; }
      if (t.kind === 'global') { this.parseGlobal(); continue; }
      if (t.kind === 'local' && this.is('=', 1) && this.is('type', 2)) {
        this.parseTypeDefinition();
        continue;
      }
      if (t.value.startsWith('$') || t.value === 'null' || t.kind === 'punct') {
        // `$name = comdat ...` and a stray directive; harmless to skip.
        this.skipLine();
        continue;
      }
      throw this.err(`unexpected top-level token '${t.value}'`, t);
    }
    // Definitions supersede declarations with the same spelling.
    const defined = new Set(this.module.functions.map((f) => f.name));
    this.module.declares = this.module.declares.filter((d) => !defined.has(d.name));
    return this.module;
  }

  skipLine() {
    const line = this.line();
    while (!this.isKind('eof') && this.line() === line) this.next();
    if (this.isKind('eof')) return;
  }

  skipBalanced(open, close) {
    this.expect(open);
    let depth = 1;
    while (!this.isKind('eof') && depth > 0) {
      const t = this.next();
      if (t.value === open) depth++;
      else if (t.value === close) depth--;
    }
  }

  parseTypeDefinition() {
    const name = this.next().value;
    this.expect('=');
    this.expect('type');
    if (this.is('opaque')) {
      this.next();
      this.typeExprs.set(name, { kind: 'opaque' });
      return;
    }
    this.typeExprs.set(name, this.parseTypeExpr());
  }

  /* ---------------------------------------------------------------- types */

  /** Parse a complete type expression (postfix pointer and function form). */
  parseTypeExpr() {
    let t = this.parseTypePrimary();
    // Function type: `i32 (i8*, ...)`.
    if (this.is('(')) {
      const params = this.parseParamTypes();
      let varargs = false;
      if (params.varargs) varargs = true;
      t = { kind: 'func', ret: t, params: params.types, varargs };
    }
    while (this.eat('*')) t = { kind: 'ptr', elem: t };
    return t;
  }

  parseParamTypes() {
    this.expect('(');
    const types = [];
    let varargs = false;
    while (!this.eat(')')) {
      if (this.eat('...')) { varargs = true; this.expect(')'); break; }
      // Parameter attributes can precede the type in declarations.
      while (this.peek().kind === 'id' && MODIFIERS.has(this.peek().value)) this.next();
      types.push(this.parseTypeExpr());
      if (!this.eat(',')) { this.expect(')'); break; }
    }
    return { types, varargs };
  }

  parseTypePrimary() {
    const t = this.peek();
    if (t.kind === 'punct') {
      if (t.value === '[') {
        this.next();
        const count = this.expectNumber();
        this.expect('x');
        const elem = this.parseTypeExpr();
        this.expect(']');
        return { kind: 'array', count, elem };
      }
      if (t.value === '{') {
        this.next();
        const fields = this.parseStructFields('}');
        return { kind: 'struct', fields, packed: false };
      }
      if (t.value === '<') {
        this.next();
        if (this.eat('{')) {
          const fields = this.parseStructFields('}');
          this.expect('>');
          return { kind: 'struct', fields, packed: true };
        }
        const count = this.expectNumber();
        this.expect('x');
        const elem = this.parseTypeExpr();
        this.expect('>');
        return { kind: 'vector', count, elem };
      }
      throw this.err(`expected a type, got '${t.value}'`, t);
    }
    if (t.kind === 'local') {
      this.next();
      return { kind: 'named', name: t.value };
    }
    if (t.kind !== 'id') throw this.err(`expected a type, got '${t.value}'`, t);
    const word = t.value;
    if (INTEGER_RE.test(word)) {
      this.next();
      return { kind: 'int', bits: Number(word.slice(1).match(/\d+/)[0]) };
    }
    if (word === 'ptr') {
      this.next();
      let addrspace = 0;
      if (this.is('addrspace')) {
        this.next();
        this.expect('(');
        addrspace = this.expectNumber();
        this.expect(')');
      }
      return { kind: 'ptr', elem: { kind: 'void' }, addrspace };
    }
    if (word === 'void') { this.next(); return { kind: 'void' }; }
    if (word === 'half' || word === 'bfloat') { this.next(); return { kind: 'float', kindName: word, bits: 16 }; }
    if (word === 'float') { this.next(); return { kind: 'float', kindName: 'float', bits: 32 }; }
    if (word === 'double') { this.next(); return { kind: 'float', kindName: 'double', bits: 64 }; }
    if (word === 'fp128' || word === 'ppc_fp128') { this.next(); return { kind: 'float', kindName: word, bits: 128 }; }
    if (word === 'x86_fp80') { this.next(); return { kind: 'float', kindName: word, bits: 80 }; }
    if (word === 'label') { this.next(); return { kind: 'label' }; }
    if (word === 'metadata' || word === 'token') { this.next(); return { kind: 'special', name: word }; }
    if (word === 'opaque') { this.next(); return { kind: 'opaque' }; }
    if (word === 'x86_mmx' || word === 'x86_amx') {
      throw this.err(`unsupported target type '${word}'`, t);
    }
    if (TYPE_KEYWORDS.has(word)) { this.next(); return { kind: word }; }
    // A bare identifier can only be a type in a few extension spellings.
    throw this.err(`expected a type, got '${word}'`, t);
  }

  parseStructFields(close) {
    const fields = [];
    while (!this.eat(close)) {
      fields.push(this.parseTypeExpr());
      if (!this.eat(',')) { this.expect(close); break; }
    }
    return fields;
  }

  expectNumber() {
    const t = this.next();
    if (t.kind !== 'number') throw this.err(`expected a number, got '${t.value}'`, t);
    return Number(t.value);
  }

  /** Resolve a parsed type expression to a MIR type. */
  resolveType(expr) {
    if (!expr) return T.void;
    switch (expr.kind) {
      case 'void': return T.void;
      case 'int': return intType(expr.bits);
      case 'float': return floatType(expr.bits);
      case 'ptr': return ptr(this.resolveType(expr.elem || { kind: 'void' }));
      case 'array': return array(expr.count, this.resolveType(expr.elem));
      case 'vector': {
        const t = array(expr.count, this.resolveType(expr.elem));
        return { ...t, vector: true };
      }
      case 'struct': {
        const fields = expr.fields.map((f, i) => ({ name: `f${i}`, type: this.resolveType(f) }));
        return struct(`anon${this.lambda++}`, fields, { packed: !!expr.packed });
      }
      case 'func': return func(expr.params.map((p) => this.resolveType(p)), this.resolveType(expr.ret), !!expr.varargs);
      case 'named': return this.resolveNamed(expr.name);
      case 'opaque': return { kind: 'opaque' };
      case 'label': return { kind: 'label' };
      case 'special': return { kind: 'special', name: expr.name };
      default: throw this.err(`cannot resolve type '${expr.kind}'`);
    }
  }

  resolveNamed(name) {
    if (this.typeCache.has(name)) return this.typeCache.get(name);
    const expr = this.typeExprs.get(name);
    if (!expr) {
      // Forward reference to an undefined named type. LLVM permits recursive
      // pointers before the definition, so return an opaque placeholder.
      return { kind: 'opaque', name };
    }
    if (expr.kind === 'opaque') {
      const t = classType(name);
      this.typeCache.set(name, t);
      return t;
    }
    if (expr.kind === 'struct') {
      const t = classType(name);
      this.typeCache.set(name, t);
      const fields = expr.fields.map((f, i) => ({ name: `f${i}`, type: this.resolveType(f) }));
      defineStruct(t, fields, { packed: !!expr.packed });
      return t;
    }
    this.typeCache.set(name, T.void); // break cycles for non-struct aliases
    const resolved = this.resolveType(expr);
    this.typeCache.set(name, resolved);
    return resolved;
  }

  /* -------------------------------------------------------------- globals */

  parseGlobal() {
    const nameTok = this.next();
    const name = nameTok.value;
    this.expect('=');
    const mods = this.parseModifiers();
    if (this.is('alias') || this.is('ifunc')) {
      throw this.err(`global alias/ifunc '${name}' is not supported yet`);
    }
    let kind = 'global';
    if (this.is('global') || this.is('constant')) kind = this.next().value;
    else throw this.err(`expected 'global' or 'constant' for @${name}`);
    // `external global <type>` has no initializer.
    const typeExpr = this.parseTypeExpr();
    const type = this.resolveType(typeExpr);
    // MIR uses `linkage: 'external'` to mean "no storage in this image". A
    // normal LLVM definition has external *visibility* but still owns storage,
    // so it must not be marked external here.
    const g = {
      name,
      linkage: mods.external ? 'external' : (mods.linkage || 'global'),
      kind: kind === 'constant' ? 'constant' : 'global',
      type,
      count: 1,
      align: mods.align || typeAlign(type),
      external: mods.external || false,
      constant: kind === 'constant',
    };
    if (type.kind === 'array') g.count = type.count;
    if (!mods.external && !this.is(',') && !this.isKind('eof')) {
      const init = this.parseInitializer(type);
      if (type.kind === 'array' && type.elem.kind === 'i8' && init.kind === 'bytes') {
        g.kind = 'bytes';
        g.bytes = init.value;
        g.count = type.count || (init.value.length + 1);
        g.init = { kind: 'bytes' };
      } else {
        g.init = init;
      }
    }
    // Trailing `, align N`, `, section`, `, comdat(...)`, metadata.
    while (this.eat(',')) {
      if (this.is('align')) {
        this.next();
        g.align = this.expectNumber();
      } else if (this.is('section') || this.is('partition') || this.is('comdat')) {
        this.next();
        if (this.peek().kind === 'string' || this.peek().kind === 'id') this.next();
        else if (this.is('(')) this.skipBalanced('(', ')');
      } else if (this.peek().kind === 'meta') {
        this.skipLine();
      } else {
        // Unknown trailing attribute: consume one token.
        this.next();
      }
    }
    if (!g.init && !g.external && g.kind !== 'bytes') g.init = { kind: 'zero' };
    this.module.globals.push(g);
    return g;
  }

  parseModifiers() {
    const out = { linkage: null, external: false, align: 0 };
    for (;;) {
      const t = this.peek();
      if (t.kind !== 'id') break;
      if (t.value === 'align') {
        this.next();
        out.align = this.expectNumber();
        continue;
      }
      if (!MODIFIERS.has(t.value)) break;
      this.next();
      if (t.value === 'external') out.external = true;
      if (['internal', 'private', 'weak', 'weak_odr', 'linkonce', 'linkonce_odr',
        'common', 'available_externally', 'external'].includes(t.value)) {
        out.linkage = t.value;
      }
      if (t.value === 'thread_local') {
        if (this.is('(')) this.skipBalanced('(', ')');
      }
      if (t.value === 'dereferenceable' || t.value === 'dereferenceable_or_null') {
        if (this.peek().kind === 'number') this.next();
      }
      if (t.value === 'byval' || t.value === 'byref' || t.value === 'sret') {
        if (this.is('(')) this.skipBalanced('(', ')');
      }
    }
    if (out.external) out.linkage = 'external';
    return out;
  }

  /* --------------------------------------------------------- initializers */

  parseInitializer(type) {
    const t = this.peek();
    if (t.value === '(') {
      this.next();
      const v = this.parseInitializer(type);
      this.expect(')');
      return v;
    }
    if (t.kind === 'number') {
      this.next();
      return { kind: isFloat(type) ? 'float' : 'int', value: numberValue(t.value, type) };
    }
    if (t.value === 'true' || t.value === 'false') {
      this.next();
      return { kind: 'int', value: t.value === 'true' ? 1 : 0 };
    }
    if (t.value === 'zeroinitializer' || t.value === 'undef' || t.value === 'poison') {
      this.next();
      return { kind: 'zero' };
    }
    if (t.value === 'null') { this.next(); return { kind: 'int', value: 0 }; }
    if (t.kind === 'cstring') {
      this.next();
      return { kind: 'bytes', value: t.value };
    }
    if (t.kind === 'global') {
      this.next();
      return { kind: 'addr', global: t.value, offset: 0 };
    }
    if (t.kind === 'local') {
      // blockaddress or metadata; not a constant initializer.
      throw this.err(`unsupported initializer '${t.value}'`, t);
    }
    if (t.value === '[') {
      this.next();
      const elems = [];
      const elemType = type && type.kind === 'array' ? type.elem : null;
      while (!this.eat(']')) {
        let et = elemType;
        if (this.startsType()) {
          et = this.resolveType(this.parseTypeExpr());
        }
        elems.push(this.parseInitializer(et));
        if (!this.eat(',')) { this.expect(']'); break; }
      }
      return { kind: 'array', elems };
    }
    if (t.value === '{' || (t.value === '<' && this.is('{', 1))) {
      const packed = t.value === '<';
      if (packed) this.next();
      this.expect('{');
      const fields = type && type.kind === 'struct' ? type.fields : null;
      const elems = [];
      const names = [];
      let i = 0;
      while (!this.eat('}')) {
        let ft = fields && fields[i] ? fields[i].type : null;
        if (this.startsType()) ft = this.resolveType(this.parseTypeExpr());
        elems.push(this.parseInitializer(ft));
        if (ft && fields && fields[i]) names.push(fields[i].name);
        i++;
        if (!this.eat(',')) { this.expect('}'); break; }
      }
      if (packed) this.expect('>');
      return { kind: 'struct', elems, names };
    }
    if (t.kind === 'id' && CONST_EXPR_OPS.has(t.value)) {
      return this.parseGlobalConstantExpr(type);
    }
    throw this.err(`unsupported initializer '${t.value}'`, t);
  }

  startsType() {
    const t = this.peek();
    if (t.kind === 'local') return true;
    if (t.kind !== 'id') return false;
    return INTEGER_RE.test(t.value) || TYPE_KEYWORDS.has(t.value) ||
      t.value === 'ptr';
  }

  /**
   * Fold a constant expression used in a global initializer. Only the forms
   * that reduce to an address or integer are accepted; anything else is a
   * loud error rather than a zero.
   */
  parseGlobalConstantExpr(type) {
    const op = this.next().value;
    if (op === 'getelementptr') {
      this.eat('inbounds'); this.eat('nuw'); this.eat('nusw');
      if (this.is('inrange')) {
        this.next();
        if (this.is('(')) this.skipBalanced('(', ')');
      }
      const srcExpr = this.parseTypeExpr();
      this.expect(',');
      // Pointer part may be `ptr @g` or a typed pointer expression.
      this.parseTypeExpr();
      const base = this.peek();
      if (base.kind !== 'global') throw this.err('global GEP base must be a global');
      this.next();
      let src = this.resolveType(srcExpr);
      let offset = 0;
      let first = true;
      while (this.eat(',')) {
        this.parseTypeExprIfPresent();
        const idx = this.next();
        if (idx.kind !== 'number') throw this.err('global GEP index must be constant');
        const value = Number(idx.value);
        if (first) {
          offset += value * typeWidth(src);
          first = false;
        } else if (src.kind === 'array') {
          offset += value * typeWidth(src.elem);
          src = src.elem;
        } else if (src.kind === 'struct') {
          const f = (src.fields || [])[value];
          if (!f) throw this.err(`global GEP struct index ${value} out of range`);
          offset += f.offset;
          src = f.type;
        } else if (src.kind === 'ptr') {
          offset += value * 8;
          src = src.elem;
        } else break;
      }
      return { kind: 'addr', global: base.value, offset };
    }
    if (op === 'bitcast' || op === 'addrspacecast' || op === 'ptrtoint' ||
        op === 'inttoptr') {
      this.parseTypeExpr();
      const v = this.parseInitializer(type);
      this.expect('to');
      this.parseTypeExpr();
      return v;
    }
    if (BINOPS.has(op) || op === 'icmp' || op === 'fcmp') {
      // Constant integer arithmetic with global operands is rare; reject the
      // operation but keep the first operand if it is a plain address.
      throw this.err(`global constant expression '${op}' is not supported yet`);
    }
    throw this.err(`global constant expression '${op}' is not supported yet`);
  }

  parseTypeExprIfPresent() {
    if (this.startsType()) return this.parseTypeExpr();
    return null;
  }

  /* ------------------------------------------------------------- declares */

  parseDeclare() {
    this.expect('declare');
    this.parseModifiers();
    // Calling conventions and return attributes.
    while (this.peek().kind === 'id' && !this.startsType() &&
           this.peek().value !== 'void') this.next();
    const retType = this.resolveType(this.parseTypeExpr());
    const nameTok = this.expectKind('global');
    const params = this.parseParamTypes();
    // Remaining attributes (`#0`, nounwind, ...) are irrelevant to MIR and
    // stay on the declaration's own line. Anchor on the last consumed token's
    // line, so a declaration with no trailing attributes never eats the next
    // statement's leading `declare`/`define`.
    const paramsEndLine = this.prev?.line ?? 0;
    while (this.peek().line === paramsEndLine && !this.isKind('eof')) {
      const t = this.peek();
      if (t.kind === 'attr' || t.kind === 'meta' ||
          (t.kind === 'id' && !['declare', 'define', 'global', 'constant',
            'alias', 'ifunc', 'target'].includes(t.value))) {
        this.next();
        if (this.is('(')) this.skipBalanced('(', ')');
        continue;
      }
      break;
    }
    const decl = {
      name: nameTok.value,
      params: params.types.map((p) => this.resolveType(p)),
      retType,
      varargs: params.varargs,
    };
    if (!this.module.declares.some((d) => d.name === decl.name)) {
      this.module.declares.push(decl);
    }
    this.declaredFunctions.add(decl.name);
  }

  /* -------------------------------------------------------------- defines */

  parseDefine() {
    this.expect('define');
    this.parseModifiers();
    // Skip return attributes / calling convention until the return type.
    while (this.peek().kind === 'id' && !this.startsType() &&
           !INTEGER_RE.test(this.peek().value) && this.peek().value !== 'void' &&
           this.peek().value !== 'ptr') {
      this.next();
    }
    const retType = this.resolveType(this.parseTypeExpr());
    const nameTok = this.expectKind('global');
    const paramSpecs = this.parseFunctionParams();
    // Function attributes before the body.
    while (!this.is('{') && !this.isKind('eof')) {
      if (this.is('(')) { this.skipBalanced('(', ')'); continue; }
      this.next();
    }
    this.expect('{');
    const params = paramSpecs.map((p, i) => ({ name: p.name || `arg${i}`, type: p.type }));
    const fn = createFunction(nameTok.value, params, retType, { source: { line: nameTok.line } });
    this.fn = fn;
    this.builder = new Builder(fn);
    this.locals = new Map();
    this.blocks = new Map();
    this.pendingPhis = [];
    this.current = null;
    this.builder.addBlock('entry');
    this.builder.useBlock('entry');
    this.explicitEntry = false;
    for (let i = 0; i < fn.params.length; i++) {
      const spec = paramSpecs[i];
      fn.params[i].name = spec.name || `arg${i}`;
      if (spec.name) this.locals.set(spec.name, { id: `%arg${i}`, type: spec.type });
    }
    this.parseFunctionBody();
    this.finishFunction();
    this.module.functions.push(fn);
    this.fn = null;
    this.builder = null;
  }

  parseFunctionParams() {
    this.expect('(');
    const out = [];
    while (!this.eat(')')) {
      while (this.peek().kind === 'id' && MODIFIERS.has(this.peek().value)) {
        const att = this.next().value;
        if (this.is('(')) this.skipBalanced('(', ')');
        if (att === 'align' && this.peek().kind === 'number') this.next();
      }
      const type = this.resolveType(this.parseTypeExpr());
      let name = null;
      if (this.peek().kind === 'local') name = this.next().value;
      out.push({ type, name });
      if (!this.eat(',')) { this.expect(')'); break; }
    }
    return out;
  }

  parseFunctionBody() {
    while (!this.is('}') && !this.isKind('eof')) {
      if (this.peek().kind === 'local' && this.is(':', 1)) {
        const label = this.next().value;
        this.next();
        this.startBlock(label);
        continue;
      }
      // Bare textual labels (`entry:`, `bb5:`) are semantically identical to
      // `%entry:` — branch operands still spell them with the sigil.
      if ((this.peek().kind === 'id' ||
           (this.peek().kind === 'number' && /^\d+$/.test(this.peek().value))) &&
          this.is(':', 1)) {
        const label = this.next().value;
        this.next();
        this.startBlock(label);
        continue;
      }
      if (this.peek().kind === 'attr') { this.skipLine(); continue; }
      if (this.peek().kind === 'meta') { this.skipLine(); continue; }
      this.parseInstruction();
    }
    this.expect('}');
  }

  startBlock(label) {
    const name = label || `bb${this.blocks.size}`;
    if (name === 'entry' && this.builder.current &&
        this.builder.current.label === 'entry' &&
        this.builder.current.instrs.length === 0) {
      this.explicitEntry = true;
    }
    if (!this.builder.blocks.has(name)) this.builder.addBlock(name);
    this.builder.useBlock(name);
    this.current = name;
  }

  ensureBlock(label) {
    const name = label || `bb${this.blocks.size}`;
    if (!this.builder.blocks.has(name)) this.builder.addBlock(name);
    return name;
  }

  finishFunction() {
    const b = this.builder;
    const fn = this.fn;
    // Resolve phi incoming values after the whole body is known.
    for (const phi of this.pendingPhis) {
      const incoming = [];
      for (const inc of phi.incoming) {
        const block = inc.block;
        const value = this.materializeInBlock(block, inc.value, phi.type);
        incoming.push({ value, block });
      }
      const block = b.blocks.get(phi.block);
      const ins = { id: phi.id, op: 'phi', type: phi.type, incoming };
      block.instrs.unshift(ins);
    }
    // If LLVM's first label was not `entry`, connect the synthetic entry to it.
    const entry = b.blocks.get('entry');
    if (!this.explicitEntry && entry && entry.instrs.length === 0 && !entry.term) {
      const first = fn.blocks.find((x) => x !== entry);
      if (first) entry.term = { op: 'br', target: first.label };
    }
    for (const block of fn.blocks) {
      if (!block.term) {
        throw this.err(`block '%${block.label}' has no terminator`);
      }
    }
  }

  /** Materialise a value at the end of `block` (used by phi incoming lists). */
  materializeInBlock(blockLabel, value, type) {
    const block = this.builder.blocks.get(blockLabel);
    if (!block) throw this.err(`unknown block '%${blockLabel}'`);
    if (typeof value === 'string') return value;
    const pending = this.materializeValue(value, type);
    if (!pending.emit) return pending.id;
    const id = this.builder.newValueId();
    const ins = { id, ...pending.emit };
    const at = block.term ? block.instrs.length : block.instrs.length;
    block.instrs.splice(at, 0, ins);
    return id;
  }

  /* ---------------------------------------------------------- instructions */

  parseInstruction() {
    let resultTok = null;
    if (this.peek().kind === 'local' && this.is('=', 1)) {
      resultTok = this.next();
      this.next();
    }
    const opTok = this.next();
    const op = opTok.value;
    if (op === 'ret') return this.parseRet();
    if (op === 'br') return this.parseBr();
    if (op === 'switch') return this.parseSwitch();
    if (op === 'unreachable') {
      this.next();
      this.builder.term('unreachable');
      return;
    }
    if (op === 'store') return this.parseStore();
    if (op === 'call' || op === 'tail' || op === 'musttail' || op === 'notail') {
      return this.parseCall(op, resultTok);
    }
    if (op === 'invoke' || op === 'callbr' || op === 'indirectbr' || op === 'resume' ||
        op === 'landingpad' || op === 'catchswitch' || op === 'catchpad' ||
        op === 'cleanuppad' || op === 'catchret' || op === 'cleanupret' ||
        op === 'atomicrmw' || op === 'cmpxchg' || op === 'fence' || op === 'va_arg') {
      throw this.err(`instruction '${op}' is not supported by the MIR back end`, opTok);
    }
    if (op === 'alloca' || op === 'load' || op === 'getelementptr' ||
        op === 'icmp' || op === 'fcmp' || op === 'phi' || op === 'select' ||
        op === 'fneg' || op === 'freeze' || op === 'extractvalue' ||
        op === 'insertvalue' || op === 'extractelement' || op === 'insertelement' ||
        op === 'shufflevector' || BINOPS.has(op) || CAST_OPS.has(op)) {
      const res = this.parseValueInstruction(op, resultTok);
      if (resultTok) {
        if (res == null) throw this.err(`instruction '${op}' produced no value`, opTok);
        this.bind(resultTok.value, res.id, res.type);
      }
      return;
    }
    throw this.err(`unknown instruction '${op}'`, opTok);
  }

  bind(name, id, type) {
    this.locals.set(name, { id, type });
  }

  parseRet() {
    if (this.eat('void')) {
      this.builder.term('ret');
      return;
    }
    const type = this.resolveType(this.parseTypeExpr());
    const value = this.readOperand(type);
    this.builder.term('ret', { value: value.id });
  }

  parseBr() {
    if (this.is('label')) {
      this.next();
      const target = this.expectKind('local').value;
      this.ensureBlock(target);
      this.builder.term('br', { target });
      return;
    }
    const condType = this.resolveType(this.parseTypeExpr());
    const cond = this.readOperand(condType);
    this.expect(',');
    this.expect('label');
    const thenL = this.expectKind('local').value;
    this.expect(',');
    this.expect('label');
    const elseL = this.expectKind('local').value;
    this.ensureBlock(thenL);
    this.ensureBlock(elseL);
    this.builder.term('condbr', { cond: cond.id, then: thenL, else: elseL });
  }

  parseSwitch() {
    const type = this.resolveType(this.parseTypeExpr());
    const value = this.readOperand(type);
    this.expect(',');
    this.expect('label');
    const defaultL = this.expectKind('local').value;
    this.expect('[');
    const cases = [];
    while (!this.eat(']')) {
      const ct = this.resolveType(this.parseTypeExpr());
      const cv = this.readOperand(ct);
      this.expect(',');
      this.expect('label');
      const target = this.expectKind('local').value;
      cases.push({ value: cv.id, target });
      this.ensureBlock(target);
      if (!this.eat(',')) { this.expect(']'); break; }
    }
    this.ensureBlock(defaultL);
    // Chain of comparisons; each case gets a small dispatch block.
    let current = this.current;
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const cmp = this.builder.emit('icmp', { pred: 'eq', type, left: value.id, right: c.value });
      if (i === cases.length - 1) {
        this.builder.term('condbr', { cond: cmp, then: c.target, else: defaultL });
        return;
      }
      const nextL = `sw.dispatch${i}`;
      this.builder.addBlock(nextL);
      this.builder.term('condbr', { cond: cmp, then: c.target, else: nextL });
      this.builder.useBlock(nextL);
      this.current = nextL;
      current = nextL;
    }
    if (!cases.length) this.builder.term('br', { target: defaultL });
    else if (this.builder.current.term) this.builder.term('br', { target: defaultL });
    void current;
  }

  parseStore() {
    this.eat('volatile');
    this.eat('atomic');
    const type = this.resolveType(this.parseTypeExpr());
    const value = this.readOperand(type);
    this.expect(',');
    const ptype = this.resolveType(this.parseTypeExpr());
    const ptrValue = this.readOperand(ptype);
    this.skipTrailingAttrs();
    this.builder.emit('store', { value: value.id, ptr: ptrValue.id, type });
  }

  parseValueInstruction(op, resultTok) {
    if (BINOPS.has(op)) {
      this.skipFastMath();
      const type = this.resolveType(this.parseTypeExpr());
      const left = this.readOperand(type);
      this.expect(',');
      const right = this.readOperand(type);
      return { id: this.builder.emit('binop', { binop: op, type, left: left.id, right: right.id }), type };
    }
    if (CAST_OPS.has(op)) {
      const from = this.resolveType(this.parseTypeExpr());
      const value = this.readOperand(from);
      this.expect('to');
      const to = this.resolveType(this.parseTypeExpr());
      const cast = op === 'addrspacecast' ? 'bitcast' : op;
      return { id: this.builder.emit('cast', { cast, from, to, value: value.id }), type: to };
    }
    if (op === 'alloca') {
      const type = this.resolveType(this.parseTypeExpr());
      let count = null;
      let align = 0;
      while (this.eat(',')) {
        if (this.is('align')) {
          this.next();
          align = this.expectNumber();
          continue;
        }
        const ct = this.resolveType(this.parseTypeExpr());
        const c = this.readOperand(ct);
        if (!this.constantInt(c)) throw this.err('alloca count must be a constant');
        count = Number(this.constantInt(c).value);
      }
      const stored = count != null && count !== 1 ? array(count, type) : type;
      const props = { type: stored };
      if (align) props.align = align;
      return { id: this.builder.emit('alloca', props), type: ptr(stored) };
    }
    if (op === 'load') {
      this.eat('volatile');
      this.eat('atomic');
      const type = this.resolveType(this.parseTypeExpr());
      this.expect(',');
      const ptype = this.resolveType(this.parseTypeExpr());
      const p = this.readOperand(ptype);
      this.skipTrailingAttrs();
      return { id: this.builder.emit('load', { type, ptr: p.id }), type };
    }
    if (op === 'getelementptr') {
      return this.lowerGep();
    }
    if (op === 'icmp') {
      const pred = this.next().value;
      if (!ICMP_PREDS.has(pred)) throw this.err(`unknown icmp predicate '${pred}'`);
      const type = this.resolveType(this.parseTypeExpr());
      const left = this.readOperand(type);
      this.expect(',');
      const right = this.readOperand(type);
      return { id: this.builder.emit('icmp', { pred, type, left: left.id, right: right.id }), type: T.i1 };
    }
    if (op === 'fcmp') {
      const pred = this.next().value;
      const mirPred = FCMP_MIR[pred];
      if (!mirPred) {
        if (pred === 'false' || pred === 'true') {
          return { id: this.builder.emit('const', { type: T.i1, value: pred === 'true' ? 1 : 0 }), type: T.i1 };
        }
        throw this.err(`fcmp predicate '${pred}' is not supported by MIR`, this.peek());
      }
      const type = this.resolveType(this.parseTypeExpr());
      const left = this.readOperand(type);
      this.expect(',');
      const right = this.readOperand(type);
      return { id: this.builder.emit('fcmp', { pred: mirPred, type, left: left.id, right: right.id }), type: T.i1 };
    }
    if (op === 'phi') {
      const type = this.resolveType(this.parseTypeExpr());
      const id = this.builder.newValueId();
      const incoming = [];
      while (this.eat('[')) {
        const v = this.parsePhiValue(type);
        this.expect(',');
        const blockTok = this.expectKind('local');
        this.expect(']');
        incoming.push({ value: v, block: blockTok.value });
        if (!this.eat(',')) break;
      }
      this.pendingPhis.push({ id, type, incoming, block: this.current });
      return { id, type };
    }
    if (op === 'select') {
      const condType = this.resolveType(this.parseTypeExpr());
      const cond = this.readOperand(condType);
      this.expect(',');
      const type = this.resolveType(this.parseTypeExpr());
      const left = this.readOperand(type);
      this.expect(',');
      const rightType = this.resolveType(this.parseTypeExpr());
      const right = this.readOperand(rightType);
      return { id: this.builder.emit('select', { type, cond: cond.id, left: left.id, right: right.id }), type };
    }
    if (op === 'fneg') {
      const type = this.resolveType(this.parseTypeExpr());
      const value = this.readOperand(type);
      return { id: this.builder.emit('unop', { unop: 'neg', type, operand: value.id }), type };
    }
    if (op === 'freeze') {
      const type = this.resolveType(this.parseTypeExpr());
      const value = this.readOperand(type);
      return { id: this.builder.emit('cast', { cast: 'bitcast', from: type, to: type, value: value.id }), type };
    }
    if (op === 'extractvalue') return this.lowerExtractValue();
    if (op === 'insertvalue') return this.lowerInsertValue();
    if (op === 'extractelement' || op === 'insertelement' || op === 'shufflevector') {
      throw this.err(`vector instruction '${op}' is not supported by MIR`, this.peek());
    }
    throw this.err(`unsupported instruction '${op}'`, this.peek());
  }

  skipFastMath() {
    while (this.peek().kind === 'id' && CALL_MODIFIERS.has(this.peek().value) &&
           !this.startsType()) {
      this.next();
    }
  }

  skipTrailingAttrs() {
    while (this.is(',')) {
      // Do not consume a comma that belongs to the surrounding syntax; a
      // trailing comma on a memory instruction is always `align` or metadata.
      const save = this.pos;
      this.next();
      if (this.is('align')) {
        this.next();
        if (this.peek().kind === 'number') this.next();
        if (this.is(',') && this.peek(1).kind === 'meta') { this.next(); this.next(); }
      } else if (this.peek().kind === 'meta' || this.peek().kind === 'attr') {
        this.next();
      } else {
        this.pos = save;
        break;
      }
    }
    while (this.peek().kind === 'meta') this.next();
  }

  lowerGep() {
    this.eat('inbounds');
    this.eat('nuw');
    this.eat('nusw');
    if (this.is('inrange')) {
      this.next();
      if (this.is('(')) this.skipBalanced('(', ')');
    }
    const srcType = this.resolveType(this.parseTypeExpr());
    this.expect(',');
    const ptype = this.resolveType(this.parseTypeExpr());
    const base = this.readOperand(ptype);
    /** @type {{id:string,type:any}[]} */
    const indices = [];
    while (this.eat(',')) {
      const it = this.resolveType(this.parseTypeExprIfPresent() || { kind: 'int', bits: 64 });
      indices.push({ ...this.readOperand(it), type: it });
    }
    let cursor = base.id;
    let current = srcType;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      if (i === 0) {
        cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current });
      } else if (current.kind === 'array') {
        cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current.elem });
        current = current.elem;
      } else if (current.kind === 'struct') {
        const n = this.constantInt(idx);
        if (!n) throw this.err('struct GEP index must be constant');
        const field = (current.fields || [])[Number(n.value)];
        if (!field) throw this.err(`struct GEP index ${n.value} out of range`);
        const off = this.builder.emit('const', { type: T.i64, value: field.offset });
        cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: T.i8 });
        current = field.type;
      } else if (current.kind === 'ptr') {
        cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current.elem });
        current = current.elem;
      } else if (current.kind === 'vector') {
        cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current.elem });
        current = current.elem;
      } else {
        throw this.err(`cannot index into ${current.kind} in GEP`);
      }
    }
    return { id: cursor, type: ptr(current) };
  }

  lowerExtractValue() {
    const aggType = this.resolveType(this.parseTypeExpr());
    const agg = this.readOperand(aggType);
    const indices = [];
    while (this.eat(',')) indices.push(Number(this.next().value));
    let cursor = agg.id;
    let current = aggType;
    for (const idx of indices) {
      if (current.kind === 'struct') {
        const field = (current.fields || [])[idx];
        if (!field) throw this.err(`extractvalue index ${idx} out of range`);
        const off = this.builder.emit('const', { type: T.i64, value: field.offset });
        cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: T.i8 });
        current = field.type;
      } else if (current.kind === 'array') {
        const off = this.builder.emit('const', { type: T.i64, value: idx });
        cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: current.elem });
        current = current.elem;
      } else {
        throw this.err(`extractvalue cannot index into ${current.kind}`);
      }
    }
    return { id: this.builder.emit('load', { type: current, ptr: cursor }), type: current };
  }

  lowerInsertValue() {
    const aggType = this.resolveType(this.parseTypeExpr());
    const agg = this.readOperand(aggType);
    this.expect(',');
    const valueType = this.resolveType(this.parseTypeExpr());
    const value = this.readOperand(valueType);
    const indices = [];
    while (this.eat(',')) indices.push(Number(this.next().value));
    const tmp = this.builder.emit('alloca', { type: aggType });
    this.builder.emit('store', { value: agg.id, ptr: tmp, type: aggType });
    let cursor = tmp;
    let current = aggType;
    for (const idx of indices) {
      if (current.kind === 'struct') {
        const field = (current.fields || [])[idx];
        if (!field) throw this.err(`insertvalue index ${idx} out of range`);
        const off = this.builder.emit('const', { type: T.i64, value: field.offset });
        cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: T.i8 });
        current = field.type;
      } else if (current.kind === 'array') {
        const off = this.builder.emit('const', { type: T.i64, value: idx });
        cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: current.elem });
        current = current.elem;
      } else {
        throw this.err(`insertvalue cannot index into ${current.kind}`);
      }
    }
    this.builder.emit('store', { value: value.id, ptr: cursor, type: valueType });
    return { id: this.builder.emit('load', { type: aggType, ptr: tmp }), type: aggType };
  }

  parseCall(op, resultTok) {
    // LLVM spells tail calls `tail call ...`; after eating the first keyword,
    // the actual `call` is next.
    if (op !== 'call') {
      this.eat('call');
    }
    this.skipFastMath();
    // Calling convention (`ccc`, `fastcc`, `swiftcc`, ...), return attrs.
    while (this.peek().kind === 'id' && !this.startsType() &&
           this.peek().value !== 'void' && this.peek().value !== 'ptr' &&
           !INTEGER_RE.test(this.peek().value)) {
      const t = this.next();
      if (t.value === 'byval' || t.value === 'byref' || t.value === 'sret' ||
          t.value === 'preallocated') {
        if (this.is('(')) this.skipBalanced('(', ')');
      }
    }
    const retType = this.resolveType(this.parseTypeExpr());
    /** @type {string|null} */
    let callee = null;
    /** @type {string|null} */
    let calleeValue = null;
    if (this.peek().kind === 'global') callee = this.next().value;
    else {
      const ft = this.resolveType(this.parseTypeExprIfPresent() || { kind: 'ptr', elem: { kind: 'void' } });
      const fv = this.readOperand(ft);
      calleeValue = fv.id;
    }
    this.expect('(');
    const args = [];
    while (!this.eat(')')) {
      // Parameter attributes before the type.
      while (this.peek().kind === 'id' && MODIFIERS.has(this.peek().value) &&
             !this.startsType()) {
        this.next();
        if (this.is('(')) this.skipBalanced('(', ')');
      }
      const at = this.resolveType(this.parseTypeExpr());
      args.push(this.readOperand(at).id);
      if (!this.eat(',')) { this.expect(')'); break; }
    }
    const dt = this.resolveType(this.parseTypeExprIfPresent() || { kind: 'void' });
    const call = {
      callee: callee || undefined,
      calleeValue: calleeValue || undefined,
      args,
      retType,
      functionType: dt && dt.kind === 'func' ? dt : undefined,
    };
    // Remaining call-site attributes/metadata. Never consume the next
    // instruction's opcode (`ret`, `br`, ...), which is also an identifier.
    for (;;) {
      if (this.is(',')) {
        if (this.peek(1).kind === 'meta' || this.peek(1).kind === 'attr' ||
            this.peek(1).kind === 'id') { this.next(); this.next(); continue; }
        break;
      }
      const t = this.peek();
      if (t.kind === 'attr' || t.kind === 'meta') { this.next(); continue; }
      if (t.kind === 'id' && CALL_MODIFIERS.has(t.value) && !this.startsType()) {
        this.next();
        if (this.is('(')) this.skipBalanced('(', ')');
        continue;
      }
      break;
    }
    const id = this.builder.emit('call', call);
    if (isVoidType(retType)) {
      if (resultTok) throw this.err('void call cannot have a result', resultTok);
      return;
    }
    if (!resultTok) throw this.err('call result is missing');
    this.bind(resultTok.value, id, retType);
  }

  /* --------------------------------------------------------------- values */

  /** Read one operand of the given MIR type. */
  readOperand(type) {
    const t = this.peek();
    if (t.value === '(') {
      this.next();
      const v = this.readOperand(type);
      this.expect(')');
      return v;
    }
    if (t.kind === 'local') {
      this.next();
      const v = this.locals.get(t.value);
      if (!v) {
        // Forward reference: create a named placeholder id and let the caller
        // patch it. Phi uses materializeInBlock instead.
        return { id: `%${t.value}`, type: type || null, forward: true };
      }
      return { id: v.id, type: v.type || type };
    }
    if (t.kind === 'global') {
      this.next();
      return this.globalValue(t.value, type);
    }
    if (t.kind === 'number') {
      this.next();
      if (isFloat(type)) {
        return { id: this.builder.emit('const', { type, value: numberValue(t.value, type) }), type };
      }
      const value = numberValue(t.value, type);
      return { id: this.builder.emit('const', { type: type && isPtr(type) ? type : (type || T.i64), value }), type: type || T.i64 };
    }
    if (t.value === 'true' || t.value === 'false') {
      this.next();
      return { id: this.builder.emit('const', { type: T.i1, value: t.value === 'true' ? 1 : 0 }), type: T.i1 };
    }
    if (t.value === 'zeroinitializer' || t.value === 'null' ||
        t.value === 'undef' || t.value === 'poison') {
      this.next();
      if (type && (type.kind === 'array' || type.kind === 'struct')) {
        return this.aggregateConstant(type, { kind: 'zero' });
      }
      return { id: this.builder.emit('const', { type: type || T.i64, value: 0 }), type: type || T.i64 };
    }
    if (t.kind === 'cstring') {
      this.next();
      return this.stringConstant(t.value);
    }
    if (t.value === '[' || t.value === '{' || (t.value === '<' && this.is('{', 1))) {
      if (!type) throw this.err('aggregate constant needs an expected type');
      return this.aggregateConstant(type, this.parseInitializer(type));
    }
    if (t.kind === 'id' && CONST_EXPR_OPS.has(t.value)) {
      return this.parseConstantExpr(type);
    }
    throw this.err(`unsupported operand '${t.value}'`, t);
  }

  /** Resolve a global reference to an address or function address. */
  globalValue(name, type) {
    const g = this.module.globals.find((x) => x.name === name);
    const f = this.module.functions.find((x) => x.name === name) ||
      this.module.declares.find((x) => x.name === name);
    if (g) {
      const elem = g.type;
      return { id: this.builder.emit('addr', { global: name, elemType: elem }), type: ptr(elem) };
    }
    if (f) {
      const ft = func((f.params || []).map((p) => p.type || p), f.retType, !!f.varargs);
      return { id: this.builder.emit('funcaddr', { func: name, type: ft }), type: ft };
    }
    if (type && isPtr(type)) {
      // Forward-declared global: create an external declaration on demand.
      const elem = type.elem || T.i8;
      this.module.globals.push({
        name, linkage: 'external', kind: 'global', type: elem, count: 1,
        align: typeAlign(elem), external: true,
      });
      return { id: this.builder.emit('addr', { global: name, elemType: elem }), type };
    }
    throw this.err(`unknown global '@${name}'`);
  }

  stringConstant(value) {
    const g = {
      name: this.tempName('str'),
      linkage: 'private',
      kind: 'bytes',
      type: array(value.length + 1, T.i8),
      count: value.length + 1,
      bytes: value,
      align: 1,
      init: { kind: 'bytes' },
    };
    this.module.globals.push(g);
    return { id: this.builder.emit('addr', { global: g.name, elemType: g.type }), type: ptr(g.type) };
  }

  aggregateConstant(type, init) {
    // MIR aggregate SSA values are addresses. Materialise the literal in a
    // private global so load/store/call can use the normal pointer path.
    const g = {
      name: this.tempName('const'),
      linkage: 'private',
      kind: type.kind === 'struct' ? 'struct' : 'array',
      type,
      count: 1,
      align: typeAlign(type),
      init,
    };
    this.module.globals.push(g);
    return { id: this.builder.emit('addr', { global: g.name, elemType: type }), type: ptr(type) };
  }

  parseConstantExpr(type) {
    const op = this.next().value;
    if (op === 'getelementptr') {
      this.eat('inbounds'); this.eat('nuw'); this.eat('nusw');
      const srcType = this.resolveType(this.parseTypeExpr());
      this.expect(',');
      const ptype = this.resolveType(this.parseTypeExprIfPresent() || { kind: 'ptr', elem: { kind: 'void' } });
      const base = this.readOperand(ptype);
      let cursor = base.id;
      let current = srcType;
      let first = true;
      while (this.eat(',')) {
        const it = this.resolveType(this.parseTypeExprIfPresent() || { kind: 'int', bits: 64 });
        const idx = this.readOperand(it);
        if (first) {
          cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current });
          first = false;
        } else if (current.kind === 'array') {
          cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current.elem });
          current = current.elem;
        } else if (current.kind === 'struct') {
          const n = this.constantInt(idx);
          if (!n) throw this.err('struct constant GEP index must be constant');
          const field = (current.fields || [])[Number(n.value)];
          if (!field) throw this.err('struct constant GEP index out of range');
          const off = this.builder.emit('const', { type: T.i64, value: field.offset });
          cursor = this.builder.emit('gep', { base: cursor, index: off, elemType: T.i8 });
          current = field.type;
        } else if (current.kind === 'ptr') {
          cursor = this.builder.emit('gep', { base: cursor, index: idx.id, elemType: current.elem });
          current = current.elem;
        } else break;
      }
      return { id: cursor, type: ptr(current) };
    }
    if (CAST_OPS.has(op)) {
      const from = this.resolveType(this.parseTypeExpr());
      const value = this.readOperand(from);
      this.expect('to');
      const to = this.resolveType(this.parseTypeExpr());
      return { id: this.builder.emit('cast', { cast: op === 'addrspacecast' ? 'bitcast' : op, from, to, value: value.id }), type: to };
    }
    if (BINOPS.has(op)) {
      const t = this.resolveType(this.parseTypeExpr());
      const l = this.readOperand(t);
      this.expect(',');
      const r = this.readOperand(t);
      return { id: this.builder.emit('binop', { binop: op, type: t, left: l.id, right: r.id }), type: t };
    }
    if (op === 'icmp' || op === 'fcmp') {
      const pred = this.next().value;
      const t = this.resolveType(this.parseTypeExpr());
      const l = this.readOperand(t);
      this.expect(',');
      const r = this.readOperand(t);
      if (op === 'icmp') return { id: this.builder.emit('icmp', { pred, type: t, left: l.id, right: r.id }), type: T.i1 };
      const mirPred = FCMP_MIR[pred];
      if (!mirPred) throw this.err(`fcmp predicate '${pred}' is not supported`);
      return { id: this.builder.emit('fcmp', { pred: mirPred, type: t, left: l.id, right: r.id }), type: T.i1 };
    }
    throw this.err(`constant expression '${op}' is not supported in this position`);
  }

  parsePhiValue(type) {
    const t = this.peek();
    if (t.kind === 'local') {
      this.next();
      const v = this.locals.get(t.value);
      if (v) return v.id;
      return { kind: 'local', value: t.value };
    }
    if (t.kind === 'number' || t.value === 'true' || t.value === 'false' ||
        t.value === 'null' || t.value === 'zeroinitializer' ||
        t.value === 'undef' || t.value === 'poison') {
      return { kind: 'literal', text: t };
    }
    if (t.kind === 'global') {
      this.next();
      return { kind: 'global', value: t.value };
    }
    throw this.err(`unsupported phi operand '${t.value}'`, t);
  }

  /** Return `{id}` or an instruction descriptor for a phi operand. */
  materializeValue(value, type) {
    if (typeof value === 'string') return { id: value, emit: null };
    if (value && value.kind === 'local') {
      const v = this.locals.get(value.value);
      if (!v) throw this.err(`phi forward reference to '%${value.value}' is unresolved`);
      return { id: v.id, emit: null };
    }
    if (value && value.kind === 'global') {
      const temp = this.builder;
      // The caller (materializeInBlock) splices the emitted instruction into a
      // predecessor, so reuse the normal global lowering but discard its block
      // placement by reading it back.
      const pos = this.builder.current;
      void pos;
      const g = this.module.globals.find((x) => x.name === value.value);
      if (g) return { id: null, emit: { op: 'addr', global: g.name, elemType: g.type }, type: ptr(g.type) };
      return { id: null, emit: { op: 'funcaddr', func: value.value, type: func([], T.void) }, type: func([], T.void) };
    }
    if (value && value.kind === 'literal') {
      const tok = value.text;
      if (tok.value === 'null' || tok.value === 'zeroinitializer' ||
          tok.value === 'undef' || tok.value === 'poison') {
        return { id: null, emit: { op: 'const', type: type || T.i64, value: 0 }, type: type || T.i64 };
      }
      if (tok.value === 'true' || tok.value === 'false') {
        return { id: null, emit: { op: 'const', type: T.i1, value: tok.value === 'true' ? 1 : 0 }, type: T.i1 };
      }
      return {
        id: null,
        emit: { op: 'const', type: type || T.i64, value: numberValue(tok.value, type) },
        type: type || T.i64,
      };
    }
    throw this.err('unsupported phi operand');
  }

  constantInt(value) {
    if (!value) return null;
    if (value.constant !== undefined) return value.constant;
    if (value.op === 'const') return { value: value.value };
    return null;
  }
}

/* --------------------------------------------------------------- helpers */

function isVoidType(t) { return !!t && t.kind === 'void'; }
function isFloat(t) { return !!t && (t.kind === 'f32' || t.kind === 'f64' || t.kind === 'f16' || t.kind === 'f80' || t.kind === 'f128'); }
function isPtr(t) { return !!t && t.kind === 'ptr'; }

function intType(bits) {
  if (bits === 1) return T.i1;
  if (bits <= 8) return T.i8;
  if (bits <= 16) return T.i16;
  if (bits <= 32) return T.i32;
  if (bits <= 64) return T.i64;
  throw new LLVMError(`integer type i${bits} is wider than MIR's 64-bit scalars`);
}

function floatType(bits) {
  if (bits <= 32) return T.f32;
  if (bits <= 64) return T.f64;
  throw new LLVMError(`floating type ${bits}-bit is not supported by MIR`);
}

function numberValue(text, type) {
  const s = String(text);
  if (isFloat(type)) {
    if (/^[-+]?0x/i.test(s)) {
      const body = s.replace(/^[-+]/i, '');
      const neg = s.startsWith('-');
      // 0xK/0xL/... prefixes select the source width; strip the marker.
      let hex = body.slice(2).replace(/^[KLMHRQSPTUVW]/, '');
      // A 16-digit pattern is a double bit pattern; shorter are integers.
      if (hex.length === 16) {
        const bits = BigInt(`0x${hex}`);
        const buf = new ArrayBuffer(8);
        const view = new DataView(buf);
        view.setBigUint64(0, bits, false);
        let v = view.getFloat64(0, false);
        if (neg) v = -v;
        return v;
      }
      const n = Number(BigInt(`0x${hex}`));
      return neg ? -n : n;
    }
    if (/^[-+]?(?:inf|infinity)$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
    if (/^[-+]?nan$/i.test(s)) return NaN;
    return Number(s);
  }
  if (/^[-+]?0x/i.test(s)) {
    const neg = s.startsWith('-');
    const body = s.replace(/^[-+]/, '');
    const n = BigInt(body);
    return Number(neg ? -n : n);
  }
  return Number(s);
}

/** Map a target id to a MIR address model. */
function targetFor(target) {
  if (!target) return { wordBits: 64, pointerBits: 64, endian: 'little' };
  if (typeof target === 'object') return target;
  const id = String(target).toLowerCase();
  if (id.startsWith('wasm')) return { arch: 'wasm32', wordBits: 32, pointerBits: 32, endian: 'little' };
  if (id === 'spirv') return { arch: 'spirv', wordBits: 64, pointerBits: 64, endian: 'little' };
  if (id === 'ptx') return { arch: 'ptx', wordBits: 64, pointerBits: 64, endian: 'little' };
  return { arch: id, wordBits: 64, pointerBits: 64, endian: 'little' };
}

/**
 * Parse textual LLVM IR into a MIR module.
 * @param {string} text
 * @param {string} [file]
 * @param {{target?: any, name?: string}} [opts]
 * @returns {any}
 */
export function parseLlvmIr(text, file = '', opts = {}) {
  return new Parser(String(text), file, opts).parseModule();
}

export { tokenize as tokenizeLlvm };
