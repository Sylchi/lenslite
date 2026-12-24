// hex.js — PURE JS Hex — RFC 4648 §8 — NO host

function toU8(d) {
  if (d instanceof Uint8Array) return d;
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (typeof d === 'string') return new TextEncoder().encode(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  return new TextEncoder().encode(String(d));
}

const HEX = '0123456789abcdef';
const HEXU = '0123456789ABCDEF';

export function classifyHex(str) {
  if (typeof str !== 'string') return false;
  const s = str.replace(/\s/g, '').replace(/^0x/i, '');
  if (s.length === 0 || s.length % 2 !== 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const isD = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
    if (!isD) return false;
  }
  return true;
}

export function encodeHex(bytes, { upper = false } = {}) {
  const u8 = toU8(bytes);
  const tbl = upper ? HEXU : HEX;
  let out = '';
  for (let i = 0; i < u8.length; i++) {
    out += tbl[u8[i] >>> 4];
    out += tbl[u8[i] & 0x0F];
  }
  return out;
}

export function decodeHex(str) {
  let s = String(str).replace(/\s/g, '').replace(/^0x/i, '');
  if (s.length % 2 !== 0) throw new Error('hex odd length');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    const h = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(h)) throw new Error('hex invalid char');
    out[i] = h;
  }
  return out;
}

export const classify = classifyHex;
export const encode = encodeHex;
export const decode = decodeHex;
export default { classify: classifyHex, encode: encodeHex, decode: decodeHex };
