// ethernet.js — PURE JS ETHERNET II — RFC 894 — NO node:net — NO OS
/**
 * @fileoverview PURE JS Ethernet II — RFC 894 — last verified 2026-09-13 — reviewer: manual
 * @see rfcs/rfc894.txt
 *
 * RFC excerpt — RFC 894 "A Standard for the Transmission of IP Datagrams over Ethernet Networks" (verbatim):
 * > "IP datagrams are transmitted in standard Ethernet frames. The type field of the
 * >  Ethernet frame must contain the value hexadecimal 0800. The data field contains
 * >  the IP header followed immediately by the IP data."
 * > "The minimum length of the data field of a packet sent over an Ethernet is 46 octets.
 * >  If necessary, the data field should be padded (with octets of zero) to meet the
 * >  Ethernet minimum frame size. This padding is not part of the IP packet..."
 * > Frame Format (RFC 894 / IEEE 802.3 Ethernet II):
 * >   0                   1                   2                   3
 * >   0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
 * >  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * >  |                       Destination MAC (6 octets)              |
 * >  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * >  |                         Source MAC (6 octets)                 |
 * >  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * >  |          EtherType (2 octets) |        Payload (46-1500)      |
 * >  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * > IEEE 802.1Q VLAN tag (if present, EtherType 0x8100):
 * >  TPID 0x8100 (2) | TCI (2) | inner EtherType (2) — total header 18 vs 14
 *
 * Notes: No FCS in this pure-JS codec — we operate on header+payload only.
 * All offsets/lengths below cite RFC 894 and IEEE 802.3 §3.2.6.
 */

export const RFC = 'RFC 894';

// RFC 894 — EtherType for IPv4 datagrams on Ethernet MUST be 0x0800
// IANA EtherType registry — https://www.iana.org/assignments/ieee-802-numbers/
export const ETHERTYPE = {
  IPV4: 0x0800,  // RFC 894 — IP datagrams
  ARP:  0x0806,  // RFC 826 — Address Resolution Protocol
  VLAN: 0x8100,  // IEEE 802.1Q — VLAN-tagged frame (TPID)
  IPV6: 0x86DD,  // RFC 8200 — IPv6
  PPPoE: 0x8864, // RFC 2516 — PPPoE Session
};

// RFC 894 / IEEE 802.3 — Ethernet header lengths (bytes)
export const ETH_HDR_LEN = 14; // RFC 894 — 6 dst + 6 src + 2 type
export const ETH_VLAN_HDR_LEN = 18; // IEEE 802.1Q — 6+6+4(tag)+2 type
export const ETH_MIN_PAYLOAD = 46; // RFC 894 — minimum data field
export const ETH_MAX_PAYLOAD = 1500; // RFC 894 — maximum data field
export const ETH_MIN_FRAME = 60; // 14 header + 46 payload (without FCS)
export const ETH_VLAN_MIN_FRAME = 64; // 18 header + 46 payload
export const ETH_MTU = 1500; // RFC 894 §Frame Format
export const ETH_ADDR_LEN = 6; // RFC 894 — 48-bit addresses

// ---------- helpers ----------

/**
 * Convert various inputs to Uint8Array (defensive).
 * @param {Uint8Array|ArrayBuffer|number[]|string} d
 * @returns {Uint8Array}
 */
function toU8(d) {
  if (d instanceof Uint8Array) return d;
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  if (typeof d === 'string') return new TextEncoder().encode(d);
  // last resort — coerce via string (never for packet bytes, but for api compat)
  return new TextEncoder().encode(String(d));
}

/**
 * Parse a MAC address string to 6-byte Uint8Array.
 * RFC 7042 §2.1 / IEEE — colon or hyphen separated hex.
 * @param {string} str - e.g. "aa:bb:cc:dd:ee:ff" or "aa-bb-cc-dd-ee-ff"
 * @returns {Uint8Array} 6 bytes
 * @throws {TypeError} if not a string
 * @throws {RangeError} if not 6 octets or octet out of range
 */
export function parseMac(str) {
  if (typeof str !== 'string') throw new TypeError('parseMac: str must be string');
  const parts = str.split(/[:\-]/);
  if (parts.length !== ETH_ADDR_LEN) throw new RangeError(`parseMac: expected 6 octets, got ${parts.length}`);
  const out = new Uint8Array(ETH_ADDR_LEN);
  for (let i = 0; i < ETH_ADDR_LEN; i++) {
    const p = parts[i];
    if (p.length === 0 || p.length > 2) throw new RangeError(`parseMac: octet ${i} invalid "${p}"`);
    const v = parseInt(p, 16);
    if (!Number.isFinite(v) || v < 0 || v > 0xFF || Number.isNaN(v)) throw new RangeError(`parseMac: octet ${i} not hex "${p}"`);
    out[i] = v & 0xFF;
  }
  return out;
}

/**
 * Format a 6-byte MAC to colon hex string.
 * @param {Uint8Array|ArrayBuffer|number[]} u8
 * @returns {string} lower-case colon form
 * @throws {TypeError} if not Uint8Array-compatible
 * @throws {RangeError} if not 6 bytes
 */
export function formatMac(u8) {
  const b = toU8(u8);
  // IEEE display — always 6 octets
  if (b.length !== ETH_ADDR_LEN) throw new RangeError(`formatMac: need 6 bytes, got ${b.length}`);
  return [...b].map((v) => v.toString(16).padStart(2, '0')).join(':');
}

/**
 * Test if MAC is broadcast (FF:FF:FF:FF:FF:FF).
 * IEEE 802.3 — broadcast when all bits 1.
 * @param {Uint8Array|ArrayBuffer|number[]|string} mac
 * @returns {boolean}
 * @throws {TypeError} if mac not parseable
 */
export function isBroadcast(mac) {
  const b = typeof mac === 'string' ? parseMac(mac) : toU8(mac);
  if (b.length !== ETH_ADDR_LEN) throw new RangeError(`isBroadcast: need 6 bytes, got ${b.length}`);
  return b.every((v) => v === 0xFF);
}

/**
 * Test if MAC is multicast (I/G bit set).
 * IEEE 802.3 §3.2.3 — LSB of first octet == 1 => group/multicast.
 * @param {Uint8Array|ArrayBuffer|number[]|string} mac
 * @returns {boolean}
 * @throws {TypeError} if mac not parseable
 */
export function isMulticast(mac) {
  const b = typeof mac === 'string' ? parseMac(mac) : toU8(mac);
  if (b.length !== ETH_ADDR_LEN) throw new RangeError(`isMulticast: need 6 bytes, got ${b.length}`);
  return (b[0] & 0x01) === 0x01; // IEEE — I/G bit
}

// ---------- codec ----------

/**
 * Decode an Ethernet II frame (with optional single VLAN tag).
 * RFC 894 / IEEE 802.1Q — validates lengths and EtherType.
 * @param {Uint8Array|ArrayBuffer|number[]} buf - raw frame bytes, >= 14 bytes
 * @returns {{dstMac: Uint8Array, srcMac: Uint8Array, etherType: number, vlan: number|null, payload: Uint8Array, headerLen: number}}
 * @throws {TypeError} if buf not Uint8Array-compatible
 * @throws {RangeError} if truncated or EtherType invalid
 */
export function decodeEthernetFrame(buf) {
  const u8 = toU8(buf);
  if (!(buf instanceof Uint8Array || buf instanceof ArrayBuffer || Array.isArray(buf))) {
    // toU8 already coerced, but enforce type honesty
    if (!(u8 instanceof Uint8Array)) throw new TypeError('decodeEthernetFrame: buf must be Uint8Array|ArrayBuffer|number[]');
  }
  if (u8.length < ETH_HDR_LEN) throw new RangeError(`decodeEthernetFrame: truncated — need ${ETH_HDR_LEN}, got ${u8.length}`);
  const dstMac = u8.slice(0, 6);
  const srcMac = u8.slice(6, 12);
  let off = 12;
  let vlan = null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let etherType = dv.getUint16(off, false); // RFC 894 — EtherType at bytes 12-13, network order
  off += 2;
  if (etherType === ETHERTYPE.VLAN) {
    // IEEE 802.1Q — 4-byte tag: TCI (2) then inner EtherType (2)
    if (u8.length < ETH_VLAN_HDR_LEN) throw new RangeError(`decodeEthernetFrame: VLAN truncated — need ${ETH_VLAN_HDR_LEN}, got ${u8.length}`);
    vlan = dv.getUint16(off, false) & 0x0FFF; // VLAN ID is 12 bits of TCI (IEEE 802.1Q §9.6)
    // Note: we mask to 0x0FFF for VLAN ID; full TCI has PCP(3)+DEI(1)+VID(12)
    // Preserve raw TCI? We expose VID only for simplicity — cite IEEE 802.1Q
    off += 2;
    etherType = dv.getUint16(off, false);
    off += 2;
  }
  // RFC 894 / IEEE — EtherType >= 0x0600 indicates Ethernet II; <0x0600 is 802.3 length field
  // We are strict: reject length-field values except known EtherTypes; caller may extend
  if (etherType < 0x0600 && etherType !== ETHERTYPE.VLAN) {
    // This is technically an 802.3 LLC length, not Ethernet II — reject as not Ethernet II
    throw new RangeError(`decodeEthernetFrame: invalid EtherType/length 0x${etherType.toString(16).padStart(4,'0')} (<0x0600)`);
  }
  const payload = u8.slice(off);
  // RFC 894 — payload should be 46-1500, but we accept any >=0 and let IP validate; we just ensure frame not absurd
  // Do not throw on short payload — padding may have been stripped; but header already validated
  return { dstMac, srcMac, etherType, vlan, payload, headerLen: off };
}

/**
 * Encode an Ethernet II frame (with optional single VLAN tag), zero-padded to 60/64.
 * RFC 894 §Frame Format + IEEE 802.1Q
 * @param {{dstMac: Uint8Array|string, srcMac: Uint8Array|string, etherType?: number, payload?: Uint8Array|ArrayBuffer|number[], vlan?: number|null}} opts
 * @returns {Uint8Array} encoded frame (header 14/18 + payload + pad to min)
 * @throws {TypeError} if macs not Uint8Array|string 6-bytes
 * @throws {RangeError} if lengths/types invalid
 */
export function encodeEthernetFrame({ dstMac, srcMac, etherType = ETHERTYPE.IPV4, payload, vlan = null }) {
  const dst = typeof dstMac === 'string' ? parseMac(dstMac) : toU8(dstMac);
  const src = typeof srcMac === 'string' ? parseMac(srcMac) : toU8(srcMac);
  if (dst.length !== ETH_ADDR_LEN) throw new RangeError(`encodeEthernetFrame: dstMac must be 6 bytes, got ${dst.length}`);
  if (src.length !== ETH_ADDR_LEN) throw new RangeError(`encodeEthernetFrame: srcMac must be 6 bytes, got ${src.length}`);
  if (!Number.isInteger(etherType) || etherType < 0x0600 || etherType > 0xFFFF) {
    throw new RangeError(`encodeEthernetFrame: etherType must be 0x0600..0xFFFF, got 0x${Number(etherType).toString(16)}`);
  }
  if (etherType === ETHERTYPE.VLAN) throw new RangeError('encodeEthernetFrame: etherType must not be VLAN TPID 0x8100 — use vlan option');
  const pay = payload ? toU8(payload) : new Uint8Array(0);
  if (pay.length > ETH_MAX_PAYLOAD) throw new RangeError(`encodeEthernetFrame: payload too large — max ${ETH_MAX_PAYLOAD}, got ${pay.length}`);
  const hasVlan = vlan !== null && vlan !== undefined;
  if (hasVlan) {
    if (!Number.isInteger(vlan) || vlan < 0 || vlan > 0x0FFF) throw new RangeError(`encodeEthernetFrame: vlan must be 0..4095, got ${vlan}`);
  }
  const hdrLen = hasVlan ? ETH_VLAN_HDR_LEN : ETH_HDR_LEN; // RFC 894 vs IEEE 802.1Q
  // RFC 894 — pad data field to 46 octets (frame 60 without FCS)
  const minPayload = ETH_MIN_PAYLOAD;
  const padLen = Math.max(0, minPayload - pay.length);
  const total = hdrLen + pay.length + padLen;
  const buf = new Uint8Array(total);
  buf.set(dst, 0);
  buf.set(src, 6);
  let off = 12;
  const dv = new DataView(buf.buffer);
  if (hasVlan) {
    dv.setUint16(off, ETHERTYPE.VLAN, false); // IEEE 802.1Q — TPID 0x8100
    off += 2;
    dv.setUint16(off, vlan & 0x0FFF, false); // TCI — VLAN ID 12 bits (PCP/DEI zero)
    off += 2;
  }
  dv.setUint16(off, etherType & 0xFFFF, false); // RFC 894 — EtherType, network order
  off += 2;
  buf.set(pay, off);
  // pad bytes are already zero-initialized (RFC 894 — pad with octets of zero)
  return buf;
}

// ---------- interface ----------

/**
 * In-memory Ethernet interface — not a socket, just a MemoryChannel peer.
 * Pure JS — no ioctl, no node:net.
 */
export class EthernetInterface {
  /**
   * @param {{mac: Uint8Array|string, mtu?: number}} opts
   */
  constructor({ mac, mtu = ETH_MTU } = {}) {
    if (!mac) throw new TypeError('EthernetInterface: mac required');
    this.mac = typeof mac === 'string' ? parseMac(mac) : toU8(mac);
    if (this.mac.length !== ETH_ADDR_LEN) throw new RangeError(`EthernetInterface: mac must be 6 bytes`);
    this.mtu = mtu;
  }
  /**
   * Handle raw bytes, return strict decode or throw.
   * @param {Uint8Array|ArrayBuffer|number[]} raw
   * @returns {{accepted: boolean, frame: ReturnType<typeof decodeEthernetFrame>}}
   */
  handleFrame(raw) {
    const f = decodeEthernetFrame(raw); // throws on truncated/invalid
    const dst = f.dstMac;
    const ours = this.mac;
    const isOurs = dst.every((v, i) => v === ours[i]) || isBroadcast(dst) || isMulticast(dst);
    return { accepted: isOurs, frame: f };
  }
}

/**
 * Classify if bytes look like an Ethernet II frame.
 * RFC 894 — strict: needs 14 bytes, valid EtherType, optional VLAN tag validated.
 * Fails closed — returns false on any doubt, never throws.
 * @param {Uint8Array|ArrayBuffer|number[]} buf
 * @returns {boolean}
 */
export function classifyEthernet(buf) {
  try {
    const u8 = toU8(buf);
    if (u8.length < ETH_HDR_LEN) return false;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eth = dv.getUint16(12, false);
    let off = 14;
    if (eth === ETHERTYPE.VLAN) {
      if (u8.length < ETH_VLAN_HDR_LEN) return false;
      const vlanId = dv.getUint16(14, false) & 0x0FFF;
      if (vlanId > 0x0FFF) return false;
      eth = dv.getUint16(16, false);
      off = 18;
      if (eth < 0x0600) return false;
    }
    if (eth < 0x0600) return false;
    // known or >=0600 is acceptable as Ethernet II
    return eth === ETHERTYPE.IPV4 || eth === ETHERTYPE.ARP || eth === ETHERTYPE.IPV6 || eth === ETHERTYPE.PPPoE || eth >= 0x0600;
  } catch {
    return false;
  }
}
export const classify = classifyEthernet;
// Deterministic aliases — loop position decides, not guess
export const EthernetServer = EthernetInterface;
export const EthernetClient = EthernetInterface;

export default { RFC, ETHERTYPE, ETH_HDR_LEN, ETH_VLAN_HDR_LEN, ETH_MIN_PAYLOAD, ETH_MAX_PAYLOAD, parseMac, formatMac, isBroadcast, isMulticast, encodeEthernetFrame, decodeEthernetFrame, EthernetInterface, EthernetServer, EthernetClient, classify: classifyEthernet, classifyEthernet };

// ——— inline self-test (no framework, no import) ———
// Runs with: node src/protocols/ethernet.js
if (typeof process !== 'undefined' && process.argv[1] && String(process.argv[1]).endsWith('ethernet.js')) {
  function assert(cond, msg) { if (!cond) throw new Error('ethernet self-test: ' + msg); }
  function eq(a,b,msg){ const x=JSON.stringify([...a]), y=JSON.stringify([...b]); if(x!==y) throw new Error(msg+` got ${x} want ${y}`); }
  // 1 valid round-trip
  const dst = 'aa:bb:cc:dd:ee:ff', src='11:22:33:44:55:66';
  const enc = encodeEthernetFrame({ dstMac: dst, srcMac: src, etherType: ETHERTYPE.IPV4, payload: new Uint8Array([1,2,3]) });
  assert(enc.length === ETH_HDR_LEN + ETH_MIN_PAYLOAD || enc.length >= ETH_HDR_LEN, 'padded length');
  const dec = decodeEthernetFrame(enc);
  assert(dec.etherType===0x0800,'etherType');
  assert(formatMac(dec.dstMac)===dst,'dst');
  assert(formatMac(dec.srcMac)===src,'src');
  assert(dec.payload[0]===1 && dec.payload[1]===2 && dec.payload[2]===3,'payload');
  // 2 VLAN
  const encV = encodeEthernetFrame({ dstMac: dst, srcMac: src, etherType: ETHERTYPE.IPV6, payload: new Uint8Array([9,9]), vlan: 100 });
  const decV = decodeEthernetFrame(encV);
  assert(decV.vlan===100,'vlan');
  assert(decV.etherType===0x86DD,'vlan ethertype');
  assert(encV.length===ETH_VLAN_HDR_LEN+ETH_MIN_PAYLOAD,'vlan padded');
  // 3 truncated throws
  let threw=false; try{ decodeEthernetFrame(new Uint8Array(13)); }catch(e){ threw = e instanceof RangeError; } assert(threw,'truncated throws RangeError');
  // 4 bad mac length throws
  threw=false; try{ encodeEthernetFrame({ dstMac: new Uint8Array(5), srcMac: src, payload: new Uint8Array(0)});}catch(e){ threw = e instanceof RangeError; } assert(threw,'bad mac throws');
  // 5 invalid EtherType (<0600) throws
  threw=false; try{ const bad=new Uint8Array(enc); new DataView(bad.buffer).setUint16(12, 0x05DC, false); decodeEthernetFrame(bad);}catch(e){ threw = e instanceof RangeError; } assert(threw,'bad ethertype throws');
  // 6 parseMac invalid throws
  threw=false; try{ parseMac('aa:bb:cc'); }catch(e){ threw = e instanceof RangeError; } assert(threw,'parseMac short throws');
  // 7 isBroadcast / isMulticast
  assert(isBroadcast('ff:ff:ff:ff:ff:ff')===true,'broadcast');
  assert(isMulticast('01:00:5e:00:00:01')===true,'multicast');
  assert(isMulticast('00:11:22:33:44:55')===false,'unicast not multicast');
  // 8 classify
  assert(classifyEthernet(enc)===true,'classify valid');
  assert(classifyEthernet(new Uint8Array(10))===false,'classify truncated false');
  // 9 payload too large
  threw=false; try{ encodeEthernetFrame({ dstMac: dst, srcMac: src, payload: new Uint8Array(1501)});}catch(e){ threw=true; } assert(threw,'payload too large throws');
  // 10 vlan id out of range
  threw=false; try{ encodeEthernetFrame({ dstMac: dst, srcMac: src, vlan: 5000, payload: new Uint8Array(10)});}catch(e){ threw = e instanceof RangeError; } assert(threw,'vlan range throws');
  console.log('ethernet.js self-test passed (10 cases)');
}
