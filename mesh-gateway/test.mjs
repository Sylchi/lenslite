#!/usr/bin/env node
/* Self-contained protocol test for gateway.mjs.
 * Starts a fake Tor control port and SOCKS5 proxy, then runs the gateway
 * against them with no external network access.
 */
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../console/src/lib/blake3.js";
import { MeshTimeClient, base58Decode, compileMessage } from "../console/src/lib/solana.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayPath = path.join(here, "gateway.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(buf) {
  const bytes = Buffer.from(buf);
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) { out = BASE58[Number(n % 58n)] + out; n /= 58n; }
  return "1".repeat(zeros) + out;
}
const solanaAddress = () => base58Encode(crypto.randomBytes(32));
const solanaSignature = () => base58Encode(crypto.randomBytes(64));
const subtler = crypto.webcrypto.subtle;
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (extra ? " — " + extra : ""));
};

const CHUNKED_ONION = "a".repeat(56) + ".onion";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf) {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function serviceIdFor(key) {
  const digest = crypto.createHash("sha256").update(String(key)).digest();
  return base32(Buffer.concat([digest, Buffer.alloc(4, 1)])).slice(0, 56);
}

/* ---------- fake Tor control ---------- */
const onionPorts = new Map();
const controlOps = [];
let addSeq = 0;
const controlServer = net.createServer((sock) => {
  let buf = "";
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const idx = buf.indexOf("\r\n");
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (line.startsWith("AUTHENTICATE ")) {
        sock.write("250 OK\r\n");
      } else if (line.startsWith("ADD_ONION ")) {
        const parts = line.slice("ADD_ONION ".length).split(" ");
        const keySpec = parts[0];
        const portMatch = /127\.0\.0\.1:(\d+)/.exec(line);
        const localPort = portMatch ? Number(portMatch[1]) : 0;
        let key;
        if (keySpec === "NEW:ED25519-V3") key = b64url(crypto.randomBytes(64));
        else key = keySpec.replace(/^ED25519-V3:/, "");
        const sid = serviceIdFor(key);
        onionPorts.set(sid + ".onion", localPort);
        controlOps.push("ADD " + sid.slice(0, 8));
        addSeq++;
        sock.write(
          "250-ServiceID=" + sid + "\r\n" +
          "250-PrivateKey=ED25519-V3:" + key + "\r\n" +
          "250 OK\r\n"
        );
      } else if (line.startsWith("DEL_ONION ")) {
        const sid = line.slice("DEL_ONION ".length).trim();
        onionPorts.delete(sid + ".onion");
        controlOps.push("DEL " + sid.slice(0, 8));
        sock.write("250 OK\r\n");
      } else {
        sock.write("510 Unrecognized command\r\n");
      }
    }
  });
  sock.on("error", () => {});
});

/* ---------- local HTTP target for chunked/plain Tor fetch ---------- */
const targetServer = http.createServer((req, res) => {
  if (req.url === "/chunked") {
    res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
    res.write("hel");
    res.end("lo");
    return;
  }
  if (req.url === "/echo") {
    let body = "";
    req.on("data", (c) => { body += c.toString("utf8"); });
    req.on("end", () => {
      const text = JSON.stringify({ method: req.method, url: req.url, body });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    });
    return;
  }
  res.writeHead(200, { "content-type": "text/plain", "content-length": 2 });
  res.end("ok");
});

/* ---------- fake Tor SOCKS5 proxy ---------- */
let targetPort = 0;
const socksServer = net.createServer((sock) => {
  let stage = 0;
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 0) {
      if (buf.length < 2) return;
      const n = buf[1];
      if (buf.length < 2 + n) return;
      buf = buf.subarray(2 + n);
      sock.write(Buffer.from([5, 0]));
      stage = 1;
    }
    if (stage === 1) {
      if (buf.length < 5) return;
      const atyp = buf[3];
      let host = "";
      let off = 4;
      if (atyp === 3) {
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        host = buf.subarray(5, 5 + len).toString("utf8");
        off = 5 + len;
      } else {
        sock.destroy();
        return;
      }
      const port = buf.readUInt16BE(off);
      const rest = buf.subarray(off + 2);
      const destPort = onionPorts.get(host) || (host === CHUNKED_ONION ? targetPort : 0);
      if (!destPort) {
        sock.write(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0]));
        sock.end();
        return;
      }
      sock.removeListener("data", onData);
      const upstream = net.createConnection({ host: "127.0.0.1", port: destPort }, () => {
        sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (rest.length) upstream.write(rest);
        sock.pipe(upstream);
        upstream.pipe(sock);
      });
      upstream.on("error", () => sock.destroy());
      sock.on("error", () => upstream.destroy());
    }
  };
  sock.on("data", onData);
  sock.on("error", () => {});
});

/* ---------- mock Solana JSON-RPC for USDC buy-in verification ---------- */
const solanaTxs = new Map();
const solanaRpc = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c.toString("utf8"); });
  req.on("end", () => {
    let out = { jsonrpc: "2.0", id: 1, result: null };
    try {
      const reqJson = JSON.parse(body);
      out.id = reqJson.id;
      if (reqJson.method === "getTransaction") {
        const sig = Array.isArray(reqJson.params) ? reqJson.params[0] : "";
        out.result = solanaTxs.get(sig) || null;
      } else {
        out.error = { code: -32601, message: "unsupported mock method" };
      }
    } catch {
      out.error = { code: -32700, message: "parse error" };
    }
    const text = JSON.stringify(out);
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
});

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const controlPort = await listen(controlServer);
const socksPort = await listen(socksServer);
targetPort = await listen(targetServer);
const solanaRpcPort = await listen(solanaRpc);

const treasury = solanaAddress();
const usdcMint = solanaAddress();
const meshProvider = solanaAddress();
const ADMIN_TOKEN = "test-admin-token";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lenslite-gw-"));
const cookiePath = path.join(tmp, "cookie");
fs.writeFileSync(cookiePath, "test-cookie", { mode: 0o600 });
const statePath = path.join(tmp, "state.json");

/* pick a free ws port via a short-lived listener */
const probe = net.createServer();
const wsPort = await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(probe.address().port)));
await new Promise((resolve) => probe.close(resolve));

const gateway = spawn(process.execPath, [
  gatewayPath,
  "--ws-port", String(wsPort),
  "--control-port", String(controlPort),
  "--socks-port", String(socksPort),
  "--cookie", cookiePath,
  "--state", statePath,
  "--solana-rpc", "http://127.0.0.1:" + solanaRpcPort,
  "--solana-usdc-mint", usdcMint,
  "--solana-treasury", treasury,
  "--mesh-provider", meshProvider,
  "--mesh-per-usdc", "100",
  "--cas-store-per-mb", "0.01",
  "--cas-fetch-per-mb", "0.001",
  "--pod-per-hour", "0.01",
  "--platform-fee-bps", "1000",
  "--withdraw-fee-bps", "100",
  "--min-deposit-usdc", "1",
  "--min-withdraw-mesh", "1",
  "--admin-token", ADMIN_TOKEN,
  "--tel-provider-id", "acme-tel",
  "--tel-numbers", "+15551230001,+15551230002",
  "--tel-prefixes", "+1555123",
  "--tel-capabilities", "voice,sms,voicemail",
  "--tel-allocation-days", "30",
  "--tel-pstn-adapter", "mock",
], { stdio: ["ignore", "pipe", "pipe"] });
let gatewayLog = "";
gateway.stdout.on("data", (c) => { gatewayLog += c.toString("utf8"); });
gateway.stderr.on("data", (c) => { gatewayLog += c.toString("utf8"); });

async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch("http://127.0.0.1:" + wsPort + "/healthz");
      if (res.ok) return true;
    } catch { /* retry */ }
    await sleep(100);
  }
  return false;
}

async function makeKey() {
  const pair = await subtler.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const raw = new Uint8Array(await subtler.exportKey("raw", pair.publicKey));
  return { key: pair.privateKey, pub: b64url(raw) };
}
function dnsCanonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => dnsCanonicalJson(v)).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + dnsCanonicalJson(value[k])).join(",") + "}";
}
function dnsSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) if (key !== "signature") body[key] = record[key];
  return "vision-mesh-dns-v1\n" + dnsCanonicalJson(body);
}
function dnsRotationSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key === "signature") continue;
    if (key === "rotation") {
      const rotation = { ...(record.rotation || {}) };
      delete rotation.signature;
      body.rotation = rotation;
    } else body[key] = record[key];
  }
  return "vision-mesh-dns-rotate-v1\n" + dnsCanonicalJson(body);
}
async function signDns(key, message) {
  return b64url(new Uint8Array(await subtler.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(message))));
}
async function makeDnsRecord(identity, input) {
  const ttl = input.ttl ?? 300;
  const issuedAt = input.issuedAt ?? Date.now();
  const body = {
    v: 1,
    name: input.name,
    owner: identity.pub,
    seq: input.seq,
    ttl,
    issuedAt,
    expiresAt: input.expiresAt ?? issuedAt + ttl * 1000,
    revoked: input.revoked === true,
    services: input.services || [],
    delegations: input.delegations || [],
  };
  return { ...body, signature: await signDns(identity.key, dnsSigningString(body)) };
}
async function makeDnsRotationRecord(previous, next, input) {
  const ttl = input.ttl ?? 300;
  const issuedAt = input.issuedAt ?? Date.now();
  const base = {
    v: 1,
    name: input.name,
    owner: next.pub,
    seq: input.seq,
    ttl,
    issuedAt,
    expiresAt: input.expiresAt ?? issuedAt + ttl * 1000,
    revoked: false,
    services: input.services || [],
    delegations: [],
    rotation: { from: previous.pub },
  };
  const proof = await signDns(previous.key, dnsRotationSigningString(base));
  const body = { ...base, rotation: { from: previous.pub, signature: proof } };
  return { ...body, signature: await signDns(next.key, dnsSigningString(body)) };
}

function reachSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) if (key !== "signature") body[key] = record[key];
  return "vision-mesh-reach-v1\n" + dnsCanonicalJson(body);
}
function reachRotationSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key === "signature") continue;
    if (key === "rotation") {
      const rotation = { ...(record.rotation || {}) };
      delete rotation.signature;
      body.rotation = rotation;
    } else body[key] = record[key];
  }
  return "vision-mesh-reach-rotate-v1\n" + dnsCanonicalJson(body);
}
const REACH_TRANSPORTS = { email: "email", phone: "pstn", ip4: "ip", ip6: "ip", onion: "tor", node: "mesh-relay", relay: "relay" };
async function makeReachRecord(identity, input) {
  const ttl = input.ttl ?? 300;
  const issuedAt = input.issuedAt ?? Date.now();
  const expiresAt = input.expiresAt ?? issuedAt + ttl * 1000;
  const endpoints = (input.endpoints || []).map((ep) => {
    const handle = ep.kind === "email" || ep.kind === "phone" ? "fixed" : "leased";
    const out = { kind: ep.kind, value: ep.value, handle, transport: REACH_TRANSPORTS[ep.kind], reach: ep.reach || "public" };
    if (ep.port !== undefined) out.port = ep.port;
    if (ep.capabilities) out.capabilities = [...ep.capabilities].sort();
    if (handle === "leased") out.expiresAt = ep.expiresAt ?? Math.min(expiresAt, issuedAt + 3600_000);
    return out;
  });
  const body = {
    v: 1,
    kind: "reach",
    name: String(input.nodeId).toLowerCase() + ".reach.mesh",
    nodeId: String(input.nodeId),
    owner: identity.pub,
    endpoints,
    capabilities: input.capabilities || [],
    seq: input.seq,
    ttl,
    issuedAt,
    expiresAt,
    revoked: input.revoked === true,
  };
  return { ...body, signature: await signDns(identity.key, reachSigningString(body)) };
}
async function makeReachRotationRecord(previous, next, input) {
  const ttl = input.ttl ?? 300;
  const issuedAt = input.issuedAt ?? Date.now();
  const expiresAt = input.expiresAt ?? issuedAt + ttl * 1000;
  const endpoints = (input.endpoints || []).map((ep) => {
    const handle = ep.kind === "email" || ep.kind === "phone" ? "fixed" : "leased";
    const out = { kind: ep.kind, value: ep.value, handle, transport: REACH_TRANSPORTS[ep.kind], reach: ep.reach || "public" };
    if (handle === "leased") out.expiresAt = ep.expiresAt ?? Math.min(expiresAt, issuedAt + 3600_000);
    return out;
  });
  const base = {
    v: 1,
    kind: "reach",
    name: String(input.nodeId).toLowerCase() + ".reach.mesh",
    nodeId: String(input.nodeId),
    owner: next.pub,
    endpoints,
    capabilities: input.capabilities || [],
    seq: input.seq,
    ttl,
    issuedAt,
    expiresAt,
    revoked: false,
    rotation: { from: previous.pub },
  };
  const proof = await signDns(previous.key, reachRotationSigningString(base));
  const body = { ...base, rotation: { from: previous.pub, signature: proof } };
  return { ...body, signature: await signDns(next.key, reachSigningString(body)) };
}

function telSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) if (key !== "signature") body[key] = record[key];
  return "vision-mesh-tel-v1\n" + dnsCanonicalJson(body);
}
async function makeTelNumberRecord(identity, input) {
  const ttl = input.ttl ?? 300;
  const issuedAt = input.issuedAt ?? Date.now();
  const number = String(input.number);
  const body = {
    v: 1,
    kind: "number",
    number,
    name: number.slice(1) + ".tel.mesh",
    owner: identity.pub,
    providerId: input.providerId,
    providerKey: input.providerKey,
    capabilities: input.capabilities || ["voice"],
    routes: input.routes || [],
    seq: input.seq ?? 1,
    ttl,
    issuedAt,
    expiresAt: input.expiresAt ?? issuedAt + ttl * 1000,
    revoked: input.revoked === true,
  };
  if (input.allocation) body.allocation = input.allocation;
  return { ...body, signature: await signDns(identity.key, telSigningString(body)) };
}

function telRequestSigningString(request) {
  const body = {};
  for (const key of Object.keys(request || {})) if (key !== "signature" && key !== "id") body[key] = request[key];
  return "vision-mesh-tel-request-v1\n" + dnsCanonicalJson(body);
}
async function signedTelRequest(node, identity, payload, timeoutMs = 5000) {
  const base = { ...payload, owner: identity.pub, issuedAt: Date.now() };
  const signature = await signDns(identity.key, telRequestSigningString(base));
  return await nodeRequest(node, { ...base, signature }, timeoutMs);
}
function telCallSignalSigningString(signal) {
  const body = {};
  for (const key of Object.keys(signal || {})) if (key !== "signature") body[key] = signal[key];
  return "vision-mesh-tel-signal-v1\n" + dnsCanonicalJson(body);
}
function exchangeSigningString(prefix, record) {
  const body = {};
  for (const key of Object.keys(record || {})) if (key !== "signature") body[key] = record[key];
  return prefix + dnsCanonicalJson(body);
}
async function makeExchangeOffer(identity, input) {
  const issuedAt = input.issuedAt ?? Date.now();
  const body = {
    v: 1,
    kind: "offer",
    id: input.id || "off_" + crypto.randomBytes(6).toString("hex"),
    owner: identity.pub,
    nodeId: input.nodeId || "node-offer-" + crypto.randomBytes(2).toString("hex"),
    issuedAt,
    expiresAt: input.expiresAt ?? issuedAt + 3600_000,
    give: input.give || { token: "GPU", amount: 100 },
    want: input.want || { token: "MESH", amount: 1000 },
  };
  if (input.memo !== undefined) body.memo = input.memo;
  return { ...body, signature: await signDns(identity.key, exchangeSigningString("vision-mesh-exchange-offer-v1\n", body)) };
}
async function makeExchangeCancel(identity, offerId, at = Date.now()) {
  const body = { v: 1, kind: "offer-cancel", offerId, owner: identity.pub, at };
  return { ...body, signature: await signDns(identity.key, exchangeSigningString("vision-mesh-exchange-cancel-v1\n", body)) };
}
async function makeExchangeProfile(identity, input) {
  const issuedAt = input.issuedAt ?? Date.now();
  const body = {
    v: 1,
    kind: "profile",
    owner: identity.pub,
    nodeId: input.nodeId || "node-profile-" + crypto.randomBytes(2).toString("hex"),
    name: input.name || "Test node",
    roles: input.roles || ["gateway", "gpu", "storage"],
    capabilities: input.capabilities || ["gateway", "gpu", "storage"],
    resources: input.resources || [{ token: "GPU", capacity: 1000 }],
    issuedAt,
  };
  if (input.expiresAt !== undefined) body.expiresAt = input.expiresAt;
  return { ...body, signature: await signDns(identity.key, exchangeSigningString("vision-mesh-exchange-profile-v1\n", body)) };
}
async function verifyTestSig(owner, message, signature) {
  const raw = Buffer.from(String(owner || ""), "base64url");
  if (raw.length !== 65 || raw[0] !== 4) return false;
  const sig = Buffer.from(String(signature || ""), "base64url");
  if (sig.length !== 64) return false;
  const key = await subtler.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await subtler.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(message));
}

function openNode({ url, nodeId, key, pub, badSig = false, onInbound, kind, capabilities, name = "test-node" }) {
  const ws = new WebSocket(url);
  const state = { ws, onion: "", error: "", welcome: null, closed: null, welcomeAt: 0, pongs: 0, inbound: [], fetchResponses: [], pingWaiters: [], responses: [], peerFrames: [], presences: [], presenceWaiters: [] };
  state.ready = new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    ws.addEventListener("open", () => {
      const hello = { type: "hello", nodeId, name, pub, version: 2 };
      if (kind) hello.kind = kind;
      if (capabilities) hello.capabilities = capabilities;
      ws.send(JSON.stringify(hello));
    });
    ws.addEventListener("message", async (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "challenge") {
        let sig;
        if (badSig) sig = b64url(Buffer.alloc(64, 9));
        else {
          const raw = new Uint8Array(await subtler.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode("lenslite-mesh-auth:" + msg.nonce)));
          sig = b64url(raw);
        }
        ws.send(JSON.stringify({ type: "auth", id: msg.id, sig }));
      } else if (msg.type === "welcome") {
        state.welcome = msg;
        state.welcomeAt = Date.now();
        state.onion = msg.onion;
        finish();
      } else if (msg.type === "error") {
        state.error = msg.error;
      } else if (msg.type === "pong") {
        state.pongs++;
        while (state.pingWaiters.length) state.pingWaiters.shift()();
      } else if (msg.type === "inbound-request") {
        state.inbound.push(msg);
        const body = onInbound ? onInbound(msg) : { status: 200, headers: { "content-type": "text/plain" }, body: "inbound:" + msg.method + ":" + msg.path };
        ws.send(JSON.stringify({
          type: "inbound-response",
          id: msg.id,
          status: body.status,
          headers: body.headers || { "content-type": "text/plain" },
          body: Buffer.from(body.body || "").toString("base64"),
        }));
      } else if (msg.type === "tor-fetch-response") {
        state.fetchResponses.push(msg);
      } else if (msg.type === "peer-frame") {
        state.peerFrames.push(msg);
      } else if (msg.type === "peer-presence") {
        state.presences.push(msg);
        for (let i = state.presenceWaiters.length - 1; i >= 0; i--) {
          const waiter = state.presenceWaiters[i];
          if (waiter.predicate(msg)) {
            state.presenceWaiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(msg);
          }
        }
      } else if (typeof msg.type === "string" && msg.type.endsWith("-response")) {
        state.responses.push(msg);
      }
    });
    ws.addEventListener("close", (ev) => {
      state.closed = { code: ev.code, reason: ev.reason };
      finish();
    });
    ws.addEventListener("error", () => {});
  });
  return state;
}

async function torFetch(node, payload) {
  const id = "f" + crypto.randomBytes(4).toString("hex");
  node.ws.send(JSON.stringify({ type: "tor-fetch", id, method: "GET", headers: {}, body: "", port: 80, ...payload }));
  for (let i = 0; i < 200; i++) {
    const hit = node.fetchResponses.find((r) => r.id === id);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error("tor-fetch timed out");
}

async function nodeRequest(node, payload, timeoutMs = 5000) {
  const id = "c" + crypto.randomBytes(4).toString("hex");
  node.ws.send(JSON.stringify({ id, ...payload }));
  for (let i = 0; i < Math.floor(timeoutMs / 50); i++) {
    const hit = node.responses.find((r) => r.id === id);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error((payload.type || "request") + " timed out");
}

async function waitForPresence(node, predicate, timeoutMs = 3000) {
  const existing = node.presences.find(predicate);
  if (existing) return existing;
  return await new Promise((resolve) => {
    const waiter = { predicate, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const idx = node.presenceWaiters.indexOf(waiter);
      if (idx >= 0) node.presenceWaiters.splice(idx, 1);
      resolve(null);
    }, timeoutMs);
    node.presenceWaiters.push(waiter);
  });
}
async function waitForPeerFrame(node, predicate = () => true, timeoutMs = 3000) {
  for (let i = 0; i < Math.floor(timeoutMs / 50); i++) {
    const hit = node.peerFrames.find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  return null;
}

function fakeDepositTx(memo, usdcMicros) {
  return {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: usdcMint, owner: treasury, uiTokenAmount: { amount: "0", decimals: 6, uiAmountString: "0" } }],
      postTokenBalances: [{ accountIndex: 1, mint: usdcMint, owner: treasury, uiTokenAmount: { amount: String(usdcMicros), decimals: 6, uiAmountString: String(usdcMicros / 1e6) } }],
      innerInstructions: [],
    },
    transaction: {
      message: {
        instructions: [{ programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: memo }],
      },
    },
  };
}
function registerDepositTx(intent, usdcMicros, sig = solanaSignature()) {
  solanaTxs.set(sig, fakeDepositTx(intent.memo, usdcMicros));
  return sig;
}
async function fundNode(node, usdcMicros) {
  const intentRes = await nodeRequest(node, { type: "wallet-deposit-intent", usdcMicros });
  if (!intentRes.ok) throw new Error("deposit intent failed: " + intentRes.error);
  const sig = registerDepositTx(intentRes.intent, usdcMicros);
  const verify = await nodeRequest(node, { type: "wallet-deposit-verify", quoteId: intentRes.intent.quoteId, signature: sig });
  if (!verify.ok) throw new Error("deposit verify failed: " + verify.error);
  return { intent: intentRes.intent, verify, sig };
}

const base = "ws://127.0.0.1:" + wsPort + "/ws/mesh";
const keyA = await makeKey();
const keyB = await makeKey();
const nodeId = "test-node-" + crypto.randomBytes(4).toString("hex");

try {
  check("gateway starts and answers /healthz", await waitHealth());

  /* authenticate and get an onion */
  const a = openNode({ url: base, nodeId, ...keyA });
  await a.ready;
  check("challenge-response registers node and returns onion", !!a.welcome && /^[a-z2-7]{56}\.onion$/.test(a.onion) && a.welcome.protocol === 2, a.onion);

  /* ping/pong */
  a.ws.send(JSON.stringify({ type: "ping" }));
  await Promise.race([new Promise((resolve) => a.pingWaiters.push(resolve)), sleep(2000)]);
  check("ping returns pong", a.pongs > 0);

  /* wrong key cannot hijack nodeId */
  const bad = openNode({ url: base, nodeId, ...keyB });
  await bad.ready;
  check("different device key is rejected for an existing nodeId", bad.error === "node identity mismatch" && bad.closed?.code === 1008 && !bad.onion);

  /* invalid signature */
  const sigBad = openNode({ url: base, nodeId, ...keyA, badSig: true });
  await sigBad.ready;
  check("invalid signature is rejected", sigBad.error === "mesh authentication failed" && sigBad.closed?.code === 1008);

  /* inbound request through onion */
  const inbound = await torFetch(a, { host: a.onion, path: "/m/tok/default/web/health", headers: { "x-test": "1" } });
  check("tor-fetch reaches node inbound handler", inbound.ok === true && inbound.status === 200 && Buffer.from(inbound.body, "base64").toString() === "inbound:GET:/m/tok/default/web/health", JSON.stringify({ status: inbound.status, body: inbound.body }));
  const inboundMsg = a.inbound[a.inbound.length - 1];
  check("inbound request preserves method, path and headers", !!inboundMsg && inboundMsg.method === "GET" && inboundMsg.path === "/m/tok/default/web/health" && inboundMsg.headers["x-test"] === "1");

  /* POST body through onion */
  const postBody = Buffer.from("hello-body").toString("base64");
  const postRes = await torFetch(a, { host: a.onion, path: "/m/tok/default/web/echo", method: "POST", headers: { "content-type": "text/plain" }, body: postBody });
  check("tor-fetch forwards method and body", postRes.ok === true && postRes.status === 200 && a.inbound[a.inbound.length - 1].method === "POST" && Buffer.from(a.inbound[a.inbound.length - 1].body, "base64").toString() === "hello-body");

  /* chunked response decoding */
  const chunked = await torFetch(a, { host: CHUNKED_ONION, path: "/chunked" });
  check("chunked Tor response is decoded", chunked.ok === true && Buffer.from(chunked.body, "base64").toString() === "hello", JSON.stringify({ ok: chunked.ok, body: chunked.body }));

  /* reject non-onion destination and bad path */
  const badHost = await torFetch(a, { host: "127.0.0.1", path: "/" });
  check("non-onion destination is rejected", badHost.ok === false && /only v3 \.onion/.test(badHost.error || ""), badHost.error);
  const badPath = await torFetch(a, { host: a.onion, path: "http://example" });
  check("invalid path is rejected", badPath.ok === false && /invalid path/.test(badPath.error || ""), badPath.error);

  /* CAS + package registry over the authenticated socket */
  const b = openNode({ url: base, nodeId: "test-buyer-" + crypto.randomBytes(4).toString("hex"), ...keyB });
  await b.ready;
  check("second node registers for package tests", !!b.welcome && /^[a-z2-7]{56}\.onion$/.test(b.onion), b.onion);

  /* peer relay, presence and offline mailbox */
  const relayAId = "test-agent-" + crypto.randomBytes(4).toString("hex");
  const relayAKey = await makeKey();
  const relayA = openNode({ url: base, nodeId: relayAId, ...relayAKey, name: "Assistant", kind: "agent", capabilities: ["chat", "files"] });
  await relayA.ready;
  const relayBId = "test-relayb-" + crypto.randomBytes(4).toString("hex");
  const relayB = openNode({ url: base, nodeId: relayBId, ...(await makeKey()) });
  await relayB.ready;
  const subRes = await nodeRequest(relayB, { type: "peer-presence-sub", nodeIds: [relayAId, "bad id!", relayBId] });
  const subA = subRes.presence?.find((p) => p.nodeId === relayAId);
  check("peer-presence-sub reports online metadata and filters bad ids", subRes.ok === true && subA?.online === true && subA?.name === "Assistant" && subA?.kind === "agent" && subA?.capabilities?.includes("files") && subRes.presence?.length === 2, JSON.stringify(subRes.presence));
  const selfSub = subRes.presence?.find((p) => p.nodeId === relayBId);
  check("peer-presence-sub includes requester presence", selfSub?.online === true);

  const onlineSend = await nodeRequest(relayB, { type: "peer-send", to: relayAId, frame: { seq: 1, text: "hi" } });
  const onlineFrame = await waitForPeerFrame(relayA, (f) => f.frame?.seq === 1);
  check("peer-send delivers frames online with sender identity", onlineSend.ok === true && onlineSend.delivered === true && onlineFrame?.from === relayBId && onlineFrame?.frame?.text === "hi", JSON.stringify(onlineSend));

  const presenceOffline = waitForPresence(relayB, (p) => p.nodeId === relayAId && p.online === false);
  relayA.ws.close();
  const offlineEvt = await presenceOffline;
  check("peer presence notifies subscribers when a node disconnects", offlineEvt?.online === false, JSON.stringify(offlineEvt));

  const queuedSend = await nodeRequest(relayB, { type: "peer-send", to: relayAId, frame: { seq: 2, text: "queued" } });
  check("peer-send queues frames for an offline peer", queuedSend.ok === true && queuedSend.queued === true && queuedSend.delivered !== true, JSON.stringify(queuedSend));
  const presenceOnline = waitForPresence(relayB, (p) => p.nodeId === relayAId && p.online === true && p.at !== 0 && !relayB.presences.some((x) => x.nodeId === relayAId && x.online === true) );
  relayA.peerFrames.length = 0;
  const relayA2 = openNode({ url: base, nodeId: relayAId, ...relayAKey, name: "Assistant", kind: "agent", capabilities: ["chat", "files"] });
  await relayA2.ready;
  const queuedFrame = await waitForPeerFrame(relayA2, (f) => f.frame?.seq === 2);
  const onlineEvt = await waitForPresence(relayB, (p) => p.nodeId === relayAId && p.online === true && p.kind === "agent");
  check("queued mailbox frames are delivered after the peer reconnects", queuedFrame?.from === relayBId && queuedFrame?.frame?.text === "queued", JSON.stringify(queuedFrame));
  check("peer presence notifies subscribers when a node reconnects", onlineEvt?.online === true && onlineEvt?.kind === "agent", JSON.stringify(onlineEvt));

  const selfSend = await nodeRequest(relayB, { type: "peer-send", to: relayBId, frame: { seq: 3 } });
  check("peer-send rejects sending to yourself", selfSend.ok === false && /yourself/i.test(selfSend.error || ""), selfSend.error);
  const badPeer = await nodeRequest(relayB, { type: "peer-send", to: "bad id!", frame: { seq: 3 } });
  check("peer-send rejects an invalid peer id", badPeer.ok === false && /invalid peer id/i.test(badPeer.error || ""), badPeer.error);
  const arrayFrame = await nodeRequest(relayB, { type: "peer-send", to: relayAId, frame: [] });
  check("peer-send rejects non-object frames", arrayFrame.ok === false && /must be an object/i.test(arrayFrame.error || ""), arrayFrame.error);
  const bigFrame = await nodeRequest(relayB, { type: "peer-send", to: relayAId, frame: { pad: "x".repeat(600 * 1024) } });
  check("peer-send rejects oversized frames", bigFrame.ok === false && /too large/i.test(bigFrame.error || ""), bigFrame.error);
  relayA2.ws.close();
  relayB.ws.close();
  await sleep(150);

  /* wallet identity, USDC entry and neutral economy */
  const walletA0 = await nodeRequest(a, { type: "wallet-get" });
  check("wallet-get exposes device-bound zero balance and pricing", walletA0.ok === true && walletA0.wallet?.nodeId === nodeId && walletA0.wallet?.balanceMicros === 0 && /^mesh[1-9A-HJ-NP-Za-km-z]+$/.test(walletA0.wallet?.address || "") && walletA0.config?.meshPerUsdc === 100 && walletA0.config?.deposit?.enabled === true && walletA0.config?.withdraw?.enabled === true && walletA0.config?.pricing?.casStorePerMbMicros === 10000 && walletA0.config?.pricing?.platformFeeBps === 1000, JSON.stringify({ address: walletA0.wallet?.address, config: walletA0.config }));
  const depQuoteA = await nodeRequest(a, { type: "wallet-deposit-intent", usdcMicros: 100_000_000 });
  check("deposit intent returns a Solana memo reference and MESH conversion", depQuoteA.ok === true && depQuoteA.intent?.usdcMicros === 100_000_000 && depQuoteA.intent?.meshMicros === 10_000_000_000 && /^lenslite:deposit:/.test(depQuoteA.intent?.memo || "") && depQuoteA.intent?.treasury === treasury && depQuoteA.intent?.usdcMint === usdcMint, JSON.stringify(depQuoteA.intent));
  const depSigA = registerDepositTx(depQuoteA.intent, 100_000_000);
  const depWrongNode = await nodeRequest(b, { type: "wallet-deposit-verify", quoteId: depQuoteA.intent.quoteId, signature: depSigA });
  check("deposit quote cannot be claimed by another node", depWrongNode.ok === false && /another node/i.test(depWrongNode.error || ""), depWrongNode.error);
  const depShortQuote = await nodeRequest(a, { type: "wallet-deposit-intent", usdcMicros: 5_000_000 });
  const depShortSig = registerDepositTx(depShortQuote.intent, 1_000_000);
  const depShort = await nodeRequest(a, { type: "wallet-deposit-verify", quoteId: depShortQuote.intent.quoteId, signature: depShortSig });
  check("deposit verification rejects underpayment", depShort.ok === false && /less than quoted/i.test(depShort.error || ""), depShort.error);
  const depVerifyA = await nodeRequest(a, { type: "wallet-deposit-verify", quoteId: depQuoteA.intent.quoteId, signature: depSigA });
  check("verified Solana USDC deposit credits non-refundable MESH", depVerifyA.ok === true && depVerifyA.wallet?.balanceMicros === 10_000_000_000 && depVerifyA.transaction?.kind === "deposit-usdc" && depVerifyA.transaction?.deltaMicros === 10_000_000_000 && depVerifyA.receivedUsdcMicros === 100_000_000, JSON.stringify(depVerifyA.transaction));
  const depReplay = await nodeRequest(a, { type: "wallet-deposit-verify", quoteId: depQuoteA.intent.quoteId, signature: depSigA });
  check("deposit quote cannot be replayed", depReplay.ok === false && /already credited/i.test(depReplay.error || ""), depReplay.error);
  const depUsedSigQuote = await nodeRequest(b, { type: "wallet-deposit-intent", usdcMicros: 1_000_000 });
  const depUsedSig = await nodeRequest(b, { type: "wallet-deposit-verify", quoteId: depUsedSigQuote.intent.quoteId, signature: depSigA });
  check("used Solana transaction signature is rejected", depUsedSig.ok === false && /already used/i.test(depUsedSig.error || ""), depUsedSig.error);
  const depNoMemoQuote = await nodeRequest(b, { type: "wallet-deposit-intent", usdcMicros: 1_000_000 });
  const noMemoSig = solanaSignature();
  solanaTxs.set(noMemoSig, fakeDepositTx("unrelated memo", 1_000_000));
  const depNoMemo = await nodeRequest(b, { type: "wallet-deposit-verify", quoteId: depNoMemoQuote.intent.quoteId, signature: noMemoSig });
  check("deposit verification requires the quote memo reference", depNoMemo.ok === false && /memo reference/i.test(depNoMemo.error || ""), depNoMemo.error);
  const fundB = await fundNode(b, 100_000_000);
  check("second node can buy in with USDC", fundB.verify.ok === true && fundB.verify.wallet?.balanceMicros === 10_000_000_000);

  const transferAtoB = await nodeRequest(a, { type: "wallet-transfer", to: b.welcome.nodeId, amountMesh: 50, memo: "coffee", transferId: "trf-test-1" });
  check("wallet-transfer debits sender, credits recipient and records ledger entries", transferAtoB.ok === true && transferAtoB.already === false && transferAtoB.wallet?.balanceMicros === 9_950_000_000 && transferAtoB.transaction?.kind === "transfer" && transferAtoB.transaction?.deltaMicros === -50_000_000 && transferAtoB.transaction?.memo === "coffee" && transferAtoB.recipient?.nodeId === b.welcome.nodeId, JSON.stringify(transferAtoB.transaction));
  const transferReplay = await nodeRequest(a, { type: "wallet-transfer", to: b.welcome.nodeId, amountMesh: 50, memo: "coffee", transferId: "trf-test-1" });
  check("wallet-transfer is idempotent by transferId", transferReplay.ok === true && transferReplay.already === true && transferReplay.wallet?.balanceMicros === 9_950_000_000 && transferReplay.transaction?.id === transferAtoB.transaction?.id, JSON.stringify(transferReplay.transaction));
  const selfTransfer = await nodeRequest(a, { type: "wallet-transfer", to: nodeId, amountMesh: 1 });
  check("wallet-transfer rejects self transfers", selfTransfer.ok === false && /yourself/i.test(selfTransfer.error || ""), selfTransfer.error);
  const badRecipientTransfer = await nodeRequest(a, { type: "wallet-transfer", to: "bad recipient!", amountMesh: 1 });
  check("wallet-transfer rejects unknown recipients", badRecipientTransfer.ok === false && /unknown MESH recipient/i.test(badRecipientTransfer.error || ""), badRecipientTransfer.error);
  const overdraftTransfer = await nodeRequest(a, { type: "wallet-transfer", to: b.welcome.nodeId, amountMesh: 1_000_000 });
  check("wallet-transfer rejects balance overdraw", overdraftTransfer.ok === false && /insufficient MESH/i.test(overdraftTransfer.error || ""), overdraftTransfer.error);
  const walletBafter = await nodeRequest(b, { type: "wallet-get" });
  check("recipient wallet reflects incoming transfer", walletBafter.ok === true && walletBafter.wallet?.balanceMicros === 10_050_000_000 && walletBafter.transactions?.some((t) => t.kind === "transfer" && t.deltaMicros === 50_000_000 && t.memo === "coffee"), JSON.stringify(walletBafter.wallet));
  const transferBtoA = await nodeRequest(b, { type: "wallet-transfer", to: nodeId, amountMesh: 50, memo: "refund", transferId: "trf-test-2" });
  check("wallet-transfer works in both directions", transferBtoA.ok === true && transferBtoA.wallet?.balanceMicros === 10_000_000_000 && transferBtoA.transaction?.deltaMicros === -50_000_000, JSON.stringify(transferBtoA.transaction));
  const walletAreset = await nodeRequest(a, { type: "wallet-get" });
  check("sender ledger includes inbound refund transfer", walletAreset.ok === true && walletAreset.wallet?.balanceMicros === 10_000_000_000 && walletAreset.transactions?.some((t) => t.kind === "transfer" && t.deltaMicros === 50_000_000 && t.memo === "refund"), JSON.stringify(walletAreset.wallet));

  /* time-credit witness role */
  const timeNodeId = "test-time-" + crypto.randomBytes(4).toString("hex");
  const timeNode = openNode({ url: base, nodeId: timeNodeId, ...(await makeKey()) });
  await timeNode.ready;
  const walletOther = solanaAddress();
  const walletBound = solanaAddress();
  const timeInfo0 = await nodeRequest(timeNode, { type: "time-witness-info" });
  check("time-witness-info advertises the generic witness role and configured serving provider", timeInfo0.ok === true && timeInfo0.role === "time-witness" && base58Decode(timeInfo0.pubkey)?.length === 32 && timeInfo0.provider === meshProvider && timeInfo0.programId === "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc" && timeInfo0.microsPerMs === 1_000_000 && timeInfo0.microsPerSymbol === 1_000_000 && timeInfo0.maxClaimMs === 60_000 && timeInfo0.minWitnesses === 1 && timeInfo0.bound === "", JSON.stringify(timeInfo0));
  const unboundSign = await nodeRequest(timeNode, { type: "time-witness-sign", message: Buffer.alloc(0).toString("base64") });
  check("time-witness-sign requires a bound wallet", unboundSign.ok === false && /bind a Solana wallet/i.test(unboundSign.error || ""), unboundSign.error);
  const badBind = await nodeRequest(timeNode, { type: "time-bind", solPub: "not-a-wallet" });
  check("time-bind rejects invalid Solana addresses", badBind.ok === false && /invalid Solana wallet address/i.test(badBind.error || ""), badBind.error);
  const bindTime = await nodeRequest(timeNode, { type: "time-bind", solPub: walletBound });
  check("time-bind pins the device to a Solana wallet and returns the witness key", bindTime.ok === true && bindTime.solPub === walletBound && bindTime.witness === timeInfo0.pubkey, JSON.stringify(bindTime));
  const rebind = await nodeRequest(timeNode, { type: "time-bind", solPub: walletOther });
  check("time-bind rejects changing the wallet binding", rebind.ok === false && /already bound/i.test(rebind.error || ""), rebind.error);
  const timeInfo1 = await nodeRequest(timeNode, { type: "time-witness-info" });
  check("time-witness-info reports the bound wallet", timeInfo1.ok === true && timeInfo1.bound === walletBound && timeInfo1.pubkey === timeInfo0.pubkey);
  const peerWallet = await nodeRequest(a, { type: "time-peer-wallet", nodeId: timeNodeId });
  check("time-peer-wallet resolves a bound peer wallet for chat transfers", peerWallet.ok === true && peerWallet.nodeId === timeNodeId && peerWallet.solPub === walletBound, JSON.stringify(peerWallet));
  const unknownPeerWallet = await nodeRequest(a, { type: "time-peer-wallet", nodeId: "missing-" + crypto.randomBytes(4).toString("hex") });
  check("time-peer-wallet rejects unknown or unbound peers", unknownPeerWallet.ok === false && /not bound/i.test(unknownPeerWallet.error || ""), unknownPeerWallet.error);

  const meshClient = new MeshTimeClient();
  const makeClaim = (user, witness, claimedMs, blockFill = 1) => compileMessage({
    payer: user,
    instructions: [meshClient.claimUptimeInstruction({ user, claimedMs, witnesses: [witness] })],
    recentBlockhash: base58Encode(Buffer.alloc(32, blockFill)),
  });
  const wrongWallet = makeClaim(walletOther, timeInfo0.pubkey, 1000, 2);
  const wrongWalletRes = await nodeRequest(timeNode, { type: "time-witness-sign", message: Buffer.from(wrongWallet.message).toString("base64") });
  check("time-witness-sign rejects a claim for a different wallet", wrongWalletRes.ok === false && /does not match/i.test(wrongWalletRes.error || ""), wrongWalletRes.error);
  const wrongWitness = makeClaim(walletBound, solanaAddress(), 1000, 3);
  const wrongWitnessRes = await nodeRequest(timeNode, { type: "time-witness-sign", message: Buffer.from(wrongWitness.message).toString("base64") });
  check("time-witness-sign requires this witness account as a signer", wrongWitnessRes.ok === false && /include this witness as a signer/i.test(wrongWitnessRes.error || ""), wrongWitnessRes.error);
  const overMax = makeClaim(walletBound, timeInfo0.pubkey, 60_001, 4);
  const overMaxRes = await nodeRequest(timeNode, { type: "time-witness-sign", message: Buffer.from(overMax.message).toString("base64") });
  check("time-witness-sign enforces the program maximum claim", overMaxRes.ok === false && /exceeds program maximum/i.test(overMaxRes.error || ""), overMaxRes.error);

  await sleep(Math.max(0, 2250 - (Date.now() - timeNode.welcomeAt)));
  const claimOne = makeClaim(walletBound, timeInfo0.pubkey, 2000, 5);
  const claimOneBase64 = Buffer.from(claimOne.message).toString("base64");
  const signOne = await nodeRequest(timeNode, { type: "time-witness-sign", message: claimOneBase64 });
  const witnessPub = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), base58Decode(timeInfo0.pubkey)]),
    format: "der",
    type: "spki",
  });
  const sigOk = signOne.ok === true && signOne.pubkey === timeInfo0.pubkey && signOne.claimedMs === 2000 && typeof signOne.signature === "string" && crypto.verify(null, Buffer.from(claimOne.message), witnessPub, Buffer.from(signOne.signature, "base64"));
  check("time-witness-sign co-signs a valid claim for observed online time", sigOk, JSON.stringify({ ok: signOne.ok, error: signOne.error, claimedMs: signOne.claimedMs, observedMs: signOne.observedMs }));
  const replaySign = await nodeRequest(timeNode, { type: "time-witness-sign", message: claimOneBase64 });
  check("time-witness-sign reuses the cached signature for a replay", replaySign.ok === true && replaySign.reused === true && replaySign.signature === signOne.signature, JSON.stringify(replaySign));
  const overRemaining = makeClaim(walletBound, timeInfo0.pubkey, 1000, 6);
  const overRemainingRes = await nodeRequest(timeNode, { type: "time-witness-sign", message: Buffer.from(overRemaining.message).toString("base64") });
  check("time-witness-sign caps cumulative claims to observed connection time", overRemainingRes.ok === false && /remaining witnessed online time/i.test(overRemainingRes.error || ""), overRemainingRes.error);
  timeNode.ws.close();
  await sleep(100);

  const blob = Buffer.from("\\0asm-payload-" + crypto.randomBytes(12).toString("hex"));
  const digest = blake3Hex(blob);
  const put1 = await nodeRequest(a, { type: "cas-put", data: blob.toString("base64") });
  check("CAS put computes BLAKE3 digest and charges to store", put1.ok === true && put1.digest === digest && put1.size === blob.length && put1.existed === false && put1.feeMicros > 0, JSON.stringify({ digest: put1.digest, feeMicros: put1.feeMicros }));
  const put2 = await nodeRequest(a, { type: "cas-put", data: blob.toString("base64"), digest });
  check("CAS put is idempotent and does not re-charge existing blob", put2.ok === true && put2.existed === true && put2.digest === digest && put2.feeMicros === 0);
  const putBad = await nodeRequest(a, { type: "cas-put", data: blob.toString("base64"), digest: "0".repeat(64) });
  check("CAS put rejects a digest mismatch", putBad.ok === false && /digest mismatch/i.test(putBad.error || ""), putBad.error);
  const get = await nodeRequest(b, { type: "cas-get", digest });
  check("CAS get returns verified bytes to another node and charges to fetch", get.ok === true && Buffer.compare(Buffer.from(get.data, "base64"), blob) === 0 && get.digest === digest && get.feeMicros > 0, JSON.stringify({ feeMicros: get.feeMicros }));
  const getMissing = await nodeRequest(b, { type: "cas-get", digest: "f".repeat(64) });
  check("CAS get reports a missing blob", getMissing.ok === false && /not found/i.test(getMissing.error || ""), getMissing.error);
  const has = await nodeRequest(b, { type: "cas-has", digests: [digest, "0".repeat(64)] });
  check("CAS has reports present and absent digests", has.ok === true && has.present[digest] === true && has.present["0".repeat(64)] === false);

  const zero = openNode({ url: base, nodeId: "test-zero-" + crypto.randomBytes(4).toString("hex"), ...(await makeKey()) });
  await zero.ready;
  const zeroWallet = await nodeRequest(zero, { type: "wallet-get" });
  check("fresh device wallet starts empty", zeroWallet.ok === true && zeroWallet.wallet?.balanceMicros === 0);
  const zeroFetch = await nodeRequest(zero, { type: "cas-get", digest });
  check("CAS fetch is gated by wallet balance", zeroFetch.ok === false && /insufficient MESH/i.test(zeroFetch.error || ""), zeroFetch.error);
  const zeroPut = await nodeRequest(zero, { type: "cas-put", data: Buffer.from("unfunded-blob-" + crypto.randomBytes(8).toString("hex")).toString("base64") });
  check("CAS store is gated by wallet balance", zeroPut.ok === false && /insufficient MESH/i.test(zeroPut.error || ""), zeroPut.error);
  const zeroLease = await nodeRequest(zero, { type: "wallet-pod-lease", podId: "pod-zero", hours: 1 });
  check("pod lease is gated by wallet balance", zeroLease.ok === false && /insufficient MESH/i.test(zeroLease.error || ""), zeroLease.error);
  zero.ws.close();
  await sleep(100);

  const pkgMeta = { name: "zig-compiler", version: "1.0.0", digest, language: "zig", kind: "compiler", description: "Test Zig compiler package", entry: "main.zig", license: "MIT", price: { buy: 12.5, rentPerDay: 0.5 } };
  const pub = await nodeRequest(a, { type: "pkg-publish", package: pkgMeta });
  check("package publish stores metadata for a CAS digest", pub.ok === true && pub.package?.digest === digest && pub.package?.owner === nodeId && pub.package?.price?.buy === 12.5, JSON.stringify(pub.package?.name));
  const pubDup = await nodeRequest(b, { type: "pkg-publish", package: pkgMeta });
  check("package publish rejects a non-owner overwrite", pubDup.ok === false && /owned by another node/i.test(pubDup.error || ""), pubDup.error);
  const pubMissing = await nodeRequest(a, { type: "pkg-publish", package: { ...pkgMeta, name: "missing-blob", version: "1.0.0", digest: "0".repeat(64) } });
  check("package publish requires the blob in CAS", pubMissing.ok === false && /uploaded to CAS/i.test(pubMissing.error || ""), pubMissing.error);

  const pubFree = await nodeRequest(a, { type: "pkg-publish", package: { name: "free-kit", version: "1.0.0", digest, language: "c", kind: "library", description: "Free starter", price: { buy: 0, rentPerDay: 0 } } });
  check("free package publishes", pubFree.ok === true && pubFree.package?.price?.buy === 0);
  const pubV11 = await nodeRequest(a, { type: "pkg-publish", package: { ...pkgMeta, version: "1.1.0" } });
  check("second package version publishes", pubV11.ok === true && pubV11.package?.version === "1.1.0");

  const list = await nodeRequest(b, { type: "pkg-list" });
  check("package list returns published packages sorted", list.ok === true && list.packages?.length === 3 && list.packages[0].name === "free-kit" && list.packages.find((p) => p.name === "zig-compiler" && p.version === "1.1.0"), JSON.stringify(list.packages?.map((p) => p.name + "@" + p.version)));
  const listLang = await nodeRequest(b, { type: "pkg-list", language: "zig" });
  check("package list filters by language", listLang.ok === true && listLang.packages?.length === 2 && listLang.packages.every((p) => p.language === "zig"));
  const latest = await nodeRequest(b, { type: "pkg-get", name: "zig-compiler" });
  check("package get resolves the latest version", latest.ok === true && latest.package?.version === "1.1.0" && latest.blobAvailable === true);

  const installNoLic = await nodeRequest(b, { type: "pkg-install", name: "zig-compiler", version: "1.0.0" });
  check("install requires purchase or active rental", installNoLic.ok === false && /purchase or active rental/i.test(installNoLic.error || ""), installNoLic.error);
  const freeInstall = await nodeRequest(b, { type: "pkg-install", name: "free-kit", version: "1.0.0" });
  check("free package installs without a license", freeInstall.ok === true && freeInstall.free === true && Buffer.from(freeInstall.data, "base64").equals(blob));

  const buy = await nodeRequest(b, { type: "pkg-buy", name: "zig-compiler", version: "1.0.0" });
  check("package buy grants a perpetual entitlement and settles seller", buy.ok === true && buy.receipt?.kind === "buy" && buy.receipt?.price === 12.5 && buy.entitlement?.license === "buy" && buy.already === false && buy.receipt?.feeMicros === 1_250_000 && buy.receipt?.netMicros === 11_250_000 && buy.settlement?.transaction?.kind === "pkg-buy", JSON.stringify(buy.receipt));
  const buyAgain = await nodeRequest(b, { type: "pkg-buy", name: "zig-compiler", version: "1.0.0" });
  check("repeat buy returns the existing entitlement", buyAgain.ok === true && buyAgain.already === true && buyAgain.entitlement?.id === buy.entitlement?.id);
  const installBought = await nodeRequest(b, { type: "pkg-install", name: "zig-compiler", version: "1.0.0" });
  check("bought package installs with verified bytes and fetch charge", installBought.ok === true && installBought.data && Buffer.from(installBought.data, "base64").equals(blob) && blake3Hex(Buffer.from(installBought.data, "base64")) === digest && installBought.feeMicros > 0);

  const rent = await nodeRequest(b, { type: "pkg-rent", name: "zig-compiler", version: "1.1.0", days: 3 });
  check("package rent grants a time-limited entitlement and settles seller", rent.ok === true && rent.receipt?.kind === "rent" && rent.receipt?.price === 1.5 && rent.receipt?.days === 3 && rent.entitlement?.expiresAt - rent.entitlement?.purchasedAt === 3 * 86400000 && rent.receipt?.feeMicros === 150_000 && rent.receipt?.netMicros === 1_350_000, JSON.stringify(rent.receipt));
  const rent2 = await nodeRequest(b, { type: "pkg-rent", name: "zig-compiler", version: "1.1.0", days: 2 });
  check("rental renewal extends the expiry window", rent2.ok === true && rent2.entitlement?.expiresAt === rent.entitlement?.expiresAt + 2 * 86400000 && rent2.entitlement?.days === 5);
  const installRented = await nodeRequest(b, { type: "pkg-install", name: "zig-compiler", version: "1.1.0" });
  check("rented package installs", installRented.ok === true && installRented.entitlement?.license === "rent");
  const rents = await nodeRequest(b, { type: "pkg-entitlements" });
  check("entitlements list buy and active rent", rents.ok === true && rents.entitlements?.length === 2 && rents.entitlements.every((e) => e.active === true), JSON.stringify(rents.entitlements?.map((e) => e.license)));
  const unpubDenied = await nodeRequest(b, { type: "pkg-unpublish", name: "free-kit", version: "1.0.0" });
  check("only the owner can unpublish a package", unpubDenied.ok === false && /only the package owner/i.test(unpubDenied.error || ""), unpubDenied.error);
  const unpub = await nodeRequest(a, { type: "pkg-unpublish", name: "free-kit", version: "1.0.0" });
  check("owner unpublishes a package", unpub.ok === true);
  const gone = await nodeRequest(b, { type: "pkg-get", name: "free-kit", version: "1.0.0" });
  check("unpublished package is removed from the catalog", gone.ok === false && /not found/i.test(gone.error || ""), gone.error);
  const stats = await nodeRequest(b, { type: "cas-stats" });
  check("CAS stats report blobs, packages and licenses", stats.ok === true && stats.blobs === 1 && stats.packages === 2 && stats.licenses === 2 && stats.bytes === blob.length, JSON.stringify(stats));

  const walletA1 = await nodeRequest(a, { type: "wallet-get" });
  const walletB1 = await nodeRequest(b, { type: "wallet-get" });
  check("CAS and package settlement update both wallets", walletA1.ok === true && walletA1.wallet?.balanceMicros === 10_013_499_999 && walletB1.ok === true && walletB1.wallet?.balanceMicros === 9_984_999_996, JSON.stringify({ a: walletA1.wallet?.balanceMicros, b: walletB1.wallet?.balanceMicros }));
  check("wallet ledger lists deposits, sales, purchases, fetches and stores", walletA1.transactions?.some((t) => t.kind === "deposit-usdc" && t.deltaMicros === 10_000_000_000) && walletA1.transactions?.some((t) => t.kind === "pkg-buy" && t.deltaMicros === 11_250_000) && walletB1.transactions?.some((t) => t.kind === "pkg-rent" && t.deltaMicros === -1_500_000) && walletB1.transactions?.some((t) => t.kind === "cas-fetch" && t.deltaMicros < 0), JSON.stringify(walletA1.transactions?.map((t) => t.kind)));

  const wdAddr = solanaAddress();
  const wd = await nodeRequest(a, { type: "wallet-withdraw", address: wdAddr, amountMesh: 1 });
  check("withdraw debits MESH and queues USDC settlement with fee", wd.ok === true && wd.withdrawal?.status === "queued" && wd.withdrawal?.amountMeshMicros === 1_000_000 && wd.withdrawal?.feeMicros === 10_000 && wd.withdrawal?.netMeshMicros === 990_000 && wd.withdrawal?.usdcMicros === 9_900 && wd.wallet?.balanceMicros === 10_012_499_999, JSON.stringify(wd.withdrawal));
  const wdOver = await nodeRequest(a, { type: "wallet-withdraw", address: wdAddr, amountMesh: 1_000_000 });
  check("withdraw rejects balance overdraw", wdOver.ok === false && /insufficient MESH/i.test(wdOver.error || ""), wdOver.error);
  const wdBadAddr = await nodeRequest(a, { type: "wallet-withdraw", address: "not-a-solana-address", amountMesh: 1 });
  check("withdraw rejects invalid Solana address", wdBadAddr.ok === false && /invalid Solana withdrawal address/i.test(wdBadAddr.error || ""), wdBadAddr.error);
  const wdAdminDenied = await nodeRequest(b, { type: "wallet-admin-withdrawals", adminToken: "wrong" });
  check("admin withdrawal listing requires admin token", wdAdminDenied.ok === false && /admin authorization/i.test(wdAdminDenied.error || ""), wdAdminDenied.error);
  const wdList = await nodeRequest(b, { type: "wallet-admin-withdrawals", adminToken: ADMIN_TOKEN });
  check("admin can list queued withdrawals", wdList.ok === true && wdList.withdrawals?.some((w) => w.id === wd.withdrawal.id && w.status === "queued"));
  const settleSig = solanaSignature();
  const wdSettle = await nodeRequest(b, { type: "wallet-admin-settle", adminToken: ADMIN_TOKEN, withdrawalId: wd.withdrawal.id, txSignature: settleSig });
  check("admin can settle a withdrawal with a Solana payout signature", wdSettle.ok === true && wdSettle.already === false && wdSettle.withdrawal?.status === "paid" && wdSettle.withdrawal?.txSignature === settleSig);
  const wdSettleAgain = await nodeRequest(b, { type: "wallet-admin-settle", adminToken: ADMIN_TOKEN, withdrawalId: wd.withdrawal.id, txSignature: settleSig });
  check("admin settlement is idempotent", wdSettleAgain.ok === true && wdSettleAgain.already === true);

  const lease = await nodeRequest(b, { type: "wallet-pod-lease", podId: "pod-test-1", hours: 2 });
  check("pod lease meters runtime against MESH balance", lease.ok === true && lease.costMicros === 20_000 && lease.wallet?.balanceMicros === 9_984_979_996 && lease.lease?.hours === 2 && lease.transaction?.kind === "pod-lease" && lease.lease?.expiresAt > Date.now() + 7_000_000, JSON.stringify(lease.lease));
  const leaseGet = await nodeRequest(b, { type: "wallet-pod-lease-get", podId: "pod-test-1" });
  check("pod lease can be queried for gating", leaseGet.ok === true && leaseGet.lease?.active === true && leaseGet.lease?.hours === 2);
  b.ws.close();
  await sleep(100);

  /* optional signed mesh DNS record directory role */
  const dnsOwner = await makeKey();
  const dnsNext = await makeKey();
  const dnsName = "web.default.dnsalpha.mesh";
  const dnsOnion = "b".repeat(56) + ".onion";
  const dnsService = { service: "web", namespace: "default", nodeId: "dnsalpha", onion: dnsOnion, path: "/v1", port: 80 };
  const dns1 = await makeDnsRecord(dnsOwner, { name: dnsName, seq: 5, services: [dnsService] });
  const dnsTampered = { ...dns1, services: [{ ...dnsService, path: "/evil" }] };
  const dnsTamperedRes = await nodeRequest(a, { type: "dns-publish", record: dnsTampered });
  check("dns-publish rejects tampered signatures", dnsTamperedRes.ok === false && /signature/i.test(dnsTamperedRes.error || ""), dnsTamperedRes.error);
  const dnsPub1 = await nodeRequest(a, { type: "dns-publish", record: dns1 });
  check("dns-publish stores a signed record", dnsPub1.ok === true && dnsPub1.name === dnsName && dnsPub1.seq === 5 && dnsPub1.already === false, JSON.stringify(dnsPub1));
  const dnsQuery1 = await nodeRequest(a, { type: "dns-query", name: dnsName });
  check("dns-query returns the signed record for client-side verification", dnsQuery1.ok === true && dnsQuery1.records?.length === 1 && dnsQuery1.records[0].owner === dnsOwner.pub && dnsQuery1.records[0].services[0].path === "/v1" && dnsQuery1.authoritative === false, JSON.stringify(dnsQuery1));
  const dnsConflict = await makeDnsRecord(dnsOwner, { name: dnsName, seq: 5, services: [{ ...dnsService, path: "/conflict" }] });
  const dnsConflictRes = await nodeRequest(a, { type: "dns-publish", record: dnsConflict });
  check("dns-publish rejects conflicting records at the same sequence", dnsConflictRes.ok === false && /conflicting/i.test(dnsConflictRes.error || ""), dnsConflictRes.error);
  const dnsRollback = await makeDnsRecord(dnsOwner, { name: dnsName, seq: 4, services: [dnsService] });
  const dnsRollbackRes = await nodeRequest(a, { type: "dns-publish", record: dnsRollback });
  check("dns-publish rejects sequence rollback", dnsRollbackRes.ok === false && /rollback/i.test(dnsRollbackRes.error || ""), dnsRollbackRes.error);
  const dns2 = await makeDnsRecord(dnsOwner, { name: dnsName, seq: 6, services: [{ ...dnsService, path: "/v2" }] });
  const dnsPub2 = await nodeRequest(a, { type: "dns-publish", record: dns2 });
  const dnsQuery2 = await nodeRequest(a, { type: "dns-query", name: dnsName });
  check("dns-publish updates to a newer sequence", dnsPub2.ok === true && dnsPub2.seq === 6 && dnsQuery2.records?.[0]?.seq === 6 && dnsQuery2.records[0].services[0].path === "/v2", JSON.stringify(dnsQuery2));
  const dnsRot = await makeDnsRotationRecord(dnsOwner, dnsNext, { name: dnsName, seq: 7, services: [{ ...dnsService, path: "/v3" }] });
  const dnsRotRes = await nodeRequest(a, { type: "dns-publish", record: dnsRot });
  const dnsQueryRot = await nodeRequest(a, { type: "dns-query", name: dnsName });
  check("dns-publish accepts key rotation with a proof from the previous owner", dnsRotRes.ok === true && dnsQueryRot.records?.[0]?.owner === dnsNext.pub && dnsQueryRot.records[0].seq === 7, JSON.stringify(dnsRotRes));
  const dnsOldOwner = await makeDnsRecord(dnsOwner, { name: dnsName, seq: 8, services: [dnsService] });
  const dnsOldOwnerRes = await nodeRequest(a, { type: "dns-publish", record: dnsOldOwner });
  check("dns-publish rejects owner changes without a rotation proof", dnsOldOwnerRes.ok === false && /owner changed/i.test(dnsOldOwnerRes.error || ""), dnsOldOwnerRes.error);
  const dnsRevoked = await makeDnsRecord(dnsNext, { name: dnsName, seq: 9, revoked: true, services: [] });
  const dnsRevokedRes = await nodeRequest(a, { type: "dns-publish", record: dnsRevoked });
  const dnsQueryRevoked = await nodeRequest(a, { type: "dns-query", name: dnsName });
  check("dns-publish records revocation and dns-query serves it for client-side eviction", dnsRevokedRes.ok === true && dnsRevokedRes.seq === 9 && dnsQueryRevoked.ok === true && dnsQueryRevoked.records?.length === 1 && dnsQueryRevoked.records[0].revoked === true, JSON.stringify(dnsQueryRevoked));
  const dnsResurrect = await makeDnsRecord(dnsNext, { name: dnsName, seq: 10, services: [dnsService] });
  const dnsResurrectRes = await nodeRequest(a, { type: "dns-publish", record: dnsResurrect });
  check("dns-publish rejects reviving a revoked name", dnsResurrectRes.ok === false && /revoked/i.test(dnsResurrectRes.error || ""), dnsResurrectRes.error);
  const dnsBadQuery = await nodeRequest(a, { type: "dns-query", name: "bad name!" });
  check("dns-query rejects invalid names", dnsBadQuery.ok === false && /invalid DNS name/i.test(dnsBadQuery.error || ""), dnsBadQuery.error);

  /* optional signed reach / overlay endpoint directory role */
  const reachOwner = await makeKey();
  const reachNext = await makeKey();
  const reachNode = "reachalpha1";
  const reachName = reachNode + ".reach.mesh";
  const reach1 = await makeReachRecord(reachOwner, {
    nodeId: reachNode,
    seq: 5,
    endpoints: [
      { kind: "email", value: "alice@example.com", reach: "shared", capabilities: ["chat"] },
      { kind: "ip4", value: "203.0.113.5", port: 7443, reach: "public", capabilities: ["relay"] },
      { kind: "onion", value: "c".repeat(56) + ".onion", reach: "public", capabilities: ["chat"] },
    ],
  });
  const reachTampered = { ...reach1, endpoints: reach1.endpoints.map((ep) => ep.kind === "email" ? { ...ep, value: "mallory@example.com" } : ep) };
  const reachTamperedRes = await nodeRequest(a, { type: "reach-publish", record: reachTampered });
  check("reach-publish rejects tampered signatures", reachTamperedRes.ok === false && /signature/i.test(reachTamperedRes.error || ""), reachTamperedRes.error);
  const reachPrivate = await makeReachRecord(reachOwner, { nodeId: reachNode, seq: 5, endpoints: [{ kind: "email", value: "alice@example.com", reach: "private" }] });
  const reachPrivateRes = await nodeRequest(a, { type: "reach-publish", record: reachPrivate });
  check("reach-publish rejects private endpoints", reachPrivateRes.ok === false && /private/i.test(reachPrivateRes.error || ""), reachPrivateRes.error);
  const reachPub1 = await nodeRequest(a, { type: "reach-publish", record: reach1 });
  check("reach-publish stores a signed record relayed by any node without adopting its session identity", reachPub1.ok === true && reachPub1.name === reachName && reachPub1.seq === 5 && reachPub1.already === false, JSON.stringify(reachPub1));
  const reachQuery1 = await nodeRequest(a, { type: "reach-query", nodeId: reachNode });
  check("reach-query returns the signed reach record for client-side verification", reachQuery1.ok === true && reachQuery1.records?.length === 1 && reachQuery1.records[0].owner === reachOwner.pub && reachQuery1.records[0].owner !== keyA.pub && reachQuery1.records[0].endpoints?.length === 3 && reachQuery1.records[0].endpoints.some((ep) => ep.kind === "ip4" && ep.port === 7443 && ep.reach === "public") && reachQuery1.records[0].endpoints.every((ep) => ep.reach !== "private"), JSON.stringify(reachQuery1));
  const reachConflict = await makeReachRecord(reachOwner, { nodeId: reachNode, seq: 5, endpoints: [{ kind: "email", value: "other@example.com", reach: "shared" }] });
  const reachConflictRes = await nodeRequest(a, { type: "reach-publish", record: reachConflict });
  check("reach-publish rejects conflicting records at the same sequence", reachConflictRes.ok === false && /conflicting/i.test(reachConflictRes.error || ""), reachConflictRes.error);
  const reachRollback = await makeReachRecord(reachOwner, { nodeId: reachNode, seq: 4, endpoints: [{ kind: "email", value: "alice@example.com", reach: "shared" }] });
  const reachRollbackRes = await nodeRequest(a, { type: "reach-publish", record: reachRollback });
  check("reach-publish rejects sequence rollback", reachRollbackRes.ok === false && /rollback/i.test(reachRollbackRes.error || ""), reachRollbackRes.error);
  const reach2 = await makeReachRecord(reachOwner, {
    nodeId: reachNode,
    seq: 6,
    endpoints: [
      { kind: "email", value: "alice@example.com", reach: "shared", capabilities: ["chat"] },
      { kind: "node", value: reachNode, reach: "shared", capabilities: ["chat"] },
    ],
  });
  const reachPub2 = await nodeRequest(a, { type: "reach-publish", record: reach2 });
  const reachQuery2 = await nodeRequest(a, { type: "reach-query", name: reachName });
  check("reach-publish updates to a newer sequence", reachPub2.ok === true && reachPub2.seq === 6 && reachQuery2.records?.[0]?.seq === 6 && reachQuery2.records[0].endpoints?.length === 2, JSON.stringify(reachQuery2));
  const reachRot = await makeReachRotationRecord(reachOwner, reachNext, { nodeId: reachNode, seq: 7, endpoints: [{ kind: "node", value: reachNode, reach: "shared" }] });
  const reachRotRes = await nodeRequest(a, { type: "reach-publish", record: reachRot });
  const reachQueryRot = await nodeRequest(a, { type: "reach-query", nodeId: reachNode });
  check("reach-publish accepts key rotation with a proof from the previous owner", reachRotRes.ok === true && reachQueryRot.records?.[0]?.owner === reachNext.pub && reachQueryRot.records[0].seq === 7, JSON.stringify(reachRotRes));
  const reachOldOwner = await makeReachRecord(reachOwner, { nodeId: reachNode, seq: 8, endpoints: [{ kind: "node", value: reachNode, reach: "shared" }] });
  const reachOldOwnerRes = await nodeRequest(a, { type: "reach-publish", record: reachOldOwner });
  check("reach-publish rejects owner changes without a rotation proof", reachOldOwnerRes.ok === false && /owner changed/i.test(reachOldOwnerRes.error || ""), reachOldOwnerRes.error);
  const reachRevoked = await makeReachRecord(reachNext, { nodeId: reachNode, seq: 9, revoked: true, endpoints: [] });
  const reachRevokedRes = await nodeRequest(a, { type: "reach-publish", record: reachRevoked });
  const reachQueryRevoked = await nodeRequest(a, { type: "reach-query", nodeId: reachNode });
  check("reach-publish records revocation and reach-query serves it for client-side eviction", reachRevokedRes.ok === true && reachRevokedRes.seq === 9 && reachQueryRevoked.ok === true && reachQueryRevoked.records?.length === 1 && reachQueryRevoked.records[0].revoked === true, JSON.stringify(reachQueryRevoked));
  const reachResurrect = await makeReachRecord(reachNext, { nodeId: reachNode, seq: 10, endpoints: [{ kind: "node", value: reachNode, reach: "shared" }] });
  const reachResurrectRes = await nodeRequest(a, { type: "reach-publish", record: reachResurrect });
  check("reach-publish rejects reviving a revoked reach name", reachResurrectRes.ok === false && /revoked/i.test(reachResurrectRes.error || ""), reachResurrectRes.error);
  const reachBadQuery = await nodeRequest(a, { type: "reach-query", name: "bad name!" });
  check("reach-query rejects invalid names", reachBadQuery.ok === false && /invalid/i.test(reachBadQuery.error || ""), reachBadQuery.error);
  const reachMissing = await nodeRequest(a, { type: "reach-query", nodeId: "missingnode" });
  check("reach-query reports missing records without fabricating authority", reachMissing.ok === true && reachMissing.records?.length === 0 && reachMissing.authoritative === false, JSON.stringify(reachMissing));

  /* optional federated telephony provider role */
  const telInfo = await signedTelRequest(a, keyA, { type: "tel-info" });
  check("tel-info advertises provider role, prefixes and signed provider record", telInfo.ok === true && telInfo.role === "telephony-provider" && telInfo.providerId === "acme-tel" && telInfo.prefixes?.includes("+1555123") && telInfo.capabilities?.includes("voice") && telInfo.poolSize === 2 && telInfo.available === 2 && telInfo.providerRecord?.name === "acme-tel.provider.tel.mesh" && /^[A-Za-z0-9_-]{80,120}$/.test(telInfo.pubkey || ""), JSON.stringify(telInfo));
  const telAlloc1 = await signedTelRequest(a, keyA, { type: "tel-allocate", capabilities: ["voice", "sms"] });
  check("tel-allocate leases a number with a provider-signed allocation proof", telAlloc1.ok === true && telAlloc1.already === false && telAlloc1.number === "+15551230001" && telAlloc1.allocation?.owner === keyA.pub && telAlloc1.allocation?.nodeId === nodeId && telAlloc1.allocation?.providerId === "acme-tel" && telAlloc1.allocation?.providerKey === telInfo.pubkey && typeof telAlloc1.allocation?.signature === "string" && telAlloc1.providerRecord?.owner === telInfo.pubkey, JSON.stringify(telAlloc1));
  const telAllocAgain = await signedTelRequest(a, keyA, { type: "tel-allocate" });
  check("tel-allocate is idempotent for an already allocated device", telAllocAgain.ok === true && telAllocAgain.already === true && telAllocAgain.number === "+15551230001");
  const telUnsigned = await nodeRequest(a, { type: "tel-allocate" });
  check("tel requests require an explicit owner key and signature", telUnsigned.ok === false && /owner public key|signature/i.test(telUnsigned.error || ""), telUnsigned.error);
  const telBadSigBase = { type: "tel-release", owner: keyA.pub, issuedAt: Date.now() };
  const telBadSig = await nodeRequest(a, { ...telBadSigBase, signature: "A".repeat(86) });
  check("tel requests reject invalid signatures", telBadSig.ok === false && /signature/i.test(telBadSig.error || ""), telBadSig.error);
  const telStaleBase = { type: "tel-query", number: "+15551230001", owner: keyA.pub, issuedAt: Date.now() - 10 * 60 * 1000 };
  const telStale = await nodeRequest(a, { ...telStaleBase, signature: await signDns(keyA.key, telRequestSigningString(telStaleBase)) });
  check("tel requests reject stale requests", telStale.ok === false && /stale/i.test(telStale.error || ""), telStale.error);
  const replayBase = { type: "tel-query", number: "+15551230001", owner: keyA.pub, issuedAt: Date.now() };
  const replayPayload = { ...replayBase, signature: await signDns(keyA.key, telRequestSigningString(replayBase)) };
  const replay1 = await nodeRequest(a, replayPayload);
  const replay2 = await nodeRequest(a, replayPayload);
  check("tel requests reject replayed signatures", replay1.ok === true && replay2.ok === false && /replay/i.test(replay2.error || ""), JSON.stringify({ replay1, replay2 }));
  const telRecord1 = await makeTelNumberRecord(keyA, { number: "+15551230001", providerId: "acme-tel", providerKey: telInfo.pubkey, capabilities: ["voice", "sms"], routes: [{ nodeId }], allocation: telAlloc1.allocation, seq: 5 });
  const telTampered = { ...telRecord1, routes: [{ nodeId: "evil-node" }] };
  const telTamperedRes = await signedTelRequest(a, keyA, { type: "tel-publish", record: telTampered });
  check("tel-publish rejects tampered number signatures", telTamperedRes.ok === false && /signature/i.test(telTamperedRes.error || ""), telTamperedRes.error);
  const telWrongOwner = await makeTelNumberRecord(keyB, { number: "+15551230001", providerId: "acme-tel", providerKey: telInfo.pubkey, capabilities: ["voice"], routes: [{ nodeId }], allocation: telAlloc1.allocation, seq: 5 });
  const telWrongOwnerRes = await signedTelRequest(a, keyA, { type: "tel-publish", record: telWrongOwner });
  check("tel-publish rejects a number record that does not match the allocation owner", telWrongOwnerRes.ok === false && /allocation does not match/i.test(telWrongOwnerRes.error || ""), telWrongOwnerRes.error);
  const telPub1 = await signedTelRequest(a, keyA, { type: "tel-publish", record: telRecord1 });
  check("tel-publish stores a signed number record with its allocation proof", telPub1.ok === true && telPub1.name === "15551230001.tel.mesh" && telPub1.seq === 5 && telPub1.already === false, JSON.stringify(telPub1));
  const telQuery1 = await signedTelRequest(a, keyA, { type: "tel-query", number: "+15551230001" });
  check("tel-query returns signed number records for client verification", telQuery1.ok === true && telQuery1.records?.length === 1 && telQuery1.records[0].owner === keyA.pub && telQuery1.records[0].allocation?.number === "+15551230001" && telQuery1.records[0].routes?.[0]?.nodeId === nodeId, JSON.stringify(telQuery1));
  const telConflict = await makeTelNumberRecord(keyA, { number: "+15551230001", providerId: "acme-tel", providerKey: telInfo.pubkey, capabilities: ["voice"], routes: [{ nodeId: "other-node" }], allocation: telAlloc1.allocation, seq: 5 });
  const telConflictRes = await signedTelRequest(a, keyA, { type: "tel-publish", record: telConflict });
  check("tel-publish rejects conflicting number records at the same sequence", telConflictRes.ok === false && /conflicting/i.test(telConflictRes.error || ""), telConflictRes.error);
  const telRollback = await makeTelNumberRecord(keyA, { number: "+15551230001", providerId: "acme-tel", providerKey: telInfo.pubkey, capabilities: ["voice"], routes: [{ nodeId }], allocation: telAlloc1.allocation, seq: 4 });
  const telRollbackRes = await signedTelRequest(a, keyA, { type: "tel-publish", record: telRollback });
  check("tel-publish rejects number record sequence rollback", telRollbackRes.ok === false && /rollback/i.test(telRollbackRes.error || ""), telRollbackRes.error);
  const telRecord2 = await makeTelNumberRecord(keyA, { number: "+15551230001", providerId: "acme-tel", providerKey: telInfo.pubkey, capabilities: ["voice"], routes: [{ nodeId, priority: 10 }], allocation: telAlloc1.allocation, seq: 6 });
  const telPub2 = await signedTelRequest(a, keyA, { type: "tel-publish", record: telRecord2 });
  check("tel-publish accepts a newer number record sequence", telPub2.ok === true && telPub2.seq === 6, JSON.stringify(telPub2));
  const telProviderBad = await signedTelRequest(a, keyA, { type: "tel-publish", record: { ...telInfo.providerRecord, prefixes: ["+1999"] } });
  check("tel-publish rejects tampered provider records", telProviderBad.ok === false && /signature/i.test(telProviderBad.error || ""), telProviderBad.error);

  /* inbound PSTN call via the mock adapter -> signed number route -> peer frame */
  const telIncoming = await signedTelRequest(a, keyA, { type: "tel-mock-incoming", callId: "call_in_1", from: "+15559990000", to: "+15551230001", sdp: "v=0 mock-offer" });
  const telOfferFrame = await waitForPeerFrame(a, (f) => f.frame?.kind === "tel" && f.frame?.type === "offer" && f.frame?.callId === "call_in_1");
  check("mock PSTN inbound call is routed to the number owner as a telephony peer frame", telIncoming.ok === true && telIncoming.callId === "call_in_1" && telIncoming.targetNodeId === nodeId && telIncoming.delivered === true && telOfferFrame?.from === "acme-tel" && telOfferFrame?.frame?.from === "+15559990000" && telOfferFrame?.frame?.to === "+15551230001" && telOfferFrame?.frame?.sdp === "v=0 mock-offer", JSON.stringify({ telIncoming, frame: telOfferFrame?.frame }));
  const telFrameSigned = telOfferFrame?.frame && telOfferFrame.frame.owner === telInfo.pubkey && typeof telOfferFrame.frame.signature === "string" && await verifyTestSig(telOfferFrame.frame.owner, telCallSignalSigningString(telOfferFrame.frame), telOfferFrame.frame.signature);
  check("inbound call peer frames carry a provider signature over the signal", telFrameSigned === true, JSON.stringify(telOfferFrame?.frame));
  const telAnswer = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_1", signal: "answer", sdp: "v=0 mock-answer" });
  check("tel-call-signal answers an inbound call and records answer time", telAnswer.ok === true && telAnswer.state === "active" && telAnswer.answeredAt > 0, JSON.stringify(telAnswer));
  const telHold = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_1", signal: "hold" });
  const telResume = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_1", signal: "resume" });
  const telHangup = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_1", signal: "hangup", reason: "done" });
  check("call signaling supports hold, resume and hangup transitions", telHold.ok === true && telHold.state === "held" && telResume.ok === true && telResume.state === "active" && telHangup.ok === true && telHangup.state === "ended" && telHangup.reason === "hangup", JSON.stringify({ telHold, telResume, telHangup }));
  const telAfterEnd = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_1", signal: "resume" });
  check("ended calls reject further signaling", telAfterEnd.ok === false && /already ended/i.test(telAfterEnd.error || ""), telAfterEnd.error);
  const telIncoming2 = await signedTelRequest(a, keyA, { type: "tel-mock-incoming", callId: "call_in_2", from: "+15559990001", to: "+15551230001" });
  const telOtherKey = await makeKey();
  const telOther = openNode({ url: base, nodeId: "test-tel-other-" + crypto.randomBytes(4).toString("hex"), ...telOtherKey });
  await telOther.ready;
  const telRelayed = await signedTelRequest(telOther, keyA, { type: "tel-query", number: "+15551230001" });
  check("a middleman session can relay a signed request without becoming its identity", telRelayed.ok === true && telRelayed.records?.[0]?.owner === keyA.pub, JSON.stringify(telRelayed));
  const telHijack = await signedTelRequest(telOther, telOtherKey, { type: "tel-call-signal", callId: "call_in_2", signal: "answer" });
  check("another device cannot signal someone else's call", telIncoming2.ok === true && telHijack.ok === false && /does not belong/i.test(telHijack.error || ""), telHijack.error);
  const telReject = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_in_2", signal: "reject" });
  check("inbound calls can be rejected while ringing", telReject.ok === true && telReject.state === "ended" && telReject.reason === "rejected", JSON.stringify(telReject));

  /* outbound PSTN call through the mock adapter boundary */
  const telStart = await signedTelRequest(a, keyA, { type: "tel-call-start", callId: "call_out_1", providerId: "acme-tel", from: "+15551230001", to: "+15559998888", sdp: "v=0 outbound-offer" });
  check("tel-call-start hands an outbound call to the configured PSTN adapter", telStart.ok === true && telStart.state === "ringing" && telStart.adapter === "mock" && /Vision Mock PSTN/.test(telStart.answerSdp || ""), JSON.stringify(telStart));
  const telStartDup = await signedTelRequest(a, keyA, { type: "tel-call-start", callId: "call_out_1", from: "+15551230001", to: "+15559998888", sdp: "v=0" });
  check("duplicate outbound call ids are rejected", telStartDup.ok === false && /already exists/i.test(telStartDup.error || ""), telStartDup.error);
  const telBadFrom = await signedTelRequest(a, keyA, { type: "tel-call-start", callId: "call_out_bad", from: "+15551239999", to: "+15559998888", sdp: "v=0" });
  check("outbound calls reject unallocated caller ids", telBadFrom.ok === false && /not allocated/i.test(telBadFrom.error || ""), telBadFrom.error);
  const telOutAnswer = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_out_1", signal: "answer", sdp: "v=0 answer" });
  const telOutIce = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_out_1", signal: "ice", candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host" } });
  const telOutEnd = await signedTelRequest(a, keyA, { type: "tel-call-signal", callId: "call_out_1", signal: "hangup" });
  check("outbound call accepts answer, ICE and hangup signaling", telOutAnswer.ok === true && telOutAnswer.state === "active" && telOutIce.ok === true && telOutIce.state === "active" && telOutEnd.ok === true && telOutEnd.state === "ended", JSON.stringify({ telOutAnswer, telOutIce, telOutEnd }));
  const telOtherAlloc = await signedTelRequest(telOther, telOtherKey, { type: "tel-allocate" });
  const telOtherRelease = await signedTelRequest(telOther, telOtherKey, { type: "tel-release" });
  const telOtherRelease2 = await signedTelRequest(telOther, telOtherKey, { type: "tel-release" });
  check("allocated numbers can be released by their owning device only", telOtherAlloc.ok === true && telOtherAlloc.number === "+15551230002" && telOtherRelease.ok === true && telOtherRelease.released === "+15551230002" && telOtherRelease2.ok === false && /no active telephony allocation/i.test(telOtherRelease2.error || ""), JSON.stringify({ telOtherAlloc, telOtherRelease, telOtherRelease2 }));

  /* optional signed exchange relay (store-and-forward only, no ledger) */
  const exOffer1 = await makeExchangeOffer(keyA, { memo: "gpu for time" });
  const exTampered = { ...exOffer1, want: { token: "MESH", amount: 1 } };
  const exTamperedRes = await nodeRequest(a, { type: "exchange-publish", record: exTampered });
  check("exchange-publish rejects tampered signed offers", exTamperedRes.ok === false && /signature/i.test(exTamperedRes.error || ""), exTamperedRes.error);
  const exOfferPub = await nodeRequest(a, { type: "exchange-publish", record: exOffer1 });
  check("exchange-publish stores a signed resource offer for relay", exOfferPub.ok === true && exOfferPub.kind === "offer" && exOfferPub.already === false, JSON.stringify(exOfferPub));
  const exQuery1 = await nodeRequest(a, { type: "exchange-query" });
  check("exchange-query returns signed offers without claiming authority", exQuery1.ok === true && exQuery1.authoritative === false && exQuery1.offers?.some((o) => o.id === exOffer1.id && o.owner === keyA.pub && o.give.token === "GPU" && o.want.token === "MESH"), JSON.stringify(exQuery1));
  const exOfferConflict = await makeExchangeOffer(keyA, { id: exOffer1.id, want: { token: "MESH", amount: 2 } });
  const exConflictRes = await nodeRequest(a, { type: "exchange-publish", record: exOfferConflict });
  check("exchange-publish rejects conflicting offers with the same id", exConflictRes.ok === false && /conflicting/i.test(exConflictRes.error || ""), exConflictRes.error);
  const exWrongCancel = await makeExchangeCancel(keyB, exOffer1.id);
  const exWrongCancelRes = await nodeRequest(a, { type: "exchange-publish", record: exWrongCancel });
  check("exchange-publish rejects a cancellation signed by a different owner", exWrongCancelRes.ok === false && /owner/i.test(exWrongCancelRes.error || ""), exWrongCancelRes.error);
  const exCancel = await makeExchangeCancel(keyA, exOffer1.id, Date.now() + 1000);
  const exCancelPub = await nodeRequest(a, { type: "exchange-publish", record: exCancel });
  const exQueryCancelled = await nodeRequest(a, { type: "exchange-query" });
  check("exchange-publish records cancellations and query serves them for client eviction", exCancelPub.ok === true && exCancelPub.kind === "offer-cancel" && !exQueryCancelled.offers?.some((o) => o.id === exOffer1.id) && exQueryCancelled.cancels?.some((c) => c.offerId === exOffer1.id && c.owner === keyA.pub), JSON.stringify(exQueryCancelled));
  const exCancelRollback = await makeExchangeCancel(keyA, exOffer1.id, exCancel.at - 500);
  const exCancelRollbackRes = await nodeRequest(a, { type: "exchange-publish", record: exCancelRollback });
  check("exchange-publish rejects cancellation rollback", exCancelRollbackRes.ok === false && /rollback/i.test(exCancelRollbackRes.error || ""), exCancelRollbackRes.error);
  const exOffer2 = await makeExchangeOffer(keyA, { give: { token: "STORAGE", amount: 50 }, want: { token: "CPU", amount: 25 } });
  const exRelayOffer = await nodeRequest(telOther, { type: "exchange-publish", record: exOffer2 });
  const exQuery2 = await nodeRequest(a, { type: "exchange-query", token: "CPU" });
  check("a middleman node can relay a signed offer without becoming its identity", exRelayOffer.ok === true && exQuery2.offers?.some((o) => o.id === exOffer2.id && o.owner === keyA.pub) && exQuery2.offers.every((o) => o.give.token === "CPU" || o.want.token === "CPU"), JSON.stringify(exQuery2));
  const exProfile = await makeExchangeProfile(keyA, { roles: ["gateway", "gpu", "storage"], resources: [{ token: "GPU", capacity: 1000 }] });
  const exProfileTampered = { ...exProfile, roles: ["gateway", "gpu", "storage", "relay"] };
  const exProfileBad = await nodeRequest(a, { type: "exchange-publish", record: exProfileTampered });
  const exProfilePub = await nodeRequest(a, { type: "exchange-publish", record: exProfile });
  const exProfileQuery = await nodeRequest(a, { type: "exchange-query" });
  check("exchange-publish stores signed node resource profiles and rejects tampering", exProfileBad.ok === false && /signature/i.test(exProfileBad.error || "") && exProfilePub.ok === true && exProfilePub.kind === "profile" && exProfileQuery.profiles?.some((p) => p.owner === keyA.pub && p.roles.includes("gpu") && p.resources?.[0]?.token === "GPU"), JSON.stringify({ exProfileBad, exProfilePub }));
  const exProfileRollback = await makeExchangeProfile(keyA, { issuedAt: exProfile.issuedAt - 1000 });
  const exProfileRollbackRes = await nodeRequest(a, { type: "exchange-publish", record: exProfileRollback });
  check("exchange-publish rejects profile rollback", exProfileRollbackRes.ok === false && /rollback/i.test(exProfileRollbackRes.error || ""), exProfileRollbackRes.error);

  /* reconnect replaces previous session and keeps the onion */
  const a2 = openNode({ url: base, nodeId, ...keyA });
  await a2.ready;
  check("reconnect keeps onion address", a2.onion === a.onion, a.onion);
  await sleep(300);
  check("previous socket is closed on replacement", a.closed?.code === 1001, JSON.stringify(a.closed));

  /* state persistence + DEL_ONION on disconnect */
  const before = controlOps.filter((op) => op.startsWith("DEL ")).length;
  a2.ws.close();
  for (let i = 0; i < 40 && controlOps.filter((op) => op.startsWith("DEL ")).length === before; i++) await sleep(100);
  check("disconnect removes the onion service", controlOps.filter((op) => op.startsWith("DEL ")).length > before);
  const a3 = openNode({ url: base, nodeId, ...keyA });
  await a3.ready;
  check("reconnecting after disconnect restores the same onion", a3.onion === a.onion, `${a.onion} -> ${a3.onion}`);
  a3.ws.close();
  await sleep(200);

  const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
  check("state file pins onion key and device public key", !!saved.nodes?.[nodeId]?.key && saved.nodes[nodeId].pub === keyA.pub && saved.nodes[nodeId].onion === a.onion);
  check("onion key and state are written with private file mode", (fs.statSync(statePath).mode & 0o077) === 0);
  check("CAS registry packages, licenses and ledger persist in state", saved.cas?.packages?.length === 2 && saved.cas?.licenses?.length === 2 && saved.cas?.ledger?.length === 3 && saved.cas?.licenseSeq === 2 && saved.cas?.ledgerSeq === 3, JSON.stringify({ p: saved.cas?.packages?.length, l: saved.cas?.licenses?.length, g: saved.cas?.ledger?.length, ls: saved.cas?.licenseSeq, gs: saved.cas?.ledgerSeq }));
  const blobPath = path.join(tmp, "cas", digest);
  check("CAS blobs are written with private file mode", fs.existsSync(blobPath) && (fs.statSync(blobPath).mode & 0o077) === 0, blobPath);
  check("wallet accounts, ledger, intents and withdrawals persist in state", Array.isArray(saved.wallet?.accounts) && saved.wallet.accounts.some((a) => a.nodeId === nodeId && a.balanceMicros === 10_012_499_999) && saved.wallet.accounts.some((a) => a.nodeId === "platform" && a.balanceMicros > 0) && saved.wallet.txs?.some((t) => t.kind === "deposit-usdc") && saved.wallet.txs?.some((t) => t.kind === "pkg-buy") && saved.wallet.usedSignatures?.includes(depSigA) && saved.wallet.withdrawals?.some((w) => w.id === wd.withdrawal.id && w.status === "paid"), JSON.stringify({ accounts: saved.wallet?.accounts?.length, txs: saved.wallet?.txs?.length, wd: saved.wallet?.withdrawals?.length }));
  check("pod lease persists in wallet state", Array.isArray(saved.wallet?.podLeases) && saved.wallet.podLeases.some((l) => l.podId === "pod-test-1" && l.hours === 2));
  check("time-witness key, binding and wallet ledger persist in state", typeof saved.timeWitness?.seed === "string" && Buffer.from(saved.timeWitness.seed, "base64").length === 32 && saved.nodes?.[timeNodeId]?.solPub === walletBound);
  check("signed DNS directory records and revocations persist in state", Array.isArray(saved.dns?.records) && saved.dns.records.some((r) => r.name === dnsName && r.revoked === true && r.seq === 9 && r.owner === dnsNext.pub), JSON.stringify(saved.dns?.records?.map((r) => ({ name: r.name, seq: r.seq, revoked: r.revoked }))));
  check("signed reach directory records and revocations persist in state", Array.isArray(saved.reach?.records) && saved.reach.records.some((r) => r.name === reachName && r.revoked === true && r.seq === 9 && r.owner === reachNext.pub), JSON.stringify(saved.reach?.records?.map((r) => ({ name: r.name, seq: r.seq, revoked: r.revoked }))));
  check("telephony provider key, allocations and signed records persist in state", typeof saved.telephony?.key === "string" && Buffer.from(saved.telephony.key, "base64").length > 0 && Array.isArray(saved.telephony?.allocations) && saved.telephony.allocations.some((a) => a.number === "+15551230001" && a.owner === keyA.pub && a.nodeId === nodeId) && Array.isArray(saved.telephony?.records) && saved.telephony.records.some((r) => r.name === "15551230001.tel.mesh" && r.seq === 6 && r.owner === keyA.pub) && saved.telephony.records.some((r) => r.name === "acme-tel.provider.tel.mesh" && r.owner === telInfo.pubkey), JSON.stringify({ allocations: saved.telephony?.allocations?.map((a) => ({ number: a.number, owner: a.owner })), records: saved.telephony?.records?.map((r) => ({ name: r.name, seq: r.seq })) }));
  check("signed exchange offers, cancellations and profiles persist in state", Array.isArray(saved.exchange?.offers) && saved.exchange.offers.some((o) => o.id === exOffer2.id && o.owner === keyA.pub) && !saved.exchange.offers.some((o) => o.id === exOffer1.id) && Array.isArray(saved.exchange?.cancels) && saved.exchange.cancels.some((c) => c.offerId === exOffer1.id) && Array.isArray(saved.exchange?.profiles) && saved.exchange.profiles.some((p) => p.owner === keyA.pub && p.roles.includes("gpu")), JSON.stringify({ offers: saved.exchange?.offers?.length, cancels: saved.exchange?.cancels?.length, profiles: saved.exchange?.profiles?.length }));
} catch (e) {
  check("test completed", false, e && e.stack ? e.stack : String(e));
} finally {
  gateway.kill("SIGTERM");
  await sleep(150);
  try { gateway.kill("SIGKILL"); } catch {}
  controlServer.close();
  socksServer.close();
  targetServer.close();
  solanaRpc.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log("gateway log:\n" + gatewayLog.slice(-2000));
  process.exit(failed.length ? 1 : 0);
}
