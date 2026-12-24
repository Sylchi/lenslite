/**
 * CSS stylesheet parsing.
 *
 * Supports style rules (`selector-list { declarations }`), comments,
 * quoted strings and `!important`. At-rules (`@media`, `@import`, ...) and
 * nesting are rejected with a position rather than silently ignored, so an
 * unsupported stylesheet fails loudly.
 *
 * The parser returns plain data; the cascade lives in `resolve.js`.
 */

import { parseSelector } from '../html/selectors.js';

/** @typedef {{property:string, value:string, important:boolean}} Declaration */
/** @typedef {{selectors:string[], declarations:Declaration[]}} Rule */
/** @typedef {{rules:Rule[], source:string}} Stylesheet */

/**
 * @param {string} source
 * @returns {Stylesheet}
 */
export function parseStylesheet(source) {
  const text = String(source);
  /** @type {Rule[]} */
  const rules = [];
  let i = 0;
  while (i < text.length) {
    i = skipSpaceAndComments(text, i);
    if (i >= text.length) break;
    if (text[i] === '}') fail('unexpected "}"', i);
    if (text[i] === '@') fail('at-rules are not supported', i);

    const selectorStart = i;
    const brace = findTopLevel(text, i, '{');
    if (brace < 0) fail('expected "{"', i);
    const selectorText = text.slice(selectorStart, brace).trim();
    if (!selectorText) fail('empty selector', selectorStart);

    const close = findMatchingBrace(text, brace);
    if (close < 0) fail('unterminated rule', brace);

    const selectors = splitSelectorList(selectorText);
    if (selectors.some((selector) => selector === '')) {
      fail('empty selector in list', selectorStart);
    }
    for (const selector of selectors) {
      try {
        parseSelector(selector);
      } catch (error) {
        fail(error.message, selectorStart);
      }
    }
    const declarations = parseDeclarations(text.slice(brace + 1, close), brace + 1);
    rules.push({ selectors, declarations });
    i = close + 1;
  }
  return { rules, source: text };
}

/**
 * Parse the body of a rule (or an inline `style` attribute).
 *
 * @param {string} source
 * @param {number} [base] absolute offset used in error messages
 * @returns {Declaration[]}
 */
export function parseDeclarations(source, base = 0) {
  const text = String(source);
  /** @type {Declaration[]} */
  const declarations = [];
  let i = 0;
  while (i < text.length) {
    i = skipSpaceAndComments(text, i);
    if (i >= text.length) break;
    if (text[i] === ';') {
      i++;
      continue;
    }
    const start = i;
    const colon = findTopLevel(text, i, ':');
    if (colon < 0) {
      // A trailing fragment without `:` is only an error if it is not blank.
      if (text.slice(start).trim() === '') break;
      fail('expected ":"', base + start);
    }
    const property = text.slice(start, colon).trim();
    if (!property) fail('empty property name', base + start);
    if (!/^--[\w-]+$/.test(property) && !/^-?[A-Za-z][\w-]*$/.test(property)) {
      fail(`invalid property name "${property}"`, base + start);
    }
    const end = findDeclarationEnd(text, colon + 1);
    let value = text.slice(colon + 1, end).trim();
    let important = false;
    const bang = /!\s*important\s*$/i.exec(value);
    if (bang) {
      important = true;
      value = value.slice(0, bang.index).trim();
    }
    if (value === '') fail(`missing value for "${property}"`, base + start);
    declarations.push({ property, value, important });
    i = end + 1;
  }
  return declarations;
}

/** @param {string} message @param {number} index @returns {never} */
function fail(message, index) {
  throw new SyntaxError(`invalid CSS at ${index + 1}: ${message}`);
}

/**
 * Skip whitespace and `/* ... *​/` comments.
 * @param {string} text @param {number} start
 */
function skipSpaceAndComments(text, start) {
  let i = start;
  for (;;) {
    while (i < text.length && isSpace(text.charCodeAt(i))) i++;
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('unterminated comment', i);
      i = end + 2;
      continue;
    }
    return i;
  }
}

/** @param {number} code */
function isSpace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/**
 * Find `char` at bracket/paren nesting depth 0, respecting strings and
 * comments. Returns -1 when it is missing.
 * @param {string} text @param {number} start @param {string} char
 */
function findTopLevel(text, start, char) {
  let depth = 0;
  let quote = '';
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('unterminated comment', i);
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === char && depth === 0) return i;
    i++;
  }
  return -1;
}

/** @param {string} text @param {number} open index of `{` */
function findMatchingBrace(text, open) {
  let depth = 0;
  let quote = '';
  let i = open;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('unterminated comment', i);
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * End of one declaration value: the next `;` at nesting depth 0, or the end
 * of the block.
 * @param {string} text @param {number} start
 */
function findDeclarationEnd(text, start) {
  let depth = 0;
  let quote = '';
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('unterminated comment', i);
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) return i;
    i++;
  }
  return text.length;
}

/**
 * Split a selector list on top-level commas.
 * @param {string} text
 * @returns {string[]}
 */
export function splitSelectorList(text) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}
