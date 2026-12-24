// dhcp.js — PURE JS DHCP — RFC 2131 — NO node:dgram, NO OS
// Full DHCP packet encode/decode + Server + Client over pure UDP (67/68).
// All Uint8Array / DataView / Math — zero deps.

const DHCP_PORT_SERVER = 67;
const DHCP_PORT_CLIENT = 68;
const DHCP_MAGIC = Uint8Array.from([0x63,0x82,0x53,0x63]);
const MSG_TYPE = { DISCOVER:1, OFFER:2, REQUEST:3, DECLINE:4, ACK:5, NAK:6, RELEASE:7, INFORM:8 };
const OPT = { SUBNET:1, ROUTER:3, DNS:6, HOSTNAME:12, REQUESTED_IP:50, LEASE_TIME:51, MSG_TYPE:53, SERVER_ID:54, PARAM_LIST:55, RENEWAL:58, REBIND:59, CLIENT_ID:61, END:255 };

export function decodeDhcpPacket(buf) {
  const u8 = toU8(buf);
  if (u8.length < 240) throw new Error('dhcp too short');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const op = u8[0];
  const htype = u8[1];
  const hlen = u8[2];
  const hops = u8[3];
  const xid = dv.getUint32(4,false);
  const secs = dv.getUint16(8,false);
  const flags = dv.getUint16(10,false);
  const ciaddr = ipFromBytes(u8.slice(12,16));
  const yiaddr = ipFromBytes(u8.slice(16,20));
  const siaddr = ipFromBytes(u8.slice(20,24));
  const giaddr = ipFromBytes(u8.slice(24,28));
  const chaddr = Array.from(u8.slice(28,34)).map(b=>b.toString(16).padStart(2,'0')).join(':');
  const sname = new TextDecoder().decode(u8.slice(44,108)).replace(/\0.*$/,'');
  const file = new TextDecoder().decode(u8.slice(108,236)).replace(/\0.*$/,'');
  // magic
  const magic = u8.slice(236,240);
  const isDhcp = magic[0]===0x63 && magic[1]===0x82 && magic[2]===0x53 && magic[3]===0x63;
  const options = {};
  let optMsgType = 0;
  let pos = 240;
  while (pos < u8.length) {
    const code = u8[pos++];
    if (code === 255) break;
    if (code === 0) continue; // pad
    if (pos >= u8.length) break;
    const len = u8[pos++];
    if (pos+len > u8.length) break;
    const val = u8.slice(pos, pos+len);
    pos += len;
    options[code] = val;
    if (code === OPT.MSG_TYPE && len>=1) optMsgType = val[0];
  }
  return { op, htype, hlen, hops, xid, secs, flags, ciaddr, yiaddr, siaddr, giaddr, chaddr, sname, file, isDhcp, msgType:optMsgType, options, raw:u8 };
}

export function encodeDhcpPacket({ op=1, htype=1, hlen=6, hops=0, xid=0x12345678, secs=0, flags=0x8000, ciaddr='0.0.0.0', yiaddr='0.0.0.0', siaddr='0.0.0.0', giaddr='0.0.0.0', chaddr='00:00:00:00:00:00', sname='', file='', msgType=MSG_TYPE.DISCOVER, options={} }) {
  const buf = new Uint8Array(300);
  const dv = new DataView(buf.buffer);
  buf[0]=op; buf[1]=htype; buf[2]=hlen; buf[3]=hops;
  dv.setUint32(4, xid>>>0, false);
  dv.setUint16(8, secs, false);
  dv.setUint16(10, flags, false);
  buf.set(ipToBytes(ciaddr),12);
  buf.set(ipToBytes(yiaddr),16);
  buf.set(ipToBytes(siaddr),20);
  buf.set(ipToBytes(giaddr),24);
  const mac = chaddr.split(':').map(h=>parseInt(h,16)&0xFF);
  for(let i=0;i<6;i++) buf[28+i]=(mac[i]||0);
  // sname 64, file 128 already zero
  if(sname) buf.set(new TextEncoder().encode(sname).slice(0,64),44);
  if(file) buf.set(new TextEncoder().encode(file).slice(0,128),108);
  buf.set(DHCP_MAGIC,236);
  let pos=240;
  // message type first
  buf[pos++]=OPT.MSG_TYPE; buf[pos++]=1; buf[pos++]=msgType & 0xFF;
  for(const [k,v] of Object.entries(options)){
    const code=parseInt(k,10); if(code===OPT.MSG_TYPE) continue;
    const val = v instanceof Uint8Array ? v : toU8(String(v));
    buf[pos++]=code & 0xFF; buf[pos++]=val.length & 0xFF;
    buf.set(val,pos); pos+=val.length;
  }
  // auto add server id / lease etc if provided as strings?
  buf[pos++]=OPT.END;
  return buf.slice(0,pos);
}

// Specifically offer/ack helpers
export function encodeDhcpOffer({ xid, chaddr, yiaddr, serverIp='10.0.0.1', leaseTime=86400, subnet='255.255.255.0', router='10.0.0.1', dns='8.8.8.8' }) {
  return encodeDhcpPacket({
    op:2, xid, chaddr, yiaddr, siaddr: serverIp,
    msgType: MSG_TYPE.OFFER,
    options: {
      [OPT.SERVER_ID]: ipToBytes(serverIp),
      [OPT.LEASE_TIME]: u32Bytes(leaseTime),
      [OPT.SUBNET]: ipToBytes(subnet),
      [OPT.ROUTER]: ipToBytes(router),
      [OPT.DNS]: ipToBytes(dns),
    }
  });
}
export function encodeDhcpAck(opts){ return encodeDhcpPacket({ op:2, msgType:MSG_TYPE.ACK, ...opts, options:{ [OPT.SERVER_ID]: ipToBytes(opts.serverIp||'10.0.0.1'), [OPT.LEASE_TIME]: u32Bytes(opts.leaseTime||86400), [OPT.SUBNET]: ipToBytes(opts.subnet||'255.255.255.0'), [OPT.ROUTER]: ipToBytes(opts.router||'10.0.0.1'), ...(opts.options||{}) } }); }

export class DhcpServer {
  constructor(opts={}) {
    this.serverIp = opts.serverIp || '10.0.0.1';
    this.subnet = opts.subnet || '255.255.255.0';
    this.router = opts.router || '10.0.0.1';
    this.dns = opts.dns || '8.8.8.8';
    this.poolStart = ipToInt(opts.poolStart || '10.0.0.100');
    this.poolEnd = ipToInt(opts.poolEnd || '10.0.0.200');
    this.leaseTime = opts.leaseTime || 86400;
    this.leases = new Map(); // chaddr -> { ip, expires }
    this.nextIp = this.poolStart;
    this.offers = new Map();
  }
  allocIp(chaddr) {
    const existing = this.leases.get(chaddr);
    if (existing && existing.expires > Date.now()) return existing.ip;
    // find next free
    for(let tries=0; tries< (this.poolEnd - this.poolStart +1); tries++){
      const ip = intToIp(this.nextIp);
      this.nextIp++; if(this.nextIp > this.poolEnd) this.nextIp = this.poolStart;
      let used=false;
      for(const v of this.leases.values()) if(v.ip===ip && v.expires>Date.now()) { used=true; break; }
      if(!used) return ip;
    }
    return intToIp(this.poolStart);
  }
  // pure handle: Uint8Array dhcp packet -> Uint8Array response or null
  handle(buf) {
    let msg;
    try{ msg = decodeDhcpPacket(buf); } catch{ return null; }
    if (msg.msgType === MSG_TYPE.DISCOVER) {
      const yiaddr = this.allocIp(msg.chaddr);
      this.offers.set(msg.xid, { chaddr:msg.chaddr, yiaddr });
      return encodeDhcpOffer({ xid:msg.xid, chaddr:msg.chaddr, yiaddr, serverIp:this.serverIp, leaseTime:this.leaseTime, subnet:this.subnet, router:this.router, dns:this.dns });
    } else if (msg.msgType === MSG_TYPE.REQUEST) {
      const yiaddr = this.offers.get(msg.xid)?.yiaddr || this.allocIp(msg.chaddr);
      // respect requested IP if present
      const reqIpOpt = msg.options[OPT.REQUESTED_IP];
      const reqIp = reqIpOpt ? ipFromBytes(reqIpOpt) : yiaddr;
      this.leases.set(msg.chaddr, { ip: reqIp, expires: Date.now() + this.leaseTime*1000 });
      this.offers.delete(msg.xid);
      return encodeDhcpAck({ xid:msg.xid, chaddr:msg.chaddr, yiaddr:reqIp, siaddr:this.serverIp, serverIp:this.serverIp, leaseTime:this.leaseTime, subnet:this.subnet, router:this.router, dns:this.dns });
    } else if (msg.msgType === MSG_TYPE.RELEASE) {
      this.leases.delete(msg.chaddr);
      return null;
    }
    return null;
  }
}

export class DhcpClient {
  constructor(opts={}) {
    this.chaddr = opts.chaddr || randomMac();
    this.xid = (opts.xid ?? (Math.random()*0xFFFFFFFF>>>0));
    this.state = 'INIT';
    this.lease = null;
  }
  discover() {
    this.state = 'SELECTING';
    return encodeDhcpPacket({ op:1, xid:this.xid, chaddr:this.chaddr, flags:0x8000, msgType:MSG_TYPE.DISCOVER, options:{ [OPT.PARAM_LIST]: Uint8Array.from([1,3,6,51,54]) } });
  }
  request(offerBuf) {
    const offer = decodeDhcpPacket(offerBuf);
    const yiaddr = offer.yiaddr;
    const serverId = offer.options[OPT.SERVER_ID] ? ipFromBytes(offer.options[OPT.SERVER_ID]) : '10.0.0.1';
    this.state = 'REQUESTING';
    return encodeDhcpPacket({
      op:1, xid:this.xid, chaddr:this.chaddr, flags:0x8000,
      msgType: MSG_TYPE.REQUEST,
      options:{
        [OPT.REQUESTED_IP]: ipToBytes(yiaddr),
        [OPT.SERVER_ID]: ipToBytes(serverId),
        [OPT.PARAM_LIST]: Uint8Array.from([1,3,6,51,54])
      }
    });
  }
  handleAck(buf){
    const msg = decodeDhcpPacket(buf);
    if(msg.msgType===MSG_TYPE.ACK){
      this.state='BOUND';
      this.lease={ ip:msg.yiaddr, serverIp:msg.siaddr, subnet: msg.options[OPT.SUBNET]?ipFromBytes(msg.options[OPT.SUBNET]):'255.255.255.0', router: msg.options[OPT.ROUTER]?ipFromBytes(msg.options[OPT.ROUTER]):'', dns: msg.options[OPT.DNS]?ipFromBytes(msg.options[OPT.DNS]):'', leaseTime: msg.options[OPT.LEASE_TIME]? new DataView(msg.options[OPT.LEASE_TIME].buffer, msg.options[OPT.LEASE_TIME].byteOffset).getUint32(0,false):86400 };
      return this.lease;
    }
    return null;
  }
  release(){
    if(!this.lease) return null;
    this.state='INIT';
    return encodeDhcpPacket({ op:1, xid:this.xid, chaddr:this.chaddr, ciaddr:this.lease.ip, msgType:MSG_TYPE.RELEASE, options:{ [OPT.SERVER_ID]: ipToBytes(this.lease.serverIp) } });
  }
}

export function classifyDhcp(buf){ try{ const u8=toU8(buf); if(u8.length<240) return false; const op=u8[0], htype=u8[1], hlen=u8[2]; if(op!==1&&op!==2) return false; if(htype!==1) return false; if(hlen!==6) return false; if(u8[236]!==0x63||u8[237]!==0x82||u8[238]!==0x53||u8[239]!==0x63) return false; let hasMsgType=false; let pos=240; while(pos<u8.length){ const c=u8[pos++]; if(c===255) break; if(c===0) continue; if(pos>=u8.length) break; const l=u8[pos++]; if(pos+l>u8.length) return false; if(c===OPT.MSG_TYPE) hasMsgType=true; pos+=l; } return hasMsgType; }catch{ return false; } }
export const classify=classifyDhcp;

function ipToBytes(ip){ const p=String(ip).split('.').map(x=>parseInt(x,10)&0xFF); const b=new Uint8Array(4); for(let i=0;i<4;i++) b[i]=p[i]||0; return b; }
function ipFromBytes(b){ return `${b[0]}.${b[1]}.${b[2]}.${b[3]}`; }
function ipToInt(ip){ const b=ipToBytes(ip); return ((b[0]<<24)>>>0)+(b[1]<<16)+(b[2]<<8)+b[3]; }
function intToIp(n){ return `${(n>>>24)&0xFF}.${(n>>>16)&0xFF}.${(n>>>8)&0xFF}.${n&0xFF}`; }
function u32Bytes(n){ const b=new Uint8Array(4); new DataView(b.buffer).setUint32(0,n>>>0,false); return b; }
function randomMac(){ const b=new Uint8Array(6); for(let i=0;i<6;i++) b[i]=(Math.random()*256)|0; b[0]=(b[0]&0xFE)|0x02; return Array.from(b).map(x=>x.toString(16).padStart(2,'0')).join(':'); }
function toU8(d){ if(d instanceof Uint8Array) return d; if(d instanceof ArrayBuffer) return new Uint8Array(d); if(typeof d==='string') return new TextEncoder().encode(d); return new TextEncoder().encode(String(d)); }

export { DHCP_PORT_SERVER, DHCP_PORT_CLIENT, MSG_TYPE, OPT };
export default { decodeDhcpPacket, encodeDhcpPacket, DhcpServer, DhcpClient, classify: classifyDhcp, classifyDhcp };
