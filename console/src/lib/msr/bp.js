/**
 * Blueprint (Android.bp) front end.
 *
 * A real recursive-descent parser for the subset of the Blueprint language
 * that Soong accepts, with no external grammar dependency:
 *
 *   var = expr            var += expr
 *   type { prop: expr, ... }
 *   expr := primary ('+' primary)*
 *   primary := string | int | bool | ident | list | map | call
 *
 * Unresolved identifiers are kept as Ref nodes; `select(...)` and arbitrary
 * function calls are kept as Call/Select nodes so a later stage can decide
 * how to evaluate configuration. Nothing is silently discarded.
 */

/** @typedef {{ $k: 'ref', name: string }} Ref */
/** @typedef {{ $k: 'call', name: string, args: any[] }} Call */
/** @typedef {{ $k: 'select', cond: any, cases: Record<string, any> }} Select */

/**
 * @typedef {Object} BpToken
 * @property {'id'|'str'|'num'|'punct'|'eof'} t
 * @property {string} v
 * @property {number} line
 * @property {number} col
 */

/**
 * @typedef {Object} BpModule
 * @property {string} type
 * @property {string} name
 * @property {Record<string, any>} props
 * @property {string} file
 * @property {number} line
 * @property {boolean} anonymous
 */

/**
 * @typedef {Object} BpParseResult
 * @property {BpModule[]} modules
 * @property {Record<string, any>} vars
 * @property {{line: number, msg: string}[]} errors
 */

const PUNCT = new Set(['{', '}', '[', ']', '(', ')', ',', ':', '=', '+', ';']);

/**
 * Tokenize Blueprint source.
 * @param {string} src
 * @returns {{ tokens: BpToken[], errors: {line:number,msg:string}[] }}
 */
export function tokenize(src) {
  /** @type {BpToken[]} */
  const tokens = [];
  const errors = [];
  let i = 0;
  let line = 1;
  const n = src.length;

  const push = (t, v, ln, col) => tokens.push({ t, v, line: ln, col });

  while (i < n) {
    const c = src[i];

    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }

    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }

    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    if (c === '"') {
      const startLine = line;
      const startCol = i;
      i++;
      let s = '';
      let closed = false;
      while (i < n) {
        const d = src[i];
        if (d === '"') {
          i++;
          closed = true;
          break;
        }
        if (d === '\n') {
          line++;
          errors.push({ line: startLine, msg: 'unterminated string literal' });
          break;
        }
        if (d === '\\') {
          const e = src[i + 1];
          i += 2;
          switch (e) {
            case 'n': s += '\n'; break;
            case 't': s += '\t'; break;
            case 'r': s += '\r'; break;
            case '"': s += '"'; break;
            case '\\': s += '\\'; break;
            case 'x': {
              const hex = src.slice(i, i + 2);
              s += String.fromCharCode(parseInt(hex, 16) || 0);
              i += 2;
              break;
            }
            case 'u': {
              const hex = src.slice(i, i + 4);
              s += String.fromCharCode(parseInt(hex, 16) || 0);
              i += 4;
              break;
            }
            case '\n': line++; break;
            default: s += e ?? '';
          }
          continue;
        }
        s += d;
        i++;
      }
      if (!closed && i >= n) errors.push({ line: startLine, msg: 'unterminated string literal' });
      push('str', s, startLine, startCol);
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_]/.test(src[i])) i++;
      push('id', src.slice(start, i), line, start);
      continue;
    }

    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const start = i;
      if (c === '-') i++;
      if (src[i] === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2;
        while (i < n && /[0-9a-fA-F]/.test(src[i])) i++;
      } else {
        while (i < n && /[0-9]/.test(src[i])) i++;
      }
      push('num', src.slice(start, i), line, start);
      continue;
    }

    if (c === '+' && src[i + 1] === '=') {
      push('punct', '+=', line, i);
      i += 2;
      continue;
    }

    if (PUNCT.has(c)) {
      push('punct', c, line, i);
      i++;
      continue;
    }

    errors.push({ line, msg: `unexpected character ${JSON.stringify(c)}` });
    i++;
  }

  push('eof', '', line, i);
  return { tokens, errors };
}

/**
 * Deep-copy/resolve Ref nodes against a variable environment.
 * @param {any} v
 * @param {Map<string, any>} vars
 * @param {number} [depth]
 * @returns {any}
 */
export function resolveValue(v, vars, depth = 0) {
  if (depth > 32 || v == null) return v;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map((x) => resolveValue(x, vars, depth + 1));
  if (isRef(v)) {
    if (!vars.has(v.name)) return v;
    return resolveValue(vars.get(v.name), vars, depth + 1);
  }
  if (isCall(v) || isSelect(v)) {
    const out = Object.create(Object.getPrototypeOf(v));
    for (const k of Object.keys(v)) out[k] = resolveValue(v[k], vars, depth + 1);
    return out;
  }
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = resolveValue(v[k], vars, depth + 1);
    return out;
  }
  return v;
}

/** @param {any} v @returns {v is Ref} */
export function isRef(v) {
  return !!v && typeof v === 'object' && v.$k === 'ref';
}

/** @param {any} v @returns {boolean} */
export function isCall(v) {
  return !!v && typeof v === 'object' && v.$k === 'call';
}

/** @param {any} v @returns {boolean} */
export function isSelect(v) {
  return !!v && typeof v === 'object' && v.$k === 'select';
}

/** @param {any} v */
export function Call(name, args) {
  return { $k: 'call', name, args };
}

/** @param {any} cond @param {Record<string, any>} cases */
export function Select(cond, cases) {
  return { $k: 'select', cond, cases };
}

/**
 * Flatten a parsed value into (property path, string) pairs.
 * @param {any} v
 * @param {string} path
 * @param {[string, string][]} out
 * @param {number} [depth]
 */
export function flattenStrings(v, path, out, depth = 0) {
  if (depth > 24 || v == null) return;
  if (typeof v === 'string') {
    out.push([path, v]);
    return;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return;
  if (Array.isArray(v)) {
    for (const x of v) flattenStrings(x, path, out, depth + 1);
    return;
  }
  if (isRef(v)) return;
  if (isCall(v)) {
    // Arguments to a call are conditions/expressions, not property values.
    return;
  }
  if (isSelect(v)) {
    // Only the case values are values; conditions and case keys are config.
    for (const k of Object.keys(v.cases)) flattenStrings(v.cases[k], path, out, depth + 1);
    return;
  }
  if (typeof v === 'object') {
    for (const k of Object.keys(v)) {
      // Map keys are select conditions, not values.
      flattenStrings(v[k], `${path}.${k}`, out, depth + 1);
    }
  }
}

/**
 * Parse one Android.bp file.
 * @param {string} src
 * @param {string} file  repo-relative path
 * @returns {BpParseResult}
 */
export function parseBlueprint(src, file) {
  const { tokens, errors } = tokenize(src);
  /** @type {BpModule[]} */
  const modules = [];
  /** @type {Map<string, any>} */
  const vars = new Map();
  let p = 0;

  const peek = (o = 0) => tokens[Math.min(p + o, tokens.length - 1)];
  const next = () => tokens[p++];
  const expect = (t, v) => {
    const tok = peek();
    if (tok.t !== t || (v !== undefined && tok.v !== v)) {
      errors.push({
        line: tok.line,
        msg: `expected ${v ?? t} but found ${JSON.stringify(tok.v)}`,
      });
      return null;
    }
    return next();
  };

  /** @returns {any} */
  const parseExpr = () => {
    // Resolve identifiers at use time so `a + b` concatenates values, not refs.
    let left = resolveValue(parsePrimary(), vars);
    while (peek().t === 'punct' && peek().v === '+') {
      next();
      const right = resolveValue(parsePrimary(), vars);
      left = plus(left, right);
    }
    return left;
  };

  /** @returns {any} */
  const parsePrimary = () => {
    const tok = peek();
    if (tok.t === 'str') {
      next();
      return tok.v;
    }
    if (tok.t === 'num') {
      next();
      const neg = tok.v.startsWith('-');
      const body = neg ? tok.v.slice(1) : tok.v;
      const val = body.startsWith('0x') || body.startsWith('0X')
        ? parseInt(body, 16)
        : parseInt(body, 10);
      return neg ? -val : val;
    }
    if (tok.t === 'punct' && tok.v === '[') {
      next();
      /** @type {any[]} */
      const arr = [];
      while (!(peek().t === 'punct' && peek().v === ']') && peek().t !== 'eof') {
        arr.push(parseExpr());
        if (peek().t === 'punct' && peek().v === ',') next();
      }
      expect('punct', ']');
      return arr;
    }
    if (tok.t === 'punct' && tok.v === '{') {
      next();
      /** @type {Record<string, any>} */
      const map = {};
      while (!(peek().t === 'punct' && peek().v === '}') && peek().t !== 'eof') {
        const keyTok = peek();
        let key;
        if (keyTok.t === 'id' || keyTok.t === 'str') {
          key = keyTok.v;
          next();
        } else {
          errors.push({ line: keyTok.line, msg: `bad map key ${JSON.stringify(keyTok.v)}` });
          next();
          continue;
        }
        if (!expect('punct', ':')) break;
        map[key] = parseExpr();
        if (peek().t === 'punct' && peek().v === ',') next();
      }
      expect('punct', '}');
      return map;
    }
    if (tok.t === 'id') {
      next();
      if (peek().t === 'punct' && peek().v === '(') {
        next();
        /** @type {any[]} */
        const args = [];
        while (!(peek().t === 'punct' && peek().v === ')') && peek().t !== 'eof') {
          args.push(parseExpr());
          if (peek().t === 'punct' && peek().v === ',') next();
        }
        expect('punct', ')');
        if (tok.v === 'select') {
          const cond = args[0];
          const cases = isMapLike(args[1]) ? args[1] : {};
          return Select(cond, cases);
        }
        if (tok.v === 'true') return true;
        if (tok.v === 'false') return false;
        return Call(tok.v, args);
      }
      if (tok.v === 'true') return true;
      if (tok.v === 'false') return false;
      return { $k: 'ref', name: tok.v };
    }
    errors.push({ line: tok.line, msg: `unexpected token ${JSON.stringify(tok.v)}` });
    next();
    return null;
  };

  // Top level.
  while (peek().t !== 'eof') {
    const tok = peek();

    if (tok.t === 'punct' && (tok.v === '}' || tok.v === ',' || tok.v === ';')) {
      next();
      continue;
    }

    if (tok.t !== 'id') {
      errors.push({ line: tok.line, msg: `unexpected token at top level: ${JSON.stringify(tok.v)}` });
      next();
      continue;
    }

    const name = next().v;

    if (peek().t === 'punct' && peek().v === '=') {
      next();
      const val = resolveValue(parseExpr(), vars);
      vars.set(name, val);
      if (peek().t === 'punct' && peek().v === ';') next();
      continue;
    }

    if (peek().t === 'punct' && peek().v === '+=') {
      next();
      const val = resolveValue(parseExpr(), vars);
      const prev = vars.get(name);
      vars.set(name, plus(prev ?? [], val));
      if (peek().t === 'punct' && peek().v === ';') next();
      continue;
    }

    if (peek().t === 'punct' && peek().v === '{') {
      const line = tok.line;
      next();
      /** @type {Record<string, any>} */
      const props = {};
      while (!(peek().t === 'punct' && peek().v === '}') && peek().t !== 'eof') {
        const keyTok = peek();
        if (keyTok.t === 'punct' && keyTok.v === ',') {
          next();
          continue;
        }
        if (keyTok.t !== 'id' && keyTok.t !== 'str') {
          errors.push({ line: keyTok.line, msg: `bad property name ${JSON.stringify(keyTok.v)}` });
          next();
          continue;
        }
        next();
        if (!expect('punct', ':')) {
          // Recover: skip to next comma or closing brace.
          while (peek().t !== 'eof' && !(peek().t === 'punct' && (peek().v === ',' || peek().v === '}'))) next();
          continue;
        }
        props[keyTok.v] = resolveValue(parseExpr(), vars);
        if (peek().t === 'punct' && peek().v === ',') next();
      }
      expect('punct', '}');

      const nameVal = props.name;
      const anonymous = typeof nameVal !== 'string';
      modules.push({
        type: name,
        name: anonymous ? `${name}@${file}:${line}` : nameVal,
        props,
        file,
        line,
        anonymous,
      });
      continue;
    }

    errors.push({ line: tok.line, msg: `unexpected token after identifier: ${JSON.stringify(peek().v)}` });
    next();
  }

  return { modules, vars: Object.fromEntries(vars), errors };
}

/** @param {any} v */
function isMapLike(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !isRef(v) && !isCall(v) && !isSelect(v);
}

/**
 * Blueprint `+` operator: string concat or list concat.
 * @param {any} a
 * @param {any} b
 * @returns {any}
 */
export function plus(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
  if (typeof a === 'string' && typeof b === 'string') return a + b;
  if (Array.isArray(a)) return a.concat([b]);
  if (Array.isArray(b)) return [a, ...b];
  if (typeof a === 'string') return a + String(b);
  if (typeof b === 'string') return String(a) + b;
  return [a, b];
}
