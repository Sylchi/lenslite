// hpack.js — PURE JS HPACK — RFC 7541 (header compression for HTTP/2, RFC 9113 §4)
// Static table + bounded dynamic table + incremental indexing + never-indexed,
// integer/string primitives, dynamic table size updates, Huffman DECODE + ENCODE.
// Hpack is per-connection stateful: server keeps one encoder+decoder, client keeps another.
// All Uint8Array + pure utf8 — runs in browser/VM/qjs.

import { STATIC_TABLE, HUFFMAN_ENC } from './hpack-tables.mjs';
export { STATIC_TABLE, HUFFMAN_ENC };

const DEFAULT_MAX = 4096; // RFC 7541 §4.2 default max dynamic table size

class HpackNode {
  constructor() { this.c = [null, null]; this.sym = -1; }
}

// decode trie built once from the canonical Huffman table (MSB-first walk)
const ROOT = (() => {
  const root = new HpackNode();
  for (let sym = 0; sym < 256; sym++) {
    const [len, code] = HUFFMAN_ENC[sym];
    let cur = root;
    for (let i = 0; i < len; i++) {
      const bit = (code >> (len - 1 - i)) & 1;
      if (!cur.c[bit]) cur.c[bit] = new HpackNode();
      cur = cur.c[bit];
    }
    cur.sym = sym;
  }
  return root;
})();

export function huffmanEncode(str) {
  const bytes = typeof str === 'string' ? utf8(str) : str;
  const bits = [];
  let acc = 0, n = 0;
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    const [len, code] = HUFFMAN_ENC[bytes[i]];
    for (let b = len - 1; b >= 0; b--) {
      acc = (acc << 1) | ((code >> b) & 1);
      n++;
      if (n === 8) { out.push(acc); acc = 0; n = 0; }
    }
  }
  if (n > 0) { out.push((acc << (8 - n)) | (0xFF >> n)); } // pad with 1s = EOS prefix (RFC 7541 §5.2)
  return Uint8Array.from(out);
}

export function huffmanDecode(u8) {
  const out = [];
  let cur = ROOT;
  // track trailing pad bits of the final (possibly partial) code
  let partialBits = 0;
  let lastPartialVal = 0;
  let seen = 0;
  for (let bi = 0; bi < u8.length; bi++) {
    let byte = u8[bi];
    for (let bit = 7; bit >= 0; bit--) {
      const b = (byte >> bit) & 1;
      cur = cur.c[b];
      partialBits++;
      lastPartialVal = (lastPartialVal << 1) | b;
      if (!cur) throw new Error('hpack invalid huffman code');
      if (cur.sym >= 0) {
        if (cur.sym === 256) throw new Error('hpack EOS in data');
        out.push(cur.sym);
        cur = ROOT;
        partialBits = 0;
        lastPartialVal = 0;
        seen++;
      }
    }
  }
  // padding handled: leftover partial code must be matched to a real code's prefix of ones
  if (partialBits > 0) {
    // all-ones prefix of EOS (0x3fffffff/30): accept 1..8 trailing 1-bits
    const ones = (1 << partialBits) - 1;
    if ((lastPartialVal & ones) !== ones) throw new Error('hpack bad padding');
  }
  return Uint8Array.from(out);
}

export class Hpack {
  constructor(opts = {}) {
    this.maxSize = opts.tableSize ?? DEFAULT_MAX;
    this.protocolMax = opts.protocolMaxSize ?? DEFAULT_MAX; // SETTINGS_HEADER_TABLE_SIZE we advertised to peer
    this.dyn = []; // newest-first entries {name, value, size}
    this.dynSize = 0;
  }
  size() { return this.dynSize; }
  setProtocolMax(n) { this.protocolMax = n; }

  _findName(name) {
    for (let i = 0; i < STATIC_TABLE.length; i++) if (STATIC_TABLE[i][0] === name) return i + 1;
    for (let i = 0; i < this.dyn.length; i++) if (this.dyn[i].name === name) return STATIC_TABLE.length + i + 1;
    return -1;
  }
  _findFull(name, value) {
    for (let i = 0; i < STATIC_TABLE.length; i++) {
      if (STATIC_TABLE[i][0] === name && STATIC_TABLE[i][1] === value) return i + 1;
    }
    for (let i = 0; i < this.dyn.length; i++) if (this.dyn[i].name === name && this.dyn[i].value === value) return STATIC_TABLE.length + i + 1;
    return -1;
  }
  _at(idx) {
    if (idx < 1) throw new Error('hpack index 0');
    if (idx <= STATIC_TABLE.length) return { name: STATIC_TABLE[idx - 1][0], value: STATIC_TABLE[idx - 1][1] };
    const d = idx - STATIC_TABLE.length - 1;
    if (d >= this.dyn.length) throw new Error('hpack index beyond tables: ' + idx);
    const e = this.dyn[d];
    return { name: e.name, value: e.value };
  }
  _insert(name, value) {
    let nb = utf8(name).length, vb = utf8(value).length;
    const size = nb + vb + 32;
    if (size > this.maxSize) { this.dyn = []; this.dynSize = 0; return; }
    while (this.dynSize + size > this.maxSize && this.dyn.length) {
      const old = this.dyn.pop();
      this.dynSize -= old.size;
    }
    this.dyn.unshift({ name, value, size });
    this.dynSize += size;
  }
  _evictTo(max) {
    while (this.dynSize > max && this.dyn.length) {
      const old = this.dyn.pop();
      this.dynSize -= old.size;
    }
    this.maxSize = max;
  }

  encode(headers) {
    const list = toPairs(headers);
    const out = [];
    for (const [name, value] of list) {
      const full = this._findFull(name, value);
      if (full >= 0) { appendInt(out, full, 7, 0x80); continue; }
      const nameIdx = this._findName(name);
      if (nameIdx >= 0) appendInt(out, nameIdx, 6, 0x40);
      else appendInt(out, 0, 6, 0x40); // new-name form: 0x40, idx 0
      if (nameIdx < 0) appendString(out, name, { huffman: false });
      appendString(out, value, { huffman: false });
      this._insert(name, value);
    }
    return Uint8Array.from(out);
  }

  decode(buf) {
    const u8 = toU8(buf);
    let pos = 0;
    const list = [];
    while (pos < u8.length) {
      const b = u8[pos];
      if (b & 0x80) { // indexed
        const { value, pos: p } = readInt(u8, pos, 7);
        pos = p;
        const e = this._at(value);
        list.push([e.name, e.value]);
      } else if (b & 0x40) { // literal incremental indexing
        const { value: nameIdx, pos: p } = readInt(u8, pos, 6);
        let name;
        if (nameIdx === 0) {
          const s = readString(u8, p);
          name = utf8Decode(s.bytes); pos = s.pos;
        } else { name = this._at(nameIdx).name; pos = p; }
        const s2 = readString(u8, pos);
        const value = utf8Decode(s2.bytes); pos = s2.pos;
        list.push([name, value]);
        this._insert(name, value);
      } else if (b & 0x20) { // dynamic table size update
        const { value, pos: p } = readInt(u8, pos, 5);
        if (value > this.protocolMax) throw new Error('hpack max table size exceeds protocol limit');
        this._evictTo(value);
        pos = p;
      } else if (b & 0x10) { // literal never indexed
        const { value: nameIdx, pos: p } = readInt(u8, pos, 4);
        let name;
        if (nameIdx === 0) { const s = readString(u8, p); name = utf8Decode(s.bytes); pos = s.pos; }
        else { name = this._at(nameIdx).name; pos = p; }
        const s2 = readString(u8, pos);
        const value = utf8Decode(s2.bytes); pos = s2.pos;
        list.push([name, value]);
      } else { // literal without indexing
        const { value: nameIdx, pos: p } = readInt(u8, pos, 4);
        let name;
        if (nameIdx === 0) { const s = readString(u8, p); name = utf8Decode(s.bytes); pos = s.pos; }
        else { name = this._at(nameIdx).name; pos = p; }
        const s2 = readString(u8, pos);
        const value = utf8Decode(s2.bytes); pos = s2.pos;
        list.push([name, value]);
      }
    }
    return list;
  }
}

// ——— primitive helpers ———
function appendInt(out, value, nBits, prefix) {
  const cap = (1 << nBits) - 1;
  if (value < cap) { out.push(prefix | value); return; }
  out.push(prefix | cap);
  let v = value - cap;
  while (v >= 128) { out.push((v & 0x7F) | 0x80); v = (v >>> 7); }
  out.push(v);
}
function readInt(u8, pos, nBits) {
  const cap = (1 << nBits) - 1;
  let value = u8[pos] & cap;
  let p = pos + 1;
  if (value < cap) return { value, pos: p };
  let shift = 0;
  while (true) {
    if (shift > 28) throw new Error('hpack integer too long');
    const b = u8[p++];
    value += (b & 0x7F) << shift;
    shift += 7;
    if (!(b & 0x80)) break;
    if (value > 0xffffffff) throw new Error('hpack integer overflow');
  }
  return { value, pos: p };
}
function appendString(out, s, { huffman }) {
  const raw = huffman ? huffmanEncode(s) : (typeof s === 'string' ? utf8(s) : s);
  appendInt(out, raw.length, 7, huffman ? 0x80 : 0x00);
  for (let i = 0; i < raw.length; i++) out.push(raw[i]);
}
function readString(u8, pos) {
  const h = u8[pos] & 0x80;
  const { value: len, pos: p } = readInt(u8, pos, 7);
  if (p + len > u8.length) throw new Error('hpack string OOB');
  const raw = u8.slice(p, p + len);
  if (h) return { bytes: huffmanDecode(raw), pos: p + len };
  return { bytes: raw, pos: p + len };
}
function toPairs(headers) {
  if (Array.isArray(headers) && headers.every((h) => Array.isArray(h))) return headers;
  const out = [];
  for (const [k, v] of Object.entries(headers)) {
    const vals = Array.isArray(v) ? v : [v];
    for (const val of vals) out.push([String(k).toLowerCase(), String(val)]);
  }
  return out;
}
function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }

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

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('hpack.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('hpack.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    const first = [[':method','GET'],[':scheme','http'],[':path','/'],[':authority','www.example.com']];
    // C.3.1 byte-exact encode (no Huffman)
    const e1 = new Hpack({ tableSize: 4096 });
    const enc = e1.encode(first);
    const want1 = '8286 8441 0f77 7777 2e65 7861 6d70 6c65 2e63 6f6d'.replace(/ /g, '');
    assert(enc.length === want1.length / 2 && enc.every((b, i) => b === hx(want1)[i]), 'C.3.1 byte-exact: got ' + Array.from(enc).map((b) => b.toString(16).padStart(2, '0')).join(''));
    // decode C.3.1→C.3.2→C.3.3 sequence on ONE decoder (shared dynamic table)
    const dc = new Hpack({ tableSize: 4096 });
    const l1 = dc.decode(hx('8286 8441 0f77 7777 2e65 7861 6d70 6c65 2e63 6f6d'.replace(/ /g, '')));
    assert(JSON.stringify(l1) === JSON.stringify(first), 'C.3.1 decode');
    const l2 = dc.decode(hx('8286 84be 5808 6e6f 2d63 6163 6865'.replace(/ /g, '')));
    assert(l2.length === 5 && l2[3][0] === ':authority' && l2[3][1] === 'www.example.com' && l2[4][0] === 'cache-control' && l2[4][1] === 'no-cache', 'C.3.2 decode (dyn idx 62 ref)');
    const l3 = dc.decode(hx('8287 85bf 400a 6375 7374 6f6d 2d6b 6579 0c63 7573 746f 6d2d 7661 6c75 65'.replace(/ /g, '')));
    assert(l3.length === 5 && l3[1][0] === ':scheme' && l3[1][1] === 'https' && l3[2][0] === ':path' && l3[2][1] === '/index.html' && l3[3][0] === ':authority' && l3[3][1] === 'www.example.com' && l3[4][0] === 'custom-key' && l3[4][1] === 'custom-value', 'C.3.3 decode (dyn refs)');
    // Huffman decode sequence C.4.1→C.4.2→C.4.3
    const dh = new Hpack({ tableSize: 4096 });
    const h1 = dh.decode(hx('8286 8441 8cf1 e3c2 e5f2 3a6b a0ab 90f4 ff'.replace(/ /g, '')));
    assert(JSON.stringify(h1) === JSON.stringify(first), 'C.4.1 huffman decode');
    const h2 = dh.decode(hx('8286 84be 5886 a8eb 1064 9cbf'.replace(/ /g, '')));
    assert(h2.length === 5 && h2[3][0] === ':authority' && h2[3][1] === 'www.example.com' && h2[4][0] === 'cache-control' && h2[4][1] === 'no-cache', 'C.4.2 huffman decode');
    const h3 = dh.decode(hx('8287 85bf 4088 25a8 49e9 5ba9 7d7f 8925 a849 e95b b8e8 b4bf'.replace(/ /g, '')));
    assert(h3.length === 5 && h3[4][0] === 'custom-key' && h3[4][1] === 'custom-value', 'C.4.3 huffman decode');
    // huffman codec round-trip
    assert(utf8Decode(huffmanDecode(huffmanEncode('www.example.com'))) === 'www.example.com', 'huffman round-trip');
    // dynamic table size update rejected above protocol max
    let threw = false;
    try { new Hpack({ tableSize: 4096 }).decode(hx('3f e2 1f 82')); } catch { threw = true; }
    assert(threw, 'oversize dynamic table rejected');
    // eviction: entry larger than max empties the table
    const small = new Hpack({ tableSize: 32 });
    small.encode([['long-header-name', 'some-long-value'], ['x', 'y']]);
    assert(small.dyn.length === 0, 'oversized entry empties table');
    console.log('hpack self-test passed');
  } catch (e) { console.log('hpack self-test FAILED:', e && e.message ? e.message : e); }
}

function hx(hex) { const o = new Uint8Array(hex.length / 2); for (let i = 0; i < hex.length; i += 2) o[i / 2] = parseInt(hex.slice(i, i + 2), 16); return o; }

export default { Hpack, huffmanEncode, huffmanDecode, utf8, utf8Decode, STATIC_TABLE, HUFFMAN_ENC };