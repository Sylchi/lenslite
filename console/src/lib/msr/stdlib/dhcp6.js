/**
 * Pure-JS DHCPv6 (RFC 8415) message codec, client state machine and server.
 *
 * Everything in this module is deterministic and in-memory: bytes in, bytes
 * out.  Time is supplied by the caller as a `now` argument (milliseconds), and
 * the client's `tick(now)` / `receive(bytes, now)` drive every state change.
 * There are no timers, sockets, ambient clocks or random numbers, and no
 * `node:*` imports.  The caller owns transport through `send(bytes, meta)`.
 *
 * Typical use:
 *
 *   const client = new Dhcp6Client({ send, duid, onStateChange });
 *   client.start(0);                       // Solicit
 *   client.receive(advertise, 100);        // collect Advertise(s)
 *   client.tick(200);                      // choose server -> Request
 *   client.receive(reply, 300);            // -> bound
 *   client.tick(400);                      // retransmit or lease expiry
 *
 *   const server = new Dhcp6Server({ duid, pool: '2001:db8::/64' });
 *   const reply = server.handleMessage(solicitBytes, 100);
 */

import {
  bytesEqual,
  bytesToHex,
  concatBytes,
  hexToBytes,
  toBytes,
  utf8Decode,
  utf8Encode,
} from './bytes.js';
import { formatIPv6, parseIPv6 } from './ip.js';
import './libm.js';

/** DHCPv6 message types (RFC 8415 section 7.3). */
export const MSG = Object.freeze({
  SOLICIT: 1,
  ADVERTISE: 2,
  REQUEST: 3,
  CONFIRM: 4,
  RENEW: 5,
  REBIND: 6,
  REPLY: 7,
  RELEASE: 8,
  DECLINE: 9,
  INFORMATION_REQUEST: 11,
  RELAY_FORW: 12,
  RELAY_REPL: 13,
});
export const MESSAGE_TYPE = MSG;

/** DHCPv6 option codes used by this module. */
export const OPT = Object.freeze({
  CLIENT_ID: 1,
  SERVER_ID: 2,
  IA_NA: 3,
  IA_TA: 4,
  IAADDR: 5,
  ORO: 6,
  PREFERENCE: 7,
  ELAPSED_TIME: 8,
  STATUS_CODE: 9,
  RELAY_MESSAGE: 12,
  DNS_SERVERS: 23,
  DOMAIN_LIST: 24,
  IA_PD: 25,
  IAPREFIX: 26,
  SOL_MAX_RT: 82,
  INF_MAX_RT: 83,
});
export const OPTION = OPT;

/** Status codes (RFC 8415 section 21.13). */
export const STATUS = Object.freeze({
  SUCCESS: 0,
  UNSPECFAIL: 1,
  NOADDRSAVAIL: 2,
  NOBINDING: 3,
  NOTONLINK: 4,
  USEMULTICAST: 5,
  NOPREFIXAVAIL: 6,
});
export const STATUS_CODE = STATUS;

/** DUID type codes, per the table in RFC 8415 section 11.1. */
export const DUID_TYPE = Object.freeze({ LLT: 1, EN: 2, LL: 3 });

/** Client states exposed as plain strings so they are easy to assert on. */
export const CLIENT_STATE = Object.freeze({
  IDLE: 'idle',
  SOLICIT: 'solicit',
  REQUEST: 'request',
  BOUND: 'bound',
  INFORMATION: 'information',
  INFORMATION_DONE: 'information-done',
  RENEW: 'renew',
  REBIND: 'rebind',
  RELEASE: 'release',
  FAILED: 'failed',
  EXPIRED: 'expired',
  CLOSED: 'closed',
});

/** Options a client asks for by default. */
export const DEFAULT_ORO = Object.freeze([
  OPT.DNS_SERVERS, OPT.DOMAIN_LIST, OPT.SOL_MAX_RT, OPT.INF_MAX_RT,
]);

const MESSAGE_NAMES = new Map([
  [MSG.SOLICIT, 'SOLICIT'],
  [MSG.ADVERTISE, 'ADVERTISE'],
  [MSG.REQUEST, 'REQUEST'],
  [MSG.CONFIRM, 'CONFIRM'],
  [MSG.RENEW, 'RENEW'],
  [MSG.REBIND, 'REBIND'],
  [MSG.REPLY, 'REPLY'],
  [MSG.RELEASE, 'RELEASE'],
  [MSG.DECLINE, 'DECLINE'],
  [MSG.INFORMATION_REQUEST, 'INFORMATION-REQUEST'],
  [MSG.RELAY_FORW, 'RELAY-FORW'],
  [MSG.RELAY_REPL, 'RELAY-REPL'],
]);
const DUID_NAMES = new Map([
  [DUID_TYPE.LLT, 'LLT'],
  [DUID_TYPE.EN, 'EN'],
  [DUID_TYPE.LL, 'LL'],
]);

/** All protocol errors, including malformed input, use this type. */
export class Dhcp6Error extends Error {
  /** @param {string} message @param {{offset?:number, code?:number}} [options] */
  constructor(message, options = {}) {
    super(message);
    this.name = 'Dhcp6Error';
    if (options.offset !== undefined) this.offset = options.offset;
    if (options.code !== undefined) this.code = options.code;
  }
}

/** @param {string} message @returns {never} */
function fail(message) {
  throw new Dhcp6Error(message);
}

/** @param {unknown} value @param {number} max @param {string} name */
function uint(value, max, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    fail(`${name} must be an integer in 0..${max}, got ${String(value)}`);
  }
  return n;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length @param {string} name */
function need(data, offset, length, name) {
  if (!Number.isInteger(offset) || offset < 0 || length < 0 ||
      offset + length > data.length) {
    fail(`${name} is truncated at offset ${offset}`, { offset });
  }
}

/** @param {Uint8Array} data @param {number} offset @param {string} [name] */
function readU16(data, offset, name = 'field') {
  need(data, offset, 2, name);
  return (data[offset] << 8) | data[offset + 1];
}

/** @param {Uint8Array} data @param {number} offset @param {string} [name] */
function readU32(data, offset, name = 'field') {
  need(data, offset, 4, name);
  return ((data[offset] * 0x1000000) + (data[offset + 1] << 16) +
    (data[offset + 2] << 8) + data[offset + 3]) >>> 0;
}

/** @param {Uint8Array} out @param {number} offset @param {number} value */
function writeU16(out, offset, value) {
  out[offset] = (value >>> 8) & 0xff;
  out[offset + 1] = value & 0xff;
}

/** @param {Uint8Array} out @param {number} offset @param {number} value */
function writeU32(out, offset, value) {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

/** @param {unknown} value @param {string} name @returns {Uint8Array} */
function ipv6Bytes(value, name) {
  if (typeof value === 'string') {
    try {
      return parseIPv6(value);
    } catch (error) {
      fail(`${name}: ${error && error.message ? error.message : String(error)}`);
    }
  }
  const bytes = toBytes(value);
  if (bytes.length !== 16) fail(`${name} must be 16 bytes, got ${bytes.length}`);
  return Uint8Array.from(bytes);
}

/** @param {unknown} value @returns {Uint8Array} */
function hardwareBytes(value) {
  if (typeof value === 'string') {
    try {
      const bytes = hexToBytes(value.replace(/[:-]/g, ''));
      if (!bytes.length) fail('hardware address must not be empty');
      return bytes;
    } catch (error) {
      if (error instanceof Dhcp6Error) throw error;
      fail(`invalid hardware address "${value}"`);
    }
  }
  const bytes = toBytes(value);
  if (!bytes.length) fail('hardware address must not be empty');
  return Uint8Array.from(bytes);
}

/** @param {unknown} value @returns {number} */
export function messageCode(value) {
  if (typeof value === 'number') {
    const code = uint(value, 0xff, 'message type');
    if (!MESSAGE_NAMES.has(code)) fail(`unknown DHCPv6 message type "${value}"`);
    return code;
  }
  const key = String(value).toUpperCase().replace(/-/g, '_');
  const code = MSG[key];
  if (typeof code !== 'number') fail(`unknown DHCPv6 message type "${value}"`);
  return code;
}

/** @param {number} code */
export function messageName(code) {
  return MESSAGE_NAMES.get(code) ?? `MESSAGE-${code}`;
}

/** @param {unknown} value @returns {Uint8Array} three-byte transaction id */
function transactionBytes(value) {
  if (typeof value === 'string' && /^[0-9a-fA-F]{6}$/.test(value)) {
    return hexToBytes(value);
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const bytes = toBytes(value);
    if (bytes.length !== 3) fail('transaction id must be 3 bytes');
    return Uint8Array.from(bytes);
  }
  if (Array.isArray(value)) {
    if (value.length !== 3) fail('transaction id must be 3 bytes');
    return Uint8Array.from(value.map((part) => uint(part, 0xff, 'transaction id byte')));
  }
  const n = uint(value, 0xffffff, 'transaction id');
  return Uint8Array.of((n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

// -------------------------------------------------------------- TLV options

/** @param {number} code @param {unknown} value */
export function encodeOption(code, value) {
  const id = uint(code, 0xffff, 'option code');
  const bytes = toBytes(value);
  if (bytes.length > 0xffff) fail(`option ${id} exceeds 65535 bytes`);
  const out = new Uint8Array(4 + bytes.length);
  writeU16(out, 0, id);
  writeU16(out, 2, bytes.length);
  out.set(bytes, 4);
  return out;
}

/**
 * Decode one option header and value.
 * @param {Uint8Array} data @param {number} offset @param {number} [end]
 */
export function parseOption(data, offset, end = data.length) {
  need(data, offset, 4, 'DHCPv6 option header');
  if (offset + 4 > end) fail('DHCPv6 option header is truncated', { offset });
  const code = readU16(data, offset, 'DHCPv6 option code');
  const length = readU16(data, offset + 2, 'DHCPv6 option length');
  const start = offset + 4;
  if (start + length > end) {
    fail(`DHCPv6 option ${code} value is truncated at offset ${start}`, { offset: start });
  }
  return { code, value: data.slice(start, start + length), next: start + length };
}

/**
 * Encode a Map<number, bytes>, [code, value] pairs, or {code, value} objects.
 * An array keeps repeated option codes; a Map cannot represent duplicates.
 * @param {Map<number,unknown>|Array<{code:number,value:unknown}|Array<number|unknown>>|object} options
 */
export function buildOptions(options) {
  if (options == null) return new Uint8Array(0);
  const parts = [];
  if (options instanceof Map) {
    for (const [code, value] of options) parts.push(encodeOption(code, value));
  } else if (Array.isArray(options)) {
    for (const entry of options) {
      if (Array.isArray(entry)) {
        if (entry.length !== 2) fail('option pair must be [code, value]');
        parts.push(encodeOption(entry[0], entry[1]));
      } else if (entry && typeof entry === 'object') {
        parts.push(encodeOption(entry.code, entry.value));
      } else {
        fail('option entry must be [code, value] or {code, value}');
      }
    }
  } else if (typeof options === 'object') {
    for (const [key, value] of Object.entries(options)) {
      parts.push(encodeOption(Number(key), value));
    }
  } else {
    fail('options must be a Map, an array or an object');
  }
  return concatBytes(...parts);
}

/** Parse a TLV run into both the indexed Map and the ordered, duplicate-safe list. */
function scanOptions(data, start, stop) {
  const options = new Map();
  const optionList = [];
  let offset = start;
  while (offset < stop) {
    const option = parseOption(data, offset, stop);
    options.set(option.code, option.value);
    optionList.push({ code: option.code, value: option.value });
    offset = option.next;
  }
  return { options, optionList };
}

/**
 * Parse a run of TLV options into a Map (last occurrence of a code wins).
 * @param {Uint8Array|ArrayBuffer|number[]} input
 * @param {number} [start] @param {number} [end]
 * @returns {Map<number, Uint8Array>}
 */
export function parseOptions(input, start = 0, end) {
  const data = toBytes(input);
  const stop = end === undefined ? data.length : end;
  uint(start, data.length, 'options start');
  uint(stop, data.length, 'options end');
  if (stop < start) fail('options end is before options start');
  return scanOptions(data, start, stop).options;
}

/** Parse the options nested inside a container such as IA_NA or IAADDR. */
export function nestedOptions(value) {
  return parseOptions(value);
}
export const parseNestedOptions = nestedOptions;

/** Iterate options in wire order: `fn(value, code, options)`. */
export function forEachOption(options, fn) {
  if (typeof fn !== 'function') fail('forEachOption requires a callback');
  if (options instanceof Map) {
    for (const [code, value] of options) fn(value, code, options);
    return;
  }
  for (const entry of optionsToArray(options)) fn(entry.value, entry.code, options);
}

/** @param {unknown} options @returns {Array<{code:number,value:Uint8Array}>} */
function optionsToArray(options) {
  if (options == null) return [];
  if (Array.isArray(options)) {
    return options.map((entry) => {
      if (Array.isArray(entry)) {
        if (entry.length !== 2) fail('option pair must be [code, value]');
        return { code: uint(entry[0], 0xffff, 'option code'), value: toBytes(entry[1]) };
      }
      if (entry && typeof entry === 'object') {
        return {
          code: uint(entry.code, 0xffff, 'option code'),
          value: toBytes(entry.value),
        };
      }
      fail('option entry must be [code, value] or {code, value}');
    });
  }
  if (options instanceof Map) {
    return [...options].map(([code, value]) => ({
      code: uint(code, 0xffff, 'option code'), value: toBytes(value),
    }));
  }
  if (typeof options === 'object' && Array.isArray(options.optionList)) {
    return options.optionList.map((entry) => ({
      code: uint(entry.code, 0xffff, 'option code'), value: toBytes(entry.value),
    }));
  }
  if (typeof options === 'object') {
    return Object.entries(options).map(([key, value]) => ({
      code: uint(Number(key), 0xffff, 'option code'), value: toBytes(value),
    }));
  }
  fail('options must be a Map, an array or an object');
}

/** @param {Array<{code:number,value:Uint8Array}>} list */
function statusFromList(list) {
  for (const entry of list) {
    if (entry.code === OPT.STATUS_CODE) return decodeStatusCode(entry.value);
  }
  return null;
}

// -------------------------------------------------------------------- DUIDs

/**
 * Build a DUID-LL, DUID-LLT or DUID-EN.  Time and identifiers are supplied by
 * the caller; this module never reads a clock.
 *
 * @param {{type:number|string, hwAddr?:unknown, hwType?:number, time?:number,
 *          enterpriseNumber?:number, identifier?:unknown}} options
 */
export function makeDuid(options = {}) {
  if (!options || typeof options !== 'object') fail('makeDuid requires an options object');
  const rawType = options.type ?? DUID_TYPE.LL;
  const type = typeof rawType === 'string'
    ? (DUID_TYPE[rawType.toUpperCase()] ?? fail(`unknown DUID type "${rawType}"`))
    : uint(rawType, 0xffff, 'DUID type');

  if (type === DUID_TYPE.LL || type === DUID_TYPE.LLT) {
    const hwType = uint(options.hwType ?? 1, 0xffff, 'hardware type');
    const hwAddr = hardwareBytes(options.hwAddr ?? options.address);
    const prefix = type === DUID_TYPE.LL ? 4 : 8;
    const out = new Uint8Array(prefix + hwAddr.length);
    writeU16(out, 0, type);
    writeU16(out, 2, hwType);
    if (type === DUID_TYPE.LLT) {
      writeU32(out, 4, uint(options.time ?? 0, 0xffffffff, 'DUID time'));
    }
    out.set(hwAddr, prefix);
    return validateDuid(out);
  }
  if (type === DUID_TYPE.EN) {
    const enterprise = uint(options.enterpriseNumber, 0xffffffff, 'enterprise number');
    const identifier = hardwareBytes(options.identifier);
    const out = new Uint8Array(6 + identifier.length);
    writeU16(out, 0, type);
    writeU32(out, 2, enterprise);
    out.set(identifier, 6);
    return validateDuid(out);
  }
  fail(`unsupported DUID type ${type}`);
}

/** @param {Uint8Array} duid */
function validateDuid(duid) {
  if (duid.length < 3 || duid.length > 130) {
    fail('DUID identifier must be 1..128 bytes after the type field');
  }
  return duid;
}

export const encodeDuid = makeDuid;

/** @param {unknown} value @returns {Uint8Array} */
function duidBytes(value) {
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array) &&
      !ArrayBuffer.isView(value) && !Array.isArray(value) && 'type' in value) {
    return makeDuid(value);
  }
  if (typeof value === 'string' && !/^[0-9a-fA-F]+$/.test(value.replace(/[:-]/g, ''))) {
    return makeDuid({ type: value });
  }
  const bytes = toBytes(value);
  return validateDuid(Uint8Array.from(bytes));
}

/** @param {unknown} hwAddr @param {number} [hwType] */
export function duidLL(hwAddr, hwType = 1) {
  return makeDuid({ type: DUID_TYPE.LL, hwType, hwAddr });
}

/** @param {unknown} hwAddr @param {number} [time] @param {number} [hwType] */
export function duidLLT(hwAddr, time = 0, hwType = 1) {
  return makeDuid({ type: DUID_TYPE.LLT, hwType, time, hwAddr });
}

/** @param {number} enterpriseNumber @param {unknown} identifier */
export function duidEN(enterpriseNumber, identifier) {
  return makeDuid({ type: DUID_TYPE.EN, enterpriseNumber, identifier });
}

/** @param {unknown} value */
export function parseDuid(value) {
  const data = toBytes(value);
  need(data, 0, 2, 'DUID');
  if (data.length > 130) fail('DUID identifier exceeds 128 bytes');
  const type = readU16(data, 0, 'DUID type');
  const result = {
    type,
    typeName: DUID_NAMES.get(type) ?? `DUID-${type}`,
    identifier: data.slice(2),
    bytes: data,
  };
  if (type === DUID_TYPE.LLT) {
    need(data, 2, 6, 'DUID-LLT');
    result.hwType = readU16(data, 2, 'DUID-LLT hardware type');
    result.time = readU32(data, 4, 'DUID-LLT time');
    result.hwAddr = data.slice(8);
    if (!result.hwAddr.length) fail('DUID-LLT hardware address is empty');
  } else if (type === DUID_TYPE.LL) {
    need(data, 2, 4, 'DUID-LL');
    result.hwType = readU16(data, 2, 'DUID-LL hardware type');
    result.hwAddr = data.slice(4);
    if (!result.hwAddr.length) fail('DUID-LL hardware address is empty');
  } else if (type === DUID_TYPE.EN) {
    need(data, 2, 6, 'DUID-EN');
    result.enterpriseNumber = readU32(data, 2, 'DUID-EN enterprise number');
    result.identifier = data.slice(6);
    if (!result.identifier.length) fail('DUID-EN identifier is empty');
  } else if (data.length === 2) {
    fail('DUID identifier is empty');
  }
  return result;
}

// -------------------------------------------------------- typed option values

/** @param {{iaid:number,t1?:number,t2?:number,addresses?:Array<object>,status?:object|number,options?:unknown}} ia */
export function encodeIaNa(ia) {
  if (!ia || typeof ia !== 'object') fail('IA_NA must be an object');
  const head = new Uint8Array(12);
  writeU32(head, 0, uint(ia.iaid ?? 0, 0xffffffff, 'IAID'));
  writeU32(head, 4, uint(ia.t1 ?? 0, 0xffffffff, 'T1'));
  writeU32(head, 8, uint(ia.t2 ?? 0, 0xffffffff, 'T2'));
  const nested = optionsToArray(ia.options);
  for (const address of ia.addresses ?? []) {
    nested.push({ code: OPT.IAADDR, value: encodeIaAddr(address) });
  }
  if (ia.status !== undefined) {
    nested.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(ia.status) });
  }
  return concatBytes(head, buildOptions(nested));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeIaNa(value) {
  const data = toBytes(value);
  need(data, 0, 12, 'IA_NA');
  const parsed = scanOptions(data, 12, data.length);
  const optionList = parsed.optionList;
  const addresses = optionList
    .filter((entry) => entry.code === OPT.IAADDR)
    .map((entry) => decodeIaAddr(entry.value));
  return {
    iaid: readU32(data, 0, 'IA_NA IAID'),
    t1: readU32(data, 4, 'IA_NA T1'),
    t2: readU32(data, 8, 'IA_NA T2'),
    addresses,
    status: statusFromList(optionList),
    options: parsed.options,
    optionList,
  };
}

/** @param {{address:unknown,preferredLifetime?:number,validLifetime?:number,status?:object|number,options?:unknown}} addr */
export function encodeIaAddr(addr) {
  if (!addr || typeof addr !== 'object') fail('IA Address must be an object');
  const out = new Uint8Array(24);
  out.set(ipv6Bytes(addr.address ?? addr.ip, 'IA Address address'), 0);
  writeU32(out, 16, uint(addr.preferredLifetime ?? 0, 0xffffffff, 'preferred lifetime'));
  writeU32(out, 20, uint(addr.validLifetime ?? 0, 0xffffffff, 'valid lifetime'));
  const nested = optionsToArray(addr.options);
  if (addr.status !== undefined) {
    nested.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(addr.status) });
  }
  return concatBytes(out, buildOptions(nested));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeIaAddr(value) {
  const data = toBytes(value);
  need(data, 0, 24, 'IA Address');
  const parsed = scanOptions(data, 24, data.length);
  const optionList = parsed.optionList;
  const bytes = data.slice(0, 16);
  return {
    address: formatIPv6(bytes),
    addressBytes: bytes,
    preferredLifetime: readU32(data, 16, 'IA Address preferred lifetime'),
    validLifetime: readU32(data, 20, 'IA Address valid lifetime'),
    status: statusFromList(optionList),
    options: parsed.options,
    optionList,
  };
}

/** @param {{iaid:number,addresses?:Array<object>,status?:object|number,options?:unknown}} ia */
export function encodeIaTa(ia) {
  if (!ia || typeof ia !== 'object') fail('IA_TA must be an object');
  const head = new Uint8Array(4);
  writeU32(head, 0, uint(ia.iaid ?? 0, 0xffffffff, 'IAID'));
  const nested = optionsToArray(ia.options);
  for (const address of ia.addresses ?? []) {
    nested.push({ code: OPT.IAADDR, value: encodeIaAddr(address) });
  }
  if (ia.status !== undefined) {
    nested.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(ia.status) });
  }
  return concatBytes(head, buildOptions(nested));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeIaTa(value) {
  const data = toBytes(value);
  need(data, 0, 4, 'IA_TA');
  const parsed = scanOptions(data, 4, data.length);
  const optionList = parsed.optionList;
  return {
    iaid: readU32(data, 0, 'IA_TA IAID'),
    addresses: optionList
      .filter((entry) => entry.code === OPT.IAADDR)
      .map((entry) => decodeIaAddr(entry.value)),
    status: statusFromList(optionList),
    options: parsed.options,
    optionList,
  };
}

/**
 * Encode IA_PD. A prefix is a string `"2001:db8:1::/64"`, or an object with
 * `prefix` plus `prefixLength` and optional lifetimes.
 * @param {{iaid:number,t1?:number,t2?:number,prefixes?:Array<object>,status?:object|number,options?:unknown}} ia
 */
export function encodeIaPd(ia) {
  if (!ia || typeof ia !== 'object') fail('IA_PD must be an object');
  const head = new Uint8Array(12);
  writeU32(head, 0, uint(ia.iaid ?? 0, 0xffffffff, 'IAID'));
  writeU32(head, 4, uint(ia.t1 ?? 0, 0xffffffff, 'T1'));
  writeU32(head, 8, uint(ia.t2 ?? 0, 0xffffffff, 'T2'));
  const nested = optionsToArray(ia.options);
  for (const prefix of ia.prefixes ?? []) {
    nested.push({ code: OPT.IAPREFIX, value: encodeIaPrefix(prefix) });
  }
  if (ia.status !== undefined) {
    nested.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(ia.status) });
  }
  return concatBytes(head, buildOptions(nested));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeIaPd(value) {
  const data = toBytes(value);
  need(data, 0, 12, 'IA_PD');
  const parsed = scanOptions(data, 12, data.length);
  const optionList = parsed.optionList;
  return {
    iaid: readU32(data, 0, 'IA_PD IAID'),
    t1: readU32(data, 4, 'IA_PD T1'),
    t2: readU32(data, 8, 'IA_PD T2'),
    prefixes: optionList
      .filter((entry) => entry.code === OPT.IAPREFIX)
      .map((entry) => decodeIaPrefix(entry.value)),
    status: statusFromList(optionList),
    options: parsed.options,
    optionList,
  };
}

/** @param {object|string} prefix */
export function encodeIaPrefix(prefix) {
  let address;
  let length;
  let preferredLifetime;
  let validLifetime;
  let nested;
  if (typeof prefix === 'string') {
    const slash = prefix.lastIndexOf('/');
    if (slash < 0) fail(`IA Prefix must be a CIDR string, got "${prefix}"`);
    address = ipv6Bytes(prefix.slice(0, slash), 'IA Prefix address');
    length = Number(prefix.slice(slash + 1));
    preferredLifetime = 0;
    validLifetime = 0;
    nested = [];
  } else if (prefix && typeof prefix === 'object') {
    let text = prefix.prefix ?? prefix.address ?? '::';
    if (typeof text === 'string' && text.includes('/')) {
      text = text.slice(0, text.lastIndexOf('/'));
    }
    address = ipv6Bytes(text, 'IA Prefix address');
    length = prefix.prefixLength;
    if (length === undefined && typeof (prefix.prefix ?? prefix.address) === 'string' &&
        String(prefix.prefix ?? prefix.address).includes('/')) {
      const raw = String(prefix.prefix ?? prefix.address);
      length = Number(raw.slice(raw.lastIndexOf('/') + 1));
    }
    preferredLifetime = prefix.preferredLifetime ?? 0;
    validLifetime = prefix.validLifetime ?? 0;
    nested = optionsToArray(prefix.options);
  } else {
    fail('IA Prefix must be a string or an object');
  }
  length = uint(length, 128, 'prefix length');
  const out = new Uint8Array(25);
  writeU32(out, 0, uint(preferredLifetime, 0xffffffff, 'preferred lifetime'));
  writeU32(out, 4, uint(validLifetime, 0xffffffff, 'valid lifetime'));
  out[8] = length;
  out.set(address, 9);
  if (prefix && typeof prefix === 'object' && prefix.status !== undefined) {
    nested.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(prefix.status) });
  }
  return concatBytes(out, buildOptions(nested));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeIaPrefix(value) {
  const data = toBytes(value);
  need(data, 0, 25, 'IA Prefix');
  const prefixLength = data[8];
  if (prefixLength > 128) fail('IA Prefix length exceeds 128 bits');
  const prefixBytes = data.slice(9, 25);
  const parsed = scanOptions(data, 25, data.length);
  const optionList = parsed.optionList;
  return {
    prefix: `${formatIPv6(prefixBytes)}/${prefixLength}`,
    prefixLength,
    prefixBytes,
    preferredLifetime: readU32(data, 0, 'IA Prefix preferred lifetime'),
    validLifetime: readU32(data, 4, 'IA Prefix valid lifetime'),
    status: statusFromList(optionList),
    options: parsed.options,
    optionList,
  };
}

/** @param {Array<number>} codes */
export function encodeOro(codes) {
  if (!Array.isArray(codes)) fail('ORO must be an array of option codes');
  const out = new Uint8Array(codes.length * 2);
  for (let i = 0; i < codes.length; i++) {
    writeU16(out, i * 2, uint(codes[i], 0xffff, 'ORO option code'));
  }
  return out;
}

/** @param {Uint8Array|ArrayBuffer|number[]} value @returns {number[]} */
export function decodeOro(value) {
  const data = toBytes(value);
  if (data.length % 2 !== 0) fail('ORO length is not a multiple of 2');
  const codes = [];
  for (let i = 0; i < data.length; i += 2) codes.push(readU16(data, i, 'ORO option code'));
  return codes;
}

/** @param {number} value */
export function encodePreference(value) {
  return Uint8Array.of(uint(value, 0xff, 'preference'));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodePreference(value) {
  const data = toBytes(value);
  if (data.length !== 1) fail(`preference must be 1 byte, got ${data.length}`);
  return data[0];
}

/** Milliseconds to the 1/100-second field used by the Elapsed Time option. */
export function encodeElapsedTime(ms) {
  const hundredths = Math.max(0, Math.min(65534, Math.round(Number(ms) / 10)));
  if (!Number.isFinite(hundredths)) fail('elapsed time must be a finite number');
  const out = new Uint8Array(2);
  writeU16(out, 0, hundredths);
  return out;
}

/** @returns {number|null} milliseconds, or null for the "unknown" value */
export function decodeElapsedTime(value) {
  const data = toBytes(value);
  if (data.length !== 2) fail(`elapsed time must be 2 bytes, got ${data.length}`);
  const hundredths = readU16(data, 0, 'elapsed time');
  return hundredths === 0xffff ? null : hundredths * 10;
}

/** @param {number|{status:number,message?:string}} status */
export function encodeStatusCode(status) {
  let code;
  let message;
  if (typeof status === 'number') {
    code = status;
    message = '';
  } else if (status && typeof status === 'object') {
    code = status.status ?? status.code ?? 0;
    message = status.message ?? '';
  } else {
    fail('status must be a code or a {status, message} object');
  }
  const text = utf8Encode(String(message));
  const out = new Uint8Array(2 + text.length);
  writeU16(out, 0, uint(code, 0xffff, 'status code'));
  out.set(text, 2);
  return out;
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeStatusCode(value) {
  const data = toBytes(value);
  need(data, 0, 2, 'Status Code');
  return {
    status: readU16(data, 0, 'status code'),
    message: utf8Decode(data.subarray(2)),
  };
}

/** @param {Array<string|Uint8Array>} list */
export function encodeDnsServers(list) {
  if (!Array.isArray(list)) fail('DNS server list must be an array');
  const parts = list.map((address) => ipv6Bytes(address, 'DNS server address'));
  return concatBytes(...parts);
}

/** @param {Uint8Array|ArrayBuffer|number[]} value @returns {string[]} */
export function decodeDnsServers(value) {
  const data = toBytes(value);
  if (data.length % 16 !== 0) {
    fail(`DNS servers option length ${data.length} is not a multiple of 16`);
  }
  const out = [];
  for (let i = 0; i < data.length; i += 16) out.push(formatIPv6(data.slice(i, i + 16)));
  return out;
}

/**
 * Encode DNS-style labels (RFC 1035 presentation form without compression).
 * @param {Array<string>} names
 */
export function encodeDomainSearchList(names) {
  if (!Array.isArray(names)) fail('domain search list must be an array');
  const parts = [];
  for (const name of names) {
    const text = String(name);
    if (text === '' || text === '.') {
      parts.push(Uint8Array.of(0));
      continue;
    }
    const labels = text.replace(/\.$/, '').split('.');
    const encoded = [];
    for (const label of labels) {
      const bytes = utf8Encode(label);
      if (bytes.length === 0 || bytes.length > 63) {
        fail(`domain label "${label}" must be 1..63 bytes`);
      }
      encoded.push(Uint8Array.of(bytes.length), bytes);
    }
    encoded.push(Uint8Array.of(0));
    parts.push(concatBytes(...encoded));
  }
  return concatBytes(...parts);
}

/** @param {Uint8Array|ArrayBuffer|number[]} value @returns {string[]} */
export function decodeDomainSearchList(value) {
  const data = toBytes(value);
  const names = [];
  let offset = 0;
  while (offset < data.length) {
    const labels = [];
    for (;;) {
      if (offset >= data.length) fail('domain search list name is truncated');
      const length = data[offset++];
      if (length === 0) break;
      if ((length & 0xc0) !== 0) fail('domain search list compression is not supported');
      if (length > 63) fail('domain search list label exceeds 63 bytes');
      if (offset + length > data.length) fail('domain search list label is truncated');
      labels.push(utf8Decode(data.subarray(offset, offset + length)));
      offset += length;
    }
    names.push(labels.join('.'));
  }
  return names;
}

/** @param {number} seconds */
export function encodeMaxRt(seconds) {
  const out = new Uint8Array(4);
  writeU32(out, 0, uint(seconds, 0xffffffff, 'maximum retry time'));
  return out;
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeMaxRt(value) {
  const data = toBytes(value);
  need(data, 0, 4, 'maximum retry time');
  return readU32(data, 0, 'maximum retry time');
}

/** @param {Uint8Array|ArrayBuffer|number[]|object} inner */
export function encodeRelayMessage(inner) {
  if (inner !== null && typeof inner === 'object' && !(inner instanceof Uint8Array) &&
      !ArrayBuffer.isView(inner) && !Array.isArray(inner) && 'type' in inner) {
    return buildMessage(inner);
  }
  return Uint8Array.from(toBytes(inner));
}

/** @param {Uint8Array|ArrayBuffer|number[]} value */
export function decodeRelayMessage(value) {
  return parseMessage(value);
}

// ------------------------------------------------------------- message codec

/** Typed convenience fields are appended to the raw `options` field. */
function messageOptions(message) {
  const entries = optionsToArray(message.options);
  /** @param {number} code @param {unknown} value */
  const push = (code, value) => {
    if (value !== undefined && value !== null) entries.push({ code, value: toBytes(value) });
  };
  push(OPT.CLIENT_ID, message.clientId !== undefined
    ? duidBytes(message.clientId) : undefined);
  push(OPT.SERVER_ID, message.serverId !== undefined
    ? duidBytes(message.serverId) : undefined);
  if (message.iaNa !== undefined) {
    const list = Array.isArray(message.iaNa) ? message.iaNa : [message.iaNa];
    for (const ia of list) push(OPT.IA_NA, encodeIaNa(ia));
  }
  if (message.iaTa !== undefined) {
    const list = Array.isArray(message.iaTa) ? message.iaTa : [message.iaTa];
    for (const ia of list) push(OPT.IA_TA, encodeIaTa(ia));
  }
  if (message.iaPd !== undefined) {
    const list = Array.isArray(message.iaPd) ? message.iaPd : [message.iaPd];
    for (const ia of list) push(OPT.IA_PD, encodeIaPd(ia));
  }
  push(OPT.ORO, message.oro !== undefined ? encodeOro(message.oro) : undefined);
  push(OPT.PREFERENCE, message.preference !== undefined
    ? encodePreference(message.preference) : undefined);
  push(OPT.ELAPSED_TIME, message.elapsedTime !== undefined
    ? encodeElapsedTime(message.elapsedTime) : undefined);
  push(OPT.STATUS_CODE, message.status !== undefined
    ? encodeStatusCode(message.status) : undefined);
  push(OPT.RELAY_MESSAGE, message.relayMessage !== undefined
    ? encodeRelayMessage(message.relayMessage) : undefined);
  push(OPT.DNS_SERVERS, message.dnsServers !== undefined
    ? encodeDnsServers(message.dnsServers) : undefined);
  push(OPT.DOMAIN_LIST, message.domainSearchList !== undefined
    ? encodeDomainSearchList(message.domainSearchList) : undefined);
  push(OPT.SOL_MAX_RT, message.solMaxRt !== undefined
    ? encodeMaxRt(message.solMaxRt) : undefined);
  push(OPT.INF_MAX_RT, message.infMaxRt !== undefined
    ? encodeMaxRt(message.infMaxRt) : undefined);
  return entries;
}

/**
 * Build a message. Normal messages use the 4-byte header (msg-type plus a
 * 3-byte transaction id); RELAY-FORW and RELAY-REPL use the 34-byte relay
 * header from RFC 8415 section 9 with `hopCount`, `linkAddress` and
 * `peerAddress`.
 *
 * @param {object} message
 */
export function buildMessage(message) {
  if (!message || typeof message !== 'object') fail('buildMessage requires a message object');
  const type = messageCode(message.type);
  const options = buildOptions(messageOptions(message));
  if (type === MSG.RELAY_FORW || type === MSG.RELAY_REPL) {
    const head = new Uint8Array(34);
    head[0] = type;
    head[1] = uint(message.hopCount ?? 0, 0xff, 'hop count');
    head.set(ipv6Bytes(message.linkAddress ?? '::', 'link address'), 2);
    head.set(ipv6Bytes(message.peerAddress ?? '::', 'peer address'), 18);
    return concatBytes(head, options);
  }
  const head = new Uint8Array(4);
  head[0] = type;
  head.set(transactionBytes(message.transactionId ?? 0), 1);
  return concatBytes(head, options);
}

/** Short aliases for the message codec. */
export const build = buildMessage;
export const parse = parseMessage;

/**
 * Parse a message. `options` is a `Map<number, Uint8Array>`; `optionList`
 * preserves wire order and repeated codes.
 *
 * @param {Uint8Array|ArrayBuffer|number[]} input
 */
export function parseMessage(input) {
  const data = toBytes(input);
  if (data.length < 4) fail('DHCPv6 message is shorter than the 4-byte header');
  const type = data[0];
  const result = {
    type,
    typeName: messageName(type),
    options: new Map(),
    optionList: [],
    raw: data,
  };
  let offset = 4;
  if (type === MSG.RELAY_FORW || type === MSG.RELAY_REPL) {
    if (data.length < 34) fail('DHCPv6 relay message is shorter than the 34-byte relay header');
    result.hopCount = data[1];
    result.linkAddress = data.slice(2, 18);
    result.linkAddressText = formatIPv6(result.linkAddress);
    result.peerAddress = data.slice(18, 34);
    result.peerAddressText = formatIPv6(result.peerAddress);
    offset = 34;
  } else {
    result.transactionId = ((data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
    result.transactionIdBytes = data.slice(1, 4);
  }
  const parsed = scanOptions(data, offset, data.length);
  result.options = parsed.options;
  result.optionList = parsed.optionList;
  return result;
}

// ------------------------------------------------------------ client machine

const DEFAULT_RETRANSMISSION = Object.freeze({
  solicit: Object.freeze({ initial: 1000, max: 120000, retries: 10, advertiseWait: 100 }),
  request: Object.freeze({ initial: 1000, max: 30000, retries: 10 }),
  renew: Object.freeze({ initial: 10000, max: 600000, retries: 10 }),
  rebind: Object.freeze({ initial: 10000, max: 600000, retries: 10 }),
  information: Object.freeze({ initial: 1000, max: 3600000, retries: 10 }),
  release: Object.freeze({ initial: 1000, max: 30000, retries: 3 }),
});

const STATE_CONFIG = Object.freeze({
  [CLIENT_STATE.SOLICIT]: 'solicit',
  [CLIENT_STATE.REQUEST]: 'request',
  [CLIENT_STATE.RENEW]: 'renew',
  [CLIENT_STATE.REBIND]: 'rebind',
  [CLIENT_STATE.INFORMATION]: 'information',
  [CLIENT_STATE.RELEASE]: 'release',
});

/** @param {Uint8Array} a @param {Uint8Array} b @returns {number} */
function compareBytes(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** Deterministic SARR / stateless / renew / rebind / release client. */
export class Dhcp6Client {
  /**
   * @param {{send:(bytes:Uint8Array, meta:object)=>void, duid:unknown,
   *          iaid?:number, pdIaid?:number, requestPrefixes?:number,
   *          oro?:number[], now?:number, transactionId?:number,
   *          retransmission?:object, onStateChange?:Function}} options
   */
  constructor(options = {}) {
    if (!options || typeof options.send !== 'function') {
      fail('Dhcp6Client requires a send(bytes, meta) function');
    }
    this.send = options.send;
    this.duid = duidBytes(options.duid);
    this.iaid = uint(options.iaid ?? 1, 0xffffffff, 'IAID');
    this.pdIaid = uint(options.pdIaid ?? 2, 0xffffffff, 'PD IAID');
    this.requestPrefixes = uint(options.requestPrefixes ?? 0, 0xffffffff, 'requestPrefixes');
    this.oro = (options.oro ?? DEFAULT_ORO).map((code) => uint(code, 0xffff, 'ORO code'));
    this.onStateChange = options.onStateChange ?? null;
    this.now = options.now ?? 0;
    this._txCounter = uint(options.transactionId ?? 0, 0xffffff, 'transaction id');

    this.retransmission = {};
    for (const [key, value] of Object.entries(DEFAULT_RETRANSMISSION)) {
      this.retransmission[key] = { ...value };
    }
    const custom = options.retransmission ?? {};
    const global = {};
    for (const key of ['initial', 'max', 'retries']) {
      if (custom[key] !== undefined) global[key] = custom[key];
    }
    if (Object.keys(global).length) {
      for (const config of Object.values(this.retransmission)) Object.assign(config, global);
    }
    for (const [key, value] of Object.entries(custom)) {
      if (this.retransmission[key]) Object.assign(this.retransmission[key], value);
    }

    this.state = CLIENT_STATE.IDLE;
    this.transactionId = null;
    this.transactionStart = this.now;
    this.attempt = 0;
    this.timeout = 0;
    this.nextTransmitAt = null;
    this.currentType = null;
    this.currentFactory = null;
    this.currentBytes = null;
    this.advertisements = [];
    this.advertiseDeadline = null;
    this.serverId = null;
    this.addresses = [];
    this.prefixes = [];
    this.dnsServers = [];
    this.domainSearchList = [];
    this.lease = null;
    this.status = { status: STATUS.SUCCESS, message: '' };
    this.failure = null;
    this.events = [];
    this.stats = { sent: 0, received: 0, retransmits: 0 };
  }

  /** @param {string} state @param {object} [extra] */
  _emit(extra = {}) {
    this.events.push({ state: this.state, now: this.now, ...extra });
    if (this.onStateChange) {
      this.onStateChange(this.state, { now: this.now, client: this, ...extra });
    }
  }

  /** @param {string} state */
  _configKey(state) {
    return STATE_CONFIG[state] ?? 'request';
  }

  /**
   * Start a new transaction and send the first message. All scheduling state
   * is set before `send`, so a transport that replies synchronously is safe.
   */
  _transmit(type, state, now, factory) {
    this.now = now;
    this.transactionId = (this._txCounter = (this._txCounter + 1) & 0xffffff);
    this.transactionStart = now;
    this.state = state;
    this.attempt = 0;
    this.timeout = this.retransmission[this._configKey(state)].initial;
    this.currentType = type;
    this.currentFactory = factory;
    this.currentBytes = factory(0);
    this.advertiseDeadline = null;
    this.nextTransmitAt = now + this.timeout;
    this.stats.sent++;
    this._emit({ type });
    this.send(this.currentBytes, {
      type, state, attempt: 0, now, transactionId: this.transactionId, duid: this.duid,
    });
  }

  /** Begin the four-message Solicit/Advertise/Request/Reply exchange. */
  start(now = this.now) {
    this.advertisements = [];
    this.addresses = [];
    this.prefixes = [];
    this.serverId = null;
    this.lease = null;
    this.status = { status: STATUS.SUCCESS, message: '' };
    this.failure = null;
    const factory = (elapsed) => {
      const options = [
        { code: OPT.CLIENT_ID, value: this.duid },
        { code: OPTION.ORO, value: encodeOro(this.oro) },
        { code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) },
        { code: OPT.IA_NA, value: encodeIaNa({ iaid: this.iaid, t1: 0, t2: 0 }) },
      ];
      if (this.requestPrefixes > 0) {
        const hints = [];
        for (let i = 0; i < this.requestPrefixes; i++) {
          hints.push({ prefix: '::', prefixLength: 0, preferredLifetime: 0, validLifetime: 0 });
        }
        options.push({
          code: OPT.IA_PD,
          value: encodeIaPd({ iaid: this.pdIaid, t1: 0, t2: 0, prefixes: hints }),
        });
      }
      return buildMessage({ type: MSG.SOLICIT, transactionId: this.transactionId, options });
    };
    this._transmit(MSG.SOLICIT, CLIENT_STATE.SOLICIT, now, factory);
  }

  /** Stateless INFORMATION-REQUEST (no address or prefix assignment). */
  requestInformation(now = this.now) {
    const factory = (elapsed) => buildMessage({
      type: MSG.INFORMATION_REQUEST,
      transactionId: this.transactionId,
      options: [
        { code: OPT.CLIENT_ID, value: this.duid },
        { code: OPT.ORO, value: encodeOro(this.oro) },
        { code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) },
      ],
    });
    this._transmit(MSG.INFORMATION_REQUEST, CLIENT_STATE.INFORMATION, now, factory);
  }

  /** IA options carrying the leases we currently hold. */
  _leaseOptions(now) {
    const remaining = this.lease && this.lease.expiresAt !== Infinity
      ? Math.max(0, Math.ceil((this.lease.expiresAt - now) / 1000))
      : (this.lease ? 0xffffffff : 0);
    const options = [{
      code: OPT.IA_NA,
      value: encodeIaNa({
        iaid: this.iaid,
        t1: this.lease && this.lease.t1 !== null ? this.lease.t1 : 0,
        t2: this.lease && this.lease.t2 !== null ? this.lease.t2 : 0,
        addresses: this.addresses.map((addr) => ({
          address: addr.address,
          preferredLifetime: Math.min(addr.preferredLifetime, remaining),
          validLifetime: Math.min(addr.validLifetime, remaining),
        })),
      }),
    }];
    if (this.prefixes.length) {
      options.push({
        code: OPT.IA_PD,
        value: encodeIaPd({
          iaid: this.pdIaid,
          t1: this.lease && this.lease.t1 !== null ? this.lease.t1 : 0,
          t2: this.lease && this.lease.t2 !== null ? this.lease.t2 : 0,
          prefixes: this.prefixes.map((prefix) => ({
            prefix: prefix.prefix,
            prefixLength: prefix.prefixLength,
            preferredLifetime: Math.min(prefix.preferredLifetime, remaining),
            validLifetime: Math.min(prefix.validLifetime, remaining),
          })),
        }),
      });
    }
    return options;
  }

  /** Renew the current lease with the server that assigned it. */
  renew(now = this.now) {
    if (!this.serverId) fail('cannot renew without a server identifier');
    const factory = (elapsed) => buildMessage({
      type: MSG.RENEW,
      transactionId: this.transactionId,
      options: [
        { code: OPT.CLIENT_ID, value: this.duid },
        { code: OPT.SERVER_ID, value: this.serverId },
        ...this._leaseOptions(now),
        { code: OPT.ORO, value: encodeOro(this.oro) },
        { code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) },
      ],
    });
    this._transmit(MSG.RENEW, CLIENT_STATE.RENEW, now, factory);
  }

  /** Rebind the current lease with any available server. */
  rebind(now = this.now) {
    const factory = (elapsed) => buildMessage({
      type: MSG.REBIND,
      transactionId: this.transactionId,
      options: [
        { code: OPT.CLIENT_ID, value: this.duid },
        ...this._leaseOptions(now),
        { code: OPT.ORO, value: encodeOro(this.oro) },
        { code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) },
      ],
    });
    this._transmit(MSG.REBIND, CLIENT_STATE.REBIND, now, factory);
  }

  /** Release the current leases and stop using them. */
  release(now = this.now) {
    if (!this.serverId) fail('cannot release without a server identifier');
    const options = [
      { code: OPT.CLIENT_ID, value: this.duid },
      { code: OPT.SERVER_ID, value: this.serverId },
    ];
    for (const entry of this._leaseOptions(now)) options.push(entry);
    const factory = (elapsed) => buildMessage({
      type: MSG.RELEASE,
      transactionId: this.transactionId,
      options: [...options, { code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) }],
    });
    this._transmit(MSG.RELEASE, CLIENT_STATE.RELEASE, now, factory);
  }

  /** Process time: select a server, retransmit pending messages, expire leases. */
  tick(now = this.now) {
    this.now = now;
    if (this.state === CLIENT_STATE.BOUND && this.lease && now >= this.lease.expiresAt) {
      this.addresses = [];
      this.prefixes = [];
      this.nextTransmitAt = null;
      this.state = CLIENT_STATE.EXPIRED;
      this._emit();
      return;
    }
    if (this.state === CLIENT_STATE.SOLICIT && this.advertiseDeadline !== null) {
      if (now < this.advertiseDeadline) return;
      const best = this._bestAdvertise();
      this.advertiseDeadline = null;
      this._requestFrom(best, now);
      return;
    }
    if (this.nextTransmitAt === null || now < this.nextTransmitAt) return;
    const configKey = this._configKey(this.state);
    if (!configKey) return;
    const config = this.retransmission[configKey];
    if (this.attempt >= config.retries) {
      this.nextTransmitAt = null;
      this.failure = new Dhcp6Error(
        `no ${messageName(this.currentType)} response after ${this.attempt + 1} attempts`);
      this.state = CLIENT_STATE.FAILED;
      this._emit();
      return;
    }
    const stateBefore = this.state;
    this.attempt++;
    this.timeout = Math.min(this.timeout * 2, config.max);
    const bytes = this.currentFactory(now - this.transactionStart);
    this.currentBytes = bytes;
    this.nextTransmitAt = now + this.timeout;
    this.stats.sent++;
    this.stats.retransmits++;
    this.send(bytes, {
      type: this.currentType, state: stateBefore, attempt: this.attempt,
      now, transactionId: this.transactionId, duid: this.duid,
    });
  }

  /** @param {number} seconds */
  _applyMaxRt(key, seconds) {
    const ms = seconds * 1000;
    // A server may only raise the upper bound (RFC 8415 sections 21.24/21.25).
    if (Number.isFinite(ms) && ms > this.retransmission[key].max) {
      this.retransmission[key].max = ms;
    }
  }

  /** @param {Map<number,Uint8Array>} options */
  _applyOptions(options) {
    if (options.has(OPT.DNS_SERVERS)) {
      this.dnsServers = decodeDnsServers(options.get(OPT.DNS_SERVERS));
    }
    if (options.has(OPT.DOMAIN_LIST)) {
      this.domainSearchList = decodeDomainSearchList(options.get(OPT.DOMAIN_LIST));
    }
    if (options.has(OPT.SOL_MAX_RT)) {
      this._applyMaxRt('solicit', decodeMaxRt(options.get(OPT.SOL_MAX_RT)));
    }
    if (options.has(OPT.INF_MAX_RT)) {
      this._applyMaxRt('information', decodeMaxRt(options.get(OPT.INF_MAX_RT)));
    }
    if (options.has(OPT.STATUS_CODE)) {
      this.status = decodeStatusCode(options.get(OPT.STATUS_CODE));
    }
  }

  /**
   * Collect addresses and prefixes from every IA option in a reply.
   * @param {object} message @param {number} now
   */
  _applyIAs(message, now) {
    this.addresses = [];
    this.prefixes = [];
    let validLifetime = 0;
    let t1 = null;
    let t2 = null;
    for (const entry of message.optionList) {
      if (entry.code === OPT.IA_NA) {
        const ia = decodeIaNa(entry.value);
        if (ia.status) this.status = ia.status;
        if (ia.t1 !== 0xffffffff) t1 = ia.t1;
        if (ia.t2 !== 0xffffffff) t2 = ia.t2;
        for (const address of ia.addresses) {
          if (address.status && address.status.status !== STATUS.SUCCESS) {
            this.status = address.status;
          }
          this.addresses.push(address);
          validLifetime = Math.max(validLifetime, address.validLifetime);
        }
      } else if (entry.code === OPT.IA_PD) {
        const ia = decodeIaPd(entry.value);
        if (ia.status) this.status = ia.status;
        if (ia.t1 !== 0xffffffff && t1 === null) t1 = ia.t1;
        if (ia.t2 !== 0xffffffff && t2 === null) t2 = ia.t2;
        for (const prefix of ia.prefixes) {
          if (prefix.status && prefix.status.status !== STATUS.SUCCESS) {
            this.status = prefix.status;
          }
          this.prefixes.push(prefix);
          validLifetime = Math.max(validLifetime, prefix.validLifetime);
        }
      }
    }
    if (validLifetime > 0) {
      this.lease = {
        t1, t2, validLifetime, boundAt: now,
        expiresAt: validLifetime === 0xffffffff ? Infinity : now + validLifetime * 1000,
      };
    } else {
      this.lease = null;
    }
  }

  /** Handle an incoming ADVERTISE or REPLY. Returns true when consumed. */
  receive(input, now = this.now) {
    this.now = now;
    const message = parseMessage(input);
    this.stats.received++;
    if (message.transactionId !== this.transactionId) return false;

    if (message.type === MSG.ADVERTISE && this.state === CLIENT_STATE.SOLICIT) {
      const serverId = message.options.get(OPT.SERVER_ID);
      if (!serverId) return false;
      const clientId = message.options.get(OPT.CLIENT_ID);
      if (clientId && !bytesEqual(clientId, this.duid)) return false;
      this._applyOptions(message.options);
      const preferenceBytes = message.options.get(OPT.PREFERENCE);
      const candidate = {
        serverId: Uint8Array.from(serverId),
        preference: preferenceBytes ? decodePreference(preferenceBytes) : 0,
        options: message.options,
        optionList: message.optionList,
        raw: message.raw,
      };
      this.advertisements.push(candidate);
      // Collect every Advertise before choosing, so a later server with a
      // higher preference can still win. Time is injected via tick().
      this.nextTransmitAt = null;
      if (this.advertiseDeadline === null) {
        this.advertiseDeadline = now + this.retransmission.solicit.advertiseWait;
      }
      return true;
    }

    const replyStates = [
      CLIENT_STATE.REQUEST, CLIENT_STATE.RENEW, CLIENT_STATE.REBIND,
      CLIENT_STATE.INFORMATION, CLIENT_STATE.RELEASE,
    ];
    if (message.type !== MSG.REPLY || !replyStates.includes(this.state)) return false;
    const serverId = message.options.get(OPT.SERVER_ID);
    if (this.state !== CLIENT_STATE.REBIND && this.state !== CLIENT_STATE.INFORMATION) {
      if (!serverId || !bytesEqual(serverId, this.serverId ?? new Uint8Array(0))) return false;
    }
    this._applyOptions(message.options);
    this._applyIAs(message, now);
    this.nextTransmitAt = null;
    if (this.status.status !== STATUS.SUCCESS) {
      this.failure = new Dhcp6Error(
        `DHCPv6 ${message.typeName} reported status ${this.status.status}: ${this.status.message}`,
        { code: this.status.status });
      this.state = CLIENT_STATE.FAILED;
      this._emit({ status: this.status });
      return true;
    }
    if (this.state === CLIENT_STATE.REQUEST || this.state === CLIENT_STATE.RENEW ||
        this.state === CLIENT_STATE.REBIND) {
      this.state = CLIENT_STATE.BOUND;
    } else if (this.state === CLIENT_STATE.INFORMATION) {
      this.state = CLIENT_STATE.INFORMATION_DONE;
    } else {
      this.state = CLIENT_STATE.CLOSED;
      this.addresses = [];
      this.prefixes = [];
      this.lease = null;
    }
    this._emit();
    return true;
  }

  /** Highest preference wins; equal preferences use byte order as a tiebreak. */
  _bestAdvertise() {
    if (!this.advertisements.length) {
      fail('cannot select a server without an Advertise');
    }
    let best = this.advertisements[0];
    for (let i = 1; i < this.advertisements.length; i++) {
      const other = this.advertisements[i];
      if (other.preference > best.preference ||
          (other.preference === best.preference &&
            compareBytes(other.serverId, best.serverId) < 0)) {
        best = other;
      }
    }
    return best;
  }

  /** Choose the best Advertise and send the Request. */
  _requestFrom(best, now) {
    this.serverId = Uint8Array.from(best.serverId);
    const factory = (elapsed) => {
      const options = [
        { code: OPT.CLIENT_ID, value: this.duid },
        { code: OPT.SERVER_ID, value: this.serverId },
      ];
      for (const entry of best.optionList) {
        if (entry.code === OPT.IA_NA) {
          const ia = decodeIaNa(entry.value);
          options.push({
            code: OPT.IA_NA,
            value: encodeIaNa({ iaid: ia.iaid, t1: ia.t1, t2: ia.t2 }),
          });
        } else if (entry.code === OPT.IA_PD) {
          const ia = decodeIaPd(entry.value);
          options.push({
            code: OPT.IA_PD,
            value: encodeIaPd({
              iaid: ia.iaid,
              t1: ia.t1,
              t2: ia.t2,
              prefixes: ia.prefixes.map((prefix) => ({
                prefix: prefix.prefix,
                prefixLength: prefix.prefixLength,
              })),
            }),
          });
        }
      }
      options.push({ code: OPT.ORO, value: encodeOro(this.oro) });
      options.push({ code: OPT.ELAPSED_TIME, value: encodeElapsedTime(elapsed) });
      return buildMessage({ type: MSG.REQUEST, transactionId: this.transactionId, options });
    };
    this._transmit(MSG.REQUEST, CLIENT_STATE.REQUEST, now, factory);
  }
}

/** @param {object} options */
export function createDhcp6Client(options) {
  return new Dhcp6Client(options);
}

// ------------------------------------------------------------- server engine

/** @param {string|{prefix:string|Uint8Array,prefixLength:number}} pool */
function parsePool(pool) {
  let address;
  let prefixLength;
  if (typeof pool === 'string') {
    const slash = pool.lastIndexOf('/');
    if (slash < 0) fail(`pool must be a CIDR string, got "${pool}"`);
    address = ipv6Bytes(pool.slice(0, slash), 'pool address');
    prefixLength = Number(pool.slice(slash + 1));
  } else if (pool && typeof pool === 'object') {
    address = ipv6Bytes(pool.prefix, 'pool address');
    prefixLength = pool.prefixLength;
  } else {
    fail('pool must be a CIDR string or {prefix, prefixLength}');
  }
  prefixLength = uint(prefixLength, 128, 'pool prefix length');
  return { network: maskAddress(address, prefixLength), prefixLength };
}

/** @param {Uint8Array} address @param {number} prefixLength */
function maskAddress(address, prefixLength) {
  const out = Uint8Array.from(address);
  for (let i = 0; i < out.length; i++) {
    const start = i * 8;
    if (start >= prefixLength) out[i] = 0;
    else if (start + 8 > prefixLength) {
      out[i] &= (0xff << (8 - (prefixLength - start))) & 0xff;
    }
  }
  return out;
}

/** @param {number} bits */
function capacityOf(bits) {
  return bits >= 0 && bits <= 52 ? Math.pow(2, bits) : Infinity;
}

/** @param {Uint8Array} base @param {number} delta */
function addToAddress(base, delta) {
  const out = Uint8Array.from(base);
  let carry = delta;
  for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
    const sum = out[i] + (carry % 256);
    out[i] = sum & 0xff;
    carry = Math.floor(carry / 256) + (sum > 0xff ? 1 : 0);
  }
  return out;
}

/** Add `index * 2^hostBits` to a network address. */
function addSubnetOffset(base, index, hostBits) {
  const out = Uint8Array.from(base);
  let bit = 0;
  let remaining = index;
  while (remaining > 0) {
    if (remaining % 2 === 1) {
      const total = hostBits + bit;
      const at = out.length - 1 - Math.floor(total / 8);
      let carry = 1 << (total % 8);
      for (let i = at; i >= 0 && carry > 0; i--) {
        const sum = out[i] + carry;
        out[i] = sum & 0xff;
        carry = sum > 0xff ? 1 : 0;
      }
    }
    remaining = Math.floor(remaining / 2);
    bit++;
  }
  return out;
}

/** Deterministic DHCPv6 server over injected pools and clock values. */
export class Dhcp6Server {
  /**
   * @param {{duid:unknown, pool?:string|object, addresses?:Array<unknown>,
   *          preference?:number, dnsServers?:Array<unknown>,
   *          domainSearchList?:Array<string>, solMaxRt?:number, infMaxRt?:number,
   *          options?:Map|Array, pdPool?:string|object, delegatedLength?:number,
   *          preferredLifetime?:number, validLifetime?:number, t1?:number, t2?:number,
   *          now?:number}} options
   */
  constructor(options = {}) {
    if (!options || typeof options !== 'object') fail('Dhcp6Server requires an options object');
    this.duid = duidBytes(options.duid);
    this.preference = uint(options.preference ?? 0, 0xff, 'preference');
    const pool = parsePool(options.pool ?? '2001:db8::/64');
    this.network = pool.network;
    this.prefixLength = pool.prefixLength;
    this.addresses = options.addresses
      ? options.addresses.map((address) => ipv6Bytes(address, 'pool address'))
      : null;
    this.capacity = capacityOf(128 - this.prefixLength);
    this.nextIndex = 1; // never hand out the network address itself
    this.leases = new Map();
    this.prefixLeases = new Map();

    this.validLifetime = uint(options.validLifetime ?? 3600, 0xffffffff, 'valid lifetime');
    this.preferredLifetime = uint(options.preferredLifetime ?? 1800, 0xffffffff,
      'preferred lifetime');
    if (this.preferredLifetime > this.validLifetime) {
      fail('preferred lifetime must not exceed valid lifetime');
    }
    this.t1 = uint(options.t1 ?? 1800, 0xffffffff, 'T1');
    this.t2 = uint(options.t2 ?? 2880, 0xffffffff, 'T2');
    this.now = options.now ?? 0;
    this.dnsServers = (options.dnsServers ?? []).map((address) =>
      ipv6Bytes(address, 'DNS server address'));
    this.domainSearchList = (options.domainSearchList ?? []).map((name) => String(name));
    this.solMaxRt = options.solMaxRt;
    this.infMaxRt = options.infMaxRt;
    this.extraOptions = optionsToArray(options.options);

    if (options.pdPool !== undefined) {
      const pd = typeof options.pdPool === 'string'
        ? parsePool(options.pdPool)
        : {
          network: maskAddress(ipv6Bytes(options.pdPool.prefix, 'PD pool address'),
            uint(options.pdPool.prefixLength, 128, 'PD pool prefix length')),
          prefixLength: uint(options.pdPool.prefixLength, 128, 'PD pool prefix length'),
        };
      const delegatedLength = uint(options.delegatedLength ?? options.pdPool.delegatedLength ??
        pd.prefixLength, 128, 'delegated prefix length');
      if (delegatedLength < pd.prefixLength) {
        fail('delegated prefix length must be at least the PD pool prefix length');
      }
      this.pdPool = {
        network: pd.network,
        prefixLength: pd.prefixLength,
        delegatedLength,
        hostBits: 128 - delegatedLength,
        capacity: capacityOf(delegatedLength - pd.prefixLength),
      };
      this.nextPrefixIndex = 0;
    } else {
      this.pdPool = null;
      this.nextPrefixIndex = 0;
    }
  }

  /** @param {Uint8Array} address */
  _inPool(address) {
    const masked = maskAddress(address, this.prefixLength);
    for (let i = 0; i < 16; i++) if (masked[i] !== this.network[i]) return false;
    return true;
  }

  /** @param {Uint8Array} address @param {string} key @param {number} now */
  _addressUsable(address, key, now) {
    if (!this._inPool(address)) return false;
    for (const [leaseKey, lease] of this.leases) {
      if (leaseKey !== key && lease.expiresAt > now &&
          bytesEqual(lease.address, address)) return false;
    }
    return true;
  }

  /**
   * @param {string} clientKey @param {number} iaid @param {number} now
   * @param {Uint8Array|null} hint @param {boolean} dryRun
   */
  _allocateAddress(clientKey, iaid, now, hint, dryRun) {
    const key = `${clientKey}|na|${iaid}`;
    const existing = this.leases.get(key);
    if (existing && existing.expiresAt > now) {
      if (!dryRun) existing.expiresAt = now + this.validLifetime * 1000;
      return Uint8Array.from(existing.address);
    }
    let candidate = hint && this._addressUsable(hint, key, now)
      ? Uint8Array.from(hint)
      : null;
    if (!candidate && this.addresses) {
      for (const address of this.addresses) {
        if (this._addressUsable(address, key, now)) {
          candidate = Uint8Array.from(address);
          break;
        }
      }
    } else if (!candidate) {
      let index = this.nextIndex;
      while (index < this.capacity) {
        const address = addToAddress(this.network, index);
        if (this._addressUsable(address, key, now)) {
          candidate = address;
          if (!dryRun) this.nextIndex = index + 1;
          break;
        }
        index++;
      }
    }
    if (!candidate) return null;
    if (!dryRun) {
      this.leases.set(key, {
        key, clientKey, iaid, address: Uint8Array.from(candidate),
        expiresAt: this.validLifetime === 0xffffffff
          ? Infinity : now + this.validLifetime * 1000,
      });
    }
    return candidate;
  }

  /** @param {Uint8Array} prefix @param {string} key @param {number} now */
  _prefixUsable(prefix, key, now) {
    for (const [leaseKey, lease] of this.prefixLeases) {
      if (leaseKey !== key && lease.expiresAt > now &&
          bytesEqual(lease.prefix, prefix)) return false;
    }
    return true;
  }

  /**
   * @param {string} clientKey @param {number} iaid @param {number} now
   * @param {object|null} hint @param {boolean} dryRun
   */
  _allocatePrefix(clientKey, iaid, now, hint, dryRun) {
    if (!this.pdPool) return null;
    const { network, hostBits, capacity, delegatedLength } = this.pdPool;
    const key = `${clientKey}|pd|${iaid}`;
    const existing = this.prefixLeases.get(key);
    if (existing && existing.expiresAt > now) {
      if (!dryRun) existing.expiresAt = now + this.validLifetime * 1000;
      return { prefix: Uint8Array.from(existing.prefix), prefixLength: delegatedLength };
    }
    let candidate = null;
    if (hint && hint.prefixBytes && hint.prefixLength === delegatedLength &&
        this._prefixUsable(hint.prefixBytes, key, now)) {
      candidate = Uint8Array.from(hint.prefixBytes);
    }
    if (!candidate) {
      let index = this.nextPrefixIndex;
      while (index < capacity) {
        const prefix = addSubnetOffset(network, index, hostBits);
        if (this._prefixUsable(prefix, key, now)) {
          candidate = prefix;
          if (!dryRun) this.nextPrefixIndex = index + 1;
          break;
        }
        index++;
      }
    }
    if (!candidate) return null;
    if (!dryRun) {
      this.prefixLeases.set(key, {
        key, clientKey, iaid, prefix: Uint8Array.from(candidate),
        prefixLength: delegatedLength,
        expiresAt: this.validLifetime === 0xffffffff
          ? Infinity : now + this.validLifetime * 1000,
      });
    }
    return { prefix: candidate, prefixLength: delegatedLength };
  }

  /** Release every lease whose valid lifetime has passed. */
  tick(now = this.now) {
    this.now = now;
    for (const [key, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(key);
    }
    for (const [key, lease] of this.prefixLeases) {
      if (lease.expiresAt <= now) this.prefixLeases.delete(key);
    }
  }

  /** @returns {Array<{code:number,value:Uint8Array}>} */
  _configOptions() {
    const entries = [];
    if (this.dnsServers.length) {
      entries.push({ code: OPT.DNS_SERVERS, value: encodeDnsServers(this.dnsServers) });
    }
    if (this.domainSearchList.length) {
      entries.push({
        code: OPT.DOMAIN_LIST,
        value: encodeDomainSearchList(this.domainSearchList),
      });
    }
    if (this.solMaxRt !== undefined) {
      entries.push({ code: OPT.SOL_MAX_RT, value: encodeMaxRt(this.solMaxRt) });
    }
    if (this.infMaxRt !== undefined) {
      entries.push({ code: OPT.INF_MAX_RT, value: encodeMaxRt(this.infMaxRt) });
    }
    for (const entry of this.extraOptions) entries.push(entry);
    return entries;
  }

  /**
   * Handle one DHCPv6 message and return the response bytes. The caller owns
   * transport; this method neither sends nor mutates the input.
   *
   * @param {Uint8Array|ArrayBuffer|number[]} input @param {number} [now]
   */
  handleMessage(input, now = this.now) {
    const request = parseMessage(input);
    this.now = now;
    this.tick(now);

    if (request.type === MSG.RELAY_FORW) {
      const inner = request.options.get(OPT.RELAY_MESSAGE);
      if (!inner) fail('RELAY-FORW message has no Relay Message option');
      const reply = this.handleMessage(inner, now);
      return buildMessage({
        type: MSG.RELAY_REPL,
        hopCount: request.hopCount,
        linkAddress: request.linkAddress,
        peerAddress: request.peerAddress,
        options: [{ code: OPT.RELAY_MESSAGE, value: reply }],
      });
    }

    const stateful = [
      MSG.SOLICIT, MSG.REQUEST, MSG.CONFIRM, MSG.RENEW,
      MSG.REBIND, MSG.INFORMATION_REQUEST, MSG.RELEASE, MSG.DECLINE,
    ];
    if (!stateful.includes(request.type)) {
      fail(`unsupported DHCPv6 message type ${request.type}`);
    }
    const clientId = request.options.get(OPT.CLIENT_ID);
    if (!clientId) fail('DHCPv6 message has no Client Identifier option');
    const clientKey = bytesToHex(clientId);
    const dryRun = request.type === MSG.SOLICIT;
    const replyType = dryRun ? MSG.ADVERTISE : MSG.REPLY;
    const options = [
      { code: OPT.CLIENT_ID, value: clientId },
      { code: OPT.SERVER_ID, value: this.duid },
      { code: OPT.PREFERENCE, value: encodePreference(this.preference) },
    ];
    if (request.options.has(OPT.ELAPSED_TIME)) {
      options.push({
        code: OPT.ELAPSED_TIME,
        value: Uint8Array.from(request.options.get(OPT.ELAPSED_TIME)),
      });
    }

    let topStatus = null;
    if (request.type === MSG.RELEASE || request.type === MSG.DECLINE) {
      const released = [];
      for (const entry of request.optionList) {
        if (entry.code !== OPT.IA_NA && entry.code !== OPT.IA_PD) continue;
        const ia = entry.code === OPT.IA_NA ? decodeIaNa(entry.value) : decodeIaPd(entry.value);
        for (const address of ia.addresses ?? []) released.push(address.addressBytes);
        for (const prefix of ia.prefixes ?? []) released.push(prefix.prefixBytes);
      }
      for (const [key, lease] of this.leases) {
        if (lease.clientKey !== clientKey) continue;
        if (!released.length || released.some((address) => bytesEqual(address, lease.address))) {
          this.leases.delete(key);
        }
      }
      for (const [key, lease] of this.prefixLeases) {
        if (lease.clientKey !== clientKey) continue;
        if (!released.length || released.some((prefix) => bytesEqual(prefix, lease.prefix))) {
          this.prefixLeases.delete(key);
        }
      }
      options.push({ code: OPT.STATUS_CODE, value: encodeStatusCode(STATUS.SUCCESS) });
    } else if (request.type !== MSG.INFORMATION_REQUEST &&
               request.type !== MSG.CONFIRM) {
      for (const entry of request.optionList) {
        if (entry.code === OPT.IA_NA) {
          const ia = decodeIaNa(entry.value);
          const hint = ia.addresses.length ? ia.addresses[0].addressBytes : null;
          const assigned = this._allocateAddress(clientKey, ia.iaid, now, hint, dryRun);
          const nested = [];
          if (assigned) {
            nested.push({
              code: OPT.IAADDR,
              value: encodeIaAddr({
                address: assigned,
                preferredLifetime: this.preferredLifetime,
                validLifetime: this.validLifetime,
              }),
            });
          } else {
            topStatus = STATUS.NOADDRSAVAIL;
            nested.push({
              code: OPT.STATUS_CODE,
              value: encodeStatusCode({
                status: STATUS.NOADDRSAVAIL, message: 'no addresses available',
              }),
            });
          }
          options.push({
            code: OPT.IA_NA,
            value: encodeIaNa({ iaid: ia.iaid, t1: this.t1, t2: this.t2, options: nested }),
          });
        } else if (entry.code === OPT.IA_PD) {
          const ia = decodeIaPd(entry.value);
          const assigned = this._allocatePrefix(clientKey, ia.iaid, now,
            ia.prefixes.length ? ia.prefixes[0] : null, dryRun);
          const nested = [];
          if (assigned) {
            nested.push({
              code: OPT.IAPREFIX,
              value: encodeIaPrefix({
                prefix: assigned.prefix,
                prefixLength: assigned.prefixLength,
                preferredLifetime: this.preferredLifetime,
                validLifetime: this.validLifetime,
              }),
            });
          } else {
            topStatus = STATUS.NOPREFIXAVAIL;
            nested.push({
              code: OPT.STATUS_CODE,
              value: encodeStatusCode({
                status: STATUS.NOPREFIXAVAIL, message: 'no prefixes available',
              }),
            });
          }
          options.push({
            code: OPT.IA_PD,
            value: encodeIaPd({ iaid: ia.iaid, t1: this.t1, t2: this.t2, options: nested }),
          });
        }
      }
    }

    for (const entry of this._configOptions()) options.push(entry);
    if (topStatus !== null) {
      options.push({
        code: OPT.STATUS_CODE,
        value: encodeStatusCode({
          status: topStatus,
          message: topStatus === STATUS.NOADDRSAVAIL
            ? 'no addresses available' : 'no prefixes available',
        }),
      });
    }
    return buildMessage({ type: replyType, transactionId: request.transactionId, options });
  }

  /** @param {Uint8Array|ArrayBuffer|number[]} input @param {number} [now] */
  handle(input, now) {
    return this.handleMessage(input, now);
  }
}

/** @param {object} options */
export function createDhcp6Server(options) {
  return new Dhcp6Server(options);
}
