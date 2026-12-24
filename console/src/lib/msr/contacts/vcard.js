/**
 * vCard 2.1/3.0/4.0 codec with jCard and MECARD bridges.
 *
 * The parser is byte-faithful where the format is ambiguous: it keeps groups
 * (`item1.ADR`), raw parameter names and the original version, and only
 * decodes the escapes that the version defines. Lines are unfolded on input
 * and folded on output at 75 octets without splitting UTF-8 sequences.
 *
 * ```js
 * const [card] = parseVCards(text);
 * card.values('EMAIL');                      // ['jane@example.test']
 * card.toString({ version: '3.0' });         // re-serialize for an old client
 * toJCard(card);                             // RFC 7095 representation
 * ```
 *
 * `property.value` holds the escaped wire form so parse/serialize round-trips
 * exactly. Use `value()`/`values()` to read text, or `add()` to write text.
 * Binary properties (`PHOTO;ENCODING=b`) stay base64 text; decode them with
 * `decodeBase64Value()` when bytes are needed.
 */

import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../stdlib/bytes.js';

export class VCardError extends Error {
  /** @param {string} message @param {{line?: number}} [info] */
  constructor(message, info = {}) {
    super(info.line === undefined ? message : `line ${info.line}: ${message}`);
    this.name = 'VCardError';
    this.line = info.line;
  }
}

const DEFAULT_VERSION = '4.0';
const FOLD_WIDTH = 75;
const EOL = '\r\n';
const NON_TEXT_TYPES = new Set([
  'uri', 'binary', 'date', 'time', 'date-time', 'timestamp', 'utc-offset', 'language-tag',
]);

/** @param {string} text @param {number} index */
function isHighSurrogateAt(text, index) {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Fold one logical line into CRLF-delimited physical lines.
 *
 * A fold may occur between any two characters, but never inside a UTF-8
 * sequence or a surrogate pair, so the result round-trips through
 * `unfoldVCard()` and stays within the octet limit.
 *
 * @param {string} line
 * @param {number} [limit]
 * @returns {string}
 */
export function foldVCardLine(line, limit = FOLD_WIDTH) {
  const text = String(line);
  if (limit < 8) throw new RangeError('fold limit must be at least 8');
  if (utf8Encode(text).length <= limit) return text;
  const parts = [];
  let current = '';
  let width = 0;
  let available = limit;
  for (let i = 0; i < text.length; i++) {
    let cluster = text[i];
    if (isHighSurrogateAt(text, i) && i + 1 < text.length) {
      cluster += text[i + 1];
      i++;
    }
    const size = utf8Encode(cluster).length;
    if (width + size > available && current.length) {
      parts.push(current);
      current = '';
      width = 0;
      available = limit - 1; // the continuation line starts with a space
    }
    current += cluster;
    width += size;
  }
  if (current.length) parts.push(current);
  return parts.join(`${EOL} `);
}

/**
 * Unfold physical lines into logical lines.
 *
 * Accepts CRLF, LF and CR input. Continuation lines start with a space or a
 * tab; that one whitespace character is removed, as the format specifies.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function unfoldVCard(text) {
  const physical = String(text).replace(/^\ufeff/, '').split(/\r\n|\n|\r/);
  const logical = [];
  for (const line of physical) {
    if ((line[0] === ' ' || line[0] === '\t') && logical.length) {
      logical[logical.length - 1] += line.slice(1);
    } else {
      logical.push(line);
    }
  }
  return logical;
}

/**
 * Split a string on a delimiter that is not inside double quotes and not
 * escaped.
 *
 * @param {string} text
 * @param {string} delimiter one character
 * @returns {string[]}
 */
function splitUnquoted(text, delimiter) {
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') {
      i++;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && char === delimiter) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** @param {string} text */
function unquote(text) {
  const value = text.trim();
  if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Decode the RFC 6868 caret escapes used inside parameter values.
 * @param {string} text
 * @returns {string}
 */
export function decodeParameterValue(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '^') {
      out += text[i];
      continue;
    }
    const next = text[i + 1];
    if (next === 'n' || next === 'N') {
      out += '\n';
      i++;
    } else if (next === '^') {
      out += '^';
      i++;
    } else if (next === "'") {
      out += '"';
      i++;
    } else {
      out += '^';
    }
  }
  return out;
}

/**
 * Encode a parameter value for output (RFC 6868).
 * @param {string} text
 * @returns {string}
 */
export function encodeParameterValue(text) {
  return String(text).replace(/\^/g, '^^').replace(/\r\n|\r|\n/g, '^n').replace(/"/g, "^'");
}

/**
 * Decode the backslash escapes used in property values.
 * @param {string} text
 * @returns {string}
 */
export function decodeVCardValue(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== '\\' || i + 1 >= text.length) {
      out += char;
      continue;
    }
    const next = text[++i];
    if (next === 'n' || next === 'N') out += '\n';
    else if (next === 'r' || next === 'R') out += '\r';
    else if (next === '\\' || next === ',' || next === ';' || next === ':') out += next;
    else out += next;
  }
  return out;
}

/**
 * Escape a value for output. Commas and semicolons are escaped only for text
 * values; URI and binary values keep them (they are part of the value).
 *
 * @param {string} text
 * @param {boolean} [textValue]
 * @returns {string}
 */
export function encodeVCardValue(text, textValue = true) {
  let out = String(text).replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n');
  if (textValue) out = out.replace(/,/g, '\\,').replace(/;/g, '\\;');
  return out;
}

/**
 * Split a structured value (`N`, `ADR`, `ORG`, ...) on unescaped separators.
 * Components stay escaped so each one can be decoded independently.
 *
 * @param {string} value
 * @param {string} [delimiter] `;` for structured values, `,` for lists
 * @returns {string[]}
 */
export function splitVCardValue(value, delimiter = ';') {
  const parts = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && i + 1 < value.length) {
      current += char + value[i + 1];
      i++;
    } else if (char === delimiter) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

/** @param {string} name */
function isUriValueType(name) {
  return [
    'SOURCE', 'URL', 'PHOTO', 'LOGO', 'SOUND', 'UID', 'FBURL', 'CALADRURI', 'CALURI',
    'MEMBER', 'RELATED', 'IMPP', 'X-SOCIALPROFILE',
  ].includes(name);
}

/** @param {string} name */
function defaultValueType(name) {
  const table = {
    BDAY: 'date-and-or-time',
    ANNIVERSARY: 'date-and-or-time',
    REV: 'timestamp',
    LANG: 'language-tag',
    TZ: 'utc-offset',
  };
  return table[name] || (isUriValueType(name) ? 'uri' : 'text');
}

/**
 * Find the first colon that is not inside quotes.
 * @param {string} line
 * @returns {number}
 */
function findValueColon(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') quoted = !quoted;
    else if (char === ':' && !quoted) return i;
  }
  return -1;
}

/**
 * @param {string} left the name/params part before the colon
 * @param {number} line
 */
function parsePropertyHead(left, line) {
  const segments = splitUnquoted(left, ';');
  let nameToken = segments.shift().trim();
  let group = '';
  const dot = nameToken.indexOf('.');
  if (dot > 0) {
    group = nameToken.slice(0, dot);
    nameToken = nameToken.slice(dot + 1);
  }
  if (!/^[A-Za-z0-9-]+$/.test(nameToken)) {
    throw new VCardError(`invalid property name "${nameToken}"`, { line });
  }
  /** @type {Record<string, string[]>} */
  const params = {};
  for (const segment of segments) {
    if (!segment) continue;
    const eq = segment.indexOf('=');
    if (eq === -1) {
      // vCard 2.1 bare parameters are implicit TYPE values.
      if (!params.TYPE) params.TYPE = [];
      params.TYPE.push(decodeParameterValue(unquote(segment)));
      continue;
    }
    const rawName = segment.slice(0, eq).trim().toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(rawName)) {
      throw new VCardError(`invalid parameter name "${rawName}"`, { line });
    }
    const rawValue = segment.slice(eq + 1);
    const values = splitUnquoted(rawValue, ',')
      .map((item) => decodeParameterValue(unquote(item)))
      .filter((item, index, all) => item.length > 0 || all.length === 1);
    if (!params[rawName]) params[rawName] = [];
    params[rawName].push(...values);
  }
  return { group, name: nameToken.toUpperCase(), params };
}

/** @param {string} value @returns {string} */
function decodeQuotedPrintable(value) {
  const bytes = [];
  const text = value.replace(/=\r?\n/g, '');
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== '=') {
      if (char.charCodeAt(0) < 0x80) bytes.push(char.charCodeAt(0));
      else for (const byte of utf8Encode(char)) bytes.push(byte);
      continue;
    }
    const pair = text.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(pair)) {
      bytes.push(0x3d);
      continue;
    }
    bytes.push(Number.parseInt(pair, 16));
    i += 2;
  }
  return utf8Decode(Uint8Array.from(bytes));
}

/**
 * Parse a vCard property line into `{ group, name, params, value }`.
 * @param {string} line
 * @param {number} lineNumber
 */
function parseProperty(line, lineNumber) {
  const colon = findValueColon(line);
  if (colon === -1) throw new VCardError('property has no value separator ":"', { line: lineNumber });
  const head = parsePropertyHead(line.slice(0, colon), lineNumber);
  let value = line.slice(colon + 1);
  const encoding = (head.params.ENCODING || []).map((item) => item.toUpperCase());
  if (encoding.includes('QUOTED-PRINTABLE') || encoding.includes('QP')) {
    value = decodeQuotedPrintable(value);
    delete head.params.ENCODING;
  }
  if (head.params.CHARSET) delete head.params.CHARSET;
  return { ...head, value };
}

/**
 * @typedef {Object} VCardProperty
 * @property {string} group
 * @property {string} name
 * @property {Record<string, string[]>} params
 * @property {string} value escaped wire form, as it appears after the colon
 * @property {number} line
 */

export class VCard {
  /** @param {string} [version] */
  constructor(version = DEFAULT_VERSION) {
    this.version = String(version);
    /** @type {VCardProperty[]} */
    this.properties = [];
  }

  /**
   * Add a property. Text values are escaped for the wire; pass an array for
   * structured properties (`N`, `ADR`, `ORG`) or comma lists (`CATEGORIES`).
   *
   * @param {string} name
   * @param {string|string[]} value
   * @param {Record<string, string|string[]>} [params]
   * @param {string} [group]
   * @returns {VCardProperty}
   */
  add(name, value, params = {}, group = '') {
    const propertyName = String(name).toUpperCase();
    /** @type {Record<string, string[]>} */
    const normalized = {};
    for (const key of Object.keys(params || {})) {
      const raw = params[key];
      normalized[key.toUpperCase()] = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    }
    const valueType = (normalized.VALUE && normalized.VALUE[0]) || defaultValueType(propertyName);
    const textValue = !NON_TEXT_TYPES.has(String(valueType).toLowerCase());
    let wireValue;
    if (Array.isArray(value)) {
      const separator = STRUCTURED_SEPARATORS[propertyName] || MULTI_VALUE_SEPARATORS[propertyName] || ';';
      wireValue = value.map((part) => encodeVCardValue(part, textValue)).join(separator);
    } else {
      wireValue = encodeVCardValue(value ?? '', textValue);
    }
    const property = {
      group: String(group || ''),
      name: propertyName,
      params: normalized,
      value: wireValue,
      line: 0,
    };
    this.properties.push(property);
    return property;
  }

  /** @param {string} name @returns {VCardProperty[]} */
  getAll(name) {
    const want = String(name).toUpperCase();
    return this.properties.filter((property) => property.name === want);
  }

  /** @param {string} name @returns {VCardProperty|null} */
  get(name) {
    return this.getAll(name)[0] || null;
  }

  /** @param {string} name @returns {string[]} */
  values(name) {
    return this.getAll(name).map((property) => decodeVCardValue(property.value));
  }

  /** @param {string} name @returns {string|null} */
  value(name) {
    const values = this.values(name);
    return values.length ? values[0] : null;
  }

  /**
   * Replace every property with this name.
   * @param {string} name
   * @param {string|string[]} value
   * @param {Record<string, string|string[]>} [params]
   * @param {string} [group]
   */
  set(name, value, params = {}, group = '') {
    this.remove(name);
    return this.add(name, value, params, group);
  }

  /** @param {string} name */
  remove(name) {
    const want = String(name).toUpperCase();
    this.properties = this.properties.filter((property) => property.name !== want);
  }

  get formattedName() {
    return this.value('FN') || this.value('N') || '';
  }

  /** @returns {object} a plain contact record */
  toContact() {
    return vcardToContact(this);
  }

  /** @param {{version?: string, fold?: boolean, eol?: string}} [options] */
  toString(options = {}) {
    const version = String(options.version || this.version || DEFAULT_VERSION);
    const fold = options.fold !== false;
    const eol = options.eol == null ? EOL : String(options.eol);
    const lines = ['BEGIN:VCARD', `VERSION:${version}`];
    for (const property of this.properties) {
      if (property.name === 'VERSION' || property.name === 'BEGIN' || property.name === 'END') continue;
      lines.push(formatProperty(property));
    }
    lines.push('END:VCARD');
    return lines.map((line) => (fold ? foldVCardLine(line) : line)).join(eol) + eol;
  }

  /** @returns {Array} RFC 7095 jCard value */
  toJCard() {
    return toJCard(this);
  }
}

const STRUCTURED_SEPARATORS = Object.freeze({
  N: ';', ADR: ';', ORG: ';', GENDER: ';', CLIENTPIDMAP: ';',
});
const MULTI_VALUE_SEPARATORS = Object.freeze({
  CATEGORIES: ',', NICKNAME: ',', 'X-ABRELATEDNAMES': ',',
});

/**
 * @param {VCardProperty} property
 * @returns {string}
 */
function formatProperty(property) {
  let head = `${property.group ? `${property.group}.` : ''}${property.name}`;
  for (const key of Object.keys(property.params)) {
    const values = property.params[key];
    if (!values || values.length === 0) continue;
    head += `;${key.toUpperCase()}=${values.map((item) => {
      const text = encodeParameterValue(item);
      return /[;:,]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, "^'")}"` : text;
    }).join(',')}`;
  }
  return `${head}:${property.value}`;
}

/**
 * Parse every card in a stream of vCard data.
 * @param {string} text
 * @returns {VCard[]}
 */
export function parseVCards(text) {
  const lines = unfoldVCard(text);
  /** @type {VCard[]} */
  const cards = [];
  /** @type {VCard|null} */
  let card = null;
  /** @type {VCardProperty|null} */
  let pendingBase64 = null;
  /** @type {string|null} */
  let pendingQuotedPrintable = null;
  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    let line = lines[index];
    if (pendingQuotedPrintable !== null) {
      // A QP soft line break ends in "=" and continues on the next logical line.
      pendingQuotedPrintable += `\n${line}`;
      if (pendingQuotedPrintable.endsWith('=')) continue;
      line = pendingQuotedPrintable;
      pendingQuotedPrintable = null;
    }
    if (!line.trim()) {
      pendingBase64 = null;
      continue;
    }
    if (/^BEGIN:VCARD$/i.test(line)) {
      if (card) throw new VCardError('nested BEGIN:VCARD', { line: lineNumber });
      card = new VCard();
      pendingBase64 = null;
      continue;
    }
    if (/^END:VCARD$/i.test(line)) {
      if (!card) throw new VCardError('END:VCARD without BEGIN:VCARD', { line: lineNumber });
      cards.push(card);
      card = null;
      pendingBase64 = null;
      continue;
    }
    if (!card) {
      throw new VCardError('property outside BEGIN:VCARD/END:VCARD', { line: lineNumber });
    }
    if (/^(BEGIN|END):/i.test(line)) {
      throw new VCardError('unexpected component boundary inside vCard', { line: lineNumber });
    }
    if (pendingBase64 && /^[A-Za-z0-9+/=]+$/.test(line.trim())) {
      pendingBase64.value += line.trim();
      continue;
    }
    pendingBase64 = null;
    const colon = findValueColon(line);
    if (
      colon !== -1 &&
      /ENCODING=(QUOTED-PRINTABLE|QP)\b/i.test(line.slice(0, colon)) &&
      line.endsWith('=')
    ) {
      pendingQuotedPrintable = line;
      continue;
    }
    const property = parseProperty(line, lineNumber);
    if (property.name === 'VERSION') {
      const version = property.value.trim();
      if (!/^\d+\.\d+$/.test(version)) {
        throw new VCardError(`invalid VERSION "${version}"`, { line: lineNumber });
      }
      card.version = version;
      continue;
    }
    const encoding = (property.params.ENCODING || []).map((item) => item.toUpperCase());
    if (encoding.includes('BASE64') || encoding.includes('B')) {
      delete property.params.ENCODING;
      pendingBase64 = property;
    }
    card.properties.push(property);
  }
  if (pendingQuotedPrintable !== null) {
    throw new VCardError('unterminated quoted-printable property', { line: lines.length });
  }
  if (card) throw new VCardError('missing END:VCARD', { line: lines.length });
  return cards;
}

/** @param {string} text @returns {VCard} */
export function parseVCard(text) {
  const cards = parseVCards(text);
  if (cards.length === 0) throw new VCardError('no vCard found');
  return cards[0];
}

/**
 * Decode a base64-valued property (`PHOTO;ENCODING=b`) into bytes.
 * @param {VCardProperty|string} property
 * @returns {Uint8Array}
 */
export function decodeBase64Value(property) {
  const value = typeof property === 'string' ? property : property.value;
  return base64Decode(String(value).replace(/\s+/g, ''));
}

/** @param {Uint8Array|string} bytes @returns {string} */
export function encodeBase64Value(bytes) {
  return base64Encode(bytes);
}

// ---------------------------------------------------------------- jCard

/**
 * Convert a `VCard` to its RFC 7095 jCard representation.
 * @param {VCard} card
 * @returns {[string, Array<Array<any>>]}
 */
export function toJCard(card) {
  const properties = [['version', {}, 'text', card.version]];
  for (const property of card.properties) {
    const params = {};
    for (const key of Object.keys(property.params)) {
      if (key === 'VALUE') continue;
      const values = property.params[key];
      params[key.toLowerCase()] = values.length === 1 ? values[0] : values.slice();
    }
    if (property.group) params.group = property.group;
    const type = (property.params.VALUE && property.params.VALUE[0]) || defaultValueType(property.name);
    const separator = MULTI_VALUE_SEPARATORS[property.name] || ';';
    const value = splitVCardValue(property.value, separator).map((part) => decodeVCardValue(part));
    if (value.length > 1) properties.push([property.name.toLowerCase(), params, type, ...value]);
    else properties.push([property.name.toLowerCase(), params, type, value[0] ?? '']);
  }
  return ['vcard', properties];
}

/**
 * Build a `VCard` from an RFC 7095 jCard array.
 * @param {any} data
 * @returns {VCard}
 */
export function fromJCard(data) {
  if (!Array.isArray(data) || data.length < 2 || String(data[0]).toLowerCase() !== 'vcard') {
    throw new VCardError('a jCard is an array starting with "vcard"');
  }
  let version = DEFAULT_VERSION;
  const card = new VCard();
  for (const entry of data[1]) {
    if (!Array.isArray(entry) || entry.length < 3) {
      throw new VCardError('each jCard property is [name, params, type, value...]');
    }
    const name = String(entry[0]).toUpperCase();
    const rawParams = entry[1] || {};
    const type = String(entry[2] || 'text');
    const values = entry.slice(3);
    const params = {};
    for (const key of Object.keys(rawParams)) {
      if (key === 'group') continue;
      const raw = rawParams[key];
      params[key.toUpperCase()] = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    }
    if (name === 'VERSION') {
      version = String(values[0] ?? DEFAULT_VERSION);
      continue;
    }
    if (type && type !== 'text') params.VALUE = [type];
    const value = values.length > 1 ? values.map(String) : String(values[0] ?? '');
    card.add(name, value, params, rawParams.group || '');
  }
  card.version = version;
  return card;
}

// -------------------------------------------------------------- contacts

const KNOWN_CONTACT_PROPERTIES = new Set([
  'FN', 'N', 'NICKNAME', 'EMAIL', 'TEL', 'ADR', 'URL', 'ORG', 'TITLE', 'ROLE',
  'NOTE', 'BDAY', 'ANNIVERSARY', 'PHOTO', 'UID', 'REV', 'CATEGORIES', 'VERSION',
]);

/**
 * Flatten a card into a plain contact record. This is a convenience view, not
 * a lossless model: use the properties themselves for round-trips.
 *
 * @param {VCard} card
 * @returns {object}
 */
export function vcardToContact(card) {
  const text = (name) => card.value(name) || '';
  const typed = (name) => card.getAll(name).map((property) => {
    const types = (property.params.TYPE || []).map((item) => item.toLowerCase());
    const pref = (property.params.PREF || []).map((item) => Number.parseInt(item, 10))[0];
    return {
      value: decodeVCardValue(property.value),
      type: types[0] || '',
      types,
      pref: Number.isFinite(pref) ? pref : undefined,
      label: (property.params.LABEL || [])[0],
    };
  });
  const n = card.get('N') ? splitVCardValue(card.get('N').value).map(decodeVCardValue) : [];
  const org = card.get('ORG') ? splitVCardValue(card.get('ORG').value).map(decodeVCardValue) : [];
  const addresses = card.getAll('ADR').map((property) => {
    const parts = splitVCardValue(property.value).map(decodeVCardValue);
    return {
      poBox: parts[0] || '',
      extended: parts[1] || '',
      street: parts[2] || '',
      locality: parts[3] || '',
      region: parts[4] || '',
      postalCode: parts[5] || '',
      country: parts[6] || '',
      type: ((property.params.TYPE || [])[0] || '').toLowerCase(),
      label: (property.params.LABEL || [])[0],
    };
  });
  return {
    fn: text('FN'),
    n: {
      family: n[0] || '',
      given: n[1] || '',
      additional: n[2] || '',
      prefix: n[3] || '',
      suffix: n[4] || '',
    },
    nicknames: card.getAll('NICKNAME')
      .flatMap((property) => splitVCardValue(property.value, ',').map(decodeVCardValue)),
    emails: typed('EMAIL'),
    phones: typed('TEL'),
    addresses,
    urls: card.values('URL'),
    org: { name: org[0] || '', units: org.slice(1) },
    title: text('TITLE'),
    role: text('ROLE'),
    note: text('NOTE'),
    birthday: text('BDAY'),
    anniversary: text('ANNIVERSARY'),
    photo: text('PHOTO'),
    uid: text('UID'),
    rev: text('REV'),
    categories: card.getAll('CATEGORIES')
      .flatMap((property) => splitVCardValue(property.value, ',').map(decodeVCardValue)),
    extra: card.properties
      .filter((property) => !KNOWN_CONTACT_PROPERTIES.has(property.name))
      .reduce((out, property) => {
        if (!out[property.name]) out[property.name] = [];
        out[property.name].push(decodeVCardValue(property.value));
        return out;
      }, {}),
  };
}

/**
 * Build a card from the plain contact record produced by `vcardToContact()`.
 * @param {object} contact
 * @param {{version?: string}} [options]
 * @returns {VCard}
 */
export function contactToVCard(contact, options = {}) {
  const source = contact || {};
  const card = new VCard(options.version || DEFAULT_VERSION);
  const fn = source.fn || [source.n && source.n.given, source.n && source.n.family].filter(Boolean).join(' ');
  const name = source.n || {};
  if (name.family || name.given || name.additional || name.prefix || name.suffix) {
    card.add('N', [name.family, name.given, name.additional, name.prefix, name.suffix]
      .map((part) => part || ''));
  }
  if (fn) card.add('FN', fn);
  for (const nickname of source.nicknames || []) card.add('NICKNAME', nickname);
  for (const email of source.emails || []) {
    const record = typeof email === 'string' ? { value: email } : email;
    card.add('EMAIL', record.value, typeParams(record));
  }
  for (const phone of source.phones || []) {
    const record = typeof phone === 'string' ? { value: phone } : phone;
    const params = typeParams(record);
    if (String(record.value).startsWith('tel:')) params.VALUE = ['uri'];
    card.add('TEL', record.value, params);
  }
  for (const address of source.addresses || []) {
    const params = typeParams(address);
    if (address.label) params.LABEL = [address.label];
    card.add('ADR', [
      address.poBox, address.extended, address.street, address.locality,
      address.region, address.postalCode, address.country,
    ].map((part) => part || ''), params);
  }
  for (const url of source.urls || []) card.add('URL', url, { VALUE: ['uri'] });
  if (source.org && (source.org.name || (source.org.units || []).length)) {
    card.add('ORG', [source.org.name || '', ...(source.org.units || [])]);
  }
  for (const [propertyName, key] of [['TITLE', 'title'], ['ROLE', 'role'], ['NOTE', 'note'],
    ['BDAY', 'birthday'], ['ANNIVERSARY', 'anniversary'], ['UID', 'uid'], ['REV', 'rev']]) {
    if (source[key]) card.add(propertyName, source[key]);
  }
  if (source.photo) {
    const photo = String(source.photo);
    const params = photo.startsWith('data:') || /^https?:/i.test(photo)
      ? { VALUE: ['uri'] }
      : { ENCODING: ['b'], VALUE: ['binary'] };
    card.add('PHOTO', photo, params);
  }
  for (const category of source.categories || []) card.add('CATEGORIES', category);
  for (const nameKey of Object.keys(source.extra || {})) {
    for (const value of source.extra[nameKey]) card.add(nameKey, value);
  }
  return card;
}

/** @param {{type?: string, types?: string[], pref?: number}} record */
function typeParams(record) {
  const params = {};
  const types = record.types || (record.type ? [record.type] : []);
  if (types.length) params.TYPE = types;
  if (Number.isFinite(record.pref)) params.PREF = [String(record.pref)];
  return params;
}

// --------------------------------------------------------------- MECARD

/**
 * Parse a MECARD payload (the contact convention used in QR codes).
 *
 * ```js
 * parseMeCard('MECARD:N:Doe,John;TEL:123;EMAIL:j@example.test;;');
 * ```
 *
 * @param {string} text
 * @returns {object}
 */
export function parseMeCard(text) {
  let source = String(text).trim();
  if (!/^MECARD:/i.test(source)) throw new VCardError('not a MECARD payload');
  source = source.slice(7).replace(/;;\s*$/, '');
  /** @type {Record<string, string[]>} */
  const fields = {};
  let current = '';
  const flush = () => {
    if (!current) return;
    const colon = current.indexOf(':');
    if (colon === -1) throw new VCardError(`MECARD field has no ":": "${current}"`);
    const key = current.slice(0, colon).toUpperCase();
    if (!fields[key]) fields[key] = [];
    fields[key].push(current.slice(colon + 1));
    current = '';
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '\\' && i + 1 < source.length) {
      current += char + source[++i];
    } else if (char === ';') {
      flush();
    } else {
      current += char;
    }
  }
  flush();
  const unescape = (value) => decodeVCardValue(value);
  const name = fields.N ? unescape(fields.N[0]).split(',') : [];
  return {
    n: { family: name[0] || '', given: name[1] || '' },
    fn: name.length > 1 ? `${name[1]} ${name[0]}`.trim() : (name[0] || ''),
    phones: (fields.TEL || []).map(unescape),
    emails: (fields.EMAIL || []).map(unescape),
    addresses: (fields.ADR || []).map(unescape),
    urls: (fields.URL || []).map(unescape),
    birthday: fields.BDAY ? unescape(fields.BDAY[0]) : '',
    note: fields.NOTE ? unescape(fields.NOTE[0]) : '',
  };
}

/**
 * Encode a contact record as a MECARD payload.
 * @param {object} contact
 * @returns {string}
 */
export function formatMeCard(contact) {
  const source = contact || {};
  const escape = (value) => String(value).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/:/g, '\\:');
  const fields = [];
  const name = source.n || {};
  if (name.family || name.given) fields.push(`N:${escape(name.family || '')},${escape(name.given || '')}`);
  for (const phone of source.phones || []) {
    fields.push(`TEL:${escape(typeof phone === 'string' ? phone : phone.value)}`);
  }
  for (const email of source.emails || []) {
    fields.push(`EMAIL:${escape(typeof email === 'string' ? email : email.value)}`);
  }
  if (source.addresses && source.addresses.length) {
    const address = source.addresses[0];
    const text = typeof address === 'string'
      ? address
      : [address.street, address.locality, address.region, address.postalCode]
        .filter(Boolean).join(',');
    if (text) fields.push(`ADR:${escape(text)}`);
  }
  for (const url of source.urls || []) fields.push(`URL:${escape(url)}`);
  if (source.birthday) fields.push(`BDAY:${escape(source.birthday)}`);
  if (source.note) fields.push(`NOTE:${escape(source.note)}`);
  return `MECARD:${fields.join(';')};;`;
}

export { DEFAULT_VERSION as VCARD_DEFAULT_VERSION };
