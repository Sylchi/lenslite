/**
 * Pure-JS DHCPv4 (BOOTP message format, RFC 2131/2132).
 *
 * Codec functions are bytes in / bytes out. The client and server state
 * machines own no sockets, timers, clock or randomness: every time value is
 * passed in by the caller as milliseconds, lease times on the wire are
 * seconds, and all I/O goes through the required `send(bytes, meta)` callback.
 */

import {
  asciiText, bytesToHex, concatBytes, toBytes, utf8Decode, utf8Encode,
} from './bytes.js';
import {
  broadcastAddress, formatIPv4, parseCidr, parseIPv4, readUint16BE, readUint32BE,
  writeUint16BE, writeUint32BE,
} from './ip.js';
import './libm.js';

export const DHCP_SERVER_PORT = 67;
export const DHCP_CLIENT_PORT = 68;

/** BOOTP header through the 64-byte vendor field (offsets 0 .. 235). */
export const HEADER_LENGTH = 236;
/** RFC 2132 magic cookie lives in the first 4 bytes of the vendor field. */
export const VENDOR_OFFSET = 172;
/** Option TLVs start after the cookie; sname/file may hold overloaded areas. */
export const OPTIONS_OFFSET = 176;
/** Bytes before the primary option area. */
export const FIXED_LENGTH = OPTIONS_OFFSET;
export const MIN_MESSAGE_LENGTH = FIXED_LENGTH + 1;
export const MAGIC_COOKIE = 0x63825363;

export const OP = Object.freeze({ REQUEST: 1, REPLY: 2 });
export const MSG = Object.freeze({
  DISCOVER: 1,
  OFFER: 2,
  REQUEST: 3,
  DECLINE: 4,
  ACK: 5,
  NAK: 6,
  RELEASE: 7,
  INFORM: 8,
});
export const OPT = Object.freeze({
  PAD: 0,
  SUBNET_MASK: 1,
  ROUTERS: 3,
  DNS_SERVERS: 6,
  HOSTNAME: 12,
  DOMAIN_NAME: 15,
  INTERFACE_MTU: 26,
  BROADCAST_ADDRESS: 28,
  NTP_SERVERS: 42,
  REQUESTED_IP: 50,
  LEASE_TIME: 51,
  OVERLOAD: 52,
  MESSAGE_TYPE: 53,
  SERVER_IDENTIFIER: 54,
  PARAMETER_REQUEST_LIST: 55,
  RENEW_T1: 58,
  REBIND_T2: 59,
  CLIENT_IDENTIFIER: 61,
  FQDN: 81,
  CLASSLESS_STATIC_ROUTES: 121,
  END: 255,
});
/** RFC 2132 option 52 values: 1 = file, 2 = sname, 3 = both. */
export const OVERLOAD = Object.freeze({ NONE: 0, FILE: 1, SNAME: 2, BOTH: 3 });
export const STATE = Object.freeze({
  INIT: 'INIT',
  SELECTING: 'SELECTING',
  REQUESTING: 'REQUESTING',
  REBOOTING: 'REBOOTING',
  BOUND: 'BOUND',
  RENEWING: 'RENEWING',
  REBINDING: 'REBINDING',
  EXPIRED: 'EXPIRED',
  RELEASED: 'RELEASED',
});

const EMPTY = new Uint8Array(0);

export class Dhcp4Error extends Error {
  /** @param {string} message */
  constructor(message) {
    super(`dhcp4: ${message}`);
    this.name = 'Dhcp4Error';
  }
}

/** @param {string} message @returns {never} */
function fail(message) {
  throw new Dhcp4Error(message);
}

/** @param {any} value @param {number} min @param {number} max @param {string} name */
function integer(value, min, max, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} out of range: ${value}`);
  return n;
}

/** @param {any} value @param {string} [name] @returns {Uint8Array} */
function v4(value, name = 'address') {
  let bytes;
  if (typeof value === 'string') {
    try {
      bytes = parseIPv4(value);
    } catch {
      fail(`${name} is not a valid IPv4 address: ${value}`);
    }
  } else {
    bytes = toBytes(value);
    if (bytes.length !== 4) fail(`${name} must be 4 bytes`);
    bytes = Uint8Array.from(bytes);
  }
  return bytes;
}

/** @param {any} value @param {number} length @param {string} name @returns {Uint8Array} */
function fixed(value, length, name) {
  let bytes;
  if (value == null) bytes = EMPTY;
  else if (typeof value === 'string') bytes = utf8Encode(value);
  else bytes = toBytes(value);
  if (bytes.length > length) fail(`${name} exceeds ${length} bytes`);
  const out = new Uint8Array(length);
  out.set(bytes);
  return out;
}

/** @param {any} value @returns {Uint8Array} */
function optionValue(value) {
  if (typeof value === 'string') return utf8Encode(value);
  if (typeof value === 'number') return Uint8Array.of(integer(value, 0, 255, 'option byte'));
  return toBytes(value);
}

/** @param {number} code @param {any} value @returns {Uint8Array} */
function tlv(code, value) {
  const c = integer(code, 0, 255, 'option code');
  const data = optionValue(value);
  if (data.length > 255) fail(`option ${c} exceeds 255 bytes`);
  const out = new Uint8Array(data.length + 2);
  out[0] = c;
  out[1] = data.length;
  out.set(data, 2);
  return out;
}

/** @param {number} value @returns {Uint8Array} */
function u16Bytes(value) {
  const out = new Uint8Array(2);
  writeUint16BE(out, 0, integer(value, 0, 0xffff, 'uint16 option'));
  return out;
}

/** @param {number} value @returns {Uint8Array} */
function u32Bytes(value) {
  const out = new Uint8Array(4);
  writeUint32BE(out, 0, integer(value, 0, 0xffffffff, 'uint32 option'));
  return out;
}

// ------------------------------------------------------------ option helpers

/**
 * Typed encoders return the option's *data bytes*, ready to be stored in the
 * `Map<number, Uint8Array>` passed to `buildDhcpMessage`. `tlv` is applied once
 * by `encodeDhcpOptions`; decoders read the same raw values back out.
 */
export function encodeOption(code, value) {
  const c = integer(code, 0, 255, 'option code');
  const data = optionValue(value);
  if (data.length > 255) fail(`option ${c} exceeds 255 bytes`);
  return data;
}
export function encodeOptionUint8(code, value) {
  integer(code, 0, 255, 'option code');
  return Uint8Array.of(integer(value, 0, 0xff, `option ${code}`));
}
export function encodeOptionUint16(code, value) {
  integer(code, 0, 255, 'option code');
  return u16Bytes(value);
}
export function encodeOptionUint32(code, value) {
  integer(code, 0, 255, 'option code');
  return u32Bytes(value);
}
export function encodeOptionString(code, text) {
  integer(code, 0, 255, 'option code');
  return utf8Encode(text);
}
export function encodeOptionBytes(code, bytes) {
  integer(code, 0, 255, 'option code');
  return toBytes(bytes);
}

/** @param {number} code @param {(string|Uint8Array)[]} addresses */
export function encodeOptionAddresses(code, addresses) {
  const parts = [];
  for (const address of addresses) parts.push(v4(address, `option ${code} address`));
  if (!parts.length) fail(`option ${code} requires at least one address`);
  return concatBytes(...parts);
}

/** @param {number[]} codes */
export function encodeParameterRequestList(codes) {
  if (!Array.isArray(codes)) fail('parameter request list must be an array');
  return Uint8Array.from(codes.map((code) =>
    integer(code, 1, 254, 'requested option')));
}

/** RFC 2132: client identifier is a hardware-type byte followed by the address. */
export function encodeClientIdentifier(hwAddr, type = 1) {
  const hw = toBytes(hwAddr);
  if (!hw.length || hw.length > 16) fail('client identifier hardware address must be 1..16 bytes');
  return concatBytes(Uint8Array.of(integer(type, 0, 255, 'client id type')), hw);
}

/** RFC 4702: flags, three reserved bytes, then a NUL-terminated FQDN. */
export function encodeFqdn(fqdn) {
  const name = String(fqdn && fqdn.name != null ? fqdn.name : '').replace(/\.$/, '');
  const flags = integer(fqdn && fqdn.flags != null ? fqdn.flags : 0, 0, 255, 'FQDN flags');
  const reserved = [
    integer(fqdn && fqdn.r1 != null ? fqdn.r1 : 0, 0, 255, 'FQDN r1'),
    integer(fqdn && fqdn.r2 != null ? fqdn.r2 : 0, 0, 255, 'FQDN r2'),
    integer(fqdn && fqdn.r3 != null ? fqdn.r3 : 0, 0, 255, 'FQDN r3'),
  ];
  return concatBytes(Uint8Array.of(flags, reserved[0], reserved[1], reserved[2]),
    utf8Encode(name), Uint8Array.of(0));
}

/** @param {{network: string, prefix: number, router: string}[]} routes */
export function encodeRoutes(routes) {
  if (!Array.isArray(routes)) fail('static routes must be an array');
  const parts = [];
  for (const route of routes) {
    const prefix = integer(route.prefix, 0, 32, 'route prefix');
    const network = v4(route.network, 'route network');
    const size = Math.ceil(prefix / 8);
    const masked = Uint8Array.from(network.subarray(0, size));
    if (prefix % 8) masked[size - 1] &= (0xff << (8 - (prefix % 8))) & 0xff;
    parts.push(concatBytes(Uint8Array.of(prefix), masked,
      v4(route.router, 'route router')));
  }
  return concatBytes(...parts);
}

/** @param {Map<number, Uint8Array>|Iterable<[number, any]>|object} [options] */
export function encodeDhcpOptions(options) {
  let entries = [];
  if (options instanceof Map) entries = Array.from(options);
  else if (Array.isArray(options)) entries = options;
  else if (options && typeof options === 'object') entries = Object.keys(options)
    .map((key) => [Number(key), options[key]]);
  const parts = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) fail('options must be [code, value] pairs');
    parts.push(tlv(integer(entry[0], 1, 254, 'option code'), entry[1]));
  }
  parts.push(Uint8Array.of(OPT.END));
  return concatBytes(...parts);
}

/** @param {Map<number, Uint8Array>} map @param {number} code */
export function decodeOptionBytes(map, code) {
  const value = map.get(code);
  return value == null ? undefined : Uint8Array.from(value);
}
export function decodeOptionString(map, code) {
  const value = map.get(code);
  return value == null ? undefined : utf8Decode(value);
}
function decodeUint(map, code, size, name) {
  const value = map.get(code);
  if (value == null) return undefined;
  if (value.length !== size) fail(`option ${code} (${name}) must be ${size} bytes, got ${value.length}`);
  if (size === 1) return value[0];
  if (size === 2) return readUint16BE(value, 0);
  return readUint32BE(value, 0);
}
export function decodeOptionUint8(map, code) { return decodeUint(map, code, 1, 'uint8'); }
export function decodeOptionUint16(map, code) { return decodeUint(map, code, 2, 'uint16'); }
export function decodeOptionUint32(map, code) { return decodeUint(map, code, 4, 'uint32'); }

function decodeAddress(map, code, name) {
  const value = map.get(code);
  if (value == null) return undefined;
  if (value.length !== 4) fail(`option ${code} (${name}) must be 4 bytes, got ${value.length}`);
  return formatIPv4(value);
}
function decodeAddresses(map, code, name) {
  const value = map.get(code);
  if (value == null) return undefined;
  if (!value.length || value.length % 4) {
    fail(`option ${code} (${name}) must contain whole IPv4 addresses`);
  }
  const out = [];
  for (let offset = 0; offset < value.length; offset += 4) {
    out.push(formatIPv4(value.subarray(offset, offset + 4)));
  }
  return out;
}
export function decodeParameterRequestList(map) {
  const value = map.get(OPT.PARAMETER_REQUEST_LIST);
  return value == null ? undefined : Array.from(value);
}
export function decodeFqdn(map) {
  const value = map.get(OPT.FQDN);
  if (value == null) return undefined;
  if (value.length < 5) fail('option 81 (FQDN) is truncated');
  if (value[value.length - 1] !== 0) fail('option 81 (FQDN) name is not NUL-terminated');
  return {
    flags: value[0],
    r1: value[1],
    r2: value[2],
    r3: value[3],
    name: utf8Decode(value.subarray(4, value.length - 1)),
  };
}
export function decodeRoutes(map) {
  const value = map.get(OPT.CLASSLESS_STATIC_ROUTES);
  if (value == null) return undefined;
  const routes = [];
  let at = 0;
  while (at < value.length) {
    const prefix = value[at++];
    if (prefix > 32) fail('option 121 route prefix exceeds 32');
    const size = Math.ceil(prefix / 8);
    if (at + size + 4 > value.length) fail('option 121 route is truncated');
    const network = new Uint8Array(4);
    network.set(value.subarray(at, at + size));
    at += size;
    const router = value.subarray(at, at + 4);
    at += 4;
    routes.push({ network: formatIPv4(network), prefix, router: formatIPv4(router) });
  }
  return routes;
}

// --------------------------------------------------------------- message codec

/**
 * Parse one RFC 2132 TLV area. Pad bytes are ignored; an END is mandatory.
 * Later areas overwrite earlier entries in `options`.
 * @param {Uint8Array} data @param {number} start @param {number} end
 * @param {Map<number, Uint8Array>} options @param {string} source
 */
function parseOptionArea(data, start, end, options, source) {
  let at = start;
  let ended = false;
  while (at < end) {
    const code = data[at++];
    if (code === OPT.PAD) continue;
    if (code === OPT.END) { ended = true; break; }
    if (at >= end) fail(`truncated option ${code} length in ${source}`);
    const length = data[at++];
    if (at + length > end) fail(`option ${code} data is truncated in ${source}`);
    options.set(code, Uint8Array.from(data.subarray(at, at + length)));
    at += length;
  }
  if (!ended) fail(`missing end option in ${source}`);
}

/**
 * Decode the common RFC 2131/2132 options into named fields.
 * @param {Map<number, Uint8Array>} options
 */
function decodeCommonOptions(options) {
  return {
    messageType: decodeUint(options, OPT.MESSAGE_TYPE, 1, 'message type'),
    subnetMask: decodeAddress(options, OPT.SUBNET_MASK, 'subnet mask'),
    routers: decodeAddresses(options, OPT.ROUTERS, 'routers'),
    dnsServers: decodeAddresses(options, OPT.DNS_SERVERS, 'DNS servers'),
    hostname: decodeOptionString(options, OPT.HOSTNAME),
    domainName: decodeOptionString(options, OPT.DOMAIN_NAME),
    interfaceMtu: decodeUint(options, OPT.INTERFACE_MTU, 2, 'interface MTU'),
    broadcastAddress: decodeAddress(options, OPT.BROADCAST_ADDRESS, 'broadcast address'),
    ntpServers: decodeAddresses(options, OPT.NTP_SERVERS, 'NTP servers'),
    requestedIp: decodeAddress(options, OPT.REQUESTED_IP, 'requested IP'),
    leaseTime: decodeUint(options, OPT.LEASE_TIME, 4, 'lease time'),
    serverIdentifier: decodeAddress(options, OPT.SERVER_IDENTIFIER, 'server identifier'),
    parameterRequestList: decodeParameterRequestList(options),
    t1: decodeUint(options, OPT.RENEW_T1, 4, 'renewal T1'),
    t2: decodeUint(options, OPT.REBIND_T2, 4, 'rebinding T2'),
    clientIdentifier: decodeOptionBytes(options, OPT.CLIENT_IDENTIFIER),
    fqdn: decodeFqdn(options),
    staticRoutes: decodeRoutes(options),
  };
}

/**
 * Build a BOOTP/DHCPv4 message. `sname` and `file` accept either a name string
 * or raw bytes (useful for overloaded option areas); both are NUL-padded to 64.
 * @param {object} fields @param {Map<number, Uint8Array>} [options]
 * @returns {Uint8Array}
 */
export function buildDhcpMessage(fields = {}, options = new Map()) {
  const htype = integer(fields.htype == null ? 1 : fields.htype, 0, 255, 'htype');
  const hw = fields.hwAddr == null ? EMPTY : toBytes(fields.hwAddr);
  if (hw.length > 16) fail('hardware address exceeds 16 bytes');
  const hlen = fields.hlen == null ? hw.length : integer(fields.hlen, 0, 16, 'hlen');
  const optionArea = encodeDhcpOptions(options);
  if (FIXED_LENGTH + optionArea.length > 0xffff) fail('DHCP message exceeds 65535 bytes');
  if (fields.maxLength != null &&
      FIXED_LENGTH + optionArea.length > integer(fields.maxLength, FIXED_LENGTH + 1, 0xffff, 'maxLength')) {
    fail('DHCP message exceeds maxLength');
  }

  const out = new Uint8Array(FIXED_LENGTH);
  out[0] = integer(fields.op == null ? OP.REQUEST : fields.op, 0, 255, 'op');
  out[1] = htype;
  out[2] = hlen;
  out[3] = integer(fields.hops == null ? 0 : fields.hops, 0, 255, 'hops');
  writeUint32BE(out, 4, integer(fields.xid == null ? 0 : fields.xid, 0, 0xffffffff, 'xid'));
  writeUint16BE(out, 8, integer(fields.secs == null ? 0 : fields.secs, 0, 0xffff, 'secs'));
  writeUint16BE(out, 10, integer(fields.flags == null ? 0 : fields.flags, 0, 0xffff, 'flags'));
  out.set(v4(fields.ciaddr == null ? '0.0.0.0' : fields.ciaddr, 'ciaddr'), 12);
  out.set(v4(fields.yiaddr == null ? '0.0.0.0' : fields.yiaddr, 'yiaddr'), 16);
  out.set(v4(fields.siaddr == null ? '0.0.0.0' : fields.siaddr, 'siaddr'), 20);
  out.set(v4(fields.giaddr == null ? '0.0.0.0' : fields.giaddr, 'giaddr'), 24);
  out.set(hw, 28);
  out.set(fixed(fields.sname, 64, 'sname'), 44);
  out.set(fixed(fields.file, 64, 'file'), 108);
  writeUint32BE(out, VENDOR_OFFSET, MAGIC_COOKIE);
  return concatBytes(out, optionArea);
}

/**
 * Parse a DHCPv4 message. Options from the primary area, then `file`, then
 * `sname` (as directed by option 52) are merged into one `Map`; later areas
 * overwrite duplicate codes. Every malformed input raises `Dhcp4Error`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseDhcpMessage(input) {
  const data = toBytes(input);
  if (data.length < MIN_MESSAGE_LENGTH) {
    fail(`message shorter than ${MIN_MESSAGE_LENGTH} bytes (got ${data.length})`);
  }
  const op = data[0];
  if (op !== OP.REQUEST && op !== OP.REPLY) fail(`invalid op ${op}`);
  const htype = data[1];
  const hlen = data[2];
  if (hlen > 16) fail(`hardware address length ${hlen} exceeds 16`);
  if (readUint32BE(data, VENDOR_OFFSET) !== MAGIC_COOKIE) fail('invalid magic cookie');

  const options = new Map();
  parseOptionArea(data, OPTIONS_OFFSET, data.length, options, 'options');
  const overload = decodeUint(options, OPT.OVERLOAD, 1, 'option overload');
  if (overload != null && overload > OVERLOAD.BOTH) fail(`invalid option overload ${overload}`);
  const areas = overload || OVERLOAD.NONE;
  if (areas & OVERLOAD.FILE) parseOptionArea(data, 108, 172, options, 'file');
  if (areas & OVERLOAD.SNAME) parseOptionArea(data, 44, 108, options, 'sname');

  const decoded = decodeCommonOptions(options);
  decoded.optionOverload = areas;
  return {
    op,
    htype,
    hlen,
    hops: data[3],
    xid: readUint32BE(data, 4),
    secs: readUint16BE(data, 8),
    flags: readUint16BE(data, 10),
    ciaddr: formatIPv4(data.subarray(12, 16)),
    yiaddr: formatIPv4(data.subarray(16, 20)),
    siaddr: formatIPv4(data.subarray(20, 24)),
    giaddr: formatIPv4(data.subarray(24, 28)),
    chaddr: Uint8Array.from(data.subarray(28, 44)),
    hwAddr: Uint8Array.from(data.subarray(28, 28 + hlen)),
    sname: asciiText(data, 44, 64),
    file: asciiText(data, 108, 64),
    snameBytes: Uint8Array.from(data.subarray(44, 108)),
    fileBytes: Uint8Array.from(data.subarray(108, 172)),
    options,
    ...decoded,
  };
}

// ------------------------------------------------------------------- client

/** Deterministic transaction id derived from the hardware address. */
function defaultXid(hw) {
  let xid = 0x12345678;
  for (let i = 0; i < hw.length; i++) xid = (((xid << 5) - xid + hw[i]) >>> 0);
  return xid >>> 0;
}

/**
 * A DORA/RENEW/REBIND client. `now`, `start`, `tick` and `receive` use caller
 * supplied milliseconds; backoff doubles from `initialRetransmit` (ms) up to
 * `maxRetransmit` (ms). No timer, clock or random source is consulted.
 *
 * @param {{send: Function, hwAddr?: Uint8Array, htype?: number, xid?: number,
 *          clientId?: Uint8Array, includeClientId?: boolean, hostname?: string,
 *          requestedIp?: string, paramRequestList?: number[], requestedLeaseTime?: number,
 *          mode?: 'discover'|'reboot', initialRetransmit?: number,
 *          maxRetransmit?: number, maxAttempts?: number, onBound?: Function}} config
 */
export function createDhcpClient(config = {}) {
  if (typeof config.send !== 'function') fail('client requires a send(bytes, meta) callback');
  const hw = config.hwAddr == null ? EMPTY : Uint8Array.from(toBytes(config.hwAddr));
  if (hw.length > 16) fail('hardware address exceeds 16 bytes');
  const htype = integer(config.htype == null ? 1 : config.htype, 0, 255, 'htype');
  const hlen = config.hlen == null ? hw.length : integer(config.hlen, 0, 16, 'hlen');
  const baseInterval = integer(config.initialRetransmit == null ? 4000 : config.initialRetransmit,
    1, 0x7fffffff, 'initialRetransmit');
  const maxInterval = integer(config.maxRetransmit == null ? 64000 : config.maxRetransmit,
    baseInterval, 0x7fffffff, 'maxRetransmit');
  const maxAttempts = integer(config.maxAttempts == null ? 12 : config.maxAttempts,
    1, 10000, 'maxAttempts');
  const state = {
    value: STATE.INIT,
    xid: integer(config.xid == null ? defaultXid(hw) : config.xid, 0, 0xffffffff, 'xid'),
    startTime: 0,
    interval: baseInterval,
    attempts: 0,
    nextTransmission: 0,
    offer: null,
    lease: null,
    lastAddress: config.requestedIp || null,
    lastEvent: null,
    sent: [],
    stats: { offers: 0, acks: 0, naks: 0, retransmits: 0 },
  };

  function enter(next, now) {
    state.value = next;
    state.attempts = 0;
    state.interval = baseInterval;
    state.nextTransmission = now + baseInterval;
  }

  function emit(messageType, now, details) {
    const options = new Map();
    options.set(OPT.MESSAGE_TYPE, Uint8Array.of(messageType));
    if (config.clientId != null) {
      options.set(OPT.CLIENT_IDENTIFIER, Uint8Array.from(toBytes(config.clientId)));
    } else if (config.includeClientId !== false && hw.length) {
      options.set(OPT.CLIENT_IDENTIFIER,
        concatBytes(Uint8Array.of(htype), hw));
    }
    if (config.hostname) options.set(OPT.HOSTNAME, utf8Encode(config.hostname));
    if (config.paramRequestList && config.paramRequestList.length) {
      options.set(OPT.PARAMETER_REQUEST_LIST,
        Uint8Array.from(config.paramRequestList.map((code) =>
          integer(code, 1, 254, 'requested option'))));
    }
    if (config.requestedLeaseTime != null) {
      options.set(OPT.LEASE_TIME, u32Bytes(config.requestedLeaseTime));
    }
    if (details.requestedIp) options.set(OPT.REQUESTED_IP, v4(details.requestedIp, 'requested IP'));
    if (details.serverId) options.set(OPT.SERVER_IDENTIFIER, v4(details.serverId, 'server identifier'));

    const secs = Math.min(0xffff, Math.max(0, Math.floor((now - state.startTime) / 1000)));
    const bytes = buildDhcpMessage({
      op: OP.REQUEST,
      htype,
      hlen,
      hwAddr: hw,
      xid: state.xid,
      secs,
      flags: details.broadcast ? 0x8000 : 0,
      ciaddr: details.ciaddr || '0.0.0.0',
    }, options);
    const meta = {
      destination: details.broadcast ? 'broadcast' : 'unicast',
      broadcast: !!details.broadcast,
      address: details.broadcast ? null : details.address,
      port: DHCP_SERVER_PORT,
      xid: state.xid,
      messageType,
      state: state.value,
    };
    state.sent.push({ now, messageType, meta, bytes });
    config.send(bytes, meta);
    return bytes;
  }

  /** Send the current phase's packet and arm the next deterministic retry. */
  function transmit(now) {
    let sent = false;
    if (state.value === STATE.SELECTING || state.value === STATE.EXPIRED) {
      emit(MSG.DISCOVER, now, { broadcast: true, requestedIp: state.lastAddress });
      sent = true;
    } else if (state.value === STATE.REQUESTING && state.offer) {
      emit(MSG.REQUEST, now, {
        broadcast: true,
        requestedIp: state.offer.address,
        serverId: state.offer.serverId,
      });
      sent = true;
    } else if (state.value === STATE.REBOOTING) {
      emit(MSG.REQUEST, now, { broadcast: true, requestedIp: config.requestedIp });
      sent = true;
    } else if (state.value === STATE.RENEWING && state.lease) {
      emit(MSG.REQUEST, now, {
        broadcast: false,
        address: state.lease.serverId,
        ciaddr: state.lease.address,
      });
      sent = true;
    } else if (state.value === STATE.REBINDING && state.lease) {
      emit(MSG.REQUEST, now, {
        broadcast: true,
        ciaddr: state.lease.address,
        requestedIp: state.lease.address,
      });
      sent = true;
    }
    if (sent) {
      state.attempts++;
      state.nextTransmission = now + state.interval;
      state.interval = Math.min(state.interval * 2, maxInterval);
    }
    return sent;
  }

  function start(now, mode) {
    state.startTime = now;
    state.offer = null;
    state.lease = null;
    state.lastEvent = 'START';
    const reboot = (mode || config.mode) === 'reboot';
    if (reboot && config.requestedIp) enter(STATE.REBOOTING, now);
    else enter(STATE.SELECTING, now);
    transmit(now);
    return client;
  }

  function expireLease(now) {
    state.lease = null;
    state.offer = null;
    state.lastEvent = 'EXPIRED';
    enter(STATE.EXPIRED, now);
    transmit(now);
  }

  function tick(now) {
    const active = state.value === STATE.SELECTING || state.value === STATE.REQUESTING ||
      state.value === STATE.REBOOTING || state.value === STATE.RENEWING ||
      state.value === STATE.REBINDING || state.value === STATE.EXPIRED;
    if (state.value === STATE.BOUND || state.value === STATE.RENEWING ||
        state.value === STATE.REBINDING) {
      const lease = state.lease;
      if (lease && now >= lease.expiry) {
        expireLease(now);
        return client;
      }
      if (state.value === STATE.BOUND && lease) {
        if (now >= lease.rebindAt) {
          enter(STATE.REBINDING, now);
          transmit(now);
        } else if (now >= lease.renewAt) {
          enter(STATE.RENEWING, now);
          transmit(now);
        }
        return client;
      }
      if ((state.value === STATE.RENEWING || state.value === STATE.REBINDING) &&
          lease && now >= lease.rebindAt && state.value === STATE.RENEWING) {
        enter(STATE.REBINDING, now);
        transmit(now);
        return client;
      }
    }
    if (active && now >= state.nextTransmission) {
      if (state.attempts >= maxAttempts) {
        state.lastEvent = 'RETRY_EXHAUSTED';
        state.offer = null;
        enter(STATE.SELECTING, now);
        transmit(now);
      } else {
        state.stats.retransmits++;
        transmit(now);
      }
    }
    return client;
  }

  /**
   * Consume a reply. Accepts a raw packet or an already parsed message.
   * Returns true only when the packet advanced this client's state.
   */
  function receive(packet, now) {
    const message = packet && packet.options instanceof Map
      ? packet : parseDhcpMessage(packet);
    if (message.xid !== state.xid || message.op !== OP.REPLY) return false;
    const type = message.messageType;
    if (type == null) return false;

    if (type === MSG.NAK) {
      if (state.value === STATE.RELEASED) return false;
      const expected = state.lease ? state.lease.serverId
        : (state.offer ? state.offer.serverId : null);
      if (message.serverIdentifier && expected && message.serverIdentifier !== expected) return false;
      state.stats.naks++;
      state.lastEvent = 'NAK';
      state.offer = null;
      state.lease = null;
      state.lastAddress = null;
      enter(STATE.SELECTING, now);
      transmit(now);
      return true;
    }

    const selecting = state.value === STATE.SELECTING || state.value === STATE.EXPIRED;
    if (type === MSG.OFFER && selecting) {
      if (!message.yiaddr || message.yiaddr === '0.0.0.0') return false;
      const serverId = message.serverIdentifier || message.siaddr;
      if (!serverId || serverId === '0.0.0.0') return false;
      state.stats.offers++;
      state.lastEvent = 'OFFER';
      state.offer = {
        address: message.yiaddr,
        serverId,
        message,
      };
      enter(STATE.REQUESTING, now);
      transmit(now);
      return true;
    }

    const requesting = state.value === STATE.REQUESTING || state.value === STATE.REBOOTING ||
      state.value === STATE.RENEWING || state.value === STATE.REBINDING;
    if (type === MSG.ACK && requesting) {
      const address = message.yiaddr !== '0.0.0.0' ? message.yiaddr : message.ciaddr;
      if (!address || address === '0.0.0.0') return false;
      const leaseTime = message.leaseTime == null ? 3600 : message.leaseTime;
      if (!leaseTime) return false;
      const t1 = message.t1 == null ? Math.floor(leaseTime / 2) : message.t1;
      const t2 = message.t2 == null ? Math.floor((leaseTime * 7) / 8) : message.t2;
      const serverId = message.serverIdentifier ||
        (state.offer ? state.offer.serverId : message.siaddr);
      state.lease = {
        address,
        serverId,
        leaseTime,
        t1,
        t2,
        started: now,
        expiry: now + leaseTime * 1000,
        renewAt: now + t1 * 1000,
        rebindAt: now + t2 * 1000,
        options: message.options,
        message,
      };
      state.lastAddress = address;
      state.offer = null;
      state.lastEvent = 'ACK';
      state.stats.acks++;
      enter(STATE.BOUND, now);
      if (typeof config.onBound === 'function') config.onBound(client.lease);
      return true;
    }
    return false;
  }

  function release(now) {
    if (!state.lease) return false;
    const lease = state.lease;
    emit(MSG.RELEASE, now, {
      broadcast: false,
      address: lease.serverId,
      ciaddr: lease.address,
      serverId: lease.serverId,
    });
    state.lease = null;
    state.offer = null;
    state.lastEvent = 'RELEASED';
    enter(STATE.RELEASED, now);
    return true;
  }

  const client = {
    start,
    tick,
    receive,
    release,
    get state() { return state.value; },
    get xid() { return state.xid; },
    get lease() { return state.lease ? { ...state.lease } : null; },
    get offer() { return state.offer ? { ...state.offer } : null; },
    get sent() { return state.sent.slice(); },
    get transmissions() { return state.sent.length; },
    get lastEvent() { return state.lastEvent; },
    get stats() { return { ...state.stats }; },
  };
  return client;
}

// ------------------------------------------------------------------- server

/** @returns {{network: string, prefix: number, mask: string, broadcast: string}} */
function subnetInfo(config) {
  const text = config.subnet == null ? '192.168.1.0/24' : String(config.subnet);
  let network;
  let prefix;
  if (text.includes('/')) {
    try {
      const cidr = parseCidr(text);
      network = cidr.network;
      prefix = cidr.prefix;
    } catch {
      fail(`invalid subnet ${text}`);
    }
  } else {
    network = v4(text, 'subnet');
    prefix = integer(config.prefix == null ? 24 : config.prefix, 0, 32, 'subnet prefix');
  }
  const mask = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    mask[i] = bits === 0 ? 0 : (0xff << (8 - bits)) & 0xff;
  }
  return {
    network: formatIPv4(network),
    prefix,
    mask: formatIPv4(mask),
    broadcast: config.broadcast == null
      ? formatIPv4(broadcastAddress(network, prefix))
      : formatIPv4(v4(config.broadcast, 'broadcast address')),
  };
}

/** @returns {number[]} network-order addresses as 32-bit integers */
function poolNumbers(pool) {
  if (pool && !Array.isArray(pool) && typeof pool === 'object') {
    const start = readUint32BE(v4(pool.start, 'pool start'), 0);
    const end = readUint32BE(v4(pool.end, 'pool end'), 0);
    if (end < start) fail('pool end precedes pool start');
    if (end - start > 65535) fail('pool range exceeds 65536 addresses');
    const out = [];
    for (let n = start; n <= end; n++) out.push(n >>> 0);
    return out;
  }
  if (!Array.isArray(pool) || !pool.length) fail('server requires a non-empty pool');
  return pool.map((address) => readUint32BE(v4(address, 'pool address'), 0));
}

/** @param {number} value @returns {string} */
function addressText(value) {
  const out = new Uint8Array(4);
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return formatIPv4(out);
}

/** Stable key for duplicate-client detection: option 61, else htype + chaddr. */
function clientKey(message) {
  if (message.clientIdentifier && message.clientIdentifier.length) {
    return `id:${bytesToHex(message.clientIdentifier)}`;
  }
  return `hw:${message.htype}:${bytesToHex(message.hwAddr)}`;
}

/**
 * Deterministic DHCP server. Leases are allocated in pool order and expire
 * only when `tick(now)` is called; no clock, socket or timer is touched.
 *
 * @param {{send: Function, pool: any, subnet?: string, routers?: string[],
 *          dns?: string[], domain?: string, leaseTime?: number, offerTime?: number,
 *          mtu?: number, ntp?: string[], serverId?: string, t1?: number,
 *          t2?: number, broadcast?: string}} config
 */
export function createDhcpServer(config = {}) {
  if (typeof config.send !== 'function') fail('server requires a send(bytes, meta) callback');
  const subnet = subnetInfo(config);
  const pool = poolNumbers(config.pool);
  const poolSet = new Set(pool);
  const routers = (config.routers || []).map((address) => formatIPv4(v4(address, 'router')));
  const dns = (config.dns || []).map((address) => formatIPv4(v4(address, 'DNS server')));
  const ntp = (config.ntp || []).map((address) => formatIPv4(v4(address, 'NTP server')));
  const serverId = formatIPv4(v4(
    config.serverId != null ? config.serverId
      : (routers.length ? routers[0] : addressText((readUint32BE(v4(subnet.network), 0) + 1) >>> 0)),
    'server identifier'));
  const leaseTime = integer(config.leaseTime == null ? 3600 : config.leaseTime,
    1, 0xffffffff, 'leaseTime');
  const offerTime = integer(config.offerTime == null ? 60 : config.offerTime,
    1, 0xffffffff, 'offerTime');
  const t1 = integer(config.t1 == null ? Math.floor(leaseTime / 2) : config.t1,
    0, 0xffffffff, 'T1');
  const t2 = integer(config.t2 == null ? Math.floor((leaseTime * 7) / 8) : config.t2,
    0, 0xffffffff, 'T2');
  const mtu = config.mtu == null ? null : integer(config.mtu, 68, 0xffff, 'MTU');
  /** @type {Map<string, object>} address -> lease record */
  const leases = new Map();
  /** @type {Map<string, string>} client key -> address */
  const clients = new Map();
  const stats = {
    discovers: 0, offers: 0, requests: 0, acks: 0, naks: 0,
    releases: 0, declines: 0, expired: 0, noOffer: 0,
  };

  function removeLease(address) {
    const record = leases.get(address);
    if (!record) return false;
    leases.delete(address);
    if (clients.get(record.key) === address) clients.delete(record.key);
    return true;
  }

  /** Drop offers and leases whose deadline has passed. */
  function expire(now) {
    let count = 0;
    for (const [address, record] of leases) {
      if (now >= record.expires) {
        removeLease(address);
        count++;
      }
    }
    stats.expired += count;
    return count;
  }

  function addressBytesList(list) {
    return concatBytes(...list.map((address) => v4(address, 'address list')));
  }

  function replyOptions(type) {
    const options = new Map();
    options.set(OPT.MESSAGE_TYPE, Uint8Array.of(type));
    options.set(OPT.SERVER_IDENTIFIER, v4(serverId, 'server identifier'));
    if (type === MSG.NAK) return options;
    options.set(OPT.LEASE_TIME, u32Bytes(leaseTime));
    options.set(OPT.SUBNET_MASK, v4(subnet.mask, 'subnet mask'));
    options.set(OPT.BROADCAST_ADDRESS, v4(subnet.broadcast, 'broadcast address'));
    options.set(OPT.RENEW_T1, u32Bytes(t1));
    options.set(OPT.REBIND_T2, u32Bytes(t2));
    if (routers.length) options.set(OPT.ROUTERS, addressBytesList(routers));
    if (dns.length) options.set(OPT.DNS_SERVERS, addressBytesList(dns));
    if (ntp.length) options.set(OPT.NTP_SERVERS, addressBytesList(ntp));
    if (config.domain) options.set(OPT.DOMAIN_NAME, utf8Encode(config.domain));
    if (mtu != null) options.set(OPT.INTERFACE_MTU, u16Bytes(mtu));
    return options;
  }

  function sendReply(type, request, address) {
    const bytes = buildDhcpMessage({
      op: OP.REPLY,
      htype: request.htype,
      hlen: request.hlen,
      hwAddr: request.hwAddr,
      xid: request.xid,
      secs: request.secs,
      flags: request.flags,
      ciaddr: request.ciaddr,
      yiaddr: address,
      siaddr: serverId,
      giaddr: request.giaddr,
    }, replyOptions(type));
    const broadcast = request.giaddr === '0.0.0.0' && request.ciaddr === '0.0.0.0';
    const destination = broadcast ? null
      : (request.giaddr !== '0.0.0.0' ? request.giaddr : request.ciaddr);
    const meta = {
      destination: broadcast ? 'broadcast' : 'unicast',
      broadcast,
      address: destination,
      port: DHCP_CLIENT_PORT,
      xid: request.xid,
      messageType: type,
      yiaddr: address,
    };
    config.send(bytes, meta);
    return bytes;
  }

  /** Pick a free address, preferring a valid request or an existing lease. */
  function allocate(now, key, preferred) {
    if (preferred != null) {
      const value = readUint32BE(v4(preferred, 'requested IP'), 0);
      if (poolSet.has(value)) {
        const record = leases.get(preferred);
        if (!record || record.key === key) return preferred;
      }
    }
    const existing = clients.get(key);
    if (existing != null) {
      const record = leases.get(existing);
      if (record && now < record.expires) return existing;
    }
    for (const value of pool) {
      const address = addressText(value);
      if (!leases.has(address)) return address;
    }
    return null;
  }

  function discover(message, now) {
    stats.discovers++;
    const key = clientKey(message);
    let address = allocate(now, key, null);
    if (!address) {
      stats.noOffer++;
      return null;
    }
    let record = leases.get(address);
    if (!record) {
      record = {
        address,
        key,
        clientId: message.clientIdentifier
          ? Uint8Array.from(message.clientIdentifier) : null,
        hwAddr: Uint8Array.from(message.hwAddr),
        hostname: message.hostname || null,
        phase: 'OFFER',
        started: now,
        expires: now + offerTime * 1000,
      };
      leases.set(address, record);
      clients.set(key, address);
    }
    stats.offers++;
    return sendReply(MSG.OFFER, message, address);
  }

  function request(message, now) {
    stats.requests++;
    const key = clientKey(message);
    const requested = message.requestedIp ||
      (message.ciaddr !== '0.0.0.0' ? message.ciaddr : null);
    if (requested != null && !poolSet.has(readUint32BE(v4(requested, 'requested IP'), 0))) {
      stats.naks++;
      return sendReply(MSG.NAK, message, '0.0.0.0');
    }
    if (requested != null) {
      const holder = leases.get(requested);
      if (holder && now < holder.expires && holder.key !== key) {
        stats.naks++;
        return sendReply(MSG.NAK, message, '0.0.0.0');
      }
    }
    const address = allocate(now, key, requested);
    if (!address) {
      stats.naks++;
      return sendReply(MSG.NAK, message, '0.0.0.0');
    }
    const existing = clients.get(key);
    if (existing && existing !== address) removeLease(existing);
    const previous = leases.get(address);
    const record = {
      address,
      key,
      clientId: message.clientIdentifier
        ? Uint8Array.from(message.clientIdentifier) : null,
      hwAddr: Uint8Array.from(message.hwAddr),
      hostname: message.hostname || (previous && previous.hostname) || null,
      phase: 'ACK',
      started: now,
      expires: now + leaseTime * 1000,
    };
    leases.set(address, record);
    clients.set(key, address);
    stats.acks++;
    return sendReply(MSG.ACK, message, address);
  }

  /**
   * Consume one client packet. Returns the reply bytes, or null when the
   * server intentionally stays silent (RELEASE, DECLINE, unusable DISCOVER).
   */
  function receive(packet, now) {
    const message = parseDhcpMessage(packet);
    if (message.op !== OP.REQUEST || message.messageType == null) return null;
    expire(now);
    if (message.messageType === MSG.DISCOVER) return discover(message, now);
    if (message.messageType === MSG.REQUEST) return request(message, now);
    if (message.messageType === MSG.RELEASE) {
      const key = clientKey(message);
      const address = message.ciaddr !== '0.0.0.0' ? message.ciaddr : clients.get(key);
      if (address) removeLease(address);
      stats.releases++;
      return null;
    }
    if (message.messageType === MSG.DECLINE) {
      const key = clientKey(message);
      const address = message.requestedIp;
      const record = address ? leases.get(address) : null;
      if (record && record.key === key) removeLease(address);
      stats.declines++;
      return null;
    }
    return null;
  }

  const server = {
    receive,
    tick: expire,
    stats,
    get leases() { return leases; },
    get clients() { return clients; },
    get pool() { return pool.map(addressText); },
    get serverId() { return serverId; },
    get subnet() { return { ...subnet }; },
    config: { leaseTime, offerTime, t1, t2, mtu, routers, dns, ntp, domain: config.domain || null },
  };
  return server;
}
