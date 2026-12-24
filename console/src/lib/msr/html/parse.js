/**
 * HTML tree construction.
 *
 * `parseHtml` builds a complete `Document` with the implied `html`/`head`/
 * `body` skeleton; `parseFragment` builds a `DocumentFragment` for an
 * `innerHTML`-style parse. The builder is a stack machine with the common
 * implied-end-tag rules (`p`, `li`, `dt`/`dd`, options, table rows/cells and
 * headings), void elements, self-closing foreign elements and raw-text
 * elements. Unclosed elements are closed at EOF instead of rejecting the
 * document, while stray end tags are ignored.
 */

import { installParseFragment } from './dom.js';
import {
  Comment,
  Document,
  DocumentFragment,
  Doctype,
  Element,
  ELEMENT_NODE,
  TEXT_NODE,
  Text,
  VOID_ELEMENTS,
} from './dom.js';
import { Tokenizer } from './tokenizer.js';

const HEAD_ELEMENTS = new Set([
  'base', 'basefont', 'bgsound', 'link', 'meta', 'title', 'noscript',
  'noframes', 'style', 'script', 'template',
]);

const BLOCK_CLOSES_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div',
  'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'menu', 'nav',
  'ol', 'p', 'pre', 'search', 'section', 'table', 'ul',
]);

const HEADING = /^h[1-6]$/;

/** @param {string} value */
function isWhitespaceOnly(value) {
  return /^[\t\n\f\r ]*$/.test(value);
}

class TreeBuilder {
  /**
   * @param {string} source
   * @param {boolean} fragment
   * @param {string} [context] fragment context element name
   */
  constructor(source, fragment, context = '') {
    this.tokenizer = new Tokenizer(source);
    this.fragmentMode = fragment;
    this.context = fragment ? String(context).toLowerCase() : '';
    this.document = new Document();
    this.fragment = fragment ? new DocumentFragment(this.document) : null;
    /** @type {Node[]} */
    this.stack = [];
    /** @type {Element|null} */
    this.html = null;
    /** @type {Element|null} */
    this.head = null;
    /** @type {Element|null} */
    this.body = null;
    this.stack.push(fragment ? /** @type {any} */ (this.fragment) : this.document);
  }

  /** @returns {Document|DocumentFragment} */
  parse() {
    for (;;) {
      const token = this.tokenizer.next();
      if (token.type === 'eof') break;
      switch (token.type) {
        case 'doctype': this._doctype(token); break;
        case 'startTag': this._startTag(token); break;
        case 'endTag': this._endTag(token); break;
        case 'text': this._text(token); break;
        case 'comment': this._comment(token); break;
        default: break;
      }
    }
    return this.fragmentMode ? /** @type {DocumentFragment} */ (this.fragment) : this.document;
  }

  /** @returns {Node} */
  _current() {
    return this.stack[this.stack.length - 1];
  }

  _ensureHtml() {
    if (this.html) return;
    this.html = this.document.createElement('html');
    this.document.appendChild(this.html);
    this.stack = [this.document, this.html];
  }

  _ensureHead() {
    this._ensureHtml();
    if (this.head) return;
    this.head = this.document.createElement('head');
    this.html.appendChild(this.head);
    this.stack = [this.document, this.html, this.head];
  }

  _ensureBody() {
    this._ensureHtml();
    if (!this.head) {
      // The implied head stays empty but must appear before body.
      this.head = this.document.createElement('head');
      this.html.appendChild(this.head);
    }
    if (!this.body) {
      this.body = this.document.createElement('body');
      this.html.appendChild(this.body);
    }
    if (!this.stack.includes(this.body)) {
      this.stack = [this.document, this.html, this.body];
    }
  }

  _doctype(token) {
    if (this.fragmentMode || this.document.doctype) return;
    this.document.appendChild(new Doctype(token.name, token.publicId, token.systemId));
  }

  _comment(token) {
    const current = this._current();
    current.appendChild(this.document.createComment(token.data));
  }

  _text(token) {
    const data = token.data;
    if (data === '') return;
    if (!this.fragmentMode) {
      if (!this.body) {
        const current = this._current();
        const atHead = current.nodeType === ELEMENT_NODE &&
          /** @type {Element} */ (current).localName === 'head';
        if (current === this.document || current === this.html || atHead) {
          if (isWhitespaceOnly(data)) {
            // Whitespace is only retained while the head element is open.
            if (atHead) this._insertText(data, token);
            return;
          }
          this._ensureBody();
        }
      } else if (!this.stack.includes(this.body) && this.stack.length > 1) {
        this._ensureBody();
      }
    }
    this._insertText(data, token);
  }

  _insertText(data, token) {
    const current = this._current();
    const last = current.lastChild;
    if (last && last.nodeType === TEXT_NODE) {
      /** @type {Text} */ (last).data += data;
      if (token) this._stamp(last, token);
      return;
    }
    const node = this.document.createTextNode(data);
    if (token) this._stamp(node, token);
    current.appendChild(node);
  }

  /** @param {Element} element */
  _insertElement(element) {
    this._current().appendChild(element);
  }

  _startTag(token) {
    const name = token.name;

    if (this.fragmentMode) {
      this._insertNormal(token);
      return;
    }

    if (name === 'html') {
      if (!this.html) this._ensureHtml();
      this._mergeAttributes(this.html, token.attributes);
      this._stamp(this.html, token);
      return;
    }
    if (name === 'head') {
      if (!this.body) {
        if (!this.head) this._ensureHead();
        this._mergeAttributes(this.head, token.attributes);
        this._stamp(this.head, token);
      }
      return;
    }
    if (name === 'body') {
      if (!this.body) {
        this._ensureHtml();
        if (!this.head) {
          this.head = this.document.createElement('head');
          this.html.appendChild(this.head);
        }
        this.body = this.document.createElement('body');
        this.html.appendChild(this.body);
        this.stack = [this.document, this.html, this.body];
        this._mergeAttributes(this.body, token.attributes);
        this._stamp(this.body, token);
      } else {
        this._mergeAttributes(this.body, token.attributes);
        this._stamp(this.body, token);
        if (!this.stack.includes(this.body)) this.stack = [this.document, this.html, this.body];
      }
      return;
    }

    if (!this.body && HEAD_ELEMENTS.has(name)) {
      this._ensureHead();
      this._insertNormal(token);
      return;
    }

    this._ensureBody();
    this._insertNormal(token);
  }

  /** @param {import('./tokenizer.js').StartTagToken} token */
  _insertNormal(token) {
    const name = token.name;
    if (this.fragmentMode) this._implyFragmentContainers(name);
    this._applyImpliedEndTags(name);
    const namespace = this._namespaceFor(name);
    const foreign = namespace !== 'html';
    const element = this.document.createElement(name);
    element.namespaceURI = namespace;
    this._mergeAttributes(element, token.attributes);
    this._stamp(element, token);
    this._insertElement(element);
    if (VOID_ELEMENTS.has(name)) return;
    if (token.selfClosing && foreign) return;
    this.stack.push(element);
  }

  /**
   * In a table-related fragment context, HTML implies the containers a bare
   * token needs: `table` implies `tbody` before a row (and `tbody`+`tr`
   * before a cell), while `tbody`/`thead`/`tfoot` imply `tr` before a cell.
   * These wrappers become part of the returned fragment, matching how a
   * browser's `table.innerHTML = "<tr>..."` produces a `tbody`.
   * @param {string} name
   */
  _implyFragmentContainers(name) {
    if (this._current() !== this.fragment) return;
    const context = this.context;
    if (context === 'table') {
      if (name === 'tr') {
        this._insertImplied('tbody');
      } else if (name === 'td' || name === 'th') {
        this._insertImplied('tbody');
        this._insertImplied('tr');
      } else if (name === 'col') {
        this._insertImplied('colgroup');
      }
    } else if ((context === 'tbody' || context === 'thead' || context === 'tfoot') &&
      (name === 'td' || name === 'th')) {
      this._insertImplied('tr');
    }
  }

  /** @param {string} name */
  _insertImplied(name) {
    const element = this.document.createElement(name);
    this._insertElement(element);
    this.stack.push(element);
  }

  _namespaceFor(name) {
    if (name === 'svg') return 'svg';
    if (name === 'math') return 'math';
    const current = this._current();
    if (current.nodeType === ELEMENT_NODE) {
      const parent = /** @type {Element} */ (current);
      if (parent.namespaceURI !== 'html' && parent.localName !== 'foreignobject') {
        return parent.namespaceURI;
      }
    }
    return 'html';
  }

  /**
   * @param {Element} element
   * @param {Array<{name:string,value:string}>} attributes
   */
  _mergeAttributes(element, attributes) {
    for (const attr of attributes) {
      if (!element.hasAttribute(attr.name)) element.setAttribute(attr.name, attr.value);
    }
  }

  /**
   * Record a token's source position on an element for located diagnostics.
   * Keeps the first position an element is seen at.
   * @param {Element} element @param {{line?:number, column?:number}} token
   */
  _stamp(element, token) {
    if (element.line === undefined) {
      element.line = token.line;
      element.column = token.column;
    }
  }

  _endTag(token) {
    const name = token.name;
    if (!this.fragmentMode && (name === 'html' || name === 'body' || name === 'head')) {
      if (name === 'head' && this.head && this.stack.includes(this.head)) {
        this.stack = [this.document, this.html];
      }
      return;
    }
    for (let i = this.stack.length - 1; i > 0; i--) {
      const node = this.stack[i];
      if (node.nodeType === ELEMENT_NODE && /** @type {Element} */ (node).localName === name) {
        this.stack.length = i;
        return;
      }
    }
    // A stray </p> creates an empty paragraph, matching HTML recovery.
    if (name === 'p' && !this.fragmentMode) {
      this._ensureBody();
      const p = this.document.createElement('p');
      this._insertElement(p);
    }
  }

  /** @param {string} name */
  _applyImpliedEndTags(name) {
    if (name === 'li') {
      this._closeOpen(['p']);
      this._closeOpen(['li']);
    } else if (name === 'dt' || name === 'dd') {
      this._closeOpen(['p']);
      this._closeOpen(['dt', 'dd']);
    } else if (name === 'option') this._closeOpen(['option']);
    else if (name === 'optgroup') {
      this._closeOpen(['option']);
      this._closeOpen(['optgroup']);
    } else if (name === 'tr') {
      this._closeOpen(['td', 'th']);
      this._closeOpen(['tr']);
    } else if (name === 'td' || name === 'th') {
      this._closeOpen(['td', 'th']);
    } else if (name === 'thead' || name === 'tbody' || name === 'tfoot') {
      this._closeOpen(['td', 'th']);
      this._closeOpen(['tr']);
      this._closeOpen(['thead', 'tbody', 'tfoot']);
    }
    if (BLOCK_CLOSES_P.has(name)) this._closeOpen(['p']);
    if (HEADING.test(name)) this._closeOpen(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  }

  /** @param {string[]} names */
  _closeOpen(names) {
    for (let i = this.stack.length - 1; i > 0; i--) {
      const node = this.stack[i];
      if (node.nodeType !== ELEMENT_NODE) return;
      const element = /** @type {Element} */ (node);
      if (names.includes(element.localName)) {
        this.stack.length = i;
        return;
      }
      if (element.localName === 'body' || element.localName === 'html') return;
    }
  }
}

/**
 * Parse a complete HTML document.
 * @param {string} source
 * @returns {Document}
 */
export function parseHtml(source) {
  return /** @type {Document} */ (new TreeBuilder(source, false).parse());
}

/**
 * Parse an HTML fragment (no implied `html`/`head`/`body`).
 *
 * @param {string} source
 * @param {string|Element} [context] context element (name or node); drives the
 *   implied `tbody`/`tr`/`colgroup` wrappers a table fragment needs
 * @returns {DocumentFragment}
 */
export function parseFragment(source, context = '') {
  const name = context instanceof Element ? context.localName : context;
  return /** @type {DocumentFragment} */ (
    new TreeBuilder(source, true, name).parse());
}

installParseFragment(parseFragment);

export { Comment, Document, DocumentFragment, Doctype, Element, Text };
