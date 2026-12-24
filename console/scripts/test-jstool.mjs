#!/usr/bin/env node
/* Tests for the curated js-toolchain browser-native modules in src/lib/jstool. */
import { encodeBase64, decodeBase64, encodeHex, decodeHex } from "../src/lib/jstool/codec/index.js";
import { sha256, hmacSha256 } from "../src/lib/jstool/crypto/sha256.js";
import { URL } from "../src/lib/jstool/url.js";
import { RingBuffer, createStack } from "../src/lib/jstool/ringbuffer.js";
import { gzipCompress, gzipDecompress } from "../src/lib/jstool/gzip.js";
import * as stack from "../src/lib/jstool/stack.js";

const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (extra ? " — " + extra : ""));
};
const eqBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const enc = new TextEncoder();

check("base64 encodes and decodes standard bytes",
  encodeBase64(enc.encode("hello")) === "aGVsbG8=" &&
  new TextDecoder().decode(decodeBase64("aGVsbG8=")) === "hello");
check("base64 supports url-safe unpadded output",
  encodeBase64(new Uint8Array([0xfb, 0xff]), { url: true, pad: false }) === "-_8");
check("hex encodes and decodes bytes",
  encodeHex(new Uint8Array([0xde, 0xad, 0xbe, 0xef])) === "deadbeef" &&
  eqBytes(decodeHex("deadbeef"), new Uint8Array([0xde, 0xad, 0xbe, 0xef])));

const abc = sha256(enc.encode("abc"));
check("sha256 matches the NIST abc vector",
  encodeHex(abc) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  encodeHex(abc));
const hmac = hmacSha256(enc.encode("key"), enc.encode("The quick brown fox jumps over the lazy dog"));
check("hmac-sha256 matches the RFC 4231 vector",
  encodeHex(hmac) === "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
  encodeHex(hmac));

const parsed = new URL("https://example.com:8443/a/b?x=1#frag");
check("pure-JS URL parses scheme, host, port, path, query, hash",
  parsed.protocol === "https:" && parsed.hostname === "example.com" && String(parsed.port) === "8443" &&
  parsed.pathname === "/a/b" && parsed.search === "?x=1" && parsed.hash === "#frag",
  parsed.href);

const rb = new RingBuffer(3);
rb.push(1); rb.push(2); rb.push(3); rb.push(4);
check("ring buffer evicts the oldest entry at capacity", rb.length === 3 && rb.shift() === 2);
const st = createStack([1]);
st.push(2);
check("stack helper supports push/peek/pop", st.peek() === 2 && st.pop() === 2 && st.depth === 1);

const text = "lenslite ".repeat(40);
let gzipOk = false;
try {
  const packed = gzipCompress(enc.encode(text));
  const unpacked = gzipDecompress(packed);
  gzipOk = packed.length > 18 && packed[0] === 0x1f && packed[1] === 0x8b &&
    new TextDecoder().decode(unpacked) === text;
}
catch { gzipOk = false; }
check("pure-JS gzip round-trips through the RFC 1952 header", gzipOk);

check("curated stack module resolves without stale imports",
  typeof stack.sha256.sha256 === "function" &&
  typeof stack.ethernet.encodeEthernetFrame === "function" &&
  typeof stack.codec.encodeBase64 === "function" &&
  typeof stack.gzip.gzipCompress === "function");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} js-toolchain checks passed`);
process.exit(failed.length ? 1 : 0);
