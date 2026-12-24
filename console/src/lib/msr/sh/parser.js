/**
 * Recursive-descent parser for bash. Produces an AST consumed by interp.ms.
 * Words stay as raw shell text; expansion happens at execution time.
 */

import { tokenize } from './lexer.js';
import { isAssignmentWord } from './scan.js';

const REDIR = new Set(['<', '>', '>>', '<<', '<<-', '<<<', '<>', '>|', '>&', '<&', '&>', '&>>']);
const CMD_END_OPS = new Set([';', '&', '&&', '||', '|', '|&', ';;', ';&', ';;&', ')']);

class Parser {
  /** @param {import('./lexer.js').Token[]} tokens @param {string} file */
  constructor(tokens, file) {
    this.toks = tokens;
    this.pos = 0;
    this.file = file;
  }

  peek(n = 0) { return this.toks[Math.min(this.pos + n, this.toks.length - 1)]; }
  next() { return this.toks[this.pos++]; }
  atOp(v) { const t = this.peek(); return t.type === 'op' && t.value === v; }
  atWord(v) { const t = this.peek(); return t.type === 'word' && !t.quoted && t.value === v; }
  atEof() { return this.peek().type === 'eof'; }

  err(msg) {
    const t = this.peek();
    throw new SyntaxError(`${this.file}:${t.line}: ${msg}`);
  }

  skipNewlines() { while (this.peek().type === 'newline') this.next(); }
  skipSeparators() {
    while (this.atOp(';') || this.peek().type === 'newline') this.next();
  }

  expectOp(v) { if (!this.atOp(v)) this.err(`expected '${v}'`); return this.next(); }
  expectWord(v) { if (!this.atWord(v)) this.err(`expected '${v}'`); return this.next(); }

  parseScript() {
    const body = this.parseList(() => this.atEof());
    return { type: 'Script', body, file: this.file };
  }

  /**
   * @param {() => boolean} stop
   */
  parseList(stop) {
    const items = [];
    this.skipNewlines();
    while (!this.atEof() && !stop()) {
      if (this.atOp(';')) { this.next(); this.skipNewlines(); continue; }
      const node = this.parseAndOr(stop);
      let background = false;
      if (this.atOp('&')) { background = true; this.next(); }
      items.push({ node, background });
      if (background) { this.skipNewlines(); continue; }
      if (this.atOp(';') || this.peek().type === 'newline') {
        this.skipSeparators();
      } else {
        break;
      }
    }
    return { type: 'List', items };
  }

  parseAndOr(stop) {
    const first = this.parsePipeline(stop);
    const rest = [];
    for (;;) {
      let op = null;
      if (this.atOp('&&')) op = '&&';
      else if (this.atOp('||')) op = '||';
      if (!op) break;
      this.next();
      this.skipNewlines();
      const pipeline = this.parsePipeline(stop);
      rest.push({ op, pipeline });
    }
    if (!rest.length) return first;
    return { type: 'AndOr', first, rest };
  }

  parsePipeline(stop) {
    this.skipNewlines();
    let negate = false;
    if (this.atWord('!')) { negate = true; this.next(); this.skipNewlines(); }
    let timed = false;
    if (this.atWord('time')) {
      timed = true;
      this.next();
      if (this.atWord('-p')) this.next();
      this.skipNewlines();
    }
    const commands = [this.parseCommand(stop)];
    const pipeStderr = [];
    for (;;) {
      if (this.atOp('|')) { pipeStderr.push(false); this.next(); }
      else if (this.atOp('|&')) { pipeStderr.push(true); this.next(); }
      else break;
      this.skipNewlines();
      commands.push(this.parseCommand(stop));
    }
    if (commands.length === 1 && !negate && !timed) return commands[0];
    return { type: 'Pipeline', commands, pipeStderr, negate, timed };
  }

  parseCommand(stop) {
    this.skipNewlines();
    const t = this.peek();

    if (t.type === 'word' && !t.quoted) {
      switch (t.value) {
        case 'if': return this.parseIf(stop);
        case 'while':
        case 'until': return this.parseWhile(t.value, stop);
        case 'for':
        case 'select': return this.parseFor(t.value, stop);
        case 'case': return this.parseCase(stop);
        case '{': return this.parseGroup(stop);
        case 'function': return this.parseFunction(stop);
        case '[[': return this.parseCond(stop);
        case 'coproc': return this.parseCoproc(stop);
        default: break;
      }
      // name () compound
      const p1 = this.peek(1);
      const p2 = this.peek(2);
      if (p1.type === 'op' && p1.value === '(' && p2.type === 'op' && p2.value === ')') {
        const name = t.value;
        this.next(); this.next(); this.next();
        this.skipNewlines();
        const body = this.parseCommand(stop);
        return { type: 'Function', name, body, redirects: [] };
      }
    }
    if (t.type === 'op' && t.value === '(') return this.parseSubshell(stop);
    if (t.type === 'arith') {
      this.next();
      const redirects = this.parseRedirects();
      return { type: 'Arith', text: t.value, redirects, line: t.line };
    }
    return this.parseSimple(stop);
  }

  parseRedirects() {
    const redirects = [];
    for (;;) {
      // Optional IO number: 2>file, 3<&0
      let fd = null;
      const t = this.peek();
      const t1 = this.peek(1);
      if (t.type === 'word' && /^\d+$/.test(t.value) && t1.type === 'op' && REDIR.has(t1.value)) {
        fd = Number(t.value);
        this.next();
      }
      if (!(this.peek().type === 'op' && REDIR.has(this.peek().value))) break;
      redirects.push(this.parseOneRedirect(fd));
    }
    return redirects;
  }

  parseOneRedirect(fd = null) {
    const tok = this.next();
    const target = this.peek();
    if (target.type !== 'word' && !(target.type === 'op' && /^\d+$/.test(target.value))) {
      this.err(`expected redirect target after '${tok.value}'`);
    }
    this.next();
    return {
      op: tok.value,
      target: target.value,
      fd,
      heredoc: tok.heredoc,
      heredocQuoted: !!tok.heredocQuoted,
      strip: tok.strip,
      line: tok.line,
    };
  }

  parseSimple() {
    const assignments = [];
    const words = [];
    const redirects = [];
    let line = this.peek().line;
    for (;;) {
      const t = this.peek();
      // IO number preceding a redirection.
      const t1 = this.peek(1);
      if (t.type === 'word' && /^\d+$/.test(t.value) && t1.type === 'op' && REDIR.has(t1.value)) {
        this.next();
        redirects.push(this.parseOneRedirect(Number(t.value)));
        continue;
      }
      if (t.type === 'op' && REDIR.has(t.value)) {
        redirects.push(this.parseOneRedirect());
        continue;
      }
      if (t.type !== 'word') break;
      if (!words.length && !assignments.length && t.quoted && /^\s*$/.test(t.value)) {
        this.next();
        continue;
      }
      if (!words.length && isAssignmentWord(t.value)) assignments.push(t.value);
      else words.push(t.value);
      this.next();
    }
    if (!words.length && !assignments.length && !redirects.length) this.err('expected command');
    return { type: 'Simple', assignments, words, redirects, line };
  }

  parseCompoundRedirects(node) {
    const redirects = this.parseRedirects();
    if (redirects.length) node.redirects = redirects;
    return node;
  }

  parseIf(stop) {
    this.expectWord('if');
    const clauses = [];
    const cond = this.parseList(() => this.atWord('then'));
    this.expectWord('then');
    let body = this.parseList(() => this.atWord('elif') || this.atWord('else') || this.atWord('fi'));
    clauses.push({ cond, body });
    while (this.atWord('elif')) {
      this.next();
      const c = this.parseList(() => this.atWord('then'));
      this.expectWord('then');
      const b = this.parseList(() => this.atWord('elif') || this.atWord('else') || this.atWord('fi'));
      clauses.push({ cond: c, body: b });
    }
    let elseBody = null;
    if (this.atWord('else')) {
      this.next();
      elseBody = this.parseList(() => this.atWord('fi'));
    }
    this.expectWord('fi');
    return this.parseCompoundRedirects({ type: 'If', clauses, elseBody });
  }

  parseWhile(kind, stop) {
    this.next();
    const cond = this.parseList(() => this.atWord('do'));
    this.expectWord('do');
    const body = this.parseList(() => this.atWord('done'));
    this.expectWord('done');
    return this.parseCompoundRedirects({ type: 'While', until: kind === 'until', cond, body });
  }

  parseFor(kind, stop) {
    this.next();
    if (this.peek().type === 'arith') {
      const text = this.next().value;
      this.skipSeparators();
      this.expectWord('do');
      const body = this.parseList(() => this.atWord('done'));
      this.expectWord('done');
      return this.parseCompoundRedirects({ type: 'ArithFor', text, body, select: kind === 'select' });
    }
    const nameTok = this.peek();
    if (nameTok.type !== 'word') this.err('expected loop variable');
    this.next();
    const name = nameTok.value;
    let words = null;
    if (this.atWord('in')) {
      this.next();
      words = [];
      while (this.peek().type === 'word' && !this.atWord('do')) {
        words.push(this.next().value);
      }
    }
    this.skipSeparators();
    this.skipNewlines();
    this.expectWord('do');
    const body = this.parseList(() => this.atWord('done'));
    this.expectWord('done');
    return this.parseCompoundRedirects({ type: 'For', name, words, body, select: kind === 'select' });
  }

  parseCase(stop) {
    this.expectWord('case');
    const subject = this.peek();
    if (subject.type !== 'word') this.err('expected case subject');
    this.next();
    this.skipNewlines();
    this.expectWord('in');
    const items = [];
    for (;;) {
      this.skipNewlines();
      if (this.atWord('esac')) break;
      if (this.atEof()) this.err("expected 'esac'");
      const patterns = [];
      for (;;) {
        this.skipNewlines();
        const p = this.peek();
        if (p.type === 'word') { patterns.push(p.value); this.next(); }
        else this.err('expected case pattern');
        if (this.atOp('|')) { this.next(); continue; }
        break;
      }
      this.expectOp(')');
      const body = this.parseList(() => this.atOp(';;') || this.atOp(';&') || this.atOp(';;&') || this.atWord('esac'));
      let term = ';;';
      if (this.atOp(';;') || this.atOp(';&') || this.atOp(';;&')) term = this.next().value;
      items.push({ patterns, body, term });
      if (term === ';;' ) this.skipNewlines();
    }
    this.expectWord('esac');
    return this.parseCompoundRedirects({ type: 'Case', subject: subject.value, items });
  }

  parseGroup(stop) {
    this.expectWord('{');
    const body = this.parseList(() => this.atWord('}'));
    this.expectWord('}');
    return this.parseCompoundRedirects({ type: 'Group', body });
  }

  parseSubshell(stop) {
    this.expectOp('(');
    const body = this.parseList(() => this.atOp(')'));
    this.expectOp(')');
    return this.parseCompoundRedirects({ type: 'Subshell', body });
  }

  parseFunction(stop) {
    this.expectWord('function');
    const nameTok = this.peek();
    if (nameTok.type !== 'word') this.err('expected function name');
    this.next();
    const name = nameTok.value;
    if (this.atOp('(')) {
      this.next();
      this.expectOp(')');
    }
    this.skipNewlines();
    const body = this.parseCommand(stop);
    return { type: 'Function', name, body, redirects: [] };
  }

  parseCond(stop) {
    this.expectWord('[[');
    const tokens = [];
    let depth = 0;
    while (!this.atEof()) {
      if (this.atWord(']]') && depth === 0) break;
      const t = this.next();
      if (t.type === 'op' && t.value === '(') depth++;
      if (t.type === 'op' && t.value === ')') depth--;
      tokens.push(t);
    }
    this.expectWord(']]');
    const redirects = this.parseRedirects();
    return { type: 'Cond', tokens, redirects };
  }

  parseCoproc(stop) {
    this.expectWord('coproc');
    let name = 'COPROC';
    const t = this.peek();
    const t1 = this.peek(1);
    if (t.type === 'word' && !(t1.type === 'op' && t1.value === '(')) {
      // `coproc name command` — a name is only present with a following command.
      if (t1.type === 'word' || (t1.type === 'op' && t1.value === '{')) {
        name = t.value;
        this.next();
      }
    }
    const body = this.parseCommand(stop);
    return { type: 'Coproc', name, body };
  }
}

/**
 * Parse shell source into an AST.
 * @param {string} src
 * @param {string} [file]
 */
export function parse(src, file = '<input>') {
  const tokens = tokenize(src, file);
  const parser = new Parser(tokens, file);
  return parser.parseScript();
}

export { Parser, REDIR, CMD_END_OPS };
