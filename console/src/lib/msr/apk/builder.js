/**
 * APK project linker.
 *
 * `buildApk` takes an in-memory project (`AndroidManifest.xml`, `res/**`,
 * `assets/**`, optional `classes.dex`/`lib/**`) and produces an unsigned APK
 * ZIP. It compiles value resources into `resources.arsc`, compiles manifest and
 * XML resources into binary XML, interns `@+id` declarations, and stores
 * `resources.arsc` and native libraries aligned the way `zipalign` expects.
 *
 * The input is a `Map<string, string|Uint8Array>` so the linker has no
 * filesystem dependency; the `aapt` CLI adapter reads a directory into that
 * map. Resources whose semantics are not implemented (private framework
 * resources, non-XML values files, malformed qualifiers) fail with a path and
 * line instead of being dropped or emitted as stubs.
 */

import { ANDROID_NS, androidAttrId } from './android-attrs.js';
import { androidAttrEnum, androidAttrFormat } from './android-attr-formats.js';
import { androidResourceId } from './android-resources.js';
import { encodeAxml } from './axml.js';
import {
  ArscError, assignResourceIds, configKey, encodeResourceTable,
  parseResourceConfig,
} from './arsc.js';
import {
  attribute, parseXml, textContent, walkXml, XmlError,
} from './xml.js';
import { toBytes } from '../stdlib/bytes.js';
import { writeZip } from '../stdlib/zip.js';

export class ApkBuildError extends Error {
  /**
   * @param {string} message
   * @param {{path?: string, line?: number, cause?: unknown}} [info]
   */
  constructor(message, info = {}) {
    const where = info.path ? `${info.path}:` : '';
    super(`${where}${info.line === undefined ? '' : `${info.line}: `}${message}`);
    this.name = 'ApkBuildError';
    this.path = info.path;
    this.line = info.line;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

/** Resource XML file types that aapt compiles to binary XML. */
const COMPILED_XML_TYPES = new Set([
  'layout', 'menu', 'drawable', 'anim', 'animator', 'xml', 'navigation',
  'transition', 'font', 'interpolator',
]);

/** Internal ResTable_map names used by attribute metadata. */
const ATTR_TYPE = 0x01000000;
const ATTR_MIN = 0x01000001;
const ATTR_MAX = 0x01000002;
const ATTR_L10N = 0x01000003;
const ATTR_OTHER = 0x01000004;
const ATTR_ZERO = 0x01000005;
const ATTR_ONE = 0x01000006;
const ATTR_TWO = 0x01000007;
const ATTR_FEW = 0x01000008;
const ATTR_MANY = 0x01000009;

const PLURAL_NAMES = Object.freeze({
  other: ATTR_OTHER,
  zero: ATTR_ZERO,
  one: ATTR_ONE,
  two: ATTR_TWO,
  few: ATTR_FEW,
  many: ATTR_MANY,
});

const ATTR_FORMAT_FLAGS = Object.freeze({
  reference: 1 << 0,
  string: 1 << 1,
  integer: 1 << 2,
  boolean: 1 << 3,
  color: 1 << 4,
  float: 1 << 5,
  dimension: 1 << 6,
  fraction: 1 << 7,
  enum: 1 << 16,
  flags: 1 << 17,
});

/** @param {string} path @returns {string} */
function normalizePath(path) {
  const text = String(path).replace(/\\/g, '/').replace(/^\.\//, '');
  if (text.startsWith('/') || /^[A-Za-z]:\//.test(text)) {
    throw new ApkBuildError(`project paths must be relative: ${path}`, { path: String(path) });
  }
  const parts = text.split('/');
  if (parts.some((part) => part === '..')) {
    throw new ApkBuildError(`project path escapes the project directory: ${path}`,
      { path: String(path) });
  }
  return parts.filter((part) => part !== '').join('/');
}

/**
 * Normalize the project input into a Map of normalized path -> bytes.
 * @param {Map<string, string|Uint8Array|ArrayBuffer|ArrayBufferView>|Iterable<[string, any]>} input
 * @returns {Map<string, Uint8Array>}
 */
export function normalizeProject(input) {
  const source = input instanceof Map ? input : new Map(input);
  const files = new Map();
  for (const [rawPath, value] of source) {
    const path = normalizePath(rawPath);
    if (!path) continue;
    if (files.has(path)) throw new ApkBuildError(`duplicate project file ${path}`, { path });
    files.set(path, typeof value === 'string' ? new TextEncoder().encode(value) : toBytes(value));
  }
  return files;
}

/** @param {Uint8Array} bytes @returns {string} */
function decodeText(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

/** @param {Uint8Array} bytes @returns {boolean} */
function looksLikeXml(bytes) {
  let index = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) index = 3;
  while (index < bytes.length && (bytes[index] === 0x20 || bytes[index] === 0x09 ||
    bytes[index] === 0x0a || bytes[index] === 0x0d)) index++;
  return bytes[index] === 0x3c; // '<'
}

/** @param {string} name @param {string} path @returns {string} */
function validateResourceName(name, path) {
  const text = String(name || '');
  if (!/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(text)) {
    throw new ApkBuildError(`invalid resource name "${name}"`, { path });
  }
  return text;
}

/** @param {string} text @param {string} path @param {number} line @returns {string} */
function stringValue(text, path, line) {
  let value = text;
  // AAPT trims unquoted string resources; a fully quoted value keeps its
  // whitespace and loses the quotes.
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  } else {
    value = value.trim();
  }
  value = value.replace(/\\(['"\\])/g, '$1');
  void path;
  void line;
  return value;
}

/**
 * Parse a resource value from source text.
 * @param {string} raw
 * @param {string} path
 * @param {number} line
 * @returns {import('./arsc.js').ResourceValue}
 */
function parseValueText(raw, path, line) {
  const text = String(raw).trim();
  if (text === '') return { type: 'string', value: '' };
  if (text === '@null') return { type: 'null' };
  if (text === '@empty') return { type: 'null', value: 'empty' };
  if (text.startsWith('@')) {
    return parseReference(text.slice(1), path, line);
  }
  if (text.startsWith('?')) {
    const body = text.slice(1);
    const match = /^(?:([A-Za-z0-9_.]+):)?(?:attr\/)?([A-Za-z0-9_.]+)$/.exec(body);
    if (!match) throw new ApkBuildError(`invalid theme attribute "${text}"`, { path, line });
    const packageName = match[1];
    const name = match[2];
    if (packageName === 'android') {
      const id = androidAttrId(name);
      if (id === undefined) {
        throw new ApkBuildError(`unknown framework attribute "android:${name}"`, { path, line });
      }
      return { type: 'attribute', id };
    }
    return { type: 'attribute', id: `attr/${name}` };
  }
  if (text.startsWith('#')) return { type: 'color', value: text };
  if (text === 'true' || text === 'false') return { type: 'bool', value: text === 'true' };
  if (/^[-+]?0x[0-9a-fA-F]+$/.test(text)) {
    return { type: 'hex', value: Number.parseInt(text, 16) >>> 0 };
  }
  if (/^[-+]?\d+$/.test(text)) return { type: 'int', value: Number.parseInt(text, 10) | 0 };
  let match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)(dp|dip|sp|px|pt|in|mm)$/.exec(text);
  if (match) {
    return {
      type: 'dimension', value: Number(match[1]),
      unit: match[2] === 'dip' ? 'dp' : match[2],
    };
  }
  match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(%p|%)$/.exec(text);
  if (match) {
    return { type: 'fraction', value: Number(match[1]), unit: match[2] };
  }
  if (/^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) {
    return { type: 'float', value: Number(text) };
  }
  return { type: 'string', value: text };
}

/** @param {string} body @param {string} path @param {number} line */
function parseReference(body, path, line) {
  const match = /^(?:([A-Za-z0-9_.]+):)?([A-Za-z0-9_]+)\/(.+)$/.exec(body);
  if (!match) throw new ApkBuildError(`invalid resource reference "@${body}"`, { path, line });
  const packageName = match[1];
  const type = match[2];
  const name = match[3];
  if (packageName === 'android') {
    const id = androidResourceId(type, name);
    if (id === undefined) {
      throw new ApkBuildError(`unknown framework resource "@android:${type}/${name}"`,
        { path, line });
    }
    return { type: 'reference', id };
  }
  if (packageName) {
    throw new ApkBuildError(
      `package-qualified resource references are not supported: "@${packageName}:${type}/${name}"`,
      { path, line });
  }
  return { type: 'reference', id: `${type}/${name}` };
}

/**
 * @typedef {Object} CollectedResource
 * @property {string} type
 * @property {string} name
 * @property {object} config
 * @property {import('./arsc.js').ResourceValue} value
 * @property {string} path
 * @property {number} line
 */

/**
 * @typedef {Object} FileResource
 * @property {string} type
 * @property {string} name
 * @property {object} config
 * @property {string} path
 * @property {string} archivePath
 * @property {Uint8Array} data
 * @property {boolean} compiledXml
 */

/**
 * Parse an Android `res/values*` XML file.
 *
 * @param {import('./xml.js').XmlNode} document
 * @param {string} path
 * @param {object} config
 * @param {CollectedResource[]} out
 * @param {Set<string>} idNames
 * @param {Map<string, {explicit: string|undefined, node: import('./xml.js').XmlNode}>} styles
 * @param {Map<string, number>} attrFormats app attribute name -> format mask
 * @param {Map<string, Record<string, number>>} attrEnums app attribute name -> enum map
 */
function parseValuesDocument(document, path, config, out, idNames, styles, attrFormats, attrEnums) {
  const root = (document.children || []).find((node) => node.type === 'element');
  if (!root || root.localName !== 'resources') {
    throw new ApkBuildError('a values file must have a <resources> root element', {
      path, line: root ? root.line : undefined,
    });
  }
  const fail = (message, node) => {
    throw new ApkBuildError(message, { path, line: node && node.line });
  };
  const add = (type, name, value, node) => {
    if (!name) fail(`<${node.localName}> is missing a name`, node);
    out.push({
      type, name: validateResourceName(name, path), config, value,
      path, line: node.line,
    });
  };

  for (const node of root.children || []) {
    if (node.type !== 'element') continue;
    const nameAttr = attribute(node, 'name');
    const name = nameAttr ? nameAttr.value : undefined;
    switch (node.localName) {
      case 'string':
        add('string', name, { type: 'string', value: stringValue(textContent(node), path, node.line) }, node);
        break;
      case 'color':
        add('color', name, parseValueText(textContent(node), path, node.line), node);
        break;
      case 'dimen':
        add('dimen', name, parseValueText(textContent(node), path, node.line), node);
        break;
      case 'bool':
        add('bool', name, parseValueText(textContent(node), path, node.line), node);
        break;
      case 'integer':
        add('integer', name, parseValueText(textContent(node), path, node.line), node);
        break;
      case 'fraction':
        add('fraction', name, parseValueText(textContent(node), path, node.line), node);
        break;
      case 'item': {
        const type = attribute(node, 'type');
        if (!type) fail('<item> is missing a type attribute', node);
        if (type.value === 'id') {
          idNames.add(validateResourceName(name, path));
          add('id', name, { type: 'bool', value: false }, node);
        } else {
          add(type.value, name, parseValueText(textContent(node), path, node.line), node);
        }
        break;
      }
      case 'style': {
        const parentAttr = attribute(node, 'parent');
        const explicit = parentAttr ? styleParent(parentAttr.value, path, node.line) : undefined;
        const entries = [];
        for (const child of node.children || []) {
          if (child.type !== 'element' || child.localName !== 'item') continue;
          const itemName = attribute(child, 'name');
          if (!itemName) fail('<item> in <style> is missing a name', child);
          const rawValue = textContent(child);
          entries.push({
            name: attributeKey(itemName.value, path, child.line),
            value: coerceAttributeValue(
              parseValueText(rawValue, path, child.line), rawValue, itemName.value,
              attrFormats, attrEnums, path, child.line),
          });
        }
        add('style', name, { type: 'bag', bag: { parent: explicit, entries } }, node);
        styles.set(`style/${name}`, { explicit });
        break;
      }
      case 'attr': {
        parseAttr(node, path, config, out, idNames, attrFormats, attrEnums);
        break;
      }
      case 'declare-styleable': {
        for (const child of node.children || []) {
          if (child.type === 'element' && child.localName === 'attr') {
            parseAttr(child, path, config, out, idNames, attrFormats, attrEnums);
          }
        }
        break;
      }
      case 'string-array':
      case 'integer-array':
      case 'array': {
        const entries = [];
        let index = 0;
        for (const child of node.children || []) {
          if (child.type !== 'element' || child.localName !== 'item') continue;
          const text = textContent(child);
          const value = node.localName === 'string-array'
            ? { type: 'string', value: stringValue(text, path, child.line) }
            : node.localName === 'integer-array'
              ? { type: 'int', value: Number.parseInt(text.trim(), 10) | 0 }
              : parseValueText(text, path, child.line);
          entries.push({ name: 0x01000000 + index + 1, value });
          index++;
        }
        add('array', name, { type: 'bag', bag: { entries } }, node);
        break;
      }
      case 'plurals': {
        const entries = [];
        for (const child of node.children || []) {
          if (child.type !== 'element' || child.localName !== 'item') continue;
          const quantity = attribute(child, 'quantity');
          const key = quantity ? PLURAL_NAMES[quantity.value] : undefined;
          if (key === undefined) fail(`invalid plural quantity "${quantity ? quantity.value : ''}"`, child);
          entries.push({
            name: key,
            value: { type: 'string', value: stringValue(textContent(child), path, child.line) },
          });
        }
        add('plurals', name, { type: 'bag', bag: { entries } }, node);
        break;
      }
      case 'public':
      case 'java-symbol':
      case 'add-resource':
        // Linker metadata, not runtime resources.
        break;
      default:
        fail(`unsupported values element <${node.localName}>`, node);
    }
  }
}

/**
 * @param {import('./xml.js').XmlNode} node
 * @param {string} path
 * @param {object} config
 * @param {CollectedResource[]} out
 * @param {Set<string>} idNames
 * @param {Map<string, number>} attrFormats
 * @param {Map<string, Record<string, number>>} attrEnums
 */
function parseAttr(node, path, config, out, idNames, attrFormats, attrEnums) {
  const nameAttr = attribute(node, 'name');
  if (!nameAttr) throw new ApkBuildError('<attr> is missing a name', { path, line: node.line });
  const name = validateResourceName(nameAttr.value, path);
  const entries = [];
  const format = attribute(node, 'format');
  let formatValue = 0;
  if (format) {
    for (const part of format.value.split('|')) {
      const flag = ATTR_FORMAT_FLAGS[part.trim()];
      if (flag === undefined) {
        throw new ApkBuildError(`unknown attribute format "${part.trim()}"`,
          { path, line: node.line });
      }
      formatValue |= flag;
    }
  }
  for (const child of node.children || []) {
    if (child.type !== 'element') continue;
    if (child.localName === 'enum' || child.localName === 'flag') {
      const enumName = attribute(child, 'name');
      const enumValue = attribute(child, 'value');
      if (!enumName || !enumValue) {
        throw new ApkBuildError(`<${child.localName}> needs name and value`,
          { path, line: child.line });
      }
      idNames.add(validateResourceName(enumName.value, path));
      entries.push({
        name: `id/${enumName.value}`,
        value: parseValueText(enumValue.value, path, child.line),
      });
      formatValue |= child.localName === 'enum' ? ATTR_FORMAT_FLAGS.enum : ATTR_FORMAT_FLAGS.flags;
      const numeric = Number(enumValue.value);
      if (!Number.isFinite(numeric)) {
        throw new ApkBuildError(
          `invalid ${child.localName} value "${enumValue.value}" for attribute "${name}"`,
          { path, line: child.line });
      }
      const map = attrEnums.get(name) || {};
      map[enumName.value] = numeric | 0;
      attrEnums.set(name, map);
    }
  }
  if (formatValue) {
    attrFormats.set(name, (attrFormats.get(name) || 0) | formatValue);
  }
  if (formatValue) entries.unshift({ name: ATTR_TYPE, value: { type: 'int', value: formatValue } });
  const min = attribute(node, 'min');
  if (min) entries.push({ name: ATTR_MIN, value: parseValueText(min.value, path, node.line) });
  const max = attribute(node, 'max');
  if (max) entries.push({ name: ATTR_MAX, value: parseValueText(max.value, path, node.line) });
  const localization = attribute(node, 'localization');
  if (localization) {
    const value = localization.value === 'suggested' ? 1 : localization.value === 'none' ? 0 : -1;
    if (value < 0) {
      throw new ApkBuildError(`unknown localization "${localization.value}"`,
        { path, line: node.line });
    }
    entries.push({ name: ATTR_L10N, value: { type: 'int', value } });
  }
  out.push({
    type: 'attr', name, config, path, line: node.line,
    value: { type: 'bag', bag: { entries } },
  });
}

/** @param {number} format @returns {string} */
function coverFormatDescription(format) {
  return Object.entries(ATTR_FORMAT_FLAGS)
    .filter(([, bit]) => (format & bit) !== 0)
    .map(([name]) => name)
    .join('|') || 'unknown';
}

/**
 * Type a style item value according to the target attribute's declared format.
 * aapt does this at link time: `android:orientation="vertical"` is an enum,
 * `android:versionName="1.2"` is a string even though it looks like a float.
 *
 * @param {import('./arsc.js').ResourceValue} value
 * @param {string} rawValue
 * @param {string} nameText attribute name as written (`android:x` or `x`)
 * @param {Map<string, number>} attrFormats
 * @param {Map<string, Record<string, number>>} attrEnums
 * @param {string} path
 * @param {number} line
 * @returns {import('./arsc.js').ResourceValue}
 */
function coerceAttributeValue(value, rawValue, nameText, attrFormats, attrEnums, path, line) {
  let format;
  let enums;
  if (nameText.startsWith('android:')) {
    const name = nameText.slice(8);
    format = androidAttrFormat(name);
    enums = androidAttrEnum(name);
  } else if (!nameText.includes(':')) {
    const name = nameText.replace(/^attr\//, '');
    format = attrFormats.get(name);
    enums = attrEnums.get(name);
  }
  if (format === undefined) return value;
  const text = String(rawValue).trim();
  const has = (bit) => (format & bit) !== 0;
  const fail = () => {
    throw new ApkBuildError(
      `value "${text}" is not valid for attribute "${nameText}" ` +
      `(${coverFormatDescription(format)})`, { path, line });
  };
  const hasName = (key) => enums !== undefined &&
    Object.prototype.hasOwnProperty.call(enums, key);

  if (value.type === 'string') {
    if (enums && (has(ATTR_FORMAT_FLAGS.enum) || has(ATTR_FORMAT_FLAGS.flags))) {
      if (hasName(text)) return { type: 'int', value: enums[text] | 0 };
      if (has(ATTR_FORMAT_FLAGS.flags) && text.includes('|')) {
        let bits = 0;
        let ok = true;
        for (const part of text.split('|')) {
          const key = part.trim();
          if (!hasName(key)) { ok = false; break; }
          bits |= enums[key];
        }
        if (ok) return { type: 'int', value: bits | 0 };
      }
    }
    if (has(ATTR_FORMAT_FLAGS.boolean) && (text === 'true' || text === 'false')) {
      return { type: 'bool', value: text === 'true' };
    }
    if (has(ATTR_FORMAT_FLAGS.integer) && /^[-+]?(?:\d+|0x[0-9a-fA-F]+)$/.test(text)) {
      return { type: 'int', value: Number(text) | 0 };
    }
    if (has(ATTR_FORMAT_FLAGS.color) && text.startsWith('#')) {
      return { type: 'color', value: text };
    }
    if (has(ATTR_FORMAT_FLAGS.float) &&
      /^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) {
      return { type: 'float', value: Number(text) };
    }
    if (has(ATTR_FORMAT_FLAGS.dimension)) {
      const match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(dp|dip|sp|px|pt|in|mm)$/.exec(text);
      if (match) {
        return {
          type: 'dimension', value: Number(match[1]),
          unit: match[2] === 'dip' ? 'dp' : match[2],
        };
      }
    }
    if (has(ATTR_FORMAT_FLAGS.fraction)) {
      const match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(%p|%)$/.exec(text);
      if (match) return { type: 'fraction', value: Number(match[1]), unit: match[2] };
    }
    if (has(ATTR_FORMAT_FLAGS.string)) return value;
    return fail();
  }

  if (value.type === 'reference' || value.type === 'attribute' || value.type === 'null') {
    return value;
  }

  // A declared string format wins over the lexical shape of the value.
  if (has(ATTR_FORMAT_FLAGS.string) &&
    ['int', 'hex', 'float', 'bool', 'dimension', 'fraction', 'color'].includes(value.type)) {
    return { type: 'string', value: text };
  }
  return value;
}

/** @param {string} name @param {string} path @param {number} line @returns {number|string} */
function attributeKey(name, path, line) {
  const text = String(name);
  if (text.startsWith('android:')) {
    const id = androidAttrId(text.slice(8));
    if (id === undefined) {
      throw new ApkBuildError(`unknown framework attribute "${text}"`, { path, line });
    }
    return id;
  }
  if (text.includes(':')) {
    throw new ApkBuildError(`unsupported attribute namespace in "${text}"`, { path, line });
  }
  return `attr/${text}`;
}

/** @param {string} parent @param {string} path @param {number} line @returns {number|string|undefined} */
function styleParent(parent, path, line) {
  const text = String(parent).trim();
  if (text === '') return undefined;
  if (text.startsWith('@')) {
    const body = text.slice(1);
    if (body.startsWith('android:')) {
      const id = androidResourceId('style', body.slice(8).replace(/^style\//, ''));
      if (id === undefined) {
        throw new ApkBuildError(`unknown framework style "${text}"`, { path, line });
      }
      return id;
    }
    if (!body.startsWith('style/')) {
      throw new ApkBuildError(`style parent must be a style resource, got "${text}"`,
        { path, line });
    }
    return body;
  }
  if (text.startsWith('android:')) {
    const name = text.slice(8);
    const id = androidResourceId('style', name);
    if (id === undefined) {
      throw new ApkBuildError(`unknown framework style "${text}"`, { path, line });
    }
    return id;
  }
  if (text.includes(':')) {
    throw new ApkBuildError(`unsupported style parent namespace "${text}"`, { path, line });
  }
  return `style/${text}`;
}

/**
 * @param {string} fileName
 * @returns {string}
 */
function fileResourceName(fileName) {
  if (fileName.endsWith('.9.png')) return fileName.slice(0, -6);
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * @param {string} type
 * @param {string} qualifiers
 * @param {string} fileName
 * @returns {string}
 */
function resourceArchivePath(type, qualifiers, fileName) {
  return `res/${type}${qualifiers ? `-${qualifiers}` : ''}/${fileName}`;
}

/**
 * Merge duplicate resources that differ only by source file: a name may be
 * declared in multiple values files, but the same type/name/config pair twice
 * is a hard error.
 *
 * @param {CollectedResource[]} resources
 */
function checkDuplicates(resources) {
  const seen = new Map();
  for (const resource of resources) {
    const key = `${resource.type}/${resource.name}@${configKey(resource.config)}`;
    const prior = seen.get(key);
    if (prior) {
      throw new ApkBuildError(
        `duplicate resource ${resource.type}/${resource.name} ` +
        `(also defined at ${prior.path}:${prior.line})`,
        { path: resource.path, line: resource.line });
    }
    seen.set(key, resource);
  }
}

/**
 * Merge duplicate `<attr>` definitions with the same name and configuration.
 *
 * A common source pattern is a format-bearing definition plus a bare
 * `<attr name="x"/>` reference inside `<declare-styleable>`; aapt treats them
 * as one resource. Non-attr duplicates are still hard errors.
 *
 * @param {CollectedResource[]} resources
 */
function mergeAttrResources(resources) {
  /** @type {Map<string, CollectedResource>} */
  const attrs = new Map();
  for (const resource of resources) {
    if (resource.type !== 'attr') continue;
    const key = `${resource.name}@${configKey(resource.config)}`;
    const prior = attrs.get(key);
    if (!prior) {
      attrs.set(key, resource);
      continue;
    }
    const target = prior.value.type === 'bag' && prior.value.bag ? prior.value.bag.entries : [];
    const incoming = resource.value.type === 'bag' && resource.value.bag
      ? resource.value.bag.entries : [];
    for (const entry of incoming) {
      const existing = target.find((candidate) => String(candidate.name) === String(entry.name));
      if (!existing) {
        target.push(entry);
      } else if (JSON.stringify(existing.value) !== JSON.stringify(entry.value)) {
        throw new ApkBuildError(
          `conflicting definitions of attribute ${resource.name}` +
          ` (also defined at ${prior.path}:${prior.line})`,
          { path: resource.path, line: resource.line });
      }
    }
    if (prior.value.type === 'bag' && prior.value.bag && !prior.value.bag.parent &&
      resource.value.type === 'bag' && resource.value.bag && resource.value.bag.parent) {
      prior.value.bag.parent = resource.value.bag.parent;
    }
  }
  return resources.filter((resource) => resource.type !== 'attr' || attrs.get(
    `${resource.name}@${configKey(resource.config)}`) === resource);
}

/**
 * Build an unsigned APK.
 *
 * @param {Map<string, string|Uint8Array|ArrayBuffer|ArrayBufferView>|Iterable<[string, any]>} input
 * @param {{packageName?: string, manifest?: string, align?: boolean}} [options]
 * @returns {{apk: Uint8Array, packageName: string, packageId: number,
 *   resources: object[], symbols: Map<string, number>, entries: string[],
 *   minSdk: number|undefined, targetSdk: number|undefined,
 *   versionCode: number|undefined, versionName: string|undefined}}
 */
export function buildApk(input, options = {}) {
  const files = normalizeProject(input);
  const manifestPath = options.manifest || 'AndroidManifest.xml';
  const manifestBytes = files.get(manifestPath);
  if (!manifestBytes) throw new ApkBuildError(`missing ${manifestPath}`, { path: manifestPath });

  /** @type {Map<string, {document: object, source: string}>} */
  const documents = new Map();
  /** @param {string} path */
  function parseDocument(path) {
    if (documents.has(path)) return documents.get(path);
    const bytes = files.get(path);
    if (!bytes) throw new ApkBuildError('missing file', { path });
    if (!looksLikeXml(bytes)) {
      throw new ApkBuildError('expected an XML file', { path });
    }
    let parsed;
    try {
      parsed = parseXml(decodeText(bytes), { path });
    } catch (error) {
      if (error instanceof XmlError) {
        throw new ApkBuildError(error.message.replace(/^[^:]*:\d*:?\s*/, ''), {
          path, line: error.line, cause: error,
        });
      }
      throw error;
    }
    const record = { document: parsed, source: decodeText(bytes) };
    documents.set(path, record);
    return record;
  }

  // Parse every res/**/*.xml source up front: the id scan has to run before
  // resources are assigned, and parsing early gives better diagnostics.
  const resFiles = [];
  const valuesFiles = [];
  for (const path of [...files.keys()].sort()) {
    if (!path.startsWith('res/')) continue;
    const match = /^res\/([^/]+)\/(.+)$/.exec(path);
    if (!match) continue;
    const dir = match[1];
    const fileName = match[2];
    if (fileName.includes('/')) {
      throw new ApkBuildError('nested directories under a resource type are not supported',
        { path });
    }
    const type = dir.split('-')[0];
    const qualifiers = dir.length > type.length ? dir.slice(type.length + 1) : '';
    resFiles.push({ path, dir, type, qualifiers, fileName });
    if (type === 'values') valuesFiles.push(path);
  }

  /** @type {Set<string>} */
  const explicitIds = new Set();
  /** @type {Map<string, {explicit: string|number|undefined}>} */
  const styles = new Map();
  /** @type {Map<string, number>} */
  const attrFormats = new Map();
  /** @type {Map<string, Record<string, number>>} */
  const attrEnums = new Map();
  /** @type {CollectedResource[]} */
  const resources = [];
  /** @type {FileResource[]} */
  const fileResources = [];

  // Scan XML sources for `@+id/name` before assigning resource ids.
  for (const path of [manifestPath, ...resFiles
    .filter((entry) => entry.fileName.toLowerCase().endsWith('.xml'))
    .map((entry) => entry.path)]) {
    if (!files.has(path)) continue;
    const { document } = parseDocument(path);
    const root = (document.children || []).find((node) => node.type === 'element');
    if (!root) continue;
    walkXml(root, (node) => {
      if (node.type !== 'element') return;
      for (const attr of node.attributes || []) {
        const match = /^@\+id\/([A-Za-z0-9_.]+)$/.exec(attr.value);
        if (match) explicitIds.add(validateResourceName(match[1], path));
      }
    });
  }

  // Values resources.
  for (const path of valuesFiles) {
    const entry = resFiles.find((candidate) => candidate.path === path);
    let config;
    try {
      config = parseResourceConfig(entry.qualifiers);
    } catch (error) {
      if (error instanceof ArscError) {
        throw new ApkBuildError(error.message, { path, cause: error });
      }
      throw error;
    }
    const { document } = parseDocument(path);
    parseValuesDocument(document, path, config, resources, explicitIds, styles,
      attrFormats, attrEnums);
  }

  // File resources.
  for (const entry of resFiles) {
    if (entry.type === 'values') continue;
    let config;
    try {
      config = parseResourceConfig(entry.qualifiers);
    } catch (error) {
      if (error instanceof ArscError) {
        throw new ApkBuildError(error.message, { path: entry.path, cause: error });
      }
      throw error;
    }
    const name = validateResourceName(fileResourceName(entry.fileName), entry.path);
    const lower = entry.fileName.toLowerCase();
    const compiledXml = lower.endsWith('.xml') && COMPILED_XML_TYPES.has(entry.type);
    const bytes = files.get(entry.path);
    if (compiledXml && !looksLikeXml(bytes)) {
      throw new ApkBuildError('expected an XML file', { path: entry.path });
    }
    fileResources.push({
      type: entry.type,
      name,
      config,
      path: entry.path,
      archivePath: resourceArchivePath(entry.type, entry.qualifiers, entry.fileName),
      data: bytes,
      compiledXml,
    });
    resources.push({
      type: entry.type,
      name,
      config,
      path: entry.path,
      line: undefined,
      value: { type: 'string', value: resourceArchivePath(entry.type, entry.qualifiers, entry.fileName) },
    });
  }

  // `@+id` declarations are id resources with a boolean-false value, matching
  // what aapt2 emits.
  for (const name of [...explicitIds].sort()) {
    if (resources.some((resource) => resource.type === 'id' && resource.name === name &&
      configKey(resource.config) === '')) continue;
    resources.push({
      type: 'id', name, config: {}, path: manifestPath, line: undefined,
      value: { type: 'bool', value: false },
    });
  }

  resources.splice(0, resources.length, ...mergeAttrResources(resources));
  checkDuplicates(resources);

  const packageAttr = (() => {
    const { document } = parseDocument(manifestPath);
    const root = (document.children || []).find((node) => node.type === 'element');
    if (!root) throw new ApkBuildError('manifest has no root element', { path: manifestPath });
    const attr = attribute(root, 'package');
    return attr ? attr.value : undefined;
  })();
  const packageName = options.packageName || packageAttr;
  if (!packageName) {
    throw new ApkBuildError('AndroidManifest.xml has no package attribute and no packageName override',
      { path: manifestPath });
  }
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
    throw new ApkBuildError(`invalid package name "${packageName}"`, { path: manifestPath });
  }

  let assignment;
  try {
    assignment = assignResourceIds(resources);
  } catch (error) {
    if (error instanceof ArscError) throw new ApkBuildError(error.message, { path: manifestPath, cause: error });
    throw error;
  }
  const { symbols, resources: assigned } = assignment;

  // Resolve implicit style parents (`AppTheme.Dark` -> `AppTheme`) only when
  // the parent style actually exists in this package.
  for (const [key, style] of styles) {
    if (style.explicit !== undefined) continue;
    const name = key.slice('style/'.length);
    const dot = name.lastIndexOf('.');
    if (dot === -1) continue;
    const parentKey = `style/${name.slice(0, dot)}`;
    if (!symbols.has(parentKey)) continue;
    const resource = assigned.find((candidate) =>
      candidate.type === 'style' && candidate.name === name && configKey(candidate.config) === '' &&
      candidate.path !== undefined);
    if (resource && resource.value && resource.value.type === 'bag' && resource.value.bag) {
      resource.value.bag.parent = parentKey;
    }
  }

  const archiveEntries = [];
  const manifestDoc = parseDocument(manifestPath).document;
  const manifestRoot = manifestDoc.children.find((node) => node.type === 'element');
  let manifest;
  try {
    manifest = encodeAxml(manifestRoot, {
      symbols, path: manifestPath, attrFormats, attrEnums,
    });
  } catch (error) {
    if (error instanceof XmlError) {
      throw new ApkBuildError(error.message.replace(/^[^:]*:\d*:?\s*/, ''), {
        path: manifestPath, line: error.line, cause: error,
      });
    }
    throw error;
  }
  archiveEntries.push({ name: manifestPath, data: manifest, method: 'store' });

  let arsc = null;
  if (assigned.length > 0) {
    try {
      arsc = encodeResourceTable({
        packageName, packageId: assignment.packageId, resources: assigned, symbols,
      });
    } catch (error) {
      if (error instanceof ArscError) throw new ApkBuildError(error.message, { path: manifestPath, cause: error });
      throw error;
    }
    archiveEntries.push({
      name: 'resources.arsc', data: arsc, method: 'store', alignment: 4,
    });
  }

  for (const entry of fileResources.sort((a, b) => (a.archivePath < b.archivePath ? -1 : 1))) {
    let data = entry.data;
    if (entry.compiledXml) {
      let document;
      try {
        document = parseDocument(entry.path).document;
      } catch (error) {
        throw error;
      }
      const root = (document.children || []).find((node) => node.type === 'element');
      if (!root) throw new ApkBuildError('XML resource has no root element', { path: entry.path });
      try {
        data = encodeAxml(root, {
          symbols, path: entry.path, attrFormats, attrEnums,
        });
      } catch (error) {
        if (error instanceof XmlError) {
          throw new ApkBuildError(error.message.replace(/^[^:]*:\d*:?\s*/, ''), {
            path: entry.path, line: error.line, cause: error,
          });
        }
        throw error;
      }
    }
    archiveEntries.push({ name: entry.archivePath, data, method: 'store' });
  }

  // Everything outside res/ and the manifest is packaged verbatim. Native
  // libraries get page alignment so they can be mmapped in place.
  const resPaths = new Set(fileResources.map((entry) => entry.path));
  for (const path of [...files.keys()].sort()) {
    if (path === manifestPath) continue;
    if (path.startsWith('res/')) continue;
    if (resPaths.has(path)) continue;
    const data = files.get(path);
    const isNative = /^lib\/[^/]+\/[^/]+\.so$/.test(path);
    archiveEntries.push({
      name: path, data, method: 'store', alignment: isNative ? 4096 : undefined,
    });
  }

  const minSdk = manifestNumber(manifestRoot, 'uses-sdk', 'minSdkVersion');
  const targetSdk = manifestNumber(manifestRoot, 'uses-sdk', 'targetSdkVersion');
  const versionCode = manifestNumber(manifestRoot, null, 'versionCode');
  const versionName = manifestString(manifestRoot, 'versionName');

  return {
    apk: writeZip(archiveEntries),
    packageName,
    packageId: assignment.packageId,
    resources: assigned,
    symbols,
    entries: archiveEntries.map((entry) => entry.name),
    minSdk,
    targetSdk,
    versionCode,
    versionName,
  };
}

/**
 * Read an `android:` numeric attribute from the manifest, optionally from a
 * direct child element.
 *
 * @param {import('./xml.js').XmlNode} root
 * @param {string|null} childName
 * @param {string} localName
 * @returns {number|undefined}
 */
function manifestNumber(root, childName, localName) {
  const attr = childName ? null : findAndroidAttribute(root, localName);
  if (attr) return Number.parseInt(attr.value, 10);
  if (!childName) return undefined;
  const child = (root.children || []).find((node) =>
    node.type === 'element' && node.localName === childName);
  if (!child) return undefined;
  const childAttr = findAndroidAttribute(child, localName);
  return childAttr ? Number.parseInt(childAttr.value, 10) : undefined;
}

/** @param {import('./xml.js').XmlNode} root @param {string} localName */
function manifestString(root, localName) {
  const attr = findAndroidAttribute(root, localName);
  return attr ? attr.value : undefined;
}

/** @param {import('./xml.js').XmlNode} node @param {string} localName */
function findAndroidAttribute(node, localName) {
  return (node.attributes || []).find((attr) =>
    attr.ns === ANDROID_NS && attr.localName === localName);
}
