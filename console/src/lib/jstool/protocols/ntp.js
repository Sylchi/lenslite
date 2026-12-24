// ntp.js — PURE JS NTPv4 — RFC 5905 — NO node:os
// Network Time Protocol. Encode/decode the 48-octet NTP packet header over
// Uint8Array/DataView memory + the t1..t4 on-wire offset/delay math.
// Authoritative text: rfcs/rfc5905.txt, "NTP Packet Header" figure 8 + §6
// (time formats), §8 (on-wire protocol).
//
// RFC 5905 §7.3 (Figure 8) — pasted verbatim (abridged), not paraphrased:
//     0                   1                   2                   3
//     0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |LI | VN  |Mode |    Stratum     |     Poll      |  Precision   |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |                         Root Delay                            |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |                         Root Dispersion                       |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    |                          Reference ID                         |
//    +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//    +                     Reference Timestamp (64)                  +
//    +                      Origin Timestamp (64)                    +
//    +                      Receive Timestamp (64)                   +
//    +                      Transmit Timestamp (64)                  +
//
// @lastVerified 2026-09-14 — ken — RFC 5905 §6, §7.3, §8

export const RFC = 'RFC 5905';

export const NTP_HEADER_LEN = 48; // RFC 5905 figure 8 — basic header only
export const NTP_PRIME_EPOCH = 1900; // RFC 5905 §6 — "0 h 1 January 1900 UTC"
// RFC 5905 §6 figure 4 — "| 1 Jan 1970 | 40,587 | 0 | 2,208,988,800 | First day UNIX"
// UNIX epoch expressed as an NTP era-0 seconds offset.
const UNIX_TO_NTP = 2208988800;

// RFC 5905 figure 9 — Leap Indicator values
export const LEAP = {
  NO_WARNING: 0,
  LAST_MINUTE_61: 1,
  LAST_MINUTE_59: 2,
  UNKNOWN: 3, // clock unsynchronized
};

// RFC 5905 figure 10 — Mode values
export const MODE = {
  RESERVED: 0,
  SYMMETRIC_ACTIVE: 1,
  SYMMETRIC_PASSIVE: 2,
  CLIENT: 3,
  SERVER: 4,
  BROADCAST: 5,
  CONTROL_MESSAGE: 6,
  PRIVATE: 7,
};

export const VERSION = 4; // RFC 5905 §7.3 "currently 4"

/**
 * Encode a 48-octet NTP packet header, MSB-first.
 * RFC 5905 figure 8. Only the fixed header is emitted; extension fields are
 * outside this module's scope (the Length field governs them, §7.3).
 * @param {{li?: number, vn?: number, mode: number, stratum?: number, poll?: number,
 *          precision?: number, rootDelay?: number, rootDispersion?: number, refId?: number,
 *          refTs?: Uint8Array, originTs?: Uint8Array, recvTs?: Uint8Array, transTs?: Uint8Array}} p
 * @returns {Uint8Array} 48-octet header
 * @throws {RangeError} on out-of-range li/vn/mode/stratum/poll/precision
 * @throws {TypeError} if a timestamp is not 8 octets
 */
export function encodeNtpPacket(p) {
  const li = p.li ?? LEAP.NO_WARNING;
  const vn = p.vn ?? VERSION;
  const mode = p.mode;
  const stratum = p.stratum ?? 0;
  const poll = p.poll ?? 0;
  const precision = p.precision ?? 0;
  if (li < 0 || li > 3) throw new RangeError('ntp: li out of 0..3');
  if (vn < 0 || vn > 7) throw new RangeError('ntp: vn out of 0..7');
  if (mode < 0 || mode > 7) throw new RangeError('ntp: mode out of 0..7');
  if (stratum < 0 || stratum > 0xff) throw new RangeError('ntp: stratum out of 0..255');
  if (poll < 0 || poll > 0xff) throw new RangeError('ntp: poll out of 0..255');
  if (precision < -128 || precision > 127) throw new RangeError('ntp: precision out of -128..127');

  const out = new Uint8Array(NTP_HEADER_LEN);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, (li << 6) | (vn << 3) | mode); // LI 2 bits | VN 3 bits | Mode 3 bits
  dv.setUint8(1, stratum);
  dv.setUint8(2, poll);
  dv.setUint8(3, precision & 0xff); // int8 encoded as unsigned octet
  dv.setUint32(4, (p.rootDelay ?? 0) | 0, false); // 32-bit short format: 16s + 16 frac
  dv.setUint32(8, (p.rootDispersion ?? 0) | 0, false);
  dv.setUint32(12, (p.refId ?? 0) | 0, false);
  const tss = [p.refTs, p.originTs, p.recvTs, p.transTs];
  for (let i = 0; i < 4; i++) {
    if (tss[i] === undefined) continue;
    if (!(tss[i] instanceof Uint8Array) || tss[i].length !== 8) {
      throw new TypeError('ntp: each timestamp must be an 8-octet Uint8Array');
    }
    out.set(tss[i], 16 + i * 8);
  }
  return out;
}

/**
 * Decode a 48-octet NTP packet header. Fail-closed on truncation.
 * RFC 5905 figure 8.
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {{li: number, vn: number, mode: number, stratum: number, poll: number,
 *            precision: number, rootDelay: number, rootDispersion: number, refId: number,
 *            refTs: Uint8Array, originTs: Uint8Array, recvTs: Uint8Array, transTs: Uint8Array}}
 * @throws {RangeError} if buf < 48 octets
 * @throws {TypeError} if buf is not byte memory
 */
export function decodeNtpPacket(buf) {
  const u8 = toU8(buf);
  if (u8.length < NTP_HEADER_LEN) {
    throw new RangeError(`ntp: truncated — need ${NTP_HEADER_LEN}, got ${u8.length}`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const b0 = dv.getUint8(0);
  const ts = (o) => u8.slice(o, o + 8); // RFC 5905 §6 — 64-bit timestamp (Sec|Frac)
  return {
    li: b0 >> 6, // RFC 5905 figure 9
    vn: (b0 >> 3) & 0x7, // §7.3 "Version Number (version): 3-bit integer"
    mode: b0 & 0x7, // §7.3 figure 10
    stratum: dv.getUint8(1),
    poll: dv.getUint8(2),
    precision: dv.getInt8(3),
    rootDelay: rtos(dv.getUint32(4, false)), // §6 — 32-bit short format
    rootDispersion: rtos(dv.getUint32(8, false)),
    refId: dv.getUint32(12, false),
    refTs: ts(16),
    originTs: ts(24),
    recvTs: ts(32),
    transTs: ts(40),
  };
}

/** Raw 64-bit timestamp -> double seconds. §6 — "Era Offset" == "Seconds". */
export function ntpSecondsToUnix(ui32hi, ui32lo) {
  // RFC 5905 figure 4: UNIX epoch at NTP 2,208,988,800.
  // ui32 value 0 == "special case representing unknown or unsynchronized time".
  const hi = ui32hi >>> 0;
  const lo = ui32lo >>> 0;
  if (hi === 0 && lo === 0) return 0;
  return (hi - UNIX_TO_NTP) + lo / 4294967296;
}

/** Date/epoch-seconds -> {hi, lo} 32-bit NTP era-0 fields (§6 figure 3). */
export function unixToNtpTimestamp(t) {
  const s = Math.floor(t);
  const frac = t - s;
  const ntp = (s + UNIX_TO_NTP) >>> 0; // era-0 wrap in 2036 per §6 ("spanning 136 years")
  return {
    hi: ntp,
    lo: Math.floor((frac + (ntp - Math.floor(ntp))) * 4294967296) % 4294967296,
  };
}

/** 32-bit short format (root delay/dispersion) to decimal seconds (§6). */
function rtos(u32) {
  const sec = u32 >>> 16;
  const frac = u32 & 0xffff;
  return sec + frac / 65536;
}

/**
 * Pure NTP server — takes a client request and produces a server reply.
 * RFC 5905 §8 on-wire: server copies client's Transmit into origin, sets
 * receive=transmit=now, mode=server, and strata fields.
 * @param {Uint8Array|ArrayBuffer} req - a raw client request (>= 48 octets)
 * @param {{now?: number, stratum?: number, refId?: number}} [opts] - now = epoch seconds
 * @returns {{reply: Uint8Array, now: number}} reply packet
 */
export function ntpServerReply(req, opts = {}) {
  const d = decodeNtpPacket(req);
  const now = opts.now ?? Date.now() / 1000;
  const t = unixToNtpTimestamp(now);
  const ts = (hi, lo) => {
    const u8 = new Uint8Array(8);
    const dv = new DataView(u8.buffer);
    dv.setUint32(0, hi, false);
    dv.setUint32(4, lo, false);
    return u8;
  };
  const reply = encodeNtpPacket({
    li: LEAP.NO_WARNING,
    vn: VERSION,
    mode: MODE.SERVER,
    stratum: opts.stratum ?? 2,
    poll: d.poll,
    precision: -6,
    refId: opts.refId ?? ('LOCL'.charCodeAt(0) << 24 | 'LOCL'.charCodeAt(1) << 16 | 'LOCL'.charCodeAt(2) << 8 | 'LOCL'.charCodeAt(3)),
    refTs: ts(t.hi, t.lo),
    originTs: d.transTs, // §8 — copy packet's Transmit to our Origin
    recvTs: ts(t.hi, t.lo),
    transTs: ts(t.hi, t.lo),
  });
  return { reply, now };
}

/**
 * On-wire offset/delay from the four timestamps t1..t4.
 * RFC 5905 §8 (Figure 15):
 *   offset (theta) = ((t2 - t1) + (t3 - t4)) / 2
 *   delay  (delta) = (t4 - t1) - (t3 - t2)
 * where t1=client send, t2=server recv, t3=server send, t4=client recv (all
 * seconds-relative-to-epoch-consistent; NTP copes with era crossing via
 * the 64-bit arithmetic of §6).
 * @param {number} t1
 * @param {number} t2
 * @param {number} t3
 * @param {number} t4
 * @returns {{offset: number, delay: number}}
 */
export function ntpOffset(t1, t2, t3, t4) {
  const offset = ((t2 - t1) + (t3 - t4)) / 2;
  const delay = (t4 - t1) - (t3 - t2);
  return { offset, delay };
}

/** Client: columns t1 = now; transmit timestamp = now; mode = client. */
export class NtpClient {
  constructor(opts = {}) {
    this.now = opts.now; // injectable clock (epoch seconds) for determinism
  }

  _now() {
    return this.now !== undefined ? this.now : Date.now() / 1000;
  }

  /** @returns {Uint8Array} a client-mode request (§8, mode=client). */
  request() {
    const t = this._now();
    const tt = unixToNtpTimestamp(t);
    const ts8 = (u) => {
      const o = new Uint8Array(8);
      const dv = new DataView(o.buffer);
      dv.setUint32(0, u.hi, false);
      dv.setUint32(4, u.lo, false);
      return o;
    };
    return encodeNtpPacket({ li: LEAP.NO_WARNING, vn: VERSION, mode: MODE.CLIENT, stratum: 3, poll: 6, precision: -6, transTs: ts8(tt) });
  }

  /**
   * @param {Uint8Array|ArrayBuffer} reply - raw server reply
   * @param {{t4?: number}} [opts] - t4 = local time at receipt
   * @returns {{packet: object, offset: number, delay: number, t1: number, t2: number, t3: number, t4: number}}
   */
  response(reply, opts = {}) {
    const d = decodeNtpPacket(reply);
    const t1 = this._now();
    const rHi = (d.recvTs[0] << 24) | (d.recvTs[1] << 16) | (d.recvTs[2] << 8) | d.recvTs[3];
    const rLo = (d.recvTs[4] << 24) | (d.recvTs[5] << 16) | (d.recvTs[6] << 8) | d.recvTs[7];
    const t2 = ntpSecondsToUnix(rHi, rLo);
    const t3 = ntpSecondsToUnix((d.transTs[0] << 24) | (d.transTs[1] << 16) | (d.transTs[2] << 8) | d.transTs[3], (d.transTs[4] << 24) | (d.transTs[5] << 16) | (d.transTs[6] << 8) | d.transTs[7]);
    const t4 = opts.t4 ?? Date.now() / 1000;
    const { offset, delay } = ntpOffset(t1, t2, t3, t4);
    return { packet: d, offset, delay, t1, t2, t3, t4 };
  }
}

function toU8(d) {
  if (d instanceof Uint8Array) return d;
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  throw new TypeError('ntp: not byte memory (want Uint8Array/ArrayBuffer)');
}

export default { RFC, NTP_HEADER_LEN, LEAP, MODE, VERSION, encodeNtpPacket, decodeNtpPacket, ntpSecondsToUnix, unixToNtpTimestamp, ntpOffset, ntpServerReply, NtpClient };

// ——— inline self-test ———
// main-module gate: runs under `node <file>.js` and `bin/qjs <file>.js`
// (and skips when imported by another module, e.g. the canvas-os route loader)
const isMainRun = () => {
  if (typeof process !== 'undefined' && process.argv && process.argv[1]) return import.meta.url.endsWith(String(process.argv[1]).split('/').pop());
  if (typeof scriptArgs !== 'undefined') return import.meta.url.endsWith(String(scriptArgs[0] || '').split('/').pop());
  return false;
};
if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error(m); };

  // 1. header decode of a client request
  const c = new NtpClient({ now: 1700000000 });
  const req = c.request();
  assert(req.length === NTP_HEADER_LEN, 'header len');
  const d = decodeNtpPacket(req);
  assert(d.li === 0 && d.vn === 4 && d.mode === 3, 'li/vn/mode');
  assert(d.stratum === 3 && d.poll === 6, 'stratum/poll');

  // 2. server reply mirrors transmit -> origin, is a server-mode packet
  const { reply } = ntpServerReply(req, { now: 1700000100 });
  const sr = decodeNtpPacket(reply);
  assert(sr.mode === 4, 'reply mode server');
  assert(sr.originTs.join(',') === Array.from(d.transTs).join(','), 'transmit copied to origin');
  assert(sr.stratum === 2, 'stratum 2');
  assert([...sr.refTs].length === 8, 'refTs 8 octets');

  // 3. on-wire offset/delay with doctored asymmetric clock: t1=0,t2=5,t3=6,t4=10
  //    expect offset ((5-0)+(6-10))/2 = 0.5 ; delay (10-0)-(6-5) = 9
  const { offset, delay } = ntpOffset(0, 5, 6, 10);
  assert(Math.abs(offset - 0.5) < 1e-9, 'offset');
  assert(Math.abs(delay - 9) < 1e-9, 'delay');

  // 4. timestamps round-trip (RFC 5905 figure 4: 1 Jan 1970 == NTP 2208988800)
  const ts = unixToNtpTimestamp(0);
  assert(ts.hi === UNIX_TO_NTP && ts.lo === 0, 'epoch-0 maps to NTP 2208988800');
  const back = ntpSecondsToUnix(ts.hi, ts.lo);
  assert(Math.abs(back) < 1e-6, 'epoch round-trip');
  const frac = unixToNtpTimestamp(1234567890.5);
  const fracBack = ntpSecondsToUnix(frac.hi, frac.lo);
  assert(Math.abs(fracBack - 1234567890.5) < 1e-6, 'fraction round-trip');

  // 5. truncated buffer fails closed
  let threw = false;
  try { decodeNtpPacket(new Uint8Array(47)); } catch (e) { threw = e instanceof RangeError; }
  assert(threw, 'truncated throws');

  // 6. client computes sane clock offset from a synthetic server reply
  //    fake handshake where server is 10s ahead, symmetric path
  const syn = ntpServerReply(req, { now: 1700000000 + 10 });
  const res = c.response(syn.reply, { t4: 1700000000 + 2 });
  assert(Math.abs(res.offset - 9) < 1, `offset near 9 (got ${res.offset})`);

  console.log('ntp.js self-test passed');
}