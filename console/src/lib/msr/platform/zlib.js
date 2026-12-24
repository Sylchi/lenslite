/**
 * Owned compression facade.
 *
 * `lib/stdlib/zlib.js` is the implementation; this module presents the
 * synchronous surface the archive reader and the tests use and normalises the
 * result to a `ByteBuffer` so `.length`, indexing and `toString` keep working.
 */

import {
  crc32 as rawCrc32, deflateRaw, gzip, gunzip, zlibDeflate, zlibInflate,
} from '../stdlib/zlib.js';
import { ByteBuffer } from './buffer.js';

/** @param {Uint8Array} bytes */
const buffer = (bytes) => ByteBuffer.from(bytes);

/** @param {any} data @returns {ByteBuffer} */
export function gzipSync(data) {
  return buffer(gzip(data));
}

/** @param {any} data @returns {ByteBuffer} */
export function gunzipSync(data) {
  return buffer(gunzip(data));
}

/** zlib-wrapped deflate, matching Node's `deflateSync`. */
export function deflateSync(data) {
  return buffer(zlibDeflate(data));
}

/** zlib-wrapped inflate, matching Node's `inflateSync`. */
export function inflateSync(data) {
  return buffer(zlibInflate(data));
}

/** Raw deflate (no zlib wrapper). */
export function deflateRawSync(data) {
  return buffer(deflateRaw(data));
}

/** @param {any} data @param {number} [seed] @returns {number} */
export function crc32(data, seed = 0) {
  return rawCrc32(data, seed);
}
