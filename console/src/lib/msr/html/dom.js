/**
 * A small DOM tree for the HTML parser.
 *
 * The classes model the parts of the browser DOM the compiler's runtime surface
 * needs: documents, elements, text, comments, doctypes and fragments, with
 * tree mutation, attribute access, `textContent`, `innerHTML`/`outerHTML`
 * serialization and the common collection helpers. Selector engines, events,
 * CSS and layout are deliberately out of scope for this first slice.
 */

import { Event, EventTarget } from './events.js';
/**
 * Selector matching needs the DOM constants; the DOM needs the selector
 * functions. Install the engine after both modules are defined so neither
 * module observes a half-initialised namespace.
 * @type {any}
 */
let selectorEngine = null;

/** @param {any} engine */
export function installSelectors(engine) {
  selectorEngine = engine;
}

/** @returns {any} */
function selectors() {
  if (!selectorEngine) throw new Error('DOM: selector engine is not installed');
  return selectorEngine;
}

/**
 * `innerHTML` needs the HTML parser, but the parser needs these classes. The
 * implementation is installed by `parse.js` after both modules are defined so
 * the DOM tree never depends on parser module initialisation order.
 * @type {((source: string, context: any) => any)|null}
 */
let parseFragmentImpl = null;

/** @param {(source: string, context: any) => any} fn */
export function installParseFragment(fn) {
  parseFragmentImpl = fn;
}

/** @param {string} source @param {any} context */
function parseFragment(source, context) {
  if (!parseFragmentImpl) throw new Error('DOM: HTML parser is not installed');
  return parseFragmentImpl(source, context);
}

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;
export const COMMENT_NODE = 8;
export const DOCUMENT_NODE = 9;
export const DOCTYPE_NODE = 10;
export const DOCUMENT_FRAGMENT_NODE = 11;

/** HTML elements with no end tag and no children. */
export const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

/** Elements whose text is serialized without escaping. */
const RAW_TEXT_ELEMENTS = new Set([
  'script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext',
]);

/** @param {string} text */
export function escapeText(text) {
  return text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/** @param {string} text */
export function escapeAttribute(text) {
  return text.replace(/[&"<>]/g, (c) => {
    if (c === '&') return '&amp;';
    if (c === '"') return '&quot;';
    if (c === '<') return '&lt;';
    return '&gt;';
  });
}

export class Node extends EventTarget {
  constructor(nodeType) {
    super();
    /** @type {number} */
    this.nodeType = nodeType;
    /** @type {Node|null} */
    this.parentNode = null;
    /** @type {Node[]} */
    this.childNodes = [];
    /** @type {Document|null} */
    this.ownerDocument = null;
  }

  get firstChild() { return this.childNodes[0] ?? null; }

  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    return index >= 0 ? siblings[index + 1] ?? null : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === ELEMENT_NODE
      ? this.parentNode : null;
  }

  get nextElementSibling() {
    for (let node = this.nextSibling; node; node = node.nextSibling) {
      if (node.nodeType === ELEMENT_NODE) return /** @type {Element} */ (node);
    }
    return null;
  }

  get previousElementSibling() {
    for (let node = this.previousSibling; node; node = node.previousSibling) {
      if (node.nodeType === ELEMENT_NODE) return /** @type {Element} */ (node);
    }
    return null;
  }

  get isConnected() {
    let node = /** @type {Node} */ (this);
    while (node.parentNode) node = node.parentNode;
    return node.nodeType === DOCUMENT_NODE;
  }

  /** @param {Node} node */
  appendChild(node) {
    return this.insertBefore(node, null);
  }

  /**
   * @param {Node} node
   * @param {Node|null} reference
   */
  insertBefore(node, reference) {
    if (!(node instanceof Node)) throw new TypeError('insertBefore expects a Node');
    if (reference && reference.parentNode !== this) {
      throw new Error('insertBefore reference is not a child of this node');
    }
    if (node === reference) return node;
    const index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
      // A fragment inserts its children, not the fragment itself.
      let offset = 0;
      for (const child of [...node.childNodes]) {
        node.removeChild(child);
        this.childNodes.splice(index + offset, 0, child);
        child.parentNode = this;
        child._setOwnerDocument(this._document());
        offset++;
      }
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    node._setOwnerDocument(this._document());
    return node;
  }

  /** @param {Node} node */
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index < 0) throw new Error('removeChild: node is not a child');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  /**
   * @param {Node} node
   * @param {Node} oldNode
   */
  replaceChild(node, oldNode) {
    if (node === oldNode) return oldNode;
    const index = this.childNodes.indexOf(oldNode);
    if (index < 0) throw new Error('replaceChild: node is not a child');
    this.removeChild(oldNode);
    this.insertBefore(node, this.childNodes[index] ?? null);
    return oldNode;
  }

  /** @param {...Node} nodes */
  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  /** @param {...Node} nodes */
  prepend(...nodes) {
    const first = this.firstChild;
    for (const node of nodes) this.insertBefore(node, first);
  }

  /** @param {...Node} nodes */
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    for (const node of nodes) this.appendChild(node);
  }

  /**
   * Insert nodes (or strings as text) before this node.
   * @param {...(Node|string|number)} values
   */
  before(...values) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const node of this._coerceNodes(values)) parent.insertBefore(node, this);
  }

  /**
   * Insert nodes (or strings as text) after this node.
   * @param {...(Node|string|number)} values
   */
  after(...values) {
    const parent = this.parentNode;
    if (!parent) return;
    const reference = this.nextSibling;
    for (const node of this._coerceNodes(values)) parent.insertBefore(node, reference);
  }

  /**
   * Replace this node with the given nodes (or strings as text).
   * @param {...(Node|string|number)} values
   */
  replaceWith(...values) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const node of this._coerceNodes(values)) parent.insertBefore(node, this);
    parent.removeChild(this);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  /**
   * @param {Array<Node|string|number>} values
   * @returns {Node[]}
   */
  _coerceNodes(values) {
    const doc = this._document();
    return values.map((value) => {
      if (value instanceof Node) return value;
      const text = String(value);
      return doc ? doc.createTextNode(text) : new Text(text);
    });
  }

  get childElementCount() {
    return this.children.length;
  }

  /** @returns {Element[]} */
  get children() {
    return this.childNodes.filter((n) => n.nodeType === ELEMENT_NODE);
  }

  get firstElementChild() { return this.children[0] ?? null; }

  get lastElementChild() {
    const children = this.children;
    return children[children.length - 1] ?? null;
  }

  /** @returns {string} */
  get textContent() {
    let out = '';
    for (const child of this.childNodes) {
      if (child.nodeType === TEXT_NODE) out += child.textContent;
      else if (child.nodeType === ELEMENT_NODE ||
        child.nodeType === DOCUMENT_NODE ||
        child.nodeType === DOCUMENT_FRAGMENT_NODE) {
        out += child.textContent;
      }
    }
    return out;
  }

  /** @param {string|null} value */
  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value !== null && value !== '') {
      const doc = this._document();
      this.appendChild(doc ? doc.createTextNode(String(value)) : new Text(String(value)));
    }
  }

  get nodeValue() { return null; }

  set nodeValue(_value) { /* non-character nodes ignore nodeValue */ }

  /** @param {boolean} [deep] @returns {Node} */
  cloneNode(deep = false) {
    const copy = new Node(this.nodeType);
    copy.ownerDocument = this.ownerDocument;
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }

  /** @param {Node} node */
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }

  /** @returns {Document|null} */
  _document() {
    let node = /** @type {Node} */ (this);
    while (node.parentNode) node = node.parentNode;
    return node.nodeType === DOCUMENT_NODE ? /** @type {Document} */ (node) : this.ownerDocument;
  }

  /** @param {Document|null} _doc */
  _setOwnerDocument(_doc) {
    this.ownerDocument = _doc;
    for (const child of this.childNodes) child._setOwnerDocument(_doc);
  }
}

export class Text extends Node {
  /** @param {string} data */
  constructor(data) {
    super(TEXT_NODE);
    /** @type {string} */
    this.data = String(data);
  }

  get nodeName() { return '#text'; }

  get nodeValue() { return this.data; }

  set nodeValue(value) { this.data = String(value ?? ''); }

  get textContent() { return this.data; }

  set textContent(value) { this.data = String(value ?? ''); }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new Text(this.data);
    copy.ownerDocument = this.ownerDocument;
    return copy;
  }
}

export class Comment extends Node {
  /** @param {string} data */
  constructor(data) {
    super(COMMENT_NODE);
    /** @type {string} */
    this.data = String(data);
  }

  get nodeName() { return '#comment'; }

  get nodeValue() { return this.data; }

  set nodeValue(value) { this.data = String(value ?? ''); }

  get textContent() { return this.data; }

  set textContent(value) { this.data = String(value ?? ''); }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new Comment(this.data);
    copy.ownerDocument = this.ownerDocument;
    return copy;
  }
}

export class Doctype extends Node {
  /**
   * @param {string} name
   * @param {string} [publicId]
   * @param {string} [systemId]
   */
  constructor(name, publicId = '', systemId = '') {
    super(DOCTYPE_NODE);
    this.name = String(name);
    this.publicId = String(publicId);
    this.systemId = String(systemId);
  }

  get nodeName() { return this.name; }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new Doctype(this.name, this.publicId, this.systemId);
    copy.ownerDocument = this.ownerDocument;
    return copy;
  }
}

class ClassList {
  /** @param {Element} element */
  constructor(element) {
    this.element = element;
  }

  get value() { return this.element.getAttribute('class') ?? ''; }

  set value(value) { this.element.setAttribute('class', String(value)); }

  _tokens() { return this.value.split(/\s+/).filter(Boolean); }

  /** @param {string} token */
  contains(token) { return this._tokens().includes(token); }

  /** @param {...string} tokens */
  add(...tokens) {
    const list = this._tokens();
    for (const token of tokens) if (!list.includes(token)) list.push(token);
    this.value = list.join(' ');
  }

  /** @param {...string} tokens */
  remove(...tokens) {
    this.value = this._tokens().filter((t) => !tokens.includes(t)).join(' ');
  }

  /**
   * @param {string} token
   * @param {boolean} [force]
   */
  toggle(token, force) {
    const has = this.contains(token);
    if (force === true || (!has && force === undefined)) {
      this.add(token);
      return true;
    }
    if (force === false || has) {
      this.remove(token);
      return false;
    }
    return false;
  }
}

export class Element extends Node {
  /**
   * @param {Document|null} document
   * @param {string} localName
   * @param {string} [namespace]
   */
  constructor(document, localName, namespace = 'html') {
    super(ELEMENT_NODE);
    this.ownerDocument = document;
    /** @type {string} */
    this.localName = String(localName).toLowerCase();
    this.namespaceURI = namespace;
    /** @type {Map<string,string>} */
    this._attributes = new Map();
    this.classList = new ClassList(this);
  }

  get tagName() {
    return this.namespaceURI === 'html' ? this.localName.toUpperCase() : this.localName;
  }

  get nodeName() { return this.tagName; }

  /** @type {Array<{name:string,value:string}>} */
  get attributes() {
    return [...this._attributes].map(([name, value]) => ({ name, value }));
  }

  /** @param {string} name */
  getAttribute(name) {
    return this._attributes.get(String(name).toLowerCase()) ?? null;
  }

  /** @param {string} name */
  hasAttribute(name) {
    return this._attributes.has(String(name).toLowerCase());
  }

  /** @param {string} name @param {string|number|boolean} value */
  setAttribute(name, value) {
    this._attributes.set(String(name).toLowerCase(), String(value));
  }

  /** @param {string} name */
  removeAttribute(name) {
    this._attributes.delete(String(name).toLowerCase());
  }

  /** @returns {string[]} */
  getAttributeNames() {
    return [...this._attributes.keys()];
  }

  hasAttributes() {
    return this._attributes.size > 0;
  }

  /**
   * Add an attribute when absent or remove it when present.
   * @param {string} name
   * @param {boolean} [force]
   * @returns {boolean} whether the attribute is present afterwards
   */
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    if (force === true || (!has && force === undefined)) {
      if (!has) this.setAttribute(name, '');
      return true;
    }
    if (force === false || has) {
      this.removeAttribute(name);
      return false;
    }
    return false;
  }

  get id() { return this.getAttribute('id') ?? ''; }

  set id(value) { this.setAttribute('id', value); }

  get className() { return this.getAttribute('class') ?? ''; }

  set className(value) { this.setAttribute('class', value); }

  get innerHTML() {
    if (isRawTextElement(this)) {
      return this.childNodes.map((child) => (
        child.nodeType === TEXT_NODE ? /** @type {Text} */ (child).data : serializeNode(child)
      )).join('');
    }
    return this.childNodes.map((child) => serializeNode(child)).join('');
  }

  set innerHTML(html) {
    const text = String(html ?? '');
    if (isRawTextElement(this)) {
      this.textContent = text;
      return;
    }
    const fragment = parseFragment(text, this.localName);
    this.replaceChildren(...fragment.childNodes.map((node) => {
      const copy = node.cloneNode(true);
      copy._setOwnerDocument(this._document());
      return copy;
    }));
  }

  get outerHTML() { return serializeNode(this); }

  set outerHTML(html) {
    const parent = this.parentNode;
    if (!parent) return;
    const context = parent.nodeType === ELEMENT_NODE
      ? /** @type {Element} */ (parent).localName : '';
    const fragment = parseFragment(String(html ?? ''), context);
    for (const node of [...fragment.childNodes]) parent.insertBefore(node, this);
    parent.removeChild(this);
  }

  /**
   * @param {string} position
   * @param {Node[]} nodes
   * @returns {boolean} whether the nodes had a valid insertion point
   */
  _insertAdjacent(position, nodes) {
    const where = String(position).toLowerCase();
    if (where === 'beforebegin') {
      const parent = this.parentNode;
      if (!parent) return false;
      for (const node of nodes) parent.insertBefore(node, this);
      return true;
    }
    if (where === 'afterbegin') {
      const reference = this.firstChild;
      for (const node of nodes) this.insertBefore(node, reference);
      return true;
    }
    if (where === 'beforeend') {
      for (const node of nodes) this.appendChild(node);
      return true;
    }
    if (where === 'afterend') {
      const parent = this.parentNode;
      if (!parent) return false;
      const reference = this.nextSibling;
      for (const node of nodes) parent.insertBefore(node, reference);
      return true;
    }
    throw new SyntaxError(`invalid insertAdjacent position "${position}"`);
  }

  /** @param {string} position @param {string} html */
  insertAdjacentHTML(position, html) {
    const fragment = parseFragment(String(html ?? ''), this.localName);
    this._insertAdjacent(position, [...fragment.childNodes]);
  }

  /**
   * @param {string} position
   * @param {Element} element
   * @returns {Element|null}
   */
  insertAdjacentElement(position, element) {
    if (!(element instanceof Node) || element.nodeType !== ELEMENT_NODE) {
      throw new TypeError('insertAdjacentElement expects an Element');
    }
    return this._insertAdjacent(position, [element]) ? element : null;
  }

  /** @param {string} position @param {string} text */
  insertAdjacentText(position, text) {
    const doc = this._document();
    const node = doc ? doc.createTextNode(String(text)) : new Text(String(text));
    this._insertAdjacent(position, [node]);
  }

  /** Dispatch a bubbling, cancelable `click` event. */
  click() {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true, composed: true }));
  }

  /**
   * @param {string} name
   * @returns {Element[]}
   */
  getElementsByTagName(name) {
    /** @type {Element[]} */
    const out = [];
    const wanted = String(name).toLowerCase();
    const visit = (/** @type {Node} */ node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === ELEMENT_NODE) {
          const element = /** @type {Element} */ (child);
          if (wanted === '*' || element.localName === wanted) out.push(element);
          visit(element);
        }
      }
    };
    visit(this);
    return out;
  }

  /**
   * Descendants carrying every whitespace-separated class name.
   * @param {string} names
   * @returns {Element[]}
   */
  getElementsByClassName(names) {
    const wanted = String(names).split(/\s+/).filter(Boolean);
    if (wanted.length === 0) return [];
    return this.getElementsByTagName('*').filter((element) => (
      wanted.every((name) => element.classList.contains(name))
    ));
  }

  /**
   * True when this element matches a selector list.
   * @param {string} selector
   */
  matches(selector) {
    return selectors().matchesSelector(this, selector);
  }

  /**
   * Nearest ancestor-or-self matching a selector, or null.
   * @param {string} selector
   * @returns {Element|null}
   */
  closest(selector) {
    return selectors().closest(this, selector);
  }

  /**
   * First descendant matching a selector, or null.
   * @param {string} selector
   * @returns {Element|null}
   */
  querySelector(selector) {
    return selectors().querySelector(this, selector);
  }

  /**
   * All descendants matching a selector, in document order.
   * @param {string} selector
   * @returns {Element[]}
   */
  querySelectorAll(selector) {
    return selectors().querySelectorAll(this, selector);
  }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new Element(this.ownerDocument, this.localName, this.namespaceURI);
    for (const [name, value] of this._attributes) copy._attributes.set(name, value);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }

  /** @param {Document|null} doc */
  _setOwnerDocument(doc) {
    this.ownerDocument = doc;
    for (const child of this.childNodes) child._setOwnerDocument(doc);
  }
}

export class DocumentFragment extends Node {
  /** @param {Document|null} [document] */
  constructor(document = null) {
    super(DOCUMENT_FRAGMENT_NODE);
    this.ownerDocument = document;
  }

  get nodeName() { return '#document-fragment'; }

  /**
   * First element descendant matching a selector, or null.
   * @param {string} selector
   * @returns {Element|null}
   */
  querySelector(selector) {
    return selectors().querySelector(this, selector);
  }

  /**
   * All element descendants matching a selector, in document order.
   * @param {string} selector
   * @returns {Element[]}
   */
  querySelectorAll(selector) {
    return selectors().querySelectorAll(this, selector);
  }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new DocumentFragment(this.ownerDocument);
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
}

export class Document extends Node {
  /** @param {string} [contentType] */
  constructor(contentType = 'text/html') {
    super(DOCUMENT_NODE);
    this.ownerDocument = null;
    this.contentType = contentType;
  }

  get nodeName() { return '#document'; }

  get documentElement() {
    return this.children.find((element) => element.localName === 'html') ?? null;
  }

  get doctype() {
    return /** @type {Doctype|null} */ (
      this.childNodes.find((node) => node.nodeType === DOCTYPE_NODE) ?? null);
  }

  get head() {
    const root = this.documentElement;
    return root ? root.children.find((e) => e.localName === 'head') ?? null : null;
  }

  get body() {
    const root = this.documentElement;
    return root ? root.children.find((e) => e.localName === 'body') ?? null : null;
  }

  /** @param {string} name @returns {Element} */
  createElement(name) {
    return new Element(this, name);
  }

  /** @param {string} name @returns {Element} */
  createElementNS(namespace, name) {
    return new Element(this, name, String(namespace));
  }

  /** @param {string} data @returns {Text} */
  createTextNode(data) {
    const node = new Text(data);
    node.ownerDocument = this;
    return node;
  }

  /** @param {string} data @returns {Comment} */
  createComment(data) {
    const node = new Comment(data);
    node.ownerDocument = this;
    return node;
  }

  /** @returns {DocumentFragment} */
  createDocumentFragment() {
    return new DocumentFragment(this);
  }

  /** @param {string} id @returns {Element|null} */
  getElementById(id) {
    const wanted = String(id);
    let found = /** @type {Element|null} */ (null);
    const visit = (/** @type {Node} */ node) => {
      if (found) return;
      for (const child of node.childNodes) {
        if (child.nodeType === ELEMENT_NODE) {
          const element = /** @type {Element} */ (child);
          if (element.id === wanted) {
            found = element;
            return;
          }
          visit(element);
        }
      }
    };
    visit(this);
    return found;
  }

  /** @param {string} name @returns {Element[]} */
  getElementsByTagName(name) {
    const root = this.documentElement;
    if (!root) return [];
    const wanted = String(name).toLowerCase();
    const out = wanted === '*' || wanted === 'html' ? [root] : [];
    out.push(...root.getElementsByTagName(name));
    return out;
  }

  /**
   * Elements carrying every whitespace-separated class name.
   * @param {string} names
   * @returns {Element[]}
   */
  getElementsByClassName(names) {
    const root = this.documentElement;
    if (!root) return [];
    const wanted = String(names).split(/\s+/).filter(Boolean);
    const out = wanted.length > 0 && wanted.every((name) => root.classList.contains(name))
      ? [root] : [];
    out.push(...root.getElementsByClassName(names));
    return out;
  }

  /**
   * First element in the tree matching a selector, or null.
   * @param {string} selector
   * @returns {Element|null}
   */
  querySelector(selector) {
    return selectors().querySelector(this, selector);
  }

  /**
   * All elements in the tree matching a selector, in document order.
   * @param {string} selector
   * @returns {Element[]}
   */
  querySelectorAll(selector) {
    return selectors().querySelectorAll(this, selector);
  }

  get title() {
    const head = this.head;
    if (!head) return '';
    const element = head.children.find((e) => e.localName === 'title');
    return element ? element.textContent : '';
  }

  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new Document(this.contentType);
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }

  /** @param {string} value */
  set title(value) {
    let head = this.head;
    if (!head) {
      const root = this.documentElement;
      if (!root) return;
      head = this.createElement('head');
      root.insertBefore(head, root.firstChild);
    }
    let element = head.children.find((e) => e.localName === 'title');
    if (!element) {
      element = this.createElement('title');
      head.appendChild(element);
    }
    element.textContent = value;
  }
}

/**
 * Serialize one node and its subtree as HTML.
 * @param {Node} node
 * @returns {string}
 */
export function serializeNode(node) {
  switch (node.nodeType) {
    case TEXT_NODE:
      return escapeText(/** @type {Text} */ (node).data);
    case COMMENT_NODE:
      return `<!--${/** @type {Comment} */ (node).data}-->`;
    case DOCTYPE_NODE: {
      const doctype = /** @type {Doctype} */ (node);
      if (doctype.publicId) {
        return `<!DOCTYPE ${doctype.name} PUBLIC "${doctype.publicId}"` +
          `${doctype.systemId ? ` "${doctype.systemId}"` : ''}>`;
      }
      if (doctype.systemId) {
        return `<!DOCTYPE ${doctype.name} SYSTEM "${doctype.systemId}">`;
      }
      return `<!DOCTYPE ${doctype.name}>`;
    }
    case ELEMENT_NODE: {
      const element = /** @type {Element} */ (node);
      let out = `<${element.localName}`;
      for (const [name, value] of element._attributes) {
        out += ` ${name}="${escapeAttribute(value)}"`;
      }
      out += '>';
      if (VOID_ELEMENTS.has(element.localName)) return out;
      out += element.innerHTML;
      return `${out}</${element.localName}>`;
    }
    case DOCUMENT_FRAGMENT_NODE:
      return node.childNodes.map((child) => serializeNode(child)).join('');
    case DOCUMENT_NODE:
      return node.childNodes.map((child) => serializeNode(child)).join('');
    default:
      return '';
  }
}

/** True when an element's text is raw (not escaped when serialized). */
export function isRawTextElement(element) {
  return element.nodeType === ELEMENT_NODE &&
    RAW_TEXT_ELEMENTS.has(/** @type {Element} */ (element).localName);
}
