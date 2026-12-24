/**
 * Bash lexer. Words are kept raw (quotes and expansions included) so that the
 * expander can apply bash's exact ordering: brace expansion, tilde, parameter
 * and command substitution, word splitting, then pathname expansion.
 */

import { matchParen, matchBrace, matchBacktick, matchArith } from './scan.js';

const OPS = [
  ';;&', '<<<', '&>>', ';;', ';&', '&&', '||', '|&', '<<-', '<<', '>>',
  '>&', '<&', '<>', '>|', '&>', '|', '&', ';', '(', ')', '<', '>',
];

const REDIR_OPS = new Set(['<', '>', '>>', '<<', '<<-', '<<<', '<>', '>|', '>&', '<&', '&>', '&>>']);

/**
 * @typedef {{type:'word'|'op'|'newline'|'arith'|'eof', value:string, line:number,
 *            heredoc?:string, strip?:boolean}} Token
 */

/**
 * @param {string} src
 * @param {string} [file]
 * @returns {Token[]}
 */
export function tokenize(src, file = '<input>') {
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  let line = 1;
  let commandStart = true;
  /** @type {{tok:Token, delim:string, strip:boolean}[]} */
  let pendingHeredocs = [];
  /** @type {Token|null} */
  let heredocOp = null;
  let condDepth = 0;
  let regexNext = false;

  const push = (t) => {
    tokens.push(t);
    if (t.type === 'newline') commandStart = true;
    else if (t.type === 'op') {
      commandStart = t.value !== ')' && !REDIR_OPS.has(t.value);
    } else if (t.type === 'word') {
      if (!t.quoted) {
        if (t.value === '[[') {
          condDepth++;
        } else if (t.value === ']]') {
          condDepth = Math.max(0, condDepth - 1);
        } else if (condDepth > 0 && t.value === '=~') {
          regexNext = true;
        }
      }
      // Reserved words that introduce a new command position.
      if (!t.quoted && /^(?:if|then|else|elif|fi|while|until|do|done|for|select|case|esac|in|function|\{|\}|!|\[\[|\]\]|time)$/.test(t.value)) {
        commandStart = /^(?:then|else|elif|do|in|\{|for|select|while|until|if|time|!)$/.test(t.value);
      } else {
        commandStart = false;
      }
    } else if (t.type === 'arith') {
      commandStart = false;
    }
  };

  while (i < src.length) {
    const c = src[i];

    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\\' && src[i + 1] === '\n') { i += 2; line++; continue; }
    if (c === '\n') {
      push({ type: 'newline', value: '\n', line });
      i++;
      line++;
      if (pendingHeredocs.length) {
        for (const h of pendingHeredocs) {
          let body = '';
          for (;;) {
            if (i >= src.length) break;
            const nl = src.indexOf('\n', i);
            const rawLine = nl < 0 ? src.slice(i) : src.slice(i, nl);
            const next = nl < 0 ? src.length : nl + 1;
            let cmp = rawLine;
            if (h.strip) cmp = cmp.replace(/^\t+/, '');
            if (cmp === h.delim) {
              i = next;
              if (nl >= 0) line++;
              break;
            }
            body += rawLine + '\n';
            i = next;
            if (nl >= 0) line++;
          }
          h.tok.heredoc = body;
        }
        pendingHeredocs = [];
      }
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    // (( arithmetic command ))
    if (c === '(' && src[i + 1] === '(' && commandStart) {
      const end = matchArith(src, i);
      if (end > 0) {
        const value = src.slice(i + 2, end - 1);
        push({ type: 'arith', value, line });
        line += (value.match(/\n/g) || []).length;
        i = end + 1;
        continue;
      }
    }

    // operators (but not process substitution <( / >( )
    let op = null;
    if (!((c === '<' || c === '>') && src[i + 1] === '(')) {
      for (const candidate of OPS) {
        if (src.startsWith(candidate, i)) { op = candidate; break; }
      }
    }
    if (op) {
      const tok = { type: 'op', value: op, line };
      push(tok);
      i += op.length;
      if (op === '<<' || op === '<<-') {
        heredocOp = tok;
        tok.strip = op === '<<-';
      }
      continue;
    }

    // word
    const start = i;
    i = regexNext ? scanRegexWord(src, i) : scanWord(src, i);
    regexNext = false;
    if (i === start) i++; // never loop forever on an odd byte
    const raw = src.slice(start, i);
    const tok = { type: 'word', value: raw, line, quoted: /['"\\]/.test(raw) };
    line += (raw.match(/\n/g) || []).length;

    push(tok);
    if (heredocOp) {
      pendingHeredocs.push({ tok: heredocOp, delim: delimiterOf(raw), strip: !!heredocOp.strip });
      heredocOp.heredocQuoted = /['"\\]/.test(raw);
      heredocOp = null;
    }
  }

  if (heredocOp) throw new SyntaxError(`${file}:${line}: expected here-document delimiter`);
  if (pendingHeredocs.length) throw new SyntaxError(`${file}:${line}: unterminated here-document`);
  push({ type: 'eof', value: '', line });
  return tokens;
}

/** @param {string} raw */
export function delimiterOf(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '\\') { out += raw[i + 1] ?? ''; i += 2; continue; }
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
        out += raw[i]; i++;
      }
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const WORD_META = ' \t\r\n|&;()<>';

/**
 * Scan the right-hand side of `[[ x =~ regex ]]`. Unlike a normal word this
 * treats regex metacharacters such as `(`, `)` and `|` as literal text; it only
 * stops at unquoted whitespace.
 * @param {string} src @param {number} i
 */
export function scanRegexWord(src, i) {
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) break;
    if (c === '\\') { i += 2; continue; }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\') i += 2; else i++;
      }
      i++;
      continue;
    }
    i++;
  }
  return i;
}

/**
 * Scan one shell word starting at `i`, returning the index just past it.
 * @param {string} src @param {number} i
 */
export function scanWord(src, i) {
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (WORD_META.includes(c)) {
      if ((c === '<' || c === '>') && src[i + 1] === '(') {
        const end = matchParen(src, i + 1);
        i = end < 0 ? n : end + 1;
        continue;
      }
      // Array assignment literal: name=( one two )
      if (c === '(' && i > 0 && src[i - 1] === '=') {
        const end = matchParen(src, i);
        i = end < 0 ? n : end + 1;
        continue;
      }
      break;
    }
    if (c === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; }
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === "'") {
      i += 2;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '$' && src[i + 1] === '(') {
          const end = matchParen(src, i + 1);
          i = end < 0 ? n : end + 1;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          const end = matchBrace(src, i + 1);
          i = end < 0 ? n : end + 1;
          continue;
        }
        if (src[i] === '`') {
          const end = matchBacktick(src, i);
          i = end < 0 ? n : end + 1;
          continue;
        }
        i++;
      }
      i++;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const end = src.startsWith('$((', i) ? matchArith(src, i + 1) : matchParen(src, i + 1);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      const end = matchBrace(src, i + 1);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '`') {
      const end = matchBacktick(src, i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    i++;
  }
  return i;
}

export { REDIR_OPS };
