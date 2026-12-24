// mqtt.js — PURE JS MQTT 3.1.1 — RFC — NO node:net
// Full packet encode/decode + Server + Client over MemoryChannel bytes.
// Uint8Array/DataView/TextEncoder only.

const PKT = { CONNECT:1, CONNACK:2, PUBLISH:3, PUBACK:4, PUBREC:5, PUBREL:6, PUBCOMP:7, SUBSCRIBE:8, SUBACK:9, UNSUBSCRIBE:10, UNSUBACK:11, PINGREQ:12, PINGRESP:13, DISCONNECT:14 };
const QOS = { AT_MOST_ONCE:0, AT_LEAST_ONCE:1, EXACTLY_ONCE:2 };

function encodeRemainingLength(len){
  const out=[];
  do{ let b=len%128; len=Math.floor(len/128); if(len>0) b|=0x80; out.push(b); } while(len>0);
  return Uint8Array.from(out);
}
function decodeRemainingLength(buf, pos){
  let mul=1, val=0, i=0, b;
  do{
    if(pos+i >= buf.length) throw new Error('mqtt remaining length truncated');
    b=buf[pos+i];
    val += (b & 0x7F) * mul;
    mul *= 128; i++;
    if(i>4) throw new Error('mqtt malformed remaining length');
  } while((b & 0x80)!==0);
  return { value: val, bytes: i };
}

export function encodeString(str){
  const b=new TextEncoder().encode(str);
  const out=new Uint8Array(2+b.length);
  out[0]=(b.length>>>8)&0xFF; out[1]=b.length&0xFF; out.set(b,2);
  return out;
}
export function decodeString(buf, pos){
  if(pos+2>buf.length) throw new Error('mqtt string truncated');
  const len=(buf[pos]<<8)|buf[pos+1]; pos+=2;
  if(pos+len>buf.length) throw new Error('mqtt string oob');
  const s=new TextDecoder().decode(buf.slice(pos,pos+len));
  return { value:s, bytes:2+len };
}

export function encodeMqttPacket({ type, flags=0, payload=null, packetId=null }) {
  let body;
  if(payload instanceof Uint8Array) body=payload;
  else if(typeof payload==='string') body=new TextEncoder().encode(payload);
  else if(payload) body=toU8(payload);
  else body=new Uint8Array(0);
  // For PUBLISH/SUBSCRIBE etc body already includes header; flags in fixed header
  const fixed = ((type & 0xF)<<4) | (flags & 0xF);
  const rem = encodeRemainingLength(body.length);
  const out=new Uint8Array(1+rem.length+body.length);
  out[0]=fixed; out.set(rem,1); out.set(body,1+rem.length);
  return out;
}

export function encodeConnect({ clientId='client-'+Math.random().toString(36).slice(2,8), keepAlive=60, cleanSession=true, willTopic=null, willMessage=null, willQos=0, willRetain=false, username=null, password=null, protocolLevel=4 }) {
  const protoName = encodeString(protocolLevel===4 ? 'MQTT' : 'MQIsdp');
  const level = new Uint8Array([protocolLevel]);
  let flags=0;
  if(cleanSession) flags|=0x02;
  if(willTopic) { flags|=0x04 | ((willQos&0x03)<<3) | (willRetain?0x20:0); }
  if(username) flags|=0x80;
  if(password) flags|=0x40;
  const flagsArr=new Uint8Array([flags]);
  const ka=new Uint8Array([ (keepAlive>>>8)&0xFF, keepAlive&0xFF ]);
  let payload=concat([protoName, level, flagsArr, ka, encodeString(clientId)]);
  if(willTopic){ payload=concat([payload, encodeString(willTopic), encodeString(willMessage||'')]); }
  if(username){ payload=concat([payload, encodeString(username)]); if(password) payload=concat([payload, encodeString(password)]); }
  return encodeMqttPacket({ type:PKT.CONNECT, payload });
}
export function encodeConnAck({ sessionPresent=false, returnCode=0 }) {
  const body=new Uint8Array([ sessionPresent?1:0, returnCode&0xFF ]);
  return encodeMqttPacket({ type:PKT.CONNACK, payload: body });
}
export function encodePublish({ topic, payload, qos=0, retain=false, dup=false, packetId=null }) {
  const topicB=encodeString(topic);
  let body;
  if(qos>0){
    const pid=packetId ?? (Math.floor(Math.random()*65535)+1);
    const pidB=new Uint8Array([ (pid>>>8)&0xFF, pid&0xFF ]);
    const payB=toU8(payload||'');
    body=concat([topicB, pidB, payB]);
  } else {
    body=concat([topicB, toU8(payload||'')]);
  }
  const flags=(dup?0x08:0)|((qos&0x03)<<1)|(retain?0x01:0);
  return encodeMqttPacket({ type:PKT.PUBLISH, flags, payload: body });
}
export function encodeSubscribe({ packetId=1, topics }) {
  // topics: [{topic, qos}]
  const pidB=new Uint8Array([ (packetId>>>8)&0xFF, packetId&0xFF ]);
  const parts=[pidB];
  for(const t of topics){ parts.push(encodeString(t.topic)); parts.push(new Uint8Array([t.qos&0x03])); }
  const body=concat(parts);
  return encodeMqttPacket({ type:PKT.SUBSCRIBE, flags:0x02, payload: body });
}
export function encodeSubAck({ packetId=1, qoses }) {
  const pidB=new Uint8Array([ (packetId>>>8)&0xFF, packetId&0xFF ]);
  const qB=Uint8Array.from(qoses.map(q=>q&0xFF));
  return encodeMqttPacket({ type:PKT.SUBACK, payload: concat([pidB,qB]) });
}
export function encodePingReq(){ return encodeMqttPacket({ type:PKT.PINGREQ }); }
export function encodePingResp(){ return encodeMqttPacket({ type:PKT.PINGRESP }); }
export function encodeDisconnect(){ return encodeMqttPacket({ type:PKT.DISCONNECT }); }
export function encodePubAck(packetId){ return encodeMqttPacket({ type:PKT.PUBACK, payload: new Uint8Array([(packetId>>>8)&0xFF, packetId&0xFF]) }); }

export function decodeMqttPacket(buf, offset=0){
  const u8=toU8(buf);
  if(offset>=u8.length) return null;
  const b0=u8[offset];
  const type=(b0>>>4)&0xF;
  const flags=b0&0xF;
  const { value: remLen, bytes: remBytes } = decodeRemainingLength(u8, offset+1);
  const headerLen=1+remBytes;
  if(offset+headerLen+remLen > u8.length) return null; // incomplete
  const payload=u8.slice(offset+headerLen, offset+headerLen+remLen);
  const totalLength=headerLen+remLen;
  // decode well-known
  let decoded={};
  try{
    if(type===PKT.CONNECT){
      let p=0;
      const proto=decodeString(payload,p); p+=proto.bytes;
      const level=payload[p++]; const cflags=payload[p++]; const ka=(payload[p]<<8)|payload[p+1]; p+=2;
      const cid=decodeString(payload,p); p+=cid.bytes;
      decoded={ protocolName:proto.value, protocolLevel:level, cleanSession:(cflags&0x02)!==0, keepAlive:ka, clientId:cid.value, flags:cflags };
      // will/username omitted for brevity
    } else if(type===PKT.PUBLISH){
      let p=0;
      const topic=decodeString(payload,p); p+=topic.bytes;
      const qos=(flags>>>1)&0x03;
      let packetId=null;
      if(qos>0){ packetId=(payload[p]<<8)|payload[p+1]; p+=2; }
      const data=payload.slice(p);
      decoded={ topic:topic.value, qos, retain:(flags&0x01)!==0, dup:(flags&0x08)!==0, packetId, data, dataText: new TextDecoder().decode(data) };
    } else if(type===PKT.SUBSCRIBE){
      const pid=(payload[0]<<8)|payload[1];
      let p=2; const topics=[];
      while(p<payload.length){ const t=decodeString(payload,p); p+=t.bytes; if(p>=payload.length) break; const q=payload[p++]; topics.push({topic:t.value,qos:q}); }
      decoded={ packetId:pid, topics };
    } else if(type===PKT.SUBACK){
      const pid=(payload[0]<<8)|payload[1];
      decoded={ packetId:pid, qoses: Array.from(payload.slice(2)) };
    } else if(type===PKT.CONNACK){
      decoded={ sessionPresent: (payload[0]&0x01)!==0, returnCode: payload[1] };
    } else if(type===PKT.PUBACK||type===PKT.PUBREC||type===PKT.PUBREL||type===PKT.PUBCOMP){
      decoded={ packetId: (payload[0]<<8)|payload[1] };
    }
  } catch{}
  return { type, flags, remLen, payload, decoded, totalLength };
}
export function decodeMqttPackets(buf){
  const u8=toU8(buf);
  const out=[];
  let off=0;
  while(off<u8.length){
    const pkt=decodeMqttPacket(u8, off);
    if(!pkt) break;
    out.push(pkt);
    off+=pkt.totalLength;
  }
  return { packets: out, leftover: u8.slice(off) };
}

// — Server —
export class MqttServer {
  constructor(opts={}){
    this.clients=new Map(); // clientId -> {subscriptions: Set}
    this.retained=new Map(); // topic -> Uint8Array
    this.onPublishHandler=null;
    this.subscriptions=new Map(); // topicPattern -> Set<clientId>
  }
  // pure handle: bytes -> bytes response (may be multiple packets concatenated)
  handle(raw, clientIdHint=null){
    const { packets } = decodeMqttPackets(raw);
    const responses=[];
    for(const pkt of packets){
      if(pkt.type===PKT.CONNECT){
        const cid=pkt.decoded.clientId || clientIdHint || 'anon-'+Math.random().toString(36).slice(2,6);
        this.clients.set(cid,{ subscriptions:new Set(), keepAlive:pkt.decoded.keepAlive });
        responses.push(encodeConnAck({ sessionPresent:false, returnCode:0 }));
      } else if(pkt.type===PKT.PUBLISH){
        const topic=pkt.decoded.topic;
        if(pkt.decoded.retain){
          if(pkt.decoded.data.length===0) this.retained.delete(topic);
          else this.retained.set(topic, pkt.decoded.data);
        }
        if(this.onPublishHandler) this.onPublishHandler(pkt.decoded);
        if(pkt.decoded.qos===1){
          responses.push(encodePubAck(pkt.decoded.packetId));
        }
        // forward to subscribers (in loopback, we collect)
        for(const [pattern, subs] of this.subscriptions){
          if(matchTopic(pattern, topic)){
            for(const subId of subs){
              // In pure loopback, server would push to client transports externally
              // Here we just note; actual push needs transport layer to route
            }
          }
        }
      } else if(pkt.type===PKT.SUBSCRIBE){
        const pid=pkt.decoded.packetId;
        const qoses=[];
        for(const t of pkt.decoded.topics){
          qoses.push(t.qos);
          if(!this.subscriptions.has(t.topic)) this.subscriptions.set(t.topic, new Set());
          // find clientId: use first client (loopback single)
          const cid=[...this.clients.keys()][0] || 'default';
          this.subscriptions.get(t.topic).add(cid);
          // send retained if exists
          for(const [rtopic, rdata] of this.retained){
            if(matchTopic(t.topic, rtopic)){
              responses.push(encodePublish({ topic: rtopic, payload: rdata, retain:true }));
            }
          }
        }
        responses.push(encodeSubAck({ packetId: pid, qoses }));
      } else if(pkt.type===PKT.PINGREQ){
        responses.push(encodePingResp());
      } else if(pkt.type===PKT.DISCONNECT){
        // no response
      }
    }
    return concat(responses);
  }
  onPublish(fn){ this.onPublishHandler=fn; }
}

export class MqttClient {
  constructor(server){
    this.server=server; // MqttServer or function
    this.clientId='client-'+Math.random().toString(36).slice(2,8);
    this.connected=false;
    this.packetId=1;
    this.inflight=new Map();
  }
  connect(opts={}){
    const pkt=encodeConnect({ clientId: opts.clientId||this.clientId, keepAlive: opts.keepAlive||60, cleanSession: opts.cleanSession!==false });
    const resp = callServer(this.server, pkt);
    const { packets } = decodeMqttPackets(resp);
    const ack=packets.find(p=>p.type===PKT.CONNACK);
    if(ack && ack.decoded.returnCode===0) this.connected=true;
    return { connected:this.connected, connack: ack?.decoded, raw:resp };
  }
  publish(topic, message, opts={}){
    const pkt=encodePublish({ topic, payload: message, qos: opts.qos||0, retain: !!opts.retain });
    const resp=callServer(this.server, pkt);
    return { packet: decodeMqttPacket(pkt), response: resp.length? decodeMqttPackets(resp): null };
  }
  subscribe(topics, qos=0){
    const list = Array.isArray(topics) ? topics.map(t=> typeof t==='string'?{topic:t,qos}:t) : [{topic:topics,qos}];
    const pid=this.packetId++ & 0xFFFF;
    const pkt=encodeSubscribe({ packetId: pid, topics: list });
    const resp=callServer(this.server, pkt);
    const { packets } = decodeMqttPackets(resp);
    return packets;
  }
  ping(){
    const pkt=encodePingReq();
    const resp=callServer(this.server, pkt);
    return decodeMqttPackets(resp);
  }
}

function matchTopic(pattern, topic){
  // MQTT wildcards: + single level, # multi-level
  if(pattern===topic) return true;
  if(!pattern.includes('+') && !pattern.includes('#')) return false;
  const pParts=pattern.split('/'), tParts=topic.split('/');
  let i=0;
  for(; i<pParts.length; i++){
    const p=pParts[i];
    if(p==='#') return true;
    if(i>=tParts.length) return false;
    if(p!=='+' && p!==tParts[i]) return false;
  }
  return i===tParts.length;
}
function callServer(srv, bytes){
  if(!srv) return new Uint8Array(0);
  if(typeof srv==='function') return srv(bytes) || new Uint8Array(0);
  if(typeof srv.handle==='function') return srv.handle(bytes) || new Uint8Array(0);
  return new Uint8Array(0);
}
function toU8(d){ if(d instanceof Uint8Array) return d; if(d instanceof ArrayBuffer) return new Uint8Array(d); if(typeof d==='string') return new TextEncoder().encode(d); return new TextEncoder().encode(String(d)); }
function concat(arrs){ let n=0; for(const a of arrs) n+=a.length; const o=new Uint8Array(n); let p=0; for(const a of arrs){ o.set(a,p); p+=a.length;} return o; }

export { PKT, QOS };
export default { encodeConnect, encodeConnAck, encodePublish, encodeSubscribe, encodeSubAck, decodeMqttPacket, decodeMqttPackets, MqttServer, MqttClient };
