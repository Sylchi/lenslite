/**
 * bash arithmetic expansion: C-like precedence, integer semantics, variables,
 * array elements, assignment and ++/-- with lvalue mutation.
 */

import { ShellError } from '../errors.js';

const MULTI = [
  '<<=', '>>=', '**=', '++', '--', '&&', '||', '==', '!=', '<=', '>=',
  '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**',
];

function tokenize(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    // `$name`, `$1` and `${name}` are accepted directly in arithmetic.
    if (c === '$') {
      const next = src[i + 1];
      if (next === '{') {
        const end = src.indexOf('}', i + 2);
        if (end < 0) throw new ShellError(`arithmetic syntax error near '${src.slice(i)}'`);
        const inner = src.slice(i + 2, end);
        const sub = tokenize(inner);
        for (const t of sub) if (t.t !== 'eof') out.push(t);
        i = end + 1;
        continue;
      }
      if (next !== undefined && /[A-Za-z_]/.test(next)) {
        let j = i + 2;
        while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        out.push({ t: 'id', v: src.slice(i + 1, j) });
        i = j;
        continue;
      }
      if (next !== undefined && /[0-9]/.test(next)) {
        let j = i + 2;
        while (j < n && /[0-9]/.test(src[j])) j++;
        out.push({ t: 'id', v: src.slice(i + 1, j) });
        i = j;
        continue;
      }
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      if (c === '0' && /[xX]/.test(src[i + 1] || '')) {
        j = i + 2;
        while (j < n && /[0-9a-fA-F]/.test(src[j])) j++;
      } else {
        while (j < n && /[0-9a-zA-Z#@_]/.test(src[j])) j++;
      }
      out.push({ t: 'num', v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      out.push({ t: 'id', v: src.slice(i, j) });
      i = j;
      continue;
    }
    let matched = null;
    for (const op of MULTI) if (src.startsWith(op, i)) { matched = op; break; }
    if (matched) { out.push({ t: 'op', v: matched }); i += matched.length; continue; }
    if ('+-*/%<>&|^~!?:=,()[]'.includes(c)) {
      out.push({ t: 'op', v: c });
      i++;
      continue;
    }
    throw new ShellError(`arithmetic syntax error near '${src.slice(i)}'`);
  }
  out.push({ t: 'eof', v: '' });
  return out;
}

function parseNumber(text) {
  if (/^0[xX][0-9a-fA-F]+$/.test(text)) return parseInt(text.slice(2), 16);
  if (/^0[0-7]+$/.test(text)) return parseInt(text.slice(1), 8);
  const base = /^(\d+)#(.+)$/.exec(text);
  if (base) {
    const b = Number(base[1]);
    if (b < 2 || b > 64) throw new ShellError(`invalid arithmetic base: ${b}`);
    let v = 0;
    for (const ch of base[2].toLowerCase()) {
      let d;
      if (ch >= '0' && ch <= '9') d = ch.charCodeAt(0) - 48;
      else if (ch >= 'a' && ch <= 'z') d = ch.charCodeAt(0) - 87;
      else if (ch === '@') d = 62;
      else if (ch === '_') d = 63;
      else throw new ShellError(`invalid digit '${ch}' for base ${b}`);
      if (d >= b) throw new ShellError(`digit out of range for base ${b}`);
      v = v * b + d;
    }
    return v;
  }
  if (/^[0-9]+$/.test(text)) return Number(text);
  return null;
}

const PREC = {
  ',': 1,
  '=': 2, '+=': 2, '-=': 2, '*=': 2, '/=': 2, '%=': 2,
  '<<=': 2, '>>=': 2, '&=': 2, '^=': 2, '|=': 2, '**=': 2,
  '?': 3,
  '||': 4,
  '&&': 5,
  '|': 6,
  '^': 7,
  '&': 8,
  '==': 9, '!=': 9,
  '<': 10, '<=': 10, '>': 10, '>=': 10,
  '<<': 11, '>>': 11,
  '+': 12, '-': 12,
  '*': 13, '/': 13, '%': 13,
  '**': 14,
};

const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '&=', '^=', '|=', '**=']);

class Arith {
  /** @param {string} src @param {import('./interp.ms').Shell} shell */
  constructor(src, shell, depth = 0) {
    this.toks = tokenize(src);
    this.pos = 0;
    this.shell = shell;
    this.depth = depth;
  }

  peek() { return this.toks[this.pos]; }
  next() { return this.toks[this.pos++]; }
  at(v) { const t = this.peek(); return t.t === 'op' && t.v === v; }
  expect(v) { if (!this.at(v)) throw new ShellError(`arithmetic syntax error: expected '${v}'`); this.next(); }

  run() {
    const v = this.parseExpr(1);
    if (this.peek().t !== 'eof') throw new ShellError(`arithmetic syntax error near '${this.peek().v}'`);
    return Number(v);
  }

  parseExpr(minPrec) {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (t.t !== 'op') break;

      if (t.v === '?') {
        if (PREC['?'] < minPrec) break;
        this.next();
        const yes = this.parseExpr(1);
        this.expect(':');
        const no = this.parseExpr(PREC['?']);
        left = Number(left) ? yes : no;
        continue;
      }

      if (t.v === '++' || t.v === '--') break; // postfix handled in unary
      const prec = PREC[t.v];
      if (prec === undefined || prec < minPrec) break;
      this.next();

      if (ASSIGN.has(t.v)) {
        // Right associative.
        const right = this.parseExpr(prec);
        const lv = this.asLvalue(left);
        if (!lv) throw new ShellError('arithmetic assignment to non-lvalue');
        let nv;
        const cur = lv.get();
        switch (t.v) {
          case '=': nv = right; break;
          case '+=': nv = cur + right; break;
          case '-=': nv = cur - right; break;
          case '*=': nv = cur * right; break;
          case '/=':
            if (!right) throw new ShellError('division by 0');
            nv = Math.trunc(cur / right); break;
          case '%=':
            if (!right) throw new ShellError('division by 0');
            nv = cur % right; break;
          case '<<=': nv = cur << right; break;
          case '>>=': nv = cur >> right; break;
          case '&=': nv = cur & right; break;
          case '^=': nv = cur ^ right; break;
          case '|=': nv = cur | right; break;
          case '**=': nv = Math.pow(cur, right); break;
        }
        lv.set(nv);
        left = nv;
        continue;
      }

      const right = this.parseExpr(t.v === '**' ? prec : prec + 1);
      left = this.apply(t.v, left, right);
    }
    return left;
  }

  apply(op, a, b) {
    a = Number(a); b = Number(b);
    switch (op) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/':
        if (b === 0) throw new ShellError('division by 0');
        return Math.trunc(a / b);
      case '%':
        if (b === 0) throw new ShellError('division by 0');
        return a % b;
      case '**': return Math.pow(a, b);
      case '<<': return a << b;
      case '>>': return a >> b;
      case '&': return a & b;
      case '|': return a | b;
      case '^': return a ^ b;
      case '==': return a === b ? 1 : 0;
      case '!=': return a !== b ? 1 : 0;
      case '<': return a < b ? 1 : 0;
      case '<=': return a <= b ? 1 : 0;
      case '>': return a > b ? 1 : 0;
      case '>=': return a >= b ? 1 : 0;
      case '&&': return a && b ? 1 : 0;
      case '||': return a || b ? 1 : 0;
      case ',': return b;
      default: throw new ShellError(`unsupported arithmetic operator '${op}'`);
    }
  }

  parseUnary() {
    const t = this.peek();
    if (t.t === 'op') {
      if (t.v === '!') { this.next(); return Number(this.parseUnary()) ? 0 : 1; }
      if (t.v === '~') { this.next(); return ~this.parseUnary(); }
      if (t.v === '+') { this.next(); return +this.parseUnary(); }
      if (t.v === '-') { this.next(); return -this.parseUnary(); }
      if (t.v === '++' || t.v === '--') {
        this.next();
        const lv = this.asLvalue(this.parseUnary());
        if (!lv) throw new ShellError('++/-- requires a variable');
        const v = lv.get() + (t.v === '++' ? 1 : -1);
        lv.set(v);
        return v;
      }
      if (t.v === '(') {
        this.next();
        const v = this.parseExpr(1);
        this.expect(')');
        return this.postfix(v);
      }
    }
    return this.postfix(this.parsePrimary());
  }

  postfix(v) {
    if (this.at('++') || this.at('--')) {
      const op = this.next().v;
      const lv = this.asLvalue(v);
      if (!lv) throw new ShellError('++/-- requires a variable');
      const old = lv.get();
      lv.set(old + (op === '++' ? 1 : -1));
      return old;
    }
    return v;
  }

  parsePrimary() {
    const t = this.next();
    if (t.t === 'num') {
      const v = parseNumber(t.v);
      if (v === null) throw new ShellError(`invalid number '${t.v}'`);
      return v;
    }
    if (t.t === 'id') return this.variable(t.v);
    throw new ShellError(`arithmetic syntax error near '${t.v}'`);
  }

  variable(name) {
    if (name === 'RANDOM') return Math.floor(Math.random() * 32768);
    if (name === 'SECONDS') return Math.floor((Date.now() - this.shell.startTime) / 1000);
    if (name === 'LINENO') return this.shell.line;
    if (name === 'BASHPID' || name === 'PPID') return process.pid;
    if (name === 'EUID' || name === 'UID') return process.getuid ? process.getuid() : 0;
    let index;
    if (this.at('[')) {
      this.next();
      index = this.parseExpr(1);
      this.expect(']');
    }
    return {
      __lv: true,
      get: () => {
        const raw = this.shell.arithVar(name, index);
        if (raw === undefined || raw === '') return 0;
        const direct = parseNumber(raw);
        if (direct !== null) return direct;
        if (this.depth > 32) throw new ShellError('arithmetic recursion too deep');
        try {
          return new Arith(raw, this.shell, this.depth + 1).run();
        } catch (e) {
          if (e instanceof ShellError) throw new ShellError(`${name}: ${e.message}`);
          throw e;
        }
      },
      set: (v) => this.shell.setArithVar(name, index, v),
      valueOf() { return this.get(); },
      toString() { return String(this.get()); },
    };
  }

  asLvalue(v) {
    // Values returned by `variable` carry the lvalue interface directly.
    return v && typeof v === 'object' && v.__lv ? v : null;
  }
}

/**
 * Evaluate an arithmetic expression. Bare names resolve against the shell.
 * @param {import('./interp.ms').Shell} shell
 * @param {string} src
 */
export function evalArith(shell, src) {
  return new Arith(src, shell).run();
}

export { parseNumber };
