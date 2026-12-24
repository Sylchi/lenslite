// ipv4.js — PURE JS IPv4 — RFC 791/8201 — NO OS, NO node:*
// Full header encode/decode + real header checksum + fragmentation reassembly, pure DataView.

export const IP_PROTO = { ICMP:1, TCP:6, UDP:17, GRE:47, ESP:50, OSPF:89, SCTP:132 };
export const IP_FLAGS = { DF:0x4000, MF:0x2000 };
export const IP_VERSION = 4;
export const MIN_IPHDR = 20;

export function classifyIpv4(bytes) {
  const u8 = toU8(bytes);
  if (u8.length < MIN_IPHDR) return false;
  const version = u8[0] >>> 4;
  const ihl = u8[0] & 0x0F;
  if (version !== IP_VERSION) return false;
  if (ihl < 5) return false;
  const totalLen = (u8[2] << 8) | u8[3];
  if (totalLen < ihl * 4 || totalLen > u8.length) return false;
  return true;
}
export const classify = classifyIpv4;
export const decode = decodeIpv4Packet;
export const encode = encodeIpv4Packet;

// RFC 1071 — one's-complement 16-bit sum, per-word fold, complement at the end.
export function checksumWords(u8) {
  let sum = 0;
  for (let i = 0; i < u8.length; i += 2) {
    const w = (u8[i] << 8) | (i + 1 < u8.length ? u8[i + 1] : 0);
    sum += w;
    sum = (sum & 0xFFFF) + (sum >>> 16);
  }
  return (~sum) & 0xFFFF;
}

// Wire format for IPv6 pseudo-header style checksum — not for IPv4.
export function ipv4Checksum(headerBytes) {
  const u8 = toU8(headerBytes);
  if (u8.length < MIN_IPHDR) throw new Error('ipv4 checksum too short');
  return checksumWords(u8);
}

export function encodeIpv4Packet({ src, dst, proto = IP_PROTO.UDP, payload, ttl = 64, id = 0, flags = 0, fragOffset = 0, dscp = 0, ecn = 0, options = null }) {
  const pay = payload ? toU8(payload) : new Uint8Array(0);
  const srcB = ipToBytes(src), dstB = ipToBytes(dst);
  const optsRaw = options ? toU8(options) : new Uint8Array(0);
  if (optsRaw.length > 40) throw new Error('ipv4 options > 40 bytes (ihl max 15)');
  // RFC 791 §3.2 — options padded to a 32-bit boundary.
  const optPad = (4 - (optsRaw.length % 4)) % 4;
  const opts = new Uint8Array(optsRaw.length + optPad);
  opts.set(optsRaw);
  const ihl = 5 + opts.length / 4;
  const hdrLen = ihl * 4;
  const totalLen = hdrLen + pay.length;
  if (totalLen > 0xFFFF) throw new Error('ipv4 packet > 65535');
  const buf = new Uint8Array(totalLen);
  const dv = new DataView(buf.buffer);
  buf[0] = (IP_VERSION << 4) | (ihl & 0x0F);
  buf[1] = ((dscp & 0x3F) << 2) | (ecn & 0x03);
  dv.setUint16(2, totalLen, false);
  dv.setUint16(4, id & 0xFFFF, false);
  dv.setUint16(6, (flags & 0xE000) | (fragOffset & 0x1FFF), false);
  buf[8] = ttl & 0xFF;
  buf[9] = proto & 0xFF;
  // checksum field zeroed for the RFC 791 internet checksum
  dv.setUint16(10, 0, false);
  buf.set(srcB, 12);
  buf.set(dstB, 16);
  if (opts.length) buf.set(opts, 20);
  const csum = checksumWords(buf.slice(0, hdrLen));
  dv.setUint16(10, csum, false);
  if (pay.length) buf.set(pay, hdrLen);
  return buf;
}

export function decodeIpv4Packet(buf) {
  const u8 = toU8(buf);
  if (u8.length < MIN_IPHDR) throw new Error('ipv4 too short');
  const verIhl = u8[0];
  const version = verIhl >>> 4, ihl = verIhl & 0x0F;
  if (version !== IP_VERSION) throw new Error(`not ipv4 (version=${version})`);
  if (ihl < 5) throw new Error(`ipv4 ihl=${ihl} < 5`);
  const hdrLen = ihl * 4;
  const totalLen = (u8[2] << 8) | u8[3];
  if (totalLen < hdrLen) throw new Error(`ipv4 totalLen=${totalLen} < hdrLen=${hdrLen}`);
  if (totalLen > u8.length) throw new Error(`ipv4 truncated: totalLen=${totalLen} have=${u8.length}`);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const dscp = u8[1] >>> 2, ecn = u8[1] & 0x03;
  const id = dv.getUint16(4, false);
  const flagsFrag = dv.getUint16(6, false);
  const flags = flagsFrag & 0xE000, fragOffset = flagsFrag & 0x1FFF;
  const ttl = u8[8], proto = u8[9];
  const checksum = dv.getUint16(10, false);
  const src = u8.slice(12, 16), dst = u8.slice(16, 20);
  const options = hdrLen > 20 ? u8.slice(20, hdrLen) : new Uint8Array(0);
  // verify the RFC 791 internet checksum over the header  (field must be zeroed first)
  const hdrCopy = u8.slice(0, hdrLen);
  hdrCopy[10] = 0; hdrCopy[11] = 0;
  const checksumValid = checksumWords(hdrCopy) === checksum;
  const payload = u8.slice(hdrLen, totalLen);
  return { version, ihl, hdrLen, dscp, ecn, totalLen, id, flags, fragOffset, ttl, proto,
    checksum, checksumValid, src, dst, srcStr: bytesToIp(src), dstStr: bytesToIp(dst), options, payload };
}

// Minimal pure IPv4 stack — route + reassemble + dispatch to proto handlers
export class Ipv4Stack {
  constructor({ ip, netmask = '255.255.255.0', gateway = null }) {
    this.ip = typeof ip === 'string' ? ip : bytesToIp(ip);
    this.ipBytes = ipToBytes(this.ip);
    this.netmask = ipToBytes(netmask);
    this.gateway = gateway;
    this.handlers = new Map(); // proto -> fn(payload, meta)
    this.reasm = new Map(); // id:src -> { frags:Map offset->bytes, totalExpected }
  }
  on(proto, fn) { this.handlers.set(proto, fn); }
  handle(raw) {
    const pkt = decodeIpv4Packet(raw);
    if ((pkt.flags & IP_FLAGS.MF) !== 0 || pkt.fragOffset !== 0) {
      const key = `${pkt.id}:${pkt.srcStr}`;
      let entry = this.reasm.get(key);
      if (!entry) { entry = { frags: new Map(), received: 0 }; this.reasm.set(key, entry); }
      entry.frags.set(pkt.fragOffset * 8, pkt.payload);
      if ((pkt.flags & IP_FLAGS.MF) === 0) entry.totalExpected = pkt.fragOffset * 8 + pkt.payload.length;
      if (entry.totalExpected !== undefined) {
        let off = 0, complete = true;
        while (off < entry.totalExpected) {
          const chunk = entry.frags.get(off);
          if (!chunk) { complete = false; break; }
          off += chunk.length;
        }
        if (complete) {
          const assembled = new Uint8Array(entry.totalExpected);
          for (const [o, c] of entry.frags) assembled.set(c, o);
          this.reasm.delete(key);
          const h = this.handlers.get(pkt.proto);
          if (h) return h(assembled, pkt);
          return { pkt, payload: assembled, reassembled: true };
        }
      }
      return null;
    }
    const h = this.handlers.get(pkt.proto);
    if (h) return h(pkt.payload, pkt);
    return pkt;
  }
  send({ dst, proto, payload, ttl, id }) {
    const pid = (id ?? ((Math.random() * 0xFFFF) | 0));
    return encodeIpv4Packet({ src: this.ipBytes, dst, proto, payload, ttl, id: pid });
  }
}

export function ipToBytes(ip) {
  if (ip instanceof Uint8Array) { if (ip.length !== 4) throw new Error('ipv4 addr must be 4 bytes'); return ip; }
  if (typeof ip === 'string') {
    const p = ip.split('.');
    if (p.length !== 4) throw new Error(`ipv4 addr "${ip}"`);
    for (const o of p) { if (!/^\d{1,3}$/.test(o) || Number(o) > 255) throw new Error(`ipv4 addr "${ip}"`); }
    return Uint8Array.from(p.map(Number));
  }
  throw new Error('ipv4 addr must be string or 4 bytes');
}
export function bytesToIp(b) { const u = toU8(b); if (u.length !== 4) throw new Error('ipv4 bytes must be 4'); return `${u[0]}.${u[1]}.${u[2]}.${u[3]}`; }

// —— pure-JS utf8 (no TextEncoder — qjs has none) ——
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

export function utf8Decode(u8) {
  let s = '', i = 0;
  while (i < u8.length) {
    const b = u8[i++];
    if (b < 0x80) s += String.fromCharCode(b);
    else if ((b & 0xE0) === 0xC0) s += String.fromCharCode(((b & 0x1F) << 6) | (u8[i++] & 0x3F));
    else if ((b & 0xF0) === 0xE0) s += String.fromCharCode(((b & 0x0F) << 12) | ((u8[i++] & 0x3F) << 6) | (u8[i++] & 0x3F));
    else { const cp = ((b & 0x07) << 18) | ((u8[i++] & 0x3F) << 12) | ((u8[i++] & 0x3F) << 6) | (u8[i++] & 0x3F); s += String.fromCodePoint(cp); }
  }
  return s;
}

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('ipv4.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('ipv4.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    // RFC 1071 published example: 192.168.1.1 -> 192.168.1.199 => 0xb861
    const classic = Uint8Array.from([0x45, 0, 0, 0x73, 0, 0, 0x40, 0, 0x40, 0x11, 0, 0, 0xc0, 0xa8, 0, 1, 0xc0, 0xa8, 0, 0xc7]);
    assert(ipv4Checksum(classic) === 0xb861, 'ipv4 checksum 0xb861');
    // round-trip UDP-in-IPv4
    const pkt = encodeIpv4Packet({ src: '192.168.1.10', dst: '8.8.8.8', proto: IP_PROTO.UDP, payload: utf8('hello'), id: 0x1234 });
    const d = decodeIpv4Packet(pkt);
    assert(d.version === 4 && d.ihl === 5, 'ver/ihl');
    assert(d.srcStr === '192.168.1.10' && d.dstStr === '8.8.8.8', 'addrs');
    assert(d.proto === IP_PROTO.UDP && d.checksumValid, 'proto + checksum valid');
    assert(utf8Decode(d.payload) === 'hello', 'payload');
    assert(classifyIpv4(pkt) && !classifyIpv4(new Uint8Array(8)), 'classify');
    // options padded to 4
    const opt = encodeIpv4Packet({ src: '1.2.3.4', dst: '5.6.7.8', options: new Uint8Array([1, 2, 3]) });
    assert(decodeIpv4Packet(opt).ihl === 6, 'options pad ihl=6');
    // fragmentation reassembly — payload is the raw IPv4 payload (no UDP hdr here)
    const full = encodeIpv4Packet({ src: '10.0.0.1', dst: '10.0.0.2', payload: new Uint8Array(20).fill(7), id: 42 });
    const stack = new Ipv4Stack({ ip: '10.0.0.2' });
    let got = null;
    stack.on(IP_PROTO.UDP, (p, m) => { got = p; });
    const frag1 = encodeIpv4Packet({ src: '10.0.0.1', dst: '10.0.0.2', payload: full.slice(20, 28), id: 42, flags: IP_FLAGS.MF, fragOffset: 0 });
    const frag2 = encodeIpv4Packet({ src: '10.0.0.1', dst: '10.0.0.2', payload: full.slice(28, 40), id: 42, fragOffset: 1 });
    assert(stack.handle(frag1) === null, 'waiting for frag2');
    assert(stack.handle(frag2) !== null, 'reassembled');
    assert(got && got.length === 20 && got.every((b) => b === 7), 'reassembly content');
    console.log('ipv4 self-test passed');
  } catch (e) { console.log('ipv4 self-test FAILED:', e && e.message ? e.message : e); }
}

export default { IP_PROTO, IP_FLAGS, IP_VERSION, MIN_IPHDR,
  classify: classifyIpv4, classifyIpv4, checksumWords, ipv4Checksum,
  encodeIpv4Packet, decodeIpv4Packet, Ipv4Stack, ipToBytes, bytesToIp, utf8 };