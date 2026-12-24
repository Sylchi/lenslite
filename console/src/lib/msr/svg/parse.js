/**
 * A strict XML reader for SVG documents.
 *
 * SVG is XML, not HTML: tags and attributes are case-sensitive, every element
 * must close, duplicate attributes are errors and only the five predefined
 * named entities plus numeric character references are accepted. The reader
 * produces a small DOM-shaped tree (`nodeType`, `localName`, `childNodes`,
 * `parentNode`, `getAttribute`, `classList`) so the CSS selector matcher can
 * be reused without pulling in the HTML tree builder.
 *
 * Comments, processing instructions and a DOCTYPE are skipped; CDATA becomes a
 * text node. Rendering-related validity is checked by the renderer, not here.
 */

import { SvgError } from '../errors.js';

/** @typedef {{nodeType:number, parentNode:any, childNodes:any[], data?:string}} XmlNode */

export class SvgDocument {
  /** @param {string} source */
  constructor(source) {
    this.nodeType = 9;
    /** @type {any[]} */
    this.childNodes = [];
    /** @type {SvgElement|null} */
    this.documentElement = null;
    /** @type {Map<string, SvgElement>} */
    this.ids = new Map();
    this.source = source;
  }

  /** @param {string} id @returns {SvgElement|null} */
  getElementById(id) {
    return this.ids.get(String(id)) ?? null;
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent ?? '').join('');
  }
}

export class SvgNode {
  /**
   * @param {SvgDocument} ownerDocument
   * @param {number} line
   * @param {number} column
   * @param {number} offset
   */
  constructor(ownerDocument, line, column, offset) {
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    /** @type {SvgNode[]} */
    this.childNodes = [];
    this.line = line;
    this.column = column;
    this.offset = offset;
  }

  /** @returns {SvgElement|null} */
  get previousElementSibling() {
    const siblings = this.parentNode ? this.parentNode.childNodes : [];
    for (let i = siblings.indexOf(this) - 1; i >= 0; i--) {
      if (siblings[i].nodeType === 1) return siblings[i];
    }
    return null;
  }

  /** @returns {SvgElement|null} */
  get nextElementSibling() {
    const siblings = this.parentNode ? this.parentNode.childNodes : [];
    for (let i = siblings.indexOf(this) + 1; i < siblings.length; i++) {
      if (siblings[i].nodeType === 1) return siblings[i];
    }
    return null;
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent ?? '').join('');
  }
}

export class SvgElement extends SvgNode {
  /**
   * @param {SvgDocument} ownerDocument
   * @param {string} name exact XML name, including any prefix
   * @param {Array<[string, string]>} attributes
   * @param {number} line
   * @param {number} column
   * @param {number} offset
   */
  constructor(ownerDocument, name, attributes, line, column, offset) {
    super(ownerDocument, line, column, offset);
    this.nodeType = 1;
    this.name = name;
    const colon = name.indexOf(':');
    this.prefix = colon >= 0 ? name.slice(0, colon) : '';
    this.localName = colon >= 0 ? name.slice(colon + 1) : name;
    this.lowerName = this.localName.toLowerCase();
    /** @type {Map<string, string>} */
    this._attributes = new Map(attributes);
    const self = this;
    this.classList = {
      /** @param {string} token */
      contains(token) {
        const value = self._attributes.get('class');
        if (!value) return false;
        return value.split(/\s+/).some((part) => part === token);
      },
    };
  }

  get tagName() {
    return this.localName;
  }

  get nodeName() {
    return this.name;
  }

  get id() {
    return this._attributes.get('id') ?? '';
  }

  /** @param {string} name */
  getAttribute(name) {
    return this._attributes.get(String(name)) ?? null;
  }

  /** @param {string} name */
  hasAttribute(name) {
    return this._attributes.has(String(name));
  }

  /** @returns {string[]} */
  getAttributeNames() {
    return [...this._attributes.keys()];
  }

  /** @returns {Array<{name:string, value:string}>} */
  get attributes() {
    return [...this._attributes].map(([name, value]) => ({ name, value }));
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }
}

export class SvgText extends SvgNode {
  /**
   * @param {SvgDocument} ownerDocument
   * @param {string} data
   * @param {number} line
   * @param {number} column
   * @param {number} offset
   */
  constructor(ownerDocument, data, line, column, offset) {
    super(ownerDocument, line, column, offset);
    this.nodeType = 3;
    this.data = data;
  }

  get nodeValue() {
    return this.data;
  }

  get textContent() {
    return this.data;
  }
}

/**
 * Parse an SVG document. The root element must be `<svg>` (a namespace prefix
 * is allowed).
 * @param {string|Uint8Array|ArrayBuffer} input
 * @returns {SvgDocument}
 */
export function parseSvg(input) {
  const source = typeof input === 'string' ? input : new TextDecoder().decode(input);
  const parser = new Parser(source);
  const document = parser.parse();
  const root = document.documentElement;
  if (!root) throw new SvgError('SVG document has no root element');
  if (root.localName !== 'svg') {
    throw new SvgError(`expected an <svg> root element, found <${root.name}>`, {
      offset: root.offset, line: root.line, column: root.column,
    });
  }
  return document;
}

class Parser {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.pos = 0;
    this.doc = new SvgDocument(source);
    /** @type {SvgElement[]} */
    this.stack = [];
    /** @type {number[]} */
    this.lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') this.lineStarts.push(i + 1);
    }
  }

  parse() {
    const text = this.source;
    if (text.charCodeAt(0) === 0xfeff) this.pos = 1;
    while (this.pos < text.length) {
      if (text.startsWith('<!--', this.pos)) {
        this.skipComment();
      } else if (text.startsWith('<?', this.pos)) {
        this.skipProcessingInstruction();
      } else if (text.startsWith('<!DOCTYPE', this.pos)) {
        this.skipDoctype();
      } else if (text.startsWith('<![CDATA[', this.pos)) {
        this.parseCdata();
      } else if (text[this.pos] === '<') {
        this.parseTag();
      } else {
        this.parseText();
      }
    }
    if (this.stack.length > 0) {
      const open = this.stack[this.stack.length - 1];
      this.fail(`unclosed element <${open.name}>`, open.offset);
    }
    if (!this.doc.documentElement) this.fail('document has no root element', 0);
    return this.doc;
  }

  parseText() {
    const start = this.pos;
    const next = this.source.indexOf('<', this.pos);
    this.pos = next < 0 ? this.source.length : next;
    const raw = this.source.slice(start, this.pos);
    if (this.stack.length === 0) {
      if (raw.trim() !== '') this.fail('text is not allowed outside the root element', start);
      return;
    }
    const value = decodeEntities(normalizeNewlines(raw), start, this);
    if (value === '') return;
    const node = new SvgText(this.doc, value, this.lineAt(start), this.columnAt(start), start);
    this.append(node);
  }

  parseCdata() {
    const start = this.pos;
    const end = this.source.indexOf(']]>', this.pos + 9);
    if (end < 0) this.fail('unterminated CDATA section', start);
    if (this.stack.length === 0) this.fail('CDATA is not allowed outside the root element', start);
    const value = this.source.slice(this.pos + 9, end);
    this.pos = end + 3;
    if (value !== '') {
      this.append(new SvgText(this.doc, value, this.lineAt(start), this.columnAt(start), start));
    }
  }

  parseTag() {
    const start = this.pos;
    this.pos++; // <
    if (this.source[this.pos] === '/') {
      this.parseEndTag(start);
      return;
    }
    const name = this.readName();
    if (!name) this.fail('expected an element name after "<"', start);
    /** @type {Array<[string,string]>} */
    const attributes = [];
    let selfClosing = false;
    for (;;) {
      this.skipWhitespace();
      if (this.pos >= this.source.length) this.fail(`unterminated start tag <${name}>`, start);
      if (this.source.startsWith('/>', this.pos)) {
        this.pos += 2;
        selfClosing = true;
        break;
      }
      if (this.source[this.pos] === '>') {
        this.pos++;
        break;
      }
      const attributeStart = this.pos;
      const attributeName = this.readName();
      if (!attributeName) this.fail(`invalid attribute in <${name}>`, this.pos);
      this.skipWhitespace();
      if (this.source[this.pos] !== '=') {
        this.fail(`attribute "${attributeName}" is missing "="`, this.pos);
      }
      this.pos++;
      this.skipWhitespace();
      const quote = this.source[this.pos];
      if (quote !== '"' && quote !== "'") {
        this.fail(`attribute "${attributeName}" must be quoted`, this.pos);
      }
      this.pos++;
      const valueStart = this.pos;
      const close = this.source.indexOf(quote, this.pos);
      if (close < 0) this.fail(`unterminated value for attribute "${attributeName}"`, valueStart);
      const raw = this.source.slice(valueStart, close);
      if (raw.includes('<')) {
        this.fail(`attribute "${attributeName}" contains a raw "<"`, valueStart);
      }
      this.pos = close + 1;
      if (attributes.some(([existing]) => existing === attributeName)) {
        this.fail(`duplicate attribute "${attributeName}" on <${name}>`, attributeStart);
      }
      const value = decodeEntities(normalizeAttributeWhitespace(raw), valueStart, this);
      attributes.push([attributeName, value]);
    }

    const element = new SvgElement(this.doc, name, attributes,
      this.lineAt(start), this.columnAt(start), start);
    if (this.stack.length === 0) {
      if (this.doc.documentElement) this.fail('document has more than one root element', start);
      this.doc.documentElement = element;
    }
    this.append(element);
    const id = element.getAttribute('id');
    if (id !== null && id !== '') {
      if (this.doc.ids.has(id)) this.fail(`duplicate id "${id}"`, start);
      this.doc.ids.set(id, element);
    }
    if (!selfClosing) this.stack.push(element);
  }

  parseEndTag(start) {
    this.pos++; // /
    const name = this.readName();
    if (!name) this.fail('expected an element name after "</"', start);
    this.skipWhitespace();
    if (this.source[this.pos] !== '>') this.fail(`expected ">" after </${name}>`, this.pos);
    this.pos++;
    const open = this.stack.pop();
    if (!open) this.fail(`unexpected closing tag </${name}>`, start);
    if (open.name !== name) {
      this.fail(`closing tag </${name}> does not match <${open.name}>`, start);
    }
  }

  /** @param {SvgNode} node */
  append(node) {
    const parent = this.stack.length ? this.stack[this.stack.length - 1] : this.doc;
    node.parentNode = parent;
    parent.childNodes.push(node);
  }

  readName() {
    const start = this.pos;
    const first = this.source.charCodeAt(this.pos);
    if (!isNameStart(first)) return '';
    this.pos++;
    while (this.pos < this.source.length && isNameChar(this.source.charCodeAt(this.pos))) {
      this.pos++;
    }
    return this.source.slice(start, this.pos);
  }

  skipWhitespace() {
    while (this.pos < this.source.length && isWhitespace(this.source.charCodeAt(this.pos))) {
      this.pos++;
    }
  }

  skipComment() {
    const start = this.pos;
    const end = this.source.indexOf('-->', this.pos + 4);
    if (end < 0) this.fail('unterminated comment', start);
    this.pos = end + 3;
  }

  skipProcessingInstruction() {
    const start = this.pos;
    const end = this.source.indexOf('?>', this.pos + 2);
    if (end < 0) this.fail('unterminated processing instruction', start);
    this.pos = end + 2;
  }

  skipDoctype() {
    const start = this.pos;
    let quote = '';
    let depth = 0;
    for (let i = this.pos + 9; i < this.source.length; i++) {
      const ch = this.source[i];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth = Math.max(0, depth - 1);
      } else if (ch === '>' && depth === 0) {
        this.pos = i + 1;
        return;
      }
    }
    this.fail('unterminated DOCTYPE', start);
  }

  /** @param {number} offset */
  lineAt(offset) {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  }

  /** @param {number} offset */
  columnAt(offset) {
    const line = this.lineAt(offset) - 1;
    return offset - this.lineStarts[line] + 1;
  }

  /** @param {string} message @param {number} [offset] @returns {never} */
  fail(message, offset = this.pos) {
    throw new SvgError(message, {
      offset,
      line: this.lineAt(offset),
      column: this.columnAt(offset),
    });
  }
}

/** @param {number} code */
function isNameStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
    code === 0x5f || code === 0x3a || code >= 0x80;
}

/** @param {number} code */
function isNameChar(code) {
  return isNameStart(code) || (code >= 48 && code <= 57) ||
    code === 0x2e || code === 0x2d;
}

/** @param {number} code */
function isWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** @param {string} text */
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

/** @param {string} text */
function normalizeAttributeWhitespace(text) {
  return normalizeNewlines(text).replace(/[\t\n]/g, ' ');
}

/**
 * Decode XML character/entity references.
 * @param {string} text
 * @param {number} baseOffset
 * @param {{fail:(message:string, offset?:number)=>never}} parser
 */
export function decodeEntities(text, baseOffset, parser) {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf('&', i);
    if (amp < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, amp);
    const semicolon = text.indexOf(';', amp + 1);
    if (semicolon < 0) parser.fail('unterminated entity reference', baseOffset + amp);
    const body = text.slice(amp + 1, semicolon);
    if (body === '') parser.fail('empty entity reference', baseOffset + amp);
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const digits = hex ? body.slice(2) : body.slice(1);
      const pattern = hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/;
      if (!pattern.test(digits)) {
        parser.fail(`invalid numeric character reference "&${body};"`, baseOffset + amp);
      }
      const codePoint = parseInt(digits, hex ? 16 : 10);
      if (codePoint <= 0 || codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        parser.fail(`invalid character U+${codePoint.toString(16)}`, baseOffset + amp);
      }
      out += String.fromCodePoint(codePoint);
    } else {
      switch (body) {
        case 'amp': out += '&'; break;
        case 'lt': out += '<'; break;
        case 'gt': out += '>'; break;
        case 'quot': out += '"'; break;
        case 'apos': out += "'"; break;
        default:
          parser.fail(`unknown XML entity "&${body};"`, baseOffset + amp);
      }
    }
    i = semicolon + 1;
  }
  return out;
}
