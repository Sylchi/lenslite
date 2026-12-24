/**
 * Pure-JS Ethernet II frames, VLAN tags and ARP.
 *
 * MAC addresses are six-byte `Uint8Array` values. Frame builders write the
 * preamble-free frame an Ethernet device expects; parsers return the payload
 * after any stacked 802.1Q/802.1ad tags.
 */

import { concatBytes, toBytes } from './bytes.js';
import {
  parseIPv4, parseIPv6, formatIPv4, formatIPv6, readUint16BE, writeUint16BE,
} from './ip.js';

export const ETHERTYPE = Object.freeze({
  IPV4: 0x0800,
  ARP: 0x0806,
  VLAN: 0x8100,
  IPV6: 0x86dd,
  QINQ: 0x88a8,
  QINQ_OLD: 0x9100,
});

/** @param {string|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} value @returns {Uint8Array} */
export function parseMac(value) {
  if (typeof value === 'string') {
    const parts = value.trim().split(/[:-]/);
    if (parts.length !== 6) throw new Error(`ethernet: invalid MAC address "${value}"`);
    const out = new Uint8Array(6);
    for (let i = 0; i < 6; i++) {
      if (!/^[0-9a-fA-F]{1,2}$/.test(parts[i])) {
        throw new Error(`ethernet: invalid MAC address "${value}"`);
      }
      out[i] = parseInt(parts[i], 16);
    }
    return out;
  }
  const data = toBytes(value);
  if (data.length !== 6) throw new Error('ethernet: MAC address must be 6 bytes');
  return Uint8Array.from(data);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} value @returns {string} */
export function formatMac(value) {
  const data = toBytes(value);
  if (data.length !== 6) throw new Error('ethernet: MAC address must be 6 bytes');
  return [...data].map((byte) => byte.toString(16).padStart(2, '0')).join(':');
}

/** @param {Uint8Array} mac @returns {boolean} */
export function isBroadcastMac(mac) {
  const data = toBytes(mac);
  return data.length === 6 && data.every((byte) => byte === 0xff);
}

/** @param {Uint8Array} mac @returns {boolean} */
export function isMulticastMac(mac) {
  const data = toBytes(mac);
  return data.length === 6 && (data[0] & 0x01) !== 0;
}

/** @param {Uint8Array} mac @returns {boolean} */
export function isLocalMac(mac) {
  const data = toBytes(mac);
  return data.length === 6 && (data[0] & 0x02) !== 0;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseEthernetFrame(input) {
  const data = toBytes(input);
  if (data.length < 14) throw new Error('ethernet: frame shorter than 14 bytes');
  const dst = data.subarray(0, 6);
  const src = data.subarray(6, 12);
  let offset = 12;
  let etherType = readUint16BE(data, offset);
  offset += 2;
  const vlanTags = [];
  while (etherType === ETHERTYPE.VLAN || etherType === ETHERTYPE.QINQ ||
    etherType === ETHERTYPE.QINQ_OLD) {
    if (offset + 4 > data.length) throw new Error('ethernet: truncated VLAN tag');
    const tci = readUint16BE(data, offset);
    vlanTags.push({
      etherType,
      priority: (tci >>> 13) & 0x07,
      dei: (tci >>> 12) & 0x01,
      id: tci & 0x0fff,
    });
    etherType = readUint16BE(data, offset + 2);
    offset += 4;
  }
  return {
    dst,
    src,
    etherType,
    vlanTags,
    vlan: vlanTags.length ? vlanTags[vlanTags.length - 1] : null,
    payload: data.subarray(offset),
  };
}

/**
 * @param {object} frame
 * @returns {Uint8Array}
 */
export function buildEthernetFrame(frame) {
  const dst = parseMac(frame.dst);
  const src = parseMac(frame.src);
  const payload = toBytes(frame.payload);
  const tags = frame.vlanTags || (frame.vlan ? [frame.vlan] : []);
  const parts = [dst, src];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const type = tag.etherType || (i === 0 ? ETHERTYPE.VLAN : ETHERTYPE.VLAN);
    const tci = ((Number(tag.priority || 0) & 0x07) << 13) |
      ((Number(tag.dei || 0) & 0x01) << 12) |
      (Number(tag.id || 0) & 0x0fff);
    const header = new Uint8Array(4);
    writeUint16BE(header, 0, tci);
    writeUint16BE(header, 2, i + 1 < tags.length ? (tags[i + 1].etherType || ETHERTYPE.VLAN) : frame.etherType);
    parts.push(Uint8Array.of((type >>> 8) & 0xff, type & 0xff), header);
  }
  if (tags.length === 0) {
    parts.push(Uint8Array.of((frame.etherType >>> 8) & 0xff, frame.etherType & 0xff));
  }
  parts.push(payload);
  return concatBytes(...parts);
}

// ---------------------------------------------------------------------- ARP

export const ARP_OPERATION = Object.freeze({ REQUEST: 1, REPLY: 2, RREQUEST: 3, RREPLY: 4 });

const ARP_HARDWARE_ETHERNET = 1;
const ARP_PROTOCOL_IPV4 = ETHERTYPE.IPV4;

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {object}
 */
export function parseArp(input) {
  const data = toBytes(input);
  if (data.length < 8) throw new Error('ethernet: ARP packet shorter than 8 bytes');
  const hardwareLength = data[4];
  const protocolLength = data[5];
  const size = 8 + hardwareLength * 2 + protocolLength * 2;
  if (data.length < size) throw new Error('ethernet: truncated ARP packet');
  const hardwareType = readUint16BE(data, 0);
  const protocolType = readUint16BE(data, 2);
  let offset = 8;
  const senderHardware = data.subarray(offset, offset + hardwareLength);
  offset += hardwareLength;
  const senderProtocol = data.subarray(offset, offset + protocolLength);
  offset += protocolLength;
  const targetHardware = data.subarray(offset, offset + hardwareLength);
  offset += hardwareLength;
  const targetProtocol = data.subarray(offset, offset + protocolLength);
  return {
    hardwareType,
    protocolType,
    hardwareLength,
    protocolLength,
    operation: readUint16BE(data, 6),
    senderHardware,
    senderProtocol,
    targetHardware,
    targetProtocol,
  };
}

/**
 * @param {object} packet
 * @returns {Uint8Array}
 */
export function buildArp(packet) {
  const senderHardware = parseMac(packet.senderHardware);
  const targetHardware = parseMac(packet.targetHardware);
  const senderProtocol = typeof packet.senderProtocol === 'string'
    ? parseIPv4(packet.senderProtocol) : toBytes(packet.senderProtocol);
  const targetProtocol = typeof packet.targetProtocol === 'string'
    ? parseIPv4(packet.targetProtocol) : toBytes(packet.targetProtocol);
  if (senderProtocol.length !== 4 || targetProtocol.length !== 4) {
    throw new Error('ethernet: ARP IPv4 protocol addresses must be 4 bytes');
  }
  const out = new Uint8Array(28);
  writeUint16BE(out, 0, packet.hardwareType == null ? ARP_HARDWARE_ETHERNET : packet.hardwareType);
  writeUint16BE(out, 2, packet.protocolType == null ? ARP_PROTOCOL_IPV4 : packet.protocolType);
  out[4] = 6;
  out[5] = 4;
  writeUint16BE(out, 6, packet.operation);
  out.set(senderHardware, 8);
  out.set(senderProtocol, 14);
  out.set(targetHardware, 18);
  out.set(targetProtocol, 24);
  return out;
}

/**
 * Convenience ARP request for an IPv4 address.
 * @param {Uint8Array|string} senderMac
 * @param {Uint8Array|string} senderIp
 * @param {Uint8Array|string} targetIp
 * @returns {Uint8Array}
 */
export function buildArpRequest(senderMac, senderIp, targetIp) {
  return buildArp({
    operation: ARP_OPERATION.REQUEST,
    senderHardware: senderMac,
    senderProtocol: senderIp,
    targetHardware: new Uint8Array(6),
    targetProtocol: targetIp,
  });
}

/**
 * Convenience ARP reply.
 * @param {Uint8Array|string} senderMac
 * @param {Uint8Array|string} senderIp
 * @param {Uint8Array|string} targetMac
 * @param {Uint8Array|string} targetIp
 * @returns {Uint8Array}
 */
export function buildArpReply(senderMac, senderIp, targetMac, targetIp) {
  return buildArp({
    operation: ARP_OPERATION.REPLY,
    senderHardware: senderMac,
    senderProtocol: senderIp,
    targetHardware: targetMac,
    targetProtocol: targetIp,
  });
}

/** @param {object} packet @returns {string} */
export function describeArp(packet) {
  const protocol = packet.protocolType === ETHERTYPE.IPV4;
  const sender = protocol ? formatIPv4(packet.senderProtocol) : [...packet.senderProtocol].join('.');
  const target = protocol ? formatIPv4(packet.targetProtocol) : [...packet.targetProtocol].join('.');
  return `${formatMac(packet.senderHardware)} ${sender} -> ${formatMac(packet.targetHardware)} ${target}`;
}

export { parseIPv4, parseIPv6, formatIPv4, formatIPv6 };
