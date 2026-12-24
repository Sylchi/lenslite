/**
 * Pure-JS ZIP reader/writer used by the APK packager.
 *
 * The writer emits deterministic archives: DOS timestamps default to
 * 1980-01-01, entries are written in the order given, and optional alignment
 * pads a local entry's data with the same `0xd935` extra field that Android's
 * `zipalign` uses. Stored (`STORE`) entries are the default because APK
 * alignment and signature digesting care about byte offsets, not compression;
 * callers may ask for `deflate` where the size trade-off is worth it.
 *
 * The reader handles STORE and DEFLATE (via `lib/stdlib/zlib.js`), checks the
 * CRC of every extracted entry, and rejects ZIP64, encryption and multi-disk
 * archives with a located error instead of guessing.
 */

import { concatBytes, toBytes } from './bytes.js';
import { crc32, inflateRaw, deflateRaw } from './zlib.js';

export class ZipError extends Error {
  /**
   * @param {string} message
   * @param {{offset?: number, entry?: string, cause?: unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ZipError';
    this.offset = info.offset;
    this.entry = info.entry;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

export const ZIP_LOCAL_SIGNATURE = 0x04034b50;
export const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
export const ZIP_EOCD_SIGNATURE = 0x06054b50;
export const ZIP64_EOCD_SIGNATURE = 0x06064b50;
export const ZIP_DESCRIPTOR_SIGNATURE = 0x08074b50;

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

/** Extra-field id used by `zipalign` for alignment padding. */
export const ZIP_ALIGNMENT_EXTRA_ID = 0xd935;

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

/** @param {number} value @returns {Uint8Array} */
function u16(value) {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

/** @param {number} value @returns {Uint8Array} */
function u32(value) {
  return Uint8Array.of(
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  );
}

/** @param {number} value @returns {Uint8Array} */
function u64(value) {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, BigInt(value), true);
  return out;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU64(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  const value = view.getBigUint64(0, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipError('ZIP64 sizes are not supported', { offset });
  }
  return Number(value);
}

/**
 * Encode a JS `Date` (or a pre-encoded DOS timestamp) as the 32-bit DOS
 * date/time pair. The default is the earliest representable DOS time, which
 * keeps archives reproducible.
 *
 * @param {Date|number|undefined} value
 * @returns {{time: number, date: number}}
 */
function dosTimestamp(value) {
  if (typeof value === 'number') {
    return { time: value >>> 0, date: (value >>> 16) & 0xffff };
  }
  const date = value instanceof Date ? value : new Date(1980, 0, 1, 0, 0, 0);
  const year = date.getFullYear() < 1980 ? 1980 : date.getFullYear();
  return {
    time: ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      ((date.getSeconds() >> 1) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0xf) << 5) |
      (date.getDate() & 0x1f),
  };
}

/** @param {string} name @returns {Uint8Array} */
function encodeName(name) {
  const bytes = new TextEncoder().encode(name);
  if (bytes.length > MAX_U16) throw new ZipError(`ZIP entry name is too long: ${name}`);
  return bytes;
}

/**
 * Build the alignment extra field for a local entry so its data starts on an
 * `alignment` boundary. The field carries the alignment itself, matching
 * `zipalign`; readers that do not understand the id skip it.
 *
 * @param {number} offset local header offset
 * @param {number} nameLength
 * @param {number} baseExtraLength
 * @param {number} alignment power-of-two or arbitrary positive integer
 * @returns {Uint8Array}
 */
function alignmentExtra(offset, nameLength, baseExtraLength, alignment) {
  if (!Number.isInteger(alignment) || alignment < 1) {
    throw new ZipError(`invalid ZIP entry alignment ${alignment}`);
  }
  if (alignment === 1) return new Uint8Array(0);
  // Padding field: id(2) size(2) alignment(2) zero padding.  Its length is
  // chosen so that the local data offset is a multiple of `alignment`.
  const fixed = offset + LOCAL_HEADER_SIZE + nameLength + baseExtraLength + 6;
  const pad = (alignment - (fixed % alignment)) % alignment;
  const out = new Uint8Array(6 + pad);
  out[0] = ZIP_ALIGNMENT_EXTRA_ID & 0xff;
  out[1] = (ZIP_ALIGNMENT_EXTRA_ID >>> 8) & 0xff;
  const dataSize = 2 + pad;
  out[2] = dataSize & 0xff;
  out[3] = (dataSize >>> 8) & 0xff;
  out[4] = alignment & 0xff;
  out[5] = (alignment >>> 8) & 0xff;
  return out;
}

/**
 * @typedef {Object} ZipEntryInput
 * @property {string} name archive path, `/` separators
 * @property {Uint8Array|ArrayBuffer|ArrayBufferView|string} [data]
 * @property {'store'|'deflate'} [method]
 * @property {number} [alignment] alignment for the local data offset
 * @property {Uint8Array|number[]} [extra] extra field bytes stored in both headers
 * @property {number|Date} [time] modification time; defaults to 1980-01-01
 * @property {number} [mode] Unix mode bits recorded in external attributes
 * @property {string} [comment] per-entry comment
 */

/**
 * @typedef {Object} ZipWriteOptions
 * @property {string} [comment] archive comment
 * @property {Date|number} [time] default modification time for entries
 * @property {boolean} [utc] write the DOS timestamp from UTC fields
 */

/**
 * Write a ZIP archive.
 * @param {ZipEntryInput[]} entries
 * @param {ZipWriteOptions} [options]
 * @returns {Uint8Array}
 */
export function writeZip(entries, options = {}) {
  /** @type {{input: ZipEntryInput, name: Uint8Array, data: Uint8Array,
   *   method: number, crc: number, compressed: Uint8Array,
   *   time: number, date: number, extra: Uint8Array,
   *   comment: Uint8Array, mode: number, offset: number}[]} */
  const records = [];
  /** @type {Uint8Array[]} */
  const chunks = [];
  let offset = 0;

  const defaultTime = options.time === undefined ? undefined : options.time;
  for (const input of entries) {
    if (!input || typeof input.name !== 'string' || input.name.length === 0) {
      throw new ZipError('ZIP entry has no name');
    }
    const methodName = input.method || 'store';
    let method;
    if (methodName === 'store' || methodName === ZIP_METHOD_STORE) method = ZIP_METHOD_STORE;
    else if (methodName === 'deflate' || methodName === ZIP_METHOD_DEFLATE) method = ZIP_METHOD_DEFLATE;
    else throw new ZipError(`unsupported ZIP compression method "${methodName}"`,
      { entry: input.name });

    const name = encodeName(input.name);
    const data = input.data === undefined ? new Uint8Array(0)
      : typeof input.data === 'string' ? new TextEncoder().encode(input.data)
        : toBytes(input.data);
    const checksum = crc32(data);
    let compressed;
    if (method === ZIP_METHOD_STORE) {
      compressed = data;
    } else {
      compressed = deflateRaw(data);
      // Stored blocks can be larger than the input; falling back keeps the
      // archive smaller and is what most ZIP writers do for tiny entries.
      if (compressed.length >= data.length) {
        method = ZIP_METHOD_STORE;
        compressed = data;
      }
    }
    const timestamp = dosTimestamp(input.time === undefined ? defaultTime : input.time);
    const baseExtra = input.extra ? toBytes(input.extra) : new Uint8Array(0);
    if (baseExtra.length > MAX_U16 - 6) throw new ZipError('ZIP extra field is too long',
      { entry: input.name });
    const alignment = input.alignment ? alignmentExtra(
      offset, name.length, baseExtra.length, input.alignment) : new Uint8Array(0);
    const extra = concatBytes(baseExtra, alignment);
    if (extra.length > MAX_U16) throw new ZipError('ZIP extra field is too long',
      { entry: input.name });
    if (data.length > MAX_U32 || compressed.length > MAX_U32 || offset > MAX_U32) {
      throw new ZipError('ZIP64 output is not supported (entry too large)',
        { entry: input.name });
    }
    const comment = input.comment === undefined ? new Uint8Array(0)
      : new TextEncoder().encode(input.comment);
    if (comment.length > MAX_U16) throw new ZipError('ZIP entry comment is too long',
      { entry: input.name });
    const mode = input.mode === undefined ? 0o100644 : input.mode;

    const header = concatBytes(...[
      u32(ZIP_LOCAL_SIGNATURE),
      u16(20),            // version needed: 2.0
      u16(0),             // flags: no UTF-8 bit for compatibility; ASCII names are normal
      u16(method),
      u16(timestamp.time),
      u16(timestamp.date),
      u32(checksum),
      u32(compressed.length),
      u32(data.length),
      u16(name.length),
      u16(extra.length),
      name,
      extra,
      compressed,
    ]);
    records.push({
      input, name, data, method, crc: checksum, compressed,
      time: timestamp.time, date: timestamp.date, extra,
      comment, mode, offset,
    });
    chunks.push(header);
    offset += header.length;
  }

  const centralStart = offset;
  for (const record of records) {
    const centralExtra = record.input.extra ? toBytes(record.input.extra) : new Uint8Array(0);
    const header = concatBytes(...[
      u32(ZIP_CENTRAL_SIGNATURE),
      u16(0x031e),        // version made by: Unix, 3.0
      u16(20),            // version needed
      u16(0),             // flags
      u16(record.method),
      u16(record.time),
      u16(record.date),
      u32(record.crc),
      u32(record.compressed.length),
      u32(record.data.length),
      u16(record.name.length),
      u16(centralExtra.length),
      u16(record.comment.length),
      u16(0),             // disk number
      u16(0),             // internal attributes
      u32(((record.mode & 0xffff) << 16) >>> 0),
      u32(record.offset),
      record.name,
      centralExtra,
      record.comment,
    ]);
    chunks.push(header);
    offset += header.length;
  }
  const centralSize = offset - centralStart;
  if (records.length > MAX_U16) throw new ZipError('too many ZIP entries for a non-ZIP64 archive');
  if (centralStart > MAX_U32 || centralSize > MAX_U32) {
    throw new ZipError('ZIP64 output is not supported (central directory too large)');
  }
  const archiveComment = options.comment === undefined ? new Uint8Array(0)
    : new TextEncoder().encode(options.comment);
  if (archiveComment.length > MAX_U16) throw new ZipError('ZIP comment is too long');
  chunks.push(concatBytes(...[
    u32(ZIP_EOCD_SIGNATURE),
    u16(0), u16(0),
    u16(records.length), u16(records.length),
    u32(centralSize),
    u32(centralStart),
    u16(archiveComment.length),
    archiveComment,
  ]));
  return concatBytes(...chunks);
}

/**
 * Find the End Of Central Directory record.
 * @param {Uint8Array} bytes
 * @returns {{offset: number, entries: number, cdSize: number, cdOffset: number,
 *   comment: Uint8Array}}
 */
export function findEndOfCentralDirectory(bytes) {
  const data = toBytes(bytes);
  if (data.length < EOCD_SIZE) throw new ZipError('not a ZIP archive (too short)');
  const earliest = data.length > EOCD_SIZE + MAX_U16 ? data.length - EOCD_SIZE - MAX_U16 : 0;
  for (let offset = data.length - EOCD_SIZE; offset >= earliest; offset--) {
    if (readU32(data, offset) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = readU16(data, offset + 20);
    if (offset + EOCD_SIZE + commentLength > data.length) continue;
    const disk = readU16(data, offset + 4);
    const cdDisk = readU16(data, offset + 6);
    if (disk !== 0 || cdDisk !== 0) {
      throw new ZipError('multi-disk ZIP archives are not supported', { offset });
    }
    const entries = readU16(data, offset + 10);
    const cdSize = readU32(data, offset + 12);
    const cdOffset = readU32(data, offset + 16);
    if (cdOffset === MAX_U32 || entries === MAX_U16) {
      throw new ZipError('ZIP64 archives are not supported', { offset });
    }
    return {
      offset, entries, cdSize, cdOffset,
      comment: data.subarray(offset + EOCD_SIZE, offset + EOCD_SIZE + commentLength),
    };
  }
  throw new ZipError('not a ZIP archive (no end-of-central-directory record)');
}

/**
 * @typedef {Object} ZipEntryInfo
 * @property {string} name
 * @property {number} method
 * @property {number} crc
 * @property {number} compressedSize
 * @property {number} size
 * @property {number} localOffset
 * @property {number} dataOffset
 * @property {number} time
 * @property {number} date
 * @property {number} mode
 * @property {number} flags
 * @property {Uint8Array} extra
 * @property {Uint8Array} comment
 */

/**
 * Read the central directory without extracting entry data.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} archive
 * @returns {{entries: ZipEntryInfo[], comment: Uint8Array, cdOffset: number,
 *   cdSize: number, eocdOffset: number}}
 */
export function listZip(archive) {
  const data = toBytes(archive);
  const eocd = findEndOfCentralDirectory(data);
  const entries = [];
  let offset = eocd.cdOffset;
  const end = eocd.cdOffset + eocd.cdSize;
  if (end > data.length) throw new ZipError('truncated ZIP central directory');
  while (offset < end) {
    if (offset + CENTRAL_HEADER_SIZE > end) throw new ZipError('truncated ZIP central directory');
    const signature = readU32(data, offset);
    if (signature !== ZIP_CENTRAL_SIGNATURE) {
      if (signature === ZIP64_EOCD_SIGNATURE) throw new ZipError('ZIP64 archives are not supported');
      throw new ZipError('bad ZIP central-directory signature', { offset });
    }
    const flags = readU16(data, offset + 8);
    const method = readU16(data, offset + 10);
    const time = readU16(data, offset + 12);
    const date = readU16(data, offset + 14);
    const crc = readU32(data, offset + 16);
    const compressedSize = readU32(data, offset + 20);
    const size = readU32(data, offset + 24);
    const nameLength = readU16(data, offset + 28);
    const extraLength = readU16(data, offset + 30);
    const commentLength = readU16(data, offset + 32);
    const externalAttributes = readU32(data, offset + 38);
    const localOffset = readU32(data, offset + 42);
    const next = offset + CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
    if (next > end) throw new ZipError('truncated ZIP central-directory entry', { offset });
    const name = new TextDecoder().decode(
      data.subarray(offset + CENTRAL_HEADER_SIZE, offset + CENTRAL_HEADER_SIZE + nameLength));
    const extraStart = offset + CENTRAL_HEADER_SIZE + nameLength;
    const extra = data.subarray(extraStart, extraStart + extraLength);
    const comment = data.subarray(extraStart + extraLength, next);

    if (localOffset + LOCAL_HEADER_SIZE > data.length) {
      throw new ZipError(`ZIP entry "${name}" points outside the archive`, { entry: name });
    }
    if (readU32(data, localOffset) !== ZIP_LOCAL_SIGNATURE) {
      throw new ZipError(`ZIP entry "${name}" has a bad local-header signature`, { entry: name });
    }
    const localNameLength = readU16(data, localOffset + 26);
    const localExtraLength = readU16(data, localOffset + 28);
    const dataOffset = localOffset + LOCAL_HEADER_SIZE + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > data.length) {
      throw new ZipError(`ZIP entry "${name}" data is truncated`, { entry: name });
    }
    entries.push({
      name, method, crc, compressedSize, size, localOffset, dataOffset,
      time, date, mode: (externalAttributes >>> 16) & 0xffff,
      flags, extra, comment,
    });
    offset = next;
  }
  return {
    entries, comment: eocd.comment,
    cdOffset: eocd.cdOffset, cdSize: eocd.cdSize, eocdOffset: eocd.offset,
  };
}

/**
 * Extract one entry (or all entries) from a ZIP archive.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} archive
 * @param {string} [name] entry to extract; omitted means all entries
 * @param {{verify?: boolean}} [options]
 * @returns {Uint8Array|Map<string, Uint8Array>}
 */
export function readZip(archive, name, options = {}) {
  const data = toBytes(archive);
  const listing = listZip(data);
  const verify = options.verify !== false;
  /** @type {Map<string, Uint8Array>} */
  const out = new Map();
  for (const entry of listing.entries) {
    if (name !== undefined && entry.name !== name) continue;
    if (entry.flags & 1) throw new ZipError(`ZIP entry "${entry.name}" is encrypted`,
      { entry: entry.name });
    let bytes;
    if (entry.method === ZIP_METHOD_STORE) {
      bytes = data.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    } else if (entry.method === ZIP_METHOD_DEFLATE) {
      try {
        bytes = inflateRaw(
          data.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize)).data;
      } catch (error) {
        throw new ZipError(`cannot inflate ZIP entry "${entry.name}"`,
          { entry: entry.name, cause: error });
      }
    } else {
      throw new ZipError(`unsupported ZIP compression method ${entry.method} for "${entry.name}"`,
        { entry: entry.name });
    }
    if (bytes.length !== entry.size) {
      throw new ZipError(`ZIP entry "${entry.name}" has size ${bytes.length}, expected ${entry.size}`,
        { entry: entry.name });
    }
    if (verify) {
      const actual = crc32(bytes);
      if (actual !== entry.crc) {
        throw new ZipError(`ZIP entry "${entry.name}" has a CRC mismatch`,
          { entry: entry.name });
      }
    }
    out.set(entry.name, bytes);
  }
  if (name !== undefined && !out.has(name)) {
    throw new ZipError(`ZIP entry "${name}" not found`);
  }
  return name === undefined ? out : out.get(name);
}

/**
 * Locate the APK Signing Block immediately before the central directory.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} archive
 * @returns {{offset: number, size: number, pairs: {id: number, value: Uint8Array}[]}|null}
 */
export function findApkSigningBlock(archive) {
  const data = toBytes(archive);
  const eocd = findEndOfCentralDirectory(data);
  if (eocd.cdOffset < 32) return null;
  const footer = eocd.cdOffset - 24;
  const magic = 'APK Sig Block 42';
  for (let i = 0; i < magic.length; i++) {
    if (data[footer + 8 + i] !== magic.charCodeAt(i)) return null;
  }
  const size = readU64(data, footer);
  if (size < 24 || size + 8 > eocd.cdOffset) {
    throw new ZipError('invalid APK Signing Block size');
  }
  const start = eocd.cdOffset - size - 8;
  if (start < 0 || readU64(data, start) !== size) {
    throw new ZipError('invalid APK Signing Block header');
  }
  const pairs = [];
  let offset = start + 8;
  const pairsEnd = start + size - 16;
  while (offset < pairsEnd) {
    if (offset + 8 > pairsEnd) throw new ZipError('truncated APK Signing Block pair length');
    const length = readU64(data, offset);
    if (length < 4 || offset + 8 + length > pairsEnd) {
      throw new ZipError('invalid APK Signing Block pair length');
    }
    const id = readU32(data, offset + 8);
    const value = data.subarray(offset + 12, offset + 8 + length);
    pairs.push({ id, value });
    offset += 8 + length;
  }
  return { offset: start, size: size + 8, pairs };
}

/**
 * Resolve the APK signing-block insertion point for an unsigned archive.
 * Returns the central-directory offset, which is where the block is inserted.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} archive
 * @returns {number}
 */
export function apkSigningBlockOffset(archive) {
  return findEndOfCentralDirectory(toBytes(archive)).cdOffset;
}

export { u16, u32, u64, readU16, readU32, readU64 };
