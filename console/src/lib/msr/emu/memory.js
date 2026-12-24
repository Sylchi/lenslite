/**
 * Paged 64-bit address space for the UEFI emulator.
 *
 * The generated PE images are linked at 0x140000000 and the firmware tables
 * live in the same address space, so a flat ArrayBuffer would waste gigabytes.
 * Pages are allocated on demand in 4 KiB units and all accesses are checked:
 * an unmapped read or write throws instead of silently returning zero, which
 * keeps emulator failures attributable to the instruction that caused them.
 *
 * Addresses are JavaScript numbers. Every address the toolchain emits is below
 * 2^53, and rejecting larger values here makes comparisons and page lookup
 * cheap while still being explicit about the limit.
 */

import { EmulatorError } from '../errors.js';

export const PAGE_SHIFT = 12;
export const PAGE_SIZE = 1 << PAGE_SHIFT;
export const PAGE_MASK = PAGE_SIZE - 1;
const MAX_ADDRESS = Number.MAX_SAFE_INTEGER;

/** @param {number|bigint} value @returns {number} */
function addrOf(value) {
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new EmulatorError(`invalid address 0x${String(value)}`);
  }
  return n;
}

/**
 * Page index for an address. The PE image base is 0x140000000, which is above
 * 2^32, so `>>>` would wrap the address; plain division keeps the full value.
 * @param {number} address
 */
function pageIndex(address) {
  return Math.floor(address / PAGE_SIZE);
}

/** @param {number} address */
function pageOffset(address) {
  return address - pageIndex(address) * PAGE_SIZE;
}

export class Memory {
  constructor() {
    /** @type {Map<number, Uint8Array>} */
    this.pages = new Map();
    this.reads = 0;
    this.writes = 0;
    /** Highest address touched, for diagnostics. */
    this.highWater = 0;
  }

  /** @param {number|bigint} address @returns {Uint8Array} */
  page(address) {
    const a = addrOf(address);
    const page = this.pages.get(pageIndex(a));
    if (!page) {
      throw new EmulatorError(`unmapped memory at 0x${a.toString(16)}`);
    }
    return page;
  }

  /** Allocate every page covering `[address, address + size)`. */
  map(address, size) {
    const start = addrOf(address);
    const length = addrOf(size);
    if (length === 0) return start;
    const first = pageIndex(start);
    const last = pageIndex(start + length - 1);
    for (let p = first; p <= last; p++) {
      if (!this.pages.has(p)) this.pages.set(p, new Uint8Array(PAGE_SIZE));
    }
    this._touch(start + length);
    return start;
  }

  /** @param {number|bigint} address @param {number} size */
  unmap(address, size) {
    const start = addrOf(address);
    const length = addrOf(size);
    if (length === 0) return;
    const first = pageIndex(start);
    const last = pageIndex(start + length - 1);
    for (let p = first; p <= last; p++) this.pages.delete(p);
  }

  /** True when every byte in the range is mapped. */
  isMapped(address, size = 1) {
    try {
      const start = addrOf(address);
      const end = start + addrOf(size);
      for (let a = start; a < end; a = (pageIndex(a) + 1) * PAGE_SIZE) {
        if (!this.pages.has(pageIndex(a))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  _touch(address) {
    if (address > this.highWater) this.highWater = address;
  }

  /** @param {number|bigint} address */
  read8(address) {
    const a = addrOf(address);
    this.reads++;
    this._touch(a + 1);
    return this.page(a)[a & PAGE_MASK];
  }

  /** @param {number|bigint} address */
  read16(address) {
    const a = addrOf(address);
    this.reads++;
    this._touch(a + 2);
    if ((a & PAGE_MASK) <= PAGE_SIZE - 2) {
      const p = this.page(a);
      const o = a & PAGE_MASK;
      return p[o] | (p[o + 1] << 8);
    }
    return this.read8(a) | (this.read8(a + 1) << 8);
  }

  /** @param {number|bigint} address */
  read32(address) {
    const a = addrOf(address);
    this.reads++;
    this._touch(a + 4);
    if ((a & PAGE_MASK) <= PAGE_SIZE - 4) {
      const p = this.page(a);
      const o = a & PAGE_MASK;
      return (p[o] | (p[o + 1] << 8) | (p[o + 2] << 16) | (p[o + 3] * 0x1000000)) >>> 0;
    }
    let v = 0;
    for (let i = 0; i < 4; i++) v |= this.read8(a + i) << (i * 8);
    return v >>> 0;
  }

  /** @param {number|bigint} address @returns {bigint} */
  read64(address) {
    const a = addrOf(address);
    this.reads++;
    this._touch(a + 8);
    let v = 0n;
    for (let i = 0; i < 8; i++) v |= BigInt(this.read8(a + i)) << BigInt(i * 8);
    return BigInt.asUintN(64, v);
  }

  /** @param {number|bigint} address @param {number} value */
  write8(address, value) {
    const a = addrOf(address);
    this.writes++;
    this._touch(a + 1);
    this.page(a)[a & PAGE_MASK] = value & 0xff;
  }

  /** @param {number|bigint} address @param {number} value */
  write16(address, value) {
    const a = addrOf(address);
    this.writes++;
    this._touch(a + 2);
    if ((a & PAGE_MASK) <= PAGE_SIZE - 2) {
      const p = this.page(a);
      const o = a & PAGE_MASK;
      p[o] = value & 0xff;
      p[o + 1] = (value >>> 8) & 0xff;
      return;
    }
    this.write8(a, value);
    this.write8(a + 1, value >>> 8);
  }

  /** @param {number|bigint} address @param {number} value */
  write32(address, value) {
    const a = addrOf(address);
    this.writes++;
    this._touch(a + 4);
    if ((a & PAGE_MASK) <= PAGE_SIZE - 4) {
      const p = this.page(a);
      const o = a & PAGE_MASK;
      p[o] = value & 0xff;
      p[o + 1] = (value >>> 8) & 0xff;
      p[o + 2] = (value >>> 16) & 0xff;
      p[o + 3] = (value >>> 24) & 0xff;
      return;
    }
    for (let i = 0; i < 4; i++) this.write8(a + i, value >>> (i * 8));
  }

  /** @param {number|bigint} address @param {number|bigint} value */
  write64(address, value) {
    const a = addrOf(address);
    let v = BigInt.asUintN(64, BigInt(value));
    this.writes++;
    this._touch(a + 8);
    for (let i = 0; i < 8; i++) {
      this.write8(a + i, Number(v & 0xffn));
      v >>= 8n;
    }
  }

  /** @param {number|bigint} address @param {number} size */
  readBytes(address, size) {
    const a = addrOf(address);
    const out = new Uint8Array(addrOf(size));
    for (let i = 0; i < out.length; i++) out[i] = this.read8(a + i);
    return out;
  }

  /** @param {number|bigint} address @param {Uint8Array|number[]} bytes */
  writeBytes(address, bytes) {
    const a = addrOf(address);
    this.writes++;
    this._touch(a + bytes.length);
    for (let i = 0; i < bytes.length; i++) this.write8(a + i, bytes[i]);
    return a;
  }

  /** Fill `size` bytes with `value`. */
  fill(address, size, value) {
    const a = addrOf(address);
    const n = addrOf(size);
    const v = value & 0xff;
    for (let i = 0; i < n; i++) this.write8(a + i, v);
  }

  /** Copy `size` bytes, using a temporary buffer so overlapping ranges work. */
  copy(destination, source, size) {
    const bytes = this.readBytes(source, size);
    this.writeBytes(destination, bytes);
  }

  /** Read a NUL-terminated byte string. */
  readCString(address, max = 1 << 20) {
    const a = addrOf(address);
    let out = '';
    for (let i = 0; i < max; i++) {
      const c = this.read8(a + i);
      if (c === 0) return out;
      out += String.fromCharCode(c);
    }
    throw new EmulatorError(`unterminated C string at 0x${a.toString(16)}`);
  }

  /** Read a NUL-terminated UTF-16LE string. */
  readUtf16z(address, max = 1 << 20) {
    const a = addrOf(address);
    let out = '';
    for (let i = 0; i < max; i++) {
      const c = this.read16(a + i * 2);
      if (c === 0) return out;
      out += String.fromCharCode(c);
    }
    throw new EmulatorError(`unterminated UTF-16 string at 0x${a.toString(16)}`);
  }

  /** Number of mapped pages (diagnostics). */
  get pageCount() {
    return this.pages.size;
  }

  /** Upper bound accepted by the address helper. */
  static get maxAddress() {
    return MAX_ADDRESS;
  }
}
