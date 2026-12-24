/**
 * ESP partition-table codec.
 *
 * The binary format is the one written by ESP-IDF's `gen_esp32part.py` and
 * read by the second-stage bootloader: a sequence of 32-byte little-endian
 * entries (`<2sBBLL16sL`), an optional MD5 record, then 0xFF padding. The
 * textual form is the same CSV dialect the ESP-IDF tool accepts, including
 * type/subtype keywords, `0x`/decimal/`K`/`M` sizes and automatic offsets.
 *
 * Nothing here depends on an ESP toolchain: the codec is pure JavaScript and
 * the MD5 footer uses the owned hash implementation.
 */

import { createHash } from '../platform/crypto.js';

import { EspError } from '../errors.js';

export const PARTITION_TABLE_OFFSET = 0x8000;
export const PARTITION_TABLE_SECTOR_SIZE = 0x1000;
/** Entries plus MD5 footer; the rest of the 4 KiB sector is for signatures. */
export const PARTITION_TABLE_MAX_LEN = 0xc00;
export const PARTITION_ENTRY_SIZE = 32;
export const PARTITION_ENTRY_LABEL_LEN = 16;

export const PARTITION_MAGIC = Object.freeze([0xaa, 0x50]);
export const PARTITION_MD5_MARKER = Object.freeze([0xeb, 0xeb]);

export const PARTITION_TYPE = Object.freeze({ app: 0x00, data: 0x01 });

export const APP_SUBTYPES = Object.freeze({
  factory: 0x00,
  test: 0x20,
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`ota_${i}`, 0x10 + i])),
});

export const DATA_SUBTYPES = Object.freeze({
  ota: 0x00,
  phy: 0x01,
  nvs: 0x02,
  coredump: 0x03,
  nvs_keys: 0x04,
  efuse: 0x05,
  undefined: 0x06,
  esphttpd: 0x80,
  fat: 0x81,
  spiffs: 0x82,
  littlefs: 0x83,
});

/** Bit positions in the trailing `flags` word. */
export const PARTITION_FLAGS = Object.freeze({ encrypted: 0, readonly: 1 });

const ALIGNMENT = Object.freeze({ [PARTITION_TYPE.app]: 0x10000, [PARTITION_TYPE.data]: 0x1000 });

/** @param {number} type @returns {number} */
export function partitionAlignment(type) {
  return ALIGNMENT[type] ?? ALIGNMENT[PARTITION_TYPE.data];
}

/**
 * Parse a CSV integer (hex/decimal/binary, optional `K`/`M` suffix) or a
 * keyword from `keywords`.
 *
 * @param {string|number} value
 * @param {Record<string, number>} [keywords]
 * @returns {number}
 */
export function parsePartitionInt(value, keywords = {}) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new EspError(`not an integer: ${value}`);
    return value;
  }
  const text = String(value).trim();
  if (text === '') throw new EspError('empty numeric field');
  const lower = text.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(keywords, lower)) return keywords[lower];

  let body = lower;
  let multiplier = 1;
  if (body.endsWith('k')) {
    multiplier = 1024;
    body = body.slice(0, -1);
  } else if (body.endsWith('m')) {
    multiplier = 1024 * 1024;
    body = body.slice(0, -1);
  }
  let parsed;
  if (/^[+-]?0x[0-9a-f]+$/.test(body)) parsed = Number.parseInt(body, 16);
  else if (/^[+-]?0b[01]+$/.test(body)) parsed = Number.parseInt(body.slice(2), 2);
  else if (/^[+-]?\d+$/.test(body)) parsed = Number.parseInt(body, 10);
  else throw new EspError(`invalid numeric value "${text}"`);
  return parsed * multiplier;
}

/** @param {number} type @returns {Record<string, number>} */
function subtypesFor(type) {
  return type === PARTITION_TYPE.app ? APP_SUBTYPES : DATA_SUBTYPES;
}

/** @param {number} type @param {number} subtype */
function subtypeName(type, subtype) {
  for (const [name, value] of Object.entries(subtypesFor(type))) {
    if (value === subtype) return name;
  }
  return `0x${subtype.toString(16)}`;
}

/** @param {number} type */
function typeName(type) {
  for (const [name, value] of Object.entries(PARTITION_TYPE)) {
    if (value === type) return name;
  }
  return `0x${type.toString(16)}`;
}

/** @param {number} value @returns {string} */
function formatSize(value) {
  if (value !== 0 && value % 0x100000 === 0) return `${value / 0x100000}M`;
  if (value !== 0 && value % 0x400 === 0) return `${value / 0x400}K`;
  return `0x${value.toString(16)}`;
}

/**
 * @typedef {Object} PartitionEntry
 * @property {string} name
 * @property {number} type
 * @property {number} subtype
 * @property {number|null} offset        unset in CSV input, resolved by normalize
 * @property {number} size
 * @property {boolean} [encrypted]
 * @property {boolean} [readonly]
 * @property {number} [line]
 */

/**
 * Parse one CSV row. Columns are `name,type,subtype,offset,size,flags`.
 *
 * @param {string} line
 * @param {number} [lineNo]
 * @returns {PartitionEntry}
 */
export function parsePartitionLine(line, lineNo) {
  const fields = line.split(',').map((field) => field.trim());
  while (fields.length < 6) fields.push('');
  const [name, typeText, subtypeText, offsetText, sizeText, flagText] = fields;

  if (!name) {
    throw new EspError('partition name must not be empty', { line: lineNo });
  }
  if (!typeText) {
    throw new EspError(`partition "${name}": type is required`, { line: lineNo });
  }
  const type = parsePartitionInt(typeText, PARTITION_TYPE);
  if (type !== PARTITION_TYPE.app && type !== PARTITION_TYPE.data) {
    throw new EspError(`partition "${name}": type must be app (0) or data (1)`, { line: lineNo });
  }

  let subtype;
  if (subtypeText === '') {
    if (type === PARTITION_TYPE.app) {
      throw new EspError(`partition "${name}": app partitions need a subtype`, { line: lineNo });
    }
    subtype = DATA_SUBTYPES.undefined;
  } else {
    subtype = parsePartitionInt(subtypeText, subtypesFor(type));
  }

  const offset = offsetText === '' ? null : parsePartitionInt(offsetText);
  if (sizeText === '') {
    throw new EspError(`partition "${name}": size is required`, { line: lineNo });
  }
  const size = parsePartitionInt(sizeText);

  /** @type {PartitionEntry} */
  const entry = { name, type, subtype, offset, size, line: lineNo };
  for (const rawFlag of flagText.split(':')) {
    const flag = rawFlag.trim().toLowerCase();
    if (!flag) continue;
    if (!Object.prototype.hasOwnProperty.call(PARTITION_FLAGS, flag)) {
      throw new EspError(`partition "${name}": unknown flag "${flag}"`, { line: lineNo });
    }
    entry[flag] = true;
  }
  return entry;
}

/**
 * Parse partition-table CSV. Blank lines and `#` comments are ignored.
 *
 * @param {string} text
 * @returns {PartitionEntry[]}
 */
export function parsePartitionCsv(text) {
  /** @type {PartitionEntry[]} */
  const entries = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '' || line.startsWith('#')) continue;
    entries.push(parsePartitionLine(line, i + 1));
  }
  return entries;
}

/**
 * Resolve automatic offsets, apply the `-size - offset` convention, and
 * validate alignment, uniqueness and overlap.
 *
 * @param {PartitionEntry[]} input
 * @param {{tableOffset?: number}} [opts]
 * @returns {PartitionEntry[]}
 */
export function normalizePartitionTable(input, opts = {}) {
  const tableOffset = opts.tableOffset ?? PARTITION_TABLE_OFFSET;
  /** @type {PartitionEntry[]} */
  const entries = input.map((entry) => ({ ...entry }));
  const names = new Set();
  let lastEnd = tableOffset + PARTITION_TABLE_SECTOR_SIZE;

  for (const entry of entries) {
    const where = entry.line ? ` (line ${entry.line})` : '';
    if (names.has(entry.name)) {
      throw new EspError(`duplicate partition name "${entry.name}"${where}`);
    }
    names.add(entry.name);

    const align = partitionAlignment(entry.type);
    if (entry.offset === null || entry.offset === undefined) {
      entry.offset = Math.ceil(lastEnd / align) * align;
    }
    if (entry.size < 0) entry.size = -entry.size - entry.offset;
    if (entry.offset < tableOffset + PARTITION_TABLE_SECTOR_SIZE) {
      throw new EspError(
        `partition "${entry.name}"${where}: offset 0x${entry.offset.toString(16)} ` +
        `overlaps the partition table (first free byte is 0x${(tableOffset + PARTITION_TABLE_SECTOR_SIZE).toString(16)})`);
    }
    if (entry.offset % align !== 0) {
      throw new EspError(
        `partition "${entry.name}"${where}: offset 0x${entry.offset.toString(16)} ` +
        `is not aligned to 0x${align.toString(16)}`);
    }
    if (entry.size <= 0) {
      throw new EspError(`partition "${entry.name}"${where}: size must be positive`);
    }
    if (entry.offset < lastEnd) {
      throw new EspError(
        `partition "${entry.name}"${where}: offset 0x${entry.offset.toString(16)} ` +
        `overlaps the previous partition ending at 0x${lastEnd.toString(16)}`);
    }
    lastEnd = entry.offset + entry.size;
  }
  return entries;
}

/**
 * @param {PartitionEntry} entry
 * @returns {Buffer}
 */
export function encodePartitionEntry(entry) {
  const name = Buffer.from(entry.name, 'utf8');
  if (name.length > PARTITION_ENTRY_LABEL_LEN) {
    throw new EspError(
      `partition name "${entry.name}" is ${name.length} bytes; the limit is ${PARTITION_ENTRY_LABEL_LEN}`);
  }
  let flags = 0;
  for (const [flag, bit] of Object.entries(PARTITION_FLAGS)) {
    if (entry[flag]) flags |= 1 << bit;
  }
  const out = Buffer.alloc(PARTITION_ENTRY_SIZE);
  out.writeUInt8(PARTITION_MAGIC[0], 0);
  out.writeUInt8(PARTITION_MAGIC[1], 1);
  out.writeUInt8(entry.type & 0xff, 2);
  out.writeUInt8(entry.subtype & 0xff, 3);
  out.writeUInt32LE(entry.offset >>> 0, 4);
  out.writeUInt32LE(entry.size >>> 0, 8);
  name.copy(out, 12);
  out.writeUInt32LE(flags >>> 0, 28);
  return out;
}

/**
 * Encode a binary partition table. Raw entries are normalized first, so
 * automatic offsets and validation behave the same as the CSV path.
 *
 * @param {PartitionEntry[]} entries
 * @param {{md5?: boolean, tableOffset?: number}} [opts]
 * @returns {Buffer}
 */
export function encodePartitionTable(entries, opts = {}) {
  const normalized = normalizePartitionTable(entries, opts);
  const chunks = normalized.map(encodePartitionEntry);
  let body = Buffer.concat(chunks);
  if (opts.md5 !== false) {
    const digest = createHash('md5').update(body).digest();
    const footer = Buffer.alloc(32, 0xff);
    footer[0] = PARTITION_MD5_MARKER[0];
    footer[1] = PARTITION_MD5_MARKER[1];
    digest.copy(footer, 16);
    body = Buffer.concat([body, footer]);
  }
  if (body.length > PARTITION_TABLE_MAX_LEN) {
    throw new EspError(
      `partition table is ${body.length} bytes; the limit is ${PARTITION_TABLE_MAX_LEN}`);
  }
  const out = Buffer.alloc(PARTITION_TABLE_MAX_LEN, 0xff);
  body.copy(out, 0);
  return out;
}

/** Convenience wrapper: CSV text -> binary table. */
export function partitionCsvToBinary(text, opts = {}) {
  return encodePartitionTable(parsePartitionCsv(text), opts);
}

/**
 * Decode one 32-byte entry.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {PartitionEntry}
 */
export function decodePartitionEntry(bytes, offset = 0) {
  if (offset + PARTITION_ENTRY_SIZE > bytes.length) {
    throw new EspError('truncated partition entry', { offset });
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset + offset, PARTITION_ENTRY_SIZE);
  const magic = view.subarray(0, 2);
  if (magic[0] !== PARTITION_MAGIC[0] || magic[1] !== PARTITION_MAGIC[1]) {
    throw new EspError(
      `invalid partition magic 0x${magic[0].toString(16)}${magic[1].toString(16)} ` +
      `(expected 0xaa50)`, { offset });
  }
  const type = view.readUInt8(2);
  const subtype = view.readUInt8(3);
  const label = view.subarray(12, 28);
  const nul = label.indexOf(0);
  const name = label.subarray(0, nul === -1 ? label.length : nul).toString('utf8');
  const flags = view.readUInt32LE(28);
  /** @type {PartitionEntry} */
  const entry = {
    name,
    type,
    subtype,
    offset: view.readUInt32LE(4),
    size: view.readUInt32LE(8),
  };
  for (const [flag, bit] of Object.entries(PARTITION_FLAGS)) {
    if (flags & (1 << bit)) entry[flag] = true;
  }
  return entry;
}

/**
 * Decode a binary partition table. The MD5 footer is verified when present
 * and `verifyMd5` is not false.
 *
 * @param {Uint8Array} bytes
 * @param {{verifyMd5?: boolean}} [opts]
 * @returns {PartitionEntry[]}
 */
export function decodePartitionTable(bytes, opts = {}) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** @type {PartitionEntry[]} */
  const entries = [];
  let tableEnd = -1;
  for (let offset = 0; offset + PARTITION_ENTRY_SIZE <= data.length; offset += PARTITION_ENTRY_SIZE) {
    const chunk = data.subarray(offset, offset + PARTITION_ENTRY_SIZE);
    if (chunk.every((byte) => byte === 0xff)) {
      tableEnd = offset;
      break;
    }
    if (chunk[0] === PARTITION_MD5_MARKER[0] && chunk[1] === PARTITION_MD5_MARKER[1]) {
      const expected = createHash('md5').update(data.subarray(0, offset)).digest();
      if (opts.verifyMd5 !== false && !expected.equals(chunk.subarray(16, 32))) {
        throw new EspError(
          `partition table MD5 mismatch at 0x${offset.toString(16)}: ` +
          `computed ${expected.toString('hex')}, found ${chunk.subarray(16, 32).toString('hex')}`,
          { offset });
      }
      continue;
    }
    entries.push(decodePartitionEntry(data, offset));
  }
  if (tableEnd === -1 && data.length % PARTITION_ENTRY_SIZE !== 0) {
    throw new EspError('partition table length is not a multiple of 32 bytes');
  }
  return entries;
}

/**
 * Render entries as ESP-IDF CSV.
 *
 * @param {PartitionEntry[]} entries
 * @returns {string}
 */
export function partitionTableToCsv(entries) {
  const lines = [
    '# ESP-IDF Partition Table',
    '# Name, Type, SubType, Offset, Size, Flags',
  ];
  for (const entry of entries) {
    const flags = Object.keys(PARTITION_FLAGS)
      .filter((flag) => entry[flag]).join(':');
    lines.push([
      entry.name,
      typeName(entry.type),
      subtypeName(entry.type, entry.subtype),
      `0x${(entry.offset ?? 0).toString(16)}`,
      formatSize(entry.size),
      flags,
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}
