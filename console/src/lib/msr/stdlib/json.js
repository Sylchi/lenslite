/**
 * Pure-JS JSON codec.
 *
 * The implementation uses only string scanning, arithmetic and ordinary object
 * operations. It never calls an ambient `JSON.parse`/`JSON.stringify`, so a
 * compiled program can use the standard `JSON` namespace from owned code:
 *
 *   import './json.js';
 *   const data = JSON.parse(text);
 *   const text = JSON.stringify(data, null, 2);
 *
 * Importing the module (for its side effect) installs `globalThis.JSON` over any
 * ambient implementation. `parse` follows the ECMAScript JSON grammar, including
 * duplicate keys, escapes, the reviver walk, and strict rejection of trailing
 * data or trailing commas. `stringify` follows the ordering, omission, `toJSON`,
 * replacer, whitespace and cycle rules of the standard operation.
 */

/** @param {number} code */
function hex4(code) {
  const text = code.toString(16);
  return '0000'.slice(text.length) + text;
}

/** Quote one JavaScript string as a JSON string, including lone surrogates. */
function quoteString(value) {
  const text = String(value);
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const code = text.charCodeAt(i);
    if (c === '"') out += '\\"';
    else if (c === '\\') out += '\\\\';
    else if (c === '\b') out += '\\b';
    else if (c === '\f') out += '\\f';
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (code < 0x20) out += `\\u${hex4(code)}`;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += c + text[i + 1];
        i += 1;
      } else {
        out += `\\u${hex4(code)}`;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${hex4(code)}`;
    } else {
      out += c;
    }
  }
  return `${out}"`;
}

/**
 * Parse JSON text into a value.
 * @param {string} text
 * @param {(this: any, key: string, value: any) => any} [reviver]
 */
export function parse(text, reviver) {
  const source = String(text);
  let i = 0;

  /** @param {string} message */
  const fail = (message) => {
    throw new SyntaxError(`${message} at ${i}`);
  };

  const whitespace = () => {
    while (i < source.length) {
      const c = source[i];
      if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') break;
      i += 1;
    }
  };

  /** @param {string|undefined} c */
  const digit = (c) => !!c && c >= '0' && c <= '9';

  function hexEscape() {
    let value = 0;
    for (let k = 0; k < 4; k += 1) {
      const c = source[i];
      if (c === undefined) fail('unterminated unicode escape');
      const n = parseInt(c, 16);
      if (!(n >= 0) || n > 15) fail('bad unicode escape');
      value = value * 16 + n;
      i += 1;
    }
    return value;
  }

  function stringValue() {
    i += 1; // opening quote
    let out = '';
    for (;;) {
      if (i >= source.length) fail('unterminated string');
      const c = source[i];
      i += 1;
      if (c === '"') return out;
      if (c.charCodeAt(0) < 0x20) fail('control character in string');
      if (c !== '\\') {
        out += c;
        continue;
      }
      if (i >= source.length) fail('unterminated escape');
      const escape = source[i];
      i += 1;
      if (escape === '"' || escape === '\\' || escape === '/') out += escape;
      else if (escape === 'b') out += '\b';
      else if (escape === 'f') out += '\f';
      else if (escape === 'n') out += '\n';
      else if (escape === 'r') out += '\r';
      else if (escape === 't') out += '\t';
      else if (escape === 'u') out += String.fromCharCode(hexEscape());
      else fail('bad string escape');
    }
  }

  function numberValue() {
    const start = i;
    if (source[i] === '-') i += 1;
    if (source[i] === '0') {
      i += 1;
    } else if (source[i] >= '1' && source[i] <= '9') {
      do i += 1; while (digit(source[i]));
    } else {
      fail('bad number');
    }
    if (source[i] === '.') {
      i += 1;
      if (!digit(source[i])) fail('bad fraction');
      while (digit(source[i])) i += 1;
    }
    if (source[i] === 'e' || source[i] === 'E') {
      i += 1;
      if (source[i] === '+' || source[i] === '-') i += 1;
      if (!digit(source[i])) fail('bad exponent');
      while (digit(source[i])) i += 1;
    }
    return Number(source.slice(start, i));
  }

  /** @param {string} word @param {any} value */
  function literal(word, value) {
    if (source.slice(i, i + word.length) !== word) fail('bad literal');
    i += word.length;
    return value;
  }

  function arrayValue() {
    i += 1; // [
    const out = [];
    whitespace();
    if (source[i] === ']') {
      i += 1;
      return out;
    }
    for (;;) {
      out.push(parseValue());
      whitespace();
      if (source[i] === ']') {
        i += 1;
        return out;
      }
      if (source[i] !== ',') fail('expected , or ]');
      i += 1;
    }
  }

  function objectValue() {
    i += 1; // {
    const out = {};
    whitespace();
    if (source[i] === '}') {
      i += 1;
      return out;
    }
    for (;;) {
      whitespace();
      if (source[i] !== '"') fail('expected string property name');
      const key = stringValue();
      whitespace();
      if (source[i] !== ':') fail('expected :');
      i += 1;
      const value = parseValue();
      // CreateDataProperty semantics: "__proto__" stays an own data property
      // and a repeated name updates the original property in place.
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      whitespace();
      if (source[i] === '}') {
        i += 1;
        return out;
      }
      if (source[i] !== ',') fail('expected , or }');
      i += 1;
    }
  }

  function parseValue() {
    whitespace();
    const c = source[i];
    if (c === '{') return objectValue();
    if (c === '[') return arrayValue();
    if (c === '"') return stringValue();
    if (c === 't') return literal('true', true);
    if (c === 'f') return literal('false', false);
    if (c === 'n') return literal('null', null);
    if (c === '-' || digit(c)) return numberValue();
    if (c === undefined) fail('unexpected end of input');
    fail(`unexpected token ${quoteString(c)}`);
  }

  const root = parseValue();
  whitespace();
  if (i !== source.length) fail('extra data');

  if (typeof reviver !== 'function') return root;

  /** @param {any} holder @param {string} key @param {any} value */
  const revive = (holder, key, value) => {
    const next = reviver.call(holder, key, value);
    if (next !== undefined) return next;
    delete holder[key];
    return undefined;
  };

  /** @param {any} holder @param {string} key */
  const walk = (holder, key) => {
    let value = holder[key];
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        const length = value.length;
        for (let k = 0; k < length; k += 1) {
          const childKey = String(k);
          const next = walk(value, childKey);
          if (next === undefined) delete value[childKey];
          else value[childKey] = next;
        }
      } else {
        for (const childKey of Object.keys(value)) {
          const next = walk(value, childKey);
          if (next === undefined) delete value[childKey];
          else value[childKey] = next;
        }
      }
    }
    return revive(holder, key, value);
  };

  return walk({ '': root }, '', root);
}

/** @param {number} value */
function finite(value) {
  return value === value && value !== Infinity && value !== -Infinity;
}

/** Flatten an array replacer into the key list used by SerializeJSONObject. */
function replacerKeys(replacer) {
  if (!Array.isArray(replacer)) return null;
  /** @type {string[]} */
  const keys = [];
  const seen = new Set();
  /** @param {any} value */
  const add = (value) => {
    if (typeof value === 'string' || typeof value === 'number') {
      const key = String(value);
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    } else if (Array.isArray(value) || (value && typeof value === 'object')) {
      for (const child of Object.keys(value)) add(value[child]);
    }
  };
  for (const key of Object.keys(replacer)) add(replacer[key]);
  return keys;
}

/** @param {string} indent @param {number} depth */
function padding(indent, depth) {
  let out = '';
  for (let i = 0; i < depth; i += 1) out += indent;
  return out;
}

/** Normalise the space argument to at most ten whitespace characters. */
function indentFor(space) {
  if (typeof space === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  if (typeof space === 'string') return space.slice(0, 10);
  if (typeof space === 'number') {
    let count = Number(space);
    if (count !== count) count = 0;
    if (count < 0) count = 0;
    if (count > 10) count = 10;
    return '          '.slice(0, count | 0);
  }
  if (space && typeof space === 'object') return String(space).slice(0, 10);
  return '';
}

/**
 * Serialise a value to JSON text.
 * @param {any} value
 * @param {((this: any, key: string, value: any) => any)|any[]|null} [replacer]
 * @param {number|string|null} [space]
 */
export function stringify(value, replacer, space) {
  const indent = indentFor(space);
  const keys = replacerKeys(replacer);
  const replacement = typeof replacer === 'function' ? replacer : null;
  /** @type {any[]} */
  const stack = [];

  /** @param {any} holder @param {string} key @param {any} value @param {number} depth */
  const serialise = (holder, key, current, depth) => {
    let value = current;
    if (value && typeof value === 'object' &&
        typeof value.toJSON === 'function') {
      value = value.toJSON(key);
    }
    if (replacement) value = replacement.call(holder, key, value);
    if (value === undefined) return undefined;
    if (value === null) return 'null';

    const type = typeof value;
    if (type === 'boolean') return value ? 'true' : 'false';
    if (type === 'number') return finite(value) ? String(value) : 'null';
    if (type === 'string') return quoteString(value);
    if (type === 'bigint') {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
    if (type !== 'object') return undefined;

    if (stack.indexOf(value) >= 0) {
      throw new TypeError('Converting circular structure to JSON');
    }
    stack.push(value);
    let out;

    if (Array.isArray(value)) {
      /** @type {string[]} */
      const parts = [];
      for (let k = 0; k < value.length; k += 1) {
        const part = serialise(value, String(k), value[k], depth + 1);
        parts.push(part === undefined ? 'null' : part);
      }
      if (!parts.length) out = '[]';
      else if (!indent) out = `[${parts.join(',')}]`;
      else {
        const lines = [];
        for (const part of parts) lines.push(`${padding(indent, depth + 1)}${part}`);
        out = `[\n${lines.join(',\n')}\n${padding(indent, depth)}]`;
      }
    } else {
      /** @type {string[]} */
      const parts = [];
      for (const name of Object.keys(value)) {
        if (keys && keys.indexOf(name) < 0) continue;
        const part = serialise(value, name, value[name], depth + 1);
        if (part === undefined) continue;
        parts.push(`${quoteString(name)}:${indent ? ' ' : ''}${part}`);
      }
      if (!parts.length) out = '{}';
      else if (!indent) out = `{${parts.join(',')}}`;
      else {
        const lines = [];
        for (const part of parts) lines.push(`${padding(indent, depth + 1)}${part}`);
        out = `{\n${lines.join(',\n')}\n${padding(indent, depth)}}`;
      }
    }

    stack.pop();
    return out;
  };

  const root = serialise({ '': value }, '', value, 0);
  return root === undefined ? undefined : root;
}

/** The standard JSON namespace, backed entirely by this module. */
export const JSON = Object.freeze({ parse, stringify });

/** @param {any} [target] */
export function installJson(target = globalThis) {
  target.JSON = JSON;
  return JSON;
}

installJson();
