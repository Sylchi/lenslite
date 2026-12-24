/**
 * Pure-JS DEFLATE / zlib / gzip.
 *
 * `inflate` handles stored, fixed-Huffman and dynamic-Huffman blocks, so it can
 * read archives produced by Node, browsers and normal compressors.
 * `deflateRaw` currently emits valid stored (uncompressed) DEFLATE blocks: the
 * output is fully interoperable, just not compressed. That is enough for a
 * deterministic, compile-friendly encoder; a Huffman encoder can be added
 * behind the same API later.
 */

import {
  concatBytes, readU32BE, readU32LE, toBytes, writeU32BE, writeU32LE,
} from './bytes.js';

const MAX_BITS = 15;

/** @param {number} a @param {number} b @returns {number} */
const max = (a, b) => (a > b ? a : b);
/** @param {number} a @param {number} b @returns {number} */
const min = (a, b) => (a < b ? a : b);
/** @param {number} value @param {number} divisor @returns {number} */
function ceilDiv(value, divisor) {
  const remainder = value % divisor;
  return (value - remainder) / divisor + (remainder === 0 ? 0 : 1);
}

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LENGTH_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

/** @type {Uint32Array|null} */
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [seed]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(input, seed = 0) {
  const data = toBytes(input);
  const table = getCrcTable();
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {number} unsigned 32-bit Adler-32
 */
export function adler32(input) {
  const data = toBytes(input);
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    b += a;
    if ((i & 0xfff) === 0xfff) {
      a %= 65521;
      b %= 65521;
    }
  }
  a %= 65521;
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

/** LSB-first bit reader for a DEFLATE stream. */
class BitReader {
  /** @param {Uint8Array} data @param {number} [pos] */
  constructor(data, pos = 0) {
    this.data = data;
    this.pos = pos;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  /** @param {number} n @returns {number} */
  bits(n) {
    let value = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitCnt === 0) {
        if (this.pos >= this.data.length) throw new Error('inflate: unexpected end of input');
        this.bitBuf = this.data[this.pos++];
        this.bitCnt = 8;
      }
      value |= (this.bitBuf & 1) << i;
      this.bitBuf >>>= 1;
      this.bitCnt--;
    }
    return value;
  }

  align() {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
}

/** Growable byte sink used for inflate output. */
class ByteSink {
  /** @param {number} [capacity] */
  constructor(capacity = 1024) {
    this.buf = new Uint8Array(max(16, capacity));
    this.len = 0;
  }

  /** @param {number} n */
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  /** @param {number} byte */
  push(byte) {
    this.ensure(1);
    this.buf[this.len++] = byte & 0xff;
  }

  /** @param {number} distance @param {number} length */
  copy(distance, length) {
    this.ensure(length);
    for (let i = 0; i < length; i++) {
      this.buf[this.len] = this.buf[this.len - distance];
      this.len++;
    }
  }

  /** @returns {Uint8Array} */
  result() {
    return this.buf.slice(0, this.len);
  }
}

/**
 * @typedef {{counts: Uint16Array, symbols: Uint16Array}} Huffman
 */

/**
 * Build a canonical Huffman decode table from code lengths.
 * @param {Uint8Array|Uint16Array} lengths
 * @param {number} n
 * @returns {Huffman}
 */
function buildHuffman(lengths, n) {
  const counts = new Uint16Array(MAX_BITS + 1);
  for (let i = 0; i < n; i++) counts[lengths[i]]++;
  counts[0] = 0;

  const offsets = new Uint16Array(MAX_BITS + 1);
  let total = 0;
  for (let len = 1; len <= MAX_BITS; len++) {
    offsets[len] = total;
    total += counts[len];
  }

  const symbols = new Uint16Array(total);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len) symbols[offsets[len]++] = i;
  }
  return { counts, symbols };
}

/**
 * @param {BitReader} reader
 * @param {Huffman} h
 * @returns {number}
 */
function decodeSymbol(reader, h) {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= MAX_BITS; len++) {
    code |= reader.bits(1);
    const count = h.counts[len];
    if (code < first + count) return h.symbols[index + (code - first)];
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new Error('inflate: invalid Huffman code');
}

/** @type {Huffman|null} */
let fixedLiteral = null;
/** @type {Huffman|null} */
let fixedDistance = null;

function getFixedTables() {
  if (fixedLiteral && fixedDistance) {
    return { literal: fixedLiteral, distance: fixedDistance };
  }
  const litLengths = new Uint8Array(288);
  let i = 0;
  for (; i < 144; i++) litLengths[i] = 8;
  for (; i < 256; i++) litLengths[i] = 9;
  for (; i < 280; i++) litLengths[i] = 7;
  for (; i < 288; i++) litLengths[i] = 8;
  const distLengths = new Uint8Array(32);
  distLengths.fill(5);
  fixedLiteral = buildHuffman(litLengths, 288);
  fixedDistance = buildHuffman(distLengths, 32);
  return { literal: fixedLiteral, distance: fixedDistance };
}

/**
 * @param {BitReader} reader
 * @param {ByteSink} sink
 * @param {Huffman} lit
 * @param {Huffman} dist
 */
function inflateCodes(reader, sink, lit, dist) {
  for (;;) {
    const symbol = decodeSymbol(reader, lit);
    if (symbol < 256) {
      sink.push(symbol);
      continue;
    }
    if (symbol === 256) return;
    const lengthIndex = symbol - 257;
    if (lengthIndex >= LENGTH_BASE.length) throw new Error('inflate: invalid length symbol');
    const length = LENGTH_BASE[lengthIndex] + reader.bits(LENGTH_EXTRA[lengthIndex]);

    const distSymbol = decodeSymbol(reader, dist);
    if (distSymbol >= DIST_BASE.length) throw new Error('inflate: invalid distance symbol');
    const distance = DIST_BASE[distSymbol] + reader.bits(DIST_EXTRA[distSymbol]);
    if (distance > sink.len) throw new Error('inflate: distance exceeds output');
    sink.copy(distance, length);
  }
}

/**
 * Inflate a raw DEFLATE stream.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [offset] byte offset of the first DEFLATE byte
 * @returns {{data: Uint8Array, end: number}} decoded bytes and first byte after
 *          the final block
 */
export function inflateRaw(input, offset = 0) {
  const data = toBytes(input);
  const reader = new BitReader(data, offset);
  const sink = new ByteSink(max(1024, data.length * 2));
  let final = false;

  while (!final) {
    final = reader.bits(1) === 1;
    const type = reader.bits(2);

    if (type === 0) {
      reader.align();
      const len = reader.bits(16);
      const nlen = reader.bits(16);
      if ((len ^ 0xffff) !== nlen) throw new Error('inflate: stored length mismatch');
      for (let i = 0; i < len; i++) sink.push(reader.bits(8));
      continue;
    }

    if (type === 1) {
      const fixed = getFixedTables();
      inflateCodes(reader, sink, fixed.literal, fixed.distance);
      continue;
    }

    if (type === 2) {
      const hlit = reader.bits(5) + 257;
      const hdist = reader.bits(5) + 1;
      const hclen = reader.bits(4) + 4;

      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        codeLengths[CODE_LENGTH_ORDER[i]] = reader.bits(3);
      }
      const codeHuffman = buildHuffman(codeLengths, 19);

      const lengths = new Uint8Array(hlit + hdist);
      let at = 0;
      while (at < lengths.length) {
        const symbol = decodeSymbol(reader, codeHuffman);
        if (symbol < 16) {
          lengths[at++] = symbol;
          continue;
        }
        let repeat;
        let value = 0;
        if (symbol === 16) {
          if (at === 0) throw new Error('inflate: repeat with no previous length');
          value = lengths[at - 1];
          repeat = 3 + reader.bits(2);
        } else if (symbol === 17) {
          repeat = 3 + reader.bits(3);
        } else if (symbol === 18) {
          repeat = 11 + reader.bits(7);
        } else {
          throw new Error('inflate: invalid code-length symbol');
        }
        if (at + repeat > lengths.length) throw new Error('inflate: code lengths overflow');
        while (repeat-- > 0) lengths[at++] = value;
      }

      const literal = buildHuffman(lengths.subarray(0, hlit), hlit);
      const distance = buildHuffman(lengths.subarray(hlit), hdist);
      inflateCodes(reader, sink, literal, distance);
      continue;
    }

    throw new Error(`inflate: invalid block type ${type}`);
  }

  return { data: sink.result(), end: reader.pos };
}

/**
 * Inflate a zlib-wrapped stream (RFC 1950) and verify Adler-32.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function zlibInflate(input) {
  const data = toBytes(input);
  if (data.length < 6) throw new Error('zlibInflate: input too short');
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8) throw new Error('zlibInflate: unsupported compression method');
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error('zlibInflate: bad header check');
  if (flg & 0x20) throw new Error('zlibInflate: preset dictionaries are not supported');
  const result = inflateRaw(data, 2);
  if (result.end + 4 > data.length) throw new Error('zlibInflate: missing Adler-32');
  const expected = readU32BE(data, result.end);
  if (adler32(result.data) !== expected) throw new Error('zlibInflate: Adler-32 mismatch');
  return result.data;
}

/**
 * Decompress a gzip stream (RFC 1952), including concatenated members.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function gunzip(input) {
  const data = toBytes(input);
  const chunks = [];
  let total = 0;
  let pos = 0;

  while (pos < data.length) {
    while (pos < data.length && data[pos] === 0) pos++;
    if (pos >= data.length) break;
    if (data.length - pos < 18) throw new Error('gunzip: truncated gzip header');
    if (data[pos] !== 0x1f || data[pos + 1] !== 0x8b) throw new Error('gunzip: bad magic');
    if (data[pos + 2] !== 8) throw new Error('gunzip: unsupported compression method');
    const flags = data[pos + 3];
    pos += 10;

    if (flags & 4) {
      if (pos + 2 > data.length) throw new Error('gunzip: truncated extra field');
      const xlen = data[pos] | (data[pos + 1] << 8);
      pos += 2 + xlen;
    }
    if (flags & 8) {
      while (pos < data.length && data[pos] !== 0) pos++;
      pos++;
    }
    if (flags & 16) {
      while (pos < data.length && data[pos] !== 0) pos++;
      pos++;
    }
    if (flags & 2) pos += 2;
    if (pos > data.length) throw new Error('gunzip: truncated header');

    const result = inflateRaw(data, pos);
    if (result.end + 8 > data.length) throw new Error('gunzip: missing trailer');
    const expectedCrc = readU32LE(data, result.end);
    const expectedSize = readU32LE(data, result.end + 4);
    if (crc32(result.data) !== expectedCrc) throw new Error('gunzip: CRC-32 mismatch');
    if ((result.data.length >>> 0) !== expectedSize) throw new Error('gunzip: size mismatch');
    chunks.push(result.data);
    total += result.data.length;
    pos = result.end + 8;
  }

  if (chunks.length === 0) throw new Error('gunzip: empty input');
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  return out;
}

/**
 * Encode raw DEFLATE using stored blocks. The result is valid and
 * deterministic but uncompressed.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function deflateRaw(input) {
  const data = toBytes(input);
  const blocks = max(1, ceilDiv(data.length, 65535));
  const out = new Uint8Array(blocks * 5 + data.length);
  let outPos = 0;
  let inPos = 0;
  for (let i = 0; i < blocks; i++) {
    const len = min(65535, data.length - inPos);
    out[outPos++] = i === blocks - 1 ? 1 : 0;
    out[outPos++] = len & 0xff;
    out[outPos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(data.subarray(inPos, inPos + len), outPos);
    outPos += len;
    inPos += len;
  }
  return out.slice(0, outPos);
}

/**
 * Wrap raw DEFLATE bytes in a zlib stream.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function zlibDeflate(input) {
  const data = toBytes(input);
  const body = deflateRaw(data);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(body, 2);
  writeU32BE(out, 2 + body.length, adler32(data));
  return out;
}

/**
 * Compress bytes into a gzip member.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function gzip(input) {
  const data = toBytes(input);
  const body = deflateRaw(data);
  const out = new Uint8Array(10 + body.length + 8);
  out[0] = 0x1f;
  out[1] = 0x8b;
  out[2] = 8;
  out[3] = 0;
  // MTIME = 0, XFL = 0, OS = 255.
  out[9] = 255;
  out.set(body, 10);
  writeU32LE(out, 10 + body.length, crc32(data));
  writeU32LE(out, 14 + body.length, data.length >>> 0);
  return out;
}

export { concatBytes };
