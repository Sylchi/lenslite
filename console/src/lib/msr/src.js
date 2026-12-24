/**
 * Source-level declaration scanner for Java, Kotlin, AIDL and proto.
 *
 * Stage 0 does not need a full AST; it needs the two things that drive the
 * dependency graph: the declared package and the imported names. The scanner
 * is a single-pass state machine over the raw text that understands comments,
 * string/char literals, Java text blocks and Kotlin raw strings, and only
 * interprets keywords at brace depth 0.
 */

/**
 * @typedef {Object} ImportRef
 * @property {string} name   fully qualified name, without trailing ".*"
 * @property {boolean} star  on-demand import (`import a.b.*`)
 * @property {boolean} static
 * @property {number} line
 */

/**
 * @typedef {Object} TypeDecl
 * @property {string} name
 * @property {string} kind
 * @property {number} line
 */

/**
 * @typedef {Object} SourceInfo
 * @property {string} lang
 * @property {string} pkg
 * @property {ImportRef[]} imports
 * @property {TypeDecl[]} types
 * @property {number} lines
 * @property {{line:number, msg:string}[]} errors
 */

const CH = {
  LF: 10,
  CR: 13,
  SLASH: 47,
  STAR: 42,
  DQUOTE: 34,
  SQUOTE: 39,
  LBRACE: 123,
  RBRACE: 125,
  BACKSLASH: 92,
  DOT: 46,
  SEMI: 59,
};

/**
 * @param {number} c
 * @returns {boolean}
 */
function isWordStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

/**
 * @param {number} c
 * @returns {boolean}
 */
function isWordPart(c) {
  return isWordStart(c) || (c >= 48 && c <= 57);
}

/**
 * @param {number} c
 * @returns {boolean}
 */
function isSpace(c) {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/**
 * Skip a quoted literal starting at `i` (text[i] is the quote).
 * Handles escapes; for triple quotes (raw/text block) no escapes apply.
 * @param {string} text
 * @param {number} i
 * @param {number} quote
 * @param {boolean} raw
 * @returns {number} index just past the literal
 */
function skipLiteral(text, i, quote, raw) {
  const n = text.length;
  if (raw) {
    i += 3;
    while (i < n) {
      if (
        text.charCodeAt(i) === quote &&
        text.charCodeAt(i + 1) === quote &&
        text.charCodeAt(i + 2) === quote
      ) {
        return i + 3;
      }
      i++;
    }
    return n;
  }
  i++;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === CH.BACKSLASH) {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (c === CH.LF) return i; // unterminated single-line literal
    i++;
  }
  return n;
}

/**
 * Read a qualified identifier (a.b.c) starting at `i`, stopping at whitespace,
 * ';', '{', '<', '(' or EOF.
 * @param {string} text
 * @param {number} i
 * @returns {[string, number]}
 */
function readQualified(text, i) {
  const n = text.length;
  const start = i;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isWordPart(c) || c === CH.DOT || c === CH.STAR) {
      i++;
      continue;
    }
    break;
  }
  return [text.slice(start, i), i];
}

/**
 * Skip whitespace and comments.
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function skipTrivia(text, i) {
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === CH.SLASH && text.charCodeAt(i + 1) === CH.SLASH) {
      i += 2;
      while (i < n && text.charCodeAt(i) !== CH.LF) i++;
      continue;
    }
    if (c === CH.SLASH && text.charCodeAt(i + 1) === CH.STAR) {
      i += 2;
      while (i < n && !(text.charCodeAt(i) === CH.STAR && text.charCodeAt(i + 1) === CH.SLASH)) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Count newlines in a range (used to keep line numbers accurate).
 * @param {string} text
 * @param {number} from
 * @param {number} to
 * @returns {number}
 */
function countLines(text, from, to) {
  let n = 0;
  for (let i = from; i < to; i++) if (text.charCodeAt(i) === CH.LF) n++;
  return n;
}

/**
 * Scan a Java/Kotlin/AIDL source file.
 * @param {string} text
 * @param {'java'|'kotlin'|'aidl'} lang
 * @returns {SourceInfo}
 */
export function scanSource(text, lang) {
  /** @type {ImportRef[]} */
  const imports = [];
  /** @type {TypeDecl[]} */
  const types = [];
  const errors = [];
  let pkg = '';
  let depth = 0;
  let line = 1;
  let i = 0;
  const n = text.length;
  let prevSignificant = 0;

  const kotlin = lang === 'kotlin';

  while (i < n) {
    const c = text.charCodeAt(i);

    if (c === CH.LF) {
      line++;
      i++;
      continue;
    }
    if (c === 32 || c === 9 || c === 13) {
      i++;
      continue;
    }

    if (c === CH.SLASH) {
      const d = text.charCodeAt(i + 1);
      if (d === CH.SLASH) {
        i += 2;
        while (i < n && text.charCodeAt(i) !== CH.LF) i++;
        continue;
      }
      if (d === CH.STAR) {
        const startLine = line;
        const end = text.indexOf('*/', i + 2);
        const stop = end === -1 ? n : end + 2;
        line += countLines(text, i, stop);
        if (end === -1) errors.push({ line: startLine, msg: 'unterminated block comment' });
        i = stop;
        continue;
      }
    }

    if (c === CH.DQUOTE) {
      const raw = text.charCodeAt(i + 1) === CH.DQUOTE && text.charCodeAt(i + 2) === CH.DQUOTE;
      const start = i;
      i = skipLiteral(text, i, CH.DQUOTE, raw);
      line += countLines(text, start, i);
      prevSignificant = CH.DQUOTE;
      continue;
    }

    if (c === CH.SQUOTE) {
      const start = i;
      i = skipLiteral(text, i, CH.SQUOTE, false);
      line += countLines(text, start, i);
      prevSignificant = CH.SQUOTE;
      continue;
    }

    if (c === CH.LBRACE) {
      depth++;
      prevSignificant = c;
      i++;
      continue;
    }
    if (c === CH.RBRACE) {
      if (depth > 0) depth--;
      prevSignificant = c;
      i++;
      continue;
    }

    if (depth === 0 && isWordStart(c)) {
      const start = i;
      i++;
      while (i < n && isWordPart(text.charCodeAt(i))) i++;
      const word = text.slice(start, i);

      if ((word === 'package' || word === 'import') && prevSignificant !== CH.DOT) {
        const after = skipTrivia(text, i);
        line += countLines(text, i, after);
        i = after;

        if (word === 'package') {
          const [name, end] = readQualified(text, i);
          if (name) pkg = name.replace(/\.$/, '');
          i = end;
          prevSignificant = CH.SEMI;
          continue;
        }

        // import [static] a.b.C [.*]
        let isStatic = false;
        if (!kotlin) {
          const afterStatic = skipTrivia(text, i);
          if (text.startsWith('static', afterStatic)) {
            const ch = text.charCodeAt(afterStatic + 6);
            if (!isWordPart(ch)) {
              isStatic = true;
              i = skipTrivia(text, afterStatic + 6);
              line += countLines(text, after, i);
            }
          }
        }
        const [rawName, end] = readQualified(text, i);
        let name = rawName;
        let star = false;
        if (name.endsWith('.*')) {
          star = true;
          name = name.slice(0, -2);
        } else if (name.endsWith('*') && name.includes('.')) {
          star = true;
          name = name.replace(/\.$/, '');
        }
        if (name) imports.push({ name, star, static: isStatic, line });
        else errors.push({ line, msg: 'empty import' });
        i = end;
        prevSignificant = CH.SEMI;
        continue;
      }

      // Type declarations at top level.
      if (prevSignificant !== CH.DOT) {
        let kind = '';
        if (word === 'class') kind = 'class';
        else if (word === 'interface') kind = 'interface';
        else if (word === 'enum' && !kotlin) kind = 'enum';
        else if (word === 'record' && !kotlin) kind = 'record';
        else if (kotlin && word === 'object') kind = 'object';

        if (kind) {
          const after = skipTrivia(text, i);
          line += countLines(text, i, after);
          i = after;
          let j = i;
          while (j < n && isWordPart(text.charCodeAt(j))) j++;
          let name = text.slice(i, j);
          // Kotlin: "enum class Foo" and "annotation class Foo".
          if (portalIsClassKeyword(kind, word, text, i, n)) {
            const afterClass = skipTrivia(text, j);
            line += countLines(text, j, afterClass);
            let k = afterClass;
            while (k < n && isWordPart(text.charCodeAt(k))) k++;
            name = text.slice(afterClass, k);
            j = k;
          }
          if (name) types.push({ name, kind, line });
          i = j;
          prevSignificant = c;
          continue;
        }
      }

      prevSignificant = 65;
      continue;
    }

    prevSignificant = c;
    i++;
  }

  let lines = 1;
  for (let k = 0; k < n; k++) if (text.charCodeAt(k) === CH.LF) lines++;

  return { lang, pkg, imports, types, lines, errors };
}

/**
 * Kotlin's `enum class Foo` / `annotation class Foo`: after the word enum or
 * annotation the next word is `class`, then the declared name.
 * @param {string} kind
 * @param {string} word
 * @param {string} text
 * @param {number} i
 * @param {number} n
 * @returns {boolean}
 */
function portalIsClassKeyword(kind, word, text, i, n) {
  if (kind !== 'class') return false;
  if (word !== 'enum' && word !== 'annotation') return false;
  // Only Kotlin reaches here with these words; check the upcoming word.
  while (i < n && isSpace(text.charCodeAt(i))) i++;
  return text.startsWith('class', i);
}

/**
 * Parse a .proto file: package, imports and declared message/enum/service.
 * @param {string} text
 * @returns {SourceInfo}
 */
export function scanProto(text) {
  /** @type {ImportRef[]} */
  const imports = [];
  /** @type {TypeDecl[]} */
  const types = [];
  const errors = [];
  let pkg = '';
  let line = 1;
  const re = /(?:^|\n)\s*(package|import|message|enum|service|extend)\s+([^\s;{]+|"[^"]*")/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    line = 1 + countLines(text, 0, m.index);
    const kw = m[1];
    let val = m[2];
    if (kw === 'package') {
      pkg = val;
      continue;
    }
    if (kw === 'import') {
      const star = false;
      const name = val.replace(/^"|"$/g, '');
      if (name) imports.push({ name, star, static: false, line });
      continue;
    }
    const kind = kw === 'message' ? 'message' : kw === 'enum' ? 'enum' : kw === 'service' ? 'service' : 'extend';
    val = val.replace(/^"|"$/g, '');
    if (val) types.push({ name: val, kind, line });
  }
  let lines = 1;
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) lines++;
  return { lang: 'proto', pkg, imports, types, lines, errors };
}
