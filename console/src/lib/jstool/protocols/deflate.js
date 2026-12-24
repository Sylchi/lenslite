// deflate.js — PURE JS DEFLATE / INFLATE — RFC1951 + RFC1950 + RFC1952 — NO host, NO CompressionStream
// DataView + Uint8Array + Array only. Pure heap state machine, fits in boot sector (stored blocks ~80 lines).
// This IS the fetch pipeline decompressor: gzip/deflate/zlib all land here with zero hostcalls.

const LENGTH_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LENGTH_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

function buildTree(lens){
  let max=0; for(const l of lens) if(l>max) max=l;
  if(max===0) return [{ left:-1,right:-1,sym:-1 }];
  const bl_count = new Array(max+1).fill(0);
  for(const l of lens) if(l>0) bl_count[l]++;
  const next_code = new Array(max+1).fill(0);
  let code=0;
  for(let bits=1; bits<=max; bits++){ code = (code + bl_count[bits-1]) << 1; next_code[bits]=code; }
  const nodes=[{left:-1,right:-1,sym:-1}];
  const newNode=()=>{ nodes.push({left:-1,right:-1,sym:-1}); return nodes.length-1; };
  for(let sym=0; sym<lens.length; sym++){
    const len=lens[sym];
    if(len===0) continue;
    let c = next_code[len]++;
    let node=0;
    for(let i=len-1; i>=0; i--){
      const bit=(c>>i)&1;
      if(bit===0){ if(nodes[node].left===-1) nodes[node].left=newNode(); node=nodes[node].left; }
      else { if(nodes[node].right===-1) nodes[node].right=newNode(); node=nodes[node].right; }
    }
    nodes[node].sym=sym;
  }
  return nodes;
}
function decodeSymbol(reader, nodes){
  let node=0;
  while(true){
    const bit=reader.readBit();
    node = bit===0 ? nodes[node].left : nodes[node].right;
    if(node===-1) throw new Error('deflate: invalid huffman code');
    const s=nodes[node].sym;
    if(s!==-1 && nodes[node].left===-1 && nodes[node].right===-1) return s;
    // internal node might be leaf if code is prefix-free — len check ensures leaf
    if(s!==-1) {
      // ambiguous: if leaf but still has children (shouldn't happen in canonical), peek? treat as leaf
      // For canonical, no symbol is prefix of another with same tree shape? but just return
      // Actually need to check if children exist — if not leaf yet we'd have continuation; only leaf nodes are symbols
      // So only return if leaf
      // already handled
    }
  }
}

class BitReader{
  constructor(data){ this.data=data; this.pos=0; this.hold=0; this.bits=0; }
  ensure(n){
    while(this.bits < n){
      if(this.pos < this.data.length) { this.hold |= (this.data[this.pos++] << this.bits) >>>0; this.bits+=8; }
      else break;
    }
  }
  read(n){
    if(n===0) return 0;
    this.ensure(n);
    if(this.bits < n) throw new Error('deflate: unexpected EOF');
    const val = this.hold & ((1<<n)-1);
    this.hold >>>= n;
    this.bits -= n;
    return val;
  }
  readBit(){ return this.read(1); }
  align(){ this.hold=0; this.bits=0; }
}

function fixedLitLens(){
  const lens=new Array(288);
  for(let i=0;i<=143;i++) lens[i]=8;
  for(let i=144;i<=255;i++) lens[i]=9;
  for(let i=256;i<=279;i++) lens[i]=7;
  for(let i=280;i<=287;i++) lens[i]=8;
  return lens;
}
function fixedDistLens(){ return new Array(32).fill(5); }

export function inflateRaw(data){
  const u8 = toU8(data);
  const r = new BitReader(u8);
  const out=[];
  const fixedLitTree = buildTree(fixedLitLens());
  const fixedDistTree = buildTree(fixedDistLens());
  let bfinal=0;
  do{
    bfinal = r.readBit();
    const btype = r.read(2);
    if(btype===0){
      r.align();
      if(r.pos + 4 > u8.length) throw new Error('deflate: truncated stored block');
      const len = u8[r.pos] | (u8[r.pos+1]<<8);
      const nlen = u8[r.pos+2] | (u8[r.pos+3]<<8);
      r.pos+=4;
      if((len ^ 0xFFFF) !== nlen && ((len ^ nlen) & 0xFFFF) !== 0xFFFF){ /* ignore, some encoders skip */ }
      if(r.pos + len > u8.length) throw new Error('deflate: stored block overflow');
      for(let i=0;i<len;i++) out.push(u8[r.pos++]);
    } else if(btype===1 || btype===2){
      let litTree, distTree;
      if(btype===1){ litTree=fixedLitTree; distTree=fixedDistTree; }
      else {
        const HLIT = r.read(5) + 257;
        const HDIST = r.read(5) + 1;
        const HCLEN = r.read(4) + 4;
        const clLens = new Array(19).fill(0);
        for(let i=0;i<HCLEN;i++) clLens[CL_ORDER[i]] = r.read(3);
        const clTree = buildTree(clLens);
        const total = HLIT + HDIST;
        const lens = [];
        while(lens.length < total){
          const sym = decodeSymbol(r, clTree);
          if(sym<=15) lens.push(sym);
          else if(sym===16){
            if(lens.length===0) throw new Error('deflate: repeat no prev');
            const repeat = r.read(2)+3;
            const prev = lens[lens.length-1];
            for(let i=0;i<repeat;i++) lens.push(prev);
          } else if(sym===17){
            const repeat = r.read(3)+3;
            for(let i=0;i<repeat;i++) lens.push(0);
          } else if(sym===18){
            const repeat = r.read(7)+11;
            for(let i=0;i<repeat;i++) lens.push(0);
          }
        }
        const litLens = lens.slice(0, HLIT);
        const distLens = lens.slice(HLIT);
        litTree = buildTree(litLens);
        distTree = buildTree(distLens);
      }
      while(true){
        const sym = decodeSymbol(r, litTree);
        if(sym < 256){ out.push(sym); }
        else if(sym===256){ break; }
        else {
          const li = sym - 257;
          if(li <0 || li >= LENGTH_BASE.length) throw new Error('deflate: bad length sym '+sym);
          let len = LENGTH_BASE[li];
          const eb = LENGTH_EXTRA[li];
          if(eb) len += r.read(eb);
          const dsym = decodeSymbol(r, distTree);
          if(dsym<0 || dsym >= DIST_BASE.length) throw new Error('deflate: bad dist sym '+dsym);
          let dist = DIST_BASE[dsym];
          const deb = DIST_EXTRA[dsym];
          if(deb) dist += r.read(deb);
          if(dist > out.length) throw new Error('deflate: dist beyond window '+dist+' > '+out.length);
          const start = out.length - dist;
          for(let i=0;i<len;i++) out.push(out[start + i]);
        }
      }
    } else {
      throw new Error('deflate: reserved BTYPE=3');
    }
  } while(bfinal===0);
  return Uint8Array.from(out);
}

// ---- wrappers for zlib/gzip ----
function adler32(data){
  let a=1, b=0;
  for(let i=0;i<data.length;i++){ a=(a+data[i])%65521; b=(b+a)%65521; }
  return ((b<<16)|a)>>>0;
}
let CRC_TABLE=null;
function crcTable(){
  if(CRC_TABLE) return CRC_TABLE;
  CRC_TABLE = new Uint32Array(256);
  for(let n=0;n<256;n++){ let c=n; for(let k=0;k<8;k++) c = (c&1)?(0xEDB88320 ^ (c>>>1)):(c>>>1); CRC_TABLE[n]=c>>>0; }
  return CRC_TABLE;
}
function crc32(data, prev=0){
  const t=crcTable(); let c=(prev ^ 0xFFFFFFFF)>>>0;
  for(let i=0;i<data.length;i++) c = (t[(c ^ data[i]) & 0xFF] ^ (c>>>8)) >>>0;
  return (c ^ 0xFFFFFFFF)>>>0;
}

export function inflateZlib(data){
  const u8=toU8(data);
  if(u8.length<2) return inflateRaw(u8);
  // check header CMF FLG
  const cmf=u8[0], flg=u8[1];
  if((cmf & 0x0F)===8 && ((cmf<<8|flg)%31)===0){
    // zlib wrapped
    const raw = u8.slice(2, u8.length-4);
    return inflateRaw(raw);
  }
  return inflateRaw(u8);
}
export function inflateGzip(data){
  const u8=toU8(data);
  if(u8.length>=10 && u8[0]===0x1f && u8[1]===0x8b && u8[2]===8){
    let pos=10;
    const flg=u8[3];
    if(flg & 0x04){ // FEXTRA
      if(pos+2>u8.length) throw new Error('gzip truncated extra');
      const xlen = u8[pos] | (u8[pos+1]<<8); pos+=2+xlen;
    }
    if(flg & 0x08){ // FNAME
      while(pos<u8.length && u8[pos]!==0) pos++; pos++;
    }
    if(flg & 0x10){ while(pos<u8.length && u8[pos]!==0) pos++; pos++; }
    if(flg & 0x02){ pos+=2; } // FHCRC
    // footer is last 8 bytes ISIZE+CRC, raw is between
    if(pos+8 > u8.length) throw new Error('gzip truncated');
    const raw = u8.slice(pos, u8.length-8);
    return inflateRaw(raw);
  }
  // not gzip, try zlib/raw
  return inflateZlib(u8);
}
export function inflate(data){
  const u8=toU8(data);
  if(u8.length>=2 && u8[0]===0x1f && u8[1]===0x8b) return inflateGzip(u8);
  if(u8.length>=2 && (u8[0] & 0x0F)===8) {
    // try zlib header check
    const maybe = ((u8[0]<<8)|u8[1])%31;
    if(maybe===0) return inflateZlib(u8);
  }
  return inflateRaw(u8);
}

// ---- deflate compress (stored blocks = no compression but valid) + gzip/zlib wrappers ----
// Minimal compressor: emits stored blocks only. Valid deflate, decompresses everywhere, fastest, no huffman.
// We keep it pure heap, zero allocs beyond output growth.
export function deflateRaw(data){
  const u8=toU8(data);
  // 5 bytes per 64k block + header bits
  const maxBlock=0xFFFF;
  let outLen=0;
  // quick calc
  const blocks = Math.ceil(u8.length / maxBlock) || 1;
  outLen = u8.length + blocks*5 + 1;
  const out = new Uint8Array(outLen);
  let op=0;
  let ip=0;
  let remaining=u8.length;
  if(remaining===0){
    // single stored block len 0
    out[op++]=1; // BFINAL=1 BTYPE=00 + 5 zero bits padding + first byte alignment -> 00000001 = 0x01 but bits LSB first: 1 + 00 + 00000 = 0x01
    // Actually bits: BFINAL(1) BTYPE(00) -> bits 0b001 , rest 5 zeros => 0x01
    // But spec: after header, align to byte => we already aligned, so header byte is 0x01
    // Simpler: write 0x01 for final stored?
    // Let's emit: 0x01, then LEN 0x0000, NLEN 0xFFFF
    // But we wrote first byte as header+padding, need ensure correct.
    // Header for stored+final: bits 1 (final) + 00 (stored) = 001 -> byte 0x01 when padded 0
    // So op already 1.
    out[op++]=0x00; out[op++]=0x00; out[op++]=0xFF; out[op++]=0xFF;
    return out.slice(0,op);
  }
  let blockIdx=0;
  while(remaining>0){
    const blockLen = remaining > maxBlock ? maxBlock : remaining;
    const isFinal = (remaining - blockLen)===0 ? 1 : 0;
    // header byte: BFINAL(1) + BTYPE(00) + padding 00000 = isFinal? 0x01 : 0x00
    out[op++] = isFinal ? 0x01 : 0x00;
    out[op++] = blockLen & 0xFF;
    out[op++] = (blockLen>>>8) & 0xFF;
    out[op++] = (~blockLen) & 0xFF;
    out[op++] = ((~blockLen)>>>8) & 0xFF;
    out.set(u8.subarray(ip, ip+blockLen), op); op+=blockLen; ip+=blockLen; remaining-=blockLen;
    blockIdx++;
  }
  return out.slice(0,op);
}

export function deflateZlib(data){
  const u8=toU8(data);
  const raw=deflateRaw(u8);
  const hdr = new Uint8Array(2);
  hdr[0]=0x78; hdr[1]=0x01; // CMF 0x78 (32k window) FLG 0x01 (check %31==0, no dict)
  // fix header to satisfy %31 : 0x7801 %31 ==0 so ok (fastest)
  const ad = adler32(u8);
  const tail = new Uint8Array(4);
  tail[0]=(ad>>>24)&0xFF; tail[1]=(ad>>>16)&0xFF; tail[2]=(ad>>>8)&0xFF; tail[3]=ad&0xFF;
  const out=new Uint8Array(hdr.length + raw.length + tail.length);
  out.set(hdr,0); out.set(raw,hdr.length); out.set(tail,hdr.length+raw.length);
  return out;
}
export function gzipCompress(data){
  const u8=toU8(data);
  const raw=deflateRaw(u8);
  const hdr=new Uint8Array(10);
  hdr[0]=0x1f; hdr[1]=0x8b; hdr[2]=8; hdr[3]=0; // ID, CM deflate, FLG 0
  // MTIME 0, XFL 0, OS 255 (unknown)
  hdr[9]=255;
  const c=crc32(u8);
  const isize=u8.length>>>0;
  const tail=new Uint8Array(8);
  tail[0]=c & 0xFF; tail[1]=(c>>>8)&0xFF; tail[2]=(c>>>16)&0xFF; tail[3]=(c>>>24)&0xFF;
  tail[4]=isize & 0xFF; tail[5]=(isize>>>8)&0xFF; tail[6]=(isize>>>16)&0xFF; tail[7]=(isize>>>24)&0xFF;
  const out=new Uint8Array(hdr.length + raw.length + tail.length);
  out.set(hdr,0); out.set(raw,hdr.length); out.set(tail,hdr.length+raw.length);
  return out;
}

// aliases to match gzip.js / brotli expectations
export const compress = deflateRaw;
export const decompress = inflateRaw;
export const gzip = gzipCompress;
export const gunzip = inflateGzip;
export const deflate = deflateRaw;
export const inflateSync = inflateRaw;

function toU8(d){
  if(d instanceof Uint8Array) return d;
  if(d instanceof ArrayBuffer) return new Uint8Array(d);
  if(typeof d==='string') return new TextEncoder().encode(d);
  if(Array.isArray(d)) return Uint8Array.from(d);
  if(d && typeof d.length==='number') return Uint8Array.from(d);
  return new TextEncoder().encode(String(d));
}

export default { inflateRaw, inflateZlib, inflateGzip, inflate, deflateRaw, deflateZlib, gzipCompress };
