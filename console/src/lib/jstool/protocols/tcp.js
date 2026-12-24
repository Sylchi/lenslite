// tcp.js — PURE JS TCP — RFC 793/9293 — NO node:net, NO OS
// Full segment encode/decode + RFC 793 pseudo-header checksum + state machine, pure Uint8Array/DataView.

const TCP_FLAGS = { FIN: 0x01, SYN: 0x02, RST: 0x04, PSH: 0x08, ACK: 0x10, URG: 0x20, ECE: 0x40, CWR: 0x80 };
export const FLAGS = TCP_FLAGS;
export const TCP_HDR_LEN = 20;

export function classifyTcp(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < TCP_HDR_LEN) return false;
    const dataOffset = (u8[12] >> 4) & 0x0F;
    if (dataOffset < 5) return false;
    if (dataOffset * 4 > u8.length) return false;
    const sp = (u8[0] << 8) | u8[1], dp = (u8[2] << 8) | u8[3];
    if (sp === 0 || dp === 0) return false;
    return true;
  } catch { return false; }
}
export const classify = classifyTcp;
export const decode = decodeTcpSegment;
export const encode = encodeTcpSegment;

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
  if (ip instanceof Uint8Array) { if (ip.length === 4) return ip; throw new Error('tcp addr must be 4 bytes'); }
  if (typeof ip === 'string') {
    const p = ip.split('.');
    if (p.length !== 4) throw new Error(`tcp addr "${ip}"`);
    for (const o of p) { if (!/^\d{1,3}$/.test(o) || Number(o) > 255) throw new Error(`tcp addr "${ip}"`); }
    return Uint8Array.from(p.map(Number));
  }
  if (Array.isArray(ip) && ip.length === 4) return Uint8Array.from(ip);
  throw new Error('tcp addr must be string or 4 bytes');
}

// RFC 793 §3.1 — TCP checksum over IPv4 pseudo-header + segment.
// tcpBytes = full segment (header + options + payload) with checksum field (offset 16) zeroed.
export function tcpChecksum(tcpBytes, srcIp, dstIp) {
  const seg = toU8(tcpBytes), src = ip4(srcIp), dst = ip4(dstIp);
  if (seg.length < TCP_HDR_LEN) throw new Error('tcp bytes too short for checksum');
  if (seg.length > 0xFFFF) throw new Error('tcp segment > 65535');
  seg[16] = 0; seg[17] = 0; // zero checksum field
  const segLen = seg.length;
  const pseudo = new Uint8Array(12);
  pseudo.set(src, 0);
  pseudo.set(dst, 4);
  pseudo[8] = 0;
  pseudo[9] = 6; // IPPROTO_TCP
  pseudo[10] = (segLen >>> 8) & 0xFF;
  pseudo[11] = segLen & 0xFF;
  let s = fold16(pseudo) + fold16(seg);
  while (s > 0xFFFF) s = (s & 0xFFFF) + (s >>> 16);
  return (~s) & 0xFFFF;
}

export function encodeTcpSegment({ srcPort, dstPort, seq = 0, ack = 0, flags = 0x10, window = 65535, payload = null, options = null, srcIp, dstIp }) {
  const pay = payload ? toU8(payload) : new Uint8Array(0);
  const optsRaw = options ? toU8(options) : new Uint8Array(0);
  const optPad = (4 - (optsRaw.length % 4)) % 4;
  const opts = new Uint8Array(optsRaw.length + optPad);
  opts.set(optsRaw);
  const hdrLen = TCP_HDR_LEN + opts.length;
  const total = hdrLen + pay.length;
  if (total > 0xFFFF) throw new Error('tcp segment > 65535');
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, srcPort & 0xFFFF, false);
  dv.setUint16(2, dstPort & 0xFFFF, false);
  dv.setUint32(4, seq >>> 0, false);
  dv.setUint32(8, ack >>> 0, false);
  buf[12] = ((hdrLen / 4) << 4) & 0xF0;
  buf[13] = flags & 0xFF;
  dv.setUint16(14, window & 0xFFFF, false);
  dv.setUint16(16, 0, false);
  dv.setUint16(18, 0, false);
  if (opts.length) buf.set(opts, TCP_HDR_LEN);
  if (pay.length) buf.set(pay, hdrLen);
  if (srcIp && dstIp) dv.setUint16(16, tcpChecksum(buf, srcIp, dstIp), false);
  return buf;
}

// RFC 793 §3.1 — options: 0 EOL, 1 NOP, 2 MSS(4), 3 WS(3), 4 SACK-PERM(2), 5 SACK, 8 TS(10)
export function parseTcpOptions(u8) {
  const out = [];
  let i = 0;
  while (i < u8.length) {
    const kind = u8[i];
    if (kind === 0) break; // EOL — rest is padding
    if (kind === 1) { out.push({ kind: 1 }); i++; continue; }
    if (i + 1 >= u8.length) break;
    const len = u8[i + 1];
    if (len < 2 || i + len > u8.length) break; // malformed → stop
    out.push({ kind, length: len, data: u8.slice(i + 2, i + len) });
    i += len;
  }
  return out;
}

export function decodeTcpSegment(buf, { srcIp, dstIp } = {}) {
  const u8 = toU8(buf);
  if (u8.length < TCP_HDR_LEN) throw new Error('tcp segment too short');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const srcPort = dv.getUint16(0, false);
  const dstPort = dv.getUint16(2, false);
  const seq = dv.getUint32(4, false);
  const ack = dv.getUint32(8, false);
  const dataOffset = (u8[12] >> 4) & 0x0F;
  if (dataOffset < 5) throw new Error(`tcp dataOffset=${dataOffset} < 5`);
  const hdrLen = dataOffset * 4;
  if (hdrLen > u8.length) throw new Error(`tcp header ${hdrLen} > segment ${u8.length}`);
  const flags = u8[13];
  const window = dv.getUint16(14, false);
  const checksum = dv.getUint16(16, false);
  const urgent = dv.getUint16(18, false);
  const options = hdrLen > TCP_HDR_LEN ? u8.slice(TCP_HDR_LEN, hdrLen) : new Uint8Array(0);
  const payload = u8.slice(hdrLen);
  let checksumValid = undefined;
  if (srcIp && dstIp) {
    const copy = new Uint8Array(u8.length);
    copy.set(u8);
    checksumValid = tcpChecksum(copy, srcIp, dstIp) === checksum;
  }
  return { srcPort, dstPort, seq, ack, dataOffset, flags, window, checksum, urgent, options, payload,
    checksumValid, optionsParsed: parseTcpOptions(options),
    hasFlag(name) { return (flags & (TCP_FLAGS[name] || 0)) !== 0; } };
}

export const TCP_STATE = { CLOSED: 0, LISTEN: 1, SYN_SENT: 2, SYN_RECEIVED: 3, ESTABLISHED: 4, FIN_WAIT_1: 5, FIN_WAIT_2: 6, CLOSE_WAIT: 7, CLOSING: 8, LAST_ACK: 9, TIME_WAIT: 10 };

// Minimal RFC 793 sequence state machine (reno-style congestion control: todo — 2581/5681)
export class TcpSocket {
  constructor(localPort = 0, remotePort = 0, { ip = '127.0.0.1' } = {}) {
    this.localPort = localPort | 0;
    this.remotePort = remotePort | 0;
    this.ip = ip;
    this.state = TCP_STATE.CLOSED;
    this.seq = (Math.random() * 0xFFFFFFFF) >>> 0;
    this.ack = 0;
    this.recvBuf = [];
    this.onDataCb = null;
    this.onStateCb = null;
  }
  connect(peerIp = '127.0.0.1') {
    this.peerIp = peerIp;
    this.state = TCP_STATE.SYN_SENT;
    const seg = encodeTcpSegment({ srcPort: this.localPort, dstPort: this.remotePort, seq: this.seq >>> 0, flags: TCP_FLAGS.SYN, srcIp: this.ip, dstIp: this.peerIp });
    this.seq = (this.seq + 1) >>> 0; // SYN consumes one sequence number
    this._notifyState();
    return seg;
  }
  receive(raw, peerIp = '127.0.0.1') {
    this.peerIp = peerIp;
    const seg = decodeTcpSegment(raw, { srcIp: this.ip, dstIp: peerIp });
    const consume = seg.payload.length + (seg.flags & TCP_FLAGS.SYN ? 1 : 0) + (seg.flags & TCP_FLAGS.FIN ? 1 : 0);
    this.ack = (seg.seq + consume) >>> 0;
    const out = [];
    if (this.state === TCP_STATE.LISTEN && (seg.flags & TCP_FLAGS.SYN)) {
      this.remotePort = seg.srcPort;
      this.ack = (seg.seq + 1) >>> 0;
      this.state = TCP_STATE.SYN_RECEIVED;
      out.push(encodeTcpSegment({ srcPort: this.localPort, dstPort: this.remotePort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.SYN | TCP_FLAGS.ACK, srcIp: this.ip, dstIp: peerIp }));
      this.seq = (this.seq + 1) >>> 0;
      this.state = TCP_STATE.ESTABLISHED;
      this._notifyState();
    } else if ((seg.flags & (TCP_FLAGS.SYN | TCP_FLAGS.ACK)) === (TCP_FLAGS.SYN | TCP_FLAGS.ACK) && this.state === TCP_STATE.SYN_SENT) {
      this.state = TCP_STATE.ESTABLISHED;
      out.push(encodeTcpSegment({ srcPort: this.localPort, dstPort: this.remotePort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.ACK, srcIp: this.ip, dstIp: peerIp }));
      this._notifyState();
    } else if (this.state === TCP_STATE.ESTABLISHED) {
      if (seg.payload.length) {
        this.recvBuf.push(seg.payload);
        if (this.onDataCb) this.onDataCb(seg.payload);
        out.push(encodeTcpSegment({ srcPort: this.localPort, dstPort: seg.srcPort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.ACK, srcIp: this.ip, dstIp: peerIp }));
      }
      if (seg.flags & TCP_FLAGS.FIN) {
        this.state = TCP_STATE.CLOSE_WAIT;
        out.push(encodeTcpSegment({ srcPort: this.localPort, dstPort: seg.srcPort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.ACK, srcIp: this.ip, dstIp: peerIp }));
        out.push(encodeTcpSegment({ srcPort: this.localPort, dstPort: seg.srcPort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.FIN | TCP_FLAGS.ACK, srcIp: this.ip, dstIp: peerIp }));
        this.seq = (this.seq + 1) >>> 0;
        this.state = TCP_STATE.LAST_ACK;
        this._notifyState();
      }
    }
    return out;
  }
  send(data) {
    const seg = encodeTcpSegment({ srcPort: this.localPort, dstPort: this.remotePort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.PSH | TCP_FLAGS.ACK, payload: data, srcIp: this.ip, dstIp: this.peerIp || '127.0.0.1' });
    this.seq = (this.seq + toU8(data).length) >>> 0;
    return seg;
  }
  close() {
    this.state = TCP_STATE.FIN_WAIT_1;
    const seg = encodeTcpSegment({ srcPort: this.localPort, dstPort: this.remotePort, seq: this.seq >>> 0, ack: this.ack, flags: TCP_FLAGS.FIN | TCP_FLAGS.ACK, srcIp: this.ip, dstIp: this.peerIp || '127.0.0.1' });
    this.seq = (this.seq + 1) >>> 0;
    this._notifyState();
    return seg;
  }
  onData(fn) { this.onDataCb = fn; }
  onState(fn) { this.onStateCb = fn; }
  _notifyState() { if (this.onStateCb) this.onStateCb(this.state); }
  readAll() { const all = concat(this.recvBuf); this.recvBuf = []; return all; }
}

export class TcpServer {
  constructor(port, handler, { ip = '127.0.0.1' } = {}) {
    this.port = port | 0;
    this.handler = handler;
    this.ip = ip;
    this.sockets = new Map();
    this.state = TCP_STATE.LISTEN;
  }
  handleSegment(raw, peerIp = '127.0.0.1') {
    const seg = decodeTcpSegment(raw);
    if (seg.dstPort !== this.port) return null;
    let sock = this.sockets.get(seg.srcPort);
    if (!sock) {
      sock = new TcpSocket(this.port, seg.srcPort, { ip: this.ip });
      sock.state = TCP_STATE.LISTEN;
      this.sockets.set(seg.srcPort, sock);
      if (this.handler) sock.onData((data) => this.handler(data, sock));
    }
    const resps = sock.receive(raw, peerIp);
    return resps.length ? resps : null;
  }
}

export const TcpClient = TcpSocket;
export const classifyTcpAlias = classifyTcp;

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

function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('tcp.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('tcp.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    const ipA = new Uint8Array([192, 168, 0, 5]), ipB = new Uint8Array([93, 184, 216, 34]);
    // TCP SYN — Python RFC 1071 reference → 0xe476 (src 54321, seq 0x01020304, win 0xFAF0)
    const syn = encodeTcpSegment({ srcPort: 54321, dstPort: 443, seq: 0x01020304, flags: TCP_FLAGS.SYN, window: 0xFAF0, srcIp: ipA, dstIp: ipB });
    assert(new DataView(syn.buffer).getUint16(16, false) === 0xe476, 'tcp SYN csum 0xe476');
    const ds = decodeTcpSegment(syn, { srcIp: ipA, dstIp: ipB });
    assert(ds.srcPort === 54321 && ds.dstPort === 443 && ds.hasFlag('SYN'), 'SYN field');
    assert(ds.checksumValid === true, 'SYN csum valid');
    // TCP payload odd byte "hi!" — Python RFC 1071 reference (win 0xFFFF default) → 0x59dd
    const odd = encodeTcpSegment({ srcPort: 54321, dstPort: 443, seq: 5, ack: 9, flags: TCP_FLAGS.PSH | TCP_FLAGS.ACK, payload: 'hi!', srcIp: ipA, dstIp: ipB });
    assert(new DataView(odd.buffer).getUint16(16, false) === 0x59dd, 'tcp odd csum 0x59dd');
    const dod = decodeTcpSegment(odd, { srcIp: ipA, dstIp: ipB });
    assert(dod.checksumValid === true && utf8Decode(dod.payload) === 'hi!', 'odd payload valid');
    // tamper → checksum invalid
    const tampered = syn.slice();
    tampered[4] ^= 0xFF;
    const dt = decodeTcpSegment(tampered, { srcIp: ipA, dstIp: ipB });
    assert(dt.checksumValid === false, 'tamper detected');
    // options (MSS=1460 + NOP) parse back
    const mss = new Uint8Array([2, 4, 0x05, 0xB4, 1, 1, 0]);
    const withOpts = encodeTcpSegment({ srcPort: 1000, dstPort: 2000, seq: 1, flags: TCP_FLAGS.SYN, options: mss, srcIp: ipA, dstIp: ipB });
    const dOpts = decodeTcpSegment(withOpts, { srcIp: ipA, dstIp: ipB });
    assert(dOpts.dataOffset >= 5 && dOpts.checksumValid, 'options carry + valid csum');
    assert(dOpts.optionsParsed.length >= 1 && dOpts.optionsParsed[0].kind === 2 && dOpts.optionsParsed[0].data[1] === 0xB4, 'MSS parsed');
    // strict decode rejects garbage
    let threw = false;
    try { decodeTcpSegment(new Uint8Array(4)); } catch { threw = true; }
    assert(threw, 'decode short throws');
    // minimal handshake via TcpServer/TcpSocket
    const server = new TcpServer(8080, null, { ip: '127.0.0.1' });
    const client = new TcpSocket(40000, 8080, { ip: '127.0.0.1' });
    const synSeg = client.connect('127.0.0.1');
    const serverResp = server.handleSegment(synSeg, '127.0.0.1');
    assert(serverResp && serverResp.length === 1, 'server SYN+ACK');
    const synackSeg = serverResp[0];
    const clientAck = client.receive(synackSeg, '127.0.0.1');
    assert(client.state === TCP_STATE.ESTABLISHED, 'client established');
    assert(clientAck.length >= 1, 'client ACK');
    console.log('tcp self-test passed');
  } catch (e) { console.log('tcp self-test FAILED:', e && e.message ? e.message : e); }
}

export default { FLAGS, TCP_HDR_LEN, TCP_STATE,
  classify: classifyTcp, classifyTcp, tcpChecksum, encodeTcpSegment, decodeTcpSegment,
  parseTcpOptions, TcpSocket, TcpServer, TcpClient, utf8, utf8Decode };