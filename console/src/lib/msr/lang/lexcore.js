/**
 * Shared scanning primitives for the hand-written front-end tokenizers
 * (`jslex.js`, `rustlex.js`, `webidl/lex.ms`).
 *
 * Each lexer keeps its own token shape and outer loop, because the languages
 * differ where it matters: JavaScript tracks `newlineBefore` for ASI, Rust
 * nests block comments and suffixes numeric literals, WebIDL accepts signed
 * numbers. Character classification, diagnostics, identifier scanning,
 * numeric literals and longest-match operator lookup are identical, so they
 * live here once.
 */

/**
 * Build the identifier predicates for one language's alphabet.
 * @param {{start: RegExp, part: RegExp}} alphabet
 * @returns {{isIdentStart: (ch: string|undefined) => boolean,
 *            isIdentPart: (ch: string|undefined) => boolean}}
 */
export function charClasses(alphabet) {
  return {
    isIdentStart: (ch) => ch !== undefined && alphabet.start.test(ch),
    isIdentPart: (ch) => ch !== undefined && alphabet.part.test(ch),
  };
}

/** @param {string|undefined} ch */
export function isDigit(ch) {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** @param {string|undefined} ch */
export function isHexDigit(ch) {
  return ch !== undefined &&
    ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'));
}

/**
 * Build the `SyntaxError` the front ends throw, carrying the position and
 * file the parsers and CLI diagnostics read.
 * @param {string} msg @param {string|null} filePath
 * @param {number} atLine @param {number} atCol @returns {SyntaxError}
 */
export function lexError(msg, filePath, atLine, atCol) {
  const err = new SyntaxError(
    `${msg}${filePath ? ` in ${filePath}` : ''} at ${atLine}:${atCol}`);
  err.line = atLine;
  err.col = atCol;
  err.file = filePath;
  return err;
}

/**
 * Append a token record and return it. Every front end emits the same
 * `{kind, value, line, col}` shape, with language-specific fields merged from
 * `extra`.
 * @param {any[]} out @param {string} kind @param {string} value
 * @param {number} line @param {number} col @param {object|null} [extra]
 * @returns {any}
 */
export function pushToken(out, kind, value, line, col, extra = null) {
  const tok = { kind, value, line, col };
  if (extra) Object.assign(tok, extra);
  out.push(tok);
  return tok;
}

/** Sort an operator table so the longest spelling is tested first. */
export function sortOperators(ops) {
  return [...ops].sort((a, b) => b.length - a.length);
}

/**
 * Return the longest operator spelling at `i`, or `null`.
 * @param {string} src @param {number} i
 * @param {string[]} ops longest-first table from {@link sortOperators}
 * @returns {string|null}
 */
export function matchOperator(src, i, ops) {
  for (const op of ops) {
    if (src.startsWith(op, i)) return op;
  }
  return null;
}

/**
 * Scan an identifier body starting at its first character; returns the index
 * just past it.
 * @param {string} src @param {number} i
 * @param {(ch: string|undefined) => boolean} isIdentPart
 * @returns {number}
 */
export function scanIdent(src, i, isIdentPart) {
  i++;
  while (isIdentPart(src[i])) i++;
  return i;
}

/**
 * Scan a numeric literal from its first character (a digit, or `.` for a
 * leading-dot float). Differences are options, not copies:
 *   - `separators`: allow `_` between digits (JavaScript, Rust)
 *   - `trailingDot`: accept `1.` as a float (JavaScript)
 *   - `suffix`: consume trailing identifier chars as a literal suffix (Rust)
 *   - `prefixes`: which of the `0x`/`0o`/`0b` radix markers are recognised
 *
 * @param {string} src @param {number} i
 * @param {{separators?: boolean, trailingDot?: boolean, suffix?: boolean,
 *          prefixes?: string,
 *          isIdentPart?: (ch: string|undefined) => boolean}} [opts]
 * @returns {{valueEnd: number, end: number, radix: number, float: boolean}}
 */
export function scanNumber(src, i, opts = {}) {
  const {
    separators = false, trailingDot = false, suffix = false,
    prefixes = 'xob', isIdentPart = null,
  } = opts;
  const sep = (ch) => separators && ch === '_';
  const digits = (pred) => {
    while (pred(src[i]) || sep(src[i])) i++;
  };

  let radix = 10;
  let float = false;
  if (src[i] === '.') {
    float = true;
    i++;
    digits(isDigit);
  } else if (src[i] === '0' && prefixes.includes('x') &&
      (src[i + 1] === 'x' || src[i + 1] === 'X')) {
    radix = 16;
    i += 2;
    digits(isHexDigit);
  } else if (src[i] === '0' && prefixes.includes('o') &&
      (src[i + 1] === 'o' || src[i + 1] === 'O')) {
    radix = 8;
    i += 2;
    digits((ch) => ch !== undefined && ch >= '0' && ch <= '7');
  } else if (src[i] === '0' && prefixes.includes('b') &&
      (src[i + 1] === 'b' || src[i + 1] === 'B')) {
    radix = 2;
    i += 2;
    digits((ch) => ch === '0' || ch === '1');
  } else {
    digits(isDigit);
    if (src[i] === '.' && (trailingDot || isDigit(src[i + 1]))) {
      float = true;
      i++;
      digits(isDigit);
    }
    if (src[i] === 'e' || src[i] === 'E') {
      const save = i;
      i++;
      if (src[i] === '+' || src[i] === '-') i++;
      if (isDigit(src[i])) {
        float = true;
        digits(isDigit);
      } else {
        i = save;
      }
    }
  }

  const valueEnd = i;
  if (suffix && isIdentPart) {
    while (isIdentPart(src[i])) i++;
  }
  return { valueEnd, end: i, radix, float };
}
