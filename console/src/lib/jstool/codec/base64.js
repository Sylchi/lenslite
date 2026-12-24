// base64.js — PURE JS Base64 — RFC 4648 — NO atob/btoa, NO node:buffer
// classifier + encoder + decoder — all DataView/Uint8Array/String only

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ALPHA_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const PAD = '='.charCodeAt(0);

// lookup tables — built from JS only, no host
function buildLookup(alphabet) {
  const t = new Int16Array(256);
  t.fill(-1);
  for (let i = 0; i < alphabet.length; i++) t[alphabet.charCodeAt(i)] = i;
  t[PAD] = -2; // pad sentinel
  return t;
}
const LUT = buildLookup(ALPHA);
const LUT_URL = buildLookup(ALPHA_URL);

function toU8(d) {
  if (d instanceof Uint8Array) return d;
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (typeof d === 'string') return new TextEncoder().encode(d);
  if (Array.isArray(d)) return Uint8Array.from(d);
  return new TextEncoder().encode(String(d));
}

export function classifyBase64(str) {
  if (typeof str !== 'string') return false;
  const s = str.replace(/\s/g, '');
  if (s.length === 0) return false;
  if (s.length % 4 !== 0) return false;
  // allow url variant
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === PAD) continue;
    if (LUT[c] !== -1 || LUT_URL[c] !== -1) continue;
    return false;
  }
  // pad only at end (1-2)
  const padIdx = s.indexOf('=');
  if (padIdx !== -1 && padIdx < s.length - 2) return false;
  if (s.endsWith('===') ) return false;
  return true;
}

export function encodeBase64(bytes, { url = false, pad = true } = {}) {
  const u8 = toU8(bytes);
  const alpha = url ? ALPHA_URL : ALPHA;
  let out = '';
  for (let i = 0; i < u8.length; i += 3) {
    const b0 = u8[i];
    const b1 = i + 1 < u8.length ? u8[i + 1] : 0;
    const b2 = i + 2 < u8.length ? u8[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += alpha[(n >>> 18) & 63];
    out += alpha[(n >>> 12) & 63];
    out += i + 1 < u8.length ? alpha[(n >>> 6) & 63] : (pad ? '=' : '');
    out += i + 2 < u8.length ? alpha[n & 63] : (pad ? '=' : '');
    // for url no-pad, trim trailing =
    if (!pad && url) {
      // already handled
    }
  }
  if (!pad) out = out.replace(/=+$/, '');
  return out;
}

export function decodeBase64(str) {
  let s = String(str).replace(/\s/g, '');
  // normalize url -> std
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  // add pad if missing
  const rem = s.length % 4;
  if (rem === 1) throw new Error('base64 invalid length');
  if (rem !== 0) s += '='.repeat(4 - rem);
  const lut = LUT; // normalized to std
  // count pad
  let padLen = 0;
  if (s.endsWith('==')) padLen = 2;
  else if (s.endsWith('=')) padLen = 1;
  const outLen = (s.length / 4) * 3 - padLen;
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const c0 = lut[s.charCodeAt(i)];
    const c1 = lut[s.charCodeAt(i + 1)];
    const c2 = s.charCodeAt(i + 2) === PAD ? 0 : lut[s.charCodeAt(i + 2)];
    const c3 = s.charCodeAt(i + 3) === PAD ? 0 : lut[s.charCodeAt(i + 3)];
    if (c0 < 0 || c1 < 0 || c2 < -1 || c3 < -1) throw new Error('base64 invalid char');
    if (c2 === -1 || c3 === -1) throw new Error('base64 invalid char');
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (o < outLen) out[o++] = (n >>> 16) & 0xFF;
    if (o < outLen) out[o++] = (n >>> 8) & 0xFF;
    if (o < outLen) out[o++] = n & 0xFF;
  }
  return out;
}

// aliases per PROTOCOL_STACK pattern
export const classify = classifyBase64;
export const encode = encodeBase64;
export const decode = decodeBase64;

// convenience: string <-> base64
export function encodeString(str, opts) { return encodeBase64(new TextEncoder().encode(str), opts); }
export function decodeToString(b64) { return new TextDecoder().decode(decodeBase64(b64)); }

export default { classify: classifyBase64, encode: encodeBase64, decode: decodeBase64, encodeString, decodeToString };
