/**
 * CSS selector matching for the DOM tree.
 *
 * A portable subset of CSS Selectors Level 3/4:
 *
 * - type (`div`), universal (`*`), id (`#x`) and class (`.c`) selectors
 * - attribute selectors `[a]`, `[a=v]`, `[a~=v]`, `[a|=v]`, `[a^=v]`,
 *   `[a$=v]`, `[a*=v]`, with quoted or bare values and the `i` flag
 * - combinators: descendant (space), child (`>`), adjacent (`+`) and
 *   general sibling (`~`)
 * - pseudo-classes `:root`, `:empty`, `:first-child`, `:last-child`,
 *   `:only-child`, `:nth-child()`, `:nth-last-child()`, `:first-of-type`,
 *   `:last-of-type`, `:only-of-type`, `:nth-of-type()`,
 *   `:nth-last-of-type()`, `:not()` and `:scope`
 * - selector lists separated by `,`
 *
 * Pseudo-elements (`::before`) and namespaces (`svg|rect`) are rejected with
 * a position so a caller never silently gets a wrong match. Selector strings
 * are parsed once and cached.
 */

import {
  COMMENT_NODE,
  ELEMENT_NODE,
  TEXT_NODE,
  installSelectors,
} from './dom.js';

/** @typedef {{type:string, [key:string]: any}} Simple */
/** @typedef {{combinator:string|null, compound:Simple[]}} Part */
/** @typedef {Part[]} Complex */

/** @type {Map<string, Complex[]>} */
const cache = new Map();

/**
 * Parse a selector list, throwing a `SyntaxError` with a column on invalid
 * input.
 * @param {string} source
 * @returns {Complex[]}
 */
export function parseSelector(source) {
  const text = String(source);
  const cached = cache.get(text);
  if (cached) return cached;
  const parser = new SelectorParser(text);
  const list = parser.parseList();
  cache.set(text, list);
  return list;
}

class SelectorParser {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.text = source;
    this.pos = 0;
  }

  /** @returns {Complex[]} */
  parseList() {
    /** @type {Complex[]} */
    const list = [];
    this._skipSpace();
    if (this.pos >= this.text.length) this._fail('empty selector');
    for (;;) {
      list.push(this._parseComplex());
      this._skipSpace();
      if (this.pos >= this.text.length) break;
      if (this.text[this.pos] !== ',') this._fail(`unexpected "${this.text[this.pos]}"`);
      this.pos++;
      this._skipSpace();
      if (this.pos >= this.text.length) this._fail('trailing comma in selector');
    }
    return list;
  }

  /** @returns {Complex} */
  _parseComplex() {
    /** @type {Complex} */
    const parts = [{ combinator: null, compound: this._parseCompound() }];
    for (;;) {
      const hadSpace = this._skipSpace();
      if (this.pos >= this.text.length || this.text[this.pos] === ',') break;
      let combinator = ' ';
      const ch = this.text[this.pos];
      if (ch === '>' || ch === '+' || ch === '~') {
        combinator = ch;
        this.pos++;
        this._skipSpace();
      } else if (!hadSpace) {
        this._fail(`unexpected "${ch}"`);
      }
      parts.push({ combinator, compound: this._parseCompound() });
    }
    return parts;
  }

  /** @returns {Simple[]} */
  _parseCompound() {
    /** @type {Simple[]} */
    const compound = [];
    if (this.text[this.pos] === '*') {
      this.pos++;
      compound.push({ type: 'universal' });
    } else if (isIdentStart(this.text.charCodeAt(this.pos))) {
      compound.push({ type: 'type', name: this._readIdent().toLowerCase() });
    }
    for (;;) {
      const ch = this.text[this.pos];
      if (ch === '#') {
        this.pos++;
        compound.push({ type: 'id', value: this._readIdent() });
      } else if (ch === '.') {
        this.pos++;
        compound.push({ type: 'class', value: this._readIdent() });
      } else if (ch === '[') {
        compound.push(this._parseAttribute());
      } else if (ch === ':') {
        compound.push(this._parsePseudo());
      } else {
        break;
      }
    }
    if (compound.length === 0) {
      this._fail('expected a simple selector');
    }
    return compound;
  }

  /** @returns {Simple} */
  _parseAttribute() {
    this.pos++; // '['
    this._skipSpace();
    const name = this._readIdent().toLowerCase();
    if (!name) this._fail('expected an attribute name');
    this._skipSpace();
    const ch = this.text[this.pos];
    if (ch === ']') {
      this.pos++;
      return { type: 'attribute', name, operator: null, value: '', insensitive: false };
    }
    let operator;
    if (ch === '=') {
      operator = '=';
      this.pos++;
    } else if ('~|^$*'.includes(ch) && this.text[this.pos + 1] === '=') {
      operator = ch + '=';
      this.pos += 2;
    } else {
      this._fail(`invalid attribute operator "${ch ?? ''}"`);
    }
    this._skipSpace();
    const first = this.text[this.pos];
    const quoted = first === '"' || first === "'";
    const value = this._readValue();
    if (!quoted && value === '') this._fail('expected an attribute value');
    this._skipSpace();
    let insensitive = false;
    const flag = this.text[this.pos];
    if (flag === 'i' || flag === 'I') {
      insensitive = true;
      this.pos++;
      this._skipSpace();
    } else if (flag === 's' || flag === 'S') {
      this.pos++;
      this._skipSpace();
    }
    if (this.text[this.pos] !== ']') this._fail('unterminated attribute selector');
    this.pos++;
    return { type: 'attribute', name, operator, value, insensitive };
  }

  /** @returns {Simple} */
  _parsePseudo() {
    this.pos++; // ':'
    if (this.text[this.pos] === ':') {
      this._fail('pseudo-elements are not supported');
    }
    const name = this._readIdent().toLowerCase();
    if (!name) this._fail('expected a pseudo-class name');
    if (this.text[this.pos] !== '(') {
      if (!BARE_PSEUDOS.has(name)) this._fail(`unsupported pseudo-class ":${name}"`);
      return { type: 'pseudo', name, args: null };
    }
    this.pos++; // '('
    const args = this._readParenBody();
    if (name === 'not') {
      if (!args.trim()) this._fail(':not() requires a selector');
      return { type: 'pseudo', name, args: parseSelector(args.trim()) };
    }
    if (name === 'nth-child' || name === 'nth-last-child' ||
      name === 'nth-of-type' || name === 'nth-last-of-type') {
      return { type: 'pseudo', name, args: parseNth(args) };
    }
    this._fail(`unsupported pseudo-class ":${name}()"`);
  }

  /** Read the raw text up to the matching `)`, honouring quotes. */
  _readParenBody() {
    const start = this.pos;
    let depth = 1;
    let quote = '';
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) {
          const body = this.text.slice(start, this.pos);
          this.pos++;
          return body;
        }
      }
      this.pos++;
    }
    this._fail('unterminated pseudo-class arguments');
  }

  /** @returns {string} */
  _readIdent() {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x5c) { // backslash escape
        this.pos += 2;
        continue;
      }
      if (!isIdentChar(code)) break;
      this.pos++;
    }
    return this.text.slice(start, this.pos).replace(/\\(.)/g, '$1');
  }

  /** @returns {string} */
  _readValue() {
    const quote = this.text[this.pos];
    if (quote === '"' || quote === "'") {
      this.pos++;
      let out = '';
      while (this.pos < this.text.length) {
        const ch = this.text[this.pos];
        if (ch === '\\' && this.pos + 1 < this.text.length) {
          out += this.text[this.pos + 1];
          this.pos += 2;
          continue;
        }
        if (ch === quote) {
          this.pos++;
          return out;
        }
        out += ch;
        this.pos++;
      }
      this._fail('unterminated attribute string');
    }
    return this._readIdent();
  }

  /** @returns {boolean} whether whitespace was consumed */
  _skipSpace() {
    const start = this.pos;
    while (this.pos < this.text.length && isSpace(this.text.charCodeAt(this.pos))) {
      this.pos++;
    }
    return this.pos > start;
  }

  /** @param {string} message @returns {never} */
  _fail(message) {
    throw new SyntaxError(`invalid selector "${this.source}" at ${this.pos + 1}: ${message}`);
  }
}

const BARE_PSEUDOS = new Set([
  'root', 'empty', 'first-child', 'last-child', 'only-child',
  'first-of-type', 'last-of-type', 'only-of-type', 'scope',
  // Dynamic/form state. Most cannot be observed by a static tree; they parse
  // and evaluate from attributes where possible.
  'hover', 'active', 'focus', 'focus-within', 'focus-visible', 'visited',
  'link', 'any-link', 'target', 'enabled', 'disabled', 'checked',
  'indeterminate', 'required', 'optional', 'read-only', 'read-write',
  'placeholder-shown', 'valid', 'invalid', 'default',
]);

const FORM_CONTROLS = new Set([
  'button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset',
]);

/** @param {number} code */
function isSpace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/** @param {number} code */
function isIdentStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
    code === 0x5f || code === 0x2d || code >= 0x80;
}

/** @param {number} code */
function isIdentChar(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Parse an `An+B` expression (`odd`, `even`, `3`, `2n`, `-n+2`, ...).
 * @param {string} source
 * @returns {{a:number,b:number}}
 */
export function parseNth(source) {
  const text = String(source).replace(/\s+/g, '').toLowerCase();
  if (text === 'odd') return { a: 2, b: 1 };
  if (text === 'even') return { a: 2, b: 0 };
  if (/^[+-]?\d+$/.test(text)) return { a: 0, b: Number(text) };
  const match = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
  if (!match) throw new SyntaxError(`invalid An+B expression "${source}"`);
  const aText = match[1];
  const a = aText === '' || aText === '+' ? 1 : aText === '-' ? -1 : Number(aText);
  const b = match[2] ? Number(match[2]) : 0;
  return { a, b };
}

/**
 * True when `element` matches a parsed selector list.
 * @param {import('./dom.js').Element} element
 * @param {Complex[]} list
 * @param {import('./dom.js').Element|null} [scope]
 */
function matchList(element, list, scope) {
  for (const complex of list) {
    if (matchComplex(element, complex, complex.length - 1, scope)) return true;
  }
  return false;
}

/**
 * @param {import('./dom.js').Element} element
 * @param {Complex} complex
 * @param {number} index
 * @param {import('./dom.js').Element|null} scope
 */
function matchComplex(element, complex, index, scope) {
  const part = complex[index];
  if (!matchCompound(element, part.compound, scope)) return false;
  if (index === 0) return true;
  const combinator = part.combinator;
  if (combinator === '>') {
    const parent = element.parentElement;
    return parent !== null && matchComplex(parent, complex, index - 1, scope);
  }
  if (combinator === '+') {
    const sibling = element.previousElementSibling;
    return sibling !== null && matchComplex(sibling, complex, index - 1, scope);
  }
  if (combinator === '~') {
    for (let sibling = element.previousElementSibling; sibling;
      sibling = sibling.previousElementSibling) {
      if (matchComplex(sibling, complex, index - 1, scope)) return true;
    }
    return false;
  }
  // descendant
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (matchComplex(parent, complex, index - 1, scope)) return true;
  }
  return false;
}

/**
 * @param {import('./dom.js').Element} element
 * @param {Simple[]} compound
 * @param {import('./dom.js').Element|null} scope
 */
function matchCompound(element, compound, scope) {
  for (const simple of compound) {
    if (!matchSimple(element, simple, scope)) return false;
  }
  return true;
}

/**
 * @param {import('./dom.js').Element} element
 * @param {Simple} simple
 * @param {import('./dom.js').Element|null} scope
 */
function matchSimple(element, simple, scope) {
  switch (simple.type) {
    case 'universal':
      return true;
    case 'type':
      return element.localName === simple.name;
    case 'id':
      return element.id === simple.value;
    case 'class':
      return element.classList.contains(simple.value);
    case 'attribute':
      return matchAttribute(element, simple);
    case 'pseudo':
      return matchPseudo(element, simple, scope);
    default:
      return false;
  }
}

/**
 * @param {import('./dom.js').Element} element
 * @param {Simple} simple
 */
function matchAttribute(element, simple) {
  const raw = element.getAttribute(simple.name);
  if (raw === null) return false;
  if (simple.operator === null) return true;
  const actual = simple.insensitive ? raw.toLowerCase() : raw;
  const wanted = simple.insensitive ? simple.value.toLowerCase() : simple.value;
  switch (simple.operator) {
    case '=': return actual === wanted;
    case '~=': return actual.split(/\s+/).filter(Boolean).includes(wanted);
    case '|=': return actual === wanted || actual.startsWith(`${wanted}-`);
    case '^=': return wanted !== '' && actual.startsWith(wanted);
    case '$=': return wanted !== '' && actual.endsWith(wanted);
    case '*=': return wanted !== '' && actual.includes(wanted);
    default: return false;
  }
}

/**
 * @param {import('./dom.js').Element} element
 * @param {Simple} simple
 * @param {import('./dom.js').Element|null} scope
 */
function matchPseudo(element, simple, scope) {
  switch (simple.name) {
    case 'scope':
      return scope !== null && element === scope;
    case 'root':
      return element.parentNode !== null && element.parentNode.nodeType === 9;
    case 'empty':
      return element.childNodes.every((child) => (
        child.nodeType === COMMENT_NODE ||
        (child.nodeType === TEXT_NODE && child.data === '')
      ));
    case 'first-child':
      return element.previousElementSibling === null;
    case 'last-child':
      return element.nextElementSibling === null;
    case 'only-child':
      return element.previousElementSibling === null && element.nextElementSibling === null;
    case 'first-of-type':
      return nthIndex(element, false) === 1;
    case 'last-of-type':
      return nthIndex(element, true) === 1;
    case 'only-of-type':
      return nthIndex(element, false) === 1 && nthIndex(element, true) === 1;
    case 'nth-child':
      return nthMatches(indexInParent(element, false), simple.args.a, simple.args.b);
    case 'nth-last-child':
      return nthMatches(indexInParent(element, true), simple.args.a, simple.args.b);
    case 'nth-of-type':
      return nthMatches(nthIndex(element, false), simple.args.a, simple.args.b);
    case 'nth-last-of-type':
      return nthMatches(nthIndex(element, true), simple.args.a, simple.args.b);
    case 'not':
      return !matchList(element, simple.args, scope);
    // Dynamic state the static tree cannot observe.
    case 'hover': case 'active': case 'focus': case 'focus-within':
    case 'focus-visible': case 'visited': case 'target':
    case 'indeterminate': case 'placeholder-shown': case 'valid':
    case 'invalid': case 'default':
      return false;
    case 'link': case 'any-link':
      return (element.localName === 'a' || element.localName === 'area') &&
        element.hasAttribute('href');
    case 'enabled':
      return FORM_CONTROLS.has(element.localName) && !element.hasAttribute('disabled');
    case 'disabled':
      return element.hasAttribute('disabled');
    case 'checked':
      return element.hasAttribute('checked') || element.hasAttribute('selected');
    case 'required':
      return element.hasAttribute('required');
    case 'optional':
      return FORM_CONTROLS.has(element.localName) && !element.hasAttribute('required');
    case 'read-only':
      return element.hasAttribute('readonly');
    case 'read-write':
      return FORM_CONTROLS.has(element.localName) && !element.hasAttribute('readonly');
    default:
      return false;
  }
}

/**
 * 1-based index of the element among all element siblings.
 * @param {import('./dom.js').Element} element
 * @param {boolean} fromEnd
 */
function indexInParent(element, fromEnd) {
  let index = 1;
  for (let node = fromEnd ? element.nextElementSibling : element.previousElementSibling;
    node; node = fromEnd ? node.nextElementSibling : node.previousElementSibling) {
    index++;
  }
  return index;
}

/**
 * 1-based index among element siblings with the same type.
 * @param {import('./dom.js').Element} element
 * @param {boolean} fromEnd
 */
function nthIndex(element, fromEnd) {
  let index = 1;
  for (let node = fromEnd ? element.nextElementSibling : element.previousElementSibling;
    node; node = fromEnd ? node.nextElementSibling : node.previousElementSibling) {
    if (node.localName === element.localName && node.namespaceURI === element.namespaceURI) {
      index++;
    }
  }
  return index;
}

/**
 * @param {number} index 1-based
 * @param {number} a
 * @param {number} b
 */
function nthMatches(index, a, b) {
  if (a === 0) return index === b;
  const n = (index - b) / a;
  return Number.isInteger(n) && n >= 0;
}

/**
 * Test one element against a selector string.
 * @param {import('./dom.js').Element} element
 * @param {string} selector
 * @param {import('./dom.js').Element|null} [scope]
 */
export function matchesSelector(element, selector, scope = null) {
  return matchList(element, parseSelector(selector), scope);
}

/**
 * Collect element descendants of `root` that match, in document order.
 *
 * `Element` roots exclude themselves (matching the DOM API); `Document` and
 * `DocumentFragment` roots include their element descendants.
 * @param {import('./dom.js').Node} root
 * @param {string} selector
 * @returns {import('./dom.js').Element[]}
 */
export function querySelectorAll(root, selector) {
  const list = parseSelector(selector);
  const scope = root.nodeType === ELEMENT_NODE ? /** @type {any} */ (root) : null;
  /** @type {import('./dom.js').Element[]} */
  const out = [];
  const visit = (/** @type {import('./dom.js').Node} */ node) => {
    for (const child of node.childNodes) {
      if (child.nodeType !== ELEMENT_NODE) continue;
      const element = /** @type {import('./dom.js').Element} */ (child);
      if (matchList(element, list, scope)) out.push(element);
      visit(element);
    }
  };
  visit(root);
  return out;
}

/**
 * First element descendant matching, or null.
 * @param {import('./dom.js').Node} root
 * @param {string} selector
 * @returns {import('./dom.js').Element|null}
 */
export function querySelector(root, selector) {
  const list = parseSelector(selector);
  const scope = root.nodeType === ELEMENT_NODE ? /** @type {any} */ (root) : null;
  const visit = (/** @type {import('./dom.js').Node} */ node) => {
    for (const child of node.childNodes) {
      if (child.nodeType !== ELEMENT_NODE) continue;
      const element = /** @type {import('./dom.js').Element} */ (child);
      if (matchList(element, list, scope)) return element;
      const found = visit(element);
      if (found) return found;
    }
    return null;
  };
  return visit(root);
}

/**
 * The element itself or its nearest ancestor matching the selector.
 * @param {import('./dom.js').Element} element
 * @param {string} selector
 * @returns {import('./dom.js').Element|null}
 */
export function closest(element, selector) {
  const list = parseSelector(selector);
  for (let node = /** @type {import('./dom.js').Element|null} */ (element); node;
    node = node.parentElement) {
    if (matchList(node, list, null)) return node;
  }
  return null;
}

installSelectors({ matchesSelector, querySelector, querySelectorAll, closest });
