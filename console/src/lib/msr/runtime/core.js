/**
 * Owned JavaScript runtime primitives.
 *
 * The compiler must not depend on an external `Uint8Array`, `Map`, `Set` or `File`
 * implementations. Everything here is ordinary ECMAScript over plain arrays
 * and numbers: byte storage is an `Array` of integers, views are a `Proxy`
 * over that storage, and collections are ordered arrays with explicit lookup.
 *
 * The classes keep the observable behaviour the compiler relies on:
 * `instanceof`, indexed reads/writes, shared `ArrayBuffer` storage, iterator
 * protocols, insertion-ordered `Map`/`Set`, and IEEE-754 byte access in
 * `DataView`. They intentionally do not try to reproduce every engine
 * optimization or error message.
 *
 * Import this module for the classes; import `./install.js` when the classes
 * should publish these globals before other modules evaluate.
 */

/** SameValueZero: `NaN` equals itself, `+0` equals `-0`. */
export function sameValueZero(a, b) {
  return a === b || (a !== a && b !== b);
}

const INDEX = /^(?:0|[1-9][0-9]*)$/;
const BYTES_PER_ELEMENT = 1;

/** @param {number} n @returns {number} */
function toIndex(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/** @param {number} n @param {number} max */
function toOffset(n, max) {
  const value = Number(n);
  if (!Number.isFinite(value)) return 0;
  const integer = Math.trunc(value);
  if (integer < 0) return Math.max(0, max + integer);
  return Math.min(integer, max);
}

/**
 * A byte buffer backed by a plain array of integers.
 *
 * `byteLength` is fixed at construction, matching `ArrayBuffer`; the backing
 * array is private so only views can change it.
 */
export class ArrayBuffer {
  /** @param {number} byteLength */
  constructor(byteLength) {
    const length = toIndex(byteLength);
    const bytes = new Array(length);
    for (let i = 0; i < length; i++) bytes[i] = 0;
    this._bytes = bytes;
    this.byteLength = length;
  }

  /**
   * Copy a range into a new buffer.
   * @param {number} [begin]
   * @param {number} [end]
   * @returns {ArrayBuffer}
   */
  slice(begin = 0, end = this.byteLength) {
    const start = toOffset(begin, this.byteLength);
    const stop = toOffset(end, this.byteLength);
    const out = new ArrayBuffer(Math.max(0, stop - start));
    for (let i = start; i < stop; i++) out._bytes[i - start] = this._bytes[i];
    return out;
  }

  /** @param {unknown} value @returns {boolean} */
  static isView(value) {
    return value instanceof Uint8Array || value instanceof DataView;
  }
}

/**
 * A one-byte typed-array view over an {@link ArrayBuffer}.
 *
 * Numeric properties are served by a `Proxy` so `view[i] = byte` updates the
 * shared buffer and `new DataView(view.buffer)` sees the same bytes.
 */
export class Uint8Array {
  /** @param {number|ArrayBuffer|ArrayLike<number>|Iterable<number>} [value] */
  constructor(value, byteOffset, length) {
    let buffer;
    let offset = 0;
    let count;
    if (value === undefined) {
      buffer = new ArrayBuffer(0);
      count = 0;
    } else if (typeof value === 'number') {
      buffer = new ArrayBuffer(value);
      count = buffer.byteLength;
    } else if (value instanceof ArrayBuffer) {
      buffer = value;
      offset = toOffset(byteOffset, buffer.byteLength);
      count = length === undefined ? buffer.byteLength - offset : toIndex(length);
      if (offset + count > buffer.byteLength) {
        throw new RangeError('Uint8Array: view is outside the buffer');
      }
    } else if (value instanceof Uint8Array) {
      buffer = new ArrayBuffer(value.byteLength);
      offset = 0;
      count = value.byteLength;
      for (let i = 0; i < count; i++) buffer._bytes[i] = value[i];
    } else if (ArrayBuffer.isView(value)) {
      // An outside view (for example a Node Buffer) is copied into our storage.
      buffer = new ArrayBuffer(value.byteLength);
      count = value.byteLength;
      for (let i = 0; i < count; i++) buffer._bytes[i] = Number(value[i]) & 0xff;
    } else {
      const source = Array.from(value || []);
      buffer = new ArrayBuffer(source.length);
      count = source.length;
      for (let i = 0; i < count; i++) buffer._bytes[i] = Number(source[i]) & 0xff;
    }
    this.buffer = buffer;
    this.byteOffset = offset;
    this.byteLength = count;
    this.length = count;
    return new Proxy(this, byteViewHandler);
  }

  /** @param {number} byteLength @returns {Uint8Array} */
  static alloc(byteLength) {
    return new Uint8Array(byteLength);
  }

  /**
   * @param {ArrayLike<number>|Iterable<number>|string} source
   * @param {(value: number, index: number) => number} [map]
   * @returns {Uint8Array}
   */
  static from(source, map) {
    const values = typeof source === 'string'
      ? Array.from(source, (ch) => ch.charCodeAt(0))
      : Array.from(source);
    const out = new Uint8Array(values.length);
    for (let i = 0; i < values.length; i++) out[i] = map ? map(values[i], i) : values[i];
    return out;
  }

  /** @param {...number} values @returns {Uint8Array} */
  static of(...values) {
    return Uint8Array.from(values);
  }

  /**
   * Copy values from another array-like.
   * @param {ArrayLike<number>|Iterable<number>} source
   * @param {number} [offset]
   */
  set(source, offset = 0) {
    const values = Array.from(source);
    const start = toIndex(offset);
    if (start + values.length > this.length) {
      throw new RangeError('Uint8Array.set: source is too large');
    }
    for (let i = 0; i < values.length; i++) this[start + i] = Number(values[i]) & 0xff;
  }

  /** @returns {Uint8Array} */
  slice(begin = 0, end = this.length) {
    const start = toOffset(begin, this.length);
    const stop = toOffset(end, this.length);
    const out = new Uint8Array(Math.max(0, stop - start));
    for (let i = start; i < stop; i++) out[i - start] = this[i];
    return out;
  }

  /**
   * A view sharing this buffer.
   * @returns {Uint8Array}
   */
  subarray(begin = 0, end = this.length) {
    const start = toOffset(begin, this.length);
    const stop = toOffset(end, this.length);
    return new Uint8Array(this.buffer, this.byteOffset + start, Math.max(0, stop - start));
  }

  /** @param {number} value @param {number} [begin] @param {number} [end] */
  fill(value, begin = 0, end = this.length) {
    const start = toOffset(begin, this.length);
    const stop = toOffset(end, this.length);
    for (let i = start; i < stop; i++) this[i] = Number(value) & 0xff;
    return this;
  }

  /** @param {number} target @param {number} start @param {number} [end] */
  copyWithin(target, start, end = this.length) {
    const to = toOffset(target, this.length);
    const from = toOffset(start, this.length);
    const stop = toOffset(end, this.length);
    const count = Math.min(stop - from, this.length - to);
    const scratch = new Array(Math.max(0, count));
    for (let i = 0; i < count; i++) scratch[i] = this[from + i];
    for (let i = 0; i < count; i++) this[to + i] = scratch[i];
    return this;
  }

  /** @param {number} value @param {number} [from] @returns {number} */
  indexOf(value, from = 0) {
    const start = toOffset(from, this.length);
    for (let i = start; i < this.length; i++) if (this[i] === (Number(value) & 0xff)) return i;
    return -1;
  }

  /** @param {number} value @param {number} [from] @returns {number} */
  lastIndexOf(value, from = this.length - 1) {
    let start = toOffset(from, this.length);
    if (start >= this.length) start = this.length - 1;
    for (let i = start; i >= 0; i--) if (this[i] === (Number(value) & 0xff)) return i;
    return -1;
  }

  /** @param {number} value @returns {boolean} */
  includes(value) {
    return this.indexOf(value) >= 0;
  }

  /** @param {string} [separator] @returns {string} */
  join(separator = ',') {
    let out = '';
    for (let i = 0; i < this.length; i++) {
      if (i) out += separator;
      out += String(this[i]);
    }
    return out;
  }

  /** @returns {Uint8Array} */
  reverse() {
    for (let i = 0, j = this.length - 1; i < j; i++, j--) {
      const value = this[i];
      this[i] = this[j];
      this[j] = value;
    }
    return this;
  }

  /** @param {(a: number, b: number) => number} [compare] @returns {Uint8Array} */
  sort(compare) {
    const values = Array.from(this);
    values.sort(compare || ((a, b) => a - b));
    for (let i = 0; i < values.length; i++) this[i] = values[i];
    return this;
  }

  /** @param {(value: number, index: number, view: Uint8Array) => void} fn */
  forEach(fn) {
    for (let i = 0; i < this.length; i++) fn(this[i], i, this);
  }

  /** @param {(value: number, index: number, view: Uint8Array) => number} fn */
  map(fn) {
    const out = new Uint8Array(this.length);
    for (let i = 0; i < this.length; i++) out[i] = fn(this[i], i, this);
    return out;
  }

  /** @param {(value: number, index: number, view: Uint8Array) => boolean} fn */
  filter(fn) {
    const kept = [];
    for (let i = 0; i < this.length; i++) if (fn(this[i], i, this)) kept[kept.length] = this[i];
    return Uint8Array.from(kept);
  }

  /** @param {(sum: number, value: number, index: number) => number} fn @param {number} [initial] */
  reduce(fn, initial) {
    let i = 0;
    let total = initial;
    if (arguments.length < 2) {
      if (this.length === 0) throw new TypeError('Uint8Array.reduce: empty array');
      total = this[0];
      i = 1;
    }
    for (; i < this.length; i++) total = fn(total, this[i], i, this);
    return total;
  }

  /** @param {(value: number, index: number) => boolean} fn @returns {boolean} */
  some(fn) {
    for (let i = 0; i < this.length; i++) if (fn(this[i], i, this)) return true;
    return false;
  }

  /** @param {(value: number, index: number) => boolean} fn @returns {boolean} */
  every(fn) {
    for (let i = 0; i < this.length; i++) if (!fn(this[i], i, this)) return false;
    return true;
  }

  /** @param {(value: number, index: number) => boolean} fn */
  find(fn) {
    for (let i = 0; i < this.length; i++) if (fn(this[i], i, this)) return this[i];
    return undefined;
  }

  /** @param {(value: number, index: number) => boolean} fn @returns {number} */
  findIndex(fn) {
    for (let i = 0; i < this.length; i++) if (fn(this[i], i, this)) return i;
    return -1;
  }

  /** @param {number} index @returns {number|undefined} */
  at(index) {
    const i = Math.trunc(Number(index)) || 0;
    return i < 0 ? this[this.length + i] : this[i];
  }

  /** @returns {Iterator<number>} */
  keys() {
    return arrayIterator(this.length, (i) => i);
  }

  /** @returns {Iterator<number>} */
  values() {
    return arrayIterator(this.length, (i) => this[i]);
  }

  /** @returns {Iterator<[number, number]>} */
  entries() {
    return arrayIterator(this.length, (i) => [i, this[i]]);
  }

  /** @returns {Iterator<number>} */
  [Symbol.iterator]() {
    return this.values();
  }

  /** @returns {string} */
  toString() {
    return this.join(',');
  }

  /** @returns {string} */
  toLocaleString() {
    return this.toString();
  }
}

Uint8Array.BYTES_PER_ELEMENT = BYTES_PER_ELEMENT;
Uint8Array.prototype.BYTES_PER_ELEMENT = BYTES_PER_ELEMENT;

const byteViewHandler = {
  /** @param {Uint8Array} target @param {string|symbol} property */
  get(target, property, receiver) {
    if (typeof property === 'string' && INDEX.test(property)) {
      const index = Number(property);
      return index < target.length ? target.buffer._bytes[target.byteOffset + index] : undefined;
    }
    return Reflect.get(target, property, receiver);
  },
  /** @param {Uint8Array} target @param {string|symbol} property */
  set(target, property, value) {
    if (typeof property === 'string' && INDEX.test(property)) {
      const index = Number(property);
      if (index < target.length) target.buffer._bytes[target.byteOffset + index] = Number(value) & 0xff;
      return true;
    }
    return Reflect.set(target, property, value);
  },
  /** @param {Uint8Array} target @param {string|symbol} property */
  has(target, property) {
    if (typeof property === 'string' && INDEX.test(property)) return Number(property) < target.length;
    return Reflect.has(target, property);
  },
};

/**
 * Sequential iterator over a length.
 * @template T
 * @param {number} length
 * @param {(index: number) => T} read
 */
function arrayIterator(length, read) {
  let index = 0;
  return {
    next() {
      if (index >= length) return { value: undefined, done: true };
      return { value: read(index++), done: false };
    },
    [Symbol.iterator]() { return this; },
  };
}

function readU16(buffer, offset, littleEndian) {
  const a = buffer._bytes[offset] || 0;
  const b = buffer._bytes[offset + 1] || 0;
  return littleEndian ? (a | (b << 8)) : ((a << 8) | b);
}

function readU32(buffer, offset, littleEndian) {
  const a = buffer._bytes[offset] || 0;
  const b = buffer._bytes[offset + 1] || 0;
  const c = buffer._bytes[offset + 2] || 0;
  const d = buffer._bytes[offset + 3] || 0;
  if (littleEndian) return (a | (b << 8) | (c << 16) | (d * 0x1000000)) >>> 0;
  return ((a * 0x1000000) | (b << 16) | (c << 8) | d) >>> 0;
}

function writeU16(buffer, offset, value, littleEndian) {
  const v = Number(value) & 0xffff;
  if (littleEndian) {
    buffer._bytes[offset] = v & 0xff;
    buffer._bytes[offset + 1] = (v >>> 8) & 0xff;
  } else {
    buffer._bytes[offset] = (v >>> 8) & 0xff;
    buffer._bytes[offset + 1] = v & 0xff;
  }
}

function writeU32(buffer, offset, value, littleEndian) {
  const v = Number(value) >>> 0;
  if (littleEndian) {
    buffer._bytes[offset] = v & 0xff;
    buffer._bytes[offset + 1] = (v >>> 8) & 0xff;
    buffer._bytes[offset + 2] = (v >>> 16) & 0xff;
    buffer._bytes[offset + 3] = (v >>> 24) & 0xff;
  } else {
    buffer._bytes[offset] = (v >>> 24) & 0xff;
    buffer._bytes[offset + 1] = (v >>> 16) & 0xff;
    buffer._bytes[offset + 2] = (v >>> 8) & 0xff;
    buffer._bytes[offset + 3] = v & 0xff;
  }
}

function writeU64(buffer, offset, value, littleEndian) {
  let v = BigInt.asUintN(64, BigInt(value));
  for (let i = 0; i < 8; i++) {
    const byte = Number(v & 0xffn);
    buffer._bytes[offset + (littleEndian ? i : 7 - i)] = byte;
    v >>= 8n;
  }
}

function readU64(buffer, offset, littleEndian) {
  let value = 0n;
  for (let i = 0; i < 8; i++) {
    const byte = BigInt(buffer._bytes[offset + (littleEndian ? 7 - i : i)] || 0);
    value = (value << 8n) | byte;
  }
  return value;
}

/**
 * Round a non-negative number to the nearest integer, ties to even.
 * @param {number} value
 */
function roundEven(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** @param {number} value @returns {[number, number, number]} sign, exponent, mantissa */
function splitFloat32(value) {
  const number = Number(value);
  if (number !== number) return [0, 0xff, 0x400000];
  const sign = number < 0 || (number === 0 && 1 / number < 0) ? 1 : 0;
  const magnitude = Math.abs(number);
  if (magnitude === Infinity) return [sign, 0xff, 0];
  if (magnitude === 0) return [sign, 0, 0];
  let exponent = Math.floor(Math.log2(magnitude));
  let mantissa;
  if (exponent < -126) {
    mantissa = roundEven(magnitude * Math.pow(2, 149));
    exponent = -127;
  } else {
    let fraction = magnitude / Math.pow(2, exponent) - 1;
    mantissa = roundEven(fraction * Math.pow(2, 23));
    if (mantissa >= 0x800000) {
      mantissa = 0;
      exponent += 1;
    }
    if (exponent > 127) return [sign, 0xff, 0];
  }
  return [sign, exponent + 127, mantissa & 0x7fffff];
}

/** @param {number} sign @param {number} exponent @param {number} mantissa */
function joinFloat32(sign, exponent, mantissa) {
  if (exponent === 0xff) return mantissa ? NaN : (sign ? -Infinity : Infinity);
  if (exponent === 0) return (sign ? -1 : 1) * mantissa * Math.pow(2, -149);
  return (sign ? -1 : 1) * (1 + mantissa / Math.pow(2, 23)) * Math.pow(2, exponent - 127);
}

/** @param {number} value @returns {[number, number, number]} sign, exponent, mantissa */
function splitFloat64(value) {
  const number = Number(value);
  if (number !== number) return [0, 0x7ff, 0x8000000000000];
  const sign = number < 0 || (number === 0 && 1 / number < 0) ? 1 : 0;
  const magnitude = Math.abs(number);
  if (magnitude === Infinity) return [sign, 0x7ff, 0];
  if (magnitude === 0) return [sign, 0, 0];
  let exponent = Math.floor(Math.log2(magnitude));
  let mantissa;
  if (exponent < -1022) {
    mantissa = roundEven(magnitude * Math.pow(2, 1074));
    exponent = -1023;
  } else {
    const fraction = magnitude / Math.pow(2, exponent) - 1;
    mantissa = roundEven(fraction * Math.pow(2, 52));
    if (mantissa >= 0x10000000000000) {
      mantissa = 0;
      exponent += 1;
    }
    if (exponent > 1023) return [sign, 0x7ff, 0];
  }
  return [sign, exponent + 1023, mantissa];
}

/** @param {number} sign @param {number} exponent @param {number} mantissa */
function joinFloat64(sign, exponent, mantissa) {
  if (exponent === 0x7ff) return mantissa ? NaN : (sign ? -Infinity : Infinity);
  if (exponent === 0) return (sign ? -1 : 1) * mantissa * Math.pow(2, -1074);
  return (sign ? -1 : 1) * (1 + mantissa / Math.pow(2, 52)) * Math.pow(2, exponent - 1023);
}

/** A `DataView` over owned {@link ArrayBuffer} storage. */
export class DataView {
  /** @param {ArrayBuffer} buffer @param {number} [byteOffset] @param {number} [byteLength] */
  constructor(buffer, byteOffset = 0, byteLength) {
    if (!(buffer instanceof ArrayBuffer)) throw new TypeError('DataView: expects an ArrayBuffer');
    const offset = toOffset(byteOffset, buffer.byteLength);
    const length = byteLength === undefined ? buffer.byteLength - offset : toIndex(byteLength);
    if (offset + length > buffer.byteLength) throw new RangeError('DataView: view is outside the buffer');
    this.buffer = buffer;
    this.byteOffset = offset;
    this.byteLength = length;
  }

  _check(offset, size) {
    if (offset < 0 || offset + size > this.byteLength) throw new RangeError('DataView: out of bounds');
  }

  getUint8(offset) { this._check(offset, 1); return this.buffer._bytes[this.byteOffset + offset] | 0; }
  getInt8(offset) { const v = this.getUint8(offset); return v > 0x7f ? v - 0x100 : v; }
  setUint8(offset, value) { this._check(offset, 1); this.buffer._bytes[this.byteOffset + offset] = Number(value) & 0xff; }
  setInt8(offset, value) { this.setUint8(offset, Number(value) & 0xff); }

  getUint16(offset, littleEndian = false) {
    this._check(offset, 2);
    return readU16(this.buffer, this.byteOffset + offset, littleEndian);
  }
  getInt16(offset, littleEndian = false) {
    const v = this.getUint16(offset, littleEndian);
    return v > 0x7fff ? v - 0x10000 : v;
  }
  setUint16(offset, value, littleEndian = false) {
    this._check(offset, 2);
    writeU16(this.buffer, this.byteOffset + offset, value, littleEndian);
  }
  setInt16(offset, value, littleEndian = false) { this.setUint16(offset, value, littleEndian); }

  getUint32(offset, littleEndian = false) {
    this._check(offset, 4);
    return readU32(this.buffer, this.byteOffset + offset, littleEndian);
  }
  getInt32(offset, littleEndian = false) { return this.getUint32(offset, littleEndian) | 0; }
  setUint32(offset, value, littleEndian = false) {
    this._check(offset, 4);
    writeU32(this.buffer, this.byteOffset + offset, value, littleEndian);
  }
  setInt32(offset, value, littleEndian = false) { this.setUint32(offset, value, littleEndian); }

  getBigUint64(offset, littleEndian = false) {
    this._check(offset, 8);
    return readU64(this.buffer, this.byteOffset + offset, littleEndian);
  }
  getBigInt64(offset, littleEndian = false) { return BigInt.asIntN(64, this.getBigUint64(offset, littleEndian)); }
  setBigUint64(offset, value, littleEndian = false) {
    this._check(offset, 8);
    writeU64(this.buffer, this.byteOffset + offset, value, littleEndian);
  }
  setBigInt64(offset, value, littleEndian = false) { this.setBigUint64(offset, value, littleEndian); }

  getFloat32(offset, littleEndian = false) {
    const bits = this.getUint32(offset, littleEndian);
    return joinFloat32(bits >>> 31, (bits >>> 23) & 0xff, bits & 0x7fffff);
  }
  setFloat32(offset, value, littleEndian = false) {
    const [sign, exponent, mantissa] = splitFloat32(value);
    this.setUint32(offset, ((sign << 31) | (exponent << 23) | mantissa) >>> 0, littleEndian);
  }

  getFloat64(offset, littleEndian = false) {
    const bits = this.getBigUint64(offset, littleEndian);
    return joinFloat64(Number(bits >> 63n), Number((bits >> 52n) & 0x7ffn), Number(bits & 0xfffffffffffffn));
  }
  setFloat64(offset, value, littleEndian = false) {
    const [sign, exponent, mantissa] = splitFloat64(value);
    this.setBigUint64(offset, (BigInt(sign) << 63n) | (BigInt(exponent) << 52n) | BigInt(mantissa), littleEndian);
  }
}

/** Ordered key/value collection with SameValueZero keys. */
export class Map {
  /** @param {Iterable<[any, any]>} [entries] */
  constructor(entries) {
    this._keys = [];
    this._values = [];
    this._size = 0;
    if (entries != null) {
      for (const pair of entries) {
        const list = Array.from(pair);
        this.set(list[0], list[1]);
      }
    }
  }

  get size() { return this._size; }

  _index(key) {
    for (let i = 0; i < this._size; i++) if (sameValueZero(this._keys[i], key)) return i;
    return -1;
  }

  /** @param {any} key */
  has(key) { return this._index(key) >= 0; }

  /** @param {any} key */
  get(key) {
    const index = this._index(key);
    return index < 0 ? undefined : this._values[index];
  }

  /** @param {any} key @param {any} value */
  set(key, value) {
    const index = this._index(key);
    if (index < 0) {
      this._keys[this._size] = key;
      this._values[this._size] = value;
      this._size++;
    } else {
      this._values[index] = value;
    }
    return this;
  }

  /** @param {any} key */
  delete(key) {
    const index = this._index(key);
    if (index < 0) return false;
    for (let i = index; i < this._size - 1; i++) {
      this._keys[i] = this._keys[i + 1];
      this._values[i] = this._values[i + 1];
    }
    this._size--;
    this._keys.length = this._size;
    this._values.length = this._size;
    return true;
  }

  clear() {
    this._keys.length = 0;
    this._values.length = 0;
    this._size = 0;
  }

  keys() { return mapIterator(this, 'keys'); }
  values() { return mapIterator(this, 'values'); }
  entries() { return mapIterator(this, 'entries'); }

  /** @param {(value: any, key: any, map: Map) => void} fn @param {any} [thisArg] */
  forEach(fn, thisArg) {
    for (let i = 0; i < this._size; i++) fn.call(thisArg, this._values[i], this._keys[i], this);
  }

  [Symbol.iterator]() { return this.entries(); }
}

function mapIterator(map, kind) {
  let index = 0;
  return {
    next() {
      if (index >= map._size) return { value: undefined, done: true };
      const key = map._keys[index];
      const value = map._values[index++];
      if (kind === 'keys') return { value: key, done: false };
      if (kind === 'values') return { value, done: false };
      return { value: [key, value], done: false };
    },
    [Symbol.iterator]() { return this; },
  };
}

/** Ordered collection of unique SameValueZero values. */
export class Set {
  /** @param {Iterable<any>} [values] */
  constructor(values) {
    this._values = [];
    this._size = 0;
    if (values != null) for (const value of values) this.add(value);
  }

  get size() { return this._size; }

  _index(value) {
    for (let i = 0; i < this._size; i++) if (sameValueZero(this._values[i], value)) return i;
    return -1;
  }

  /** @param {any} value */
  has(value) { return this._index(value) >= 0; }

  /** @param {any} value */
  add(value) {
    if (this._index(value) < 0) {
      this._values[this._size] = value;
      this._size++;
    }
    return this;
  }

  /** @param {any} value */
  delete(value) {
    const index = this._index(value);
    if (index < 0) return false;
    for (let i = index; i < this._size - 1; i++) this._values[i] = this._values[i + 1];
    this._size--;
    this._values.length = this._size;
    return true;
  }

  clear() {
    this._values.length = 0;
    this._size = 0;
  }

  keys() { return setIterator(this, 'values'); }
  values() { return setIterator(this, 'values'); }
  entries() { return setIterator(this, 'entries'); }

  /** @param {(value: any, value2: any, set: Set) => void} fn @param {any} [thisArg] */
  forEach(fn, thisArg) {
    for (let i = 0; i < this._size; i++) fn.call(thisArg, this._values[i], this._values[i], this);
  }

  [Symbol.iterator]() { return this.values(); }
}

function setIterator(set, kind) {
  let index = 0;
  return {
    next() {
      if (index >= set._size) return { value: undefined, done: true };
      const value = set._values[index++];
      return { value: kind === 'entries' ? [value, value] : value, done: false };
    },
    [Symbol.iterator]() { return this; },
  };
}

/**
 * Copy any byte-shaped value into owned storage.
 *
 * The only outside value read here is the byte sequence itself: a `Uint8Array`
 * from a text encoder is still bytes. No external `File`, `Blob`, filesystem,
 * URL or clock is consulted, so a `File` can be constructed anywhere.
 * @param {any} value
 * @returns {Uint8Array}
 */
function fileBytes(value) {
  if (value == null) return new Uint8Array(0);
  if (typeof value === 'number') return new Uint8Array(value);
  if (typeof value === 'string') {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = value.charCodeAt(i) & 0xff;
    return out;
  }
  let source = value;
  if (source instanceof ArrayBuffer) {
    source = new Uint8Array(source);
  } else if (typeof source.byteLength === 'number' && typeof source.byteOffset === 'number' &&
             source.buffer) {
    // Every typed view we accept exposes byteOffset/byteLength.
    const out = new Uint8Array(source.byteLength);
    for (let i = 0; i < source.byteLength; i++) out[i] = Number(source[i]) & 0xff;
    return out;
  } else if (typeof source.byteLength === 'number' && typeof source.byteOffset !== 'number' &&
             typeof globalThis.Uint8Array === 'function') {
    // An outside ArrayBuffer is still only bytes at this boundary.
    source = new globalThis.Uint8Array(source);
  } else {
    source = Array.from(source || []);
  }
  const out = new Uint8Array(source.byteLength);
  for (let i = 0; i < source.byteLength; i++) out[i] = Number(source[i]) & 0xff;
  return out;
}

/** @param {any} value @param {number} length @param {number} fallback */
function sliceIndex(value, length, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const integer = Math.trunc(number);
  if (integer < 0) return Math.max(0, length + integer);
  return Math.min(integer, length);
}

/**
 * An owned file: bytes plus an explicit interpretation.
 *
 * A `File` is not a path, a filesystem handle or an external `File`. It is a portable
 * container whose properties are either supplied by the caller or derived by
 * pure string/byte arithmetic. The filesystem is a way to obtain or materialize
 * one; a URL is one possible name for one. Neither is an ambient dependency of
 * the container, so the same value can be passed from memory to a VFS, a child
 * process, a network response or a compiler stage.
 *
 * Nothing here reads a clock, random source, file descriptor or environment.
 * `lastModified` is injected and defaults to `0`, which keeps a build a
 * function of its inputs. Format evidence stays separate: `type` is the
 * declared media type, `format` is a classification the caller has already
 * computed, `header` is the leading bytes, and `attributes` is an open map of
 * namespace-specific facts such as mode or encoding.
 */
export class File {
  /** @param {any} bytes @param {string} [name] @param {any} [options] */
  constructor(bytes, name = '', options = {}) {
    this.bytes = fileBytes(bytes);
    this.name = String(name || '');
    this.type = String(options.type || '');
    this.path = options.path == null ? '' : String(options.path);
    this.url = options.url == null ? null : options.url;
    this.lastModified = Number.isFinite(options.lastModified) ? options.lastModified : 0;
    this.source = String(options.source || 'memory');
    this.handle = options.handle ? Object.freeze({ ...options.handle }) : null;
    this.format = options.format ? Object.freeze({ ...options.format }) : null;
    this.attributes = Object.freeze({ ...(options.attributes || {}) });
    this._release = typeof options.release === 'function' ? options.release : null;
    this._released = false;
  }

  /** @returns {number} */
  get size() { return this.bytes.byteLength; }

  /** @returns {string} the lowercase suffix after the last dot in `name` */
  get extension() {
    const dot = this.name.lastIndexOf('.');
    return dot > 0 ? this.name.slice(dot + 1).toLowerCase() : '';
  }

  /** @returns {string} the name without its final suffix */
  get stem() {
    const dot = this.name.lastIndexOf('.');
    return dot > 0 ? this.name.slice(0, dot) : this.name;
  }

  /** @returns {Uint8Array} a copy of the leading bytes, for magic detection */
  get header() { return this.bytes.slice(0, 16); }

  /**
   * A byte slice is still a File. Metadata is copied, never shared, and a slice
   * never inherits the backing handle's `release`.
   * @param {number} [start] @param {number} [end] @param {any} [options]
   * @returns {File}
   */
  slice(start = 0, end = this.size, options = {}) {
    const from = sliceIndex(start, this.size, 0);
    const to = Math.max(from, sliceIndex(end, this.size, this.size));
    return new File(this.bytes.slice(from, to), options.name ?? this.name, {
      type: options.type ?? this.type,
      path: options.path ?? this.path,
      url: options.url ?? this.url,
      lastModified: options.lastModified ?? this.lastModified,
      source: options.source ?? this.source,
      format: options.format ?? (this.format ? { ...this.format } : null),
      attributes: options.attributes ?? { ...this.attributes },
    });
  }

  /** @returns {Promise<ArrayBuffer>} an independent copy of the bytes */
  arrayBuffer() {
    return Promise.resolve(this.bytes.slice().buffer);
  }

  /** Release an optional backing handle. Idempotent and a no-op in memory. */
  release() {
    if (this._released || !this._release) return this._released;
    this._released = true;
    this._release();
    return true;
  }
}

/** Publish our memory and collection classes on `target`. */
export function installCore(target = globalThis) {
  target.ArrayBuffer = ArrayBuffer;
  target.Uint8Array = Uint8Array;
  target.DataView = DataView;
  target.Map = Map;
  target.Set = Set;
  target.File = File;
  return target;
}
