/**
 * Pure-JS PDF reader and text extractor.
 *
 * This is deliberately not a renderer. It implements the parts of ISO 32000
 * needed to open real specification documents and recover their text:
 *
 *   - the object syntax, classic xref tables and xref streams,
 *   - object streams and the common stream filters,
 *   - the Standard security handler (RC4, AES-128 and AES-256, R2..R6),
 *   - page-tree traversal and inherited page attributes,
 *   - simple and composite font encodings, including ToUnicode CMaps,
 *   - the text-showing operators in page content streams.
 *
 * Everything is plain ECMAScript over `Uint8Array`, with no filesystem and no
 * platform dependency. Unsupported stream filters or malformed structural data
 * throw `PdfError` instead of silently producing an empty page.
 */

import { aesDecryptBlock, aesEncryptBlock } from './aes.js';
import { sha256, sha384, sha512 } from './hash.js';
import {
  concatBytes, hexToBytes, toBytes, utf8Decode, utf8Encode,
} from './bytes.js';
import { inflateRaw, zlibInflate } from './zlib.js';

const EMPTY = new Uint8Array(0);
const PASSWORD_PADDING = hexToBytes(
  '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
);

/** @param {number} value */
function abs(value) {
  return value < 0 ? -value : value;
}
/** @param {number} value */
function floor(value) {
  const result = value - (value % 1);
  return result > value ? result - 1 : result;
}
/** @param {number} value */
function ceil(value) {
  const result = value - (value % 1);
  return result < value ? result + 1 : result;
}
/** @param {number} a @param {number} b */
function min(a, b) {
  return a < b ? a : b;
}
/** @param {number} a @param {number} b */
function max(a, b) {
  return a > b ? a : b;
}

/** @param {Uint8Array} bytes @returns {string} */
function latin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** @param {string} text @returns {Uint8Array} */
function latin1Bytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** @param {Uint8Array} data @param {string} text @param {number} [offset] */
function startsWith(data, text, offset = 0) {
  if (data.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== (text.charCodeAt(i) & 0xff)) return false;
  }
  return true;
}

/** @param {any} value @returns {boolean} */
function isDict(value) {
  return value instanceof PdfDict;
}

/** @param {any} value @returns {boolean} */
function isRef(value) {
  return value instanceof PdfRef;
}

/** @param {any} value @returns {boolean} */
function isName(value) {
  return value instanceof PdfName;
}

/** @param {any} value @returns {boolean} */
function isStream(value) {
  return value instanceof PdfStream;
}

/** Error type for malformed or unsupported PDF data. */
export class PdfError extends Error {
  /** @param {string} message @param {number} [offset] */
  constructor(message, offset = -1) {
    super(message);
    this.name = 'PdfError';
    if (offset >= 0) this.offset = offset;
  }
}

/** A PDF name object (`/Type`). */
export class PdfName {
  /** @param {string} name */
  constructor(name) {
    this.name = String(name);
  }
}

/** An indirect reference (`12 0 R`). */
export class PdfRef {
  /** @param {number} objectNumber @param {number} [generation] */
  constructor(objectNumber, generation = 0) {
    this.objectNumber = objectNumber | 0;
    this.generation = generation | 0;
  }
}

/** A PDF dictionary. Keys are names without the leading slash. */
export class PdfDict extends Map {}

/** A PDF stream: dictionary plus raw (already decrypted) bytes. */
export class PdfStream {
  /**
   * @param {PdfDict} dict
   * @param {Uint8Array} rawData
   * @param {PdfDocument|null} [doc]
   * @param {PdfRef|null} [ref]
   */
  constructor(dict, rawData, doc = null, ref = null) {
    this.dict = dict;
    this.rawData = rawData;
    this.doc = doc;
    this.ref = ref;
    this._decoded = null;
  }
}

/** @param {PdfDict} dict @param {string} key */
function get(dict, key) {
  return dict instanceof Map ? dict.get(key) : undefined;
}

/** @param {PdfDict} dict @param {string} key */
function nameOf(dict, key) {
  const value = get(dict, key);
  return isName(value) ? value.name : null;
}

/** @param {Uint8Array} bytes @returns {number} */
function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

/** @param {Uint8Array} bytes @param {number} offset */
function readU32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset */
function readI32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) | 0;
}

/** @param {Uint8Array} bytes @returns {string} */
function utf16beDecode(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  if (bytes.length & 1) out += String.fromCharCode(bytes[bytes.length - 1]);
  return out;
}

/** @param {string} text @returns {Uint8Array} */
function utf16beEncode(text) {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i * 2] = code >>> 8;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

// --------------------------------------------------------------- tokenizer

const WHITESPACE = new Uint8Array(256);
for (const byte of [0, 9, 10, 12, 13, 32]) WHITESPACE[byte] = 1;
const DELIMITER = new Uint8Array(256);
for (const byte of [0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) {
  DELIMITER[byte] = 1;
}

class Lexer {
  /** @param {Uint8Array} data @param {number} [pos] */
  constructor(data, pos = 0) {
    this.data = data;
    this.pos = pos;
    this.length = data.length;
  }

  atEnd() {
    return this.pos >= this.length;
  }

  peek() {
    return this.pos < this.length ? this.data[this.pos] : -1;
  }

  skipSpace() {
    while (this.pos < this.length) {
      const byte = this.data[this.pos];
      if (WHITESPACE[byte]) {
        this.pos++;
        continue;
      }
      if (byte === 0x25) {
        while (this.pos < this.length && this.data[this.pos] !== 10 &&
          this.data[this.pos] !== 13) this.pos++;
        continue;
      }
      break;
    }
  }

  keywordAt(word) {
    if (!startsWith(this.data, word, this.pos)) return false;
    const end = this.pos + word.length;
    return end >= this.length || WHITESPACE[this.data[end]] || DELIMITER[this.data[end]];
  }

  readKeyword() {
    this.skipSpace();
    const start = this.pos;
    while (this.pos < this.length) {
      const byte = this.data[this.pos];
      if (WHITESPACE[byte] || DELIMITER[byte]) break;
      this.pos++;
    }
    return latin1(this.data.subarray(start, this.pos));
  }

  readInteger() {
    this.skipSpace();
    const start = this.pos;
    if (this.peek() === 0x2b || this.peek() === 0x2d) this.pos++;
    while (this.pos < this.length && this.data[this.pos] >= 0x30 &&
      this.data[this.pos] <= 0x39) this.pos++;
    const text = latin1(this.data.subarray(start, this.pos));
    if (!/^[+-]?\d+$/.test(text)) {
      throw new PdfError(`expected integer at ${start}`, start);
    }
    return Number.parseInt(text, 10);
  }

  readNumber() {
    this.skipSpace();
    const start = this.pos;
    if (this.peek() === 0x2b || this.peek() === 0x2d) this.pos++;
    let digits = 0;
    while (this.pos < this.length && this.data[this.pos] >= 0x30 &&
      this.data[this.pos] <= 0x39) {
      this.pos++;
      digits++;
    }
    if (this.peek() === 0x2e) {
      this.pos++;
      while (this.pos < this.length && this.data[this.pos] >= 0x30 &&
        this.data[this.pos] <= 0x39) {
        this.pos++;
        digits++;
      }
    }
    if (this.peek() === 0x45 || this.peek() === 0x65) {
      const save = this.pos++;
      if (this.peek() === 0x2b || this.peek() === 0x2d) this.pos++;
      let exponentDigits = 0;
      while (this.pos < this.length && this.data[this.pos] >= 0x30 &&
        this.data[this.pos] <= 0x39) {
        this.pos++;
        exponentDigits++;
      }
      if (exponentDigits === 0) this.pos = save;
    }
    if (digits === 0) {
      throw new PdfError(`expected number at ${start}`, start);
    }
    const text = latin1(this.data.subarray(start, this.pos));
    return Number(text);
  }

  readName() {
    this.skipSpace();
    if (this.peek() !== 0x2f) throw new PdfError(`expected name at ${this.pos}`, this.pos);
    this.pos++;
    let out = '';
    while (this.pos < this.length) {
      const byte = this.data[this.pos];
      if (WHITESPACE[byte] || DELIMITER[byte]) break;
      if (byte === 0x23 && this.pos + 2 < this.length) {
        const hi = hexNibble(this.data[this.pos + 1]);
        const lo = hexNibble(this.data[this.pos + 2]);
        if (hi >= 0 && lo >= 0) {
          out += String.fromCharCode((hi << 4) | lo);
          this.pos += 3;
          continue;
        }
      }
      out += String.fromCharCode(byte);
      this.pos++;
    }
    return new PdfName(out);
  }

  readLiteralString() {
    if (this.peek() !== 0x28) throw new PdfError(`expected string at ${this.pos}`, this.pos);
    const start = this.pos;
    this.pos++;
    const out = [];
    let depth = 0;
    while (this.pos < this.length) {
      const byte = this.data[this.pos++];
      if (byte === 0x5c) {
        if (this.pos >= this.length) break;
        const next = this.data[this.pos++];
        if (next === 0x6e) out.push(10);
        else if (next === 0x72) out.push(13);
        else if (next === 0x74) out.push(9);
        else if (next === 0x62) out.push(8);
        else if (next === 0x66) out.push(12);
        else if (next === 0x28 || next === 0x29 || next === 0x5c) out.push(next);
        else if (next === 13) {
          if (this.peek() === 10) this.pos++;
        } else if (next === 10) {
          // line continuation
        } else if (next >= 0x30 && next <= 0x37) {
          let value = next - 0x30;
          for (let i = 0; i < 2; i++) {
            const digit = this.peek();
            if (digit < 0x30 || digit > 0x37) break;
            value = value * 8 + (digit - 0x30);
            this.pos++;
          }
          out.push(value & 0xff);
        } else {
          out.push(next);
        }
        continue;
      }
      if (byte === 0x28) {
        depth++;
        out.push(byte);
        continue;
      }
      if (byte === 0x29) {
        if (depth === 0) return Uint8Array.from(out);
        depth--;
        out.push(byte);
        continue;
      }
      out.push(byte);
    }
    throw new PdfError(`unterminated string at ${start}`, start);
  }

  readHexString() {
    if (this.peek() !== 0x3c) throw new PdfError(`expected hex string at ${this.pos}`, this.pos);
    const start = this.pos;
    this.pos++;
    const out = [];
    let high = -1;
    while (this.pos < this.length) {
      const byte = this.data[this.pos++];
      if (byte === 0x3e) {
        if (high >= 0) out.push(high << 4);
        return Uint8Array.from(out);
      }
      if (WHITESPACE[byte]) continue;
      const nibble = hexNibble(byte);
      if (nibble < 0) throw new PdfError(`invalid hex digit at ${this.pos - 1}`, this.pos - 1);
      if (high < 0) high = nibble;
      else {
        out.push((high << 4) | nibble);
        high = -1;
      }
    }
    throw new PdfError(`unterminated hex string at ${start}`, start);
  }

  readValue(options = {}) {
    this.skipSpace();
    const start = this.pos;
    const byte = this.peek();
    if (byte < 0) return { type: 'eof', value: null };
    if (byte === 0x2f) return { type: 'value', value: this.readName() };
    if (byte === 0x28) return { type: 'value', value: this.readLiteralString() };
    if (byte === 0x3c) {
      if (this.data[this.pos + 1] === 0x3c) {
        this.pos += 2;
        const dict = new PdfDict();
        for (;;) {
          this.skipSpace();
          if (this.peek() === 0x3e && this.data[this.pos + 1] === 0x3e) {
            this.pos += 2;
            break;
          }
          if (this.peek() !== 0x2f) {
            throw new PdfError(`dictionary key is not a name at ${this.pos}`, this.pos);
          }
          const key = this.readName().name;
          const entry = this.readValue(options);
          if (entry.type !== 'value') {
            throw new PdfError(`dictionary value missing for /${key}`, this.pos);
          }
          dict.set(key, entry.value);
        }
        return { type: 'value', value: dict };
      }
      return { type: 'value', value: this.readHexString() };
    }
    if (byte === 0x5b) {
      this.pos++;
      const array = [];
      for (;;) {
        this.skipSpace();
        if (this.peek() === 0x5d) {
          this.pos++;
          break;
        }
        if (this.peek() < 0) throw new PdfError(`unterminated array at ${start}`, start);
        const entry = this.readValue(options);
        if (entry.type !== 'value') throw new PdfError(`unexpected array terminator`, this.pos);
        array.push(entry.value);
      }
      return { type: 'value', value: array };
    }
    if (byte === 0x5d || byte === 0x3e) {
      return { type: 'terminator', value: latin1(this.data.subarray(this.pos, this.pos + 1)) };
    }
    if ((byte >= 0x30 && byte <= 0x39) || byte === 0x2b || byte === 0x2d || byte === 0x2e) {
      const first = this.readNumber();
      if (!options.content) {
        const save = this.pos;
        this.skipSpace();
        const secondStart = this.pos;
        const next = this.peek();
        if ((next >= 0x30 && next <= 0x39) || next === 0x2b || next === 0x2d) {
          try {
            const second = this.readNumber();
            this.skipSpace();
            if (this.keywordAt('R')) {
              this.pos++;
              return { type: 'value', value: new PdfRef(first, second) };
            }
          } catch {
            // Not a reference; restore and treat the first number as a value.
          }
        }
        this.pos = save;
        if (secondStart === save) this.pos = save;
      }
      return { type: 'value', value: first };
    }
    const word = this.readKeyword();
    if (word === 'true') return { type: 'value', value: true };
    if (word === 'false') return { type: 'value', value: false };
    if (word === 'null') return { type: 'value', value: null };
    if (options.content) return { type: 'operator', value: word };
    return { type: 'keyword', value: word };
  }
}

/** @param {number} byte @returns {number} */
function hexNibble(byte) {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
}

// ---------------------------------------------------------- legacy crypto

const MD5_SHIFTS = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

// floor(2^32 * abs(sin(i + 1))), the MD5 T table.
const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
  0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
  0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
  0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
  0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
  0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** @param {number} x @param {number} n */
function rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/** MD5, used only by the legacy Standard security handler (R2..R4). */
function md5(input) {
  const data = toBytes(input);
  const bitLength = data.length * 8;
  const paddedLength = (((data.length + 8) >>> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const high = floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  padded[paddedLength - 8] = low & 0xff;
  padded[paddedLength - 7] = (low >>> 8) & 0xff;
  padded[paddedLength - 6] = (low >>> 16) & 0xff;
  padded[paddedLength - 5] = (low >>> 24) & 0xff;
  padded[paddedLength - 4] = high & 0xff;
  padded[paddedLength - 3] = (high >>> 8) & 0xff;
  padded[paddedLength - 2] = (high >>> 16) & 0xff;
  padded[paddedLength - 1] = (high >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = readI32LE(padded, offset + i * 4) >>> 0;
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const temp = d;
      d = c;
      c = b;
      const sum = (a + (f >>> 0) + MD5_K[i] + words[g]) >>> 0;
      b = (b + rotl32(sum, MD5_SHIFTS[i])) >>> 0;
      a = temp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const state = [a0, b0, c0, d0];
  for (let i = 0; i < 4; i++) {
    out[i * 4] = state[i] & 0xff;
    out[i * 4 + 1] = (state[i] >>> 8) & 0xff;
    out[i * 4 + 2] = (state[i] >>> 16) & 0xff;
    out[i * 4 + 3] = (state[i] >>> 24) & 0xff;
  }
  return out;
}

function rc4(key, input) {
  const data = toBytes(input);
  const secret = toBytes(key);
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    const tmp = s[i];
    j = (j + tmp + secret[i % secret.length]) & 0xff;
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = new Uint8Array(data.length);
  for (let i = 0, a = 0, b = 0; i < data.length; i++) {
    a = (a + 1) & 0xff;
    const tmp = s[a];
    b = (b + tmp) & 0xff;
    const tmp2 = s[b];
    s[a] = tmp2;
    s[b] = tmp;
    out[i] = data[i] ^ s[(tmp + tmp2) & 0xff];
  }
  return out;
}

/** AES-CBC decryption of `IV || ciphertext` with PKCS#7 padding. */
function aesCbcDecryptPadded(key, input) {
  const data = toBytes(input);
  if (data.length < 32 || (data.length - 16) % 16 !== 0) {
    throw new PdfError('encrypted PDF string is not a whole number of AES blocks');
  }
  const iv = data.subarray(0, 16);
  const ciphertext = data.subarray(16);
  const out = new Uint8Array(ciphertext.length);
  let previous = iv;
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    const block = ciphertext.subarray(offset, offset + 16);
    const plain = aesDecryptBlock(key, block);
    for (let i = 0; i < 16; i++) out[offset + i] = plain[i] ^ previous[i];
    previous = block;
  }
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 16) throw new PdfError('invalid AES padding in PDF object');
  for (let i = out.length - pad; i < out.length; i++) {
    if (out[i] !== pad) throw new PdfError('invalid AES padding in PDF object');
  }
  return out.subarray(0, out.length - pad);
}

/** AES-CBC decryption without padding (used for the UE/OE key blobs). */
function aesCbcDecryptRaw(key, iv, input) {
  const data = toBytes(input);
  const vector = toBytes(iv);
  if (data.length % 16 !== 0) throw new PdfError('AES input is not a whole number of blocks');
  const out = new Uint8Array(data.length);
  let previous = vector;
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16);
    const plain = aesDecryptBlock(key, block);
    for (let i = 0; i < 16; i++) out[offset + i] = plain[i] ^ previous[i];
    previous = block;
  }
  return out;
}

/** AES-CBC encryption without padding (Algorithm 2.B only). */
function aesCbcEncryptRaw(key, iv, input) {
  const data = toBytes(input);
  const vector = toBytes(iv);
  if (data.length % 16 !== 0) throw new PdfError('AES input is not a whole number of blocks');
  const out = new Uint8Array(data.length);
  let previous = vector;
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = new Uint8Array(16);
    for (let i = 0; i < 16; i++) block[i] = data[offset + i] ^ previous[i];
    previous = aesEncryptBlock(key, block);
    out.set(previous, offset);
  }
  return out;
}

/** AES-ECB decryption without padding (used for /Perms). */
function aesEcbDecrypt(key, input) {
  const data = toBytes(input);
  const out = new Uint8Array(data.length);
  for (let offset = 0; offset < data.length; offset += 16) {
    out.set(aesDecryptBlock(key, data.subarray(offset, offset + 16)), offset);
  }
  return out;
}

/** @param {Uint8Array} input @param {number} length */
function repeatTo(input, count) {
  const out = new Uint8Array(input.length * count);
  for (let i = 0; i < count; i++) out.set(input, i * input.length);
  return out;
}

function passwordBytes(password) {
  if (password == null) return EMPTY;
  let bytes = typeof password === 'string' ? utf8Encode(password) : toBytes(password);
  if (bytes.length > 127) bytes = bytes.subarray(0, 127);
  return bytes;
}

/** ISO 32000 Algorithm 2.B, as used by revision 6 (AES-256). */
function revision6Hash(password, salt, userBytes = EMPTY) {
  const input = concatBytes(password, salt, userBytes);
  let k = sha256(input);
  let e = Uint8Array.of(0);
  let i = 0;
  while (i < 64 || e[e.length - 1] > i - 32) {
    const combined = concatBytes(password, k, userBytes);
    const k1 = repeatTo(combined, 64);
    e = aesCbcEncryptRaw(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let j = 0; j < 16; j++) sum += e[j];
    const remainder = sum % 3;
    k = remainder === 0 ? sha256(e) : remainder === 1 ? sha384(e) : sha512(e);
    i++;
  }
  return k.subarray(0, 32);
}

class StandardSecurityHandler {
  /**
   * @param {PdfDict} dict
   * @param {Uint8Array} fileId
   * @param {string|Uint8Array} [password]
   */
  constructor(dict, fileId, password = '') {
    if (nameOf(dict, 'Filter') !== 'Standard') {
      throw new PdfError('unsupported PDF security handler');
    }
    this.dict = dict;
    this.version = numberValue(get(dict, 'V'), 1);
    this.revision = numberValue(get(dict, 'R'), 2);
    this.keyLength = numberValue(get(dict, 'Length'), 40) >> 3;
    this.encryptMetadata = get(dict, 'EncryptMetadata') !== false;
    this.password = passwordBytes(password);
    this.fileId = fileId || EMPTY;
    this.identity = false;
    this.fileKey = null;
    this.streamMethod = 'V2';
    this.stringMethod = 'V2';

    if (this.version >= 4) {
      const stmF = nameOf(dict, 'StmF') || 'Identity';
      const strF = nameOf(dict, 'StrF') || 'Identity';
      this.streamMethod = this.cryptFilterMethod(stmF);
      this.stringMethod = this.cryptFilterMethod(strF);
      if (this.streamMethod === 'None' && this.stringMethod === 'None') {
        this.identity = true;
        return;
      }
    }

    if (this.version === 5) this.initAes256();
    else this.initLegacy();
  }

  /** @param {string} filterName */
  cryptFilterMethod(filterName) {
    if (filterName === 'Identity') return 'None';
    if (this.version === 5) return 'AESV3';
    const cf = get(this.dict, 'CF');
    if (!isDict(cf)) return 'V2';
    const filter = get(cf, filterName);
    if (!isDict(filter)) return 'None';
    return nameOf(filter, 'CFM') || 'None';
  }

  initAes256() {
    const user = stringValue(get(this.dict, 'U'));
    const owner = stringValue(get(this.dict, 'O'));
    const userEncryption = stringValue(get(this.dict, 'UE'));
    const ownerEncryption = stringValue(get(this.dict, 'OE'));
    if (user.length < 48 || owner.length < 48) {
      throw new PdfError('truncated AES-256 security dictionary');
    }
    const userValidationSalt = user.subarray(32, 40);
    const userKeySalt = user.subarray(40, 48);
    const ownerValidationSalt = owner.subarray(32, 40);
    const ownerKeySalt = owner.subarray(40, 48);
    const userBytes = user.subarray(0, 48);
    const hash = this.revision === 6
      ? revision6Hash
      : (password, salt, extra = EMPTY) => sha256(concatBytes(password, salt, extra));
    const userValid = equalPrefix(hash(this.password, userValidationSalt), user, 32);
    const ownerValid = equalPrefix(
      hash(this.password, ownerValidationSalt, userBytes), owner, 32,
    );
    let intermediate;
    let encryptedKey;
    if (userValid) {
      intermediate = hash(this.password, userKeySalt);
      encryptedKey = userEncryption;
    } else if (ownerValid) {
      intermediate = hash(this.password, ownerKeySalt, userBytes);
      encryptedKey = ownerEncryption;
    } else {
      throw new PdfError('PDF is encrypted; a correct password is required');
    }
    if (encryptedKey.length < 32) throw new PdfError('truncated AES-256 key blob');
    this.fileKey = aesCbcDecryptRaw(intermediate, new Uint8Array(16), encryptedKey);
    const perms = get(this.dict, 'Perms');
    if (perms instanceof Uint8Array && perms.length === 16) {
      const decoded = aesEcbDecrypt(this.fileKey, perms);
      if (decoded[9] !== 0x61 || decoded[10] !== 0x64 || decoded[11] !== 0x62) {
        throw new PdfError('AES-256 PDF permission block does not verify');
      }
    }
  }

  initLegacy() {
    const owner = stringValue(get(this.dict, 'O'));
    const user = stringValue(get(this.dict, 'U'));
    if (owner.length < 32 || user.length < 32) {
      throw new PdfError('truncated Standard security dictionary');
    }
    this.owner = owner;
    this.user = user;
    const key = this.computeLegacyKey(this.password);
    if (this.checkLegacyUser(key, user)) {
      this.fileKey = key;
      return;
    }
    const derived = this.deriveUserPassword(owner);
    const ownerKey = this.computeLegacyKey(derived);
    if (this.checkLegacyUser(ownerKey, user)) {
      this.fileKey = ownerKey;
      return;
    }
    throw new PdfError('PDF is encrypted; a correct password is required');
  }

  /** @param {Uint8Array} password */
  computeLegacyKey(password) {
    const n = this.revision === 2 ? 5 : max(5, min(16, this.keyLength || 16));
    const padded = padPassword(password);
    const p = numberValue(get(this.dict, 'P'), 0) | 0;
    const parts = [padded, this.owner.subarray(0, 32), Uint8Array.of(
      p & 0xff, (p >>> 8) & 0xff, (p >>> 16) & 0xff, (p >>> 24) & 0xff,
    ), this.fileId];
    if (this.revision >= 4 && !this.encryptMetadata) {
      parts.push(Uint8Array.of(0xff, 0xff, 0xff, 0xff));
    }
    let hash = md5(concatBytes(...parts));
    if (this.revision >= 3) {
      for (let i = 0; i < 50; i++) hash = md5(hash.subarray(0, n));
    }
    return hash.subarray(0, n);
  }

  /** @param {Uint8Array} key @param {Uint8Array} user */
  checkLegacyUser(key, user) {
    if (this.revision === 2) {
      return equalPrefix(rc4(key, PASSWORD_PADDING), user, 32);
    }
    let check = md5(concatBytes(PASSWORD_PADDING, this.fileId));
    check = rc4(key, check);
    for (let i = 1; i <= 19; i++) {
      const derived = new Uint8Array(key.length);
      for (let j = 0; j < key.length; j++) derived[j] = key[j] ^ i;
      check = rc4(derived, check);
    }
    return equalPrefix(check, user, 16);
  }

  /** @param {Uint8Array} owner */
  deriveUserPassword(owner) {
    const n = this.revision === 2 ? 5 : max(5, min(16, this.keyLength || 16));
    let hash = md5(padPassword(this.password));
    if (this.revision >= 3) {
      for (let i = 0; i < 50; i++) hash = md5(hash);
    }
    if (this.revision === 2) return rc4(hash.subarray(0, n), owner);
    let result = owner;
    for (let i = 19; i >= 0; i--) {
      const derived = new Uint8Array(n);
      for (let j = 0; j < n; j++) derived[j] = hash[j] ^ i;
      result = rc4(derived, result);
    }
    return result;
  }

  /** @param {number} num @param {number} gen @param {string} [method] */
  objectKey(num, gen, method = this.stringMethod) {
    if (this.version === 5) return this.fileKey;
    const n = this.fileKey.length;
    const parts = [this.fileKey, Uint8Array.of(
      num & 0xff, (num >>> 8) & 0xff, (num >>> 16) & 0xff,
      gen & 0xff, (gen >>> 8) & 0xff,
    )];
    if (method === 'AESV2') parts.push(latin1Bytes('sAlT'));
    const digest = md5(concatBytes(...parts));
    return digest.subarray(0, min(n + 5, 16));
  }

  /**
   * @param {Uint8Array} input
   * @param {number} num
   * @param {number} gen
   * @param {'V2'|'AESV2'|'AESV3'|'None'} [method]
   */
  decrypt(input, num, gen, method = this.stringMethod) {
    if (this.identity || !this.fileKey) return input;
    if (method === 'AESV3') return aesCbcDecryptPadded(this.fileKey, input);
    if (method === 'None') return input;
    const key = this.objectKey(num, gen, method);
    if (method === 'AESV2') return aesCbcDecryptPadded(key, input);
    if (method === 'V2') return rc4(key, input);
    throw new PdfError(`unsupported PDF crypt filter ${method}`);
  }
}

/** @param {number} value @param {number} fallback */
function numberValue(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** @param {any} value */
function stringValue(value) {
  return value instanceof Uint8Array ? value : EMPTY;
}

/** @param {Uint8Array} a @param {Uint8Array} b @param {number} length */
function equalPrefix(a, b, length) {
  if (a.length < length || b.length < length) return false;
  let diff = 0;
  for (let i = 0; i < length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** @param {Uint8Array} password */
function padPassword(password) {
  const out = new Uint8Array(32);
  const length = min(32, password.length);
  out.set(password.subarray(0, length));
  out.set(PASSWORD_PADDING.subarray(0, 32 - length), length);
  return out;
}

// -------------------------------------------------------------- filters

/** @param {Uint8Array} data @param {any} parms */
function applyPredictor(data, parms) {
  if (!isDict(parms)) return data;
  const predictor = numberValue(get(parms, 'Predictor'), 1);
  if (predictor <= 1) return data;
  const colors = numberValue(get(parms, 'Colors'), 1);
  const bits = numberValue(get(parms, 'BitsPerComponent'), 8);
  const columns = numberValue(get(parms, 'Columns'), 1);
  const rowBytes = ceil((colors * bits * columns) / 8);
  const bytesPerPixel = max(1, ceil((colors * bits) / 8));
  if (predictor === 2) {
    const rows = floor(data.length / rowBytes);
    const out = new Uint8Array(rows * rowBytes);
    for (let row = 0; row < rows; row++) {
      const at = row * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bytesPerPixel ? out[at + i - bytesPerPixel] : 0;
        out[at + i] = (data[at + i] + left) & 0xff;
      }
    }
    return out;
  }
  if (predictor < 10 || predictor > 15) {
    throw new PdfError(`unsupported predictor ${predictor}`);
  }
  const stride = rowBytes + 1;
  const rows = floor(data.length / stride);
  const out = new Uint8Array(rows * rowBytes);
  let previous = new Uint8Array(rowBytes);
  for (let row = 0; row < rows; row++) {
    const filter = data[row * stride];
    const source = data.subarray(row * stride + 1, row * stride + 1 + rowBytes);
    const target = out.subarray(row * rowBytes, row * rowBytes + rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bytesPerPixel ? target[i - bytesPerPixel] : 0;
      const up = previous[i];
      const upLeft = i >= bytesPerPixel ? previous[i - bytesPerPixel] : 0;
      let value = source[i];
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + floor((left + up) / 2)) & 0xff;
      else if (filter === 4) value = (value + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new PdfError(`invalid PNG predictor ${filter}`);
      target[i] = value;
    }
    previous = target;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = abs(p - a);
  const pb = abs(p - b);
  const pc = abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function asciiHexDecode(data) {
  const out = [];
  let high = -1;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte === 0x3e) break;
    if (WHITESPACE[byte]) continue;
    const nibble = hexNibble(byte);
    if (nibble < 0) throw new PdfError('invalid ASCIIHex stream');
    if (high < 0) high = nibble;
    else {
      out.push((high << 4) | nibble);
      high = -1;
    }
  }
  if (high >= 0) out.push(high << 4);
  return Uint8Array.from(out);
}

function ascii85Decode(data) {
  const out = [];
  let group = [];
  for (let i = 0; i < data.length; i++) {
    let byte = data[i];
    if (WHITESPACE[byte]) continue;
    if (byte === 0x7e) break;
    if (byte === 0x7a && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (byte < 0x21 || byte > 0x75) throw new PdfError('invalid ASCII85 stream');
    group.push(byte - 0x21);
    if (group.length === 5) {
      let value = 0;
      for (const digit of group) value = value * 85 + digit;
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff,
        (value >>> 8) & 0xff, value & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const count = group.length;
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff,
      (value >>> 8) & 0xff, value & 0xff];
    for (let i = 0; i < count - 1; i++) out.push(bytes[i]);
  }
  return Uint8Array.from(out);
}

function runLengthDecode(data) {
  const out = [];
  for (let i = 0; i < data.length;) {
    const length = data[i++];
    if (length === 128) break;
    if (length < 128) {
      for (let j = 0; j <= length; j++) out.push(data[i++]);
    } else {
      const value = data[i++];
      for (let j = 0; j < 257 - length; j++) out.push(value);
    }
  }
  return Uint8Array.from(out);
}

function lzwDecode(data, earlyChange = 1) {
  const out = [];
  let dictionary = [];
  const reset = () => {
    dictionary = [];
    for (let i = 0; i < 256; i++) dictionary.push(Uint8Array.of(i));
    dictionary.push(null, null);
  };
  reset();
  let bits = 9;
  let buffer = 0;
  let buffered = 0;
  let previous = null;
  const emit = (entry) => {
    for (let i = 0; i < entry.length; i++) out.push(entry[i]);
  };
  for (let i = 0; i < data.length;) {
    while (buffered < bits && i < data.length) {
      buffer = (buffer << 8) | data[i++];
      buffered += 8;
    }
    if (buffered < bits) break;
    const code = (buffer >>> (buffered - bits)) & ((1 << bits) - 1);
    buffered -= bits;
    if (code === 256) {
      reset();
      bits = 9;
      previous = null;
      continue;
    }
    if (code === 257) break;
    let entry;
    if (code < dictionary.length && dictionary[code]) entry = dictionary[code];
    else if (code === dictionary.length && previous) {
      entry = concatBytes(previous, previous.subarray(0, 1));
    } else throw new PdfError('invalid LZW stream');
    emit(entry);
    if (previous) {
      dictionary.push(concatBytes(previous, entry.subarray(0, 1)));
      if (dictionary.length + earlyChange >= (1 << bits) && bits < 12) bits++;
    }
    previous = entry;
  }
  return Uint8Array.from(out);
}

// -------------------------------------------------------------- document

function parseIndirectObject(data, offset, doc, options = {}) {
  const lexer = new Lexer(data, offset);
  lexer.skipSpace();
  const objectNumber = lexer.readInteger();
  const generation = lexer.readInteger();
  const keyword = lexer.readKeyword();
  if (keyword !== 'obj') {
    throw new PdfError(`expected "obj" at ${offset}`, offset);
  }
  const entry = lexer.readValue();
  if (entry.type !== 'value') throw new PdfError(`missing object value at ${offset}`, offset);
  let value = entry.value;
  lexer.skipSpace();
  if (isDict(value) && lexer.keywordAt('stream')) {
    lexer.pos += 6;
    if (data[lexer.pos] === 13) lexer.pos++;
    if (data[lexer.pos] === 10) lexer.pos++;
    const start = lexer.pos;
    let length = get(value, 'Length');
    if (isRef(length) && doc) {
      try {
        length = doc.resolve(length);
      } catch {
        length = null;
      }
    }
    let end = -1;
    if (typeof length === 'number' && length >= 0 && start + length <= data.length) {
      end = start + length;
    } else {
      const needle = latin1Bytes('endstream');
      for (let i = start; i + needle.length <= data.length; i++) {
        if (data[i] === 0x65 && startsWith(data, 'endstream', i)) {
          end = i;
          while (end > start && (data[end - 1] === 10 || data[end - 1] === 13)) end--;
          break;
        }
      }
    }
    if (end < start) throw new PdfError(`unterminated stream in object ${objectNumber}`, offset);
    const raw = data.slice(start, end);
    value = new PdfStream(value, raw, doc, new PdfRef(objectNumber, generation));
  }
  return { objectNumber, generation, value };
}

export class PdfDocument {
  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
   * @param {{password?: string|Uint8Array}} [options]
   */
  constructor(input, options = {}) {
    this.data = toBytes(input);
    if (!startsWith(this.data, '%PDF-')) throw new PdfError('missing %PDF header');
    this.version = latin1(this.data.subarray(5, 8));
    this.options = options;
    /** @type {Map<string, any>} */
    this.cache = new Map();
    /** @type {Map<number, any>} */
    this.xref = new Map();
    this.trailer = new PdfDict();
    this.encryption = null;
    this.encryptRef = null;
    this.objectStreams = new Set();
    this.warnings = [];
    this._noDecrypt = false;
    this.loadXref();
    const encrypt = this.trailer.get('Encrypt');
    if (encrypt instanceof PdfRef) {
      this.encryptRef = encrypt;
      const dict = this.getObject(encrypt);
      if (!isDict(dict)) throw new PdfError('invalid /Encrypt dictionary');
      this.encryption = new StandardSecurityHandler(dict, this.fileId(), options.password || '');
    }
    const root = this.trailer.get('Root');
    this.catalog = this.resolve(root);
    if (!isDict(this.catalog)) {
      this.catalog = this.findCatalog();
      if (!isDict(this.catalog)) throw new PdfError('PDF has no document catalog');
    }
  }

  fileId() {
    const id = this.trailer.get('ID');
    if (Array.isArray(id) && id.length > 0 && id[0] instanceof Uint8Array) return id[0];
    return EMPTY;
  }

  findStartXref() {
    const needle = 'startxref';
    for (let i = this.data.length - needle.length; i >= 0; i--) {
      if (this.data[i] !== 0x73) continue;
      if (!startsWith(this.data, needle, i)) continue;
      try {
        const lexer = new Lexer(this.data, i + needle.length);
        return lexer.readInteger();
      } catch {
        // Keep looking: a token inside a stream may spell "startxref".
      }
    }
    return -1;
  }

  loadXref() {
    const start = this.findStartXref();
    if (start >= 0 && start < this.data.length) {
      try {
        this.parseXrefChain(start);
      } catch (error) {
        this.warnings.push(`xref parse failed: ${error.message}`);
        this.xref.clear();
        this.trailer = new PdfDict();
      }
    }
    if (this.xref.size === 0 || !this.trailer.get('Root')) {
      this.rebuildXref();
    }
  }

  parseXrefChain(start) {
    let offset = start;
    const visited = new Set();
    while (Number.isInteger(offset) && offset >= 0 && offset < this.data.length && !visited.has(offset)) {
      visited.add(offset);
      const lexer = new Lexer(this.data, offset);
      lexer.skipSpace();
      let trailer;
      if (lexer.keywordAt('xref')) {
        trailer = this.parseClassicXref(lexer);
      } else {
        const parsed = parseIndirectObject(this.data, offset, this, { decrypt: false });
        if (!isStream(parsed.value) || nameOf(parsed.value.dict, 'Type') !== 'XRef') {
          throw new PdfError(`startxref does not point at an xref section (${offset})`, offset);
        }
        trailer = parsed.value.dict;
        this.readXrefStream(parsed.value);
      }
      for (const [key, value] of trailer) {
        if (key !== 'Prev' && !this.trailer.has(key)) this.trailer.set(key, value);
      }
      const prev = trailer.get('Prev');
      offset = typeof prev === 'number' ? prev : -1;
    }
  }

  parseClassicXref(lexer) {
    lexer.readKeyword();
    for (;;) {
      lexer.skipSpace();
      if (lexer.keywordAt('trailer')) {
        lexer.pos += 7;
        break;
      }
      if (lexer.atEnd()) throw new PdfError('unterminated classic xref table');
      const start = lexer.readInteger();
      const count = lexer.readInteger();
      for (let i = 0; i < count; i++) {
        const entryOffset = lexer.readInteger();
        const generation = lexer.readInteger();
        const state = lexer.readKeyword();
        const objectNumber = start + i;
        if (!this.xref.has(objectNumber)) {
          if (state === 'n') {
            this.xref.set(objectNumber, { type: 1, offset: entryOffset, generation });
          } else {
            this.xref.set(objectNumber, { type: 0 });
          }
        }
      }
    }
    const trailer = lexer.readValue();
    if (trailer.type !== 'value' || !isDict(trailer.value)) {
      throw new PdfError('missing classic trailer dictionary');
    }
    return trailer.value;
  }

  readXrefStream(stream) {
    const widths = this.resolve(stream.dict.get('W'));
    if (!Array.isArray(widths) || widths.length < 3) {
      throw new PdfError('invalid /W in xref stream');
    }
    const index = this.resolve(stream.dict.get('Index'));
    const size = this.resolve(stream.dict.get('Size'));
    const pairs = Array.isArray(index) ? index : [0, numberValue(size, 0)];
    const data = this.decodeStream(stream);
    const rowLength = widths[0] + widths[1] + widths[2];
    let offset = 0;
    const readField = (width) => {
      let value = 0;
      for (let i = 0; i < width; i++) value = (value * 256) + data[offset + i];
      offset += width;
      return value;
    };
    for (let section = 0; section + 1 < pairs.length; section += 2) {
      const first = numberValue(pairs[section], 0);
      const count = numberValue(pairs[section + 1], 0);
      for (let i = 0; i < count; i++) {
        if (offset + rowLength > data.length) {
          throw new PdfError('truncated xref stream');
        }
        const type = widths[0] === 0 ? 1 : readField(widths[0]);
        const field1 = readField(widths[1]);
        const field2 = readField(widths[2]);
        const objectNumber = first + i;
        if (this.xref.has(objectNumber)) continue;
        if (type === 0) this.xref.set(objectNumber, { type: 0 });
        else if (type === 1) {
          this.xref.set(objectNumber, { type: 1, offset: field1, generation: field2 });
        } else if (type === 2) {
          this.xref.set(objectNumber, { type: 2, stream: field1, index: field2 });
        }
      }
    }
  }

  rebuildXref() {
    this.warnings.push('rebuilding xref by scanning objects');
    const text = latin1(this.data);
    const pattern = /(\d+)[ \t\r\n]+(\d+)[ \t\r\n]+obj\b/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const objectNumber = Number(match[1]);
      this.xref.set(objectNumber, {
        type: 1, offset: match.index, generation: Number(match[2]),
      });
    }
    const trailerPattern = /trailer[ \t\r\n]*<</g;
    while ((match = trailerPattern.exec(text)) !== null) {
      try {
        const lexer = new Lexer(this.data, match.index + 7);
        const value = lexer.readValue();
        if (value.type === 'value' && isDict(value.value)) {
          for (const [key, entry] of value.value) {
            if (key !== 'Prev') this.trailer.set(key, entry);
          }
        }
      } catch {
        // Ignore a bogus trailer candidate.
      }
    }
    if (!this.trailer.get('Root')) {
      const catalogPattern = /\/Type[ \t\r\n]*\/Catalog\b/g;
      while ((match = catalogPattern.exec(text)) !== null) {
        const prefix = text.slice(max(0, match.index - 200), match.index);
        const objects = /(\d+)[ \t\r\n]+\d+[ \t\r\n]+obj/g;
        let last = null;
        let found;
        while ((found = objects.exec(prefix)) !== null) last = found;
        if (last) {
          this.trailer.set('Root', new PdfRef(Number(last[1]), 0));
          break;
        }
      }
    }
    if (this.xref.size === 0) throw new PdfError('PDF has no objects');
  }

  findCatalog() {
    for (const [objectNumber, entry] of this.xref) {
      if (entry.type !== 1) continue;
      try {
        const value = this.getObject(new PdfRef(objectNumber, entry.generation || 0));
        if (isDict(value) && nameOf(value, 'Type') === 'Catalog') return value;
      } catch {
        // A candidate that does not parse is not the catalog.
      }
    }
    return null;
  }

  /** @param {any} value */
  resolve(value) {
    if (value instanceof PdfRef) return this.getObject(value);
    if (Array.isArray(value)) return value.map((entry) => this.resolve(entry));
    return value;
  }

  /** @param {PdfRef|number} ref @param {number} [generation] */
  getObject(ref, generation = 0) {
    const reference = ref instanceof PdfRef ? ref : new PdfRef(ref, generation);
    const key = `${reference.objectNumber} ${reference.generation}`;
    if (this.cache.has(key)) return this.cache.get(key);
    if (this.cache.has(`${reference.objectNumber} 0`)) {
      return this.cache.get(`${reference.objectNumber} 0`);
    }
    const entry = this.xref.get(reference.objectNumber);
    if (!entry) return null;
    if (entry.type === 0) return null;
    if (entry.type === 2) {
      this.loadObjectStream(entry.stream);
      return this.cache.get(`${reference.objectNumber} 0`) || null;
    }
    let parsed;
    try {
      parsed = parseIndirectObject(this.data, entry.offset, this, { decrypt: false });
    } catch (error) {
      if (!this.warnings.includes('rebuilt after bad offset')) {
        this.warnings.push('rebuilt after bad object offset');
        this.rebuildXref();
      }
      const retry = this.xref.get(reference.objectNumber);
      if (!retry || retry.type !== 1) throw error;
      parsed = parseIndirectObject(this.data, retry.offset, this, { decrypt: false });
    }
    if (parsed.objectNumber !== reference.objectNumber) {
      throw new PdfError(`xref points at object ${parsed.objectNumber}, expected ${reference.objectNumber}`);
    }
    parsed.value = this._decryptObject(parsed.value, parsed.objectNumber, parsed.generation);
    this.cache.set(key, parsed.value);
    return parsed.value;
  }

  _decryptObject(value, objectNumber, generation, method) {
    if (!this.encryption || this._noDecrypt) return value;
    if (this.encryptRef && this.encryptRef.objectNumber === objectNumber) return value;
    const stringMethod = method || this.encryption.stringMethod;
    if (value instanceof Uint8Array) {
      return this.encryption.decrypt(value, objectNumber, generation, stringMethod);
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        value[i] = this._decryptObject(value[i], objectNumber, generation, stringMethod);
      }
      return value;
    }
    if (value instanceof PdfStream) {
      value.rawData = this.encryption.decrypt(
        value.rawData, objectNumber, generation, this.encryption.streamMethod,
      );
      this._decryptObject(value.dict, objectNumber, generation, stringMethod);
      return value;
    }
    if (value instanceof PdfDict) {
      for (const [key, entry] of value) {
        value.set(key, this._decryptObject(entry, objectNumber, generation, stringMethod));
      }
      return value;
    }
    return value;
  }

  loadObjectStream(objectNumber) {
    if (this.objectStreams.has(objectNumber)) return;
    this.objectStreams.add(objectNumber);
    const stream = this.getObject(objectNumber);
    if (!isStream(stream)) throw new PdfError(`object ${objectNumber} is not an object stream`);
    const data = this.decodeStream(stream);
    const count = this.resolve(stream.dict.get('N'));
    const first = this.resolve(stream.dict.get('First'));
    if (typeof count !== 'number' || typeof first !== 'number') {
      throw new PdfError('object stream is missing /N or /First');
    }
    const lexer = new Lexer(data);
    const pairs = [];
    for (let i = 0; i < count; i++) {
      pairs.push([lexer.readInteger(), lexer.readInteger()]);
    }
    for (const [object, relative] of pairs) {
      const inner = new Lexer(data, first + relative);
      const value = inner.readValue();
      if (value.type !== 'value') throw new PdfError('invalid object in object stream');
      this.cache.set(`${object} 0`, value.value);
    }
  }

  decodeStream(stream) {
    if (stream._decoded) return stream._decoded;
    let data = stream.rawData;
    let filters = this.resolve(stream.dict.get('Filter'));
    let parms = this.resolve(stream.dict.get('DecodeParms'));
    if (!filters) filters = [];
    if (!Array.isArray(filters)) filters = [filters];
    if (!Array.isArray(parms)) parms = filters.map(() => parms);
    for (let i = 0; i < filters.length; i++) {
      const filter = isName(filters[i]) ? filters[i].name : String(filters[i]);
      const param = parms[i];
      if (filter === 'FlateDecode' || filter === 'Fl') {
        let inflated;
        if (data.length >= 2 && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0) {
          inflated = zlibInflate(data);
        } else {
          inflated = inflateRaw(data).data;
        }
        data = applyPredictor(inflated, param);
      } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
        data = asciiHexDecode(data);
      } else if (filter === 'ASCII85Decode' || filter === 'A85') {
        data = ascii85Decode(data);
      } else if (filter === 'RunLengthDecode' || filter === 'RL') {
        data = runLengthDecode(data);
      } else if (filter === 'LZWDecode' || filter === 'LZW') {
        const early = isDict(param) ? numberValue(get(param, 'EarlyChange'), 1) : 1;
        data = applyPredictor(lzwDecode(data, early), param);
      } else if (filter === 'Crypt') {
        // The object was decrypted before filtering.
      } else if (filter === 'DCTDecode' || filter === 'JPXDecode' ||
        filter === 'CCITTFaxDecode' || filter === 'JBIG2Decode') {
        throw new PdfError(`image filter ${filter} cannot be decoded as text`);
      } else {
        throw new PdfError(`unsupported PDF stream filter ${filter}`);
      }
    }
    stream._decoded = data;
    return data;
  }

  getStream(value) {
    const resolved = this.resolve(value);
    return isStream(resolved) ? resolved : null;
  }

  getPages() {
    if (this._pages) return this._pages;
    const pages = [];
    const seen = new Set();
    const walk = (nodeValue, inherited) => {
      let node = this.resolve(nodeValue);
      if (!isDict(node)) return;
      if (nodeValue instanceof PdfRef) {
        if (seen.has(nodeValue.objectNumber)) return;
        seen.add(nodeValue.objectNumber);
      }
      const attrs = {
        resources: node.has('Resources') ? this.resolve(node.get('Resources')) : inherited.resources,
        mediaBox: node.has('MediaBox') ? this.resolve(node.get('MediaBox')) : inherited.mediaBox,
        cropBox: node.has('CropBox') ? this.resolve(node.get('CropBox')) : inherited.cropBox,
        rotate: node.has('Rotate') ? this.resolve(node.get('Rotate')) : inherited.rotate,
      };
      const type = nameOf(node, 'Type');
      const kids = this.resolve(node.get('Kids'));
      if (type === 'Pages' || (Array.isArray(kids) && type !== 'Page')) {
        if (Array.isArray(kids)) for (const kid of kids) walk(kid, attrs);
        return;
      }
      if (type === 'Page' || kids == null) {
        pages.push({
          dict: node,
          ref: nodeValue instanceof PdfRef ? nodeValue : null,
          resources: attrs.resources,
          mediaBox: attrs.mediaBox,
          cropBox: attrs.cropBox,
          rotate: numberValue(attrs.rotate, 0),
        });
      }
    };
    if (isDict(this.catalog)) {
      walk(this.catalog.get('Pages'), {
        resources: null, mediaBox: null, cropBox: null, rotate: 0,
      });
    }
    if (pages.length === 0) {
      for (const [objectNumber, entry] of this.xref) {
        if (entry.type !== 1) continue;
        try {
          const value = this.getObject(new PdfRef(objectNumber, entry.generation || 0));
          if (isDict(value) && nameOf(value, 'Type') === 'Page') {
            pages.push({
              dict: value,
              ref: new PdfRef(objectNumber, entry.generation || 0),
              resources: this.resolve(value.get('Resources')),
              mediaBox: this.resolve(value.get('MediaBox')),
              cropBox: this.resolve(value.get('CropBox')),
              rotate: numberValue(this.resolve(value.get('Rotate')), 0),
            });
          }
        } catch {
          // Not a page.
        }
      }
      pages.sort((a, b) => (a.ref?.objectNumber || 0) - (b.ref?.objectNumber || 0));
    }
    this._pages = pages;
    return pages;
  }

  get pageCount() {
    return this.getPages().length;
  }

  decodeTextString(value) {
    if (!(value instanceof Uint8Array)) return '';
    if (value.length >= 2 && value[0] === 0xfe && value[1] === 0xff) {
      return utf16beDecode(value.subarray(2));
    }
    if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) {
      let out = '';
      for (let i = 2; i + 1 < value.length; i += 2) {
        out += String.fromCharCode(value[i] | (value[i + 1] << 8));
      }
      return out;
    }
    return pdfDocEncoding(value);
  }

  getInfo() {
    const info = this.resolve(this.trailer.get('Info'));
    const out = {};
    if (!isDict(info)) return out;
    for (const [key, value] of info) {
      const resolved = this.resolve(value);
      if (resolved instanceof Uint8Array) out[key] = this.decodeTextString(resolved);
      else if (typeof resolved === 'string' || typeof resolved === 'number' ||
        typeof resolved === 'boolean') out[key] = resolved;
      else if (isName(resolved)) out[key] = resolved.name;
    }
    return out;
  }

  getMetadata() {
    const out = { info: this.getInfo(), xmp: null };
    if (isDict(this.catalog)) {
      const stream = this.getStream(this.catalog.get('Metadata'));
      if (stream) {
        try {
          out.xmp = utf8Decode(this.decodeStream(stream));
        } catch (error) {
          this.warnings.push(`metadata stream: ${error.message}`);
        }
      }
    }
    return out;
  }
}

// -------------------------------------------------------------- encodings

const WIN_ANSI_ENCODING = new Array(256).fill(null);
for (let i = 32; i < 127; i++) WIN_ANSI_ENCODING[i] = String.fromCharCode(i);
for (let i = 160; i < 256; i++) WIN_ANSI_ENCODING[i] = String.fromCharCode(i);
const WIN_ANSI_EXTRA = {
  0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e',
  0x85: '\u2026', 0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6',
  0x89: '\u2030', 0x8a: '\u0160', 0x8b: '\u2039', 0x8c: '\u0152',
  0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201c',
  0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a',
  0x9c: '\u0153', 0x9e: '\u017e', 0x9f: '\u0178',
};
for (const [code, text] of Object.entries(WIN_ANSI_EXTRA)) {
  WIN_ANSI_ENCODING[Number(code)] = text;
}

const STANDARD_ENCODING = new Array(256).fill(null);
for (let i = 32; i < 127; i++) STANDARD_ENCODING[i] = String.fromCharCode(i);
STANDARD_ENCODING[39] = '\u2019';
STANDARD_ENCODING[96] = '\u2018';
const STANDARD_HIGH = {
  161: '\u00a1', 162: '\u00a2', 163: '\u00a3', 164: '\u2044', 165: '\u00a5',
  166: '\u0192', 167: '\u00a7', 168: '\u00a4', 169: '\u0027', 170: '\u201c',
  171: '\u00ab', 172: '\u2039', 173: '\u203a', 174: 'fi', 175: 'fl',
  177: '\u2013', 178: '\u2020', 179: '\u2021', 180: '\u00b7', 182: '\u00b6',
  183: '\u2022', 184: '\u201a', 185: '\u201e', 186: '\u201d', 187: '\u00bb',
  188: '\u2026', 189: '\u2030', 191: '\u00bf', 193: '\u0060', 194: '\u00b4',
  195: '\u02c6', 196: '\u02dc', 197: '\u00af', 198: '\u02d8', 199: '\u02d9',
  200: '\u00a8', 202: '\u02da', 203: '\u00b8', 205: '\u02dd', 206: '\u02db',
  207: '\u02c7', 208: '\u2014', 225: '\u00c6', 227: '\u00aa', 232: '\u0141',
  233: '\u00d8', 234: '\u0152', 235: '\u00ba', 241: '\u00e6', 245: '\u0131',
  248: '\u0142', 249: '\u00f8', 250: '\u0153', 251: '\u00df',
};
for (const [code, text] of Object.entries(STANDARD_HIGH)) {
  STANDARD_ENCODING[Number(code)] = text;
}

const MAC_ROMAN_ENCODING = new Array(256).fill(null);
for (let i = 32; i < 127; i++) MAC_ROMAN_ENCODING[i] = String.fromCharCode(i);
for (let i = 160; i < 256; i++) MAC_ROMAN_ENCODING[i] = String.fromCharCode(i);
const MAC_ROMAN_HIGH = {
  0x80: '\u00c4', 0x81: '\u00c5', 0x82: '\u00c7', 0x83: '\u00c9',
  0x84: '\u00d1', 0x85: '\u00d6', 0x86: '\u00dc', 0x87: '\u00e1',
  0x88: '\u00e0', 0x89: '\u00e2', 0x8a: '\u00e4', 0x8b: '\u00e3',
  0x8c: '\u00e5', 0x8d: '\u00e7', 0x8e: '\u00e9', 0x8f: '\u00e8',
  0x90: '\u00ea', 0x91: '\u00eb', 0x92: '\u00ed', 0x93: '\u00ec',
  0x94: '\u00ee', 0x95: '\u00ef', 0x96: '\u00f1', 0x97: '\u00f3',
  0x98: '\u00f2', 0x99: '\u00f4', 0x9a: '\u00f6', 0x9b: '\u00f5',
  0x9c: '\u00fa', 0x9d: '\u00f9', 0x9e: '\u00fb', 0x9f: '\u00fc',
  0xa0: '\u2020', 0xa1: '\u00b0', 0xa2: '\u00a2', 0xa3: '\u00a3',
  0xa4: '\u00a7', 0xa5: '\u2022', 0xa6: '\u00b6', 0xa7: '\u00df',
  0xa8: '\u00ae', 0xa9: '\u00a9', 0xaa: '\u2122', 0xab: '\u00b4',
  0xac: '\u00a8', 0xad: '\u2260', 0xae: '\u00c6', 0xaf: '\u00d8',
  0xb0: '\u221e', 0xb1: '\u00b1', 0xb2: '\u2264', 0xb3: '\u2265',
  0xb4: '\u00a5', 0xb5: '\u00b5', 0xb6: '\u2202', 0xb7: '\u2211',
  0xb8: '\u220f', 0xb9: '\u03c0', 0xba: '\u222b', 0xbb: '\u00aa',
  0xbc: '\u00ba', 0xbd: '\u03a9', 0xbe: '\u00e6', 0xbf: '\u00f8',
  0xc0: '\u00bf', 0xc1: '\u00a1', 0xc2: '\u00ac', 0xc3: '\u221a',
  0xc4: '\u0192', 0xc5: '\u2248', 0xc6: '\u2206', 0xc7: '\u00ab',
  0xc8: '\u00bb', 0xc9: '\u2026', 0xca: '\u00a0', 0xcb: '\u00c0',
  0xcc: '\u00c3', 0xcd: '\u00d5', 0xce: '\u0152', 0xcf: '\u0153',
  0xd0: '\u2013', 0xd1: '\u2014', 0xd2: '\u201c', 0xd3: '\u201d',
  0xd4: '\u2018', 0xd5: '\u2019', 0xd6: '\u00f7', 0xd7: '\u25ca',
  0xd8: '\u00ff', 0xd9: '\u0178', 0xda: '\u2044', 0xdb: '\u20ac',
  0xdc: '\u2039', 0xdd: '\u203a', 0xde: '\ufb01', 0xdf: '\ufb02',
  0xe0: '\u2021', 0xe1: '\u00b7', 0xe2: '\u201a', 0xe3: '\u201e',
  0xe4: '\u2030', 0xe5: '\u00c2', 0xe6: '\u00ca', 0xe7: '\u00c1',
  0xe8: '\u00cb', 0xe9: '\u00c8', 0xea: '\u00cd', 0xeb: '\u00ce',
  0xec: '\u00cf', 0xed: '\u00cc', 0xee: '\u00d3', 0xef: '\u00d4',
  0xf0: '\uf8ff', 0xf1: '\u00d2', 0xf2: '\u00da', 0xf3: '\u00db',
  0xf4: '\u00d9', 0xf5: '\u0131', 0xf6: '\u02c6', 0xf7: '\u02dc',
  0xf8: '\u00af', 0xf9: '\u02d8', 0xfa: '\u02d9', 0xfb: '\u02da',
  0xfc: '\u00b8', 0xfd: '\u02dd', 0xfe: '\u02db', 0xff: '\u02c7',
};
for (const [code, text] of Object.entries(MAC_ROMAN_HIGH)) {
  MAC_ROMAN_ENCODING[Number(code)] = text;
}

const GLYPH_UNICODE = Object.create(null);
function addGlyphNames(pairs) {
  for (const pair of pairs.split(/\s+/)) {
    if (!pair) continue;
    const colon = pair.indexOf(':');
    GLYPH_UNICODE[pair.slice(0, colon)] = pair.slice(colon + 1);
  }
}
addGlyphNames(
  'space: A:A B:B C:C D:D E:E F:F G:G H:H I:I J:J K:K L:L M:M N:N O:O P:P Q:Q R:R S:S T:T U:U V:V W:W X:X Y:Y Z:Z ' +
  'a:a b:b c:c d:d e:e f:f g:g h:h i:i j:j k:k l:l m:m n:n o:o p:p q:q r:r s:s t:t u:u v:v w:w x:x y:y z:z ' +
  'zero:0 one:1 two:2 three:3 four:4 five:5 six:6 seven:7 eight:8 nine:9 ' +
  'exclam:! quotedbl:" numbersign:# dollar:$ percent:% ampersand:& quotesingle:\' ' +
  'parenleft:( parenright:) asterisk:* plus:+ comma:, hyphen:- period:. slash:/ ' +
  'colon:: semicolon:; less:< equal:= greater:> question:? at:@ ' +
  'bracketleft:[ backslash:\\ bracketright:] asciicircum:^ underscore:_ grave:` ' +
  'braceleft:{ bar:| braceright:} asciitilde:~ ' +
  'exclamdown:\u00a1 cent:\u00a2 sterling:\u00a3 fraction:\u2044 yen:\u00a5 florin:\u0192 ' +
  'section:\u00a7 currency:\u00a4 quotesingle:\u2019 quotedblleft:\u201c guillemotleft:\u00ab ' +
  'guilsinglleft:\u2039 guilsinglright:\u203a fi:fi fl:fl ff:ff ffi:ffi ffl:ffl ' +
  'endash:\u2013 emdash:\u2014 dagger:\u2020 daggerdbl:\u2021 periodcentered:\u00b7 ' +
  'paragraph:\u00b6 bullet:\u2022 quotesinglbase:\u201a quotedblbase:\u201e quotedblright:\u201d ' +
  'guillemotright:\u00bb ellipsis:\u2026 perthousand:\u2030 questiondown:\u00bf ' +
  'acute:\u00b4 circumflex:\u02c6 tilde:\u02dc macron:\u00af breve:\u02d8 dotaccent:\u02d9 ' +
  'dieresis:\u00a8 ring:\u02da cedilla:\u00b8 hungarumlaut:\u02dd ogonek:\u02db caron:\u02c7 ' +
  'emdash:\u2014 AE:\u00c6 ae:\u00e6 OE:\u0153 oe:\u0153 Oslash:\u00d8 oslash:\u00f8 ' +
  'Lslash:\u0141 lslash:\u0142 germandbls:\u00df dotlessi:\u0131 ordfeminine:\u00aa ' +
  'ordmasculine:\u00ba nbspace:\u00a0 nonbreakingspace:\u00a0 softhyphen:\u00ad ' +
  'Agrave:\u00c0 Aacute:\u00c1 Acircumflex:\u00c2 Atilde:\u00c3 Adieresis:\u00c4 Aring:\u00c5 ' +
  'Ccedilla:\u00c7 Egrave:\u00c8 Eacute:\u00c9 Ecircumflex:\u00ca Edieresis:\u00cb ' +
  'Igrave:\u00cc Iacute:\u00cd Icircumflex:\u00ce Idieresis:\u00cf Ntilde:\u00d1 ' +
  'Ograve:\u00d2 Oacute:\u00d3 Ocircumflex:\u00d4 Otilde:\u00d5 Odieresis:\u00d6 Oslash:\u00d8 ' +
  'Ugrave:\u00d9 Uacute:\u00da Ucircumflex:\u00db Udieresis:\u00dc Yacute:\u00dd Ydieresis:\u0178 ' +
  'agrave:\u00e0 aacute:\u00e1 acircumflex:\u00e2 atilde:\u00e3 adieresis:\u00e4 aring:\u00e5 ' +
  'ccedilla:\u00e7 egrave:\u00e8 eacute:\u00e9 ecircumflex:\u00ea edieresis:\u00eb ' +
  'igrave:\u00ec iacute:\u00ed icircumflex:\u00ee idieresis:\u00ef ntilde:\u00f1 ' +
  'ograve:\u00f2 oacute:\u00f3 ocircumflex:\u00f4 otilde:\u00f5 odieresis:\u00f6 oslash:\u00f8 ' +
  'ugrave:\u00f9 uacute:\u00fa ucircumflex:\u00fb udieresis:\u00fc yacute:\u00fd ydieresis:\u00ff ' +
  'dotlessj:\u0237 circumflexcombining:\u0302 ' +
  'alpha:\u03b1 beta:\u03b2 gamma:\u03b3 delta:\u03b4 epsilon:\u03b5 zeta:\u03b6 eta:\u03b7 ' +
  'theta:\u03b8 iota:\u03b9 kappa:\u03ba lambda:\u03bb mu:\u03bc nu:\u03bd xi:\u03be omicron:\u03bf ' +
  'pi:\u03c0 rho:\u03c1 sigma:\u03c3 tau:\u03c4 upsilon:\u03c5 phi:\u03c6 chi:\u03c7 psi:\u03c8 omega:\u03c9 ' +
  'Alpha:\u0391 Beta:\u0392 Gamma:\u0393 Delta:\u0394 Epsilon:\u0395 Zeta:\u0396 Eta:\u0397 ' +
  'Theta:\u0398 Iota:\u0399 Kappa:\u039a Lambda:\u039b Mu:\u039c Nu:\u039d Xi:\u039e Omicron:\u039f ' +
  'Pi:\u03a0 Rho:\u03a1 Sigma:\u03a3 Tau:\u03a4 Upsilon:\u03a5 Phi:\u03a6 Chi:\u03a7 Psi:\u03a8 Omega:\u03a9',
);
addGlyphNames('quoteleft:\u2018 quoteright:\u2019 quotedblleft:\u201c quotedblright:\u201d');

/** @param {string} name */
function glyphToUnicode(name) {
  if (!name) return null;
  if (Object.prototype.hasOwnProperty.call(GLYPH_UNICODE, name)) return GLYPH_UNICODE[name];
  if (name.startsWith('uni') && /^[0-9a-fA-F]{4,}$/.test(name.slice(3))) {
    const hex = name.slice(3);
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  }
  if (name.startsWith('u') && /^[0-9a-fA-F]{4,6}$/.test(name.slice(1))) {
    return String.fromCodePoint(Number.parseInt(name.slice(1), 16));
  }
  const dot = name.indexOf('.');
  if (dot > 0) return glyphToUnicode(name.slice(0, dot));
  return null;
}

const PDF_DOC_ENCODING = new Array(256).fill(null);
for (let i = 0; i < 256; i++) PDF_DOC_ENCODING[i] = String.fromCharCode(i);
const PDF_DOC_OVERRIDES = {
  0x18: '\u02d8', 0x19: '\u02c7', 0x1a: '\u02c6', 0x1b: '\u02d9',
  0x1c: '\u02dd', 0x1d: '\u02db', 0x1e: '\u02da', 0x1f: '\u02dc',
  0x7f: '\ufffd',
  0x80: '\u2022', 0x81: '\u2020', 0x82: '\u2021', 0x83: '\u2026',
  0x84: '\u2014', 0x85: '\u2013', 0x86: '\u0192', 0x87: '\u2044',
  0x88: '\u2039', 0x89: '\u203a', 0x8a: '\u2212', 0x8b: '\u2030',
  0x8c: '\u201e', 0x8d: '\u201c', 0x8e: '\u201d', 0x8f: '\u2018',
  0x90: '\u2019', 0x91: '\u201a', 0x92: '\u2122', 0x93: '\ufb01',
  0x94: '\ufb02', 0x95: '\u0141', 0x96: '\u0152', 0x97: '\u0160',
  0x98: '\u0178', 0x99: '\u017d', 0x9a: '\u0131', 0x9b: '\u0142',
  0x9c: '\u0153', 0x9d: '\u0161', 0x9e: '\u017e', 0x9f: '\ufffd',
  0xa0: '\u20ac',
};
for (const [code, text] of Object.entries(PDF_DOC_OVERRIDES)) {
  PDF_DOC_ENCODING[Number(code)] = text;
}

/** Decode a PDF text string using PDFDocEncoding. */
function pdfDocEncoding(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += PDF_DOC_ENCODING[bytes[i]];
  return out;
}

// ------------------------------------------------------------------ CMaps

function codeValue(bytes) {
  let value = 0;
  for (let i = 0; i < bytes.length; i++) value = (value * 256) + bytes[i];
  return value;
}

function codeKey(length, value) {
  return `${length}:${value}`;
}

function incrementUtf16(bytes, delta) {
  const units = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes[i] << 8) | bytes[i + 1]);
  if (bytes.length & 1) units.push(bytes[bytes.length - 1]);
  if (units.length === 0) return utf16beEncode(String.fromCharCode(delta));
  units[units.length - 1] += delta;
  let carry = units[units.length - 1] >>> 16;
  units[units.length - 1] &= 0xffff;
  for (let i = units.length - 2; i >= 0 && carry; i--) {
    units[i] += carry;
    carry = units[i] >>> 16;
    units[i] &= 0xffff;
  }
  return utf16beEncode(String.fromCharCode(...units));
}

function utf16beText(bytes) {
  if (bytes.length === 1) return String.fromCharCode(bytes[0]);
  return utf16beDecode(bytes);
}

function parseCMap(doc, stream) {
  const data = doc.decodeStream(stream);
  const lexer = new Lexer(data);
  const map = new Map();
  const codeLengths = [];
  const codespace = [];
  const addLength = (length) => {
    if (!codeLengths.includes(length)) codeLengths.push(length);
  };
  const readUntil = (end) => {
    const values = [];
    for (;;) {
      const token = lexer.readValue({ content: true });
      if (token.type === 'eof') throw new PdfError(`unterminated ${end} in ToUnicode CMap`);
      if (token.type === 'operator') {
        if (token.value === end) return values;
        // Unknown operator inside a section; skip it.
        continue;
      }
      if (token.type === 'value') values.push(token.value);
    }
  };
  for (;;) {
    const token = lexer.readValue({ content: true });
    if (token.type === 'eof') break;
    if (token.type !== 'operator') continue;
    if (token.value === 'begincodespacerange') {
      const values = readUntil('endcodespacerange');
      for (let i = 0; i + 1 < values.length; i += 2) {
        const low = values[i];
        const high = values[i + 1];
        if (!(low instanceof Uint8Array) || !(high instanceof Uint8Array)) continue;
        codespace.push({
          length: low.length, low: codeValue(low), high: codeValue(high),
        });
        addLength(low.length);
      }
    } else if (token.value === 'beginbfchar') {
      const values = readUntil('endbfchar');
      for (let i = 0; i + 1 < values.length; i += 2) {
        const source = values[i];
        const destination = values[i + 1];
        if (!(source instanceof Uint8Array) || !(destination instanceof Uint8Array)) continue;
        map.set(codeKey(source.length, codeValue(source)), utf16beText(destination));
        addLength(source.length);
      }
    } else if (token.value === 'beginbfrange') {
      const values = readUntil('endbfrange');
      for (let i = 0; i + 2 < values.length; i += 3) {
        const low = values[i];
        const high = values[i + 1];
        const destination = values[i + 2];
        if (!(low instanceof Uint8Array) || !(high instanceof Uint8Array)) continue;
        const length = low.length;
        const start = codeValue(low);
        const end = codeValue(high);
        addLength(length);
        if (Array.isArray(destination)) {
          for (let code = start; code <= end && code - start < destination.length; code++) {
            const value = destination[code - start];
            if (value instanceof Uint8Array) {
              map.set(codeKey(length, code), utf16beText(value));
            }
          }
        } else if (destination instanceof Uint8Array) {
          for (let code = start; code <= end; code++) {
            map.set(codeKey(length, code), utf16beText(incrementUtf16(destination, code - start)));
          }
        }
      }
    }
  }
  return { map, codeLengths, codespace };
}

// ------------------------------------------------------------------ fonts

function simpleEncoding(encoding) {
  if (!encoding || !isName(encoding)) return STANDARD_ENCODING.slice();
  if (encoding.name === 'WinAnsiEncoding') return WIN_ANSI_ENCODING.slice();
  if (encoding.name === 'MacRomanEncoding') return MAC_ROMAN_ENCODING.slice();
  if (encoding.name === 'StandardEncoding') return STANDARD_ENCODING.slice();
  return STANDARD_ENCODING.slice();
}

class FontDecoder {
  constructor(doc, dict) {
    this.doc = doc;
    this.dict = isDict(dict) ? dict : new PdfDict();
    this.subtype = nameOf(this.dict, 'Subtype');
    this.type0 = this.subtype === 'Type0';
    this.toUnicode = null;
    this.codeLengths = null;
    const cmap = doc.getStream(this.dict.get('ToUnicode'));
    if (cmap) {
      try {
        this.toUnicode = parseCMap(doc, cmap);
        this.codeLengths = this.toUnicode.codeLengths.length > 0
          ? this.toUnicode.codeLengths.slice().sort((a, b) => a - b) : null;
      } catch (error) {
        doc.warnings.push(`ToUnicode CMap: ${error.message}`);
      }
    }
    this.differences = new Map();
    this.baseEncoding = STANDARD_ENCODING;
    this.firstChar = 0;
    this.widths = [];
    this.missingWidth = 500;
    this.type0Widths = [];
    this.defaultWidth = 1000;
    if (this.type0) this.loadType0();
    else this.loadSimple();
  }

  loadSimple() {
    const encoding = this.doc.resolve(this.dict.get('Encoding'));
    if (isName(encoding)) {
      this.baseEncoding = simpleEncoding(encoding);
    } else if (isDict(encoding)) {
      const base = this.doc.resolve(encoding.get('BaseEncoding'));
      this.baseEncoding = simpleEncoding(base);
      const differences = this.doc.resolve(encoding.get('Differences'));
      if (Array.isArray(differences)) {
        let code = 0;
        for (const entry of differences) {
          if (typeof entry === 'number') {
            code = entry;
          } else if (isName(entry)) {
            this.differences.set(code, entry.name);
            code++;
          }
        }
      }
    }
    this.firstChar = numberValue(this.doc.resolve(this.dict.get('FirstChar')), 0);
    const widths = this.doc.resolve(this.dict.get('Widths'));
    if (Array.isArray(widths)) {
      this.widths = widths.map((width) => numberValue(this.doc.resolve(width), 0));
    }
    const descriptor = this.doc.resolve(this.dict.get('FontDescriptor'));
    if (isDict(descriptor)) {
      this.missingWidth = numberValue(this.doc.resolve(descriptor.get('MissingWidth')),
        this.missingWidth);
    }
  }

  loadType0() {
    const descendants = this.doc.resolve(this.dict.get('DescendantFonts'));
    const descendant = Array.isArray(descendants) ? this.doc.resolve(descendants[0]) : null;
    if (isDict(descendant)) {
      this.defaultWidth = numberValue(this.doc.resolve(descendant.get('DW')), 1000);
      const list = this.doc.resolve(descendant.get('W'));
      if (Array.isArray(list)) {
        let index = 0;
        while (index < list.length) {
          const first = this.doc.resolve(list[index++]);
          const next = this.doc.resolve(list[index]);
          if (Array.isArray(next)) {
            index++;
            const widths = next.map((width) => numberValue(this.doc.resolve(width), this.defaultWidth));
            this.type0Widths.push({ first, widths });
          } else {
            const last = next;
            const width = numberValue(this.doc.resolve(list[index + 1]), this.defaultWidth);
            index += 2;
            this.type0Widths.push({ first, last, width });
          }
        }
      }
    }
    const encoding = nameOf(this.dict, 'Encoding') || 'Identity-H';
    if (encoding === 'Identity-H' || encoding === 'Identity-V') {
      this.codeLengths = this.codeLengths || [2];
    }
  }

  type0Width(code) {
    for (const entry of this.type0Widths) {
      if (entry.widths) {
        if (code >= entry.first && code - entry.first < entry.widths.length) {
          return entry.widths[code - entry.first];
        }
      } else if (code >= entry.first && code <= entry.last) {
        return entry.width;
      }
    }
    return this.defaultWidth;
  }

  simpleText(code) {
    if (this.toUnicode) {
      const mapped = this.toUnicode.map.get(codeKey(1, code));
      if (mapped != null) return mapped;
    }
    const glyph = this.differences.get(code);
    if (glyph) {
      const mapped = glyphToUnicode(glyph);
      if (mapped != null) return mapped;
    }
    const base = this.baseEncoding[code];
    if (base != null) return base;
    if (code >= 32 && code < 256) return String.fromCharCode(code);
    return '';
  }

  simpleWidth(code) {
    const index = code - this.firstChar;
    if (index >= 0 && index < this.widths.length && this.widths[index] > 0) {
      return this.widths[index];
    }
    return this.missingWidth;
  }

  decode(bytes) {
    const out = [];
    if (this.type0) {
      const lengths = this.codeLengths && this.codeLengths.length > 0
        ? this.codeLengths : [2];
      let offset = 0;
      while (offset < bytes.length) {
        let matched = false;
        for (const length of lengths) {
          if (offset + length > bytes.length) continue;
          const code = codeValue(bytes.subarray(offset, offset + length));
          if (this.toUnicode) {
            const mapped = this.toUnicode.map.get(codeKey(length, code));
            if (mapped != null) {
              out.push({ text: mapped, code, width: this.type0Width(code), length });
              offset += length;
              matched = true;
              break;
            }
          }
          if (length === 2 && !this.toUnicode) {
            out.push({ text: '', code, width: this.type0Width(code), length });
            offset += length;
            matched = true;
            break;
          }
        }
        if (!matched) {
          const length = offset + (lengths[0] || 1) <= bytes.length ? (lengths[0] || 1) : 1;
          const code = codeValue(bytes.subarray(offset, offset + length));
          out.push({
            text: '\ufffd', code, width: this.type0Width(code), length,
          });
          offset += length;
        }
      }
      return out;
    }
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      out.push({ text: this.simpleText(code), code, width: this.simpleWidth(code), length: 1 });
    }
    return out;
  }
}

function fallbackFontDecoder() {
  return {
    decode(bytes) {
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        out.push({
          text: code >= 32 && code < 127 ? String.fromCharCode(code) : '',
          code, width: 500, length: 1,
        });
      }
      return out;
    },
  };
}

// ---------------------------------------------------------- text extraction

const MATRIX_IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);

function matrixTranslate(state, tx, ty) {
  const matrix = state.tlm;
  matrix[4] += (tx * matrix[0]) + (ty * matrix[2]);
  matrix[5] += (tx * matrix[1]) + (ty * matrix[3]);
  state.tm = matrix.slice();
}

function normalizeExtractedText(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) continue;
    if (code === 0x00a0) {
      out += ' ';
    } else if (code >= 0xfb00 && code <= 0xfb06) {
      out += ['ff', 'fi', 'fl', 'ffi', 'ffl', 'st', 'st'][code - 0xfb00];
    } else if (code === 0x2010 || code === 0x2011 || code === 0x2012) {
      out += '-';
    } else if (code === 0x2013 || code === 0x2014) {
      out += '-';
    } else {
      out += text[i];
    }
  }
  return out;
}

class TextExtractor {
  constructor(doc) {
    this.doc = doc;
    this.fontCache = new Map();
  }

  fontFor(resources, name) {
    if (!name) return fallbackFontDecoder();
    let dict = null;
    let key = `name:${name}`;
    if (isDict(resources)) {
      const fonts = this.doc.resolve(resources.get('Font'));
      if (isDict(fonts)) {
        const ref = fonts.get(name);
        key = ref instanceof PdfRef ? `ref:${ref.objectNumber}` : `name:${name}`;
        dict = this.doc.resolve(ref);
      }
    }
    if (this.fontCache.has(key)) return this.fontCache.get(key);
    let decoder;
    try {
      decoder = isDict(dict) ? new FontDecoder(this.doc, dict) : fallbackFontDecoder();
    } catch (error) {
      this.doc.warnings.push(`font ${name}: ${error.message}`);
      decoder = fallbackFontDecoder();
    }
    this.fontCache.set(key, decoder);
    return decoder;
  }

  runContent(data, resources, glyphs, depth = 0) {
    if (depth > 12) throw new PdfError('form XObject nesting is too deep');
    const lexer = new Lexer(data);
    const operands = [];
    const state = {
      tm: MATRIX_IDENTITY.slice(),
      tlm: MATRIX_IDENTITY.slice(),
      font: fallbackFontDecoder(),
      fontSize: 12,
      leading: 0,
      charSpacing: 0,
      wordSpacing: 0,
      horizontalScale: 1,
      rise: 0,
    };
    const show = (bytes) => {
      const entries = state.font.decode(bytes);
      for (const entry of entries) {
        const advance = (entry.width / 1000) * state.fontSize * state.horizontalScale +
          state.charSpacing + (entry.code === 32 ? state.wordSpacing : 0);
        const x = state.tm[4];
        const y = state.tm[5] + state.rise;
        if (entry.text) {
          glyphs.push({
            x, y, text: entry.text, size: abs(state.fontSize) || 1,
            advance: advance * (state.tm[0] || 1),
          });
        }
        state.tm[4] += advance * state.tm[0];
        state.tm[5] += advance * state.tm[1];
      }
    };
    const translate = (tx, ty) => matrixTranslate(state, tx, ty);
    while (!lexer.atEnd()) {
      const token = lexer.readValue({ content: true });
      if (token.type === 'eof') break;
      if (token.type !== 'operator') {
        if (token.type === 'value') operands.push(token.value);
        continue;
      }
      const operator = token.value;
      if (operator === 'BI') {
        const needle = latin1Bytes('EI');
        let found = -1;
        for (let i = lexer.pos; i + 2 <= data.length; i++) {
          if (data[i] === 0x45 && data[i + 1] === 0x49 &&
            (i === 0 || WHITESPACE[data[i - 1]] || DELIMITER[data[i - 1]]) &&
            (i + 2 >= data.length || WHITESPACE[data[i + 2]] || DELIMITER[data[i + 2]])) {
            found = i + 2;
            break;
          }
        }
        if (found < 0) throw new PdfError('unterminated inline image');
        lexer.pos = found;
        operands.length = 0;
        continue;
      }
      if (operator === 'BT') {
        state.tm = MATRIX_IDENTITY.slice();
        state.tlm = MATRIX_IDENTITY.slice();
      } else if (operator === 'Tf' && operands.length >= 2) {
        const name = isName(operands[0]) ? operands[0].name : null;
        state.font = this.fontFor(resources, name);
        state.fontSize = numberValue(operands[1], state.fontSize);
      } else if (operator === 'Td' && operands.length >= 2) {
        translate(numberValue(operands[0], 0), numberValue(operands[1], 0));
      } else if (operator === 'TD' && operands.length >= 2) {
        const ty = numberValue(operands[1], 0);
        state.leading = -ty;
        translate(numberValue(operands[0], 0), ty);
      } else if (operator === 'Tm' && operands.length >= 6) {
        const matrix = operands.slice(0, 6).map((value) => numberValue(value, 0));
        state.tm = matrix;
        state.tlm = matrix.slice();
      } else if (operator === 'T*') {
        translate(0, -state.leading);
      } else if (operator === 'TL' && operands.length >= 1) {
        state.leading = numberValue(operands[0], state.leading);
      } else if (operator === 'Tc' && operands.length >= 1) {
        state.charSpacing = numberValue(operands[0], 0);
      } else if (operator === 'Tw' && operands.length >= 1) {
        state.wordSpacing = numberValue(operands[0], 0);
      } else if (operator === 'Tz' && operands.length >= 1) {
        state.horizontalScale = numberValue(operands[0], 100) / 100;
      } else if (operator === 'Ts' && operands.length >= 1) {
        state.rise = numberValue(operands[0], 0);
      } else if (operator === 'Tj' && operands.length >= 1 && operands[0] instanceof Uint8Array) {
        show(operands[0]);
      } else if (operator === "'" && operands.length >= 1 && operands[0] instanceof Uint8Array) {
        translate(0, -state.leading);
        show(operands[0]);
      } else if (operator === '"' && operands.length >= 3 && operands[2] instanceof Uint8Array) {
        state.wordSpacing = numberValue(operands[0], 0);
        state.charSpacing = numberValue(operands[1], 0);
        translate(0, -state.leading);
        show(operands[2]);
      } else if (operator === 'TJ' && operands.length >= 1 && Array.isArray(operands[0])) {
        for (const part of operands[0]) {
          if (part instanceof Uint8Array) show(part);
          else if (typeof part === 'number') {
            const shift = (-part / 1000) * state.fontSize * state.horizontalScale;
            state.tm[4] += shift * state.tm[0];
            state.tm[5] += shift * state.tm[1];
          }
        }
      } else if (operator === 'Do' && operands.length >= 1 && isName(operands[0])) {
        this.runXObject(resources, operands[0].name, glyphs, depth);
      }
      operands.length = 0;
    }
  }

  runXObject(resources, name, glyphs, depth) {
    if (!isDict(resources)) return;
    const xobjects = this.doc.resolve(resources.get('XObject'));
    if (!isDict(xobjects)) return;
    const stream = this.doc.getStream(xobjects.get(name));
    if (!stream || nameOf(stream.dict, 'Subtype') !== 'Form') return;
    let childResources = this.doc.resolve(stream.dict.get('Resources'));
    if (!isDict(childResources)) childResources = resources;
    this.runContent(this.doc.decodeStream(stream), childResources, glyphs, depth + 1);
  }

  pageContent(page) {
    const contents = this.doc.resolve(page.dict.get('Contents'));
    if (contents instanceof PdfStream) return this.doc.decodeStream(contents);
    if (Array.isArray(contents)) {
      const parts = [];
      for (const part of contents) {
        const stream = this.doc.getStream(part);
        if (stream) parts.push(this.doc.decodeStream(stream));
      }
      return concatBytes(...parts.map((part, index) => concatBytes(
        index === 0 ? EMPTY : Uint8Array.of(10), part,
      )));
    }
    return EMPTY;
  }

  layout(glyphs) {
    const usable = glyphs.filter((glyph) => glyph.text && glyph.text.length > 0);
    if (usable.length === 0) return '';
    usable.sort((a, b) => (b.y - a.y) || (a.x - b.x));
    const lines = [];
    for (const glyph of usable) {
      let line = null;
      for (const candidate of lines) {
        const tolerance = max(2, candidate.size * 0.35);
        if (abs(candidate.y - glyph.y) <= tolerance) {
          line = candidate;
          break;
        }
      }
      if (!line) {
        line = { y: glyph.y, size: glyph.size, glyphs: [] };
        lines.push(line);
      }
      line.size = max(line.size, glyph.size);
      line.glyphs.push(glyph);
    }
    lines.sort((a, b) => b.y - a.y);
    const output = [];
    for (const line of lines) {
      line.glyphs.sort((a, b) => a.x - b.x);
      let text = '';
      let previousEnd = null;
      for (const glyph of line.glyphs) {
        if (previousEnd != null) {
          const gap = glyph.x - previousEnd;
          const threshold = max(1.5, line.size * 0.18);
          if (gap > threshold && text.length > 0 && !/\s$/.test(text) &&
            !/^\s/.test(glyph.text)) {
            text += ' ';
          }
        }
        text += glyph.text;
        previousEnd = glyph.x + (glyph.advance || glyph.size * 0.5);
      }
      text = normalizeExtractedText(text).replace(/[ \t]+$/g, '');
      if (text.trim().length > 0) output.push(text);
    }
    return output.join('\n');
  }

  pageText(page) {
    const glyphs = [];
    this.runContent(this.pageContent(page), page.resources, glyphs);
    return this.layout(glyphs);
  }
}

/** @param {PdfDocument} doc @param {number} index @param {TextExtractor} extractor */
function getPageText(doc, index, extractor) {
  const pages = doc.getPages();
  if (!Number.isInteger(index) || index < 0 || index >= pages.length) {
    throw new PdfError(`page index ${index} is out of range (0..${pages.length - 1})`);
  }
  return extractor.pageText(pages[index]);
}

PdfDocument.prototype.getPageText = function getPageTextMethod(index) {
  return getPageText(this, index, new TextExtractor(this));
};

PdfDocument.prototype.extractText = function extractTextMethod(options = {}) {
  const extractor = new TextExtractor(this);
  const pages = this.getPages();
  const selected = [];
  if (options.pages != null) {
    const list = Array.isArray(options.pages) ? options.pages : [options.pages];
    for (const entry of list) {
      if (typeof entry === 'string' && entry.includes('-')) {
        const [first, last] = entry.split('-').map((value) => Number.parseInt(value, 10));
        for (let i = first; i <= last; i++) selected.push(i - 1);
      } else {
        selected.push(numberValue(entry, 1) - 1);
      }
    }
  } else {
    for (let i = 0; i < pages.length; i++) selected.push(i);
  }
  const texts = [];
  for (const index of selected) texts.push(getPageText(this, index, extractor));
  return {
    pageCount: pages.length,
    pages: texts,
    text: texts.join('\n\f\n'),
    metadata: this.getMetadata(),
    version: this.version,
    warnings: this.warnings.slice(),
  };
};

/**
 * Parse a PDF file.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{password?: string|Uint8Array}} [options]
 * @returns {PdfDocument}
 */
export function parsePdf(input, options = {}) {
  return new PdfDocument(input, options);
}

/**
 * Extract text from a PDF file. The result has `pageCount`, `pages`, `text`,
 * `metadata`, `version` and `warnings`.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{password?: string|Uint8Array, pages?: number|number[]|string|string[]}} [options]
 */
export function extractText(input, options = {}) {
  const doc = new PdfDocument(input, options);
  return doc.extractText(options);
}

export { WIN_ANSI_ENCODING, STANDARD_ENCODING, MAC_ROMAN_ENCODING, glyphToUnicode };




