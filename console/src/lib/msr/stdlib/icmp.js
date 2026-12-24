/**
 * Pure-JS ICMPv4 and ICMPv6 messages.
 *
 * ICMPv6 covers error messages, echo (RFC 4443), Neighbor Discovery (RFC 4861)
 * and address configuration (RFC 4862). Every builder and parser takes the
 * IPv6 source/destination so the pseudo-header checksum can be computed or
 * validated. Nothing here touches a socket or the clock.
 */

import { concatBytes, toBytes } from './bytes.js';
import { parseMac } from './ethernet.js';
import {
  addChecksum, checksum16, parseAddress, pseudoHeaderSum, readUint16BE, readUint32BE,
  writeUint16BE, writeUint32BE,
} from './ip.js';

export const ICMP_TYPE = Object.freeze({
  ECHO_REPLY: 0,
  DEST_UNREACHABLE: 3,
  SOURCE_QUENCH: 4,
  REDIRECT: 5,
  ECHO_REQUEST: 8,
  TIME_EXCEEDED: 11,
  PARAMETER_PROBLEM: 12,
  TIMESTAMP_REQUEST: 13,
  TIMESTAMP_REPLY: 14,
});

/** ICMPv6 message types (RFC 4443, RFC 4861, RFC 2710). */
export const ICMPV6_TYPE = Object.freeze({
  DEST_UNREACHABLE: 1,
  PACKET_TOO_BIG: 2,
  TIME_EXCEEDED: 3,
  PARAMETER_PROBLEM: 4,
  MLD_QUERY: 130,
  MLD_REPORT: 131,
  MLD_DONE: 132,
  ECHO_REQUEST: 128,
  ECHO_REPLY: 129,
  ROUTER_SOLICITATION: 133,
  ROUTER_ADVERTISEMENT: 134,
  NEIGHBOR_SOLICITATION: 135,
  NEIGHBOR_ADVERTISEMENT: 136,
  REDIRECT: 137,
});

/** Neighbor Discovery option types. */
export const ICMPV6_OPTION = Object.freeze({
  SOURCE_LINK_LAYER_ADDRESS: 1,
  TARGET_LINK_LAYER_ADDRESS: 2,
  PREFIX_INFORMATION: 3,
  REDIRECTED_HEADER: 4,
  MTU: 5,
});

/** Neighbor Advertisement flag bits (byte 4 of the message). */
export const ND_FLAG = Object.freeze({ ROUTER: 0x80, SOLICITED: 0x40, OVERRIDE: 0x20 });

/** Prefix Information flag bits. */
export const PI_FLAG = Object.freeze({ ON_LINK: 0x80, AUTONOMOUS: 0x40, ROUTER_ADDRESS: 0x20 });

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseIcmpv4(input) {
  const data = toBytes(input);
  if (data.length < 8) throw new Error('icmp: message shorter than 8 bytes');
  return {
    type: data[0],
    code: data[1],
    checksum: readUint16BE(data, 2),
    validChecksum: checksum16(data) === 0,
    rest: readUint32BE(data, 4),
    payload: data.subarray(8),
    data,
  };
}

/**
 * @param {object} message
 * @returns {Uint8Array}
 */
export function buildIcmpv4(message) {
  const payload = toBytes(message.payload);
  const out = new Uint8Array(8 + payload.length);
  out[0] = message.type & 0xff;
  out[1] = (message.code || 0) & 0xff;
  let rest = message.rest == null ? 0 : Number(message.rest) >>> 0;
  if (message.id != null || message.sequence != null) {
    rest = (((message.id || 0) & 0xffff) << 16) | ((message.sequence || 0) & 0xffff);
  }
  writeUint32BE(out, 4, rest);
  out.set(payload, 8);
  writeUint16BE(out, 2, checksum16(out));
  return out;
}

/**
 * @param {{id?: number, sequence?: number, payload?: any, code?: number}} message
 * @returns {Uint8Array}
 */
export function buildIcmpEchoRequest(message = {}) {
  return buildIcmpv4({
    type: ICMP_TYPE.ECHO_REQUEST,
    code: message.code || 0,
    id: message.id || 0,
    sequence: message.sequence || 0,
    payload: message.payload,
  });
}

/**
 * @param {object} request parsed ICMP echo request
 * @returns {Uint8Array}
 */
export function buildIcmpEchoReply(request) {
  return buildIcmpv4({
    type: ICMP_TYPE.ECHO_REPLY,
    code: 0,
    rest: request.rest,
    payload: request.payload,
  });
}

// ------------------------------------------------------------------- ICMPv6

/** @param {any} value @returns {Uint8Array} exactly 16 bytes */
function addressBytes(value) {
  const data = typeof value === 'string' ? parseAddress(value) : toBytes(value);
  if (data.length !== 16) throw new Error('icmp: ICMPv6 addresses must be 16 bytes');
  return Uint8Array.from(data);
}

/** @param {Uint8Array} src @param {Uint8Array} dst */
function requireEnds(src, dst) {
  if (src == null || dst == null) {
    throw new Error('icmp: ICMPv6 message builders require src and dst');
  }
}

/**
 * Compute the checksum of a complete ICMPv6 message. The checksum field is
 * treated as zero while summing; the returned value is the complemented sum.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} message
 * @param {any} src
 * @param {any} dst
 * @returns {number}
 */
export function computeIcmpv6Checksum(message, src, dst) {
  requireEnds(src, dst);
  const data = Uint8Array.from(toBytes(message));
  writeUint16BE(data, 2, 0);
  const sum = pseudoHeaderSum(58, addressBytes(src), addressBytes(dst), data.length);
  return (~addChecksum(data, sum)) & 0xffff;
}

/**
 * Decode a TLV option list. A zero length, a truncated option and an invalid
 * length for a known option are all hard errors: silently skipping them would
 * make a forged Neighbor Discovery message look valid.
 * @param {Uint8Array} data
 * @returns {object[]}
 */
function parseNdpOptions(data) {
  const options = [];
  let offset = 0;
  while (offset < data.length) {
    if (offset + 2 > data.length) throw new Error('icmp: truncated ICMPv6 option header');
    const type = data[offset];
    const length = data[offset + 1] * 8;
    if (length === 0) throw new Error(`icmp: invalid ICMPv6 option length for type ${type}`);
    if (offset + length > data.length) throw new Error('icmp: truncated ICMPv6 option');
    const value = data.subarray(offset + 2, offset + length);
    const option = { type, length, data: data.subarray(offset, offset + length) };
    if (type === ICMPV6_OPTION.SOURCE_LINK_LAYER_ADDRESS ||
      type === ICMPV6_OPTION.TARGET_LINK_LAYER_ADDRESS) {
      if (length !== 8) throw new Error('icmp: invalid link-layer address option length');
      option.mac = Uint8Array.from(value.subarray(0, 6));
    } else if (type === ICMPV6_OPTION.PREFIX_INFORMATION) {
      if (length !== 32) throw new Error('icmp: invalid prefix information option length');
      option.prefixLength = data[offset + 2];
      option.onLink = (data[offset + 3] & PI_FLAG.ON_LINK) !== 0;
      option.autonomous = (data[offset + 3] & PI_FLAG.AUTONOMOUS) !== 0;
      option.routerAddress = (data[offset + 3] & PI_FLAG.ROUTER_ADDRESS) !== 0;
      option.validLifetime = readUint32BE(data, offset + 4);
      option.preferredLifetime = readUint32BE(data, offset + 8);
      option.prefix = Uint8Array.from(data.subarray(offset + 16, offset + 32));
    } else if (type === ICMPV6_OPTION.MTU) {
      if (length !== 8) throw new Error('icmp: invalid MTU option length');
      option.mtu = readUint32BE(data, offset + 4);
    }
    options.push(option);
    offset += length;
  }
  return options;
}

/** @param {object[]} options @returns {Uint8Array} */
function encodeNdpOptions(options = []) {
  const parts = [];
  for (const option of options) {
    const type = Number(option.type);
    if (option.bytes != null) {
      const bytes = toBytes(option.bytes);
      if (bytes.length < 8 || bytes.length % 8 !== 0 || bytes[0] !== type) {
        throw new Error('icmp: invalid raw ICMPv6 option');
      }
      parts.push(Uint8Array.from(bytes));
    } else if (type === ICMPV6_OPTION.PREFIX_INFORMATION) {
      const prefix = addressBytes(option.prefix);
      const length = Number(option.prefixLength == null ? 64 : option.prefixLength);
      if (!Number.isInteger(length) || length < 0 || length > 128) {
        throw new Error('icmp: invalid prefix information length');
      }
      const bytes = new Uint8Array(32);
      bytes[0] = type;
      bytes[1] = 4;
      bytes[2] = length;
      let flags = 0;
      if (option.onLink) flags |= PI_FLAG.ON_LINK;
      if (option.autonomous) flags |= PI_FLAG.AUTONOMOUS;
      if (option.routerAddress) flags |= PI_FLAG.ROUTER_ADDRESS;
      bytes[3] = flags;
      writeUint32BE(bytes, 4, option.validLifetime == null ? 0 : Number(option.validLifetime) >>> 0);
      writeUint32BE(bytes, 8, option.preferredLifetime == null ? 0 : Number(option.preferredLifetime) >>> 0);
      bytes.set(prefix, 16);
      parts.push(bytes);
    } else if (type === ICMPV6_OPTION.MTU) {
      const bytes = new Uint8Array(8);
      bytes[0] = type;
      bytes[1] = 1;
      writeUint32BE(bytes, 4, Number(option.mtu || 0) >>> 0);
      parts.push(bytes);
    } else if (option.mac != null || option.linkLayerAddress != null) {
      const value = option.mac == null ? option.linkLayerAddress : option.mac;
      const mac = typeof value === 'string' ? parseMac(value) : toBytes(value);
      if (mac.length !== 6) throw new Error('icmp: link-layer address option needs 6 bytes');
      const bytes = new Uint8Array(8);
      bytes[0] = type;
      bytes[1] = 1;
      bytes.set(mac, 2);
      parts.push(bytes);
    } else if (option.data != null) {
      const value = toBytes(option.data);
      if ((value.length + 2) % 8 !== 0) throw new Error('icmp: ICMPv6 option data must fill an 8-byte block');
      const bytes = new Uint8Array(value.length + 2);
      bytes[0] = type;
      bytes[1] = (bytes.length / 8) & 0xff;
      bytes.set(value, 2);
      parts.push(bytes);
    } else {
      throw new Error(`icmp: unsupported ICMPv6 option type ${type}`);
    }
  }
  return parts.length ? concatBytes(...parts) : new Uint8Array(0);
}

/** @param {number} type @returns {number} offset where NDP options begin */
function optionsOffset(type) {
  if (type === ICMPV6_TYPE.NEIGHBOR_SOLICITATION || type === ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT) return 24;
  if (type === ICMPV6_TYPE.REDIRECT) return 40;
  if (type === ICMPV6_TYPE.ROUTER_ADVERTISEMENT) return 16;
  if (type === ICMPV6_TYPE.ROUTER_SOLICITATION) return 8;
  return -1;
}

/**
 * Parse an ICMPv6 message. Known message types expose their structured fields
 * and NDP options in addition to the common header. The legacy `rest`/`payload`
 * fields are always present.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {object}
 */
export function parseIcmpv6(input, src, dst) {
  const data = toBytes(input);
  if (data.length < 8) throw new Error('icmp: message shorter than 8 bytes');
  const validChecksum = src && dst ? computeIcmpv6Checksum(data, src, dst) === readUint16BE(data, 2) : null;
  const type = data[0];
  const rest = readUint32BE(data, 4);
  const message = {
    type,
    code: data[1],
    checksum: readUint16BE(data, 2),
    validChecksum,
    rest,
    payload: data.subarray(8),
    data,
    options: [],
    id: null,
    sequence: null,
    target: null,
    destination: null,
    groupAddress: null,
  };
  if (type === ICMPV6_TYPE.ECHO_REQUEST || type === ICMPV6_TYPE.ECHO_REPLY) {
    message.id = (rest >>> 16) & 0xffff;
    message.sequence = rest & 0xffff;
  } else if (type === ICMPV6_TYPE.NEIGHBOR_SOLICITATION ||
    type === ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT || type === ICMPV6_TYPE.REDIRECT) {
    if (data.length >= 24) message.target = data.subarray(8, 24);
    if (type === ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT) message.flags = data[4];
    if (type === ICMPV6_TYPE.REDIRECT && data.length >= 40) {
      message.destination = data.subarray(24, 40);
    }
  } else if (type === ICMPV6_TYPE.ROUTER_ADVERTISEMENT) {
    message.curly = (data[4] & 0x80) !== 0;
    message.other = (data[4] & 0x40) !== 0;
    message.routerLifetime = readUint16BE(data, 6);
    message.reachableTime = data.length >= 12 ? readUint32BE(data, 8) : 0;
    message.retransTimer = data.length >= 16 ? readUint32BE(data, 12) : 0;
  } else if (type === ICMPV6_TYPE.MLD_QUERY || type === ICMPV6_TYPE.MLD_REPORT ||
    type === ICMPV6_TYPE.MLD_DONE) {
    message.maxResponseDelay = (rest >>> 16) & 0xffff;
    if (data.length >= 24) message.groupAddress = data.subarray(8, 24);
  }
  const offset = optionsOffset(type);
  if (offset >= 0 && data.length > offset) message.options = parseNdpOptions(data.subarray(offset));
  return message;
}

/**
 * @param {object} message
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildIcmpv6(message, src, dst) {
  const header = toBytes(message.header);
  const options = message.options ? encodeNdpOptions(message.options) : new Uint8Array(0);
  const payload = toBytes(message.payload);
  const out = new Uint8Array(8 + header.length + options.length + payload.length);
  out[0] = message.type & 0xff;
  out[1] = (message.code || 0) & 0xff;
  let rest = message.rest == null ? 0 : Number(message.rest) >>> 0;
  if (message.id != null || message.sequence != null) {
    rest = (((message.id || 0) & 0xffff) << 16) | ((message.sequence || 0) & 0xffff);
  }
  writeUint32BE(out, 4, rest);
  out.set(header, 8);
  out.set(options, 8 + header.length);
  if (payload.length) out.set(payload, 8 + header.length + options.length);
  if (src && dst) writeUint16BE(out, 2, computeIcmpv6Checksum(out, src, dst));
  return out;
}

/**
 * @param {object} parsed
 * @param {number} type
 * @param {number} minLength
 * @param {string} label
 * @returns {object}
 */
function requireIcmpv6(parsed, type, minLength, label) {
  if (parsed.type !== type) throw new Error(`icmp: expected ${label}`);
  if (parsed.data.length < minLength) throw new Error(`icmp: truncated ${label}`);
  if (parsed.validChecksum === false) throw new Error(`icmp: invalid ICMPv6 checksum for ${label}`);
  return parsed;
}

/**
 * @param {{id?: number, sequence?: number, payload?: any, code?: number}} message
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildIcmpv6EchoRequest(message = {}, src, dst) {
  requireEnds(src, dst);
  return buildIcmpv6({
    type: ICMPV6_TYPE.ECHO_REQUEST,
    code: message.code || 0,
    id: message.id == null ? 0 : message.id,
    sequence: message.sequence == null ? 0 : message.sequence,
    payload: message.payload,
  }, src, dst);
}

/**
 * @param {object} request parsed ICMPv6 echo request
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildIcmpv6EchoReply(request, src, dst) {
  requireEnds(src, dst);
  const rest = request.rest || 0;
  return buildIcmpv6({
    type: ICMPV6_TYPE.ECHO_REPLY,
    code: 0,
    id: request.id == null ? (rest >>> 16) & 0xffff : request.id,
    sequence: request.sequence == null ? rest & 0xffff : request.sequence,
    payload: request.payload,
  }, src, dst);
}

/**
 * @param {{target: any, options?: object[], payload?: any}} message
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildNeighborSolicitation(message, src, dst) {
  requireEnds(src, dst);
  return buildIcmpv6({
    type: ICMPV6_TYPE.NEIGHBOR_SOLICITATION,
    code: 0,
    header: addressBytes(message.target),
    options: message.options,
    payload: message.payload,
  }, src, dst);
}

/** @param {object} input @param {Uint8Array} src @param {Uint8Array} dst @returns {object} */
export function parseNeighborSolicitation(input, src, dst) {
  requireEnds(src, dst);
  return requireIcmpv6(parseIcmpv6(input, src, dst), ICMPV6_TYPE.NEIGHBOR_SOLICITATION, 24,
    'Neighbor Solicitation');
}

/**
 * @param {{target: any, flags?: number, router?: boolean, solicited?: boolean,
 *   override?: boolean, options?: object[], payload?: any}} message
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildNeighborAdvertisement(message, src, dst) {
  requireEnds(src, dst);
  let flags = message.flags;
  if (flags == null) {
    flags = (message.router ? ND_FLAG.ROUTER : 0) |
      (message.solicited ? ND_FLAG.SOLICITED : 0) |
      (message.override ? ND_FLAG.OVERRIDE : 0);
  }
  return buildIcmpv6({
    type: ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT,
    code: 0,
    rest: (Number(flags) & 0xff) << 24,
    header: addressBytes(message.target),
    options: message.options,
    payload: message.payload,
  }, src, dst);
}

/** @param {object} input @param {Uint8Array} src @param {Uint8Array} dst @returns {object} */
export function parseNeighborAdvertisement(input, src, dst) {
  requireEnds(src, dst);
  return requireIcmpv6(parseIcmpv6(input, src, dst), ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT, 24,
    'Neighbor Advertisement');
}

/**
 * @param {{options?: object[], payload?: any}} [message]
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildRouterSolicitation(message = {}, src, dst) {
  requireEnds(src, dst);
  return buildIcmpv6({
    type: ICMPV6_TYPE.ROUTER_SOLICITATION,
    code: 0,
    options: message.options,
    payload: message.payload,
  }, src, dst);
}

/** @param {object} input @param {Uint8Array} src @param {Uint8Array} dst @returns {object} */
export function parseRouterSolicitation(input, src, dst) {
  requireEnds(src, dst);
  return requireIcmpv6(parseIcmpv6(input, src, dst), ICMPV6_TYPE.ROUTER_SOLICITATION, 8,
    'Router Solicitation');
}

/**
 * @param {{curly?: boolean, other?: boolean, routerLifetime?: number,
 *   reachableTime?: number, retransTimer?: number, options?: object[], payload?: any}} [message]
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildRouterAdvertisement(message = {}, src, dst) {
  requireEnds(src, dst);
  const header = new Uint8Array(8);
  writeUint32BE(header, 0, message.reachableTime == null ? 0 : Number(message.reachableTime) >>> 0);
  writeUint32BE(header, 4, message.retransTimer == null ? 0 : Number(message.retransTimer) >>> 0);
  const rest = ((message.curly ? 0x80 : 0) | (message.other ? 0x40 : 0)) << 24 |
    (message.routerLifetime == null ? 1800 : Number(message.routerLifetime) & 0xffff);
  return buildIcmpv6({
    type: ICMPV6_TYPE.ROUTER_ADVERTISEMENT,
    code: 0,
    rest,
    header,
    options: message.options,
    payload: message.payload,
  }, src, dst);
}

/** @param {object} input @param {Uint8Array} src @param {Uint8Array} dst @returns {object} */
export function parseRouterAdvertisement(input, src, dst) {
  requireEnds(src, dst);
  return requireIcmpv6(parseIcmpv6(input, src, dst), ICMPV6_TYPE.ROUTER_ADVERTISEMENT, 16,
    'Router Advertisement');
}

/**
 * @param {{type?: number, maxResponseDelay?: number, groupAddress?: any, payload?: any}} message
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @returns {Uint8Array}
 */
export function buildMld(message = {}, src, dst) {
  requireEnds(src, dst);
  const type = message.type == null ? ICMPV6_TYPE.MLD_REPORT : Number(message.type);
  if (type !== ICMPV6_TYPE.MLD_QUERY && type !== ICMPV6_TYPE.MLD_REPORT &&
    type !== ICMPV6_TYPE.MLD_DONE) {
    throw new Error(`icmp: invalid MLD message type ${type}`);
  }
  return buildIcmpv6({
    type,
    code: 0,
    rest: type === ICMPV6_TYPE.MLD_QUERY
      ? ((Number(message.maxResponseDelay || 0) & 0xffff) << 16) : 0,
    header: addressBytes(message.groupAddress == null ? message.multicastAddress : message.groupAddress),
    payload: message.payload,
  }, src, dst);
}

/** @param {object} message @param {Uint8Array} src @param {Uint8Array} dst @returns {Uint8Array} */
export function buildMldQuery(message, src, dst) {
  return buildMld({ ...message, type: ICMPV6_TYPE.MLD_QUERY }, src, dst);
}

/** @param {object} message @param {Uint8Array} src @param {Uint8Array} dst @returns {Uint8Array} */
export function buildMldReport(message, src, dst) {
  return buildMld({ ...message, type: ICMPV6_TYPE.MLD_REPORT }, src, dst);
}

/** @param {object} message @param {Uint8Array} src @param {Uint8Array} dst @returns {Uint8Array} */
export function buildMldDone(message, src, dst) {
  return buildMld({ ...message, type: ICMPV6_TYPE.MLD_DONE }, src, dst);
}

/** @param {object} input @param {Uint8Array} src @param {Uint8Array} dst @returns {object} */
export function parseMld(input, src, dst) {
  requireEnds(src, dst);
  const parsed = parseIcmpv6(input, src, dst);
  if (parsed.type !== ICMPV6_TYPE.MLD_QUERY && parsed.type !== ICMPV6_TYPE.MLD_REPORT &&
    parsed.type !== ICMPV6_TYPE.MLD_DONE) throw new Error('icmp: expected MLD message');
  if (parsed.data.length < 24) throw new Error('icmp: truncated MLD message');
  if (parsed.validChecksum === false) throw new Error('icmp: invalid ICMPv6 checksum for MLD');
  return parsed;
}

export { readUint16BE };
