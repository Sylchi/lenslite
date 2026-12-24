/**
 * WOFF2 container parsing and TrueType table reconstruction.
 *
 * WOFF2 stores its table data in one Brotli stream and may transform the
 * `glyf`, `loca` and `hmtx` tables before compressing them. This module
 * rebuilds a normal SFNT: it parses the variable-length directory, inflates the
 * stream with `lib/stdlib/brotli.js`, reconstructs transformed glyph outlines
 * and metrics, and delegates final table/checksum assembly to `buildSfnt`.
 *
 * Only single-font WOFF2 files are supported. Font collections (`ttcf`) and
 * unknown table transforms are rejected with a located `FontError`.
 *
 * The glyf/hmtx reconstruction follows the W3C WOFF2 specification and the
 * structure of Google's `woff2_dec.cc` (MIT); the decoder itself lives in
 * `lib/stdlib/brotli.js`.
 */

import { toBytes } from '../stdlib/bytes.js';
import { brotliDecompress } from '../stdlib/brotli.js';
import {
  buildSfnt,
  FontError,
  readS16,
  readTag,
  readU16,
  readU32,
  writeU16,
  writeU32,
} from './sfnt.js';

const WOFF2_SIGNATURE = 0x774f4632;
const TTC_FLAVOR = 0x74746366;
const HEADER_SIZE = 48;
const GLYF_ON_CURVE = 1 << 0;
const GLYF_X_SHORT = 1 << 1;
const GLYF_Y_SHORT = 1 << 2;
const GLYF_REPEAT = 1 << 3;
const GLYF_THIS_X_IS_SAME = 1 << 4;
const GLYF_THIS_Y_IS_SAME = 1 << 5;
const OVERLAP_SIMPLE = 1 << 6;
const FLAG_ARG_1_AND_2_ARE_WORDS = 1 << 0;
const FLAG_WE_HAVE_A_SCALE = 1 << 3;
const FLAG_MORE_COMPONENTS = 1 << 5;
const FLAG_WE_HAVE_AN_X_AND_Y_SCALE = 1 << 6;
const FLAG_WE_HAVE_A_TWO_BY_TWO = 1 << 7;
const FLAG_WE_HAVE_INSTRUCTIONS = 1 << 8;
const FLAG_OVERLAP_SIMPLE_BITMAP = 1 << 0;

const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post',
  'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea',
  'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
  'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

/** @param {string} message @param {number} [offset] @returns {never} */
function fail(message, offset) {
  throw new FontError(offset === undefined ? message : `${message} at byte ${offset}`, offset);
}

class ByteBuilder {
  /** @param {number} [capacity] */
  constructor(capacity = 64) {
    this.data = new Uint8Array(Math.max(1, capacity));
    this.length = 0;
  }

  /** @param {number} count */
  ensure(count) {
    const needed = this.length + count;
    if (needed <= this.data.length) return;
    let size = this.data.length;
    while (size < needed) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(this.data.subarray(0, this.length));
    this.data = grown;
  }

  /** @param {number} value */
  u8(value) {
    this.ensure(1);
    this.data[this.length++] = value & 0xff;
  }

  /** @param {number} value */
  u16(value) {
    this.ensure(2);
    writeU16(this.data, this.length, value & 0xffff);
    this.length += 2;
  }

  /** @param {number} value */
  s16(value) {
    this.u16(value & 0xffff);
  }

  /** @param {Uint8Array} bytes */
  bytes(bytes) {
    this.ensure(bytes.length);
    this.data.set(bytes, this.length);
    this.length += bytes.length;
  }

  pad4() {
    while (this.length & 3) this.u8(0);
  }

  view() {
    return this.data.subarray(0, this.length);
  }
}

class Stream {
  /**
   * @param {Uint8Array} data
   * @param {number} [start]
   * @param {number} [end]
   */
  constructor(data, start = 0, end = data.length) {
    this.data = data;
    this.offset = start;
    this.end = end;
  }

  get remaining() {
    return this.end - this.offset;
  }

  /** @param {number} count */
  require(count) {
    if (count < 0 || this.offset + count > this.end) {
      fail('unexpected end of transformed WOFF2 data', this.offset);
    }
  }

  u8() {
    this.require(1);
    return this.data[this.offset++];
  }

  u16() {
    this.require(2);
    const value = readU16(this.data, this.offset);
    this.offset += 2;
    return value;
  }

  s16() {
    this.require(2);
    const value = readS16(this.data, this.offset);
    this.offset += 2;
    return value;
  }

  u32() {
    this.require(4);
    const value = readU32(this.data, this.offset);
    this.offset += 4;
    return value;
  }

  /** @param {number} count @returns {Uint8Array} */
  bytes(count) {
    this.require(count);
    const value = this.data.subarray(this.offset, this.offset + count);
    this.offset += count;
    return value;
  }

  /** @param {number} count */
  skip(count) {
    this.require(count);
    this.offset += count;
  }
}

/** @param {Uint8Array} data @param {{value:number}} position */
function readBase128(data, position) {
  let result = 0;
  for (let i = 0; i < 5; i++) {
    if (position.value >= data.length) fail('truncated WOFF2 variable-length integer');
    const code = data[position.value++];
    if (i === 0 && code === 0x80) fail('invalid leading zero in WOFF2 UIntBase128');
    if (result & 0xfe000000) fail('WOFF2 UIntBase128 overflow');
    result = ((result << 7) | (code & 0x7f)) >>> 0;
    if ((code & 0x80) === 0) return result;
  }
  fail('WOFF2 UIntBase128 is longer than five bytes');
}

/** @param {Stream} stream */
function read255UShort(stream) {
  const code = stream.u8();
  if (code === 253) return stream.u16();
  if (code === 255) return stream.u8() + 253;
  if (code === 254) return stream.u8() + 506;
  return code;
}

/** One WOFF2 table-directory entry. */
export class Woff2TableEntry {
  /**
   * @param {string} tag
   * @param {object} init
   */
  constructor(tag, init) {
    this.tag = tag;
    this.flags = init.flags;
    this.transformVersion = init.transformVersion;
    this.transformed = init.transformed;
    this.origLength = init.origLength;
    this.transformLength = init.transformLength;
    this.offset = init.offset ?? 0;
  }
}

/** Parsed WOFF2 header, directory and Brotli-decompressed table bytes. */
export class Woff2Directory {
  /**
   * @param {Uint8Array} data
   * @param {object} header
   * @param {Map<string, Woff2TableEntry>} tables
   * @param {Uint8Array} tableData
   */
  constructor(data, header, tables, tableData) {
    this.data = data;
    this.header = header;
    this.tables = tables;
    this.tableData = tableData;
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
   * Raw (possibly transformed) table bytes from the decompressed stream.
   * @param {string} tag
   * @returns {Uint8Array|null}
   */
  rawTable(tag) {
    const entry = this.tables.get(tag);
    if (!entry) return null;
    return this.tableData.subarray(entry.offset, entry.offset + entry.transformLength);
  }
}

/**
 * Parse a WOFF2 container and inflate its table stream.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Woff2Directory}
 */
export function parseWoff2(input) {
  const data = toBytes(input);
  if (data.length < HEADER_SIZE) fail('font is shorter than a WOFF2 header');
  if (readU32(data, 0) !== WOFF2_SIGNATURE) fail('not a WOFF2 font');

  const flavor = readU32(data, 4);
  const reportedLength = readU32(data, 8);
  const numTables = readU16(data, 12);
  const reserved = readU16(data, 14);
  const totalSfntSize = readU32(data, 16);
  const totalCompressedSize = readU32(data, 20);
  const majorVersion = readU16(data, 24);
  const minorVersion = readU16(data, 26);
  const metaOffset = readU32(data, 28);
  const metaLength = readU32(data, 32);
  const metaOrigLength = readU32(data, 36);
  const privOffset = readU32(data, 40);
  const privLength = readU32(data, 44);

  if (reportedLength !== data.length) {
    fail(`WOFF2 length is ${reportedLength}, file is ${data.length} bytes`);
  }
  if (reserved !== 0) fail('WOFF2 reserved field is not zero');
  if (numTables === 0) fail('WOFF2 has no tables');
  if (flavor === TTC_FLAVOR) {
    fail('WOFF2 font collections are not supported; provide a single-font WOFF2');
  }
  if (metaOffset && metaOffset + metaLength > data.length) fail('WOFF2 metadata extends past end');
  if (privOffset && privOffset + privLength > data.length) fail('WOFF2 private data extends past end');

  /** @type {Map<string, Woff2TableEntry>} */
  const tables = new Map();
  const position = { value: HEADER_SIZE };
  for (let i = 0; i < numTables; i++) {
    if (position.value >= data.length) fail('WOFF2 table directory is truncated');
    const flagByte = data[position.value++];
    let tag;
    if ((flagByte & 0x3f) === 0x3f) {
      if (position.value + 4 > data.length) fail('WOFF2 table tag is truncated');
      tag = readTag(data, position.value);
      position.value += 4;
    } else {
      tag = KNOWN_TAGS[flagByte & 0x3f];
    }
    if (!tag) fail(`unknown WOFF2 table tag code ${flagByte & 0x3f}`);
    if (tables.has(tag)) fail(`duplicate WOFF2 table "${tag}"`);

    const transformVersion = (flagByte >> 6) & 3;
    let transformed;
    if (tag === 'glyf' || tag === 'loca') {
      if (transformVersion !== 0 && transformVersion !== 3) {
        fail(`reserved WOFF2 transform version ${transformVersion} for "${tag}"`);
      }
      transformed = transformVersion === 0;
    } else {
      if (transformVersion !== 0 && transformVersion !== 1) {
        fail(`reserved WOFF2 transform version ${transformVersion} for "${tag}"`);
      }
      transformed = transformVersion === 1;
    }

    const origLength = readBase128(data, position);
    const transformLength = transformed ? readBase128(data, position) : origLength;
    if (tag === 'loca' && transformed && transformLength !== 0) {
      fail('transformed WOFF2 loca table must have zero transformLength');
    }
    tables.set(tag, new Woff2TableEntry(tag, {
      flags: flagByte,
      transformVersion,
      transformed,
      origLength,
      transformLength,
    }));
  }

  const compressedOffset = position.value;
  if (compressedOffset + totalCompressedSize > data.length) {
    fail('WOFF2 compressed data extends past end of file');
  }
  const compressed = data.subarray(compressedOffset, compressedOffset + totalCompressedSize);

  let uncompressedSize = 0;
  for (const table of tables.values()) {
    if (table.transformLength > 0x7fffffff - uncompressedSize) {
      fail('WOFF2 table stream is too large');
    }
    uncompressedSize += table.transformLength;
  }

  let tableData;
  try {
    tableData = brotliDecompress(compressed, uncompressedSize);
  } catch (error) {
    fail(`WOFF2 Brotli table stream failed to decompress: ${error.message}`, compressedOffset);
  }
  if (tableData.length !== uncompressedSize) {
    fail(`WOFF2 Brotli output is ${tableData.length} bytes, expected ${uncompressedSize}`, compressedOffset);
  }

  let offset = 0;
  for (const table of tables.values()) {
    table.offset = offset;
    offset += table.transformLength;
  }

  const header = {
    flavor,
    length: reportedLength,
    numTables,
    reserved,
    totalSfntSize,
    totalCompressedSize,
    majorVersion,
    minorVersion,
    metaOffset,
    metaLength,
    metaOrigLength,
    privOffset,
    privLength,
    compressedOffset,
  };
  return new Woff2Directory(data, header, tables, tableData);
}

/** @param {number} flag @param {number} baseValue */
function withSign(flag, baseValue) {
  return (flag & 1) ? baseValue : -baseValue;
}

/**
 * Decode one simple glyph's triplet-encoded point coordinates.
 * @param {Uint8Array} flags
 * @param {Stream} glyphStream
 * @returns {Array<{x:number, y:number, onCurve:boolean}>}
 */
function tripletDecode(flags, glyphStream) {
  const points = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < flags.length; i++) {
    let flag = flags[i];
    const onCurve = !(flag >> 7);
    flag &= 0x7f;
    const dataBytes = flag < 84 ? 1 : flag < 120 ? 2 : flag < 124 ? 3 : 4;
    const b = glyphStream.bytes(dataBytes);
    let dx;
    let dy;
    if (flag < 10) {
      dx = 0;
      dy = withSign(flag, ((flag & 14) << 7) + b[0]);
    } else if (flag < 20) {
      dx = withSign(flag, (((flag - 10) & 14) << 7) + b[0]);
      dy = 0;
    } else if (flag < 84) {
      const b0 = flag - 20;
      dx = withSign(flag, 1 + (b0 & 0x30) + (b[0] >> 4));
      dy = withSign(flag >> 1, 1 + ((b0 & 0x0c) << 2) + (b[0] & 0x0f));
    } else if (flag < 120) {
      const b0 = flag - 84;
      dx = withSign(flag, 1 + ((b0 / 12 | 0) << 8) + b[0]);
      dy = withSign(flag >> 1, 1 + (((b0 % 12) >> 2) << 8) + b[1]);
    } else if (flag < 124) {
      dx = withSign(flag, (b[0] << 4) + (b[1] >> 4));
      dy = withSign(flag >> 1, ((b[1] & 0x0f) << 8) + b[2]);
    } else {
      dx = withSign(flag, (b[0] << 8) + b[1]);
      dy = withSign(flag >> 1, (b[2] << 8) + b[3]);
    }
    x += dx;
    y += dy;
    points.push({ x, y, onCurve });
  }
  return points;
}

/** @param {Array<{x:number,y:number}>} points @param {Uint8Array} dst */
function computeBbox(points, dst) {
  let xMin = 0;
  let yMin = 0;
  let xMax = 0;
  let yMax = 0;
  if (points.length > 0) {
    xMin = xMax = points[0].x;
    yMin = yMax = points[0].y;
  }
  for (let i = 1; i < points.length; i++) {
    const point = points[i];
    if (point.x < xMin) xMin = point.x;
    if (point.x > xMax) xMax = point.x;
    if (point.y < yMin) yMin = point.y;
    if (point.y > yMax) yMax = point.y;
  }
  writeU16(dst, 2, xMin & 0xffff);
  writeU16(dst, 4, yMin & 0xffff);
  writeU16(dst, 6, xMax & 0xffff);
  writeU16(dst, 8, yMax & 0xffff);
}

/**
 * Encode points into the TrueType flag/x/y arrays of a glyph record.
 * @returns {number} the final glyph length
 */
function storePoints(points, nContours, instructionLength, hasOverlap, dst) {
  let flagOffset = 10 + 2 * nContours + 2 + instructionLength;
  let lastFlag = -1;
  let repeatCount = 0;
  let lastX = 0;
  let lastY = 0;
  let xBytes = 0;
  let yBytes = 0;

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    let flag = point.onCurve ? GLYF_ON_CURVE : 0;
    if (hasOverlap && i === 0) flag |= OVERLAP_SIMPLE;

    const dx = point.x - lastX;
    const dy = point.y - lastY;
    if (dx === 0) {
      flag |= GLYF_THIS_X_IS_SAME;
    } else if (dx > -256 && dx < 256) {
      flag |= GLYF_X_SHORT | (dx > 0 ? GLYF_THIS_X_IS_SAME : 0);
      xBytes++;
    } else {
      xBytes += 2;
    }
    if (dy === 0) {
      flag |= GLYF_THIS_Y_IS_SAME;
    } else if (dy > -256 && dy < 256) {
      flag |= GLYF_Y_SHORT | (dy > 0 ? GLYF_THIS_Y_IS_SAME : 0);
      yBytes++;
    } else {
      yBytes += 2;
    }

    if (flag === lastFlag && repeatCount !== 255) {
      dst[flagOffset - 1] |= GLYF_REPEAT;
      repeatCount++;
    } else {
      if (repeatCount !== 0) dst[flagOffset++] = repeatCount;
      dst[flagOffset++] = flag;
      repeatCount = 0;
    }
    lastX = point.x;
    lastY = point.y;
    lastFlag = flag;
  }
  if (repeatCount !== 0) dst[flagOffset++] = repeatCount;

  let xOffset = flagOffset;
  let yOffset = flagOffset + xBytes;
  lastX = 0;
  lastY = 0;
  for (let i = 0; i < points.length; i++) {
    const dx = points[i].x - lastX;
    if (dx !== 0) {
      if (dx > -256 && dx < 256) {
        dst[xOffset++] = Math.abs(dx);
      } else {
        writeU16(dst, xOffset, dx & 0xffff);
        xOffset += 2;
      }
    }
    lastX += dx;
    const dy = points[i].y - lastY;
    if (dy !== 0) {
      if (dy > -256 && dy < 256) {
        dst[yOffset++] = Math.abs(dy);
      } else {
        writeU16(dst, yOffset, dy & 0xffff);
        yOffset += 2;
      }
    }
    lastY += dy;
  }
  return yOffset;
}

/**
 * Measure a composite glyph and whether it carries instructions.
 * @param {Stream} stream
 */
function compositeSize(stream) {
  const start = stream.offset;
  let flags = FLAG_MORE_COMPONENTS;
  let haveInstructions = false;
  while (flags & FLAG_MORE_COMPONENTS) {
    flags = stream.u16();
    if (flags & FLAG_WE_HAVE_INSTRUCTIONS) haveInstructions = true;
    let argumentSize = 2 + ((flags & FLAG_ARG_1_AND_2_ARE_WORDS) ? 4 : 2);
    if (flags & FLAG_WE_HAVE_A_SCALE) {
      argumentSize += 2;
    } else if (flags & FLAG_WE_HAVE_AN_X_AND_Y_SCALE) {
      argumentSize += 4;
    } else if (flags & FLAG_WE_HAVE_A_TWO_BY_TWO) {
      argumentSize += 8;
    }
    stream.skip(argumentSize);
  }
  return { size: stream.offset - start, haveInstructions };
}

/**
 * Reconstruct `glyf` and `loca` from a transformed WOFF2 glyf table.
 * @param {Uint8Array} data
 * @param {number} locaOrigLength
 * @returns {{glyf:Uint8Array, loca:Uint8Array, info:object}}
 */
function reconstructGlyf(data, locaOrigLength) {
  const file = new Stream(data);
  const version = file.u16();
  if (version !== 0) fail(`unsupported transformed glyf version ${version}`);
  const flags = file.u16();
  const hasOverlapBitmap = (flags & FLAG_OVERLAP_SIMPLE_BITMAP) !== 0;
  const numGlyphs = file.u16();
  const indexFormat = file.u16();
  if (indexFormat !== 0 && indexFormat !== 1) {
    fail(`invalid WOFF2 loca index format ${indexFormat}`);
  }
  const expectedLocaLength = (numGlyphs + 1) * (indexFormat ? 4 : 2);
  if (locaOrigLength !== expectedLocaLength) {
    fail(`WOFF2 loca origLength is ${locaOrigLength}, expected ${expectedLocaLength}`);
  }

  const sizes = [];
  for (let i = 0; i < 7; i++) sizes.push(file.u32());
  const start = file.offset;
  let offset = start;
  const streams = sizes.map((size) => {
    if (size > data.length - offset) fail('WOFF2 glyf substream extends past transformed data');
    const stream = new Stream(data, offset, offset + size);
    offset += size;
    return stream;
  });
  const [nContourStream, nPointsStream, flagStream, glyphStream,
    compositeStream, bboxStream, instructionStream] = streams;

  let overlapBitmap = null;
  if (hasOverlapBitmap) {
    const length = (numGlyphs + 7) >> 3;
    if (length > data.length - offset) fail('WOFF2 overlap bitmap extends past transformed data');
    overlapBitmap = data.subarray(offset, offset + length);
  }

  const bboxBitmapLength = ((numGlyphs + 31) >> 5) << 2;
  const bboxBitmap = bboxStream.bytes(bboxBitmapLength);

  const glyf = new ByteBuilder(1024);
  const locaValues = new Array(numGlyphs + 1);
  const xMins = new Int16Array(numGlyphs);

  for (let i = 0; i < numGlyphs; i++) {
    const haveBbox = (bboxBitmap[i >> 3] & (0x80 >> (i & 7))) !== 0;
    const nContours = nContourStream.u16();
    let record = new Uint8Array(0);

    if (nContours === 0xffff) {
      if (!haveBbox) fail('composite WOFF2 glyph is missing an explicit bounding box');
      const composite = compositeSize(compositeStream);
      let instructionSize = 0;
      if (composite.haveInstructions) instructionSize = read255UShort(glyphStream);
      const builder = new ByteBuilder(12 + composite.size + instructionSize);
      builder.u16(0xffff);
      builder.bytes(bboxStream.bytes(8));
      compositeStream.offset -= composite.size;
      builder.bytes(compositeStream.bytes(composite.size));
      if (composite.haveInstructions) {
        builder.u16(instructionSize);
        builder.bytes(instructionStream.bytes(instructionSize));
      }
      record = builder.view();
      xMins[i] = readS16(record, 2);
    } else if (nContours > 0) {
      const pointsPerContour = [];
      let totalPoints = 0;
      for (let j = 0; j < nContours; j++) {
        const count = read255UShort(nPointsStream);
        pointsPerContour.push(count);
        totalPoints += count;
      }
      const pointFlags = flagStream.bytes(totalPoints);
      const points = tripletDecode(pointFlags, glyphStream);
      const instructionSize = read255UShort(glyphStream);
      const instructions = instructionStream.bytes(instructionSize);

      const builder = new ByteBuilder(12 + 2 * nContours + 5 * totalPoints + instructionSize);
      builder.u16(nContours);
      builder.ensure(8);
      if (haveBbox) {
        builder.bytes(bboxStream.bytes(8));
      } else {
        computeBbox(points, builder.data.subarray(builder.length, builder.length + 10));
      }
      builder.length += 8;
      let endPoint = -1;
      for (let j = 0; j < nContours; j++) {
        endPoint += pointsPerContour[j];
        if (endPoint >= 65536) fail('WOFF2 glyph has too many points');
        builder.u16(endPoint);
      }
      builder.u16(instructionSize);
      builder.bytes(instructions);

      const hasOverlap = Boolean(
        overlapBitmap && (overlapBitmap[i >> 3] & (0x80 >> (i & 7))),
      );
      const glyphLength = storePoints(
        points, nContours, instructionSize, hasOverlap, builder.data,
      );
      if (glyphLength > builder.data.length) fail('reconstructed glyph overflows its buffer');
      builder.length = glyphLength;
      record = builder.view();
      xMins[i] = readS16(record, 2);
    } else {
      if (haveBbox) fail('empty WOFF2 glyph must not have an explicit bounding box');
    }

    locaValues[i] = glyf.length;
    glyf.bytes(record);
    glyf.pad4();
  }

  locaValues[numGlyphs] = glyf.length;
  const loca = new Uint8Array(expectedLocaLength);
  for (let i = 0; i <= numGlyphs; i++) {
    const value = locaValues[i];
    if (indexFormat === 0) {
      if (value > 0x1fffe) fail('WOFF2 glyph offsets do not fit in short loca format');
      writeU16(loca, i * 2, value >> 1);
    } else {
      writeU32(loca, i * 4, value);
    }
  }

  return {
    glyf: glyf.view(),
    loca,
    info: { numGlyphs, indexFormat, xMins },
  };
}

/**
 * Reconstruct a transformed `hmtx` table.
 * @param {Uint8Array} data
 * @param {object} info
 * @param {number} numHMetrics
 * @returns {Uint8Array}
 */
export function reconstructHmtx(data, info, numHMetrics) {
  const stream = new Stream(data);
  const flags = stream.u8();
  if (flags & 0xfc) fail('transformed WOFF2 hmtx has reserved flag bits set');
  const hasProportionalLsbs = (flags & 1) === 0;
  const hasMonospaceLsbs = (flags & 2) === 0;
  if (hasProportionalLsbs && hasMonospaceLsbs) {
    fail('transformed WOFF2 hmtx has no transformed side bearings');
  }
  const numGlyphs = info.numGlyphs;
  if (numHMetrics < 1 || numHMetrics > numGlyphs) {
    fail(`invalid numberOfHMetrics ${numHMetrics} for ${numGlyphs} glyphs`);
  }

  const advanceWidths = new Uint16Array(numHMetrics);
  for (let i = 0; i < numHMetrics; i++) advanceWidths[i] = stream.u16();

  const lsbs = new Int16Array(numGlyphs);
  for (let i = 0; i < numHMetrics; i++) {
    lsbs[i] = hasProportionalLsbs ? stream.s16() : info.xMins[i];
  }
  for (let i = numHMetrics; i < numGlyphs; i++) {
    lsbs[i] = hasMonospaceLsbs ? stream.s16() : info.xMins[i];
  }

  const output = new Uint8Array(2 * numGlyphs + 2 * numHMetrics);
  let offset = 0;
  for (let i = 0; i < numGlyphs; i++) {
    if (i < numHMetrics) {
      writeU16(output, offset, advanceWidths[i]);
      offset += 2;
    }
    writeU16(output, offset, lsbs[i] & 0xffff);
    offset += 2;
  }
  return output;
}

/**
 * Rebuild an SFNT from a WOFF2 file.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|Woff2Directory} input
 * @returns {Uint8Array}
 */
export function convertWoff2ToSfnt(input) {
  const directory = input instanceof Woff2Directory ? input : parseWoff2(input);
  const glyfEntry = directory.entry('glyf');
  const locaEntry = directory.entry('loca');
  const hmtxEntry = directory.entry('hmtx');

  if (Boolean(glyfEntry) !== Boolean(locaEntry)) {
    fail('WOFF2 font has only one of glyf/loca');
  }
  if (glyfEntry && glyfEntry.transformed !== locaEntry.transformed) {
    fail('WOFF2 glyf and loca must both be transformed or both untransformed');
  }

  const tables = [];
  for (const entry of directory.tables.values()) {
    if (entry.tag === 'glyf' || entry.tag === 'loca') {
      if (!entry.transformed) {
        const bytes = directory.rawTable(entry.tag);
        if (bytes.length !== entry.origLength) {
          fail(`WOFF2 table "${entry.tag}" has ${bytes.length} bytes, expected ${entry.origLength}`);
        }
        tables.push({ tag: entry.tag, data: bytes });
      }
      continue;
    }
    if (entry.tag === 'hmtx' && entry.transformed) continue;
    if (entry.transformed) {
      fail(`unsupported transformed WOFF2 table "${entry.tag}"`);
    }
    const bytes = directory.rawTable(entry.tag);
    if (bytes.length !== entry.origLength) {
      fail(`WOFF2 table "${entry.tag}" has ${bytes.length} bytes, expected ${entry.origLength}`);
    }
    tables.push({ tag: entry.tag, data: bytes });
  }

  let glyfInfo = null;
  if (glyfEntry && glyfEntry.transformed) {
    const reconstructed = reconstructGlyf(directory.rawTable('glyf'), locaEntry.origLength);
    glyfInfo = reconstructed.info;
    tables.push({ tag: 'glyf', data: reconstructed.glyf });
    tables.push({ tag: 'loca', data: reconstructed.loca });
  }

  if (hmtxEntry && hmtxEntry.transformed) {
    if (!glyfInfo) fail('transformed WOFF2 hmtx requires transformed glyf data');
    const hhea = tables.find((table) => table.tag === 'hhea');
    if (!hhea || hhea.data.length < 36) fail('transformed WOFF2 hmtx requires an hhea table');
    const numHMetrics = readU16(hhea.data, 34);
    tables.push({
      tag: 'hmtx',
      data: reconstructHmtx(directory.rawTable('hmtx'), glyfInfo, numHMetrics),
    });
  }

  return buildSfnt(directory.header.flavor, tables);
}
