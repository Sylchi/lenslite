/**
 * LDIF (RFC 2849) reader and writer.
 *
 * Handles content records, `changetype: modify` and `modrdn` change records,
 * base64 and URL value forms, line folding, comments and the optional
 * `version: 1` header. Values are returned both as text and as raw bytes, so
 * binary attributes and non-UTF-8 legacy directories survive a round-trip.
 *
 * ```js
 * const { entries } = parseLdif(text);
 * entries[0].attributes[0].values;    // ['Jane Doe']
 * formatLdif(entries);                // canonical LDIF
 * ```
 *
 * URL values (`attr:< file:///...`) are not fetched by this module: pass
 * `resolveUrl(url)` returning bytes, or the parser throws.
 */

import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../stdlib/bytes.js';

export class LdifError extends Error {
  /** @param {string} message @param {{line?: number}} [info] */
  constructor(message, info = {}) {
    super(info.line === undefined ? message : `line ${info.line}: ${message}`);
    this.name = 'LdifError';
    this.line = info.line;
  }
}

const EOL = '\r\n';
const FOLD_WIDTH = 76;

/**
 * @typedef {Object} LdifAttribute
 * @property {string} name
 * @property {string[]} values text form (UTF-8 decoded)
 * @property {Uint8Array[]} bytes raw form
 * @property {number} line
 */

/**
 * @typedef {Object} LdifModification
 * @property {'add'|'delete'|'replace'} op
 * @property {string} name
 * @property {string[]} values
 * @property {Uint8Array[]} bytes
 * @property {number} line
 */

/**
 * @typedef {Object} LdifEntry
 * @property {string} dn
 * @property {string|null} changetype
 * @property {LdifAttribute[]} attributes
 * @property {LdifModification[]} mods
 * @property {Array<{oid: string, criticality: boolean, value: string}>} controls
 * @property {string} [newRdn]
 * @property {boolean} [deleteOldRdn]
 * @property {string} [newSuperior]
 * @property {number} line
 */

/** @param {string} text */
function unfoldLdif(text) {
  const physical = String(text).replace(/^\ufeff/, '').split(/\r\n|\n|\r/);
  const logical = [];
  for (const line of physical) {
    if (line[0] === ' ') {
      if (!logical.length) throw new LdifError('continuation line without a previous line', {
        line: logical.length + 1,
      });
      logical[logical.length - 1] += line.slice(1);
    } else {
      logical.push(line);
    }
  }
  return logical;
}

/**
 * @param {string} line
 * @returns {{name: string, kind: 'text'|'base64'|'url', value: string}}
 */
function parseValueLine(line, lineNumber) {
  const nameMatch = /^([A-Za-z0-9;.\-]+)(:<|:{1,2})(.*)$/.exec(line);
  if (!nameMatch) {
    throw new LdifError(`malformed LDIF line "${line.slice(0, 40)}"`, { line: lineNumber });
  }
  const [, name, separator, raw] = nameMatch;
  if (separator === ':<') {
    return { name, kind: 'url', value: raw.trim() };
  }
  if (separator === '::') {
    const text = raw.trim();
    if (!/^[A-Za-z0-9+/=]*$/.test(text)) {
      throw new LdifError(`invalid base64 value for "${name}"`, { line: lineNumber });
    }
    return { name, kind: 'base64', value: text };
  }
  return { name, kind: 'text', value: raw.startsWith(' ') ? raw.slice(1) : raw };
}

/**
 * @param {{name: string, kind: string, value: string}} parsed
 * @param {number} lineNumber
 * @param {{resolveUrl?: function}} options
 * @returns {LdifAttribute}
 */
function decodeValue(parsed, lineNumber, options) {
  let bytes;
  if (parsed.kind === 'url') {
    if (typeof options.resolveUrl !== 'function') {
      throw new LdifError(`URL value "${parsed.value}" needs a resolveUrl callback`, {
        line: lineNumber,
      });
    }
    const resolved = options.resolveUrl(parsed.value);
    if (resolved == null) throw new LdifError(`cannot resolve URL "${parsed.value}"`, { line: lineNumber });
    bytes = resolved instanceof Uint8Array ? resolved : utf8Encode(String(resolved));
  } else if (parsed.kind === 'base64') {
    try {
      bytes = base64Decode(parsed.value);
    } catch (error) {
      throw new LdifError(`invalid base64 value for "${parsed.name}": ${error.message}`, {
        line: lineNumber,
      });
    }
  } else {
    bytes = utf8Encode(parsed.value);
  }
  return {
    name: parsed.name,
    values: [utf8Decode(bytes)],
    bytes: [bytes],
    line: lineNumber,
  };
}

/** @param {LdifAttribute} attribute @param {LdifAttribute} source */
function appendValue(attribute, source) {
  attribute.values.push(...source.values);
  attribute.bytes.push(...source.bytes);
}

/**
 * Parse an LDIF stream.
 *
 * @param {string} text
 * @param {{resolveUrl?: (url: string) => Uint8Array|string, allowVersion?: boolean}} [options]
 * @returns {{version: number|null, entries: LdifEntry[]}}
 */
export function parseLdif(text, options = {}) {
  const lines = unfoldLdif(text);
  /** @type {LdifEntry[]} */
  const entries = [];
  let version = null;
  /** @type {LdifEntry|null} */
  let entry = null;
  /** @type {LdifAttribute|null} */
  let attribute = null;
  /** @type {LdifModification|null} */
  let modification = null;
  let sawRecord = false;

  /** @param {number} line */
  const finishEntry = (line) => {
    if (!entry) return;
    if (!entry.dn) throw new LdifError('entry has no dn', { line: entry.line });
    entries.push(entry);
    entry = null;
    attribute = null;
    modification = null;
  };

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const line = lines[index];
    if (!line.trim()) {
      finishEntry(lineNumber);
      continue;
    }
    if (line.startsWith('#')) continue;
    if (entry && entry.changetype === 'modify' && line.trim() === '-') {
      modification = null;
      continue;
    }

    const parsed = parseValueLine(line, lineNumber);
    const key = parsed.name.toLowerCase();

    if (key === 'version') {
      if (sawRecord || entry || version !== null) {
        throw new LdifError('version must be the first line', { line: lineNumber });
      }
      if (parsed.value.trim() !== '1') {
        throw new LdifError(`unsupported LDIF version "${parsed.value.trim()}"`, { line: lineNumber });
      }
      version = 1;
      continue;
    }

    sawRecord = true;
    if (key === 'dn') {
      if (entry) throw new LdifError('dn before the previous entry ended', { line: lineNumber });
      const decoded = decodeValue(parsed, lineNumber, options);
      entry = {
        dn: decoded.values[0],
        changetype: null,
        attributes: [],
        mods: [],
        controls: [],
        line: lineNumber,
      };
      attribute = null;
      modification = null;
      continue;
    }
    if (!entry) throw new LdifError('record does not start with dn', { line: lineNumber });

    if (key === 'control') {
      const match = /^(\S+)(?:\s+(true|false))?(?:\s+(.*))?$/i.exec(parsed.value.trim());
      if (!match) throw new LdifError('malformed control line', { line: lineNumber });
      entry.controls.push({
        oid: match[1],
        criticality: (match[2] || 'false').toLowerCase() === 'true',
        value: match[3] || '',
      });
      continue;
    }

    if (key === 'changetype') {
      const change = parsed.value.trim().toLowerCase();
      if (!['add', 'delete', 'modify', 'modrdn', 'moddn'].includes(change)) {
        throw new LdifError(`unknown changetype "${parsed.value.trim()}"`, { line: lineNumber });
      }
      if (entry.changetype) throw new LdifError('duplicate changetype', { line: lineNumber });
      entry.changetype = change === 'moddn' ? 'modrdn' : change;
      continue;
    }

    if (entry.changetype === 'modify') {
      if (key === 'add' || key === 'delete' || key === 'replace') {
        modification = {
          op: /** @type {'add'|'delete'|'replace'} */ (key),
          name: parsed.value.trim(),
          values: [],
          bytes: [],
          line: lineNumber,
        };
        if (!modification.name) {
          throw new LdifError(`"${key}" needs an attribute name`, { line: lineNumber });
        }
        entry.mods.push(modification);
        continue;
      }
      if (parsed.name === '-') {
        modification = null;
        continue;
      }
      if (!modification) {
        throw new LdifError('modification value without add/delete/replace', { line: lineNumber });
      }
      appendValue(
        /** @type {any} */ (modification),
        decodeValue(parsed, lineNumber, options),
      );
      continue;
    }

    if (entry.changetype === 'modrdn') {
      if (key === 'newrdn') {
        entry.newRdn = decodeValue(parsed, lineNumber, options).values[0];
        continue;
      }
      if (key === 'deleteoldrdn') {
        const flag = parsed.value.trim();
        if (flag !== '0' && flag !== '1') {
          throw new LdifError('deleteoldrdn must be 0 or 1', { line: lineNumber });
        }
        entry.deleteOldRdn = flag === '1';
        continue;
      }
      if (key === 'newsuperior') {
        entry.newSuperior = decodeValue(parsed, lineNumber, options).values[0];
        continue;
      }
      throw new LdifError(`unexpected "${parsed.name}" in modrdn record`, { line: lineNumber });
    }

    if (entry.changetype === 'delete') {
      throw new LdifError('delete records cannot carry attributes', { line: lineNumber });
    }

    // Content record, or the attribute block of an add record.
    if (attribute && attribute.name.toLowerCase() === key) {
      appendValue(attribute, decodeValue(parsed, lineNumber, options));
    } else {
      attribute = decodeValue(parsed, lineNumber, options);
      entry.attributes.push(attribute);
    }
  }
  finishEntry(lines.length);
  return { version, entries };
}

/**
 * Parse a single entry (content or change record).
 * @param {string} text
 * @param {object} [options]
 * @returns {LdifEntry}
 */
export function parseLdifEntry(text, options = {}) {
  const { entries } = parseLdif(text, options);
  if (entries.length !== 1) throw new LdifError(`expected one entry, found ${entries.length}`);
  return entries[0];
}

/** @param {string} name @returns {boolean} */
function nameNeedsBase64(name) {
  return name === '' || /[^A-Za-z0-9;.\-]/.test(name);
}

/**
 * Decide whether a value can be written as a safe string.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function isSafeValue(bytes) {
  if (bytes.length === 0) return true;
  if (bytes[0] === 0x20 || bytes[0] === 0x3a || bytes[0] === 0x3c) return false;
  if (bytes[bytes.length - 1] === 0x20) return false;
  for (const byte of bytes) {
    if (byte !== 0x09 && (byte < 0x20 || byte > 0x7e)) return false;
  }
  return true;
}

/**
 * @param {string} name
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function formatValueLine(name, bytes) {
  if (!nameNeedsBase64(name) && isSafeValue(bytes)) {
    return `${name}:${bytes.length ? ` ${utf8Decode(bytes)}` : ''}`;
  }
  return `${name}:: ${base64Encode(bytes)}`;
}

/**
 * Fold a logical line at 76 columns. Continuation lines start with one space.
 * @param {string} line
 * @param {number} [width]
 * @returns {string}
 */
export function foldLdifLine(line, width = FOLD_WIDTH) {
  if (width < 8) throw new RangeError('fold width must be at least 8');
  if (line.length <= width) return line;
  const parts = [];
  let offset = 0;
  let available = width;
  while (offset < line.length) {
    parts.push(line.slice(offset, offset + available));
    offset += available;
    available = width - 1;
  }
  return parts.join(`${EOL} `);
}

/** @param {string} text */
function toBytes(text) {
  return text instanceof Uint8Array ? text : utf8Encode(String(text));
}

/**
 * @param {LdifAttribute|LdifModification} attribute
 * @returns {string[]}
 */
function attributeBytes(attribute) {
  if (attribute.bytes && attribute.bytes.length) return attribute.bytes;
  return (attribute.values || []).map(toBytes);
}

/**
 * Serialize entries to LDIF.
 *
 * @param {LdifEntry[]} entries
 * @param {{version?: number|null, fold?: boolean, eol?: string}} [options]
 * @returns {string}
 */
export function formatLdif(entries, options = {}) {
  const eol = options.eol == null ? EOL : String(options.eol);
  const fold = options.fold !== false;
  const includeVersion = options.version !== null && options.version !== undefined
    ? Boolean(options.version)
    : entries.some((entry) => entry.changetype);
  const records = [];
  for (const entry of entries) {
    const lines = [formatValueLine('dn', toBytes(entry.dn))];
    for (const control of entry.controls || []) {
      let text = control.oid;
      if (control.criticality) text += ' true';
      if (control.value) text += ` ${control.value}`;
      lines.push(`control: ${text}`);
    }
    if (entry.changetype) lines.push(`changetype: ${entry.changetype}`);
    if (entry.changetype === 'modify') {
      entry.mods.forEach((mod, index) => {
        lines.push(`${mod.op}: ${mod.name}`);
        for (const bytes of attributeBytes(mod)) lines.push(formatValueLine(mod.name, bytes));
        if (index < entry.mods.length - 1) lines.push('-');
      });
    } else if (entry.changetype === 'modrdn') {
      lines.push(formatValueLine('newrdn', toBytes(entry.newRdn || '')));
      lines.push(`deleteoldrdn: ${entry.deleteOldRdn ? 1 : 0}`);
      if (entry.newSuperior) lines.push(formatValueLine('newsuperior', toBytes(entry.newSuperior)));
    } else {
      for (const attribute of entry.attributes) {
        for (const bytes of attributeBytes(attribute)) {
          lines.push(formatValueLine(attribute.name, bytes));
        }
      }
    }
    records.push(lines.map((line) => (fold ? foldLdifLine(line) : line)).join(eol));
  }
  const body = records.join(eol + eol);
  const header = includeVersion ? `version: 1${eol}${eol}` : '';
  return header + body + (body ? eol : '');
}

/** @param {LdifEntry} entry @param {string} name @returns {LdifAttribute|null} */
export function getLdifAttribute(entry, name) {
  const want = String(name).toLowerCase();
  return entry.attributes.find((attribute) => attribute.name.toLowerCase() === want) || null;
}

/** @param {LdifEntry} entry @param {string} name @returns {string[]} */
export function getLdifValues(entry, name) {
  const attribute = getLdifAttribute(entry, name);
  return attribute ? attribute.values.slice() : [];
}
