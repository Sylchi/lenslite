/**
 * Minimal Rust tokenizer for the pure-JS Rust front end.
 *
 * The token shape matches `lex.js`/`cpplex.js` so the shared front-end
 * consumers (program loading, diagnostics) can treat every language alike:
 * `{ kind, value, line, col }`. Number tokens additionally carry the literal's
 * suffix and raw spelling, which the parser needs to type literal values.
 *
 * Deliberately supported lexical surface:
 *   - identifiers (including raw identifiers `r#name`) and lifetimes
 *   - decimal/hex/octal/binary integers with `_` separators and suffixes
 *   - decimal floats with exponents and `f32`/`f64` suffixes
 *   - normal/raw/byte string literals and char/byte char literals
 *   - nested block comments, line comments
 *   - Rust's multi-character operators
 */

import {
  charClasses, isDigit, lexError, matchOperator, pushToken, scanIdent,
  scanNumber, sortOperators,
} from './lexcore.js';

/** @typedef {'ident'|'lifetime'|'num'|'str'|'char'|'op'|'eof'} RustTokKind */
/** @typedef {{kind: RustTokKind, value: string, line: number, col: number,
 *             suffix?: string, raw?: string, float?: boolean}} RustToken */

const OPS = sortOperators([
  '..=', '<<=', '>>=', '...',
  '::', '->', '=>', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '..',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', '?',
  ':', ';', ',', '.', '(', ')', '[', ']', '{', '}', '@', '#',
]);

const { isIdentStart, isIdentPart } = charClasses({
  start: /[A-Za-z_]/,
  part: /[A-Za-z0-9_]/,
});

/**
 * Decode a Rust string/char escape starting after the backslash.
 * @param {string} src @param {number} i index of the escaped character
 * @returns {{value: string, next: number}}
 */
function readEscape(src, i) {
  const ch = src[i];
  switch (ch) {
    case 'n': return { value: '\n', next: i + 1 };
    case 'r': return { value: '\r', next: i + 1 };
    case 't': return { value: '\t', next: i + 1 };
    case '0': return { value: '\0', next: i + 1 };
    case '\\': return { value: '\\', next: i + 1 };
    case '"': return { value: '"', next: i + 1 };
    case '\'': return { value: '\'', next: i + 1 };
    case 'x': {
      const hex = src.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { value: '\\x', next: i + 1 };
      }
      return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 3 };
    }
    case 'u': {
      // \u{1F600}
      const close = src.indexOf('}', i + 2);
      if (src[i + 1] === '{' && close > i + 2) {
        const hex = src.slice(i + 2, close);
        if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
          return { value: String.fromCodePoint(parseInt(hex, 16)), next: close + 1 };
        }
      }
      return { value: '\\u', next: i + 1 };
    }
    case '\n': return { value: '', next: i + 1 };
    default: return { value: ch || '', next: i + 1 };
  }
}

/**
 * Tokenize Rust source.
 *
 * @param {string} src
 * @param {string} [filePath]
 * @returns {RustToken[]}
 */
export function lexRust(src, filePath = null) {
  /** @type {RustToken[]} */
  const out = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const n = src.length;

  const col = () => i - lineStart + 1;
  const fail = (msg, atLine = line, atCol = col()) => {
    throw lexError(msg, filePath, atLine, atCol);
  };
  const push = (kind, value, atLine, atCol, extra = null) => {
    pushToken(out, kind, value, atLine, atCol, extra);
  };

  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { i++; line++; lineStart = i; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' ||
        ch === '\u00a0' || ch === '\u3000') { i++; continue; }

    // Comments (Rust block comments nest).
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const atLine = line;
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
      if (depth !== 0) fail('unterminated block comment', atLine, 1);
      continue;
    }

    // Raw identifiers: r#type.
    if (ch === 'r' && src[i + 1] === '#' && isIdentStart(src[i + 2])) {
      const atLine = line;
      const atCol = col();
      i += 2;
      const start = i;
      i = scanIdent(src, i, isIdentPart);
      push('ident', src.slice(start, i), atLine, atCol);
      continue;
    }

    // Raw strings: r"..." / r#"..."# / br"..." / br#"..."#.
    if ((ch === 'r' || (ch === 'b' && src[i + 1] === 'r'))) {
      const rAt = ch === 'b' ? i + 1 : i;
      if (src[rAt] === 'r') {
        let j = rAt + 1;
        let hashes = 0;
        while (src[j] === '#') { hashes++; j++; }
        if (src[j] === '"') {
          const atLine = line;
          const atCol = col();
          j++;
          const close = '"' + '#'.repeat(hashes);
          const end = src.indexOf(close, j);
          if (end < 0) fail('unterminated raw string', atLine, atCol);
          const value = src.slice(j, end);
          for (let k = j; k < end; k++) {
            if (src[k] === '\n') { line++; lineStart = k + 1; }
          }
          i = end + close.length;
          push('str', value, atLine, atCol);
          continue;
        }
      }
    }

    // Byte strings: b"...".
    if (ch === 'b' && src[i + 1] === '"') {
      const atLine = line;
      const atCol = col();
      i += 2;
      let value = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '"') { i++; closed = true; break; }
        if (c === '\n') { line++; lineStart = i + 1; }
        if (c === '\\') {
          const e = readEscape(src, i + 1);
          value += e.value;
          i = e.next;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) fail('unterminated byte string', atLine, atCol);
      push('str', value, atLine, atCol);
      continue;
    }

    // Normal strings.
    if (ch === '"') {
      const atLine = line;
      const atCol = col();
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '"') { i++; closed = true; break; }
        if (c === '\n') { line++; lineStart = i + 1; }
        if (c === '\\') {
          const e = readEscape(src, i + 1);
          value += e.value;
          i = e.next;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) fail('unterminated string', atLine, atCol);
      push('str', value, atLine, atCol);
      continue;
    }

    // Byte chars b'x' and normal chars 'x'. Lifetimes ('a, 'static) share the
    // opening quote; a closing quote within one codepoint decides.
    if (ch === 'b' && src[i + 1] === '\'') {
      const atLine = line;
      const atCol = col();
      i += 2;
      let value = '';
      if (src[i] === '\\') {
        const e = readEscape(src, i + 1);
        value = e.value;
        i = e.next;
      } else {
        value = src[i] || '';
        i++;
      }
      if (src[i] !== '\'') fail('unterminated byte char', atLine, atCol);
      i++;
      push('char', value, atLine, atCol);
      continue;
    }
    if (ch === '\'') {
      const atLine = line;
      const atCol = col();
      let j = i + 1;
      let value;
      if (src[j] === '\\') {
        const e = readEscape(src, j + 1);
        value = e.value;
        j = e.next;
      } else {
        const cp = src.codePointAt(j);
        value = String.fromCodePoint(cp);
        j += value.length;
      }
      if (src[j] === '\'') {
        i = j + 1;
        push('char', value, atLine, atCol);
        continue;
      }
      // Lifetime: 'a or 'static (possibly '_).
      if (isIdentStart(src[i + 1])) {
        i++;
        const start = i;
        i = scanIdent(src, i, isIdentPart);
        push('lifetime', src.slice(start, i), atLine, atCol);
        continue;
      }
      fail(`stray quote`, atLine, atCol);
    }

    // Numbers.
    if (isDigit(ch)) {
      const atLine = line;
      const atCol = col();
      const start = i;
      const num = scanNumber(src, i, {
        separators: true, suffix: true, isIdentPart,
      });
      i = num.end;
      const suffix = src.slice(num.valueEnd, i);
      const float = num.float || suffix === 'f32' || suffix === 'f64';
      const value = src.slice(start, num.valueEnd).replace(/_/g, '');
      push('num', value, atLine, atCol, {
        suffix,
        raw: src.slice(start, i),
        float,
        radix: num.radix,
      });
      continue;
    }

    // Identifiers.
    if (isIdentStart(ch)) {
      const atLine = line;
      const atCol = col();
      const start = i;
      i = scanIdent(src, i, isIdentPart);
      push('ident', src.slice(start, i), atLine, atCol);
      continue;
    }

    // Multi-character operators, longest first.
    const matched = matchOperator(src, i, OPS);
    if (matched) {
      const atLine = line;
      const atCol = col();
      i += matched.length;
      push('op', matched, atLine, atCol);
      continue;
    }

    fail(`unexpected character '${ch}'`);
  }

  push('eof', '', line, col());
  return out;
}
