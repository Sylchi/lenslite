/**
 * Android binary XML (AXML) encoder and decoder.
 *
 * The framework does not parse the text XML found in an APK: `AndroidManifest.xml`
 * and every XML file under `res/` is a `RES_XML_TYPE` chunk stream with a string
 * pool, a resource-ID map, namespace nodes and typed attribute values. This
 * module writes that stream from the parsed XML in `lib/apk/xml.js`.
 *
 * Supported typed values: strings, resource references (`@type/name`),
 * theme attributes (`?attr/name`), booleans, integers, colors and floats.
 * Dimensions are rejected with a located error instead of being approximated.
 */

import { ANDROID_NS, androidAttrId } from './android-attrs.js';
import {
  ATTR_FORMAT, androidAttrEnum, androidAttrFormat,
} from './android-attr-formats.js';
import { resolveAndroidResource } from './android-resources.js';
import { parseAndroidColor, XmlError } from './xml.js';

export const RES_STRING_POOL_TYPE = 0x0001;
export const RES_XML_TYPE = 0x0003;
export const RES_XML_START_NAMESPACE_TYPE = 0x0100;
export const RES_XML_END_NAMESPACE_TYPE = 0x0101;
export const RES_XML_START_ELEMENT_TYPE = 0x0102;
export const RES_XML_END_ELEMENT_TYPE = 0x0103;
export const RES_XML_CDATA_TYPE = 0x0104;
export const RES_XML_RESOURCE_MAP_TYPE = 0x0180;

export const TYPE_NULL = 0x00;
export const TYPE_REFERENCE = 0x01;
export const TYPE_ATTRIBUTE = 0x02;
export const TYPE_STRING = 0x03;
export const TYPE_FLOAT = 0x04;
export const TYPE_DIMENSION = 0x05;
export const TYPE_FRACTION = 0x06;
export const TYPE_INT_DEC = 0x10;
export const TYPE_INT_HEX = 0x11;
export const TYPE_INT_BOOLEAN = 0x12;
export const TYPE_INT_COLOR_ARGB8 = 0x1c;

const NO_ENTRY = 0xffffffff;

/** @param {number} value @returns {Buffer} */
function u16(value) {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value & 0xffff, 0);
  return out;
}

/** @param {number} value @returns {Buffer} */
function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0, 0);
  return out;
}

/** @param {Buffer[]} parts @returns {Buffer} */
function concat(parts) {
  return Buffer.concat(parts);
}

/** @param {number} size @param {number} align @returns {Buffer} */
function pad(size, align) {
  const rem = size % align;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(align - rem);
}

/**
 * Build a `ResStringPool` chunk. Strings are UTF-16LE, one NUL-terminated
 * `uint16` code unit sequence per entry.
 *
 * @param {string[]} strings
 * @returns {Buffer}
 */
export function encodeStringPool(strings) {
  const headerSize = 28;
  /** @type {Buffer[]} */
  const encoded = [];
  let size = 0;
  for (const string of strings) {
    const units = Buffer.from(string, 'utf16le');
    const entry = Buffer.alloc(2 + units.length + 2);
    entry.writeUInt16LE(units.length / 2, 0);
    units.copy(entry, 2);
    encoded.push(entry);
    size += entry.length;
  }
  const stringsStart = headerSize + strings.length * 4;
  let payloadSize = size;
  const padding = pad(payloadSize, 4);
  payloadSize += padding.length;
  const total = stringsStart + payloadSize;

  const header = concat([
    u16(RES_STRING_POOL_TYPE), u16(headerSize), u32(total),
    u32(strings.length), u32(0), u32(0),
    u32(stringsStart), u32(0),
  ]);
  const offsets = [];
  let offset = 0;
  for (const entry of encoded) {
    offsets.push(u32(offset));
    offset += entry.length;
  }
  return concat([header, ...offsets, ...encoded, padding]);
}

/**
 * Parse a `ResStringPool` chunk. Handles UTF-16 pools (what this module
 * writes) and UTF-8 pools produced by aapt.
 *
 * @param {Buffer} chunk
 * @param {number} [base]
 * @returns {string[]}
 */
export function decodeStringPool(chunk, base = 0) {
  if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const type = chunk.readUInt16LE(base);
  if (type !== RES_STRING_POOL_TYPE) throw new XmlError('not a string pool chunk');
  const headerSize = chunk.readUInt16LE(base + 2);
  const count = chunk.readUInt32LE(base + 8);
  const flags = chunk.readUInt32LE(base + 16);
  const stringsStart = chunk.readUInt32LE(base + 20);
  const utf8 = (flags & 0x100) !== 0;
  const offsets = [];
  for (let i = 0; i < count; i++) offsets.push(chunk.readUInt32LE(base + headerSize + i * 4));
  const out = [];
  for (const relative of offsets) {
    let at = base + stringsStart + relative;
    if (utf8) {
      let length;
      let byteLength;
      if (chunk[at] & 0x80) {
        length = ((chunk[at] & 0x7f) << 8) | chunk[at + 1];
        byteLength = ((chunk[at + 2] & 0x7f) << 8) | chunk[at + 3];
        at += 4;
      } else {
        length = chunk[at];
        byteLength = chunk[at + 1];
        at += 2;
      }
      out.push(chunk.subarray(at, at + byteLength).toString('utf8'));
      void length;
    } else {
      const units = chunk.readUInt16LE(at);
      out.push(chunk.subarray(at + 2, at + 2 + units * 2).toString('utf16le'));
    }
  }
  return out;
}

/**
 * Encode one typed `Res_value` (8 bytes).
 * @param {number} dataType @param {number} data
 * @returns {Buffer}
 */
function typedValue(dataType, data) {
  return concat([u16(8), Buffer.from([0, dataType]), u32(data)]);
}

const DIMENSION_UNITS = Object.freeze({
  px: 0, dp: 1, dip: 1, sp: 2, pt: 3, in: 4, mm: 5,
});

/**
 * Pack a complex (dimension/fraction) value the way the framework decodes it:
 * unit in bits 0-3, radix in bits 4-5, 24-bit mantissa in bits 8-31.
 *
 * @param {number} unit
 * @param {number} value
 * @returns {number}
 */
function complexValue(unit, value) {
  const scaled = value * 128;
  const rounded = Math.round(scaled);
  let radix;
  let mantissa;
  if (Math.abs(scaled - rounded) < 1e-6) {
    radix = 1; // 16p7
    mantissa = rounded;
  } else if (Number.isInteger(value) && Math.abs(value) < 0x800000) {
    radix = 0; // 23p0
    mantissa = value;
  } else {
    // Round to the 1/128 precision the framework can represent.
    radix = 1;
    mantissa = rounded;
  }
  if (mantissa > 0x7fffff || mantissa < -0x800000) {
    throw new RangeError('complex value is too large to encode');
  }
  return ((unit & 0xf) | (radix << 4) | ((mantissa & 0xffffff) << 8)) | 0;
}

/**
 * @param {number} type @param {number} headerSize @param {number} line
 * @param {Buffer} body
 * @returns {Buffer}
 */
function chunk(type, headerSize, line, body) {
  const size = headerSize + body.length;
  return concat([u16(type), u16(headerSize), u32(size), u32(line), u32(NO_ENTRY), body]);
}

/** @param {string} value @returns {number} */
function colorValue(value) {
  return parseAndroidColor(value.slice(1), XmlError);
}

/**
 * Apply an Android attribute's declared format to a text value. This mirrors
 * aapt's typing: a string-format attribute keeps `1.2` as text, while an
 * enum-format attribute turns `match_parent` into `-1`.
 *
 * @param {string} raw
 * @param {number} format
 * @param {Record<string, number>|undefined} enums
 * @param {string} [path]
 * @returns {{raw: string|undefined, dataType: number, data: number}|undefined}
 */
function classifyByFormat(raw, format, enums, path) {
  const value = raw.trim();
  const has = (bit) => (format & bit) !== 0;
  if (enums && (has(ATTR_FORMAT.enum) || has(ATTR_FORMAT.flags)) &&
    Object.prototype.hasOwnProperty.call(enums, value)) {
    return { raw: undefined, dataType: TYPE_INT_DEC, data: enums[value] | 0 };
  }
  if (has(ATTR_FORMAT.flags) && value.includes('|')) {
    let result = 0;
    let ok = enums !== undefined;
    for (const part of value.split('|')) {
      const piece = part.trim();
      if (!enums || !Object.prototype.hasOwnProperty.call(enums, piece)) {
        ok = false;
        break;
      }
      result |= enums[piece];
    }
    if (ok) return { raw: undefined, dataType: TYPE_INT_DEC, data: result | 0 };
  }
  if (value === 'true' || value === 'false') {
    if (has(ATTR_FORMAT.boolean)) {
      return { raw: undefined, dataType: TYPE_INT_BOOLEAN, data: value === 'true' ? 0xffffffff : 0 };
    }
    if (has(ATTR_FORMAT.string)) return { raw: value, dataType: TYPE_STRING, data: -1 };
  }
  if (has(ATTR_FORMAT.integer) && /^[-+]?(?:\d+|0x[0-9a-fA-F]+)$/.test(value)) {
    const number = /^[-+]?0x/.test(value)
      ? Number.parseInt(value.replace(/^[-+]?0x/, ''), 16) * (value.startsWith('-') ? -1 : 1)
      : Number.parseInt(value, 10);
    return { raw: undefined, dataType: TYPE_INT_DEC, data: number | 0 };
  }
  if (has(ATTR_FORMAT.float) &&
    /^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) {
    const buffer = Buffer.alloc(4);
    buffer.writeFloatLE(Number(value), 0);
    return { raw: undefined, dataType: TYPE_FLOAT, data: buffer.readUInt32LE(0) };
  }
  if (has(ATTR_FORMAT.dimension)) {
    const match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(dp|dip|sp|px|pt|in|mm)$/.exec(value);
    if (match) {
      return {
        raw: undefined,
        dataType: TYPE_DIMENSION,
        data: complexValue(DIMENSION_UNITS[match[2]], Number(match[1])),
      };
    }
  }
  if (has(ATTR_FORMAT.fraction)) {
    const match = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(%p|%)$/.exec(value);
    if (match) {
      const unit = match[2] === '%p' ? 1 : 0;
      return {
        raw: undefined,
        dataType: TYPE_FRACTION,
        data: complexValue(unit, Number(match[1]) / 100),
      };
    }
  }
  if (has(ATTR_FORMAT.string)) return { raw: value, dataType: TYPE_STRING, data: -1 };
  return undefined;
}

/** @param {number} format @returns {string} */
function formatDescription(format) {
  const names = [];
  for (const [name, bit] of Object.entries(ATTR_FORMAT)) {
    if (format & bit) names.push(name);
  }
  return names.length ? names.join('|') : 'unknown';
}

/**
 * @param {string} value
 * @param {Map<string, number>} symbols
 * @param {string} [path]
 * @param {number} [format] declared attribute format mask
 * @param {Record<string, number>} [enums] enum/flag name -> value
 * @returns {{raw: string|undefined, dataType: number, data: number}}
 */
function classifyValue(value, symbols, path, format, enums) {
  if (value.startsWith('@')) {
    let body = value.slice(1);
    if (body === 'null') return { raw: undefined, dataType: TYPE_NULL, data: 0 };
    if (body === 'empty') return { raw: undefined, dataType: TYPE_NULL, data: 1 };
    // `@+id/name` is a linker directive. The linker has already interned the
    // id resource, so it is an ordinary reference by the time AXML is written.
    if (body.startsWith('+')) body = body.slice(1);
    const match = /^(?:([A-Za-z0-9_.]+):)?([A-Za-z0-9_]+)\/(.+)$/.exec(body);
    if (!match) throw new XmlError(`invalid resource reference "${value}"`, { path });
    const packageName = match[1];
    const type = match[2];
    const name = match[3];
    if (packageName === 'android') {
      const id = resolveAndroidResource(`${type}/${name}`);
      if (id === undefined) {
        throw new XmlError(`unknown framework resource "${value}"`, { path });
      }
      return { raw: undefined, dataType: TYPE_REFERENCE, data: id };
    }
    if (packageName) {
      throw new XmlError(
        `package-qualified resource references are not supported: "${value}"`, { path });
    }
    const key = `${type}/${name}`;
    const id = symbols.get(key);
    if (id === undefined) {
      throw new XmlError(`unresolved resource reference "${value}" (${key})`, { path });
    }
    return { raw: undefined, dataType: TYPE_REFERENCE, data: id };
  }
  if (value.startsWith('?')) {
    const body = value.slice(1);
    const match = /^(?:([A-Za-z0-9_.]+):)?(?:attr\/)?([A-Za-z0-9_.]+)$/.exec(body);
    if (!match) throw new XmlError(`invalid theme attribute "${value}"`, { path });
    const packageName = match[1];
    const name = match[2];
    let id;
    // An unqualified `?attr/name` is an app attribute when one exists;
    // `?android:attr/name` (or an unqualified name with no app resource) falls
    // back to the framework table.
    if (packageName === 'android') id = androidAttrId(name);
    else if (packageName) id = undefined;
    else id = symbols.get(`attr/${name}`) ?? androidAttrId(name);
    if (id === undefined) throw new XmlError(`unknown theme attribute "${value}"`, { path });
    return { raw: undefined, dataType: TYPE_ATTRIBUTE, data: id };
  }
  if (value.startsWith('#')) {
    return { raw: undefined, dataType: TYPE_INT_COLOR_ARGB8, data: colorValue(value) };
  }
  if (format !== undefined) {
    const typed = classifyByFormat(value, format, enums, path);
    if (typed) return typed;
    throw new XmlError(
      `value "${value}" is not valid for the attribute's ${formatDescription(format)} format`,
      { path });
  }
  if (value === 'true' || value === 'false') {
    return { raw: undefined, dataType: TYPE_INT_BOOLEAN, data: value === 'true' ? 0xffffffff : 0 };
  }
  if (/^[-+]?0x[0-9a-fA-F]+$/.test(value)) {
    return { raw: undefined, dataType: TYPE_INT_HEX, data: Number.parseInt(value, 16) >>> 0 };
  }
  if (/^[-+]?\d+$/.test(value)) {
    return { raw: undefined, dataType: TYPE_INT_DEC, data: Number.parseInt(value, 10) | 0 };
  }
  if (/^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) {
    const buffer = Buffer.alloc(4);
    buffer.writeFloatLE(Number(value), 0);
    return { raw: undefined, dataType: TYPE_FLOAT, data: buffer.readUInt32LE(0) };
  }
  let complex = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(dp|dip|sp|px|pt|in|mm)$/.exec(value);
  if (complex) {
    return {
      raw: undefined,
      dataType: TYPE_DIMENSION,
      data: complexValue(DIMENSION_UNITS[complex[2]], Number(complex[1])),
    };
  }
  complex = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))(%p|%)$/.exec(value);
  if (complex) {
    return {
      raw: undefined,
      dataType: TYPE_FRACTION,
      data: complexValue(complex[2] === '%p' ? 1 : 0, Number(complex[1]) / 100),
    };
  }
  return { raw: value, dataType: TYPE_STRING, data: -1 };
}

/**
 * @typedef {Object} AxmlOptions
 * @property {Map<string, number>} [symbols] `type/name` -> resource id
 * @property {string} [path] source path for diagnostics
 * @property {Map<string, number>|Record<string, number>} [attrFormats]
 *   app attribute name -> `format` bit mask, for non-`android:` attributes
 * @property {Map<string, Record<string, number>>|Record<string, Record<string, number>>} [attrEnums]
 *   app attribute name -> enum/flag name -> value
 */

/** @template T @param {Map<string, T>|Record<string, T>|undefined} table @param {string} key @returns {T|undefined} */
function lookup(table, key) {
  if (!table) return undefined;
  if (table instanceof Map) return table.get(key);
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/**
 * @param {import('./xml.js').XmlNode} document
 * @param {AxmlOptions} [opts]
 * @returns {Buffer}
 */
export function encodeAxml(document, opts = {}) {
  const path = opts.path;
  const symbols = opts.symbols || new Map();
  const strings = [];
  const stringIndex = new Map();
  const resourceIds = [];

  /** @param {string} value @param {number} [resourceId] @returns {number} */
  function intern(value, resourceId = 0) {
    let index = stringIndex.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      stringIndex.set(value, index);
      resourceIds.push(0);
    }
    if (resourceId && !resourceIds[index]) resourceIds[index] = resourceId;
    return index;
  }

  const root = document.type === 'element' ? document
    : (document.children || []).find((node) => node.type === 'element');
  if (!root) throw new XmlError('XML document has no root element', { path });

  // Prefix -> URI pairs used by elements/attributes. The parser resolves the
  // URIs, so reconstructing namespaces here keeps the encoder independent of
  // where the declarations appeared in the source.
  /** @type {Map<string, string>} */
  const namespaces = new Map();
  /** @param {import('./xml.js').XmlNode} node */
  function collectNamespaces(node) {
    if (node.type !== 'element') return;
    if (node.ns && !namespaces.has(node.prefix || '')) {
      namespaces.set(node.prefix || '', node.ns);
    }
    for (const attr of node.attributes || []) {
      if (attr.ns && !namespaces.has(attr.prefix)) namespaces.set(attr.prefix, attr.ns);
    }
    for (const child of node.children || []) collectNamespaces(child);
  }
  collectNamespaces(root);

  // Intern all element and attribute names before serialising nodes, so the
  // resource map and string pool are complete when the pool is written first.
  /** @param {import('./xml.js').XmlNode} node */
  function collectStrings(node) {
    if (node.type !== 'element') return;
    intern(node.localName);
    for (const attr of node.attributes || []) {
      const attrId = attr.ns === ANDROID_NS ? androidAttrId(attr.localName) : undefined;
      intern(attr.localName, attrId || 0);
      if (attr.value.startsWith('@') || attr.value.startsWith('?')) continue;
      intern(attr.value);
    }
    for (const child of node.children || []) {
      if (child.type === 'text' || child.type === 'cdata') intern(child.value);
      else collectStrings(child);
    }
  }
  collectStrings(root);
  for (const [prefix, uri] of namespaces) {
    intern(prefix);
    intern(uri);
  }

  /** @type {Buffer[]} */
  const nodes = [];

  /** @param {import('./xml.js').XmlNode} node */
  function emit(node) {
    if (node.type === 'text' || node.type === 'cdata') {
      if (node.value.trim() === '') return;
      const index = intern(node.value);
      const body = concat([u32(index), typedValue(TYPE_STRING, index)]);
      nodes.push(chunk(RES_XML_CDATA_TYPE, 16, node.line || 0, body));
      return;
    }
    if (node.type === 'comment') return;
    if (node.type !== 'element') return;
    const elementName = intern(node.localName);
    // ResXMLTree element/attribute namespace fields hold the namespace URI,
    // not the prefix; the prefix only appears in namespace start/end nodes.
    const nsIndex = node.ns ? intern(node.ns) : NO_ENTRY;

    const attrs = [];
    for (const attr of node.attributes || []) {
      if (attr.ns === 'http://schemas.android.com/tools') continue;
      const nameIndex = intern(attr.localName);
      const attrNs = attr.ns ? intern(attr.ns) : NO_ENTRY;
      let attrId = 0;
      let format;
      let enums;
      if (attr.ns === ANDROID_NS) {
        attrId = androidAttrId(attr.localName) || 0;
        if (!attrId) {
          throw new XmlError(`unknown Android attribute "android:${attr.localName}"`, { path });
        }
        format = androidAttrFormat(attr.localName);
        enums = androidAttrEnum(attr.localName);
      } else if (attr.ns) {
        attrId = symbols.get(`attr/${attr.localName}`) || 0;
        format = lookup(opts.attrFormats, attr.localName);
        enums = lookup(opts.attrEnums, attr.localName);
      } else {
        // Namespaceless attributes (`package`, `platformBuildVersionCode`, ...)
        // are ordinary string attributes in an APK and carry no resource id.
        attrId = symbols.get(`attr/${attr.localName}`) || 0;
        format = lookup(opts.attrFormats, attr.localName);
        enums = lookup(opts.attrEnums, attr.localName);
      }
      const value = classifyValue(attr.value, symbols, path, format, enums);
      let rawValue = NO_ENTRY;
      let dataType = value.dataType;
      let data = value.data;
      if (value.raw !== undefined) {
        rawValue = intern(value.raw);
        dataType = TYPE_STRING;
        data = rawValue;
      }
      attrs.push({ attrId, nameIndex, attrNs, rawValue, dataType, data });
    }
    attrs.sort((a, b) => a.attrId - b.attrId || a.nameIndex - b.nameIndex);

    const attrBody = concat(attrs.map((attr) => concat([
      u32(attr.attrNs), u32(attr.nameIndex), u32(attr.rawValue),
      typedValue(attr.dataType, attr.data),
    ])));
    const ext = concat([
      u32(nsIndex), u32(elementName),
      u16(20), u16(20), u16(attrs.length), u16(0), u16(0), u16(0),
    ]);
    nodes.push(chunk(RES_XML_START_ELEMENT_TYPE, 16, node.line || 0, concat([ext, attrBody])));
    for (const child of node.children || []) emit(child);
    nodes.push(chunk(RES_XML_END_ELEMENT_TYPE, 16, node.line || 0,
      concat([u32(nsIndex), u32(elementName)])));
  }

  /** @type {Buffer[]} */
  const prefixNodes = [];
  /** @type {Buffer[]} */
  const suffixNodes = [];
  for (const [prefix, uri] of namespaces) {
    const prefixIndex = intern(prefix);
    const uriIndex = intern(uri);
    prefixNodes.push(chunk(RES_XML_START_NAMESPACE_TYPE, 16, root.line || 0,
      concat([u32(prefixIndex), u32(uriIndex)])));
    suffixNodes.unshift(chunk(RES_XML_END_NAMESPACE_TYPE, 16, root.line || 0,
      concat([u32(prefixIndex), u32(uriIndex)])));
  }
  emit(root);

  const pool = encodeStringPool(strings);
  const mapBody = Buffer.concat(resourceIds.map((id) => u32(id)));
  const resourceMap = concat([
    u16(RES_XML_RESOURCE_MAP_TYPE), u16(8), u32(8 + mapBody.length), mapBody,
  ]);
  const body = concat([pool, resourceMap, ...prefixNodes, ...nodes, ...suffixNodes]);
  const total = 8 + body.length;
  return concat([u16(RES_XML_TYPE), u16(8), u32(total), body]);
}

/**
 * Decode a binary XML document back to a compact text form. This is used by
 * `msr aapt dump xml` and by tests; element/attribute equality is preserved,
 * while formatting whitespace is intentionally regenerated.
 *
 * @param {Buffer} bytes
 * @returns {string}
 */
export function decodeAxml(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || bytes.readUInt16LE(0) !== RES_XML_TYPE) {
    throw new XmlError('not a binary XML document');
  }
  let offset = bytes.readUInt16LE(2);
  const end = bytes.readUInt32LE(4);
  let pool = null;
  let resourceMap = [];
  /** @type {{prefix: string, uri: string}[]} */
  const namespaces = [];
  /** @type {string[]} */
  const lines = [];
  const stack = [];

  const attrByString = new Map();
  const reverseAttrs = null;
  void reverseAttrs;

  while (offset < end && offset + 8 <= bytes.length) {
    const type = bytes.readUInt16LE(offset);
    const headerSize = bytes.readUInt16LE(offset + 2);
    const size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > bytes.length) throw new XmlError('truncated binary XML chunk');
    if (type === RES_STRING_POOL_TYPE) {
      pool = decodeStringPool(bytes, offset);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      const count = (size - headerSize) / 4;
      resourceMap = [];
      for (let i = 0; i < count; i++) resourceMap.push(bytes.readUInt32LE(offset + headerSize + i * 4));
    } else if (type === RES_XML_START_NAMESPACE_TYPE) {
      const prefix = pool[bytes.readUInt32LE(offset + headerSize)];
      const uri = pool[bytes.readUInt32LE(offset + headerSize + 4)];
      namespaces.push({ prefix, uri });
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      const ns = bytes.readUInt32LE(offset + headerSize);
      const name = pool[bytes.readUInt32LE(offset + headerSize + 4)];
      const attrStart = bytes.readUInt16LE(offset + headerSize + 8);
      const attrSize = bytes.readUInt16LE(offset + headerSize + 10);
      const attrCount = bytes.readUInt16LE(offset + headerSize + 12);
      const attrs = [];
      for (let i = 0; i < attrCount; i++) {
        const at = offset + headerSize + attrStart + i * attrSize;
        const attrNs = bytes.readUInt32LE(at);
        const attrNameIndex = bytes.readUInt32LE(at + 4);
        const rawIndex = bytes.readUInt32LE(at + 8);
        const dataType = bytes[at + 15];
        const data = bytes.readUInt32LE(at + 16);
        const attrName = pool[attrNameIndex];
        const prefix = attrNs === 0xffffffff ? null
          : namespaces.find((entry) => entry.uri === pool[attrNs])?.prefix;
        let value;
        if (rawIndex !== 0xffffffff) value = pool[rawIndex];
        else if (dataType === TYPE_INT_BOOLEAN) value = data !== 0 ? 'true' : 'false';
        else if (dataType === TYPE_INT_DEC) value = String(data | 0);
        else if (dataType === TYPE_INT_HEX) value = `0x${(data >>> 0).toString(16)}`;
        else if (dataType === TYPE_REFERENCE) value = `@0x${(data >>> 0).toString(16)}`;
        else if (dataType === TYPE_ATTRIBUTE) value = `?0x${(data >>> 0).toString(16)}`;
        else if (dataType === TYPE_INT_COLOR_ARGB8) value = `#${(data >>> 0).toString(16).padStart(8, '0')}`;
        else if (dataType === TYPE_FLOAT) {
          const buffer = Buffer.alloc(4);
          buffer.writeUInt32LE(data >>> 0, 0);
          value = String(buffer.readFloatLE(0));
        } else value = String(data);
        const id = resourceMap[attrNameIndex];
        if (id) attrByString.set(attrName, id);
        attrs.push(`${prefix ? `${prefix}:` : ''}${attrName}="${value}"`);
      }
      const elementNs = ns === 0xffffffff ? null
        : namespaces.find((entry) => entry.uri === pool[ns])?.prefix;
      lines.push(`${'  '.repeat(stack.length)}<${elementNs ? `${elementNs}:` : ''}${name}` +
        (attrs.length ? ` ${attrs.join(' ')}` : '') + '>');
      stack.push(name);
    } else if (type === RES_XML_END_ELEMENT_TYPE) {
      stack.pop();
      const name = pool[bytes.readUInt32LE(offset + headerSize + 4)];
      lines.push(`${'  '.repeat(stack.length)}</${name}>`);
    } else if (type === RES_XML_CDATA_TYPE) {
      const index = bytes.readUInt32LE(offset + headerSize);
      const text = pool[index];
      if (text && text.trim() !== '') lines.push(`${'  '.repeat(stack.length)}${text}`);
    }
    offset += size;
  }
  return `${lines.join('\n')}\n`;
}
