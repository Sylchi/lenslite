/**
 * SIM/USIM phonebook records: `EF_ADN`, the GSM 7-bit alphabet and BCD digits.
 *
 * `EF_ADN` is the elementary file that holds the address book on a UICC
 * (3GPP TS 31.102 / TS 51.011). A record is an alpha tag, a BCD number with
 * TON/NPI and two trailing bytes. The layout is parameterised because record
 * size and alpha length differ between card profiles; the default is the
 * common 32-byte record with an 18-byte alpha field.
 *
 * The alpha field is normally unpacked GSM 7-bit (one code per byte). Some
 * UICCs store UCS-2 instead; `parseAdnRecord()` detects it when a code byte
 * has the high bit set, and `alphaEncoding` forces either form.
 *
 * ```js
 * const file = SimPhonebook.fromBytes(bytes);
 * file.records[0].toVCard().toString();
 * ```
 */

import { toBytes } from '../stdlib/bytes.js';
import { VCard, contactToVCard } from './vcard.js';
import { WireFormatError } from '../errors.js';

/** GSM 7-bit default alphabet, TS 23.038 section 6.2.1. */
export const GSM7_BASIC = Object.freeze([
  '@', '\u00a3', '$', '\u00a5', '\u00e8', '\u00e9', '\u00f9', '\u00ec',
  '\u00f2', '\u00c7', '\n', '\u00d8', '\u00f8', '\r', '\u00c5', '\u00e5',
  '\u0394', '_', '\u03a6', '\u0393', '\u039b', '\u03a9', '\u03a0', '\u03a8',
  '\u03a3', '\u0398', '\u039e', '\u001b', '\u00c6', '\u00e6', '\u00df', '\u00c9',
  ' ', '!', '"', '#', '\u00a4', '%', '&', "'", '(', ')', '*', '+', ',', '-', '.', '/',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', ':', ';', '<', '=', '>', '?',
  '\u00a1', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O',
  'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', '\u00c4', '\u00d6', '\u00d1', '\u00dc', '\u00a7',
  '\u00bf', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o',
  'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', '\u00e4', '\u00f6', '\u00f1', '\u00fc', '\u00e0',
]);

/** Extension table reached with `ESC` (0x1b), TS 23.038 section 6.2.1.1. */
export const GSM7_EXTENSION = Object.freeze({
  0x0a: '\f',
  0x14: '^',
  0x28: '{',
  0x29: '}',
  0x2f: '\\',
  0x3c: '[',
  0x3d: '~',
  0x3e: ']',
  0x40: '|',
  0x65: '\u20ac',
});

const GSM7_ESCAPE = 0x1b;
const GSM7_ENCODE = new Map(
  GSM7_BASIC.map((char, code) => [char, code]).filter(([char]) => char !== '\u001b'),
);
const GSM7_EXTENSION_ENCODE = new Map(
  Object.keys(GSM7_EXTENSION).map((code) => [GSM7_EXTENSION[code], Number(code)]),
);

/**
 * Decode GSM 7-bit codes. When `unpacked` is false the input is packed
 * septets (7 bits per character, least-significant bit first).
 *
 * @param {Uint8Array|number[]} input
 * @param {{unpacked?: boolean}} [options]
 * @returns {string}
 */
export function decodeGsm7(input, options = {}) {
  const packed = options.unpacked === false;
  const codes = packed ? unpackGsm7(toBytes(input)) : Array.from(toBytes(input));
  let out = '';
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === GSM7_ESCAPE) {
      const next = codes[i + 1];
      if (next === undefined) {
        out += '\u001b';
        continue;
      }
      out += GSM7_EXTENSION[next] || '\ufffd';
      i++;
      continue;
    }
    out += GSM7_BASIC[code] ?? '\ufffd';
  }
  return out;
}

/**
 * Encode text as GSM 7-bit codes. Unencodable characters throw unless
 * `replace` is given.
 *
 * @param {string} text
 * @param {{unpacked?: boolean, replace?: string}} [options]
 * @returns {Uint8Array}
 */
export function encodeGsm7(text, options = {}) {
  const codes = [];
  for (const char of String(text)) {
    if (GSM7_ENCODE.has(char)) {
      codes.push(GSM7_ENCODE.get(char));
    } else if (GSM7_EXTENSION_ENCODE.has(char)) {
      codes.push(GSM7_ESCAPE, GSM7_EXTENSION_ENCODE.get(char));
    } else if (options.replace !== undefined) {
      const fallback = String(options.replace);
      if (!GSM7_ENCODE.has(fallback)) {
        throw new WireFormatError(`replacement "${fallback}" is not in the GSM 7-bit alphabet`);
      }
      codes.push(GSM7_ENCODE.get(fallback));
    } else {
      throw new WireFormatError(`character "${char}" is not in the GSM 7-bit alphabet`);
    }
  }
  return options.unpacked === false ? packGsm7(codes) : Uint8Array.from(codes);
}

/**
 * Pack septets into octets, least-significant bit first.
 * @param {number[]|Uint8Array} septets
 * @returns {Uint8Array}
 */
export function packGsm7(septets) {
  const codes = Array.from(septets);
  const output = new Uint8Array((codes.length * 7 + 7) >> 3);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (!Number.isInteger(code) || code < 0 || code > 0x7f) {
      throw new WireFormatError(`GSM 7-bit code out of range: ${code}`, { field: 'septet' });
    }
    const bit = i * 7;
    const index = bit >> 3;
    const shift = bit & 7;
    output[index] |= (code << shift) & 0xff;
    if (shift > 1) output[index + 1] |= code >> (8 - shift);
  }
  return output;
}

/**
 * Unpack septets from octets. Trailing padding bits are dropped.
 * @param {Uint8Array|number[]} bytes
 * @param {number} [septetCount]
 * @returns {number[]}
 */
export function unpackGsm7(bytes, septetCount) {
  const data = toBytes(bytes);
  const count = septetCount === undefined ? (data.length * 8) / 7 | 0 : septetCount;
  if (!Number.isInteger(count) || count < 0 || count * 7 > data.length * 8) {
    throw new WireFormatError(`invalid septet count ${septetCount}`, { field: 'septetCount' });
  }
  const codes = new Array(count);
  for (let i = 0; i < count; i++) {
    const bit = i * 7;
    const index = bit >> 3;
    const shift = bit & 7;
    codes[i] = ((data[index] >> shift) | (shift > 1 ? data[index + 1] << (8 - shift) : 0)) & 0x7f;
  }
  return codes;
}

/** Type-of-number values (TS 24.008 / TS 51.011). */
export const TON = Object.freeze({
  UNKNOWN: 0x00,
  INTERNATIONAL: 0x01,
  NATIONAL: 0x02,
  NETWORK: 0x03,
  SUBSCRIBER: 0x04,
  ALPHANUMERIC: 0x05,
  ABBREVIATED: 0x06,
});

/** Numbering-plan values. */
export const NPI = Object.freeze({
  UNKNOWN: 0x00,
  ISDN: 0x01,
  DATA: 0x03,
  TELEX: 0x04,
  NATIONAL: 0x08,
  PRIVATE: 0x09,
});

/** @param {number} ton @param {number} npi @returns {number} */
export function encodeTonNpi(ton, npi) {
  if (!Number.isInteger(ton) || ton < 0 || ton > 7) {
    throw new WireFormatError(`TON out of range: ${ton}`, { field: 'ton' });
  }
  if (!Number.isInteger(npi) || npi < 0 || npi > 15) {
    throw new WireFormatError(`NPI out of range: ${npi}`, { field: 'npi' });
  }
  return 0x80 | ((ton & 7) << 4) | (npi & 15);
}

/** @param {number} byte @returns {{ton: number, npi: number}} */
export function decodeTonNpi(byte) {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new WireFormatError(`TON/NPI byte out of range: ${byte}`, { field: 'tonNpi' });
  }
  return { ton: (byte >> 4) & 7, npi: byte & 15 };
}

const BCD_DIGITS = '0123456789*#abc';
const BCD_FILLER = 0x0f;

/**
 * Decode swapped BCD digits (low nibble first).
 * @param {Uint8Array|number[]} bytes
 * @param {number} [digitCount] defaults to two digits per byte, stopping at 0xf
 * @returns {string}
 */
export function decodeBcdDigits(bytes, digitCount) {
  const data = toBytes(bytes);
  const count = digitCount === undefined ? data.length * 2 : digitCount;
  if (count > data.length * 2) {
    throw new WireFormatError(`${count} digits do not fit in ${data.length} bytes`, {
      field: 'number',
    });
  }
  let out = '';
  for (let i = 0; i < count; i++) {
    const byte = data[i >> 1];
    const nibble = (i & 1) === 0 ? byte & 0x0f : (byte >> 4) & 0x0f;
    if (nibble === BCD_FILLER) break;
    const digit = BCD_DIGITS[nibble];
    if (digit === undefined) {
      throw new WireFormatError(`invalid BCD nibble 0x${nibble.toString(16)}`, {
        field: 'number',
        offset: i,
      });
    }
    out += digit;
  }
  return out;
}

/**
 * Encode digits as swapped BCD, padding the high nibble with 0xf.
 * @param {string} digits
 * @param {number} byteLength
 * @returns {Uint8Array}
 */
export function encodeBcdDigits(digits, byteLength) {
  const text = String(digits);
  if (text.length > byteLength * 2) {
    throw new WireFormatError(`${text.length} digits do not fit in ${byteLength} bytes`, {
      field: 'number',
    });
  }
  const output = new Uint8Array(byteLength).fill(0xff);
  for (let i = 0; i < text.length; i++) {
    const digit = BCD_DIGITS.indexOf(text[i]);
    if (digit === -1) {
      throw new WireFormatError(`digit "${text[i]}" cannot be BCD encoded`, {
        field: 'number',
        offset: i,
      });
    }
    if ((i & 1) === 0) output[i >> 1] = (output[i >> 1] & 0xf0) | digit;
    else output[i >> 1] = (output[i >> 1] & 0x0f) | (digit << 4);
  }
  return output;
}

/**
 * @typedef {Object} AdnLayout
 * @property {number} recordSize
 * @property {number} alphaSize bytes reserved for the alpha field
 * @property {number} numberSize bytes reserved for the BCD number
 * @property {number} maxDigits
 * @property {boolean} alphaIncludesLength
 */

/** 32-byte ADN record: 18-byte alpha, 10-byte number, capability and extension. */
export const ADN_LAYOUT = Object.freeze({
  recordSize: 32,
  alphaSize: 18,
  numberSize: 10,
  maxDigits: 20,
  alphaIncludesLength: true,
});

/** Fixed-dialling and barred-dialling files use the same record shape. */
export const FDN_LAYOUT = ADN_LAYOUT;

/** @param {object} layout @returns {AdnLayout} */
function normalizeLayout(layout = {}) {
  const merged = { ...ADN_LAYOUT, ...layout };
  const { recordSize, alphaSize, numberSize, maxDigits } = merged;
  if (!Number.isInteger(recordSize) || recordSize < 4) {
    throw new WireFormatError(`invalid record size ${recordSize}`, { field: 'recordSize' });
  }
  if (!Number.isInteger(alphaSize) || alphaSize < 1 || alphaSize > recordSize - 2) {
    throw new WireFormatError(`invalid alpha size ${alphaSize}`, { field: 'alphaSize' });
  }
  if (!Number.isInteger(numberSize) || numberSize < 1 || numberSize * 2 > 40) {
    throw new WireFormatError(`invalid number size ${numberSize}`, { field: 'numberSize' });
  }
  if (alphaSize + 2 + numberSize > recordSize) {
    throw new WireFormatError(
      `record of ${recordSize} bytes cannot hold alpha ${alphaSize} and number ${numberSize}`,
      { field: 'recordSize' },
    );
  }
  if (!Number.isInteger(maxDigits) || maxDigits < 1 || maxDigits > numberSize * 2) {
    throw new WireFormatError(`invalid digit limit ${maxDigits}`, { field: 'maxDigits' });
  }
  return {
    recordSize, alphaSize, numberSize, maxDigits,
    alphaIncludesLength: merged.alphaIncludesLength !== false,
  };
}

/** @param {Uint8Array} bytes @returns {string} */
function decodeUtf16Be(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  return out;
}

/** @param {string} text @returns {Uint8Array} */
function encodeUtf16Be(text) {
  const source = String(text);
  const output = new Uint8Array(source.length * 2);
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    output[i * 2] = code >> 8;
    output[i * 2 + 1] = code & 0xff;
  }
  return output;
}

export class AdnRecord {
  /**
   * @param {{alpha?: string, number?: string, ton?: number, npi?: number,
   *   capability?: number, extensionRecord?: number}} [fields]
   */
  constructor(fields = {}) {
    this.alpha = String(fields.alpha || '');
    this.number = String(fields.number || '').replace(/^\+/, '');
    this.ton = fields.ton === undefined ? (fields.number || '').startsWith('+')
      ? TON.INTERNATIONAL : TON.UNKNOWN : fields.ton;
    this.npi = fields.npi === undefined ? NPI.ISDN : fields.npi;
    this.capability = fields.capability === undefined ? 0xff : fields.capability;
    this.extensionRecord = fields.extensionRecord === undefined ? 0xff : fields.extensionRecord;
  }

  get isEmpty() {
    return this.alpha === '' && this.number === '';
  }

  /** Formatted number with a `+` for international TON. */
  get displayNumber() {
    return this.ton === TON.INTERNATIONAL ? `+${this.number}` : this.number;
  }

  /** @param {AdnLayout} [layout] @returns {Uint8Array} */
  toBytes(layout = ADN_LAYOUT) {
    const settings = normalizeLayout(layout);
    const output = new Uint8Array(settings.recordSize).fill(0xff);
    const maximumAlpha = settings.alphaSize - 1;
    let alphaBytes;
    try {
      alphaBytes = encodeGsm7(this.alpha);
    } catch {
      alphaBytes = encodeUtf16Be(this.alpha);
    }
    if (alphaBytes.length > maximumAlpha) {
      throw new WireFormatError(
        `alpha "${this.alpha}" needs ${alphaBytes.length} bytes, limit is ${maximumAlpha}`,
        { field: 'alpha' },
      );
    }
    // The alpha field always starts with its length byte; the flag only says
    // whether that value counts itself.
    if (this.alpha.length === 0) {
      output[0] = 0;
    } else {
      output[0] = alphaBytes.length + (settings.alphaIncludesLength ? 1 : 0);
      output.set(alphaBytes, 1);
    }
    if (this.number.length > settings.maxDigits) {
      throw new WireFormatError(
        `number has ${this.number.length} digits, limit is ${settings.maxDigits}`,
        { field: 'number' },
      );
    }
    const numberOffset = settings.alphaSize;
    output[numberOffset] = this.number.length;
    output[numberOffset + 1] = encodeTonNpi(this.ton, this.npi);
    output.set(
      encodeBcdDigits(this.number, settings.numberSize),
      numberOffset + 2,
    );
    const trailing = numberOffset + 2 + settings.numberSize;
    if (trailing < settings.recordSize) output[trailing] = this.capability;
    if (trailing + 1 < settings.recordSize) output[trailing + 1] = this.extensionRecord;
    return output;
  }

  /** @param {{version?: string}} [options] @returns {VCard} */
  toVCard(options = {}) {
    const phone = this.displayNumber;
    return contactToVCard({
      fn: this.alpha || phone,
      phones: [{ value: phone, type: 'cell' }],
    }, options);
  }
}

/**
 * @param {Uint8Array|number[]} input
 * @param {AdnLayout & {alphaEncoding?: 'auto'|'gsm7'|'ucs2'}} [layout]
 * @returns {AdnRecord}
 */
export function parseAdnRecord(input, layout = ADN_LAYOUT) {
  const bytes = toBytes(input);
  const settings = normalizeLayout(layout);
  if (bytes.length !== settings.recordSize) {
    throw new WireFormatError(
      `ADN record is ${settings.recordSize} bytes (got ${bytes.length})`,
      { field: 'record', offset: 0 },
    );
  }
  if (bytes.every((byte) => byte === 0xff)) return new AdnRecord();
  const alphaLength = bytes[0];
  const rawAlphaLength = alphaLength === 0xff ? 0 : alphaLength;
  const used = settings.alphaIncludesLength
    ? rawAlphaLength === 0 ? 0 : rawAlphaLength - 1
    : rawAlphaLength;
  if (used > settings.alphaSize - 1) {
    throw new WireFormatError(
      `alpha length ${rawAlphaLength} exceeds the ${settings.alphaSize}-byte field`,
      { field: 'alpha' },
    );
  }
  const alphaBytes = bytes.subarray(1, 1 + used);
  const encoding = layout.alphaEncoding || 'auto';
  let alpha;
  if (encoding === 'ucs2' || (encoding === 'auto' && alphaBytes.some((byte) => byte >= 0x80))) {
    if (used % 2 !== 0) {
      throw new WireFormatError('UCS-2 alpha has an odd byte count', { field: 'alpha' });
    }
    alpha = decodeUtf16Be(alphaBytes);
  } else {
    alpha = decodeGsm7(alphaBytes);
  }
  const numberOffset = settings.alphaSize;
  let numberLength = bytes[numberOffset];
  if (numberLength === 0xff) numberLength = 0;
  if (numberLength > settings.maxDigits) {
    throw new WireFormatError(
      `number length ${numberLength} exceeds the ${settings.maxDigits}-digit limit`,
      { field: 'number' },
    );
  }
  const { ton, npi } = decodeTonNpi(bytes[numberOffset + 1]);
  const number = numberLength
    ? decodeBcdDigits(bytes.subarray(numberOffset + 2, numberOffset + 2 + settings.numberSize), numberLength)
    : '';
  const trailing = numberOffset + 2 + settings.numberSize;
  return new AdnRecord({
    alpha,
    number,
    ton,
    npi,
    capability: trailing < bytes.length ? bytes[trailing] : 0xff,
    extensionRecord: trailing + 1 < bytes.length ? bytes[trailing + 1] : 0xff,
  });
}

/**
 * A whole EF_ADN/EF_FDN file: a fixed number of records plus empty slots.
 *
 * ```js
 * const file = SimPhonebook.fromBytes(bytes);
 * const jane = file.find('15550100');
 * ```
 */
export class SimPhonebook {
  /** @param {{layout?: AdnLayout}} [options] */
  constructor(options = {}) {
    this.layout = normalizeLayout(options.layout || ADN_LAYOUT);
    /** @type {Array<AdnRecord|null>} */
    this.records = [];
  }

  /**
   * @param {Uint8Array|number[]} input
   * @param {AdnLayout} [layout]
   * @returns {SimPhonebook}
   */
  static fromBytes(input, layout = ADN_LAYOUT) {
    const bytes = toBytes(input);
    const settings = normalizeLayout(layout);
    if (bytes.length % settings.recordSize !== 0) {
      throw new WireFormatError(
        `file length ${bytes.length} is not a multiple of the ${settings.recordSize}-byte record`,
        { field: 'file' },
      );
    }
    const file = new SimPhonebook({ layout: settings });
    for (let offset = 0; offset < bytes.length; offset += settings.recordSize) {
      const record = parseAdnRecord(bytes.subarray(offset, offset + settings.recordSize), {
        ...settings,
        alphaEncoding: layout.alphaEncoding,
      });
      file.records.push(record.isEmpty ? null : record);
    }
    return file;
  }

  /** @returns {Uint8Array} */
  toBytes() {
    const output = new Uint8Array(this.records.length * this.layout.recordSize).fill(0xff);
    this.records.forEach((record, index) => {
      if (record) output.set(record.toBytes(this.layout), index * this.layout.recordSize);
    });
    return output;
  }

  /** @returns {AdnRecord[]} */
  get entries() {
    return this.records.filter(Boolean);
  }

  /**
   * Append a record into the first free slot.
   * @param {AdnRecord} record
   * @returns {number} slot index
   */
  add(record) {
    let index = this.records.indexOf(null);
    if (index === -1) index = this.records.length;
    this.records[index] = record;
    return index;
  }

  /** @param {number} index @returns {AdnRecord|null} */
  get(index) {
    return this.records[index] || null;
  }

  /** @param {number} index @returns {boolean} */
  remove(index) {
    if (!this.records[index]) return false;
    this.records[index] = null;
    return true;
  }

  /**
   * Find a record by number, alpha tag or predicate.
   * @param {string|((record: AdnRecord) => boolean)} query
   * @returns {AdnRecord|null}
   */
  find(query) {
    if (typeof query === 'function') return this.entries.find(query) || null;
    const digits = String(query).replace(/^\+/, '');
    return this.entries.find((record) => record.number === digits) || null;
  }

  /** @param {{version?: string}} [options] @returns {VCard[]} */
  toVCards(options = {}) {
    return this.entries.map((record) => record.toVCard(options));
  }
}
