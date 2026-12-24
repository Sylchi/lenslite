/**
 * Bluetooth Phone Book Access Profile (PBAP 1.2).
 *
 * PBAP runs over OBEX. This module supplies the PBAP application parameters,
 * the phonebook folder/file model, a server that answers CONNECT/SETPATH/GET
 * from in-memory contacts, and request/response helpers for a client. Contacts
 * are `VCard` instances (or any object with `toVCard()`), serialized as vCard
 * 2.1 or 3.0 as the client requests.
 *
 * ```js
 * const server = new PbapServer({ contacts: [card] });
 * const session = pbapConnectRequest();
 * const connected = server.handle(session);
 * server.handle(pbapSetPathRequest('telecom'));
 * server.handle(pbapSetPathRequest('pb'));
 * const response = server.handle(pbapGetRequest('pb.vcf', {
 *   params: { maxListCount: 10, filter: PBAP_FILTER.FN | PBAP_FILTER.TEL },
 * }));
 * pbapParseResponse(response).vcards;
 * ```
 *
 * Upload, delete, vCard-selection parsing and multi-packet body continuation
 * are not implemented; unsupported requests get `NOT_IMPLEMENTED` rather than
 * a silent empty result.
 */

import { bytesEqual, hexToBytes, utf8Decode, utf8Encode } from '../stdlib/bytes.js';
import { VCard, contactToVCard, parseVCards } from './vcard.js';
import {
  OBEX_HEADER, OBEX_OPCODE, OBEX_RESPONSE, ObexError, encodeObexPacket, getObexHeader,
  parseObexPacket,
} from './obex.js';
import { WireFormatError } from '../errors.js';

export { ObexError };

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

/** PBAP server (PSE) service UUID. */
export const PBAP_UUID = hexToBytes('0000112f00001000800000805f9b34fb');
/** PBAP client (PCE) service UUID. */
export const PBAP_CLIENT_UUID = hexToBytes('0000113000001000800000805f9b34fb');

/** Request/response application-parameter tags. */
export const PBAP_TAG = Object.freeze({
  ORDER: 0x00,
  SEARCH_VALUE: 0x01,
  SEARCH_PROPERTY: 0x02,
  MAX_LIST_COUNT: 0x03,
  LIST_START_OFFSET: 0x04,
  FILTER: 0x05,
  FORMAT: 0x06,
  PHONEBOOK_SIZE: 0x07,
  NEW_MISSED_CALLS: 0x08,
  PRIMARY_VERSION: 0x09,
  SECONDARY_VERSION: 0x0a,
  VCARD_SELECTOR: 0x0b,
  RESET_NEW_MISSED_CALLS: 0x0c,
  PBAP_SUPPORTED_FEATURES: 0x0d,
});

/** vCard property filter bits (64-bit, little-endian on the wire). */
export const PBAP_FILTER = Object.freeze({
  VERSION: 1n << 0n,
  FN: 1n << 1n,
  N: 1n << 2n,
  PHOTO: 1n << 3n,
  BDAY: 1n << 4n,
  ADR: 1n << 5n,
  LABEL: 1n << 6n,
  TEL: 1n << 7n,
  EMAIL: 1n << 8n,
  MAILER: 1n << 9n,
  TITLE: 1n << 10n,
  ROLE: 1n << 11n,
  LOGO: 1n << 12n,
  AGENT: 1n << 13n,
  ORG: 1n << 14n,
  NOTE: 1n << 15n,
  REV: 1n << 16n,
  SOUND: 1n << 17n,
  URL: 1n << 18n,
  UID: 1n << 19n,
  KEY: 1n << 20n,
  NICKNAME: 1n << 21n,
  CATEGORIES: 1n << 22n,
  PROID: 1n << 23n,
  CLASS: 1n << 24n,
  SORT_STRING: 1n << 25n,
  X_IRMC_CALL_DATETIME: 1n << 26n,
});

/** All defined filter bits. */
export const PBAP_FILTER_ALL = Object.values(PBAP_FILTER).reduce((all, bit) => all | bit, 0n);

/** Server feature bits advertised in CONNECT. */
export const PBAP_FEATURE = Object.freeze({
  DOWNLOAD: 1n << 0n,
  BROWSE: 1n << 1n,
  DATABASE_ID: 1n << 2n,
  FOLDER_VERSION: 1n << 3n,
  VCARD_SELECTOR: 1n << 4n,
  ENHANCED_MISSED_CALLS: 1n << 5n,
  X_BT_UCI_VCARD: 1n << 6n,
  X_BT_UID_VCARD: 1n << 7n,
  CONTACT_REFERENCING: 1n << 8n,
});

/** vCard properties addressed by each filter bit. */
const FILTER_PROPERTIES = Object.freeze([
  [PBAP_FILTER.VERSION, 'VERSION'],
  [PBAP_FILTER.FN, 'FN'],
  [PBAP_FILTER.N, 'N'],
  [PBAP_FILTER.PHOTO, 'PHOTO'],
  [PBAP_FILTER.BDAY, 'BDAY'],
  [PBAP_FILTER.ADR, 'ADR'],
  [PBAP_FILTER.LABEL, 'LABEL'],
  [PBAP_FILTER.TEL, 'TEL'],
  [PBAP_FILTER.EMAIL, 'EMAIL'],
  [PBAP_FILTER.MAILER, 'MAILER'],
  [PBAP_FILTER.TITLE, 'TITLE'],
  [PBAP_FILTER.ROLE, 'ROLE'],
  [PBAP_FILTER.LOGO, 'LOGO'],
  [PBAP_FILTER.AGENT, 'AGENT'],
  [PBAP_FILTER.ORG, 'ORG'],
  [PBAP_FILTER.NOTE, 'NOTE'],
  [PBAP_FILTER.REV, 'REV'],
  [PBAP_FILTER.SOUND, 'SOUND'],
  [PBAP_FILTER.URL, 'URL'],
  [PBAP_FILTER.UID, 'UID'],
  [PBAP_FILTER.KEY, 'KEY'],
  [PBAP_FILTER.NICKNAME, 'NICKNAME'],
  [PBAP_FILTER.CATEGORIES, 'CATEGORIES'],
  [PBAP_FILTER.PROID, 'PROID'],
  [PBAP_FILTER.CLASS, 'CLASS'],
  [PBAP_FILTER.SORT_STRING, 'SORT-STRING'],
  [PBAP_FILTER.X_IRMC_CALL_DATETIME, 'X-IRMC-CALL-DATETIME'],
]);

const TAG_INFO = Object.freeze({
  [PBAP_TAG.ORDER]: { name: 'order', kind: 'uint', size: 1 },
  [PBAP_TAG.SEARCH_VALUE]: { name: 'searchValue', kind: 'text' },
  [PBAP_TAG.SEARCH_PROPERTY]: { name: 'searchProperty', kind: 'uint', size: 1 },
  [PBAP_TAG.MAX_LIST_COUNT]: { name: 'maxListCount', kind: 'uint', size: 2 },
  [PBAP_TAG.LIST_START_OFFSET]: { name: 'listStartOffset', kind: 'uint', size: 2 },
  [PBAP_TAG.FILTER]: { name: 'filter', kind: 'uint', size: 8 },
  [PBAP_TAG.FORMAT]: { name: 'format', kind: 'uint', size: 1 },
  [PBAP_TAG.PHONEBOOK_SIZE]: { name: 'phonebookSize', kind: 'uint', size: 2 },
  [PBAP_TAG.NEW_MISSED_CALLS]: { name: 'newMissedCalls', kind: 'uint', size: 2 },
  [PBAP_TAG.PRIMARY_VERSION]: { name: 'primaryVersion', kind: 'uint', size: 4 },
  [PBAP_TAG.SECONDARY_VERSION]: { name: 'secondaryVersion', kind: 'uint', size: 4 },
  [PBAP_TAG.VCARD_SELECTOR]: { name: 'vcardSelector', kind: 'uint', size: 8 },
  [PBAP_TAG.RESET_NEW_MISSED_CALLS]: { name: 'resetNewMissedCalls', kind: 'uint', size: 1 },
  [PBAP_TAG.PBAP_SUPPORTED_FEATURES]: { name: 'pbapSupportedFeatures', kind: 'uint', size: 4 },
});

const TAG_BY_NAME = Object.freeze(Object.fromEntries(
  Object.entries(TAG_INFO).map(([tag, info]) => [info.name.toLowerCase(), Number(tag)]),
));

const SEARCH_PROPERTY = Object.freeze({ NAME: 0, NUMBER: 1, SOUND: 2 });

/**
 * @param {string|number|bigint} value
 * @param {number} size
 * @returns {Uint8Array}
 */
function encodeUnsigned(value, size) {
  const number = typeof value === 'bigint' ? value : BigInt(value);
  if (number < 0n || number >= (1n << BigInt(size * 8))) {
    throw new WireFormatError(`application parameter value ${value} does not fit in ${size} bytes`);
  }
  const out = new Uint8Array(size);
  let rest = number;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/** @param {Uint8Array} bytes @returns {bigint} */
function decodeUnsigned(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/**
 * Encode PBAP application parameters. Keys may be camelCase names or tag
 * numbers; `filter` and `vcardSelector` accept a number or bigint.
 *
 * @param {Record<string, any>} params
 * @returns {Uint8Array}
 */
export function encodePbapAppParams(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    let tag;
    if (/^0x[0-9a-f]+$/i.test(String(key))) tag = Number.parseInt(String(key), 16);
    else if (/^\d+$/.test(String(key))) tag = Number(key);
    else tag = TAG_BY_NAME[String(key).replace(/_/g, '').toLowerCase()];
    if (tag === undefined) throw new WireFormatError(`unknown PBAP application parameter "${key}"`);
    if (tag >= 0x80) throw new WireFormatError(`PBAP tag 0x${tag.toString(16)} is reserved`);
    const info = TAG_INFO[tag] || { kind: 'bytes' };
    let payload;
    if (info.kind === 'text') payload = utf8Encode(String(value));
    else if (info.kind === 'uint') payload = encodeUnsigned(value, info.size);
    else payload = value instanceof Uint8Array ? value : Uint8Array.from(value);
    if (payload.length > 0xff) {
      throw new WireFormatError(`PBAP parameter "${key}" is longer than 255 bytes`);
    }
    parts.push(Uint8Array.from([tag, payload.length]));
    parts.push(payload);
  }
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Decode PBAP application parameters into named fields plus a numeric `tags`
 * map and the original `raw` bytes.
 *
 * @param {Uint8Array|number[]} input
 * @returns {object}
 */
export function decodePbapAppParams(input) {
  const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input);
  const result = { tags: {}, raw: bytes };
  let offset = 0;
  while (offset < bytes.length) {
    if (offset + 2 > bytes.length) throw new WireFormatError('truncated PBAP parameter header');
    const tag = bytes[offset];
    let length;
    let lengthSize;
    if (tag >= 0x80) {
      if (offset + 3 > bytes.length) throw new WireFormatError('truncated PBAP parameter length');
      length = readU16BE(bytes, offset + 1);
      lengthSize = 3;
    } else {
      length = bytes[offset + 1];
      lengthSize = 2;
    }
    const start = offset + lengthSize;
    const end = start + length;
    if (end > bytes.length) throw new WireFormatError('truncated PBAP parameter value');
    const payload = bytes.subarray(start, end);
    result.tags[tag] = payload;
    const info = TAG_INFO[tag];
    if (info) {
      if (info.kind === 'text') result[info.name] = utf8Decode(payload);
      else if (info.kind === 'uint') result[info.name] = decodeUnsigned(payload);
      else result[info.name] = payload;
    }
    offset = end;
  }
  return result;
}

// --------------------------------------------------------------- server

/** @param {any} item @returns {VCard} */
function toVCard(item) {
  if (item instanceof VCard) return item;
  if (item && typeof item.toVCard === 'function') return item.toVCard();
  return contactToVCard(item || {});
}

/** @param {string} path */
function normalizePath(path) {
  const text = String(path || '').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  if (text.split('/').some((part) => part === '.' || part === '..')) {
    throw new WireFormatError(`invalid phonebook path "${path}"`);
  }
  return text;
}

/** @param {Uint8Array} bytes @returns {boolean} */
function hasBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.length > 0;
}

/**
 * In-memory PBAP server.
 *
 * One instance holds one session path stack; use one instance per connection
 * (or call `reset()` between connections).
 */
export class PbapServer {
  /**
   * @param {{contacts?: any[], phonebooks?: Record<string, any[]>,
   *   features?: number|bigint, maxListCount?: number}} [options]
   */
  constructor(options = {}) {
    this.phonebooks = new Map();
    this.features = options.features === undefined ? PBAP_FEATURE.DOWNLOAD | PBAP_FEATURE.BROWSE
      : BigInt(options.features);
    this.maxListCount = options.maxListCount === undefined ? 0xffff : options.maxListCount;
    this.path = [];
    this.connected = false;
    this.connectionId = 1;
    this.resetMissedCalls = true;
    for (const [path, contacts] of Object.entries(options.phonebooks || {})) {
      this.register(path, contacts);
    }
    if (options.contacts) this.register('telecom/pb', options.contacts);
  }

  /**
   * @param {string} path
   * @param {any[]} contacts
   * @returns {this}
   */
  register(path, contacts) {
    this.phonebooks.set(normalizePath(path), (contacts || []).map(toVCard));
    return this;
  }

  /** @param {string} path @returns {VCard[]} */
  contactsAt(path) {
    return this.phonebooks.get(normalizePath(path)) || [];
  }

  /**
   * @param {string} path
   * @returns {boolean}
   */
  hasFolder(path) {
    const target = normalizePath(path);
    if (target === '') return true;
    for (const key of this.phonebooks.keys()) {
      if (key === target || key.startsWith(`${target}/`)) return true;
    }
    return false;
  }

  reset() {
    this.path = [];
    this.connected = false;
  }

  /** @param {ObexPacket} packet @returns {object} response packet */
  handle(packet) {
    if (!packet || packet.isResponse) return this._response(OBEX_RESPONSE.BAD_REQUEST);
    switch (packet.opcode) {
      case OBEX_OPCODE.CONNECT: return this._connect(packet);
      case OBEX_OPCODE.DISCONNECT:
        this.reset();
        return this._response(OBEX_RESPONSE.SUCCESS);
      case OBEX_OPCODE.SETPATH: return this._setPath(packet);
      case OBEX_OPCODE.GET: return this._get(packet);
      case OBEX_OPCODE.ABORT: return this._response(OBEX_RESPONSE.SUCCESS);
      default: return this._response(OBEX_RESPONSE.NOT_IMPLEMENTED);
    }
  }

  /** @param {number} code @param {object} [headers] @param {any} [body] */
  _response(code, headers = {}, body) {
    return parseObexPacket(encodeObexPacket({ code, headers, body }));
  }

  /** @param {ObexPacket} packet */
  _connect(packet) {
    const target = getObexHeader(packet, OBEX_HEADER.TARGET);
    if (hasBytes(target) && !bytesEqual(target, PBAP_UUID)) {
      return this._response(OBEX_RESPONSE.BAD_REQUEST);
    }
    this.connected = true;
    const appParams = encodePbapAppParams({ pbapSupportedFeatures: this.features });
    return this._response(OBEX_RESPONSE.SUCCESS, {
      WHO: PBAP_UUID,
      CONNECTION_ID: this.connectionId,
      APP_PARAMETERS: appParams,
    });
  }

  /** @param {ObexPacket} packet */
  _setPath(packet) {
    if (!this.connected) return this._response(OBEX_RESPONSE.BAD_REQUEST);
    const flags = packet.flags || 0;
    const name = getObexHeader(packet, OBEX_HEADER.NAME);
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label) {
      this.path = [];
      return this._response(OBEX_RESPONSE.SUCCESS);
    }
    if (label.includes('..')) return this._response(OBEX_RESPONSE.BAD_REQUEST);
    const next = (flags & 0x01) ? this.path.slice(0, -1) : [...this.path, label];
    const normalized = normalizePath(next.join('/'));
    if (!this.hasFolder(normalized)) return this._response(OBEX_RESPONSE.NOT_FOUND);
    this.path = normalized ? normalized.split('/') : [];
    return this._response(OBEX_RESPONSE.SUCCESS);
  }

  /** @param {ObexPacket} packet */
  _get(packet) {
    if (!this.connected) return this._response(OBEX_RESPONSE.BAD_REQUEST);
    const name = getObexHeader(packet, OBEX_HEADER.NAME);
    if (typeof name !== 'string' || !name.trim()) {
      return this._response(OBEX_RESPONSE.BAD_REQUEST);
    }
    const clean = name.trim().replace(/^\/+/, '');
    let path;
    if (clean.includes('/')) {
      // Full path: the file is named after its folder (telecom/pb/pb.vcf).
      const parts = clean.replace(/\.vcf$/i, '').split('/');
      if (parts.length > 1 && parts[parts.length - 1] === parts[parts.length - 2]) parts.pop();
      path = parts.join('/');
    } else {
      const base = clean.replace(/\.vcf$/i, '');
      path = this.path.length && this.path[this.path.length - 1] === base
        ? this.path.join('/')
        : [...this.path, base].join('/');
    }
    path = normalizePath(path);
    if (!this.phonebooks.has(path)) return this._response(OBEX_RESPONSE.NOT_FOUND);

    const appParamBytes = getObexHeader(packet, OBEX_HEADER.APP_PARAMETERS);
    let params = {};
    if (hasBytes(appParamBytes)) {
      try {
        params = decodePbapAppParams(appParamBytes);
      } catch {
        return this._response(OBEX_RESPONSE.BAD_REQUEST);
      }
    }
    let contacts = this.phonebooks.get(path).slice();
    if (params.searchValue) {
      const needle = String(params.searchValue).toLowerCase();
      const property = params.searchProperty === undefined ? 0 : Number(params.searchProperty);
      contacts = contacts.filter((card) => (
        property === SEARCH_PROPERTY.NUMBER
          ? card.values('TEL').some((value) => value.toLowerCase().includes(needle))
          : [card.value('FN'), card.value('N'), ...card.values('NICKNAME')]
            .filter(Boolean).some((value) => value.toLowerCase().includes(needle))
      ));
    }
    if (Number(params.order || 0) === 1) {
      const name = (card) => (card.value('FN') || card.value('N') || '').toLowerCase();
      contacts.sort((left, right) => (name(left) < name(right) ? -1 : name(left) > name(right) ? 1 : 0));
    }
    const total = contacts.length;
    const offset = params.listStartOffset === undefined ? 0 : Number(params.listStartOffset);
    const requested = params.maxListCount === undefined ? this.maxListCount : Number(params.maxListCount);
    const limit = Math.min(requested, this.maxListCount);
    const page = limit === 0 ? [] : contacts.slice(offset, offset + limit);
    const format = params.format === undefined ? 1 : Number(params.format);
    const filter = params.filter === undefined ? undefined : BigInt(params.filter);
    const body = utf8Encode(page.map((card) => serializeContact(card, { format, filter })).join(''));
    return this._response(OBEX_RESPONSE.SUCCESS, {
      NAME: clean,
      TYPE: 'x-bt/phonebook',
      APP_PARAMETERS: encodePbapAppParams({
        phonebookSize: total,
      }),
      ...(body.length ? { LENGTH: body.length } : {}),
      ...(body.length ? { BODY: body } : {}),
    });
  }
}

/**
 * Serialize one contact with the requested vCard version and filter.
 *
 * @param {VCard} card
 * @param {{format?: number, filter?: bigint|number}} [options]
 * @returns {string}
 */
export function serializeContact(card, options = {}) {
  const version = Number(options.format) === 0 ? '2.1' : '3.0';
  const filter = options.filter === undefined ? undefined : BigInt(options.filter);
  const copy = new VCard(version);
  let allowed = null;
  if (filter !== undefined) {
    allowed = new Set(['VERSION']);
    for (const [bit, name] of FILTER_PROPERTIES) {
      if ((filter & bit) !== 0n) allowed.add(name);
    }
  }
  for (const property of card.properties) {
    if (property.name === 'VERSION') continue;
    if (allowed && !allowed.has(property.name)) continue;
    copy.properties.push({
      group: property.group,
      name: property.name,
      params: Object.fromEntries(
        Object.entries(property.params).map(([key, values]) => [key, values.slice()]),
      ),
      value: property.value,
      line: 0,
    });
  }
  return copy.toString({ version, fold: false });
}

// --------------------------------------------------------------- client

/** @param {object} packet @returns {object} */
function requestPacket(packet) {
  return parseObexPacket(encodeObexPacket(packet));
}

/**
 * @param {{maxPacketSize?: number, connectionId?: number, features?: bigint|number}} [options]
 * @returns {object} CONNECT request packet
 */
export function pbapConnectRequest(options = {}) {
  return requestPacket({
    opcode: OBEX_OPCODE.CONNECT,
    maxPacketSize: options.maxPacketSize,
    headers: {
      TARGET: PBAP_UUID,
      ...(options.connectionId === undefined ? {} : { CONNECTION_ID: options.connectionId }),
      ...(options.features === undefined ? {} : {
        APP_PARAMETERS: encodePbapAppParams({ pbapSupportedFeatures: options.features }),
      }),
    },
  });
}

/**
 * @param {string} name file name in the current folder, or a full path
 * @param {{params?: object, connectionId?: number, body?: Uint8Array}} [options]
 * @returns {object} GET request packet
 */
export function pbapGetRequest(name, options = {}) {
  const headers = { NAME: name };
  if (options.connectionId !== undefined) headers.CONNECTION_ID = options.connectionId;
  if (options.params) headers.APP_PARAMETERS = encodePbapAppParams(options.params);
  return requestPacket({
    opcode: OBEX_OPCODE.GET,
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

/**
 * @param {string} [name] folder name; omit or pass '' for the root
 * @param {{flags?: number, constants?: number, connectionId?: number}} [options]
 * @returns {object} SETPATH request packet
 */
export function pbapSetPathRequest(name = '', options = {}) {
  return requestPacket({
    opcode: OBEX_OPCODE.SETPATH,
    flags: options.flags,
    constants: options.constants,
    headers: {
      ...(name ? { NAME: name } : {}),
      ...(options.connectionId === undefined ? {} : { CONNECTION_ID: options.connectionId }),
    },
  });
}

/** @param {{connectionId?: number}} [options] @returns {object} */
export function pbapDisconnectRequest(options = {}) {
  return requestPacket({
    opcode: OBEX_OPCODE.DISCONNECT,
    headers: options.connectionId === undefined ? {} : { CONNECTION_ID: options.connectionId },
  });
}

/**
 * Decode a PBAP response packet into its code, application parameters and
 * vCards.
 *
 * @param {object} packet
 * @returns {{code: number, ok: boolean, appParams: object, text: string, vcards: VCard[]}}
 */
export function pbapParseResponse(packet) {
  const appBytes = getObexHeader(packet, OBEX_HEADER.APP_PARAMETERS);
  const appParams = hasBytes(appBytes) ? decodePbapAppParams(appBytes) : { tags: {} };
  const text = utf8Decode(packet.body || new Uint8Array(0)).replace(/\0+$/, '');
  return {
    code: packet.code,
    ok: packet.code === OBEX_RESPONSE.SUCCESS || packet.code === OBEX_RESPONSE.CONTINUE,
    appParams,
    text,
    vcards: text.trim() ? parseVCards(text) : [],
  };
}
