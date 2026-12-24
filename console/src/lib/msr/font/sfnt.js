/**
 * SFNT and WOFF1 container parsing.
 *
 * A TrueType/OpenType file is an SFNT: a 12-byte offset table followed by one
 * 16-byte directory entry per table. WOFF1 wraps the same tables in a 44-byte
 * header plus a 20-byte directory, compressing each table with zlib when that
 * saves space. `convertWoffToSfnt` rebuilds a real SFNT, recalculating table
 * checksums and the `head.checkSumAdjustment` field.
 *
 * Everything here is pure ECMAScript over `Uint8Array`; WOFF2 lives in
 * `woff2.js`, which inflates its Brotli stream and reconstructs transformed
 * `glyf`/`loca`/`hmtx` tables before calling `buildSfnt` here.
 */

import { toBytes } from '../stdlib/bytes.js';
import { zlibInflate } from '../stdlib/zlib.js';

/** @param {string} message @param {number} [offset] @returns {never} */
function fail(message, offset) {
  throw new FontError(offset === undefined ? message : `${message} at byte ${offset}`, offset);
}

export class FontError extends Error {
  /** @param {string} message @param {number} [offset] */
  constructor(message, offset) {
    super(message);
    this.name = 'FontError';
    /** @type {number|undefined} */
    this.offset = offset;
  }
}

/** @param {Uint8Array} data @param {number} offset */
export function readU16(data, offset) {
  if (offset < 0 || offset + 2 > data.length) fail('unexpected end of font data', offset);
  return (data[offset] << 8) | data[offset + 1];
}

/** @param {Uint8Array} data @param {number} offset */
export function readS16(data, offset) {
  const value = readU16(data, offset);
  return value & 0x8000 ? value - 0x10000 : value;
}

/** @param {Uint8Array} data @param {number} offset */
export function readU32(data, offset) {
  if (offset < 0 || offset + 4 > data.length) fail('unexpected end of font data', offset);
  return ((data[offset] * 0x1000000) + (data[offset + 1] << 16) +
    (data[offset + 2] << 8) + data[offset + 3]) >>> 0;
}

/** @param {Uint8Array} data @param {number} offset */
export function readS32(data, offset) {
  const value = readU32(data, offset);
  return value > 0x7fffffff ? value - 0x100000000 : value;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeU16(data, offset, value) {
  if (offset < 0 || offset + 2 > data.length) fail('write past end of font data', offset);
  data[offset] = (value >>> 8) & 0xff;
  data[offset + 1] = value & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeU32(data, offset, value) {
  if (offset < 0 || offset + 4 > data.length) fail('write past end of font data', offset);
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

/** @param {Uint8Array} data @param {number} offset */
export function readTag(data, offset) {
  if (offset < 0 || offset + 4 > data.length) fail('unexpected end of font data', offset);
  return String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
}

/**
 * Sum of big-endian 32-bit words, padding a short tail with zeroes.
 * @param {Uint8Array} data
 * @param {number} [start]
 * @param {number} [end]
 * @returns {number}
 */
export function checksum(data, start = 0, end = data.length) {
  let sum = 0;
  for (let offset = start; offset < end; offset += 4) {
    const b0 = data[offset] ?? 0;
    const b1 = data[offset + 1] ?? 0;
    const b2 = data[offset + 2] ?? 0;
    const b3 = data[offset + 3] ?? 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

/** @param {Uint8Array} input */
export function detectFontFormat(input) {
  const data = toBytes(input);
  if (data.length < 4) return 'unknown';
  const signature = readU32(data, 0);
  if (signature === 0x774f4646) return 'woff';
  if (signature === 0x774f4632) return 'woff2';
  if (signature === 0x00010000 || signature === 0x4f54544f || signature === 0x74727565) {
    return 'sfnt';
  }
  return 'unknown';
}

/** One entry in an SFNT or WOFF table directory. */
export class TableEntry {
  /**
   * @param {string} tag
   * @param {{offset:number, length:number, checksum:number,
   *          compressed?:boolean, compressedLength?:number}} init
   */
  constructor(tag, init) {
    this.tag = tag;
    this.offset = init.offset;
    this.length = init.length;
    this.checksum = init.checksum;
    this.compressed = Boolean(init.compressed);
    this.compressedLength = init.compressedLength ?? init.length;
  }
}

/** Parsed SFNT offset table and directory. */
export class SfntDirectory {
  /**
   * @param {Uint8Array} data
   * @param {number} version
   * @param {number} numTables
   * @param {number} searchRange
   * @param {number} entrySelector
   * @param {number} rangeShift
   * @param {Map<string, TableEntry>} tables
   */
  constructor(data, version, numTables, searchRange, entrySelector, rangeShift, tables) {
    this.data = data;
    this.version = version;
    this.numTables = numTables;
    this.searchRange = searchRange;
    this.entrySelector = entrySelector;
    this.rangeShift = rangeShift;
    /** @type {Map<string, TableEntry>} */
    this.tables = tables;
  }

  /** @param {string} tag */
  has(tag) {
    return this.tables.has(tag);
  }

  /** @param {string} tag @returns {TableEntry|null} */
  entry(tag) {
    return this.tables.get(tag) ?? null;
  }

  /**
   * Raw table bytes. Returns `null` when the table is absent.
   * @param {string} tag
   * @returns {Uint8Array|null}
   */
  table(tag) {
    const entry = this.tables.get(tag);
    if (!entry) return null;
    return this.data.subarray(entry.offset, entry.offset + entry.length);
  }

  /** @param {string} tag */
  requireTable(tag) {
    const data = this.table(tag);
    if (!data) fail(`required font table "${tag}" is missing`);
    return data;
  }
}

/**
 * Parse an SFNT offset table and table directory.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {SfntDirectory}
 */
export function parseSfnt(input) {
  const data = toBytes(input);
  if (data.length < 12) fail('font is shorter than an SFNT header');
  const version = readU32(data, 0);
  if (version !== 0x00010000 && version !== 0x4f54544f && version !== 0x74727565) {
    fail(`unsupported SFNT version 0x${version.toString(16)}`);
  }
  const numTables = readU16(data, 4);
  if (numTables === 0) fail('SFNT has no tables');
  if (data.length < 12 + numTables * 16) fail('SFNT table directory is truncated');
  const searchRange = readU16(data, 6);
  const entrySelector = readU16(data, 8);
  const rangeShift = readU16(data, 10);
  /** @type {Map<string, TableEntry>} */
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const base = 12 + i * 16;
    const tag = readTag(data, base);
    const tableChecksum = readU32(data, base + 4);
    const offset = readU32(data, base + 8);
    const length = readU32(data, base + 12);
    if (offset + length > data.length) fail(`table "${tag}" extends past end of font`, base);
    if (tables.has(tag)) fail(`duplicate font table "${tag}"`, base);
    tables.set(tag, new TableEntry(tag, {
      offset,
      length,
      checksum: tableChecksum,
    }));
  }
  return new SfntDirectory(data, version, numTables, searchRange, entrySelector, rangeShift, tables);
}

/** Parsed WOFF1 header and directory. */
export class WoffDirectory {
  /**
   * @param {Uint8Array} data
   * @param {object} header
   * @param {Map<string, TableEntry>} tables
   */
  constructor(data, header, tables) {
    this.data = data;
    this.header = header;
    /** @type {Map<string, TableEntry>} */
    this.tables = tables;
  }

  /** @param {string} tag */
  has(tag) {
    return this.tables.has(tag);
  }

  /** @param {string} tag */
  entry(tag) {
    return this.tables.get(tag) ?? null;
  }

  /**
   * Decompress (when needed) one table.
   * @param {string} tag
   * @param {{verify?:boolean}} [options]
   * @returns {Uint8Array|null}
   */
  table(tag, options = {}) {
    const entry = this.tables.get(tag);
    if (!entry) return null;
    const raw = this.data.subarray(entry.offset, entry.offset + entry.compressedLength);
    let bytes;
    if (entry.compressed) {
      try {
        bytes = zlibInflate(raw);
      } catch (error) {
        fail(`table "${tag}" failed to inflate: ${error.message}`, entry.offset);
      }
    } else {
      bytes = raw;
    }
    if (bytes.length !== entry.length) {
      fail(`table "${tag}" decompressed to ${bytes.length} bytes, expected ${entry.length}`, entry.offset);
    }
    if (options.verify) {
      const copy = tag === 'head' ? zeroHeadAdjustment(bytes) : bytes;
      if (checksum(copy) !== entry.checksum) {
        fail(`table "${tag}" checksum mismatch`, entry.offset);
      }
    }
    return bytes;
  }
}

/** @param {Uint8Array} input */
export function parseWoff(input) {
  const data = toBytes(input);
  if (data.length < 44) fail('font is shorter than a WOFF header');
  if (readU32(data, 0) !== 0x774f4646) fail('not a WOFF1 font');
  const flavor = readU32(data, 4);
  const length = readU32(data, 8);
  const numTables = readU16(data, 12);
  const reserved = readU16(data, 14);
  const totalSfntSize = readU32(data, 16);
  const majorVersion = readU16(data, 20);
  const minorVersion = readU16(data, 22);
  const metaOffset = readU32(data, 24);
  const metaLength = readU32(data, 28);
  const metaOrigLength = readU32(data, 32);
  const privOffset = readU32(data, 36);
  const privLength = readU32(data, 40);
  if (length !== data.length) fail(`WOFF length is ${length}, file is ${data.length} bytes`);
  if (reserved !== 0) fail('WOFF reserved field is not zero');
  if (numTables === 0) fail('WOFF has no tables');
  if (data.length < 44 + numTables * 20) fail('WOFF table directory is truncated');
  if (metaOffset && metaOffset + metaLength > data.length) fail('WOFF metadata extends past end');
  if (privOffset && privOffset + privLength > data.length) fail('WOFF private data extends past end');

  /** @type {Map<string, TableEntry>} */
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const base = 44 + i * 20;
    const tag = readTag(data, base);
    const offset = readU32(data, base + 4);
    const compressedLength = readU32(data, base + 8);
    const tableLength = readU32(data, base + 12);
    const tableChecksum = readU32(data, base + 16);
    if (compressedLength > tableLength) {
      fail(`table "${tag}" compressed length exceeds original length`, base);
    }
    if (offset + compressedLength > data.length) {
      fail(`table "${tag}" extends past end of file`, base);
    }
    if (tables.has(tag)) fail(`duplicate WOFF table "${tag}"`, base);
    tables.set(tag, new TableEntry(tag, {
      offset,
      length: tableLength,
      checksum: tableChecksum,
      compressed: compressedLength < tableLength,
      compressedLength,
    }));
  }
  return new WoffDirectory(data, {
    flavor,
    length,
    numTables,
    reserved,
    totalSfntSize,
    majorVersion,
    minorVersion,
    metaOffset,
    metaLength,
    metaOrigLength,
    privOffset,
    privLength,
  }, tables);
}

/** @param {Uint8Array} data */
function zeroHeadAdjustment(data) {
  if (data.length < 12) return data;
  const copy = Uint8Array.from(data);
  copy[8] = copy[9] = copy[10] = copy[11] = 0;
  return copy;
}

/**
 * Rebuild an SFNT from a WOFF1 file.
 *
 * Table checksums and `head.checkSumAdjustment` are recomputed, so the result
 * passes the standard whole-font `0xB1B0AFBA` checksum test.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{verify?:boolean}} [options]
 * @returns {Uint8Array}
 */
export function convertWoffToSfnt(input, options = {}) {
  const woff = parseWoff(input);
  const entries = [...woff.tables.values()].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  /** @type {Array<{tag:string, data:Uint8Array}>} */
  const tables = entries.map((entry) => ({
    tag: entry.tag,
    data: woff.table(entry.tag, { verify: options.verify === true }),
  }));
  return buildSfnt(woff.header.flavor, tables);
}

/**
 * Assemble an SFNT from already-uncompressed table data.
 *
 * Tables are written in tag order, checksums and `head.checkSumAdjustment`
 * are recomputed, and every table is padded to a four-byte boundary.
 *
 * @param {number} flavor SFNT version / font flavor
 * @param {Array<{tag:string, data:Uint8Array}>} tableList
 * @returns {Uint8Array}
 */
export function buildSfnt(flavor, tableList) {
  const tables = [...tableList].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const numTables = tables.length;
  let searchRange = 1;
  let entrySelector = 0;
  while (searchRange * 2 <= numTables) {
    searchRange *= 2;
    entrySelector++;
  }
  searchRange *= 16;
  const rangeShift = numTables * 16 - searchRange;

  let size = 12 + numTables * 16;
  const offsets = [];
  for (const table of tables) {
    offsets.push(size);
    size += table.data.length;
    size = (size + 3) & ~3;
  }
  const out = new Uint8Array(size);

  writeU32(out, 0, flavor);
  writeU16(out, 4, numTables);
  writeU16(out, 6, searchRange);
  writeU16(out, 8, entrySelector);
  writeU16(out, 10, rangeShift);

  for (let i = 0; i < numTables; i++) {
    const table = tables[i];
    const base = 12 + i * 16;
    const offset = offsets[i];
    // The head table checksum is defined with checkSumAdjustment = 0.
    const data = table.tag === 'head' ? zeroHeadAdjustment(table.data) : table.data;
    const tableChecksum = checksum(data);
    for (let j = 0; j < 4; j++) out[base + j] = table.tag.charCodeAt(j);
    writeU32(out, base + 4, tableChecksum);
    writeU32(out, base + 8, offset);
    writeU32(out, base + 12, table.data.length);
    out.set(table.data, offset);
  }

  const head = tables.find((table) => table.tag === 'head');
  if (head) {
    const headOffset = offsets[tables.indexOf(head)];
    writeU32(out, headOffset + 8, 0);
    const adjustment = (0xb1b0afba - checksum(out)) >>> 0;
    writeU32(out, headOffset + 8, adjustment);
  }
  return out;
}

/**
 * Verify a whole SFNT checksum, as produced by `convertWoffToSfnt`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function verifySfntChecksum(input) {
  return checksum(toBytes(input)) === 0xb1b0afba;
}
