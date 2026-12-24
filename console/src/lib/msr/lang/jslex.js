/**
 * Minimal JavaScript tokenizer for the pure-JS JS front end.
 *
 * The token shape matches `lex.js`/`rustlex.js` so the shared front-end
 * consumers (program loading, diagnostics) can treat every language alike:
 * `{ kind, value, line, col }`. Every token also records `newlineBefore`,
 * which the parser uses for automatic semicolon insertion (ASI).
 *
 * Deliberately supported lexical surface:
 *   - identifiers (including `$`), keywords
 *   - decimal/hex/octal/binary integers, floats, exponents, `_` separators
 *   - single/double quoted strings with escapes and line continuations
 *   - `//` and block comments, a leading `#!` shebang
 *   - the ordinary JavaScript operator set (longest match first)
 *
 * Template literals are tokenized as text/expr segments; the parser lowers
 * them to ordinary string concatenation. Regular-expression literals still
 * need parser context and are rejected with a clear diagnostic.
 */

import {
  charClasses, isDigit, lexError, matchOperator, pushToken, scanIdent,
  scanNumber, sortOperators,
} from './lexcore.js';

/** @typedef {'ident'|'num'|'str'|'template'|'op'|'eof'} JsTokKind */
/** @typedef {{kind: JsTokKind, value: string, line: number, col: number,
 *             newlineBefore: boolean, float?: boolean, radix?: number,
 *             raw?: string}} JsToken */

const OPS = sortOperators([
  '>>>=', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '++', '--', '**', '<<', '>>', '&&', '||',
  '??', '?.', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '...',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', '?',
  ':', ';', ',', '.', '(', ')', '[', ']', '{', '}', '@', '#',
]);

const { isIdentStart, isIdentPart } = charClasses({
  start: /[A-Za-z_$]/,
  part: /[A-Za-z0-9_$]/,
});

/**
 * Decode a JavaScript escape starting after the backslash.
 * @param {string} src @param {number} i index of the escaped character
 * @returns {{value: string, next: number}}
 */
function readEscape(src, i) {
  const ch = src[i];
  switch (ch) {
    case 'n': return { value: '\n', next: i + 1 };
    case 'r': return { value: '\r', next: i + 1 };
    case 't': return { value: '\t', next: i + 1 };
    case 'b': return { value: '\b', next: i + 1 };
    case 'f': return { value: '\f', next: i + 1 };
    case 'v': return { value: '\v', next: i + 1 };
    case '0': return { value: '\0', next: i + 1 };
    case '\\': return { value: '\\', next: i + 1 };
    case '"': return { value: '"', next: i + 1 };
    case '\'': return { value: '\'', next: i + 1 };
    case '\n': return { value: '', next: i + 1 };
    case '\r':
      return { value: '', next: src[i + 1] === '\n' ? i + 2 : i + 1 };
    case 'x': {
      const hex = src.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { value: '\\x', next: i + 1 };
      }
      return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 3 };
    }
    case 'u': {
      // \u{1F600}
      if (src[i + 1] === '{') {
        const close = src.indexOf('}', i + 2);
        if (close > i + 2) {
          const hex = src.slice(i + 2, close);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            return {
              value: String.fromCodePoint(parseInt(hex, 16)),
              next: close + 1,
            };
          }
        }
        return { value: '\\u', next: i + 1 };
      }
      // \uHHHH
      const hex = src.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 5 };
      }
      return { value: '\\u', next: i + 1 };
    }
    default: return { value: ch || '', next: i + 1 };
  }
}

/**
 * Tokenize JavaScript source.
 *
 * @param {string} src
 * @param {string} [filePath]
 * @returns {JsToken[]}
 */
export function lexJs(src, filePath = null) {
  /** @type {JsToken[]} */
  const out = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let newlineBefore = false;
  const n = src.length;

  const col = () => i - lineStart + 1;
  const fail = (msg, atLine = line, atCol = col()) => {
    throw lexError(msg, filePath, atLine, atCol);
  };
  const push = (kind, value, atLine, atCol, extra = null) => {
    pushToken(out, kind, value, atLine, atCol, extra).newlineBefore = newlineBefore;
    newlineBefore = false;
  };
  const bumpLine = (at) => {
    line++;
    lineStart = at + 1;
    newlineBefore = true;
  };

  /**
   * Scan a `${...}` body, returning the expression bounds and the position
   * just after the matching brace. Strings, comments and nested templates are
   * skipped so braces inside them do not end the expression early.
   * @param {number} start index just after `${`
   */
  const scanTemplateExpression = (start) => {
    let j = start;
    let depth = 1;
    while (j < n && depth > 0) {
      const c = src[j];
      if (c === '\n') { bumpLine(j); j++; continue; }
      if (c === '\r') {
        if (src[j + 1] === '\n') j++;
        bumpLine(j);
        j++;
        continue;
      }
      if (c === '"' || c === '\'') {
        const quote = c;
        j++;
        while (j < n) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === quote) { j++; break; }
          if (src[j] === '\n') bumpLine(j);
          j++;
        }
        continue;
      }
      if (c === '`') {
        let nested = 1;
        j++;
        while (j < n && nested > 0) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '`') { nested--; j++; continue; }
          if (src[j] === '$' && src[j + 1] === '{') { nested++; j += 2; continue; }
          if (src[j] === '\n') bumpLine(j);
          j++;
        }
        continue;
      }
      if (c === '/' && src[j + 1] === '/') {
        while (j < n && src[j] !== '\n' && src[j] !== '\r') j++;
        continue;
      }
      if (c === '/' && src[j + 1] === '*') {
        j += 2;
        while (j < n && !(src[j] === '*' && src[j + 1] === '/')) {
          if (src[j] === '\n') bumpLine(j);
          j++;
        }
        j += 2;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      j++;
    }
    if (depth !== 0) fail('unterminated template substitution', atLineFor(start), atColFor(start));
    return { end: j - 1, next: j };
  };
  const atLineFor = (index) => {
    let l = 1;
    for (let k = 0; k < index; k++) if (src[k] === '\n') l++;
    return l;
  };
  const atColFor = (index) => {
    let last = 0;
    for (let k = 0; k < index; k++) if (src[k] === '\n') last = k + 1;
    return index - last + 1;
  };

  // A shebang is a single line comment at the very start of the file.
  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n') i++;
  }

  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { bumpLine(i); i++; continue; }
    if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      bumpLine(i);
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' ||
        ch === '\u00a0' || ch === '\ufeff') { i++; continue; }

    // Comments.
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const atLine = line;
      i += 2;
      let closed = false;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') { i += 2; closed = true; break; }
        if (src[i] === '\n') { bumpLine(i); i++; continue; }
        if (src[i] === '\r') {
          if (src[i + 1] === '\n') i++;
          bumpLine(i);
          i++;
          continue;
        }
        i++;
      }
      if (!closed) fail('unterminated block comment', atLine, 1);
      continue;
    }

    // Strings.
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      const atLine = line;
      const atCol = col();
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === quote) { i++; closed = true; break; }
        if (c === '\n' || c === '\r') {
          fail('unterminated string literal', atLine, atCol);
        }
        if (c === '\\') {
          const e = readEscape(src, i + 1);
          value += e.value;
          if (src[i + 1] === '\n' || src[i + 1] === '\r') {
            // Escaped newline is a line continuation.
            let j = e.next;
            while (j > 0 && src[j - 1] !== '\n' && src[j - 1] !== '\r') j--;
            bumpLine(i + 1);
          }
          i = e.next;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) fail('unterminated string literal', atLine, atCol);
      push('str', value, atLine, atCol);
      continue;
    }

    // Template literals: text and `${...}` segments. The parser turns these
    // into a plain `+` concatenation tree, so there is no template AST kind.
    if (ch === '`') {
      const atLine = line;
      const atCol = col();
      /** @type {Array<{text:string}|{expr:string,line:number,col:number}>} */
      const parts = [];
      let value = '';
      i++;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '`') {
          parts.push({ text: value });
          i++;
          closed = true;
          break;
        }
        if (c === '$' && src[i + 1] === '{') {
          parts.push({ text: value });
          value = '';
          const exprLine = line;
          const exprCol = col() + 2;
          i += 2;
          const scanned = scanTemplateExpression(i);
          parts.push({
            expr: src.slice(i, scanned.end),
            line: exprLine,
            col: exprCol,
          });
          i = scanned.next;
          continue;
        }
        if (c === '\\') {
          const e = readEscape(src, i + 1);
          value += e.value;
          i = e.next;
          continue;
        }
        if (c === '\n') { bumpLine(i); i++; value += '\n'; continue; }
        if (c === '\r') {
          if (src[i + 1] === '\n') i++;
          bumpLine(i);
          i++;
          value += '\n';
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) fail('unterminated template literal', atLine, atCol);
      push('template', parts, atLine, atCol);
      continue;
    }

    // A slash in operand position is a regular-expression literal. The lexer
    // scans the pattern into an owned token; the parser lowers it to a named
    // static object whose methods call the owned regex backing.
    if (ch === '/' && !canEndOperand(out[out.length - 1])) {
      const atLine = line;
      const atCol = col();
      const start = i;
      let j = i + 1;
      let pattern = '';
      let inClass = false;
      let closed = false;
      while (j < src.length) {
        const c = src[j];
        if (c === '\\') {
          pattern += c;
          if (j + 1 < src.length) pattern += src[j + 1];
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { j++; closed = true; break; }
        if (c === '\n' || c === '\r') fail('unterminated regular expression literal', atLine, atCol);
        pattern += c;
        j++;
      }
      if (!closed) fail('unterminated regular expression literal', atLine, atCol);
      const flagStart = j;
      while (j < src.length && isIdentPart(src[j])) j++;
      const flags = src.slice(flagStart, j);
      i = j;
      push('regex', { pattern, flags }, atLine, atCol, {
        raw: src.slice(start, i),
      });
      continue;
    }

    // Numbers.
    if (isDigit(ch) || (ch === '.' && isDigit(src[i + 1]))) {
      const atLine = line;
      const atCol = col();
      const start = i;
      const num = scanNumber(src, i, { separators: true, trailingDot: true });
      i = num.end;
      let bigint = false;
      if (src[i] === 'n') { bigint = true; i++; }
      const raw = src.slice(start, i);
      const value = raw.replace(/_/g, '');
      push('num', value, atLine, atCol, {
        float: num.float, radix: num.radix, raw, bigint,
      });
      continue;
    }

    // Identifiers / keywords.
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

/**
 * True when the previous token can end an expression, which decides whether a
 * `/` starts a regex literal or a division operator.
 * @param {JsToken|undefined} tok
 */
function canEndOperand(tok) {
  if (!tok) return false;
  if (tok.kind === 'num' || tok.kind === 'str') return true;
  if (tok.kind === 'ident') return !/^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case)$/.test(tok.value);
  return tok.kind === 'op' && (tok.value === ')' || tok.value === ']' || tok.value === '}');
}
