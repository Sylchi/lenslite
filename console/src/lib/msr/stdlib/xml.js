/**
 * Small, namespace-aware XML parser.
 *
 * This is deliberately not the HTML parser in `lib/html/`: XML is
 * case-sensitive, every attribute is significant and namespace prefixes must be
 * preserved (`android:name` is not the unqualified attribute `name`). The
 * parser keeps raw prefixes, resolved namespace URIs, attribute order and
 * source lines, which is what both the Android binary-XML encoder and the
 * WebDAV/CardDAV client need.
 *
 * It is not a validating parser: no DTD, no entity declarations, no external
 * entities. Only the five predefined entities and numeric character
 * references are decoded.
 */

export class XmlError extends Error {
  /** @param {string} message @param {{line?: number, column?: number, path?: string}} [info] */
  constructor(message, info = {}) {
    const where = info.path ? `${info.path}:` : '';
    const line = info.line === undefined ? '' : `${info.line}`;
    const column = info.column === undefined ? '' : `:${info.column}`;
    super(`${where}${line}${column}${line ? ': ' : ''}${message}`);
    this.name = 'XmlError';
    this.line = info.line;
    this.column = info.column;
    this.path = info.path;
  }
}

const NAME_START = /[A-Za-z_:\u00c0-\uffff]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-\u00b7\u00c0-\uffff]/;

const ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
});

/**
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function decodeEntities(text, start, end) {
  let out = '';
  let i = start;
  while (i < end) {
    const c = text[i];
    if (c !== '&') {
      out += c;
      i++;
      continue;
    }
    const semi = text.indexOf(';', i + 1);
    if (semi === -1 || semi > end) throw new Error('unterminated entity reference');
    const body = text.slice(i + 1, semi);
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (!Number.isFinite(code)) throw new Error(`invalid entity &${body};`);
      out += String.fromCodePoint(code);
    } else if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code)) throw new Error(`invalid entity &${body};`);
      out += String.fromCodePoint(code);
    } else if (Object.prototype.hasOwnProperty.call(ENTITIES, body)) {
      out += ENTITIES[body];
    } else {
      throw new Error(`unknown entity &${body};`);
    }
    i = semi + 1;
  }
  return out;
}

/**
 * @typedef {Object} XmlAttribute
 * @property {string} name      raw qualified name (`android:name`)
 * @property {string} prefix
 * @property {string} localName
 * @property {string|null} ns   resolved namespace URI
 * @property {string} value
 * @property {number} line
 */

/**
 * @typedef {Object} XmlNode
 * @property {'element'|'text'|'comment'|'cdata'} type
 * @property {string} [name]
 * @property {string} [prefix]
 * @property {string} [localName]
 * @property {string|null} [ns]
 * @property {XmlAttribute[]} [attributes]
 * @property {XmlNode[]} [children]
 * @property {string} [value]
 * @property {number} line
 */

/**
 * @param {string} source
 * @param {{path?: string}} [opts]
 * @returns {{declaration: Object|null, children: XmlNode[]}}
 */
export function parseXml(source, opts = {}) {
  const text = String(source).replace(/\r\n?/g, '\n');
  const path = opts.path;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const newlines = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === '\n') newlines.push(k + 1);

  /** @param {number} index */
  function lineAt(index) {
    let lo = 0;
    let hi = newlines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (newlines[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  /** @param {string} message @param {number} [at] */
  function fail(message, at = i) {
    throw new XmlError(message, {
      path, line: lineAt(at), column: at - newlines[lineAt(at) - 1] + 1,
    });
  }

  /** @param {number} at */
  function advanceTo(at) {
    for (let k = i; k < at; k++) {
      if (text[k] === '\n') {
        line++;
        lineStart = k + 1;
      }
    }
    i = at;
  }

  function readName() {
    const start = i;
    if (i >= text.length || !NAME_START.test(text[i])) fail('expected an XML name');
    i++;
    while (i < text.length && NAME_CHAR.test(text[i])) i++;
    return text.slice(start, i);
  }

  function skipSpace() {
    while (i < text.length && /\s/.test(text[i])) {
      if (text[i] === '\n') {
        line++;
        lineStart = i + 1;
      }
      i++;
    }
  }

  /** @type {XmlNode[]} */
  const rootChildren = [];
  /** @type {{node: XmlNode, namespaces: Map<string,string>}[]} */
  const stack = [];
  let declaration = null;

  /** @param {XmlNode} node */
  function append(node) {
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else rootChildren.push(node);
  }

  while (i < text.length) {
    if (text[i] !== '<') {
      const start = i;
      while (i < text.length && text[i] !== '<') i++;
      const raw = text.slice(start, i);
      let value;
      try {
        value = decodeEntities(raw, 0, raw.length);
      } catch (error) {
        fail(error.message, start);
      }
      if (value) append({ type: 'text', value, line: lineAt(start) });
      continue;
    }

    const nodeStart = i;
    const nodeLine = lineAt(i);
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end === -1) fail('unterminated XML declaration');
      const body = text.slice(i + 2, end).trim();
      if (body.toLowerCase().startsWith('xml')) declaration = { body };
      advanceTo(end + 2);
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) fail('unterminated XML comment');
      append({ type: 'comment', value: text.slice(i + 4, end), line: nodeLine });
      advanceTo(end + 3);
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end === -1) fail('unterminated CDATA section');
      append({ type: 'cdata', value: text.slice(i + 9, end), line: nodeLine });
      advanceTo(end + 3);
      continue;
    }
    if (text.startsWith('<!', i)) {
      const end = text.indexOf('>', i + 2);
      if (end === -1) fail('unterminated declaration');
      advanceTo(end + 1);
      continue;
    }
    if (text.startsWith('</', i)) {
      advanceTo(i + 2);
      const name = readName();
      skipSpace();
      if (text[i] !== '>') fail(`expected '>' to close </${name}>`);
      advanceTo(i + 1);
      if (stack.length === 0) fail(`unexpected closing tag </${name}>`, nodeStart);
      const open = stack.pop();
      if (open.node.name !== name) {
        fail(`closing tag </${name}> does not match <${open.node.name}>`, nodeStart);
      }
      continue;
    }

    // Start tag.
    advanceTo(i + 1);
    const name = readName();
    const parentNamespaces = stack.length
      ? new Map(stack[stack.length - 1].namespaces) : new Map();
    /** @type {XmlAttribute[]} */
    const attributes = [];
    let selfClosing = false;
    for (;;) {
      skipSpace();
      if (i >= text.length) fail(`unterminated start tag <${name}>`, nodeStart);
      if (text.startsWith('/>', i)) {
        advanceTo(i + 2);
        selfClosing = true;
        break;
      }
      if (text[i] === '>') {
        advanceTo(i + 1);
        break;
      }
      const attrLine = lineAt(i);
      const attrName = readName();
      skipSpace();
      if (text[i] !== '=') fail(`expected '=' after attribute ${attrName}`);
      advanceTo(i + 1);
      skipSpace();
      const quote = text[i];
      if (quote !== '"' && quote !== "'") fail(`expected a quoted value for ${attrName}`);
      const valueStart = i + 1;
      const valueEnd = text.indexOf(quote, valueStart);
      if (valueEnd === -1) fail(`unterminated value for ${attrName}`);
      let value;
      try {
        value = decodeEntities(text, valueStart, valueEnd);
      } catch (error) {
        fail(error.message, valueStart);
      }
      advanceTo(valueEnd + 1);

      let prefix = '';
      let localName = attrName;
      const colon = attrName.indexOf(':');
      if (colon !== -1) {
        prefix = attrName.slice(0, colon);
        localName = attrName.slice(colon + 1);
      }
      if (prefix === 'xmlns') {
        parentNamespaces.set(localName, value);
        continue;
      }
      if (attrName === 'xmlns') {
        parentNamespaces.set('', value);
        continue;
      }
      attributes.push({ name: attrName, prefix, localName, ns: null, value, line: attrLine });
    }

    let prefix = '';
    let localName = name;
    const colon = name.indexOf(':');
    if (colon !== -1) {
      prefix = name.slice(0, colon);
      localName = name.slice(colon + 1);
    }
    if (prefix && !parentNamespaces.has(prefix)) {
      fail(`unbound namespace prefix "${prefix}"`, nodeStart);
    }
    const ns = parentNamespaces.get(prefix) ?? null;
    for (const attribute of attributes) {
      if (attribute.prefix) {
        if (!parentNamespaces.has(attribute.prefix)) {
          fail(`unbound namespace prefix "${attribute.prefix}"`, nodeStart);
        }
        attribute.ns = parentNamespaces.get(attribute.prefix) ?? null;
      }
    }

    /** @type {XmlNode} */
    const element = {
      type: 'element', name, prefix, localName, ns, attributes, children: [],
      line: nodeLine,
    };
    append(element);
    if (!selfClosing) stack.push({ node: element, namespaces: parentNamespaces });
  }

  if (stack.length) {
    fail(`unclosed element <${stack[stack.length - 1].node.name}>`);
  }
  return { declaration, children: rootChildren };
}

/** @param {XmlNode} node @param {(node: XmlNode) => void} visit */
export function walkXml(node, visit) {
  visit(node);
  for (const child of node.children || []) walkXml(child, visit);
}

/** @param {XmlNode} node */
export function textContent(node) {
  let out = '';
  for (const child of node.children || []) {
    if (child.type === 'text' || child.type === 'cdata') out += child.value;
    else if (child.type === 'element') out += textContent(child);
  }
  return out;
}

/** @param {XmlNode} node @param {string} name @returns {XmlAttribute|undefined} */
export function attribute(node, name) {
  return (node.attributes || []).find((attr) => attr.name === name);
}

/** @param {XmlNode} node @param {string} ns @param {string} localName @returns {XmlAttribute|undefined} */
export function namespacedAttribute(node, ns, localName) {
  return (node.attributes || []).find((attr) => attr.ns === ns && attr.localName === localName);
}
