// dns.js — PURE JS DNS — RFC 1035 — NO node:dns, NO OS
// Encode/decode for A, AAAA, CNAME, MX, TXT, NS, PTR, SRV, SOA + strict fail-closed
// name parser (label <= 63, name <= 255, pointer loops detected) + server/client
// over pure UDP bytes. All Uint8Array/DataView, pure utf8 — runs in browser/VM/qjs.

export const TYPE = { A:1, NS:2, CNAME:5, SOA:6, PTR:12, MX:15, TXT:16, AAAA:28, SRV:33, OPT:41, ANY:255 };
export const CLASS = { IN:1 };
export const RCODE = { NOERROR:0, FORMERR:1, SERVFAIL:2, NXDOMAIN:3, NOTIMPL:4, REFUSED:5 };
export const QTYPE = TYPE;
export const RCODE_NAMES = RCODE;
export const DNS_HDR_LEN = 12;
export const DNS_MAX_NAME = 255;
export const DNS_MAX_LABEL = 63;

function encodeName(name) {
  let text = name;
  if (text === '.' || text === '') return new Uint8Array([0]);
  if (typeof text === 'string') text = text.replace(/\.\s*$/, '');
  const parts = String(text).split('.').filter(Boolean);
  if (parts.length === 0) return new Uint8Array([0]);
  const out = [];
  let total = 1; // trailing root null byte
  for (const p of parts) {
    const b = utf8(p);
    if (b.length < 1 || b.length > DNS_MAX_LABEL) throw new Error(`dns label "${p}" ${b.length} bytes (max ${DNS_MAX_LABEL})`);
    out.push(b.length);
    for (const c of b) out.push(c);
    total += 1 + b.length;
  }
  if (total > DNS_MAX_NAME) throw new Error(`dns name > ${DNS_MAX_NAME} bytes`);
  out.push(0);
  return Uint8Array.from(out);
}

// RFC 1035 §4.1.4 — labels <= 63, pointers 0xC000, reserved combinations rejected.
function decodeName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let jumpPos = 0;
  let pointerCount = 0;
  let labelCount = 0;
  while (true) {
    if (pos >= buf.length) throw new Error('dns name OOB');
    const len = buf[pos];
    if ((len & 0xC0) === 0xC0) {
      if (pos + 1 >= buf.length) throw new Error('dns pointer OOB');
      const ptr = ((len & 0x3F) << 8) | buf[pos + 1];
      if (ptr >= buf.length) throw new Error('dns pointer past end');
      if (++pointerCount > 127) throw new Error('dns pointer loop');
      if (pointerCount >= 2 && jumped) throw new Error('dns pointer loop');
      if (!jumped) { jumped = true; jumpPos = pos + 2; }
      pos = ptr;
      if (buf[pos] === 0) break; // pointer to root
      continue;
    }
    if (len > DNS_MAX_LABEL) throw new Error(`dns reserved label len ${len & 0xC0}`);
    if (len === 0) {
      if (!jumped) jumpPos = pos + 1;
      break;
    }
    pos++;
    if (pos + len > buf.length) throw new Error('dns label OOB');
    if (++labelCount > 64) throw new Error('dns too many labels');
    labels.push(utf8Decode(buf.slice(pos, pos + len)));
    pos += len;
  }
  return { name: labels.join('.'), bytesRead: jumped ? jumpPos - offset : pos + 1 - offset };
}

export function encodeDnsQuery({ id = 0x1234, name, qtype = TYPE.A, qclass = CLASS.IN, rd = true }) {
  return concat([
    header({
      id, flags: (rd ? 0x0100 : 0),
      qdcount: 1, ancount: 0, nscount: 0, arcount: 0,
    }),
    encodeName(name),
    fixedU16(qtype),
    fixedU16(qclass),
  ]);
}

function header({ id, flags, qdcount, ancount, nscount, arcount }) {
  const b = new Uint8Array(DNS_HDR_LEN);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, id & 0xFFFF, false);
  dv.setUint16(2, flags & 0xFFFF, false);
  dv.setUint16(4, qdcount & 0xFFFF, false);
  dv.setUint16(6, ancount & 0xFFFF, false);
  dv.setUint16(8, nscount & 0xFFFF, false);
  dv.setUint16(10, arcount & 0xFFFF, false);
  return b;
}
function fixedU16(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xFFFF, false);
  return b;
}

export function decodeDnsMessage(buf) {
  const u8 = toU8(buf);
  if (u8.length < DNS_HDR_LEN) throw new Error('dns too short');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const id = dv.getUint16(0, false);
  const flags = dv.getUint16(2, false);
  const qdcount = dv.getUint16(4, false);
  const ancount = dv.getUint16(6, false);
  const nscount = dv.getUint16(8, false);
  const arcount = dv.getUint16(10, false);
  if (qdcount > 128 || ancount > 128 || nscount > 128 || arcount > 128) throw new Error('dns absurd section counts');
  const opcode = (flags >> 11) & 0xF;
  const rcode = flags & 0xF;
  let offset = DNS_HDR_LEN;
  const questions = [];
  for (let i = 0; i < qdcount; i++) {
    const { name, bytesRead } = decodeName(u8, offset);
    offset += bytesRead;
    if (offset + 4 > u8.length) throw new Error('dns question truncation');
    questions.push({ name, qtype: dv.getUint16(offset, false), qclass: dv.getUint16(offset + 2, false) });
    offset += 4;
  }
  function readRR(count) {
    const rrs = [];
    for (let i = 0; i < count; i++) {
      const { name, bytesRead } = decodeName(u8, offset);
      offset += bytesRead;
      if (offset + 10 > u8.length) throw new Error('dns RR truncation');
      const type = dv.getUint16(offset, false);
      const klass = dv.getUint16(offset + 2, false);
      const ttl = dv.getUint32(offset + 4, false);
      const rdlen = dv.getUint16(offset + 8, false);
      offset += 10;
      if (offset + rdlen > u8.length) throw new Error('dns rdata OOB');
      const rdata = u8.slice(offset, offset + rdlen);
      offset += rdlen;
      rrs.push({ name, type, klass, ttl, rdlen, rdata, decoded: decodeRdata(type, rdlen, rdata, u8, offset - rdlen) });
    }
    return rrs;
  }
  return {
    id, flags, qdcount, ancount, nscount, arcount,
    qr: (flags >> 15) & 1, opcode, aa: (flags >> 10) & 1, tc: (flags >> 9) & 1,
    rd: (flags >> 8) & 1, ra: (flags >> 7) & 1, rcode,
    questions, answers: readRR(ancount), authority: readRR(nscount), additional: readRR(arcount),
  };
}

function decodeRdata(type, rdlen, rdata, whole, rdataStart) {
  if (type === TYPE.A && rdlen === 4) return `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
  if (type === TYPE.AAAA && rdlen === 16) return formatIpv6(rdata);
  if ((type === TYPE.CNAME || type === TYPE.NS || type === TYPE.PTR) && rdlen >= 1) {
    try { return decodeName(whole, rdataStart).name; } catch { return rdata; }
  }
  if (type === TYPE.MX && rdlen >= 3) {
    const preference = (rdata[0] << 8) | rdata[1];
    let exchange = rdata;
    try { exchange = decodeName(whole, rdataStart + 2).name; } catch {}
    return { preference, exchange };
  }
  if (type === TYPE.TXT) {
    let p = 0;
    const parts = [];
    while (p < rdata.length) {
      const l = rdata[p++];
      if (p + l > rdata.length) break;
      parts.push(utf8Decode(rdata.slice(p, p + l)));
      p += l;
    }
    return parts;
  }
  if (type === TYPE.SOA && rdlen >= 20) {
    try {
      const mname = decodeName(whole, rdataStart);
      const rname = decodeName(whole, rdataStart + mname.bytesRead);
      const off = rdataStart + mname.bytesRead + rname.bytesRead;
      const dv = new DataView(whole.buffer, whole.byteOffset, whole.byteLength);
      return {
        mname: mname.name, rname: rname.name,
        serial: dv.getUint32(off, false), refresh: dv.getUint32(off + 4, false),
        retry: dv.getUint32(off + 8, false), expire: dv.getUint32(off + 12, false),
        minimum: dv.getUint32(off + 16, false),
      };
    } catch { return rdata; }
  }
  if (type === TYPE.SRV && rdlen >= 7) {
    const priority = (rdata[0] << 8) | rdata[1];
    const weight = (rdata[2] << 8) | rdata[3];
    const port = (rdata[4] << 8) | rdata[5];
    let target = rdata.slice(6);
    try { target = decodeName(whole, rdataStart + 6).name; } catch {}
    return { priority, weight, port, target };
  }
  return rdata;
}

// RFC 5952-style: collapse the longest run of zero words (length >= 2) to "::".
function formatIpv6(bytes) {
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push((bytes[i] << 8) | bytes[i + 1]);
  if (words.every((w) => w === 0)) return '::';
  let bestStart = -1, bestLen = 0;
  for (let i = 0; i < 8; i++) {
    if (words[i] !== 0) continue;
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i >= 2 && j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j - 1;
  }
  const hex = words.map((w) => w.toString(16));
  if (bestStart === -1) return hex.join(':');
  const pre = hex.slice(0, bestStart).join(':');
  const post = hex.slice(bestStart + bestLen).join(':');
  if (pre && post) return `${pre}::${post}`;
  if (pre) return `${pre}::`;
  if (post) return `::${post}`;
  return '::';
}

export function encodeDnsResponse({ id, questions, answers = [], aa = true, rd = true, ra = true, rcode = RCODE.NOERROR }) {
  let flags = 0x8000;
  if (aa) flags |= 0x0400;
  if (rd) flags |= 0x0100;
  if (ra) flags |= 0x0080;
  flags |= rcode & 0xF;
  const parts = [header({ id, flags, qdcount: questions.length, ancount: answers.length, nscount: 0, arcount: 0 })];
  for (const q of questions) {
    parts.push(encodeName(q.name));
    parts.push(fixedU16(q.qtype));
    parts.push(fixedU16(q.qclass ?? CLASS.IN));
  }
  for (const a of answers) {
    parts.push(encodeName(a.name));
    const fixed = new Uint8Array(10);
    const d = new DataView(fixed.buffer);
    d.setUint16(0, a.type, false);
    d.setUint16(2, a.klass ?? CLASS.IN, false);
    d.setUint32(4, a.ttl ?? 300, false);
    let rdata;
    if (a.type === TYPE.A && typeof a.decoded === 'string') {
      const p = a.decoded.split('.');
      if (p.length !== 4) throw new Error(`dns A bad addr "${a.decoded}"`);
      rdata = Uint8Array.from(p.map((x) => parseInt(x, 10) & 0xFF));
    } else if (a.type === TYPE.AAAA) {
      rdata = a.rdata ? toU8(a.rdata) : new Uint8Array(16);
      if (rdata.length !== 16) throw new Error('dns AAAA rdata must be 16 bytes');
    } else if ((a.type === TYPE.CNAME || a.type === TYPE.NS || a.type === TYPE.PTR) && typeof a.decoded === 'string') {
      rdata = encodeName(a.decoded);
    } else if (a.type === TYPE.TXT && (typeof a.decoded === 'string' || Array.isArray(a.decoded))) {
      const text = Array.isArray(a.decoded) ? a.decoded.join('') : a.decoded;
      const b = utf8(text);
      if (!b.length) {
        rdata = new Uint8Array([0]);
      } else {
        const chunks = [];
        for (let i = 0; i < b.length; i += DNS_MAX_LABEL) {
          const part = b.subarray(i, Math.min(b.length, i + DNS_MAX_LABEL));
          chunks.push(Uint8Array.from([part.length]), part);
        }
        rdata = concat(chunks);
      }
    } else if (a.type === TYPE.MX) {
      const exch = a.decoded && typeof a.decoded === 'object' ? a.decoded : a;
      const pref = (exch.preference ?? 0) & 0xFFFF;
      rdata = concat([Uint8Array.from([(pref >> 8) & 0xFF, pref & 0xFF]), encodeName(exch.exchange)]);
    } else {
      rdata = a.rdata ? toU8(a.rdata) : toU8(String(a.decoded ?? ''));
    }
    d.setUint16(8, rdata.length, false);
    parts.push(fixed, rdata);
  }
  return concat(parts);
}

// ——— SERVER / CLIENT ———

export class DnsServer {
  constructor(opts = {}) {
    this.records = new Map();
    this.fallback = opts.fallback || null;
    if (opts.records) for (const [k, v] of Object.entries(opts.records)) this.addRecord(k, v);
  }
  addRecord(name, rec) {
    const key = name.toLowerCase();
    if (!this.records.has(key)) this.records.set(key, []);
    const arr = Array.isArray(rec) ? rec : [rec];
    for (const r of arr) {
      if (typeof r === 'string') {
        if (/^\d+\.\d+\.\d+\.\d+$/.test(r)) this.records.get(key).push({ type: TYPE.A, decoded: r, ttl: 300 });
        else this.records.get(key).push({ type: TYPE.CNAME, decoded: r, ttl: 300 });
      } else this.records.get(key).push(r);
    }
  }
  handle(queryBuf) {
    const msg = decodeDnsMessage(queryBuf);
    const q = msg.questions[0];
    if (!q) return encodeDnsResponse({ id: msg.id, questions: [], answers: [], rcode: RCODE.FORMERR });
    const key = q.name.toLowerCase();
    const recs = this.records.get(key) || [];
    const matched = recs.filter((r) => r.type === q.qtype || q.qtype === TYPE.ANY);
    if (!matched.length && recs.length) {
      // no exact type but name exists: if it's a CNAME, emit it (RFC 1034 follow-up)
      const cname = recs.find((r) => r.type === TYPE.CNAME);
      const picked = cname ? [cname] : [];
      return encodeDnsResponse({ id: msg.id, questions: msg.questions, answers: picked, rcode: RCODE.NOERROR });
    }
    let rcode = RCODE.NOERROR;
    if (!matched.length) {
      if (this.fallback) return this.fallback(queryBuf);
      rcode = RCODE.NXDOMAIN;
    }
    const answers = matched.map((r) => ({ name: q.name, type: r.type, klass: 1, ttl: r.ttl || 300, decoded: r.decoded, rdata: r.rdata }));
    return encodeDnsResponse({ id: msg.id, questions: msg.questions, answers, rcode });
  }
  handleDatagram(dgram) {
    try {
      const { payload } = decodeUdpMaybe(dgram);
      return this.handle(payload);
    } catch {
      return encodeDnsResponse({ id: 0, questions: [], answers: [], rcode: RCODE.SERVFAIL });
    }
  }
}

export class DnsClient {
  constructor(server) {
    this.server = server;
    this.idSeq = 0x1234;
  }
  query(name, qtype = TYPE.A) {
    const id = (++this.idSeq) & 0xFFFF;
    const q = encodeDnsQuery({ id, name, qtype });
    const handler = typeof this.server === 'function' ? this.server : (b) => this.server.handle(b);
    return decodeDnsMessage(handler(q));
  }
  async queryAsync(name, qtype = TYPE.A) { return this.query(name, qtype); }
  resolve(name) {
    const msg = this.query(name, TYPE.A);
    const a = msg.answers.find((r) => r.type === TYPE.A);
    return a ? a.decoded : null;
  }
  resolveAll(name, qtype = TYPE.A) {
    const msg = this.query(name, qtype);
    return msg.answers.filter((r) => r.type === qtype).map((r) => r.decoded);
  }
  async queryUdp(datagramFn, name, qtype = TYPE.A) {
    const id = (++this.idSeq) & 0xFFFF;
    const q = encodeDnsQuery({ id, name, qtype });
    const respDgram = await datagramFn(q);
    return decodeDnsMessage(decodeUdpMaybe(respDgram).payload);
  }
}

export function classifyDns(buf) {
  try {
    let u8 = toU8(buf);
    if (u8.length >= DNS_HDR_LEN + 8) {
      const lu = u8[4];
      const hu = u8[5];
      const len = (lu << 8) | hu;
      if (len === u8.length && (u8[0] !== 0 || u8[1] !== 0)) u8 = u8.slice(8); // UDP datagram wrapper
    }
    if (u8.length < DNS_HDR_LEN) return false;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const flags = dv.getUint16(2, false);
    const qd = dv.getUint16(4, false), an = dv.getUint16(6, false), ns = dv.getUint16(8, false), ar = dv.getUint16(10, false);
    if (qd === 0 || qd > 64 || an > 64 || ns > 64 || ar > 64) return false;
    if (((flags >> 11) & 0xF) > 2) return false;
    let off = DNS_HDR_LEN;
    for (let i = 0; i < qd; i++) {
      const { bytesRead } = decodeName(u8, off);
      off += bytesRead;
      if (off + 4 > u8.length) return false;
      off += 4;
    }
    return true;
  } catch { return false; }
}
export const classify = classifyDns;
export const DnsClassifierDns = classifyDns;

function decodeUdpMaybe(buf) {
  const u8 = toU8(buf);
  if (u8.length >= 8) {
    const len = (u8[4] << 8) | u8[5];
    if (len === u8.length) {
      return { payload: u8.slice(8), isDatagram: true, srcPort: (u8[0] << 8) | u8[1], dstPort: (u8[2] << 8) | u8[3] };
    }
  }
  return { payload: u8, isDatagram: false };
}

// —— pure-JS utf8 (no TextEncoder/TextDecoder — qjs has neither) ——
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

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return out;
}

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('dns.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('dns.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    // Python-built RFC 1035 vectors
    const query = hexToBytes('123401000001000000000000076578616d706c6503636f6d0000010001');
    const respA = hexToBytes('123481800001000100000000076578616d706c6503636f6d0000010001c00c000100010000012c00045db8d822');
    const respCname = hexToBytes('abcd8180000100020000000003777777076578616d706c6503636f6d0000010001c010000500010000012c0002c010c010000100010000012c00045db8d822');
    // byte-exact query encode
    const q = encodeDnsQuery({ id: 0x1234, name: 'example.com', qtype: TYPE.A, qclass: CLASS.IN, rd: true });
    assert(q.length === query.length && q.every((b, i) => b === query[i]), 'query byte-exact');
    // decode vector A response (uses compression pointer 0xC00C)
    const d = decodeDnsMessage(respA);
    assert(d.id === 0x1234 && d.qr === 1 && d.rd === 1 && d.ra === 1 && d.rcode === 0, 'respA header');
    assert(d.questions[0].name === 'example.com' && d.questions[0].qtype === TYPE.A, 'respA question');
    assert(d.answers.length === 1 && d.answers[0].name === 'example.com', 'respA answer name via pointer');
    assert(d.answers[0].decoded === '93.184.216.34' && d.answers[0].ttl === 300, 'respA A record');
    // decode CNAME+chain (pointers 0xC010 inside rdata and answer names)
    const d2 = decodeDnsMessage(respCname);
    assert(d2.id === 0xABCD && d2.answers.length === 2, 'cname answers count');
    assert(d2.answers[0].type === TYPE.CNAME && d2.answers[0].decoded === 'example.com', 'cname decoded via pointer');
    assert(d2.answers[1].type === TYPE.A && d2.answers[1].decoded === '93.184.216.34', 'cname chain A');
    // AAAA short-form (RFC 5952)
    const aaaa = new Uint8Array(16).fill(0);
    aaaa[0] = 0x20; aaaa[1] = 0x01; aaaa[15] = 0x01;
    assert(formatIpv6(aaaa) === '2001::1', 'AAAA compress'); // 2001:0:0:0:0:0:0:1
    const noZero = Uint8Array.from([0x1,0x0,0x2,0x0,0x3,0x0,0x4,0x0,0x5,0x0,0x6,0x0,0x7,0x0,0x8,0x0]);
    assert(formatIpv6(noZero) === '100:200:300:400:500:600:700:800', 'AAAA no-compress');
    assert(formatIpv6(new Uint8Array(16)) === '::', 'AAAA all-zero');
    // server round-trip through pure bytes
    const server = new DnsServer({ records: { 'example.com': '93.184.216.34' } });
    const respRaw = server.handle(query);
    const dr = decodeDnsMessage(respRaw);
    assert(dr.answers[0].decoded === '93.184.216.34' && dr.rcode === RCODE.NOERROR, 'server resolve');
    const client = new DnsClient(server);
    assert(client.resolve('example.com') === '93.184.216.34', 'client resolve');
    // strict rejects: label too long, pointer loop, name > 255
    let threw = false;
    try { encodeName('a'.repeat(64) + '.com'); } catch { threw = true; }
    assert(threw, 'long label rejected');
    threw = false;
    try { encodeDnsQuery({ name: Array(26).fill('aaaaaaaaaa').join('.') }); } catch { threw = true; }
    assert(threw, 'name > 255 rejected');
    threw = false;
    try { decodeDnsMessage(hexToBytes('123401000001000000000000c00cc00c00010001')); } catch { threw = true; }
    assert(threw, 'pointer loop rejected');
    // classify
    assert(classifyDns(query) === true && classifyDns(new Uint8Array([1,2,3])) === false, 'classify');
    console.log('dns self-test passed');
  } catch (e) { console.log('dns self-test FAILED:', e && e.message ? e.message : e); }
}

export default { TYPE, CLASS, RCODE, QTYPE, RCODE_NAMES, DNS_HDR_LEN,
  classify: classifyDns, classifyDns, encodeDnsQuery, decodeDnsMessage, encodeDnsResponse,
  encodeName, decodeName: (b, o) => decodeName(b, o).name, formatIpv6, DnsServer, DnsClient, utf8, utf8Decode };