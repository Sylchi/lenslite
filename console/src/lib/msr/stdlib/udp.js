/**
 * Pure-JS UDP datagrams (RFC 768) with IPv4/IPv6 pseudo-header checksums.
 */

import { toBytes } from './bytes.js';
import {
  parseAddress, pseudoHeaderChecksum, readUint16BE, writeUint16BE,
} from './ip.js';

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{src?: any, dst?: any, family?: 4|6, checksum?: boolean}} [context]
 * @returns {object}
 */
export function parseUdpDatagram(input, context = {}) {
  const data = toBytes(input);
  if (data.length < 8) throw new Error('udp: datagram shorter than 8 bytes');
  const length = readUint16BE(data, 4);
  if (length < 8) throw new Error('udp: invalid length field');
  if (length > data.length) throw new Error('udp: truncated datagram');
  const checksum = readUint16BE(data, 6);
  const result = {
    srcPort: readUint16BE(data, 0),
    dstPort: readUint16BE(data, 2),
    length,
    checksum,
    payload: data.subarray(8, length),
    validChecksum: null,
  };
  if (context.src != null && context.dst != null) {
    const segment = Uint8Array.from(data.subarray(0, length));
    writeUint16BE(segment, 6, 0);
    const src = typeof context.src === 'string' ? parseAddress(context.src) : toBytes(context.src);
    const dst = typeof context.dst === 'string' ? parseAddress(context.dst) : toBytes(context.dst);
    const expected = pseudoHeaderChecksum(17, src, dst, segment);
    result.validChecksum = expected === checksum || (checksum === 0 && src.length === 4);
  }
  return result;
}

/**
 * @param {object} datagram
 * @returns {Uint8Array}
 */
export function buildUdpDatagram(datagram) {
  const payload = toBytes(datagram.payload);
  const length = 8 + payload.length;
  if (length > 0xffff) throw new Error('udp: datagram exceeds 65535 bytes');
  const out = new Uint8Array(length);
  writeUint16BE(out, 0, datagram.srcPort);
  writeUint16BE(out, 2, datagram.dstPort);
  writeUint16BE(out, 4, length);
  out.set(payload, 8);
  if (datagram.src != null && datagram.dst != null) {
    const src = typeof datagram.src === 'string' ? parseAddress(datagram.src) : toBytes(datagram.src);
    const dst = typeof datagram.dst === 'string' ? parseAddress(datagram.dst) : toBytes(datagram.dst);
    const checksum = pseudoHeaderChecksum(17, src, dst, out);
    // A computed zero for IPv4 must be sent as 0xffff (RFC 768).
    writeUint16BE(out, 6, checksum === 0 && src.length === 4 ? 0xffff : checksum);
  }
  return out;
}

/**
 * @param {any} src
 * @param {any} dst
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} datagram
 * @returns {number}
 */
export function udpChecksum(src, dst, datagram) {
  const source = typeof src === 'string' ? parseAddress(src) : toBytes(src);
  const target = typeof dst === 'string' ? parseAddress(dst) : toBytes(dst);
  const segment = Uint8Array.from(toBytes(datagram));
  writeUint16BE(segment, 6, 0);
  return pseudoHeaderChecksum(17, source, target, segment);
}
