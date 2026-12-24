/**
 * Small structural scanners shared by the lexer and the word expander.
 *
 * These do not parse shell; they only find the end of a syntactic region
 * (`$(...)`, `${...}`, `((...))`, backticks, process substitutions) while
 * respecting quotes, escapes and nested delimiters.
 */

/** @param {string} src @param {number} i index of `(` */
export function matchParen(src, i) {
  let depth = 0;
  let quote = null;
  while (i < src.length) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { quote = null; i++; continue; }
      if (c === '`') {
        const end = matchBacktick(src, i);
        if (end < 0) return -1;
        i = end + 1;
        continue;
      }
      i++;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === '`') {
      const end = matchBacktick(src, i);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (c === '(') { depth++; i++; continue; }
    if (c === ')') {
      depth--;
      if (depth === 0) return i;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/** @param {string} src @param {number} i index of `{` in `${` */
export function matchBrace(src, i) {
  let depth = 0;
  let quote = null;
  while (i < src.length) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { quote = null; i++; continue; }
      i++;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === '{') { depth++; i++; continue; }
    if (c === '}') {
      depth--;
      if (depth === 0) return i;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/** @param {string} src @param {number} i index of opening backtick */
export function matchBacktick(src, i) {
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === '\\') { j += 2; continue; }
    if (src[j] === '`') return j;
    j++;
  }
  return -1;
}

/**
 * Find the `))` closing an arithmetic expansion. `i` points at the first `(`
 * of `((`. Returns the index of the second `)` or -1.
 * @param {string} src @param {number} i
 */
export function matchArith(src, i) {
  const end = matchParen(src, i + 1);
  if (end < 0) return -1;
  return src[end + 1] === ')' ? end + 1 : -1;
}

/**
 * Split a raw word string into raw word strings, respecting quotes and nested
 * expansions. Used for array literals and alias values.
 * @param {string} src
 * @returns {string[]}
 */
export function splitRawWords(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;
    const start = i;
    i = scanRawWordEnd(src, i);
    out.push(src.slice(start, i));
  }
  return out;
}

/**
 * Return the index just past the raw word beginning at `i`.
 * @param {string} src @param {number} i
 */
export function scanRawWordEnd(src, i) {
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) break;
    if ('|&;()<>'.includes(c)) {
      // `<(` / `>(` are process substitutions and belong to the word.
      if ((c === '<' || c === '>') && src[i + 1] === '(') {
        const end = matchParen(src, i + 1);
        if (end < 0) return src.length;
        i = end + 1;
        continue;
      }
      break;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '$' && (src[i + 1] === '(' || src[i + 1] === '{')) {
          const end = src[i + 1] === '(' ? matchParen(src, i + 1) : matchBrace(src, i + 1);
          if (end >= 0) { i = end + 1; continue; }
        }
        i++;
      }
      i++;
      continue;
    }
    if (c === '`') {
      const end = matchBacktick(src, i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const end = matchParen(src, i + 1);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      const end = matchBrace(src, i + 1);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    i++;
  }
  return i;
}

/**
 * Remove shell quoting from a raw word without expanding anything.
 * @param {string} raw
 * @returns {string}
 */
export function dequote(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '\\') {
      if (raw[i + 1] === '\n') { i += 2; continue; }
      out += raw[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      out += raw.slice(i + 1, end < 0 ? raw.length : end);
      i = end < 0 ? raw.length : end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\') { out += raw[i + 1] ?? ''; i += 2; continue; }
        out += raw[i];
        i++;
      }
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function isAssignmentWord(raw) {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(raw);
}
