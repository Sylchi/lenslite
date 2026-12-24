/* Browser-native marketplace test suite shared by the Node core runner and the
 * QuickJS runner. No node:* imports here so it can execute under qjs. */
import { S, defaultNodes, defaultStorageClasses, serializeMarketplaceState, hydrateMarketplaceState } from "../src/lib/store";
import {
    TAB_HEARTBEAT_INTERVAL_MS, TAB_MAX_GAP_MS, TAB_MICROS_PER_MS, MICROS_PER_MS, HARDWARE_BUSES, SERVICE_KINDS, SERVICE_KIND_IDS,
    PRICE_UNITS, normalizeWebGPUAdapter, webgpuCapabilitySummary, selectComputeBackend, planWebGPUCompute,
    normalizeCapabilities, normalizeAttestationClaims, normalizeAttestationEvidence,
    createAttestationChallenge, validateAttestationChallenge, validateAttestationShape,
    createAttestationRecord, verifyAttestation, attestationSigningString,
    availabilityEarnedMicros, accrueTabTime, createAvailabilityReceipt, verifyAvailabilityReceipt,
    verifyAvailabilityChain, availabilitySigningString,
    normalizeServiceKind, normalizeServiceName, normalizeHostname, normalizePricing,
    createServiceRecord, verifyServiceRecord, serviceSigningString,
    normalizeMailAddress, parseMailAddress, mailboxAddress, createMailMessage, verifyMailMessage, mailSigningString,
    contentTypeForPath, normalizeWebsiteFilePath, normalizeWebsiteFiles, resolveWebsiteRequest,
    createDatabaseState, databasePut, databaseGet, databaseDelete, databaseQuery, databaseStats,
} from "../src/lib/marketplace-core";
import {
    setMarketplaceTransport, ensureMarketplaceState, startMarketplaceTab, stopMarketplaceTab,
    heartbeatMarketplaceTab, verifyAvailabilityChainLocal, detectWebGPU, selectLocalComputeBackend,
    runComputeJob, probeHardware, beginAttestation, attestHardware, verifyLocalAttestation, joinHardware,
    publishMarketplaceService, hostWebsite, removeWebsite, resolveMarketplaceRequest,
    dispatchMarketplaceRequest, marketplaceInternalFetch, registerMarketplaceGatewayHandler,
    hostEmail, sendMailMessage, deliverMailMessage, verifyMailbox, hostPhone, hostDatabase,
    databasePutDoc, databaseGetDoc, databaseDeleteDoc, queryDatabase, databaseStatsFor,
    handleMarketplacePeerFrame, refreshMarketplaceRecords, resetMarketplaceForTests, marketplaceSummary,
} from "../src/lib/marketplace";
import { verifyDeviceSignature } from "../src/lib/push";
import { accrualMicros } from "../src/lib/mesh-time-core";
import { runCrosschainTests } from "./crosschain-tests.js";

const encoder = new TextEncoder();

function bytesToB64url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(value) {
    const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
async function exchangeHash(text) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(text))));
    return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function telKeypair() {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return { key: pair.privateKey, pub: bytesToB64url(raw) };
}
async function telSign(key, message) {
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(message)));
    return bytesToB64url(sig);
}
async function telVerify(pub, message, sig) {
    try {
        const raw = b64urlToBytes(pub);
        if (raw.length !== 65 || raw[0] !== 4)
            return false;
        const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        const bytes = b64urlToBytes(sig);
        if (bytes.length !== 64)
            return false;
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, encoder.encode(message));
    }
    catch {
        return false;
    }
}
function resetFeatureState() {
    S.clusterSource = "real";
    S.ns = "default";
    S.namespaces = ["default", "kube-system"];
    S.namespaceMeta = { default: { createdAt: Date.now() - 1000 }, "kube-system": { createdAt: Date.now() - 1000 } };
    S.deployments = [];
    S.pods = [];
    S.services = [];
    S.volumes = [];
    S.storageClasses = defaultStorageClasses();
    S.nodes = defaultNodes({});
    S.events = [];
    S.apiAudit = [];
    S.secrets = [];
    S.configMaps = [];
    S.serviceAccounts = [];
    S.clusterRoles = [];
    S.roles = [];
    S.clusterRoleBindings = [];
    S.roleBindings = [];
    S.validatingWebhooks = [];
    S.mutatingWebhooks = [];
    S.certificates = [];
    S.certificateRequests = [];
    S.issuers = [];
    S.clusterIssuers = [];
    S.gatewayClasses = [];
    S.gateways = [];
    S.httpRoutes = [];
    S.grpcRoutes = [];
    S.ciliumNetworkPolicies = [];
    S.ciliumEgressGatewayPolicies = [];
    S.cephClusters = [];
    S.cephBlockPools = [];
    S.cephFilesystems = [];
    S.fcmIngresses = [];
    S.gitRepositories = [];
    S.ociRepositories = [];
    S.helmRepositories = [];
    S.helmCharts = [];
    S.kustomizations = [];
    S.helmReleases = [];
    S.network = { egressRelay: "" };
    resetMarketplaceForTests();
}

export async function runMarketplaceTests({ test, assert, readSource }) {
/* ============================================================
 * Browser-native marketplace: tab-open earning, arbitrary hardware,
 * attestation, WebGPU, hosting (website/email/phone/DBMS)
 * ============================================================ */
function resetMpTransport(extra = {}) {
    setMarketplaceTransport({
        publish: null, publishService: null, publishMail: null, query: null,
        broadcastFrame: null, sendFrame: null, ...extra,
    });
}
function mpGpuHigh() {
    return normalizeWebGPUAdapter({
        available: true, vendor: "Nvidia", architecture: "Ada", device: "RTX 4090",
        features: ["timestamp-query"], description: "test adapter",
        limits: {
            maxBufferSize: 2 * 1024 * 1024 * 1024,
            maxStorageBufferBindingSize: 1024 * 1024 * 1024,
            maxComputeInvocationsPerWorkgroup: 256,
            maxComputeWorkgroupStorageSize: 32768,
            maxComputeWorkgroupSizeX: 256,
            maxBindGroups: 4,
        },
    });
}

try {
await test("marketplace WebGPU normalization selects explicit backends and validates dispatch plans", () => {
    const none = normalizeWebGPUAdapter({});
    assert.equal(none.available, false);
    assert.equal(none.backend, "none");
    assert.equal(none.tier, "none");
    assert.equal(none.adapterId, "webgpu:unavailable");
    assert.match(none.reason, /not detected/);
    const explicit = normalizeWebGPUAdapter({ available: false, reason: "adapter blocked by policy" });
    assert.equal(explicit.available, false);
    assert.equal(explicit.reason, "adapter blocked by policy");

    const high = mpGpuHigh();
    assert.equal(high.available, true);
    assert.equal(high.backend, "webgpu");
    assert.equal(high.tier, "high");
    assert.equal(high.vendor, "nvidia");
    assert.equal(high.architecture, "ada");
    assert.equal(high.adapterId, "webgpu:nvidia:ada:RTX 4090");
    assert.ok(high.features.includes("timestamp-query"));
    assert.equal(high.limits.maxBufferSize, 2 * 1024 * 1024 * 1024);

    const standard = normalizeWebGPUAdapter({
        available: true, vendor: "apple", architecture: "metal",
        limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 64 * 1024 * 1024 },
    });
    assert.equal(standard.tier, "standard");
    const basic = normalizeWebGPUAdapter({
        available: true, vendor: "mobile", limits: { maxBufferSize: 64 * 1024 * 1024 },
    });
    assert.equal(basic.tier, "basic");
    const unknown = normalizeWebGPUAdapter({ available: true, vendor: "mystery" });
    assert.equal(unknown.tier, "unknown");
    assert.equal(unknown.adapterId, "webgpu:mystery");

    const summary = webgpuCapabilitySummary(high);
    assert.equal(summary.available, true);
    assert.equal(summary.tier, "high");
    assert.equal(summary.featureCount, 1);
    assert.equal(summary.maxBufferSize, 2 * 1024 * 1024 * 1024);

    const fallback = selectComputeBackend({ adapter: none });
    assert.equal(fallback.backend, "cpu-fallback");
    assert.equal(fallback.fallback, true);
    assert.match(fallback.reason, /not detected/);
    const selected = selectComputeBackend({ adapter: high, requiredFeatures: ["timestamp-query"] });
    assert.equal(selected.backend, "webgpu");
    assert.equal(selected.fallback, false);
    assert.equal(selected.reason, "");
    const missing = selectComputeBackend({ adapter: high, requiredFeatures: ["timestamp-query", "subgroups"] });
    assert.equal(missing.backend, "cpu-fallback");
    assert.equal(missing.fallback, true);
    assert.deepEqual(missing.missing, ["subgroups"]);
    assert.match(missing.reason, /missing feature: subgroups/);

    assert.deepEqual(planWebGPUCompute({ workItems: 1000, workgroupSize: 64, maxWorkgroupsPerDimension: 65535 }), {
        workItems: 1000, workgroupSize: 64, dispatchGroups: 16,
    });
    assert.deepEqual(planWebGPUCompute({ workItems: 0, workgroupSize: 128 }), {
        workItems: 0, workgroupSize: 128, dispatchGroups: 0,
    });
    assert.throws(() => planWebGPUCompute({ workItems: 1000, workgroupSize: 1, maxWorkgroupsPerDimension: 100 }), /exceeds limit/);
    assert.throws(() => planWebGPUCompute({ workItems: -1 }), /non-negative/);
});

await test("marketplace tab-open accrual caps gaps and never backfills or double-credits", () => {
    assert.ok(TAB_HEARTBEAT_INTERVAL_MS < TAB_MAX_GAP_MS);
    assert.equal(TAB_MICROS_PER_MS, MICROS_PER_MS);
    const base = { sessionId: "tab-1", startedAt: 1000, lastTickMs: 1000, tabOpenMs: 0, earnedMicros: 0, ticks: 0, gapMissedMs: 0 };
    const first = accrueTabTime(base, 16000);
    assert.equal(first.creditedMs, 15000);
    assert.equal(first.missed, false);
    assert.equal(first.next.lastTickMs, 16000);
    assert.equal(first.next.tabOpenMs, 15000);
    assert.equal(first.next.ticks, 1);
    assert.equal(first.earnedMicros, 15000 * TAB_MICROS_PER_MS);
    assert.equal(accrualMicros(15000), first.earnedMicros);

    const exact = accrueTabTime(first.next, first.next.lastTickMs + TAB_MAX_GAP_MS);
    assert.equal(exact.missed, false);
    assert.equal(exact.creditedMs, TAB_MAX_GAP_MS);
    const missed = accrueTabTime(exact.next, exact.next.lastTickMs + TAB_MAX_GAP_MS + 1);
    assert.equal(missed.missed, true);
    assert.equal(missed.creditedMs, 0);
    assert.equal(missed.earnedMicros, 0);
    assert.equal(missed.gapMs, TAB_MAX_GAP_MS + 1);
    assert.equal(missed.next.lastTickMs, exact.next.lastTickMs + TAB_MAX_GAP_MS + 1);
    assert.equal(missed.next.tabOpenMs, exact.next.tabOpenMs);
    assert.equal(missed.next.earnedMicros, exact.next.earnedMicros);
    assert.equal(missed.next.gapMissedMs, 1);

    const backwards = accrueTabTime(missed.next, missed.next.lastTickMs - 5000);
    assert.equal(backwards.creditedMs, 0);
    assert.equal(backwards.clockBackwards, true);
    assert.equal(backwards.missed, false);
    assert.equal(backwards.next.lastTickMs, missed.next.lastTickMs);
    const repeated = accrueTabTime(missed.next, missed.next.lastTickMs);
    assert.equal(repeated.creditedMs, 0);
    assert.equal(repeated.next.tabOpenMs, missed.next.tabOpenMs);
    const resumed = accrueTabTime(missed.next, missed.next.lastTickMs + 1000);
    assert.equal(resumed.creditedMs, 1000);
    assert.equal(resumed.next.lastTickMs, missed.next.lastTickMs + 1000);

    const unstarted = accrueTabTime({}, 5000);
    assert.equal(unstarted.started, true);
    assert.equal(unstarted.creditedMs, 0);
    assert.equal(unstarted.next.lastTickMs, 5000);
    assert.throws(() => accrueTabTime(base, NaN), /finite/);
});

await test("marketplace attestation challenge, signature, expiry, pinning and evidence levels are explicit", async () => {
    const signer = await telKeypair();
    const other = await telKeypair();
    const now = 1_700_000_000_000;
    const sign = (message) => telSign(signer.key, message);
    const claims = normalizeAttestationClaims({
        platform: "linux", os: "Linux", arch: "ARM64", deviceClass: "desktop",
        cpuCores: 8, memoryGb: 16, storageGb: 512, touchPoints: 0,
        webgpu: mpGpuHigh(), webgl: true,
        buses: { usb: true, bluetooth: false, bogus: true },
        capabilities: ["compute.webgpu", "hardware.usb", "hardware.usb", "BAD CAP!"],
    });
    assert.equal(claims.os, "linux");
    assert.equal(claims.arch, "arm64");
    assert.equal(claims.gpuBackend, "webgpu");
    assert.equal(claims.buses.usb, true);
    assert.equal(claims.buses.bluetooth, false);
    assert.equal(claims.buses.bogus, undefined);
    assert.equal(claims.buses.webxr, false);
    assert.ok(claims.capabilities.includes("compute.webgpu"));
    assert.ok(claims.capabilities.includes("hardware.usb"));
    assert.equal(new Set(claims.capabilities).size, claims.capabilities.length);

    const challenge = createAttestationChallenge({ nodeId: "node-att", nonce: "nonce-12345678", purpose: "marketplace", issuedAt: now, expiresAt: now + 60000 });
    assert.equal(validateAttestationChallenge(challenge), "");
    assert.match(validateAttestationChallenge({ ...challenge, expiresAt: now + 20 * 60 * 1000 }), /too long/);
    assert.throws(() => createAttestationChallenge({ nodeId: "node-att", nonce: "short", issuedAt: now, expiresAt: now + 1000 }), /at least 8/);
    assert.match(validateAttestationChallenge({ ...challenge, nonce: "" }), /nonce/);

    const record = await createAttestationRecord({
        owner: signer.pub, nodeId: "node-att", nonce: challenge.nonce, purpose: "marketplace",
        claims, issuedAt: now, ttlMs: 60000,
    }, sign);
    assert.equal(record.kind, "attestation");
    assert.deepEqual(record.evidence, { kind: "device-key" });
    assert.equal(validateAttestationShape(record), "");
    const wantCaps = ["compute.webgpu", "hardware.usb"];
    const verified = await verifyAttestation(record, {
        verifySignature: telVerify, now,
        challenge, expectedOwner: signer.pub, expectedNodeId: "node-att",
        requiredCapabilities: wantCaps, requireWebGPU: true,
        pinnedKeys: { "node-att": signer.pub },
    });
    assert.equal(verified.ok, true, verified.error);
    assert.deepEqual(verified.claims.capabilities, record.claims.capabilities);

    const tampered = { ...record, claims: { ...record.claims, cpuCores: 128 } };
    assert.match((await verifyAttestation(tampered, { verifySignature: telVerify, now })).error, /signature is invalid/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now: record.expiresAt })).error, /expired/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now: record.issuedAt - 10 * 60 * 1000 })).error, /future/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, challenge: { ...challenge, nonce: "other-nonce-123" } })).error, /nonce/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, challenge: { ...challenge, expiresAt: now - 1 } })).error, /challenge has expired/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, expectedOwner: other.pub })).error, /expected owner/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, expectedNodeId: "node-other" })).error, /expected node/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, pinnedKeys: { "node-att": other.pub } })).error, /pinned key/);
    assert.match((await verifyAttestation(record, { verifySignature: telVerify, now, requiredCapabilities: ["compute.webgpu", "storage"] })).error, /missing required capability: storage/);
    assert.match((await verifyAttestation({ ...record, claims: normalizeAttestationClaims({ platform: "linux", os: "linux", arch: "amd64" }) }, { verifySignature: telVerify, now, requireWebGPU: true })).error, /does not include an available WebGPU/);
    assert.match((await verifyAttestation(record, { now })).error, /verifier is required/);

    const platformRecord = await createAttestationRecord({
        owner: signer.pub, nodeId: "node-att", nonce: "nonce-platform-1", purpose: "marketplace",
        claims, evidence: { kind: "platform-authenticator", credentialId: "credential-abc", platform: "linux" },
        issuedAt: now, ttlMs: 60000,
    }, sign);
    assert.equal(platformRecord.evidence.kind, "platform-authenticator");
    assert.match((await verifyAttestation(platformRecord, { verifySignature: telVerify, now })).error, /evidence verifier is required/);
    assert.match((await verifyAttestation(platformRecord, { verifySignature: telVerify, now, verifyEvidence: async () => false })).error, /evidence verification failed/);
    const evidenceSeen = [];
    const platformOk = await verifyAttestation(platformRecord, {
        verifySignature: telVerify, now,
        verifyEvidence: async (evidence, rec) => { evidenceSeen.push({ evidence, nodeId: rec.nodeId }); return { ok: evidence.credentialId === "credential-abc" }; },
    });
    assert.equal(platformOk.ok, true, platformOk.error);
    assert.equal(evidenceSeen.length, 1);
    assert.equal(evidenceSeen[0].evidence.platform, "linux");
    await assert.rejects(() => createAttestationRecord({
        owner: signer.pub, nodeId: "node-att", nonce: "nonce-hardware-1", claims,
        evidence: { kind: "hardware-key" }, issuedAt: now,
    }, sign), /credentialId is required/);
    const hardwareRecord = await createAttestationRecord({
        owner: signer.pub, nodeId: "node-att", nonce: "nonce-hardware-1", claims,
        evidence: { kind: "hardware-key", credentialId: "hwk-1" }, issuedAt: now,
    }, sign);
    assert.equal((await verifyAttestation(hardwareRecord, { verifySignature: telVerify, now, verifyEvidence: async () => true })).ok, true);
});

await test("marketplace availability receipts sign, hash-link and reject tampering, gaps and overlaps", async () => {
    const signer = await telKeypair();
    const other = await telKeypair();
    const sign = (message) => telSign(signer.key, message);
    const now = 1_700_000_000_000;
    const r1 = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 1,
        fromMs: now, toMs: now + 1000, roles: ["worker"], services: ["site-a"], prev: "", issuedAt: now + 1000,
    }, sign);
    assert.equal(r1.creditedMs, 1000);
    assert.equal(r1.earnedMicros, 1000 * TAB_MICROS_PER_MS);
    assert.equal((await verifyAvailabilityReceipt(r1, { verifySignature: telVerify, now: now + 1000 })).ok, true);
    assert.match((await verifyAvailabilityReceipt({ ...r1, creditedMs: 2000 }, { verifySignature: telVerify })).error, /observed window/);
    assert.match((await verifyAvailabilityReceipt({ ...r1, earnedMicros: 1 }, { verifySignature: telVerify })).error, /earnings/);
    assert.match((await verifyAvailabilityReceipt({ ...r1, issuedAt: now + 20 * 60 * 1000 }, { verifySignature: telVerify, now })).error, /future/);
    assert.match((await verifyAvailabilityReceipt({ ...r1, signature: r1.signature.slice(0, -4) + "AAAA" }, { verifySignature: telVerify, now: now + 1000 })).error, /signature is invalid/);
    assert.match((await verifyAvailabilityReceipt(r1, { verifySignature: telVerify, now: now + 1000, expectedOwner: other.pub })).error, /expected owner/);
    assert.match((await verifyAvailabilityReceipt({ ...r1, prev: "a".repeat(64) }, { verifySignature: telVerify, now: now + 1000 })).error, /empty prev/);

    const prev1 = await exchangeHash(availabilitySigningString(r1));
    const r2 = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 2,
        fromMs: now + 1000, toMs: now + 3000, roles: ["worker", "marketplace"], prev: prev1, issuedAt: now + 3000,
    }, sign);
    const chain = await verifyAvailabilityChain([r1, r2], { verifySignature: telVerify, hashHex: exchangeHash, now: now + 3000 });
    assert.equal(chain.ok, true, chain.error);
    assert.equal(chain.length, 2);
    assert.equal(chain.totalCreditedMs, 3000);
    assert.equal(chain.totalEarnedMicros, 3000 * TAB_MICROS_PER_MS);

    const badPrev = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 2,
        fromMs: now + 1000, toMs: now + 3000, prev: "b".repeat(64), issuedAt: now + 3000,
    }, sign);
    assert.match((await verifyAvailabilityChain([r1, badPrev], { verifySignature: telVerify, hashHex: exchangeHash, now: now + 3000 })).error, /prev digest mismatch/);
    const gapSeq = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 4,
        fromMs: now + 3000, toMs: now + 4000, prev: await exchangeHash(availabilitySigningString(r2)), issuedAt: now + 4000,
    }, sign);
    assert.match((await verifyAvailabilityChain([r1, r2, gapSeq], { verifySignature: telVerify, hashHex: exchangeHash, now: now + 4000 })).error, /sequence gap/);
    const overlap = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 3,
        fromMs: now + 2500, toMs: now + 3500, prev: await exchangeHash(availabilitySigningString(r2)), issuedAt: now + 3500,
    }, sign);
    assert.match((await verifyAvailabilityChain([r1, r2, overlap], { verifySignature: telVerify, hashHex: exchangeHash, now: now + 3500 })).error, /overlaps/);
    await assert.rejects(() => createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 1,
        fromMs: now, toMs: now + TAB_MAX_GAP_MS + 1, issuedAt: now + TAB_MAX_GAP_MS + 1,
    }, sign), /exceeds the heartbeat gap limit/);
    const signedWindow = await createAvailabilityReceipt({
        owner: signer.pub, nodeId: "node-av", sessionId: "sess-av", seq: 2,
        fromMs: now + 1000, toMs: now + 2000, prev: prev1, issuedAt: now + 2000,
    }, sign);
    const wrongWindow = { ...signedWindow, creditedMs: 500 };
    assert.equal((await verifyAvailabilityPaymentSafe(wrongWindow)).ok, false);
});

async function verifyAvailabilityPaymentSafe(receipt) {
    return await verifyAvailabilityReceipt(receipt, { verifySignature: telVerify, now: receipt.issuedAt, maxGapMs: TAB_MAX_GAP_MS });
}

await test("marketplace service records cover all kinds with pricing, hostnames and phone constraints", async () => {
    const signer = await telKeypair();
    const other = await telKeypair();
    const sign = (message) => telSign(signer.key, message);
    const now = 1_700_000_000_000;
    assert.deepEqual([...SERVICE_KIND_IDS].sort(), ["compute", "database", "email", "phone", "relay", "storage", "website"]);
    for (const id of SERVICE_KIND_IDS)
        assert.ok(SERVICE_KINDS[id].protocol && SERVICE_KINDS[id].capability && SERVICE_KINDS[id].role, "service kind metadata " + id);
    assert.deepEqual(PRICE_UNITS, ["request", "message", "hour", "day", "month", "gb", "job"]);
    assert.equal(normalizeServiceKind(" Website "), "website");
    assert.throws(() => normalizeServiceKind("smtp"), /unsupported service kind/);
    assert.equal(normalizeHostname("Example.COM."), "example.com");
    assert.throws(() => normalizeHostname("https://example.com"), /without scheme/);
    assert.deepEqual(normalizePricing(undefined), { token: "MESH", unit: "request", priceMicros: 0 });
    assert.throws(() => normalizePricing({ unit: "year" }), /pricing unit/);
    assert.throws(() => normalizePricing({ priceMicros: -1 }), /non-negative/);

    const website = await createServiceRecord({
        owner: signer.pub, nodeId: "node-svc", serviceKind: "website", name: "My Site",
        title: "Demo", hostnames: ["b.example.com", "a.example.com.", "a.example.com"],
        pricing: { token: "mesh", unit: "request", priceMicros: 25 },
        capabilities: ["http.get"], webgpu: mpGpuHigh(), issuedAt: now, ttlMs: 60000,
    }, sign);
    assert.equal(website.name, "my-site");
    assert.deepEqual(website.hostnames, ["a.example.com", "b.example.com"]);
    assert.equal(website.protocol, "http");
    assert.deepEqual(website.pricing, { token: "MESH", unit: "request", priceMicros: 25 });
    assert.ok(website.webgpu.available);
    assert.ok(website.capabilities.includes("hosting.website"));
    assert.equal((await verifyServiceRecord(website, { verifySignature: telVerify, now })).ok, true);
    assert.match((await verifyServiceRecord({ ...website, title: "Changed" }, { verifySignature: telVerify, now })).error, /signature is invalid/);
    assert.match((await verifyServiceRecord(website, { verifySignature: telVerify, now: website.expiresAt })).error, /expired/);
    assert.match((await verifyServiceRecord(website, { verifySignature: telVerify, now, pinnedKeys: { "node-svc": other.pub } })).error, /pinned key/);
    await assert.rejects(() => createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "website", name: "no-host", hostnames: [], issuedAt: now }, sign), /at least one hostname/);
    await assert.rejects(() => createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "email", name: "mail", mailDomain: "node.mail.mesh", issuedAt: now }, sign), /mailbox/);

    const email = await createServiceRecord({
        owner: signer.pub, nodeId: "node-svc", serviceKind: "email", name: "mail-main",
        mailDomain: "node-svc.mail.mesh", mailbox: "alice@node-svc.mail.mesh", issuedAt: now,
    }, sign);
    assert.equal(email.protocol, "mail-store-and-forward");
    const phone = await createServiceRecord({
        owner: signer.pub, nodeId: "node-svc", serviceKind: "phone", name: "phone-main",
        phoneNumber: "+15551234567", issuedAt: now,
    }, sign);
    assert.equal(phone.protocol, "mesh-telephony");
    await assert.rejects(() => createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "phone", name: "phone-bad", issuedAt: now }, sign), /E\.164/);
    const database = await createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "database", name: "db-main", issuedAt: now }, sign);
    assert.equal(database.protocol, "docdb+v1");
    const compute = await createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "compute", name: "compute-main", issuedAt: now }, sign);
    assert.equal(compute.protocol, "wasi/webgpu");
    const storage = await createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "storage", name: "storage-main", issuedAt: now }, sign);
    assert.equal(storage.protocol, "cas/volumes");
    const relay = await createServiceRecord({ owner: signer.pub, nodeId: "node-svc", serviceKind: "relay", name: "relay-main", issuedAt: now }, sign);
    assert.equal(relay.protocol, "store-and-forward");
});

await test("marketplace .mail.mesh addresses and signed messages verify and reject tampering", async () => {
    const alice = await telKeypair();
    const bob = await telKeypair();
    const now = 1_700_000_000_000;
    assert.equal(normalizeMailAddress("  Alice@Node_One.MAIL.MESH "), "alice@node_one.mail.mesh");
    assert.deepEqual(parseMailAddress("bob+x@node-2.mail.mesh"), { address: "bob+x@node-2.mail.mesh", local: "bob+x", domain: "node-2.mail.mesh" });
    assert.throws(() => normalizeMailAddress("alice@example.com"), /mail\.mesh/);
    assert.throws(() => normalizeMailAddress("bad@@node.mail.mesh"), /local@domain/);
    assert.equal(mailboxAddress("Node One", "Inbox.User"), "inbox.user@node-one.mail.mesh");

    const message = await createMailMessage({
        id: "mail_12345678", from: "alice@node-1.mail.mesh", to: "bob@node-2.mail.mesh",
        subject: "Hello\r\nWorld", body: "Body text", sentAt: now, owner: alice.pub,
    }, (m) => telSign(alice.key, m));
    assert.equal(message.subject, "Hello World");
    const verified = await verifyMailMessage(message, {
        verifySignature: telVerify, now, expectedRecipient: "bob@node-2.mail.mesh", expectedOwner: alice.pub,
    });
    assert.equal(verified.ok, true, verified.error);
    assert.match((await verifyMailMessage({ ...message, body: "tampered" }, { verifySignature: telVerify, now })).error, /signature is invalid/);
    assert.match((await verifyMailMessage(message, { verifySignature: telVerify, now, expectedRecipient: "carol@node-2.mail.mesh" })).error, /recipient/);
    assert.match((await verifyMailMessage(message, { verifySignature: telVerify, now, expectedOwner: bob.pub })).error, /expected owner/);
    assert.match((await verifyMailMessage({ ...message, sentAt: now + 20 * 60 * 1000 }, { verifySignature: telVerify, now })).error, /future/);
    assert.equal((await verifyMailMessage(message, { verifySignature: telVerify, now, expectedOwner: alice.pub })).ok, true);

    const reply = await createMailMessage({
        id: "mail_87654321", from: "bob@node-2.mail.mesh", to: "alice@node-1.mail.mesh",
        subject: "Re: Hello", body: "Reply", sentAt: now + 1000, owner: bob.pub, inReplyTo: message.id,
    }, (m) => telSign(bob.key, m));
    assert.equal((await verifyMailMessage(reply, { verifySignature: telVerify, now: now + 1000 })).ok, true);
    assert.match((await verifyMailMessage({ ...reply, inReplyTo: "bad id!" }, { verifySignature: telVerify, now })).error, /inReplyTo/);
    await assert.rejects(() => createMailMessage({
        id: "mail_big", from: "alice@node-1.mail.mesh", to: "bob@node-2.mail.mesh",
        subject: "big", body: "x".repeat(65 * 1024), sentAt: now, owner: alice.pub,
    }, (m) => telSign(alice.key, m)), /body is too large/);
    assert.ok(mailSigningString(message).startsWith("vision-market-mail-v1\n"));
});

await test("marketplace static website helpers normalize files and resolve paths safely", () => {
    assert.equal(contentTypeForPath("/index.html"), "text/html; charset=utf-8");
    assert.equal(contentTypeForPath("app.js?v=1"), "text/javascript; charset=utf-8");
    assert.equal(contentTypeForPath("/data.json"), "application/json; charset=utf-8");
    assert.equal(contentTypeForPath("/blob.bin"), "application/octet-stream");
    assert.equal(contentTypeForPath("README"), "application/octet-stream");

    assert.equal(normalizeWebsiteFilePath("assets/./app.js"), "/assets/app.js");
    assert.throws(() => normalizeWebsiteFilePath("../secret"), /clean relative path/);
    assert.throws(() => normalizeWebsiteFilePath("/a\\b"), /unsupported characters/);
    assert.throws(() => normalizeWebsiteFilePath("/a?x=1"), /query or fragment/);
    assert.throws(() => normalizeWebsiteFilePath(""), /required/);

    const files = normalizeWebsiteFiles({
        "/index.html": "<!doctype html><h1>Hello</h1>",
        "assets/app.js": { content: "console.log('ok')" },
        "docs/": "nope",
    });
    assert.deepEqual(files.map((f) => f.path), ["/assets/app.js", "/index.html"]);
    assert.equal(files.find((f) => f.path === "/index.html").contentType, "text/html; charset=utf-8");
    assert.throws(() => normalizeWebsiteFiles([{ path: "/app.js", content: "x" }]), /requires \/index\.html/);
    assert.throws(() => normalizeWebsiteFiles([{ path: "/index.html", content: "a" }, { path: "/index.html", content: "b" }]), /duplicate/);
    assert.throws(() => normalizeWebsiteFiles([{ path: "/index.html", content: "x".repeat(256 * 1024 + 1) }]), /too large/);

    const site = { files };
    const root = resolveWebsiteRequest(site, { method: "GET", path: "/" });
    assert.equal(root.status, 200);
    assert.equal(root.file, "/index.html");
    assert.equal(root.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(root.headers["x-content-type-options"], "nosniff");
    assert.match(root.body, /Hello/);
    const head = resolveWebsiteRequest(site, { method: "HEAD", path: "/index.html" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(Number(head.headers["content-length"]), Number(root.headers["content-length"]));
    const asset = resolveWebsiteRequest(site, { method: "GET", path: "/assets/app.js?v=2" });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(resolveWebsiteRequest(site, { method: "GET", path: "/missing.html" }).status, 404);
    assert.equal(resolveWebsiteRequest(site, { method: "POST", path: "/" }).status, 405);
    assert.equal(resolveWebsiteRequest(site, { method: "POST", path: "/" }).headers.allow, "GET, HEAD");
    assert.equal(resolveWebsiteRequest(site, { method: "GET", path: "/../index.html" }).status, 400);
    assert.equal(resolveWebsiteRequest(site, { method: "GET", path: "/%2e%2e/index.html" }).status, 400);
    assert.equal(resolveWebsiteRequest(site, { method: "GET", path: "/bad%ZZ" }).status, 400);
    const nested = { files: normalizeWebsiteFiles([{ path: "/index.html", content: "root" }, { path: "/docs/index.html", content: "docs" }]) };
    assert.equal(resolveWebsiteRequest(nested, { method: "GET", path: "/docs" }).file, "/docs/index.html");
    assert.equal(resolveWebsiteRequest(nested, { method: "GET", path: "/docs/" }).file, "/docs/index.html");
});

await test("marketplace hosted docdb supports collections, CRUD, queries and stats", () => {
    let state = createDatabaseState("Main");
    assert.equal(state.name, "main");
    assert.deepEqual(databaseStats(state), { collections: {}, documents: 0, collectionCount: 0, ops: 0 });
    state = databasePut(state, "Users", "u1", { name: "Ada", role: "admin", meta: { active: true } }, 1000);
    state = databasePut(state, "users", "u2", { name: "Grace", role: "admin", meta: { active: false } }, 1001);
    state = databasePut(state, "users", "u3", { name: "Linus", role: "user", meta: { active: true } }, 1002);
    assert.equal(state.updatedAt, 1002);
    assert.equal(state.ops, 3);
    assert.deepEqual(databaseGet(state, "users", "u1"), { name: "Ada", role: "admin", meta: { active: true }, _id: "u1" });
    assert.equal(databaseGet(state, "users", "nope"), null);
    assert.equal(databaseGet(state, "missing", "u1"), null);
    assert.deepEqual(databaseQuery(state, { collection: "users" }).map((d) => d._id), ["u1", "u2", "u3"]);
    assert.deepEqual(databaseQuery(state, { collection: "users", where: { role: "admin" } }).map((d) => d._id), ["u1", "u2"]);
    assert.deepEqual(databaseQuery(state, { collection: "users", where: { "meta.active": true } }).map((d) => d._id), ["u1", "u3"]);
    assert.deepEqual(databaseQuery(state, { collection: "users", where: { role: "admin" }, limit: 1 }).map((d) => d._id), ["u1"]);
    assert.deepEqual(databaseQuery(state, { collection: "nope" }), []);
    const updated = databasePut(state, "users", "u1", { name: "Ada Lovelace", role: "admin", meta: { active: true } }, 1003);
    assert.equal(updated.ops, 4);
    assert.equal(databaseGet(updated, "users", "u1").name, "Ada Lovelace");
    assert.equal(Object.keys(updated.collections.users).length, 3);
    const deleted = databaseDelete(updated, "users", "u2", 1004);
    assert.equal(deleted.deleted, true);
    assert.equal(databaseGet(deleted.state, "users", "u2"), null);
    assert.equal(databaseDelete(deleted.state, "users", "u2").deleted, false);
    const removedOne = databaseDelete(deleted.state, "users", "u1");
    const emptied = databaseDelete(removedOne.state, "users", "u3");
    assert.equal(emptied.deleted, true);
    assert.equal(emptied.state.collections.users, undefined);
    assert.deepEqual(databaseStats(updated), { collections: { users: 3 }, documents: 3, collectionCount: 1, ops: 4 });
    assert.throws(() => databasePut(state, "Bad Name", "u1", {}), /collection name/);
    assert.throws(() => databasePut(state, "users", "bad id!", {}), /document id/);
    assert.throws(() => databasePut(state, "users", "u9", []), /JSON object/);
    assert.throws(() => databasePut(state, "users", "u9", { blob: "x".repeat(70 * 1024) }), /exceeds/);
    const original = databaseGet(state, "users", "u1");
    original.name = "mutated outside";
    assert.equal(databaseGet(state, "users", "u1").name, "Ada");
});

await test("marketplace wrapper accrues tab-open time into a verified signed availability chain", async () => {
    resetFeatureState();
    resetMpTransport();
    const st = ensureMarketplaceState();
    assert.equal(st.enabled, true);
    const t0 = 1_710_000_000_000;
    const started = startMarketplaceTab({ nowMs: t0 });
    assert.equal(started.active, true);
    assert.equal(st.tab.lastTickMs, t0);
    const t1 = t0 + TAB_HEARTBEAT_INTERVAL_MS;
    const h1 = await heartbeatMarketplaceTab(t1);
    assert.equal(h1.creditedMs, TAB_HEARTBEAT_INTERVAL_MS);
    assert.equal(h1.earnedMicros, TAB_HEARTBEAT_INTERVAL_MS * TAB_MICROS_PER_MS);
    assert.ok(h1.receipt);
    assert.equal(st.availability.receipts.length, 1);
    assert.equal(st.tab.tabOpenMs, TAB_HEARTBEAT_INTERVAL_MS);
    assert.equal(st.tab.ticks, 1);
    const t2 = t1 + 20_000;
    const h2 = await heartbeatMarketplaceTab(t2);
    assert.equal(h2.creditedMs, 20_000);
    assert.equal(st.availability.receipts.length, 2);
    assert.equal(st.tab.tabOpenMs, TAB_HEARTBEAT_INTERVAL_MS + 20_000);
    assert.equal(st.availability.receipts[1].seq, 2);
    assert.equal(st.availability.receipts[1].prev, await exchangeHash(availabilitySigningString(st.availability.receipts[0])));
    let verified = await verifyAvailabilityChainLocal({ now: t2 });
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.length, 2);

    const t3 = t2 + TAB_MAX_GAP_MS + 10_000;
    const gap = await heartbeatMarketplaceTab(t3);
    assert.equal(gap.missed, true);
    assert.equal(gap.creditedMs, 0);
    assert.equal(st.availability.receipts.length, 2);
    assert.equal(st.tab.gapMissedMs, 1);
    assert.equal(st.tab.tabOpenMs, TAB_HEARTBEAT_INTERVAL_MS + 20_000);
    assert.equal(st.tab.lastTickMs, t3);

    const t4 = t3 + 5_000;
    const h3 = await heartbeatMarketplaceTab(t4);
    assert.equal(h3.creditedMs, 5_000);
    assert.equal(st.availability.receipts.length, 3);
    assert.equal(st.availability.receipts[2].seq, 3);
    assert.equal(st.availability.receipts[2].fromMs, t3);
    assert.equal(st.availability.receipts[2].toMs, t4);
    assert.equal(st.availability.receipts[2].prev, await exchangeHash(availabilitySigningString(st.availability.receipts[1])));
    verified = await verifyAvailabilityChainLocal({ now: t4 });
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.length, 3);
    assert.equal(verified.totalCreditedMs, TAB_HEARTBEAT_INTERVAL_MS + 25_000);

    const back = await heartbeatMarketplaceTab(t4 - 5_000);
    assert.equal(back.creditedMs, 0);
    assert.equal(back.clockBackwards, true);
    assert.equal(st.tab.lastTickMs, t4);
    assert.equal(st.availability.receipts.length, 3);

    const tampered = st.availability.receipts.slice();
    tampered[1] = { ...tampered[1], creditedMs: 1 };
    const bad = await verifyAvailabilityChain(tampered, { verifySignature: verifyDeviceSignature, hashHex: (t) => exchangeHash(t), now: t4 });
    assert.equal(bad.ok, false);

    stopMarketplaceTab();
    const stopped = await heartbeatMarketplaceTab(t4 + 1000);
    assert.equal(stopped.skipped, true);
    assert.equal(st.availability.receipts.length, 3);
    assert.equal(st.tab.active, false);
    const summary = marketplaceSummary();
    assert.equal(summary.receipts, 3);
    assert.equal(summary.availabilityVerified, true);
});

await test("marketplace wrapper joins arbitrary browser hardware in real mode and attests it", async () => {
    resetFeatureState();
    resetMpTransport();
    assert.equal(S.clusterSource, "real");
    const before = S.nodes.length;
    const gpu = mpGpuHigh();
    const joined = await joinHardware({
        name: "edge-box",
        platform: "linux", os: "Linux", arch: "ARM64", deviceClass: "desktop",
        cpuCores: 8, memoryGb: 16, storageGb: 256, touchPoints: 3,
        buses: { usb: true, bluetooth: true, nfc: false },
        webgpu: gpu, webgl: true, attest: false,
    });
    assert.equal(S.nodes.length, before + 1);
    assert.equal(joined.node.name, "edge-box");
    assert.equal(joined.node.id, "node-edge-box");
    assert.equal(joined.node.status, "Ready");
    assert.equal(joined.node.roles.includes("worker"), true);
    assert.equal(joined.node.labels["lenslite.io/marketplace"], "true");
    assert.equal(joined.node.labels["lenslite.io/webgpu"], "true");
    assert.equal(joined.node.labels["lenslite.io/webgpu-tier"], "high");
    assert.equal(joined.node.labels["lenslite.io/device-class"], "desktop");
    assert.equal(joined.node.capacity["lenslite.io/webgpu"], "1");
    assert.equal(joined.node.marketplace.source, "browser");
    assert.equal(joined.node.marketplace.webgpu.available, true);
    assert.equal(joined.claims.os, "linux");
    assert.equal(joined.claims.arch, "arm64");
    assert.equal(joined.claims.cpuCores, 8);
    assert.equal(joined.claims.touchPoints, 3);
    assert.equal(joined.claims.buses.usb, true);
    assert.equal(joined.claims.gpuBackend, "webgpu");
    assert.ok(joined.claims.capabilities.includes("hardware.usb"));
    assert.ok(joined.claims.capabilities.includes("hardware.bluetooth"));
    assert.ok(joined.claims.capabilities.includes("compute.webgpu"));
    assert.equal(S.clusterSource, "real");
    const st = ensureMarketplaceState();
    assert.equal(st.hardware.joined, true);
    assert.equal(st.hardware.nodeName, "edge-box");
    assert.equal(st.hardware.attestationDigest, "");
    assert.equal(st.hardware.profile.cpuCores, 8);
    assert.ok(S.nodes.some((n) => n.name === "lens-control-1"), "existing nodes remain");

    const att = await attestHardware({ nodeId: joined.node.id, ttlMs: 60_000 });
    assert.equal(att.ok, true);
    assert.equal(att.record.evidence.kind, "device-key");
    assert.equal(att.record.nodeId, "node-edge-box");
    assert.equal(att.claims.cpuCores, 8);
    assert.match(att.digest, /^[a-f0-9]{64}$/);
    assert.equal(st.attestation.verified, true);
    assert.equal(st.hardware.attestationDigest, att.digest);
    assert.equal(joined.node.labels["lenslite.io/attested"], "true");
    assert.equal(joined.node.labels["lenslite.io/attestation-evidence"], "device-key");
    assert.equal(joined.node.marketplace.attestationDigest, att.digest);
    assert.equal((await verifyLocalAttestation({ now: Date.now() })).ok, true);

    const tampered = JSON.parse(JSON.stringify(st.attestation.record));
    tampered.claims.cpuCores = 64;
    const tamperedResult = await verifyLocalAttestation({ record: tampered, now: Date.now() });
    assert.equal(tamperedResult.ok, false);
    assert.match(tamperedResult.error, /signature is invalid/);
    assert.equal((await attestHardware({ nodeId: joined.node.id, ttlMs: 60_000 })).ok, true);

    const platform = await attestHardware({
        nodeId: joined.node.id,
        evidence: { kind: "platform-authenticator", credentialId: "webauthn-cred-1", platform: "linux" },
        verifyEvidence: async (evidence) => evidence.credentialId === "webauthn-cred-1",
    });
    assert.equal(platform.record.evidence.kind, "platform-authenticator");
    await assert.rejects(() => attestHardware({
        nodeId: joined.node.id,
        evidence: { kind: "platform-authenticator", credentialId: "webauthn-cred-1" },
        verifyEvidence: async () => ({ ok: false }),
    }), /evidence verification failed/);
    const challenge = beginAttestation({ nodeId: joined.node.id, nowMs: Date.now() });
    assert.equal(validateAttestationChallenge(challenge), "");
    const bound = await attestHardware({ nodeId: joined.node.id, challenge });
    assert.equal(bound.record.nonce, challenge.nonce);
    assert.equal((await attestHardware({ nodeId: "node-edge-box", attest: false })) === undefined, false);
});

await test("marketplace wrapper detects WebGPU, plans compute and reports explicit CPU fallback", async () => {
    resetFeatureState();
    resetMpTransport();
    const st = ensureMarketplaceState();
    const gpu = mpGpuHigh();
    const detected = await detectWebGPU({ adapter: gpu });
    assert.equal(detected.adapter.available, true);
    assert.equal(detected.summary.tier, "high");
    assert.equal(detected.selected.backend, "webgpu");
    assert.equal(st.webgpu.adapter.available, true);
    assert.equal(st.webgpu.summary.tier, "high");
    assert.ok(st.webgpu.detectedAt > 0);

    const missingFeature = selectLocalComputeBackend({ requiredFeatures: ["timestamp-query", "subgroups"] });
    assert.equal(missingFeature.backend, "cpu-fallback");
    assert.match(missingFeature.reason, /missing feature/);
    const chosen = selectLocalComputeBackend({ requiredFeatures: ["timestamp-query"] });
    assert.equal(chosen.backend, "webgpu");

    const fallbackJob = await runComputeJob({ a: [1, 2, 3], b: [4, 5, 6] });
    assert.equal(fallbackJob.backend, "cpu-fallback");
    assert.equal(fallbackJob.fallback, true);
    assert.match(fallbackJob.reason, /WebGPU compute failed/);
    assert.deepEqual(fallbackJob.result, [5, 7, 9]);
    assert.equal(st.compute.jobs.length, 1);
    assert.equal(st.compute.lastResult.fallback, true);

    await detectWebGPU({ adapter: { available: false, reason: "no adapter for test" } });
    assert.equal(st.webgpu.adapter.available, false);
    const cpuJob = await runComputeJob({ a: [2, 3], addend: 5 });
    assert.equal(cpuJob.backend, "cpu-fallback");
    assert.equal(cpuJob.fallback, true);
    assert.equal(cpuJob.reason, "no adapter for test");
    assert.deepEqual(cpuJob.result, [7, 8]);
    assert.equal(cpuJob.dispatchGroups, 1);
    await assert.rejects(() => runComputeJob({ a: [1, 2], b: [1] }), /same length/);
    await assert.rejects(() => runComputeJob({ a: [1], addend: "nope" }), /finite/);

    const probed = await probeHardware({
        host: { platform: "linux", os: "linux", arch: "amd64", cores: 4, memGb: 8, storageGb: 64, touch: 0 },
        webgpu: { available: false, reason: "blocked" }, webgl: true,
        buses: { usb: true, bluetooth: false }, detectWebGPU: false, persistWebGPU: false,
    });
    assert.equal(probed.webgpu.available, false);
    assert.equal(probed.claims.gpuBackend, "webgl");
    assert.equal(probed.claims.buses.usb, true);
    assert.equal(probed.claims.capabilities.includes("webgpu"), false);
    assert.equal(probed.claims.capabilities.includes("hardware.usb"), true);
    const noGpu = await detectWebGPU({ adapter: { available: false, reason: "blocked" } });
    assert.equal(noGpu.selected.backend, "cpu-fallback");
    assert.match(noGpu.selected.reason, /blocked/);
});

await test("marketplace wrapper hosts websites through Gateway HTTPRoute and the internal backend hook", async () => {
    resetFeatureState();
    resetMpTransport();
    registerMarketplaceGatewayHandler();
    const site = await hostWebsite({
        name: "demo", namespace: "default",
        hostnames: ["Demo.Example.com."], title: "Demo site",
        files: [
            { path: "/index.html", content: "<!doctype html><h1>Marketplace</h1>" },
            { path: "/assets/app.js", content: "console.log('site')" },
        ],
        pricing: { token: "MESH", unit: "request", priceMicros: 10 },
    });
    assert.equal(site.name, "demo");
    assert.equal(site.serviceName, "site-demo");
    assert.equal(site.gatewayName, "marketplace-gateway");
    assert.deepEqual(site.hostnames, ["demo.example.com"]);
    assert.equal(site.files.length, 2);
    assert.equal(S.deployments.some((d) => d.name === "site-demo" && d.id === "mp-dep-default-site-demo"), true);
    assert.equal(S.pods.some((p) => p.name === "site-demo-mp-1" && p.status === "Running"), true);
    assert.equal(S.services.some((s) => s.name === "site-demo" && s.ns === "default"), true);
    const gw = S.gateways.find((g) => g.name === "marketplace-gateway");
    assert.ok(gw);
    assert.equal(gw.status.conditions.find((c) => c.type === "Programmed").status, "True");
    const route = S.httpRoutes.find((r) => r.name === "mp-site-demo");
    assert.ok(route);
    assert.equal(route.hostnames[0], "demo.example.com");
    assert.equal(route.rules[0].backendRefs[0].name, "site-demo");
    const serviceRecord = ensureMarketplaceState().services.find((s) => s.name === "site-demo");
    assert.equal(serviceRecord.kind, "service");
    assert.equal(serviceRecord.serviceKind, "website");
    assert.equal(serviceRecord.protocol, "http");
    assert.equal(await verifyServiceRecord(serviceRecord, { verifySignature: verifyDeviceSignature, now: Date.now() }).then((r) => r.ok), true);

    const decision = resolveMarketplaceRequest({ host: "demo.example.com", path: "/", method: "GET", headers: {} });
    assert.equal(decision.matched, true);
    assert.equal(decision.kind, "http");
    assert.equal(decision.service.name, "site-demo");
    const rootRes = await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/", method: "GET", headers: {} });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(rootRes.headers["x-lenslite-marketplace"], "website");
    assert.equal(rootRes.headers["x-content-type-options"], "nosniff");
    assert.match(rootRes.body, /Marketplace/);
    const assetRes = await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/assets/app.js?v=1", method: "GET", headers: {} });
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers["content-type"], "text/javascript; charset=utf-8");
    assert.match(assetRes.body, /console\.log/);
    const headRes = await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/index.html", method: "HEAD", headers: {} });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, "");
    assert.equal((await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/nope.html", method: "GET", headers: {} })).status, 404);
    assert.equal((await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/", method: "POST", headers: {} })).status, 405);
    assert.equal((await dispatchMarketplaceRequest({ host: "unknown.example.com", path: "/", method: "GET", headers: {} })).status, 404);
    assert.equal(await marketplaceInternalFetch("/__svc/default/other/", { method: "GET" }, null), null);
    assert.equal(await marketplaceInternalFetch("/not-a-service-path", { method: "GET" }, null), null);

    await assert.rejects(() => hostWebsite({ name: "nohost", namespace: "default", files: [{ path: "/index.html", content: "x" }] }), /hostname/);
    await assert.rejects(() => hostWebsite({ name: "bad", namespace: "BAD NAME", hostnames: ["x.example.com"], files: [{ path: "/index.html", content: "x" }] }), /namespace/);
    assert.equal(await removeWebsite("demo", "default"), true);
    assert.equal(S.httpRoutes.some((r) => r.name === "mp-site-demo"), false);
    assert.equal(S.services.some((s) => s.name === "site-demo"), false);
    assert.equal((await dispatchMarketplaceRequest({ host: "demo.example.com", path: "/", method: "GET", headers: {} })).status, 404);
    assert.equal(await removeWebsite("demo", "default"), false);
});

await test("marketplace wrapper hosts .mail.mesh mailboxes, delivers locally and relays signed mail", async () => {
    resetFeatureState();
    const published = [];
    resetMpTransport({ publish: async (record) => { published.push(record); return { ok: true }; } });
    const aliceBox = await hostEmail({ localPart: "alice" });
    const bobBox = await hostEmail({ localPart: "bob" });
    assert.match(aliceBox.address, /^alice@.+\.mail\.mesh$/);
    assert.match(bobBox.address, /^bob@.+\.mail\.mesh$/);
    assert.equal(aliceBox.domain, bobBox.domain);
    assert.equal(aliceBox.service.serviceKind, "email");
    assert.equal(aliceBox.service.protocol, "mail-store-and-forward");
    assert.equal(aliceBox.service.mailbox, aliceBox.address);
    assert.equal(aliceBox.service.mailDomain, aliceBox.domain);
    const st = ensureMarketplaceState();
    assert.ok(st.mail.addresses.includes(aliceBox.address));
    assert.ok(st.mail.addresses.includes(bobBox.address));
    assert.ok(st.services.some((s) => s.serviceKind === "email"));

    const sent = await sendMailMessage({
        from: aliceBox.address, to: bobBox.address, subject: "Hi Bob", body: "Hello from Alice",
    });
    assert.equal(sent.deliveredLocally, true);
    assert.equal(sent.message.from, aliceBox.address);
    assert.equal(sent.message.to, bobBox.address);
    assert.equal((await verifyMailMessage(sent.message, { verifySignature: verifyDeviceSignature, now: Date.now() })).ok, true);
    assert.equal(st.mail.sent.length, 1);
    assert.equal(st.mail.inbox.length, 1);
    assert.equal(st.mail.inbox[0].id, sent.message.id);
    assert.equal(st.mail.inbox[0].subject, "Hi Bob");

    const external = await sendMailMessage({
        from: bobBox.address, to: "carol@peer-one.mail.mesh", subject: "External", body: "Outbound",
    });
    assert.equal(external.deliveredLocally, false);
    assert.equal(st.mail.sent.length, 2);
    assert.equal(published.some((r) => r && r.kind === "mail" && r.id === external.message.id), true);

    const peer = await telKeypair();
    const incoming = await createMailMessage({
        id: "mail_peer_in_1", from: "carol@peer-one.mail.mesh", to: aliceBox.address,
        subject: "From peer", body: "Signed peer mail", sentAt: Date.now(), owner: peer.pub,
    }, (m) => telSign(peer.key, m));
    const delivered = await deliverMailMessage(incoming, { expectedRecipient: aliceBox.address });
    assert.equal(delivered.ok, true, delivered.error);
    assert.equal(delivered.delivered, true);
    assert.equal(delivered.duplicate, false);
    const duplicate = await deliverMailMessage(incoming, { expectedRecipient: aliceBox.address });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(st.mail.inbox.filter((m) => m.id === incoming.id).length, 1);

    const tampered = { ...incoming, id: "mail_peer_bad_1", body: "tampered" };
    const rejected = await deliverMailMessage(tampered, { expectedRecipient: aliceBox.address });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /signature is invalid/);
    const notLocal = await createMailMessage({
        id: "mail_peer_other_1", from: "carol@peer-one.mail.mesh", to: "someone@peer-one.mail.mesh",
        subject: "Other", body: "not ours", sentAt: Date.now(), owner: peer.pub,
    }, (m) => telSign(peer.key, m));
    const ignored = await deliverMailMessage(notLocal);
    assert.equal(ignored.ok, true);
    assert.equal(ignored.delivered, false);
    const trusted = await handleMarketplacePeerFrame({ frame: notLocal });
    assert.equal(trusted.ok, true);
    assert.equal(trusted.delivered, false);
    const verified = await verifyMailbox({ now: Date.now() });
    assert.equal(verified.ok, true, JSON.stringify(verified.errors));
    assert.equal(verified.inbox, 2);
    assert.equal(verified.sent, 2);
    await assert.rejects(() => sendMailMessage({ from: aliceBox.address, to: "not-an-address", subject: "x", body: "y" }), /mail address/);
});

await test("marketplace wrapper hosts phone allocation and persisted document databases", async () => {
    resetFeatureState();
    resetMpTransport();
    let allocateInput = null;
    const phone = await hostPhone({
        number: "+15551234567", capabilities: ["voice"], ttl: 600, routes: [{ nodeId: "node-phone" }],
        allocate: async (input) => {
            allocateInput = input;
            return {
                number: "+15551234567",
                allocation: { number: "+15551234567", providerId: "prov-1", expiresAt: Date.now() + 600_000, capabilities: ["voice"] },
                record: { number: "+15551234567" },
            };
        },
    });
    assert.equal(phone.number, "+15551234567");
    assert.equal(allocateInput.number, "+15551234567");
    assert.deepEqual(allocateInput.capabilities, ["voice"]);
    assert.equal(allocateInput.ttl, 600);
    assert.equal(phone.service.serviceKind, "phone");
    assert.equal(phone.service.protocol, "mesh-telephony");
    assert.equal(phone.service.phoneNumber, "+15551234567");
    assert.deepEqual(phone.allocationRecord, { number: "+15551234567" });
    await assert.rejects(() => hostPhone({ allocate: async () => ({}) }), /did not allocate/);

    const st = ensureMarketplaceState();
    const db = await hostDatabase({ name: "main", title: "Main DB", pricing: { token: "MESH", unit: "month", priceMicros: 5000 } });
    assert.equal(db.name, "main");
    assert.equal(db.serviceName, "db-main");
    assert.equal(db.service.serviceKind, "database");
    assert.equal(db.service.protocol, "docdb+v1");
    assert.equal(st.databases.length, 1);
    assert.deepEqual(databaseStateSummary("main"), { collections: {}, documents: 0, collectionCount: 0, ops: 0 });

    const put = databasePutDoc("main", "users", "u1", { name: "Ada", role: "admin", tags: ["math"] });
    assert.deepEqual(put, { name: "Ada", role: "admin", tags: ["math"], _id: "u1" });
    databasePutDoc("db-main", "users", "u2", { name: "Grace", role: "admin", tags: ["compiler"] });
    assert.equal(databaseGetDoc("main", "users", "u1").name, "Ada");
    assert.equal(databaseGetDoc("missing", "users", "u1"), null);
    assert.deepEqual(queryDatabase("main", { collection: "users", where: { role: "admin" } }).map((d) => d._id), ["u1", "u2"]);
    assert.deepEqual(queryDatabase("missing", { collection: "users" }), []);
    assert.deepEqual(databaseStatsFor("main"), { collections: { users: 2 }, documents: 2, collectionCount: 1, ops: 2 });
    assert.equal(databaseDeleteDoc("main", "users", "u2"), true);
    assert.equal(databaseDeleteDoc("main", "users", "u2"), false);
    assert.equal(databaseStatsFor("main").documents, 1);
    assert.throws(() => databasePutDoc("missing", "users", "u1", {}), /not found/);
    assert.throws(() => databasePutDoc("main", "bad name", "u1", {}), /collection name/);
    assert.throws(() => databasePutDoc("main", "users", "u1", { blob: "x".repeat(70 * 1024) }), /exceeds/);

    const serialized = serializeMarketplaceState(S.marketplace);
    const roundTrip = JSON.parse(JSON.stringify(serialized));
    assert.equal(roundTrip.databases.length, 1);
    const hydrated = hydrateMarketplaceState(roundTrip);
    assert.equal(hydrated.databases.length, 1);
    assert.equal(hydrated.databases[0].name, "main");
    assert.deepEqual(hydrated.databases[0].state.collections.users.u1, { name: "Ada", role: "admin", tags: ["math"], _id: "u1" });
    assert.equal(hydrated.services.some((s) => s.serviceKind === "phone"), true);
    assert.equal(hydrated.services.some((s) => s.serviceKind === "database"), true);
    assert.equal(hydrated.tab.active, false, "restored tabs do not silently resume earning");
    assert.equal(hydrated.availability.receipts.length, 0);
    assert.equal(hydrated.mail.addresses.length, 0);
    assert.ok(hydrated.phones === undefined);
    const summary = marketplaceSummary();
    assert.equal(summary.databases, 1);
    assert.equal(summary.services >= 2, true);
});

function databaseStateSummary(name) {
    return databaseStatsFor(name);
}

await test("marketplace wrapper relays and verifies peer services, attestations, receipts and mail", async () => {
    resetFeatureState();
    const published = [];
    const fetched = [];
    resetMpTransport({
        publish: async (record) => { published.push(record); return { ok: true }; },
        query: async () => ({ records: fetched }),
    });
    const peer = await telKeypair();
    const other = await telKeypair();
    const now = Date.now();
    const gpu = mpGpuHigh();
    const claims = normalizeAttestationClaims({
        platform: "linux", os: "linux", arch: "amd64", cpuCores: 4, memoryGb: 8, storageGb: 64,
        deviceClass: "desktop", webgpu: gpu, buses: { usb: true }, capabilities: ["compute.webgpu", "hardware.usb"],
    });
    const service = await createServiceRecord({
        owner: peer.pub, nodeId: "peer-node", serviceKind: "compute", name: "peer-gpu",
        title: "Peer GPU", protocol: "wasi/webgpu", pricing: { token: "MESH", unit: "job", priceMicros: 100 },
        webgpu: gpu, issuedAt: now, ttlMs: 60_000,
    }, (m) => telSign(peer.key, m));
    const attestation = await createAttestationRecord({
        owner: peer.pub, nodeId: "peer-node", nonce: "peer-nonce-12345", purpose: "marketplace",
        claims, issuedAt: now, ttlMs: 60_000,
    }, (m) => telSign(peer.key, m));
    const receipt = await createAvailabilityReceipt({
        owner: peer.pub, nodeId: "peer-node", sessionId: "peer-sess", seq: 1,
        fromMs: now - 5000, toMs: now, roles: ["worker"], services: ["peer-gpu"], issuedAt: now,
    }, (m) => telSign(peer.key, m));
    const badReceipt = JSON.parse(JSON.stringify(receipt));
    badReceipt.creditedMs = 123456;

    let res = await handleMarketplacePeerFrame({ frame: service, now });
    assert.equal(res.ok, true, res.error);
    let st = ensureMarketplaceState();
    assert.equal(st.peerServices.length, 1);
    assert.equal(st.peerServices[0].name, "peer-gpu");
    res = await handleMarketplacePeerFrame({ frame: service, now });
    assert.equal(res.ok, true);
    assert.equal(st.peerServices.length, 1);
    res = await handleMarketplacePeerFrame({ frame: { ...service, title: "Evil" }, now });
    assert.equal(res.ok, false);
    assert.match(res.error, /signature is invalid/);
    assert.equal(st.peerServices.length, 1);

    res = await handleMarketplacePeerFrame({ frame: attestation, now });
    assert.equal(res.ok, true, res.error);
    assert.equal(st.peerAttestations.length, 1);
    assert.equal(st.peerAttestations[0].owner, peer.pub);
    res = await handleMarketplacePeerFrame({ frame: { ...attestation, claims: { ...claims, cpuCores: 1024 } }, now });
    assert.equal(res.ok, false);
    res = await handleMarketplacePeerFrame({ frame: attestation, now, expectedOwner: other.pub });
    assert.equal(res.ok, false);
    assert.equal(st.peerAttestations.length, 1);

    res = await handleMarketplacePeerFrame({ frame: receipt, now });
    assert.equal(res.ok, true, res.error);
    assert.equal(st.peerAvailability.length, 1);
    res = await handleMarketplacePeerFrame({ frame: badReceipt, now });
    assert.equal(res.ok, false);
    res = await handleMarketplacePeerFrame({ frame: receipt, now, expectedNodeId: "other-node" });
    assert.equal(res.ok, false);
    assert.equal(st.peerAvailability.length, 1);

    res = await handleMarketplacePeerFrame({ frame: { kind: "nonsense" } });
    assert.equal(res.ok, false);
    res = await handleMarketplacePeerFrame(null);
    assert.equal(res.ok, false);

    const localBox = await hostEmail({ localPart: "relaybox" });
    const peerMail = await createMailMessage({
        id: "mail_relay_1", from: "peer@peer-node.mail.mesh", to: localBox.address,
        subject: "Relayed", body: "Hello relay", sentAt: now, owner: peer.pub,
    }, (m) => telSign(peer.key, m));
    res = await handleMarketplacePeerFrame({ frame: peerMail, now: now + 1000 });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.delivered, true);
    assert.equal(st.mail.inbox.length, 1);

    fetched.push(service, attestation, receipt, peerMail);
    const refreshed = await refreshMarketplaceRecords({ limit: 10 });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.records, 4);
    assert.ok(refreshed.accepted >= 4);
    assert.equal(st.peerServices.length, 1);
    assert.equal(st.peerAttestations.length, 1);
    assert.equal(st.peerAvailability.length, 1);

    const pub = await publishMarketplaceService({ serviceKind: "relay", name: "my-relay", title: "Relay", protocol: "store-and-forward" });
    assert.equal(pub.serviceKind, "relay");
    assert.ok(published.some((r) => r.kind === "service" && r.name === "my-relay"));
    assert.equal(st.services.some((s) => s.name === "my-relay"), true);

    resetMpTransport({ query: null });
    const unavailable = await refreshMarketplaceRecords();
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.error, /not available/);

    const summary = marketplaceSummary();
    assert.equal(summary.peerServices, 1);
    assert.equal(summary.mailboxes >= 1, true);
    assert.equal(summary.inbox, 1);
});

await test("marketplace is wired into store, app boot, transport, gateway relay and Exchange UI", () => {
    const coreSrc = readSource("console/src/lib/marketplace-core.js");
    const mpSrc = readSource("console/src/lib/marketplace.js");
    const storeSrc = readSource("console/src/lib/store.js");
    const torSrc = readSource("console/src/lib/tor-mesh.js");
    const gatewaySrc = readSource("mesh-gateway/gateway.mjs");
    const appSrc = readSource("console/src/App.jsx");
    const viewSrc = readSource("console/src/views/Exchange.jsx");
    const readme = readSource("README.md");

    assert.match(coreSrc, /export function normalizeWebGPUAdapter/);
    assert.match(coreSrc, /export function selectComputeBackend/);
    assert.match(coreSrc, /export function planWebGPUCompute/);
    assert.match(coreSrc, /export function accrueTabTime/);
    assert.match(coreSrc, /export async function verifyAvailabilityChain/);
    assert.match(coreSrc, /export function createAttestationChallenge/);
    assert.match(coreSrc, /export async function verifyAttestation/);
    assert.match(coreSrc, /export async function createServiceRecord/);
    assert.match(coreSrc, /export function resolveWebsiteRequest/);
    assert.match(coreSrc, /export async function createMailMessage/);
    assert.match(coreSrc, /export function databasePut/);
    assert.match(coreSrc, /MAIL_DOMAIN_SUFFIX = "\.mail\.mesh"/);
    assert.match(coreSrc, /docdb\+v1/);

    assert.match(mpSrc, /export async function heartbeatMarketplaceTab/);
    assert.match(mpSrc, /export async function joinHardware/);
    assert.match(mpSrc, /export async function attestHardware/);
    assert.match(mpSrc, /export async function hostWebsite/);
    assert.match(mpSrc, /export async function hostEmail/);
    assert.match(mpSrc, /export async function hostPhone/);
    assert.match(mpSrc, /export async function hostDatabase/);
    assert.match(mpSrc, /setGatewayInternalHandler\(marketplaceInternalFetch\)/);
    assert.match(mpSrc, /dispatchGatewayRequest/);
    assert.match(mpSrc, /import \{ allocatePhoneNumber \} from "\.\/mesh-telephony"/);
    assert.match(mpSrc, /handleMarketplacePeerFrame/);
    assert.match(mpSrc, /Date\.now\(\)/);
    assert.match(mpSrc, /export function setMarketplaceTransport/);
    assert.match(mpSrc, /export async function initMarketplace/);

    assert.match(storeSrc, /marketplace: emptyMarketplaceState\(\)/);
    assert.match(storeSrc, /export function serializeMarketplaceState/);
    assert.match(storeSrc, /export function hydrateMarketplaceState/);
    assert.match(storeSrc, /marketplace: serializeMarketplaceState\(S\.marketplace\)/);
    assert.match(storeSrc, /S\.marketplace = hydrateMarketplaceState\(data\.marketplace\)/);

    assert.match(torSrc, /setMarketplaceTransport/);
    assert.match(torSrc, /handleMarketplacePeerFrame/);
    assert.match(torSrc, /type: "marketplace-publish"/);
    assert.match(torSrc, /type: "marketplace-query"/);

    assert.match(gatewaySrc, /async function handleMarketplaceMessage/);
    assert.match(gatewaySrc, /msg\.type === "marketplace-publish"/);
    assert.match(gatewaySrc, /msg\.type === "marketplace-query"/);
    assert.match(gatewaySrc, /const marketplaceRecords = \{/);
    assert.match(gatewaySrc, /type: "marketplace-query-response"/);
    assert.match(gatewaySrc, /msg\.type === "marketplace-publish" \|\| msg\.type === "marketplace-query"/);

    assert.match(appSrc, /initMarketplace/);
    assert.match(viewSrc, /tab\(\) === "marketplace"/);
    assert.match(viewSrc, /Marketplace hosting/);
    assert.match(viewSrc, /Tab-open earning/);
    assert.match(viewSrc, /Join this hardware/);
    assert.match(viewSrc, /Host website/);
    assert.match(viewSrc, /Host mailbox/);
    assert.match(viewSrc, /Host phone/);
    assert.match(viewSrc, /Host database/);
    assert.match(viewSrc, /WebGPU/);

    assert.match(readme, /marketplace/i);
    assert.match(readme, /browser-native/i);
    assert.match(readme, /WebGPU/);
    assert.match(readme, /attestation/i);
});


await runCrosschainTests({ test, assert, readSource });
}
catch (error) {
    console.log("FAIL  cross-chain suite crashed: " + (error && error.stack ? error.stack : String(error)));
    throw error;
}
}
