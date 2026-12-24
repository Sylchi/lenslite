/* Browser-native compute resource marketplace core.
 *
 * Pure record, capability, clock, attestation, hosting and WebGPU helpers with
 * no DOM, IndexedDB or network dependencies. Everything here is deterministic
 * given its inputs and the caller-supplied clock value (`nowMs`, normally
 * Date.now(): the NTP-synchronized wall clock every device already shares).
 *
 * Trust model:
 *   - No central ledger or order book. Services, attestations and availability
 *     receipts are signed objects verified client-side against an owner key.
 *   - Attestation records are device-key signed self-attestations of reported
 *     capabilities. They prove possession of the device key and bind claims to
 *     a nonce; they are not TPM/Secure-Enclave/hardware-rooted remote
 *     attestation unless an explicit external evidence verifier is supplied.
 *   - Tab-open earnings are signed, hash-linked availability receipts settled
 *     per device. A heartbeat gap larger than TAB_MAX_GAP_MS is never credited
 *     retroactively (closed tabs, suspended devices and sleeping machines do
 *     not earn for the missing time).
 */
import { canonicalJson } from "./mesh-dns-core.js";
import { MICROS_PER_MS } from "./mesh-time-core.js";
export { MICROS_PER_MS };

export const MARKETPLACE_VERSION = 1;
export const ATTESTATION_VERSION = 1;
export const SERVICE_VERSION = 1;
export const MAIL_VERSION = 1;
export const AVAILABILITY_VERSION = 1;

/* Date.now() is the shared wall clock (NTP-maintained). A tab heartbeat may be
 * delayed by browser background throttling: anything up to 120s is credited as
 * observed tab-open time, while larger gaps reset the window without credit. */
export const TAB_HEARTBEAT_INTERVAL_MS = 15_000;
export const TAB_MAX_GAP_MS = 120_000;
export const TAB_MICROS_PER_MS = MICROS_PER_MS;
export const MAX_ATTESTATION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ATTESTATION_BYTES = 16 * 1024;
export const MAX_SERVICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SERVICE_BYTES = 16 * 1024;
export const MAX_MAIL_BYTES = 128 * 1024;
export const MAX_MAIL_SUBJECT = 200;
export const MAX_MAIL_BODY_BYTES = 64 * 1024;
export const MAIL_DOMAIN_SUFFIX = ".mail.mesh";
export const ATTESTATION_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const AVAILABILITY_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const HARDWARE_BUSES = Object.freeze(["bluetooth", "gamepad", "hid", "midi", "nfc", "serial", "usb", "video", "webxr"]);
export const WEBGPU_LIMIT_KEYS = Object.freeze([
    "maxBufferSize",
    "maxStorageBufferBindingSize",
    "maxUniformBufferBindingSize",
    "maxComputeWorkgroupStorageSize",
    "maxComputeInvocationsPerWorkgroup",
    "maxComputeWorkgroupSizeX",
    "maxComputeWorkgroupSizeY",
    "maxComputeWorkgroupSizeZ",
    "maxComputeWorkgroupsPerDimension",
    "maxBindGroups",
    "maxTextureDimension2D",
    "maxTextureArrayLayers",
]);
export const WEBGPU_PREFERRED_FEATURES = Object.freeze(["timestamp-query", "subgroups"]);

const encoder = new TextEncoder();

function isObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
function cleanText(value, max = 128) {
    if (value === undefined || value === null)
        return "";
    return String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}
function byteLength(value) {
    try {
        return encoder.encode(JSON.stringify(value)).length;
    }
    catch {
        return Infinity;
    }
}
function clampInt(value, min, max, fallback = 0) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
}
function normalizeList(input, maxItems, maxLen, idPattern) {
    if (!Array.isArray(input))
        return [];
    const out = new Set();
    for (const raw of input) {
        const item = cleanText(raw, maxLen).toLowerCase();
        if (!item || (idPattern && !idPattern.test(item)))
            continue;
        out.add(item);
        if (out.size >= maxItems)
            break;
    }
    return [...out].sort();
}
const NODE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CAP_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,47}$/;
const SERVICE_NAME_RE = /^[a-z0-9](?:[-a-z0-9]{0,46}[a-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const MAIL_LOCAL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const MAIL_DOMAIN_RE = /^[a-z0-9_](?:[-a-z0-9_]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[-a-z0-9_]{0,61}[a-z0-9_])?)*\.mail\.mesh$/;
const HOSTNAME_RE = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/;

export function isPublicKey(value) {
    return typeof value === "string" && value.length >= 32 && value.length <= 1024 && /^[A-Za-z0-9_-]+$/.test(value);
}
export function isNodeId(value) {
    return typeof value === "string" && NODE_ID_RE.test(value);
}
export function stripMarketplaceSignature(record) {
    const body = {};
    for (const key of Object.keys(record || {})) {
        if (key !== "signature")
            body[key] = record[key];
    }
    return body;
}

/* ============================================================
 * WebGPU capability normalization and compute planning
 * ============================================================ */
function webgpuTier(limits) {
    const maxBuffer = Number(limits.maxBufferSize) || 0;
    const maxStorage = Number(limits.maxStorageBufferBindingSize) || 0;
    if (!maxBuffer)
        return "unknown";
    if (maxBuffer >= 1024 * 1024 * 1024 && maxStorage >= 512 * 1024 * 1024)
        return "high";
    if (maxBuffer >= 256 * 1024 * 1024)
        return "standard";
    return "basic";
}

/** Canonical, bounded WebGPU adapter description. Never invents adapter
 * details: unknown fields stay empty and an absent adapter reports why. */
export function normalizeWebGPUAdapter(input = {}) {
    const raw = isObject(input) ? input : {};
    const available = raw.available === true;
    if (!available) {
        const reason = cleanText(raw.reason, 160) || (raw.available === false ? "WebGPU is not available" : "WebGPU adapter was not detected");
        return {
            available: false,
            backend: "none",
            reason,
            vendor: "",
            architecture: "",
            device: "",
            description: "",
            features: [],
            limits: {},
            tier: "none",
            adapterId: "webgpu:unavailable",
        };
    }
    const limitsIn = isObject(raw.limits) ? raw.limits : {};
    const limits = {};
    for (const key of WEBGPU_LIMIT_KEYS) {
        const value = Number(limitsIn[key]);
        if (Number.isFinite(value) && value >= 0)
            limits[key] = Math.trunc(value);
    }
    const features = normalizeList(raw.features, 64, 64, CAP_ID_RE);
    const out = {
        available: true,
        backend: "webgpu",
        vendor: cleanText(raw.vendor, 64).toLowerCase(),
        architecture: cleanText(raw.architecture, 64).toLowerCase(),
        device: cleanText(raw.device, 64),
        description: cleanText(raw.description, 160),
        features,
        limits,
    };
    out.tier = webgpuTier(limits);
    if (!out.vendor && !out.architecture && !out.device && !out.description)
        out.adapterId = "webgpu:unknown";
    else
        out.adapterId = ["webgpu", out.vendor, out.architecture, out.device].filter(Boolean).join(":").slice(0, 160);
    return out;
}

export function webgpuCapabilitySummary(input = {}) {
    const adapter = normalizeWebGPUAdapter(input);
    return {
        available: adapter.available,
        backend: adapter.backend,
        tier: adapter.tier,
        vendor: adapter.vendor,
        architecture: adapter.architecture,
        device: adapter.device,
        description: adapter.description,
        featureCount: adapter.features.length,
        maxBufferSize: Number(adapter.limits.maxBufferSize) || 0,
    };
}

/** Choose a compute backend. Fallback is always explicit: callers receive the
 * reason and never have a missing/failed WebGPU silently treated as success. */
export function selectComputeBackend(opts = {}) {
    const adapter = normalizeWebGPUAdapter(opts.adapter || {});
    if (!adapter.available) {
        return { backend: "cpu-fallback", fallback: true, reason: adapter.reason || "WebGPU is not available", adapter };
    }
    const required = normalizeList(opts.requiredFeatures, 32, 64, CAP_ID_RE);
    const missing = required.filter((feature) => !adapter.features.includes(feature));
    if (missing.length) {
        return { backend: "cpu-fallback", fallback: true, reason: "WebGPU adapter is missing feature: " + missing.join(", "), missing, adapter };
    }
    return { backend: "webgpu", fallback: false, reason: "", adapter };
}

export function planWebGPUCompute(opts = {}) {
    const rawWork = Number(opts.workItems ?? 0);
    if (!Number.isFinite(rawWork) || rawWork < 0)
        throw new Error("workItems must be a non-negative integer");
    const workItems = Math.min(1_000_000_000, Math.trunc(rawWork));
    const rawSize = Number(opts.workgroupSize ?? 64);
    if (!Number.isFinite(rawSize) || rawSize < 1)
        throw new Error("workgroupSize must be positive");
    const workgroupSize = Math.min(1024, Math.trunc(rawSize));
    const rawMaxGroups = Number(opts.maxWorkgroupsPerDimension ?? 65535);
    if (!Number.isFinite(rawMaxGroups) || rawMaxGroups < 1)
        throw new Error("maxWorkgroupsPerDimension must be positive");
    const maxGroups = Math.min(65535, Math.trunc(rawMaxGroups));
    const dispatchGroups = Math.ceil(workItems / workgroupSize);
    if (dispatchGroups > maxGroups)
        throw new Error("compute dispatch of " + dispatchGroups + " workgroups exceeds limit " + maxGroups);
    return { workItems, workgroupSize, dispatchGroups: Math.max(0, dispatchGroups) };
}

/* ============================================================
 * Attestation: signed capability claims bound to a nonce
 * ============================================================ */
export const ATTESTATION_EVIDENCE_KINDS = Object.freeze(["device-key", "platform-authenticator", "hardware-key"]);

export function normalizeCapabilities(input, maxItems = 64) {
    return normalizeList(input, maxItems, 48, CAP_ID_RE);
}

export function normalizeAttestationClaims(input = {}) {
    const raw = isObject(input) ? input : {};
    const hardware = isObject(raw.hardware) ? raw.hardware : {};
    const webgpu = normalizeWebGPUAdapter(raw.webgpu || hardware.webgpu || {});
    const busesIn = isObject(raw.buses) ? raw.buses : {};
    const buses = {};
    for (const bus of HARDWARE_BUSES)
        buses[bus] = raw.buses ? busesIn[bus] === true : false;
    const capabilities = normalizeCapabilities([
        ...(Array.isArray(raw.capabilities) ? raw.capabilities.filter((cap) => String(cap || "").trim().toLowerCase() !== "webgpu") : []),
        ...(webgpu.available ? ["webgpu"] : []),
    ]);
    const gpuBackend = webgpu.available ? "webgpu" : (raw.webgl === true ? "webgl" : "none");
    return {
        platform: cleanText(raw.platform, 80) || "unknown",
        os: cleanText(raw.os, 32).toLowerCase() || "unknown",
        arch: cleanText(raw.arch, 32).toLowerCase() || "unknown",
        deviceClass: cleanText(raw.deviceClass, 32).toLowerCase() || "browser",
        cpuCores: clampInt(raw.cpuCores ?? hardware.cpuCores, 0, 4096, 0),
        memoryGb: clampInt(raw.memoryGb ?? hardware.memoryGb, 0, 65536, 0),
        storageGb: clampInt(raw.storageGb ?? hardware.storageGb, 0, 10_000_000, 0),
        touchPoints: clampInt(raw.touchPoints ?? hardware.touchPoints, 0, 64, 0),
        gpuBackend,
        webgpu,
        buses,
        capabilities,
    };
}

export function normalizeAttestationEvidence(input = {}) {
    const raw = isObject(input) ? input : {};
    const kind = ATTESTATION_EVIDENCE_KINDS.includes(raw.kind) ? raw.kind : "device-key";
    if (kind === "device-key")
        return { kind };
    const out = { kind, credentialId: cleanText(raw.credentialId, 512) };
    if (raw.platform)
        out.platform = cleanText(raw.platform, 80);
    return out;
}

export function attestationSigningString(record) {
    return "vision-market-attestation-v1\n" + canonicalJson(stripMarketplaceSignature(record));
}

export function createAttestationChallenge(input = {}) {
    if (!isNodeId(input.nodeId))
        throw new Error("attestation challenge nodeId is invalid");
    const nonce = cleanText(input.nonce, 128);
    if (nonce.length < 8)
        throw new Error("attestation challenge nonce must be at least 8 characters");
    const issuedAt = Number(input.issuedAt);
    const expiresAt = Number(input.expiresAt);
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt)
        throw new Error("attestation challenge validity window is invalid");
    if (expiresAt - issuedAt > 10 * 60 * 1000)
        throw new Error("attestation challenge lifetime must be at most 10 minutes");
    return {
        v: ATTESTATION_VERSION,
        kind: "attestation-challenge",
        nodeId: input.nodeId,
        nonce,
        purpose: cleanText(input.purpose, 32).toLowerCase() || "marketplace",
        issuedAt,
        expiresAt,
    };
}

export function validateAttestationChallenge(challenge) {
    if (!isObject(challenge))
        return "attestation challenge must be an object";
    if (challenge.v !== ATTESTATION_VERSION || challenge.kind !== "attestation-challenge")
        return "attestation challenge version or kind is invalid";
    if (!isNodeId(challenge.nodeId))
        return "attestation challenge nodeId is invalid";
    if (typeof challenge.nonce !== "string" || challenge.nonce.length < 8 || challenge.nonce.length > 128)
        return "attestation challenge nonce is invalid";
    if (typeof challenge.purpose !== "string" || !challenge.purpose || challenge.purpose.length > 32)
        return "attestation challenge purpose is invalid";
    if (!Number.isSafeInteger(challenge.issuedAt) || !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= challenge.issuedAt)
        return "attestation challenge validity window is invalid";
    if (challenge.expiresAt - challenge.issuedAt > 10 * 60 * 1000)
        return "attestation challenge lifetime is too long";
    return "";
}

export function validateAttestationShape(record) {
    if (!isObject(record))
        return "attestation must be an object";
    if (byteLength(record) > MAX_ATTESTATION_BYTES)
        return "attestation record is too large";
    const allowed = new Set(["v", "kind", "owner", "nodeId", "nonce", "purpose", "claims", "evidence", "issuedAt", "expiresAt", "signature"]);
    for (const key of Object.keys(record)) {
        if (!allowed.has(key))
            return "attestation has unsupported field " + key;
    }
    if (record.v !== ATTESTATION_VERSION)
        return "attestation version must be " + ATTESTATION_VERSION;
    if (record.kind !== "attestation")
        return "attestation kind must be attestation";
    if (!isPublicKey(record.owner))
        return "attestation owner public key is required";
    if (!isNodeId(record.nodeId))
        return "attestation nodeId is invalid";
    if (typeof record.nonce !== "string" || record.nonce.length < 8 || record.nonce.length > 128)
        return "attestation nonce must be 8..128 characters";
    if (typeof record.purpose !== "string" || !record.purpose || record.purpose.length > 32)
        return "attestation purpose is invalid";
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        return "attestation issuedAt is invalid";
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
        return "attestation expiresAt is invalid";
    if (record.expiresAt - record.issuedAt > MAX_ATTESTATION_TTL_MS)
        return "attestation lifetime is too long";
    if (canonicalJson(normalizeAttestationClaims(record.claims)) !== canonicalJson(record.claims))
        return "attestation claims are not canonical";
    if (!isObject(record.evidence) || !ATTESTATION_EVIDENCE_KINDS.includes(record.evidence.kind))
        return "attestation evidence kind is invalid";
    const evidence = normalizeAttestationEvidence(record.evidence);
    if (canonicalJson(evidence) !== canonicalJson(record.evidence))
        return "attestation evidence is not canonical";
    if (evidence.kind !== "device-key" && (typeof evidence.credentialId !== "string" || evidence.credentialId.length < 4))
        return "attestation evidence credentialId is required for " + evidence.kind;
    if (typeof record.signature !== "string" || record.signature.length < 16 || record.signature.length > 1024)
        return "attestation signature is required";
    return "";
}

export async function createAttestationRecord(input, sign) {
    if (typeof sign !== "function")
        throw new Error("attestation signing function is required");
    if (!isPublicKey(input.owner))
        throw new Error("attestation owner public key is required");
    if (!isNodeId(input.nodeId))
        throw new Error("attestation nodeId is invalid");
    const nonce = cleanText(input.nonce, 128);
    if (nonce.length < 8)
        throw new Error("attestation nonce must be at least 8 characters");
    const issuedAt = Number.isSafeInteger(input.issuedAt) ? input.issuedAt : Date.now();
    const ttl = clampInt(input.ttlMs ?? 24 * 60 * 60 * 1000, 1000, MAX_ATTESTATION_TTL_MS, 24 * 60 * 60 * 1000);
    const expiresAt = Number.isSafeInteger(input.expiresAt) ? input.expiresAt : issuedAt + ttl;
    const record = {
        v: ATTESTATION_VERSION,
        kind: "attestation",
        owner: input.owner,
        nodeId: input.nodeId,
        nonce,
        purpose: cleanText(input.purpose, 32).toLowerCase() || "marketplace",
        claims: normalizeAttestationClaims(input.claims),
        evidence: normalizeAttestationEvidence(input.evidence),
        issuedAt,
        expiresAt,
    };
    const shapeError = validateAttestationShape({ ...record, signature: "x".repeat(64) });
    if (shapeError)
        throw new Error(shapeError);
    record.signature = await sign(attestationSigningString(record));
    return record;
}

export async function verifyAttestation(record, opts = {}) {
    const shapeError = validateAttestationShape(record);
    if (shapeError)
        return { ok: false, error: shapeError };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (record.issuedAt > nowMs + ATTESTATION_CLOCK_SKEW_MS)
        return { ok: false, error: "attestation was issued in the future" };
    if (record.expiresAt <= nowMs)
        return { ok: false, error: "attestation has expired" };
    if (opts.expectedOwner && record.owner !== opts.expectedOwner)
        return { ok: false, error: "attestation owner does not match expected owner" };
    if (opts.expectedNodeId && record.nodeId !== opts.expectedNodeId)
        return { ok: false, error: "attestation nodeId does not match expected node" };
    if (opts.pinnedKeys) {
        const pinned = opts.pinnedKeys[record.nodeId] || opts.pinnedKeys[record.owner];
        if (pinned && pinned !== record.owner)
            return { ok: false, error: "attestation owner key does not match pinned key" };
    }
    if (opts.challenge) {
        if (!isObject(opts.challenge))
            return { ok: false, error: "attestation challenge must be an object" };
        if (Number.isFinite(Number(opts.challenge.expiresAt)) && nowMs > Number(opts.challenge.expiresAt))
            return { ok: false, error: "attestation challenge has expired" };
        const challengeError = validateAttestationChallenge(opts.challenge);
        if (challengeError)
            return { ok: false, error: challengeError };
        if (opts.challenge.nonce !== record.nonce)
            return { ok: false, error: "attestation nonce does not match challenge" };
        if (opts.challenge.nodeId !== record.nodeId)
            return { ok: false, error: "attestation nodeId does not match challenge" };
        if ((opts.challenge.purpose || "marketplace") !== record.purpose)
            return { ok: false, error: "attestation purpose does not match challenge" };
        if (record.issuedAt < opts.challenge.issuedAt - ATTESTATION_CLOCK_SKEW_MS)
            return { ok: false, error: "attestation predates its challenge" };
    }
    const requiredCaps = normalizeCapabilities(opts.requiredCapabilities || []);
    for (const cap of requiredCaps) {
        if (!record.claims.capabilities.includes(cap))
            return { ok: false, error: "attestation is missing required capability: " + cap };
    }
    if (opts.requireWebGPU && !record.claims.webgpu.available)
        return { ok: false, error: "attestation does not include an available WebGPU adapter" };
    if (record.evidence.kind !== "device-key") {
        if (typeof opts.verifyEvidence !== "function")
            return { ok: false, error: "attestation evidence verifier is required for " + record.evidence.kind };
        let evidenceOk = false;
        try {
            const checked = await opts.verifyEvidence(record.evidence, record);
            evidenceOk = checked === true || (checked && checked.ok === true);
        }
        catch {
            evidenceOk = false;
        }
        if (!evidenceOk)
            return { ok: false, error: "attestation evidence verification failed" };
    }
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "attestation signature verifier is required" };
    const verified = await opts.verifySignature(record.owner, attestationSigningString(record), record.signature);
    if (!verified)
        return { ok: false, error: "attestation signature is invalid" };
    return { ok: true, record, claims: record.claims };
}

/* ============================================================
 * Tab-open availability earnings (Date.now() base clock)
 * ============================================================ */
export function availabilityEarnedMicros(creditedMs, rateMicrosPerMs = TAB_MICROS_PER_MS) {
    const ms = Math.max(0, Math.trunc(Number(creditedMs) || 0));
    const rate = Number(rateMicrosPerMs);
    if (!Number.isFinite(rate) || rate < 0)
        return 0;
    const value = ms * rate;
    return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
}

/** Advance one tab-open session using the supplied wall-clock reading.
 * Returns `creditedMs: 0` when the clock did not move, moved backwards, or the
 * gap exceeded maxGapMs. A missed gap advances lastTickMs so the next heartbeat
 * starts a fresh window instead of backfilling absent time. */
export function accrueTabTime(session, nowMs, opts = {}) {
    const now = Number(nowMs);
    if (!Number.isFinite(now))
        throw new Error("a finite wall-clock timestamp is required");
    const maxGapMs = Math.max(1, Math.trunc(Number(opts.maxGapMs) || TAB_MAX_GAP_MS));
    const rate = Number.isFinite(Number(opts.rateMicrosPerMs)) ? Number(opts.rateMicrosPerMs) : TAB_MICROS_PER_MS;
    const prev = isObject(session) ? session : {};
    const base = {
        sessionId: typeof prev.sessionId === "string" ? prev.sessionId : "",
        startedAt: Number.isFinite(Number(prev.startedAt)) && Number(prev.startedAt) > 0 ? Number(prev.startedAt) : now,
        lastTickMs: Number(prev.lastTickMs) || 0,
        tabOpenMs: Math.max(0, Math.trunc(Number(prev.tabOpenMs) || 0)),
        earnedMicros: Math.max(0, Math.trunc(Number(prev.earnedMicros) || 0)),
        ticks: Math.max(0, Math.trunc(Number(prev.ticks) || 0)),
        gapMissedMs: Math.max(0, Math.trunc(Number(prev.gapMissedMs) || 0)),
        lastGapMs: 0,
    };
    if (!base.lastTickMs) {
        return {
            creditedMs: 0,
            earnedMicros: 0,
            gapMs: 0,
            started: true,
            missed: false,
            next: { ...base, lastTickMs: now, lastGapMs: 0 },
        };
    }
    const gap = now - base.lastTickMs;
    if (gap <= 0) {
        // NTP should move time forward; if the wall clock steps back or repeats,
        // never credit the same window twice and hold the previous watermark.
        return {
            creditedMs: 0,
            earnedMicros: 0,
            gapMs: gap,
            started: false,
            missed: false,
            clockBackwards: gap < 0,
            next: { ...base, lastGapMs: 0 },
        };
    }
    if (gap > maxGapMs) {
        return {
            creditedMs: 0,
            earnedMicros: 0,
            gapMs: gap,
            started: false,
            missed: true,
            next: { ...base, lastTickMs: now, gapMissedMs: base.gapMissedMs + 1, lastGapMs: gap },
        };
    }
    const creditedMs = Math.trunc(gap);
    const earnedMicros = availabilityEarnedMicros(creditedMs, rate);
    return {
        creditedMs,
        earnedMicros,
        gapMs: gap,
        started: false,
        missed: false,
        next: {
            ...base,
            lastTickMs: now,
            tabOpenMs: base.tabOpenMs + creditedMs,
            earnedMicros: base.earnedMicros + earnedMicros,
            ticks: base.ticks + 1,
            lastGapMs: gap,
        },
    };
}

export function availabilitySigningString(receipt) {
    return "vision-market-availability-v1\n" + canonicalJson(stripMarketplaceSignature(receipt));
}

export function validateAvailabilityShape(receipt, opts = {}) {
    if (!isObject(receipt))
        return "availability receipt must be an object";
    if (byteLength(receipt) > 4096)
        return "availability receipt is too large";
    const allowed = new Set(["v", "kind", "owner", "nodeId", "sessionId", "seq", "fromMs", "toMs", "creditedMs", "earnedMicros", "roles", "services", "prev", "issuedAt", "signature"]);
    for (const key of Object.keys(receipt)) {
        if (!allowed.has(key))
            return "availability receipt has unsupported field " + key;
    }
    if (receipt.v !== AVAILABILITY_VERSION || receipt.kind !== "availability")
        return "availability receipt version or kind is invalid";
    if (!isPublicKey(receipt.owner))
        return "availability receipt owner public key is required";
    if (!isNodeId(receipt.nodeId))
        return "availability receipt nodeId is invalid";
    if (typeof receipt.sessionId !== "string" || !receipt.sessionId || receipt.sessionId.length > 128)
        return "availability receipt sessionId is invalid";
    if (!Number.isSafeInteger(receipt.seq) || receipt.seq < 1)
        return "availability receipt seq must be a positive integer";
    if (!Number.isSafeInteger(receipt.fromMs) || receipt.fromMs < 0 || !Number.isSafeInteger(receipt.toMs) || receipt.toMs <= receipt.fromMs)
        return "availability receipt time window is invalid";
    if (!Number.isSafeInteger(receipt.creditedMs) || receipt.creditedMs <= 0)
        return "availability receipt creditedMs must be positive";
    if (receipt.creditedMs !== receipt.toMs - receipt.fromMs)
        return "availability receipt creditedMs must equal its observed window";
    const maxGap = Math.max(1, Math.trunc(Number(opts.maxGapMs) || TAB_MAX_GAP_MS));
    if (receipt.creditedMs > maxGap)
        return "availability receipt window exceeds the heartbeat gap limit";
    const rate = Number.isFinite(Number(opts.rateMicrosPerMs)) ? Number(opts.rateMicrosPerMs) : TAB_MICROS_PER_MS;
    if (receipt.earnedMicros !== availabilityEarnedMicros(receipt.creditedMs, rate))
        return "availability receipt earnings do not match the declared rate";
    if (!Array.isArray(receipt.roles) || receipt.roles.length > 16)
        return "availability receipt roles are invalid";
    if (!Array.isArray(receipt.services) || receipt.services.length > 32)
        return "availability receipt services are invalid";
    for (const service of receipt.services) {
        if (typeof service !== "string" || !SERVICE_NAME_RE.test(service))
            return "availability receipt service name is invalid";
    }
    if (typeof receipt.prev !== "string" || receipt.prev.length > 64)
        return "availability receipt prev digest is invalid";
    if (!Number.isSafeInteger(receipt.issuedAt) || receipt.issuedAt < 0)
        return "availability receipt issuedAt is invalid";
    if (typeof receipt.signature !== "string" || receipt.signature.length < 16 || receipt.signature.length > 1024)
        return "availability receipt signature is required";
    return "";
}

export async function createAvailabilityReceipt(input, sign, opts = {}) {
    if (typeof sign !== "function")
        throw new Error("availability signing function is required");
    if (!isPublicKey(input.owner))
        throw new Error("availability owner public key is required");
    if (!isNodeId(input.nodeId))
        throw new Error("availability nodeId is invalid");
    const fromMs = Number(input.fromMs);
    const toMs = Number(input.toMs);
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || toMs <= fromMs)
        throw new Error("availability receipt window is invalid");
    const creditedMs = Math.trunc(input.creditedMs ?? (toMs - fromMs));
    const rate = Number.isFinite(Number(opts.rateMicrosPerMs)) ? Number(opts.rateMicrosPerMs) : TAB_MICROS_PER_MS;
    const receipt = {
        v: AVAILABILITY_VERSION,
        kind: "availability",
        owner: input.owner,
        nodeId: input.nodeId,
        sessionId: String(input.sessionId || "").slice(0, 128),
        seq: Math.trunc(Number(input.seq) || 0),
        fromMs,
        toMs,
        creditedMs,
        earnedMicros: availabilityEarnedMicros(creditedMs, rate),
        roles: normalizeList(input.roles || [], 16, 32),
        services: normalizeList(input.services || [], 32, 48, SERVICE_NAME_RE),
        prev: String(input.prev || ""),
        issuedAt: Number.isSafeInteger(input.issuedAt) ? input.issuedAt : toMs,
    };
    const shapeError = validateAvailabilityShape({ ...receipt, signature: "x".repeat(64) }, { rateMicrosPerMs: rate, maxGapMs: opts.maxGapMs });
    if (shapeError)
        throw new Error(shapeError);
    receipt.signature = await sign(availabilitySigningString(receipt));
    return receipt;
}

export async function verifyAvailabilityReceipt(receipt, opts = {}) {
    const shapeError = validateAvailabilityShape(receipt, opts);
    if (shapeError)
        return { ok: false, error: shapeError };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (receipt.issuedAt > nowMs + AVAILABILITY_CLOCK_SKEW_MS)
        return { ok: false, error: "availability receipt was issued in the future" };
    if (opts.expectedOwner && receipt.owner !== opts.expectedOwner)
        return { ok: false, error: "availability receipt owner does not match expected owner" };
    if (opts.expectedNodeId && receipt.nodeId !== opts.expectedNodeId)
        return { ok: false, error: "availability receipt nodeId does not match expected node" };
    const previous = opts.previous || null;
    if (previous) {
        if (previous.owner !== receipt.owner || previous.nodeId !== receipt.nodeId || previous.sessionId !== receipt.sessionId)
            return { ok: false, error: "availability receipt chain identity mismatch" };
        if (receipt.seq !== previous.seq + 1)
            return { ok: false, error: "availability receipt sequence gap" };
        if (receipt.fromMs < previous.toMs)
            return { ok: false, error: "availability receipt window overlaps previous receipt" };
        if (typeof opts.hashHex === "function") {
            const expectedPrev = await opts.hashHex(availabilitySigningString(previous));
            if (expectedPrev !== receipt.prev)
                return { ok: false, error: "availability receipt prev digest mismatch" };
        }
    }
    else if (receipt.prev !== "")
        return { ok: false, error: "first availability receipt must have an empty prev digest" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "availability signature verifier is required" };
    if (!(await opts.verifySignature(receipt.owner, availabilitySigningString(receipt), receipt.signature)))
        return { ok: false, error: "availability receipt signature is invalid" };
    return { ok: true, receipt };
}

export async function verifyAvailabilityChain(receipts, opts = {}) {
    if (!Array.isArray(receipts))
        return { ok: false, error: "availability receipts must be an array" };
    let previous = null;
    let totalEarnedMicros = 0;
    let totalCreditedMs = 0;
    for (let i = 0; i < receipts.length; i++) {
        const receipt = receipts[i];
        const checked = await verifyAvailabilityReceipt(receipt, { ...opts, previous });
        if (!checked.ok)
            return { ok: false, error: checked.error, index: i };
        if (previous && receipt.fromMs < previous.toMs)
            return { ok: false, error: "availability receipt window overlaps previous receipt", index: i };
        if (previous && typeof opts.hashHex === "function") {
            const expectedPrev = await opts.hashHex(availabilitySigningString(previous));
            if (receipt.prev !== expectedPrev)
                return { ok: false, error: "availability receipt prev digest mismatch", index: i };
        }
        previous = receipt;
        totalEarnedMicros += receipt.earnedMicros;
        totalCreditedMs += receipt.creditedMs;
    }
    return { ok: true, length: receipts.length, totalEarnedMicros, totalCreditedMs, head: previous };
}

/* ============================================================
 * Marketplace service catalog and signed service records
 * ============================================================ */
export const SERVICE_KINDS = Object.freeze({
    website: {
        id: "website",
        label: "Website hosting",
        role: "gateway",
        capability: "hosting.website",
        protocol: "http",
        description: "Static or generated site files routed through Gateway API listeners and HTTPRoutes.",
    },
    email: {
        id: "email",
        label: "Email hosting",
        role: "relay",
        capability: "hosting.email",
        protocol: "mail-store-and-forward",
        description: "Signed mailbox messages in the .mail.mesh namespace, delivered locally or forwarded as peer frames.",
    },
    phone: {
        id: "phone",
        label: "Phone calls",
        role: "gateway",
        capability: "hosting.phone",
        protocol: "mesh-telephony",
        description: "PSTN number allocation and call signaling through a mesh telephony provider role.",
    },
    database: {
        id: "database",
        label: "Hosted database",
        role: "storage",
        capability: "hosting.database",
        protocol: "docdb+v1",
        description: "Browser-native JSON document collections with queries, persisted in cluster marketplace state.",
    },
    compute: {
        id: "compute",
        label: "Compute",
        role: "cpu",
        capability: "compute",
        protocol: "wasi/webgpu",
        description: "CPU/WASM/WebGPU compute jobs and workloads offered to peers.",
    },
    storage: {
        id: "storage",
        label: "Storage",
        role: "storage",
        capability: "storage",
        protocol: "cas/volumes",
        description: "Content-addressed and volume storage capacity offered to peers.",
    },
    relay: {
        id: "relay",
        label: "Relay / forwarding",
        role: "relay",
        capability: "relay",
        protocol: "store-and-forward",
        description: "Store-and-forward directory, peer frame relay and connectivity forwarding.",
    },
});
export const SERVICE_KIND_IDS = Object.freeze(Object.keys(SERVICE_KINDS));

export function normalizeServiceKind(input) {
    const id = String(input == null ? "" : input).trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(SERVICE_KINDS, id))
        throw new Error("unsupported service kind: " + input);
    return id;
}

export function normalizeServiceName(input) {
    let name = String(input == null ? "" : input).trim().toLowerCase();
    if (!SERVICE_NAME_RE.test(name)) {
        name = name.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, "");
        if (!SERVICE_NAME_RE.test(name))
            throw new Error("service name must be 1..48 lowercase letters, digits or hyphens");
    }
    return name;
}

export function normalizeHostname(input) {
    let raw = String(input == null ? "" : input).trim().toLowerCase();
    if (!raw)
        throw new Error("hostname is required");
    if (raw.endsWith("."))
        raw = raw.slice(0, -1);
    if (raw.includes("://") || raw.includes("/") || raw.includes(":") || /\s/.test(raw))
        throw new Error("hostname must be a bare DNS name without scheme, port or path");
    if (raw.length > 253 || !HOSTNAME_RE.test(raw))
        throw new Error("hostname is invalid: " + input);
    return raw;
}

export const PRICE_UNITS = Object.freeze(["request", "message", "hour", "day", "month", "gb", "job"]);
export function normalizePricing(input) {
    if (input === undefined || input === null)
        return { token: "MESH", unit: "request", priceMicros: 0 };
    if (!isObject(input))
        throw new Error("pricing must be an object");
    const token = String(input.token || "MESH").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._-]{1,23}$/.test(token))
        throw new Error("pricing token is invalid");
    const unit = String(input.unit || "request").trim().toLowerCase();
    if (!PRICE_UNITS.includes(unit))
        throw new Error("pricing unit must be one of " + PRICE_UNITS.join(", "));
    const priceMicros = Math.trunc(Number(input.priceMicros ?? 0));
    if (!Number.isSafeInteger(priceMicros) || priceMicros < 0 || priceMicros > 1_000_000_000_000_000)
        throw new Error("pricing priceMicros must be a non-negative safe integer");
    return { token, unit, priceMicros };
}

export function serviceSigningString(record) {
    return "vision-market-service-v1\n" + canonicalJson(stripMarketplaceSignature(record));
}

export function validateServiceShape(record) {
    if (!isObject(record))
        return "service record must be an object";
    if (byteLength(record) > MAX_SERVICE_BYTES)
        return "service record is too large";
    const allowed = new Set(["v", "kind", "name", "serviceKind", "owner", "nodeId", "title", "protocol", "hostnames", "mailDomain", "mailbox", "phoneNumber", "pricing", "capabilities", "webgpu", "attestationDigest", "issuedAt", "expiresAt", "signature"]);
    for (const key of Object.keys(record)) {
        if (!allowed.has(key))
            return "service record has unsupported field " + key;
    }
    if (record.v !== SERVICE_VERSION)
        return "service record version must be " + SERVICE_VERSION;
    if (record.kind !== "service")
        return "service record kind must be service";
    if (!SERVICE_KIND_IDS.includes(record.serviceKind))
        return "service record serviceKind is invalid";
    try {
        if (normalizeServiceName(record.name) !== record.name)
            return "service name must be canonical";
    }
    catch (e) {
        return e && e.message ? e.message : "service name is invalid";
    }
    if (!isPublicKey(record.owner))
        return "service owner public key is required";
    if (!isNodeId(record.nodeId))
        return "service nodeId is invalid";
    if (typeof record.title !== "string" || record.title.length > 80)
        return "service title is invalid";
    if (typeof record.protocol !== "string" || !record.protocol || record.protocol.length > 64 || /[\u0000-\u001f]/.test(record.protocol))
        return "service protocol is invalid";
    if (!Array.isArray(record.hostnames) || record.hostnames.length > 8)
        return "service hostnames are invalid";
    for (const host of record.hostnames) {
        try {
            if (normalizeHostname(host) !== host)
                return "service hostname must be canonical";
        }
        catch {
            return "service hostname is invalid";
        }
    }
    if (new Set(record.hostnames).size !== record.hostnames.length)
        return "service hostnames must be unique";
    if (record.serviceKind === "website" && record.hostnames.length === 0)
        return "website service requires at least one hostname";
    if (record.mailDomain !== undefined) {
        if (typeof record.mailDomain !== "string" || !MAIL_DOMAIN_RE.test(record.mailDomain))
            return "service mailDomain is invalid";
    }
    if (record.mailbox !== undefined) {
        if (typeof record.mailbox !== "string")
            return "service mailbox is invalid";
        try {
            const parsed = parseMailAddress(record.mailbox);
            if (parsed.address !== record.mailbox)
                return "service mailbox must be canonical";
        }
        catch {
            return "service mailbox is invalid";
        }
    }
    if (record.serviceKind === "email" && (!record.mailDomain || !record.mailbox))
        return "email service requires mailDomain and mailbox";
    if (record.mailDomain && record.mailbox && parseMailAddress(record.mailbox).domain !== record.mailDomain)
        return "service mailbox domain must match mailDomain";
    if (record.phoneNumber !== undefined) {
        if (typeof record.phoneNumber !== "string" || !/^\+[1-9]\d{6,14}$/.test(record.phoneNumber))
            return "service phoneNumber is invalid";
    }
    if (record.serviceKind === "phone" && !record.phoneNumber)
        return "phone service requires an allocated E.164 number";
    try {
        if (canonicalJson(normalizePricing(record.pricing)) !== canonicalJson(record.pricing))
            return "service pricing is not canonical";
    }
    catch (e) {
        return e && e.message ? e.message : "service pricing is invalid";
    }
    if (!Array.isArray(record.capabilities) || record.capabilities.length > 64)
        return "service capabilities are invalid";
    for (const cap of record.capabilities) {
        if (typeof cap !== "string" || !CAP_ID_RE.test(cap))
            return "service capability is invalid";
    }
    if (new Set(record.capabilities).size !== record.capabilities.length)
        return "service capabilities must be unique";
    if (canonicalJson(normalizeWebGPUAdapter(record.webgpu)) !== canonicalJson(record.webgpu))
        return "service webgpu summary is not canonical";
    if (record.attestationDigest !== undefined && !/^[a-f0-9]{64}$/.test(String(record.attestationDigest)))
        return "service attestationDigest must be a 64-char lowercase hex digest";
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        return "service issuedAt is invalid";
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
        return "service expiresAt is invalid";
    if (record.expiresAt - record.issuedAt > MAX_SERVICE_TTL_MS)
        return "service lifetime is too long";
    if (typeof record.signature !== "string" || record.signature.length < 16 || record.signature.length > 1024)
        return "service signature is required";
    return "";
}

export async function createServiceRecord(input, sign) {
    if (typeof sign !== "function")
        throw new Error("service signing function is required");
    if (!isPublicKey(input.owner))
        throw new Error("service owner public key is required");
    if (!isNodeId(input.nodeId))
        throw new Error("service nodeId is invalid");
    const serviceKind = normalizeServiceKind(input.serviceKind);
    const def = SERVICE_KINDS[serviceKind];
    const name = normalizeServiceName(input.name);
    const issuedAt = Number.isSafeInteger(input.issuedAt) ? input.issuedAt : Date.now();
    const ttl = clampInt(input.ttlMs ?? 24 * 60 * 60 * 1000, 1000, MAX_SERVICE_TTL_MS, 24 * 60 * 60 * 1000);
    const expiresAt = Number.isSafeInteger(input.expiresAt) ? input.expiresAt : issuedAt + ttl;
    const hostnames = [...new Set((Array.isArray(input.hostnames) ? input.hostnames : []).map((h) => normalizeHostname(h)))].sort();
    const capabilities = normalizeCapabilities([def.capability, ...(Array.isArray(input.capabilities) ? input.capabilities : [])]);
    const record = {
        v: SERVICE_VERSION,
        kind: "service",
        name,
        serviceKind,
        owner: input.owner,
        nodeId: input.nodeId,
        title: cleanText(input.title, 80) || name,
        protocol: cleanText(input.protocol, 64) || def.protocol,
        hostnames,
        pricing: normalizePricing(input.pricing),
        capabilities,
        webgpu: normalizeWebGPUAdapter(input.webgpu || {}),
        issuedAt,
        expiresAt,
    };
    if (input.mailDomain !== undefined || serviceKind === "email") {
        if (typeof input.mailDomain !== "string" || !MAIL_DOMAIN_RE.test(input.mailDomain))
            throw new Error("email service requires a valid .mail.mesh mailDomain");
        record.mailDomain = input.mailDomain;
    }
    if (input.mailbox !== undefined || serviceKind === "email") {
        if (typeof input.mailbox !== "string" || !input.mailbox.trim())
            throw new Error("email service requires a mailbox address");
        const mailbox = normalizeMailAddress(input.mailbox);
        record.mailbox = mailbox;
    }
    if (input.phoneNumber !== undefined || serviceKind === "phone") {
        if (typeof input.phoneNumber !== "string" || !/^\+[1-9]\d{6,14}$/.test(input.phoneNumber))
            throw new Error("phone service requires an E.164 phoneNumber");
        record.phoneNumber = input.phoneNumber;
    }
    if (input.attestationDigest !== undefined) {
        const digest = String(input.attestationDigest).toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(digest))
            throw new Error("attestationDigest must be 64 lowercase hex characters");
        record.attestationDigest = digest;
    }
    const shapeError = validateServiceShape({ ...record, signature: "x".repeat(64) });
    if (shapeError)
        throw new Error(shapeError);
    record.signature = await sign(serviceSigningString(record));
    return record;
}

export async function verifyServiceRecord(record, opts = {}) {
    const shapeError = validateServiceShape(record);
    if (shapeError)
        return { ok: false, error: shapeError };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (record.issuedAt > nowMs + ATTESTATION_CLOCK_SKEW_MS)
        return { ok: false, error: "service record was issued in the future" };
    if (record.expiresAt <= nowMs)
        return { ok: false, error: "service record has expired" };
    if (opts.expectedOwner && record.owner !== opts.expectedOwner)
        return { ok: false, error: "service owner does not match expected owner" };
    if (opts.expectedNodeId && record.nodeId !== opts.expectedNodeId)
        return { ok: false, error: "service nodeId does not match expected node" };
    if (opts.pinnedKeys) {
        const pinned = opts.pinnedKeys[record.nodeId] || opts.pinnedKeys[record.owner];
        if (pinned && pinned !== record.owner)
            return { ok: false, error: "service owner key does not match pinned key" };
    }
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "service signature verifier is required" };
    if (!(await opts.verifySignature(record.owner, serviceSigningString(record), record.signature)))
        return { ok: false, error: "service signature is invalid" };
    return { ok: true, record };
}

/* ============================================================
 * Browser-native .mail.mesh messaging (signed store-and-forward)
 * ============================================================ */
export function normalizeMailLocalPart(input) {
    const local = String(input == null ? "" : input).trim().toLowerCase();
    if (!MAIL_LOCAL_RE.test(local) || local.length > 64)
        throw new Error("mailbox local part must be 1..64 lowercase letters, digits or . _ + -");
    return local;
}

export function mailDomainForNode(nodeId) {
    const host = String(nodeId || "").trim().toLowerCase();
    if (!host)
        throw new Error("node id is required for a mail domain");
    const label = host.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
    if (!label)
        throw new Error("node id cannot form a mail domain");
    return label + MAIL_DOMAIN_SUFFIX;
}

export function normalizeMailDomain(input) {
    const domain = String(input == null ? "" : input).trim().toLowerCase();
    if (domain.length > 200 || !MAIL_DOMAIN_RE.test(domain))
        throw new Error("mail domain must be a valid .mail.mesh domain");
    return domain;
}

export function normalizeMailAddress(input) {
    const raw = String(input == null ? "" : input).trim().toLowerCase();
    if (!raw || raw.length > 254)
        throw new Error("mail address is required");
    const at = raw.lastIndexOf("@");
    if (at <= 0 || at !== raw.indexOf("@") || at === raw.length - 1)
        throw new Error("mail address must be local@domain");
    const local = normalizeMailLocalPart(raw.slice(0, at));
    const domain = normalizeMailDomain(raw.slice(at + 1));
    return local + "@" + domain;
}

export function parseMailAddress(input) {
    const address = normalizeMailAddress(input);
    const at = address.lastIndexOf("@");
    return { address, local: address.slice(0, at), domain: address.slice(at + 1) };
}

export function mailboxAddress(nodeId, localPart = "inbox") {
    return normalizeMailLocalPart(localPart) + "@" + mailDomainForNode(nodeId);
}

export function mailSigningString(message) {
    return "vision-market-mail-v1\n" + canonicalJson(stripMarketplaceSignature(message));
}

export function validateMailShape(message) {
    if (!isObject(message))
        return "mail message must be an object";
    if (byteLength(message) > MAX_MAIL_BYTES)
        return "mail message is too large";
    const allowed = new Set(["v", "kind", "id", "from", "to", "subject", "body", "sentAt", "owner", "inReplyTo", "signature"]);
    for (const key of Object.keys(message)) {
        if (!allowed.has(key))
            return "mail message has unsupported field " + key;
    }
    if (message.v !== MAIL_VERSION || message.kind !== "mail")
        return "mail message version or kind is invalid";
    if (typeof message.id !== "string" || !/^[A-Za-z0-9_.:-]{4,128}$/.test(message.id))
        return "mail message id is invalid";
    try {
        if (normalizeMailAddress(message.from) !== message.from)
            return "mail from address must be canonical";
        if (normalizeMailAddress(message.to) !== message.to)
            return "mail to address must be canonical";
    }
    catch (e) {
        return e && e.message ? e.message : "mail address is invalid";
    }
    if (typeof message.subject !== "string" || message.subject.length > MAX_MAIL_SUBJECT || /[\r\n\u0000]/.test(message.subject))
        return "mail subject is invalid";
    if (typeof message.body !== "string")
        return "mail body must be text";
    if (encoder.encode(message.body).length > MAX_MAIL_BODY_BYTES)
        return "mail body is too large";
    if (!Number.isSafeInteger(message.sentAt) || message.sentAt < 0)
        return "mail sentAt is invalid";
    if (!isPublicKey(message.owner))
        return "mail owner public key is required";
    if (message.inReplyTo !== undefined && (typeof message.inReplyTo !== "string" || !/^[A-Za-z0-9_.:-]{4,128}$/.test(message.inReplyTo)))
        return "mail inReplyTo is invalid";
    if (typeof message.signature !== "string" || message.signature.length < 16 || message.signature.length > 1024)
        return "mail signature is required";
    return "";
}

export async function createMailMessage(input, sign) {
    if (typeof sign !== "function")
        throw new Error("mail signing function is required");
    const message = {
        v: MAIL_VERSION,
        kind: "mail",
        id: String(input.id || ""),
        from: normalizeMailAddress(input.from),
        to: normalizeMailAddress(input.to),
        subject: String(input.subject ?? "").replace(/[\r\n\u0000]+/g, " ").slice(0, MAX_MAIL_SUBJECT),
        body: String(input.body ?? ""),
        sentAt: Number.isSafeInteger(input.sentAt) ? input.sentAt : Date.now(),
        owner: input.owner,
    };
    if (input.inReplyTo)
        message.inReplyTo = String(input.inReplyTo);
    const shapeError = validateMailShape({ ...message, signature: "x".repeat(64) });
    if (shapeError)
        throw new Error(shapeError);
    message.signature = await sign(mailSigningString(message));
    return message;
}

export async function verifyMailMessage(message, opts = {}) {
    const shapeError = validateMailShape(message);
    if (shapeError)
        return { ok: false, error: shapeError };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (message.sentAt > nowMs + ATTESTATION_CLOCK_SKEW_MS)
        return { ok: false, error: "mail message was sent in the future" };
    if (opts.expectedRecipient && normalizeMailAddress(message.to) !== normalizeMailAddress(opts.expectedRecipient))
        return { ok: false, error: "mail recipient does not match this mailbox" };
    if (opts.expectedOwner && message.owner !== opts.expectedOwner)
        return { ok: false, error: "mail owner does not match expected owner" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "mail signature verifier is required" };
    if (!(await opts.verifySignature(message.owner, mailSigningString(message), message.signature)))
        return { ok: false, error: "mail signature is invalid" };
    return { ok: true, message };
}

/* ============================================================
 * Website hosting: static text files, paths and responses
 * ============================================================ */
export const MAX_WEBSITE_FILES = 200;
export const MAX_WEBSITE_FILE_BYTES = 256 * 1024;
export const MAX_WEBSITE_TOTAL_BYTES = 512 * 1024;
const WEBSITE_TYPES = Object.freeze({
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
});

export function contentTypeForPath(path) {
    const clean = String(path || "").toLowerCase().split("?")[0];
    const dot = clean.lastIndexOf(".");
    if (dot < 0)
        return "application/octet-stream";
    return WEBSITE_TYPES[clean.slice(dot)] || "application/octet-stream";
}

export function normalizeWebsiteFilePath(input) {
    let raw = String(input == null ? "" : input).trim();
    if (!raw)
        throw new Error("website file path is required");
    if (raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw))
        throw new Error("website file path contains unsupported characters");
    if (raw.includes("?") || raw.includes("#"))
        throw new Error("website file path must not contain query or fragment");
    raw = raw.replace(/^\/+/, "");
    const rawParts = raw.split("/");
    if (!rawParts.length || rawParts.length > 24)
        throw new Error("website file path is invalid");
    const parts = [];
    for (const part of rawParts) {
        if (part === ".")
            continue;
        if (!part || part === "..")
            throw new Error("website file path must be a clean relative path");
        if (part.length > 120)
            throw new Error("website file path segment is too long");
        parts.push(part);
    }
    if (!parts.length)
        throw new Error("website file path must be a clean relative path");
    const path = "/" + parts.join("/");
    if (path.length > 255)
        throw new Error("website file path is too long");
    return path;
}

export function normalizeWebsiteFiles(input) {
    let raw;
    if (Array.isArray(input))
        raw = input;
    else if (isObject(input) && Array.isArray(input.files))
        raw = input.files;
    else if (isObject(input))
        raw = Object.keys(input).filter((path) => !String(path).trim().endsWith("/")).map((path) => ({ path, content: input[path] }));
    else
        throw new Error("website files must be an array or path map");
    if (!raw.length)
        throw new Error("website requires at least one file");
    if (raw.length > MAX_WEBSITE_FILES)
        throw new Error("website has too many files (max " + MAX_WEBSITE_FILES + ")");
    const files = [];
    const seen = new Set();
    let total = 0;
    for (const entry of raw) {
        if (!isObject(entry))
            throw new Error("website file entry must be an object");
        const path = normalizeWebsiteFilePath(entry.path);
        if (seen.has(path))
            throw new Error("duplicate website file path: " + path);
        seen.add(path);
        let content;
        let contentType;
        if (typeof entry.content === "string") {
            content = entry.content;
        }
        else if (isObject(entry.content) && typeof entry.content.content === "string") {
            content = entry.content.content;
            contentType = entry.content.contentType;
        }
        else if (typeof entry === "object" && "path" in entry) {
            if (typeof entry.body === "string")
                content = entry.body;
            else
                throw new Error("website file content must be text: " + path);
        }
        else {
            throw new Error("website file content must be text: " + path);
        }
        const bytes = encoder.encode(content).length;
        if (bytes > MAX_WEBSITE_FILE_BYTES)
            throw new Error("website file is too large: " + path);
        total += bytes;
        if (total > MAX_WEBSITE_TOTAL_BYTES)
            throw new Error("website total content exceeds " + MAX_WEBSITE_TOTAL_BYTES + " bytes");
        const type = typeof contentType === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;\s*charset=[a-z0-9-]+)?$/i.test(contentType.trim())
            ? contentType.trim().toLowerCase()
            : contentTypeForPath(path);
        files.push({ path, content, contentType: type });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    if (!files.some((f) => f.path === "/index.html"))
        throw new Error("website requires /index.html");
    return files;
}

function normalizeRequestPath(input) {
    let raw = String(input == null ? "/" : input);
    const q = raw.indexOf("?");
    if (q >= 0)
        raw = raw.slice(0, q);
    const hash = raw.indexOf("#");
    if (hash >= 0)
        raw = raw.slice(0, hash);
    try {
        raw = decodeURIComponent(raw);
    }
    catch {
        return null;
    }
    if (!raw.startsWith("/"))
        raw = "/" + raw;
    if (raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw))
        return null;
    const segments = raw.split("/").slice(1);
    const clean = [];
    for (const seg of segments) {
        if (seg === "" || seg === ".")
            continue;
        if (seg === "..")
            return null;
        clean.push(seg);
    }
    if (raw.endsWith("/") || clean.length === 0)
        clean.push("index.html");
    return "/" + clean.join("/");
}

export function resolveWebsiteRequest(site, request = {}) {
    const files = Array.isArray(site?.files) ? site.files : [];
    const method = String(request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
        return {
            status: 405,
            headers: { "content-type": "text/plain; charset=utf-8", "allow": "GET, HEAD", "x-content-type-options": "nosniff" },
            body: "Method Not Allowed",
        };
    }
    const path = normalizeRequestPath(request.path || "/");
    if (!path) {
        return {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
            body: "Bad Request",
        };
    }
    const candidates = [path];
    if (!path.endsWith("/") && !path.split("/").pop().includes("."))
        candidates.push(path + "/index.html");
    let file = null;
    for (const candidate of candidates) {
        file = files.find((f) => f && f.path === candidate);
        if (file)
            break;
    }
    if (!file) {
        return {
            status: 404,
            headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
            body: "Not Found",
        };
    }
    const length = encoder.encode(file.content).length;
    const headers = {
        "content-type": file.contentType || contentTypeForPath(file.path),
        "content-length": String(length),
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
    };
    return {
        status: 200,
        headers,
        body: method === "HEAD" ? "" : file.content,
        file: file.path,
        bytes: length,
    };
}

/* ============================================================
 * Hosted document DBMS (docdb+v1) — browser-native collections
 * ============================================================ */
export const MAX_DB_COLLECTIONS = 64;
export const MAX_DB_DOCS_PER_COLLECTION = 5000;
export const MAX_DB_DOC_BYTES = 64 * 1024;
const COLLECTION_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const DOC_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function normalizeCollectionName(input) {
    const name = String(input == null ? "" : input).trim().toLowerCase();
    if (!COLLECTION_RE.test(name))
        throw new Error("collection name must be 1..48 lowercase letters, digits, underscore or hyphen");
    return name;
}

export function normalizeDocId(input) {
    const id = String(input == null ? "" : input).trim();
    if (!DOC_ID_RE.test(id))
        throw new Error("document id must be 1..128 letters, digits or . _ : -");
    return id;
}

export function createDatabaseState(name) {
    return {
        v: 1,
        name: normalizeServiceName(name),
        collections: {},
        ops: 0,
        updatedAt: 0,
    };
}

export function normalizeDatabaseDoc(doc) {
    if (!isObject(doc))
        throw new Error("document must be a JSON object");
    let cloned;
    try {
        cloned = JSON.parse(JSON.stringify(doc));
    }
    catch {
        throw new Error("document is not JSON serializable");
    }
    if (byteLength(cloned) > MAX_DB_DOC_BYTES)
        throw new Error("document exceeds " + MAX_DB_DOC_BYTES + " bytes");
    return cloned;
}

export function databasePut(state, collectionInput, idInput, docInput, at = 0) {
    if (!isObject(state) || !isObject(state.collections))
        throw new Error("database state is invalid");
    const collection = normalizeCollectionName(collectionInput);
    const id = normalizeDocId(idInput);
    const doc = normalizeDatabaseDoc(docInput);
    const next = {
        ...state,
        collections: { ...state.collections },
        ops: (Number(state.ops) || 0) + 1,
        updatedAt: Number(at) || Date.now(),
    };
    const existing = isObject(next.collections[collection]) ? { ...next.collections[collection] } : {};
    if (!Object.prototype.hasOwnProperty.call(existing, id) && Object.keys(existing).length >= MAX_DB_DOCS_PER_COLLECTION)
        throw new Error("collection is full (" + MAX_DB_DOCS_PER_COLLECTION + " documents)");
    existing[id] = { ...doc, _id: id };
    next.collections[collection] = existing;
    if (Object.keys(next.collections).length > MAX_DB_COLLECTIONS)
        throw new Error("database has too many collections (max " + MAX_DB_COLLECTIONS + ")");
    return next;
}

export function databaseGet(state, collectionInput, idInput) {
    if (!isObject(state) || !isObject(state.collections))
        return null;
    const collection = normalizeCollectionName(collectionInput);
    const id = normalizeDocId(idInput);
    const found = state.collections[collection] && state.collections[collection][id];
    return found ? JSON.parse(JSON.stringify(found)) : null;
}

export function databaseDelete(state, collectionInput, idInput, at = 0) {
    if (!isObject(state) || !isObject(state.collections))
        throw new Error("database state is invalid");
    const collection = normalizeCollectionName(collectionInput);
    const id = normalizeDocId(idInput);
    const existing = state.collections[collection];
    if (!isObject(existing) || !Object.prototype.hasOwnProperty.call(existing, id))
        return { state, deleted: false };
    const nextCollection = { ...existing };
    delete nextCollection[id];
    const nextCollections = { ...state.collections };
    if (Object.keys(nextCollection).length)
        nextCollections[collection] = nextCollection;
    else
        delete nextCollections[collection];
    return {
        deleted: true,
        state: { ...state, collections: nextCollections, ops: (Number(state.ops) || 0) + 1, updatedAt: Number(at) || Date.now() },
    };
}

function fieldValue(doc, path) {
    let cur = doc;
    for (const part of String(path).split(".")) {
        if (!cur || typeof cur !== "object")
            return undefined;
        cur = cur[part];
    }
    return cur;
}

export function databaseQuery(state, query = {}) {
    if (!isObject(state) || !isObject(state.collections))
        return [];
    const collection = normalizeCollectionName(query.collection);
    const docs = state.collections[collection];
    if (!isObject(docs))
        return [];
    const where = isObject(query.where) ? query.where : {};
    const limit = clampInt(query.limit ?? 100, 1, 500, 100);
    const out = [];
    for (const id of Object.keys(docs).sort()) {
        const doc = docs[id];
        let match = true;
        for (const key of Object.keys(where)) {
            if (canonicalJson(fieldValue(doc, key)) !== canonicalJson(where[key]) && fieldValue(doc, key) !== where[key]) {
                match = false;
                break;
            }
        }
        if (match)
            out.push(JSON.parse(JSON.stringify(doc)));
        if (out.length >= limit)
            break;
    }
    return out;
}

export function databaseStats(state) {
    const collections = {};
    let documents = 0;
    if (isObject(state?.collections)) {
        for (const name of Object.keys(state.collections).sort()) {
            const count = isObject(state.collections[name]) ? Object.keys(state.collections[name]).length : 0;
            collections[name] = count;
            documents += count;
        }
    }
    return { collections, documents, collectionCount: Object.keys(collections).length, ops: Number(state?.ops) || 0 };
}
