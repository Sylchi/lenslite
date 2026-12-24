/**
 * An in-memory Ethernet/IPv4/IPv6/TCP/UDP stack.
 *
 * The stack owns no ambient sockets or file descriptors. Interfaces are backed by
 * a `send(frame)` callback; received frames are handed to `receiveFrame`. That
 * makes the whole stack deterministic and testable, and lets a machine adapter
 * connect it to a TAP device, WebSocket tunnel or real socket later.
 *
 * TCP connections are `TcpConnection` instances from `tcp.js`; UDP bindings are
 * simple callbacks. ARP and NDP resolution, IPv4 fragmentation/reassembly,
 * ICMP echo, SLAAC and route installation are handled here.
 */

import {
  buildEthernetFrame, buildArpReply, buildArpRequest, parseArp, parseEthernetFrame,
  formatMac, ETHERTYPE,
} from './ethernet.js';
import {
  IPv4Reassembler, addressEqual, broadcastAddress, buildIPv4Packet, buildIPv6Packet,
  cidrContains, formatIPv4, formatIPv6, networkAddress, parseAddress, parseCidr,
  parseIPv6, parseIPv4Packet, parseIPv6Packet, PROTOCOL,
} from './ip.js';
import {
  buildIcmpEchoReply, buildIcmpv6EchoReply, buildNeighborAdvertisement,
  buildNeighborSolicitation, buildRouterAdvertisement, buildRouterSolicitation,
  ICMPV6_TYPE, ND_FLAG, parseIcmpv4, parseIcmpv6,
} from './icmp.js';
import { buildUdpDatagram, parseUdpDatagram } from './udp.js';
import { parseTcpSegment, TcpConnection } from './tcp.js';

const MAC_BROADCAST = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff);
const MAC_ZERO = new Uint8Array(6);
const ETHERNET_MTU = 1500;
const IPV6_UNSPECIFIED = new Uint8Array(16);
const IPV6_ALL_NODES = parseIPv6('ff02::1');
const IPV6_ALL_ROUTERS = parseIPv6('ff02::2');

/** @param {number} a @param {number} b @returns {number} */
const min = (a, b) => (a < b ? a : b);

/** @param {Uint8Array|string} value @returns {Uint8Array} */
function macOf(value) {
  if (typeof value === 'string') {
    const parts = value.split(':');
    const out = new Uint8Array(6);
    for (let i = 0; i < 6; i++) out[i] = parseInt(parts[i], 16);
    return out;
  }
  return Uint8Array.from(value);
}

/** @param {any} value @returns {Uint8Array} exactly 8 bytes */
function iidBytes(value) {
  if (typeof value === 'string') {
    const parts = value.split(':');
    if (parts.length !== 8) throw new Error('netstack: an IPv6 IID must have 8 byte groups');
    return Uint8Array.from(parts.map((part) => parseInt(part, 16)));
  }
  const bytes = Uint8Array.from(value);
  if (bytes.length !== 8) throw new Error('netstack: an IPv6 IID must be 8 bytes');
  return bytes;
}

/** @param {Uint8Array} address @returns {boolean} */
function isUnspecifiedIpv6(address) {
  return address.length === 16 && address.every((byte) => byte === 0);
}

/** @param {Uint8Array} address @returns {boolean} */
function isIpv6Multicast(address) {
  return address.length === 16 && address[0] === 0xff;
}

/** @param {Uint8Array} address @returns {boolean} */
function isIpv6LinkLocal(address) {
  return address.length === 16 && address[0] === 0xfe && (address[1] & 0xc0) === 0x80;
}

/**
 * Prefer a link-local address for router/neighbor discovery on the local wire.
 * @param {NetworkInterface} iface
 * @returns {object|null}
 */
function discoveryAddress(iface) {
  const addresses = iface.addresses.filter((entry) => entry.family === 6);
  return addresses.find((entry) => isIpv6LinkLocal(entry.address)) ||
    addresses.find((entry) => !isIpv6Multicast(entry.address)) || null;
}

/**
 * @param {Uint8Array} address
 * @returns {Uint8Array} an IPv4 multicast MAC address
 */
export function ipv4MulticastMac(address) {
  const data = Uint8Array.from(address);
  return Uint8Array.of(0x01, 0x00, 0x5e, data[1] & 0x7f, data[2], data[3]);
}

/**
 * Map an IPv6 multicast address to its Ethernet MAC (RFC 2464).
 * @param {Uint8Array} address
 * @returns {Uint8Array}
 */
export function ipv6MulticastMac(address) {
  const data = Uint8Array.from(address);
  if (data.length !== 16 || !isIpv6Multicast(data)) {
    throw new Error('netstack: expected an IPv6 multicast address');
  }
  return Uint8Array.of(0x33, 0x33, data[12], data[13], data[14], data[15]);
}

/**
 * Solicited-node multicast address for an IPv6 unicast address.
 * @param {Uint8Array} address
 * @returns {Uint8Array}
 */
export function solicitedNodeMulticast(address) {
  const target = Uint8Array.from(address);
  if (target.length !== 16) throw new Error('netstack: expected an IPv6 address');
  const out = new Uint8Array(16);
  out[0] = 0xff;
  out[1] = 0x02;
  out[11] = 0x01;
  out[12] = 0xff;
  out.set(target.subarray(13, 16), 13);
  return out;
}

/**
 * Derive a stable 64-bit interface identifier. With an injected IID the result
 * is caller-chosen; otherwise it is the EUI-64 of the interface MAC (RFC 4862).
 * @param {Uint8Array|string} mac
 * @param {Uint8Array|string} [iid]
 * @returns {Uint8Array}
 */
export function eui64FromMac(mac, iid) {
  if (iid != null) return iidBytes(iid);
  const data = Uint8Array.from(macOf(mac));
  if (data.length !== 6) throw new Error('netstack: EUI-64 requires a 6-byte MAC address');
  return Uint8Array.of(data[0] ^ 0x02, data[1], data[2], 0xff, 0xfe, data[3], data[4], data[5]);
}

/** @param {string|object} entry @returns {object} */
function parseAddressEntry(entry) {
  if (typeof entry === 'string') {
    const cidr = entry.includes('/') ? entry : `${entry}/${entry.includes(':') ? 128 : 32}`;
    return parseCidr(cidr);
  }
  const family = entry.family || (String(entry.address).includes(':') ? 6 : 4);
  const prefix = entry.prefix == null ? (family === 4 ? 32 : 128) : entry.prefix;
  const address = typeof entry.address === 'string' ? parseAddress(entry.address) : Uint8Array.from(entry.address);
  const network = networkAddress(address, prefix);
  return { address, prefix, family, network };
}

export class NetworkInterface {
  /**
   * @param {object} options
   */
  constructor(options) {
    this.name = String(options.name || 'eth0');
    this.mac = macOf(options.mac || MAC_ZERO);
    this.mtu = options.mtu == null ? ETHERNET_MTU : Number(options.mtu);
    this.send = typeof options.send === 'function' ? options.send : () => {};
    this.loopback = Boolean(options.loopback);
    this.up = options.up !== false;
    this.addresses = (options.addresses || []).map(parseAddressEntry);
    this.iid = options.iid == null ? null : iidBytes(options.iid);
    this.router = Boolean(options.router);
    this.routerLifetime = options.routerLifetime == null ? 1800 : Number(options.routerLifetime);
    this.raPrefixes = options.raPrefixes || [];
  }

  /** @param {Uint8Array} address @returns {boolean} */
  hasAddress(address) {
    return this.addresses.some((entry) => addressEqual(entry.address, address));
  }

  /** @param {Uint8Array} address @param {number} [family] @returns {object|null} */
  addressFor(address, family) {
    const target = family || (address.length === 4 ? 4 : 6);
    return this.addresses.find((entry) => entry.family === target) || null;
  }

  /** @param {Uint8Array} address @returns {boolean} */
  isBroadcast(address) {
    if (address.length !== 4) return false;
    if (addressEqual(address, Uint8Array.of(255, 255, 255, 255))) return true;
    return this.addresses.some((entry) => entry.family === 4 &&
      addressEqual(address, broadcastAddress(entry.address, entry.prefix)));
  }
}

export class NetStack {
  /** @param {{now?: number, arpTimeout?: number, neighborTimeout?: number, iid?: any}} [options] */
  constructor(options = {}) {
    /** @type {Map<string, NetworkInterface>} */
    this.interfaces = new Map();
    /** @type {object[]} */
    this.routes = [];
    /** @type {Map<string, {mac: Uint8Array, expires: number}>} */
    this.arpCache = new Map();
    /** @type {Map<string, Array<(mac: Uint8Array)=>void>>} */
    this.arpPending = new Map();
    /** @type {Map<string, {mac: Uint8Array, expires: number}>} */
    this.neighborCache = new Map();
    /** @type {Map<string, Array<(mac: Uint8Array)=>void>>} */
    this.neighborPending = new Map();
    /** @type {Map<number, Function>} */
    this.udpBindings = new Map();
    /** @type {Map<number, object>} */
    this.tcpListeners = new Map();
    /** @type {Map<string, TcpConnection>} */
    this.tcpConnections = new Map();
    this.reassembler = new IPv4Reassembler();
    this.arpTimeout = options.arpTimeout == null ? 30000 : Number(options.arpTimeout);
    this.neighborTimeout = options.neighborTimeout == null ? this.arpTimeout : Number(options.neighborTimeout);
    this.stableIid = options.iid == null
      ? (options.ipv6Iid == null ? null : iidBytes(options.ipv6Iid))
      : iidBytes(options.iid);
    this.router = Boolean(options.router);
    this.ephemeralPort = 49152;
    this.now = options.now == null ? 0 : Number(options.now);
    this.onIcmp = options.onIcmp || null;
    this.onPacket = options.onPacket || null;
  }

  /**
   * @param {object} options
   * @returns {NetworkInterface}
   */
  addInterface(options) {
    const iface = new NetworkInterface(options);
    if (this.interfaces.has(iface.name)) {
      throw new Error(`netstack: interface "${iface.name}" already exists`);
    }
    if (!iface.iid && this.stableIid) iface.iid = this.stableIid;
    this.interfaces.set(iface.name, iface);
    for (const entry of iface.addresses) {
      this.routes.push({
        iface,
        family: entry.family,
        network: entry.network,
        prefix: entry.prefix,
        connected: true,
        metric: 0,
      });
    }
    return iface;
  }

  /**
   * Add a loopback interface with 127.0.0.1/8 and ::1/128.
   * @param {string} [name]
   * @returns {NetworkInterface}
   */
  addLoopback(name = 'lo') {
    const iface = this.addInterface({
      name,
      mac: MAC_ZERO,
      loopback: true,
      addresses: ['127.0.0.1/8', '::1/128'],
      send: () => {},
    });
    iface.send = (frame) => this.receiveFrame(iface.name, frame, this.now);
    return iface;
  }

  /**
   * Install a static or default route.
   * @param {{destination: string, gateway?: string, iface?: string, metric?: number, family?: number}} route
   */
  addRoute(route) {
    const cidr = parseCidr(route.destination);
    if (route.family != null && Number(route.family) !== cidr.family) {
      throw new Error(`netstack: route family does not match ${route.destination}`);
    }
    let iface = route.iface ? this.interfaces.get(route.iface) : null;
    if (!iface && route.gateway) iface = this._selectInterface(parseAddress(route.gateway), cidr.family);
    if (!iface) iface = this._selectInterface(cidr.address, cidr.family);
    if (!iface) throw new Error(`netstack: no interface for route ${route.destination}`);
    this.routes.push({
      iface,
      family: cidr.family,
      network: cidr.network,
      prefix: cidr.prefix,
      gateway: route.gateway ? parseAddress(route.gateway) : null,
      connected: false,
      metric: route.metric == null ? 100 : Number(route.metric),
    });
  }

  /**
   * Insert or refresh a route produced by Router Advertisement processing.
   * @param {object} candidate
   * @returns {object}
   */
  _installRoute(candidate) {
    for (const route of this.routes) {
      if (route.iface !== candidate.iface || route.family !== candidate.family ||
        route.prefix !== candidate.prefix || route.connected !== candidate.connected ||
        !addressEqual(route.network, candidate.network)) continue;
      route.gateway = candidate.gateway;
      route.metric = candidate.metric;
      return route;
    }
    this.routes.push(candidate);
    return candidate;
  }

  /**
   * @param {Uint8Array|string} destination
   * @param {number} [family]
   * @returns {{iface: NetworkInterface, gateway: Uint8Array|null, prefix: number}}
   */
  _route(destination, family) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : destination;
    const fam = family || (dst.length === 4 ? 4 : 6);
    let best = null;
    for (const route of this.routes) {
      if (route.family !== fam || !route.iface.up) continue;
      if (!cidrContains({ address: route.network, prefix: route.prefix, family: fam, network: route.network }, dst)) continue;
      if (!best || route.prefix > best.prefix ||
        (route.prefix === best.prefix && route.metric < best.metric)) {
        best = route;
      }
    }
    if (!best) {
      for (const iface of this.interfaces.values()) {
        if (iface.up && iface.addressFor(dst, fam)) {
          return { iface, gateway: null, prefix: fam === 4 ? 32 : 128 };
        }
      }
      throw new Error(`netstack: no route to ${fam === 4 ? formatIPv4(dst) : formatIPv6(dst)}`);
    }
    const gateway = best.gateway && !addressEqual(best.gateway, Uint8Array.from(dst)) ? best.gateway : null;
    return { iface: best.iface, gateway, prefix: best.prefix };
  }

  /** @param {Uint8Array} address @param {number} family @returns {NetworkInterface|null} */
  _selectInterface(address, family) {
    try {
      return this._route(address, family).iface;
    } catch {
      return null;
    }
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} destination @returns {Uint8Array} */
  _sourceAddress(iface, destination) {
    const family = destination.length === 4 ? 4 : 6;
    const entry = iface.addressFor(destination, family);
    if (entry) return entry.address;
    throw new Error(`netstack: interface ${iface.name} has no IPv${destination.length === 4 ? 4 : 6} address`);
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} destination @returns {boolean} */
  _isLocal(iface, destination) {
    if (iface.loopback) return true;
    if (isIpv6Multicast(destination)) return true;
    return iface.hasAddress(destination) || iface.isBroadcast(destination) ||
      (destination.length === 4 && destination[0] >= 224 && destination[0] <= 239);
  }

  /**
   * Send an IPv4 packet through the stack.
   * @param {string|Uint8Array} destination
   * @param {number} protocol
   * @param {Uint8Array} payload
   * @param {{source?: string|Uint8Array, iface?: string|NetworkInterface, ttl?: number, id?: number}} [options]
   * @returns {Uint8Array}
   */
  sendIPv4(destination, protocol, payload, options = {}) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : Uint8Array.from(destination);
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface, gateway: null }
      : this._route(dst);
    const iface = route.iface;
    if (!iface) throw new Error('netstack: no route');
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    const packet = buildIPv4Packet({
      src,
      dst,
      protocol,
      payload,
      ttl: options.ttl == null ? 64 : options.ttl,
      id: options.id == null ? this._nextId() : options.id,
    });
    const nextHop = route.gateway || dst;
    this._transmitIPv4(iface, nextHop, packet, dst);
    return packet;
  }

  /**
   * Send an IPv6 packet through the stack.
   * @param {string|Uint8Array} destination
   * @param {number} nextHeader
   * @param {Uint8Array} payload
   * @param {{source?: string|Uint8Array, iface?: string|NetworkInterface,
   *   hopLimit?: number, trafficClass?: number, flowLabel?: number}} [options]
   * @returns {Uint8Array}
   */
  sendIPv6(destination, nextHeader, payload, options = {}) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : Uint8Array.from(destination);
    if (dst.length !== 16) throw new Error('netstack: sendIPv6 requires an IPv6 destination');
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface, gateway: null }
      : this._route(dst, 6);
    const iface = route && route.iface;
    if (!iface) throw new Error('netstack: no route');
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    if (src.length !== 16) throw new Error('netstack: sendIPv6 requires an IPv6 source');
    const packet = buildIPv6Packet({
      src,
      dst,
      nextHeader,
      payload,
      hopLimit: options.hopLimit == null ? 64 : options.hopLimit,
      trafficClass: options.trafficClass,
      flowLabel: options.flowLabel,
    });
    this._transmitIPv6(iface, route.gateway || dst, packet, dst);
    return packet;
  }

  /** @returns {number} */
  _nextId() {
    this._id = ((this._id || 0) + 1) & 0xffff;
    return this._id;
  }

  /**
   * @param {NetworkInterface} iface
   * @param {Uint8Array} nextHop
   * @param {Uint8Array} packet
   * @param {Uint8Array} packetDst
   */
  _transmitIPv4(iface, nextHop, packet, packetDst) {
    if (iface.loopback) {
      const frame = buildEthernetFrame({
        dst: MAC_ZERO,
        src: iface.mac,
        etherType: ETHERTYPE.IPV4,
        payload: packet,
      });
      this.receiveFrame(iface.name, frame, this.now);
      return;
    }
    if (iface.isBroadcast(packetDst)) {
      this._sendEthernet(iface, MAC_BROADCAST, ETHERTYPE.IPV4, packet);
      return;
    }
    if (packetDst.length === 4 && packetDst[0] >= 224 && packetDst[0] <= 239) {
      this._sendEthernet(iface, ipv4MulticastMac(packetDst), ETHERTYPE.IPV4, packet);
      return;
    }
    this._resolveMac(iface, nextHop, (mac) => {
      this._sendEthernet(iface, mac, ETHERTYPE.IPV4, packet);
    });
  }

  /**
   * @param {NetworkInterface} iface
   * @param {Uint8Array} nextHop
   * @param {Uint8Array} packet
   * @param {Uint8Array} packetDst
   */
  _transmitIPv6(iface, nextHop, packet, packetDst) {
    if (iface.loopback) {
      const frame = buildEthernetFrame({
        dst: MAC_ZERO,
        src: iface.mac,
        etherType: ETHERTYPE.IPV6,
        payload: packet,
      });
      this.receiveFrame(iface.name, frame, this.now);
      return;
    }
    if (isIpv6Multicast(packetDst)) {
      this._sendEthernet(iface, ipv6MulticastMac(packetDst), ETHERTYPE.IPV6, packet);
      return;
    }
    this._resolveNeighbor(iface, nextHop, (mac) => {
      this._sendEthernet(iface, mac, ETHERTYPE.IPV6, packet);
    });
  }

  /**
   * @param {NetworkInterface} iface
   * @param {Uint8Array} dstMac
   * @param {number} etherType
   * @param {Uint8Array} payload
   */
  _sendEthernet(iface, dstMac, etherType, payload) {
    const frame = buildEthernetFrame({ dst: dstMac, src: iface.mac, etherType, payload });
    iface.send(frame);
  }

  /**
   * Resolve an IPv4 next hop to a MAC address, sending ARP if needed.
   * @param {NetworkInterface} iface
   * @param {Uint8Array} address
   * @param {(mac: Uint8Array) => void} callback
   */
  _resolveMac(iface, address, callback) {
    const key = `${iface.name}|${formatIPv4(address)}`;
    const cached = this.arpCache.get(key);
    if (cached && cached.expires > this.now) {
      callback(cached.mac);
      return;
    }
    const pending = this.arpPending.get(key);
    if (pending) {
      pending.push(callback);
      return;
    }
    const source = iface.addressFor(address, 4);
    if (!source) throw new Error(`netstack: ${iface.name} has no IPv4 address for ARP`);
    this.arpPending.set(key, [callback]);
    const request = buildArpRequest(iface.mac, source.address, address);
    this._sendEthernet(iface, MAC_BROADCAST, ETHERTYPE.ARP, request);
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} address @param {Uint8Array} mac */
  _cacheArp(iface, address, mac) {
    const key = `${iface.name}|${formatIPv4(address)}`;
    this.arpCache.set(key, { mac: Uint8Array.from(mac), expires: this.now + this.arpTimeout });
    const pending = this.arpPending.get(key);
    if (pending) {
      this.arpPending.delete(key);
      for (const callback of pending) callback(Uint8Array.from(mac));
    }
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} address @returns {string} */
  _neighborKey(iface, address) {
    return `${iface.name}|${formatIPv6(address)}`;
  }

  /**
   * Resolve an IPv6 next hop to a MAC address with Neighbor Discovery.
   * @param {NetworkInterface} iface
   * @param {Uint8Array} address
   * @param {(mac: Uint8Array) => void} callback
   */
  _resolveNeighbor(iface, address, callback) {
    if (isIpv6Multicast(address)) {
      callback(ipv6MulticastMac(address));
      return;
    }
    const key = this._neighborKey(iface, address);
    const cached = this.neighborCache.get(key);
    if (cached && cached.expires > this.now) {
      callback(cached.mac);
      return;
    }
    const source = isIpv6LinkLocal(address)
      ? discoveryAddress(iface)
      : (iface.addressFor(address, 6) || discoveryAddress(iface));
    if (!source) throw new Error(`netstack: ${iface.name} has no IPv6 address for NDP`);
    const pending = this.neighborPending.get(key);
    if (pending) {
      pending.push(callback);
      return;
    }
    this.neighborPending.set(key, [callback]);
    const solicited = solicitedNodeMulticast(address);
    const ns = buildNeighborSolicitation({
      target: address,
      options: [{ type: 1, mac: iface.mac }],
    }, source.address, solicited);
    const packet = buildIPv6Packet({
      src: source.address,
      dst: solicited,
      nextHeader: PROTOCOL.ICMPV6,
      hopLimit: 255,
      payload: ns,
    });
    this._sendEthernet(iface, ipv6MulticastMac(solicited), ETHERTYPE.IPV6, packet);
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} address @param {Uint8Array} mac */
  _cacheNeighbor(iface, address, mac) {
    const key = this._neighborKey(iface, address);
    this.neighborCache.set(key, { mac: Uint8Array.from(mac), expires: this.now + this.neighborTimeout });
    const pending = this.neighborPending.get(key);
    if (pending) {
      this.neighborPending.delete(key);
      for (const callback of pending) callback(Uint8Array.from(mac));
    }
  }

  /** @param {string|NetworkInterface} iface @returns {NetworkInterface} */
  _interfaceRef(iface) {
    return typeof iface === 'string' ? this.interface(iface) : iface;
  }

  /**
   * Seed or refresh the IPv6 neighbor cache (useful for tests and adapters).
   * @param {string|NetworkInterface} iface
   * @param {string|Uint8Array} address
   * @param {string|Uint8Array} mac
   * @param {number} [now]
   * @returns {{mac: Uint8Array, expires: number}}
   */
  injectNeighbor(iface, address, mac, now = this.now) {
    const target = this._interfaceRef(iface);
    this.now = Number(now);
    const parsed = parseAddress(address);
    if (parsed.length !== 16) throw new Error('netstack: injectNeighbor requires an IPv6 address');
    const value = Uint8Array.from(macOf(mac));
    this._cacheNeighbor(target, parsed, value);
    return this.neighborCache.get(this._neighborKey(target, parsed));
  }

  /**
   * Inspect one neighbor cache entry. Expired entries are reported as absent.
   * @param {string|NetworkInterface} iface
   * @param {string|Uint8Array} address
   * @returns {{mac: Uint8Array, expires: number}|null}
   */
  neighborEntry(iface, address) {
    const target = this._interfaceRef(iface);
    const parsed = parseAddress(address);
    const entry = this.neighborCache.get(this._neighborKey(target, parsed));
    if (!entry || entry.expires <= this.now) return null;
    return { mac: Uint8Array.from(entry.mac), expires: entry.expires };
  }

  /**
   * Feed a raw ICMPv6 message into an interface as a received frame.
   * @param {string|NetworkInterface} iface
   * @param {Uint8Array} bytes
   * @param {{src?: any, dst?: any, mac?: any, now?: number}} [options]
   * @returns {Uint8Array} the synthetic Ethernet frame
   */
  injectNdp(iface, bytes, options = {}) {
    const target = this._interfaceRef(iface);
    const src = parseAddress(options.src == null ? 'fe80::1' : options.src);
    const fallback = target.addresses.find((entry) => entry.family === 6);
    const dst = parseAddress(options.dst == null
      ? (fallback ? fallback.address : IPV6_ALL_NODES) : options.dst);
    const packet = buildIPv6Packet({
      src,
      dst,
      nextHeader: PROTOCOL.ICMPV6,
      hopLimit: options.hopLimit == null ? 255 : options.hopLimit,
      payload: bytes,
    });
    const frame = buildEthernetFrame({
      dst: isIpv6Multicast(dst) ? ipv6MulticastMac(dst) : (options.mac || target.mac),
      src: options.mac || MAC_BROADCAST,
      etherType: ETHERTYPE.IPV6,
      payload: packet,
    });
    this.receiveFrame(target.name, frame, options.now == null ? this.now : Number(options.now));
    return frame;
  }

  /**
   * Inject a Router Advertisement, applying SLAAC and prefix routes.
   * @param {string|NetworkInterface} iface
   * @param {object} message options accepted by `buildRouterAdvertisement`
   * @param {{src?: any, dst?: any, mac?: any, now?: number}} [options]
   * @returns {Uint8Array} the synthetic Ethernet frame
   */
  injectRouterAdvertisement(iface, message = {}, options = {}) {
    const src = options.src == null ? 'fe80::1' : options.src;
    const dst = options.dst == null ? 'ff02::1' : options.dst;
    const bytes = buildRouterAdvertisement(message, parseAddress(src), parseAddress(dst));
    return this.injectNdp(iface, bytes, { ...options, src, dst });
  }

  /**
   * Emit a Router Solicitation with a source link-layer address option.
   * @param {string|NetworkInterface} iface
   * @param {{source?: any, options?: object[]}} [options]
   * @returns {Uint8Array} the IPv6 packet that was sent
   */
  sendRouterSolicitation(iface, options = {}) {
    const target = this._interfaceRef(iface);
    const entry = options.source == null ? discoveryAddress(target) : null;
    const src = options.source == null
      ? (entry ? entry.address : IPV6_UNSPECIFIED)
      : parseAddress(options.source);
    const rs = buildRouterSolicitation({
      options: options.options == null ? [{ type: 1, mac: target.mac }] : options.options,
    }, src, IPV6_ALL_ROUTERS);
    const packet = buildIPv6Packet({
      src,
      dst: IPV6_ALL_ROUTERS,
      nextHeader: PROTOCOL.ICMPV6,
      hopLimit: 255,
      payload: rs,
    });
    this._sendEthernet(target, ipv6MulticastMac(IPV6_ALL_ROUTERS), ETHERTYPE.IPV6, packet);
    return packet;
  }

  /**
   * Feed a received Ethernet frame into the stack.
   * @param {string} ifaceName
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} frame
   * @param {number} [now]
   */
  receiveFrame(ifaceName, frame, now = this.now) {
    this.now = now;
    const iface = this.interfaces.get(ifaceName);
    if (!iface || !iface.up) return;
    const parsed = parseEthernetFrame(frame);
    if (this.onPacket) this.onPacket(parsed, iface);
    if (parsed.etherType === ETHERTYPE.ARP) {
      this._receiveArp(iface, parsed.payload);
      return;
    }
    if (parsed.etherType === ETHERTYPE.IPV6) {
      this._receiveIPv6(iface, parseIPv6Packet(parsed.payload), parsed);
      return;
    }
    if (parsed.etherType !== ETHERTYPE.IPV4) return;
    let packet = parseIPv4Packet(parsed.payload);
    if (!packet.validChecksum) return;
    if (packet.moreFragments || packet.fragmentOffset !== 0) {
      const payload = this.reassembler.add(parsed.payload, now);
      if (payload == null) return;
      packet = { ...packet, payload, moreFragments: false, fragmentOffset: 0 };
    }
    this._receiveIPv4(iface, packet);
  }

  /** @param {NetworkInterface} iface @param {Uint8Array} bytes */
  _receiveArp(iface, bytes) {
    const packet = parseArp(bytes);
    this._cacheArp(iface, packet.senderProtocol, packet.senderHardware);
    if (packet.operation !== 1) return;
    if (!iface.hasAddress(packet.targetProtocol)) return;
    const reply = buildArpReply(iface.mac, packet.targetProtocol, packet.senderHardware, packet.senderProtocol);
    this._sendEthernet(iface, packet.senderHardware, ETHERTYPE.ARP, reply);
  }

  /** @param {NetworkInterface} iface @param {object} packet */
  _receiveIPv4(iface, packet) {
    const local = iface.hasAddress(packet.dst) || iface.isBroadcast(packet.dst) ||
      (packet.dst[0] >= 224 && packet.dst[0] <= 239) || iface.loopback;
    if (!local) return;
    if (packet.protocol === PROTOCOL.ICMP) {
      this._receiveIcmp(iface, packet);
      return;
    }
    if (packet.protocol === PROTOCOL.UDP) {
      this._receiveUdp(iface, packet);
      return;
    }
    if (packet.protocol === PROTOCOL.TCP) {
      this._receiveTcp(iface, packet);
    }
  }

  /**
   * @param {NetworkInterface} iface
   * @param {object} packet
   * @param {object} [frame] parsed Ethernet frame, used as a fallback L2 source
   */
  _receiveIPv6(iface, packet, frame) {
    const local = iface.loopback || iface.hasAddress(packet.dst) ||
      isIpv6Multicast(packet.dst) || isUnspecifiedIpv6(packet.dst);
    if (!local) return;
    if (packet.nextHeader === PROTOCOL.ICMPV6) {
      this._receiveIcmpv6(iface, packet, frame);
      return;
    }
    if (packet.nextHeader === PROTOCOL.UDP) {
      this._receiveUdp(iface, packet);
      return;
    }
    if (packet.nextHeader === PROTOCOL.TCP) {
      this._receiveTcp(iface, packet);
    }
  }

  /** @param {NetworkInterface} iface @param {object} packet */
  _receiveIcmp(iface, packet) {
    const message = parseIcmpv4(packet.payload);
    if (this.onIcmp) this.onIcmp(message, { iface, packet });
    if (message.type === 8 && message.validChecksum) {
      const reply = buildIcmpEchoReply(message);
      this.sendIPv4(packet.src, PROTOCOL.ICMP, reply, {
        source: packet.dst,
        iface,
      });
    }
  }

  /**
   * @param {NetworkInterface} iface
   * @param {object} packet
   * @param {object} [frame]
   */
  _receiveIcmpv6(iface, packet, frame) {
    const message = parseIcmpv6(packet.payload, packet.src, packet.dst);
    if (this.onIcmp) this.onIcmp(message, { iface, packet });
    if (message.validChecksum === false) return;
    if (message.type === ICMPV6_TYPE.ECHO_REQUEST) {
      const reply = buildIcmpv6EchoReply(message, packet.dst, packet.src);
      this.sendIPv6(packet.src, PROTOCOL.ICMPV6, reply, {
        source: packet.dst,
        iface,
        hopLimit: 64,
      });
    } else if (message.type === ICMPV6_TYPE.NEIGHBOR_SOLICITATION) {
      this._receiveNeighborSolicitation(iface, packet, message, frame);
    } else if (message.type === ICMPV6_TYPE.NEIGHBOR_ADVERTISEMENT) {
      this._receiveNeighborAdvertisement(iface, packet, message, frame);
    } else if (message.type === ICMPV6_TYPE.ROUTER_SOLICITATION) {
      this._receiveRouterSolicitation(iface, packet, message, frame);
    } else if (message.type === ICMPV6_TYPE.ROUTER_ADVERTISEMENT) {
      this._receiveRouterAdvertisement(iface, packet, message);
    }
  }

  /**
   * @param {NetworkInterface} iface
   * @param {object} packet
   * @param {object} message
   * @param {object} [frame]
   */
  _receiveNeighborSolicitation(iface, packet, message, frame) {
    const sourceOption = message.options.find((option) => option.type === 1 && option.mac);
    if (sourceOption) this._cacheNeighbor(iface, packet.src, sourceOption.mac);
    if (!message.target || !iface.hasAddress(message.target) || isUnspecifiedIpv6(packet.src)) return;
    const reply = buildNeighborAdvertisement({
      target: message.target,
      flags: ND_FLAG.SOLICITED,
      options: [{ type: 2, mac: iface.mac }],
    }, message.target, packet.src);
    const replyPacket = buildIPv6Packet({
      src: message.target,
      dst: packet.src,
      nextHeader: PROTOCOL.ICMPV6,
      hopLimit: 255,
      payload: reply,
    });
    const sourceMac = sourceOption ? sourceOption.mac : (frame ? frame.src : null);
    const send = (mac) => this._sendEthernet(iface, mac, ETHERTYPE.IPV6, replyPacket);
    if (sourceMac) send(sourceMac);
    else this._resolveNeighbor(iface, packet.src, send);
  }

  /**
   * @param {NetworkInterface} iface
   * @param {object} packet
   * @param {object} message
   * @param {object} [frame]
   */
  _receiveNeighborAdvertisement(iface, packet, message, frame) {
    if (!message.target) return;
    const targetOption = message.options.find((option) => option.type === 2 && option.mac);
    const mac = targetOption ? targetOption.mac : (frame ? frame.src : null);
    if (mac) this._cacheNeighbor(iface, message.target, mac);
  }

  /**
   * @param {NetworkInterface} iface
   * @param {object} packet
   * @param {object} message
   * @param {object} [frame]
   */
  _receiveRouterSolicitation(iface, packet, message, frame) {
    if (!this.router && !iface.router) return;
    const entry = discoveryAddress(iface);
    if (!entry) return;
    const dst = isUnspecifiedIpv6(packet.src) ? IPV6_ALL_NODES : packet.src;
    const options = [{ type: 1, mac: iface.mac }, ...(iface.raPrefixes || [])];
    const reply = buildRouterAdvertisement({
      routerLifetime: iface.routerLifetime,
      options,
    }, entry.address, dst);
    const replyPacket = buildIPv6Packet({
      src: entry.address,
      dst,
      nextHeader: PROTOCOL.ICMPV6,
      hopLimit: 255,
      payload: reply,
    });
    const sourceOption = message.options.find((option) => option.type === 1 && option.mac);
    const sourceMac = sourceOption ? sourceOption.mac : (frame ? frame.src : null);
    const send = (mac) => this._sendEthernet(iface, mac, ETHERTYPE.IPV6, replyPacket);
    if (sourceMac) send(sourceMac);
    else this._resolveNeighbor(iface, packet.src, send);
  }

  /** @param {NetworkInterface} iface @param {object} packet @param {object} message */
  _receiveRouterAdvertisement(iface, packet, message) {
    for (const option of message.options) {
      if (option.type === 3) this._applyPrefixInformation(iface, option);
      else if (option.type === 5 && option.mtu > 0) iface.mtu = option.mtu;
    }
  }

  /** @param {NetworkInterface} iface @param {object} option */
  _applyPrefixInformation(iface, option) {
    const length = Number(option.prefixLength);
    const prefix = Uint8Array.from(option.prefix);
    if (!Number.isInteger(length) || length < 0 || length > 128 || prefix.length !== 16) return;
    const network = networkAddress(prefix, length);
    this._installRoute({
      iface,
      family: 6,
      network,
      prefix: length,
      gateway: null,
      connected: true,
      metric: 0,
    });
    if (!option.autonomous) return;
    const address = networkAddress(prefix, min(length, 64));
    address.set(eui64FromMac(iface.mac, iface.iid), 8);
    if (iface.hasAddress(address)) return;
    iface.addresses.push({
      address,
      prefix: length,
      family: 6,
      network: networkAddress(address, length),
    });
  }

  /** @param {NetworkInterface} iface @param {object} packet */
  _receiveUdp(iface, packet) {
    const datagram = parseUdpDatagram(packet.payload, { src: packet.src, dst: packet.dst });
    if (datagram.validChecksum === false) return;
    const handler = this.udpBindings.get(datagram.dstPort);
    if (!handler) return;
    const info = {
      iface,
      src: packet.src,
      dst: packet.dst,
      srcPort: datagram.srcPort,
      dstPort: datagram.dstPort,
      stack: this,
      reply: (payload, options = {}) => this.sendUdp(packet.src, datagram.srcPort, payload, {
        source: packet.dst,
        srcPort: datagram.dstPort,
        iface,
        ...options,
      }),
    };
    handler(datagram.payload, info);
  }

  /** @param {NetworkInterface} iface @param {object} packet */
  _receiveTcp(iface, packet) {
    const segment = parseTcpSegment(packet.payload, { src: packet.src, dst: packet.dst });
    if (segment.validChecksum === false) return;
    const key = this._connectionKey(iface, segment.dstPort, packet.src, segment.srcPort);
    const existing = this.tcpConnections.get(key);
    if (existing) {
      existing.receive(segment, this.now);
      if (existing.closed) this.tcpConnections.delete(key);
      return;
    }
    if (!segment.syn || segment.ackFlag) return;
    const listener = this.tcpListeners.get(segment.dstPort);
    if (!listener) return;
    const info = { iface, packet, segment };
    const userOnConnect = listener.options.onConnect;
    const options = {
      ...listener.options,
      onConnect: (conn) => {
        if (userOnConnect) userOnConnect(conn);
        if (listener.onConnection) listener.onConnection(conn, info);
      },
    };
    const connection = this._createConnection({
      iface,
      localAddress: packet.dst,
      remoteAddress: packet.src,
      localPort: segment.dstPort,
      remotePort: segment.srcPort,
      passive: true,
      options,
    });
    this.tcpConnections.set(key, connection);
    connection.accept(segment, this.now);
  }

  /** @param {NetworkInterface} iface @param {number} localPort @param {Uint8Array} remote @param {number} remotePort */
  _connectionKey(iface, localPort, remote, remotePort) {
    const address = remote.length === 16 ? formatIPv6(remote) : remote.join('.');
    return `${iface.name}|${localPort}|${address}|${remotePort}`;
  }

  /** @param {object} config @returns {TcpConnection} */
  _createConnection(config) {
    const { iface, localAddress, remoteAddress, localPort, remotePort, passive } = config;
    const options = config.options || {};
    const connection = new TcpConnection({
      ...options,
      localAddress,
      remoteAddress,
      localPort,
      remotePort,
      passive,
      send: (segment, meta) => {
        if (meta.dst.length === 16) {
          this.sendIPv6(meta.dst, PROTOCOL.TCP, segment, {
            source: meta.src,
            iface,
            hopLimit: options.hopLimit,
          });
        } else {
          this.sendIPv4(meta.dst, PROTOCOL.TCP, segment, {
            source: meta.src,
            iface,
            ttl: options.ttl,
          });
        }
      },
    });
    const userClose = connection.onClose;
    connection.onClose = (conn) => {
      userClose(conn);
      for (const [key, value] of this.tcpConnections) {
        if (value === conn) this.tcpConnections.delete(key);
      }
    };
    return connection;
  }

  /**
   * Bind a UDP port.
   * @param {number} port
   * @param {(payload: Uint8Array, info: object) => void} handler
   * @returns {{port: number, close: () => void}}
   */
  bindUdp(port, handler) {
    const number = Number(port);
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      throw new RangeError('netstack: invalid UDP port');
    }
    if (this.udpBindings.has(number)) throw new Error(`netstack: UDP port ${number} already bound`);
    this.udpBindings.set(number, handler);
    return {
      port: number,
      close: () => {
        if (this.udpBindings.get(number) === handler) this.udpBindings.delete(number);
      },
    };
  }

  /**
   * Send a UDP datagram. IPv6 destinations are routed through `sendUdp6`.
   * @param {string|Uint8Array} destination
   * @param {number} dstPort
   * @param {any} payload
   * @param {{source?: any, srcPort?: number, iface?: any}} [options]
   * @returns {Uint8Array}
   */
  sendUdp(destination, dstPort, payload, options = {}) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : Uint8Array.from(destination);
    if (dst.length === 16) return this.sendUdp6(destination, dstPort, payload, options);
    return this._sendUdp4(destination, dstPort, payload, options);
  }

  /** @param {string|Uint8Array} destination @param {number} dstPort @param {any} payload @param {object} [options] */
  _sendUdp4(destination, dstPort, payload, options = {}) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : Uint8Array.from(destination);
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface }
      : this._route(dst);
    const iface = route.iface;
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    const srcPort = options.srcPort == null ? this._ephemeralPort() : Number(options.srcPort);
    const datagram = buildUdpDatagram({
      srcPort,
      dstPort,
      payload,
      src,
      dst,
    });
    this.sendIPv4(dst, PROTOCOL.UDP, datagram, { source: src, iface, ttl: options.ttl });
    return datagram;
  }

  /**
   * Send a UDP datagram over IPv6.
   * @param {string|Uint8Array} destination
   * @param {number} dstPort
   * @param {any} payload
   * @param {{source?: any, srcPort?: number, iface?: any, hopLimit?: number}} [options]
   * @returns {Uint8Array}
   */
  sendUdp6(destination, dstPort, payload, options = {}) {
    const dst = typeof destination === 'string' ? parseAddress(destination) : Uint8Array.from(destination);
    if (dst.length !== 16) throw new Error('netstack: sendUdp6 requires an IPv6 destination');
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface }
      : this._route(dst, 6);
    const iface = route.iface;
    if (!iface) throw new Error('netstack: no route');
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    if (src.length !== 16) throw new Error('netstack: sendUdp6 requires an IPv6 source');
    const srcPort = options.srcPort == null ? this._ephemeralPort() : Number(options.srcPort);
    const datagram = buildUdpDatagram({ srcPort, dstPort, payload, src, dst });
    this.sendIPv6(dst, PROTOCOL.UDP, datagram, {
      source: src,
      iface,
      hopLimit: options.hopLimit,
    });
    return datagram;
  }

  /** @returns {number} */
  _ephemeralPort() {
    for (let i = 0; i < 16384; i++) {
      const port = this.ephemeralPort;
      this.ephemeralPort = this.ephemeralPort >= 65535 ? 49152 : this.ephemeralPort + 1;
      if (!this.udpBindings.has(port) && !this.tcpListeners.has(port)) return port;
    }
    throw new Error('netstack: no ephemeral ports left');
  }

  /**
   * Listen for TCP connections.
   * @param {number} port
   * @param {{onConnection?: Function, options?: object}} [settings]
   * @returns {{port: number, close: () => void}}
   */
  listenTcp(port, settings = {}) {
    const number = Number(port);
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      throw new RangeError('netstack: invalid TCP port');
    }
    if (this.tcpListeners.has(number)) throw new Error(`netstack: TCP port ${number} already listening`);
    const listener = { port: number, onConnection: settings.onConnection || null, options: settings.options || {} };
    this.tcpListeners.set(number, listener);
    return {
      port: number,
      close: () => {
        if (this.tcpListeners.get(number) === listener) this.tcpListeners.delete(number);
      },
    };
  }

  /**
   * Open an active TCP connection. IPv6 destinations use `connectTcp6`.
   * @param {{dst: string|Uint8Array, dstPort: number, srcPort?: number,
   *   source?: string|Uint8Array, iface?: string|NetworkInterface, options?: object}} options
   * @returns {TcpConnection}
   */
  connectTcp(options) {
    const dst = typeof options.dst === 'string' ? parseAddress(options.dst) : Uint8Array.from(options.dst);
    if (dst.length === 16) return this.connectTcp6(options);
    return this._connectTcp4(options);
  }

  /** @param {object} options @returns {TcpConnection} */
  _connectTcp4(options) {
    const dst = typeof options.dst === 'string' ? parseAddress(options.dst) : Uint8Array.from(options.dst);
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface }
      : this._route(dst);
    const iface = route.iface;
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    const localPort = options.srcPort == null ? this._ephemeralPort() : Number(options.srcPort);
    const connection = this._createConnection({
      iface,
      localAddress: src,
      remoteAddress: dst,
      localPort,
      remotePort: options.dstPort,
      passive: false,
      options: options.options || {},
    });
    const key = this._connectionKey(iface, localPort, dst, options.dstPort);
    this.tcpConnections.set(key, connection);
    connection.connect(this.now);
    return connection;
  }

  /**
   * Open an active TCP connection over IPv6.
   * @param {{dst: string|Uint8Array, dstPort: number, srcPort?: number,
   *   source?: string|Uint8Array, iface?: string|NetworkInterface, options?: object}} options
   * @returns {TcpConnection}
   */
  connectTcp6(options) {
    const dst = typeof options.dst === 'string' ? parseAddress(options.dst) : Uint8Array.from(options.dst);
    if (dst.length !== 16) throw new Error('netstack: connectTcp6 requires an IPv6 destination');
    const route = options.iface
      ? { iface: typeof options.iface === 'string' ? this.interfaces.get(options.iface) : options.iface }
      : this._route(dst, 6);
    const iface = route.iface;
    if (!iface) throw new Error('netstack: no route');
    const src = options.source == null
      ? this._sourceAddress(iface, dst)
      : (typeof options.source === 'string' ? parseAddress(options.source) : Uint8Array.from(options.source));
    if (src.length !== 16) throw new Error('netstack: connectTcp6 requires an IPv6 source');
    const localPort = options.srcPort == null ? this._ephemeralPort() : Number(options.srcPort);
    const connection = this._createConnection({
      iface,
      localAddress: src,
      remoteAddress: dst,
      localPort,
      remotePort: options.dstPort,
      passive: false,
      options: options.options || {},
    });
    const key = this._connectionKey(iface, localPort, dst, options.dstPort);
    this.tcpConnections.set(key, connection);
    connection.connect(this.now);
    return connection;
  }

  /**
   * Drive timers.
   * @param {number} now
   */
  tick(now = this.now) {
    this.now = now;
    this.reassembler.expire(now);
    for (const [key, connection] of this.tcpConnections) {
      connection.tick(now);
      if (connection.closed) this.tcpConnections.delete(key);
    }
    for (const [key, entry] of this.arpCache) {
      if (entry.expires <= now) this.arpCache.delete(key);
    }
    for (const [key, entry] of this.neighborCache) {
      if (entry.expires <= now) this.neighborCache.delete(key);
    }
  }

  /** @param {string} name @returns {NetworkInterface} */
  interface(name) {
    const iface = this.interfaces.get(name);
    if (!iface) throw new Error(`netstack: unknown interface "${name}"`);
    return iface;
  }
}

export {
  MAC_BROADCAST, MAC_ZERO, formatMac, formatIPv4, formatIPv6, min,
};
