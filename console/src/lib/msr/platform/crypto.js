/**
 * Owned `createHash`/`createHmac` facade.
 *
 * The hash and MAC primitives live in `lib/stdlib/`; this module only supplies
 * the small streaming object the image writer and the parse cache want. A
 * `digest()` with no encoding returns a `ByteBuffer`, so callers can use the
 * same `copy`/`concat` operations they would use on a Node Buffer.
 */

import { hash } from '../stdlib/hash.js';
import { hmac } from '../stdlib/hmac.js';
import { base64Encode, bytesToHex, concatBytes, utf8Encode } from '../stdlib/bytes.js';
import { ByteBuffer } from './buffer.js';

/**
 * @param {any} value
 * @returns {Uint8Array}
 */
function chunkBytes(value) {
  if (typeof value === 'string') return utf8Encode(value);
  return value;
}

/** @param {Uint8Array} bytes @param {string|null|undefined} encoding */
function encodeDigest(bytes, encoding) {
  if (!encoding) return ByteBuffer.from(bytes);
  const enc = String(encoding).toLowerCase();
  if (enc === 'hex') return bytesToHex(bytes);
  if (enc === 'base64') return base64Encode(bytes);
  if (enc === 'latin1' || enc === 'binary') return ByteBuffer.from(bytes).toString('latin1');
  throw new Error(`createHash: unsupported digest encoding "${encoding}"`);
}

/** Incremental digest. */
export class Hash {
  /** @param {string} algorithm */
  constructor(algorithm) {
    this.algorithm = String(algorithm).toLowerCase();
    /** @type {Uint8Array[]} */
    this._chunks = [];
  }

  /** @param {any} data @param {string} [encoding] */
  update(data, encoding) {
    // `encoding` is accepted for API compatibility; update() always treats a
    // string as UTF-8 because that is the only string source in the tree.
    this._chunks.push(chunkBytes(data));
    return this;
  }

  /** @param {string|null} [encoding] */
  digest(encoding) {
    const bytes = hash(this.algorithm, concatBytes(...this._chunks));
    return encodeDigest(bytes, encoding);
  }

  copy() {
    const clone = new Hash(this.algorithm);
    for (const chunk of this._chunks) clone._chunks.push(chunk);
    return clone;
  }
}

/** Incremental HMAC. */
export class Hmac {
  /** @param {string} algorithm @param {any} key */
  constructor(algorithm, key) {
    this.algorithm = String(algorithm).toLowerCase();
    this.key = chunkBytes(key);
    /** @type {Uint8Array[]} */
    this._chunks = [];
  }

  /** @param {any} data */
  update(data) {
    this._chunks.push(chunkBytes(data));
    return this;
  }

  /** @param {string|null} [encoding] */
  digest(encoding) {
    const bytes = hmac(this.algorithm, this.key, concatBytes(...this._chunks));
    return encodeDigest(bytes, encoding);
  }
}

/** @param {string} algorithm @returns {Hash} */
export function createHash(algorithm) {
  return new Hash(algorithm);
}

/** @param {string} algorithm @param {any} key @returns {Hmac} */
export function createHmac(algorithm, key) {
  return new Hmac(algorithm, key);
}
