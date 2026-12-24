/**
 * Pure-JS byte helpers for the portable standard library.
 *
 * Everything here is plain ECMAScript over `Uint8Array`; there is no Node
 * `Buffer`, no `node:*` import, and no native code. The helpers are deliberately
 * small and allocation-oriented so the same source can later be compiled by a
 * JavaScript front end.
 */

const EMPTY = new Uint8Array(0);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Int16Array(256).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i++) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

/**
 * Normalise the common byte shapes to a `Uint8Array` without copying when
 * possible.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|null|undefined} value
 * @returns {Uint8Array}
 */
export function toBytes(value) {
  if (value == null) return EMPTY;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return Uint8Array.from(value);
}

/**
 * Concatenate byte arrays into one new `Uint8Array`.
 * @param {...(Uint8Array|ArrayBuffer|ArrayBufferView|number[])} parts
 * @returns {Uint8Array}
 */
export function concatBytes(...parts) {
  let total = 0;
  const list = new Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const bytes = toBytes(parts[i]);
    list[i] = bytes;
    total += bytes.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < list.length; i++) {
    out.set(list[i], offset);
    offset += list[i].length;
  }
  return out;
}

/**
 * Read a little-endian unsigned 16-bit integer.
 * @param {Uint8Array} bytes @param {number} offset @returns {number}
 */
export function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/**
 * Read a little-endian unsigned 32-bit integer.
 * @param {Uint8Array} bytes @param {number} offset @returns {number}
 */
export function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) |
    (bytes[offset + 3] * 0x1000000)) >>> 0;
}

/**
 * Write a little-endian unsigned 16-bit integer.
 * @param {Uint8Array} out @param {number} offset @param {number} value
 */
export function writeU16LE(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

/**
 * Write a little-endian unsigned 32-bit integer.
 * @param {Uint8Array} out @param {number} offset @param {number} value
 */
export function writeU32LE(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

/**
 * Read a big-endian unsigned 32-bit integer.
 * @param {Uint8Array} bytes @param {number} offset @returns {number}
 */
export function readU32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * Write a big-endian unsigned 32-bit integer.
 * @param {Uint8Array} out @param {number} offset @param {number} value
 */
export function writeU32BE(out, offset, value) {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

/**
 * Decode a NUL-terminated ASCII run.
 * @param {Uint8Array} bytes @param {number} start @param {number} length
 * @returns {string}
 */
export function asciiText(bytes, start, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    const byte = bytes[start + i];
    if (byte === 0) break;
    out += String.fromCharCode(byte);
  }
  return out;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  const data = toBytes(bytes);
  let out = '';
  for (let i = 0; i < data.length; i++) {
    out += data[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
export function hexToBytes(text) {
  const source = String(text);
  if (source.length % 2 !== 0) throw new Error('hexToBytes: odd-length hex string');
  const out = new Uint8Array(source.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(source.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) throw new Error(`hexToBytes: invalid byte at ${i * 2}`);
    out[i] = byte;
  }
  return out;
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * UTF-8 encode a string. Surrogate pairs are combined manually so the helper
 * does not depend on `TextEncoder`.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function utf8Encode(text) {
  const source = String(text);
  let size = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code < 0x80) size += 1;
    else if (code < 0x800) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        i++;
      } else {
        size += 3;
      }
    } else {
      size += 3;
    }
  }

  const out = new Uint8Array(size);
  let at = 0;
  for (let i = 0; i < source.length; i++) {
    let code = source.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      out[at++] = code;
    } else if (code < 0x800) {
      out[at++] = 0xc0 | (code >> 6);
      out[at++] = 0x80 | (code & 0x3f);
    } else if (code < 0x10000) {
      out[at++] = 0xe0 | (code >> 12);
      out[at++] = 0x80 | ((code >> 6) & 0x3f);
      out[at++] = 0x80 | (code & 0x3f);
    } else {
      out[at++] = 0xf0 | (code >> 18);
      out[at++] = 0x80 | ((code >> 12) & 0x3f);
      out[at++] = 0x80 | ((code >> 6) & 0x3f);
      out[at++] = 0x80 | (code & 0x3f);
    }
  }
  return out;
}

/**
 * UTF-8 decode a byte array. Invalid sequences become U+FFFD.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @returns {string}
 */
export function utf8Decode(bytes) {
  const data = toBytes(bytes);
  let out = '';
  let i = 0;
  while (i < data.length) {
    const first = data[i++];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      continue;
    }
    let need = 0;
    let code = 0;
    if ((first & 0xe0) === 0xc0) {
      need = 1;
      code = first & 0x1f;
    } else if ((first & 0xf0) === 0xe0) {
      need = 2;
      code = first & 0x0f;
    } else if ((first & 0xf8) === 0xf0) {
      need = 3;
      code = first & 0x07;
    } else {
      out += '\ufffd';
      continue;
    }
    if (i + need > data.length) {
      out += '\ufffd';
      break;
    }
    let ok = true;
    for (let n = 0; n < need; n++) {
      const next = data[i++];
      if ((next & 0xc0) !== 0x80) {
        ok = false;
        break;
      }
      code = (code << 6) | (next & 0x3f);
    }
    if (!ok) {
      out += '\ufffd';
      continue;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      out += '\ufffd';
    } else if (code >= 0x10000) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 | (code >> 10), 0xdc00 | (code & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

/**
 * Standard base64 with `=` padding.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {string}
 */
export function base64Encode(input) {
  const data = toBytes(input);
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i];
    const b = i + 1 < data.length ? data[i + 1] : 0;
    const c = i + 2 < data.length ? data[i + 2] : 0;
    out += BASE64_ALPHABET[a >>> 2];
    out += BASE64_ALPHABET[((a & 0x03) << 4) | (b >>> 4)];
    out += i + 1 < data.length ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >>> 6)] : '=';
    out += i + 2 < data.length ? BASE64_ALPHABET[c & 0x3f] : '=';
  }
  return out;
}

/**
 * Decode standard base64, ignoring ASCII whitespace.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function base64Decode(text) {
  const source = String(text).replace(/[\t\n\r ]+/g, '');
  let end = source.length;
  while (end > 0 && source.charCodeAt(end - 1) === 61) end--;
  if (source.length - end > 2) throw new Error('base64Decode: too much padding');

  const out = new Uint8Array(((end * 3) / 4) | 0);
  let at = 0;
  for (let i = 0; i < end; i += 4) {
    const remaining = end - i;
    const c0 = BASE64_LOOKUP[source.charCodeAt(i)];
    const c1 = remaining > 1 ? BASE64_LOOKUP[source.charCodeAt(i + 1)] : -1;
    const c2 = remaining > 2 ? BASE64_LOOKUP[source.charCodeAt(i + 2)] : 0;
    const c3 = remaining > 3 ? BASE64_LOOKUP[source.charCodeAt(i + 3)] : 0;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error(`base64Decode: invalid character at ${i}`);
    }
    out[at++] = (c0 << 2) | (c1 >>> 4);
    if (remaining > 2) out[at++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    if (remaining > 3) out[at++] = ((c2 & 0x03) << 6) | c3;
  }
  return out.slice(0, at);
}

/**
 * base64url without `=` padding.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {string}
 */
export function base64UrlEncode(input) {
  return base64Encode(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode base64url with or without `=` padding.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function base64UrlDecode(text) {
  return base64Decode(String(text).replace(/-/g, '+').replace(/_/g, '/'));
}

export { EMPTY };
