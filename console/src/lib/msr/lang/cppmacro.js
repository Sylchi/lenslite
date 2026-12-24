/**
 * Small C/C++ preprocessor macro expander.
 *
 * This is deliberately textual rather than a full token pipeline: it understands
 * the forms that show up in real headers (object-like macros, function-like
 * macros, `#` stringification, `##` token pasting, variadics and the common
 * `__LINE__`/`__FILE__` builtins) while leaving anything it cannot handle
 * untouched. The parser is permissive, so leaving an unknown name in place is
 * always better than corrupting the line.
 */

const ID_START = /[A-Za-z_]/;
const ID_PART = /[A-Za-z0-9_]/;

/** @param {string} s @param {number} i */
function isIdStart(s, i) {
  return i < s.length && ID_START.test(s[i]);
}

/** @param {string} s @param {number} i */
function isIdPart(s, i) {
  return i < s.length && ID_PART.test(s[i]);
}

/** @param {string} s @param {number} i @returns {number} */
function readIdentifierEnd(s, i) {
  while (isIdPart(s, i)) i++;
  return i;
}

/**
 * Copy a string or character literal starting at `i`, returning the index just
 * past it. Handles backslash escapes.
 * @param {string} s @param {number} i @returns {number}
 */
function skipLiteral(s, i) {
  const quote = s[i];
  i++;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
    if (s[i] === quote) return i + 1;
    i++;
  }
  return i;
}

/** @param {string} text @param {number} i @returns {number} */
function skipSpaces(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/**
 * True when `text` contains a function-like macro invocation whose argument
 * list is not closed on this line (real headers spread calls such as
 * `BUILTIN_LIST(A, B, ...)` over several lines). The preprocessor uses this to
 * join continuation lines before expanding.
 *
 * @param {string} text @param {Map<string, any>} defs @returns {boolean}
 */
export function hasOpenMacroCall(text, defs) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") { i = skipLiteral(text, i); continue; }
    if (ch === '/' && text[i + 1] === '/') return false;
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    if (!isIdStart(text, i)) { i++; continue; }
    const end = readIdentifierEnd(text, i);
    const id = text.slice(i, end);
    i = end;
    const def = defs.get(id);
    if (!def || !Array.isArray(def.params)) continue;
    const open = skipSpaces(text, i);
    if (text[open] !== '(') continue;
    const call = parseArguments(text, open);
    if (!call) return true;
    i = call.end;
  }
  return false;
}

/**
 * Parse a macro invocation argument list. `open` points at `(`.
 * @param {string} text @param {number} open
 * @returns {{args: string[], end: number}|null}
 */
function parseArguments(text, open) {
  let i = open + 1;
  let depth = 1;
  let current = '';
  /** @type {string[]} */
  const args = [];
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipLiteral(text, i);
      current += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      current += text.slice(i);
      i = text.length;
      break;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) {
        current += text.slice(i);
        i = text.length;
      } else {
        current += text.slice(i, end + 2);
        i = end + 2;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
      current += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) {
        args.push(current);
        return { args, end: i + 1 };
      }
      current += ch;
      i++;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  return null;
}

/**
 * Parse the parameter list of a function-like macro definition. `rest` starts
 * immediately after the macro name and therefore starts with `(`.
 * @param {string} rest
 * @returns {{params: string[], variadic: boolean, body: string}|null}
 */
export function parseFunctionMacro(rest) {
  if (rest[0] !== '(') return null;
  const close = rest.indexOf(')');
  if (close < 0) return null;
  const rawParams = rest.slice(1, close).trim();
  /** @type {string[]} */
  const params = [];
  let variadic = false;
  if (rawParams) {
    for (const part of rawParams.split(',')) {
      const p = part.trim();
      if (!p) continue;
      if (p === '...') {
        variadic = true;
      } else if (p.endsWith('...')) {
        // Named variadic pack: `Args...`.
        const name = p.slice(0, -3).trim();
        if (name) params.push(name);
        variadic = true;
      } else {
        params.push(p);
      }
    }
  }
  return { params, variadic, body: rest.slice(close + 1).trim() };
}

/** Collapse whitespace the way the preprocessor does before stringifying. */
function normalizeForStringify(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** @param {string} s */
function quoteString(s) {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Substitute parameters in a macro body, then perform `##` pasting.
 * @param {{params: string[], variadic: boolean, body: string}} def
 * @param {string[]} rawArgs
 * @param {string[]} expandedArgs
 * @param {boolean} expandArgs
 */
function substitute(def, rawArgs, expandedArgs, expandArgs) {
  const raw = new Map();
  const expanded = new Map();
  for (let i = 0; i < def.params.length; i++) {
    raw.set(def.params[i], rawArgs[i] === undefined ? '' : rawArgs[i]);
    expanded.set(
      def.params[i],
      expandedArgs[i] === undefined ? '' : expandedArgs[i],
    );
  }
  if (def.variadic) {
    const restRaw = rawArgs.slice(def.params.length).join(',');
    const restExpanded = expandedArgs.slice(def.params.length).join(',');
    raw.set('__VA_ARGS__', restRaw);
    expanded.set('__VA_ARGS__', restExpanded);
  }

  const body = def.body;
  let out = '';
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      const end = skipLiteral(body, i);
      out += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && body[i + 1] === '/') {
      out += body.slice(i);
      break;
    }
    if (ch === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2);
      if (end < 0) { out += body.slice(i); break; }
      out += body.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    // `##` is a paste operator, not two quote operators.
    if (ch === '#' && body[i + 1] === '#') {
      out += '##';
      i += 2;
      continue;
    }
    // `#param` stringification.
    if (ch === '#') {
      const j = skipSpaces(body, i + 1);
      if (isIdStart(body, j)) {
        const end = readIdentifierEnd(body, j);
        const name = body.slice(j, end);
        if (raw.has(name)) {
          out += quoteString(normalizeForStringify(raw.get(name)));
          i = end;
          continue;
        }
      }
      out += ch;
      i++;
      continue;
    }
    if (isIdStart(body, i)) {
      const end = readIdentifierEnd(body, i);
      const name = body.slice(i, end);
      if (raw.has(name)) {
        const after = skipSpaces(body, end);
        const paste = /##\s*$/.test(out) || body.startsWith('##', after);
        const text = paste || !expandArgs ? raw.get(name) : expanded.get(name);
        out += text.trim();
        i = end;
        continue;
      }
      out += name;
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  // Token pasting: `a ## b` (whitespace insignificant around the operator).
  return out.replace(/\s*##\s*/g, '');
}

/**
 * Expand object-like and function-like macros in one line of source text.
 *
 * @param {string} text
 * @param {Map<string, {params: string[]|null, variadic: boolean, body: string}>} defs
 * @param {{
 *   line?: number,
 *   file?: string,
 *   active?: Set<string>,
 *   counter?: {n: number},
 *   blockComment?: boolean,
 *   commentState?: {blockComment: boolean},
 *   expand?: boolean,
 * }} [opts]
 * @returns {string}
 */
export function expandMacros(text, defs, opts = {}) {
  const state = {
    line: opts.line || 1,
    file: opts.file || '',
    active: opts.active || new Set(),
    counter: opts.counter || { n: 0 },
    // A `/* ... */` comment can span lines. The caller threads the state from
    // the previous line, otherwise macro bodies containing comment delimiters
    // (`#define LOOK 0 /* ... */`) would terminate a comment early.
    blockComment: opts.blockComment != null
      ? !!opts.blockComment
      : !!(opts.commentState && opts.commentState.blockComment),
    expand: opts.expand !== false,
  };
  const out = expandText(text, defs, state);
  if (opts.commentState) opts.commentState.blockComment = state.blockComment;
  return out;
}

/**
 * @param {string} text
 * @param {Map<string, any>} defs
 * @param {{line:number, file:string, active:Set<string>, counter:{n:number},
 *          blockComment:boolean, expand:boolean}} state
 * @returns {string}
 */
function expandText(text, defs, state) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (state.blockComment) {
      const end = text.indexOf('*/', i);
      if (end < 0) {
        out += text.slice(i);
        i = text.length;
        break;
      }
      out += text.slice(i, end + 2);
      i = end + 2;
      state.blockComment = false;
      continue;
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipLiteral(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      out += text.slice(i);
      break;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) {
        out += text.slice(i);
        i = text.length;
        state.blockComment = true;
        break;
      }
      out += text.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (!isIdStart(text, i)) {
      out += ch;
      i++;
      continue;
    }
    const end = readIdentifierEnd(text, i);
    const id = text.slice(i, end);
    i = end;

    if (!state.expand) {
      out += id;
      continue;
    }

    // Compiler-provided builtins. These are expanded before user macros so a
    // header cannot accidentally shadow them.
    if (id === '__LINE__') { out += String(state.line); continue; }
    if (id === '__COUNTER__') { out += String(state.counter.n++); continue; }
    if (id === '__FILE__') { out += quoteString(state.file); continue; }
    if (id === '__BASE_FILE__') { out += quoteString(state.file); continue; }
    if (id === '__func__' || id === '__FUNCTION__' ||
        id === '__PRETTY_FUNCTION__') {
      out += '""';
      continue;
    }
    if (id === '__DATE__') { out += '"Jan  1 2024"'; continue; }
    if (id === '__TIME__') { out += '"00:00:00"'; continue; }

    const def = defs.get(id);
    if (!def || state.active.has(id)) {
      out += id;
      continue;
    }

    if (def.params === null) {
      // Object-like macro.
      const next = new Set(state.active);
      next.add(id);
      out += expandText(def.body.replace(/\s*##\s*/g, ''), defs, { ...state, active: next });
      continue;
    }

    // Function-like macro: only expands when an argument list follows.
    const open = skipSpaces(text, i);
    if (text[open] !== '(') {
      out += id;
      i = open;
      continue;
    }
    const call = parseArguments(text, open);
    if (!call) {
      out += id;
      continue;
    }
    let args = call.args;
    if (def.params.length === 0 && args.length === 1 && args[0].trim() === '') {
      args = [];
    }
    if (def.variadic) {
      if (args.length < def.params.length) {
        out += text.slice(i - id.length, call.end);
        i = call.end;
        continue;
      }
    } else if (args.length !== def.params.length) {
      // Not an invocation of this macro (or malformed); leave it alone.
      out += text.slice(i - id.length, call.end);
      i = call.end;
      continue;
    }
    const expandedArgs = args.map((a) => expandText(a, defs, {
      ...state,
      active: new Set([...state.active, id]),
    }));
    const next = new Set(state.active);
    next.add(id);
    const substituted = substitute(def, args, expandedArgs, true);
    out += expandText(substituted, defs, { ...state, active: next });
    i = call.end;
  }
  return out;
}
