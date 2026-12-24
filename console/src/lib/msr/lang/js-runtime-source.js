/**
 * Source of the owned JavaScript backing module.
 *
 * A regex literal or a boxed string primitive is not an escape hatch to a host
 * engine. The parser lowers it to this module, which is ordinary Metalscript
 * compiled by MSR to the same CPU instructions as every other function. The
 * source is kept here so the ESM linker can materialise it as a virtual module
 * without a filesystem lookup or a second copy of the runtime.
 */
export const OWNED_JSRUNTIME_SOURCE = String.raw`
/** JS strings are byte strings: indexing yields the ASCII byte directly. */
function __digit(c) {
  if (c < 48 || c > 57) return 0;
  return c - 48;
}

function __strCharCode(s, i) {
  if (i < 0 || i >= __stringLength(s)) return -1;
  return s[i];
}

function __strCharAt(s, i) {
  if (i < 0 || i >= __stringLength(s)) return "";
  return __stringFromCode(s[i]);
}

function __strSlice(s, a, b = -1) {
  const len = __stringLength(s);
  let start = a;
  let end = b;
  if (start < 0) start = len + start;
  if (start < 0) start = 0;
  if (start > len) start = len;
  if (end < 0) end = len;
  if (end > len) end = len;
  if (end < start) end = start;
  let out = "";
  let i = start;
  while (i < end) { out = out + __stringFromCode(s[i]); i = i + 1; }
  return out;
}

function __strSubstr(s, a, n = -1) {
  const len = __stringLength(s);
  let start = a;
  if (start < 0) start = len + start;
  if (start < 0) start = 0;
  if (start > len) start = len;
  let end = len;
  if (n >= 0 && start + n < end) end = start + n;
  return __strSlice(s, start, end);
}

function __strIndexOf(s, needle, from = 0) {
  let i = from;
  if (i < 0) i = 0;
  const n = __stringLength(needle);
  if (n === 0) return i;
  while (i + n <= __stringLength(s)) {
    if (__strSlice(s, i, i + n) === needle) return i;
    i = i + 1;
  }
  return -1;
}

function __strLastIndexOf(s, needle, from = -1) {
  const n = __stringLength(needle);
  let i = __stringLength(s) - n;
  if (from >= 0 && from < i) i = from;
  while (i >= 0) {
    if (__strSlice(s, i, i + n) === needle) return i;
    i = i - 1;
  }
  return -1;
}

function __strLowerCase(s) {
  let out = "";
  let i = 0;
  while (i < __stringLength(s)) {
    const c = s[i];
    if (c >= 65 && c <= 90) out = out + __stringFromCode(c + 32);
    else out = out + __stringFromCode(s[i]);
    i = i + 1;
  }
  return out;
}

function __strUpperCase(s) {
  let out = "";
  let i = 0;
  while (i < __stringLength(s)) {
    const c = s[i];
    if (c >= 97 && c <= 122) out = out + __stringFromCode(c - 32);
    else out = out + __stringFromCode(s[i]);
    i = i + 1;
  }
  return out;
}

function __strStartsWith(s, part, from = 0) {
  return __strSlice(s, from, from + __stringLength(part)) === part;
}

function __strEndsWith(s, part) {
  const start = __stringLength(s) - __stringLength(part);
  if (start < 0) return false;
  return __strSlice(s, start, __stringLength(s)) === part;
}

function __strTrim(s) {
  let a = 0;
  let b = __stringLength(s);
  while (a < b) {
    const c = s[a];
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    a = a + 1;
  }
  while (b > a) {
    const c = s[b - 1];
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    b = b - 1;
  }
  return __strSlice(s, a, b);
}

/** String(x) for the values the owned stdlib boxes: strings stay identities. */
function __jsToString(value) {
  return value;
}

// --------------------------------------------------------------- regex AST

const NODE_MAX = 4096;
const RANGE_MAX = 4096;
let NT: u8*;
let NCH: u8*;
let NA: u32*;
let NB: u32*;
let NC: u32*;
let ND: u32*;
let NE: u8*;
let SIB: u32*;
let RLO: u32*;
let RHI: u32*;
NT = new Uint8Array(NODE_MAX);
NCH = new Uint8Array(NODE_MAX);
NA = new Uint32Array(NODE_MAX);
NB = new Uint32Array(NODE_MAX);
NC = new Uint32Array(NODE_MAX);
ND = new Uint32Array(NODE_MAX);
NE = new Uint8Array(NODE_MAX);
SIB = new Uint32Array(NODE_MAX);
RLO = new Uint32Array(RANGE_MAX);
RHI = new Uint32Array(RANGE_MAX);

let RP: string;
let RP_LEN = 0;
let RP_I = 0;
let RP_NODES = 0;
let RP_RANGES = 0;
let RP_GROUPS = 0;
let RP_ICASE = 0;
let RP_MULTI = 0;
let RP_DOTALL = 0;

function node(type) {
  const n = RP_NODES;
  RP_NODES = RP_NODES + 1;
  NT[n] = type;
  return n;
}

function peekCode() {
  if (RP_I >= RP_LEN) return -1;
  return RP[RP_I];
}

function takeCode() {
  const c = peekCode();
  if (RP_I < RP_LEN) RP_I = RP_I + 1;
  return c;
}

function addRange(lo, hi) {
  const at = RP_RANGES;
  RP_RANGES = RP_RANGES + 1;
  RLO[at] = lo;
  RHI[at] = hi;
  return at;
}

function parseHex(count) {
  let value = 0;
  let k = 0;
  while (k < count && RP_I < RP_LEN) {
    const c = takeCode();
    let d = 0;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 65 && c <= 70) d = c - 55;
    else if (c >= 97 && c <= 102) d = c - 87;
    value = value * 16 + d;
    k = k + 1;
  }
  return value;
}

function classEscape(c) {
  if (c === 116) return 9;  // t
  if (c === 110) return 10; // n
  if (c === 114) return 13; // r
  if (c === 102) return 12; // f
  if (c === 118) return 11; // v
  if (c === 48) return 0;   // 0
  if (c === 120) return parseHex(2); // x
  if (c === 117) return parseHex(4); // u
  return c;
}

function addClassEscape(c, negated) {
  const start = RP_RANGES;
  if (c === 100) addRange(48, 57); // d
  else if (c === 119) { // w
    addRange(48, 57); addRange(65, 90); addRange(95, 95); addRange(97, 122);
  } else if (c === 115) { // s
    addRange(9, 13); addRange(32, 32);
  } else if (c === 68) { negated = 1; addRange(48, 57); } // D
  else if (c === 87) { // W
    negated = 1;
    addRange(48, 57); addRange(65, 90); addRange(95, 95); addRange(97, 122);
  } else if (c === 83) { negated = 1; addRange(9, 13); addRange(32, 32); } // S
  else return 0;
  const at = node(3);
  NA[at] = start; NB[at] = RP_RANGES - start; NE[at] = negated;
  return at;
}

function parseClass() {
  takeCode(); // [
  let neg = 0;
  if (peekCode() === 94) { neg = 1; takeCode(); } // ^
  const start = RP_RANGES;
  while (RP_I < RP_LEN && peekCode() !== 93) { // ]
    let lo = 0;
    if (peekCode() === 92) { // backslash
      takeCode();
      const e = peekCode();
      if (e === 100 || e === 119 || e === 115) { // d w s
        addClassEscape(e, 0); takeCode(); continue;
      }
      lo = classEscape(e); takeCode();
    } else {
      lo = takeCode();
    }
    if (peekCode() === 45 && RP_I + 1 < RP_LEN && RP[RP_I + 1] !== 93) { // - ]
      takeCode();
      let hi = 0;
      if (peekCode() === 92) {
        takeCode(); hi = classEscape(peekCode()); takeCode();
      } else hi = takeCode();
      addRange(lo, hi);
    } else {
      addRange(lo, lo);
    }
  }
  if (peekCode() === 93) takeCode();
  const at = node(3);
  NA[at] = start; NB[at] = RP_RANGES - start; NE[at] = neg;
  return at;
}

function parseAtom() {
  const c = peekCode();
  if (c === 40) { // (
    takeCode();
    let capture = 0;
    if (peekCode() === 63) { // ?
      takeCode();
      if (peekCode() === 58) takeCode(); // :
    } else {
      RP_GROUPS = RP_GROUPS + 1;
      capture = RP_GROUPS;
    }
    const child = parseAlt();
    if (peekCode() === 41) takeCode(); // )
    const at = node(7);
    NA[at] = child;
    NC[at] = capture;
    return at;
  }
  if (c === 91) return parseClass(); // [
  if (c === 46) { takeCode(); return node(2); } // .
  if (c === 94) { takeCode(); return node(8); } // ^
  if (c === 36) { takeCode(); return node(9); } // $
  if (c === 92) { // backslash
    takeCode();
    const e = takeCode();
    if (e === 98) return node(10); // b
    const special = addClassEscape(e, 0);
    if (special) return special;
    if (e === 100 || e === 119 || e === 115 ||
        e === 68 || e === 87 || e === 83) return node(0);
    const at = node(1);
    NCH[at] = classEscape(e);
    return at;
  }
  takeCode();
  const at = node(1);
  NCH[at] = c;
  return at;
}

function startsAtom() {
  const c = peekCode();
  return RP_I < RP_LEN && c !== 124 && c !== 41; // | )
}

function parseRepeat() {
  let atom = parseAtom();
  let min = 1;
  let max = 1;
  let quant = 1;
  if (peekCode() === 42) { min = 0; max = 1024; takeCode(); } // *
  else if (peekCode() === 43) { min = 1; max = 1024; takeCode(); } // +
  else if (peekCode() === 63) { min = 0; max = 1; takeCode(); } // ?
  else if (peekCode() === 123) { // {
    takeCode();
    min = 0;
    while (RP_I < RP_LEN && peekCode() !== 44 && peekCode() !== 125) { // , }
      min = min * 10 + __digit(takeCode());
    }
    max = min;
    if (peekCode() === 44) { // ,
      takeCode(); max = 1024;
      if (peekCode() !== 125) {
        max = 0;
        while (RP_I < RP_LEN && peekCode() !== 125) max = max * 10 + __digit(takeCode());
      }
    }
    if (peekCode() === 125) takeCode();
  }
  if (quant) {
    if (peekCode() === 63) { quant = 0; takeCode(); }
    const at = node(6);
    NA[at] = atom; NC[at] = min; ND[at] = max; NE[at] = quant;
    atom = at;
  }
  return atom;
}

function parseSeq() {
  let head = 0;
  let tail = 0;
  while (startsAtom()) {
    const child = parseRepeat();
    if (head === 0) head = child;
    else SIB[tail] = child;
    tail = child;
  }
  if (head === 0) return node(0);
  const seq = node(4);
  NA[seq] = head;
  return seq;
}

function parseAlt() {
  const left = parseSeq();
  if (peekCode() !== 124) return left; // |
  takeCode();
  const right = parseAlt();
  const at = node(5);
  NA[at] = left; NB[at] = right;
  return at;
}

// -------------------------------------------------------------- regex VM

let M_TEXT: string;
const CAP_MAX = 32;
let CS: u32*;
let CE: u32*;
let CSTACK: u32*;
CS = new Uint32Array(CAP_MAX);
CE = new Uint32Array(CAP_MAX);
CSTACK = new Uint32Array(CAP_MAX * 2 * 64);
let CSP = 0;
let M_LEN = 0;
let M_START = 0;

function pushCaps() {
  let i = 0;
  while (i < CAP_MAX) {
    CSTACK[CSP] = CS[i]; CSTACK[CSP + 1] = CE[i];
    CSP = CSP + 2; i = i + 1;
  }
}

function popCaps() {
  CSP = CSP - CAP_MAX * 2;
  let i = 0;
  while (i < CAP_MAX) {
    CS[i] = CSTACK[CSP]; CE[i] = CSTACK[CSP + 1];
    CSP = CSP + 2; i = i + 1;
  }
}

function clearCaps() {
  let i = 0;
  while (i < CAP_MAX) { CS[i] = -1; CE[i] = -1; i = i + 1; }
}

function codeAt(text, i) {
  if (i < 0 || i >= __stringLength(text)) return -1;
  return text[i];
}

function lowerCode(c) {
  if (RP_ICASE && c >= 65 && c <= 90) return c + 32;
  return c;
}

function isWordByte(c) {
  return c === 95 || (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function inClass(n, c) {
  const cc = lowerCode(c);
  let i = NA[n];
  const end = i + NB[n];
  while (i < end) {
    let lo = RLO[i]; let hi = RHI[i];
    if (RP_ICASE) {
      if (lo >= 65 && lo <= 90) lo = lo + 32;
      if (hi >= 65 && hi <= 90) hi = hi + 32;
    }
    if (cc >= lo && cc <= hi) return NE[n] === 0 ? 1 : 0;
    i = i + 1;
  }
  return NE[n] === 0 ? 0 : 1;
}

function matchNode(n, pos) {
  const t = NT[n];
  if (t === 0) return pos;
  if (t === 1) {
    const c = codeAt(M_TEXT, pos);
    if (c < 0) return -1;
    if (lowerCode(c) === lowerCode(NCH[n])) return pos + 1;
    return -1;
  }
  if (t === 2) {
    const c = codeAt(M_TEXT, pos);
    if (c < 0) return -1;
    if (!RP_DOTALL && c === 10) return -1;
    return pos + 1;
  }
  if (t === 3) {
    const c = codeAt(M_TEXT, pos);
    if (c < 0) return -1;
    return inClass(n, c) ? pos + 1 : -1;
  }
  if (t === 8) {
    if (pos === 0) return pos;
    if (RP_MULTI && codeAt(M_TEXT, pos - 1) === 10) return pos;
    return -1;
  }
  if (t === 9) {
    if (pos === M_LEN) return pos;
    if (RP_MULTI && codeAt(M_TEXT, pos) === 10) return pos;
    return -1;
  }
  if (t === 10) {
    const before = pos > 0 ? codeAt(M_TEXT, pos - 1) : -1;
    const after = pos < M_LEN ? codeAt(M_TEXT, pos) : -1;
    if (isWordByte(before) !== isWordByte(after)) return pos;
    return -1;
  }
  if (t === 4) {
    let p = pos;
    let child = NA[n];
    while (child !== 0) {
      p = matchNode(child, p);
      if (p < 0) return -1;
      child = SIB[child];
    }
    return p;
  }
  if (t === 5) {
    pushCaps();
    let r = matchNode(NA[n], pos);
    if (r >= 0) { CSP = CSP - CAP_MAX * 2; return r; }
    popCaps();
    r = matchNode(NB[n], pos);
    if (r >= 0) return r;
    popCaps();
    return -1;
  }
  if (t === 7) {
    const g = NC[n];
    if (g === 0) return matchNode(NA[n], pos);
    const oldS = CS[g]; const oldE = CE[g];
    CS[g] = pos;
    const r = matchNode(NA[n], pos);
    if (r >= 0) { CE[g] = r; return r; }
    CS[g] = oldS; CE[g] = oldE;
    return -1;
  }
  if (t === 6) return matchRepeat(n, pos, 0);
  return -1;
}

function matchRepeat(n, pos, count) {
  const greedy = NE[n] === 1;
  const canMore = ND[n] < 0 || count < ND[n];
  if (greedy && canMore) {
    pushCaps();
    const p = matchNode(NA[n], pos);
    // A zero-width atom still satisfies a finite minimum repetition count.
    // Only recurse for it while the minimum is unmet; unbounded optional
    // repetition would otherwise spin on an empty match.
    if (p >= pos && (p > pos || count < NC[n])) {
      const r = matchRepeat(n, p, count + 1);
      if (r >= 0) { CSP = CSP - CAP_MAX * 2; return r; }
    }
    popCaps();
  }
  if (count >= NC[n]) return pos;
  if (!greedy && canMore) {
    pushCaps();
    const p = matchNode(NA[n], pos);
    if (p >= pos && (p > pos || count < NC[n])) {
      const r = matchRepeat(n, p, count + 1);
      if (r >= 0) { CSP = CSP - CAP_MAX * 2; return r; }
    }
    popCaps();
  }
  return -1;
}

function compile(pattern, flags) {
  // SIB is set only for nodes that have a following sibling. Clear the old
  // links so one literal's AST cannot leak into the next literal's walk.
  let sib = 0;
  while (sib < RP_NODES) { SIB[sib] = 0; sib = sib + 1; }
  RP = pattern;
  RP_LEN = __stringLength(pattern);
  RP_I = 0;
  RP_NODES = 0;
  RP_RANGES = 0;
  RP_GROUPS = 0;
  RP_ICASE = 0;
  RP_MULTI = 0;
  RP_DOTALL = 0;
  let i = 0;
  while (i < __stringLength(flags)) {
    const c = flags[i];
    if (c === 105) RP_ICASE = 1; // i
    else if (c === 109) RP_MULTI = 1; // m
    else if (c === 115) RP_DOTALL = 1; // s
    i = i + 1;
  }
  return parseAlt();
}

/** Find one match. Fills CS/CE with capture offsets and returns its end. */
function regexFind(pattern, flags, text, from) {
  const root = compile(pattern, flags);
  M_TEXT = text;
  M_LEN = __stringLength(text);
  let start = from;
  if (start < 0) start = 0;
  while (start <= M_LEN) {
    clearCaps();
    M_START = start;
    const end = matchNode(root, start);
    if (end >= 0) return end;
    start = start + 1;
  }
  return -1;
}

function flagHas(flags, flag) {
  let i = 0;
  while (i < __stringLength(flags)) { if (flags[i] === flag) return 1; i = i + 1; }
  return 0;
}

function __regexTest(pattern, flags, text) {
  return regexFind(pattern, flags, text, 0) >= 0 ? 1 : 0;
}

function __regexSearch(pattern, flags, text) {
  const end = regexFind(pattern, flags, text, 0);
  if (end < 0) return -1;
  return M_START;
}

function __regexExec(pattern, flags, text) {
  const end = regexFind(pattern, flags, text, 0);
  if (end < 0) return "";
  return __strSlice(text, M_START, end);
}

function __regexMatch(pattern, flags, text) {
  return __regexExec(pattern, flags, text);
}

function appendReplacement(out, repl, text) {
  let i = 0;
  while (i < __stringLength(repl)) {
    if (repl[i] === 36 && i + 1 < __stringLength(repl)) { // $
      const n = repl[i + 1];
      if (n === 38) { // &
        out = out + __strSlice(text, M_START, M_END);
        i = i + 2; continue;
      }
      if (n >= 48 && n <= 57) {
        const g = n - 48;
        if (CS[g] >= 0 && CE[g] >= 0) out = out + __strSlice(text, CS[g], CE[g]);
        i = i + 2; continue;
      }
    }
    out = out + __stringFromCode(repl[i]);
    i = i + 1;
  }
  return out;
}

let M_END = 0;

function __regexReplace(text, pattern, flags, repl) {
  const global = flagHas(flags, 103); // g
  let out = "";
  let cursor = 0;
  let guard = 0;
  while (guard < 4096) {
    guard = guard + 1;
    const end = regexFind(pattern, flags, text, cursor);
    if (end < 0) break;
    M_END = end;
    out = out + __strSlice(text, cursor, M_START);
    out = appendReplacement(out, repl, text);
    cursor = end;
    if (end === M_START) {
      if (M_START < __stringLength(text)) out = out + __stringFromCode(text[M_START]);
      cursor = M_START + 1;
    }
    if (!global) break;
  }
  out = out + __strSlice(text, cursor, __stringLength(text));
  return out;
}

function __regexSplit(text, pattern, flags, limit = 0) {
  const parts = new StringArray(64);
  let count = 0;
  let cursor = 0;
  while (count < 63) {
    const end = regexFind(pattern, flags, text, cursor);
    if (end < 0) break;
    parts[count] = __strSlice(text, cursor, M_START);
    count = count + 1;
    cursor = end;
    if (end === M_START) cursor = M_START + 1;
    if (limit > 0 && count >= limit - 1) break;
  }
  parts[count] = __strSlice(text, cursor, __stringLength(text));
  count = count + 1;
  const out = new StringArray(count);
  let i = 0;
  while (i < count) { out[i] = parts[i]; i = i + 1; }
  return out;
}

export {
  NODE_MAX, RANGE_MAX, NT, NCH, NA, NB, NC, ND, NE, SIB, RLO, RHI,
  RP, RP_LEN, RP_I, RP_NODES, RP_RANGES, RP_GROUPS, RP_ICASE, RP_MULTI,
  RP_DOTALL, M_TEXT, CAP_MAX, CS, CE, CSTACK, CSP, M_LEN, M_START, M_END,
  __strCharCode, __strCharAt, __strSlice, __strSubstr, __strIndexOf,
  __strLastIndexOf, __strLowerCase, __strUpperCase, __strStartsWith,
  __strEndsWith, __strTrim, __jsToString,
  __regexTest, __regexExec, __regexMatch, __regexSearch,
  __regexReplace, __regexSplit,
};
`;
