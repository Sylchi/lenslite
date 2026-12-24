/**
 * Shared Java/Kotlin tokenizer.
 *
 * Deliberately small: identifiers, numbers, string literals, punctuation.
 * Newlines are not tokens — this subset has no newline-sensitive syntax
 * (statements end where an expression clearly ends, or at ';').
 */

/** @typedef {'ident'|'num'|'str'|'op'|'eof'} TokKind */
/** @typedef {{kind: TokKind, value: string, line: number, col: number}} Token */

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

/** Multi-character operators, longest first. */
const OPS = [
  '>>>=', '<<=', '>>=', '...', '===', '!==', '..<',
  '==', '!=', '<=', '>=', '&&', '||', '++', '--', '..',
  '+=', '-=', '*=', '/=', '%=', '->', '::', '?.', '?:', '!!',
  '|=', '&=', '^=',
];

/**
 * @param {string} src
 * @returns {Token[]}
 */
export function lex(src) {
  /** @type {Token[]} */
  const out = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const n = src.length;

  const col = () => i - lineStart + 1;
  const push = (kind, value, atLine, atCol) => out.push({ kind, value, line: atLine, col: atCol });

  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { i++; line++; lineStart = i; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' ||
        ch === '\u00a0' || ch === '\u3000') { i++; continue; }

    // Comments.
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const atLine = line;
      // Kotlin block comments nest, so track depth (e.g. a `/* ... */` written
      // inside a KDoc code sample does not close the outer comment).
      let depth = 0;
      while (i < n) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          i += 2;
          if (depth === 0) break;
          continue;
        }
        if (src[i] === '\n') { line++; lineStart = i + 1; }
        i++;
      }
      if (depth !== 0) throw syn('unterminated block comment', atLine, 1);
      continue;
    }

    // Strings: Java/Kotlin normal, Kotlin raw ("""), Java text block (""" ... """).
    if (ch === '"') {
      const atLine = line;
      const atCol = col();
      const raw = src[i + 1] === '"' && src[i + 2] === '"';
      if (raw) {
        i += 3;
        let s = '';
        let closed = false;
        while (i < n) {
          if (src[i] === '"') {
            let q = 0;
            while (src[i + q] === '"') q++;
            if (q >= 3) {
              // A run of quotes: everything beyond the closing `"""` belongs
              // to the string content (e.g. a trailing `"` before the end).
              s += '"'.repeat(q - 3);
              i += q;
              closed = true;
              break;
            }
            s += '"'.repeat(q);
            i += q;
            continue;
          }
          if (src[i] === '\n') { line++; lineStart = i + 1; }
          s += src[i++];
        }
        if (!closed) throw syn('unterminated raw string', atLine, atCol);
        push('str', s, atLine, atCol);
        continue;
      }
      i++;
      let s = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '"') { i++; closed = true; break; }
        if (c === '\n') break;
        if (c === '\\') {
          const e = src[i + 1];
          i += 2;
          switch (e) {
            case 'n': s += '\n'; break;
            case 't': s += '\t'; break;
            case 'r': s += '\r'; break;
            case '\\': s += '\\'; break;
            case '"': s += '"'; break;
            case "'": s += "'"; break;
            case 'b': s += '\b'; break;
            case 'f': s += '\f'; break;
            case 'u': {
              const hex = src.slice(i, i + 4);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syn('bad \\u escape', line, col());
              s += String.fromCharCode(parseInt(hex, 16));
              i += 4;
              break;
            }
            default:
              if (e >= '0' && e <= '7') {
                // Java octal escape: \0 - \377.
                let oct = e;
                while (oct.length < 3 && src[i] >= '0' && src[i] <= '7') { oct += src[i]; i++; }
                s += String.fromCharCode(parseInt(oct, 8));
              } else {
                s += e;
              }
              break;
          }
          continue;
        }
        // Kotlin string template: ${ expr } may span lines and contain quotes.
        if (c === '$' && src[i + 1] === '{') {
          s += '${';
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const d = src[i];
            if (d === '\n') { line++; lineStart = i + 1; s += d; i++; continue; }
            if (d === '{') { depth++; s += d; i++; continue; }
            if (d === '}') { depth--; s += d; i++; continue; }
            if (d === '"' || d === "'") {
              // Copy a nested string/char literal verbatim.
              const q = d;
              s += d;
              i++;
              while (i < n) {
                if (src[i] === '\\') { s += src[i] + (src[i + 1] ?? ''); i += 2; continue; }
                const nc = src[i];
                if (nc === '\n') { line++; lineStart = i + 1; }
                s += nc;
                i++;
                if (nc === q) break;
              }
              continue;
            }
            s += d;
            i++;
          }
          continue;
        }
        s += c;
        i++;
      }
      if (!closed) throw syn('unterminated string', atLine, atCol);
      push('str', s, atLine, atCol);
      continue;
    }

    // Char literal -> number.
    if (ch === "'") {
      const atLine = line;
      i++;
      let v = 0;
      if (src[i] === '\\') {
        const e = src[i + 1];
        i += 2;
        if (e === 'u') {
          const hex = src.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syn('bad \\u escape', line, col());
          v = parseInt(hex, 16);
          i += 4;
        } else {
          const map = { n: 10, t: 9, r: 13, '\\': 92, "'": 39, '"': 34, b: 8, f: 12 };
          if (e >= '0' && e <= '7') {
            // Java octal escape: '\0' - '\377'.
            let oct = e;
            while (oct.length < 3 && src[i] >= '0' && src[i] <= '7') { oct += src[i]; i++; }
            v = parseInt(oct, 8);
          } else {
            v = map[e] ?? e.charCodeAt(0);
          }
        }
      } else {
        v = src.charCodeAt(i);
        i++;
      }
      if (src[i] !== "'") throw syn('unterminated char literal', atLine, 1);
      i++;
      push('num', String(v), atLine, col());
      continue;
    }

    // Numbers.
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1]))) {
      const atLine = line;
      const atCol = col();
      let s = '';
      if (ch === '.') {
        s = '.';
        i++;
        while (i < n && /[0-9_]/.test(src[i])) s += src[i++];
      } else if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        s = '0x';
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(src[i])) s += src[i++];
      } else if (ch === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
        s = '0b';
        i += 2;
        while (i < n && /[01_]/.test(src[i])) s += src[i++];
      } else {
        while (i < n && /[0-9_]/.test(src[i])) s += src[i++];
        // Fractional part: 0.5, 1.0f, 3., 64.D (but not the '..' range operator).
        if (src[i] === '.' && src[i + 1] !== '.') {
          s += src[i++];
          while (i < n && /[0-9_]/.test(src[i])) s += src[i++];
        }
        // Exponent: 1e10, 1.5e-3
        if ((src[i] === 'e' || src[i] === 'E') && /[0-9+-]/.test(src[i + 1])) {
          s += src[i++];
          if (src[i] === '+' || src[i] === '-') s += src[i++];
          while (i < n && /[0-9_]/.test(src[i])) s += src[i++];
        }
      }
      // Numeric literal suffixes (L, f, d) are dropped.
      while (i < n && /[LlFfDdUu]/.test(src[i])) i++;
      push('num', s.replace(/_/g, ''), atLine, atCol);
      continue;
    }

    // Identifiers / keywords.
    if (ID_START.test(ch)) {
      const atLine = line;
      const atCol = col();
      let s = '';
      while (i < n && ID_PART.test(src[i])) s += src[i++];
      push('ident', s, atLine, atCol);
      continue;
    }

    // Kotlin backtick-quoted identifier: `fun name` (never spans a line).
    if (ch === '`') {
      const atLine = line;
      const atCol = col();
      i++;
      let s = '';
      while (i < n && src[i] !== '`' && src[i] !== '\n') s += src[i++];
      if (i >= n || src[i] !== '`') throw syn('unterminated backtick identifier', atLine, atCol);
      i++;
      out.push({ kind: 'ident', value: s, line: atLine, col: atCol, tick: true });
      continue;
    }

    // Operators / punctuation.
    const atLine = line;
    const atCol = col();
    let matched = null;
    for (const op of OPS) {
      if (src.startsWith(op, i)) { matched = op; break; }
    }
    if (matched) {
      i += matched.length;
      push('op', matched, atLine, atCol);
      continue;
    }
    if ('{}()[];,.=+-*/%<>!&|^~?:@'.includes(ch)) {
      i++;
      push('op', ch, atLine, atCol);
      continue;
    }

    throw syn(`unexpected character ${JSON.stringify(ch)}`, atLine, atCol);
  }

  push('eof', '', line, col());
  return out;
}

/** @param {string} msg @param {number} line @param {number} col */
function syn(msg, line, col) {
  return new SyntaxError(`${msg} at ${line}:${col}`);
}
