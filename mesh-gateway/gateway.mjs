#!/usr/bin/env node
/* Vision Tor mesh bootstrap gateway.
 *
 * One duplex WebSocket per node. The gateway:
 *   - authenticates each node with a device-key challenge before assigning
 *     its per-node hidden service;
 *   - creates (via Tor control ADD_ONION) a per-node hidden service that maps
 *     inbound Tor connections to that node's socket;
 *   - routes inbound HTTP requests over the node's socket to the node, which
 *     serves its own services;
 *   - dials peer onion services through Tor SOCKS on behalf of a node when it
 *     sends a `tor-fetch` request, using the same WebSocket.
 *
 * There is no directory or announcement of nodes: onion addresses and invite
 * tokens are exchanged out of band between peers.
 */
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { blake3Bytes, blake3Hex } from "./blake3.mjs";

function parseArgs(argv) {
  const env = process.env;
  const opts = {
    wsPort: 9101,
    controlPort: 9051,
    socksPort: 9050,
    cookie: "/var/lib/tor/control_auth_cookie",
    state: "/opt/lenslite-mesh/state.json",
    solanaRpc: env.LENSLITE_SOLANA_RPC || "https://api.devnet.solana.com",
    solanaUsdcMint: env.LENSLITE_SOLANA_USDC_MINT || "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    solanaTreasury: env.LENSLITE_SOLANA_TREASURY || "",
    meshProgram: env.LENSLITE_MESH_PROGRAM_ID || "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc",
    meshProvider: env.LENSLITE_MESH_PROVIDER || "",
    telProviderId: env.LENSLITE_TEL_PROVIDER_ID || "",
    telNumbers: env.LENSLITE_TEL_NUMBERS || "",
    telPrefixes: env.LENSLITE_TEL_PREFIXES || "",
    telCapabilities: env.LENSLITE_TEL_CAPABILITIES || "voice,sms,voicemail",
    telAllocationDays: env.LENSLITE_TEL_ALLOCATION_DAYS || "365",
    telPstnAdapter: env.LENSLITE_TEL_PSTN_ADAPTER || "",
    meshPerUsdc: env.LENSLITE_MESH_PER_USDC || "100",
    casStorePerMb: env.LENSLITE_CAS_STORE_PER_MB || "0.01",
    casFetchPerMb: env.LENSLITE_CAS_FETCH_PER_MB || "0.001",
    podPerHour: env.LENSLITE_POD_PER_HOUR || "0.01",
    platformFeeBps: env.LENSLITE_PLATFORM_FEE_BPS || "1000",
    withdrawFeeBps: env.LENSLITE_WITHDRAW_FEE_BPS || "0",
    minDepositUsdc: env.LENSLITE_MIN_DEPOSIT_USDC || "1",
    minWithdrawMesh: env.LENSLITE_MIN_WITHDRAW_MESH || "1",
    adminToken: env.LENSLITE_ADMIN_TOKEN || "",
  };
  const flags = {
    "--ws-port": "wsPort",
    "--control-port": "controlPort",
    "--socks-port": "socksPort",
    "--cookie": "cookie",
    "--state": "state",
    "--solana-rpc": "solanaRpc",
    "--solana-usdc-mint": "solanaUsdcMint",
    "--solana-treasury": "solanaTreasury",
    "--mesh-program": "meshProgram",
    "--mesh-provider": "meshProvider",
    "--tel-provider-id": "telProviderId",
    "--tel-numbers": "telNumbers",
    "--tel-prefixes": "telPrefixes",
    "--tel-capabilities": "telCapabilities",
    "--tel-allocation-days": "telAllocationDays",
    "--tel-pstn-adapter": "telPstnAdapter",
    "--mesh-per-usdc": "meshPerUsdc",
    "--cas-store-per-mb": "casStorePerMb",
    "--cas-fetch-per-mb": "casFetchPerMb",
    "--pod-per-hour": "podPerHour",
    "--platform-fee-bps": "platformFeeBps",
    "--withdraw-fee-bps": "withdrawFeeBps",
    "--min-deposit-usdc": "minDepositUsdc",
    "--min-withdraw-mesh": "minWithdrawMesh",
    "--admin-token": "adminToken",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (flags[a]) {
      const key = flags[a];
      const raw = next();
      opts[key] = key.endsWith("Port") ? Number(raw) : raw;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "usage: node gateway.mjs [--ws-port 9101] [--control-port 9051] [--socks-port 9050] [--cookie path] [--state path]\n" +
        "       [--solana-rpc url] [--solana-usdc-mint address] [--solana-treasury address] [--mesh-program address] [--mesh-provider address] [--mesh-per-usdc 100]\n" +
        "       [--tel-provider-id id] [--tel-numbers +1555...,...] [--tel-prefixes +1,...] [--tel-capabilities voice,sms,voicemail] [--tel-allocation-days 365] [--tel-pstn-adapter mock]\n" +
        "       [--cas-store-per-mb 0.01] [--cas-fetch-per-mb 0.001] [--pod-per-hour 0.01]\n" +
        "       [--platform-fee-bps 1000] [--withdraw-fee-bps 0] [--min-deposit-usdc 1] [--min-withdraw-mesh 1]\n" +
        "[--admin-token secret]"
      );
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

/* ---------------- persistent per-node onion keys ---------------- */
let onionState = { nodes: {} };
let persistedCas = null;
let persistedWallet = null;
let persistedDns = null;
let persistedTelephony = null;
let persistedReach = null;
let persistedExchange = null;
let persistedMarketplace = null;
let persistedCrosschain = null;
let witnessSeed = null;
try {
  const parsed = JSON.parse(fs.readFileSync(opts.state, "utf8"));
  if (parsed && typeof parsed === "object" && parsed.nodes) {
    onionState = { nodes: parsed.nodes };
    if (parsed.cas && typeof parsed.cas === "object") persistedCas = parsed.cas;
    if (parsed.wallet && typeof parsed.wallet === "object") persistedWallet = parsed.wallet;
    if (parsed.dns && typeof parsed.dns === "object") persistedDns = parsed.dns;
    if (parsed.telephony && typeof parsed.telephony === "object") persistedTelephony = parsed.telephony;
    if (parsed.reach && typeof parsed.reach === "object") persistedReach = parsed.reach;
    if (parsed.exchange && typeof parsed.exchange === "object") persistedExchange = parsed.exchange;
    if (parsed.marketplace && typeof parsed.marketplace === "object") persistedMarketplace = parsed.marketplace;
    if (parsed.crosschain && typeof parsed.crosschain === "object") persistedCrosschain = parsed.crosschain;
    if (parsed.timeWitness && typeof parsed.timeWitness.seed === "string") {
      const seed = Buffer.from(parsed.timeWitness.seed, "base64");
      if (seed.length === 32) witnessSeed = seed;
    }
  }
} catch {
  /* fresh state */
}
/* ---------------- time-witness role ----------------
 * Any mesh node may witness online-time claims. The gateway keeps one
 * persistent Ed25519 witness key (zero-lamport signer on Solana) and only
 * co-signs a claim_uptime transaction message for the Solana wallet bound to
 * the authenticated device, capped by the online time actually observed on
 * this WebSocket connection. The witness never holds user funds.
 */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
let witnessCache = null;
function witnessIdentity() {
  if (witnessCache) return witnessCache;
  if (!witnessSeed) witnessSeed = crypto.randomBytes(32);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, witnessSeed]),
    format: "der",
    type: "pkcs8",
  });
  const publicDer = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = publicDer.subarray(publicDer.length - 32);
  witnessCache = { privateKey, publicKey, pubkey: base58Encode(publicKey) };
  return witnessCache;
}
function serializeTimeWitness() {
  if (!witnessSeed) return null;
  return { seed: witnessSeed.toString("base64") };
}
/* ---------------- optional signed mesh DNS record directory ----------------
 * This is a generic node role, not a central root: any node can host it and
 * clients always verify record signatures, pins, expiry, rollback and
 * revocation locally. The gateway only bounds storage/rate and prevents
 * trivial sequence rollback or unsigned overwrites.
 */
const DNS_RECORD_VERSION = 1;
const MAX_DNS_RECORD_BYTES = 8192;
const MAX_DNS_RECORDS = 2000;
const MAX_DNS_QUERY_LIMIT = 8;
const DNS_RATE_WINDOW_MS = 60000;
const DNS_RATE_MAX = 120;
const DNS_PUBLISH_RATE_MAX = 30;
const DNS_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DNS_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DNS_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
const dnsRecords = new Map();
const dnsRate = new Map();

function dnsCanonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => dnsCanonicalJson(v)).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + dnsCanonicalJson(value[k])).join(",") + "}";
}
function dnsRecordSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key !== "signature") body[key] = record[key];
  }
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
    } else {
      body[key] = record[key];
    }
  }
  return "vision-mesh-dns-rotate-v1\n" + dnsCanonicalJson(body);
}
function normalizeDnsName(value) {
  let name = String(value == null ? "" : value).trim().toLowerCase();
  if (name.endsWith(".")) name = name.slice(0, -1);
  if (!name) throw new Error("dns name is required");
  if (name.length > 253) throw new Error("dns name is too long");
  if (name.startsWith(".") || name.includes("..")) throw new Error("dns name has an empty label");
  for (const label of name.split(".")) {
    if (!label || label.length > 63) throw new Error("dns label length is invalid");
    if (!DNS_LABEL_RE.test(label)) throw new Error("dns label contains unsupported characters");
  }
  return name;
}
function validateDnsRecordShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "record must be an object";
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(record), "utf8");
  } catch {
    return "record is not serializable";
  }
  if (size > MAX_DNS_RECORD_BYTES) return "record is too large";
  if (record.v !== DNS_RECORD_VERSION) return "record version must be " + DNS_RECORD_VERSION;
  let canonical;
  try {
    canonical = normalizeDnsName(record.name);
  } catch (e) {
    return e && e.message ? e.message : "invalid record name";
  }
  if (canonical !== record.name) return "record name must be canonical lowercase";
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "record owner public key is required";
  if (record.ownerKey !== undefined && (typeof record.ownerKey !== "string" || record.ownerKey.length > 256)) return "record ownerKey is invalid";
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) return "record seq must be a positive integer";
  if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > 86400) return "record ttl is invalid";
  if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "record issuedAt is invalid";
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "record expiresAt is invalid";
  if (record.expiresAt - record.issuedAt > DNS_MAX_LIFETIME_MS) return "record lifetime is too long";
  if (record.revoked !== undefined && typeof record.revoked !== "boolean") return "record revoked must be boolean";
  if (!Array.isArray(record.services) || record.services.length > 16) return "record services must be an array of at most 16";
  for (const service of record.services) {
    if (!service || typeof service !== "object" || Array.isArray(service) || typeof service.service !== "string" || !service.service.trim()) {
      return "record service is invalid";
    }
  }
  if (record.delegations !== undefined) {
    if (!Array.isArray(record.delegations) || record.delegations.length > 8) return "record delegations is invalid";
    for (const d of record.delegations) {
      if (!d || typeof d !== "object" || typeof d.name !== "string" || typeof d.owner !== "string" || !d.owner.trim() || !Number.isSafeInteger(d.expiresAt) || d.expiresAt <= 0) {
        return "record delegation is invalid";
      }
      try { normalizeDnsName(d.name); } catch { return "record delegation name is invalid"; }
    }
  }
  if (record.rotation !== undefined) {
    if (!record.rotation || typeof record.rotation !== "object" || typeof record.rotation.from !== "string" || !record.rotation.from.trim() || typeof record.rotation.signature !== "string" || !record.rotation.signature.trim()) {
      return "record rotation proof is invalid";
    }
  }
  if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048) return "record signature is required";
  return "";
}
function serializeDns() {
  return { records: Array.from(dnsRecords.values()).map((r) => ({ ...r })) };
}
function loadDnsState() {
  if (!persistedDns || !Array.isArray(persistedDns.records)) return;
  for (const raw of persistedDns.records.slice(0, MAX_DNS_RECORDS)) {
    if (validateDnsRecordShape(raw)) continue;
    const existing = dnsRecords.get(raw.name);
    if (!existing || raw.seq > existing.seq) dnsRecords.set(raw.name, { ...raw });
  }
}
async function verifyDnsSignature(owner, message, signature) {
  try {
    const raw = Buffer.from(String(owner || ""), "base64url");
    if (raw.length !== 65 || raw[0] !== 4) return false;
    const sig = Buffer.from(String(signature || ""), "base64url");
    if (sig.length !== 64) return false;
    const key = await crypto.webcrypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, Buffer.from(String(message), "utf8"));
  } catch {
    return false;
  }
}
function dnsRateOk(node, kind) {
  const nowMs = Date.now();
  let rate = dnsRate.get(node.nodeId);
  if (!rate || nowMs - rate.windowStart >= DNS_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0 };
    dnsRate.set(node.nodeId, rate);
  }
  const publishing = kind === "publish";
  const max = publishing ? DNS_PUBLISH_RATE_MAX : DNS_RATE_MAX;
  if (publishing ? rate.publishes >= max : rate.queries >= max) return false;
  if (publishing) rate.publishes++;
  else rate.queries++;
  return true;
}
async function handleDnsMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "dns-publish") {
      if (!dnsRateOk(node, "publish")) throw new Error("DNS rate limit exceeded");
      const record = msg.record;
      const shapeError = validateDnsRecordShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      if (record.issuedAt > nowMs + DNS_CLOCK_SKEW_MS) throw new Error("record was issued in the future");
      if (record.expiresAt <= nowMs) throw new Error("record has expired");
      if (!(await verifyDnsSignature(record.owner, dnsRecordSigningString(record), record.signature))) {
        throw new Error("record signature is invalid");
      }
      const existing = dnsRecords.get(record.name);
      if (existing) {
        if (existing.revoked) throw new Error("DNS name is revoked");
        if (record.seq < existing.seq) throw new Error("record sequence rollback rejected");
        if (record.seq === existing.seq) {
          if (dnsRecordSigningString(record) !== dnsRecordSigningString(existing)) {
            throw new Error("conflicting record at the same sequence");
          }
          respond({ type: "dns-publish-response", ok: true, name: record.name, seq: record.seq, already: true });
          return;
        }
        if (record.owner !== existing.owner) {
          if (!record.rotation || record.rotation.from !== existing.owner) {
            throw new Error("record owner changed without a key rotation proof");
          }
          if (!(await verifyDnsSignature(existing.owner, dnsRotationSigningString(record), record.rotation.signature))) {
            throw new Error("record key rotation proof is invalid");
          }
        } else if (record.rotation) {
          throw new Error("unexpected key rotation for an unchanged owner");
        }
      } else if (record.rotation) {
        if (record.rotation.from === record.owner) throw new Error("record key rotation must name a previous owner");
        if (!(await verifyDnsSignature(record.rotation.from, dnsRotationSigningString(record), record.rotation.signature))) {
          throw new Error("record key rotation proof is invalid");
        }
      }
      if (!existing && dnsRecords.size >= MAX_DNS_RECORDS) {
        const oldest = dnsRecords.keys().next().value;
        if (oldest !== undefined) dnsRecords.delete(oldest);
      }
      dnsRecords.set(record.name, { ...record });
      persistState();
      respond({ type: "dns-publish-response", ok: true, name: record.name, seq: record.seq, already: false });
      return;
    }
    if (msg.type === "dns-query") {
      if (!dnsRateOk(node, "query")) throw new Error("DNS rate limit exceeded");
      let name;
      try {
        name = normalizeDnsName(msg.name);
      } catch {
        throw new Error("invalid DNS name");
      }
      const limit = Math.max(1, Math.min(MAX_DNS_QUERY_LIMIT, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 4));
      let record = dnsRecords.get(name);
      if (record && record.expiresAt <= Date.now()) {
        dnsRecords.delete(name);
        persistState();
        record = null;
      }
      respond({
        type: "dns-query-response",
        ok: true,
        name,
        records: record ? [{ ...record }] : [],
        authoritative: false,
        limit,
      });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported DNS request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}
loadDnsState();

/* ---------------- optional signed reach/endpoint directory ----------------
 * Any node may host this directory. Reach records publish leased public-reach
 * handles (IP, onion, mesh/relay URLs) and fixed shared handles (email, phone)
 * bound to a contact's owner key. The directory only stores and forwards
 * signed records: clients verify owner signatures, pins, expiry, rollback,
 * rotation and revocation themselves. Transport sessions are never authority.
 */
const REACH_RECORD_VERSION = 1;
const REACH_SUFFIX = ".reach.mesh";
const MAX_REACH_RECORD_BYTES = 16384;
const MAX_REACH_RECORDS = 2000;
const MAX_REACH_ENDPOINTS = 32;
const MAX_REACH_CAPABILITIES = 16;
const MAX_REACH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const REACH_RATE_WINDOW_MS = 60000;
const REACH_RATE_MAX = 120;
const REACH_PUBLISH_RATE_MAX = 30;
const REACH_CLOCK_SKEW_MS = 5 * 60 * 1000;
const REACH_LABEL_RE = /^[a-z0-9](?:[a-z0-9._-]{4,126}[a-z0-9])$/;
const REACH_ENDPOINT_HANDLES = Object.freeze({
  email: "fixed", phone: "fixed",
  ip4: "leased", ip6: "leased", onion: "leased", node: "leased", relay: "leased",
});
const REACH_ENDPOINT_TRANSPORTS = Object.freeze({
  email: "email", phone: "pstn", ip4: "ip", ip6: "ip", onion: "tor", node: "mesh-relay", relay: "relay",
});
const REACH_VISIBILITIES = ["private", "shared", "public"];
const reachRecords = new Map();
const reachRate = new Map();

function reachName(nodeId) {
  const label = String(nodeId == null ? "" : nodeId).trim().toLowerCase();
  if (!REACH_LABEL_RE.test(label)) throw new Error("reach nodeId is invalid");
  return label + REACH_SUFFIX;
}
function reachRecordSigningString(record) {
  return "vision-mesh-reach-v1\n" + dnsCanonicalJson(telStripSignature(record));
}
function reachRotationSigningString(record) {
  const body = telStripSignature(record);
  if (body.rotation) {
    const rotation = { ...body.rotation };
    delete rotation.signature;
    body.rotation = rotation;
  }
  return "vision-mesh-reach-rotate-v1\n" + dnsCanonicalJson(body);
}
function validateReachRecordShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "record must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(record), "utf8"); } catch { return "record is not serializable"; }
  if (size > MAX_REACH_RECORD_BYTES) return "record is too large";
  if (record.v !== REACH_RECORD_VERSION) return "record version must be " + REACH_RECORD_VERSION;
  if (record.kind !== "reach") return "record kind must be reach";
  let canonical;
  try { canonical = normalizeDnsName(record.name); } catch (e) { return e && e.message ? e.message : "invalid record name"; }
  if (canonical !== record.name) return "record name must be canonical lowercase";
  if (!record.name.endsWith(REACH_SUFFIX)) return "record name must be <nodeId>.reach.mesh";
  const parsedNode = record.name.slice(0, -REACH_SUFFIX.length);
  if (!REACH_LABEL_RE.test(parsedNode)) return "record name must be <nodeId>.reach.mesh";
  if (typeof record.nodeId !== "string" || record.nodeId.toLowerCase() !== parsedNode) return "record nodeId does not match record name";
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "record owner public key is required";
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) return "record seq must be a positive integer";
  if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > 86400) return "record ttl is invalid";
  if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "record issuedAt is invalid";
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "record expiresAt is invalid";
  if (record.expiresAt - record.issuedAt > MAX_REACH_LIFETIME_MS) return "record lifetime is too long";
  if (record.revoked !== undefined && typeof record.revoked !== "boolean") return "record revoked must be boolean";
  if (!Array.isArray(record.endpoints) || record.endpoints.length > MAX_REACH_ENDPOINTS) return "record endpoints are invalid";
  for (let i = 0; i < record.endpoints.length; i++) {
    const ep = record.endpoints[i];
    const prefix = "endpoints[" + i + "]";
    if (!ep || typeof ep !== "object" || Array.isArray(ep)) return prefix + " must be an object";
    if (typeof ep.kind !== "string" || !Object.prototype.hasOwnProperty.call(REACH_ENDPOINT_HANDLES, ep.kind)) return prefix + ".kind is invalid";
    const expectedHandle = REACH_ENDPOINT_HANDLES[ep.kind];
    if (ep.handle !== expectedHandle) return prefix + ".handle must be " + expectedHandle;
    if (ep.transport !== REACH_ENDPOINT_TRANSPORTS[ep.kind]) return prefix + ".transport is invalid";
    if (typeof ep.value !== "string" || !ep.value.trim() || ep.value.length > 512) return prefix + ".value is invalid";
    if (!REACH_VISIBILITIES.includes(ep.reach)) return prefix + ".reach is invalid";
    if (ep.reach === "private") return prefix + " private endpoints cannot be published";
    if (ep.port !== undefined && (!Number.isInteger(ep.port) || ep.port < 1 || ep.port > 65535)) return prefix + ".port is invalid";
    if (ep.priority !== undefined && (!Number.isInteger(ep.priority) || ep.priority < 0 || ep.priority > 1000)) return prefix + ".priority is invalid";
    if (ep.label !== undefined && (typeof ep.label !== "string" || !ep.label || ep.label.length > 64)) return prefix + ".label is invalid";
    if (ep.capabilities !== undefined) {
      if (!Array.isArray(ep.capabilities) || ep.capabilities.length > MAX_REACH_CAPABILITIES || ep.capabilities.some((c) => typeof c !== "string" || !c || c.length > 32)) return prefix + ".capabilities are invalid";
    }
    if (expectedHandle === "leased") {
      if (!Number.isSafeInteger(ep.expiresAt) || ep.expiresAt <= 0) return prefix + " leased handle requires a lease expiry";
      if (ep.expiresAt <= record.issuedAt) return prefix + ".expiresAt must be after record issuedAt";
      if (ep.expiresAt > record.expiresAt) return prefix + ".expiresAt cannot outlive the record";
    } else if (ep.expiresAt !== undefined) return prefix + " fixed handle cannot carry a lease expiry";
  }
  if (record.capabilities !== undefined) {
    if (!Array.isArray(record.capabilities) || record.capabilities.length > MAX_REACH_CAPABILITIES) return "record capabilities are invalid";
    const seen = new Set();
    for (const cap of record.capabilities) {
      if (typeof cap !== "string" || !cap || cap.length > 32 || seen.has(cap)) return "record capabilities are invalid";
      seen.add(cap);
    }
  }
  if (record.rotation !== undefined) {
    if (!record.rotation || typeof record.rotation !== "object" || typeof record.rotation.from !== "string" || !record.rotation.from.trim() || typeof record.rotation.signature !== "string" || !record.rotation.signature.trim()) return "record rotation proof is invalid";
  }
  if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048) return "record signature is required";
  return "";
}
function serializeReach() {
  return { records: Array.from(reachRecords.values()).map((r) => ({ ...r })) };
}
function loadReachState() {
  if (!persistedReach || !Array.isArray(persistedReach.records)) return;
  for (const raw of persistedReach.records.slice(0, MAX_REACH_RECORDS)) {
    if (validateReachRecordShape(raw)) continue;
    const existing = reachRecords.get(raw.name);
    if (!existing || raw.seq > existing.seq) reachRecords.set(raw.name, { ...raw });
  }
}
function reachRateOk(node, kind) {
  const nowMs = Date.now();
  let rate = reachRate.get(node.nodeId);
  if (!rate || nowMs - rate.windowStart >= REACH_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0 };
    reachRate.set(node.nodeId, rate);
  }
  const publishing = kind === "publish";
  const max = publishing ? REACH_PUBLISH_RATE_MAX : REACH_RATE_MAX;
  if (publishing ? rate.publishes >= max : rate.queries >= max) return false;
  if (publishing) rate.publishes++;
  else rate.queries++;
  return true;
}
async function handleReachMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "reach-publish") {
      if (!reachRateOk(node, "publish")) throw new Error("reach publish rate limit exceeded");
      const record = msg.record;
      const shapeError = validateReachRecordShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      if (record.issuedAt > nowMs + REACH_CLOCK_SKEW_MS) throw new Error("record was issued in the future");
      if (record.expiresAt <= nowMs) throw new Error("record has expired");
      if (!(await verifyDnsSignature(record.owner, reachRecordSigningString(record), record.signature))) {
        throw new Error("record signature is invalid");
      }
      const existing = reachRecords.get(record.name);
      if (existing) {
        if (existing.revoked) throw new Error("reach name is revoked");
        if (record.seq < existing.seq) throw new Error("record sequence rollback rejected");
        if (record.seq === existing.seq) {
          if (reachRecordSigningString(record) !== reachRecordSigningString(existing)) {
            throw new Error("conflicting record at the same sequence");
          }
          respond({ type: "reach-publish-response", ok: true, name: record.name, seq: record.seq, already: true });
          return;
        }
        if (record.owner !== existing.owner) {
          if (!record.rotation || record.rotation.from !== existing.owner) {
            throw new Error("record owner changed without a key rotation proof");
          }
          if (!(await verifyDnsSignature(existing.owner, reachRotationSigningString(record), record.rotation.signature))) {
            throw new Error("record key rotation proof is invalid");
          }
        } else if (record.rotation) {
          throw new Error("unexpected key rotation for an unchanged owner");
        }
      } else if (record.rotation) {
        if (record.rotation.from === record.owner) throw new Error("record key rotation must name a previous owner");
        if (!(await verifyDnsSignature(record.rotation.from, reachRotationSigningString(record), record.rotation.signature))) {
          throw new Error("record key rotation proof is invalid");
        }
      }
      if (!existing && reachRecords.size >= MAX_REACH_RECORDS) {
        const oldest = reachRecords.keys().next().value;
        if (oldest !== undefined) reachRecords.delete(oldest);
      }
      reachRecords.set(record.name, { ...record });
      persistState();
      respond({ type: "reach-publish-response", ok: true, name: record.name, seq: record.seq, already: false });
      return;
    }
    if (msg.type === "reach-query") {
      if (!reachRateOk(node, "query")) throw new Error("reach query rate limit exceeded");
      let name;
      if (msg.nodeId !== undefined) name = reachName(msg.nodeId);
      else {
        try { name = normalizeDnsName(msg.name); } catch { throw new Error("invalid reach name"); }
        if (!name.endsWith(REACH_SUFFIX)) throw new Error("invalid reach name");
      }
      const limit = Math.max(1, Math.min(MAX_DNS_QUERY_LIMIT, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 4));
      let record = reachRecords.get(name);
      if (record && record.expiresAt <= Date.now()) {
        reachRecords.delete(name);
        persistState();
        record = null;
      }
      respond({
        type: "reach-query-response",
        ok: true,
        name,
        records: record ? [{ ...record }] : [],
        authoritative: false,
        limit,
      });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported reach request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}
loadReachState();

/* ---------------- optional signed exchange relay (store-and-forward only) ----------------
 * No central ledger or order book lives here. This is a generic relay role any
 * node may host: it stores and forwards signed offers, cancellations and
 * resource profiles while bounding size and rate. Clients verify owner
 * signatures, expiry and conflicts themselves, and each node records its own
 * trades in its own hash-chained event log.
 */
const EXCHANGE_VERSION = 1;
const EXCHANGE_MAX_BYTES = 8192;
const EXCHANGE_MAX_RECORDS = 2000;
const EXCHANGE_RATE_WINDOW_MS = 60000;
const EXCHANGE_RATE_MAX = 120;
const EXCHANGE_PUBLISH_RATE_MAX = 60;
const EXCHANGE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const EXCHANGE_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const EXCHANGE_ID_RE = /^[A-Za-z0-9_.:-]{4,96}$/;
const EXCHANGE_NODE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const EXCHANGE_TOKEN_RE = /^[A-Z0-9][A-Z0-9._-]{1,23}$/;
const EXCHANGE_OFFER_PREFIX = "vision-mesh-exchange-offer-v1\n";
const EXCHANGE_CANCEL_PREFIX = "vision-mesh-exchange-cancel-v1\n";
const EXCHANGE_PROFILE_PREFIX = "vision-mesh-exchange-profile-v1\n";
const EXCHANGE_ROLES = new Set(["gateway", "ripe", "asn", "compiler", "storage", "load-balancer", "cache", "cpu", "gpu", "relay"]);
const exchangeOffers = new Map();
const exchangeCancels = new Map();
const exchangeProfiles = new Map();
const exchangeRate = new Map();

function exchangeSigningString(prefix, record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key !== "signature") body[key] = record[key];
  }
  return prefix + dnsCanonicalJson(body);
}
function validateExchangeShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "exchange record must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(record), "utf8"); } catch { return "exchange record is not serializable"; }
  if (size > EXCHANGE_MAX_BYTES) return "exchange record is too large";
  if (record.v !== EXCHANGE_VERSION) return "exchange record version must be " + EXCHANGE_VERSION;
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "exchange record owner public key is required";
  if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048) return "exchange record signature is required";
  if (record.kind === "offer") {
    if (typeof record.id !== "string" || !EXCHANGE_ID_RE.test(record.id)) return "offer id is invalid";
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "offer issuedAt is invalid";
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "offer expiresAt is invalid";
    if (record.expiresAt - record.issuedAt > EXCHANGE_MAX_LIFETIME_MS) return "offer lifetime is too long";
    if (record.nodeId !== undefined && (typeof record.nodeId !== "string" || !EXCHANGE_NODE_RE.test(record.nodeId))) return "offer nodeId is invalid";
    if (record.memo !== undefined && (typeof record.memo !== "string" || record.memo.length > 200)) return "offer memo is invalid";
    for (const side of ["give", "want"]) {
      const asset = record[side];
      if (!asset || typeof asset !== "object" || Array.isArray(asset)) return side + " asset is invalid";
      if (typeof asset.token !== "string" || !EXCHANGE_TOKEN_RE.test(asset.token)) return side + " token is invalid";
      if (!Number.isSafeInteger(asset.amount) || asset.amount <= 0) return side + " amount is invalid";
    }
    if (record.give.token === record.want.token) return "offer give and want tokens must differ";
    if (record.tokenMeta !== undefined && (!record.tokenMeta || typeof record.tokenMeta !== "object" || Array.isArray(record.tokenMeta))) return "offer tokenMeta is invalid";
    return "";
  }
  if (record.kind === "offer-cancel") {
    if (typeof record.offerId !== "string" || !EXCHANGE_ID_RE.test(record.offerId)) return "cancel offerId is invalid";
    if (!Number.isSafeInteger(record.at) || record.at < 0) return "cancel at is invalid";
    return "";
  }
  if (record.kind === "profile") {
    if (typeof record.nodeId !== "string" || !EXCHANGE_NODE_RE.test(record.nodeId)) return "profile nodeId is invalid";
    if (!Array.isArray(record.roles) || record.roles.length > 16) return "profile roles are invalid";
    for (const role of record.roles) {
      if (typeof role !== "string" || !EXCHANGE_ROLES.has(role)) return "profile role is invalid";
    }
    if (record.capabilities !== undefined) {
      if (!Array.isArray(record.capabilities) || record.capabilities.length > 32) return "profile capabilities are invalid";
      for (const cap of record.capabilities) {
        if (typeof cap !== "string" || !cap || cap.length > 32) return "profile capability is invalid";
      }
    }
    if (record.resources !== undefined) {
      if (!Array.isArray(record.resources) || record.resources.length > 16) return "profile resources are invalid";
      for (const res of record.resources) {
        if (!res || typeof res !== "object" || Array.isArray(res) || typeof res.token !== "string" || !EXCHANGE_TOKEN_RE.test(res.token)) return "profile resource is invalid";
        if (res.capacity !== undefined && (!Number.isSafeInteger(res.capacity) || res.capacity < 0)) return "profile resource capacity is invalid";
      }
    }
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "profile issuedAt is invalid";
    if (record.expiresAt !== undefined) {
      if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "profile expiresAt is invalid";
      if (record.expiresAt - record.issuedAt > 30 * 24 * 60 * 60 * 1000) return "profile lifetime is too long";
    }
    return "";
  }
  return "unsupported exchange record kind";
}
function serializeExchange() {
  return {
    offers: Array.from(exchangeOffers.values()).map((r) => ({ ...r })),
    cancels: Array.from(exchangeCancels.values()).map((r) => ({ ...r })),
    profiles: Array.from(exchangeProfiles.values()).map((r) => ({ ...r })),
  };
}
function loadExchangeState() {
  if (!persistedExchange) return;
  const nowMs = Date.now();
  for (const raw of (Array.isArray(persistedExchange.offers) ? persistedExchange.offers : []).slice(0, EXCHANGE_MAX_RECORDS)) {
    if (raw && raw.kind === "offer" && !validateExchangeShape(raw) && raw.expiresAt > nowMs) exchangeOffers.set(raw.id, { ...raw });
  }
  for (const raw of (Array.isArray(persistedExchange.cancels) ? persistedExchange.cancels : []).slice(0, EXCHANGE_MAX_RECORDS)) {
    if (raw && raw.kind === "offer-cancel" && !validateExchangeShape(raw)) exchangeCancels.set(raw.offerId, { ...raw });
  }
  for (const raw of (Array.isArray(persistedExchange.profiles) ? persistedExchange.profiles : []).slice(0, EXCHANGE_MAX_RECORDS)) {
    if (raw && raw.kind === "profile" && !validateExchangeShape(raw)) exchangeProfiles.set(raw.owner, { ...raw });
  }
}
function exchangeRateOk(node, kind) {
  const nowMs = Date.now();
  let rate = exchangeRate.get(node.nodeId);
  if (!rate || nowMs - rate.windowStart >= EXCHANGE_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0 };
    exchangeRate.set(node.nodeId, rate);
  }
  const publishing = kind === "publish";
  const max = publishing ? EXCHANGE_PUBLISH_RATE_MAX : EXCHANGE_RATE_MAX;
  if (publishing ? rate.publishes >= max : rate.queries >= max) return false;
  if (publishing) rate.publishes++;
  else rate.queries++;
  return true;
}
async function handleExchangeMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "exchange-publish") {
      if (!exchangeRateOk(node, "publish")) throw new Error("exchange publish rate limit exceeded");
      const record = msg.record;
      const shapeError = validateExchangeShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      if (record.kind === "offer") {
        if (record.issuedAt > nowMs + EXCHANGE_CLOCK_SKEW_MS) throw new Error("offer was issued in the future");
        if (record.expiresAt <= nowMs) throw new Error("offer has expired");
        if (!(await verifyDnsSignature(record.owner, exchangeSigningString(EXCHANGE_OFFER_PREFIX, record), record.signature))) throw new Error("offer signature is invalid");
        const existing = exchangeOffers.get(record.id);
        if (existing) {
          if (exchangeSigningString(EXCHANGE_OFFER_PREFIX, existing) !== exchangeSigningString(EXCHANGE_OFFER_PREFIX, record)) throw new Error("conflicting offer id");
          respond({ type: "exchange-publish-response", ok: true, kind: "offer", id: record.id, already: true });
          return;
        }
        if (exchangeOffers.size >= EXCHANGE_MAX_RECORDS) {
          const oldest = exchangeOffers.keys().next().value;
          if (oldest !== undefined) exchangeOffers.delete(oldest);
        }
        exchangeOffers.set(record.id, { ...record });
        persistState();
        respond({ type: "exchange-publish-response", ok: true, kind: "offer", id: record.id, already: false });
        return;
      }
      if (record.kind === "offer-cancel") {
        if (record.at > nowMs + EXCHANGE_CLOCK_SKEW_MS) throw new Error("cancel was issued in the future");
        if (!(await verifyDnsSignature(record.owner, exchangeSigningString(EXCHANGE_CANCEL_PREFIX, record), record.signature))) throw new Error("cancel signature is invalid");
        const existingOffer = exchangeOffers.get(record.offerId);
        if (existingOffer && existingOffer.owner !== record.owner) throw new Error("cancel owner does not match offer owner");
        const existingCancel = exchangeCancels.get(record.offerId);
        if (existingCancel) {
          if (record.at < existingCancel.at) throw new Error("cancel rollback rejected");
          if (existingCancel.owner !== record.owner) throw new Error("cancel owner does not match previous cancel");
          if (exchangeSigningString(EXCHANGE_CANCEL_PREFIX, existingCancel) === exchangeSigningString(EXCHANGE_CANCEL_PREFIX, record)) {
            respond({ type: "exchange-publish-response", ok: true, kind: "offer-cancel", id: record.offerId, already: true });
            return;
          }
        }
        exchangeOffers.delete(record.offerId);
        if (exchangeCancels.size >= EXCHANGE_MAX_RECORDS) {
          const oldest = exchangeCancels.keys().next().value;
          if (oldest !== undefined) exchangeCancels.delete(oldest);
        }
        exchangeCancels.set(record.offerId, { ...record });
        persistState();
        respond({ type: "exchange-publish-response", ok: true, kind: "offer-cancel", id: record.offerId, already: false });
        return;
      }
      if (record.kind === "profile") {
        if (record.issuedAt > nowMs + EXCHANGE_CLOCK_SKEW_MS) throw new Error("profile was issued in the future");
        if (record.expiresAt !== undefined && record.expiresAt <= nowMs) throw new Error("profile has expired");
        if (!(await verifyDnsSignature(record.owner, exchangeSigningString(EXCHANGE_PROFILE_PREFIX, record), record.signature))) throw new Error("profile signature is invalid");
        const existing = exchangeProfiles.get(record.owner);
        if (existing) {
          if (record.issuedAt < existing.issuedAt) throw new Error("profile rollback rejected");
          if (record.issuedAt === existing.issuedAt && exchangeSigningString(EXCHANGE_PROFILE_PREFIX, existing) !== exchangeSigningString(EXCHANGE_PROFILE_PREFIX, record)) throw new Error("conflicting profile");
        }
        exchangeProfiles.set(record.owner, { ...record });
        persistState();
        respond({ type: "exchange-publish-response", ok: true, kind: "profile", id: record.owner, already: false });
        return;
      }
      throw new Error("unsupported exchange record");
    }
    if (msg.type === "exchange-query") {
      if (!exchangeRateOk(node, "query")) throw new Error("exchange query rate limit exceeded");
      const nowMs = Date.now();
      for (const [id, offer] of exchangeOffers) {
        if (offer.expiresAt <= nowMs) exchangeOffers.delete(id);
      }
      const limit = Math.max(1, Math.min(128, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 64));
      const token = typeof msg.token === "string" && msg.token.trim() ? msg.token.trim().toUpperCase() : "";
      let offers = Array.from(exchangeOffers.values());
      if (token) offers = offers.filter((o) => o.give.token === token || o.want.token === token);
      offers = offers.slice(0, limit).map((r) => ({ ...r }));
      const cancels = Array.from(exchangeCancels.values()).slice(-128).map((r) => ({ ...r }));
      const profiles = Array.from(exchangeProfiles.values()).slice(0, limit).map((r) => ({ ...r }));
      respond({ type: "exchange-query-response", ok: true, offers, cancels, profiles, authoritative: false, limit });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported exchange request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}
loadExchangeState();

/* ---------------- optional signed marketplace relay (store-and-forward only) ----------------
 * Services, device attestations, tab-open availability receipts and .mail.mesh
 * messages are client-signed records. The relay checks shape, size, expiry,
 * rate and the owner signature, then stores and forwards; it is never an
 * authority and keeps no ledger. Clients verify every record independently.
 */
const MARKET_MAX_BYTES = 132 * 1024;
const MARKET_MAX_RECORDS = 1000;
const MARKET_RATE_WINDOW_MS = 60000;
const MARKET_PUBLISH_RATE_MAX = 120;
const MARKET_QUERY_RATE_MAX = 120;
const MARKET_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MARKET_PREFIX = {
  attestation: "vision-market-attestation-v1\n",
  service: "vision-market-service-v1\n",
  availability: "vision-market-availability-v1\n",
  mail: "vision-market-mail-v1\n",
};
const marketplaceRecords = {
  attestation: new Map(),
  service: new Map(),
  availability: new Map(),
  mail: new Map(),
};
const marketplaceRate = new Map();
function marketplaceSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key !== "signature") body[key] = record[key];
  }
  return MARKET_PREFIX[record.kind] + dnsCanonicalJson(body);
}
function validateMarketplaceShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "marketplace record must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(record), "utf8"); } catch { return "marketplace record is not serializable"; }
  if (size > MARKET_MAX_BYTES) return "marketplace record is too large";
  if (record.v !== 1) return "marketplace record version must be 1";
  if (!MARKET_PREFIX[record.kind]) return "unsupported marketplace record kind";
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "marketplace record owner public key is required";
  if (typeof record.signature !== "string" || record.signature.length < 16 || record.signature.length > 2048) return "marketplace record signature is required";
  if (typeof record.nodeId !== "string" || !record.nodeId || record.nodeId.length > 128) return "marketplace record nodeId is invalid";
  if (record.kind === "attestation" || record.kind === "service") {
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return record.kind + " issuedAt is invalid";
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return record.kind + " expiresAt is invalid";
  }
  if (record.kind === "service" && (typeof record.name !== "string" || !record.name)) return "service name is invalid";
  if (record.kind === "availability") {
    if (typeof record.sessionId !== "string" || !record.sessionId) return "availability sessionId is invalid";
    if (!Number.isSafeInteger(record.seq) || record.seq < 1) return "availability seq is invalid";
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "availability issuedAt is invalid";
  }
  if (record.kind === "mail") {
    if (typeof record.id !== "string" || !record.id) return "mail id is invalid";
    if (!Number.isSafeInteger(record.sentAt) || record.sentAt < 0) return "mail sentAt is invalid";
  }
  return "";
}
function marketplaceKey(record) {
  if (record.kind === "service") return record.owner + "\n" + record.name;
  if (record.kind === "attestation") return record.owner + "\n" + record.nodeId;
  if (record.kind === "availability") return record.owner + "\n" + record.sessionId + "\n" + record.seq;
  return record.owner + "\n" + record.id;
}
function serializeMarketplace() {
  const out = {};
  for (const kind of Object.keys(marketplaceRecords)) {
    out[kind] = Array.from(marketplaceRecords[kind].values()).map((r) => ({ ...r }));
  }
  return out;
}
function loadMarketplaceState() {
  if (!persistedMarketplace) return;
  const nowMs = Date.now();
  for (const kind of Object.keys(marketplaceRecords)) {
    for (const raw of (Array.isArray(persistedMarketplace[kind]) ? persistedMarketplace[kind] : []).slice(0, MARKET_MAX_RECORDS)) {
      if (!raw || raw.kind !== kind || validateMarketplaceShape(raw)) continue;
      if (raw.expiresAt !== undefined && raw.expiresAt <= nowMs) continue;
      marketplaceRecords[kind].set(marketplaceKey(raw), { ...raw });
    }
  }
}
function marketplaceRateOk(node, kind) {
  const nowMs = Date.now();
  let rate = marketplaceRate.get(node.nodeId);
  if (!rate || nowMs - rate.windowStart >= MARKET_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0 };
    marketplaceRate.set(node.nodeId, rate);
  }
  const publishing = kind === "publish";
  const max = publishing ? MARKET_PUBLISH_RATE_MAX : MARKET_QUERY_RATE_MAX;
  if (publishing ? rate.publishes >= max : rate.queries >= max) return false;
  if (publishing) rate.publishes++;
  else rate.queries++;
  return true;
}
async function handleMarketplaceMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "marketplace-publish") {
      if (!marketplaceRateOk(node, "publish")) throw new Error("marketplace publish rate limit exceeded");
      const record = msg.record;
      const shapeError = validateMarketplaceShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      const at = record.kind === "mail" ? record.sentAt : record.issuedAt;
      if (at > nowMs + MARKET_CLOCK_SKEW_MS) throw new Error(record.kind + " record was issued in the future");
      if (record.expiresAt !== undefined && record.expiresAt <= nowMs) throw new Error(record.kind + " record has expired");
      if (!(await verifyDnsSignature(record.owner, marketplaceSigningString(record), record.signature))) throw new Error("marketplace record signature is invalid");
      const bucket = marketplaceRecords[record.kind];
      const key = marketplaceKey(record);
      const existing = bucket.get(key);
      if (existing && marketplaceSigningString(existing) === marketplaceSigningString(record)) {
        respond({ type: "marketplace-publish-response", ok: true, kind: record.kind, key, already: true });
        return;
      }
      if (record.kind === "availability" && existing) throw new Error("conflicting availability receipt");
      if (bucket.size >= MARKET_MAX_RECORDS) {
        const oldest = bucket.keys().next().value;
        if (oldest !== undefined) bucket.delete(oldest);
      }
      bucket.set(key, { ...record });
      persistState();
      respond({ type: "marketplace-publish-response", ok: true, kind: record.kind, key, already: false });
      return;
    }
    if (msg.type === "marketplace-query") {
      if (!marketplaceRateOk(node, "query")) throw new Error("marketplace query rate limit exceeded");
      const nowMs = Date.now();
      for (const kind of ["attestation", "service"]) {
        for (const [key, record] of marketplaceRecords[kind]) {
          if (record.expiresAt <= nowMs) marketplaceRecords[kind].delete(key);
        }
      }
      const limit = Math.max(1, Math.min(128, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 64));
      const kind = typeof msg.kind === "string" && MARKET_PREFIX[msg.kind] ? msg.kind : "";
      const collect = (k) => {
        if (kind && kind !== k) return [];
        return Array.from(marketplaceRecords[k].values()).slice(-limit).map((r) => ({ ...r }));
      };
      const services = collect("service");
      const attestations = collect("attestation");
      const availability = collect("availability");
      const mail = collect("mail");
      respond({ type: "marketplace-query-response", ok: true, records: [...services, ...attestations, ...availability, ...mail], services, attestations, availability, mail, authoritative: false, limit });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported marketplace request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}
loadMarketplaceState();

/* ---------------- optional signed cross-chain relay (store-and-forward only) ----------------
 * Payment requests and non-custodial swap records (proposal, accept, funding,
 * claim, refund) are owner-signed objects. The relay validates shape, size,
 * expiry, rate and the owner signature, stores the record, and never holds
 * funds, keys or a ledger and never broadcasts chain transactions. Clients
 * verify every record and check funding/claims through their own RPC adapter.
 */
const CROSS_MAX_BYTES = 16 * 1024;
const CROSS_MAX_RECORDS = 2000;
const CROSS_RATE_WINDOW_MS = 60000;
const CROSS_PUBLISH_RATE_MAX = 120;
const CROSS_QUERY_RATE_MAX = 120;
const CROSS_CLOCK_SKEW_MS = 5 * 60 * 1000;
const CROSS_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const CROSS_PREFIX = {
  "payment-request": "vision-crosschain-payment-request-v1\n",
  "swap-proposal": "vision-crosschain-swap-proposal-v1\n",
  "swap-accept": "vision-crosschain-swap-accept-v1\n",
  "swap-funding": "vision-crosschain-swap-funding-v1\n",
  "swap-claim": "vision-crosschain-swap-claim-v1\n",
  "swap-refund": "vision-crosschain-swap-refund-v1\n",
};
const crosschainRecords = {
  "payment-request": new Map(),
  "swap-proposal": new Map(),
  "swap-accept": new Map(),
  "swap-funding": new Map(),
  "swap-claim": new Map(),
  "swap-refund": new Map(),
};
const crosschainRate = new Map();
const CROSS_ID_RE = /^[A-Za-z0-9_.:-]{4,96}$/;
const CROSS_HASH_RE = /^[0-9a-f]{64}$/;
const CROSS_UTXO_CHAINS = new Set(["bitcoin", "bitcoin-testnet", "litecoin", "dogecoin"]);
function crosschainSigningString(record) {
  const body = {};
  for (const key of Object.keys(record || {})) {
    if (key !== "signature") body[key] = record[key];
  }
  return CROSS_PREFIX[record.kind] + dnsCanonicalJson(body);
}
function crosschainAmountOk(value) {
  return !!value && typeof value === "object" && typeof value.asset === "string" && /^\d+$/.test(String(value.amount || "")) && Number.isInteger(value.decimals) && value.decimals >= 0 && value.decimals <= 36;
}
function validateCrosschainShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "crosschain record must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(record), "utf8"); } catch { return "crosschain record is not serializable"; }
  if (size > CROSS_MAX_BYTES) return "crosschain record is too large";
  if (record.v !== 1) return "crosschain record version must be 1";
  if (!CROSS_PREFIX[record.kind]) return "unsupported crosschain record kind";
  if (!CROSS_ID_RE.test(String(record.id || ""))) return "crosschain record id is invalid";
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "crosschain record owner public key is required";
  if (typeof record.nodeId !== "string" || !record.nodeId || record.nodeId.length > 128) return "crosschain record nodeId is invalid";
  if (typeof record.signature !== "string" || record.signature.length < 16 || record.signature.length > 2048) return "crosschain record signature is required";
  if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "crosschain record issuedAt is invalid";
  if (record.expiresAt !== undefined) {
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "crosschain record expiresAt is invalid";
    if (record.expiresAt - record.issuedAt > CROSS_MAX_LIFETIME_MS) return "crosschain record lifetime exceeds 7 days";
  }
  const kind = record.kind;
  if (kind === "payment-request") {
    if (!Number.isSafeInteger(record.expiresAt)) return "payment request expiresAt is required";
    if (typeof record.chainId !== "string" || !record.chainId) return "payment request chainId is required";
    if (typeof record.asset !== "string" || !record.asset) return "payment request asset is required";
    if (!/^\d+$/.test(String(record.amount || ""))) return "payment request amount is invalid";
    if (!Number.isInteger(record.decimals) || record.decimals < 0 || record.decimals > 36) return "payment request decimals are invalid";
    if (typeof record.payeeAddress !== "string" || !record.payeeAddress) return "payment request payeeAddress is required";
  }
  if (kind === "swap-proposal") {
    if (!Number.isSafeInteger(record.expiresAt)) return "swap proposal expiresAt is required";
    if (!CROSS_HASH_RE.test(String(record.hashLock || ""))) return "swap proposal hashLock is invalid";
    if (!crosschainAmountOk(record.give) || !crosschainAmountOk(record.want)) return "swap proposal give/want amounts are invalid";
    if (!Number.isSafeInteger(record.giveDeadlineMs) || !Number.isSafeInteger(record.wantDeadlineMs)) return "swap proposal deadlines are invalid";
    if (record.giveDeadlineMs <= record.issuedAt || record.wantDeadlineMs < record.giveDeadlineMs + 10 * 60 * 1000) return "swap proposal deadlines are invalid";
    if (record.expiresAt <= record.wantDeadlineMs) return "swap proposal expiresAt must be after wantDeadlineMs";
    if (typeof record.makerGiveRefundAddress !== "string" || !record.makerGiveRefundAddress || typeof record.makerWantReceiveAddress !== "string" || !record.makerWantReceiveAddress) return "swap proposal maker addresses are required";
  }
  if (kind === "swap-accept") {
    if (!CROSS_ID_RE.test(String(record.proposalId || ""))) return "swap accept proposalId is invalid";
    if (!CROSS_HASH_RE.test(String(record.proposalDigest || ""))) return "swap accept proposalDigest is invalid";
    if (typeof record.takerGivePayoutAddress !== "string" || !record.takerGivePayoutAddress || typeof record.takerWantRefundAddress !== "string" || !record.takerWantRefundAddress) return "swap accept taker addresses are required";
  }
  if (kind === "swap-funding" || kind === "swap-claim" || kind === "swap-refund") {
    if (!CROSS_ID_RE.test(String(record.swapId || ""))) return kind + " swapId is invalid";
    if (record.role !== "maker" && record.role !== "taker") return kind + " role is invalid";
    if (record.leg !== "give" && record.leg !== "want") return kind + " leg is invalid";
    if (kind === "swap-claim") {
      if ((record.role === "maker" && record.leg !== "want") || (record.role === "taker" && record.leg !== "give")) return kind + " role/leg mismatch";
    }
    else if ((record.role === "maker" && record.leg !== "give") || (record.role === "taker" && record.leg !== "want")) return kind + " role/leg mismatch";
    if (typeof record.chainId !== "string" || !record.chainId) return kind + " chainId is required";
    if (typeof record.txRef !== "string" || !record.txRef || record.txRef.length > 200) return kind + " txRef is required";
    if (kind === "swap-funding") {
      if (typeof record.asset !== "string" || !record.asset || !/^\d+$/.test(String(record.amount || "")) || !Number.isInteger(record.decimals)) return "swap funding amount is invalid";
      if (typeof record.address !== "string" || !record.address) return "swap funding address is required";
      if (CROSS_UTXO_CHAINS.has(record.chainId) && (!Number.isInteger(record.outputIndex) || record.outputIndex < 0)) return "UTXO swap funding outputIndex is invalid";
    }
    if (kind === "swap-claim" && !CROSS_HASH_RE.test(String(record.preimage || ""))) return "swap claim preimage is invalid";
  }
  return "";
}
function crosschainKey(record) {
  return record.owner + "\n" + record.id;
}
function serializeCrosschain() {
  const out = {};
  for (const kind of Object.keys(crosschainRecords)) {
    out[kind] = Array.from(crosschainRecords[kind].values()).map((r) => ({ ...r }));
  }
  return out;
}
function loadCrosschainState() {
  if (!persistedCrosschain) return;
  const nowMs = Date.now();
  for (const kind of Object.keys(crosschainRecords)) {
    for (const raw of (Array.isArray(persistedCrosschain[kind]) ? persistedCrosschain[kind] : []).slice(0, CROSS_MAX_RECORDS)) {
      if (!raw || raw.kind !== kind || validateCrosschainShape(raw)) continue;
      if (kind === "payment-request" && raw.expiresAt <= nowMs) continue;
      crosschainRecords[kind].set(crosschainKey(raw), { ...raw });
    }
  }
}
function crosschainRateOk(node, kind) {
  const nowMs = Date.now();
  let rate = crosschainRate.get(node.nodeId);
  if (!rate || nowMs - rate.windowStart >= CROSS_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0 };
    crosschainRate.set(node.nodeId, rate);
  }
  const publishing = kind === "publish";
  const max = publishing ? CROSS_PUBLISH_RATE_MAX : CROSS_QUERY_RATE_MAX;
  if (publishing ? rate.publishes >= max : rate.queries >= max) return false;
  if (publishing) rate.publishes++;
  else rate.queries++;
  return true;
}
async function handleCrosschainMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "crosschain-publish") {
      if (!crosschainRateOk(node, "publish")) throw new Error("crosschain publish rate limit exceeded");
      const record = msg.record;
      const shapeError = validateCrosschainShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      if (record.issuedAt > nowMs + CROSS_CLOCK_SKEW_MS) throw new Error("crosschain record was issued in the future");
      if (record.expiresAt !== undefined && record.expiresAt <= nowMs) throw new Error("crosschain record has expired");
      if (!(await verifyDnsSignature(record.owner, crosschainSigningString(record), record.signature))) throw new Error("crosschain record signature is invalid");
      const bucket = crosschainRecords[record.kind];
      const key = crosschainKey(record);
      const existing = bucket.get(key);
      if (existing && crosschainSigningString(existing) === crosschainSigningString(record)) {
        respond({ type: "crosschain-publish-response", ok: true, kind: record.kind, key, already: true });
        return;
      }
      if (existing) throw new Error("conflicting crosschain record");
      if (bucket.size >= CROSS_MAX_RECORDS) {
        const oldest = bucket.keys().next().value;
        if (oldest !== undefined) bucket.delete(oldest);
      }
      bucket.set(key, { ...record });
      persistState();
      respond({ type: "crosschain-publish-response", ok: true, kind: record.kind, key, already: false });
      return;
    }
    if (msg.type === "crosschain-query") {
      if (!crosschainRateOk(node, "query")) throw new Error("crosschain query rate limit exceeded");
      const nowMs = Date.now();
      for (const [key, record] of crosschainRecords["payment-request"]) {
        if (record.expiresAt <= nowMs) crosschainRecords["payment-request"].delete(key);
      }
      const limit = Math.max(1, Math.min(128, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 64));
      const kind = typeof msg.kind === "string" && CROSS_PREFIX[msg.kind] ? msg.kind : "";
      const collect = (k) => {
        if (kind && kind !== k) return [];
        return Array.from(crosschainRecords[k].values()).slice(-limit).map((r) => ({ ...r }));
      };
      const paymentRequests = collect("payment-request");
      const proposals = collect("swap-proposal");
      const acceptances = collect("swap-accept");
      const fundings = collect("swap-funding");
      const claims = collect("swap-claim");
      const refunds = collect("swap-refund");
      respond({
        type: "crosschain-query-response",
        ok: true,
        records: [...proposals, ...acceptances, ...fundings, ...claims, ...refunds, ...paymentRequests],
        paymentRequests, proposals, acceptances, fundings, claims, refunds,
        authoritative: false, limit,
      });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported crosschain request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}
loadCrosschainState();

/* ---------------- optional federated telephony provider / number directory ----------------
 * A provider node leases a pool of PSTN numbers from an upstream carrier and
 * sub-allocates them to authenticated mesh devices. The provider signs an
 * allocation proof; the device owner signs the number record. Any node may
 * host the signed telephony directory (same trust model as mesh DNS: clients
 * verify signatures, pins, expiry, rollback, rotation and revocation). The
 * gateway never stores upstream carrier credentials in records or exposes
 * them to browsers.
 */
const TEL_RECORD_VERSION = 1;
const MAX_TEL_RECORD_BYTES = 8192;
const MAX_TEL_RECORDS = 2000;
const MAX_TEL_ALLOCATIONS = 1000;
const MAX_TEL_POOL = 500;
const MAX_TEL_QUERY_LIMIT = 8;
const MAX_TEL_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TEL_ALLOCATION_LIFETIME_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const TEL_RATE_WINDOW_MS = 60000;
const TEL_RATE_MAX = 120;
const TEL_PUBLISH_RATE_MAX = 30;
const TEL_ALLOCATE_RATE_MAX = 10;
const TEL_CALL_RATE_MAX = 60;
const TEL_CLOCK_SKEW_MS = 5 * 60 * 1000;
const TEL_CAPABILITIES = ["voice", "sms", "mms", "voicemail"];
const TEL_SUFFIX = ".tel.mesh";
const TEL_PROVIDER_SUFFIX = ".provider.tel.mesh";
const TEL_PROVIDER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const TEL_PREFIX_RE = /^\+\d{1,15}$/;
const TEL_E164_RE = /^\+[1-9]\d{6,14}$/;
const MAX_TEL_CALLS = 200;
const TEL_CALL_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TEL_SDP_BYTES = 16384;
const TEL_CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const TEL_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;
const TEL_REPLAY_MAX = 5000;
const telRecords = new Map();
const telRate = new Map();
const telRequestReplays = new Map();
const telCalls = new Map();
const telState = { key: null, allocations: [] };
let telKey = null;
let telEnabled = false;
let telPstnAdapter = null;
let telProviderId = "";
let telNumbers = [];
let telPrefixes = [];
let telCapabilities = [];
let telProviderRecord = null;

function normalizeTelE164(input) {
  let raw = String(input == null ? "" : input).trim();
  if (!raw) throw new Error("phone number is required");
  if (/^tel:/i.test(raw)) raw = raw.slice(4);
  raw = raw.replace(/[\s().-]+/g, "");
  if (raw.startsWith("00")) raw = "+" + raw.slice(2);
  else if (!raw.startsWith("+")) {
    if (!/^\d+$/.test(raw)) throw new Error("phone number must be in international E.164 format");
    raw = "+" + raw;
  }
  if (!/^\+\d+$/.test(raw)) throw new Error("phone number contains unsupported characters");
  const digits = raw.slice(1);
  if (digits.length < 7 || digits.length > 15) throw new Error("phone number must contain 7..15 digits");
  if (digits.startsWith("0")) throw new Error("E.164 country code cannot start with 0");
  if (!TEL_E164_RE.test("+" + digits)) throw new Error("invalid E.164 phone number");
  return "+" + digits;
}
function telNumberName(input) {
  return normalizeTelE164(input).slice(1) + TEL_SUFFIX;
}
function normalizeTelProviderId(input) {
  const id = String(input == null ? "" : input).trim().toLowerCase();
  if (!TEL_PROVIDER_ID_RE.test(id)) throw new Error("provider id must be 2..32 lowercase letters, digits or hyphens");
  return id;
}
function telProviderName(providerId) {
  return normalizeTelProviderId(providerId) + TEL_PROVIDER_SUFFIX;
}
function normalizeTelCapabilities(input, allowEmpty = false) {
  if (!Array.isArray(input)) throw new Error("capabilities must be an array");
  const out = [];
  for (const raw of input) {
    const cap = String(raw || "").trim().toLowerCase();
    if (!TEL_CAPABILITIES.includes(cap)) throw new Error("unsupported telephony capability: " + raw);
    if (!out.includes(cap)) out.push(cap);
  }
  if (!out.length && !allowEmpty) throw new Error("at least one telephony capability is required");
  return out.sort();
}
function normalizeTelPrefixes(input) {
  if (!Array.isArray(input)) throw new Error("prefixes must be an array");
  const out = [];
  for (const rawInput of input) {
    let raw = String(rawInput == null ? "" : rawInput).trim().replace(/[\s().-]+/g, "");
    if (raw.startsWith("00")) raw = "+" + raw.slice(2);
    else if (/^\d+$/.test(raw)) raw = "+" + raw;
    if (!TEL_PREFIX_RE.test(raw) || raw.startsWith("+0")) throw new Error("prefix must be + followed by 1..15 digits");
    if (!out.includes(raw)) out.push(raw);
  }
  if (out.length > 32) throw new Error("too many number prefixes");
  return out.sort();
}
function normalizeTelRoutes(input, allowEmpty = false) {
  if (input == null) input = [];
  if (!Array.isArray(input)) throw new Error("routes must be an array");
  if (input.length > 4) throw new Error("too many telephony routes");
  if (!input.length && !allowEmpty) throw new Error("at least one telephony route is required");
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("route must be an object");
    const nodeId = String(raw.nodeId || "").trim();
    if (!nodeId || nodeId.length > 128) throw new Error("route nodeId is required");
    const route = { nodeId };
    if (raw.onion) {
      const onion = String(raw.onion).trim().toLowerCase();
      if (!/^[a-z2-7]{56}\.onion$/.test(onion)) throw new Error("route onion must be a v3 onion address");
      route.onion = onion;
    }
    if (raw.priority !== undefined) {
      const priority = Number(raw.priority);
      if (!Number.isInteger(priority) || priority < 0 || priority > 1000) throw new Error("route priority must be 0..1000");
      route.priority = priority;
    }
    out.push(route);
  }
  return out.sort((a, b) => (a.priority ?? 500) - (b.priority ?? 500));
}
function parseTelNumberList(raw) {
  const parts = String(raw || "").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const number = normalizeTelE164(part);
    if (!out.includes(number)) out.push(number);
  }
  if (out.length > MAX_TEL_POOL) throw new Error("telephony number pool is too large");
  return out;
}
function commonTelPrefix(numbers) {
  if (!numbers.length) return [];
  let prefix = numbers[0];
  for (const number of numbers.slice(1)) {
    while (!number.startsWith(prefix) && prefix.length > 2) prefix = prefix.slice(0, -1);
  }
  return prefix.length >= 2 ? [prefix] : [];
}
function telStripSignature(record) {
  const body = {};
  for (const key of Object.keys(record || {})) if (key !== "signature") body[key] = record[key];
  return body;
}
function telRecordSigningString(record) {
  return "vision-mesh-tel-v1\n" + dnsCanonicalJson(telStripSignature(record));
}
function telRotationSigningString(record) {
  const body = telStripSignature(record);
  if (body.rotation) {
    const rotation = { ...body.rotation };
    delete rotation.signature;
    body.rotation = rotation;
  }
  return "vision-mesh-tel-rotate-v1\n" + dnsCanonicalJson(body);
}
function telAllocationSigningString(allocation) {
  return "vision-mesh-tel-allocate-v1\n" + dnsCanonicalJson(telStripSignature(allocation));
}
function telRequestSigningString(request) {
  const body = {};
  for (const key of Object.keys(request || {})) {
    if (key === "signature" || key === "id") continue;
    body[key] = request[key];
  }
  return "vision-mesh-tel-request-v1\n" + dnsCanonicalJson(body);
}
function telCallSignalSigningString(signal) {
  const body = {};
  for (const key of Object.keys(signal || {})) {
    if (key === "signature") continue;
    body[key] = signal[key];
  }
  return "vision-mesh-tel-signal-v1\n" + dnsCanonicalJson(body);
}
function telPruneReplays(nowMs) {
  if (telRequestReplays.size < 256) return;
  for (const [signature, issuedAt] of telRequestReplays) {
    if (nowMs - issuedAt > TEL_REQUEST_MAX_AGE_MS) telRequestReplays.delete(signature);
  }
}
/** Telephony requests carry an explicit owner key and signature. The
 * WebSocket session is only a relay: it is never treated as sender identity. */
async function verifyTelRequest(msg, opts = {}) {
  const owner = typeof msg.owner === "string" ? msg.owner.trim() : "";
  const hasSignature = typeof msg.signature === "string" && msg.signature.trim();
  if (!owner && !hasSignature && opts.optional) return { ok: true, owner: "", signed: false };
  if (!owner || owner.length > 1024) throw new Error("telephony request owner public key is required");
  if (!Number.isSafeInteger(msg.issuedAt) || msg.issuedAt < 0) throw new Error("telephony request issuedAt is required");
  const nowMs = Date.now();
  if (msg.issuedAt > nowMs + TEL_CLOCK_SKEW_MS) throw new Error("telephony request was issued in the future");
  if (nowMs - msg.issuedAt > TEL_REQUEST_MAX_AGE_MS) throw new Error("telephony request is stale");
  if (typeof msg.signature !== "string" || !msg.signature.trim() || msg.signature.length > 2048) throw new Error("telephony request signature is required");
  if (!(await verifyDnsSignature(owner, telRequestSigningString(msg), msg.signature))) {
    throw new Error("telephony request signature is invalid");
  }
  if (!opts.allowReplay) {
    if (telRequestReplays.has(msg.signature)) throw new Error("telephony request replay rejected");
    telPruneReplays(nowMs);
    if (telRequestReplays.size >= TEL_REPLAY_MAX) {
      const oldest = telRequestReplays.keys().next().value;
      if (oldest !== undefined) telRequestReplays.delete(oldest);
    }
    telRequestReplays.set(msg.signature, msg.issuedAt);
  }
  return { ok: true, owner, signed: true };
}
function validateTelAllocationShape(allocation) {
  if (!allocation || typeof allocation !== "object" || Array.isArray(allocation)) return "allocation must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(allocation), "utf8"); } catch { return "allocation is not serializable"; }
  if (size > MAX_TEL_RECORD_BYTES) return "allocation is too large";
  if (allocation.v !== TEL_RECORD_VERSION) return "allocation version must be " + TEL_RECORD_VERSION;
  try { if (normalizeTelE164(allocation.number) !== allocation.number) return "allocation number must be canonical E.164"; } catch (e) { return e && e.message ? e.message : "invalid allocation number"; }
  if (typeof allocation.nodeId !== "string" || !allocation.nodeId.trim() || allocation.nodeId.length > 128) return "allocation nodeId is required";
  if (typeof allocation.owner !== "string" || !allocation.owner.trim() || allocation.owner.length > 1024) return "allocation owner public key is required";
  try { if (normalizeTelProviderId(allocation.providerId) !== allocation.providerId) return "allocation providerId must be canonical"; } catch (e) { return e && e.message ? e.message : "invalid allocation providerId"; }
  if (typeof allocation.providerKey !== "string" || !allocation.providerKey.trim() || allocation.providerKey.length > 1024) return "allocation providerKey is required";
  if (!Array.isArray(allocation.capabilities) || !allocation.capabilities.length || allocation.capabilities.length > 4) return "allocation capabilities are invalid";
  const caps = new Set();
  for (const cap of allocation.capabilities) {
    if (!TEL_CAPABILITIES.includes(cap) || caps.has(cap)) return "allocation capability is invalid: " + cap;
    caps.add(cap);
  }
  if (!Number.isSafeInteger(allocation.issuedAt) || allocation.issuedAt < 0) return "allocation issuedAt is invalid";
  if (!Number.isSafeInteger(allocation.expiresAt) || allocation.expiresAt <= allocation.issuedAt) return "allocation expiresAt must be after issuedAt";
  if (allocation.expiresAt - allocation.issuedAt > MAX_TEL_ALLOCATION_LIFETIME_MS) return "allocation lifetime is too long";
  if (typeof allocation.signature !== "string" || !allocation.signature.trim() || allocation.signature.length > 2048) return "allocation signature is required";
  return "";
}
function validateTelRecordShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "record must be an object";
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(record), "utf8"); } catch { return "record is not serializable"; }
  if (size > MAX_TEL_RECORD_BYTES) return "record is too large";
  if (record.v !== TEL_RECORD_VERSION) return "record version must be " + TEL_RECORD_VERSION;
  if (record.kind !== "provider" && record.kind !== "number") return "record kind must be provider or number";
  let canonical;
  try { canonical = normalizeDnsName(record.name); } catch (e) { return e && e.message ? e.message : "invalid record name"; }
  if (canonical !== record.name) return "record name must be canonical lowercase";
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024) return "record owner public key is required";
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) return "record seq must be a positive integer";
  if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > 86400) return "record ttl is invalid";
  if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) return "record issuedAt is invalid";
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt) return "record expiresAt is invalid";
  if (record.expiresAt - record.issuedAt > MAX_TEL_LIFETIME_MS) return "record lifetime is too long";
  if (record.revoked !== undefined && typeof record.revoked !== "boolean") return "record revoked must be boolean";
  if (record.rotation !== undefined) {
    if (!record.rotation || typeof record.rotation !== "object" || typeof record.rotation.from !== "string" || !record.rotation.from.trim() || typeof record.rotation.signature !== "string" || !record.rotation.signature.trim()) return "record rotation proof is invalid";
  }
  if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048) return "record signature is required";
  if (record.kind === "provider") {
    try {
      if (normalizeTelProviderId(record.providerId) !== record.providerId) return "providerId must be canonical";
      if (telProviderName(record.providerId) !== record.name) return "provider record name does not match providerId";
    } catch (e) { return e && e.message ? e.message : "invalid providerId"; }
    if (!Array.isArray(record.prefixes) || record.prefixes.length > 32 || (!record.prefixes.length && record.revoked !== true)) return "provider prefixes are invalid";
    const seen = new Set();
    for (const prefix of record.prefixes) {
      if (typeof prefix !== "string" || !TEL_PREFIX_RE.test(prefix) || prefix.startsWith("+0") || seen.has(prefix)) return "provider prefix is invalid: " + prefix;
      seen.add(prefix);
    }
    if (!Array.isArray(record.capabilities) || record.capabilities.length > 4 || (!record.capabilities.length && record.revoked !== true)) return "provider capabilities are invalid";
    const caps = new Set();
    for (const cap of record.capabilities) {
      if (!TEL_CAPABILITIES.includes(cap) || caps.has(cap)) return "provider capability is invalid: " + cap;
      caps.add(cap);
    }
    if (record.nodeId !== undefined && (typeof record.nodeId !== "string" || record.nodeId.length > 128)) return "provider nodeId is invalid";
    if (record.regions !== undefined && (!Array.isArray(record.regions) || record.regions.length > 16 || record.regions.some((r) => typeof r !== "string" || !r.trim() || r.length > 64))) return "provider regions are invalid";
    if (record.pricing !== undefined) {
      if (!record.pricing || typeof record.pricing !== "object" || Array.isArray(record.pricing)) return "provider pricing is invalid";
      for (const key of ["voicePerMinuteMicros", "smsMicros"]) {
        const value = record.pricing[key];
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000_000)) return "provider pricing." + key + " is invalid";
      }
    }
    return "";
  }
  try {
    if (normalizeTelE164(record.number) !== record.number) return "number must be canonical E.164";
    if (telNumberName(record.number) !== record.name) return "number record name does not match number";
  } catch (e) { return e && e.message ? e.message : "invalid phone number"; }
  try { if (normalizeTelProviderId(record.providerId) !== record.providerId) return "providerId must be canonical"; } catch (e) { return e && e.message ? e.message : "invalid providerId"; }
  if (typeof record.providerKey !== "string" || !record.providerKey.trim() || record.providerKey.length > 1024) return "providerKey is required";
  if (!Array.isArray(record.capabilities) || record.capabilities.length > 4 || (!record.capabilities.length && record.revoked !== true)) return "number capabilities are invalid";
  const caps = new Set();
  for (const cap of record.capabilities) {
    if (!TEL_CAPABILITIES.includes(cap) || caps.has(cap)) return "number capability is invalid: " + cap;
    caps.add(cap);
  }
  if (!Array.isArray(record.routes) || record.routes.length > 4) return "number routes are invalid";
  for (let i = 0; i < record.routes.length; i++) {
    const route = record.routes[i];
    if (!route || typeof route !== "object" || Array.isArray(route) || typeof route.nodeId !== "string" || !route.nodeId.trim() || route.nodeId.length > 128) return "routes[" + i + "].nodeId is invalid";
    if (route.onion !== undefined && route.onion !== "" && (typeof route.onion !== "string" || !/^[a-z2-7]{56}\.onion$/.test(route.onion))) return "routes[" + i + "].onion is invalid";
    if (route.priority !== undefined && (!Number.isInteger(route.priority) || route.priority < 0 || route.priority > 1000)) return "routes[" + i + "].priority is invalid";
  }
  if (record.allocation !== undefined) {
    const allocError = validateTelAllocationShape(record.allocation);
    if (allocError) return "allocation: " + allocError;
  } else if (record.revoked !== true) return "number record requires a provider allocation proof";
  return "";
}
function ensureTelKey() {
  if (telKey) return telKey;
  let der = telState.key ? Buffer.from(telState.key, "base64") : null;
  let privateKey = null;
  if (der) {
    try { privateKey = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }); } catch { privateKey = null; }
  }
  if (!privateKey) {
    const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    privateKey = pair.privateKey;
    der = privateKey.export({ format: "der", type: "pkcs8" });
    telState.key = der.toString("base64");
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const spki = publicKey.export({ format: "der", type: "spki" });
  const raw = spki.subarray(spki.length - 65);
  telKey = { privateKey, publicKey, pub: raw.toString("base64url"), pkcs8: der };
  return telKey;
}
function telSign(message) {
  const key = ensureTelKey();
  const sig = crypto.sign("sha256", Buffer.from(String(message), "utf8"), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return sig.toString("base64url");
}
function buildTelProviderRecord(seq, issuedAt, expiresAt) {
  const key = ensureTelKey();
  const body = {
    v: TEL_RECORD_VERSION,
    kind: "provider",
    providerId: telProviderId,
    name: telProviderName(telProviderId),
    owner: key.pub,
    prefixes: telPrefixes.slice(),
    capabilities: telCapabilities.slice(),
    seq,
    ttl: 3600,
    issuedAt,
    expiresAt,
    revoked: false,
  };
  return { ...body, signature: telSign(telRecordSigningString(body)) };
}
function ensureTelProviderRecord() {
  if (!telEnabled) return null;
  const key = ensureTelKey();
  const name = telProviderName(telProviderId);
  const existing = telRecords.get(name);
  if (existing && existing.revoked) {
    telProviderRecord = existing;
    return existing;
  }
  if (existing && existing.owner !== key.pub) throw new Error("provider id is already owned by another key");
  const nowMs = Date.now();
  const sameConfig = existing &&
    existing.providerId === telProviderId &&
    existing.owner === key.pub &&
    JSON.stringify(existing.prefixes) === JSON.stringify(telPrefixes) &&
    JSON.stringify(existing.capabilities) === JSON.stringify(telCapabilities);
  if (sameConfig && existing.expiresAt - nowMs > 24 * 60 * 60 * 1000) {
    telProviderRecord = existing;
    return existing;
  }
  const seq = existing ? existing.seq + 1 : 1;
  const issuedAt = nowMs;
  const expiresAt = nowMs + 7 * 24 * 60 * 60 * 1000;
  const record = buildTelProviderRecord(seq, issuedAt, expiresAt);
  if (!existing && telRecords.size >= MAX_TEL_RECORDS) {
    const oldest = telRecords.keys().next().value;
    if (oldest !== undefined) telRecords.delete(oldest);
  }
  telRecords.set(record.name, { ...record });
  telProviderRecord = { ...record };
  persistState();
  return record;
}
function serializeTelephony() {
  if (!telState.key && !telState.allocations.length && !telRecords.size) return persistedTelephony || null;
  return {
    key: telState.key || null,
    allocations: telState.allocations.slice(0, MAX_TEL_ALLOCATIONS).map((a) => ({ ...a })),
    records: Array.from(telRecords.values()).slice(0, MAX_TEL_RECORDS).map((r) => ({ ...r })),
  };
}
function loadTelephonyState() {
  if (persistedTelephony && typeof persistedTelephony === "object") {
    if (typeof persistedTelephony.key === "string" && persistedTelephony.key) telState.key = persistedTelephony.key;
    if (Array.isArray(persistedTelephony.allocations)) {
      telState.allocations = persistedTelephony.allocations
        .filter((a) => !validateTelAllocationShape(a))
        .slice(0, MAX_TEL_ALLOCATIONS)
        .map((a) => ({ ...a }));
    }
    if (Array.isArray(persistedTelephony.records)) {
      for (const raw of persistedTelephony.records.slice(0, MAX_TEL_RECORDS)) {
        if (validateTelRecordShape(raw)) continue;
        const existing = telRecords.get(raw.name);
        if (!existing || raw.seq > existing.seq) telRecords.set(raw.name, { ...raw });
      }
    }
  }
  if (!opts.telProviderId) {
    initTelPstnAdapter();
    return;
  }
  try {
    telProviderId = normalizeTelProviderId(opts.telProviderId);
    telNumbers = parseTelNumberList(opts.telNumbers);
    telCapabilities = normalizeTelCapabilities(String(opts.telCapabilities || "voice,sms,voicemail").split(",").map((s) => s.trim()).filter(Boolean));
    const configuredPrefixes = String(opts.telPrefixes || "").split(",").map((s) => s.trim()).filter(Boolean);
    telPrefixes = configuredPrefixes.length ? normalizeTelPrefixes(configuredPrefixes) : commonTelPrefix(telNumbers);
    if (!telPrefixes.length) throw new Error("telephony provider requires --tel-prefixes or --tel-numbers");
    telEnabled = true;
    ensureTelKey();
    ensureTelProviderRecord();
    log("telephony provider role enabled", telProviderId, "numbers:" + telNumbers.length, "prefixes:" + telPrefixes.join(","));
  } catch (e) {
    telEnabled = false;
    log("telephony role disabled:", e && e.message ? e.message : e);
  }
  initTelPstnAdapter();
}
function telRateOk(owner, kind) {
  const nowMs = Date.now();
  const key = String(owner || "");
  let rate = telRate.get(key);
  if (!rate || nowMs - rate.windowStart >= TEL_RATE_WINDOW_MS) {
    rate = { windowStart: nowMs, queries: 0, publishes: 0, allocations: 0, calls: 0 };
    telRate.set(key, rate);
  }
  if (kind === "publish") {
    if (rate.publishes >= TEL_PUBLISH_RATE_MAX) return false;
    rate.publishes++;
    return true;
  }
  if (kind === "allocate") {
    if (rate.allocations >= TEL_ALLOCATE_RATE_MAX) return false;
    rate.allocations++;
    return true;
  }
  if (kind === "call") {
    if (rate.calls >= TEL_CALL_RATE_MAX) return false;
    rate.calls++;
    return true;
  }
  if (rate.queries >= TEL_RATE_MAX) return false;
  rate.queries++;
  return true;
}
function telAllocationDays() {
  const raw = Number(opts.telAllocationDays);
  return Math.max(1, Math.min(3650, Number.isFinite(raw) ? Math.trunc(raw) : 365));
}
function createMockPstnAdapter() {
  const calls = new Map();
  return {
    name: "mock",
    async dial({ callId, from, to, sdp }) {
      calls.set(callId, { callId, from, to, sdp, state: "ringing", at: Date.now() });
      return {
        ok: true,
        state: "ringing",
        answerSdp: "v=0\r\no=vision-mock 0 0 IN IP4 127.0.0.1\r\ns=Vision Mock PSTN\r\nt=0 0\r\na=recvonly\r\n",
      };
    },
    async signal({ callId, type }) {
      const entry = calls.get(callId) || { callId, state: "ringing", at: Date.now() };
      if (type === "answer") entry.state = "active";
      else if (type === "hold") entry.state = "held";
      else if (type === "resume") entry.state = "active";
      calls.set(callId, entry);
      return { ok: true, state: entry.state };
    },
    async hangup({ callId }) {
      const entry = calls.get(callId);
      if (entry) entry.state = "ended";
      calls.delete(callId);
      return { ok: true };
    },
  };
}
function initTelPstnAdapter() {
  const wanted = String(opts.telPstnAdapter || "").trim().toLowerCase();
  if (!wanted) return;
  if (wanted === "mock") {
    telPstnAdapter = createMockPstnAdapter();
    log("telephony PSTN adapter enabled (mock, development only)");
    return;
  }
  log("telephony PSTN adapter disabled: unsupported adapter " + wanted);
}
function telCleanupCalls() {
  const nowMs = Date.now();
  for (const [callId, call] of telCalls) {
    if (call.state === "ended") {
      if (nowMs - (call.endedAt || call.updatedAt) > 5 * 60 * 1000) telCalls.delete(callId);
    } else if (nowMs - call.updatedAt > TEL_CALL_TTL_MS) telCalls.delete(callId);
  }
  while (telCalls.size > MAX_TEL_CALLS) {
    const oldest = telCalls.keys().next().value;
    if (oldest === undefined) break;
    telCalls.delete(oldest);
  }
}
function telDeliverPeerFrame(from, to, frame) {
  const target = nodes.get(to);
  if (target && !target.conn.closed) {
    target.conn.sendJSON({ type: "peer-frame", from, frame });
    return { delivered: true, queued: false };
  }
  const nowMs = Date.now();
  const box = (peerMailboxes.get(to) || [])
    .filter((entry) => entry && nowMs - entry.at <= PEER_MAILBOX_TTL_MS)
    .slice(-(PEER_MAILBOX_MAX - 1));
  box.push({ from, frame, at: nowMs });
  peerMailboxes.set(to, box);
  return { delivered: false, queued: true };
}
function validateTelCallId(raw) {
  const callId = String(raw || "").trim();
  if (!TEL_CALL_ID_RE.test(callId)) throw new Error("call id is invalid");
  return callId;
}
function validateTelSdp(sdp) {
  if (typeof sdp !== "string" || !sdp) throw new Error("SDP offer is required");
  if (Buffer.byteLength(sdp, "utf8") > MAX_TEL_SDP_BYTES) throw new Error("SDP is too large");
  return sdp;
}

async function handleTelephonyMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  try {
    if (msg.type === "tel-info") {
      if (!telEnabled) throw new Error("telephony provider role is not enabled");
      const providerRecord = ensureTelProviderRecord();
      if (!providerRecord || providerRecord.revoked) throw new Error("telephony provider is revoked");
      const nowMs = Date.now();
      const active = telState.allocations.filter((a) => a.expiresAt > nowMs);
      const used = new Set(active.map((a) => a.number));
      respond({
        type: "tel-info-response",
        ok: true,
        role: "telephony-provider",
        providerId: telProviderId,
        pubkey: ensureTelKey().pub,
        prefixes: telPrefixes.slice(),
        capabilities: telCapabilities.slice(),
        poolSize: telNumbers.length,
        available: telNumbers.filter((n) => !used.has(n)).length,
        allocationDays: telAllocationDays(),
        providerRecord,
      });
      return;
    }
    if (msg.type === "tel-allocate") {
      if (!telEnabled) throw new Error("telephony provider role is not enabled");
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      if (!telRateOk(owner, "allocate")) throw new Error("telephony allocation rate limit exceeded");
      const providerRecord = ensureTelProviderRecord();
      if (!providerRecord || providerRecord.revoked) throw new Error("telephony provider is revoked");
      const nowMs = Date.now();
      const routeNodeId = String(msg.nodeId || node.nodeId || "").trim();
      if (!NODE_ID_RE.test(routeNodeId)) throw new Error("allocation nodeId is invalid");
      telState.allocations = telState.allocations.filter((a) => a.expiresAt > nowMs);
      const requested = msg.capabilities !== undefined
        ? normalizeTelCapabilities(Array.isArray(msg.capabilities) ? msg.capabilities : String(msg.capabilities).split(",").map((s) => s.trim()).filter(Boolean))
        : telCapabilities.slice();
      if (!requested.every((c) => telCapabilities.includes(c))) throw new Error("provider does not support the requested capabilities");
      let existing = telState.allocations.find((a) => a.owner === owner);
      if (existing) {
        if (msg.number) {
          const wanted = normalizeTelE164(msg.number);
          if (wanted !== existing.number) throw new Error("device already has an allocated number");
        }
        respond({ type: "tel-allocate-response", ok: true, already: true, number: existing.number, allocation: { ...existing }, providerRecord });
        return;
      }
      let number = "";
      if (msg.number) {
        number = normalizeTelE164(msg.number);
        if (!telNumbers.includes(number)) throw new Error("number is not in this provider's pool");
        if (telState.allocations.some((a) => a.number === number)) throw new Error("number is already allocated");
      } else {
        const used = new Set(telState.allocations.map((a) => a.number));
        number = telNumbers.find((n) => !used.has(n)) || "";
        if (!number) throw new Error("no phone numbers are available in this provider's pool");
      }
      if (telState.allocations.length >= MAX_TEL_ALLOCATIONS) throw new Error("telephony allocation limit reached");
      const issuedAt = nowMs;
      const expiresAt = nowMs + telAllocationDays() * 24 * 60 * 60 * 1000;
      const body = {
        v: TEL_RECORD_VERSION,
        number,
        nodeId: routeNodeId,
        owner,
        providerId: telProviderId,
        providerKey: ensureTelKey().pub,
        capabilities: requested,
        issuedAt,
        expiresAt,
      };
      const allocation = { ...body, signature: telSign(telAllocationSigningString(body)) };
      const allocError = validateTelAllocationShape(allocation);
      if (allocError) throw new Error(allocError);
      telState.allocations.push(allocation);
      persistState();
      respond({ type: "tel-allocate-response", ok: true, already: false, number, allocation: { ...allocation }, providerRecord });
      return;
    }
    if (msg.type === "tel-release") {
      if (!telEnabled) throw new Error("telephony provider role is not enabled");
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      let idx = telState.allocations.findIndex((a) => a.owner === owner);
      if (idx >= 0 && msg.number) {
        const wanted = normalizeTelE164(msg.number);
        if (telState.allocations[idx].number !== wanted) idx = -1;
      }
      if (idx < 0) throw new Error("no active telephony allocation for this device");
      const [removed] = telState.allocations.splice(idx, 1);
      persistState();
      respond({ type: "tel-release-response", ok: true, released: removed.number });
      return;
    }
    if (msg.type === "tel-publish") {
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      if (!telRateOk(owner, "publish")) throw new Error("telephony publish rate limit exceeded");
      const record = msg.record;
      const shapeError = validateTelRecordShape(record);
      if (shapeError) throw new Error(shapeError);
      const nowMs = Date.now();
      if (record.issuedAt > nowMs + TEL_CLOCK_SKEW_MS) throw new Error("record was issued in the future");
      if (record.expiresAt <= nowMs) throw new Error("record has expired");
      if (!(await verifyDnsSignature(record.owner, telRecordSigningString(record), record.signature))) {
        throw new Error("record signature is invalid");
      }
      const existing = telRecords.get(record.name);
      if (existing) {
        if (existing.revoked) throw new Error("telephony name is revoked");
        if (record.seq < existing.seq) throw new Error("record sequence rollback rejected");
        if (record.seq === existing.seq) {
          if (telRecordSigningString(record) !== telRecordSigningString(existing)) throw new Error("conflicting record at the same sequence");
          respond({ type: "tel-publish-response", ok: true, kind: record.kind, name: record.name, seq: record.seq, already: true });
          return;
        }
        if (record.owner !== existing.owner) {
          if (!record.rotation || record.rotation.from !== existing.owner) throw new Error("record owner changed without a key rotation proof");
          if (!(await verifyDnsSignature(existing.owner, telRotationSigningString(record), record.rotation.signature))) {
            throw new Error("record key rotation proof is invalid");
          }
        } else if (record.rotation) {
          throw new Error("unexpected key rotation for an unchanged owner");
        }
      } else if (record.rotation) {
        if (record.rotation.from === record.owner) throw new Error("record key rotation must name a previous owner");
        if (!(await verifyDnsSignature(record.rotation.from, telRotationSigningString(record), record.rotation.signature))) {
          throw new Error("record key rotation proof is invalid");
        }
      }
      if (record.kind === "number" && !record.revoked) {
        const alloc = record.allocation;
        if (!alloc) throw new Error("number record requires a provider allocation proof");
        if (!(await verifyDnsSignature(record.providerKey, telAllocationSigningString(alloc), alloc.signature))) {
          throw new Error("number allocation signature is invalid");
        }
        if (alloc.number !== record.number || alloc.owner !== record.owner || alloc.providerId !== record.providerId || alloc.providerKey !== record.providerKey) {
          throw new Error("number allocation does not match the record");
        }
        if (!record.capabilities.every((c) => alloc.capabilities.includes(c))) throw new Error("number capabilities exceed the allocation");
        if (alloc.expiresAt <= nowMs) throw new Error("number allocation has expired");
        if (record.expiresAt > alloc.expiresAt) throw new Error("number record outlives its provider allocation");
        const providerRec = telRecords.get(telProviderName(record.providerId));
        if (!providerRec || providerRec.revoked) throw new Error("provider record must be published before a number record");
        if (providerRec.owner !== record.providerKey) throw new Error("number provider key does not match provider record");
        if (providerRec.expiresAt <= nowMs) throw new Error("provider record has expired");
        if (!providerRec.prefixes.some((prefix) => record.number.startsWith(prefix))) throw new Error("provider is not authorized for this number prefix");
        if (!record.capabilities.every((c) => providerRec.capabilities.includes(c))) throw new Error("provider does not advertise the number capabilities");
        if (record.providerId === telProviderId) {
          const stored = telState.allocations.find((a) => a.number === record.number);
          if (!stored) throw new Error("number is not allocated by this provider");
          if (stored.owner !== record.owner || stored.nodeId !== alloc.nodeId || stored.providerId !== record.providerId || stored.providerKey !== record.providerKey || stored.expiresAt < record.expiresAt) {
            throw new Error("number allocation does not match the provider's stored allocation");
          }
          if (!record.capabilities.every((c) => stored.capabilities.includes(c))) throw new Error("number capabilities exceed the stored allocation");
        }
      } else if (record.kind === "provider" && !record.revoked) {
        if (record.providerId === telProviderId && record.owner !== ensureTelKey().pub) throw new Error("provider id is owned by another key");
      }
      if (!existing && telRecords.size >= MAX_TEL_RECORDS) {
        const oldest = telRecords.keys().next().value;
        if (oldest !== undefined) telRecords.delete(oldest);
      }
      telRecords.set(record.name, { ...record });
      if (record.kind === "provider" && record.providerId === telProviderId && record.owner === ensureTelKey().pub) {
        telProviderRecord = { ...record };
      }
      persistState();
      respond({ type: "tel-publish-response", ok: true, kind: record.kind, name: record.name, seq: record.seq, already: false });
      return;
    }
    if (msg.type === "tel-query") {
      const auth = await verifyTelRequest(msg, { optional: true });
      const rateKey = auth.signed ? auth.owner : "session:" + node.nodeId;
      if (!telRateOk(rateKey, "query")) throw new Error("telephony query rate limit exceeded");
      let name;
      if (msg.number !== undefined) name = telNumberName(msg.number);
      else if (msg.providerId !== undefined) name = telProviderName(msg.providerId);
      else if (msg.name !== undefined) name = normalizeDnsName(msg.name);
      else throw new Error("number, providerId or name is required");
      if (!name.endsWith(TEL_SUFFIX)) throw new Error("invalid telephony name");
      const limit = Math.max(1, Math.min(MAX_TEL_QUERY_LIMIT, Number.isFinite(Number(msg.limit)) ? Math.trunc(Number(msg.limit)) : 4));
      let record = telRecords.get(name);
      if (record && record.expiresAt <= Date.now()) {
        telRecords.delete(name);
        persistState();
        record = null;
      }
      respond({
        type: "tel-query-response",
        ok: true,
        name,
        records: record ? [{ ...record }] : [],
        authoritative: false,
        limit,
      });
      return;
    }
    if (msg.type === "tel-call-start") {
      if (!telEnabled) throw new Error("telephony provider role is not enabled");
      if (!telPstnAdapter) throw new Error("PSTN adapter is not configured");
      if (!telCapabilities.includes("voice")) throw new Error("telephony provider does not support voice calls");
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      if (!telRateOk(owner, "call")) throw new Error("telephony call rate limit exceeded");
      telCleanupCalls();
      const callId = validateTelCallId(msg.callId);
      if (telCalls.has(callId)) throw new Error("call id already exists");
      const to = normalizeTelE164(msg.to);
      const from = msg.from ? normalizeTelE164(msg.from) : "";
      if (from) {
        const own = telState.allocations.find((a) => a.owner === owner && a.number === from && a.expiresAt > Date.now());
        if (!own) throw new Error("from number is not allocated to this device");
      }
      const routeNodeId = String(msg.nodeId || node.nodeId || "").trim();
      if (!NODE_ID_RE.test(routeNodeId)) throw new Error("call route nodeId is invalid");
      const sdp = validateTelSdp(msg.sdp);
      const adapterRes = await telPstnAdapter.dial({ callId, from, to, sdp });
      if (!adapterRes || adapterRes.ok === false) throw new Error((adapterRes && adapterRes.error) || "PSTN adapter rejected the call");
      const nowMs = Date.now();
      telCalls.set(callId, {
        callId,
        direction: "outbound",
        owner,
        nodeId: routeNodeId,
        providerId: telProviderId,
        from,
        to,
        state: "ringing",
        createdAt: nowMs,
        updatedAt: nowMs,
        answeredAt: 0,
        endedAt: 0,
        endReason: "",
      });
      respond({
        type: "tel-call-start-response",
        ok: true,
        callId,
        state: "ringing",
        providerId: telProviderId,
        adapter: telPstnAdapter.name,
        answerSdp: adapterRes.answerSdp || "",
      });
      return;
    }
    if (msg.type === "tel-call-signal") {
      if (!telPstnAdapter) throw new Error("PSTN adapter is not configured");
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      if (!telRateOk(owner, "call")) throw new Error("telephony call rate limit exceeded");
      telCleanupCalls();
      const callId = validateTelCallId(msg.callId);
      const call = telCalls.get(callId);
      if (!call) throw new Error("unknown call");
      if (call.owner !== owner) throw new Error("call does not belong to this owner");
      const type = String(msg.signal || "");
      if (!["answer", "reject", "hangup", "cancel", "hold", "resume", "ice", "renegotiate", "error"].includes(type))
        throw new Error("unsupported call signal type: " + type);
      if (msg.sdp !== undefined && (typeof msg.sdp !== "string" || Buffer.byteLength(msg.sdp, "utf8") > MAX_TEL_SDP_BYTES))
        throw new Error("SDP is invalid or too large");
      if (msg.reason !== undefined && (typeof msg.reason !== "string" || msg.reason.length > 160))
        throw new Error("call reason is invalid");
      if (msg.candidate !== undefined && (!msg.candidate || typeof msg.candidate !== "object" || Array.isArray(msg.candidate)))
        throw new Error("ICE candidate must be an object");
      if (call.state === "ended") throw new Error("call has already ended");
      const nowMs = Date.now();
      if (type === "answer") {
        if (call.state !== "ringing") throw new Error("call can only be answered while ringing");
        call.state = "active";
        call.answeredAt = nowMs;
      } else if (type === "reject" || type === "cancel") {
        if (call.state !== "ringing") throw new Error("call can only be " + type + "ed while ringing");
        call.state = "ended";
        call.endedAt = nowMs;
        call.endReason = type === "reject" ? "rejected" : "cancelled";
      } else if (type === "hangup") {
        call.state = "ended";
        call.endedAt = nowMs;
        call.endReason = "hangup";
      } else if (type === "hold") {
        if (call.state !== "active") throw new Error("only an active call can be held");
        call.state = "held";
      } else if (type === "resume") {
        if (call.state !== "held") throw new Error("only a held call can be resumed");
        call.state = "active";
      } else if (type === "renegotiate") {
        if (call.state !== "active") throw new Error("renegotiation requires an active call");
      }
      call.updatedAt = nowMs;
      const adapterRes = (type === "hangup" || type === "reject" || type === "cancel")
        ? await telPstnAdapter.hangup({ callId, reason: call.endReason })
        : await telPstnAdapter.signal({ callId, type, sdp: msg.sdp, candidate: msg.candidate, reason: msg.reason });
      if (adapterRes && adapterRes.ok === false) throw new Error(adapterRes.error || "PSTN adapter rejected the signal");
      respond({
        type: "tel-call-signal-response",
        ok: true,
        callId,
        state: call.state,
        answeredAt: call.answeredAt,
        endedAt: call.endedAt,
        reason: call.endReason || msg.reason || "",
      });
      return;
    }
    if (msg.type === "tel-mock-incoming") {
      if (!telEnabled) throw new Error("telephony provider role is not enabled");
      if (!telPstnAdapter || telPstnAdapter.name !== "mock") throw new Error("mock incoming calls require the mock PSTN adapter");
      const auth = await verifyTelRequest(msg);
      const owner = auth.owner;
      if (!telRateOk(owner, "call")) throw new Error("telephony call rate limit exceeded");
      telCleanupCalls();
      const from = normalizeTelE164(msg.from);
      const to = normalizeTelE164(msg.to);
      if (!telNumbers.includes(to)) throw new Error("number is not in this provider's pool");
      const callId = msg.callId ? validateTelCallId(msg.callId) : "call_" + crypto.randomBytes(8).toString("hex");
      if (telCalls.has(callId)) throw new Error("call id already exists");
      const record = telRecords.get(telNumberName(to));
      if (!record || record.revoked) throw new Error("number record is not published");
      if (record.expiresAt <= Date.now()) throw new Error("number record has expired");
      if (!record.capabilities.includes("voice")) throw new Error("number does not accept voice calls");
      if (!Array.isArray(record.routes) || !record.routes.length) throw new Error("number has no call routes");
      const targetNodeId = String(record.routes[0].nodeId || "");
      if (!NODE_ID_RE.test(targetNodeId)) throw new Error("number route is invalid");
      const stored = telState.allocations.find((a) => a.number === to);
      if (!stored || stored.owner !== record.owner) throw new Error("number allocation does not match the provider pool");
      const sdp = msg.sdp === undefined ? "" : String(msg.sdp);
      if (sdp && Buffer.byteLength(sdp, "utf8") > MAX_TEL_SDP_BYTES) throw new Error("SDP is too large");
      const nowMs = Date.now();
      const call = {
        callId,
        direction: "inbound",
        owner: record.owner,
        nodeId: targetNodeId,
        providerId: telProviderId,
        from,
        to,
        state: "ringing",
        createdAt: nowMs,
        updatedAt: nowMs,
        answeredAt: 0,
        endedAt: 0,
        endReason: "",
      };
      telCalls.set(callId, call);
      const frameBase = {
        v: 1,
        kind: "tel",
        type: "offer",
        callId,
        from,
        to,
        sdp,
        providerId: telProviderId,
        owner: ensureTelKey().pub,
        issuedAt: nowMs,
      };
      const frame = { ...frameBase, signature: telSign(telCallSignalSigningString(frameBase)) };
      const delivery = telDeliverPeerFrame(telProviderId, targetNodeId, frame);
      respond({
        type: "tel-mock-incoming-response",
        ok: true,
        callId,
        state: "ringing",
        targetNodeId,
        delivered: delivery.delivered === true,
        queued: delivery.queued === true,
      });
      return;
    }
    respond({ type: "error", ok: false, error: "unsupported telephony request" });
  } catch (e) {
    respond({ type: msg.type + "-response", ok: false, error: e && e.message ? e.message : String(e) });
  }
}

function casDir() {
  return path.join(path.dirname(opts.state), "cas");
}
function persistState() {
  try {
    fs.mkdirSync(path.dirname(opts.state), { recursive: true, mode: 0o700 });
    const payload = { ...onionState, cas: serializeCasRegistry(), wallet: serializeWallet(), timeWitness: serializeTimeWitness(), dns: serializeDns(), telephony: serializeTelephony(), reach: serializeReach(), exchange: serializeExchange(), marketplace: serializeMarketplace(), crosschain: serializeCrosschain() };
    const tmp = opts.state + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, opts.state);
  } catch (e) {
    log("state write failed:", e && e.message ? e.message : e);
  }
}

/* ---------------- Tor control client ---------------- */
let control = null;
let controlBuf = "";
let controlWaiters = [];
let controlChain = Promise.resolve();

function handleControlData(chunk) {
  controlBuf += chunk.toString("utf8");
  for (;;) {
    const lines = controlBuf.split("\r\n");
    if (lines.length < 2) return;
    const complete = [];
    let i = 0;
    for (; i < lines.length - 1; i++) {
      const line = lines[i];
      complete.push(line);
      if (/^\d{3} /.test(line)) {
        const reply = complete.splice(0, complete.length);
        const w = controlWaiters.shift();
        if (w) w.resolve(reply);
        if (!controlWaiters.length) break;
      }
    }
    controlBuf = lines.slice(i + 1).join("\r\n");
    if (i >= lines.length - 1) return;
  }
}

function connectControl() {
  return new Promise((resolve, reject) => {
    if (control && !control.destroyed) return resolve(control);
    const sock = net.createConnection({ host: "127.0.0.1", port: opts.controlPort });
    let helloDone = false;
    let acc = "";
    const timer = setTimeout(() => {
      if (!helloDone) {
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error("Tor control connection timed out"));
      }
    }, 10000);
    sock.on("connect", () => {
      const cookie = fs.readFileSync(opts.cookie);
      sock.write("AUTHENTICATE " + cookie.toString("hex") + "\r\n");
    });
    sock.on("data", (chunk) => {
      if (helloDone) {
        handleControlData(chunk);
        return;
      }
      acc += chunk.toString("utf8");
      const idx = acc.indexOf("\r\n");
      if (idx < 0) return;
      const line = acc.slice(0, idx);
      acc = acc.slice(idx + 2);
      if (!line.startsWith("250")) {
        clearTimeout(timer);
        sock.destroy();
        reject(new Error("Tor control auth failed: " + line));
        return;
      }
      helloDone = true;
      clearTimeout(timer);
      control = sock;
      sock.removeAllListeners("data");
      sock.on("data", handleControlData);
      sock.on("close", () => {
        if (control === sock) control = null;
        controlBuf = "";
        const waiters = controlWaiters;
        controlWaiters = [];
        for (const w of waiters) w.reject(new Error("Tor control closed"));
      });
      sock.on("error", () => {});
      if (acc) handleControlData(acc);
      resolve(sock);
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (!helloDone) reject(err);
    });
  });
}

function torCmd(command) {
  const run = async () => {
    const sock = await connectControl();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (lines) => {
          clearTimeout(timer);
          const last = lines && lines.length ? lines[lines.length - 1] : "";
          if (!/^250[ -]/.test(last)) {
            const reason = parseTorLines(lines).join(" ") || "Tor control command failed";
            reject(new Error(reason));
            return;
          }
          resolve(lines);
        },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      const timer = setTimeout(() => {
        controlWaiters = controlWaiters.filter((w) => w !== waiter);
        reject(new Error("Tor control command timed out"));
      }, 20000);
      controlWaiters.push(waiter);
      sock.write(command + "\r\n");
    });
  };
  const next = controlChain.then(run, run);
  controlChain = next.catch(() => {});
  return next;
}

function parseTorLines(lines) {
  const out = [];
  for (const l of lines || []) {
    const m = /^\d{3}[- ](.*)$/.exec(l);
    if (m) out.push(m[1]);
  }
  return out;
}

async function addOnion(nodeId, localPort, pub) {
  const saved = onionState.nodes[nodeId];
  if (saved && saved.key) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const lines = await torCmd(`ADD_ONION ED25519-V3:${saved.key} Port=80,127.0.0.1:${localPort}`);
        const vals = parseTorLines(lines);
        const sid = vals.find((v) => v.startsWith("ServiceID="));
        if (sid) {
          const serviceId = sid.slice("ServiceID=".length).trim();
          const onion = serviceId + ".onion";
          saved.onion = onion;
          if (pub) saved.pub = pub;
          persistState();
          return { onion, serviceId };
        }
      } catch (e) {
        log("reusing onion key failed for", nodeId, e.message);
        if (attempt === 0) {
          const serviceId = String(saved.onion || "").replace(/\.onion$/, "");
          if (serviceId) await delOnion(serviceId);
        }
      }
    }
  }
  const lines = await torCmd(`ADD_ONION NEW:ED25519-V3 Port=80,127.0.0.1:${localPort}`);
  const vals = parseTorLines(lines);
  const sid = vals.find((v) => v.startsWith("ServiceID="));
  const priv = vals.find((v) => v.startsWith("PrivateKey="));
  if (!sid || !priv) throw new Error("Tor ADD_ONION did not return a service id");
  const serviceId = sid.slice("ServiceID=".length).trim();
  const key = priv.slice("PrivateKey=".length).replace(/^ED25519-V3:/, "").trim();
  const onion = serviceId + ".onion";
  onionState.nodes[nodeId] = { ...(saved || {}), key, onion, pub: pub || (saved && saved.pub) || "" };
  persistState();
  return { onion, serviceId };
}

async function delOnion(serviceId) {
  if (!serviceId) return;
  try {
    await torCmd("DEL_ONION " + serviceId);
  } catch {
    /* already gone */
  }
}

/* ---------------- Tor SOCKS HTTP client ---------------- */
function socksConnect(host, port, timeoutMs = 40000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: opts.socksPort });
    let stage = 0;
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => fail(new Error("Tor SOCKS timed out")), timeoutMs);
    const fail = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    sock.on("connect", () => sock.write(Buffer.from([5, 1, 0])));
    sock.on("error", (err) => fail(err));
    sock.on("close", () => { if (!done) fail(new Error("Tor SOCKS closed")); });
    sock.on("data", (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error("Tor SOCKS refused greeting"));
        buf = buf.subarray(2);
        stage = 1;
        const h = Buffer.from(host, "utf8");
        sock.write(Buffer.concat([
          Buffer.from([5, 1, 0, 3, h.length]),
          h,
          Buffer.from([(port >> 8) & 255, port & 255]),
        ]));
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error("Tor SOCKS connect failed: " + buf[1]));
        const atyp = buf[3];
        let need = 4;
        if (atyp === 1) need = 4 + 4 + 2;
        else if (atyp === 4) need = 4 + 16 + 2;
        else if (atyp === 3) need = 4 + 1 + (buf[4] || 0) + 2;
        else return fail(new Error("Tor SOCKS bad address type"));
        if (atyp === 3 && buf.length < 5) return;
        if (atyp === 3) need = 4 + 1 + buf[4] + 2;
        if (buf.length < need) return;
        buf = buf.subarray(need);
        done = true;
        clearTimeout(timer);
        sock.removeAllListeners("data");
        sock.removeAllListeners("close");
        sock.removeAllListeners("error");
        if (buf.length) sock.unshift(buf);
        resolve(sock);
      }
    });
  });
}

function decodeChunked(buf) {
  const out = [];
  let rest = buf;
  for (;;) {
    const lineEnd = rest.indexOf("\r\n");
    if (lineEnd < 0) break;
    const sizeText = rest.subarray(0, lineEnd).toString("ascii").split(";")[0].trim();
    const size = parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size < 0) break;
    rest = rest.subarray(lineEnd + 2);
    if (size === 0) break;
    if (rest.length < size + 2) {
      out.push(rest.subarray(0, Math.min(size, rest.length)));
      break;
    }
    out.push(rest.subarray(0, size));
    rest = rest.subarray(size + 2);
  }
  return Buffer.concat(out);
}

function parseHttpResponse(buf) {
  const sep = buf.indexOf("\r\n\r\n");
  if (sep < 0) throw new Error("incomplete HTTP response");
  const head = buf.subarray(0, sep).toString("utf8").split("\r\n");
  const statusLine = head.shift() || "";
  const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
  if (!m) throw new Error("invalid HTTP status line");
  const headers = {};
  let last = "";
  for (const line of head) {
    if (/^[ \t]/.test(line) && last) {
      headers[last] += " " + line.trim();
      continue;
    }
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim().toLowerCase();
    const v = line.slice(idx + 1).trim();
    headers[k] = v;
    last = k;
  }
  let body = buf.subarray(sep + 4);
  if (/chunked/i.test(headers["transfer-encoding"] || "")) body = decodeChunked(body);
  else if (headers["content-length"]) {
    const len = Number(headers["content-length"]);
    if (Number.isFinite(len) && len >= 0) body = body.subarray(0, len);
  }
  return { status: Number(m[1]), headers, body };
}

async function torFetch(msg, node) {
  const host = String(msg.host || "").toLowerCase();
  if (!/^[a-z2-7]{56}\.onion$/.test(host)) throw new Error("only v3 .onion destinations are allowed");
  const port = Number(msg.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid port");
  const method = String(msg.method || "GET").toUpperCase().replace(/[^A-Z]/g, "");
  const targetPath = String(msg.path || "/");
  if (!targetPath.startsWith("/") || targetPath.length > 8192 || /[\s\x00-\x1f\x7f]/.test(targetPath)) {
    throw new Error("invalid path");
  }
  const body = msg.body ? Buffer.from(String(msg.body), "base64") : Buffer.alloc(0);
  const headers = {};
  for (const [k, v] of Object.entries(msg.headers || {})) {
    const lk = String(k).toLowerCase();
    if (!/^[a-z0-9-]+$/.test(lk)) continue;
    if (["host", "connection", "content-length", "transfer-encoding", "upgrade", "keep-alive", "proxy-connection"].includes(lk)) continue;
    if (typeof v === "string" && v.length < 4096 && !/[\r\n\x00]/.test(v)) headers[lk] = v;
  }
  headers["host"] = host;
  headers["connection"] = "close";
  if (body.length && !headers["content-length"]) headers["content-length"] = String(body.length);

  const sock = await socksConnect(host, port, 60000);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) return reject(err);
      try {
        const parsed = parseHttpResponse(Buffer.concat(chunks));
        resolve({
          type: "tor-fetch-response",
          id: msg.id,
          ok: true,
          status: parsed.status,
          headers: parsed.headers,
          body: parsed.body.toString("base64"),
        });
      } catch (e) {
        reject(e);
      }
    };
    const timer = setTimeout(() => finish(new Error("Tor peer response timed out")), 75000);
    sock.on("data", (c) => {
      total += c.length;
      if (total > 8 * 1024 * 1024) return finish(new Error("Tor peer response too large"));
      chunks.push(c);
    });
    sock.on("end", () => finish());
    sock.on("close", () => { if (!done) finish(); });
    sock.on("error", (e) => finish(e));
    const head =
      method + " " + targetPath + " HTTP/1.1\r\n" +
      Object.entries(headers).map(([k, v]) => k + ": " + v).join("\r\n") + "\r\n\r\n";
    sock.write(head);
    if (body.length) sock.write(body);
  });
}

/* ---------------- minimal RFC 6455 WebSocket server ---------------- */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function wsAccept(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([head, payload]);
}

class WsConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragOpcode = 0;
    this.closed = false;
    this.stage = "hello";
    this.nodeMessage = null;
    this.lastActivity = Date.now();
    this.onMessage = () => {};
    this.onClose = () => {};
    socket.on("data", (c) => {
      this.buf = Buffer.concat([this.buf, c]);
      this.parse();
    });
    socket.on("close", () => this.cleanup());
    socket.on("error", () => this.cleanup());
    socket.on("end", () => this.cleanup());
  }
  cleanup() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.onClose();
  }
  send(opcode, payload) {
    if (this.closed || !this.socket.writable) return;
    try { this.socket.write(encodeFrame(opcode, payload)); } catch { /* ignore */ }
  }
  sendJSON(obj) {
    this.send(1, Buffer.from(JSON.stringify(obj), "utf8"));
  }
  close(code = 1000) {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.send(8, body);
    setTimeout(() => this.cleanup(), 50);
  }
  parse() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > 16n * 1024n * 1024n) return this.close(1009);
        len = Number(big);
        off = 10;
      }
      if (len > 16 * 1024 * 1024) return this.close(1009);
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      const mask = masked ? this.buf.subarray(off, off + 4) : null;
      off += maskLen;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (opcode === 8) {
        this.close(1000);
        return;
      }
      if (opcode === 9) {
        this.send(10, payload);
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 0) {
        if (!this.fragOpcode) return this.close(1002);
        this.frags.push(payload);
        if (!fin) continue;
        const full = Buffer.concat(this.frags);
        const op = this.fragOpcode;
        this.frags = [];
        this.fragOpcode = 0;
        this.deliver(op, full);
        continue;
      }
      if (opcode === 1 || opcode === 2) {
        if (!fin) {
          this.fragOpcode = opcode;
          this.frags = [payload];
          continue;
        }
        this.deliver(opcode, payload);
        continue;
      }
      this.close(1002);
      return;
    }
  }
  deliver(opcode, payload) {
    this.lastActivity = Date.now();
    if (opcode !== 1) return;
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    this.onMessage(msg);
  }
}

/* ---------------- node sessions ---------------- */
const nodes = new Map();
let reqSeq = 0;

const peerMailboxes = new Map(); // target nodeId -> [{ from, frame, at }]
const PEER_MAILBOX_TTL_MS = 10 * 60 * 1000;
const PEER_MAILBOX_MAX = 200;
const PEER_FRAME_MAX_BYTES = 512 * 1024;

function presenceFor(nodeId) {
  const current = nodes.get(nodeId);
  if (!current || current.conn.closed) return { nodeId, online: false };
  return {
    nodeId,
    online: true,
    name: current.name,
    kind: current.kind,
    capabilities: current.capabilities.slice(),
  };
}
function notifyPresence(nodeId) {
  const presence = presenceFor(nodeId);
  for (const listener of nodes.values()) {
    if (!listener.peerSubs || !listener.peerSubs.has(nodeId)) continue;
    listener.conn.sendJSON({ type: "peer-presence", ...presence });
  }
}
function deliverMailbox(node) {
  const box = peerMailboxes.get(node.nodeId);
  if (!box) return;
  peerMailboxes.delete(node.nodeId);
  const cutoff = Date.now() - PEER_MAILBOX_TTL_MS;
  for (const entry of box) {
    if (!entry || entry.at < cutoff) continue;
    node.conn.sendJSON({ type: "peer-frame", from: entry.from, frame: entry.frame });
  }
}
/* ---------------- time-witness protocol ---------------- */
function readCompactU16(buf, at) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 3; i++) {
    if (at >= buf.length) return null;
    const byte = buf[at++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: at };
    shift += 7;
  }
  return null;
}
function inspectMeshClaimMessage(message) {
  if (!Buffer.isBuffer(message) || message.length < 64 || message.length > 1232) {
    return { valid: false, error: "invalid message length" };
  }
  if (message[0] & 0x80) return { valid: false, error: "versioned transactions are not accepted" };
  const requiredSigners = message[0];
  let at = 3;
  const keyCount = readCompactU16(message, at);
  if (!keyCount || keyCount.value <= 0 || keyCount.value > 64) return { valid: false, error: "invalid account keys" };
  at = keyCount.next;
  if (at + keyCount.value * 32 + 32 > message.length) return { valid: false, error: "truncated account keys" };
  const keys = [];
  for (let i = 0; i < keyCount.value; i++) {
    keys.push(message.subarray(at + i * 32, at + (i + 1) * 32));
  }
  at += keyCount.value * 32 + 32; // skip recent blockhash
  const ixCount = readCompactU16(message, at);
  if (!ixCount || ixCount.value !== 1) return { valid: false, error: "only a single claim instruction is accepted" };
  at = ixCount.next;
  if (at >= message.length) return { valid: false, error: "truncated instruction" };
  const programIndex = message[at++];
  if (programIndex >= keys.length) return { valid: false, error: "invalid program index" };
  const accountCount = readCompactU16(message, at);
  if (!accountCount || accountCount.value < 9 || accountCount.value > 32) return { valid: false, error: "invalid claim accounts" };
  at = accountCount.next;
  if (at + accountCount.value > message.length) return { valid: false, error: "truncated claim accounts" };
  const accounts = Array.from(message.subarray(at, at + accountCount.value));
  at += accountCount.value;
  const dataLen = readCompactU16(message, at);
  if (!dataLen || dataLen.value < 9) return { valid: false, error: "invalid claim data" };
  at = dataLen.next;
  if (at + dataLen.value > message.length) return { valid: false, error: "truncated claim data" };
  const data = message.subarray(at, at + dataLen.value);
  at += dataLen.value;
  if (at !== message.length) return { valid: false, error: "trailing instruction bytes" };
  if (data[0] !== 1) return { valid: false, error: "instruction is not claim_uptime" };
  if (!keys[programIndex].equals(base58Decode(opts.meshProgram) || Buffer.alloc(0))) {
    return { valid: false, error: "unexpected program id" };
  }
  if (accounts.some((idx) => idx >= keys.length)) return { valid: false, error: "invalid claim account index" };
  const claimedBig = data.readBigUInt64LE(1);
  if (claimedBig > BigInt(Number.MAX_SAFE_INTEGER)) return { valid: false, error: "claim duration is too large" };
  const claimedMs = Number(claimedBig);
  if (claimedMs <= 0) return { valid: false, error: "claim duration must be positive" };
  const userIdx = accounts[4];
  if (userIdx >= requiredSigners) return { valid: false, error: "claim user is not a signer" };
  const userKey = base58Encode(keys[userIdx]);
  return { valid: true, claimedMs, userKey, requiredSigners, keys, accounts, data, programIndex };
}
function handleTimeMessage(node, msg) {
  const respond = (payload) => node.conn.sendJSON({ ...payload, id: msg.id });
  if (msg.type === "time-bind") {
    const solPub = String(msg.solPub || "").trim();
    if (!isSolanaAddress(solPub)) {
      respond({ type: "time-bind-response", ok: false, error: "invalid Solana wallet address" });
      return;
    }
    const existing = node.solPub || (onionState.nodes[node.nodeId] && onionState.nodes[node.nodeId].solPub) || "";
    if (existing && existing !== solPub) {
      respond({ type: "time-bind-response", ok: false, error: "device is already bound to another Solana wallet" });
      return;
    }
    node.solPub = solPub;
    onionState.nodes[node.nodeId] = { ...(onionState.nodes[node.nodeId] || {}), solPub };
    witnessIdentity();
    persistState();
    respond({ type: "time-bind-response", ok: true, solPub, witness: witnessIdentity().pubkey });
    return;
  }
  if (msg.type === "time-witness-info") {
    const wi = witnessIdentity();
    const provider = isSolanaAddress(opts.meshProvider) ? String(opts.meshProvider).trim() : wi.pubkey;
    respond({
      type: "time-witness-info-response",
      ok: true,
      role: "time-witness",
      pubkey: wi.pubkey,
      provider,
      programId: opts.meshProgram,
      microsPerMs: 1_000_000,
      microsPerSymbol: 1_000_000,
      maxClaimMs: 60_000,
      minWitnesses: 1,
      bound: node.solPub || (onionState.nodes[node.nodeId] && onionState.nodes[node.nodeId].solPub) || "",
    });
    return;
  }
  if (msg.type === "time-peer-wallet") {
    const targetId = String(msg.nodeId || "").trim();
    if (!targetId) {
      respond({ type: "time-peer-wallet-response", ok: false, error: "nodeId is required" });
      return;
    }
    const target = nodes.get(targetId);
    const solPub = (target && target.solPub) || (onionState.nodes[targetId] && onionState.nodes[targetId].solPub) || "";
    if (!solPub) {
      respond({ type: "time-peer-wallet-response", ok: false, error: "peer has not bound a Solana MESH wallet" });
      return;
    }
    respond({ type: "time-peer-wallet-response", ok: true, nodeId: targetId, solPub });
    return;
  }
  if (msg.type === "time-witness-sign") {
    try {
      const bound = node.solPub || (onionState.nodes[node.nodeId] && onionState.nodes[node.nodeId].solPub) || "";
      if (!bound) throw new Error("bind a Solana wallet before requesting time witness");
      const message = Buffer.from(String(msg.message || ""), "base64");
      const parsed = inspectMeshClaimMessage(message);
      if (!parsed.valid) throw new Error(parsed.error || "invalid claim transaction message");
      if (parsed.userKey !== bound) throw new Error("claim wallet does not match the bound device wallet");
      const wi = witnessIdentity();
      const witnessKey = wi.publicKey;
      const keyIndex = parsed.keys.findIndex((key) => key.equals(witnessKey));
      if (keyIndex < 0 || keyIndex >= parsed.requiredSigners) {
        throw new Error("claim transaction must include this witness as a signer");
      }
      if (!parsed.accounts.slice(8).some((idx) => idx === keyIndex)) {
        throw new Error("witness account is missing from the claim witness list");
      }
      if (parsed.claimedMs > 60_000) throw new Error("claim exceeds program maximum of 60000 ms");
      const digest = crypto.createHash("sha256").update(message).digest("hex");
      const prior = node.witnessMessages.get(digest);
      if (prior) {
        respond({ type: "time-witness-sign-response", ok: true, signature: prior.signature, pubkey: wi.pubkey, claimedMs: parsed.claimedMs, reused: true });
        return;
      }
      const observedMs = Math.max(0, Date.now() - node.onlineSince);
      if (parsed.claimedMs > observedMs) {
        throw new Error("claim exceeds observed online time (" + Math.floor(observedMs) + " ms available)");
      }
      if (node.witnessClaimedMs + parsed.claimedMs > observedMs) {
        throw new Error("claim exceeds remaining witnessed online time (" + Math.floor(observedMs - node.witnessClaimedMs) + " ms available)");
      }
      const sig = crypto.sign(null, message, wi.privateKey);
      const signature = sig.toString("base64");
      node.witnessClaimedMs += parsed.claimedMs;
      node.witnessMessages.set(digest, { signature, claimedMs: parsed.claimedMs, at: Date.now() });
      respond({ type: "time-witness-sign-response", ok: true, signature, pubkey: wi.pubkey, claimedMs: parsed.claimedMs, observedMs });
    } catch (e) {
      respond({ type: "time-witness-sign-response", ok: false, error: e && e.message ? e.message : String(e) });
    }
    return;
  }
  respond({ type: "error", ok: false, error: "unsupported time request" });
}

function handlePeerRequest(node, msg) {
  if (msg.type === "peer-presence-sub") {
    const requested = Array.isArray(msg.nodeIds) ? msg.nodeIds : [];
    const ids = Array.from(new Set(requested.map((id) => String(id || "").trim()).filter((id) => NODE_ID_RE.test(id)))).slice(0, 512);
    node.peerSubs = new Set(ids);
    node.conn.sendJSON({
      type: "peer-presence-sub-response",
      id: msg.id,
      ok: true,
      presence: ids.map((id) => presenceFor(id)),
    });
    return;
  }
  if (msg.type === "peer-send") {
    const id = msg.id;
    const to = String(msg.to || "").trim();
    const fail = (error) => node.conn.sendJSON({ type: "peer-send-response", id, ok: false, error });
    if (!NODE_ID_RE.test(to)) return fail("invalid peer id");
    if (!msg.frame || typeof msg.frame !== "object" || Array.isArray(msg.frame)) return fail("peer frame must be an object");
    let encoded;
    try { encoded = JSON.stringify(msg.frame); } catch { return fail("peer frame is not serializable"); }
    if (Buffer.byteLength(encoded) > PEER_FRAME_MAX_BYTES) return fail("peer frame is too large");
    const target = nodes.get(to);
    if (target && !target.conn.closed && target.nodeId !== node.nodeId) {
      target.conn.sendJSON({ type: "peer-frame", from: node.nodeId, frame: msg.frame });
      node.conn.sendJSON({ type: "peer-send-response", id, ok: true, delivered: true });
      return;
    }
    if (target && target.nodeId === node.nodeId) return fail("cannot send a peer frame to yourself");
    const nowMs = Date.now();
    const box = (peerMailboxes.get(to) || [])
      .filter((entry) => entry && nowMs - entry.at <= PEER_MAILBOX_TTL_MS)
      .slice(-(PEER_MAILBOX_MAX - 1));
    box.push({ from: node.nodeId, frame: msg.frame, at: nowMs });
    peerMailboxes.set(to, box);
    node.conn.sendJSON({ type: "peer-send-response", id, ok: true, queued: true });
    return;
  }
  node.conn.sendJSON({ type: "error", id: msg.id, error: "unsupported peer request" });
}

async function retireNode(node, announce = false) {
  if (!node || node.retired) return;
  node.retired = true;
  dnsRate.delete(node.nodeId);
  reachRate.delete(node.nodeId);
  telRate.delete(node.nodeId);
  if (nodes.get(node.nodeId) === node) nodes.delete(node.nodeId);
  for (const p of node.pending.values()) {
    clearTimeout(p.timer);
    try {
      p.res.writeHead(502, { "content-type": "application/json", connection: "close" });
      p.res.end(JSON.stringify({ error: "node offline" }));
    } catch { /* ignore */ }
  }
  node.pending.clear();
  if (node.idleTimer) {
    clearInterval(node.idleTimer);
    node.idleTimer = null;
  }
  try { node.listener.close(); } catch { /* ignore */ }
  node.conn.onClose = () => {};
  node.conn.close(1001);
  if (node.serviceId) await delOnion(node.serviceId);
  if (announce) {
    log("node offline", node.nodeId.slice(0, 18));
    notifyPresence(node.nodeId);
  }
}

const NODE_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const PUB_RE = /^[A-Za-z0-9_-]{80,120}$/;
const AUTH_PREFIX = "lenslite-mesh-auth:";
const nodeLocks = new Map();

function withNodeLock(nodeId, fn) {
  const prev = nodeLocks.get(nodeId) || Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  nodeLocks.set(nodeId, settled);
  settled.then(() => {
    if (nodeLocks.get(nodeId) === settled) nodeLocks.delete(nodeId);
  });
  return next;
}

async function verifyNodeSignature(pub, nonce, sig) {
  try {
    const raw = Buffer.from(String(pub || ""), "base64url");
    if (raw.length !== 65 || raw[0] !== 4) return false;
    const key = await crypto.webcrypto.subtle.importKey(
      "raw",
      raw,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const sigRaw = Buffer.from(String(sig || ""), "base64url");
    if (sigRaw.length !== 64) return false;
    return await crypto.webcrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sigRaw,
      Buffer.from(AUTH_PREFIX + nonce, "utf8")
    );
  } catch {
    return false;
  }
}

async function handleHello(conn, msg, pub) {
  const nodeId = String(msg.nodeId || "").trim();
  if (!NODE_ID_RE.test(nodeId)) {
    conn.sendJSON({ type: "error", error: "invalid node id" });
    conn.close(1008);
    return;
  }
  if (!PUB_RE.test(pub)) {
    conn.sendJSON({ type: "error", error: "device public key required" });
    conn.close(1008);
    return;
  }
  return withNodeLock(nodeId, () => registerNode(conn, msg, pub));
}

async function registerNode(conn, msg, pub) {
  const nodeId = String(msg.nodeId || "").trim();
  if (conn.closed) return;
  const known = onionState.nodes[nodeId];
  if (known && known.pub && known.pub !== pub) {
    conn.sendJSON({ type: "error", error: "node identity mismatch" });
    conn.close(1008);
    return;
  }
  const prev = nodes.get(nodeId);
  if (prev) await retireNode(prev, true);

  const listener = http.createServer();
  listener.listen(0, "127.0.0.1");
  const listening = await new Promise((resolve) => {
    listener.once("listening", () => resolve(true));
    listener.once("error", () => resolve(false));
  });
  if (!listening) {
    conn.sendJSON({ type: "error", error: "inbound listener failed" });
    conn.close(1011);
    return;
  }
  if (conn.closed) {
    try { listener.close(); } catch { /* ignore */ }
    return;
  }
  const port = listener.address().port;
  const rawCaps = Array.isArray(msg.capabilities) ? msg.capabilities : [];
  const capabilities = Array.from(new Set(rawCaps.map((c) => String(c || "").trim().slice(0, 32)).filter(Boolean))).slice(0, 32);
  const node = {
    nodeId,
    name: String(msg.name || "node").slice(0, 80),
    kind: String(msg.kind || "browser").trim().slice(0, 24) || "browser",
    capabilities,
    pub,
    conn,
    listener,
    port,
    serviceId: "",
    onion: "",
    pending: new Map(),
    peerSubs: new Set(),
    retired: false,
    solPub: (onionState.nodes[nodeId] && onionState.nodes[nodeId].solPub) || "",
    onlineSince: Date.now(),
    witnessClaimedMs: 0,
    witnessMessages: new Map(),
  };
  listener.on("request", (req, res) => handleInbound(node, req, res));
  listener.on("error", () => {});
  node.idleTimer = setInterval(() => {
    if (conn.closed) return;
    if (Date.now() - conn.lastActivity > 90000) {
      conn.close(1001);
    }
  }, 10000);
  nodes.set(nodeId, node);

  const onNodeMessage = (m) => {
    if (m.type === "inbound-response") {
      const p = node.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      node.pending.delete(m.id);
      const headers = {};
      for (const [k, v] of Object.entries(m.headers || {})) {
        const lk = String(k).toLowerCase();
        if (!/^[a-z0-9-]+$/.test(lk)) continue;
        if (["connection", "content-length", "transfer-encoding", "keep-alive", "upgrade"].includes(lk)) continue;
        if (typeof v === "string" && v.length < 8192 && !/[\r\n\x00]/.test(v)) headers[lk] = v;
      }
      const body = Buffer.from(String(m.body || ""), "base64");
      headers["content-length"] = String(body.length);
      headers["connection"] = "close";
      try {
        p.res.writeHead(Number(m.status) || 502, headers);
        p.res.end(body);
      } catch { /* response already closed */ }
      return;
    }
    handleMessage(node, m);
  };
  conn.nodeMessage = onNodeMessage;
  conn.onClose = () => { void retireNode(node, true); };

  try {
    const { onion, serviceId } = await addOnion(nodeId, port, pub);
    node.onion = onion;
    node.serviceId = serviceId;
    if (conn.closed || node.retired) {
      const sid = node.serviceId;
      node.serviceId = "";
      if (sid) await delOnion(sid);
      await retireNode(node, false);
      return;
    }
    conn.stage = "ready";
    node.onlineSince = Date.now();
    node.witnessClaimedMs = 0;
    conn.sendJSON({
      type: "welcome",
      nodeId,
      onion,
      serviceId,
      protocol: 2,
    });
    log("node online", nodeId.slice(0, 18), "→", onion.slice(0, 16) + "…");
    deliverMailbox(node);
    notifyPresence(nodeId);
  } catch (e) {
    log("onion setup failed for", nodeId, e && e.message ? e.message : e);
    if (!conn.closed) {
      conn.sendJSON({ type: "error", error: "onion setup failed: " + (e && e.message ? e.message : e) });
      conn.close(1011);
    }
    await retireNode(node, false);
  }
}


function handleInbound(node, req, res) {
  const chunks = [];
  let total = 0;
  let aborted = false;
  req.on("data", (c) => {
    if (aborted) return;
    total += c.length;
    if (total > 4 * 1024 * 1024) {
      aborted = true;
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "request too large" }));
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("error", () => { aborted = true; });
  req.on("end", () => {
    if (aborted) return;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(lk)) continue;
      if (["connection", "content-length", "transfer-encoding", "host"].includes(lk)) continue;
      if (typeof v === "string" && !/[\r\n\x00]/.test(v)) headers[lk] = v;
    }
    const id = "q" + (++reqSeq);
    const body = Buffer.concat(chunks).toString("base64");
    const timer = setTimeout(() => {
      node.pending.delete(id);
      try {
        res.writeHead(504, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "node response timed out" }));
      } catch { /* ignore */ }
    }, 40000);
    node.pending.set(id, { res, timer });
    if (node.conn.closed) {
      clearTimeout(timer);
      node.pending.delete(id);
      try {
        res.writeHead(502, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "node offline" }));
      } catch { /* ignore */ }
      return;
    }
    node.conn.sendJSON({
      type: "inbound-request",
      id,
      method: req.method || "GET",
      path: req.url || "/",
      headers,
      body,
    });
  });
}

/* ---------------- Mesh wallet, USDC entry/exit and platform fees ----------------
 *
 * Wallet accounts are bound to the device identity authenticated on the
 * WebSocket: the gateway keys balances by nodeId and derives the public wallet
 * address from the pinned P-256 public key. 1 MESH = 1,000,000 micro-MESH.
 *
 * The platform only charges for neutral infrastructure: CAS storage/fetch,
 * metered pod runtime, and a configurable cut of package sales/rentals. Users
 * are free to price and exchange whatever they publish. USDC buy-in is verified
 * against a Solana JSON-RPC transaction (SPL token balance delta + memo
 * reference); withdrawals enter an operator-settled treasury queue so the
 * gateway never needs a hot wallet key.
 */
const MICROS_PER_MESH = 1_000_000;
const MICROS_PER_USDC = 1_000_000;
const PLATFORM_ID = "platform";
const TREASURY_EXTERNAL = "usdc-treasury";
const MAX_BALANCE_MICROS = 1_000_000_000_000_000; // 1,000,000,000 MESH
const MAX_DEPOSIT_USDC_MICROS = 100_000 * MICROS_PER_USDC;
const MAX_WALLET_TX = 5000;
const MAX_WITHDRAWALS = 5000;
const MAX_DEPOSIT_INTENTS = 500;
const MAX_USED_SIGNATURES = 5000;
const MAX_POD_LEASES = 2000;
const DEPOSIT_QUOTE_TTL_MS = 60 * 60 * 1000;
const SOLANA_MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Encode(input) {
  const bytes = Buffer.from(input);
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}
function base58Decode(text) {
  const s = String(text || "");
  if (!s) return null;
  let n = 0n;
  let zeros = 0;
  for (let i = 0; i < s.length; i++) {
    const idx = BASE58_ALPHABET.indexOf(s[i]);
    if (idx < 0) return null;
    if (n === 0n && idx === 0) zeros++;
    n = n * 58n + BigInt(idx);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  return Buffer.concat([Buffer.alloc(zeros), body]);
}
function isSolanaAddress(value) {
  const b = base58Decode(String(value || ""));
  return !!b && b.length === 32;
}
function parseMicros(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const v = Math.round(n * MICROS_PER_MESH);
  return Number.isSafeInteger(v) ? v : fallback;
}
function parseBps(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(10000, Math.trunc(n)));
}
const ECON = (() => {
  const meshPerUsdcRaw = Number(opts.meshPerUsdc);
  const meshPerUsdc = Number.isInteger(meshPerUsdcRaw) && meshPerUsdcRaw > 0 && meshPerUsdcRaw <= 1_000_000 ? meshPerUsdcRaw : 100;
  return {
    solanaRpc: String(opts.solanaRpc || "").trim(),
    solanaUsdcMint: String(opts.solanaUsdcMint || "").trim(),
    solanaTreasury: String(opts.solanaTreasury || "").trim(),
    meshPerUsdc,
    casStorePerMbMicros: parseMicros(opts.casStorePerMb, 10_000),
    casFetchPerMbMicros: parseMicros(opts.casFetchPerMb, 1_000),
    podPerHourMicros: parseMicros(opts.podPerHour, 10_000),
    platformFeeBps: parseBps(opts.platformFeeBps, 1000),
    withdrawFeeBps: parseBps(opts.withdrawFeeBps, 0),
    minDepositUsdcMicros: Math.max(1, parseMicros(opts.minDepositUsdc, MICROS_PER_USDC)),
    minWithdrawMeshMicros: Math.max(1, parseMicros(opts.minWithdrawMesh, MICROS_PER_MESH)),
    adminToken: String(opts.adminToken || ""),
  };
})();
function solanaConfigReason() {
  if (!/^https?:\/\//i.test(ECON.solanaRpc)) return "Solana RPC URL is not configured";
  if (!isSolanaAddress(ECON.solanaTreasury)) return "Solana treasury address is not configured";
  if (!isSolanaAddress(ECON.solanaUsdcMint)) return "Solana USDC mint is not configured";
  return "";
}
function exitConfigReason() {
  if (!isSolanaAddress(ECON.solanaTreasury)) return "Solana treasury address is not configured";
  return "";
}
function fmtMesh(micros) {
  return (Number(micros || 0) / MICROS_PER_MESH).toFixed(6).replace(/\.?0+$/, "");
}
function fmtUsdc(micros) {
  return (Number(micros || 0) / MICROS_PER_USDC).toFixed(6).replace(/\.?0+$/, "");
}
function walletAddressFor(pub) {
  const digest = blake3Bytes("lenslite-wallet-v1:" + String(pub || ""));
  return "mesh" + base58Encode(digest);
}

const walletAccounts = new Map();   // nodeId -> { nodeId, address, pub, balanceMicros, lifetimeInMicros, lifetimeOutMicros, createdAt }
const walletTxs = [];               // append-only ledger (newest last)
const walletIntents = new Map();    // quoteId -> deposit intent
const walletUsedSignatures = new Set();
const walletWithdrawals = [];
const walletPodLeases = new Map(); // nodeId|podId -> { nodeId, podId, expiresAt, hours, updatedAt }
let walletSeq = 0;
let walletWithdrawSeq = 0;

function ensureWallet(nodeId, pub) {
  const id = String(nodeId || "").trim();
  if (!id) throw new Error("wallet identity is missing");
  let acct = walletAccounts.get(id);
  if (!acct) {
    const keyPub = String(pub || (id === PLATFORM_ID ? "platform" : "node:" + id));
    acct = {
      nodeId: id,
      address: walletAddressFor(keyPub),
      pub: String(pub || ""),
      balanceMicros: 0,
      lifetimeInMicros: 0,
      lifetimeOutMicros: 0,
      createdAt: Date.now(),
    };
    walletAccounts.set(id, acct);
  } else if (pub && !acct.pub) {
    acct.pub = String(pub);
  }
  return acct;
}
function platformWallet() {
  return ensureWallet(PLATFORM_ID, "platform");
}
function ensureNodeWallet(node) {
  return ensureWallet(node.nodeId, node.pub || (onionState.nodes[node.nodeId] && onionState.nodes[node.nodeId].pub) || "");
}
function publicWallet(acct) {
  return {
    nodeId: acct.nodeId,
    address: acct.address,
    pub: acct.pub,
    balanceMicros: acct.balanceMicros,
    lifetimeInMicros: acct.lifetimeInMicros,
    lifetimeOutMicros: acct.lifetimeOutMicros,
    createdAt: acct.createdAt,
  };
}
function serializeWallet() {
  return {
    accounts: Array.from(walletAccounts.values()).map((a) => ({ ...a })),
    txs: walletTxs.slice(-MAX_WALLET_TX),
    intents: Array.from(walletIntents.values()).slice(-MAX_DEPOSIT_INTENTS),
    usedSignatures: Array.from(walletUsedSignatures).slice(-MAX_USED_SIGNATURES),
    withdrawals: walletWithdrawals.slice(-MAX_WITHDRAWALS),
    podLeases: Array.from(walletPodLeases.values()).slice(-MAX_POD_LEASES),
    seq: walletSeq,
    withdrawSeq: walletWithdrawSeq,
  };
}
function loadWalletState() {
  if (persistedWallet) {
    for (const raw of Array.isArray(persistedWallet.accounts) ? persistedWallet.accounts : []) {
      if (!raw || typeof raw.nodeId !== "string" || !raw.nodeId) continue;
      const balanceMicros = Number(raw.balanceMicros);
      if (!Number.isSafeInteger(balanceMicros) || balanceMicros < 0 || balanceMicros > MAX_BALANCE_MICROS) continue;
      walletAccounts.set(raw.nodeId, {
        nodeId: raw.nodeId,
        address: String(raw.address || walletAddressFor(raw.pub || raw.nodeId)),
        pub: String(raw.pub || ""),
        balanceMicros,
        lifetimeInMicros: Number.isFinite(Number(raw.lifetimeInMicros)) ? Math.max(0, Math.trunc(Number(raw.lifetimeInMicros))) : 0,
        lifetimeOutMicros: Number.isFinite(Number(raw.lifetimeOutMicros)) ? Math.max(0, Math.trunc(Number(raw.lifetimeOutMicros))) : 0,
        createdAt: Number(raw.createdAt) || Date.now(),
      });
    }
    for (const tx of Array.isArray(persistedWallet.txs) ? persistedWallet.txs : []) {
      if (!tx || typeof tx !== "object" || typeof tx.id !== "string" || typeof tx.kind !== "string") continue;
      if (!Number.isSafeInteger(Number(tx.amountMicros))) continue;
      walletTxs.push({ ...tx, amountMicros: Number(tx.amountMicros), feeMicros: Number(tx.feeMicros) || 0, netMicros: Number.isFinite(Number(tx.netMicros)) ? Number(tx.netMicros) : Number(tx.amountMicros) - (Number(tx.feeMicros) || 0) });
    }
    if (walletTxs.length > MAX_WALLET_TX) walletTxs.splice(0, walletTxs.length - MAX_WALLET_TX);
    for (const it of Array.isArray(persistedWallet.intents) ? persistedWallet.intents : []) {
      if (!it || typeof it.quoteId !== "string" || typeof it.reference !== "string" || typeof it.nodeId !== "string") continue;
      walletIntents.set(it.quoteId, { ...it, used: !!it.used });
    }
    for (const sig of Array.isArray(persistedWallet.usedSignatures) ? persistedWallet.usedSignatures : []) {
      if (typeof sig === "string" && sig) walletUsedSignatures.add(sig);
    }
    for (const wd of Array.isArray(persistedWallet.withdrawals) ? persistedWallet.withdrawals : []) {
      if (!wd || typeof wd.id !== "string" || typeof wd.nodeId !== "string") continue;
      walletWithdrawals.push({ ...wd });
    }
    if (walletWithdrawals.length > MAX_WITHDRAWALS) walletWithdrawals.splice(0, walletWithdrawals.length - MAX_WITHDRAWALS);
    for (const lease of Array.isArray(persistedWallet.podLeases) ? persistedWallet.podLeases : []) {
      if (!lease || typeof lease.nodeId !== "string" || typeof lease.podId !== "string") continue;
      const expiresAt = Number(lease.expiresAt) || 0;
      walletPodLeases.set(lease.nodeId + "|" + lease.podId, {
        nodeId: lease.nodeId,
        podId: lease.podId,
        expiresAt,
        hours: Math.max(0, Math.trunc(Number(lease.hours) || 0)),
        updatedAt: Number(lease.updatedAt) || Date.now(),
      });
    }
    if (walletPodLeases.size > MAX_POD_LEASES) {
      const old = Array.from(walletPodLeases.values()).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, walletPodLeases.size - MAX_POD_LEASES);
      for (const lease of old) walletPodLeases.delete(lease.nodeId + "|" + lease.podId);
    }
    walletSeq = Number(persistedWallet.seq) || walletTxs.length;
    walletWithdrawSeq = Number(persistedWallet.withdrawSeq) || walletWithdrawals.length;
  }
  platformWallet();
}
function recordWalletTx(entry) {
  const tx = {
    id: "wtx-" + (++walletSeq),
    at: Date.now(),
    feeMicros: 0,
    netMicros: entry.amountMicros,
    ref: "",
    memo: "",
    ...entry,
  };
  walletTxs.push(tx);
  if (walletTxs.length > MAX_WALLET_TX) walletTxs.splice(0, walletTxs.length - MAX_WALLET_TX);
  return tx;
}
function creditWallet(acct, amountMicros) {
  if (!Number.isSafeInteger(amountMicros) || amountMicros <= 0) throw new Error("invalid credit amount");
  if (acct.balanceMicros + amountMicros > MAX_BALANCE_MICROS) throw new Error("wallet balance limit exceeded");
  acct.balanceMicros += amountMicros;
  acct.lifetimeInMicros += amountMicros;
}
function debitWallet(acct, amountMicros) {
  if (!Number.isSafeInteger(amountMicros) || amountMicros <= 0) throw new Error("invalid debit amount");
  if (acct.balanceMicros < amountMicros) {
    throw new Error("insufficient MESH balance: need " + fmtMesh(amountMicros) + " MESH, have " + fmtMesh(acct.balanceMicros) + " MESH");
  }
  acct.balanceMicros -= amountMicros;
  acct.lifetimeOutMicros += amountMicros;
}
function chargePlatformFee(acct, amountMicros, kind, meta = {}) {
  if (!amountMicros) return null;
  if (!Number.isSafeInteger(amountMicros) || amountMicros <= 0) throw new Error("invalid fee amount");
  const platform = platformWallet();
  if (platform.balanceMicros + amountMicros > MAX_BALANCE_MICROS) throw new Error("platform wallet balance limit exceeded");
  debitWallet(acct, amountMicros);
  creditWallet(platform, amountMicros);
  return recordWalletTx({
    kind,
    from: acct.nodeId,
    to: PLATFORM_ID,
    amountMicros,
    netMicros: amountMicros,
    ...meta,
  });
}
function settlePackagePayment(buyer, sellerId, priceMicros, kind, packageId) {
  if (!priceMicros) return null;
  const price = Math.round(Number(priceMicros));
  if (!Number.isSafeInteger(price) || price <= 0) throw new Error("invalid package price");
  const seller = ensureWallet(sellerId, (onionState.nodes[sellerId] && onionState.nodes[sellerId].pub) || "");
  if (seller.nodeId === buyer.nodeId) return null;
  const fee = Math.floor((price * ECON.platformFeeBps) / 10000);
  const net = price - fee;
  if (seller.balanceMicros + net > MAX_BALANCE_MICROS) throw new Error("seller wallet balance limit exceeded");
  if (fee > 0 && platformWallet().balanceMicros + fee > MAX_BALANCE_MICROS) throw new Error("platform wallet balance limit exceeded");
  debitWallet(buyer, price);
  creditWallet(seller, net);
  if (fee > 0) creditWallet(platformWallet(), fee);
  const tx = recordWalletTx({
    kind,
    from: buyer.nodeId,
    to: seller.nodeId,
    amountMicros: price,
    feeMicros: fee,
    netMicros: net,
    ref: packageId,
  });
  return { feeMicros: fee, netMicros: net, sellerMicros: net, transaction: tx };
}
function casStorageFeeMicros(size) {
  return sizeFeeMicros(size, ECON.casStorePerMbMicros);
}
function casFetchFeeMicros(size) {
  return sizeFeeMicros(size, ECON.casFetchPerMbMicros);
}
function sizeFeeMicros(size, perMbMicros) {
  if (!perMbMicros || !size) return 0;
  const fee = Math.ceil((Number(size) * perMbMicros) / (1024 * 1024));
  if (!Number.isSafeInteger(fee) || fee < 0) throw new Error("fee calculation overflow");
  return Math.max(1, fee);
}
function walletTxForNode(tx, nodeId) {
  let deltaMicros = 0;
  if (tx.from === nodeId) deltaMicros -= tx.amountMicros;
  if (tx.to === nodeId) deltaMicros += tx.netMicros;
  return { ...tx, deltaMicros };
}
function resolveRecipientWallet(input) {
  const text = String(input || "").trim();
  if (!text) return null;
  const byId = walletAccounts.get(text);
  if (byId && byId.nodeId !== PLATFORM_ID) return byId;
  for (const acct of walletAccounts.values()) {
    if (acct.nodeId !== PLATFORM_ID && acct.address === text) return acct;
  }
  return null;
}
function parsePositiveMicros(value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("invalid " + label + " amount");
  if (n > MAX_BALANCE_MICROS) throw new Error(label + " amount is too large");
  return n;
}

async function solanaRpcCall(method, params) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(ECON.solanaRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("Solana RPC HTTP " + res.status);
    const data = await res.json();
    if (data && data.error) throw new Error("Solana RPC error: " + (data.error.message || JSON.stringify(data.error)));
    return data ? data.result : null;
  } finally {
    clearTimeout(timer);
  }
}
async function solanaGetTransaction(signature) {
  return solanaRpcCall("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
}
function usdcReceivedByTreasury(tx) {
  const meta = tx && tx.meta;
  if (!meta) return 0;
  const deltas = new Map();
  const add = (list, sign) => {
    for (const b of Array.isArray(list) ? list : []) {
      if (!b || b.mint !== ECON.solanaUsdcMint || b.owner !== ECON.solanaTreasury) continue;
      const amountText = b.uiTokenAmount && b.uiTokenAmount.amount != null ? String(b.uiTokenAmount.amount) : "0";
      if (!/^\d+$/.test(amountText)) continue;
      const key = b.accountIndex != null ? String(b.accountIndex) : b.owner + ":" + b.mint;
      const delta = sign * BigInt(amountText);
      deltas.set(key, (deltas.get(key) || 0n) + delta);
    }
  };
  add(meta.preTokenBalances, -1n);
  add(meta.postTokenBalances, 1n);
  let total = 0n;
  for (const d of deltas.values()) if (d > 0n) total += d;
  if (total <= 0n) return 0;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("USDC transfer amount is too large");
  return Number(total);
}
function instructionMemoText(ix) {
  if (!ix || typeof ix !== "object") return "";
  const programId = String(ix.programId || "");
  const program = String(ix.program || "");
  if (programId !== SOLANA_MEMO_PROGRAM && program !== "spl-memo") return "";
  if (typeof ix.parsed === "string") return ix.parsed;
  if (ix.parsed && typeof ix.parsed === "object") {
    if (typeof ix.parsed.memo === "string") return ix.parsed.memo;
    if (typeof ix.parsed.message === "string") return ix.parsed.message;
  }
  if (typeof ix.data === "string") {
    const raw = base58Decode(ix.data);
    if (raw && raw.length) return raw.toString("utf8").replace(/\0+$/g, "");
  }
  return "";
}
function extractTransactionMemos(tx) {
  const out = [];
  const msg = tx && tx.transaction && tx.transaction.message;
  if (msg && Array.isArray(msg.instructions)) {
    for (const ix of msg.instructions) {
      const text = instructionMemoText(ix);
      if (text) out.push(text);
    }
  }
  const inner = tx && tx.meta && tx.meta.innerInstructions;
  if (Array.isArray(inner)) {
    for (const group of inner) {
      for (const ix of Array.isArray(group && group.instructions) ? group.instructions : []) {
        const text = instructionMemoText(ix);
        if (text) out.push(text);
      }
    }
  }
  return out;
}
function pruneWalletIntents(nowMs) {
  if (walletIntents.size <= MAX_DEPOSIT_INTENTS) return;
  const entries = Array.from(walletIntents.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const remove = walletIntents.size - MAX_DEPOSIT_INTENTS;
  for (let i = 0; i < remove; i++) {
    const it = entries[i];
    if (it && (it.used || it.expiresAt <= nowMs)) walletIntents.delete(it.quoteId);
  }
}
loadWalletState();

function walletConfig() {
  const depositReason = solanaConfigReason();
  const exitReason = exitConfigReason();
  return {
    unit: "MESH",
    decimals: 6,
    meshPerUsdc: ECON.meshPerUsdc,
    pricing: {
      casStorePerMbMicros: ECON.casStorePerMbMicros,
      casFetchPerMbMicros: ECON.casFetchPerMbMicros,
      podPerHourMicros: ECON.podPerHourMicros,
      platformFeeBps: ECON.platformFeeBps,
      withdrawFeeBps: ECON.withdrawFeeBps,
      minDepositUsdcMicros: ECON.minDepositUsdcMicros,
      minWithdrawMeshMicros: ECON.minWithdrawMeshMicros,
    },
    deposit: {
      enabled: !depositReason,
      reason: depositReason,
      rpc: ECON.solanaRpc,
      usdcMint: ECON.solanaUsdcMint,
      treasury: ECON.solanaTreasury,
    },
    withdraw: {
      enabled: !exitReason,
      reason: exitReason,
      treasury: ECON.solanaTreasury,
    },
    platformAddress: platformWallet().address,
  };
}
function publicIntent(it) {
  return {
    quoteId: it.quoteId,
    reference: it.reference,
    memo: it.memo,
    usdcMicros: it.usdcMicros,
    meshMicros: it.meshMicros,
    rate: it.rate,
    createdAt: it.createdAt,
    expiresAt: it.expiresAt,
    used: !!it.used,
    treasury: ECON.solanaTreasury,
    usdcMint: ECON.solanaUsdcMint,
  };
}
function walletTransactionsFor(nodeId, limit) {
  const max = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 100));
  const out = [];
  for (let i = walletTxs.length - 1; i >= 0 && out.length < max; i--) {
    const tx = walletTxs[i];
    if (tx.from !== nodeId && tx.to !== nodeId) continue;
    out.push(walletTxForNode(tx, nodeId));
  }
  return out;
}
function walletError(node, msg, error) {
  node.conn.sendJSON({ type: String(msg.type || "wallet") + "-response", id: msg.id, ok: false, error: String(error || "wallet request failed") });
}
function requireAdmin(msg) {
  if (!ECON.adminToken) throw new Error("admin wallet operations are disabled");
  const provided = Buffer.from(String(msg.adminToken || ""));
  const expected = Buffer.from(ECON.adminToken);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) throw new Error("admin authorization failed");
}
function parseMeshMicrosInput(msg, label = "withdrawal") {
  if (msg.meshMicros != null) return parsePositiveMicros(msg.meshMicros, label);
  const n = Number(msg.amountMesh);
  if (!Number.isFinite(n) || n <= 0) throw new Error("invalid " + label + " amount");
  const micros = Math.round(n * MICROS_PER_MESH);
  if (!Number.isSafeInteger(micros) || micros <= 0) throw new Error("invalid " + label + " amount");
  if (micros > MAX_BALANCE_MICROS) throw new Error(label + " amount is too large");
  return micros;
}
function parseDepositMicrosInput(msg) {
  if (msg.usdcMicros != null) return parsePositiveMicros(msg.usdcMicros, "deposit");
  const n = Number(msg.amountUsdc);
  if (!Number.isFinite(n) || n <= 0) throw new Error("invalid deposit amount");
  const micros = Math.round(n * MICROS_PER_USDC);
  if (!Number.isSafeInteger(micros) || micros <= 0) throw new Error("invalid deposit amount");
  if (micros > MAX_DEPOSIT_USDC_MICROS) throw new Error("deposit amount is too large");
  return micros;
}

async function handleWalletRequest(node, msg) {
  if (msg.type === "wallet-get") {
    const acct = ensureNodeWallet(node);
    const at = Date.now();
    const intents = [];
    for (const it of walletIntents.values()) {
      if (it.nodeId !== node.nodeId || it.used || it.expiresAt <= at) continue;
      intents.push(publicIntent(it));
    }
    intents.sort((a, b) => b.createdAt - a.createdAt);
    const withdrawals = walletWithdrawals.filter((w) => w.nodeId === node.nodeId).slice(-100).reverse();
    node.conn.sendJSON({
      type: "wallet-get-response",
      id: msg.id,
      ok: true,
      wallet: publicWallet(acct),
      config: walletConfig(),
      transactions: walletTransactionsFor(node.nodeId, msg.limit),
      intents,
      withdrawals,
    });
    return;
  }
  if (msg.type === "wallet-deposit-intent") {
    const reason = solanaConfigReason();
    if (reason) throw new Error(reason);
    const usdcMicros = parseDepositMicrosInput(msg);
    if (usdcMicros < ECON.minDepositUsdcMicros) throw new Error("minimum deposit is " + fmtUsdc(ECON.minDepositUsdcMicros) + " USDC");
    if (usdcMicros > MAX_DEPOSIT_USDC_MICROS) throw new Error("maximum deposit is " + fmtUsdc(MAX_DEPOSIT_USDC_MICROS) + " USDC");
    const meshMicros = usdcMicros * ECON.meshPerUsdc;
    if (!Number.isSafeInteger(meshMicros) || meshMicros > MAX_BALANCE_MICROS) throw new Error("deposit amount is too large");
    const acct = ensureNodeWallet(node);
    if (acct.balanceMicros + meshMicros > MAX_BALANCE_MICROS) throw new Error("wallet balance limit exceeded");
    const at = Date.now();
    pruneWalletIntents(at);
    const quoteId = "dep-" + crypto.randomBytes(8).toString("hex");
    const reference = crypto.randomBytes(12).toString("hex");
    const intent = {
      quoteId,
      reference,
      memo: "lenslite:deposit:" + reference,
      nodeId: node.nodeId,
      usdcMicros,
      meshMicros,
      rate: ECON.meshPerUsdc,
      createdAt: at,
      expiresAt: at + DEPOSIT_QUOTE_TTL_MS,
      used: false,
    };
    walletIntents.set(quoteId, intent);
    persistState();
    node.conn.sendJSON({ type: "wallet-deposit-intent-response", id: msg.id, ok: true, intent: publicIntent(intent), config: walletConfig() });
    return;
  }
  if (msg.type === "wallet-deposit-verify") {
    const reason = solanaConfigReason();
    if (reason) throw new Error(reason);
    const quoteId = String(msg.quoteId || "").trim();
    const signature = String(msg.signature || "").trim();
    const sigBytes = base58Decode(signature);
    if (!sigBytes || sigBytes.length !== 64) throw new Error("invalid Solana transaction signature");
    const intent = walletIntents.get(quoteId);
    if (!intent) throw new Error("unknown deposit quote");
    if (intent.nodeId !== node.nodeId) throw new Error("deposit quote belongs to another node");
    if (intent.used) throw new Error("deposit quote was already credited");
    const at = Date.now();
    if (intent.expiresAt <= at) throw new Error("deposit quote expired");
    if (walletUsedSignatures.has(signature)) throw new Error("transaction signature was already used");
    const tx = await solanaGetTransaction(signature);
    if (!tx) throw new Error("transaction not found or not confirmed yet");
    /* Re-check after the RPC await: concurrent requests must not double-credit
       the same quote or reuse the same Solana signature. */
    if (intent.used) throw new Error("deposit quote was already credited");
    if (walletUsedSignatures.has(signature)) throw new Error("transaction signature was already used");
    if (intent.expiresAt <= Date.now()) throw new Error("deposit quote expired");
    if (tx.meta && tx.meta.err) throw new Error("transaction failed on Solana");
    const memos = extractTransactionMemos(tx);
    const expectedMemo = intent.memo || ("lenslite:deposit:" + intent.reference);
    if (!memos.some((m) => m === expectedMemo || m.includes(intent.reference))) {
      throw new Error("deposit memo reference not found in transaction");
    }
    const received = usdcReceivedByTreasury(tx);
    if (received <= 0) throw new Error("no USDC transfer to treasury found in transaction");
    if (received < intent.usdcMicros) {
      throw new Error("USDC received (" + fmtUsdc(received) + ") is less than quoted (" + fmtUsdc(intent.usdcMicros) + ")");
    }
    const acct = ensureNodeWallet(node);
    if (acct.balanceMicros + intent.meshMicros > MAX_BALANCE_MICROS) throw new Error("wallet balance limit exceeded");
    intent.used = true;
    intent.verifiedAt = at;
    intent.signature = signature;
    intent.receivedUsdcMicros = received;
    walletUsedSignatures.add(signature);
    if (walletUsedSignatures.size > MAX_USED_SIGNATURES) {
      const first = walletUsedSignatures.values().next().value;
      if (first) walletUsedSignatures.delete(first);
    }
    creditWallet(acct, intent.meshMicros);
    const transaction = recordWalletTx({
      kind: "deposit-usdc",
      from: TREASURY_EXTERNAL,
      to: node.nodeId,
      amountMicros: intent.meshMicros,
      feeMicros: 0,
      netMicros: intent.meshMicros,
      ref: signature,
      memo: expectedMemo,
      usdcMicros: received,
      rate: intent.rate,
    });
    persistState();
    node.conn.sendJSON({
      type: "wallet-deposit-verify-response",
      id: msg.id,
      ok: true,
      wallet: publicWallet(acct),
      transaction: walletTxForNode(transaction, node.nodeId),
      intent: publicIntent(intent),
      receivedUsdcMicros: received,
      config: walletConfig(),
    });
    return;
  }
  if (msg.type === "wallet-withdraw") {
    const reason = exitConfigReason();
    if (reason) throw new Error(reason);
    const address = String(msg.address || "").trim();
    if (!isSolanaAddress(address)) throw new Error("invalid Solana withdrawal address");
    const amountMicros = parseMeshMicrosInput(msg);
    if (amountMicros < ECON.minWithdrawMeshMicros) throw new Error("minimum withdrawal is " + fmtMesh(ECON.minWithdrawMeshMicros) + " MESH");
    const acct = ensureNodeWallet(node);
    const feeMicros = Math.floor((amountMicros * ECON.withdrawFeeBps) / 10000);
    const netMicros = amountMicros - feeMicros;
    const usdcMicros = Math.floor(netMicros / ECON.meshPerUsdc);
    if (usdcMicros <= 0) throw new Error("withdrawal is too small to convert to USDC");
    if (acct.balanceMicros < amountMicros) {
      throw new Error("insufficient MESH balance: need " + fmtMesh(amountMicros) + " MESH, have " + fmtMesh(acct.balanceMicros) + " MESH");
    }
    if (feeMicros > 0 && platformWallet().balanceMicros + feeMicros > MAX_BALANCE_MICROS) {
      throw new Error("platform wallet balance limit exceeded");
    }
    const at = Date.now();
    const wd = {
      id: "wd-" + (++walletWithdrawSeq),
      nodeId: node.nodeId,
      address,
      amountMeshMicros: amountMicros,
      feeMicros,
      netMeshMicros: netMicros,
      usdcMicros,
      rate: ECON.meshPerUsdc,
      status: "queued",
      createdAt: at,
      settledAt: 0,
      txSignature: "",
      note: String(msg.note || "").slice(0, 200),
    };
    debitWallet(acct, amountMicros);
    if (feeMicros > 0) creditWallet(platformWallet(), feeMicros);
    const transaction = recordWalletTx({
      kind: "withdraw",
      from: node.nodeId,
      to: TREASURY_EXTERNAL,
      amountMicros,
      feeMicros,
      netMicros,
      ref: wd.id,
      memo: address,
      usdcMicros,
      rate: ECON.meshPerUsdc,
    });
    walletWithdrawals.push(wd);
    if (walletWithdrawals.length > MAX_WITHDRAWALS) walletWithdrawals.splice(0, walletWithdrawals.length - MAX_WITHDRAWALS);
    persistState();
    node.conn.sendJSON({ type: "wallet-withdraw-response", id: msg.id, ok: true, wallet: publicWallet(acct), withdrawal: wd, transaction: walletTxForNode(transaction, node.nodeId), config: walletConfig() });
    return;
  }
  if (msg.type === "wallet-transfer") {
    const acct = ensureNodeWallet(node);
    const toInput = String(msg.to || msg.recipient || "").trim();
    if (!toInput) throw new Error("recipient is required");
    if (toInput === node.nodeId) throw new Error("cannot transfer MESH to yourself");
    if (toInput === PLATFORM_ID) throw new Error("cannot transfer MESH to the platform wallet");
    const transferId = String(msg.transferId || "").trim().slice(0, 128);
    if (transferId) {
      const existing = walletTxs.find((t) => t.kind === "transfer" && t.ref === transferId && t.from === node.nodeId);
      if (existing) {
        node.conn.sendJSON({
          type: "wallet-transfer-response",
          id: msg.id,
          ok: true,
          already: true,
          wallet: publicWallet(acct),
          transaction: walletTxForNode(existing, node.nodeId),
          recipient: { nodeId: existing.to, address: existing.toAddress || "" },
          config: walletConfig(),
        });
        return;
      }
    }
    const amountMicros = parseMeshMicrosInput(msg, "transfer");
    let recipient = resolveRecipientWallet(toInput);
    if (!recipient) {
      if (!NODE_ID_RE.test(toInput)) throw new Error("unknown MESH recipient");
      const known = nodes.get(toInput);
      const recipientPub = (known && known.pub) || (onionState.nodes[toInput] && onionState.nodes[toInput].pub) || "";
      recipient = ensureWallet(toInput, recipientPub);
    }
    if (recipient.nodeId === node.nodeId) throw new Error("cannot transfer MESH to yourself");
    if (recipient.nodeId === PLATFORM_ID) throw new Error("cannot transfer MESH to the platform wallet");
    if (acct.balanceMicros < amountMicros) {
      throw new Error("insufficient MESH balance: need " + fmtMesh(amountMicros) + " MESH, have " + fmtMesh(acct.balanceMicros) + " MESH");
    }
    if (recipient.balanceMicros + amountMicros > MAX_BALANCE_MICROS) throw new Error("recipient wallet balance limit exceeded");
    const memo = String(msg.memo || "").trim().slice(0, 200);
    const ref = transferId || ("trf-" + crypto.randomBytes(8).toString("hex"));
    debitWallet(acct, amountMicros);
    creditWallet(recipient, amountMicros);
    const transaction = recordWalletTx({
      kind: "transfer",
      from: node.nodeId,
      to: recipient.nodeId,
      amountMicros,
      feeMicros: 0,
      netMicros: amountMicros,
      ref,
      memo,
      toAddress: recipient.address,
    });
    persistState();
    node.conn.sendJSON({
      type: "wallet-transfer-response",
      id: msg.id,
      ok: true,
      already: false,
      wallet: publicWallet(acct),
      transaction: walletTxForNode(transaction, node.nodeId),
      recipient: { nodeId: recipient.nodeId, address: recipient.address },
      config: walletConfig(),
    });
    return;
  }
  if (msg.type === "wallet-pod-lease") {
    const podId = String(msg.podId || "").trim().slice(0, 128);
    if (!podId) throw new Error("podId is required");
    const rawHours = Number(msg.hours);
    const hours = Number.isFinite(rawHours) ? Math.max(1, Math.min(720, Math.trunc(rawHours))) : 1;
    const costMicros = ECON.podPerHourMicros * hours;
    if (!Number.isSafeInteger(costMicros) || costMicros < 0) throw new Error("pod lease cost overflow");
    const acct = ensureNodeWallet(node);
    const at = Date.now();
    let transaction = null;
    if (costMicros > 0) {
      transaction = chargePlatformFee(acct, costMicros, "pod-lease", { ref: podId, memo: hours + "h" });
    }
    const key = node.nodeId + "|" + podId;
    const existing = walletPodLeases.get(key);
    const base = Math.max(at, existing && existing.expiresAt > at ? existing.expiresAt : at);
    const lease = { nodeId: node.nodeId, podId, expiresAt: base + hours * 3600 * 1000, hours: (existing ? existing.hours || 0 : 0) + hours, updatedAt: at };
    walletPodLeases.set(key, lease);
    if (walletPodLeases.size > MAX_POD_LEASES) {
      const old = Array.from(walletPodLeases.values()).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, walletPodLeases.size - MAX_POD_LEASES);
      for (const l of old) walletPodLeases.delete(l.nodeId + "|" + l.podId);
    }
    persistState();
    node.conn.sendJSON({ type: "wallet-pod-lease-response", id: msg.id, ok: true, wallet: publicWallet(acct), lease, transaction: transaction ? walletTxForNode(transaction, node.nodeId) : null, costMicros });
    return;
  }
  if (msg.type === "wallet-pod-lease-get") {
    const podId = String(msg.podId || "").trim().slice(0, 128);
    if (!podId) throw new Error("podId is required");
    const lease = walletPodLeases.get(node.nodeId + "|" + podId) || null;
    node.conn.sendJSON({ type: "wallet-pod-lease-get-response", id: msg.id, ok: true, lease: lease ? { ...lease, active: lease.expiresAt > Date.now() } : null });
    return;
  }
  if (msg.type === "wallet-admin-withdrawals") {
    requireAdmin(msg);
    const status = String(msg.status || "").trim();
    const list = walletWithdrawals
      .filter((w) => !status || w.status === status)
      .slice(-500)
      .reverse();
    node.conn.sendJSON({ type: "wallet-admin-withdrawals-response", id: msg.id, ok: true, withdrawals: list, config: walletConfig() });
    return;
  }
  if (msg.type === "wallet-admin-settle") {
    requireAdmin(msg);
    const id = String(msg.withdrawalId || "").trim();
    const signature = String(msg.txSignature || "").trim();
    const sigBytes = base58Decode(signature);
    if (!sigBytes || sigBytes.length !== 64) throw new Error("invalid Solana payout signature");
    const wd = walletWithdrawals.find((w) => w.id === id);
    if (!wd) throw new Error("withdrawal not found");
    if (wd.status === "paid") {
      node.conn.sendJSON({ type: "wallet-admin-settle-response", id: msg.id, ok: true, already: true, withdrawal: wd });
      return;
    }
    wd.status = "paid";
    wd.settledAt = Date.now();
    wd.txSignature = signature;
    persistState();
    node.conn.sendJSON({ type: "wallet-admin-settle-response", id: msg.id, ok: true, already: false, withdrawal: wd });
    return;
  }
  throw new Error("unsupported wallet request");
}
function handleWalletMessage(node, msg) {
  handleWalletRequest(node, msg).catch((e) => walletError(node, msg, e && e.message ? e.message : e));
}

/* ---------------- CAS + WASM package registry ----------------
 *
 * Blobs are content-addressed by BLAKE3 over the exact bytes and stored in
 * memory keyed by lowercase hex digest. Packages reference a stored digest and
 * add price/licence metadata plus buy/rent/install entitlements. All operations
 * ride the same device-key-authenticated WebSocket as tor-fetch.
 */
const CAS_MAX_BLOB = 4 * 1024 * 1024;
const CAS_MAX_LEDGER = 2000;
const PKG_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PKG_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const PRICE_MAX = 1_000_000_000;
const casBlobs = new Map();      // digest -> { data: Buffer, size, owner, createdAt }
const casBlobSizes = new Map();  // digest -> size for blobs present on disk
const casPackages = new Map();   // name@version -> metadata
const casLicenses = new Map();   // buyerNodeId|name@version -> entitlement
const casLedger = [];            // append-only sale/rent receipts
let casLicenseSeq = 0;
let casLedgerSeq = 0;

function serializeCasRegistry() {
  return {
    packages: Array.from(casPackages.values()),
    licenses: Array.from(casLicenses.values()),
    ledger: casLedger.slice(),
    licenseSeq: casLicenseSeq,
    ledgerSeq: casLedgerSeq,
  };
}
function loadCasRegistry() {
  if (persistedCas) {
    for (const pkg of Array.isArray(persistedCas.packages) ? persistedCas.packages : []) {
      if (!pkg || !PKG_NAME_RE.test(String(pkg.name || "")) || !PKG_VERSION_RE.test(String(pkg.version || "")) || !DIGEST_RE.test(String(pkg.digest || "").toLowerCase()))
        continue;
      pkg.digest = String(pkg.digest).toLowerCase();
      pkg.price = { buy: cleanPrice(pkg.price && pkg.price.buy) ?? 0, rentPerDay: cleanPrice(pkg.price && pkg.price.rentPerDay) ?? 0 };
      casPackages.set(packageKey(pkg.name, pkg.version), pkg);
    }
    for (const ent of Array.isArray(persistedCas.licenses) ? persistedCas.licenses : []) {
      if (!ent || !ent.buyer || !ent.name || !ent.version)
        continue;
      casLicenses.set(ent.buyer + "|" + packageKey(ent.name, ent.version), ent);
    }
    for (const receipt of Array.isArray(persistedCas.ledger) ? persistedCas.ledger : [])
      casLedger.push(receipt);
    if (casLedger.length > CAS_MAX_LEDGER) casLedger.splice(0, casLedger.length - CAS_MAX_LEDGER);
    casLicenseSeq = Number(persistedCas.licenseSeq ?? persistedCas.receiptSeq) || casLicenses.size;
    casLedgerSeq = Number(persistedCas.ledgerSeq) || casLedger.length;
  }
  try {
    for (const name of fs.readdirSync(casDir())) {
      if (!DIGEST_RE.test(name))
        continue;
      const st = fs.statSync(path.join(casDir(), name));
      if (st.isFile() && st.size > 0 && st.size <= CAS_MAX_BLOB)
        casBlobSizes.set(name, st.size);
    }
  } catch {
    /* no CAS directory yet */
  }
}
function loadCasBlob(digest) {
  const cached = casBlobs.get(digest);
  if (cached) {
    if (blake3Hex(cached.data) !== digest)
      throw new Error("stored blob failed BLAKE3 verification");
    return cached;
  }
  let data;
  try {
    data = fs.readFileSync(path.join(casDir(), digest));
  } catch {
    return null;
  }
  if (!data.length)
    throw new Error("stored blob is empty");
  if (data.length > CAS_MAX_BLOB)
    throw new Error("stored blob exceeds " + CAS_MAX_BLOB + " bytes");
  if (blake3Hex(data) !== digest)
    throw new Error("stored blob failed BLAKE3 verification");
  const entry = { data, size: data.length, owner: "", createdAt: 0 };
  casBlobs.set(digest, entry);
  casBlobSizes.set(digest, data.length);
  return entry;
}
function writeCasBlob(digest, data) {
  fs.mkdirSync(casDir(), { recursive: true, mode: 0o700 });
  const target = path.join(casDir(), digest);
  const tmp = target + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, target);
  casBlobSizes.set(digest, data.length);
}
loadCasRegistry();
loadTelephonyState();

function publicPackage(pkg) {
  return { ...pkg, price: { ...pkg.price } };
}
function packageKey(name, version) {
  return name + "@" + version;
}
function cleanPrice(value) {
  const n = Number(value == null ? 0 : value);
  if (!Number.isFinite(n) || n < 0 || n > PRICE_MAX) return null;
  return Math.round(n * 1e6) / 1e6;
}
function compareVersions(a, b) {
  const pa = String(a || "").split(/[._-]/);
  const pb = String(b || "").split(/[._-]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] == null ? "" : pa[i];
    const y = pb[i] == null ? "" : pb[i];
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
function latestPackage(name) {
  const matches = [];
  for (const pkg of casPackages.values()) if (pkg.name === name) matches.push(pkg);
  if (!matches.length) return null;
  matches.sort((a, b) => compareVersions(a.version, b.version) || a.createdAt - b.createdAt);
  return matches[matches.length - 1];
}
function resolvePackage(msg) {
  const name = String(msg.name || "").trim();
  if (!PKG_NAME_RE.test(name)) throw new Error("invalid package name");
  const version = msg.version == null ? "" : String(msg.version).trim();
  if (version) {
    if (!PKG_VERSION_RE.test(version)) throw new Error("invalid package version");
    const pkg = casPackages.get(packageKey(name, version));
    if (!pkg) throw new Error("package not found: " + name + "@" + version);
    return pkg;
  }
  const pkg = latestPackage(name);
  if (!pkg) throw new Error("package not found: " + name);
  return pkg;
}
function activeEntitlement(nodeId, pkg) {
  const ent = casLicenses.get(nodeId + "|" + packageKey(pkg.name, pkg.version));
  if (!ent) return null;
  if (ent.license === "rent" && !(ent.expiresAt > Date.now())) return null;
  return ent;
}
function casError(node, type, id, error) {
  node.conn.sendJSON({ type, id, ok: false, error: String(error || "CAS request failed") });
}

function handleCasMessage(node, msg) {
  if (msg.type === "cas-put") {
    try {
      let raw;
      try { raw = Buffer.from(String(msg.data || ""), "base64"); }
      catch { throw new Error("invalid base64 blob"); }
      if (!raw.length) throw new Error("blob is empty");
      if (raw.length > CAS_MAX_BLOB) throw new Error("blob exceeds " + CAS_MAX_BLOB + " bytes");
      const digest = blake3Hex(raw);
      if (msg.digest && String(msg.digest).toLowerCase() !== digest) throw new Error("BLAKE3 digest mismatch");
      const existed = casBlobSizes.has(digest) || casBlobs.has(digest);
      const acct = ensureNodeWallet(node);
      const feeMicros = existed ? 0 : casStorageFeeMicros(raw.length);
      if (feeMicros > 0 && acct.balanceMicros < feeMicros) {
        throw new Error("insufficient MESH balance: need " + fmtMesh(feeMicros) + " MESH to store blob, have " + fmtMesh(acct.balanceMicros) + " MESH");
      }
      if (!existed)
        writeCasBlob(digest, raw);
      if (!casBlobs.has(digest))
        casBlobs.set(digest, { data: raw, size: raw.length, owner: node.nodeId, createdAt: Date.now() });
      if (feeMicros > 0) {
        chargePlatformFee(acct, feeMicros, "cas-store", { ref: digest, memo: String(raw.length) + "b" });
        persistState();
      }
      node.conn.sendJSON({ type: "cas-put-response", id: msg.id, ok: true, digest, size: raw.length, existed, feeMicros });
    } catch (e) {
      casError(node, "cas-put-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "cas-get") {
    try {
      const digest = String(msg.digest || "").toLowerCase();
      if (!DIGEST_RE.test(digest)) throw new Error("invalid BLAKE3 digest");
      const blob = loadCasBlob(digest);
      if (!blob) throw new Error("blob not found: " + digest.slice(0, 16) + "…");
      if (blake3Hex(blob.data) !== digest) throw new Error("stored blob failed BLAKE3 verification");
      const acct = ensureNodeWallet(node);
      const feeMicros = casFetchFeeMicros(blob.size);
      if (feeMicros > 0) {
        chargePlatformFee(acct, feeMicros, "cas-fetch", { ref: digest, memo: String(blob.size) + "b" });
        persistState();
      }
      node.conn.sendJSON({ type: "cas-get-response", id: msg.id, ok: true, digest, size: blob.size, data: blob.data.toString("base64"), feeMicros });
    } catch (e) {
      casError(node, "cas-get-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "cas-has") {
    try {
      const list = Array.isArray(msg.digests) ? msg.digests : [msg.digest];
      if (list.length > 256) throw new Error("too many digests");
      const present = {};
      for (const d of list) {
        const dd = String(d || "").toLowerCase();
        present[dd] = DIGEST_RE.test(dd) && (casBlobs.has(dd) || casBlobSizes.has(dd)) && fs.existsSync(path.join(casDir(), dd));
      }
      node.conn.sendJSON({ type: "cas-has-response", id: msg.id, ok: true, present });
    } catch (e) {
      casError(node, "cas-has-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-publish") {
    try {
      const p = msg.package && typeof msg.package === "object" ? msg.package : {};
      const name = String(p.name || "").trim();
      const version = String(p.version || "").trim();
      const digest = String(p.digest || "").toLowerCase();
      if (!PKG_NAME_RE.test(name)) throw new Error("invalid package name");
      if (!PKG_VERSION_RE.test(version)) throw new Error("invalid package version");
      if (!DIGEST_RE.test(digest)) throw new Error("invalid payload digest");
      const blob = loadCasBlob(digest);
      if (!blob) throw new Error("payload must be uploaded to CAS before publishing");
      const price = p.price && typeof p.price === "object" ? p.price : {};
      const buy = cleanPrice(price.buy);
      const rentPerDay = cleanPrice(price.rentPerDay);
      if (buy === null || rentPerDay === null) throw new Error("invalid price");
      const key = packageKey(name, version);
      const existing = casPackages.get(key);
      if (existing && existing.owner !== node.nodeId) throw new Error("package is owned by another node");
      const at = Date.now();
      const entry = {
        name,
        version,
        digest,
        size: blob.size,
        language: String(p.language || "wasm").slice(0, 32),
        kind: String(p.kind || "wasm").slice(0, 32),
        description: String(p.description || "").slice(0, 500),
        entry: String(p.entry || "").slice(0, 120),
        license: String(p.license || "").slice(0, 80),
        price: { buy, rentPerDay },
        owner: node.nodeId,
        ownerName: node.name || "node",
        onion: node.onion || "",
        createdAt: existing ? existing.createdAt : at,
        updatedAt: at,
        installs: existing ? existing.installs : 0,
        purchases: existing ? existing.purchases : 0,
        rents: existing ? existing.rents : 0,
      };
      casPackages.set(key, entry);
      persistState();
      node.conn.sendJSON({ type: "pkg-publish-response", id: msg.id, ok: true, package: publicPackage(entry) });
    } catch (e) {
      casError(node, "pkg-publish-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-unpublish") {
    try {
      const pkg = resolvePackage(msg);
      if (pkg.owner !== node.nodeId) throw new Error("only the package owner can unpublish");
      casPackages.delete(packageKey(pkg.name, pkg.version));
      persistState();
      node.conn.sendJSON({ type: "pkg-unpublish-response", id: msg.id, ok: true, name: pkg.name, version: pkg.version });
    } catch (e) {
      casError(node, "pkg-unpublish-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-list") {
    try {
      const query = String(msg.query || "").trim().toLowerCase();
      const language = String(msg.language || "").trim().toLowerCase();
      const kind = String(msg.kind || "").trim().toLowerCase();
      const list = [];
      for (const pkg of casPackages.values()) {
        if (language && language !== "all" && pkg.language.toLowerCase() !== language) continue;
        if (kind && kind !== "all" && pkg.kind.toLowerCase() !== kind) continue;
        if (query) {
          const hay = (pkg.name + " " + pkg.version + " " + pkg.description + " " + pkg.language + " " + pkg.ownerName).toLowerCase();
          if (!hay.includes(query)) continue;
        }
        list.push(publicPackage(pkg));
      }
      list.sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
      node.conn.sendJSON({ type: "pkg-list-response", id: msg.id, ok: true, packages: list });
    } catch (e) {
      casError(node, "pkg-list-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-get") {
    try {
      const pkg = resolvePackage(msg);
      node.conn.sendJSON({
        type: "pkg-get-response",
        id: msg.id,
        ok: true,
        package: publicPackage(pkg),
        blobAvailable: casBlobs.has(pkg.digest) || casBlobSizes.has(pkg.digest),
        entitlement: activeEntitlement(node.nodeId, pkg),
      });
    } catch (e) {
      casError(node, "pkg-get-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-buy") {
    try {
      const pkg = resolvePackage(msg);
      const entKey = node.nodeId + "|" + packageKey(pkg.name, pkg.version);
      const existing = casLicenses.get(entKey);
      if (existing && existing.license === "buy") {
        node.conn.sendJSON({ type: "pkg-buy-response", id: msg.id, ok: true, already: true, package: publicPackage(pkg), entitlement: existing });
        return;
      }
      const at = Date.now();
      const price = pkg.price.buy;
      const priceMicros = Math.round(price * MICROS_PER_MESH);
      const buyer = ensureNodeWallet(node);
      const settlement = priceMicros > 0
        ? settlePackagePayment(buyer, pkg.owner, priceMicros, "pkg-buy", packageKey(pkg.name, pkg.version))
        : null;
      const ent = {
        id: "lic-" + (++casLicenseSeq),
        packageId: packageKey(pkg.name, pkg.version),
        name: pkg.name,
        version: pkg.version,
        digest: pkg.digest,
        buyer: node.nodeId,
        seller: pkg.owner,
        license: "buy",
        price,
        days: 0,
        purchasedAt: at,
        expiresAt: 0,
      };
      casLicenses.set(entKey, ent);
      pkg.purchases = (pkg.purchases || 0) + 1;
      const receipt = {
        id: "rcpt-" + (++casLedgerSeq),
        kind: "buy",
        packageId: ent.packageId,
        digest: pkg.digest,
        buyer: node.nodeId,
        seller: pkg.owner,
        price,
        feeMicros: settlement ? settlement.feeMicros : 0,
        netMicros: settlement ? settlement.netMicros : price,
        txId: settlement ? settlement.transaction.id : "",
        at,
        expiresAt: 0,
      };
      casLedger.push(receipt);
      if (casLedger.length > CAS_MAX_LEDGER) casLedger.shift();
      persistState();
      node.conn.sendJSON({ type: "pkg-buy-response", id: msg.id, ok: true, already: false, package: publicPackage(pkg), receipt, settlement, entitlement: ent });
    } catch (e) {
      casError(node, "pkg-buy-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-rent") {
    try {
      const pkg = resolvePackage(msg);
      if (!(pkg.price.rentPerDay > 0)) throw new Error("package is not rentable (rentPerDay is 0)");
      const rawDays = Number(msg.days);
      const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(3650, Math.trunc(rawDays))) : 30;
      const at = Date.now();
      const entKey = node.nodeId + "|" + packageKey(pkg.name, pkg.version);
      const existing = casLicenses.get(entKey);
      if (existing && existing.license === "buy") {
        node.conn.sendJSON({ type: "pkg-rent-response", id: msg.id, ok: true, already: true, package: publicPackage(pkg), entitlement: existing });
        return;
      }
      const price = Math.round(pkg.price.rentPerDay * days * 1e6) / 1e6;
      const priceMicros = Math.round(price * MICROS_PER_MESH);
      const buyer = ensureNodeWallet(node);
      const settlement = priceMicros > 0
        ? settlePackagePayment(buyer, pkg.owner, priceMicros, "pkg-rent", packageKey(pkg.name, pkg.version))
        : null;
      let ent;
      if (existing && existing.license === "rent") {
        const base = Math.max(at, existing.expiresAt || at);
        existing.expiresAt = base + days * 86400000;
        existing.days = (existing.days || 0) + days;
        existing.price = Math.round(((existing.price || 0) + price) * 1e6) / 1e6;
        existing.renewedAt = at;
        ent = existing;
      } else {
        ent = {
          id: "lic-" + (++casLicenseSeq),
          packageId: packageKey(pkg.name, pkg.version),
          name: pkg.name,
          version: pkg.version,
          digest: pkg.digest,
          buyer: node.nodeId,
          seller: pkg.owner,
          license: "rent",
          price,
          days,
          purchasedAt: at,
          expiresAt: at + days * 86400000,
        };
        casLicenses.set(entKey, ent);
      }
      pkg.rents = (pkg.rents || 0) + 1;
      const receipt = {
        id: "rcpt-" + (++casLedgerSeq),
        kind: "rent",
        packageId: ent.packageId,
        digest: pkg.digest,
        buyer: node.nodeId,
        seller: pkg.owner,
        price,
        feeMicros: settlement ? settlement.feeMicros : 0,
        netMicros: settlement ? settlement.netMicros : price,
        txId: settlement ? settlement.transaction.id : "",
        days,
        at,
        expiresAt: ent.expiresAt,
      };
      casLedger.push(receipt);
      if (casLedger.length > CAS_MAX_LEDGER) casLedger.shift();
      persistState();
      node.conn.sendJSON({ type: "pkg-rent-response", id: msg.id, ok: true, already: false, package: publicPackage(pkg), receipt, settlement, entitlement: ent });
    } catch (e) {
      casError(node, "pkg-rent-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-install") {
    try {
      const pkg = resolvePackage(msg);
      const blob = loadCasBlob(pkg.digest);
      if (!blob) throw new Error("package payload is missing from CAS");
      if (blake3Hex(blob.data) !== pkg.digest) throw new Error("package payload failed BLAKE3 verification");
      const ent = activeEntitlement(node.nodeId, pkg);
      const free = pkg.price.buy === 0 && pkg.price.rentPerDay === 0;
      if (!ent && !free) throw new Error("purchase or active rental required to install " + pkg.name + "@" + pkg.version);
      const acct = ensureNodeWallet(node);
      const feeMicros = casFetchFeeMicros(blob.size);
      if (feeMicros > 0) chargePlatformFee(acct, feeMicros, "cas-fetch", { ref: pkg.digest, memo: packageKey(pkg.name, pkg.version) });
      pkg.installs = (pkg.installs || 0) + 1;
      persistState();
      node.conn.sendJSON({
        type: "pkg-install-response",
        id: msg.id,
        ok: true,
        package: publicPackage(pkg),
        entitlement: ent,
        free,
        feeMicros,
        installedAt: Date.now(),
        data: blob.data.toString("base64"),
      });
    } catch (e) {
      casError(node, "pkg-install-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "pkg-entitlements") {
    try {
      const at = Date.now();
      const entitlements = [];
      for (const ent of casLicenses.values()) {
        if (ent.buyer !== node.nodeId) continue;
        entitlements.push({ ...ent, active: ent.license === "buy" || ent.expiresAt > at });
      }
      node.conn.sendJSON({ type: "pkg-entitlements-response", id: msg.id, ok: true, entitlements });
    } catch (e) {
      casError(node, "pkg-entitlements-response", msg.id, e && e.message ? e.message : e);
    }
    return;
  }
  if (msg.type === "cas-stats") {
    let totalBytes = 0;
    for (const size of casBlobSizes.values()) totalBytes += size;
    node.conn.sendJSON({
      type: "cas-stats-response",
      id: msg.id,
      ok: true,
      blobs: casBlobSizes.size,
      bytes: totalBytes,
      packages: casPackages.size,
      licenses: casLicenses.size,
      receipts: casLedger.length,
    });
    return;
  }
  casError(node, String(msg.type || "cas") + "-response", msg.id, "unsupported CAS request");
}

function handleMessage(node, msg) {
  if (!msg || typeof msg !== "object") return;
  if (typeof msg.type === "string" && msg.type.startsWith("time-")) {
    handleTimeMessage(node, msg);
    return;
  }
  if (typeof msg.type === "string" && msg.type.startsWith("tel-")) {
    handleTelephonyMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (typeof msg.type === "string" && msg.type.startsWith("wallet-")) {
    handleWalletMessage(node, msg);
    return;
  }
  if (typeof msg.type === "string" && (msg.type.startsWith("cas-") || msg.type.startsWith("pkg-"))) {
    handleCasMessage(node, msg);
    return;
  }
  if (msg.type === "peer-presence-sub" || msg.type === "peer-send") {
    handlePeerRequest(node, msg);
    return;
  }
  if (msg.type === "dns-publish" || msg.type === "dns-query") {
    handleDnsMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (msg.type === "reach-publish" || msg.type === "reach-query") {
    handleReachMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (msg.type === "exchange-publish" || msg.type === "exchange-query") {
    handleExchangeMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (msg.type === "marketplace-publish" || msg.type === "marketplace-query") {
    handleMarketplaceMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (msg.type === "crosschain-publish" || msg.type === "crosschain-query") {
    handleCrosschainMessage(node, msg).catch((e) => {
      node.conn.sendJSON({ type: msg.type + "-response", id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
    });
    return;
  }
  if (msg.type === "tor-fetch") {
    const id = msg.id;
    torFetch(msg, node)
      .then((res) => node.conn.sendJSON(res))
      .catch((e) => {
        const reason = e && e.message ? e.message : String(e);
        log("tor-fetch failed", id, String(msg.host || "").slice(0, 18), reason);
        node.conn.sendJSON({
          type: "tor-fetch-response",
          id,
          ok: false,
          error: reason,
        });
      });
    return;
  }
  if (msg.type === "ping") {
    node.conn.sendJSON({ type: "pong", at: Date.now() });
  }
}

/* ---------------- bootstrap WebSocket server ---------------- */
const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "lenslite-mesh-gateway", nodes: nodes.size }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (!url.pathname.startsWith("/ws/mesh")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade || "").toLowerCase() !== "websocket") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = wsAccept(String(key));
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
  );
  const conn = new WsConn(socket);
  let pending = null;
  conn.onMessage = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      conn.sendJSON({ type: "pong", at: Date.now() });
      return;
    }
    if (conn.stage === "hello") {
      if (msg.type !== "hello") {
        conn.sendJSON({ type: "error", error: "hello required" });
        conn.close(1008);
        return;
      }
      const nodeId = String(msg.nodeId || "").trim();
      const pub = String(msg.pub || "").trim();
      if (!NODE_ID_RE.test(nodeId)) {
        conn.sendJSON({ type: "error", error: "invalid node id" });
        conn.close(1008);
        return;
      }
      if (!PUB_RE.test(pub)) {
        conn.sendJSON({ type: "error", error: "device public key required" });
        conn.close(1008);
        return;
      }
      const known = onionState.nodes[nodeId];
      if (known && known.pub && known.pub !== pub) {
        conn.sendJSON({ type: "error", error: "node identity mismatch" });
        conn.close(1008);
        return;
      }
      const nonce = crypto.randomBytes(24).toString("base64url");
      const timer = setTimeout(() => {
        if (pending && pending.nonce === nonce) {
          pending = null;
          if (!conn.closed) {
            conn.sendJSON({ type: "error", error: "mesh authentication timed out" });
            conn.close(1008);
          }
        }
      }, 15000);
      pending = { msg, pub, nonce, timer };
      conn.stage = "auth";
      conn.onClose = () => {
        clearTimeout(timer);
        pending = null;
      };
      conn.sendJSON({ type: "challenge", id: nonce, nonce });
      return;
    }
    if (conn.stage === "auth") {
      if (msg.type !== "auth" || !pending) return;
      const current = pending;
      if (String(msg.id || "") !== current.nonce) {
        clearTimeout(current.timer);
        pending = null;
        conn.sendJSON({ type: "error", error: "mesh authentication failed" });
        conn.close(1008);
        return;
      }
      clearTimeout(current.timer);
      pending = null;
      conn.stage = "setup";
      void (async () => {
        const ok = await verifyNodeSignature(current.pub, current.nonce, msg.sig);
        if (conn.closed) return;
        if (!ok) {
          conn.sendJSON({ type: "error", error: "mesh authentication failed" });
          conn.close(1008);
          return;
        }
        await handleHello(conn, current.msg, current.pub);
      })();
      return;
    }
    if (conn.stage === "ready" && conn.nodeMessage) {
      conn.nodeMessage(msg);
    }
  };
});

server.listen(opts.wsPort, "127.0.0.1", () => {
  log("lenslite mesh gateway listening on 127.0.0.1:" + opts.wsPort + " → tor control :" + opts.controlPort + " / socks :" + opts.socksPort);
});

process.on("SIGTERM", () => {
  for (const node of [...nodes.values()]) void retireNode(node, false);
  try { server.close(); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 250);
});
process.on("SIGINT", () => process.emit("SIGTERM"));
