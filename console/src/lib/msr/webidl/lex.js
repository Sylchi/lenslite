/**
 * Tokenizer for the WebIDL subset used to describe runtime bindings.
 *
 * The token shape is the same `{ kind, value, line, col }` record the other
 * front ends use. WebIDL is deliberately small at the lexical level: comments,
 * identifiers, strings, numbers and punctuation.
 */

import {
  charClasses, isDigit, lexError, matchOperator, pushToken, scanIdent,
  scanNumber, sortOperators,
} from '../lang/lexcore.js';

/** @typedef {{kind:'ident'|'str'|'num'|'op'|'eof', value:string,
 *             line:number, col:number, radix?:number, float?:boolean}} IdlToken */

const OPS = sortOperators([
  '...', '=>', '::', '=', ';', '{', '}', '(', ')', '[', ']', ',', '<', '>',
  '?', ':', '*', '|', '.',
]);

const { isIdentStart, isIdentPart } = charClasses({
  start: /[A-Za-z_]/,
  part: /[A-Za-z0-9_]/,
});

/**
 * @param {string} src
 * @param {string} [filePath]
 * @returns {IdlToken[]}
 */
export function lexWebIdl(src, filePath = null) {
  /** @type {IdlToken[]} */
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
    if (ch === '\r') {
      i++;
      if (src[i] === '\n') i++;
      line++;
      lineStart = i;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') { i++; continue; }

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
        if (src[i] === '\n') { line++; lineStart = i + 1; }
        i++;
      }
      if (!closed) fail('unterminated block comment', atLine, 1);
      continue;
    }

    if (ch === '"') {
      const atLine = line;
      const atCol = col();
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '"') { i++; closed = true; break; }
        if (c === '\n' || c === '\r') fail('unterminated string', atLine, atCol);
        if (c === '\\') {
          const esc = src[i + 1];
          const map = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
          value += map[esc] !== undefined ? map[esc] : esc;
          i += 2;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) fail('unterminated string', atLine, atCol);
      push('str', value, atLine, atCol);
      continue;
    }

    if (isDigit(ch) || (ch === '-' && isDigit(src[i + 1]))) {
      const atLine = line;
      const atCol = col();
      const start = i;
      if (src[i] === '-') i++;
      const num = scanNumber(src, i, { prefixes: 'x' });
      i = num.end;
      push('num', src.slice(start, i), atLine, atCol,
        { radix: num.radix, float: num.float });
      continue;
    }

    if (isIdentStart(ch)) {
      const atLine = line;
      const atCol = col();
      const start = i;
      i = scanIdent(src, i, isIdentPart);
      push('ident', src.slice(start, i), atLine, atCol);
      continue;
    }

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
