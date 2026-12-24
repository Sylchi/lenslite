/**
 * On-disk image format for the msr pipeline.
 *
 * Layout (all integers little-endian, all sections 64-byte aligned):
 *
 *   +-------------------------------------------------------------+
 *   | header            64 bytes                                   |
 *   | section table     entries * 40 bytes                         |
 *   | padding           to 64                                      |
 *   | sections          in the order listed in the table           |
 *   | footer            32 bytes (magic + sha1 of preceding bytes) |
 *   +-------------------------------------------------------------+
 *
 * The design goal is mmap-ability: a consumer maps the file, reads the
 * header, and indexes directly into STR/FILES/MODULES/EDGES/BLOB without
 * any parsing or decompression pass.
 */

export const MAGIC = Buffer.from('MSR1\0\0\0\0', 'latin1');
export const FOOTER_MAGIC = Buffer.from('MSR1END\0', 'latin1');
export const VERSION = 1;
export const HEADER_SIZE = 64;
export const SECTION_ENTRY_SIZE = 40;
export const FOOTER_SIZE = 32;
/** SHA-1 digest starts right after the footer magic. */
export const FOOTER_DIGEST_OFF = FOOTER_MAGIC.length;
export const FOOTER_DIGEST_LEN = 20;

/** Section ids. */
export const SEC = Object.freeze({
  STR: 1,
  FILES: 2,
  MODULES: 3,
  EDGES: 4,
  BLOB: 5,
  META: 6,
  PKGS: 7,
});

/** Record sizes must stay in sync with the writers/readers below. */
export const FILE_RECORD_SIZE = 40;
export const MODULE_RECORD_SIZE = 32;
export const EDGE_RECORD_SIZE = 16;

/** Node domains for edge endpoints. */
export const DOMAIN = Object.freeze({
  FILE: 0,
  MODULE: 1,
  PACKAGE: 2,
});

/** Edge kinds. */
export const EDGE = Object.freeze({
  DEP: 0,
  SRC: 1,
  DEFAULTS: 2,
  VISIBILITY: 3,
  IMPORT: 4,
  INCLUDE: 5,
  DATA: 6,
});

export const EDGE_NAME = Object.freeze(
  Object.fromEntries(Object.entries(EDGE).map(([k, v]) => [v, k])),
);

/** File flags. */
export const FF = Object.freeze({
  TEXT: 1 << 0,
  SYMLINK: 1 << 1,
  BROKEN: 1 << 2,
  SOURCE: 1 << 3,
  DEDUPED: 1 << 4,
  GENERATED: 1 << 5,
});

/** Module flags. */
export const MF = Object.freeze({
  ANONYMOUS: 1 << 0,
  DEFAULTS: 1 << 1,
  TEST: 1 << 2,
  HAS_SRCS: 1 << 3,
});

/**
 * Growable byte writer backed by a fixed maximum buffer.
 * Used for small sections (string table, records, meta).
 */
export class BufWriter {
  /** @param {number} [capacity] */
  constructor(capacity = 1024) {
    this.buf = Buffer.allocUnsafe(capacity);
    this.len = 0;
  }

  /** @param {number} need */
  _ensure(need) {
    const want = this.len + need;
    if (want <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < want) cap *= 2;
    const next = Buffer.allocUnsafe(cap);
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }

  /** @param {number} v */
  u8(v) {
    this._ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  /** @param {number} v */
  u16(v) {
    this._ensure(2);
    this.buf.writeUInt16LE(v & 0xffff, this.len);
    this.len += 2;
  }

  /** @param {number} v */
  u32(v) {
    this._ensure(4);
    this.buf.writeUInt32LE(v >>> 0, this.len);
    this.len += 4;
  }

  /** @param {number|bigint} v */
  u64(v) {
    this._ensure(8);
    this.buf.writeBigUInt64LE(BigInt(v), this.len);
    this.len += 8;
  }

  /** @param {Buffer} b */
  bytes(b) {
    this._ensure(b.length);
    b.copy(this.buf, this.len);
    this.len += b.length;
  }

  /** @param {Buffer} b @param {number} n */
  zeroes(n) {
    this._ensure(n);
    this.buf.fill(0, this.len, this.len + n);
    this.len += n;
  }

  /** Pad up to a multiple of `align` bytes. @param {number} align */
  align(align) {
    const rem = this.len % align;
    if (rem) this.zeroes(align - rem);
  }

  /** @returns {Buffer} */
  view() {
    return this.buf.subarray(0, this.len);
  }
}

/**
 * Deduplicating string table. Offsets are byte offsets into the sealed
 * STR section; strings are NUL-terminated and never overlap.
 */
export class StrTab {
  constructor() {
    /** @type {Map<string, number>} */
    this.index = new Map();
    this.len = 0;
    /** @type {Buffer[]} */
    this.parts = [];
  }

  /**
   * @param {string} s
   * @returns {number} byte offset of the string in the sealed table
   */
  add(s) {
    const hit = this.index.get(s);
    if (hit !== undefined) return hit;
    const off = this.len;
    const b = Buffer.from(s, 'utf8');
    this.index.set(s, off);
    this.parts.push(b, Buffer.from([0]));
    this.len += b.length + 1;
    return off;
  }

  /** @returns {Buffer} */
  seal() {
    return Buffer.concat(this.parts, this.len);
  }
}

/**
 * Decode a NUL-terminated UTF-8 string at a byte offset.
 * @param {Buffer} str
 * @param {number} off
 * @returns {string}
 */
export function strAt(str, off) {
  let end = off;
  const n = str.length;
  while (end < n && str[end] !== 0) end++;
  return str.toString('utf8', off, end);
}
