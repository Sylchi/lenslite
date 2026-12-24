/**
 * Pure-JS IPv4/IPv6 addresses, packets, checksums and fragmentation.
 *
 * Everything works on `Uint8Array`. Address helpers accept the usual textual
 * forms, packet builders fill in lengths and checksums, and parsers expose the
 * header fields plus the transport payload. No external networking API is used.
 */

import { concatBytes, toBytes } from './bytes.js';

export const PROTOCOL = Object.freeze({
  ICMP: 1,
  IGMP: 2,
  TCP: 6,
  UDP: 17,
  ICMPV6: 58,
  IPV6_FRAGMENT: 44,
  IPV6_HOPOPTS: 0,
  IPV6_ROUTING: 43,
  IPV6_DSTOPTS: 60,
  IPV6_AH: 51,
});

/** @param {number} value @param {number} [max] @returns {number} */
function uint(value, max = 0xffffffff) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new RangeError(`ip: integer out of range: ${value}`);
  }
  return n;
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
export function readUint8(data, offset) {
  if (offset < 0 || offset >= data.length) throw new RangeError('ip: read past end');
  return data[offset];
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
export function readUint16BE(data, offset) {
  if (offset < 0 || offset + 2 > data.length) throw new RangeError('ip: read past end');
  return (data[offset] << 8) | data[offset + 1];
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
export function readUint32BE(data, offset) {
  if (offset < 0 || offset + 4 > data.length) throw new RangeError('ip: read past end');
  return ((data[offset] * 0x1000000) + (data[offset + 1] << 16) +
    (data[offset + 2] << 8) + data[offset + 3]) >>> 0;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeUint8(data, offset, value) {
  data[offset] = value & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeUint16BE(data, offset, value) {
  data[offset] = (value >>> 8) & 0xff;
  data[offset + 1] = value & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeUint32BE(data, offset, value) {
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

/** @param {number} value @returns {number} */
function fold(value) {
  let sum = value;
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return sum;
}

/**
 * Add bytes to a running one's-complement sum (not complemented).
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [initial]
 * @returns {number}
 */
export function addChecksum(input, initial = 0) {
  const data = toBytes(input);
  let sum = initial & 0xffff;
  let i = 0;
  for (; i + 1 < data.length; i += 2) {
    sum = fold(sum + ((data[i] << 8) | data[i + 1]));
  }
  if (i < data.length) sum = fold(sum + (data[i] << 8));
  return sum;
}

/**
 * Internet checksum (RFC 1071) with optional initial sum.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [initial]
 * @returns {number} 16-bit checksum, already complemented
 */
export function checksum16(input, initial = 0) {
  return (~addChecksum(input, initial)) & 0xffff;
}

/**
 * Verify an embedded checksum by including the field itself.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {boolean}
 */
export function verifyChecksum16(input) {
  return addChecksum(input) === 0xffff;
}

// ------------------------------------------------------------------ addresses

const IPV4_PART = /^(0|[1-9][0-9]{0,2})$/;

/**
 * @param {string} text
 * @returns {Uint8Array} four bytes
 */
export function parseIPv4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4) throw new Error(`ip: invalid IPv4 address "${text}"`);
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!IPV4_PART.test(parts[i])) throw new Error(`ip: invalid IPv4 address "${text}"`);
    const value = Number(parts[i]);
    if (value > 255) throw new Error(`ip: invalid IPv4 address "${text}"`);
    out[i] = value;
  }
  return out;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} address @returns {string} */
export function formatIPv4(address) {
  const data = toBytes(address);
  if (data.length !== 4) throw new Error('ip: IPv4 address must be 4 bytes');
  return `${data[0]}.${data[1]}.${data[2]}.${data[3]}`;
}

/**
 * Parse an IPv6 address, including `::` compression and a dotted IPv4 tail.
 * @param {string} text
 * @returns {Uint8Array} sixteen bytes
 */
export function parseIPv6(text) {
  let source = String(text);
  const zone = source.indexOf('%');
  if (zone >= 0) source = source.slice(0, zone);
  if (!source) throw new Error(`ip: invalid IPv6 address "${text}"`);
  if (source === '::') return new Uint8Array(16);

  const halves = source.split('::');
  if (halves.length > 2) throw new Error(`ip: invalid IPv6 address "${text}"`);
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  const groups = [];
  const parseGroups = (list) => {
    for (let i = 0; i < list.length; i++) {
      const part = list[i];
      if (i === list.length - 1 && part.includes('.')) {
        const v4 = parseIPv4(part);
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
          throw new Error(`ip: invalid IPv6 address "${text}"`);
        }
        groups.push(parseInt(part, 16));
      }
    }
  };
  parseGroups(left);
  const leftCount = groups.length;
  if (halves.length === 2) {
    const tail = [];
    const saved = groups.slice();
    groups.length = 0;
    // Parse the right half into a temporary list.
    const parseRight = (list) => {
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const part = list[i];
        if (i === list.length - 1 && part.includes('.')) {
          const v4 = parseIPv4(part);
          out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        } else {
          if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
            throw new Error(`ip: invalid IPv6 address "${text}"`);
          }
          out.push(parseInt(part, 16));
        }
      }
      return out;
    };
    tail.push(...parseRight(right));
    const missing = 8 - leftCount - tail.length;
    if (missing < 1) throw new Error(`ip: invalid IPv6 address "${text}"`);
    groups.length = 0;
    groups.push(...saved, ...new Array(missing).fill(0), ...tail);
  } else if (groups.length !== 8) {
    throw new Error(`ip: invalid IPv6 address "${text}"`);
  }
  if (groups.length !== 8) throw new Error(`ip: invalid IPv6 address "${text}"`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = groups[i] >>> 8;
    out[i * 2 + 1] = groups[i] & 0xff;
  }
  return out;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} address @returns {string} */
export function formatIPv6(address) {
  const data = toBytes(address);
  if (data.length !== 16) throw new Error('ip: IPv6 address must be 16 bytes');
  const groups = new Array(8);
  for (let i = 0; i < 8; i++) groups[i] = (data[i * 2] << 8) | data[i * 2 + 1];
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let end = i;
    while (end < 8 && groups[end] === 0) end++;
    if (end - i > bestLength && end - i > 1) {
      bestStart = i;
      bestLength = end - i;
    }
    i = end;
  }
  const hex = (value) => value.toString(16);
  if (bestStart < 0) return groups.map(hex).join(':');
  const head = groups.slice(0, bestStart).map(hex).join(':');
  const tail = groups.slice(bestStart + bestLength).map(hex).join(':');
  if (!head && !tail) return '::';
  if (!head) return `::${tail}`;
  if (!tail) return `${head}::`;
  return `${head}::${tail}`;
}

/** @param {string|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} value @returns {Uint8Array} */
export function parseAddress(value) {
  if (typeof value !== 'string') {
    const data = toBytes(value);
    if (data.length === 4 || data.length === 16) return Uint8Array.from(data);
    throw new Error('ip: address must be 4 or 16 bytes');
  }
  return value.includes(':') ? parseIPv6(value) : parseIPv4(value);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} address @returns {string} */
export function formatAddress(address) {
  const data = toBytes(address);
  if (data.length === 4) return formatIPv4(data);
  if (data.length === 16) return formatIPv6(data);
  throw new Error('ip: address must be 4 or 16 bytes');
}

/**
 * Parse `address/prefix`.
 * @param {string} text
 * @returns {{address: Uint8Array, prefix: number, family: 4|6, network: Uint8Array}}
 */
export function parseCidr(text) {
  const source = String(text);
  const slash = source.lastIndexOf('/');
  if (slash < 0) throw new Error(`ip: CIDR must include a prefix: "${text}"`);
  const address = parseAddress(source.slice(0, slash));
  const family = address.length === 4 ? 4 : 6;
  const prefix = Number(source.slice(slash + 1));
  const max = family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
    throw new Error(`ip: invalid prefix in "${text}"`);
  }
  return { address, prefix, family, network: networkAddress(address, prefix) };
}

/** @param {Uint8Array} address @param {number} prefix @returns {Uint8Array} */
export function networkAddress(address, prefix) {
  const data = toBytes(address);
  const out = Uint8Array.from(data);
  for (let i = 0; i < out.length; i++) {
    const start = i * 8;
    if (start >= prefix) {
      out[i] = 0;
    } else if (start + 8 > prefix) {
      out[i] &= (0xff << (8 - (prefix - start))) & 0xff;
    }
  }
  return out;
}

/** @param {Uint8Array} address @param {number} prefix @returns {Uint8Array} */
export function broadcastAddress(address, prefix) {
  const data = toBytes(address);
  const network = networkAddress(data, prefix);
  for (let i = 0; i < network.length; i++) {
    const start = i * 8;
    if (start >= prefix) {
      network[i] = 0xff;
    } else if (start + 8 > prefix) {
      network[i] |= 0xff >>> (prefix - start);
    }
  }
  return network;
}

/** @param {string|{address: Uint8Array, prefix: number}} cidr @param {Uint8Array|string} address @returns {boolean} */
export function cidrContains(cidr, address) {
  const range = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  const target = typeof address === 'string' ? parseAddress(address) : toBytes(address);
  if (target.length !== range.address.length) return false;
  const network = networkAddress(target, range.prefix);
  return network.every((byte, index) => byte === range.network[index]);
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
export function addressEqual(a, b) {
  const left = toBytes(a);
  const right = toBytes(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

// ----------------------------------------------------------------- IPv4 packet

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseIPv4Packet(input) {
  const data = toBytes(input);
  if (data.length < 20) throw new Error('ip: IPv4 packet shorter than 20 bytes');
  const version = data[0] >>> 4;
  const ihl = data[0] & 0x0f;
  if (version !== 4) throw new Error(`ip: expected IPv4, got version ${version}`);
  if (ihl < 5) throw new Error('ip: invalid IPv4 header length');
  const headerLength = ihl * 4;
  if (headerLength > data.length) throw new Error('ip: truncated IPv4 header');
  const totalLength = readUint16BE(data, 2);
  if (totalLength < headerLength) throw new Error('ip: invalid IPv4 total length');
  if (totalLength > data.length) throw new Error('ip: truncated IPv4 packet');
  const flagsFragment = readUint16BE(data, 6);
  const header = data.subarray(0, headerLength);
  return {
    version,
    ihl,
    dscp: data[1] >>> 2,
    ecn: data[1] & 0x03,
    totalLength,
    id: readUint16BE(data, 4),
    flags: (flagsFragment >>> 13) & 0x07,
    dontFragment: (flagsFragment & 0x4000) !== 0,
    moreFragments: (flagsFragment & 0x2000) !== 0,
    fragmentOffset: flagsFragment & 0x1fff,
    ttl: data[8],
    protocol: data[9],
    checksum: readUint16BE(data, 10),
    validChecksum: checksum16(header) === 0,
    src: data.subarray(12, 16),
    dst: data.subarray(16, 20),
    options: data.subarray(20, headerLength),
    headerLength,
    payload: data.subarray(headerLength, totalLength),
  };
}

/**
 * @param {object} packet
 * @returns {Uint8Array}
 */
export function buildIPv4Packet(packet) {
  const src = parseAddressInput(packet.src, 4);
  const dst = parseAddressInput(packet.dst, 4);
  const payload = toBytes(packet.payload);
  let options = toBytes(packet.options);
  if (options.length % 4 !== 0) throw new Error('ip: IPv4 options must be a multiple of 4 bytes');
  const headerLength = 20 + options.length;
  const totalLength = headerLength + payload.length;
  if (totalLength > 0xffff) throw new Error('ip: IPv4 packet exceeds 65535 bytes');
  const out = new Uint8Array(totalLength);
  out[0] = (4 << 4) | (headerLength / 4);
  out[1] = ((uint(packet.dscp || 0, 0x3f) << 2) | uint(packet.ecn || 0, 0x03));
  writeUint16BE(out, 2, totalLength);
  writeUint16BE(out, 4, uint(packet.id || 0));
  let flags = 0;
  if (packet.dontFragment) flags |= 0x4000;
  if (packet.moreFragments) flags |= 0x2000;
  flags |= (uint(packet.fragmentOffset || 0, 0x1fff) & 0x1fff);
  writeUint16BE(out, 6, flags);
  out[8] = uint(packet.ttl == null ? 64 : packet.ttl, 0xff);
  out[9] = uint(packet.protocol, 0xff);
  out.set(src, 12);
  out.set(dst, 16);
  if (options.length) out.set(options, 20);
  writeUint16BE(out, 10, checksum16(out.subarray(0, headerLength)));
  out.set(payload, headerLength);
  return out;
}

/** @param {any} value @param {number} size @returns {Uint8Array} */
function parseAddressInput(value, size) {
  if (typeof value === 'string') {
    const address = parseAddress(value);
    if (address.length !== size) throw new Error(`ip: expected an IPv${size === 4 ? 4 : 6} address`);
    return address;
  }
  const address = toBytes(value);
  if (address.length !== size) throw new Error(`ip: expected ${size} address bytes`);
  return address;
}

// ----------------------------------------------------------------- IPv6 packet

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseIPv6Packet(input) {
  const data = toBytes(input);
  if (data.length < 40) throw new Error('ip: IPv6 packet shorter than 40 bytes');
  const version = data[0] >>> 4;
  if (version !== 6) throw new Error(`ip: expected IPv6, got version ${version}`);
  let payloadLength = readUint16BE(data, 4);
  if (payloadLength === 0) payloadLength = data.length - 40;
  if (40 + payloadLength > data.length) throw new Error('ip: truncated IPv6 packet');
  let nextHeader = data[6];
  let offset = 40;
  const extensionHeaders = [];
  const end = 40 + payloadLength;
  while (nextHeader === PROTOCOL.IPV6_HOPOPTS || nextHeader === PROTOCOL.IPV6_ROUTING ||
    nextHeader === PROTOCOL.IPV6_DSTOPTS || nextHeader === PROTOCOL.IPV6_AH ||
    nextHeader === PROTOCOL.IPV6_FRAGMENT) {
    if (offset + 2 > end) throw new Error('ip: truncated IPv6 extension header');
    const type = nextHeader;
    let length;
    if (type === PROTOCOL.IPV6_FRAGMENT) length = 8;
    else if (type === PROTOCOL.IPV6_AH) length = (data[offset + 1] + 2) * 4;
    else length = (data[offset + 1] + 1) * 8;
    if (offset + length > end) throw new Error('ip: truncated IPv6 extension header');
    const header = data.subarray(offset, offset + length);
    const parsed = { type, length, data: header };
    if (type === PROTOCOL.IPV6_FRAGMENT) {
      const field = readUint16BE(header, 2);
      parsed.fragmentOffset = (field & 0xfff8) >>> 3;
      parsed.moreFragments = (field & 0x0001) !== 0;
      parsed.identification = readUint32BE(header, 4);
    }
    extensionHeaders.push(parsed);
    nextHeader = data[offset];
    offset += length;
  }
  return {
    version,
    trafficClass: ((data[0] & 0x0f) << 4) | (data[1] >>> 4),
    flowLabel: ((data[1] & 0x0f) * 0x10000) + readUint16BE(data, 2),
    payloadLength,
    nextHeader,
    hopLimit: data[7],
    src: data.subarray(8, 24),
    dst: data.subarray(24, 40),
    extensionHeaders,
    payload: data.subarray(offset, end),
  };
}

/**
 * @param {object} packet
 * @returns {Uint8Array}
 */
export function buildIPv6Packet(packet) {
  const src = parseAddressInput(packet.src, 16);
  const dst = parseAddressInput(packet.dst, 16);
  const payload = toBytes(packet.payload);
  if (payload.length > 0xffff) throw new Error('ip: IPv6 payload exceeds 65535 bytes');
  const out = new Uint8Array(40 + payload.length);
  const trafficClass = uint(packet.trafficClass || 0, 0xff);
  const flowLabel = uint(packet.flowLabel || 0, 0xfffff);
  out[0] = (6 << 4) | (trafficClass >>> 4);
  out[1] = ((trafficClass & 0x0f) << 4) | ((flowLabel >>> 16) & 0x0f);
  writeUint16BE(out, 2, flowLabel & 0xffff);
  writeUint16BE(out, 4, payload.length);
  out[6] = uint(packet.nextHeader, 0xff);
  out[7] = uint(packet.hopLimit == null ? 64 : packet.hopLimit, 0xff);
  out.set(src, 8);
  out.set(dst, 24);
  out.set(payload, 40);
  return out;
}

// ------------------------------------------------------------- fragmentation

/**
 * Split an IPv4 packet into MTU-sized fragments. The payload is split on
 * eight-byte boundaries as required for fragment offsets.
 * @param {Uint8Array|object} packet
 * @param {number} mtu
 * @returns {Uint8Array[]}
 */
export function fragmentIPv4(packet, mtu) {
  const parsed = packet && packet.version === 4 && packet.payload ? packet : parseIPv4Packet(packet);
  const headerLength = parsed.headerLength;
  const maxPayload = uint(mtu) - headerLength;
  if (maxPayload < 8) throw new RangeError('ip: MTU too small for IPv4 fragmentation');
  const chunk = (maxPayload - (maxPayload % 8)) || 8;
  if (parsed.payload.length <= maxPayload) {
    return [buildIPv4Packet({
      src: parsed.src, dst: parsed.dst, protocol: parsed.protocol,
      ttl: parsed.ttl, id: parsed.id, dscp: parsed.dscp, ecn: parsed.ecn,
      dontFragment: false, moreFragments: false, fragmentOffset: parsed.fragmentOffset,
      options: parsed.options, payload: parsed.payload,
    })];
  }
  const fragments = [];
  for (let offset = 0; offset < parsed.payload.length; offset += chunk) {
    const end = offset + chunk < parsed.payload.length ? offset + chunk : parsed.payload.length;
    const last = end === parsed.payload.length;
    fragments.push(buildIPv4Packet({
      src: parsed.src, dst: parsed.dst, protocol: parsed.protocol,
      ttl: parsed.ttl, id: parsed.id, dscp: parsed.dscp, ecn: parsed.ecn,
      dontFragment: false,
      moreFragments: !last,
      fragmentOffset: parsed.fragmentOffset + (offset >> 3),
      options: parsed.options,
      payload: parsed.payload.subarray(offset, end),
    }));
  }
  return fragments;
}

/**
 * Reassemble fragmented IPv4 packets by `(src, dst, protocol, id)`.
 */
export class IPv4Reassembler {
  /** @param {{timeout?: number}} [options] */
  constructor(options = {}) {
    this.timeout = options.timeout == null ? 30000 : Number(options.timeout);
    /** @type {Map<string, object>} */
    this.entries = new Map();
  }

  /** @param {number} now */
  expire(now) {
    for (const [key, entry] of this.entries) {
      if (now - entry.updated > this.timeout) this.entries.delete(key);
    }
  }

  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} packet
   * @param {number} [now]
   * @returns {Uint8Array|null} complete payload, or null while more fragments are needed
   */
  add(packet, now = 0) {
    const parsed = parseIPv4Packet(packet);
    if (!parsed.moreFragments && parsed.fragmentOffset === 0) return Uint8Array.from(parsed.payload);
    const key = `${formatIPv4(parsed.src)}|${formatIPv4(parsed.dst)}|${parsed.protocol}|${parsed.id}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { fragments: [], total: -1, updated: now, header: parsed };
      this.entries.set(key, entry);
    }
    entry.updated = now;
    const offset = parsed.fragmentOffset * 8;
    entry.fragments.push({ offset, data: Uint8Array.from(parsed.payload) });
    if (!parsed.moreFragments) entry.total = offset + parsed.payload.length;
    if (entry.total < 0) return null;
    entry.fragments.sort((a, b) => a.offset - b.offset);
    let expected = 0;
    for (const fragment of entry.fragments) {
      if (fragment.offset !== expected) return null;
      expected += fragment.data.length;
    }
    if (expected !== entry.total) return null;
    const out = new Uint8Array(entry.total);
    for (const fragment of entry.fragments) out.set(fragment.data, fragment.offset);
    this.entries.delete(key);
    return out;
  }
}

// ------------------------------------------------------ pseudo-header checksum

/**
 * @param {number} protocol
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @param {number} length transport length
 * @param {number} [initial]
 * @returns {number} running sum
 */
export function pseudoHeaderSum(protocol, src, dst, length, initial = 0) {
  let sum = initial & 0xffff;
  if (src.length === 4 && dst.length === 4) {
    sum = addChecksum(src, sum);
    sum = addChecksum(dst, sum);
    sum = fold(sum + protocol);
    sum = fold(sum + length);
  } else if (src.length === 16 && dst.length === 16) {
    sum = addChecksum(src, sum);
    sum = addChecksum(dst, sum);
    sum = fold(sum + ((length >>> 16) & 0xffff));
    sum = fold(sum + (length & 0xffff));
    sum = fold(sum + protocol);
  } else {
    throw new Error('ip: pseudo-header addresses must both be IPv4 or IPv6');
  }
  return sum;
}

/**
 * Transport checksum over a pseudo-header plus a segment.
 * @param {number} protocol
 * @param {Uint8Array} src
 * @param {Uint8Array} dst
 * @param {Uint8Array} segment
 * @param {number} [initial]
 * @returns {number}
 */
export function pseudoHeaderChecksum(protocol, src, dst, segment, initial = 0) {
  const sum = pseudoHeaderSum(protocol, src, dst, segment.length, initial);
  return (~addChecksum(segment, sum)) & 0xffff;
}

export { concatBytes };
