// ipv6.js — PURE JS IPv6 — RFC 8200 — NO OS, NO node:*
// Fixed 40-byte header + extension header parsing, pure DataView.

export const IPV6_PROTO = { TCP:6, UDP:17, ICMPV6:58, NO_NEXT:59 };
export const IPV6_EXT = { HOP_BY_HOP:0, ROUTING:43, FRAGMENT:44, ESP:50, AH:51, DEST_OPTS:60 };

export function parseIpv6(str) {
  // expand :: — pure JS, no OS
  if (typeof str !== 'string') throw new Error('ipv6 str');
  // handle :: once
  const halves = str.split('::');
  let groups=[];
  if (halves.length===1) {
    groups = halves[0].split(':');
  } else if (halves.length===2) {
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - left.length - right.length;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else throw new Error('ipv6 ::');
  if (groups.length!==8) throw new Error('ipv6 8 groups');
  const out=new Uint8Array(16);
  const dv=new DataView(out.buffer);
  for(let i=0;i<8;i++) dv.setUint16(i*2, parseInt(groups[i]||'0',16)&0xFFFF, false);
  return out;
}
export function formatIpv6(u8) {
  const b=toU8(u8); if(b.length!==16) throw new Error('ipv6 16');
  const dv=new DataView(b.buffer,b.byteOffset,b.byteLength);
  const groups=[]; for(let i=0;i<8;i++) groups.push(dv.getUint16(i*2,false).toString(16));
  // compress longest zero run
  let bestStart=-1,bestLen=0,curStart=-1,curLen=0;
  for(let i=0;i<8;i++){ if(groups[i]==='0'){ if(curStart===-1){curStart=i;curLen=1;} else curLen++; } else { if(curLen>bestLen){bestStart=curStart;bestLen=curLen;} curStart=-1;curLen=0; } }
  if(curLen>bestLen){bestStart=curStart;bestLen=curLen;}
  if(bestLen>=2){
    const left=groups.slice(0,bestStart).join(':');
    const right=groups.slice(bestStart+bestLen).join(':');
    if(left&&right) return left+'::'+right;
    if(left) return left+'::';
    if(right) return '::'+right;
    return '::';
  }
  return groups.join(':');
}

export function encodeIpv6Packet({ src, dst, nextHeader=IPV6_PROTO.UDP, hopLimit=64, payload, trafficClass=0, flowLabel=0, extHeaders=null }) {
  const srcB = typeof src==='string'?parseIpv6(src):toU8(src);
  const dstB = typeof dst==='string'?parseIpv6(dst):toU8(dst);
  if(srcB.length!==16||dstB.length!==16) throw new Error('ipv6 16');
  const pay = payload?toU8(payload):new Uint8Array(0);
  const ext = extHeaders?toU8(extHeaders):new Uint8Array(0);
  const totalPayloadLen = ext.length + pay.length;
  const buf=new Uint8Array(40 + totalPayloadLen);
  const dv=new DataView(buf.buffer);
  const firstWord = ((6<<28) | ((trafficClass & 0xFF)<<20) | (flowLabel & 0xFFFFF))>>>0;
  dv.setUint32(0, firstWord, false);
  dv.setUint16(4, totalPayloadLen & 0xFFFF, false);
  buf[6]=nextHeader & 0xFF;
  // if ext present, nextHeader points to first ext type; actual last ext's next points to original nextHeader
  // caller must set ext correctly — we keep simple: if ext given, first byte of ext is ignored, use chain
  buf[7]=hopLimit & 0xFF;
  buf.set(srcB, 8); buf.set(dstB, 24);
  if (ext.length) buf.set(ext, 40);
  if (pay.length) buf.set(pay, 40+ext.length);
  return buf;
}

export function decodeIpv6Packet(buf) {
  const u8=toU8(buf);
  if(u8.length<40) throw new Error('ipv6 too short');
  const dv=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);
  const firstWord=dv.getUint32(0,false);
  const version=(firstWord>>>28)&0xF;
  if(version!==6) throw new Error('not ipv6');
  const trafficClass=(firstWord>>>20)&0xFF;
  const flowLabel=firstWord & 0xFFFFF;
  const payloadLength=dv.getUint16(4,false);
  const nextHeader=u8[6];
  const hopLimit=u8[7];
  const src=u8.slice(8,24); const dst=u8.slice(24,40);
  let offset=40;
  let nh=nextHeader;
  const extHeaders=[];
  // parse chain until known upper-layer or NO_NEXT
  while (true) {
    if (nh===IPV6_EXT.HOP_BY_HOP || nh===IPV6_EXT.DEST_OPTS || nh===IPV6_EXT.ROUTING) {
      if(offset+2>u8.length) break;
      const next= u8[offset];
      const len = u8[offset+1]; // in 8-octet units not incl first 8
      const extLen = (len+1)*8;
      extHeaders.push({ type:nh, next, len:extLen, data:u8.slice(offset, offset+extLen) });
      nh=next; offset+=extLen;
    } else if (nh===IPV6_EXT.FRAGMENT) {
      if(offset+8>u8.length) break;
      const next=u8[offset]; const fragOff = ((u8[offset+2]<<8)|u8[offset+3]) & 0xFFF8; const m= (u8[offset+3]&0x01);
      extHeaders.push({ type:nh, next, fragOff, m, data:u8.slice(offset, offset+8) });
      nh=next; offset+=8;
    } else break;
  }
  const payload=u8.slice(offset, 40+payloadLength);
  return { version, trafficClass, flowLabel, payloadLength, nextHeader:nh, hopLimit, src, dst, srcStr:formatIpv6(src), dstStr:formatIpv6(dst), extHeaders, payload, headerLen: offset };
}

export class Ipv6Stack {
  constructor({ ip, gateway=null }) {
    this.ip = typeof ip==='string'?ip:parseIpv6(ip);
    this.ipStr = formatIpv6(this.ip);
    this.gateway=gateway;
    this.handlers=new Map();
  }
  on(nextHeader, fn){ this.handlers.set(nextHeader, fn); }
  handle(raw){
    const pkt=decodeIpv6Packet(raw);
    const h=this.handlers.get(pkt.nextHeader);
    if(h) return h(pkt.payload, pkt);
    return pkt;
  }
  send({ dst, nextHeader, payload, hopLimit }) {
    return encodeIpv6Packet({ src:this.ip, dst, nextHeader, payload, hopLimit });
  }
}

export function classifyIpv6(buf){ try{ const u8=toU8(buf); if(u8.length<40) return false; const v=(u8[0]>>4)&0x0F; if(v!==6) return false; const payloadLength=(u8[4]<<8)|u8[5]; if(40+payloadLength>u8.length) return false; return true; }catch{ return false; } }
export const classify=classifyIpv6;
// Deterministic — loop already at EtherType 0x86DD / IP proto, not sniffing
export const Ipv6Server=Ipv6Stack;
export const Ipv6Client=Ipv6Stack;

function toU8(d){ if(d instanceof Uint8Array) return d; if(d instanceof ArrayBuffer) return new Uint8Array(d); if(typeof d==='string') return new TextEncoder().encode(d); if(Array.isArray(d)) return Uint8Array.from(d); return new TextEncoder().encode(String(d)); }

export default { parseIpv6, formatIpv6, encodeIpv6Packet, decodeIpv6Packet, Ipv6Stack, Ipv6Server, Ipv6Client, IPV6_PROTO, classify: classifyIpv6, classifyIpv6 };
