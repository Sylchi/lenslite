/**
 * Minimal C++ tokenizer for the pure-JS C++ front end.
 *
 * Performance matters here: every C/C++ translation unit (including all
 * headers reached through `#include`) is tokenized, so the hot loops work on
 * character codes and slice the source once per token instead of building
 * strings one character at a time.
 */

const CH = {
  TAB: 9,
  LF: 10,
  VT: 11,
  FF: 12,
  CR: 13,
  SPACE: 32,
  QUOTE: 34,
  HASH: 35,
  SQUOTE: 39,
  STAR: 42,
  PLUS: 43,
  MINUS: 45,
  DOT: 46,
  SLASH: 47,
  ZERO: 48,
  NINE: 57,
  LT: 60,
  EQ: 61,
  GT: 62,
  QUESTION: 63,
  BACKSLASH: 92,
  UNDERSCORE: 95,
  LBRACKET: 91,
  RBRACKET: 93,
  CARET: 94,
  A_UPPER: 65,
  Z_UPPER: 90,
  A_LOWER: 97,
  Z_LOWER: 122,
  PIPE: 124,
  TILDE: 126,
  EXCLAM: 33,
  APOS: 39,
  PERCENT: 37,
  AMP: 38,
  LPAREN: 40,
  RPAREN: 41,
  COMMA: 44,
  COLON: 58,
  SEMI: 59,
  B_UPPER: 66,
  E_UPPER: 69,
  L_UPPER: 76,
  R_UPPER: 82,
  U_UPPER: 85,
  X_UPPER: 88,
  P_UPPER: 80,
  B_LOWER: 98,
  E_LOWER: 101,
  L_LOWER: 108,
  R_LOWER: 114,
  U_LOWER: 117,
  X_LOWER: 120,
  P_LOWER: 112,
  EIGHT: 56,
};

/** ASCII character classes. Table lookups beat a chain of range compares in the
 * identifier/number tight loops; non-ASCII always classifies as "not part".
 */
const IDENT_START = new Uint8Array(128);
const IDENT_PART = new Uint8Array(128);
const DIGIT = new Uint8Array(128);
for (let c = 48; c <= 57; c++) { DIGIT[c] = 1; IDENT_PART[c] = 1; }
for (let c = 65; c <= 90; c++) { IDENT_START[c] = 1; IDENT_PART[c] = 1; }
for (let c = 97; c <= 122; c++) { IDENT_START[c] = 1; IDENT_PART[c] = 1; }
IDENT_START[CH.UNDERSCORE] = 1;
IDENT_PART[CH.UNDERSCORE] = 1;

/** @param {number} c */
function isDigit(c) {
  return c < 128 && DIGIT[c] === 1;
}

/** @param {number} c */
function isIdentStart(c) {
  return c < 128 && IDENT_START[c] === 1;
}

/** @param {number} c */
function isIdentPart(c) {
  return c < 128 && IDENT_PART[c] === 1;
}

/** @param {number} c */
function isHexDigit(c) {
  return isDigit(c) || (c >= CH.A_UPPER && c <= 70) || (c >= CH.A_LOWER && c <= 102);
}

/** @param {number} c */
function isSpace(c) {
  return c === CH.SPACE || c === CH.TAB || c === CH.LF ||
    c === CH.CR || c === CH.FF || c === CH.VT;
}

/** @param {number} c */
function isNumSuffix(c) {
  return c === CH.U_UPPER || c === CH.U_LOWER || c === CH.L_UPPER ||
    c === CH.L_LOWER || c === 70 || c === 102;
}

/** C++14 digit separator (`0x8000'0000`) inside a numeric literal. */
function isNumSep(c) {
  return c === CH.UNDERSCORE || c === CH.APOS;
}

/**
 * Count line feeds in `src[from, to)`. Used only where a literal or comment
 * can span lines, so the cost is proportional to its actual length.
 * @param {string} src @param {number} from @param {number} to
 */
function countNewlines(src, from, to) {
  let n = 0;
  for (let i = from; i < to; i++) if (src.charCodeAt(i) === CH.LF) n++;
  return n;
}

/**
 * Two-character operators keyed by `(first << 8) | second`. Numeric keys avoid
 * allocating a two-character slice for every punctuation token, which is a
 * significant share of lexer garbage on real headers.
 * @type {Map<number,string>}
 */
const TWO_CHAR_OPS = new Map();
for (const op of [
  '<<', '>>', '==', '!=', '&&', '||', '++', '--', '=>', '+=', '-=',
  '*=', '/=', '%=', '->', '::', '<=', '>=', '&=', '|=', '^=',
]) {
  TWO_CHAR_OPS.set((op.charCodeAt(0) << 8) | op.charCodeAt(1), op);
}

/** Three-character operators keyed by their three character codes. */
const THREE_CHAR_OPS = new Map();
for (const op of ['<<=', '>>=', '<=>', '...']) {
  const key = (op.charCodeAt(0) << 16) | (op.charCodeAt(1) << 8) | op.charCodeAt(2);
  THREE_CHAR_OPS.set(key, op);
}

/**
 * Tokenize C/C++ source.
 * @param {string} src
 * @returns {{kind: string, value: string, line: number}[]}
 */
export function lexCpp(src) {
  /** @type {{kind: string, value: string, line: number}[]} */
  const toks = [];
  const len = src.length;
  let i = 0;
  let line = 1;

  const add = (kind, value) => toks.push({ kind, value, line });

  while (i < len) {
    const ch = src.charCodeAt(i);

    if (ch === CH.LF) { line++; i++; continue; }
    if (isSpace(ch)) { i++; continue; }

    if (ch === CH.SLASH) {
      const next = src.charCodeAt(i + 1);
      if (next === CH.SLASH) {
        const nl = src.indexOf('\n', i + 2);
        i = nl === -1 ? len : nl;
        continue;
      }
      if (next === CH.STAR) {
        const end = src.indexOf('*/', i + 2);
        const stop = end === -1 ? len : end + 2;
        line += countNewlines(src, i, stop);
        i = stop;
        continue;
      }
    }

    if (ch === CH.QUOTE || ch === CH.SQUOTE) {
      const quote = ch;
      const start = i + 1;
      let j = start;
      while (j < len) {
        const c = src.charCodeAt(j);
        if (c === CH.BACKSLASH) { j += 2; continue; }
        if (c === quote || c === CH.LF) break;
        j++;
      }
      const body = src.slice(start, j);
      if (src.charCodeAt(j) === quote) j++;
      add(
        quote === CH.QUOTE ? 'str' : 'char',
        body.indexOf('\\') === -1 ? body : decodeCppEscapes(body),
      );
      i = j;
      continue;
    }

    // Raw string literals: R"(...)", R"delim(...)delim", optionally prefixed
    // with u8/u/U/L. No escape processing, and newlines are significant.
    {
      let prefix = 0;
      if (ch === CH.R_UPPER && src.charCodeAt(i + 1) === CH.QUOTE) {
        prefix = 2;
      } else if ((ch === CH.U_LOWER || ch === CH.U_UPPER || ch === CH.L_UPPER) &&
                 src.charCodeAt(i + 1) === CH.R_UPPER &&
                 src.charCodeAt(i + 2) === CH.QUOTE) {
        prefix = 3;
      } else if (ch === CH.U_LOWER && src.charCodeAt(i + 1) === CH.EIGHT &&
                 src.charCodeAt(i + 2) === CH.R_UPPER &&
                 src.charCodeAt(i + 3) === CH.QUOTE) {
        prefix = 4;
      }
      if (prefix) {
        i += prefix; // past the opening quote
        const open = src.indexOf('(', i);
        if (open === -1) {
          i = len;
          add('str', '');
          continue;
        }
        const delim = src.slice(i, open);
        i = open + 1;
        const endMarker = ')' + delim + '"';
        const bodyStart = i;
        const end = src.indexOf(endMarker, i);
        if (end === -1) {
          line += countNewlines(src, bodyStart, len);
          add('str', src.slice(bodyStart));
          i = len;
        } else {
          line += countNewlines(src, bodyStart, end);
          add('str', src.slice(bodyStart, end));
          i = end + endMarker.length;
        }
        continue;
      }
    }

    if (isIdentStart(ch)) {
      const start = i++;
      while (i < len && isIdentPart(src.charCodeAt(i))) i++;
      add('ident', src.slice(start, i));
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      const next = src.charCodeAt(i + 1);
      if (ch === CH.ZERO && (next === CH.X_LOWER || next === CH.X_UPPER)) {
        i += 2;
        while (i < len && (isHexDigit(src.charCodeAt(i)) || isNumSep(src.charCodeAt(i)))) i++;
        // Hexadecimal floating constant (`0x1.8p3`, `0x1p63`): optional
        // fractional hex digits followed by a binary exponent.
        if (src.charCodeAt(i) === CH.DOT && src.charCodeAt(i + 1) !== CH.DOT) {
          i++;
          while (i < len && (isHexDigit(src.charCodeAt(i)) || isNumSep(src.charCodeAt(i)))) i++;
        }
        if (src.charCodeAt(i) === CH.P_LOWER || src.charCodeAt(i) === CH.P_UPPER) {
          i++;
          if (src.charCodeAt(i) === CH.PLUS || src.charCodeAt(i) === CH.MINUS) i++;
          while (i < len && isDigit(src.charCodeAt(i))) i++;
        }
      } else if (ch === CH.ZERO && (next === CH.B_LOWER || next === CH.B_UPPER)) {
        i += 2;
        while (i < len) {
          const c = src.charCodeAt(i);
          if (c !== CH.ZERO && c !== 49 && !isNumSep(c)) break;
          i++;
        }
      } else {
        while (i < len) {
          const c = src.charCodeAt(i);
          if (!isDigit(c) && !isNumSep(c)) break;
          i++;
        }
        // A dot after digits starts a fractional part: `1.0`, `1.f` and the
        // trailing-dot form `1024.` are all floating constants. The one
        // exception is `...`, which must stay an ellipsis: never consume the
        // first dot of a three-dot run.
        if (src.charCodeAt(i) === CH.DOT && src.charCodeAt(i + 1) !== CH.DOT) {
          i++;
          while (i < len) {
            const c = src.charCodeAt(i);
            if (!isDigit(c) && !isNumSep(c)) break;
            i++;
          }
        }
        const ec = src.charCodeAt(i);
        if (ec === CH.E_LOWER || ec === CH.E_UPPER) {
          const after = src.charCodeAt(i + 1);
          if (isDigit(after) || after === CH.PLUS || after === CH.MINUS) {
            i++;
            if (src.charCodeAt(i) === CH.PLUS || src.charCodeAt(i) === CH.MINUS) i++;
            while (i < len) {
              const c = src.charCodeAt(i);
              if (!isDigit(c) && !isNumSep(c)) break;
              i++;
            }
          }
        }
      }
      // Integer/float suffixes (U, L, LL, f, d) are not part of the value.
      const valueEnd = i;
      while (i < len && isNumSuffix(src.charCodeAt(i))) i++;
      const raw = src.slice(start, valueEnd);
      add('num', /[_']/.test(raw) ? raw.replace(/[_']/g, '') : raw);
      continue;
    }

    // Operators. Only punctuation reaches this point, so the numeric-key
    // lookups are cheap relative to the identifier/number/comment paths and
    // allocate no intermediate strings.
    if (ch === CH.LT || ch === CH.GT || ch === CH.DOT) {
      if (i + 2 < len) {
        const key = (ch << 16) | (src.charCodeAt(i + 1) << 8) | src.charCodeAt(i + 2);
        const three = THREE_CHAR_OPS.get(key);
        if (three !== undefined) {
          add('op', three);
          i += 3;
          continue;
        }
      }
    }
    if (i + 1 < len) {
      const two = TWO_CHAR_OPS.get((ch << 8) | src.charCodeAt(i + 1));
      if (two !== undefined) {
        add('op', two);
        i += 2;
        continue;
      }
    }
    add('op', src[i]);
    i++;
  }

  add('eof', '');
  return toks;
}

/**
 * Decode C/C++ escape sequences in a string or character literal body.
 * Unknown escapes keep the escaped character (`\q` -> `q`), matching the
 * permissive behaviour of the rest of the front end.
 * @param {string} s
 * @returns {string}
 */
export function decodeCppEscapes(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\' || i + 1 >= s.length) { out += ch; continue; }
    const e = s[++i];
    switch (e) {
      case 'n': out += '\n'; break;
      case 't': out += '\t'; break;
      case 'r': out += '\r'; break;
      case '0': out += '\0'; break;
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      case '?': out += '?'; break;
      case 'x': {
        let hex = '';
        while (i + 1 < s.length && /[0-9a-fA-F]/.test(s[i + 1])) hex += s[++i];
        out += hex ? String.fromCharCode(parseInt(hex, 16) & 0xffff) : 'x';
        break;
      }
      case 'u':
      case 'U': {
        const n = e === 'u' ? 4 : 8;
        let hex = '';
        while (i + 1 < s.length && hex.length < n && /[0-9a-fA-F]/.test(s[i + 1])) hex += s[++i];
        out += hex ? String.fromCodePoint(parseInt(hex, 16)) : e;
        break;
      }
      default:
        if (/[0-7]/.test(e)) {
          let oct = e;
          while (i + 1 < s.length && oct.length < 3 && /[0-7]/.test(s[i + 1])) oct += s[++i];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else {
          out += e;
        }
    }
  }
  return out;
}
