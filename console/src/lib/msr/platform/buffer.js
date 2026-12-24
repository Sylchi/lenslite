/**
 * Minimal `Buffer`-compatible byte container for environments without Node.
 *
 * The compiler's encoders and ELF writers use the `Buffer` API, but only a
 * small, well-defined subset: allocation, string/array conversion, little
 * endian integer access, `copy`, `slice` and `concat`. This class implements
 * that subset on top of `Uint8Array`; browser entry points install it as the
 * global `Buffer` when none exists.
 *
 * It is intentionally not a complete Node Buffer polyfill. Unsupported
 * encodings throw instead of silently returning wrong bytes.
 */

import { utf8Decode, utf8Encode } from '../stdlib/bytes.js';

/**
 * @param {string} text
 * @param {string} encoding
 * @returns {Uint8Array}
 */
function encodeString(text, encoding) {
  const enc = String(encoding || 'utf8').toLowerCase();
  if (enc === 'utf8' || enc === 'utf-8') return utf8Encode(text);
  if (enc === 'latin1' || enc === 'binary') {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  }
  if (enc === 'hex') {
    if (text.length % 2 !== 0) throw new Error('Buffer: odd-length hex string');
    const out = new Uint8Array(text.length / 2);
    for (let i = 0; i < out.length; i++) {
      const byte = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
      if (!Number.isFinite(byte)) throw new Error(`Buffer: invalid hex byte at ${i * 2}`);
      out[i] = byte;
    }
    return out;
  }
  throw new Error(`Buffer: unsupported encoding "${encoding}"`);
}

/** @param {Uint8Array} bytes @param {string} encoding */
function decodeString(bytes, encoding) {
  const enc = String(encoding || 'utf8').toLowerCase();
  if (enc === 'utf8' || enc === 'utf-8') return utf8Decode(bytes);
  if (enc === 'latin1' || enc === 'binary') {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }
  if (enc === 'hex') {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }
  throw new Error(`Buffer: unsupported encoding "${encoding}"`);
}

/** @param {number} value @param {number} size */
function clampIndex(value, size) {
  let index = Number(value) | 0;
  if (index < 0) index = Math.max(size + index, 0);
  return Math.min(index, size);
}

export class ByteBuffer extends Uint8Array {
  /**
   * @param {string|ArrayBuffer|ArrayBufferView|number[]|Uint8Array} value
   * @param {string|number} [encodingOrOffset]
   * @param {number} [length]
   */
  static from(value, encodingOrOffset, length) {
    if (typeof value === 'string') return new ByteBuffer(encodeString(value, encodingOrOffset));
    if (value instanceof ArrayBuffer) {
      const offset = Number(encodingOrOffset) || 0;
      const len = length === undefined ? value.byteLength - offset : Number(length);
      return new ByteBuffer(value, offset, len);
    }
    if (ArrayBuffer.isView(value)) {
      return new ByteBuffer(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    if (Array.isArray(value)) return new ByteBuffer(value);
    if (value == null) throw new TypeError('Buffer.from: value is not string, array or buffer');
    return new ByteBuffer(value);
  }

  /** @param {number} size @param {number|string} [fill] */
  static alloc(size, fill = 0) {
    const out = new ByteBuffer(Number(size) | 0);
    if (typeof fill === 'string') {
      const bytes = encodeString(fill, 'utf8');
      for (let i = 0; i < out.length; i++) out[i] = bytes[i % bytes.length] || 0;
    } else if (fill) {
      out.fill(fill & 0xff);
    }
    return out;
  }

  /** @param {number} size */
  static allocUnsafe(size) {
    return new ByteBuffer(Number(size) | 0);
  }

  /** @param {unknown} value */
  static isBuffer(value) {
    return value instanceof ByteBuffer;
  }

  /**
   * @param {Uint8Array[]} list
   * @param {number} [totalLength]
   */
  static concat(list, totalLength) {
    const total = totalLength === undefined
      ? list.reduce((sum, item) => sum + item.length, 0)
      : Number(totalLength) | 0;
    const out = new ByteBuffer(total);
    let offset = 0;
    for (const item of list) {
      // Match Node: empty chunks are skipped, not treated as end-of-input.
      if (item.length === 0) continue;
      const take = Math.min(item.length, total - offset);
      if (take <= 0) break;
      out.set(item.subarray(0, take), offset);
      offset += take;
    }
    return out;
  }

  /** @param {string} value @param {string} [encoding] */
  static byteLength(value, encoding) {
    if (typeof value !== 'string') return value ? value.byteLength : 0;
    return encodeString(value, encoding).length;
  }

  /**
   * @param {Uint8Array} target
   * @param {number} [targetStart]
   * @param {number} [sourceStart]
   * @param {number} [sourceEnd]
   */
  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const start = clampIndex(targetStart, target.length);
    const from = clampIndex(sourceStart, this.length);
    const to = clampIndex(sourceEnd, this.length);
    const chunk = this.subarray(from, Math.max(from, to));
    const take = Math.min(chunk.length, target.length - start);
    if (take > 0) target.set(chunk.subarray(0, take), start);
    return Math.max(take, 0);
  }

  /**
   * Byte-for-byte comparison, matching `Buffer#equals`.
   * @param {Uint8Array} other
   * @returns {boolean}
   */
  equals(other) {
    if (!other || other.length !== this.length) return false;
    for (let i = 0; i < this.length; i++) {
      if (this[i] !== other[i]) return false;
    }
    return true;
  }

  /**
   * @param {number} [start]
   * @param {number} [end]
   */
  slice(start, end) {
    const from = clampIndex(start === undefined ? 0 : start, this.length);
    const to = clampIndex(end === undefined ? this.length : end, this.length);
    return new ByteBuffer(this.buffer, this.byteOffset + from, Math.max(to - from, 0));
  }

  /**
   * @param {string} encoding
   * @param {number} [start]
   * @param {number} [end]
   */
  toString(encoding = 'utf8', start = 0, end = this.length) {
    return decodeString(this.slice(start, end), encoding);
  }

  /**
   * Node Buffer.write(string, offset[, length][, encoding]).
   * @param {string} text
   * @param {number} [offset]
   * @param {number|string} [lengthOrEncoding]
   * @param {string} [encoding]
   */
  write(text, offset = 0, lengthOrEncoding, encoding) {
    const at = clampIndex(offset, this.length);
    const enc = typeof lengthOrEncoding === 'string' ? lengthOrEncoding : encoding;
    const bytes = encodeString(String(text), enc || 'utf8');
    const length = typeof lengthOrEncoding === 'number' ? lengthOrEncoding : bytes.length;
    const take = Math.min(length, bytes.length, this.length - at);
    if (take > 0) this.set(bytes.subarray(0, take), at);
    return Math.max(take, 0);
  }

  /** @param {number} offset */
  readUInt8(offset) {
    return this[offset];
  }

  /** @param {number} offset */
  readUInt16LE(offset) {
    return this[offset] | (this[offset + 1] << 8);
  }

  /** @param {number} offset */
  readUInt32LE(offset) {
    return (this[offset] | (this[offset + 1] << 8) |
      (this[offset + 2] << 16) | (this[offset + 3] << 24)) >>> 0;
  }

  /** @param {number} offset */
  readBigUInt64LE(offset) {
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(this[offset + i]);
    return value;
  }

  /** @param {number} offset */
  readBigUInt64BE(offset) {
    let value = 0n;
    for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(this[offset + i]);
    return value;
  }

  /** @param {number} value @param {number} offset */
  writeUInt8(value, offset = 0) {
    this[offset] = value & 0xff;
    return offset + 1;
  }

  /** @param {number} value @param {number} offset */
  writeUInt16LE(value, offset = 0) {
    this[offset] = value & 0xff;
    this[offset + 1] = (value >>> 8) & 0xff;
    return offset + 2;
  }

  /** @param {number} value @param {number} offset */
  writeUInt32LE(value, offset = 0) {
    this[offset] = value & 0xff;
    this[offset + 1] = (value >>> 8) & 0xff;
    this[offset + 2] = (value >>> 16) & 0xff;
    this[offset + 3] = (value >>> 24) & 0xff;
    return offset + 4;
  }

  /** @param {number} value @param {number} offset */
  writeInt32LE(value, offset = 0) {
    return this.writeUInt32LE(value >>> 0, offset);
  }

  /** @param {bigint} value @param {number} offset */
  writeBigUInt64LE(value, offset = 0) {
    let rest = BigInt(value);
    for (let i = 0; i < 8; i++) {
      this[offset + i] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    return offset + 8;
  }

  /** @param {bigint} value @param {number} offset */
  writeBigInt64LE(value, offset = 0) {
    return this.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), offset);
  }

  /** @param {bigint} value @param {number} offset */
  writeBigUInt64BE(value, offset = 0) {
    let rest = BigInt.asUintN(64, BigInt(value));
    for (let i = 7; i >= 0; i--) {
      this[offset + i] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    return offset + 8;
  }

  /** @param {number} value @param {number} offset */
  writeFloatLE(value, offset = 0) {
    new DataView(this.buffer, this.byteOffset, this.byteLength).setFloat32(offset, value, true);
    return offset + 4;
  }

  /** @param {number} value @param {number} offset */
  writeDoubleLE(value, offset = 0) {
    new DataView(this.buffer, this.byteOffset, this.byteLength).setFloat64(offset, value, true);
    return offset + 8;
  }
}

/** Alias used when installing the shim as the global `Buffer`. */
export const Buffer = ByteBuffer;

/**
 * Install the shim and a minimal `process` object when the environment lacks them.
 * Existing globals always win, so this is safe from Node entry points too.
 * @param {any} [target]
 */
export function installByteGlobals(target = globalThis) {
  if (typeof target.Buffer === 'undefined') target.Buffer = ByteBuffer;
  return target;
}
