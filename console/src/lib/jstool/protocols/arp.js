// arp.js — PURE JS ARP — RFC 826 — NO OS, NO node:*
// ARP over pure Ethernet frames / MemoryChannel. No ioctl, no netlink.

import { ETHERTYPE, parseMac, formatMac } from './ethernet.js';

export const ARP_OP = { REQUEST: 1, REPLY: 2, RARP_REQUEST: 3, RARP_REPLY: 4 };
export const ARP_HTYPE = { ETHERNET: 1 };
export const ARP_PTYPE = { IPV4: 0x0800 };

export function encodeArpPacket({ htype=ARP_HTYPE.ETHERNET, ptype=ARP_PTYPE.IPV4, hlen=6, plen=4, op=ARP_OP.REQUEST, senderMac, senderIp, targetMac, targetIp }) {
  const sm = toU8(senderMac); const tm = toU8(targetMac || new Uint8Array(6));
  const si = ipToBytes(senderIp); const ti = ipToBytes(targetIp);
  if (sm.length!==6||tm.length!==6) throw new Error('mac 6');
  if (si.length!==4||ti.length!==4) throw new Error('ipv4 4');
  const buf = new Uint8Array(28);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, htype, false);
  dv.setUint16(2, ptype, false);
  buf[4]=hlen; buf[5]=plen;
  dv.setUint16(6, op, false);
  buf.set(sm, 8); buf.set(si, 14); buf.set(tm, 18); buf.set(ti, 24);
  return buf;
}

export function decodeArpPacket(buf) {
  const u8 = toU8(buf);
  if (u8.length < 28) throw new Error('arp packet too short');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const htype = dv.getUint16(0,false);
  const ptype = dv.getUint16(2,false);
  const hlen = u8[4]; const plen = u8[5];
  const op = dv.getUint16(6,false);
  const senderMac = u8.slice(8,14);
  const senderIp = u8.slice(14,18);
  const targetMac = u8.slice(18,24);
  const targetIp = u8.slice(24,28);
  return {
    htype, ptype, hlen, plen, op,
    senderMac, targetMac, senderIp, targetIp,
    senderMacStr: formatMac(senderMac), targetMacStr: formatMac(targetMac),
    senderIpStr: bytesToIp(senderIp), targetIpStr: bytesToIp(targetIp),
  };
}

// Pure ARP table — heap map, no OS cache
export class ArpTable {
  constructor() { this.map = new Map(); /* ipStr -> { mac:Uint8Array, ttl, static } */ }
  set(ip, mac, opts={}) {
    const ipStr = typeof ip==='string'?ip:bytesToIp(ip);
    const m = typeof mac==='string'?parseMac(mac):toU8(mac);
    this.map.set(ipStr, { mac: new Uint8Array(m), ts: Date.now(), ttl: opts.ttl||300000, static: !!opts.static });
  }
  get(ip) {
    const ipStr = typeof ip==='string'?ip:bytesToIp(ip);
    const e = this.map.get(ipStr);
    if (!e) return null;
    if (!e.static && Date.now()-e.ts > e.ttl) { this.map.delete(ipStr); return null; }
    return new Uint8Array(e.mac);
  }
  getStr(ip) { const m=this.get(ip); return m?formatMac(m):null; }
  delete(ip) { this.map.delete(typeof ip==='string'?ip:bytesToIp(ip)); }
  entries() { return [...this.map.entries()].map(([ip,{mac}])=>[ip, formatMac(mac)]); }
}

// Full ARP endpoint — answers REQUESTs for its own IP over EthernetInterface
export class ArpStack {
  constructor({ ip, mac, eth }) {
    this.ip = ip; this.ipStr = typeof ip==='string'?ip:bytesToIp(ip);
    this.ipBytes = ipToBytes(this.ipStr);
    this.mac = typeof mac==='string'?parseMac(mac):toU8(mac);
    this.eth = eth || null;
    this.table = new ArpTable();
  }
  attach(eth) { this.eth = eth; }
  // handle raw ethernet payload that is ARP
  handleArpPayload(payload) {
    const pkt = decodeArpPacket(payload);
    // learn sender
    this.table.set(pkt.senderIpStr, pkt.senderMac);
    if (pkt.op === ARP_OP.REQUEST && pkt.targetIpStr === this.ipStr) {
      const reply = encodeArpPacket({
        op: ARP_OP.REPLY,
        senderMac: this.mac, senderIp: this.ipBytes,
        targetMac: pkt.senderMac, targetIp: pkt.senderIp,
      });
      if (this.eth) this.eth.send({ dstMac: pkt.senderMac, etherType: ETHERTYPE.ARP, payload: reply });
      return reply;
    }
    return null;
  }
  // build ARP request frame bytes (caller sends via eth)
  buildRequest(targetIp) {
    const tStr = typeof targetIp==='string'?targetIp:bytesToIp(targetIp);
    return encodeArpPacket({
      op: ARP_OP.REQUEST,
      senderMac: this.mac, senderIp: this.ipBytes,
      targetMac: new Uint8Array(6), targetIp: ipToBytes(tStr),
    });
  }
  handleEthernetFrame(frameBytes) {
    // frameBytes is full ethernet frame; decode if needed
    // if caller already stripped header, just use payload
    // try detect: if length 28 and not starting with mac, treat as payload
    if (frameBytes.length === 28) return this.handleArpPayload(frameBytes);
    // otherwise assume ethernet frame
    const u8 = toU8(frameBytes);
    if (u8.length >= 14) {
      const ethType = (u8[12]<<8)|u8[13];
      // vlan aware offset
      let off = 14; let type = ethType;
      if (ethType === ETHERTYPE.VLAN) { type = (u8[16]<<8)|u8[17]; off=18; }
      if (type === ETHERTYPE.ARP) return this.handleArpPayload(u8.slice(off));
    }
    return null;
  }
}

export function classifyArp(buf){ try{ const u8=toU8(buf); if(u8.length<28) return false; const dv=new DataView(u8.buffer,u8.byteOffset,u8.byteLength); const htype=dv.getUint16(0,false), ptype=dv.getUint16(2,false), hlen=u8[4], plen=u8[5], op=dv.getUint16(6,false); return htype===ARP_HTYPE.ETHERNET && ptype===ARP_PTYPE.IPV4 && hlen===6 && plen===4 && op>=1 && op<=4; }catch{ return false; } }
export const classify=classifyArp;
// Deterministic Server/Client — pointer is already at EtherType 0x0806
export class ArpServer extends ArpStack{}
export class ArpClient extends ArpStack{}

function ipToBytes(ip) {
  if (ip instanceof Uint8Array && ip.length===4) return ip;
  if (typeof ip==='string') {
    const p = ip.split('.').map(Number);
    if (p.length!==4) throw new Error('ipv4 string');
    return Uint8Array.from(p);
  }
  throw new Error('ip bytes');
}
function bytesToIp(b){ const u=toU8(b); return `${u[0]}.${u[1]}.${u[2]}.${u[3]}`; }
function toU8(d){ if(d instanceof Uint8Array) return d; if(d instanceof ArrayBuffer) return new Uint8Array(d); if(typeof d==='string') return new TextEncoder().encode(d); if(Array.isArray(d)) return Uint8Array.from(d); return new TextEncoder().encode(String(d)); }

export default { ARP_OP, encodeArpPacket, decodeArpPacket, ArpTable, ArpStack, ArpServer, ArpClient, classify: classifyArp, classifyArp };
