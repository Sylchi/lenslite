// udp.js — PURE JS UDP — RFC 768 — NO node:dgram
// Datagram encode/decode + RFC 768 checksum (pseudo-header over src/dst IP), pure DataView.

export const UDP_HDR_LEN = 8;
export const UDP_MAX_PAYLOAD = 65507;

export function classifyUdp(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < UDP_HDR_LEN) return false;
    const length = (u8[4] << 8) | u8[5];
    if (length < UDP_HDR_LEN || length > u8.length) return false;
    return true;
  } catch { return false; }
}
export const classify = classifyUdp;
export const decode = decodeUdpDatagram;
export const encode = encodeUdpDatagram;

// RFC 1071 fold
function fold16(u8) {
  let sum = 0;
  for (let i = 0; i < u8.length; i += 2) {
    const w = (u8[i] << 8) | (i + 1 < u8.length ? u8[i + 1] : 0);
    sum += w;
    sum = (sum & 0xFFFF) + (sum >>> 16);
  }
  while (sum > 0xFFFF) sum = (sum & 0xFFFF) + (sum >>> 16);
  return sum;
}

// accepts dotted string, 4-byte Uint8Array, or 4-array — returns 4-byte Uint8Array
function ip4(ip) {
  if (ip instanceof Uint8Array) { if (ip.length === 4) return ip; throw new Error('udp addr must be 4 bytes'); }
  if (typeof ip === 'string') {
    const p = ip.split('.');
    if (p.length !== 4) throw new Error(`udp addr "${ip}"`);
    for (const o of p) { if (!/^\d{1,3}$/.test(o) || Number(o) > 255) throw new Error(`udp addr "${ip}"`); }
    return Uint8Array.from(p.map(Number));
  }
  if (Array.isArray(ip) && ip.length === 4) return Uint8Array.from(ip);
  throw new Error('udp addr must be string or 4 bytes');
}

// RFC 768 UDP checksum over IPv4 pseudo-header + segment.
// udpBytes = full datagram (header + payload) with checksum field (offset 6) zeroed.
export function udpChecksum(udpBytes, srcIp, dstIp) {
  const ud = toU8(udpBytes), src = ip4(srcIp), dst = ip4(dstIp);
  if (ud.length < UDP_HDR_LEN) throw new Error('udp bytes too short for checksum');
  const udpLen = (ud[4] << 8) | ud[5];
  if (udpLen < UDP_HDR_LEN || udpLen > ud.length) throw new Error('udp length out of range');
  // zero the checksum field for the sum (if it isn't already)
  ud[6] = 0; ud[7] = 0;
  // pseudo header: src(4) | dst(4) | zero(1) + proto=17(1) | udpLength(2)
  const pseudo = new Uint8Array(12);
  pseudo.set(src, 0);
  pseudo.set(dst, 4);
  pseudo[8] = 0;
  pseudo[9] = 17; // IPPROTO_UDP
  pseudo[10] = ud[4];
  pseudo[11] = ud[5];
  let s = fold16(pseudo) + fold16(ud);
  while (s > 0xFFFF) s = (s & 0xFFFF) + (s >>> 16);
  let csum = (~s) & 0xFFFF;
  if (csum === 0) csum = 0xFFFF; // RFC 768: transmitted 0 → all ones
  return csum;
}

export function encodeUdpDatagram({ srcPort, dstPort, payload, srcIp, dstIp }) {
  const pay = toU8(payload || new Uint8Array(0));
  const total = UDP_HDR_LEN + pay.length;
  if (total > 0xFFFF) throw new Error('udp datagram > 65535');
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, srcPort & 0xFFFF, false);
  dv.setUint16(2, dstPort & 0xFFFF, false);
  dv.setUint16(4, total & 0xFFFF, false);
  dv.setUint16(6, 0, false);
  if (pay.length) buf.set(pay, UDP_HDR_LEN);
  if (srcIp && dstIp) dv.setUint16(6, udpChecksum(buf, srcIp, dstIp), false);
  return buf;
}

export function decodeUdpDatagram(buf, { srcIp, dstIp } = {}) {
  const u8 = toU8(buf);
  if (u8.length < UDP_HDR_LEN) throw new Error('udp datagram too short');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const srcPort = dv.getUint16(0, false);
  const dstPort = dv.getUint16(2, false);
  const length = dv.getUint16(4, false);
  const checksum = dv.getUint16(6, false);
  if (length < UDP_HDR_LEN || length > u8.length) throw new Error(`udp length=${length} out of range [${UDP_HDR_LEN},${u8.length}]`);
  const payload = u8.slice(UDP_HDR_LEN, length);
  let checksumValid = undefined;
  if (srcIp && dstIp) {
    const copy = new Uint8Array(u8.length);
    copy.set(u8);
    const calc = udpChecksum(copy, srcIp, dstIp);
    checksumValid = calc === checksum || checksum === 0; // 0 = disabled
  }
  return { srcPort, dstPort, length, checksum, payload, checksumValid };
}

export class UdpSocket {
  constructor(localPort = 0) { this.localPort = localPort | 0; this.ip = '0.0.0.0'; this.onMessageCb = null; }
  send(dstPort, payload, dstAddr = '127.0.0.1', srcIp, dstIp) {
    return encodeUdpDatagram({ srcPort: this.localPort, dstPort, payload, srcIp: srcIp || this.ip, dstIp: dstIp || dstAddr });
  }
  receive(raw, peerIp = '127.0.0.1') {
    const d = decodeUdpDatagram(raw, { srcIp: this.ip, dstIp: peerIp });
    if (this.onMessageCb) this.onMessageCb(d.payload, { port: d.srcPort, address: peerIp }, d);
    return d;
  }
  onMessage(fn) { this.onMessageCb = fn; }
  bind(port) { this.localPort = port | 0; }
}

export class UdpServer extends UdpSocket {
  constructor(port, handler) {
    super(port);
    if (handler) this.onMessage(handler);
  }
  async handle(raw, peerIp = '127.0.0.1') {
    const d = decodeUdpDatagram(raw);
    if (d.dstPort !== this.localPort && this.localPort !== 0) return null;
    let respPayload = null;
    if (this.onMessageCb) {
      const r = this.onMessageCb(d.payload, { port: d.srcPort, address: peerIp }, d);
      respPayload = r instanceof Promise ? await r : r;
    }
    if (respPayload) return encodeUdpDatagram({ srcPort: this.localPort, dstPort: d.srcPort, payload: respPayload, srcIp: this.ip, dstIp: peerIp });
    return null;
  }
}

export const UdpClient = UdpSocket;

export function utf8(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.codePointAt(i);
    if (c > 0xFFFF) i++;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
  }
  return Uint8Array.from(out);
}

function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('udp.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('udp.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    // vector set generated by Python RFC 1071 independent reference
    const ip1 = new Uint8Array([10, 0, 0, 1]), ip2 = new Uint8Array([172, 16, 0, 2]);
    // UDP 10.0.0.1:1234 -> 172.16.0.2:53 payload "hi" → checksum 0xdc56
    const hi = encodeUdpDatagram({ srcPort: 1234, dstPort: 53, payload: 'hi', srcIp: ip1, dstIp: ip2 });
    assert(hi.length === 10, 'hi len 10');
    const dv1 = new DataView(hi.buffer);
    assert(dv1.getUint16(6, false) === 0xdc56, 'udp hi csum 0xdc56');
    const dh = decodeUdpDatagram(hi, { srcIp: ip1, dstIp: ip2 });
    assert(dh.srcPort === 1234 && dh.dstPort === 53, 'hi ports');
    assert(dh.payload[0] === 0x68 && dh.payload[1] === 0x69, 'hi payload hex');
    assert(dh.checksumValid === true, 'hi checksum valid');
    // UDP empty payload → checksum 0x07dc
    const ip3 = new Uint8Array([192, 168, 0, 5]), ip4 = new Uint8Array([8, 8, 8, 8]);
    const empty = encodeUdpDatagram({ srcPort: 10000, dstPort: 53, payload: '', srcIp: ip3, dstIp: ip4 });
    assert(empty.length === 8, 'empty len 8');
    assert(new DataView(empty.buffer).getUint16(6, false) === 0x07dc, 'udp empty csum 0x07dc');
    const de = decodeUdpDatagram(empty, { srcIp: ip3, dstIp: ip4 });
    assert(de.checksumValid === true && de.payload.length === 0, 'empty valid + 0-length payload');
    // encode with no IPs → csum 0 (disabled in IPv4)
    const noIp = encodeUdpDatagram({ srcPort: 1, dstPort: 2, payload: 'x' });
    assert(new DataView(noIp.buffer).getUint16(6, false) === 0, 'no-ip csum disabled');
    // strict decode rejects garbage
    let threw = false;
    try { decodeUdpDatagram(new Uint8Array(4)); } catch { threw = true; }
    assert(threw, 'decode short throws');
    threw = false;
    const badLen = new Uint8Array([0, 0, 0, 0, 0xFF, 0xFF, 0, 0]);
    try { decodeUdpDatagram(badLen); } catch { threw = true; }
    assert(threw, 'decode bad length throws');
    console.log('udp self-test passed');
  } catch (e) { console.log('udp self-test FAILED:', e && e.message ? e.message : e); }
}

export default { UDP_HDR_LEN, UDP_MAX_PAYLOAD, classify: classifyUdp, classifyUdp,
  udpChecksum, encodeUdpDatagram, decodeUdpDatagram, UdpSocket, UdpServer, UdpClient, utf8 };