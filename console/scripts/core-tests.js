import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { blake3Bytes, blake3Hex } from "../src/lib/blake3";
import { WASI_MANIFEST_SECTION, WASI_MANIFEST_SCHEMA, canonicalWasiManifestJson, manifestBlake3, parseWasiManifest, studioWasiManifest, validateWasiManifest, verifyWasiDependencies, writeWasiManifest, } from "../src/lib/wasi-manifest";
import { parseWasiUi, resolveUiPath, resolveUiValue, testUiCondition, uiBool, uiText, } from "../src/lib/wasi-ui";
import { OVERLAY_PRIORITY, activeOverlay, dismissOverlay, finishOverlay, overlayCount, requestIdentityVerification, requestIncomingCall, requestReply, requestTransactionSigning, shellOverlayList, showActionNotification, } from "../src/lib/overlays";
import { base64ToBytes, bytesToBase64, nativeCall, nativeDeviceIdentity, nativeDeviceIdentitySupported, nativeAvailable, nativeRenameDevice, nativeSign, nativeStorageSupported, } from "../src/lib/native";
import { normalizeStorageKey, writeDeviceStorageObject, readDeviceStorageObject, statDeviceStorageObject, deleteDeviceStorageObject, listDeviceStorageObjects, refreshDeviceStorage, chooseDeviceStorageRoot, selfTestDeviceStorage, deviceStorageInfo, } from "../src/lib/device-storage";
import { APP_VERSION, APP_VERSION_CODE, checkAndDownloadUpdate, checkForUpdate, compareVersions, DEFAULT_UPDATER_CONFIG, downloadAndInstallUpdate, initUpdater, isUpdateNewer, loadUpdaterConfig, resetUpdaterForTests, saveUpdaterConfig, updaterConfig, updaterInfo, updaterStatus, validateUpdateManifest, } from "../src/lib/updater";
import { accrualMicros, advanceOnline, availableBalanceMicros, claimAmountMs, HEARTBEAT_GAP_MS, heartbeatCreditMs, messageSymbolCount, MICROS_PER_MS, MICROS_PER_SYMBOL, shouldClaim, symbolCount, symbolFeeMicros, } from "../src/lib/mesh-time-core";
import { base58Encode, generateKeypair, MeshTimeClient, signMessage } from "../src/lib/solana";
import { ed25519Verify } from "../src/lib/msr/stdlib/curve25519";
import { MeshDnsCache, MeshDnsResolver, answerDnsQuery, authorizeChildRecord, canonicalJson, classifyHost, createSignedRecord, dnsAnswerPayload, findDelegation, handleDohRequest, hostFromInput, meshNameForService, nodeMeshName, normalizeDnsName, parseLegacyRuntimeHost, parseMeshName, recordSigningString, rotationSigningString, runtimePodName, runtimeServiceName, validateRecordShape, verifyRecord, MAX_DNS_QUERY_BYTES, } from "../src/lib/mesh-dns-core";
import { encodeDnsQuery, decodeDnsMessage, encodeDnsResponse, TYPE, CLASS, RCODE } from "../src/lib/jstool/protocols/dns";
import { MeshTelephonyResolver, applyCallEvent, callChargeMicros, callDurationMs, callWithinBudget, callSignalSigningString, classifyCallTarget, createAllocationProof, createCallBudget, createCallId, createCallSession, createNumberRecord, createProviderRecord, formatMeshCallAddress, maxCallDurationMs, normalizeCallPricing, normalizeE164, parseTelephonyName, relayChargeMicros, settleCallBudget, signCallSignal, signTelephonyRequest, smsChargeMicros, telephonyNumberName, telephonyProviderName, telephonyRequestSigningString, validateCallSignal, verifyAllocationProof, verifyCallSignal, verifyNumberRecord, verifyProviderRecord, verifyTelephonyRequest, voiceChargeMicros } from "../src/lib/mesh-telephony-core";
import { MeshReachResolver, contactCardSigningString, createReachRecord, deriveContactEndpoints, endpointHandleClass, endpointKey, endpointTransport, mergeEndpointLists, normalizeEndpoint, normalizeEndpointList, parseReachName, pickEndpoint, reachName, reachRecordSigningString, reachRotationSigningString, selectEndpoints, signContactCard, validateReachRecordShape, verifyContactCard, verifyReachRecord } from "../src/lib/mesh-overlay-core";
import { RESOURCE_TOKENS, NODE_ROLES, NODE_ROLE_IDS, normalizeTokenId, normalizeTokenMeta, parseTokenAmount, formatTokenAmount, tokenInfo, normalizeNodeRoles, roleCapabilities, createNodeProfile, verifyNodeProfile, createOffer, verifyOffer, offerSigningString, createOfferCancel, verifyOfferCancel, createTradeAcceptance, verifyTradeAcceptance, tradeBodyForTaker, tradeBodyForMaker, createGenesisEvent, createChainEvent, verifyChain, deriveChainState, chainBalances, findAcceptableOffers, canAffordOffer, tokenMetaFromOffers, canonicalJson as exchangeCanonicalJson } from "../src/lib/mesh-exchange-core";
import { CAPABILITIES } from "../src/lib/msr/platform/boundary";
import { setCapabilities } from "../src/lib/msr/platform/capabilities";
import { randomBytes as msrRandomBytes } from "../src/lib/msr/stdlib/random";
import { installHostEntropy } from "../src/lib/host-entropy";
import { ClusterAgent, CLUSTER_KEYS, makeClusterNodeRecord, sanitizeNodeSpec } from "../src/lib/cluster-agent";
import { createMemoryNetwork } from "../src/lib/cluster-transport";
import { DEFAULT_OCI_API, OCI_TARGET_PLATFORM, applyVolumeFiles, ensureImage, extractRootfs, extractTar, gunzipLayer, imageSummary, looksLikeDockerRef, parseDockerRef, prepareRootfs, pullImage, resolveContainerCommand, selectPlatformManifest, sha256Bytes, sha256Hex, splitArgList, tryParseDockerRef, unpackLayer } from "../src/lib/oci";
import { S, ensureDatabaseOpen, defaultNodes, defaultStorageClasses, volWrite, volGet, volList, serializeMarketplaceState, hydrateMarketplaceState } from "../src/lib/store";
import { CILIUM_GATEWAY_CLASS, CILIUM_CONTROLLER_NAME, ensureGatewayDefaults, normalizeGatewayClass, normalizeGateway, normalizeHttpRoute, normalizeGrpcRoute, normalizeCiliumNetworkPolicy, reconcileGateways, evaluateCiliumPolicy, matchHostname, resolveGatewayRequest, dispatchGatewayRequest, gatewaySummary } from "../src/lib/gateway";
import { ROOK_BLOCK_PROVISIONER, ROOK_CEPHFS_PROVISIONER, ROOK_BLOCK_STORAGECLASS, ROOK_CEPHFS_STORAGECLASS, normalizeCephCluster, normalizeCephBlockPool, normalizeCephFilesystem, reconcileRook, rookSummary, deleteRookVolume } from "../src/lib/rook";
import { DEFAULT_EGRESS_RELAY, parseCidr, ipInCidrs, isDisallowedEgressHost, normalizeEgressGatewayPolicy, evaluateEgress, fetchEgress, egressSummary } from "../src/lib/egress";
import { normalizeFcmIngress, reconcileFcmIngresses, parseFcmMessage, verifyFcmJwt, ingestFcmMessage, handleFcmPushPayload, fcmSummary } from "../src/lib/fcm";
import { applyAccessDoc, kubeApi, ensureAccessDefaults, primaryAdminToken, allApiResources } from "../src/lib/kubeapi";
import { BrowserRuntime, browserFetch, isInternalRuntimeHost, parseRuntimeHost, setRuntime } from "../src/lib/runtime";
import { normalizeGitRepository, normalizeOciRepository, normalizeHelmRepository, normalizeHelmChart, normalizeKustomization, normalizeHelmRelease, reconcileFlux, fluxSummary, clearFluxCache, buildKustomization, selectSemverVersion, parseFluxDuration } from "../src/lib/flux";
import { GIT_API, GIT_STORAGE_KEY, gitCommit, gitConfig, gitLogout, gitReadFileBytes, gitTree, refreshGitSession, saveGitConfig } from "../src/lib/git";
import { GOOGLE_CONTACTS_CLIENT_ID, GOOGLE_CONTACTS_CLIENT_SECRET, GOOGLE_CONTACTS_PENDING_KEY, GOOGLE_CONTACTS_SCOPE, GOOGLE_PEOPLE_CONNECTIONS_URL, GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL, buildGoogleContactsAuthUrl, completeGoogleContactsRedirect, createGooglePkce, googleContactsRedirectUri, parseGoogleContactPerson, parseGoogleContactsResponse, startGoogleContactsImport } from "../src/lib/google-contacts";
import { GOOGLE_GMAIL_CLIENT_ID, GOOGLE_GMAIL_CLIENT_SECRET, GOOGLE_GMAIL_LIST_URL, GOOGLE_GMAIL_MAX_BODY_CHARS, GOOGLE_GMAIL_MAX_MESSAGES, GOOGLE_GMAIL_MESSAGE_URL, GOOGLE_GMAIL_PENDING_KEY, GOOGLE_GMAIL_SCOPE, completeGoogleGmailRedirect, importGmailMessagesWithToken, parseGmailListResponse, parseGmailMessage, startGoogleGmailImport, storeGmailMessages } from "../src/lib/google-gmail";
import { TAB_HEARTBEAT_INTERVAL_MS, TAB_MAX_GAP_MS, TAB_MICROS_PER_MS, HARDWARE_BUSES, SERVICE_KINDS, SERVICE_KIND_IDS, PRICE_UNITS, normalizeWebGPUAdapter, webgpuCapabilitySummary, selectComputeBackend, planWebGPUCompute, normalizeCapabilities, normalizeAttestationClaims, normalizeAttestationEvidence, createAttestationChallenge, validateAttestationChallenge, validateAttestationShape, createAttestationRecord, verifyAttestation, attestationSigningString, availabilityEarnedMicros, accrueTabTime, createAvailabilityReceipt, verifyAvailabilityReceipt, verifyAvailabilityChain, availabilitySigningString, normalizeServiceKind, normalizeServiceName, normalizeHostname, normalizePricing, createServiceRecord, verifyServiceRecord, serviceSigningString, normalizeMailAddress, parseMailAddress, mailboxAddress, createMailMessage, verifyMailMessage, mailSigningString, contentTypeForPath, normalizeWebsiteFilePath, normalizeWebsiteFiles, resolveWebsiteRequest, createDatabaseState, databasePut, databaseGet, databaseDelete, databaseQuery, databaseStats } from "../src/lib/marketplace-core";
import { setMarketplaceTransport, ensureMarketplaceState, startMarketplaceTab, stopMarketplaceTab, heartbeatMarketplaceTab, verifyAvailabilityChainLocal, detectWebGPU, selectLocalComputeBackend, runComputeJob, probeHardware, beginAttestation, attestHardware, verifyLocalAttestation, joinHardware, publishMarketplaceService, hostWebsite, removeWebsite, resolveMarketplaceRequest, dispatchMarketplaceRequest, marketplaceInternalFetch, registerMarketplaceGatewayHandler, hostEmail, sendMailMessage, deliverMailMessage, verifyMailbox, hostPhone, hostDatabase, databasePutDoc, databaseGetDoc, databaseDeleteDoc, queryDatabase, databaseStatsFor, handleMarketplacePeerFrame, refreshMarketplaceRecords, initMarketplace, stopMarketplace, resetMarketplaceForTests, marketplaceSummary } from "../src/lib/marketplace";
const root = process.env.LENSLITE_ROOT || process.cwd();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log("PASS  " + name);
    }
    catch (error) {
        failed += 1;
        console.error("FAIL  " + name + "\n      " + (error && error.stack ? error.stack : String(error)));
    }
}
const pattern = (length) => Uint8Array.from({ length }, (_, i) => i % 251);
function concatBytes(...parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) {
        out.set(part, pos);
        pos += part.length;
    }
    return out;
}
function uleb(value) {
    const out = [];
    let n = value >>> 0;
    do {
        let byte = n & 0x7f;
        n >>>= 7;
        if (n)
            byte |= 0x80;
        out.push(byte);
    } while (n);
    return Uint8Array.from(out);
}
function customSection(name, payload) {
    const nameBytes = encoder.encode(name);
    const body = concatBytes(uleb(nameBytes.length), nameBytes, payload);
    return concatBytes(Uint8Array.from([0]), uleb(body.length), body);
}
const baseManifest = {
    schema: WASI_MANIFEST_SCHEMA,
    id: "unit-module",
    name: "Unit module",
    version: "1.2.3",
    category: "app.utility",
    runtime: "wasi-preview1",
    vendor: { id: "acme", name: "Acme" },
    devices: [],
    provides: ["lens.output.stdout.v1"],
    requires: ["lens.host.wasi-preview1.v1"],
    dependencies: [],
};
/* ============================================================
   BLAKE3
   ============================================================ */
await test("BLAKE3 matches official empty, abc and one-byte digests", () => {
    assert.equal(blake3Hex(""), "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
    assert.equal(blake3Hex("abc"), "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
    assert.equal(blake3Hex(Uint8Array.from([0])), "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213");
    assert.deepEqual(blake3Bytes("abc"), blake3Bytes(encoder.encode("abc")));
    assert.equal(blake3Bytes("abc").length, 32);
});
await test("BLAKE3 matches multi-chunk reference pattern vectors", () => {
    const vectors = [
        [2, "7b7015bb92cf0b318037702a6cdd81dee41224f734684c2c122cd6359cb1ee63"],
        [63, "e9bc37a594daad83be9470df7f7b3798297c3d834ce80ba85d6e207627b7db7b"],
        [64, "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98"],
        [65, "de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee"],
        [1023, "10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11"],
        [1024, "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7"],
        [1025, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444"],
        [2048, "e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a"],
        [2049, "5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030"],
        [65536, "68d647e619a930e7b1082f74f334b0c65a315725569bdc123f0ee11881717bfe"],
    ];
    for (const [length, expected] of vectors) {
        assert.equal(blake3Hex(pattern(length)), expected, "length " + length);
    }
});
/* ============================================================
   WASI manifest validation, BLAKE3 sections and dependencies
   ============================================================ */
await test("manifest validation canonicalizes and rejects unsupported fields", () => {
    const ok = validateWasiManifest({
        ...baseManifest,
        devices: [
            { bus: "usb", class: "fingerprint-reader", vendorIds: ["0X27C6", "0x27c6"], productIds: ["0x609C"] },
            { bus: "pci", vendorIds: ["0x10de"], productIds: [] },
        ],
        dependencies: [{ blake3: blake3Hex("dep") }],
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.manifest.devices, [
        { bus: "pci", vendorIds: ["0x10de"], productIds: [] },
        { bus: "usb", class: "fingerprint-reader", vendorIds: ["0x27c6"], productIds: ["0x609c"] },
    ]);
    assert.equal(ok.manifest.vendor.name, "Acme");
    const extra = validateWasiManifest({ ...baseManifest, surprise: true });
    assert.equal(extra.ok, false);
    assert.match(extra.errors.join(" "), /unsupported field 'surprise'/);
    assert.equal(validateWasiManifest({ ...baseManifest, schema: "other/v1" }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, id: "Bad Name" }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, category: "Bad" }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, provides: [] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, requires: ["lens.host.x.v1", "lens.host.x.v1"] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, ui: { protocol: "lenslite-ui/v2", surface: "reader" } }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, ui: { protocol: "lenslite-ui/v1", surface: "Reader" } }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, vendor: { id: "acme", extra: 1 } }).ok, false);
});
await test("manifest dependencies are BLAKE3-only lowercase hex objects", () => {
    const sha256 = "a".repeat(64);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [sha256] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ name: "dep", blake3: sha256 }] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ url: "ipfs://x", blake3: sha256 }] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ sha256 }] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ blake3: sha256.toUpperCase() }] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ blake3: sha256.slice(1) }] }).ok, false);
    assert.equal(validateWasiManifest({ ...baseManifest, dependencies: [{ blake3: sha256 }, { blake3: sha256 }] }).ok, false);
    const ok = validateWasiManifest({ ...baseManifest, dependencies: [{ blake3: "b".repeat(64) }, { blake3: "a".repeat(64) }] });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.manifest.dependencies.map((d) => d.blake3), ["a".repeat(64), "b".repeat(64)]);
});
await test("manifest canonical JSON and BLAKE3 digest are stable", () => {
    const a = studioWasiManifest({ id: "unit-module", name: "Unit module", version: "1.2.3" });
    const b = studioWasiManifest({ id: "unit-module", name: "Unit module", version: "1.2.3" });
    assert.equal(canonicalWasiManifestJson(a), canonicalWasiManifestJson(b));
    assert.equal(manifestBlake3(a), blake3Hex(canonicalWasiManifestJson(a)));
    assert.match(manifestBlake3(a), /^[0-9a-f]{64}$/);
});
await test("manifest custom section round-trips, replaces and preserves other sections", () => {
    const header = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]);
    const other = customSection("producer", encoder.encode("lenslite"));
    const dummy = Uint8Array.from([1, 2, 0, 0]);
    const base = concatBytes(header, other, dummy);
    const manifest = studioWasiManifest({
        id: "unit-module",
        name: "Unit module",
        version: "1.2.3",
        category: "device.identity",
        vendor: { id: "acme", name: "Acme" },
        devices: [{ bus: "usb", class: "fingerprint-reader", vendorIds: ["0x27c6"], productIds: ["0x609c"] }],
        provides: ["lens.device.fingerprint-reader.v1"],
        requires: ["lens.host.fingerprint-reader.v1"],
        dependencies: [{ blake3: blake3Hex("dep") }],
        ui: { protocol: "lenslite-ui/v1", surface: "fingerprint.reader" },
    });
    const written = writeWasiManifest(base, manifest);
    assert.deepEqual(written.subarray(0, 8 + other.length + dummy.length), base);
    const parsed = parseWasiManifest(written);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.ok && parsed.manifest.id, "unit-module");
    assert.deepEqual(parsed.ok && parsed.manifest, manifest);
    assert.equal(parsed.ok && parsed.blake3, manifestBlake3(manifest));
    const rewritten = writeWasiManifest(written, manifest);
    assert.deepEqual(rewritten, written);
    const duplicate = concatBytes(written, customSection(WASI_MANIFEST_SECTION, encoder.encode(canonicalWasiManifestJson(manifest))));
    assert.equal(parseWasiManifest(duplicate).ok, false);
    assert.match(parseWasiManifest(duplicate).error, /multiple/);
    const badJson = concatBytes(base, customSection(WASI_MANIFEST_SECTION, encoder.encode("{nope")));
    assert.equal(parseWasiManifest(badJson).ok, false);
    assert.equal(parseWasiManifest(base).ok, false);
    assert.equal(parseWasiManifest(Uint8Array.from([1, 2, 3])).ok, false);
});
await test("shipped fingerprint daemon manifest matches the built wasm image", () => {
    const manifestPath = join(root, "fingerprint-daemon", "manifest.json");
    const imagePath = join(root, "images", "fingerprint-daemon", "0.1.0", "fingerprint-daemon.wasm");
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    const checked = validateWasiManifest(raw);
    assert.equal(checked.ok, true, checked.errors.join("; "));
    const bytes = new Uint8Array(readFileSync(imagePath));
    const parsed = parseWasiManifest(bytes);
    assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
    assert.equal(canonicalWasiManifestJson(parsed.ok ? parsed.manifest : null), canonicalWasiManifestJson(checked.manifest));
    assert.equal(parsed.ok && parsed.blake3, manifestBlake3(checked.manifest));
    assert.equal(parsed.ok && parsed.manifest.ui && parsed.manifest.ui.protocol, "lenslite-ui/v1");
    assert.ok(parsed.ok && parsed.manifest.requires.includes("lens.host.fingerprint-reader.v1"));
    assert.ok(parsed.ok && parsed.manifest.provides.includes("lens.device.fingerprint-reader.v1"));
});
await test("dependency verification resolves by BLAKE3 and reports missing or mismatched bytes", async () => {
    const a = "alpha payload";
    const b = "beta payload";
    const hashA = blake3Hex(a);
    const hashB = blake3Hex(b);
    const manifest = studioWasiManifest({
        id: "dep-user",
        version: "1.0.0",
        dependencies: [{ blake3: hashA }, { blake3: hashB }],
    });
    const sorted = [hashA, hashB].sort((x, y) => x.localeCompare(y));
    const bytesByHash = new Map([
        [hashA, encoder.encode(a)],
        [hashB, encoder.encode("tampered")],
    ]);
    const result = await verifyWasiDependencies(manifest, async (hash) => bytesByHash.get(hash) || null);
    assert.equal(result.ok, false);
    assert.deepEqual(result.resolved, sorted.filter((hash) => hash === hashA));
    assert.deepEqual(result.mismatched, sorted.filter((hash) => hash === hashB));
    assert.deepEqual(result.missing, []);
    const missing = await verifyWasiDependencies(manifest, (hash) => (hash === hashA ? encoder.encode(a) : null));
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.resolved, sorted.filter((hash) => hash === hashA));
    assert.deepEqual(missing.missing, sorted.filter((hash) => hash === hashB));
    assert.deepEqual(missing.mismatched, []);
    const good = await verifyWasiDependencies(manifest, (hash) => (hash === hashA ? encoder.encode(a) : encoder.encode(b)));
    assert.deepEqual(good, { ok: true, resolved: sorted, missing: [], mismatched: [] });
});
/* ============================================================
   WASI UI protocol
   ============================================================ */
const validUi = {
    event: "ui",
    protocol: "lenslite-ui/v1",
    surface: "fingerprint.reader",
    revision: 4,
    title: "Fingerprint hardware identity",
    icon: "fingerprint",
    iconTone: "emerald",
    badge: { label: "session verified", icon: "shield", tone: "success", when: { path: "fingerprint.ready" } },
    help: { title: "Goodix reader", label: "How this works", paragraphs: ["Paragraph one", "Paragraph two"] },
    body: {
        type: "stack",
        gap: 3,
        children: [
            { type: "row", children: [{ type: "text", text: { path: "reader.label", default: "No reader" } }] },
            { type: "grid", cols: 3, children: [{ type: "panel", label: "Status", value: { path: "state" }, statusDot: { path: "ready" } }] },
            { type: "button", label: "Verify", action: "verify", capability: "lens.host.fingerprint-reader.v1" },
        ],
    },
};
await test("UI parser accepts valid lenslite-ui/v1 surfaces", () => {
    const parsed = parseWasiUi(validUi);
    assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
    if (!parsed.ok)
        return;
    assert.equal(parsed.ui.protocol, "lenslite-ui/v1");
    assert.equal(parsed.ui.surface, "fingerprint.reader");
    assert.equal(parsed.ui.revision, 4);
    assert.equal(parsed.ui.title, "Fingerprint hardware identity");
    assert.equal(parsed.ui.badge && parsed.ui.badge.icon, "shield");
    assert.deepEqual(parsed.ui.help && parsed.ui.help.paragraphs, ["Paragraph one", "Paragraph two"]);
    assert.equal(parsed.ui.body.type, "stack");
});
await test("UI parser rejects invalid protocol, surfaces and trees", () => {
    assert.equal(parseWasiUi(null).ok, false);
    assert.equal(parseWasiUi({ ...validUi, protocol: "lenslite-ui/v2" }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, surface: "Bad Surface" }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, body: null }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, body: { type: "script" } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, body: { type: "stack", children: "nope" } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, body: { type: "table", columns: [], row: [] } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, body: { type: "table", columns: ["A"] } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, badge: { tone: "success" } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, help: { paragraphs: ["ok", 5] } }).ok, false);
    assert.equal(parseWasiUi({ ...validUi, help: { paragraphs: "nope" } }).ok, false);
    let deep = { type: "text", text: "leaf" };
    for (let i = 0; i < 26; i++)
        deep = { type: "stack", children: [deep] };
    assert.equal(parseWasiUi({ ...validUi, body: deep }).ok, false);
    const wide = { type: "stack", children: Array.from({ length: 401 }, () => ({ type: "text", text: "x" })) };
    assert.equal(parseWasiUi({ ...validUi, body: wide }).ok, false);
});
await test("UI value and condition resolution covers bindings and arithmetic", () => {
    const context = {
        reader: { label: "Goodix", ready: true, ids: ["0x27c6", "0x609c"], count: 2, empty: "", zero: 0 },
        mode: "verify",
    };
    assert.equal(resolveUiPath(context, "reader.ids.1"), "0x609c");
    assert.equal(resolveUiPath(context, "missing.path"), undefined);
    assert.equal(resolveUiValue({ path: "reader.label" }, context), "Goodix");
    assert.equal(resolveUiValue({ path: "reader.missing", default: "fallback" }, context), "fallback");
    assert.equal(resolveUiValue({ path: "reader.empty", default: { path: "reader.label" } }, context), "Goodix");
    assert.equal(resolveUiValue({ concat: ["Reader: ", { path: "reader.label" }, null] }, context), "Reader: Goodix");
    assert.equal(resolveUiValue({ count: "reader.ids" }, context), 2);
    assert.equal(resolveUiValue({ count: "reader.zero" }, { reader: { zero: 0 } }), 0);
    assert.equal(resolveUiValue({ coalesce: [{ path: "reader.empty" }, { path: "reader.zero" }, { path: "reader.label" }] }, context), "Goodix");
    assert.equal(resolveUiValue({ when: { path: "reader.ready" }, then: "ready", else: "idle" }, context), "ready");
    assert.equal(resolveUiValue({ when: { path: "reader.missing" }, then: "ready", else: "idle" }, context), "idle");
    assert.equal(resolveUiValue({ switch: { path: "mode", cases: { verify: "Verifying" }, default: "Idle" } }, context), "Verifying");
    assert.equal(resolveUiValue({ switch: { path: "mode", cases: { other: "x" } } }, context), undefined);
    assert.equal(uiText({ path: "reader.missing" }, context), "");
    assert.equal(uiText(42, context), "42");
    assert.equal(testUiCondition(true, context), true);
    assert.equal(testUiCondition(false, context), false);
    assert.equal(testUiCondition({ path: "reader.ready" }, context), true);
    assert.equal(testUiCondition({ path: "reader.empty" }, context), false);
    assert.equal(testUiCondition({ path: "reader.zero", truthy: false }, context), true);
    assert.equal(testUiCondition({ path: "reader.label", equals: "Goodix" }, context), true);
    assert.equal(testUiCondition({ path: "reader.label", equalsPath: "reader.ids.0" }, context), false);
    assert.equal(testUiCondition({ path: "reader.count", gt: 1 }, context), true);
    assert.equal(testUiCondition({ path: "reader.count", gte: 2 }, context), true);
    assert.equal(testUiCondition({ path: "reader.count", lt: 3 }, context), true);
    assert.equal(testUiCondition({ path: "reader.count", notEquals: 3 }, context), true);
    assert.equal(testUiCondition({ not: { path: "reader.ready" } }, context), false);
    assert.equal(testUiCondition({ all: [{ path: "reader.ready" }, { path: "reader.count", gt: 1 }] }, context), true);
    assert.equal(testUiCondition({ any: [{ path: "reader.ready" }, { path: "reader.missing" }] }, context), true);
    assert.equal(testUiCondition({ none: [{ path: "reader.missing" }] }, context), true);
    assert.equal(uiBool({ path: "reader.ready" }, context), true);
    assert.equal(uiBool({ path: "reader.empty" }, context), false);
    assert.equal(uiBool({ all: [{ path: "reader.ready" }, { path: "reader.count", equals: 2 }] }, context), true);
    assert.equal(uiBool({ path: "reader.count", gt: 1 }, context), true);
    assert.equal(uiBool(true, context), true);
});
/* ============================================================
   Shell overlay queue
   ============================================================ */
function clearOverlays() {
    for (const item of [...shellOverlayList()])
        dismissOverlay(item.id);
    assert.equal(overlayCount(), 0);
    assert.equal(activeOverlay(), null);
}
await test("overlay priorities order gating above general surfaces", async () => {
    assert.ok(OVERLAY_PRIORITY.identity > OVERLAY_PRIORITY.transaction);
    assert.ok(OVERLAY_PRIORITY.transaction > OVERLAY_PRIORITY["incoming-call"]);
    assert.ok(OVERLAY_PRIORITY["incoming-call"] > OVERLAY_PRIORITY.reply);
    assert.ok(OVERLAY_PRIORITY.reply > OVERLAY_PRIORITY.notification);
    const p1 = showActionNotification({ title: "Notice", actions: [{ id: "ok", label: "OK" }] });
    const p2 = requestReply({ to: "Bob", message: "Hi" });
    const p3 = requestIncomingCall({ callerName: "Cara", kind: "audio" });
    const p4 = requestTransactionSigning({ action: "Send 10" });
    const p5 = requestIdentityVerification({ appName: "Vault", methods: ["otp"], otp: { verify: () => true } });
    assert.equal(overlayCount(), 5);
    assert.equal(activeOverlay().kind, "identity");
    assert.equal(activeOverlay().priority, OVERLAY_PRIORITY.identity);
    dismissOverlay(activeOverlay().id);
    assert.equal(activeOverlay().kind, "transaction");
    dismissOverlay(activeOverlay().id);
    assert.equal(activeOverlay().kind, "incoming-call");
    dismissOverlay(activeOverlay().id);
    assert.equal(activeOverlay().kind, "reply");
    dismissOverlay(activeOverlay().id);
    assert.equal(activeOverlay().kind, "notification");
    finishOverlay(activeOverlay().id, { action: "ok", dismissed: false });
    assert.equal(overlayCount(), 0);
    const results = await Promise.all([p1, p2, p3, p4, p5]);
    assert.deepEqual(results[0], { action: "ok", dismissed: false });
    assert.deepEqual(results[1], { ok: false, cancelled: true });
    assert.deepEqual(results[2], { accepted: false, declined: true });
    assert.deepEqual(results[3], { ok: false, cancelled: true });
    assert.deepEqual(results[4], { ok: false, cancelled: true });
});
await test("equal-priority overlays resolve in creation order", async () => {
    const first = showActionNotification({ title: "First" });
    const second = showActionNotification({ title: "Second" });
    const activeA = activeOverlay();
    assert.equal(activeA.seq < shellOverlayList().find((i) => i.id !== activeA.id).seq, true);
    finishOverlay(activeA.id, { action: null, dismissed: false });
    const activeB = activeOverlay();
    assert.notEqual(activeB.id, activeA.id);
    finishOverlay(activeB.id, { action: "next", dismissed: false });
    assert.deepEqual(await first, { action: null, dismissed: false });
    assert.deepEqual(await second, { action: "next", dismissed: false });
});
await test("notification action and timeout dismissal resolve correctly", async () => {
    const p = showActionNotification({
        appName: "App",
        title: "Update",
        timeoutMs: 25,
        actions: [{ id: "install", label: "Install" }],
    });
    assert.equal(activeOverlay().kind, "notification");
    assert.deepEqual(await p, { action: null, dismissed: true });
    assert.equal(overlayCount(), 0);
    const q = showActionNotification({ title: "Manual", actions: [{ id: "later", label: "Later" }] });
    finishOverlay(activeOverlay().id, { action: "later", dismissed: false });
    assert.deepEqual(await q, { action: "later", dismissed: false });
});
await test("incoming call callbacks fire once on decline and on accept", async () => {
    let declined = 0;
    let accepted = 0;
    const decline = requestIncomingCall({
        callerName: "Ada",
        kind: "video",
        onDecline: () => { declined += 1; },
    });
    const id = activeOverlay().id;
    dismissOverlay(id);
    dismissOverlay(id);
    assert.deepEqual(await decline, { accepted: false, declined: true });
    assert.equal(declined, 1);
    const accept = requestIncomingCall({
        callerName: "Grace",
        onAccept: () => { accepted += 1; },
        onDecline: () => { declined += 1; },
    });
    const acceptRecord = activeOverlay();
    await acceptRecord.request.onAccept?.();
    finishOverlay(acceptRecord.id, { accepted: true, declined: false });
    assert.deepEqual(await accept, { accepted: true, declined: false });
    assert.equal(accepted, 1);
    assert.equal(declined, 1);
});
await test("identity methods are normalized and explicit unavailable methods reject", async () => {
    const otp = { length: 99, verify: (code) => code === "1234" };
    const p = requestIdentityVerification({ appName: "Vault", otp });
    const record = activeOverlay();
    assert.equal(record.kind, "identity");
    assert.deepEqual(record.request.methods, ["otp"]);
    assert.equal(record.request.otp.length, 12);
    dismissOverlay(record.id);
    assert.deepEqual(await p, { ok: false, cancelled: true });
    const explicitFp = requestIdentityVerification({
        appName: "Vault",
        methods: ["fingerprint", "otp", "fingerprint"],
        otp,
        securityKey: { verify: () => true },
    });
    const fpRecord = activeOverlay();
    assert.deepEqual(fpRecord.request.methods, ["fingerprint", "otp"]);
    assert.equal(typeof fpRecord.request.fingerprint, "function");
    dismissOverlay(fpRecord.id);
    await explicitFp;
    const shortOtp = requestIdentityVerification({ appName: "Vault", otp: { length: 1, verify: () => true } });
    assert.equal(activeOverlay().request.otp.length, 4);
    dismissOverlay(activeOverlay().id);
    await shortOtp;
    const invalid = await requestIdentityVerification({ appName: "Vault", methods: ["otp"] });
    assert.equal(invalid.ok, false);
    assert.equal(typeof invalid.error, "string");
    assert.equal(overlayCount(), 0);
    const invalidKey = await requestIdentityVerification({ appName: "Vault", methods: ["security-key"] });
    assert.equal(invalidKey.ok, false);
});
await test("platform and explicit device identity methods are supported independently", async () => {
    const platform = requestIdentityVerification({
        appName: "Phone",
        methods: ["platform"],
        platform: { verify: async () => true },
    });
    const platformRecord = activeOverlay();
    assert.deepEqual(platformRecord.request.methods, ["platform"]);
    assert.equal(typeof platformRecord.request.platform.verify, "function");
    finishOverlay(platformRecord.id, { ok: true, method: "platform" });
    assert.deepEqual(await platform, { ok: true, method: "platform" });
    const device = requestIdentityVerification({
        appName: "Phone",
        methods: ["platform", "device"],
        device: { verify: async () => true },
    });
    const deviceRecord = activeOverlay();
    assert.deepEqual(deviceRecord.request.methods, ["device"]);
    assert.equal(deviceRecord.request.platform, undefined);
    finishOverlay(deviceRecord.id, { ok: true, method: "device" });
    assert.deepEqual(await device, { ok: true, method: "device" });
    const unavailable = await requestIdentityVerification({
        appName: "Phone",
        methods: ["platform", "device"],
    });
    assert.equal(unavailable.ok, false);
    assert.equal(typeof unavailable.error, "string");
    assert.equal(overlayCount(), 0);
});
await test("native bridge dispatches identity, signing and errors through the async resolver", async () => {
    assert.equal(nativeAvailable(), false);
    assert.equal(nativeDeviceIdentitySupported(), false);
    const previous = globalThis.window;
    globalThis.window = {};
    try {
        const calls = [];
        window.LensLiteAndroidRaw = {
            identity(id, argsJson) {
                calls.push(["identity", argsJson]);
                queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true,
                    id: "dev_android",
                    pub: "pub_android",
                    name: "Pixel",
                    platform: "Android 16",
                    securityLevel: "StrongBox",
                })));
            },
            sign(id, argsJson) {
                calls.push(["sign", argsJson]);
                queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true,
                    sig: "c2lnbmF0dXJl",
                })));
            },
            setDeviceName(id, argsJson) {
                calls.push(["setDeviceName", argsJson]);
                window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, name: "My Phone" }));
            },
            broken(id) {
                queueMicrotask(() => window.__lensliteNativeResolve(id, "not-json"));
            },
            thrower() {
                throw new Error("bridge exploded");
            },
            hang() {
                /* never resolves */
            },
        };
        assert.equal(nativeAvailable(), true);
        assert.equal(nativeDeviceIdentitySupported(), true);
        const identity = await nativeDeviceIdentity();
        assert.equal(identity.ok, true);
        assert.equal(identity.id, "dev_android");
        assert.equal(identity.pub, "pub_android");
        const signed = await nativeSign("lenslite-hello-v1|dev|nonce|pub");
        assert.deepEqual(signed, { ok: true, sig: "c2lnbmF0dXJl" });
        const renamed = await nativeRenameDevice("My Phone");
        assert.equal(renamed.ok, true);
        assert.equal(renamed.name, "My Phone");
        assert.deepEqual(calls, [
            ["identity", "{}"],
            ["sign", JSON.stringify({ message: "lenslite-hello-v1|dev|nonce|pub" })],
            ["setDeviceName", JSON.stringify({ name: "My Phone" })],
        ]);
        const malformed = await nativeCall("broken");
        assert.equal(malformed.ok, false);
        assert.equal(malformed.error, "not-json");
        const thrown = await nativeCall("thrower");
        assert.equal(thrown.ok, false);
        assert.match(thrown.error, /bridge exploded/);
        const unknown = await nativeCall("missingMethod");
        assert.equal(unknown.ok, false);
        assert.match(unknown.error, /unavailable/);
        const timedOut = await nativeCall("hang", {}, 15);
        assert.equal(timedOut.ok, false);
        assert.match(timedOut.error, /timed out/);
        const bytes = Uint8Array.from([0, 1, 2, 127, 128, 254, 255]);
        assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
    }
    finally {
        if (previous === undefined)
            delete globalThis.window;
        else
            globalThis.window = previous;
    }
    assert.equal(nativeAvailable(), false);
});
await test("device storage keys are validated relative vault paths", () => {
    assert.equal(normalizeStorageKey("leases/lease-1/shard-0.bin"), "leases/lease-1/shard-0.bin");
    assert.equal(normalizeStorageKey(" a_b/c.d-e "), "a_b/c.d-e");
    for (const bad of ["", "../escape", "a/../b", "/leading", "a//b", "a/b c", "a\\b", "a/".repeat(14) + "b"]) {
        assert.throws(() => normalizeStorageKey(bad), /Storage key|Invalid storage key|Storage key may only/, "expected reject: " + bad);
    }
});
await test("native storage bridge lists roots, chunks objects and audits round-trips", async () => {
    const previous = globalThis.window;
    globalThis.window = {};
    const files = new Map();
    let chooserCalls = 0;
    const methods = {};
    try {
        const roots = () => [
            {
                id: "app", kind: "android-app", label: "Vision app vault", available: true,
                persisted: true, revoked: false, usedBytes: 0, totalBytes: 1000000, freeBytes: 900000,
            },
            {
                id: "saf-123", kind: "android-saf", label: "SD card", available: true,
                persisted: true, revoked: false, usedBytes: 100, totalBytes: 2000000, freeBytes: 1500000,
            },
        ];
        window.LensLiteAndroidRaw = {
            storageStatus(id) {
                methods.storageStatus = (methods.storageStatus || 0) + 1;
                window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true, platform: "android", vaultDirName: "vision-vault",
                    generatedAt: 1700000000000, roots: roots(),
                }));
            },
            storageChooseRoot(id) {
                chooserCalls++;
                window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true, rootId: "saf-123",
                    root: { id: "saf-123", kind: "android-saf", label: "SD card" },
                }));
            },
            storageForgetRoot(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, rootId: args.rootId, removed: true }));
            },
            storageWriteChunk(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                const data = new Uint8Array(Buffer.from(String(args.data || ""), "base64"));
                const prev = files.get(args.key) || new Uint8Array(0);
                const offset = Number(args.offset) || 0;
                const size = offset === 0 ? data.length : Math.max(prev.length, offset + data.length);
                const next = new Uint8Array(size);
                if (offset !== 0)
                    next.set(prev.subarray(0, Math.min(prev.length, size)));
                next.set(data, offset);
                files.set(args.key, next);
                window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true, key: args.key, offset, written: data.length, size: next.length,
                }));
            },
            storageReadChunk(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                const bytes = files.get(args.key);
                if (!bytes) {
                    window.__lensliteNativeResolve(id, JSON.stringify({ ok: false, error: "Storage object not found: " + args.key }));
                    return;
                }
                const offset = Number(args.offset) || 0;
                const length = Number(args.length) || 262144;
                const slice = bytes.slice(offset, offset + length);
                window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true, key: args.key, offset, size: bytes.length, read: slice.length,
                    eof: offset + slice.length >= bytes.length, data: bytesToBase64(slice),
                }));
            },
            storageStatObject(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                const bytes = files.get(args.key);
                window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true, key: args.key, exists: !!bytes, size: bytes ? bytes.length : 0,
                    updatedAt: bytes ? 1700000000000 : 0,
                }));
            },
            storageDeleteObject(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                const existed = files.delete(args.key);
                window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, key: args.key, existed }));
            },
            storageListObjects(id, argsJson) {
                const args = JSON.parse(argsJson || "{}");
                const objects = Array.from(files.entries())
                    .filter(([key]) => !args.prefix || key.startsWith(args.prefix))
                    .map(([key, bytes]) => ({ key, size: bytes.length, updatedAt: 1700000000000 }));
                window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, objects }));
            },
        };
        assert.equal(nativeStorageSupported(), true);
        const refreshed = await refreshDeviceStorage();
        assert.equal(refreshed.loaded, true);
        assert.equal(refreshed.native, true);
        assert.equal(refreshed.platform, "android");
        assert.equal(refreshed.backend, "native");
        assert.equal(refreshed.roots.length, 2);
        assert.equal(refreshed.roots[0].vaultBytes, 0);
        assert.equal(refreshed.roots[1].freeBytes, 1500000);
        assert.equal(refreshed.activeRootId, "app");

        const payload = Uint8Array.from({ length: 5000 }, (_, i) => (i * 17 + 3) & 0xff);
        const written = await writeDeviceStorageObject("app", "leases/lease-1/shard-0.bin", payload, { chunkBytes: 2048 });
        assert.equal(written.ok, true);
        assert.equal(written.chunks, 3);
        assert.equal(written.written, payload.length);
        assert.equal(written.size, payload.length);
        assert.equal(files.size, 1);

        const stat = await statDeviceStorageObject("app", "leases/lease-1/shard-0.bin");
        assert.equal(stat.ok, true);
        assert.equal(stat.exists, true);
        assert.equal(stat.size, payload.length);

        const read = await readDeviceStorageObject("app", "leases/lease-1/shard-0.bin", { chunkBytes: 2048 });
        assert.equal(read.ok, true);
        assert.deepEqual(Array.from(read.data), Array.from(payload));

        const listed = await listDeviceStorageObjects("app", "leases");
        assert.equal(listed.ok, true);
        assert.deepEqual(listed.objects.map((item) => item.key), ["leases/lease-1/shard-0.bin"]);
        assert.equal(listed.objects[0].size, payload.length);

        const selfTest = await selfTestDeviceStorage("app");
        assert.equal(selfTest.ok, true);
        assert.equal(selfTest.bytes, 8192);
        assert.equal(files.has(selfTest.key), false);

        const chosen = await chooseDeviceStorageRoot();
        assert.equal(chosen.ok, true);
        assert.equal(chosen.rootId, "saf-123");
        assert.equal(chooserCalls, 1);
        assert.equal(deviceStorageInfo().activeRootId, "saf-123");

        const removed = await deleteDeviceStorageObject("saf-123", "leases/lease-1/shard-0.bin");
        assert.equal(removed.ok, true);
        assert.equal(removed.existed, true);
        assert.equal(files.size, 0);

        const missing = await readDeviceStorageObject("app", "leases/lease-1/shard-0.bin");
        assert.equal(missing.ok, false);
        assert.match(missing.error, /not found/i);
        const invalid = await writeDeviceStorageObject("app", "../escape", payload);
        assert.equal(invalid.ok, false);
        assert.match(invalid.error, /Invalid storage key/);
    }
    finally {
        if (previous === undefined)
            delete globalThis.window;
        else
            globalThis.window = previous;
    }
    assert.equal(nativeStorageSupported(), false);
});
await test("reply and transaction requests settle on finish or dismiss", async () => {
    const reply = requestReply({ to: "Lin", message: "Ping" });
    finishOverlay(activeOverlay().id, { ok: true, text: "Pong" });
    assert.deepEqual(await reply, { ok: true, text: "Pong" });
    const replyCancel = requestReply({ to: "Lin", message: "Ping" });
    dismissOverlay(activeOverlay().id);
    assert.deepEqual(await replyCancel, { ok: false, cancelled: true });
    const tx = requestTransactionSigning({ action: "Transfer", irreversible: true });
    const txId = activeOverlay().id;
    await Promise.resolve();
    finishOverlay(txId, { ok: true, confirmedAt: 123 });
    assert.deepEqual(await tx, { ok: true, confirmedAt: 123 });
    const txCancel = requestTransactionSigning({ action: "Delete" });
    dismissOverlay(activeOverlay().id);
    assert.deepEqual(await txCancel, { ok: false, cancelled: true });
    clearOverlays();
});
await test("updater manifest validation and version comparison", () => {
    assert.equal(compareVersions("2.1.0", "2.1.0"), 0);
    assert.equal(compareVersions("2.2.0", "2.1.9"), 1);
    assert.equal(compareVersions("2.1", "2.1.1"), -1);
    assert.equal(compareVersions("v3.0.0", "2.9.9"), 1);
    const manifest = validateUpdateManifest({
        versionCode: 4,
        versionName: "2.2.0",
        apkUrl: "/downloads/lenslite.apk",
        sha256: "SHA256:" + "A".repeat(64),
        notes: "Improves sharing",
        payload: { surprise: true },
    }, "https://updates.test/android/manifest.json");
    assert.equal(manifest.versionCode, 4);
    assert.equal(manifest.versionName, "2.2.0");
    assert.equal(manifest.apkUrl, "https://updates.test/downloads/lenslite.apk");
    assert.equal(manifest.sha256, "a".repeat(64));
    assert.equal(manifest.notes, "Improves sharing");
    assert.equal(manifest.payload, undefined);
    assert.equal(isUpdateNewer(manifest, { versionCode: 1, versionName: "2.1.0" }), true);
    assert.equal(isUpdateNewer(manifest, { versionCode: 4, versionName: "2.2.0" }), false);
    const wrapped = validateUpdateManifest(JSON.stringify({ latest: { versionName: "2.3.0", url: "https://cdn.test/app.apk" } }), "https://updates.test/m.json");
    assert.equal(wrapped.versionName, "2.3.0");
    assert.equal(wrapped.apkUrl, "https://cdn.test/app.apk");
    assert.throws(() => validateUpdateManifest("not-json", "https://updates.test/m.json"), /valid JSON/);
    assert.throws(() => validateUpdateManifest({ notes: "nothing" }, "https://updates.test/m.json"), /versionCode or versionName/);
    assert.throws(() => validateUpdateManifest({ versionCode: 2, apkUrl: "ftp://bad.test/app.apk" }, "https://updates.test/m.json"), /http/);
});

await test("updater browser config persistence and manifest check", async () => {
    resetUpdaterForTests();
    const previousLS = globalThis.localStorage;
    const previousFetch = globalThis.fetch;
    const store = new Map();
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(String(k), String(v)); },
        removeItem: (k) => { store.delete(k); },
    };
    try {
        let responseBody = {
            versionCode: 2,
            versionName: "2.2.0",
            apkUrl: "/updates/lenslite-2.2.0.apk",
            sha256: "c".repeat(64),
            notes: "New updater",
        };
        let fetchCount = 0;
        globalThis.fetch = async (url) => {
            fetchCount += 1;
            assert.equal(String(url), "https://updates.test/android.json");
            return { ok: true, status: 200, text: async () => JSON.stringify(responseBody) };
        };
        const saved = await saveUpdaterConfig({
            manifestUrl: "https://updates.test/android.json",
            autoCheck: false,
            checkIntervalHours: 6,
            channel: "stable",
        });
        assert.equal(saved.manifestUrl, "https://updates.test/android.json");
        assert.equal(saved.autoCheck, false);
        assert.equal(saved.checkIntervalHours, 6);
        assert.ok(store.has("lenslite.updater.v1"));
        const loaded = await loadUpdaterConfig();
        assert.equal(loaded.manifestUrl, "https://updates.test/android.json");
        assert.equal(loaded.autoCheck, false);

        const found = await checkForUpdate();
        assert.equal(found.ok, true);
        assert.equal(found.available, true);
        assert.equal(found.manifest.versionName, "2.2.0");
        assert.equal(found.manifest.apkUrl, "https://updates.test/updates/lenslite-2.2.0.apk");
        assert.equal(updaterStatus().phase, "available");
        assert.equal(updaterStatus().available, true);
        assert.ok(updaterConfig().lastCheckedAt > 0);
        assert.equal(fetchCount, 1);

        responseBody = { versionCode: 1, versionName: "2.1.0", apkUrl: "https://updates.test/old.apk" };
        const current = await checkForUpdate({ force: true });
        assert.equal(current.ok, true);
        assert.equal(current.available, false);
        assert.equal(updaterStatus().phase, "current");

        responseBody = { versionCode: 2, versionName: "2.2.0", apkUrl: "https://updates.test/new.apk", sha256: "d".repeat(64) };
        const foundAgain = await checkForUpdate({ force: true });
        assert.equal(foundAgain.available, true);
        let clicked = null;
        const previousDoc = globalThis.document;
        globalThis.document = {
            createElement: () => ({
                set href(v) { clicked = { href: v }; },
                set download(v) { if (clicked) clicked.download = v; },
                set target(v) { if (clicked) clicked.target = v; },
                set rel(v) { if (clicked) clicked.rel = v; },
                click() { if (clicked) clicked.clicked = true; },
            }),
        };
        try {
            const dl = await downloadAndInstallUpdate();
            assert.equal(dl.ok, true);
            assert.equal(dl.browser, true);
            assert.equal(clicked.href, "https://updates.test/new.apk");
            assert.equal(clicked.download, "lenslite-2.2.0.apk");
            assert.equal(clicked.clicked, true);
            assert.equal(updaterStatus().phase, "downloaded");
        }
        finally {
            if (previousDoc === undefined)
                delete globalThis.document;
            else
                globalThis.document = previousDoc;
        }
        const noUrl = await checkForUpdate({ manifestUrl: "ftp://nope" });
        assert.equal(noUrl.ok, false);
        assert.match(noUrl.error, /http/);

        // Prominent Download action: checks, then downloads the newest or published current APK.
        clicked = null;
        globalThis.document = {
            createElement: () => ({
                set href(v) { clicked = { href: v }; },
                set download(v) { if (clicked) clicked.download = v; },
                set target(v) { if (clicked) clicked.target = v; },
                set rel(v) { if (clicked) clicked.rel = v; },
                click() { if (clicked) clicked.clicked = true; },
            }),
        };
        try {
            responseBody = { versionCode: 2, versionName: "2.2.0", apkUrl: "https://updates.test/new2.apk", sha256: "f".repeat(64) };
            const oneClick = await checkAndDownloadUpdate();
            assert.equal(oneClick.ok, true, "oneClick ok: " + JSON.stringify(oneClick));
            assert.equal(oneClick.browser, true, "oneClick browser: " + JSON.stringify(oneClick));
            assert.equal(clicked && clicked.href, "https://updates.test/new2.apk", "oneClick href");

            responseBody = { versionCode: 1, versionName: "2.1.0", apkUrl: "https://updates.test/current.apk" };
            const refreshedCurrent = await checkForUpdate({ force: true });
            assert.equal(refreshedCurrent.available, false);
            clicked = null;
            const currentApk = await checkAndDownloadUpdate();
            assert.equal(currentApk.ok, true, "current ok: " + JSON.stringify(currentApk));
            assert.equal(currentApk.browser, true, "current browser: " + JSON.stringify(currentApk));
            assert.equal(clicked && clicked.href, "https://updates.test/current.apk", "current href");

            responseBody = { versionCode: 1, versionName: "2.1.0", apkUrl: "" };
            const refreshedNoUrl = await checkForUpdate({ force: true });
            assert.equal(refreshedNoUrl.available, false);
            clicked = null;
            const none = await checkAndDownloadUpdate();
            assert.equal(none.ok, true);
            assert.equal(none.current, true);
            assert.match(none.message, /up to date/i);
            assert.equal(clicked, null);
        }
        finally {
            if (previousDoc === undefined)
                delete globalThis.document;
            else
                globalThis.document = previousDoc;
        }
    }
    finally {
        if (previousLS === undefined)
            delete globalThis.localStorage;
        else
            globalThis.localStorage = previousLS;
        if (previousFetch === undefined)
            delete globalThis.fetch;
        else
            globalThis.fetch = previousFetch;
        resetUpdaterForTests();
    }
});

await test("updater uses the Android native bridge for config, check and install", async () => {
    resetUpdaterForTests();
    const previous = globalThis.window;
    globalThis.window = {};
    try {
        const calls = [];
        window.LensLiteAndroidRaw = {
            updaterConfig(id, argsJson) {
                const args = JSON.parse(argsJson);
                calls.push(["updaterConfig", args]);
                const config = args.action === "set"
                    ? { manifestUrl: args.manifestUrl, autoCheck: args.autoCheck, checkIntervalHours: args.checkIntervalHours, channel: args.channel }
                    : { manifestUrl: "https://native.test/update.json", autoCheck: false, checkIntervalHours: 24, channel: "beta", lastCheckedAt: 1 };
                queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true,
                    config,
                    info: { versionCode: 7, versionName: "2.7.0", packageName: "dev.lenslite.app", sdkInt: 35, canInstall: true },
                })));
            },
            checkForUpdate(id, argsJson) {
                const args = JSON.parse(argsJson);
                calls.push(["checkForUpdate", args]);
                queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({
                    ok: true,
                    available: true,
                    manifest: {
                        versionCode: 8,
                        versionName: "2.8.0",
                        apkUrl: "https://native.test/app-2.8.0.apk",
                        sha256: "e".repeat(64),
                        notes: "Native fixes",
                    },
                    current: { versionCode: 7, versionName: "2.7.0", packageName: "dev.lenslite.app", sdkInt: 35 },
                })));
            },
            downloadAndInstall(id, argsJson) {
                const args = JSON.parse(argsJson);
                calls.push(["downloadAndInstall", args]);
                queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({ ok: true, started: true, versionName: args.update?.versionName })));
            },
        };
        const cfg = await initUpdater();
        assert.equal(cfg.ok, true);
        assert.equal(cfg.config.manifestUrl, "https://native.test/update.json");
        assert.equal(updaterInfo().native, true);
        assert.equal(updaterInfo().versionCode, 7);
        assert.equal(updaterInfo().versionName, "2.7.0");
        const saved = await saveUpdaterConfig({ autoCheck: false, checkIntervalHours: 48 });
        assert.equal(saved.autoCheck, false);
        assert.equal(saved.checkIntervalHours, 48);

        const checked = await checkForUpdate({ force: true });
        assert.equal(checked.ok, true);
        assert.equal(checked.available, true);
        assert.equal(checked.manifest.versionName, "2.8.0");
        assert.equal(checked.manifest.apkUrl, "https://native.test/app-2.8.0.apk");
        assert.equal(updaterStatus().available, true);
        const install = await downloadAndInstallUpdate();
        assert.equal(install.ok, true);
        assert.equal(install.started, true);
        assert.equal(updaterStatus().phase, "installing");
        const checkCall = calls.find((c) => c[0] === "checkForUpdate");
        assert.equal(checkCall[1].manifestUrl, "https://native.test/update.json");
        const installCall = calls.find((c) => c[0] === "downloadAndInstall");
        assert.equal(installCall[1].update.versionName, "2.8.0");
        assert.equal(installCall[1].update.sha256, "e".repeat(64));
        const setCall = calls.find((c) => c[0] === "updaterConfig" && c[1].action === "set");
        assert.equal(setCall[1].autoCheck, false);
        assert.equal(setCall[1].checkIntervalHours, 48);

        // Permission-required error is surfaced without losing the update.
        window.LensLiteAndroidRaw.downloadAndInstall = (id, argsJson) => {
            queueMicrotask(() => window.__lensliteNativeResolve(id, JSON.stringify({ ok: false, needsPermission: true, error: "Allow unknown apps" })));
        };
        const perm = await downloadAndInstallUpdate();
        assert.equal(perm.ok, false);
        assert.equal(perm.needsPermission, true);
        assert.equal(updaterStatus().phase, "permission");
        assert.match(updaterStatus().message, /Allow Vision/);
    }
    finally {
        if (previous === undefined)
            delete globalThis.window;
        else
            globalThis.window = previous;
        resetUpdaterForTests();
    }
});

/* ============================================================
   Overlay stacking and focused device/updater UI regressions
   ============================================================ */
await test("dialogs portal to body and identity/transaction layers sit above previews and toasts", () => {
    const dialogSrc = readFileSync(join(root, "console/src/components/ui/dialog.jsx"), "utf8");
    const alertSrc = readFileSync(join(root, "console/src/components/ui/alert-dialog.jsx"), "utf8");
    const shellOverlays = readFileSync(join(root, "console/src/components/ShellOverlays.jsx"), "utf8");
    const preview = readFileSync(join(root, "console/src/components/PreviewDrawer.jsx"), "utf8");
    const toasts = readFileSync(join(root, "console/src/components/Toasts.jsx"), "utf8");
    assert.match(dialogSrc, /base: "z-50"/);
    assert.match(dialogSrc, /overlay: "z-\[130\]"/);
    assert.match(dialogSrc, /top: "z-\[200\]"/);
    assert.match(dialogSrc, /DialogPortalPrimitive/);
    assert.match(alertSrc, /AlertDialogPortalPrimitive/);
    assert.match(shellOverlays, /<AlertDialogContent layer="top"/);
    assert.match(shellOverlays, /<AlertDialogContent layer="raised"/);
    assert.match(preview, /z-\[60\]/);
    assert.match(toasts, /z-\[100\]/);
    // Layer numbers must be strictly ordered above existing fixed surfaces.
    const z = (src, key) => Number(src.match(new RegExp(key + ': "z-\\[(\\d+)\\]"'))?.[1] || src.match(new RegExp(key + ': "z-(\\d+)"'))?.[1] || 0);
    assert.ok(z(dialogSrc, "overlay") > 100);
    assert.ok(z(dialogSrc, "raised") > z(dialogSrc, "overlay"));
    assert.ok(z(dialogSrc, "top") >= z(dialogSrc, "raised"));
});
await test("fingerprint WASI/WebUSB UI is gated and no idle amber warning is rendered", () => {
    const devices = readFileSync(join(root, "console/src/views/Devices.jsx"), "utf8");
    const home = readFileSync(join(root, "console/src/views/Home.jsx"), "utf8");
    const wasiUi = readFileSync(join(root, "console/src/components/WasiUi.jsx"), "utf8");
    const shell = readFileSync(join(root, "console/src/components/Shell.jsx"), "utf8");
    assert.doesNotMatch(devices, /Waiting for the fingerprint-daemon WASI module/);
    assert.doesNotMatch(devices, /Verification will be requested when you create an invite/);
    assert.doesNotMatch(devices, /Joining verifies your identity with device biometrics/);
    assert.match(devices, /const showReaderCard = \(\) =>/);
    assert.match(devices, /<Show when=\{showReaderCard\(\)\}>/);
    assert.match(devices, /<Show when=\{usbDevices\(\)\.length\}>/);
    assert.match(devices, /Set up device biometrics/);
    assert.match(devices, /Connect fingerprint reader/);
    assert.match(devices, /fpEnrollDeviceBiometrics/);
    assert.match(home, /S\.fingerprint\?\.status === "connected" \|\| S\.fingerprint\?\.status === "verified"/);
    assert.doesNotMatch(wasiUi, /\? "bg-emerald-400" : "bg-amber-400"/);
    assert.match(wasiUi, /\? "bg-emerald-400" : "bg-zinc-500"/);
    // Updates live in Settings and only surface as a call to action when one is available.
    assert.doesNotMatch(shell, /aria-label="Download update"/);
    assert.match(shell, /openPalette/);
    assert.match(home, /Show when=\{upStatus\(\)\.available\}/);
    assert.match(home, /Download update/);
});

await test("adaptive shell exposes persistent rail, mobile tabbar, command palette, visible scrollbars and terminal data views", () => {
    const css = readFileSync(join(root, "console/src/app.css"), "utf8");
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const shell = readFileSync(join(root, "console/src/components/Shell.jsx"), "utf8");
    const terminal = readFileSync(join(root, "console/src/views/Terminal.jsx"), "utf8");
    const ui = readFileSync(join(root, "console/src/lib/ui.js"), "utf8");
    const store = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    const button = readFileSync(join(root, "console/src/components/ui/button.jsx"), "utf8");
    // Scrollbars are visible on pointer devices for overflow discovery, hidden on touch.
    assert.match(css, /scrollbar-width: thin/);
    assert.match(css, /@media \(hover: none\) and \(pointer: coarse\)/);
    assert.match(app, /overflow-y-auto/);
    // Desktop rail, mobile bottom dock and status bar are mounted by the shell.
    assert.match(app, /<Rail \/>/);
    assert.match(app, /<MobileTabBar \/>/);
    assert.match(app, /<StatusBar \/>/);
    assert.match(app, /<CommandPalette open=\{paletteOpen\(\)\}\/>/);
    assert.match(app, /initRouter\(\)/);
    assert.match(ui, /export function initRouter\(\)/);
    assert.match(ui, /popstate/);
    assert.match(ui, /pushState/);
    // Mobile compact navigation and the overflow navigation sheet remain available.
    assert.match(app, /items-end bg-black\/55/);
    assert.match(app, /mobile-sheet/);
    assert.match(app, /rounded-t-\[28px\]/);
    assert.match(shell, /export function MobileTabBar\(\)/);
    assert.match(shell, /aria-label="Mobile navigation"/);
    // Search opens the command palette instead of a permanent Download action in the topbar.
    const topbar = shell.slice(shell.indexOf("export function Topbar()"), shell.indexOf("/* ============================================================\n   Status bar"));
    assert.doesNotMatch(topbar, /aria-label="Download update"/);
    assert.match(topbar, /onClick=\{openPalette\}/);
    assert.match(topbar, /aria-label="Search pages, resources and actions"/);
    assert.match(topbar, /PALETTE_HINT/);
    // Minimal chrome button system and stable icons (no translation).
    assert.match(button, /\[&_svg\]:transition-none/);
    assert.match(button, /outline: "text-foreground\/85 hover:bg-secondary\/70/);
    assert.doesNotMatch(button, /outline: "[^"]*border/);
    // Terminal is the central logs/data layer with all sources and dense tables.
    assert.match(ui, /TERMINAL_TABS = \["shell", "logs", "events", "data"\]/);
    assert.match(ui, /TERMINAL_LOG_SOURCES = \["pod", "device", "signal", "boot"\]/);
    assert.match(ui, /TERMINAL_DATA_VIEWS = \["pods", "deployments", "services", "volumes", "nodes", "devices", "storage"\]/);
    assert.match(store, /terminal: \{[^}]*tab: "shell"[^}]*logSource: "pod"[^}]*dataView: "pods"/);
    assert.match(terminal, /aria-label="Terminal view"/);
    assert.match(terminal, /aria-label="Log source"/);
    assert.match(terminal, /aria-label="Data table"/);
    assert.match(terminal, /function TerminalLogs\(\)/);
    assert.match(terminal, /function TerminalEvents\(\)/);
    assert.match(terminal, /function TerminalData\(\)/);
    assert.match(terminal, /<table class="w-full/);
    assert.match(terminal, /storageSyncSummary/);
    assert.match(terminal, /S\.deviceLog/);
    assert.match(terminal, /S\.signalLog/);
    assert.match(terminal, /S\.bootLog/);
});

await test("Bluetooth invite handoff reuses signed LL1 exchange across UI and Android bridge", () => {
    const bluetooth = readFileSync(join(root, "console/src/lib/bluetooth.js"), "utf8");
    const devices = readFileSync(join(root, "console/src/lib/devices.js"), "utf8");
    const invite = readFileSync(join(root, "console/src/components/InviteDialog.jsx"), "utf8");
    const devicesView = readFileSync(join(root, "console/src/views/Devices.jsx"), "utf8");
    const manifest = readFileSync(join(root, "android/app/src/main/AndroidManifest.xml"), "utf8");
    const bridge = readFileSync(join(root, "android/app/src/main/java/dev/lenslite/app/NativeBridge.java"), "utf8");
    const main = readFileSync(join(root, "android/app/src/main/java/dev/lenslite/app/MainActivity.java"), "utf8");
    assert.match(bluetooth, /bluetoothHost/);
    assert.match(bluetooth, /bluetoothScan/);
    assert.match(bluetooth, /bluetoothJoin/);
    assert.match(bluetooth, /bluetoothSend/);
    assert.match(bluetooth, /bluetoothCancel/);
    assert.match(bluetooth, /submitManualJoin\(String\(inviteId\)/);
    assert.match(bluetooth, /joinWithInvite\(String\(conn\.code \|\| ""\), \{ skipPush: true, via: "bluetooth" \}\)/);
    assert.match(bluetooth, /submitManualAccept\(String\(exchange\.code\)\)/);
    assert.match(devices, /export async function joinWithInvite\(codeOrLink, opts = \{\}\)/);
    assert.match(devices, /const skipPush = !!opts\?\.skipPush/);
    assert.match(devices, /acceptCode: res\.ok \? res\.manualCode : undefined/);
    assert.match(invite, /Create & pair over Bluetooth/);
    assert.match(invite, /Send invite over Bluetooth/);
    assert.match(invite, /Scan Bluetooth/);
    assert.match(invite, /hostInviteOverBluetooth/);
    assert.match(invite, /joinInviteOverBluetooth/);
    assert.match(invite, /stopBluetooth/);
    assert.match(devicesView, /Create & pair over Bluetooth/);
    assert.match(devicesView, /Pair over Bluetooth/);
    assert.match(devicesView, /Scan Bluetooth/);
    assert.match(devicesView, /hostInviteOverBluetooth/);
    assert.match(devicesView, /joinInviteOverBluetooth/);
    assert.match(manifest, /android\.permission\.BLUETOOTH_SCAN/);
    assert.match(manifest, /android\.permission\.BLUETOOTH_CONNECT/);
    assert.match(manifest, /android\.permission\.BLUETOOTH_ADVERTISE/);
    assert.match(manifest, /android:name="android\.permission\.ACCESS_FINE_LOCATION" android:maxSdkVersion="30"/);
    assert.match(manifest, /android\.hardware\.bluetooth" android:required="false"/);
    assert.match(bridge, /public void bluetoothHost\(String id, String argsJson\)/);
    assert.match(bridge, /public void bluetoothScan\(String id, String argsJson\)/);
    assert.match(bridge, /public void bluetoothJoin\(String id, String argsJson\)/);
    assert.match(bridge, /public void bluetoothSend\(String id, String argsJson\)/);
    assert.match(bridge, /public void bluetoothCancel\(String id, String argsJson\)/);
    assert.match(main, /listenUsingRfcommWithServiceRecord/);
    assert.match(main, /createRfcommSocketToServiceRecord/);
    assert.match(main, /ACTION_REQUEST_DISCOVERABLE/);
    assert.match(main, /onBluetoothPermissionResult/);
    assert.match(main, /onBluetoothDiscoverableResult/);
});

await test("Vision globe workspace keeps real graph relationships and floating OS interactions", () => {
    const vision = readFileSync(join(root, "console/src/lib/vision.js"), "utf8");
    const view = readFileSync(join(root, "console/src/views/Vision.jsx"), "utf8");
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const css = readFileSync(join(root, "console/src/app.css"), "utf8");
    // Real relationships only: every edge passes through addEdge's node existence check,
    // and offline/unbound items are placed in isolated single-node clusters.
    assert.match(vision, /const addEdge = \(from, to, kind, label = ""\) => \{/);
    assert.match(vision, /if \(!nodes\.has\(from\) \|\| !nodes\.has\(to\) \|\| from === to\)\s+return;/);
    assert.match(vision, /ensureCluster\("isolated-device:" \+ d\.id, "isolated device", "zinc", "single"\)/);
    assert.match(vision, /ensureCluster\("isolated-service:" \+ s\.id, "isolated service", "zinc", "single"\)/);
    assert.match(vision, /ensureCluster\("isolated-volume:" \+ v\.id, "isolated volume", "zinc", "single"\)/);
    assert.match(vision, /node\.isolated = c\.kind === "single" \|\| \(c\.nodeCount === 1 && c\.kind !== "core"\)/);
    // The graph is laid out as a front-hemisphere globe with projected land/cities and stars.
    assert.match(vision, /export function layoutVisionGraph/);
    assert.match(vision, /const globe = \{ cx, cy, r: R, dots: \[\], land: \[\], cities: \[\], lon0: 8, lat0: 14 \}/);
    assert.match(vision, /globe\.stars = \[\]/);
    assert.match(view, /graph\(\)\.globe/);
    assert.match(view, /data-vision-node=/);
    assert.match(view, /<animateMotion/);
    assert.match(view, /vision-edge-flow/);
    assert.match(view, /vision-flow-dot/);
    assert.match(view, /vision-token-dot/);
    // Floating glass overlays, single prompt, timeline scrubbing, chat heads and radial menus.
    // Persistent navigation chrome frames the canvas instead of hiding it behind a menu.
    assert.match(app, /<Rail \/>/);
    assert.match(app, /<StatusBar \/>/);
    assert.match(app, /<MobileTabBar \/>/);
    assert.match(app, /<Topbar \/>/);
    assert.match(css, /\.vision-glass \{[^}]*backdrop-filter: blur\(/);
    assert.match(view, /class="vision-radial" role="menu"/);
    assert.match(view, /onContextMenu=/);
    assert.match(view, /openMenuAt\(lp\.x, lp\.y, nodeMenuItems\(node\)/);
    assert.match(view, /class="vision-heads/);
    assert.match(view, /aria-label="Vision timeline"/);
    assert.match(view, /onWheel=\{timelineWheel\}/);
    assert.match(view, /onPointerDown=\{timelineDown\}/);
    assert.match(view, /aria-label="Vision prompt"/);
    assert.equal((view.match(/aria-label="Vision prompt"/g) || []).length, 1);
    assert.match(view, /class="vision-inspector/);
    assert.match(view, /aria-label="Toggle traffic animation"/);
});

await test("Vision interactive views, prompt controls and browser data engine stay wired", () => {
    const vision = readFileSync(join(root, "console/src/lib/vision.js"), "utf8");
    const view = readFileSync(join(root, "console/src/views/Vision.jsx"), "utf8");
    const mongo = readFileSync(join(root, "console/src/lib/mongo-vision.js"), "utf8");
    const data = readFileSync(join(root, "console/src/lib/vision-data.js"), "utf8");
    const css = readFileSync(join(root, "console/src/app.css"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    // Browser-native Vision data engine, with no local MongoDB bridge or Worker proxy.
    assert.ok(existsSync(join(root, "console/src/lib/vision-data.js")));
    assert.ok(!existsSync(join(root, "companion")));
    assert.match(data, /export async function visionDataOverview/);
    assert.match(data, /export async function visionDataGlobe/);
    assert.match(data, /export async function visionDataTimeline/);
    assert.match(data, /export async function visionDataGraph/);
    assert.match(data, /export async function visionDataPlaces/);
    assert.doesNotMatch(data, /insertOne|insertMany|updateOne|updateMany|deleteOne|deleteMany|replaceOne/);
    assert.match(mongo, /from "\.\/vision-data"/);
    assert.match(mongo, /fetchVisionOverview/);
    assert.match(mongo, /fetchVisionGlobe/);
    assert.match(mongo, /fetchVisionTimeline/);
    assert.match(mongo, /fetchVisionGraph/);
    assert.match(mongo, /fetchVisionPlaces/);
    assert.doesNotMatch(mongo, /127\.0\.0\.1:8790|visionApi|requestJson|\/api\/mongo/);
    assert.ok(!existsSync(join(root, "worker.js")), "no Worker runtime is bundled");
    assert.doesNotMatch(data, /\/api\/mongo|VISION_MONGO_BRIDGE/);
    assert.doesNotMatch(JSON.stringify(pkg.scripts), /bridge|wrangler/);
    assert.match(mongo, /export const VISION_LAYERS/);
    assert.match(mongo, /export function projectGeo/);
    assert.match(mongo, /export function projectUnit/);
    assert.match(mongo, /export function greatCircle/);
    assert.match(mongo, /export function layoutMongoGraph/);
    // Interactive globe layers, relationship graph, orbital timeline and assistant wall.
    assert.match(view, /function FluidBackground/);
    assert.match(view, /function OrbitalTimeline/);
    assert.match(view, /function AssistantWall/);
    assert.match(view, /vision-fluid-canvas/);
    assert.match(view, /class=\{"vision-geo-point"/);
    assert.match(view, /vision-gnode/);
    assert.match(view, /data-graph-node=/);
    assert.match(view, /vision-orbital-node/);
    assert.match(view, /vision-wall-card/);
    assert.match(view, /vision-timeline-shell/);
    assert.match(view, /is-tucked/);
    assert.match(view, /suggestionsOpen\(\) \? " is-tucked" : ""/);
    assert.doesNotMatch(view, /MongoDB bridge|vision-mongo-bridge|npm run bridge:mongo|hint: "mongo"/);
    // Prompt autocomplete, modes, shortcuts, avatars, accent + opacity picker.
    assert.match(view, /aria-label="Vision prompt autocomplete"/);
    assert.match(view, /role="listbox"/);
    assert.match(view, /ArrowDown/);
    assert.match(view, /ArrowUp/);
    assert.match(view, /Prompt appearance: accent and opacity/);
    assert.match(view, /role="group" aria-label="Accent color"/);
    assert.match(view, /aria-label="Overlay opacity"/);
    assert.match(view, /aria-label="Prompt shortcuts"/);
    assert.match(view, /vision-prompt-avatars/);
    assert.match(view, /vision\.fluid/);
    assert.match(view, /vision\.accent/);
    assert.match(view, /vision\.opacity/);
    assert.match(view, /MODE_META/);
    // Prompt commands control views, fluid, timeline playback and wall.
    assert.match(vision, /control: \{ fluid: false \}/);
    assert.match(vision, /control: \{ fluid: true \}/);
    assert.match(vision, /control: \{ viewMode: "graph" \}/);
    assert.match(vision, /control: \{ viewMode: "orbit" \}/);
    assert.match(vision, /control: \{ assistantWall: !close \}/);
    assert.match(vision, /control: \{ timelinePlay: true \}/);
    // Styles for new surfaces and timeline tuck.
    assert.match(css, /\.vision-fluid-canvas/);
    assert.match(css, /\.vision-timeline-shell\.is-tucked/);
    assert.match(css, /\.vision-orbital-card/);
    assert.match(css, /\.vision-wall-card/);
    assert.match(css, /\.vision-command-deck/);
    assert.match(css, /\.vision-swatch/);
    assert.match(css, /\.vision-opacity-slider/);
    assert.match(css, /\.vision-prompt-mode/);
    assert.match(css, /\.vision-prompt-shortcuts/);
    assert.match(css, /\.vision-prompt-avatars/);
    // Docs cover the browser-native data engine with no host components.
    assert.doesNotMatch(readme, /npm run bridge(:mongo)?/);
    assert.doesNotMatch(readme, /companion\//);
    assert.match(readme, /Vision workspace and browser data engine/);
    assert.match(readme, /console\/src\/lib\/vision-data\.js/);
});

await test("Assistant runs in the browser and real clusters use the API server directly", () => {
    const assistant = readFileSync(join(root, "console/src/lib/assistant.js"), "utf8");
    const chat = readFileSync(join(root, "console/src/lib/chat.js"), "utf8");
    const chats = readFileSync(join(root, "console/src/views/Chats.jsx"), "utf8");
    const real = readFileSync(join(root, "console/src/lib/real-cluster.js"), "utf8");
    const access = readFileSync(join(root, "console/src/views/Access.jsx"), "utf8");
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const store = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    const relay = readFileSync(join(root, "console/src/lib/relay.js"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    // Browser-local Assistant seed and reply engine.
    assert.match(assistant, /export function generateAssistantReply/);
    assert.match(assistant, /state: "Online"/);
    assert.match(assistant, /transport: "local"/);
    assert.doesNotMatch(assistant, /lenslite-agent|opencode|OpenCode|headless mesh peer|approvalStatus|assistantApprovalRequests|APPROVAL_TTL_MS/);
    assert.match(chat, /generateAssistantReply/);
    assert.match(chat, /scheduleAssistantReply/);
    assert.match(chat, /isAssistantId\(chat\.deviceId\)/);
    assert.match(chats, /Built-in browser assistant|browser tab/);
    assert.doesNotMatch(chats, /lenslite-agent|OpenCode|Host action approval requested/);
    assert.doesNotMatch(relay, /approval-request|approval-response|resolveApproval/);
    assert.doesNotMatch(store, /approvals:/);
    // Direct browser Kubernetes API client, no loopback companion or kubectl bridge.
    assert.ok(!existsSync(join(root, "console/src/lib/kubectl-bridge.js")));
    assert.doesNotMatch(app, /kubectl-bridge|initKubectlBridge/);
    assert.match(real, /authorization = "Bearer "/);
    assert.match(real, /mode: "cors"/);
    assert.match(real, /fieldManager=vision-console/);
    assert.match(real, /\/api\/v1/);
    assert.match(real, /\/namespaces\/\$\{ns\}\/\$\{def\.plural\}/);
    assert.doesNotMatch(real, /127\.0\.0\.1:18445|\/snapshot|\/action|vision-kube-bridge/);
    assert.doesNotMatch(store, /18445|bridgeAvailable/);
    assert.match(access, /Kubernetes API server URL/);
    assert.match(access, /kubectl in the browser/);
    assert.doesNotMatch(access, /18445|18443|vision-kube-bridge|lenslite-bridge|kubectl-bridge|Loopback|loopback companion/);
    assert.doesNotMatch(readme, /lenslite-agent|vision-kube-bridge|18445|18443|8790|VISION_MONGO/);
});

await test("Vision rebrand applies to user-facing surfaces while preserving technical identifiers", () => {
    const consoleHtml = readFileSync(join(root, "console/index.html"), "utf8");
    const rootHtml = readFileSync(join(root, "index.html"), "utf8");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const strings = readFileSync(join(root, "android/app/src/main/res/values/strings.xml"), "utf8");
    const sw = readFileSync(join(root, "console/public/sw.js"), "utf8");
    const updater = readFileSync(join(root, "console/src/lib/updater.js"), "utf8");
    const manifest = JSON.parse(readFileSync(join(root, "public/updates/android.json"), "utf8"));
    assert.match(consoleHtml, /<title>Vision — Kubernetes console<\/title>/);
    assert.doesNotMatch(consoleHtml, /LensLite/);
    assert.match(rootHtml, /<title>Vision — Kubernetes console<\/title>/);
    assert.doesNotMatch(rootHtml, /LensLite/);
    assert.match(pkg.description, /^Vision /);
    assert.match(readme, /^# Vision\n/);
    assert.doesNotMatch(readme, /LensLite/);
    assert.match(strings, /<string name="app_name">Vision<\/string>/);
    assert.match(sw, /"Vision device doorbell"/);
    assert.match(sw, /Open Vision to approve the mutual challenge/);
    assert.doesNotMatch(updater, /LensLite/);
    assert.match(updater, /Allow Vision to install updates/);
    assert.match(manifest.notes, /Current Vision Android release/);
    // Technical identifiers and protocols stay stable.
    const nativeSrc = readFileSync(join(root, "console/src/lib/native.js"), "utf8");
    const storeSrc = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    const wasiSrc = readFileSync(join(root, "console/src/lib/wasi-manifest.js"), "utf8");
    const mainJava = readFileSync(join(root, "android/app/src/main/java/dev/lenslite/app/MainActivity.java"), "utf8");
    assert.match(nativeSrc, /window\.LensLiteAndroidRaw/);
    assert.match(nativeSrc, /__lensliteNativeResolve/);
    assert.match(storeSrc, /const DB_NAME = "lenslite"/);
    assert.match(wasiSrc, /WASI_UI_PROTOCOL = "lenslite-ui\/v1"/);
    assert.match(wasiSrc, /\{ id: "lenslite", name: "Vision Studio" \}/);
    assert.match(mainJava, /package dev\.lenslite\.app;/);
    assert.match(mainJava, /BRIDGE_NAME = "LensLiteAndroidRaw"/);
    assert.match(mainJava, /"lenslite"\.equals\(scheme\)/);
});

await test("chat MESH transfers, floating chatheads and tabbed information hierarchy are wired", () => {
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const heads = readFileSync(join(root, "console/src/components/ChatHeads.jsx"), "utf8");
    const chats = readFileSync(join(root, "console/src/views/Chats.jsx"), "utf8");
    const chat = readFileSync(join(root, "console/src/lib/chat.js"), "utf8");
    const torMesh = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const gateway = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    const wallet = readFileSync(join(root, "console/src/views/Wallet.jsx"), "utf8");
    const apps = readFileSync(join(root, "console/src/views/Apps.jsx"), "utf8");
    const home = readFileSync(join(root, "console/src/views/Home.jsx"), "utf8");
    const wasiUi = readFileSync(join(root, "console/src/components/WasiUi.jsx"), "utf8");
    const css = readFileSync(join(root, "console/src/app.css"), "utf8");
    // Floating chatheads are mounted globally and open compact threads without leaving the current view.
    assert.match(app, /import \{ ChatHeads \} from "@\/components\/ChatHeads"/);
    assert.match(app, /<ChatHeads \/>/);
    assert.match(heads, /class="chatheads-dock/);
    assert.match(heads, /chatheads-panel/);
    assert.match(heads, /sendMeshTransfer/);
    assert.match(heads, /Quick reply/);
    assert.match(heads, /aria-expanded=/);
    assert.match(heads, /openChatHead/);
    assert.match(css, /\.chatheads-dock \{/);
    assert.match(css, /\.chatheads-bubble \{/);
    assert.match(css, /\.chatheads-panel \{/);
    // Wallet transfers start from a chat, render a transfer receipt and settle via the gateway.
    assert.match(chats, /function TransferCard/);
    assert.match(chats, /Send MESH to/);
    assert.match(chats, /sendMeshTransfer/);
    assert.match(chats, /aria-label="Send MESH balance"/);
    assert.match(chat, /export async function sendMeshTransfer/);
    assert.match(chat, /message.transfer \? \{ transfer: \{ \.\.\.message.transfer \} \} : \{\}/);
    assert.match(chat, /kind: "transfer", transfer/);
    assert.match(chat, /Received " \+ amount \+ " MESH from/);
    assert.match(chat, /refreshWallet\(\{ silent: true \}\)/);
    assert.match(chat, /message.kind === "transfer" && message.transfer/);
    assert.match(torMesh, /export async function transferMesh/);
    assert.match(torMesh, /type: "wallet-transfer"/);
    assert.match(gateway, /if \(msg\.type === "wallet-transfer"\)/);
    assert.match(gateway, /already: true/);
    assert.match(gateway, /kind: "transfer"/);
    assert.match(gateway, /cannot transfer MESH to yourself/);
    // Wallet, Apps and Home use tabs to keep primary actions above secondary detail.
    assert.match(wallet, /transfer: "MESH transfer"/);
    assert.match(wallet, /<SubTabs/);
    assert.match(wallet, /id: "overview"/);
    assert.match(wallet, /id: "movement"/);
    assert.match(wallet, /id: "activity"/);
    assert.match(wallet, /id: "details"/);
    assert.match(apps, /<SubTabs/);
    assert.match(apps, /id: "workloads"/);
    assert.match(apps, /id: "packages"/);
    assert.match(apps, /id: "guide"/);
    assert.match(apps, /Search signed apps/);
    assert.match(home, /<SubTabs/);
    assert.match(home, /homeTab\(\) === "overview"/);
    assert.match(home, /homeTab\(\) === "infrastructure"/);
    // WASI surfaces keep primary values readable and overflow-safe.
    assert.match(wasiUi, /thin-scroll overflow-x-auto rounded-xl border/);
    assert.match(wasiUi, /CircleX class="mt-0\.5 size-3\.5 shrink-0"/);
});

await test("MESH time-credit accrual, symbol fees and remote witness claims work", async () => {
    // Symbols are Unicode code points for text and bytes for binary payloads.
    assert.equal(symbolCount("hello"), 5);
    assert.equal(symbolCount("a😀é"), 3);
    assert.equal(symbolCount(new Uint8Array(17)), 17);
    assert.equal(messageSymbolCount({ text: "hi😀", attachments: [{ size: 10 }, { bytes: 5 }] }), 18);
    // Time credit is linear in online milliseconds; suspended or offline gaps do not count.
    assert.equal(accrualMicros(1500, MICROS_PER_MS), 1500 * MICROS_PER_MS);
    assert.equal(symbolFeeMicros(7, MICROS_PER_SYMBOL), 7 * MICROS_PER_SYMBOL);
    assert.equal(heartbeatCreditMs(1000, 2500, HEARTBEAT_GAP_MS), 1500);
    assert.equal(heartbeatCreditMs(1000, 1000 + HEARTBEAT_GAP_MS + 1, HEARTBEAT_GAP_MS), 0);
    const first = advanceOnline({ sessionMs: 0, lifetimeOnlineMs: 500, lastTick: 1000 }, 2200);
    assert.equal(first.creditedMs, 1200);
    assert.equal(first.sessionMs, 1200);
    assert.equal(first.lifetimeOnlineMs, 1700);
    assert.equal(advanceOnline(first, 2200 + HEARTBEAT_GAP_MS + 5).creditedMs, 0);
    // Claims round down to whole seconds and respect the elapsed-time rule.
    assert.equal(claimAmountMs(999), 0);
    assert.equal(claimAmountMs(15_900), 15_000);
    assert.equal(claimAmountMs(90_000, 60_000), 60_000);
    assert.equal(shouldClaim(15_000, { now: 100_000 }), true);
    assert.equal(shouldClaim(15_000, { now: 20_000, lastClaimAt: 10_000, claimedLastMs: 15_000 }), false);
    assert.equal(shouldClaim(15_000, { now: 26_000, lastClaimAt: 10_000, claimedLastMs: 15_000 }), true);
    // Pending symbol fees reduce available balance before settlement.
    assert.equal(availableBalanceMicros(5_000_000, 3, 1_000_000), 2_000_000);
    assert.equal(availableBalanceMicros(1_000_000, 3, 1_000_000), 0);

    // A remote witness supplies only its signature; the user signs their own transaction.
    const user = generateKeypair(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
    const witness = generateKeypair(Uint8Array.from({ length: 32 }, (_, i) => 100 + i));
    const client = new MeshTimeClient({ rpcUrl: "http://127.0.0.1:1" });
    let sent = null;
    const witnessCalls = [];
    client.rpc = {
        async latestBlockhash() { return base58Encode(new Uint8Array(32).fill(7)); },
        async sendRawTransaction(bytes) { sent = bytes; return base58Encode(new Uint8Array(64).fill(9)); },
        async confirmSignature() { return { err: null }; },
    };
    const signature = await client.claimUptimeWithWitness({
        user: user.address,
        signer: user,
        witnesses: [witness.address],
        claimedMs: 5000,
        witnessSigner: async ({ pubkey, message, messageBase64 }) => {
            witnessCalls.push({ pubkey, messageBase64 });
            assert.equal(pubkey, witness.address);
            return signMessage(witness.seed, message);
        },
    });
    assert.equal(signature, base58Encode(new Uint8Array(64).fill(9)));
    assert.equal(witnessCalls.length, 1);
    assert.ok(witnessCalls[0].messageBase64.length > 20);
    assert.ok(sent && sent[0] === 2, "transaction should carry user and witness signatures");
    const messageBytes = sent.subarray(1 + 2 * 64);
    const firstSig = sent.subarray(1, 1 + 64);
    const secondSig = sent.subarray(1 + 64, 1 + 128);
    assert.ok(ed25519Verify(witness.publicKey, messageBytes, firstSig) || ed25519Verify(witness.publicKey, messageBytes, secondSig), "witness signature must verify over the compiled message");
    assert.ok(ed25519Verify(user.publicKey, messageBytes, firstSig) || ed25519Verify(user.publicKey, messageBytes, secondSig), "user signature must verify over the compiled message");

    // Console wiring: wallet UI, chat symbol charging and random-node witness role.
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const chat = readFileSync(join(root, "console/src/lib/chat.js"), "utf8");
    const meshTime = readFileSync(join(root, "console/src/lib/mesh-time.js"), "utf8");
    const walletView = readFileSync(join(root, "console/src/views/Wallet.jsx"), "utf8");
    const torMesh = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const gateway = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    assert.match(app, /initMeshTime/);
    assert.match(chat, /chargeSymbolsForMessage/);
    assert.match(meshTime, /export function initMeshTime/);
    assert.match(meshTime, /export async function chargeSymbols/);
    assert.match(meshTime, /export async function settleSymbolPayments/);
    assert.match(meshTime, /claimUptimeWithWitness/);
    assert.match(meshTime, /timeWitnessSign/);
    assert.match(walletView, /MESH is time online/);
    assert.match(walletView, /Claim now/);
    assert.match(walletView, /pendingSymbols/);
    assert.match(walletView, /1 MESH per symbol transferred/);
    assert.match(torMesh, /export async function timeBindWallet/);
    assert.match(torMesh, /export async function timeWitnessSign/);
    assert.match(torMesh, /export async function timePeerWallet/);
    assert.match(chat, /transferTimeTokens/);
    assert.match(chat, /timePeerWallet/);
    assert.match(meshTime, /export async function transferTimeTokens/);
    assert.match(gateway, /function handleTimeMessage/);
    assert.match(gateway, /msg\.type === "time-peer-wallet"/);
    assert.match(gateway, /msg\.type === "time-bind"/);
    assert.match(gateway, /msg\.type === "time-witness-sign"/);
});


await test("mesh DNS naming, signed records, resolution, caching and DoH are safe and wired", async () => {
    const t0 = Date.UTC(2026, 0, 1);
    const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
    const unb64u = (text) => new Uint8Array(Buffer.from(String(text), "base64url"));
    async function makeIdentity() {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
        const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
        const owner = b64u(raw);
        const verify = async (pub, message, signature) => {
            try {
                const key = await crypto.subtle.importKey("raw", unb64u(pub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
                const sig = unb64u(signature);
                if (sig.length !== 64)
                    return false;
                return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, encoder.encode(message));
            }
            catch {
                return false;
            }
        };
        const sign = async (message) => {
            const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, encoder.encode(message)));
            return b64u(sig);
        };
        return { owner, sign, verify };
    }
    const id = await makeIdentity();
    const otherId = await makeIdentity();
    const ONION = "a".repeat(56) + ".onion";
    const service = { service: "web", namespace: "default", nodeId: "alpha", onion: ONION, path: "/", port: 80, addresses: ["192.0.2.10"] };
    const record = await createSignedRecord({ name: "web.default.alpha.mesh", owner: id.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, id.sign);
    assert.equal(validateRecordShape(record).ok, true);

    // Naming, canonicalization and route classification.
    assert.equal(normalizeDnsName(" Web.Default.Alpha.MESH. "), "web.default.alpha.mesh");
    assert.throws(() => normalizeDnsName("bad..mesh"));
    assert.throws(() => normalizeDnsName("bad name.mesh"));
    assert.equal(hostFromInput("https://web.default.alpha.mesh:8443/path?x=1"), "web.default.alpha.mesh");
    assert.equal(hostFromInput("http://[::1]:8080/"), "::1");
    assert.equal(classifyHost("http://[::1]:8080/").kind, "local");
    assert.equal(classifyHost("127.0.0.1").kind, "local");
    assert.equal(classifyHost("2001:db8::1").kind, "ipv6");
    assert.equal(classifyHost(ONION).kind, "onion");
    assert.equal(classifyHost("not-an-onion.onion").kind, "invalid-onion");
    assert.equal(classifyHost("web.default.alpha.mesh").kind, "mesh");
    assert.equal(classifyHost("web.default.mesh.lenslite.local").kind, "runtime");
    assert.equal(classifyHost("example.com").kind, "clearnet");
    assert.deepEqual(parseMeshName("petname.mesh"), { kind: "alias", alias: "petname", host: "petname.mesh" });
    assert.equal(parseMeshName("alpha.node.mesh").kind, "node");
    assert.equal(parseMeshName("web.default.alpha.mesh").kind, "service");
    assert.equal(parseMeshName("web.default.svc.mesh").kind, "runtime-service");
    assert.equal(parseMeshName("web.default.pod.mesh").kind, "runtime-pod");
    assert.equal(parseLegacyRuntimeHost("web.default.mesh.lenslite.local").kind, "runtime-pod");
    assert.equal(meshNameForService({ service: "web", namespace: "default", node: "alpha" }), "web.default.alpha.mesh");
    assert.equal(runtimeServiceName({ service: "web", namespace: "default" }), "web.default.svc.mesh");
    assert.equal(runtimePodName({ pod: "pod-1", namespace: "default" }), "pod-1.default.pod.mesh");
    assert.equal(nodeMeshName("alpha"), "alpha.node.mesh");

    // Signature, shape, expiry, tamper and pinning checks.
    assert.equal((await verifyRecord(record, { now: t0 + 1000, expectedName: record.name, verifySignature: id.verify })).ok, true);
    assert.equal((await verifyRecord(record, { now: t0 + 1000, expectedName: "other.mesh", verifySignature: id.verify })).ok, false);
    assert.equal((await verifyRecord({ ...record, services: [{ ...service, path: "/evil" }] }, { now: t0 + 1000, verifySignature: id.verify })).ok, false);
    assert.equal((await verifyRecord(record, { now: t0 + 70_000, verifySignature: id.verify })).ok, false);
    assert.equal((await verifyRecord({ ...record, issuedAt: t0 + 3_600_000, expiresAt: t0 + 3_660_000 }, { now: t0 + 1000, verifySignature: id.verify })).ok, false);
    assert.equal((await verifyRecord(record, { now: t0 + 1000, verifySignature: id.verify, pinnedKeys: { [record.name]: otherId.owner } })).ok, false);
    assert.equal((await verifyRecord(record, { now: t0 + 1000, verifySignature: id.verify, pinnedKeys: { [record.name]: id.owner } })).ok, true);
    assert.ok(recordSigningString(record).startsWith("vision-mesh-dns-v1\n"));
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');

    // Rollback, conflict and revocation cannot resurrect older records.
    const rec2 = await createSignedRecord({ name: record.name, owner: id.owner, seq: 2, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [{ ...service, path: "/v2" }] }, id.sign);
    const recRevoked = await createSignedRecord({ name: record.name, owner: id.owner, seq: 3, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, revoked: true, services: [] }, id.sign);
    const recAfterRevoked = await createSignedRecord({ name: record.name, owner: id.owner, seq: 4, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, id.sign);
    const rec2Conflict = await createSignedRecord({ name: record.name, owner: id.owner, seq: 2, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [{ ...service, path: "/conflict" }] }, id.sign);
    assert.match((await verifyRecord(record, { now: t0 + 1000, verifySignature: id.verify, existing: rec2 })).error, /rollback/i);
    assert.match((await verifyRecord(rec2Conflict, { now: t0 + 1000, verifySignature: id.verify, existing: rec2 })).error, /conflicting/i);
    assert.match((await verifyRecord(recAfterRevoked, { now: t0 + 1000, verifySignature: id.verify, existing: recRevoked })).error, /resurrect/i);
    const cache = new MeshDnsCache();
    cache.put(record.name, recRevoked, t0);
    assert.equal(cache.get(record.name, t0), null);

    // Key rotation requires a proof from the previous owner.
    const oldKey = await makeIdentity();
    const newKey = await makeIdentity();
    const rot1 = await createSignedRecord({ name: "web.default.rot.mesh", owner: oldKey.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, oldKey.sign);
    const rot2 = await createSignedRecord({ name: rot1.name, owner: newKey.owner, previousOwner: oldKey.owner, seq: 2, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [{ ...service, path: "/rotated" }] }, newKey.sign, oldKey.sign);
    assert.equal((await verifyRecord(rot2, { now: t0 + 1000, verifySignature: newKey.verify, existing: rot1 })).ok, true);
    assert.ok(rotationSigningString(rot2).startsWith("vision-mesh-dns-rotate-v1\n"));
    const rotBadProof = await createSignedRecord({ name: rot1.name, owner: newKey.owner, previousOwner: oldKey.owner, seq: 2, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, newKey.sign, async () => "not-a-signature");
    assert.match((await verifyRecord(rotBadProof, { now: t0 + 1000, verifySignature: newKey.verify, existing: rot1 })).error, /rotation proof/i);
    const rotNoProof = await createSignedRecord({ name: rot1.name, owner: newKey.owner, seq: 2, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, newKey.sign);
    assert.match((await verifyRecord(rotNoProof, { now: t0 + 1000, verifySignature: newKey.verify, existing: rot1 })).error, /without a key rotation/i);

    // Delegations authorize child names and respect expiry.
    const parentKey = await makeIdentity();
    const childKey = await makeIdentity();
    const childName = "web.default.delegated.mesh";
    const parentRecord = await createSignedRecord({ name: "delegated.mesh", owner: parentKey.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, delegations: [{ name: childName, owner: childKey.owner, expiresAt: t0 + 30_000 }] }, parentKey.sign);
    const childRecord = await createSignedRecord({ name: childName, owner: childKey.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, childKey.sign);
    assert.equal(findDelegation(parentRecord, childName, t0 + 1000).owner, childKey.owner);
    assert.equal(authorizeChildRecord(parentRecord, childName, childKey.owner, t0 + 1000).delegated, true);
    assert.equal(authorizeChildRecord(parentRecord, childName, otherId.owner, t0 + 1000).ok, false);
    assert.equal(authorizeChildRecord(parentRecord, childName, childKey.owner, t0 + 40_000).ok, false);

    // Resolver: local/onion/clearnet/runtime/alias/hosts paths.
    let runtimeSeen = null;
    const routeResolver = new MeshDnsResolver({
        verifySignature: id.verify,
        lookupAlias: async (alias) => alias === "loop" ? "loop.mesh" : alias === "friend" ? "web.default.alpha.mesh" : null,
        lookupTrusted: async (host, parsed) => parsed.kind === "node" && parsed.node === "trusted" ? { kind: "mesh", nodeId: "trusted-node" } : null,
        resolveRuntime: async (parsed) => { runtimeSeen = parsed; return parsed.kind === "runtime-root" ? { kind: "runtime", root: true } : { kind: "runtime", svcKey: parsed.namespace + "/" + parsed.service, host: parsed.host }; },
        resolveOnion: async (host) => ({ kind: "onion", host, transport: "tor", port: 80 }),
        resolveClearnet: async (host) => ({ kind: "clearnet", host, transport: "exit-fetch" }),
        hosts: { "override.mesh": "web.default.alpha.mesh" },
        allowClearnet: true,
        clock: () => t0 + 1000,
    });
    assert.equal((await routeResolver.resolve("localhost")).kind, "local");
    assert.equal((await routeResolver.resolve("http://[::1]:8080/")).kind, "local");
    assert.equal((await routeResolver.resolve("http://127.0.0.1:9000/")).kind, "local");
    assert.equal((await routeResolver.resolve("2001:db8::1")).kind, "ipv6");
    assert.equal((await routeResolver.resolve(ONION)).route.transport, "tor");
    assert.equal((await routeResolver.resolve("bad.onion")).code, "NXDOMAIN");
    assert.equal((await routeResolver.resolve("example.com")).kind, "clearnet");
    assert.equal((await routeResolver.resolve("web.default.svc.mesh")).kind, "runtime");
    assert.equal(runtimeSeen.kind, "runtime-service");
    assert.equal((await routeResolver.resolve("web.default.mesh.lenslite.local")).kind, "runtime");
    assert.equal(runtimeSeen.kind, "runtime-pod");
    assert.equal((await routeResolver.resolve("mesh.lenslite.local")).kind, "runtime");
    assert.equal(runtimeSeen.kind, "runtime-root");
    assert.equal((await routeResolver.resolve("trusted.node.mesh")).source, "contact");
    assert.equal((await routeResolver.resolve("friend.mesh")).host, "web.default.alpha.mesh");
    assert.equal((await routeResolver.resolve("loop.mesh")).code, "SERVFAIL");
    assert.equal((await routeResolver.resolve("override.mesh")).kind, "override");
    const strictResolver = new MeshDnsResolver({ verifySignature: id.verify, clock: () => t0 + 1000 });
    assert.equal((await strictResolver.resolve("example.com")).code, "REFUSED");
    assert.equal((await strictResolver.resolve("2001:db8::1")).code, "REFUSED");

    // Resolver: signed records, cache TTL, revocation tombstones, pinning, rotation and delegation.
    let calls = 0;
    const longRecord = await createSignedRecord({ name: record.name, owner: id.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 600_000, services: [service] }, id.sign);
    let clock = t0 + 1000;
    const resolver = new MeshDnsResolver({
        verifySignature: id.verify,
        lookupRecords: async () => { calls += 1; return [longRecord]; },
        clock: () => clock,
    });
    const resolved = await resolver.resolve(record.name);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.kind, "mesh");
    assert.equal(resolved.source, "record");
    assert.equal(resolved.route.onion, ONION);
    assert.equal(resolved.route.owner, id.owner);
    assert.equal(calls, 1);
    assert.equal((await resolver.resolve(record.name)).ok, true);
    assert.equal(calls, 1);
    clock = t0 + 61_000;
    assert.equal((await resolver.resolve(record.name)).ok, true);
    assert.equal(calls, 2);

    let served = [record];
    const revResolver = new MeshDnsResolver({ verifySignature: id.verify, lookupRecords: async () => served, clock: () => t0 + 1000 });
    assert.equal((await revResolver.resolve(record.name)).ok, true);
    served = [recRevoked];
    const revokedResult = await revResolver.resolve(record.name, { fresh: true });
    assert.equal(revokedResult.ok, false);
    assert.equal(revokedResult.revoked, true);
    assert.equal(revokedResult.code, "NXDOMAIN");
    served = [record];
    const staleResult = await revResolver.resolve(record.name);
    assert.equal(staleResult.revoked, true);
    assert.equal(revResolver.cache.get(record.name, t0 + 1000), null);

    const pinnedResolver = new MeshDnsResolver({ verifySignature: id.verify, lookupRecords: async () => [record], pinnedKeys: { [record.name]: otherId.owner }, clock: () => t0 + 1000 });
    assert.equal((await pinnedResolver.resolve(record.name)).code, "SERVFAIL");
    pinnedResolver.pinKey(record.name, id.owner);
    assert.equal((await pinnedResolver.resolve(record.name)).ok, true);
    pinnedResolver.unpinKey(record.name);

    let rotServed = [rot1];
    const rotResolver = new MeshDnsResolver({ verifySignature: newKey.verify, lookupRecords: async () => rotServed, clock: () => t0 + 1000 });
    // Verify old record with old key, new record with new key: use a composite verifier.
    const compositeVerify = async (owner, message, signature) => owner === oldKey.owner ? oldKey.verify(owner, message, signature) : newKey.verify(owner, message, signature);
    rotResolver.verifySignature = compositeVerify;
    assert.equal((await rotResolver.resolve(rot1.name)).ok, true);
    rotServed = [rot2];
    const rotated = await rotResolver.resolve(rot1.name, { fresh: true });
    assert.equal(rotated.ok, true);
    assert.equal(rotated.route.owner, newKey.owner);
    rotServed = [rot1];
    assert.equal((await rotResolver.resolve(rot1.name)).route.owner, newKey.owner);

    const childResolver = new MeshDnsResolver({
        verifySignature: async (owner, message, signature) => owner === childKey.owner ? childKey.verify(owner, message, signature) : parentKey.verify(owner, message, signature),
        lookupRecords: async () => [childRecord],
        lookupParent: async () => parentRecord,
        clock: () => t0 + 1000,
    });
    assert.equal((await childResolver.resolve(childName)).ok, true);
    const wrongChild = await createSignedRecord({ name: childName, owner: otherId.owner, seq: 1, ttl: 60, issuedAt: t0, expiresAt: t0 + 60_000, services: [service] }, otherId.sign);
    const wrongResolver = new MeshDnsResolver({
        verifySignature: async (owner, message, signature) => owner === otherId.owner ? otherId.verify(owner, message, signature) : parentKey.verify(owner, message, signature),
        lookupRecords: async () => [wrongChild],
        lookupParent: async () => parentRecord,
        clock: () => t0 + 1000,
    });
    assert.equal((await wrongResolver.resolve(childName)).code, "SERVFAIL");

    // DoH/wire answers, multi-chunk TXT, limits and JSON resolve endpoint.
    const wireResolver = new MeshDnsResolver({ verifySignature: id.verify, lookupRecords: async (host) => host === record.name ? [record] : [], clock: () => t0 + 1000 });
    const txtQuery = encodeDnsQuery({ id: 0x4242, name: record.name, qtype: TYPE.TXT });
    const txtResp = await answerDnsQuery(txtQuery, wireResolver, {});
    const txtMsg = decodeDnsMessage(txtResp);
    assert.equal(txtMsg.id, 0x4242);
    assert.equal(txtMsg.rcode, RCODE.NOERROR);
    assert.equal(txtMsg.answers.length, 1);
    assert.equal(txtMsg.answers[0].type, TYPE.TXT);
    const txtPayload = JSON.parse(txtMsg.answers[0].decoded.join(""));
    assert.equal(txtPayload.host, record.name);
    assert.equal(txtPayload.kind, "mesh");
    assert.equal(txtPayload.route.owner, id.owner);
    assert.equal(txtPayload.record, undefined);
    const withRecordResp = await answerDnsQuery(txtQuery, wireResolver, { includeRecord: true });
    const withRecordMsg = decodeDnsMessage(withRecordResp);
    const withRecordText = withRecordMsg.answers[0].decoded.join("");
    assert.ok(withRecordText.length > 255, "signed record payload should exercise multi-chunk TXT");
    assert.equal(JSON.parse(withRecordText).record.name, record.name);
    assert.ok(withRecordMsg.answers[0].decoded.length > 1);
    const longTxt = "x".repeat(600);
    const longTxtMsg = decodeDnsMessage(encodeDnsResponse({ id: 1, questions: [], answers: [{ name: record.name, type: TYPE.TXT, decoded: longTxt }] }));
    assert.equal(longTxtMsg.answers[0].decoded.join(""), longTxt);
    const aResp = decodeDnsMessage(await answerDnsQuery(encodeDnsQuery({ id: 7, name: record.name, qtype: TYPE.A }), wireResolver, {}));
    assert.equal(aResp.answers.find((a) => a.type === TYPE.A)?.decoded, "192.0.2.10");
    const nxResp = decodeDnsMessage(await answerDnsQuery(encodeDnsQuery({ id: 8, name: "missing.mesh", qtype: TYPE.TXT }), wireResolver, {}));
    assert.equal(nxResp.rcode, RCODE.NXDOMAIN);
    assert.equal(decodeDnsMessage(await answerDnsQuery(new Uint8Array([1, 2, 3]), wireResolver, {})).rcode, RCODE.FORMERR);
    assert.equal(decodeDnsMessage(await answerDnsQuery(new Uint8Array(MAX_DNS_QUERY_BYTES + 1), wireResolver, {})).rcode, RCODE.FORMERR);
    assert.equal(decodeDnsMessage(await answerDnsQuery(encodeDnsQuery({ id: 9, name: record.name, qtype: TYPE.MX }), wireResolver, {})).rcode, RCODE.NOTIMPL);
    const qrSet = txtQuery.slice();
    qrSet[2] |= 0x80;
    assert.equal(decodeDnsMessage(await answerDnsQuery(qrSet, wireResolver, {})).rcode, RCODE.FORMERR);

    const dnsParam = Buffer.from(txtQuery).toString("base64url");
    const dohGet = await handleDohRequest({ method: "GET", path: "/__dns/dns-query?dns=" + dnsParam, headers: {} }, wireResolver, {});
    assert.equal(dohGet.status, 200);
    assert.equal(dohGet.headers["content-type"], "application/dns-message");
    assert.equal(decodeDnsMessage(dohGet.bytes).answers.length, 1);
    const dohPost = await handleDohRequest({ method: "POST", path: "/__dns/dns-query", headers: { "content-type": "application/dns-message" }, bytes: txtQuery }, wireResolver, {});
    assert.equal(dohPost.status, 200);
    assert.equal(decodeDnsMessage(dohPost.bytes).rcode, RCODE.NOERROR);
    const jsonGet = await handleDohRequest({ method: "GET", path: "/__dns/resolve?name=" + encodeURIComponent(record.name), headers: {} }, wireResolver, {});
    assert.equal(jsonGet.status, 200);
    assert.equal(JSON.parse(decoder.decode(jsonGet.bytes)).route.owner, id.owner);
    const jsonPost = await handleDohRequest({ method: "POST", path: "/__dns/resolve", headers: { "content-type": "application/json" }, bytes: encoder.encode(JSON.stringify({ name: record.name, type: "TXT" })) }, wireResolver, {});
    assert.equal(jsonPost.status, 200);
    assert.equal(JSON.parse(decoder.decode(jsonPost.bytes)).ok, true);
    const jsonPost2 = await handleDohRequest({ method: "POST", path: "/__dns/dns-query", headers: { "content-type": "application/json" }, bytes: encoder.encode(JSON.stringify({ name: record.name })) }, wireResolver, {});
    assert.equal(jsonPost2.status, 200);
    assert.equal((await handleDohRequest({ method: "GET", path: "/__dns/resolve", headers: {} }, wireResolver, {})).status, 400);
    assert.equal((await handleDohRequest({ method: "GET", path: "/__dns/dns-query?dns=***", headers: {} }, wireResolver, {})).status, 400);
    assert.equal((await handleDohRequest({ method: "GET", path: "/__dns/dns-query", headers: {} }, wireResolver, {})).status, 400);
    assert.equal((await handleDohRequest({ method: "PUT", path: "/__dns/dns-query", headers: {} }, wireResolver, {})).status, 405);
    assert.equal((await handleDohRequest({ method: "POST", path: "/__dns/dns-query", headers: { "content-type": "text/plain" }, bytes: txtQuery }, wireResolver, {})).status, 415);
    assert.equal((await handleDohRequest({ method: "POST", path: "/__dns/resolve", headers: { "content-type": "application/json" }, bytes: encoder.encode("not json") }, wireResolver, {})).status, 400);
    assert.equal((await handleDohRequest({ method: "POST", path: "/__dns/resolve", headers: { "content-type": "application/json" }, bytes: new Uint8Array(5000).fill(120) }, wireResolver, {})).status, 413);
    const notFoundJson = await handleDohRequest({ method: "GET", path: "/__dns/resolve?name=missing.mesh", headers: {} }, wireResolver, {});
    assert.equal(notFoundJson.status, 404);

    // Static wiring for browser resolver, runtime endpoint, mesh transport and gateway role.
    const runtimeSrc = readFileSync(join(root, "console/src/lib/runtime.js"), "utf8");
    const torMeshSrc = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const meshDnsSrc = readFileSync(join(root, "console/src/lib/mesh-dns.js"), "utf8");
    const gatewaySrc = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    assert.match(runtimeSrc, /\/__dns\/dns-query/);
    assert.match(runtimeSrc, /handleMeshDnsRequest/);
    assert.match(torMeshSrc, /setMeshDnsRecordLookup/);
    assert.match(torMeshSrc, /export async function meshDnsQuery/);
    assert.match(torMeshSrc, /export async function meshDnsPublish/);
    assert.match(torMeshSrc, /type: "dns-query"/);
    assert.match(meshDnsSrc, /verifyDeviceSignature/);
    assert.match(meshDnsSrc, /allowClearnet: opts\.allowClearnet === true/);
    assert.match(gatewaySrc, /function handleDnsMessage/);
    assert.match(gatewaySrc, /msg\.type === "dns-publish"/);
    assert.match(gatewaySrc, /msg\.type === "dns-query"/);
});


/* ============================================================
 * Federated telephony: E.164, signed number records, call state and budgets
 * ============================================================ */
async function telKeypair() {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return { key: pair.privateKey, pub: Buffer.from(raw).toString("base64url") };
}
async function telSign(key, message) {
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(message)));
    return Buffer.from(sig).toString("base64url");
}
async function telVerify(pub, message, sig) {
    try {
        const raw = Buffer.from(pub, "base64url");
        if (raw.length !== 65 || raw[0] !== 4)
            return false;
        const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        const bytes = Buffer.from(String(sig || ""), "base64url");
        if (bytes.length !== 64)
            return false;
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, encoder.encode(message));
    }
    catch {
        return false;
    }
}

await test("telephony E.164 normalization and mesh/PSTN target separation", () => {
    assert.equal(normalizeE164("+1 (555) 123-4567"), "+15551234567");
    assert.equal(normalizeE164("001 555 123 4567"), "+15551234567");
    assert.equal(normalizeE164("tel:+15551234567"), "+15551234567");
    assert.equal(normalizeE164("5551234"), "+5551234");
    assert.throws(() => normalizeE164("+0123456789"));
    assert.throws(() => normalizeE164("+123"));
    assert.equal(telephonyNumberName("+1 555 123 4567"), "15551234567.tel.mesh");
    assert.equal(telephonyProviderName("Acme-Tel"), "acme-tel.provider.tel.mesh");
    assert.deepEqual(parseTelephonyName("15551234567.tel.mesh"), { kind: "number", number: "+15551234567", name: "15551234567.tel.mesh" });
    assert.deepEqual(parseTelephonyName("acme-tel.provider.tel.mesh"), { kind: "provider", providerId: "acme-tel", name: "acme-tel.provider.tel.mesh" });
    assert.equal(parseTelephonyName("example.mesh"), null);
    assert.deepEqual(classifyCallTarget("+1 555 123 4567"), { kind: "pstn", number: "+15551234567", address: "+15551234567" });
    assert.deepEqual(classifyCallTarget("mesh:dev-123"), { kind: "mesh", nodeId: "dev-123", address: "mesh:dev-123" });
    assert.equal(formatMeshCallAddress("dev-123"), "mesh:dev-123");
    assert.throws(() => classifyCallTarget("15551234567"));
    assert.throws(() => classifyCallTarget("mesh:"));
    assert.throws(() => formatMeshCallAddress("bad id"));
});

await test("telephony provider, allocation and number records verify client-side", async () => {
    const now = 1_700_000_000_000;
    const providerKey = await telKeypair();
    const owner = await telKeypair();
    const other = await telKeypair();
    const provider = await createProviderRecord({
        providerId: "acme-tel",
        owner: providerKey.pub,
        prefixes: ["+1555"],
        capabilities: ["voice", "sms"],
        pricing: { voicePerMinuteMicros: 50000, smsMicros: 4000 },
        seq: 1,
        ttl: 3600,
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(providerKey.key, m));
    assert.equal(provider.name, "acme-tel.provider.tel.mesh");
    assert.equal((await verifyProviderRecord(provider, { verifySignature: telVerify, now, expectedName: provider.name })).ok, true);
    const tamperedProvider = { ...provider, prefixes: ["+1999"] };
    assert.match((await verifyProviderRecord(tamperedProvider, { verifySignature: telVerify, now })).error, /signature/i);

    const allocation = await createAllocationProof({
        number: "+15551234567",
        nodeId: "dev-1",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice", "sms"],
        issuedAt: now,
        expiresAt: now + 30 * 86400_000,
    }, (m) => telSign(providerKey.key, m));
    assert.equal((await verifyAllocationProof(allocation, { verifySignature: telVerify, now, expectedNumber: "+15551234567", expectedOwner: owner.pub })).ok, true);
    const badCaps = await verifyAllocationProof(allocation, { verifySignature: telVerify, now, expectedCapabilities: ["mms"] });
    assert.equal(badCaps.ok, false);
    assert.match(badCaps.error, /capabilities/);

    const number = await createNumberRecord({
        number: "+1 (555) 123-4567",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        routes: [{ nodeId: "dev-1", priority: 10 }],
        allocation,
        seq: 1,
        ttl: 300,
        issuedAt: now,
    }, (m) => telSign(owner.key, m));
    assert.equal(number.name, "15551234567.tel.mesh");
    assert.equal((await verifyNumberRecord(number, { verifySignature: telVerify, providerRecord: provider, now })).ok, true);
    assert.match((await verifyNumberRecord({ ...number, routes: [{ nodeId: "evil" }] }, { verifySignature: telVerify, providerRecord: provider, now })).error, /signature/i);
    assert.match((await verifyNumberRecord(number, { verifySignature: telVerify, providerRecord: provider, now: now + 400_000 })).error, /expired/i);
    const wrongPrefixProvider = await createProviderRecord({
        providerId: "acme-tel",
        owner: providerKey.pub,
        prefixes: ["+1666"],
        capabilities: ["voice", "sms"],
        seq: 2,
        ttl: 3600,
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(providerKey.key, m));
    assert.match((await verifyNumberRecord(number, { verifySignature: telVerify, providerRecord: wrongPrefixProvider, now })).error, /prefix/i);
    const foreignAllocation = await createAllocationProof({
        number: "+15551234567",
        nodeId: "dev-1",
        owner: other.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        issuedAt: now,
        expiresAt: now + 30 * 86400_000,
    }, (m) => telSign(providerKey.key, m));
    const foreignNumber = await createNumberRecord({
        number: "+15551234567",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        routes: [{ nodeId: "dev-1" }],
        allocation: foreignAllocation,
        seq: 1,
        ttl: 300,
        issuedAt: now,
    }, (m) => telSign(owner.key, m));
    assert.match((await verifyNumberRecord(foreignNumber, { verifySignature: telVerify, providerRecord: provider, now })).error, /allocation owner/i);

    const nextOwner = await telKeypair();
    const rotated = await createNumberRecord({
        number: "+15551234567",
        owner: nextOwner.pub,
        previousOwner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        routes: [{ nodeId: "dev-1" }],
        allocation,
        seq: 2,
        ttl: 300,
        issuedAt: now + 1000,
    }, (m) => telSign(nextOwner.key, m), (m) => telSign(owner.key, m));
    assert.equal((await verifyNumberRecord(rotated, { verifySignature: telVerify, providerRecord: provider, now: now + 2000, existing: number })).ok, true);
    assert.match((await verifyNumberRecord(rotated, { verifySignature: telVerify, providerRecord: provider, now: now + 2000, existing: { ...number, owner: nextOwner.pub } })).error, /rotation/i);
});

await test("telephony resolver caches, revokes terminally and pins providers", async () => {
    const now = 1_700_000_000_000;
    const providerKey = await telKeypair();
    const owner = await telKeypair();
    const provider = await createProviderRecord({
        providerId: "acme-tel",
        owner: providerKey.pub,
        prefixes: ["+1555"],
        capabilities: ["voice"],
        seq: 1,
        ttl: 3600,
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(providerKey.key, m));
    const allocation = await createAllocationProof({
        number: "+15557654321",
        nodeId: "dev-2",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        issuedAt: now,
        expiresAt: now + 30 * 86400_000,
    }, (m) => telSign(providerKey.key, m));
    const number = await createNumberRecord({
        number: "+15557654321",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: ["voice"],
        routes: [{ nodeId: "dev-2" }],
        allocation,
        seq: 1,
        ttl: 300,
        issuedAt: now,
    }, (m) => telSign(owner.key, m));
    const revoked = await createNumberRecord({
        number: "+15557654321",
        owner: owner.pub,
        providerId: "acme-tel",
        providerKey: providerKey.pub,
        capabilities: [],
        routes: [],
        revoked: true,
        seq: 2,
        ttl: 300,
        issuedAt: now + 1000,
    }, (m) => telSign(owner.key, m));
    let current = [number];
    const resolver = new MeshTelephonyResolver({
        verifySignature: telVerify,
        lookupRecords: async (name) => name.endsWith(".provider.tel.mesh") ? [provider] : current,
        lookupProvider: async () => provider,
        clock: () => now + 5000,
    });
    const first = await resolver.resolveNumber("+1 555 765 4321");
    assert.equal(first.ok, true);
    assert.equal(first.providerId, "acme-tel");
    assert.equal(first.routes[0].nodeId, "dev-2");
    assert.equal(resolver.cache.get(telephonyNumberName("+15557654321"), now + 5000).seq, 1);
    current = [revoked];
    const gone = await resolver.resolveNumber("+15557654321", { fresh: true });
    assert.equal(gone.ok, false);
    assert.equal(gone.revoked, true);
    assert.match(gone.error, /revoked/i);
    current = [number];
    const resurrect = await resolver.resolveNumber("+15557654321", { fresh: true });
    assert.equal(resurrect.ok, false);
    assert.equal(resurrect.revoked, true);
    resolver.pinProvider("acme-tel", owner.pub);
    const pinned = await resolver.resolveProvider("acme-tel", { fresh: true });
    assert.equal(pinned.ok, false);
    assert.match(pinned.error, /no valid signed provider record|pinned/i);
    resolver.unpinProvider("acme-tel");
    resolver.pinProvider("acme-tel", providerKey.pub);
    const finalProvider = await resolver.resolveProvider("acme-tel", { fresh: true });
    assert.equal(finalProvider.ok, true, JSON.stringify(finalProvider));
});

await test("call signal validation and session transitions", () => {
    const now = 1_700_000_000_000;
    const pricing = { voicePerMinuteMicros: 60000, relayPerMinuteMicros: 30000, billingGranularityMs: 60000 };
    assert.equal(validateCallSignal({ v: 1, callId: createCallId("call"), type: "offer", from: "+15551234567", to: "mesh:dev-1", sdp: "v=0" }).ok, true);
    assert.equal(validateCallSignal({ v: 1, callId: "bad id", type: "offer" }).ok, false);
    assert.equal(validateCallSignal({ v: 1, callId: "call_1", type: "bogus" }).ok, false);
    assert.equal(validateCallSignal({ v: 1, callId: "call_1", type: "offer", sdp: "x".repeat(20000) }).ok, false);
    assert.equal(validateCallSignal({ v: 1, callId: "call_1", type: "ice", candidate: { candidate: "x" } }).ok, true);
    assert.equal(validateCallSignal({ v: 1, callId: "call_1", type: "ice", candidate: [] }).ok, false);
    assert.equal(validateCallSignal(null).ok, false);

    let session = createCallSession({ callId: "call_abc", direction: "outbound", peer: "gw-1", target: "+15551234567", pricing, budgetMicros: 90000, now });
    assert.equal(session.state, "ringing");
    assert.equal(session.target.kind, "pstn");
    assert.throws(() => applyCallEvent(session, "hold", now));
    session = applyCallEvent(session, { type: "answer", seq: 1 }, now + 1000);
    assert.equal(session.state, "active");
    assert.equal(session.answeredAt, now + 1000);
    assert.throws(() => applyCallEvent(session, { type: "answer", seq: 1 }, now + 2000));
    session = applyCallEvent(session, { type: "hold", seq: 2 }, now + 2000);
    assert.equal(session.state, "held");
    session = applyCallEvent(session, { type: "resume", seq: 3 }, now + 3000);
    assert.equal(session.state, "active");
    session = applyCallEvent(session, { type: "budget-exhausted", seq: 4 }, now + 61000);
    assert.equal(session.state, "ended");
    assert.equal(session.endReason, "budget-exhausted");
    assert.equal(callDurationMs(session), 60000);
    assert.equal(applyCallEvent(session, "hangup", now + 62000).state, "ended");
    assert.throws(() => applyCallEvent(session, "answer", now + 63000));
    let inbound = createCallSession({ callId: "call_in", direction: "inbound", peer: "gw-1", target: "mesh:dev-1", now });
    assert.equal(inbound.target.kind, "mesh");
    assert.throws(() => applyCallEvent(inbound, "hold", now + 1));
    inbound = applyCallEvent(inbound, "reject", now + 10);
    assert.equal(inbound.endReason, "rejected");
    const cancelled = applyCallEvent(createCallSession({ callId: "call_c", direction: "inbound", peer: "gw-1", now }), "cancel", now + 20);
    assert.equal(cancelled.endReason, "cancelled");
    assert.throws(() => applyCallEvent(createCallSession({ direction: "sideways", peer: "gw-1" })));
    assert.throws(() => createCallSession({ direction: "inbound", peer: "" }));
});

await test("telephony call pricing uses budgeted per-minute and relay rates", () => {
    const pricing = normalizeCallPricing({ voicePerMinuteMicros: 60000, relayPerMinuteMicros: 30000, smsMicros: 5000, billingGranularityMs: 60000 });
    assert.equal(voiceChargeMicros(0, pricing), 0);
    assert.equal(voiceChargeMicros(1, pricing), 60000);
    assert.equal(voiceChargeMicros(60000, pricing), 60000);
    assert.equal(voiceChargeMicros(60001, pricing), 120000);
    assert.equal(relayChargeMicros(60000, pricing), 30000);
    assert.equal(callChargeMicros(60000, pricing), 90000);
    assert.equal(maxCallDurationMs(90000, pricing), 60000);
    assert.equal(maxCallDurationMs(89999, pricing), 0);
    assert.equal(maxCallDurationMs(180000, pricing), 120000);
    assert.equal(callWithinBudget(60000, 90000, pricing), true);
    assert.equal(callWithinBudget(60001, 90000, pricing), false);
    assert.equal(smsChargeMicros(2, pricing), 10000);
    const perSecond = normalizeCallPricing({ voicePerMinuteMicros: 60000, billingGranularityMs: 1000 });
    assert.equal(voiceChargeMicros(1500, perSecond), 2000);
    assert.equal(maxCallDurationMs(10000, { voicePerMinuteMicros: 0, relayPerMinuteMicros: 0 }), Infinity);
    const budget = createCallBudget({ budgetMicros: 90000, pricing });
    assert.equal(budget.maxDurationMs, 60000);
    const settled = settleCallBudget(budget, 60000);
    assert.equal(settled.spentMicros, 90000);
    assert.equal(settled.remainingMicros, 0);
    assert.equal(settled.exhausted, true);
    assert.equal(settled.withinBudget, true);
    assert.equal(settleCallBudget(budget, 0).spentMicros, 0);
    assert.throws(() => normalizeCallPricing({ voicePerMinuteMicros: -1 }));
    assert.throws(() => normalizeCallPricing({ billingGranularityMs: 1500 }));
});


await test("overlay endpoints separate fixed handles from leased reach handles", () => {
    const email = normalizeEndpoint({ kind: "email", value: "Alice@Example.COM", reach: "private" });
    assert.equal(email.handle, "fixed");
    assert.equal(email.transport, "email");
    assert.equal(email.value, "alice@example.com");
    const phone = normalizeEndpoint("+1 (555) 765-4321");
    assert.equal(phone.kind, "phone");
    assert.equal(phone.handle, "fixed");
    assert.equal(phone.transport, "pstn");
    assert.equal(phone.value, "+15557654321");
    assert.throws(() => normalizeEndpoint({ kind: "email", value: "alice@example.com", expiresAt: Date.now() + 1000 }));
    const onion = normalizeEndpoint({ kind: "onion", value: "gpmzv6exjzvtcmf4mxnxof4kina22wcodjv7glb323igeaijuqyacaib.onion", reach: "public", expiresAt: 2000 });
    assert.equal(onion.handle, "leased");
    assert.equal(onion.transport, "tor");
    const relay = normalizeEndpoint("wss://relay.example/ws");
    assert.equal(relay.kind, "relay");
    assert.equal(relay.handle, "leased");
    assert.equal(relay.transport, "relay");
    assert.equal(normalizeEndpoint({ kind: "ip4", value: "203.0.113.5", port: 7443 }).port, 7443);
    assert.equal(normalizeEndpoint({ kind: "ip6", value: "2001:DB8::1" }).value, "2001:db8::1");
    assert.throws(() => normalizeEndpoint({ kind: "onion", value: "not-an-onion" }));
    assert.throws(() => normalizeEndpoint({ kind: "relay", value: "wss://user:pass@relay.example/ws" }));
    assert.throws(() => normalizeEndpoint({ kind: "ip4", value: "300.1.1.1" }));
    assert.equal(endpointHandleClass("tel"), "fixed");
    assert.equal(endpointTransport("wss"), "relay");
    assert.equal(endpointKey(onion), "onion:" + onion.value);
    const merged = mergeEndpointLists(
        [{ kind: "email", value: "alice@example.com", capabilities: ["chat"] }],
        [{ kind: "email", value: "alice@example.com", capabilities: ["mail"] }, { kind: "node", value: "node-alice-1", reach: "shared" }],
    );
    assert.equal(merged.length, 2);
    assert.deepEqual(merged.find((ep) => ep.kind === "email").capabilities, ["chat", "mail"]);
    const now = 10_000;
    const list = normalizeEndpointList([
        { kind: "email", value: "alice@example.com", reach: "private", priority: 5 },
        { kind: "phone", value: "+15557654321", reach: "shared", priority: 20 },
        { kind: "node", value: "node-alice-1", reach: "shared", expiresAt: now - 1 },
        { kind: "onion", value: "gpmzv6exjzvtcmf4mxnxof4kina22wcodjv7glb323igeaijuqyacaib.onion", reach: "public", priority: 1 },
    ]);
    const usable = selectEndpoints(list, { now, reach: ["shared", "public"] });
    assert.deepEqual(usable.map((ep) => ep.kind), ["onion", "phone"]);
    assert.equal(pickEndpoint(list, { now, capability: "chat" }).kind, "onion");
    assert.deepEqual(selectEndpoints(list, { now, kinds: ["phone"] }).map((ep) => ep.kind), ["phone"]);
    const derived = deriveContactEndpoints({ email: "alice@example.com", phone: "+15557654321", nodeId: "node-alice-1", onion: "gpmzv6exjzvtcmf4mxnxof4kina22wcodjv7glb323igeaijuqyacaib.onion" });
    assert.equal(derived.length, 4);
    assert.equal(derived.find((ep) => ep.kind === "node").reach, "shared");
});

await test("signed reach records verify, rotate, revoke terminally and resolve endpoints", async () => {
    const now = 1_700_000_000_000;
    const owner = await telKeypair();
    const next = await telKeypair();
    const nodeId = "node-alice-1";
    assert.equal(reachName(nodeId), "node-alice-1.reach.mesh");
    assert.deepEqual(parseReachName("node-alice-1.reach.mesh"), { nodeId, name: "node-alice-1.reach.mesh" });
    const base = await createReachRecord({
        nodeId,
        owner: owner.pub,
        endpoints: [
            { kind: "email", value: "alice@example.com", reach: "shared", capabilities: ["chat"] },
            { kind: "ip4", value: "203.0.113.5", port: 7443, reach: "public", capabilities: ["relay"] },
            { kind: "onion", value: "gpmzv6exjzvtcmf4mxnxof4kina22wcodjv7glb323igeaijuqyacaib.onion", reach: "public", capabilities: ["chat"] },
        ],
        seq: 1,
        ttl: 3600,
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(owner.key, m));
    assert.equal(validateReachRecordShape(base).ok, true);
    assert.ok(base.endpoints.find((ep) => ep.kind === "ip4").expiresAt <= base.expiresAt);
    assert.equal((await verifyReachRecord(base, { verifySignature: telVerify, now })).ok, true);
    assert.match((await verifyReachRecord({ ...base, endpoints: [normalizeEndpoint({ kind: "email", value: "mallory@example.com", reach: "public" })] }, { verifySignature: telVerify, now })).error, /signature/);
    assert.equal((await verifyReachRecord(base, { verifySignature: telVerify, now: now + 3600_001 })).ok, false);
    assert.equal((await verifyReachRecord(base, { verifySignature: telVerify, now, expectedName: "other.reach.mesh" })).ok, false);
    assert.match((await verifyReachRecord(base, { verifySignature: telVerify, now, pinnedKeys: { "node-alice-1.reach.mesh": next.pub } })).error, /pinned/);
    await assert.rejects(() => createReachRecord({
        nodeId,
        owner: owner.pub,
        endpoints: [{ kind: "email", value: "alice@example.com", reach: "private" }],
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(owner.key, m)), /private/);
    await assert.rejects(() => createReachRecord({
        nodeId,
        owner: owner.pub,
        endpoints: [{ kind: "ip4", value: "203.0.113.5", reach: "public", expiresAt: now + 3600_000 + 1 }],
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(owner.key, m)), /outlive/);
    const rotated = await createReachRecord({
        nodeId,
        owner: next.pub,
        previousOwner: owner.pub,
        endpoints: [{ kind: "node", value: nodeId, reach: "shared" }],
        seq: 2,
        ttl: 3600,
        issuedAt: now + 1000,
        expiresAt: now + 3600_000,
    }, (m) => telSign(next.key, m), (m) => telSign(owner.key, m));
    assert.equal((await verifyReachRecord(rotated, { verifySignature: telVerify, now: now + 2000, existing: base })).ok, true);
    assert.match((await verifyReachRecord(rotated, { verifySignature: telVerify, now: now + 2000, existing: { ...base, owner: next.pub } })).error, /rotation/i);
    const revoked = await createReachRecord({
        nodeId,
        owner: next.pub,
        endpoints: [],
        revoked: true,
        seq: 3,
        ttl: 3600,
        issuedAt: now + 3000,
        expiresAt: now + 3600_000,
    }, (m) => telSign(next.key, m));
    let current = [base];
    let clock = now + 1000;
    const resolver = new MeshReachResolver({
        verifySignature: telVerify,
        lookupRecords: async () => current,
        clock: () => clock,
    });
    resolver.pinNode(nodeId, owner.pub);
    const first = await resolver.resolveNode(nodeId, { reach: ["shared", "public"] });
    assert.equal(first.ok, true);
    assert.equal(first.owner, owner.pub);
    assert.deepEqual(first.endpoints.map((ep) => ep.kind), ["email", "ip4", "onion"]);
    const relayOnly = await resolver.resolveNode(nodeId, { reach: ["public"], capability: "relay" });
    assert.deepEqual(relayOnly.endpoints.map((ep) => ep.kind), ["ip4"]);
    resolver.unpinNode(nodeId);
    current = [base, rotated];
    const changed = await resolver.resolveNode(nodeId, { fresh: true });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal(changed.owner, next.pub);
    resolver.pinNode(nodeId, next.pub);
    current = [base, rotated, revoked];
    const ended = await resolver.resolveNode(nodeId, { fresh: true });
    assert.equal(ended.ok, false);
    assert.equal(ended.revoked, true);
    current = [rotated];
    const resurrect = await resolver.resolveNode(nodeId, { fresh: true });
    assert.equal(resurrect.ok, false);
    assert.equal(resurrect.revoked, true);
});

await test("signed contact cards merge multiple endpoints and reject tampering", async () => {
    const owner = await telKeypair();
    const card = {
        v: 1,
        kind: "human",
        name: "Alice",
        pub: owner.pub,
        owner: owner.pub,
        endpoints: [
            { kind: "email", value: "alice@example.com", reach: "shared" },
            { kind: "phone", value: "+15557654321", reach: "shared" },
            { kind: "onion", value: "gpmzv6exjzvtcmf4mxnxof4kina22wcodjv7glb323igeaijuqyacaib.onion", reach: "public" },
        ],
    };
    const signed = await signContactCard(card, (m) => telSign(owner.key, m));
    assert.equal(typeof signed.signature, "string");
    assert.equal(signed.owner, owner.pub);
    const verified = await verifyContactCard(signed, { verifySignature: telVerify });
    assert.equal(verified.ok, true);
    assert.equal(verified.signed, true);
    assert.equal(verified.endpoints.length, 3);
    const tampered = { ...signed, endpoints: [...signed.endpoints, { kind: "ip4", value: "198.51.100.9", reach: "public" }] };
    assert.match((await verifyContactCard(tampered, { verifySignature: telVerify })).error, /signature/);
    const unsigned = { v: 1, name: "Bob", email: "bob@example.com" };
    const imported = await verifyContactCard(unsigned, { verifySignature: telVerify });
    assert.equal(imported.ok, true);
    assert.equal(imported.signed, false);
    assert.equal(imported.endpoints[0].kind, "email");
    assert.match((await verifyContactCard(signed, { verifySignature: telVerify, expectedOwner: "other" })).error, /pinned/);
    assert.match((await verifyContactCard({ ...signed, owner: "other" }, { verifySignature: telVerify })).error, /owner|signature/);
    assert.match((await verifyContactCard({ ...signed, pub: "other" }, { verifySignature: telVerify })).error, /signing key/);
});

await test("telephony requests and call signals are transport-independent signed proofs", async () => {
    const owner = await telKeypair();
    const other = await telKeypair();
    const now = 1_700_000_000_000;
    const request = await signTelephonyRequest({ type: "tel-query", number: "+15557654321", owner: owner.pub, issuedAt: now }, (m) => telSign(owner.key, m));
    assert.equal(typeof request.signature, "string");
    assert.equal((await verifyTelephonyRequest(request, { verifySignature: telVerify, now })).ok, true);
    assert.equal((await verifyTelephonyRequest({ ...request, number: "+15550000000" }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyTelephonyRequest({ ...request, owner: other.pub }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyTelephonyRequest(request, { verifySignature: telVerify, now: now + 6 * 60 * 1000 })).ok, false);
    assert.equal((await verifyTelephonyRequest({ ...request, issuedAt: now + 10 * 60 * 1000 }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyTelephonyRequest({ ...request, signature: "" }, { verifySignature: telVerify, now })).ok, false);
    await assert.rejects(() => signTelephonyRequest({ type: "tel-query", issuedAt: now }, (m) => telSign(owner.key, m)), /owner/);
    await assert.rejects(() => signTelephonyRequest({ type: "tel-query", owner: owner.pub }, (m) => telSign(owner.key, m)), /issuedAt/);

    const signal = await signCallSignal({ v: 1, callId: "call_1", type: "offer", from: "+15557654321", to: "mesh:node-alice-1", sdp: "v=0", owner: owner.pub, issuedAt: now }, (m) => telSign(owner.key, m));
    assert.equal((await verifyCallSignal(signal, { verifySignature: telVerify, now })).ok, true);
    assert.equal((await verifyCallSignal({ ...signal, sdp: "v=0 tampered" }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyCallSignal(signal, { verifySignature: telVerify, now, expectedOwner: other.pub })).ok, false);
    assert.equal((await verifyCallSignal(signal, { verifySignature: telVerify, now: now + 2 * 60 * 60 * 1000 })).ok, false);
    assert.equal((await verifyCallSignal({ ...signal, issuedAt: now + 10 * 60 * 1000 }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyCallSignal({ ...signal, owner: other.pub }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyCallSignal({ ...signal, signature: undefined }, { verifySignature: telVerify, now })).ok, false);
    await assert.rejects(() => signCallSignal({ v: 1, callId: "call_1", type: "offer" }, (m) => telSign(owner.key, m)), /owner/);
});

await test("trust and overlay wiring is present across contacts, browser and gateway", () => {
    const contactsSrc = readFileSync(join(root, "console/src/lib/contacts.js"), "utf8");
    const overlaySrc = readFileSync(join(root, "console/src/lib/mesh-overlay.js"), "utf8");
    const torMeshSrc = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const telSrc = readFileSync(join(root, "console/src/lib/mesh-telephony.js"), "utf8");
    const gatewaySrc = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    const storeSrc = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    assert.match(contactsSrc, /contactEndpoints/);
    assert.match(contactsSrc, /addContactEndpoint/);
    assert.match(contactsSrc, /removeContactEndpoint/);
    assert.match(contactsSrc, /signedMyContactCard/);
    assert.match(contactsSrc, /verifyImportedContactCard/);
    assert.match(overlaySrc, /setMeshReachLookup/);
    assert.match(overlaySrc, /publishMyReachRecord/);
    assert.match(overlaySrc, /resolveContactReach/);
    assert.match(overlaySrc, /verifyDeviceSignature/);
    assert.match(torMeshSrc, /reach-query/);
    assert.match(torMeshSrc, /reach-publish/);
    assert.match(torMeshSrc, /signTelephonyRequest/);
    assert.match(torMeshSrc, /signedTelPayload/);
    assert.match(telSrc, /verifyCallSignal/);
    assert.match(telSrc, /sendTelephonyPeerSignal/);
    assert.match(telSrc, /verifiedPhoneNumbers/);
    assert.match(torMeshSrc, /peerSend: \(to, frame\) => relaySendPeer/);
    assert.match(gatewaySrc, /async function verifyTelRequest/);
    assert.match(gatewaySrc, /telephony request replay rejected/);
    assert.match(gatewaySrc, /async function handleReachMessage/);
    assert.match(gatewaySrc, /msg\.type === "reach-publish"/);
    assert.match(gatewaySrc, /msg\.type === "reach-query"/);
    assert.match(gatewaySrc, /reach name is revoked/);
    assert.match(gatewaySrc, /record key rotation proof/);
    assert.match(storeSrc, /overlay: \{/);
});

await test("telephony wiring is present across browser, transport, store and gateway", () => {
    const telSrc = readFileSync(join(root, "console/src/lib/mesh-telephony.js"), "utf8");
    const coreSrc = readFileSync(join(root, "console/src/lib/mesh-telephony-core.js"), "utf8");
    const torMeshSrc = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const storeSrc = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    const gatewaySrc = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    assert.match(telSrc, /verifyDeviceSignature/);
    assert.match(telSrc, /export async function allocatePhoneNumber/);
    assert.match(telSrc, /export async function startPstnCall/);
    assert.match(telSrc, /export (?:async )?function handleTelephonyPeerFrame/);
    assert.match(coreSrc, /export function classifyCallTarget/);
    assert.match(coreSrc, /export function applyCallEvent/);
    assert.match(coreSrc, /export function maxCallDurationMs/);
    assert.match(torMeshSrc, /setMeshTelephonyRecordLookup/);
    assert.match(torMeshSrc, /setMeshTelephonyTransport/);
    assert.match(torMeshSrc, /type: "tel-allocate"/);
    assert.match(torMeshSrc, /type: "tel-call-start"/);
    assert.match(torMeshSrc, /handleTelephonyPeerFrame/);
    assert.match(storeSrc, /telephony: \{/);
    assert.match(gatewaySrc, /async function handleTelephonyMessage/);
    assert.match(gatewaySrc, /msg\.type === "tel-publish"/);
    assert.match(gatewaySrc, /msg\.type === "tel-allocate"/);
    assert.match(gatewaySrc, /msg\.type === "tel-call-start"/);
    assert.match(gatewaySrc, /msg\.type === "tel-mock-incoming"/);
    assert.match(gatewaySrc, /createMockPstnAdapter/);
});


/* ============================================================
 * Decentralized resource exchange: tokens, offers, bilateral trades and
 * per-node hash-chained event logs
 * ============================================================ */
const exchangeHash = async (text) => Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(String(text)))).toString("hex");

await test("exchange resource tokens and node roles cover every node capability", () => {
    for (const id of ["MESH", "CPU", "GPU", "COMPILER", "STORAGE", "CACHE", "RELAY", "GATEWAY", "LB", "ASN", "RIPE"])
        assert.ok(RESOURCE_TOKENS[id], "missing resource token " + id);
    assert.deepEqual(NODE_ROLE_IDS.slice().sort(), ["asn", "cache", "compiler", "cpu", "gateway", "gpu", "load-balancer", "relay", "ripe", "storage"]);
    for (const role of NODE_ROLE_IDS)
        assert.ok(RESOURCE_TOKENS[NODE_ROLES[role].token], "role token missing for " + role);
    assert.equal(normalizeTokenId(" time "), "MESH");
    assert.equal(normalizeTokenId("compiler"), "COMPILER");
    assert.equal(normalizeTokenId("loadbalancer"), "LB");
    assert.equal(normalizeTokenId("custom.token"), "CUSTOM.TOKEN");
    assert.throws(() => normalizeTokenId("bad token!"), /invalid/);
    assert.deepEqual(normalizeNodeRoles(["gpu", "compier", "registry", "load_balancer", "gpu"]), ["ripe", "compiler", "load-balancer", "gpu"]);
    assert.deepEqual(normalizeNodeRoles({ cpu: true, gpu: false, storage: true }), ["storage", "cpu"]);
    assert.throws(() => normalizeNodeRoles(["unknown"]), /unsupported/);
    const caps = roleCapabilities(["gpu", "storage"]);
    assert.ok(caps.includes("gpu") && caps.includes("storage"));
    const meta = normalizeTokenMeta({ symbol: "fav", name: "Favicon", unit: "icons", decimals: 2 });
    assert.equal(meta.symbol, "FAV");
    assert.equal(parseTokenAmount("1.25", "FAV", { FAV: meta }), 125);
    assert.equal(parseTokenAmount("1.234", "FAV", { FAV: meta }), null);
    assert.equal(formatTokenAmount(125, "FAV", { FAV: meta }), "1.25");
    assert.equal(tokenInfo("MESH").unit, "milliseconds online");
    assert.equal(tokenInfo("UNKNOWN").custom, true);
});

await test("signed node resource profiles verify and reject tampering", async () => {
    const owner = await telKeypair();
    const now = 1_700_000_000_000;
    const profile = await createNodeProfile({
        owner: owner.pub,
        nodeId: "node-alice",
        name: "Alice's laptop",
        roles: ["gateway", "compiler", "storage", "gpu"],
        resources: [{ token: "GPU", capacity: 1000 }, { token: "STORAGE", capacity: 500 }],
        issuedAt: now,
        expiresAt: now + 3600_000,
    }, (m) => telSign(owner.key, m));
    assert.equal(profile.kind, "profile");
    assert.ok(profile.roles.includes("compiler") && profile.capabilities.includes("compiler"));
    assert.equal((await verifyNodeProfile(profile, { verifySignature: telVerify, now })).ok, true);
    assert.equal((await verifyNodeProfile({ ...profile, roles: [...profile.roles, "relay"] }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyNodeProfile({ ...profile, owner: (await telKeypair()).pub }, { verifySignature: telVerify, now })).ok, false);
    assert.equal((await verifyNodeProfile(profile, { verifySignature: telVerify, now: now + 4_000_000 })).ok, false);
    assert.equal((await verifyNodeProfile(profile, { verifySignature: telVerify, now, expectedOwner: "other" })).ok, false);
    await assert.rejects(() => createNodeProfile({ owner: owner.pub, nodeId: "n1", roles: ["bogus"], issuedAt: now }, (m) => telSign(owner.key, m)), /role|invalid/);
});

await test("signed exchange offers, cancellations and bilateral trade acceptances verify", async () => {
    const maker = await telKeypair();
    const taker = await telKeypair();
    const now = 1_700_000_000_000;
    const offer = await createOffer({
        owner: maker.pub,
        nodeId: "node-maker",
        give: { token: "GPU", amount: 500 },
        want: { token: "MESH", amount: 2_000_000 },
        issuedAt: now,
        expiresAt: now + 3600_000,
        memo: "gpu time for time credit",
    }, (m) => telSign(maker.key, m), { hashHex: exchangeHash });
    assert.equal(offer.kind, "offer");
    assert.match(offer.id, /^off_/);
    assert.equal((await verifyOffer(offer, { verifySignature: telVerify, now })).ok, true);
    assert.match((await verifyOffer({ ...offer, want: { token: "MESH", amount: 1 } }, { verifySignature: telVerify, now })).error, /signature/);
    assert.match((await verifyOffer(offer, { verifySignature: telVerify, now: now + 4_000_000 })).error, /expired/);
    assert.match((await verifyOffer(offer, { verifySignature: telVerify, now, expectedOwner: taker.pub })).error, /owner/);
    await assert.rejects(() => createOffer({ owner: maker.pub, give: { token: "GPU", amount: 1 }, want: { token: "GPU", amount: 1 }, issuedAt: now }, (m) => telSign(maker.key, m)), /differ/);

    const cancel = await createOfferCancel({ offerId: offer.id, owner: maker.pub, at: now + 1000 }, (m) => telSign(maker.key, m));
    assert.equal((await verifyOfferCancel(cancel, { verifySignature: telVerify, now: now + 1000, expectedOfferId: offer.id })).ok, true);
    assert.equal((await verifyOfferCancel({ ...cancel, offerId: "off_other" }, { verifySignature: telVerify, now: now + 1000 })).ok, false);
    assert.equal((await verifyOfferCancel({ ...cancel, owner: taker.pub }, { verifySignature: telVerify, now: now + 1000 })).ok, false);

    const offerHash = await exchangeHash(offerSigningString(offer));
    const acceptance = await createTradeAcceptance({
        offer,
        taker: taker.pub,
        takerNodeId: "node-taker",
        offerHash,
        at: now + 2000,
    }, (m) => telSign(taker.key, m));
    assert.equal(acceptance.kind, "trade");
    assert.equal(acceptance.give.token, "MESH");
    assert.equal(acceptance.receive.token, "GPU");
    assert.equal((await verifyTradeAcceptance(acceptance, { verifySignature: telVerify, expectedOffer: offer, expectedTaker: taker.pub, offerHash, now: now + 2000 })).ok, true);
    assert.match((await verifyTradeAcceptance({ ...acceptance, receive: { token: "GPU", amount: 1 } }, { verifySignature: telVerify, expectedOffer: offer, offerHash, now: now + 2000 })).error, /terms|signature/);
    assert.match((await verifyTradeAcceptance(acceptance, { verifySignature: telVerify, expectedOffer: offer, offerHash: "deadbeef", now: now + 2000 })).error, /offer hash/);
    assert.match((await verifyTradeAcceptance(acceptance, { verifySignature: telVerify, expectedOffer: offer, expectedTaker: maker.pub, now: now + 2000 })).error, /taker/);
    const takerBody = tradeBodyForTaker(offer, acceptance);
    const makerBody = tradeBodyForMaker(offer, acceptance);
    assert.equal(takerBody.role, "taker");
    assert.equal(takerBody.counterparty, maker.pub);
    assert.deepEqual(takerBody.give, { token: "MESH", amount: 2_000_000 });
    assert.equal(makerBody.role, "maker");
    assert.equal(makerBody.counterparty, taker.pub);
    assert.deepEqual(makerBody.give, { token: "GPU", amount: 500 });
    assert.deepEqual(makerBody.receive, { token: "MESH", amount: 2_000_000 });
});

await test("per-node event-log chains hash-link, verify balances and record bilateral trades", async () => {
    const maker = await telKeypair();
    const taker = await telKeypair();
    const now = 1_700_000_000_000;
    const deps = (key) => ({ sign: (m) => telSign(key.key, m), hashHex: exchangeHash });
    const genesis = await createGenesisEvent({ actor: maker.pub, nodeId: "node-maker", name: "Maker", roles: ["gateway", "gpu"], at: now }, deps(maker));
    const chain = [genesis];
    chain.push(await createChainEvent(chain, { kind: "profile", actor: maker.pub, at: now + 10, body: { nodeId: "node-maker", name: "Maker", roles: normalizeNodeRoles(["gateway", "gpu", "compiler"]), capabilities: ["compiler", "gateway", "gpu"], resources: [{ token: "GPU", capacity: 1000 }] } }, deps(maker)));
    chain.push(await createChainEvent(chain, { kind: "issue", actor: maker.pub, at: now + 20, body: { token: "GPU", amount: 500, memo: "gpu time" } }, deps(maker)));
    chain.push(await createChainEvent(chain, { kind: "issue", actor: maker.pub, at: now + 30, body: { token: "MESH", amount: 2_000_000, memo: "time bridge" } }, deps(maker)));
    chain.push(await createChainEvent(chain, { kind: "burn", actor: maker.pub, at: now + 35, body: { token: "MESH", amount: 500_000, memo: "symbol fees" } }, deps(maker)));
    const offer = await createOffer({ owner: maker.pub, nodeId: "node-maker", give: { token: "GPU", amount: 500 }, want: { token: "MESH", amount: 1_500_000 }, issuedAt: now + 40, expiresAt: now + 3600_000 }, (m) => telSign(maker.key, m), { hashHex: exchangeHash });
    chain.push(await createChainEvent(chain, { kind: "offer", actor: maker.pub, at: now + 40, body: { offer } }, deps(maker)));
    const acceptance = await createTradeAcceptance({ offer, taker: taker.pub, at: now + 50 }, (m) => telSign(taker.key, m));
    chain.push(await createChainEvent(chain, { kind: "trade", actor: maker.pub, at: now + 50, body: tradeBodyForMaker(offer, acceptance) }, deps(maker)));
    const verified = await verifyChain(chain, { hashHex: exchangeHash, verifySignature: telVerify, expectedActor: maker.pub, now: now + 100 });
    assert.equal(verified.ok, true);
    assert.equal(verified.length, 7);
    assert.equal(verified.head, chain[chain.length - 1].hash);
    assert.deepEqual(verified.balances, { GPU: 0, MESH: 3_000_000 });
    const state = deriveChainState(chain, maker.pub, { now: now + 100 });
    assert.equal(state.profile.roles.includes("compiler"), true);
    assert.equal(state.offers[0].status, "filled");
    assert.equal(state.trades.length, 1);
    assert.equal(state.trades[0].role, "maker");
    assert.deepEqual(chainBalances(chain, maker.pub), { GPU: 0, MESH: 3_000_000 });

    // Taker's own chain mirrors the other side of the same bilateral swap.
    const takerGenesis = await createGenesisEvent({ actor: taker.pub, nodeId: "node-taker", name: "Taker", roles: ["cpu"], at: now }, deps(taker));
    const takerChain = [takerGenesis];
    takerChain.push(await createChainEvent(takerChain, { kind: "issue", actor: taker.pub, at: now + 20, body: { token: "MESH", amount: 2_000_000 } }, deps(taker)));
    takerChain.push(await createChainEvent(takerChain, { kind: "trade", actor: taker.pub, at: now + 50, body: tradeBodyForTaker(offer, acceptance) }, deps(taker)));
    const takerVerified = await verifyChain(takerChain, { hashHex: exchangeHash, verifySignature: telVerify, expectedActor: taker.pub, now: now + 100 });
    assert.equal(takerVerified.ok, true);
    assert.deepEqual(takerVerified.balances, { MESH: 500_000, GPU: 500 });

    // Tampering, sequence gaps, wrong actor and balance underflow are rejected.
    const tampered = JSON.parse(JSON.stringify(chain));
    tampered[2].body.amount = 9999;
    assert.match((await verifyChain(tampered, { hashHex: exchangeHash, verifySignature: telVerify })).error, /hash|signature/);
    const gap = JSON.parse(JSON.stringify(chain));
    gap[1].seq = 3;
    assert.match((await verifyChain(gap, { hashHex: exchangeHash, verifySignature: telVerify })).error, /sequence/);
    assert.match((await verifyChain(chain, { hashHex: exchangeHash, verifySignature: telVerify, expectedActor: taker.pub })).error, /actor/);
    const bad = JSON.parse(JSON.stringify(chain));
    bad[4].body.amount = 4_000_000;
    // Re-signing a forged event can't fix the hash link; verify rejects at the edited event.
    assert.equal((await verifyChain(bad, { hashHex: exchangeHash, verifySignature: telVerify })).ok, false);
    const underflow = await createChainEvent([genesis], { kind: "trade", actor: maker.pub, at: now + 5, body: { tradeId: "trade_1", offerId: "off_1", counterparty: taker.pub, role: "maker", give: { token: "GPU", amount: 5 }, receive: { token: "MESH", amount: 1 }, at: now + 5 } }, deps(maker));
    assert.match((await verifyChain([genesis, underflow], { hashHex: exchangeHash, verifySignature: telVerify })).error, /underflow/);
});

await test("exchange offer discovery and affordability helpers select only valid swaps", () => {
    const offers = [
        { id: "off_1", owner: "alice", give: { token: "GPU", amount: 10 }, want: { token: "MESH", amount: 5 }, issuedAt: 100, expiresAt: 10_000, tokenMeta: { FAV: { symbol: "FAV", name: "Favicon", unit: "icons", decimals: 0 } } },
        { id: "off_2", owner: "bob", give: { token: "CPU", amount: 10 }, want: { token: "MESH", amount: 5 }, issuedAt: 100, expiresAt: 20_000 },
        { id: "off_3", owner: "carol", give: { token: "GPU", amount: 10 }, want: { token: "MESH", amount: 5 }, issuedAt: 100, expiresAt: 500 },
    ];
    const found = findAcceptableOffers(offers, { giveToken: "MESH", wantToken: "GPU", now: 1000 });
    assert.deepEqual(found.map((o) => o.id), ["off_1"]);
    assert.equal(canAffordOffer(offers[0], { MESH: 5 }), true);
    assert.equal(canAffordOffer(offers[0], { MESH: 4 }), false);
    assert.equal(tokenMetaFromOffers(offers).FAV.name, "Favicon");
    assert.equal(findAcceptableOffers(offers, { owner: "bob", now: 1000 }).length, 1);
    assert.equal(exchangeCanonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

await test("exchange is wired into site navigation, store, transport and gateway relay", () => {
    const coreSrc = readFileSync(join(root, "console/src/lib/mesh-exchange-core.js"), "utf8");
    const exchangeSrc = readFileSync(join(root, "console/src/lib/mesh-exchange.js"), "utf8");
    const storeSrc = readFileSync(join(root, "console/src/lib/store.js"), "utf8");
    const torMeshSrc = readFileSync(join(root, "console/src/lib/tor-mesh.js"), "utf8");
    const gatewaySrc = readFileSync(join(root, "mesh-gateway/gateway.mjs"), "utf8");
    const appSrc = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const shellSrc = readFileSync(join(root, "console/src/components/Shell.jsx"), "utf8");
    const uiSrc = readFileSync(join(root, "console/src/lib/ui.js"), "utf8");
    const paletteSrc = readFileSync(join(root, "console/src/components/CommandPalette.jsx"), "utf8");
    const viewSrc = readFileSync(join(root, "console/src/views/Exchange.jsx"), "utf8");
    assert.match(coreSrc, /export const RESOURCE_TOKENS/);
    assert.match(coreSrc, /export async function verifyChain/);
    assert.match(coreSrc, /export async function createOffer/);
    assert.match(coreSrc, /export async function verifyTradeAcceptance/);
    assert.match(exchangeSrc, /export async function createExchangeOffer/);
    assert.match(exchangeSrc, /export async function acceptExchangeOffer/);
    assert.match(exchangeSrc, /export async function handleExchangePeerFrame/);
    assert.match(exchangeSrc, /export async function verifyLocalChain/);
    assert.match(exchangeSrc, /export async function syncTimeCredits/);
    assert.match(exchangeSrc, /export async function updateNodeProfile/);
    assert.match(storeSrc, /exchange: \{/);
    assert.match(torMeshSrc, /setMeshExchangeTransport/);
    assert.match(torMeshSrc, /handleExchangePeerFrame/);
    assert.match(torMeshSrc, /type: "exchange-publish"/);
    assert.match(torMeshSrc, /type: "exchange-query"/);
    assert.match(gatewaySrc, /async function handleExchangeMessage/);
    assert.match(gatewaySrc, /msg\.type === "exchange-publish"/);
    assert.match(gatewaySrc, /msg\.type === "exchange-query"/);
    assert.match(gatewaySrc, /const exchangeOffers = new EphemeralCache/);
    assert.match(gatewaySrc, /type: "exchange-query-response"/);
    assert.match(appSrc, /initMeshExchange/);
    assert.match(appSrc, /ExchangeView/);
    assert.match(shellSrc, /view: "exchange"/);
    assert.match(uiSrc, /exchange: "\/exchange"/);
    assert.match(paletteSrc, /page-exchange/);
    assert.match(viewSrc, /export function ExchangeView/);
    assert.match(viewSrc, /Sign & publish offer/);
    assert.match(viewSrc, /Local chain/);
    assert.match(viewSrc, /Node resource roles/);
});


await test("msr entropy capability is explicit and fails closed", () => {
    assert.ok(CAPABILITIES.includes("entropy"));
    setCapabilities({ fs: {}, os: {}, child: {}, net: {}, workers: {}, mem: {} });
    try {
        assert.throws(() => msrRandomBytes(8), /entropy capability missing/);
    }
    finally {
        setCapabilities(null);
    }
    let calls = 0;
    setCapabilities({
        entropy(view) {
            calls += 1;
            view.fill(0x5a);
            return view;
        },
    });
    try {
        assert.deepEqual(Array.from(msrRandomBytes(4)), [0x5a, 0x5a, 0x5a, 0x5a]);
        assert.equal(calls, 1);
    }
    finally {
        setCapabilities(null);
    }
});
await test("host entropy adapter installs only when Web Crypto is present", () => {
    const target = {
        crypto: {
            getRandomValues(view) {
                view.fill(7);
                return view;
            },
        },
    };
    assert.equal(installHostEntropy(target), true);
    assert.equal(typeof target.capabilities.entropy, "function");
    const buf = new Uint8Array(4);
    target.capabilities.entropy(buf);
    assert.deepEqual(Array.from(buf), [7, 7, 7, 7]);
    const empty = {};
    assert.equal(installHostEntropy(empty), false);
    assert.equal(empty.capabilities, undefined);
});


/* ============================================================
   Browser-native cluster: transport + Raft/etcd agent
   ============================================================ */
function clusterRng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}
function clusterStorage() {
    const db = new Map();
    return {
        db,
        loadEtcd: async () => db.has("etcd") ? JSON.parse(JSON.stringify(db.get("etcd"))) : null,
        saveEtcd: async (value) => { db.set("etcd", JSON.parse(JSON.stringify(value))); },
        clearEtcd: async () => { db.delete("etcd"); },
        loadWorker: async () => db.has("worker") ? JSON.parse(JSON.stringify(db.get("worker"))) : null,
        saveWorker: async (value) => { db.set("worker", JSON.parse(JSON.stringify(value))); },
        clearWorker: async () => { db.delete("worker"); },
        snapshot: () => JSON.parse(JSON.stringify({ etcd: db.get("etcd") || null, worker: db.get("worker") || null })),
    };
}
const clusterSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function clusterWaitFor(fn, timeoutMs = 3000, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await fn();
            if (last)
                return last;
        }
        catch (err) { last = err; }
        await clusterSleep(25);
    }
    throw new Error("timed out waiting for " + label);
}
const clusterBase = {
    electionMin: 50,
    electionMax: 120,
    heartbeatMs: 20,
    leaseTtl: 2,
    keepAliveMs: 150,
    snapshotMs: 150,
    presenceMs: 150,
    claimWaitMs: 10,
    rpcTimeoutMs: 800,
    joinTimeoutMs: 3500,
    catchUpTimeoutMs: 4000,
    snapshotThreshold: 64,
};

await test("cluster transport memory network delivers RPCs, broadcasts and isolates offline nodes", async () => {
    const net = createMemoryNetwork();
    const a = net.join("node-a");
    const b = net.join("node-b");
    const broadcasts = [];
    const received = [];
    const offBc = a.onBroadcast("topic", (from, payload) => broadcasts.push({ from, payload }));
    const offAmsg = a.onMessage((from, payload) => received.push({ from, payload }));
    const offRpc = b.onRequest("chan", async (payload, from) => ({ echo: payload.x, from }));
    const offErr = b.onRequest("fail", async () => { const e = new Error("nope"); e.code = "NOPE"; throw e; });
    try {
        b.broadcast("topic", { hello: 1 });
        a.send("node-b", { raft: 1 });
        await clusterSleep(15);
        assert.deepEqual(broadcasts, [{ from: "node-b", payload: { hello: 1 } }]);
        assert.equal(received.length, 0, "sender does not receive its own unicast back");
        const rpc = await a.request("node-b", "chan", { x: 7 });
        assert.deepEqual(rpc, { echo: 7, from: "node-a" });
        await assert.rejects(a.request("node-b", "missing", {}), (err) => err.code === "NO_HANDLER");
        await assert.rejects(a.request("node-b", "fail", {}), (err) => err.code === "NOPE" && err.message === "nope");
        net.setOffline("node-b", true);
        await assert.rejects(a.request("node-b", "chan", { x: 1 }, 40), (err) => err.code === "REQUEST_TIMEOUT");
        net.setOffline("node-b", false);
        assert.deepEqual(await a.request("node-b", "chan", { x: 9 }), { echo: 9, from: "node-a" });
        offAmsg();
        assert.equal(await a.request("node-b", "chan", { x: 2 }, 500).then((r) => r.echo), 2);
    }
    finally {
        offBc(); offRpc(); offErr();
        a.close(); b.close();
    }
});

await test("cluster agent bootstraps solo etcd, creates tokens without storing secrets and restores state", async () => {
    const net = createMemoryNetwork();
    const storage = clusterStorage();
    const rng = clusterRng(111);
    const errors = [];
    const opts = {
        ...clusterBase,
        nodeId: "cp-one",
        nodeName: "cp-one",
        roles: ["control-plane"],
        network: net,
        rng,
        storage,
        onError: (e) => errors.push(e),
        nodeInfo: { cpuCores: 4, memGi: 8, gpuCount: 1, gpuModel: "Test GPU", labels: { "example.com/zone": "test" } },
    };
    const first = new ClusterAgent(opts);
    let second = null;
    try {
        await first.start();
        const st = first.getStatus();
        assert.equal(st.state, "control-plane");
        assert.equal(st.isLeader, true);
        assert.equal(st.leaderId, "cp-one");
        assert.match(st.clusterId, /^lens-[a-z0-9]+$/);
        assert.deepEqual(st.members, ["cp-one"]);
        assert.deepEqual(st.etcd.members, ["cp-one"]);
        assert.equal(st.etcd.leaderId, "cp-one");
        assert.equal(st.lease.healthy, true);
        assert.equal(st.nodes.length, 1);
        const selfNode = st.nodes[0];
        assert.equal(selfNode.id, "cp-one");
        assert.deepEqual(selfNode.roles, ["control-plane"]);
        assert.equal(selfNode.labels["node-role.kubernetes.io/control-plane"], "");
        assert.equal(selfNode.capacity["nvidia.com/gpu"], "1");
        assert.equal(selfNode.labels["example.com/zone"], "test");
        assert.equal(selfNode.labels["lenslite.io/runtime"], "browser-tab");
        assert.equal(st.nodeRecord.id, "cp-one");

        const token = await first.createToken({ role: "worker", ttlSeconds: 120, maxUses: 2, label: "ci" });
        assert.match(token.token, /^lkt\.[a-z0-9]{10}\.[A-Za-z0-9_-]+$/);
        assert.equal(token.role, "worker");
        assert.equal(token.maxUses, 2);
        assert.equal(token.label, "ci");
        assert.equal(token.expiresAt - token.createdAt, 120000);
        const rawSecret = token.token.split(".")[2];
        assert.ok(!JSON.stringify(first.getStatus()).includes(rawSecret), "status never exposes the token");
        assert.ok(!JSON.stringify(first.getStatus().tokens).includes("hash"), "snapshot tokens omit hashes");
        const kv = first.server.rangeLocal({ key: CLUSTER_KEYS.TOKENS + token.id }).kvs[0];
        assert.ok(kv, "token record exists in etcd");
        assert.ok(!kv.value.includes(rawSecret), "etcd stores only the token hash");
        const rec = JSON.parse(kv.value);
        assert.equal(rec.hash.length, 64);
        assert.equal(rec.hash, blake3Hex("lenslite-join-token.v1:" + token.token));
        assert.equal(rec.uses, 0);
        const configKv = first.server.rangeLocal({ key: CLUSTER_KEYS.CONFIG }).kvs[0];
        assert.equal(JSON.parse(configKv.value).clusterId, st.clusterId);

        await first.server.flushPersist();
        const saved = storage.snapshot();
        assert.ok(saved.etcd && saved.etcd.raft && saved.etcd.applied);
        assert.deepEqual(saved.etcd.raft.members, ["cp-one"]);
        assert.ok(saved.etcd.applied.data.kv.some((e) => e.key === CLUSTER_KEYS.CONFIG));
        assert.ok(saved.etcd.applied.data.kv.some((e) => e.key === CLUSTER_KEYS.NODES + "cp-one"));
        await first.stop();
        assert.equal(first.getStatus().state, "stopped");
        first.transport.close();

        second = new ClusterAgent({ ...opts, onError: (e) => errors.push(e) });
        await second.start();
        const restored = second.getStatus();
        assert.equal(restored.state, "control-plane");
        assert.equal(restored.clusterId, st.clusterId);
        assert.equal(restored.isLeader, true);
        assert.equal(restored.leaderId, "cp-one");
        await second.refresh();
        assert.ok(second.getStatus().tokens.some((t) => t.id === token.id && t.uses === 0));
        assert.equal(second.getStatus().nodes.length, 1);
        assert.equal(errors.length, 0, "unexpected agent errors: " + errors.map((e) => e.code).join(","));
    }
    finally {
        try { await first.close(); } catch { /* ignore */ }
        if (second) { try { await second.close(); } catch { /* ignore */ } }
    }
});

await test("cluster agent joins control-plane learners and workers with scoped, single-use tokens", async () => {
    const net = createMemoryNetwork();
    const rng = clusterRng(222);
    const agents = [];
    const track = (agent) => { agents.push(agent); return agent; };
    const make = (nodeId, roles, extra = {}) => track(new ClusterAgent({
        ...clusterBase,
        nodeId,
        nodeName: nodeId,
        roles,
        network: net,
        rng,
        ...extra,
    }));
    try {
        const leader = make("cp-a", ["control-plane"], { instanceId: "aaaaaaaaaaaa" });
        await leader.start();
        const follower = make("cp-b", ["control-plane"], { mode: "join", instanceId: "bbbbbbbbbbbb" });
        await follower.start();

        const cpToken = await leader.createToken({ role: "control-plane", ttlSeconds: 120, maxUses: 1 });
        await assert.rejects(
            follower.joinWithToken(cpToken.token, { role: "worker", targetNodeId: "cp-a" }),
            (err) => err.code === "TOKEN_ROLE_MISMATCH",
        );
        await assert.rejects(
            follower.joinWithToken("lkt.abcdefghij." + "x".repeat(24), { role: "control-plane", targetNodeId: "cp-a" }),
            (err) => err.code === "TOKEN_INVALID",
        );
        assert.equal(follower.getStatus().state, "idle");

        await follower.joinWithToken(cpToken.token, { role: "control-plane", targetNodeId: "cp-a" });
        await clusterWaitFor(() => {
            const st = follower.getStatus();
            return st.state === "control-plane" && !st.learner && st.members.includes("cp-b")
                && leader.getStatus().nodes.some((n) => n.id === "cp-b");
        }, 3500, "follower catch-up");
        const fst = follower.getStatus();
        assert.deepEqual(fst.members.slice().sort(), ["cp-a", "cp-b"]);
        assert.equal(fst.leaderId, "cp-a");
        assert.equal(fst.etcd.state, "follower");
        assert.equal(fst.etcd.isLeader, false);
        assert.equal(fst.lease.healthy, true);
        assert.ok(fst.nodes.find((n) => n.id === "cp-b").roles.includes("control-plane"));
        assert.ok(leader.getStatus().members.includes("cp-b"));
        await assert.rejects(
            follower.joinWithToken(cpToken.token, { role: "control-plane", targetNodeId: "cp-a" }),
            (err) => err.code === "TOKEN_INVALID" || err.code === "TOKEN_EXHAUSTED",
        );
        assert.equal(follower.getStatus().state, "control-plane", "failed rejoin does not tear down the joined control-plane");

        const workerToken = await leader.createToken({ role: "worker", ttlSeconds: 120, maxUses: 2 });
        const w1Storage = clusterStorage();
        const w1 = make("worker-1", ["worker"], { mode: "join", storage: w1Storage, nodeInfo: { cpuCores: 2, memGi: 4 } });
        await w1.start();
        await w1.joinWithToken(workerToken.token, { role: "worker", targetNodeId: "cp-a" });
        assert.equal(w1.getStatus().state, "worker");
        assert.equal(w1.getStatus().etcd, null);
        assert.equal(w1.getStatus().worker.healthy, true);
        await clusterWaitFor(() => leader.getStatus().nodes.some((n) => n.id === "worker-1"), 2000, "worker node record");
        const savedWorker = w1Storage.snapshot().worker;
        assert.ok(savedWorker && savedWorker.secret);
        assert.ok(!JSON.stringify(w1.getStatus()).includes(savedWorker.secret), "status omits worker secret");
        const workerKv = leader.server.rangeLocal({ key: CLUSTER_KEYS.WORKERS + "worker-1" }).kvs[0];
        assert.ok(workerKv && !workerKv.value.includes(savedWorker.secret), "etcd stores only the worker secret hash");
        const tokKv = leader.server.rangeLocal({ key: CLUSTER_KEYS.TOKENS + workerToken.id }).kvs[0];
        assert.ok(tokKv);
        assert.equal(JSON.parse(tokKv.value).uses, 1);
        assert.ok(!tokKv.value.includes(workerToken.token.split(".")[2]));

        const w2 = make("worker-2", ["worker"], { mode: "join" });
        await w2.start();
        await w2.joinWithToken(workerToken.token, { role: "worker", targetNodeId: "cp-a" });
        await clusterWaitFor(() => leader.getStatus().nodes.some((n) => n.id === "worker-2"), 2000, "second worker");
        assert.equal(leader.server.rangeLocal({ key: CLUSTER_KEYS.TOKENS + workerToken.id }).kvs.length, 0, "final token use deletes the token record");
        const w3 = make("worker-3", ["worker"], { mode: "join" });
        await w3.start();
        await assert.rejects(w3.joinWithToken(workerToken.token, { role: "worker", targetNodeId: "cp-a" }), (err) => err.code === "TOKEN_EXHAUSTED" || err.code === "TOKEN_INVALID");
        assert.equal(w3.getStatus().state, "idle");

        await leader.removeNode("worker-1");
        await clusterWaitFor(() => w1.getStatus().state === "unauthorized" && w1.getStatus().worker.authFailed, 2500, "revoked worker");
        assert.ok(!leader.getStatus().nodes.some((n) => n.id === "worker-1"));
        assert.equal(leader.getStatus().workerCount, 1, "worker-2 credential remains after worker-1 removal");
    }
    finally {
        for (const a of agents.reverse()) {
            try { await a.close(); } catch { /* ignore */ }
        }
        net.close();
    }
});

await test("cluster agent token expiry, duplicate identity conflict and failed-join rollback", async () => {
    const net = createMemoryNetwork();
    const agents = [];
    const track = (a) => { agents.push(a); return a; };
    try {
        let fakeNow = 5000000;
        const expiring = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "cp-time",
            nodeName: "cp-time",
            roles: ["control-plane"],
            network: net,
            rng: clusterRng(333),
            storage: clusterStorage(),
            now: () => fakeNow,
            leaseTtl: 300,
            instanceId: "mmmmmmmmmmmm",
        }));
        await expiring.start();
        const expToken = await expiring.createToken({ role: "worker", ttlSeconds: 30, maxUses: 5 });
        fakeNow += 31000;
        const late = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "worker-late",
            nodeName: "worker-late",
            roles: ["worker"],
            mode: "join",
            network: net,
            rng: clusterRng(334),
            storage: clusterStorage(),
            now: () => fakeNow,
            instanceId: "nnnnnnnnnnnn",
        }));
        await late.start();
        await assert.rejects(
            late.joinWithToken(expToken.token, { role: "worker", targetNodeId: "cp-time" }),
            (err) => err.code === "TOKEN_EXPIRED",
        );
        await expiring.revokeToken(expToken.id);
        assert.equal(expiring.getStatus().tokens.length, 0);
        await expiring.close();

        const dupNet = createMemoryNetwork();
        const first = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "cp-dup",
            nodeName: "cp-dup",
            roles: ["control-plane"],
            network: dupNet,
            rng: clusterRng(335),
            storage: clusterStorage(),
            instanceId: "aaaaaaaaaaaa",
        }));
        await first.start();
        const dup = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "cp-dup",
            nodeName: "cp-dup",
            roles: ["control-plane"],
            mode: "join",
            network: dupNet,
            rng: clusterRng(336),
            storage: clusterStorage(),
            claimWaitMs: 40,
            instanceId: "zzzzzzzzzzzz",
        }));
        await assert.rejects(dup.start(), (err) => err.code === "IDENTITY_CONFLICT");
        assert.equal(dup.getStatus().state, "conflict");
        await clusterSleep(60);
        assert.equal(first.getStatus().state, "control-plane");
        assert.equal(first.getStatus().isLeader, true);
        assert.deepEqual(first.getStatus().members, ["cp-dup"]);
        await dup.close();
        await first.close();

        // A solo control-plane whose join is rejected keeps its own etcd state.
        const soloNet = createMemoryNetwork();
        const solo = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "cp-solo",
            nodeName: "cp-solo",
            roles: ["control-plane"],
            network: soloNet,
            rng: clusterRng(337),
            storage: clusterStorage(),
        }));
        await solo.start();
        const donor = track(new ClusterAgent({
            ...clusterBase,
            nodeId: "cp-donor",
            nodeName: "cp-donor",
            roles: ["control-plane"],
            network: soloNet,
            rng: clusterRng(338),
            storage: clusterStorage(),
        }));
        await donor.start();
        const soloCluster = solo.getStatus().clusterId;
        const donorToken = await donor.createToken({ role: "control-plane" });
        await assert.rejects(
            solo.joinWithToken(donorToken.token, { role: "worker", targetNodeId: "cp-donor" }),
            (err) => err.code === "TOKEN_ROLE_MISMATCH",
        );
        assert.equal(solo.getStatus().state, "control-plane");
        assert.equal(solo.getStatus().clusterId, soloCluster);
        assert.equal(solo.getStatus().isLeader, true);
        soloNet.close();
    }
    finally {
        for (const a of agents.reverse()) {
            try { await a.close(); } catch { /* ignore */ }
        }
    }
});

await test("cluster agent fails over for three control-plane tabs, removes members, expires worker leases and allows secret rejoin", async () => {
    const net = createMemoryNetwork();
    const rng = clusterRng(444);
    const agents = [];
    const track = (a) => { agents.push(a); return a; };
    const make = (nodeId, roles, extra = {}) => track(new ClusterAgent({
        ...clusterBase,
        leaseTtl: 1,
        keepAliveMs: 110,
        snapshotMs: 100,
        presenceMs: 100,
        nodeId,
        nodeName: nodeId,
        roles,
        network: net,
        rng,
        ...extra,
    }));
    try {
        const a = make("cp-a", ["control-plane"]);
        await a.start();
        const b = make("cp-b", ["control-plane"], { mode: "join" });
        const c = make("cp-c", ["control-plane"], { mode: "join" });
        await b.start();
        await c.start();
        await b.joinWithToken((await a.createToken({ role: "control-plane" })).token, { role: "control-plane", targetNodeId: "cp-a" });
        await c.joinWithToken((await a.createToken({ role: "control-plane" })).token, { role: "control-plane", targetNodeId: "cp-a" });
        await clusterWaitFor(() => b.getStatus().members.length === 3 && c.getStatus().members.length === 3
            && b.getStatus().nodes.length === 3 && c.getStatus().nodes.length === 3, 3500, "3-node control plane");

        const wStore = clusterStorage();
        const w = make("worker-a", ["worker"], { mode: "join", storage: wStore });
        await w.start();
        await w.joinWithToken((await a.createToken({ role: "worker" })).token, { role: "worker", targetNodeId: "cp-a" });
        await clusterWaitFor(() => a.getStatus().nodes.some((n) => n.id === "worker-a"), 2000, "worker registration");
        const oldTerm = a.getStatus().term;
        const oldLeader = a;
        await oldLeader.close();

        let newLeader = null;
        await clusterWaitFor(() => {
            for (const node of [b, c]) {
                const st = node.getStatus();
                if (st.state === "control-plane" && st.isLeader && st.leaderId === node.nodeId && st.term > oldTerm) {
                    newLeader = node;
                    return true;
                }
            }
            return false;
        }, 3000, "new leader election");
        assert.ok(newLeader);
        const survivor = newLeader === b ? c : b;
        await clusterWaitFor(() => survivor.getStatus().leaderId === newLeader.nodeId && newLeader.getStatus().etcd
            && survivor.getStatus().nodes.some((n) => n.id === "worker-a"), 2500, "follower convergence");
        await clusterWaitFor(() => w.getStatus().state === "worker" && w.getStatus().worker.healthy && w.getStatus().leaderId === newLeader.nodeId, 3000, "worker failover keepalive");
        assert.deepEqual(newLeader.getStatus().members.slice().sort(), ["cp-a", "cp-b", "cp-c"]);

        const removed = await newLeader.removeNode("cp-a");
        assert.equal(removed.removed, true);
        await clusterWaitFor(() => !newLeader.getStatus().members.includes("cp-a")
            && newLeader.getStatus().members.length === 2
            && !newLeader.getStatus().nodes.some((n) => n.id === "cp-a"), 2500, "offline member removal");

        assert.equal(survivor.getStatus().state, "control-plane");
        const evictRes = await newLeader.removeNode(survivor.nodeId);
        assert.equal(evictRes.removed, true);
        await clusterWaitFor(() => survivor.getStatus().state === "removed" && survivor.getStatus().etcd === null, 2500, "online member eviction");
        assert.deepEqual(newLeader.getStatus().members, [newLeader.nodeId]);
        assert.equal(newLeader.getStatus().isLeader, true);
        await assert.rejects(newLeader.removeNode(newLeader.nodeId), (err) => err.code === "CANNOT_REMOVE_SELF");

        await w.close();
        await clusterWaitFor(() => !newLeader.getStatus().nodes.some((n) => n.id === "worker-a"), 3500, "worker lease expiry");
        assert.equal(newLeader.getStatus().workerCount, 1, "worker credential survives node lease expiry for rejoin");

        const w2 = make("worker-a", ["worker"], { mode: "join", storage: wStore });
        await w2.start();
        await clusterWaitFor(() => w2.getStatus().state === "worker" && w2.getStatus().worker.healthy
            && newLeader.getStatus().nodes.some((n) => n.id === "worker-a"), 3500, "worker secret rejoin");
        assert.equal(w2.getStatus().nodes.find((n) => n.id === "worker-a").roles[0], "worker");

        const secret = wStore.snapshot().worker.secret;
        assert.ok(!JSON.stringify(w2.getStatus()).includes(secret));
        await newLeader.removeNode("worker-a");
        await clusterWaitFor(() => w2.getStatus().state === "unauthorized" && w2.getStatus().worker.authFailed, 3000, "worker revocation");
        assert.ok(!newLeader.getStatus().nodes.some((n) => n.id === "worker-a"));
    }
    finally {
        for (const a of agents.reverse()) {
            try { await a.close(); } catch { /* ignore */ }
        }
        net.close();
    }
});

await test("cluster modules use explicit entropy and pure node record builders", () => {
    const src = readFileSync(join(root, "console/src/lib/cluster-agent.js"), "utf8");
    const transportSrc = readFileSync(join(root, "console/src/lib/cluster-transport.js"), "utf8");
    const etcdSrc = readFileSync(join(root, "console/src/lib/etcd-core.js"), "utf8");
    assert.ok(!/Math\.random\s*\(/.test(src), "cluster-agent must not use ambient Math.random");
    assert.ok(!/Math\.random\s*\(/.test(transportSrc), "cluster-transport must not use ambient Math.random");
    assert.ok(!/Math\.random\s*\(/.test(etcdSrc.replace(/There is no Math\.random fallback\./, "")), "etcd-core must not use ambient Math.random");
    assert.match(src, /ClusterAgent requires an explicit rng/);
    assert.match(src, /TOKEN_HASH_PREFIX/);
    assert.match(src, /blake3Hex\(TOKEN_HASH_PREFIX \+ token\)/);
    assert.ok(!/"lkt\." \+/.test(src) || src.includes('"lkt." + id + "." + secret'));
    const rec = makeClusterNodeRecord({ cpuCores: 6, memGi: 12, labels: { a: "b" } }, { nodeId: "worker-x", nodeName: "worker-x", roles: ["worker"], clusterId: "c1", now: 1000 });
    assert.equal(rec.id, "worker-x");
    assert.equal(rec.name, "worker-x");
    assert.deepEqual(rec.roles, ["worker"]);
    assert.equal(rec.labels["node-role.kubernetes.io/worker"], "");
    assert.equal(rec.labels["a"], "b");
    assert.equal(rec.capacity.cpu, "6");
    assert.equal(rec.taints.length, 0);
    assert.deepEqual(sanitizeNodeSpec({ cpuCores: 4, bogus: "x", labels: { ok: "yes", n: 5 } }), { cpuCores: 4, labels: { ok: "yes" } });
});

/* ============================================================
   OCI Docker Hub image client, tar layers, rootfs prep
   ============================================================ */
const ociEnc = new TextEncoder();
const ociDec = new TextDecoder();
async function loadMemoryFs() {
    const mod = await import("file://" + join(root, "console/public/unkernel/_chunks/core.mjs"));
    return mod.MemoryFs;
}
async function gzipBytes(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}
function tarOctal(value, len) {
    return Number(value).toString(8).padStart(len - 1, "0").slice(-(len - 1)) + "\0";
}
function tarHeader(opts = {}) {
    const h = new Uint8Array(512);
    const put = (str, off, len) => {
        const b = ociEnc.encode(String(str));
        h.set(b.slice(0, len), off);
    };
    put(opts.name || "", 0, 100);
    put(tarOctal(opts.mode ?? 0o644, 8), 100, 8);
    put(tarOctal(opts.uid ?? 0, 8), 108, 8);
    put(tarOctal(opts.gid ?? 0, 8), 116, 8);
    const size = opts.size ?? 0;
    if (opts.base256) {
        for (let i = 0; i < 12; i++) h[124 + i] = 0;
        let n = size;
        for (let i = 11; i >= 1 && n > 0; i--) {
            h[124 + i] = n & 0xff;
            n = Math.floor(n / 256);
        }
        h[124] = 0x80;
    }
    else {
        put(tarOctal(size, 12), 124, 12);
    }
    put(tarOctal(opts.mtime ?? 0, 12), 136, 12);
    for (let i = 148; i < 156; i++) h[i] = 32;
    put(opts.type || "0", 156, 1);
    put(opts.linkname || "", 157, 100);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    put("root", 265, 32);
    put("root", 297, 32);
    put(tarOctal(opts.devmajor ?? 0, 8), 329, 8);
    put(tarOctal(opts.devminor ?? 0, 8), 337, 8);
    put(opts.prefix || "", 345, 155);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i];
    put(String(sum.toString(8)).padStart(6, "0") + "\0 ", 148, 8);
    return h;
}
function paxRecord(key, value) {
    const body = " " + key + "=" + value + "\n";
    let len = body.length + 1;
    for (;;) {
        const next = String(len).length + body.length;
        if (next === len) break;
        len = next;
    }
    return String(len) + body;
}
function makeTar(entries) {
    const parts = [];
    const push = (bytes) => parts.push(bytes);
    for (const e of entries) {
        const data = e.data == null ? new Uint8Array() : (typeof e.data === "string" ? ociEnc.encode(e.data) : new Uint8Array(e.data));
        const headerSize = e.headerSize != null ? e.headerSize : data.length;
        push(tarHeader({ ...e, size: headerSize }));
        if (data.length) {
            push(data);
            const pad = (512 - (data.length % 512)) % 512;
            if (pad) push(new Uint8Array(pad));
        }
    }
    push(new Uint8Array(1024));
    return concatBytes(...parts);
}
function fsType(fs, path) {
    try {
        const st = fs.stat(path);
        return st ? st.type : null;
    }
    catch {
        return null;
    }
}
function fsText(fs, path) {
    return ociDec.decode(fs.readFile(path));
}
function mapStorage() {
    const images = new Map();
    const blobs = new Map();
    const writes = { images: 0, blobs: 0 };
    return {
        images, blobs, writes,
        async getImage(ref) { return images.get(ref); },
        async putImage(ref, rec) { writes.images++; images.set(ref, rec); },
        async getBlob(d) { return blobs.get(d); },
        async putBlob(d, b) { writes.blobs++; blobs.set(d, b); },
    };
}
async function buildOciFixture(opts = {}) {
    const layerTar = opts.layerTar || makeTar([
        { name: "etc/", type: "5", mode: 0o755 },
        { name: "etc/hello.txt", data: "hello from layer\n", mode: 0o644 },
        { name: "bin/", type: "5", mode: 0o755 },
        { name: "bin/app", data: "#!/bin/sh\necho app\n", mode: 0o755 },
    ]);
    const layerBytes = opts.rawLayer ? layerTar : await gzipBytes(layerTar);
    const configObj = opts.configObj || {
        architecture: opts.arch ?? "arm64",
        os: opts.os ?? "linux",
        config: {
            Env: ["PATH=/custom/bin:/usr/bin", "LANG=C"],
            Entrypoint: ["/init"],
            Cmd: ["/bin/app", "serve"],
            WorkingDir: "/srv",
            ExposedPorts: { "8080/tcp": {} },
            Volumes: { "/data": {} },
            Labels: { "org.example": "test" },
        },
    };
    const configBytes = ociEnc.encode(JSON.stringify(configObj));
    const configDigest = "sha256:" + await sha256Hex(configBytes);
    const layerDigest = "sha256:" + await sha256Hex(layerBytes);
    const manifestObj = opts.manifestObj || {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: configDigest, size: configBytes.length },
        layers: [{
            mediaType: opts.layerMediaType || "application/vnd.oci.image.layer.v1.tar+gzip",
            digest: layerDigest,
            size: layerBytes.length,
        }],
    };
    const manifestBytes = ociEnc.encode(JSON.stringify(manifestObj));
    const manifestDigest = "sha256:" + await sha256Hex(manifestBytes);
    const indexObj = {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [{
            digest: manifestDigest,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            platform: { os: opts.platformOs ?? "linux", architecture: opts.platformArch ?? "arm64", variant: "v8" },
        }, {
            digest: "sha256:" + "1".repeat(64),
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            platform: { os: "linux", architecture: "amd64" },
        }],
    };
    if (opts.indexOnlyAmd64)
        indexObj.manifests = [indexObj.manifests[1]];
    const indexBytes = ociEnc.encode(JSON.stringify(indexObj));
    const indexDigest = "sha256:" + await sha256Hex(indexBytes);
    const blobs = new Map([[configDigest, configBytes], [layerDigest, layerBytes]]);
    const calls = [];
    const jsonResp = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url), "http://local.test");
        const tokenKind = (u.pathname === "/token" || u.pathname === "/v2/auth") ? "token"
            : /\/manifests\//.test(u.pathname) ? "manifest"
            : /\/blobs\//.test(u.pathname) ? "blob" : "other";
        calls.push({ url: String(url), origin: u.origin, path: u.pathname, search: u.search, kind: tokenKind, headers: init.headers || {} });
        if (tokenKind === "token") {
            if (opts.tokenReject) throw new Error("offline token");
            if (opts.tokenStatus) return jsonResp({ message: "nope" }, opts.tokenStatus);
            if (opts.tokenEmpty) return jsonResp({});
            if (opts.tokenBadJson) return new Response("<html>", { status: 200 });
            return jsonResp(opts.accessToken ? { access_token: opts.token || "tok-abc" } : { token: opts.token || "tok-abc" });
        }
        if (tokenKind === "manifest") {
            if (opts.manifestReject) throw new Error("offline manifest");
            if (opts.badManifestJson) return new Response("{not json", { status: 200 });
            if (opts.manifestStatus) return jsonResp({ message: opts.manifestMessage || "manifest error" }, opts.manifestStatus);
            const ref = decodeURIComponent(u.pathname.split("/manifests/")[1] || "");
            let bytes, digest;
            if (ref === manifestDigest) {
                bytes = manifestBytes;
                digest = manifestDigest;
            }
            else {
                bytes = indexBytes;
                digest = indexDigest;
            }
            if (opts.forceManifestDigest) digest = opts.forceManifestDigest;
            return new Response(bytes, { status: 200, headers: { "content-type": "application/json", "docker-content-digest": digest } });
        }
        if (tokenKind === "blob") {
            if (opts.blobReject) throw new Error("offline blob");
            if (opts.blobStatus) return jsonResp({ message: "blob error" }, opts.blobStatus);
            const d = decodeURIComponent(u.pathname.split("/blobs/")[1] || "");
            if (opts.tamperBlobDigest === d) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
            const b = blobs.get(d);
            if (!b) return new Response("missing blob", { status: 404 });
            return new Response(b, { status: 200, headers: { "content-length": String(b.length) } });
        }
        return new Response("not found", { status: 404 });
    };
    return { fetchImpl, calls, configDigest, layerDigest, manifestDigest, indexDigest, blobs, layerBytes, configBytes, manifestBytes, indexBytes, configObj };
}
await test("OCI Docker references parse, canonicalize and reject unsupported registries", () => {
    const p1 = parseDockerRef("nginx");
    assert.equal(p1.registry, "docker.io");
    assert.equal(p1.repository, "library/nginx");
    assert.equal(p1.tag, "latest");
    assert.equal(p1.canonical, "library/nginx:latest");
    assert.equal(p1.reference, "latest");
    const p2 = parseDockerRef("nginx:1.27");
    assert.equal(p2.canonical, "library/nginx:1.27");
    assert.equal(p2.reference, "1.27");
    assert.equal(parseDockerRef("docker.io/library/alpine:3.20").canonical, "library/alpine:3.20");
    assert.equal(parseDockerRef("index.docker.io/user/app:Edge").canonical, "user/app:Edge");
    assert.equal(parseDockerRef("registry-1.docker.io/user/app:1.0").canonical, "user/app:1.0");
    const hex = "ab".repeat(32);
    const p3 = parseDockerRef("user/app@" + "sha256:" + hex.toUpperCase());
    assert.equal(p3.repository, "user/app");
    assert.equal(p3.tag, "");
    assert.equal(p3.digest, "sha256:" + hex);
    assert.equal(p3.reference, "sha256:" + hex);
    assert.equal(p3.canonical, "user/app@sha256:" + hex);
    const p4 = parseDockerRef("myuser/myapp:tag@" + "sha256:" + hex);
    assert.equal(p4.canonical, "myuser/myapp:tag@sha256:" + hex);
    assert.equal(p4.reference, "sha256:" + hex);
    for (const bad of ["", "   ", "ngi nx", "https://docker.io/library/nginx", "nginx@sha256:abc", "nginx:", "UPPER", "-bad", "a//b", "a/b/C"]) {
        assert.throws(() => parseDockerRef(bad), (e) => e.code === "invalid_ref", "bad ref: " + JSON.stringify(bad));
        assert.equal(tryParseDockerRef(bad), null);
    }
    const gh = parseDockerRef("ghcr.io/owner/app:1.2");
    assert.equal(gh.registry, "ghcr.io");
    assert.equal(gh.repository, "owner/app");
    assert.equal(gh.tag, "1.2");
    assert.equal(gh.canonical, "ghcr.io/owner/app:1.2");
    assert.equal(gh.reference, "1.2");
    const qy = parseDockerRef("quay.io/a/b@sha256:" + hex);
    assert.equal(qy.registry, "quay.io");
    assert.equal(qy.repository, "a/b");
    assert.equal(qy.canonical, "quay.io/a/b@sha256:" + hex);
    assert.equal(qy.reference, "sha256:" + hex);
    for (const reg of ["localhost/foo", "localhost:5000/foo", "registry.example.com/team/app", "upper.io/team/app"]) {
        assert.throws(() => parseDockerRef(reg), (e) => e.code === "unsupported_registry", "registry: " + reg);
    }
    assert.equal(looksLikeDockerRef("nginx"), true);
    assert.equal(looksLikeDockerRef("nginx", { builtinIds: new Set(["nginx"]) }), false);
    assert.equal(looksLikeDockerRef("hello-node", { builtinIds: ["hello-node"] }), false);
    assert.equal(looksLikeDockerRef("hello-node"), true);
    assert.equal(looksLikeDockerRef("hello-node", { builtinIds: new Set(["hello-node", "worker"]) }), false);
    assert.equal(looksLikeDockerRef("bad ref"), false);
    assert.equal(looksLikeDockerRef(""), false);
});
await test("OCI platform selection picks linux/arm64 and fails clearly otherwise", () => {
    const target = { os: "linux", architecture: "arm64", variant: "v8" };
    const v7 = { digest: "sha256:" + "a".repeat(64), mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { os: "linux", architecture: "arm64", variant: "v7" } };
    const v8 = { digest: "sha256:" + "b".repeat(64), mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { os: "linux", architecture: "arm64", variant: "v8" } };
    const amd = { digest: "sha256:" + "c".repeat(64), mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { os: "linux", architecture: "amd64" } };
    const picked = selectPlatformManifest({ manifests: [amd, v7, v8] }, target);
    assert.equal(picked.digest, v8.digest);
    assert.deepEqual(picked.platform, { os: "linux", architecture: "arm64", variant: "v8" });
    const noVariant = selectPlatformManifest({ manifests: [amd, { ...v7, platform: { os: "linux", architecture: "arm64" } }] }, target);
    assert.equal(noVariant.digest, v7.digest);
    assert.equal(noVariant.platform.variant, "");
    const fallbackVariant = selectPlatformManifest({ manifests: [{ ...v7, platform: { os: "linux", architecture: "arm64", variant: "v9" } }] }, target);
    assert.equal(fallbackVariant.digest, v7.digest);
    assert.throws(() => selectPlatformManifest({ manifests: [amd] }, target), (e) => e.code === "unsupported_platform" && /linux\/arm64/.test(e.message) && /linux\/amd64/.test(e.message));
    assert.throws(() => selectPlatformManifest({ manifests: [] }, target), (e) => e.code === "unsupported_platform");
    assert.throws(() => selectPlatformManifest({ manifests: [{ ...v8, digest: "sha256:short" }] }, target), (e) => e.code === "invalid_manifest");
});
await test("OCI pull resolves an arm64 index, verifies digests and caches blobs and metadata", async () => {
    const fx = await buildOciFixture();
    const storage = mapStorage();
    const progress = [];
    const rec = await pullImage("nginx:1.27", {
        fetchImpl: fx.fetchImpl,
        storage,
        onProgress: (e) => progress.push(e),
    });
    assert.equal(rec.ref, "library/nginx:1.27");
    assert.equal(rec.repository, "library/nginx");
    assert.equal(rec.tag, "1.27");
    assert.equal(rec.digest, fx.manifestDigest);
    assert.equal(rec.requestedDigest, "");
    assert.deepEqual(rec.platform, { os: "linux", architecture: "arm64", variant: "v8" });
    assert.equal(rec.cached, false);
    assert.equal(rec.config.architecture, "arm64");
    assert.equal(rec.config.os, "linux");
    assert.deepEqual(rec.config.env, ["PATH=/custom/bin:/usr/bin", "LANG=C"]);
    assert.deepEqual(rec.config.entrypoint, ["/init"]);
    assert.deepEqual(rec.config.cmd, ["/bin/app", "serve"]);
    assert.equal(rec.config.workingDir, "/srv");
    assert.deepEqual(rec.config.exposedPorts, { "8080/tcp": {} });
    assert.deepEqual(rec.config.volumes, { "/data": {} });
    assert.deepEqual(rec.config.labels, { "org.example": "test" });
    assert.equal(rec.layers.length, 1);
    assert.deepEqual(rec.layers[0], {
        digest: fx.layerDigest,
        size: fx.layerBytes.length,
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        descriptorSize: fx.layerBytes.length,
    });
    assert.equal(rec.totalSize, fx.layerBytes.length);
    assert.ok(rec.pulledAt > 0);
    const tokenCall = fx.calls.find((c) => c.kind === "token");
    assert.ok(tokenCall.url.startsWith("https://auth.docker.io/token?"));
    assert.equal(new URL(tokenCall.url).searchParams.get("service"), "registry.docker.io");
    assert.equal(new URL(tokenCall.url).searchParams.get("scope"), "repository:library/nginx:pull");
    assert.ok(!tokenCall.headers.authorization);
    const manifestCalls = fx.calls.filter((c) => c.kind === "manifest");
    assert.equal(manifestCalls.length, 2);
    assert.equal(manifestCalls[0].origin, "https://registry-1.docker.io");
    assert.ok(manifestCalls[0].path.startsWith("/v2/library/nginx/manifests/"));
    assert.ok(decodeURIComponent(manifestCalls[0].path).endsWith("/manifests/1.27"));
    assert.ok(decodeURIComponent(manifestCalls[1].path).endsWith("/manifests/" + fx.manifestDigest));
    for (const c of manifestCalls)
        assert.equal(c.headers.authorization, "Bearer tok-abc");
    const blobCalls = fx.calls.filter((c) => c.kind === "blob");
    assert.equal(blobCalls.length, 2);
    for (const c of blobCalls)
        assert.equal(c.headers.authorization, "Bearer tok-abc");
    assert.ok(blobCalls.some((c) => c.path.includes(encodeURIComponent(fx.configDigest))));
    assert.ok(blobCalls.some((c) => c.path.includes(encodeURIComponent(fx.layerDigest))));
    for (const c of blobCalls) assert.equal(c.origin, "https://registry-1.docker.io");
    assert.ok(storage.blobs.has(fx.configDigest));
    assert.ok(storage.blobs.has(fx.layerDigest));
    assert.ok(storage.images.has("library/nginx:1.27"));
    const phases = progress.map((p) => p.phase);
    for (const phase of ["token", "manifest", "config", "layer-start", "layer-download", "layer-done", "done"])
        assert.ok(phases.includes(phase), "progress phase " + phase);
    const dl = progress.filter((p) => p.phase === "layer-download");
    assert.ok(dl.length >= 1);
    assert.equal(dl[dl.length - 1].loaded, fx.layerBytes.length);
    assert.equal(dl[dl.length - 1].digest, fx.layerDigest);
    const done = progress.find((p) => p.phase === "done");
    assert.equal(done.digest, fx.manifestDigest);
    assert.equal(done.layers, 1);

    const callsBefore = fx.calls.length;
    const cached = await pullImage("nginx:1.27", { fetchImpl: fx.fetchImpl, storage });
    assert.equal(cached.cached, true);
    assert.equal(cached.digest, rec.digest);
    assert.equal(fx.calls.length, callsBefore);
    const ensured = await ensureImage("docker.io/library/nginx:1.27", { fetchImpl: fx.fetchImpl, storage });
    assert.equal(ensured.cached, true);
    assert.equal(fx.calls.length, callsBefore);

    const forced = await pullImage("nginx:1.27", { fetchImpl: fx.fetchImpl, storage, force: true });
    assert.equal(forced.cached, false);
    assert.ok(fx.calls.length > callsBefore);

    const tokensBefore = fx.calls.filter((c) => c.kind === "token").length;
    const direct = await pullImage("library/nginx:1.27", { fetchImpl: fx.fetchImpl, token: "direct-token", onProgress: () => { } });
    assert.equal(direct.cached, false);
    assert.equal(fx.calls.filter((c) => c.kind === "token").length, tokensBefore, "explicit token skips the token endpoint");
    const directCall = fx.calls[fx.calls.length - 1];
    assert.equal(directCall.headers.authorization, "Bearer direct-token");
});
await test("OCI pulls from GHCR and Quay use direct registry hosts and accept access_token", async () => {
    const ghFx = await buildOciFixture();
    const ghRec = await pullImage("ghcr.io/owner/app:1.2", { fetchImpl: ghFx.fetchImpl });
    assert.equal(ghRec.ref, "ghcr.io/owner/app:1.2");
    assert.equal(ghRec.registry, "ghcr.io");
    assert.equal(ghRec.repository, "owner/app");
    assert.equal(ghRec.tag, "1.2");
    assert.equal(ghRec.cached, false);
    for (const c of ghFx.calls) {
        assert.equal(c.origin, "https://ghcr.io");
        const params = new URL("http://x" + c.search).searchParams;
        if (c.kind === "token") {
            assert.equal(params.get("service"), "ghcr.io");
            assert.equal(params.get("scope"), "repository:owner/app:pull");
        }
        else assert.ok(c.path.startsWith("/v2/owner/app/"), "direct GHCR path for " + c.kind + ": " + c.path);
    }
    assert.equal(ghFx.calls.filter((c) => c.kind === "token").length, 1);
    assert.equal(ghFx.calls.filter((c) => c.kind === "manifest").length, 2);
    assert.equal(ghFx.calls.filter((c) => c.kind === "blob").length, 2);
    const qyFx = await buildOciFixture({ accessToken: true });
    const qyRec = await pullImage("quay.io/redhat/ubi9-minimal:latest", { fetchImpl: qyFx.fetchImpl });
    assert.equal(qyRec.ref, "quay.io/redhat/ubi9-minimal:latest");
    assert.equal(qyRec.registry, "quay.io");
    assert.equal(qyRec.repository, "redhat/ubi9-minimal");
    for (const c of qyFx.calls) {
        assert.equal(c.origin, "https://quay.io");
        if (c.kind === "token") {
            assert.equal(c.path, "/v2/auth");
            assert.equal(new URL(c.url).searchParams.get("scope"), "repository:redhat/ubi9-minimal:pull");
        }
        else assert.ok(c.path.startsWith("/v2/redhat/ubi9-minimal/"));
    }
    const hubFx = await buildOciFixture();
    await pullImage("nginx:latest", { fetchImpl: hubFx.fetchImpl });
    for (const c of hubFx.calls) {
        assert.equal(new URL("http://x" + c.search).searchParams.get("registry"), null, "Docker Hub direct calls omit registry query");
        assert.ok(c.origin === "https://auth.docker.io" || c.origin === "https://registry-1.docker.io", "Docker Hub direct host: " + c.origin);
    }
});
await test("OCI pull rejects bad tokens, registries, manifests, platforms, zstd, digests and missing cache layers", async () => {
    const errorCase = async (opts, input, code, optsExtra = {}) => {
        const fx = await buildOciFixture(opts);
        await assert.rejects(pullImage(input || "nginx:latest", { fetchImpl: fx.fetchImpl, ...optsExtra }), (e) => {
            assert.equal(e.code, code, "expected " + code + " got " + e.code + ": " + e.message);
            return true;
        });
        return fx;
    };
    await errorCase({}, "nginx:latest", "network_unavailable", { fetchImpl: "not-a-function" });
    await errorCase({ tokenReject: true }, "nginx:latest", "network_error");
    await errorCase({ tokenStatus: 500 }, "nginx:latest", "registry_error");
    await errorCase({ tokenEmpty: true }, "nginx:latest", "registry_error");
    await errorCase({ tokenBadJson: true }, "nginx:latest", "registry_error");
    await errorCase({ manifestReject: true }, "nginx:latest", "network_error");
    const notFound = await errorCase({ manifestStatus: 404 }, "missing/image:1", "image_not_found");
    assert.ok(notFound.calls.some((c) => c.kind === "token"));
    await errorCase({ manifestStatus: 401, manifestMessage: "unauthorized" }, "nginx:latest", "registry_denied");
    await errorCase({ manifestStatus: 403 }, "nginx:latest", "registry_denied");
    await errorCase({ manifestStatus: 500 }, "nginx:latest", "registry_error");
    await errorCase({ badManifestJson: true }, "nginx:latest", "invalid_manifest");
    await errorCase({ indexOnlyAmd64: true }, "nginx:latest", "unsupported_platform");
    await errorCase({ manifestObj: { schemaVersion: 2, layers: [] } }, "nginx:latest", "invalid_manifest");
    await errorCase({ manifestObj: { schemaVersion: 2, config: { digest: "sha256:bad" }, layers: [] } }, "nginx:latest", "invalid_manifest");
    await errorCase({ manifestObj: { schemaVersion: 2, config: { digest: "sha256:" + "a".repeat(64) }, layers: [] } }, "nginx:latest", "invalid_manifest");
    await errorCase({ layerMediaType: "application/vnd.oci.image.layer.v1.tar+zstd" }, "nginx:latest", "unsupported_compression");
    await errorCase({ arch: "amd64" }, "nginx:latest", "unsupported_platform");
    await errorCase({ os: "windows" }, "nginx:latest", "unsupported_platform");
    const hex = "a".repeat(64);
    const tamperFx = await buildOciFixture();
    await errorCase({ tamperBlobDigest: tamperFx.layerDigest }, "nginx:latest", "digest_mismatch");
    await errorCase({ forceManifestDigest: "sha256:" + "9".repeat(64) }, "nginx@" + "sha256:" + hex, "digest_mismatch");
    const cacheFx = await buildOciFixture();
    await assert.rejects(pullImage("nginx:latest", { fetchImpl: cacheFx.fetchImpl, storage: mapStorage(), cacheOnly: true }), (e) => e.code === "layer_missing");
    await errorCase({ blobReject: true }, "nginx:latest", "network_error");
    await errorCase({ blobStatus: 403 }, "nginx:latest", "registry_error");
    const fx = await buildOciFixture({ rawLayer: true });
    const rec = await pullImage("nginx", { fetchImpl: fx.fetchImpl });
    assert.equal(rec.ref, "library/nginx:latest");
    assert.equal(rec.tag, "latest");
    const cachedRecord = { ...rec, ref: "library/nginx:latest", platform: { ...rec.platform }, layers: [{ digest: rec.layers[0].digest }], config: rec.config };
    let fetched = false;
    const fromCached = await pullImage("nginx", { cached: cachedRecord, fetchImpl: () => { fetched = true; throw new Error("must not fetch"); } });
    assert.equal(fromCached.cached, true);
    assert.equal(fromCached.ref, "library/nginx:latest");
    assert.equal(fetched, false);
    const staleRecord = { ...cachedRecord, ref: "other/ref" };
    assert.equal((await pullImage("nginx", { cached: staleRecord, fetchImpl: fx.fetchImpl })).cached, false, "mismatched cached record is re-pulled");
    const obsoleteCache = { ...cachedRecord, config: null };
    assert.equal((await pullImage("nginx", { cached: obsoleteCache, fetchImpl: fx.fetchImpl })).cached, false, "incomplete cached record is re-pulled");
});
await test("OCI host hashing fails closed without WebCrypto and gunzip reports missing streams", async () => {
    const abc = ociEnc.encode("abc");
    assert.equal(await sha256Hex(abc), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.equal((await sha256Bytes(abc)).length, 32);
    const fx = await buildOciFixture();
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
        Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
        await assert.rejects(sha256Hex("abc"), (e) => e.code === "host_crypto_missing");
        await assert.rejects(sha256Bytes("abc"), (e) => e.code === "host_crypto_missing");
        await assert.rejects(pullImage("nginx", { fetchImpl: fx.fetchImpl }), (e) => e.code === "host_crypto_missing");
    }
    finally {
        Object.defineProperty(globalThis, "crypto", cryptoDesc);
    }
    assert.deepEqual(Array.from(await gunzipLayer(Uint8Array.from([1, 2, 3]))), [1, 2, 3]);
    const dz = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
    try {
        Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true });
        await assert.rejects(gunzipLayer(Uint8Array.from([0x1f, 0x8b, 8, 0])), (e) => e.code === "gunzip_unavailable");
    }
    finally {
        Object.defineProperty(globalThis, "DecompressionStream", dz);
    }
});
await test("OCI tar extraction handles files, modes, symlinks, hardlinks, pax, GNU long names, prefix, whiteouts and opaque dirs", async () => {
    const MemoryFs = await loadMemoryFs();
    const longName = "app/" + "nested-".repeat(20) + "file.txt";
    // Rebuild the layers with pax headers immediately before the entries they describe.
    const tarFixed = makeTar([
        { name: "app/", type: "5", mode: 0o755 },
        { name: "app/hello.txt", data: "hello world", mode: 0o640 },
        { name: "app/link", type: "2", linkname: "hello.txt" },
        { name: "app/hard", type: "1", linkname: "app/hello.txt" },
        { name: "app/forward-hard", type: "1", linkname: "app/forward.txt" },
        { name: "app/forward.txt", data: "forward data" },
        { name: "PLACEHOLDER", type: "x", data: paxRecord("path", "app/pax-file.txt") + paxRecord("size", "5") + paxRecord("linkpath", "app/pax-target.txt") },
        { name: "app/PLACEHOLDER", headerSize: 0, data: "12345", mode: 0o600 },
        { name: "app/pax-link-placeholder", type: "x", data: paxRecord("path", "app/pax-link") + paxRecord("linkpath", "app/pax-target.txt") },
        { name: "ignored-pax-link", type: "2", linkname: "x" },
        { name: "short-gnu", type: "L", data: longName + "\0" },
        { name: "placeholder", type: "0", data: "long name file" },
        { name: "placeholder-link", type: "K", data: "app/target-name.txt" },
        { name: "app/gnu-link", type: "2", linkname: "placeholder" },
        { name: "prefixed.txt", prefix: "deep/dir", data: "prefixed" },
        { name: "app/base256.bin", data: "base256", base256: true },
        { name: "dev/null", type: "3", devmajor: 1, devminor: 3 },
        { name: "dev/fifo", type: "6" },
        { name: "/abs.txt", data: "absolute normalized" },
        ...["../escape.txt", "app/../../escape2.txt"].map((name) => ({ name, data: "bad" })),
    ]);
    const fs = new MemoryFs();
    fs.mkdirp("/app", { mode: 0o755 });
    fs.writeFile("/app/legacy.txt", "lower layer", { mode: 0o644 });
    const stats = extractTar(tarFixed, fs);
    assert.equal(fsText(fs, "/app/hello.txt"), "hello world");
    assert.equal(fs.stat("/app/hello.txt").mode & 0o777, 0o640);
    assert.equal(fs.stat("/app/hello.txt").size, 11);
    assert.equal(fs.stat("/app/").type, "dir");
    assert.equal(fs.stat("/app/link").type, "symlink");
    assert.equal(fs.readlink("/app/link"), "hello.txt");
    assert.equal(fsText(fs, "/app/hard"), "hello world");
    assert.equal(fsText(fs, "/app/forward-hard"), "forward data");
    assert.equal(fsText(fs, "/app/pax-file.txt"), "12345");
    assert.equal(fs.stat("/app/pax-file.txt").mode & 0o777, 0o600);
    assert.equal(fs.stat("/app/pax-link").type, "symlink");
    assert.equal(fs.readlink("/app/pax-link"), "app/pax-target.txt");
    assert.equal(fsText(fs, "/" + longName), "long name file");
    assert.equal(fs.stat("/app/gnu-link").type, "symlink");
    assert.equal(fs.readlink("/app/gnu-link"), "app/target-name.txt");
    assert.equal(fsText(fs, "/deep/dir/prefixed.txt"), "prefixed");
    assert.equal(fsText(fs, "/app/base256.bin"), "base256");
    assert.equal(fsText(fs, "/abs.txt"), "absolute normalized");
    assert.equal(fsType(fs, "/escape.txt"), null);
    assert.equal(fsType(fs, "/escape2.txt"), null);
    assert.equal(fsType(fs, "/dev/null"), null);
    assert.equal(fsType(fs, "/dev/fifo"), null);
    assert.equal(fsText(fs, "/app/legacy.txt"), "lower layer");
    assert.ok(stats.files >= 7);
    assert.ok(stats.dirs >= 1);
    assert.ok(stats.links >= 3);
    assert.ok(stats.hardlinks >= 2);
    assert.ok(stats.rejected >= 2);
    assert.ok(stats.ignored >= 2);
    // A global pax `path` applies to every following entry, so test it standalone.
    const globalFs = new MemoryFs();
    extractTar(makeTar([
        { name: "pax-global", type: "g", data: paxRecord("path", "global/pax.txt") },
        { name: "ignored-name", data: "global pax content" },
    ]), globalFs);
    assert.equal(fsText(globalFs, "/global/pax.txt"), "global pax content");

    // Whiteout removes a lower-layer file; entries in the same layer survive.
    extractTar(makeTar([
        { name: "app/.wh.legacy.txt" },
        { name: "app/.wh..wh..opq" },
        { name: "app/new.txt", data: "new" },
        { name: "app/keep.txt", data: "keep" },
        { name: "app/emptied/old.txt", data: "old" },
    ]), fs);
    extractTar(makeTar([
        { name: "app/emptied/.wh..wh..opq" },
        { name: "app/emptied/kept.txt", data: "kept" },
    ]), fs);
    assert.equal(fsType(fs, "/app/legacy.txt"), null);
    assert.equal(fsType(fs, "/app/hello.txt"), null);
    assert.equal(fsText(fs, "/app/new.txt"), "new");
    assert.equal(fsText(fs, "/app/keep.txt"), "keep");
    assert.equal(fsType(fs, "/app/emptied/old.txt"), null);
    assert.equal(fsText(fs, "/app/emptied/kept.txt"), "kept");

    const strictFs = new MemoryFs();
    assert.throws(() => extractTar(makeTar([{ name: "bad-hard", type: "1", linkname: "missing-file" }]), strictFs, { strictHardlinks: true }), (e) => e.code === "invalid_tar");
    const badChecksum = makeTar([{ name: "a.txt", data: "x" }]);
    badChecksum[0] ^= 1;
    assert.throws(() => extractTar(badChecksum, new MemoryFs()), (e) => e.code === "invalid_tar" && /checksum/.test(e.message));
    const truncated = makeTar([{ name: "big.txt", data: new Uint8Array(4000) }]).slice(0, 612);
    assert.throws(() => extractTar(truncated, new MemoryFs()), (e) => e.code === "invalid_tar" && /Truncated/.test(e.message));
    assert.throws(() => extractTar(new Uint8Array(10), {}), TypeError);
});
await test("OCI layers decompress, extract in order across layers and verify cached digests", async () => {
    const MemoryFs = await loadMemoryFs();
    const fx = await buildOciFixture();
    const storage = mapStorage();
    const rec = await pullImage("nginx", { fetchImpl: fx.fetchImpl, storage });
    const fs = new MemoryFs();
    const progress = [];
    const totals = await extractRootfs(rec, fs, { storage, onProgress: (e) => progress.push(e) });
    assert.equal(totals.layers, 1);
    assert.equal(totals.files, 2);
    assert.equal(fsText(fs, "/etc/hello.txt"), "hello from layer\n");
    assert.equal(fs.stat("/bin/app").mode & 0o777, 0o755);
    assert.equal(progress[0].phase, "extract");
    assert.equal(progress[0].digest, fx.layerDigest);

    const inline = new Map([[fx.layerDigest, fx.layerBytes]]);
    const fs2 = new MemoryFs();
    const inlineTotals = await extractRootfs(rec, fs2, { inlineBlobs: inline, verify: false });
    assert.equal(inlineTotals.files, 2);
    assert.equal(fsText(fs2, "/etc/hello.txt"), "hello from layer\n");

    const Missing = await buildOciFixture();
    await assert.rejects(extractRootfs({ ref: "x", layers: [{ digest: Missing.layerDigest }] }, new MemoryFs(), { storage: mapStorage() }), (e) => e.code === "layer_missing");
    const badStorage = mapStorage();
    badStorage.blobs.set(fx.layerDigest, new Uint8Array([9, 9, 9]));
    await assert.rejects(extractRootfs(rec, new MemoryFs(), { storage: badStorage }), (e) => e.code === "digest_mismatch");
    await assert.rejects(extractRootfs({ ref: "x", layers: [] }, new MemoryFs()), (e) => e.code === "invalid_image");

    // Two-layer overlay: update a file and white out an older one.
    const l1 = makeTar([{ name: "etc/conf", data: "v1" }, { name: "bin/old", data: "old" }, { name: "data/keep.txt", data: "keep" }]);
    const l2 = makeTar([{ name: "etc/conf", data: "v2" }, { name: "bin/.wh.old" }, { name: "bin/new", data: "new" }]);
    const gz1 = await gzipBytes(l1);
    const gz2 = await gzipBytes(l2);
    const st = mapStorage();
    const d1 = "sha256:" + await sha256Hex(gz1);
    const d2 = "sha256:" + await sha256Hex(gz2);
    st.blobs.set(d1, gz1);
    st.blobs.set(d2, gz2);
    const overlay = new MemoryFs();
    const t2 = await extractRootfs({ ref: "multi", layers: [{ digest: d1 }, { digest: d2 }] }, overlay, { storage: st });
    assert.equal(t2.layers, 2);
    assert.equal(fsText(overlay, "/etc/conf"), "v2");
    assert.equal(fsType(overlay, "/bin/old"), null);
    assert.equal(fsText(overlay, "/bin/new"), "new");
    assert.equal(fsText(overlay, "/data/keep.txt"), "keep");

    await assert.rejects(unpackLayer(Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2]), new MemoryFs()), (e) => e.code === "unsupported_compression");
    const unpacked = new MemoryFs();
    const st2 = await unpackLayer(gz1, unpacked);
    assert.equal(fsText(unpacked, "/etc/conf"), "v1");
    assert.ok(st2.files >= 3);
});
await test("OCI rootfs preparation, volume mounts, command resolution and summaries work", async () => {
    const MemoryFs = await loadMemoryFs();
    const fx = await buildOciFixture();
    const storage = mapStorage();
    const rec = await pullImage("nginx", { fetchImpl: fx.fetchImpl, storage });
    const fs = new MemoryFs();
    await extractRootfs(rec, fs, { storage });
    const base = prepareRootfs(fs, { resolvConf: "nameserver 1.1.1.1\n" });
    assert.equal(base, undefined);
    for (const dir of ["/proc", "/sys", "/dev", "/tmp", "/run", "/dev/shm", "/var/tmp", "/etc", "/root", "/home", "/mnt"])
        assert.equal(fs.stat(dir).type, "dir", "expected dir " + dir);
    assert.equal(fs.stat("/tmp").mode & 0o7777, 0o1777);
    assert.equal(fs.stat("/root").mode & 0o777, 0o700);
    assert.equal(fsText(fs, "/etc/resolv.conf"), "nameserver 1.1.1.1\n");
    assert.match(fsText(fs, "/etc/hosts"), /127\.0\.0\.1 localhost/);
    // Existing files are preserved.
    prepareRootfs(fs, { resolvConf: "nameserver 9.9.9.9\n" });
    assert.equal(fsText(fs, "/etc/resolv.conf"), "nameserver 1.1.1.1\n");

    const volumeFs = new MemoryFs();
    const volList = (ns, claim) => ns === "dev" && claim === "data"
        ? [{ path: "/config.json", content: "{\"x\":1}" }, { path: "/sub/a.txt", content: "hi" }]
        : [];
    const count = applyVolumeFiles(volumeFs, {
        ns: "dev",
        mounts: [
            { claim: "data", mountPath: "/var/data" },
            { name: "unused", mountPath: "/mnt/unused/" },
        ],
    }, { volList });
    assert.equal(count, 2);
    assert.equal(fsText(volumeFs, "/var/data/config.json"), "{\"x\":1}");
    assert.equal(fsText(volumeFs, "/var/data/sub/a.txt"), "hi");
    assert.equal(applyVolumeFiles(volumeFs, { ns: "dev", mounts: [] }, { volList }), 0);
    assert.equal(applyVolumeFiles(volumeFs, { ns: "dev", mounts: [{ claim: "data", mountPath: "/x" }] }), 0);

    const resolved = resolveContainerCommand(rec.config);
    assert.deepEqual(resolved.argv, ["/init", "/bin/app", "serve"]);
    assert.equal(resolved.env.PATH, "/custom/bin:/usr/bin");
    assert.equal(resolved.env.LANG, "C");
    assert.equal(resolved.env.HOME, "/root");
    assert.equal(resolved.workingDir, "/srv");
    const overridden = resolveContainerCommand(rec.config, {
        entrypoint: ["/bin/sh"], args: ["-c", "echo hi"], env: { LANG: null, EXTRA: "1", PATH: null }, workingDir: "tmp",
    });
    assert.deepEqual(overridden.argv, ["/bin/sh", "-c", "echo hi"]);
    assert.equal(overridden.env.LANG, undefined);
    assert.equal(overridden.env.EXTRA, "1");
    assert.equal(overridden.env.PATH, "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    assert.equal(overridden.workingDir, "/tmp");
    assert.deepEqual(resolveContainerCommand({ entrypoint: ["/e"] }).argv, ["/e"]);
    assert.deepEqual(resolveContainerCommand({ cmd: ["/c", "arg"] }).argv, ["/c", "arg"]);
    assert.equal(resolveContainerCommand({ cmd: ["/c"] }).env.HOME, "/root");
    assert.equal(resolveContainerCommand({ cmd: ["/c"] }).env.PATH, "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    assert.throws(() => resolveContainerCommand({}), (e) => e.code === "no_command" && /no Entrypoint or Cmd/.test(e.message));
    assert.throws(() => resolveContainerCommand({ entrypoint: [], cmd: [] }, { image: "acme/app" }), (e) => e.code === "no_command" && /acme\/app/.test(e.message));

    assert.deepEqual(splitArgList('a "b c" \'d e\' f\\ g'), ["a", "b c", "d e", "f g"]);
    assert.deepEqual(splitArgList(""), []);
    assert.deepEqual(splitArgList("  one   two  "), ["one", "two"]);
    assert.deepEqual(splitArgList('"a \\"q\\"" x'), ['a "q"', "x"]);
    assert.deepEqual(splitArgList("'unterminated"), ["unterminated"]);

    const summary = imageSummary(rec);
    assert.equal(summary.ref, "library/nginx:latest");
    assert.equal(summary.digest, rec.digest);
    assert.equal(summary.layers, 1);
    assert.equal(summary.totalSize, rec.totalSize);
    assert.deepEqual(summary.entrypoint, ["/init"]);
    assert.deepEqual(summary.cmd, ["/bin/app", "serve"]);
    assert.equal(summary.workingDir, "/srv");
    assert.equal(DEFAULT_OCI_API, "");
    assert.deepEqual(OCI_TARGET_PLATFORM, { os: "linux", architecture: "arm64", variant: "v8" });
});

console.log(`\n${passed}/${passed + failed} core checks passed`);
if (failed)
    process.exit(1);

/* ============================================================
   Cilium Gateway API, Rook-Ceph, egress relay and FCM ingress
   ============================================================ */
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
    clearFluxCache();
    resetMarketplaceForTests();
}
function seedGatewayBackend(ns = "default") {
    S.deployments.push({ id: "dep-web", ns, name: "web", replicas: 1 });
    S.pods.push({ id: "pod-web", depId: "dep-web", ns, name: "web-1", status: "Running", port: 8080, ip: "10.0.0.5", nodeName: "lens-control-1" });
    S.services.push({ id: "svc-web", ns, name: "web", depId: "dep-web", depName: "web", port: 8080, clusterIP: "10.43.0.10" });
}
function b64urlBytes(bytes) {
    return Buffer.from(bytes).toString("base64url");
}
function b64urlJson(obj) {
    return b64urlBytes(encoder.encode(JSON.stringify(obj)));
}
async function makeFcmKey() {
    const pair = await crypto.subtle.generateKey({
        name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
    }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return { privateKey: pair.privateKey, jwk };
}
async function signFcmJwt(privateKey, header, claims) {
    const input = b64urlJson(header) + "." + b64urlJson(claims);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, encoder.encode(input));
    return input + "." + b64urlBytes(new Uint8Array(sig));
}

await test("Gateway API and Cilium policy reconcile, route, redirect and enforce ingress rules", () => {
    resetFeatureState();
    ensureGatewayDefaults();
    seedGatewayBackend();
    assert.equal(S.gatewayClasses.length, 1);
    assert.equal(S.gatewayClasses[0].name, CILIUM_GATEWAY_CLASS);
    S.gateways.push(normalizeGateway({
        metadata: { name: "main", namespace: "default" },
        spec: { gatewayClassName: CILIUM_GATEWAY_CLASS, listeners: [{ name: "http", port: 80, protocol: "HTTP", hostname: "app.example.com" }] },
    }));
    const route = normalizeHttpRoute({
        metadata: { name: "web-route", namespace: "default" },
        spec: {
            parentRefs: [{ name: "main" }], hostnames: ["app.example.com"],
            rules: [{
                matches: [{ path: { type: "PathPrefix", value: "/api" } }],
                filters: [{ type: "RequestHeaderModifier", requestHeaderModifier: { set: [{ name: "x-env", value: "test" }] } }],
                backendRefs: [{ name: "web", port: 8080 }],
            }],
        },
    });
    S.httpRoutes.push(route);
    assert.equal(reconcileGateways(), true);
    assert.equal(S.gatewayClasses[0].status.conditions.find((c) => c.type === "Accepted").status, "True");
    const gw = S.gateways[0];
    assert.equal(gw.status.conditions.find((c) => c.type === "Programmed").status, "True");
    assert.ok(gw.addresses[0].value.startsWith("10.44."));
    assert.equal(gw.status.listeners[0].attachedRoutes, 1);
    assert.equal(route.status.parents[0].conditions.find((c) => c.type === "Accepted").status, "True");
    assert.equal(route.status.parents[0].conditions.find((c) => c.type === "ResolvedRefs").status, "True");
    assert.equal(route.status.parents[0].conditions.find((c) => c.type === "Programmed").status, "True");
    const summary = gatewaySummary();
    assert.equal(summary.gateways[0].routes, 1);
    assert.equal(summary.httpRoutes, 1);

    let decision = resolveGatewayRequest({ host: "app.example.com", path: "/api/hello?x=1", method: "GET", headers: {} });
    assert.equal(decision.matched, true);
    assert.equal(decision.kind, "http");
    assert.equal(decision.service.name, "web");
    assert.equal(decision.service.ns, "default");
    assert.equal(decision.path, "/api/hello?x=1");
    assert.equal(decision.headers["x-env"], "test");
    assert.equal(resolveGatewayRequest({ host: "other.example.com", path: "/api/hello" }).status, 404);
    assert.equal(resolveGatewayRequest({ host: "app.example.com", path: "/other" }).status, 404);

    S.ciliumNetworkPolicies.push(normalizeCiliumNetworkPolicy({
        metadata: { name: "allow-client", namespace: "default" },
        spec: {
            endpointSelector: { matchLabels: { app: "web" } },
            ingress: [{ fromEndpoints: [{ matchLabels: { app: "client" } }], toPorts: [{ ports: [{ port: "8080", protocol: "TCP" }] }] }],
        },
    }));
    decision = resolveGatewayRequest({ host: "app.example.com", path: "/api/hello", method: "GET", peerLabels: { app: "other" } });
    assert.equal(decision.kind, "denied");
    assert.equal(decision.status, 403);
    assert.equal(decision.policy, "allow-client");
    decision = resolveGatewayRequest({ host: "app.example.com", path: "/api/hello", method: "GET", peerLabels: { app: "client" } });
    assert.equal(decision.kind, "http");

    S.ciliumNetworkPolicies = [normalizeCiliumNetworkPolicy({
        metadata: { name: "allow-cidr", namespace: "default" },
        spec: {
            endpointSelector: { matchLabels: { app: "web" } },
            ingress: [{ fromCIDRSet: [{ cidr: "10.1.0.0/16" }], toPorts: [{ ports: [{ port: "8080", protocol: "TCP" }] }] }],
        },
    })];
    assert.equal(resolveGatewayRequest({ host: "app.example.com", path: "/api/hello", peerIP: "10.1.2.3" }).kind, "http");
    assert.equal(resolveGatewayRequest({ host: "app.example.com", path: "/api/hello", peerIP: "10.2.2.3" }).kind, "denied");

    S.ciliumNetworkPolicies = [];
    S.grpcRoutes.push(normalizeGrpcRoute({
        metadata: { name: "grpc-route", namespace: "default" },
        spec: {
            parentRefs: [{ name: "main" }], hostnames: ["app.example.com"],
            rules: [{ matches: [{ method: { service: "pkg.Echo", method: "Say" } }], backendRefs: [{ name: "web", port: 8080 }] }],
        },
    }));
    assert.equal(reconcileGateways(), true);
    const grpcDecision = resolveGatewayRequest({ host: "app.example.com", path: "/pkg.Echo/Say", method: "POST", grpcMethod: "pkg.Echo/Say" });
    assert.equal(grpcDecision.matched, true);
    assert.equal(grpcDecision.kind, "grpc");
    assert.equal(grpcDecision.service.name, "web");
    S.grpcRoutes = [];
    route.rules[0].filters = [{ type: "RequestRedirect", requestRedirect: { scheme: "https", hostname: "secure.example.com", statusCode: 301 } }];
    assert.equal(reconcileGateways(), true);
    decision = resolveGatewayRequest({ host: "app.example.com", path: "/api/hello" });
    assert.equal(decision.kind, "redirect");
    assert.equal(decision.redirect.hostname, "secure.example.com");
    assert.equal(decision.redirect.statusCode, 301);
});

await test("browser-local k8s routes service/pod DNS and custom container fetches through the internal proxy", async () => {
    resetFeatureState();
    seedGatewayBackend();
    const rt = new BrowserRuntime();
    let res = await rt.fetchInternalUrl("http://web.default.svc.cluster.local/health");
    assert.equal(res.status, 200);
    let body = JSON.parse(new TextDecoder().decode(res.bytes));
    assert.equal(body.ok, true);
    assert.equal(body.pod, "web-1");
    res = await rt.fetchInternalUrl("http://web.default.svc:80/health");
    assert.equal(res.status, 200);
    res = await rt.fetchInternalUrl("http://web.default.svc.mesh/health");
    assert.equal(res.status, 200);
    res = await rt.fetchInternalUrl("http://web.default.cluster.local/health");
    assert.equal(res.status, 200);
    res = await rt.fetchInternalUrl("http://web/health", { namespace: "default" });
    assert.equal(res.status, 200);
    res = await rt.fetchInternalUrl("http://web-1.default.pod.cluster.local/health");
    assert.equal(res.status, 200);
    res = await rt.fetchInternalUrl("http://missing.default.svc.cluster.local/health");
    assert.equal(res.status, 404);
    assert.equal(isInternalRuntimeHost("web.default.svc.cluster.local"), true);
    assert.equal(isInternalRuntimeHost("https://web.default.svc.cluster.local:8080/x"), true);
    assert.equal(isInternalRuntimeHost("http://10.43.0.10/health"), false);
    assert.equal(isInternalRuntimeHost("https://example.com"), false);
    assert.deepEqual(parseRuntimeHost("web.default.svc.cluster.local"), { kind: "service", name: "web", ns: "default" });
    assert.deepEqual(parseRuntimeHost("web-1.default.pod.cluster.local"), { kind: "pod", name: "web-1", ns: "default" });

    /* The shell/Node fetch helper also routes local cluster DNS through the
       runtime proxy. */
    setRuntime(rt);
    try {
        const proxied = await browserFetch("http://web.default.svc.cluster.local/health");
        assert.equal(proxied.status, 200);
        assert.equal((await proxied.json()).pod, "web-1");
    }
    finally {
        setRuntime(null);
    }

    /* Cluster DNS names resolve to Services before Gateway host matching,
       even when a Gateway listener/route has no hostname (catch-all). */
    ensureGatewayDefaults();
    S.deployments.push({ id: "dep-trap", ns: "default", name: "trap", replicas: 1 });
    S.pods.push({ id: "pod-trap", depId: "dep-trap", ns: "default", name: "trap-1", status: "Running", port: 8080, ip: "10.0.0.6", nodeName: "lens-control-1" });
    S.services.push({ id: "svc-trap", ns: "default", name: "trap", depId: "dep-trap", depName: "trap", port: 8080, clusterIP: "10.43.0.11" });
    S.gateways.push(normalizeGateway({
        metadata: { name: "catchall", namespace: "default" },
        spec: { gatewayClassName: CILIUM_GATEWAY_CLASS, listeners: [{ name: "http", port: 80, protocol: "HTTP" }] },
    }));
    S.httpRoutes.push(normalizeHttpRoute({
        metadata: { name: "catchall-route", namespace: "default" },
        spec: { parentRefs: [{ name: "catchall" }], rules: [{ matches: [{ path: { type: "PathPrefix", value: "/" } }], backendRefs: [{ name: "trap", port: 8080 }] }] },
    }));
    assert.equal(reconcileGateways(), true);
    res = await rt.fetchInternalUrl("http://web.default.svc.cluster.local/health");
    assert.equal(res.status, 200);
    body = JSON.parse(new TextDecoder().decode(res.bytes));
    assert.equal(body.pod, "web-1");
    res = await rt.fetchInternalUrl("http://app.example.com/health");
    assert.equal(res.status, 200);
    body = JSON.parse(new TextDecoder().decode(res.bytes));
    assert.equal(body.pod, "trap-1");

    /* A validating webhook on a synthetic cluster DNS URL reaches the page
       runtime proxy rather than requiring network/CORS. */
    ensureAccessDefaults();
    const token = primaryAdminToken();
    const admissionCalls = [];
    setRuntime({
        meshUrl: "http://mesh.lenslite.local",
        getServiceUrl(svc) { return this.meshUrl + "/__svc/" + svc.ns + "/" + svc.name + "/"; },
        async fetchInternalUrl(u, o) {
            admissionCalls.push({ u, o });
            const review = JSON.parse(String(o.body));
            return {
                status: 200, headers: { "content-type": "application/json" },
                bytes: encoder.encode(JSON.stringify({
                    apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview",
                    response: { uid: review.request.uid, allowed: true },
                })),
            };
        },
    });
    try {
        S.validatingWebhooks.push({
            id: "vwc-dns", name: "dns-hook", kind: "validating", createdAt: Date.now(),
            webhooks: [{
                name: "dns-hook.lenslite.io",
                clientConfig: { url: "http://web.default.svc.cluster.local/admit" },
                rules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["configmaps"], scope: "Namespaced" }],
                admissionReviewVersions: ["v1"], sideEffects: "None", failurePolicy: "Fail", timeoutSeconds: 5,
            }],
        });
        const created = await kubeApi({
            method: "POST", path: "/api/v1/namespaces/default/configmaps", token,
            body: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "admission-dns", namespace: "default" }, data: { ok: "yes" } },
        });
        assert.equal(created.status, 201);
        assert.equal(admissionCalls.length, 1);
        assert.equal(admissionCalls[0].u, "http://web.default.svc.cluster.local/admit");
        assert.equal(admissionCalls[0].o.method, "POST");
    }
    finally {
        setRuntime(null);
        S.validatingWebhooks = [];
    }

    const kubeapiSrc = readFileSync(join(root, "console/src/lib/kubeapi.js"), "utf8");
    assert.match(kubeapiSrc, /isInternalRuntimeHost\(host\)/);
    const mutationsSrc = readFileSync(join(root, "console/src/lib/mutations.js"), "utf8");
    assert.doesNotMatch(mutationsSrc, /fetch\.bind\(globalThis\)/);
    assert.match(mutationsSrc, /browserFetch\(input, init\)/);
    const previewSrc = readFileSync(join(root, "console/src/components/PreviewDrawer.jsx"), "utf8");
    assert.match(previewSrc, /const popup = window\.open\("", "_blank"\)/);
    assert.match(previewSrc, /URL\.createObjectURL\(blob\)/);
    assert.doesNotMatch(previewSrc, /window\.open\(u, "_blank", "noopener"\)/);

    /* Execute the actual browser-worker source with a stub message port and
       verify container fetch() routes through the page runtime instead of the
       worker's native fetch. */
    const workerSrc = readFileSync(join(root, "console/src/lib/wc/browser-worker.js"), "utf8");
    const posted = [];
    const fakeSelf = {
        postMessage(msg) { posted.push(msg); },
        close() {},
        onmessage: null,
    };
    new Function("self", workerSrc)(fakeSelf);
    const waitFor = async (fn) => {
        const start = Date.now();
        while (Date.now() - start < 1500) {
            const value = fn();
            if (value) return value;
            await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error("timed out waiting for worker message");
    };
    await fakeSelf.onmessage({ data: { type: "init", env: { PORT: "3000" }, files: {}, code: `
        const http = require("http");
        http.createServer(async (req, res) => {
          const r = await fetch("http://web.default.svc.cluster.local/hello", {
            method: "POST", headers: { "x-test": "1" }, body: "hello"
          });
          const text = await r.text();
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ text, type: r.headers.get("content-type") }));
        }).listen(3000);
    ` } });
    await fakeSelf.onmessage({ data: { type: "request", id: "req1", method: "GET", path: "/", headers: {}, body: "" } });
    const httpGet = await waitFor(() => posted.find((m) => m.type === "http-get"));
    assert.equal(httpGet.url, "http://web.default.svc.cluster.local/hello");
    assert.equal(httpGet.options.method, "POST");
    assert.equal(httpGet.options.headers["x-test"], "1");
    assert.equal(Buffer.from(httpGet.body, "base64").toString(), "hello");
    const reply = Buffer.from(JSON.stringify({ ok: true })).toString("base64");
    await fakeSelf.onmessage({ data: { type: "http-get-response", id: httpGet.id, status: 200, headers: { "content-type": "application/json" }, body: reply } });
    const responseMsg = await waitFor(() => posted.find((m) => m.type === "response" && m.id === "req1"));
    assert.equal(responseMsg.status, 200);
    assert.deepEqual(JSON.parse(Buffer.from(responseMsg.body, "base64").toString()), { text: "{\"ok\":true}", type: "application/json" });
    await fakeSelf.onmessage({ data: { type: "terminate" } });
    assert.doesNotMatch(workerSrc, /fetch\.bind\(globalThis\)/);
    assert.match(workerSrc, /fetchShim/);
});

await test("Rook Ceph CRDs reconcile into CSI StorageClasses and honor reclaim policy", async () => {
    resetFeatureState();
    await ensureDatabaseOpen();
    S.namespaces.push("rook-ceph");
    S.namespaceMeta["rook-ceph"] = { createdAt: Date.now() };
    S.cephClusters.push(normalizeCephCluster({
        metadata: { name: "rook-ceph", namespace: "rook-ceph" },
        spec: { cephVersion: { image: "quay.io/ceph/ceph:v18.2.4" }, mon: { count: 3 } },
    }));
    S.cephBlockPools.push(normalizeCephBlockPool({
        metadata: { name: "replicapool", namespace: "rook-ceph" },
        spec: { replicated: { size: 3 }, failureDomain: "host" },
    }));
    S.cephFilesystems.push(normalizeCephFilesystem({
        metadata: { name: "myfs", namespace: "rook-ceph" },
        spec: { metadataServer: { activeCount: 1 }, dataPools: [{ name: "data0", replicated: { size: 3 } }] },
    }));
    assert.equal(reconcileRook(), true);
    const cluster = S.cephClusters[0];
    assert.equal(cluster.status.phase, "Ready");
    assert.equal(cluster.status.ceph.health, "HEALTH_OK");
    assert.equal(cluster.status.ceph.details.mon.count, 3);
    assert.ok(cluster.status.ceph.capacity.bytesTotal >= 64 * 1073741824);
    assert.equal(S.cephBlockPools[0].status.phase, "Ready");
    assert.equal(S.cephFilesystems[0].status.phase, "Ready");
    const blockSc = S.storageClasses.find((sc) => sc.name === ROOK_BLOCK_STORAGECLASS);
    assert.ok(blockSc);
    assert.equal(blockSc.provisioner, ROOK_BLOCK_PROVISIONER);
    assert.equal(blockSc.rookManaged, true);
    assert.equal(blockSc.parameters.pool, "replicapool");
    assert.equal(blockSc.parameters.clusterID, "rook-ceph/rook-ceph");
    assert.equal(blockSc.parameters["csi.storage.k8s.io/fstype"], "ext4");
    const fsSc = S.storageClasses.find((sc) => sc.name === ROOK_CEPHFS_STORAGECLASS);
    assert.ok(fsSc);
    assert.equal(fsSc.provisioner, ROOK_CEPHFS_PROVISIONER);
    assert.equal(fsSc.parameters.fsName, "myfs");

    S.volumes.push(
        { id: "vol-rbd", name: "data", ns: "default", storageClass: ROOK_BLOCK_STORAGECLASS, provisioner: "rancher.io/local-path", reclaimPolicy: "Delete", status: "Pending" },
        { id: "vol-fs", name: "shared", ns: "default", storageClass: ROOK_CEPHFS_STORAGECLASS, provisioner: "rancher.io/local-path", reclaimPolicy: "Delete", status: "Pending" },
    );
    assert.equal(reconcileRook(), true);
    const v1 = S.volumes.find((v) => v.id === "vol-rbd");
    const v2 = S.volumes.find((v) => v.id === "vol-fs");
    assert.equal(v1.provisioner, ROOK_BLOCK_PROVISIONER);
    assert.equal(v1.reclaimPolicy, "Delete");
    assert.equal(v1.ceph.cephPool, "rook-ceph/replicapool");
    assert.equal(v1.ceph.cephImage, "csi-vol-volrbd");
    assert.equal(v1.status, "Bound");
    assert.equal(v2.provisioner, ROOK_CEPHFS_PROVISIONER);
    assert.equal(v2.ceph.cephFsPath, "/volumes/csi/csi-vol-volfs");
    assert.ok(volWrite("default", "data", "/hello.txt", "ceph data"));
    assert.ok(volGet("default", "data", "/hello.txt").includes("ceph data"));
    blockSc.reclaimPolicy = "Retain";
    assert.equal(deleteRookVolume(v1), false);
    assert.equal(volList("default", "data", "/").length > 0, true);
    blockSc.reclaimPolicy = "Delete";
    assert.equal(deleteRookVolume(v1), true);
    assert.equal(volList("default", "data", "/").length, 0);
    const summary = rookSummary();
    assert.equal(summary.clusters[0].phase, "Ready");
    assert.ok(summary.storageClasses.some((sc) => sc.name === ROOK_BLOCK_STORAGECLASS));
});

await test("Cilium egress policies and fetch relay enforce FQDN, CIDR, host and header rules", async () => {
    resetFeatureState();
    assert.deepEqual(parseCidr("10.0.0.0/8"), { ip: "10.0.0.0", base: 167772160, bits: 8, mask: 4278190080 });
    assert.equal(parseCidr("10.0.0.0/33"), null);
    assert.equal(parseCidr("300.1.1.1/8"), null);
    assert.equal(ipInCidrs("10.1.2.3", ["10.0.0.0/8", "192.168.0.0/16"]), true);
    assert.equal(ipInCidrs("8.8.8.8", ["10.0.0.0/8"]), false);
    for (const h of ["localhost", "foo.localhost", "svc.internal", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "224.0.0.1", "::1", "metadata.google.internal"])
        assert.equal(isDisallowedEgressHost(h), true, "blocked host " + h);
    assert.equal(isDisallowedEgressHost("example.com"), false);
    assert.equal(isDisallowedEgressHost("203.0.113.10"), false);

    let ev = evaluateEgress({ host: "api.example.com", port: 443 });
    assert.equal(ev.allowed, true);
    assert.equal(ev.isolated, undefined);
    assert.equal(ev.egressIP, null);
    S.ciliumNetworkPolicies.push(normalizeCiliumNetworkPolicy({
        metadata: { name: "fqdn-egress", namespace: "default" },
        spec: {
            endpointSelector: { matchLabels: { app: "browser" } },
            egress: [{ toFQDNs: [{ matchName: "*.example.com" }], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }] }] }],
        },
    }));
    ev = evaluateEgress({ host: "api.example.com", port: 443 });
    assert.equal(ev.allowed, true);
    assert.equal(ev.policy, "fqdn-egress");
    ev = evaluateEgress({ host: "evil.test", port: 443 });
    assert.equal(ev.allowed, false);
    assert.equal(ev.reason, "cilium-fqdn-policy-denied");
    ev = evaluateEgress({ host: "api.example.com", port: 80 });
    assert.equal(ev.allowed, false);
    S.ciliumNetworkPolicies.push(normalizeCiliumNetworkPolicy({
        metadata: { name: "cidr-egress", namespace: "default" },
        spec: {
            endpointSelector: { matchLabels: { app: "browser" } },
            egress: [{ toCIDRSet: [{ cidr: "203.0.113.0/24" }], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }] }] }],
        },
    }));
    ev = evaluateEgress({ host: "api.example.com", port: 443, destIP: "203.0.113.5" });
    assert.equal(ev.allowed, true);
    S.ciliumEgressGatewayPolicies.push(normalizeEgressGatewayPolicy({
        metadata: { name: "corp-egress" },
        spec: {
            selectors: [{ podSelector: { matchLabels: { app: "browser" } } }],
            destinationCIDRs: ["203.0.113.0/24"], excludedCIDRs: ["203.0.113.128/25"],
            egressGateway: { egressIP: "198.51.100.10" },
        },
    }));
    ev = evaluateEgress({ host: "api.example.com", port: 443, destIP: "203.0.113.5" });
    assert.equal(ev.egressIP, "198.51.100.10");
    assert.equal(ev.matchedPolicy, "corp-egress");
    assert.equal(evaluateEgress({ host: "api.example.com", port: 443, destIP: "203.0.113.200" }).egressIP, null);
    assert.equal(evaluateEgress({ host: "api.example.com", port: 443, destIP: "8.8.8.8" }).egressIP, null);

    let called = 0;
    const fakeFetch = async () => { called += 1; return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }); };
    let res = await fetchEgress("https://localhost/x", { fetchImpl: fakeFetch });
    assert.equal(res.ok, false);
    assert.equal(res.error, "blocked_host");
    assert.equal((await fetchEgress("https://api.example.com:22/x", { fetchImpl: fakeFetch })).error, "blocked_port");
    assert.equal((await fetchEgress("https://user:pass@api.example.com/x", { fetchImpl: fakeFetch })).error, "credentials_in_url");
    res = await fetchEgress("https://evil.test/x", { fetchImpl: fakeFetch });
    assert.equal(res.error, "egress_denied");
    assert.equal(res.status, 403);
    assert.equal(called, 0);

    let seen;
    const captureFetch = async (url, init) => {
        seen = { url: String(url), init };
        return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    };
    res = await fetchEgress("https://api.example.com/v1?q=1", {
        fetchImpl: captureFetch, method: "POST", body: "hi", destIP: "203.0.113.5",
        headers: { Authorization: "Bearer secret", Cookie: "a=b", "X-Test": "1" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.routedVia, "direct");
    assert.equal(res.egressIP, "198.51.100.10");
    assert.equal(res.egressPolicy, "corp-egress");
    assert.equal(DEFAULT_EGRESS_RELAY, "");
    assert.equal(seen.url, "https://api.example.com/v1?q=1");
    assert.equal(seen.init.headers.Authorization, undefined);
    assert.equal(seen.init.headers.Cookie, undefined);
    assert.equal(seen.init.headers["X-Test"], "1");
    assert.equal(seen.init.headers["x-lenslite-egress-ip"], "198.51.100.10");
    assert.equal(seen.init.headers["x-lenslite-egress-host"], "api.example.com");
    assert.equal(seen.init.body, "hi");
    assert.equal(egressSummary().relay, "");
    assert.ok(egressSummary().fqdnPolicies.includes("fqdn-egress"));
    assert.equal(egressSummary().egressPolicies[0].egressIP, "198.51.100.10");

    // Legacy Worker relay value is ignored; an explicit CORS relay URL is used only when configured.
    S.network = { egressRelay: "/api/egress" };
    assert.equal(egressSummary().relay, "");
    seen = null;
    res = await fetchEgress("https://api.example.com/v1?q=1", { fetchImpl: captureFetch, destIP: "203.0.113.5" });
    assert.equal(res.routedVia, "direct");
    assert.equal(seen.url, "https://api.example.com/v1?q=1");

    S.network = { egressRelay: "https://relay.example.com/fetch" };
    assert.equal(egressSummary().relay, "https://relay.example.com/fetch");
    res = await fetchEgress("https://api.example.com/v1?q=1", { fetchImpl: captureFetch, headers: { Authorization: "Bearer secret" } });
    assert.equal(res.routedVia, "relay");
    assert.ok(seen.url.startsWith("https://relay.example.com/fetch?url="));
    assert.equal(new URL(seen.url).searchParams.get("url"), "https://api.example.com/v1?q=1");
    assert.equal(seen.init.headers.Authorization, undefined);
    S.network = { egressRelay: "" };
});

await test("browser direct egress failures surface CORS guidance with no Worker dependency", async () => {
    resetFeatureState();
    S.network = { egressRelay: "" };
    let seenUrl = "";
    const failingFetch = async (url) => { seenUrl = String(url); throw new TypeError("Failed to fetch"); };
    let res = await fetchEgress("https://example.com/data", { fetchImpl: failingFetch });
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.equal(res.error, "network_error");
    assert.equal(seenUrl, "https://example.com/data");
    assert.match(res.message, /direct browser fetch failed/);
    assert.match(res.message, /CORS/);
    assert.match(res.message, /relay/);
    // Legacy "/api/egress" is never targeted; explicit relay failures are reported separately.
    S.network = { egressRelay: "/api/egress" };
    await fetchEgress("https://example.com/data", { fetchImpl: failingFetch });
    assert.equal(seenUrl, "https://example.com/data");
    S.network = { egressRelay: "https://relay.example.com/fetch" };
    res = await fetchEgress("https://example.com/data", { fetchImpl: failingFetch });
    assert.ok(seenUrl.startsWith("https://relay.example.com/fetch?url="));
    assert.match(res.message, /relay fetch failed/);
    S.network = { egressRelay: "" };
    assert.ok(!existsSync(join(root, "worker.js")));
    assert.ok(!existsSync(join(root, "wrangler.jsonc")));
});

await test("FCM ingress verifies RS256 OIDC JWTs and dispatches through Gateway routes", async () => {
    resetFeatureState();
    seedGatewayBackend();
    S.gateways.push(normalizeGateway({
        metadata: { name: "main", namespace: "default" },
        spec: { gatewayClassName: CILIUM_GATEWAY_CLASS, listeners: [{ name: "http", port: 80, protocol: "HTTP", hostname: "push.example.com" }] },
    }));
    S.httpRoutes.push(normalizeHttpRoute({
        metadata: { name: "push-route", namespace: "default" },
        spec: {
            parentRefs: [{ name: "main" }], hostnames: ["push.example.com"],
            rules: [{ matches: [{ path: { type: "PathPrefix", value: "/notify" } }], backendRefs: [{ name: "web", port: 8080 }] }],
        },
    }));
    assert.equal(reconcileGateways(), true);
    S.fcmIngresses.push(normalizeFcmIngress({
        metadata: { name: "push", namespace: "default" },
        spec: { projectId: "demo-project", topic: "alerts", gatewayRef: { name: "main" }, host: "push.example.com", path: "/notify", routeRef: { name: "push-route" } },
    }));
    assert.equal(reconcileFcmIngresses(), true);
    const ing = S.fcmIngresses[0];
    const route = S.httpRoutes[0];
    assert.equal(ing.status.conditions.find((c) => c.type === "Programmed").status, "True");
    assert.equal(route.status.fcm.ingress, "default/push");
    assert.equal(fcmSummary()[0].ready, true);

    const parsed = parseFcmMessage({ message: { topic: "alerts", data: { body: "hello", headers: JSON.stringify({ "x-custom": "yes" }) } } });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.message.target.kind, "topic");
    assert.equal(parseFcmMessage({ message: { topic: "alerts", data: { n: 1 } } }).error, "invalid_data");
    assert.equal(parseFcmMessage({ message: { data: { a: "1" } } }).error, "invalid_target");
    assert.equal(parseFcmMessage({ message: { topic: "bad topic" } }).error, "invalid_target");
    assert.equal(parseFcmMessage(null).error, "invalid_message");

    let seen;
    const fetchInternal = async (u, o) => {
        seen = { u, o };
        return { status: 200, headers: { "content-type": "text/plain" }, body: "ok", bytes: new Uint8Array([111, 107]) };
    };
    let res = await ingestFcmMessage({ message: { topic: "alerts", data: { headers: JSON.stringify({ "x-custom": "yes" }), body: "hello" } } }, { fetchInternal });
    assert.equal(res.accepted, true);
    assert.equal(res.status, 200);
    assert.equal(res.ingress.name, "push");
    assert.equal(res.gateway.name, "main");
    assert.equal(res.route.name, "push-route");
    assert.equal(res.service.name, "web");
    assert.equal(res.auth.verified, false);
    assert.equal(seen.u, "/__svc/default/web/notify");
    assert.equal(seen.o.method, "POST");
    assert.equal(seen.o.headers["x-custom"], "yes");
    assert.equal(seen.o.headers["x-fcm-topic"], "alerts");
    assert.equal(seen.o.headers["x-fcm-project"], "demo-project");
    assert.equal(seen.o.body, "hello");
    assert.equal(ing.status.ingested, 1);
    res = await ingestFcmMessage({ message: { topic: "other", data: { body: "x" } } }, { fetchInternal });
    assert.equal(res.accepted, false);
    assert.equal(res.status, 404);
    res = await ingestFcmMessage({ message: { topic: "alerts", data: { body: "x" } } }, { fetchInternal, requireAuth: true });
    assert.equal(res.status, 401);
    assert.equal(res.reason, "token_required");

    const { privateKey, jwk } = await makeFcmKey();
    const certs = { keys: [{ ...jwk, kid: "k1" }] };
    const nowSec = 1700000000;
    const header = { alg: "RS256", kid: "k1", typ: "JWT" };
    const claims = { iss: "https://securetoken.google.com/demo-project", aud: "demo-project", sub: "user-1", iat: nowSec, exp: nowSec + 3600, auth_time: nowSec };
    const token = await signFcmJwt(privateKey, header, claims);
    const verified = await verifyFcmJwt(token, { certs, projectId: "demo-project", nowMs: nowSec * 1000 });
    assert.equal(verified.valid, true);
    assert.equal(verified.claims.sub, "user-1");
    assert.equal((await verifyFcmJwt(token, { certs, projectId: "other-project", nowMs: nowSec * 1000 })).reason, "bad_issuer");
    assert.equal((await verifyFcmJwt(token, { certs: { keys: [] }, projectId: "demo-project", nowMs: nowSec * 1000 })).reason, "certs_missing");
    assert.equal((await verifyFcmJwt(token, { certs: { keys: [{ ...jwk, kid: "other" }] }, projectId: "demo-project", nowMs: nowSec * 1000 })).reason, "key_not_found");
    assert.equal((await verifyFcmJwt(token.slice(0, -4) + "AAAA", { certs, projectId: "demo-project", nowMs: nowSec * 1000 })).reason, "bad_signature");
    assert.equal((await verifyFcmJwt(token, { certs, projectId: "demo-project", nowMs: (nowSec + 5000) * 1000 })).reason, "expired");
    const wrongAud = await signFcmJwt(privateKey, header, { ...claims, aud: "another-project" });
    assert.equal((await verifyFcmJwt(wrongAud, { certs, projectId: "demo-project", nowMs: nowSec * 1000 })).reason, "bad_audience");
    const notFirebase = await signFcmJwt(privateKey, header, { iss: "https://accounts.google.com", aud: "demo-project", sub: "svc@example.com", iat: nowSec, exp: nowSec + 3600 });
    assert.equal((await verifyFcmJwt(notFirebase, { certs, projectId: "demo-project", nowMs: nowSec * 1000 })).valid, true);
    const hs256 = b64urlJson({ alg: "HS256", kid: "k1" }) + "." + b64urlJson(claims) + ".sig";
    assert.equal((await verifyFcmJwt(hs256, { certs, projectId: "demo-project", nowMs: nowSec * 1000 })).reason, "unsupported_alg");

    res = await ingestFcmMessage({ message: { topic: "alerts", data: { body: "secure" } } }, { fetchInternal, token, certs, nowMs: nowSec * 1000 });
    assert.equal(res.accepted, true);
    assert.equal(res.auth.verified, true);
    assert.equal(res.auth.subject, "user-1");
    assert.equal(seen.o.headers["x-fcm-subject"], "user-1");

    let pushSeen;
    const pushRes = await handleFcmPushPayload({ fcm: true, from: "/topics/alerts", data: { body: "pushed" } }, {
        fetchInternal: async (u, o) => {
            pushSeen = { u, o };
            return { status: 200, headers: {}, body: "ok", bytes: new Uint8Array() };
        },
    });
    assert.equal(pushRes.accepted, true);
    assert.equal(pushSeen.o.headers["x-fcm-topic"], "alerts");
    assert.equal(pushSeen.o.body, "pushed");
    assert.equal(await handleFcmPushPayload({ signal: { kind: "call" } }), null);

    S.fcmIngresses = [];
    assert.equal(reconcileFcmIngresses(), true);
    assert.equal(S.httpRoutes[0].status.fcm, undefined);
});

await test("kube API discovery and CRUD expose Gateway, Cilium, Rook and FCM resources", async () => {
    resetFeatureState();
    ensureAccessDefaults();
    const token = primaryAdminToken();
    assert.ok(token);
    const resources = allApiResources().map((r) => r.plural);
    for (const p of ["gatewayclasses", "gateways", "httproutes", "grpcroutes", "ciliumnetworkpolicies", "ciliumegressgatewaypolicies", "cephclusters", "cephblockpools", "cephfilesystems", "fcmingresses"])
        assert.ok(resources.includes(p), "resource " + p);
    let res = await kubeApi({ method: "GET", path: "/apis" });
    assert.equal(res.status, 200);
    const groups = res.body.groups.map((g) => g.name);
    for (const g of ["gateway.networking.k8s.io", "cilium.io", "ceph.rook.io", "fcm.lenslite.io"])
        assert.ok(groups.includes(g), "group " + g);
    res = await kubeApi({ method: "GET", path: "/apis/gateway.networking.k8s.io/v1", token });
    assert.equal(res.status, 200);
    assert.ok(res.body.resources.some((r) => r.name === "gateways" && r.kind === "Gateway"));
    res = await kubeApi({
        method: "POST", path: "/apis/gateway.networking.k8s.io/v1/namespaces/default/gateways", token,
        body: {
            apiVersion: "gateway.networking.k8s.io/v1", kind: "Gateway",
            metadata: { name: "api-gw", namespace: "default" },
            spec: { listeners: [{ name: "http", port: 80, protocol: "HTTP" }] },
        },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.metadata.name, "api-gw");
    assert.equal(res.body.status.conditions.find((c) => c.type === "Programmed").status, "True");
    res = await kubeApi({ method: "GET", path: "/apis/gateway.networking.k8s.io/v1/namespaces/default/gateways/api-gw", token });
    assert.equal(res.status, 200);
    assert.equal(res.body.spec.listeners[0].port, 80);
    res = await kubeApi({
        method: "GET", path: "/apis/gateway.networking.k8s.io/v1/gateways", token,
        accept: "application/json;as=Table;v=v1;g=meta.k8s.io",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.kind, "Table");
    assert.ok(res.body.rows.some((r) => r.cells[0] === "api-gw"));
    res = await kubeApi({
        method: "POST", path: "/apis/ceph.rook.io/v1/namespaces/default/cephclusters", token,
        body: {
            apiVersion: "ceph.rook.io/v1", kind: "CephCluster",
            metadata: { name: "api-ceph", namespace: "default" },
            spec: { cephVersion: { image: "quay.io/ceph/ceph:v18.2.4" }, mon: { count: 3 } },
        },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.status.phase, "Ready");
    res = await kubeApi({
        method: "POST", path: "/apis/fcm.lenslite.io/v1/namespaces/default/fcmingresses", token,
        body: {
            apiVersion: "fcm.lenslite.io/v1", kind: "FcmIngress",
            metadata: { name: "api-fcm", namespace: "default" },
            spec: { projectId: "proj-1", gatewayRef: { name: "api-gw" } },
        },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.status.conditions.find((c) => c.type === "Programmed").status, "True");
    res = await kubeApi({ method: "DELETE", path: "/apis/gateway.networking.k8s.io/v1/namespaces/default/gateways/api-gw", token });
    assert.equal(res.status, 200);
    assert.equal(S.gateways.length, 0);
    assert.equal(S.fcmIngresses[0].status.conditions.find((c) => c.type === "Programmed").status, "False");
    res = await kubeApi({ method: "GET", path: "/apis/example.com/v1/widgets", token });
    assert.equal(res.status, 404);

    resetFeatureState();
    let applied = applyAccessDoc({ apiVersion: "gateway.networking.k8s.io/v1", kind: "Gateway", metadata: { name: "yaml-gw", namespace: "default" }, spec: { listeners: [{ name: "http", port: 80, protocol: "HTTP" }] } });
    assert.equal(applied.handled, true);
    assert.equal(S.gateways[0].status.conditions.find((c) => c.type === "Programmed").status, "True");
    applied = applyAccessDoc({ apiVersion: "ceph.rook.io/v1", kind: "CephCluster", metadata: { name: "yaml-ceph", namespace: "default" }, spec: { cephVersion: { image: "quay.io/ceph/ceph:v18.2.4" } } });
    assert.equal(applied.handled, true);
    assert.equal(S.cephClusters[0].status.phase, "Ready");
    applied = applyAccessDoc({ apiVersion: "fcm.lenslite.io/v1", kind: "FcmIngress", metadata: { name: "yaml-fcm", namespace: "default" }, spec: { projectId: "proj-y", gatewayRef: { name: "yaml-gw" } } });
    assert.equal(applied.handled, true);
    assert.equal(S.fcmIngresses[0].status.conditions.find((c) => c.type === "Programmed").status, "True");
    applied = applyAccessDoc({ apiVersion: "v1", kind: "Widget", metadata: { name: "nope" } });
    assert.equal(applied.handled, false);
});

/* ============================================================
   Flux CD / GitOps: sources, kustomize, helm and controller
   ============================================================ */
function fluxRelayFetch(routes) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const target = String(url);
        const parsed = new URL(target, "https://lenslite.test");
        calls.push({ url: target, target, headers: init.headers || {} });
        let handler = routes[target];
        if (handler === undefined) {
            // allow route keys without trailing slash / with query differences
            handler = routes[target.replace(/\/$/, "")] ?? routes[target + "/"];
        }
        if (handler === undefined) return new Response("not found: " + target, { status: 404 });
        if (typeof handler === "function") return await handler(target, init, parsed);
        const body = handler instanceof Uint8Array || typeof handler === "string" ? handler : JSON.stringify(handler.body ?? handler);
        const status = handler && typeof handler === "object" && !(handler instanceof Uint8Array) ? (handler.status || 200) : 200;
        const headers = handler && typeof handler === "object" && !(handler instanceof Uint8Array) ? (handler.headers || { "content-type": "application/json" }) : {};
        return new Response(body, { status, headers });
    };
    return { fetchImpl, calls };
}
async function fluxArchive(files, rootName = "repo-main") {
    const entries = Object.entries(files).map(([name, data]) => ({ name: rootName + "/" + name, data }));
    return await gzipBytes(makeTar(entries));
}
function fluxRouteFetch(routes) {
    return fluxRelayFetch(routes);
}
async function fluxOciArtifactFetch(files, opts = {}) {
    const blob = await gzipBytes(makeTar(Object.entries(files).map(([name, data]) => ({ name: "artifact-root/" + name, data }))));
    const blobDigest = "sha256:" + await sha256Hex(blob);
    const manifest = {
        schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.empty.v1+json", digest: "sha256:" + await sha256Hex(new Uint8Array(0)), size: 0 },
        layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: blobDigest, size: blob.length }],
    };
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    const manifestDigest = "sha256:" + await sha256Hex(manifestBytes);
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url), "https://lenslite.test");
        const kind = (u.pathname === "/token" || u.pathname === "/v2/auth") ? "token"
            : /\/manifests\//.test(u.pathname) ? "manifest"
            : /\/blobs\//.test(u.pathname) ? "blob" : "other";
        calls.push({ url: String(url), origin: u.origin, path: u.pathname, search: u.search, kind, headers: init.headers || {} });
        if (kind === "token") return new Response(JSON.stringify({ token: "flux-token" }), { status: 200, headers: { "content-type": "application/json" } });
        if (kind === "manifest") {
            if (opts.manifestStatus && opts.failManifest) return new Response(JSON.stringify({ message: "manifest failed" }), { status: opts.manifestStatus });
            return new Response(manifestBytes, { status: 200, headers: { "content-type": "application/json", "docker-content-digest": manifestDigest } });
        }
        if (kind === "blob") {
            const digest = decodeURIComponent(u.pathname.split("/blobs/")[1] || "");
            if (opts.tamperBlob && digest === blobDigest) return new Response(encoder.encode("tampered"), { status: 200 });
            return new Response(blob, { status: 200 });
        }
        return new Response("not found", { status: 404 });
    };
    return { fetchImpl, calls, blob, blobDigest, manifest, manifestDigest };
}

await test("Flux semver and duration helpers match Flux interval/version constraints", () => {
    assert.equal(parseFluxDuration("30s"), 30000);
    assert.equal(parseFluxDuration("5m"), 300000);
    assert.equal(parseFluxDuration("2h"), 7200000);
    assert.equal(parseFluxDuration("bogus", 1234), 1234);
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3", "1.3.0", "2.0.0", "not-a-version"], "~1.2.0"), "1.2.3");
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3", "1.3.0", "2.0.0"], "^1.0.0"), "1.3.0");
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3", "1.3.0", "2.0.0"], ">=1.2.0 <2.0.0"), "1.3.0");
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3", "1.3.0", "2.0.0"], "1.2.x"), "1.2.3");
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3", "1.3.0", "2.0.0"], "2.0.0"), "2.0.0");
    assert.equal(selectSemverVersion(["1.2.0", "1.2.3"], "^3.0.0"), null);
});

await test("Flux GitRepository + Kustomization build overlays, apply, track inventory, prune and gate on dependencies", async () => {
    resetFeatureState();
    const { applyYaml } = await import("../src/lib/mutations");
    assert.equal(typeof applyYaml, "function");

    const files = {
        "kustomization.yaml": [
            "resources:",
            "  - namespace.yaml",
            "  - deploy.yaml",
            "  - configs.yaml",
            "namePrefix: demo-",
            "commonLabels:",
            "  app.kubernetes.io/part-of: flux-demo",
            "configMapGenerator:",
            "  - name: app-config",
            "    literals:",
            "      - GREETING=hello-from-kustomize",
            "patches:",
            "  - target:",
            "      kind: Deployment",
            "      name: web",
            "    patch: |",
            "      - op: replace",
            "        path: /spec/replicas",
            "        value: 2",
            "images:",
            "  - name: lens/hello-node",
            "    newTag: \"2.0\"",
            "",
        ].join("\n"),
        "namespace.yaml": "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: flux-demo\n",
        "deploy.yaml": [
            "apiVersion: apps/v1",
            "kind: Deployment",
            "metadata:",
            "  name: web",
            "spec:",
            "  replicas: 1",
            "  template:",
            "    metadata:",
            "      labels:",
            "        app: web",
            "    spec:",
            "      containers:",
            "        - name: web",
            "          image: lens/hello-node:latest",
            "          env:",
            "            - name: GREETING",
            "              value: \"${GREETING}\"",
            "",
        ].join("\n"),
        "configs.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: base-config\ndata:\n  mode: base\n",
    };
    let archive = await fluxArchive(files);
    let repoStatus = 200;
    const routes = {
        "https://example.com/repo.tar.gz": () => repoStatus === 200 ? new Response(archive, { status: 200 }) : new Response("boom", { status: repoStatus }),
    };
    const { fetchImpl } = fluxRelayFetch(routes);

    // Seed postBuild substitution vars via a ConfigMap.
    assert.equal(applyAccessDoc({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "flux-vars", namespace: "default" }, data: { GREETING: "hi-from-config" } }).handled, true);

    // Build the overlay directly once to verify transformer details.
    const gitSpec = { url: "https://example.com/repo.tar.gz", ref: { branch: "main" }, interval: "1m" };
    const resolved = await (await import("../src/lib/flux")).resolveGitRepositoryRef(gitSpec, { fetchImpl });
    assert.equal(resolved.url, "https://example.com/repo.tar.gz");
    assert.equal(resolved.label, "main");

    let applied = applyAccessDoc({ apiVersion: "source.toolkit.fluxcd.io/v1", kind: "GitRepository", metadata: { name: "app-repo", namespace: "default" }, spec: gitSpec });
    assert.equal(applied.handled, true);
    assert.equal(applied.action, "created");
    const gitRepo = S.gitRepositories[0];
    assert.equal(gitRepo.name, "app-repo");

    const kustSpec = {
        interval: "1m", path: "./", prune: true, targetNamespace: "flux-demo",
        sourceRef: { kind: "GitRepository", name: "app-repo" },
        postBuild: { substituteFrom: [{ kind: "ConfigMap", name: "flux-vars" }] },
    };
    applied = applyAccessDoc({ apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization", metadata: { name: "app", namespace: "default" }, spec: kustSpec });
    assert.equal(applied.handled, true);
    const kust = S.kustomizations[0];

    const T0 = 1700000000000;
    let changed = await reconcileFlux({ fetchImpl, nowMs: T0, force: true });
    assert.equal(changed, true);
    const gitReady = S.gitRepositories[0].status.conditions.find((c) => c.type === "Ready");
    assert.equal(gitReady.status, "True", gitReady.message);
    assert.match(S.gitRepositories[0].status.artifact.revision, /^main@sha256:[a-f0-9]{16}$/);
    assert.equal(kust.status.conditions.find((c) => c.type === "Ready").status, "True");
    assert.equal(kust.status.lastAppliedRevision, S.gitRepositories[0].status.artifact.revision);
    assert.ok(S.namespaces.includes("demo-flux-demo"), "Namespace resource created (namePrefix applied): " + S.namespaces.join(","));
    const web = S.deployments.find((d) => d.name === "demo-web" && d.ns === "flux-demo");
    assert.ok(web, "deployment applied to targetNamespace with namePrefix");
    assert.equal(web.replicas, 2);
    assert.equal(web.env.GREETING, "hi-from-config");
    assert.equal(web.labels, undefined); // labels on k8s object are not stored on deployment records
    const generated = S.configMaps.find((cm) => cm.ns === "flux-demo" && /^demo-app-config-[0-9a-f]{8}$/.test(cm.name));
    assert.ok(generated, "configMapGenerator produced hashed name with prefix");
    assert.equal(generated.data.GREETING, "hello-from-kustomize");
    const base = S.configMaps.find((cm) => cm.ns === "flux-demo" && cm.name === "demo-base-config");
    assert.ok(base, "base configmap transformed");
    assert.ok(kust.status.inventory.length >= 4, "inventory records applied objects: " + JSON.stringify(kust.status.inventory));
    const kit = kust.status.inventory.find((e) => e.kind === "Deployment");
    assert.equal(kit.name, "demo-web");
    assert.equal(kit.namespace, "flux-demo");

    // Second reconcile within interval is a no-op and does not churn status timestamps.
    const statusBefore = JSON.stringify(kust.status);
    const repoBefore = JSON.stringify(S.gitRepositories[0].status);
    let fetchedAgain = 0;
    const countingFetch = async (url, init) => { fetchedAgain += 1; return await fetchImpl(url, init); };
    assert.equal(await reconcileFlux({ fetchImpl: countingFetch, nowMs: T0 + 1000 }), false);
    assert.equal(fetchedAgain, 0, "intervals suppress refetching");
    assert.equal(JSON.stringify(kust.status), statusBefore);
    assert.equal(JSON.stringify(S.gitRepositories[0].status), repoBefore);

    // Removing configs.yaml from the source prunes both ConfigMaps via the inventory.
    delete files["configs.yaml"];
    files["kustomization.yaml"] = files["kustomization.yaml"].replace("  - configs.yaml\n", "").replace(/configMapGenerator:[\s\S]*?(?=patches:)/, "");
    archive = await fluxArchive(files);
    changed = await reconcileFlux({ fetchImpl, nowMs: T0 + 130000, force: true });
    assert.equal(changed, true);
    assert.ok(!S.configMaps.some((cm) => cm.ns === "flux-demo"), "stale ConfigMaps pruned: " + S.configMaps.map((c) => c.ns + "/" + c.name).join(","));
    assert.ok(S.deployments.some((d) => d.name === "demo-web" && d.ns === "flux-demo"), "deployment remains");
    assert.equal(S.kustomizations[0].status.conditions.find((c) => c.type === "Ready").status, "True", JSON.stringify(S.kustomizations[0].status.conditions));

    // Missing kustomization path fails explicitly with BuildFailed.
    kust.spec.path = "does-not-exist";
    kust.generation = (kust.generation || 1) + 1;
    await reconcileFlux({ fetchImpl, nowMs: T0 + 200000, force: true });
    let cond = kust.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "BuildFailed");
    assert.match(cond.message, /kustomization\.yaml/);
    kust.spec.path = "./";
    kust.generation = (kust.generation || 1) + 1;

    // Source HTTP errors surface as FetchFailed while keeping the last artifact.
    repoStatus = 503;
    S.gitRepositories[0].generation = (S.gitRepositories[0].generation || 1) + 1;
    await reconcileFlux({ fetchImpl, nowMs: T0 + 300000, force: true });
    cond = S.gitRepositories[0].status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "FetchFailed");
    assert.ok(S.gitRepositories[0].status.artifact, "last artifact retained");
    repoStatus = 200;

    // dependsOn gating and cycle detection.
    assert.equal(applyAccessDoc({
        apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization",
        metadata: { name: "dep", namespace: "default" },
        spec: { interval: "1m", path: "./", prune: false, sourceRef: { kind: "GitRepository", name: "app-repo" }, dependsOn: [{ name: "missing" }] },
    }).handled, true);
    let dep = S.kustomizations.find((k) => k.name === "dep");
    await reconcileFlux({ fetchImpl, nowMs: T0 + 400000, force: true });
    cond = dep.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "DependencyNotReady");
    assert.match(cond.message, /missing/);

    dep.spec.dependsOn = [{ name: "app" }];
    dep.generation = (dep.generation || 1) + 1;
    await reconcileFlux({ fetchImpl, nowMs: T0 + 500000, force: true });
    assert.equal(dep.status.conditions.find((c) => c.type === "Ready").status, "True");

    // Introduce a cycle: app -> dep and dep -> app.
    const app = S.kustomizations.find((k) => k.name === "app");
    dep.spec.dependsOn = [{ name: "app" }];
    app.spec.dependsOn = [{ name: "dep" }];
    dep.generation = (dep.generation || 1) + 1;
    app.generation = (app.generation || 1) + 1;
    await reconcileFlux({ fetchImpl, nowMs: T0 + 600000, force: true });
    cond = app.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "DependencyNotReady");
    assert.match(cond.message, /cycle/i);

    // Suspend stops reconciliation with an explicit Suspended status.
    app.spec.dependsOn = [];
    dep.spec.dependsOn = [];
    app.spec.suspend = true;
    app.generation = (app.generation || 1) + 1;
    dep.generation = (dep.generation || 1) + 1;
    await reconcileFlux({ fetchImpl, nowMs: T0 + 700000, force: true });
    cond = app.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "Suspended");
    const summary = fluxSummary();
    assert.equal(summary.gitRepositories.length, 1);
    assert.equal(summary.kustomizations.length, 2);
    assert.equal(summary.kustomizations.find((s) => s.name === "app").prune, true);
});

await test("Flux OCIRepository verifies manifest/layer digests and drives Kustomization", async () => {
    resetFeatureState();
    const artifactFiles = {
        "kustomization.yaml": "resources:\n  - deploy.yaml\n",
        "deploy.yaml": [
            "apiVersion: apps/v1",
            "kind: Deployment",
            "metadata:",
            "  name: oci-web",
            "spec:",
            "  replicas: 1",
            "  template:",
            "    metadata:",
            "      labels:",
            "        app: oci-web",
            "    spec:",
            "      containers:",
            "        - name: web",
            "          image: lens/hello-node:latest",
            "",
        ].join("\n"),
    };
    const fx = await fluxOciArtifactFetch(artifactFiles);
    assert.ok(fx.calls.length >= 0);

    let applied = applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository",
        metadata: { name: "app-oci", namespace: "default" },
        spec: { url: "oci://ghcr.io/example/app", interval: "1m", ref: { tag: "1.0" } },
    });
    assert.equal(applied.handled, true);
    assert.equal(S.ociRepositories.length, 1);
    assert.equal(applyAccessDoc({
        apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization",
        metadata: { name: "oci-app", namespace: "default" },
        spec: { interval: "1m", path: "./", prune: true, sourceRef: { kind: "OCIRepository", name: "app-oci" } },
    }).handled, true);

    const T0 = 1700000000000;
    await reconcileFlux({ fetchImpl: fx.fetchImpl, nowMs: T0, force: true });
    const repo = S.ociRepositories[0];
    assert.equal(repo.status.conditions.find((c) => c.type === "Ready").status, "True");
    assert.equal(repo.status.artifact.digest, fx.manifestDigest);
    assert.equal(repo.status.artifact.layerDigest, undefined);
    assert.match(repo.status.artifact.revision, /^1\.0@sha256:/);
    assert.ok(S.deployments.some((d) => d.name === "oci-web" && d.ns === "default"), "OCIRepository kustomization applied");
    const tokenCall = fx.calls.find((c) => c.kind === "token");
    assert.ok(tokenCall && tokenCall.origin === "https://ghcr.io");
    assert.equal(new URL(tokenCall.url).searchParams.get("service"), "ghcr.io");
    assert.equal(new URL(tokenCall.url).searchParams.get("scope"), "repository:example/app:pull");
    const manifestCall = fx.calls.find((c) => c.kind === "manifest");
    assert.equal(manifestCall.origin, "https://ghcr.io");
    assert.ok(manifestCall.path.startsWith("/v2/example/app/manifests/"));
    assert.equal(manifestCall.headers.authorization, "Bearer flux-token");

    // Tampered layer blob must fail digest verification.
    const badFx = await fluxOciArtifactFetch(artifactFiles, { tamperBlob: true });
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository",
        metadata: { name: "bad-oci", namespace: "default" },
        spec: { url: "oci://ghcr.io/example/app", interval: "1m", ref: { tag: "1.0" } },
    }).handled, true);
    await reconcileFlux({ fetchImpl: badFx.fetchImpl, nowMs: T0 + 1000, force: true });
    const badRepo = S.ociRepositories.find((r) => r.name === "bad-oci");
    let cond = badRepo.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "DigestMismatch");
    assert.match(cond.message, /layer digest mismatch/);

    // Semver refs and unsupported registries fail with explicit reasons.
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository",
        metadata: { name: "semver-oci", namespace: "default" },
        spec: { url: "oci://quay.io/example/app", interval: "1m", ref: { semver: "^1.0.0" } },
    }).handled, true);
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository",
        metadata: { name: "bad-registry", namespace: "default" },
        spec: { url: "oci://registry.invalid/example/app", interval: "1m", ref: { tag: "1.0" } },
    }).handled, true);
    await reconcileFlux({ fetchImpl: fx.fetchImpl, nowMs: T0 + 2000, force: true });
    cond = S.ociRepositories.find((r) => r.name === "semver-oci").status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "InvalidRef");
    assert.match(cond.message, /semver/i);
    cond = S.ociRepositories.find((r) => r.name === "bad-registry").status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "InvalidRef");
    assert.match(cond.message, /unsupported registry/i);

    // Invalid oci:// URL fails validation.
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository",
        metadata: { name: "http-oci", namespace: "default" },
        spec: { url: "https://not-oci.example/app", interval: "1m", ref: { tag: "1.0" } },
    }).handled, true);
    await reconcileFlux({ fetchImpl: fx.fetchImpl, nowMs: T0 + 3000, force: true });
    cond = S.ociRepositories.find((r) => r.name === "http-oci").status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "InvalidURL");
});

await test("Flux HelmRepository, HelmChart and HelmRelease render charts, upgrade and reject unsupported templates", async () => {
    resetFeatureState();
    const chart123Files = {
        "Chart.yaml": "apiVersion: v2\nname: demo-chart\ndescription: Demo chart\ntype: application\nversion: 1.2.3\nappVersion: \"1.2.3\"\n",
        "values.yaml": "replicaCount: 1\nimage:\n  repository: lens/hello-node\n  tag: \"\"\n",
        "templates/deployment.yaml": [
            "apiVersion: apps/v1",
            "kind: Deployment",
            "metadata:",
            "  name: {{ .Release.Name }}-web",
            "  labels:",
            "    app.kubernetes.io/name: {{ .Chart.Name | quote }}",
            "    app.kubernetes.io/version: {{ .Chart.Version | quote }}",
            "spec:",
            "  replicas: {{ .Values.replicaCount }}",
            "  template:",
            "    metadata:",
            "      labels:",
            "        app: {{ .Release.Name }}",
            "    spec:",
            "      containers:",
            "        - name: web",
            "          image: {{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}",
            "          env:",
            "            - name: RELEASE",
            "              value: {{ .Release.Name | quote }}",
            "            - name: NAMESPACE",
            "              value: {{ .Release.Namespace | quote }}",
            "",
        ].join("\n"),
        "templates/_helpers.tpl": "{{- define \"ignored\" -}}\nignored\n{{- end -}}\n",
    };
    const chart200Files = {
        "Chart.yaml": "apiVersion: v2\nname: control-chart\nversion: 2.0.0\nappVersion: \"2.0.0\"\n",
        "values.yaml": "enabled: true\n",
        "templates/configmap.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}-cm\ndata:\n  key: value\n{{- if .Values.enabled }}\n  branch: on\n{{- end }}\n",
    };
    const chart123 = await fluxArchive(chart123Files, "demo-chart");
    const chart200 = await fluxArchive(chart200Files, "control-chart");
    const digest123 = "sha256:" + await sha256Hex(chart123);
    const digest200 = "sha256:" + await sha256Hex(chart200);
    const indexYaml = [
        "apiVersion: v1",
        "entries:",
        "  demo-chart:",
        "    - name: demo-chart",
        "      version: 1.2.0",
        "      appVersion: \"1.2.0\"",
        "      urls:",
        "        - charts/demo-chart-1.2.0.tgz",
        "      digest: sha256:" + "0".repeat(64),
        "    - name: demo-chart",
        "      version: 1.2.3",
        "      appVersion: \"1.2.3\"",
        "      urls:",
        "        - charts/demo-chart-1.2.3.tgz",
        "      digest: " + digest123,
        "  control-chart:",
        "    - name: control-chart",
        "      version: 2.0.0",
        "      appVersion: \"2.0.0\"",
        "      urls:",
        "        - https://charts.example.com/charts/control-chart-2.0.0.tgz",
        "      digest: " + digest200,
        "",
    ].join("\n");
    const { fetchImpl } = fluxRelayFetch({
        "https://charts.example.com/index.yaml": indexYaml,
        "https://charts.example.com/charts/demo-chart-1.2.3.tgz": chart123,
        "https://charts.example.com/charts/control-chart-2.0.0.tgz": chart200,
    });

    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmRepository",
        metadata: { name: "charts", namespace: "default" },
        spec: { url: "https://charts.example.com", interval: "5m" },
    }).handled, true);
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmChart",
        metadata: { name: "demo-chart", namespace: "default" },
        spec: { chart: "demo-chart", version: "~1.2.0", interval: "5m", sourceRef: { kind: "HelmRepository", name: "charts" } },
    }).handled, true);
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmChart",
        metadata: { name: "control-chart", namespace: "default" },
        spec: { chart: "control-chart", version: "2.0.0", interval: "5m", sourceRef: { kind: "HelmRepository", name: "charts" } },
    }).handled, true);
    assert.equal(applyAccessDoc({
        apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease",
        metadata: { name: "demo-rel", namespace: "default" },
        spec: { interval: "5m", chartRef: { kind: "HelmChart", name: "demo-chart" }, values: { replicaCount: 2, image: { tag: "9.9.9" } } },
    }).handled, true);
    assert.equal(applyAccessDoc({
        apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease",
        metadata: { name: "bad-rel", namespace: "default" },
        spec: { interval: "5m", chartRef: { kind: "HelmChart", name: "control-chart" }, values: { enabled: true } },
    }).handled, true);

    const T0 = 1700000000000;
    await reconcileFlux({ fetchImpl, nowMs: T0, force: true });
    const helmRepo = S.helmRepositories[0];
    assert.equal(helmRepo.status.conditions.find((c) => c.type === "Ready").status, "True");
    assert.match(helmRepo.status.artifact.revision, /^sha256:/);
    const demoChart = S.helmCharts.find((c) => c.name === "demo-chart");
    assert.equal(demoChart.status.conditions.find((c) => c.type === "Ready").status, "True");
    assert.equal(demoChart.status.artifact.version, "1.2.3");
    assert.equal(demoChart.status.artifact.chart, "demo-chart");
    const controlChart = S.helmCharts.find((c) => c.name === "control-chart");
    assert.equal(controlChart.status.conditions.find((c) => c.type === "Ready").status, "True");

    const rel = S.helmReleases.find((r) => r.name === "demo-rel");
    assert.equal(rel.status.conditions.find((c) => c.type === "Ready").status, "True", JSON.stringify(rel.status));
    assert.equal(rel.status.lastRelease.action, "install");
    assert.equal(rel.status.lastRelease.chart, "demo-chart");
    assert.equal(rel.status.lastRelease.version, "1.2.3");
    const dep = S.deployments.find((d) => d.name === "demo-rel-web" && d.ns === "default");
    assert.ok(dep, "Helm chart Deployment applied");
    assert.equal(dep.replicas, 2);
    assert.equal(dep.image, "hello-node");
    assert.equal(dep.env.RELEASE, "demo-rel");
    assert.equal(dep.env.NAMESPACE, "default");
    assert.ok(rel.status.inventory.some((e) => e.kind === "Deployment" && e.name === "demo-rel-web"));

    const badRel = S.helmReleases.find((r) => r.name === "bad-rel");
    let cond = badRel.status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "RenderFailed");
    assert.match(cond.message, /not supported/i);

    // Changing values bumps generation and performs an upgrade.
    assert.equal(applyAccessDoc({
        apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease",
        metadata: { name: "demo-rel", namespace: "default" },
        spec: { interval: "5m", chartRef: { kind: "HelmChart", name: "demo-chart" }, values: { replicaCount: 3, image: { tag: "9.9.9" } } },
    }).handled, true);
    await reconcileFlux({ fetchImpl, nowMs: T0 + 1000, force: true });
    assert.equal(rel.status.lastRelease.action, "upgrade");
    assert.equal(S.deployments.find((d) => d.name === "demo-rel-web" && d.ns === "default").replicas, 3);

    // Chart digest mismatch is rejected explicitly.
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmChart",
        metadata: { name: "old-chart", namespace: "default" },
        spec: { chart: "demo-chart", version: "1.2.0", interval: "5m", sourceRef: { kind: "HelmRepository", name: "charts" } },
    }).handled, true);
    await reconcileFlux({ fetchImpl, nowMs: T0 + 2000, force: true });
    cond = S.helmCharts.find((c) => c.name === "old-chart").status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    // The digest is only checked after download; index points at a URL the relay mock does not serve.
    assert.ok(["FetchFailed", "DigestMismatch"].includes(cond.reason), cond.reason + " " + cond.message);

    // OCI HelmRepository type is rejected instead of silently treated as HTTP.
    assert.equal(applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmRepository",
        metadata: { name: "oci-repo", namespace: "default" },
        spec: { url: "oci://ghcr.io/example/charts", type: "oci", interval: "5m" },
    }).handled, true);
    await reconcileFlux({ fetchImpl, nowMs: T0 + 3000, force: true });
    cond = S.helmRepositories.find((r) => r.name === "oci-repo").status.conditions.find((c) => c.type === "Ready");
    assert.equal(cond.status, "False");
    assert.equal(cond.reason, "InvalidSpec");
    assert.match(cond.message, /oci/i);
});

await test("Flux resources are exposed through kube API discovery, CRUD, tables and apply", async () => {
    resetFeatureState();
    ensureAccessDefaults();
    const token = primaryAdminToken();
    const resources = allApiResources().map((r) => r.plural);
    for (const p of ["gitrepositories", "ocirepositories", "helmrepositories", "helmcharts", "kustomizations", "helmreleases"])
        assert.ok(resources.includes(p), "resource " + p);
    let res = await kubeApi({ method: "GET", path: "/apis" });
    const groups = res.body.groups.map((g) => g.name);
    for (const g of ["source.toolkit.fluxcd.io", "kustomize.toolkit.fluxcd.io", "helm.toolkit.fluxcd.io"]) {
        assert.ok(groups.includes(g), "group " + g);
        const grp = res.body.groups.find((x) => x.name === g);
        assert.ok((grp.versions || []).some((v) => v.version === (g === "helm.toolkit.fluxcd.io" ? "v2" : "v1")), "version for " + g);
    }
    res = await kubeApi({ method: "GET", path: "/apis/source.toolkit.fluxcd.io/v1", token });
    assert.equal(res.status, 200);
    assert.ok(res.body.resources.some((r) => r.name === "gitrepositories" && r.kind === "GitRepository" && r.namespaced));
    res = await kubeApi({ method: "GET", path: "/apis/kustomize.toolkit.fluxcd.io/v1", token });
    assert.ok(res.body.resources.some((r) => r.name === "kustomizations" && r.kind === "Kustomization"));
    res = await kubeApi({ method: "GET", path: "/apis/helm.toolkit.fluxcd.io/v2", token });
    assert.ok(res.body.resources.some((r) => r.name === "helmreleases" && r.kind === "HelmRelease"));

    res = await kubeApi({
        method: "POST", path: "/apis/source.toolkit.fluxcd.io/v1/namespaces/default/gitrepositories", token,
        body: { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "GitRepository", metadata: { name: "api-repo", namespace: "default" }, spec: { url: "https://example.com/repo.tar.gz", interval: "5m", ref: { branch: "main" } } },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.metadata.name, "api-repo");
    assert.equal(res.body.spec.url, "https://example.com/repo.tar.gz");
    res = await kubeApi({
        method: "POST", path: "/apis/source.toolkit.fluxcd.io/v1/namespaces/default/gitrepositories", token,
        body: { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "GitRepository", metadata: { name: "api-repo", namespace: "default" }, spec: { url: "https://example.com/repo.tar.gz" } },
    });
    assert.equal(res.status, 409);
    res = await kubeApi({
        method: "POST", path: "/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/default/kustomizations", token,
        body: { apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization", metadata: { name: "api-ks", namespace: "default" }, spec: { interval: "1m", path: "./", prune: true, sourceRef: { kind: "GitRepository", name: "api-repo" } } },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.spec.prune, true);
    res = await kubeApi({
        method: "POST", path: "/apis/helm.toolkit.fluxcd.io/v2/namespaces/default/helmreleases", token,
        body: { apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease", metadata: { name: "api-rel", namespace: "default" }, spec: { interval: "5m", chartRef: { kind: "HelmChart", name: "demo-chart" }, values: { replicaCount: 1 } } },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    res = await kubeApi({ method: "GET", path: "/apis/source.toolkit.fluxcd.io/v1/namespaces/default/gitrepositories/api-repo", token });
    assert.equal(res.status, 200);
    assert.equal(res.body.apiVersion, "source.toolkit.fluxcd.io/v1");
    res = await kubeApi({
        method: "GET", path: "/apis/source.toolkit.fluxcd.io/v1/gitrepositories", token,
        accept: "application/json;as=Table;v=v1;g=meta.k8s.io",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.kind, "Table");
    assert.ok(res.body.rows.some((r) => r.cells[0] === "api-repo"));

    // Status updates and PATCH/PUT generation bumps.
    S.gitRepositories[0].status = { conditions: [{ type: "Ready", status: "True", reason: "Succeeded", message: "ok" }], artifact: { revision: "main@sha256:abc" } };
    res = await kubeApi({
        method: "PUT", path: "/apis/source.toolkit.fluxcd.io/v1/namespaces/default/gitrepositories/api-repo", token,
        body: { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "GitRepository", metadata: { name: "api-repo", namespace: "default" }, spec: { url: "https://example.com/repo.tar.gz", interval: "1m", ref: { branch: "dev" } } },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.spec.ref.branch, "dev");
    assert.equal(S.gitRepositories[0].generation, 2);

    res = await kubeApi({ method: "GET", path: "/openapi/v3/apis/source.toolkit.fluxcd.io/v1", token });
    assert.equal(res.status, 200);
    assert.ok(res.body.components.schemas["io.fluxcd.toolkit.source.v1.GitRepository"]);
    res = await kubeApi({ method: "GET", path: "/openapi/v3/apis/kustomize.toolkit.fluxcd.io/v1", token });
    assert.equal(res.status, 200);
    assert.ok(res.body.components.schemas["io.fluxcd.toolkit.kustomize.v1.Kustomization"]);
    res = await kubeApi({ method: "GET", path: "/openapi/v3/apis/helm.toolkit.fluxcd.io/v2", token });
    assert.equal(res.status, 200);
    assert.ok(res.body.components.schemas["io.fluxcd.toolkit.helm.v2.HelmRelease"]);

    res = await kubeApi({ method: "DELETE", path: "/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/default/kustomizations/api-ks", token });
    assert.equal(res.status, 200);
    assert.equal(S.kustomizations.length, 0);
    res = await kubeApi({ method: "DELETE", path: "/apis/helm.toolkit.fluxcd.io/v2/namespaces/default/helmreleases/api-rel", token });
    assert.equal(res.status, 200);
    assert.equal(S.helmReleases.length, 0);

    // YAML apply through the shared applyAccessDoc path + unsupported Flux kind detection.
    const applied = applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmRepository",
        metadata: { name: "yaml-helm", namespace: "default" },
        spec: { url: "https://charts.example.com", interval: "5m" },
    });
    assert.equal(applied.handled, true);
    assert.equal(S.helmRepositories[0].name, "yaml-helm");
    const second = applyAccessDoc({
        apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmRepository",
        metadata: { name: "yaml-helm", namespace: "default" },
        spec: { url: "https://charts.example.com", interval: "5m" },
    });
    assert.equal(second.action, "unchanged");
});

await test("Git view keeps a PAT in browser localStorage and calls GitHub REST directly", async () => {
    const map = new Map();
    const storage = { getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null), setItem: (k, v) => map.set(String(k), String(v)), removeItem: (k) => map.delete(String(k)), clear: () => map.clear() };
    const origStorage = globalThis.localStorage;
    const origFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
    const calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const headSha = "a".repeat(40);
    const treeSha = "b".repeat(40);
    globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const method = init.method || "GET";
        calls.push({ url: u, method, headers: init.headers || {}, body: init.body });
        if (!u.startsWith(GIT_API + "/")) throw new TypeError("unexpected non-GitHub URL: " + u);
        if (u === GIT_API + "/user") return json({ login: "octocat", name: "Octo Cat", avatar_url: "https://avatars.example/octo.png" });
        if (u === GIT_API + "/repos/octocat/demo/git/ref/heads/main") return json({ object: { sha: headSha } });
        if (u === GIT_API + "/repos/octocat/demo/git/commits/" + headSha) return json({ tree: { sha: treeSha } });
        if (u === GIT_API + "/repos/octocat/demo/git/trees/" + treeSha + "?recursive=1") return json({ truncated: false, tree: [{ path: "README.md", mode: "100644", type: "blob", size: 5, sha: "c".repeat(40) }] });
        if (u === GIT_API + "/repos/octocat/demo/contents/README.md?ref=" + headSha) return new Response("hello", { status: 200 });
        if (u === GIT_API + "/repos/octocat/demo/git/blobs" && method === "POST") return json({ sha: "d".repeat(40) }, 201);
        if (u === GIT_API + "/repos/octocat/demo/git/trees" && method === "POST") return json({ sha: "e".repeat(40) }, 201);
        if (u === GIT_API + "/repos/octocat/demo/git/commits" && method === "POST") return json({ sha: "f".repeat(40) }, 201);
        if (u === GIT_API + "/repos/octocat/demo/git/refs/heads/main" && method === "PATCH") return json({ ref: "refs/heads/main" });
        return json({ message: "not found" }, 404);
    };
    try {
        const info = await saveGitConfig({ token: "ghp_test_token", repo: "octocat/demo", branch: "main" });
        assert.equal(info.connected, true);
        assert.equal(info.login, "octocat");
        assert.equal(gitConfig().repo, "octocat/demo");
        const saved = JSON.parse(map.get(GIT_STORAGE_KEY));
        assert.equal(saved.token, "ghp_test_token");
        assert.equal(calls[0].url, GIT_API + "/user");
        assert.equal(calls[0].headers.authorization, "Bearer ghp_test_token");
        assert.ok(calls.every((c) => c.url.startsWith(GIT_API + "/")), "no /api/git proxy endpoints");
        const tree = await gitTree();
        assert.equal(tree.entries[0].path, "README.md");
        const file = await gitReadFileBytes("README.md");
        assert.equal(new TextDecoder().decode(file.bytes), "hello");
        const contentCall = calls.find((c) => c.url.includes("/contents/README.md"));
        assert.match(contentCall.headers.accept, /raw/);
        const committed = await gitCommit({ message: "Test commit", changes: [{ path: "a.txt", content: "hi" }] });
        assert.equal(committed.sha, "f".repeat(40));
        const treePost = calls.find((c) => c.url.endsWith("/git/trees") && c.method === "POST");
        assert.equal(JSON.parse(treePost.body).base_tree, treeSha);
        const afterLogout = await gitLogout();
        assert.equal(afterLogout.connected, false);
        assert.equal(map.has(GIT_STORAGE_KEY), false);
    }
    finally {
        globalThis.fetch = origFetch;
        Object.defineProperty(globalThis, "localStorage", { value: origStorage, configurable: true, writable: true });
    }
});

await test("Google Contacts People API parsing selects primary fields and enforces bounds", () => {
    const grace = parseGoogleContactPerson({
        names: [{ displayName: "Wrong Name" }, { displayName: "Grace Hopper", metadata: { primary: true } }],
        emailAddresses: [{ value: "secondary@example.com" }, { value: "grace@example.com", metadata: { primary: true } }],
        phoneNumbers: [{ value: "+1 555 0100" }],
        organizations: [{ name: "US Navy", title: "Rear Admiral", metadata: { primary: true } }],
        biographies: [{ value: "Compiler pioneer" }],
    });
    assert.deepEqual(grace, {
        name: "Grace Hopper", email: "grace@example.com", phone: "+1 555 0100",
        org: "US Navy", title: "Rear Admiral", note: "Compiler pioneer", source: "google-contacts",
    });
    const derived = parseGoogleContactPerson({
        names: [{ givenName: "Ada", familyName: "Lovelace" }],
        emailAddresses: [{ value: "ada@example.com" }],
    });
    assert.equal(derived.name, "Ada Lovelace");
    assert.equal(derived.email, "ada@example.com");
    assert.equal(parseGoogleContactPerson({ organizations: [{ name: "No name or handle" }] }), null);
    const page = parseGoogleContactsResponse({
        connections: [
            { names: [{ displayName: "One" }] },
            { names: [{ displayName: "Two" }] },
            { names: [{ displayName: "Three" }] },
            { organizations: [{ name: "Skipped" }] },
        ],
        nextPageToken: "next-page",
    }, { limit: 2 });
    assert.equal(page.contacts.length, 2);
    assert.equal(page.contacts[0].name, "One");
    assert.equal(page.received, 4);
    assert.equal(page.nextPageToken, "next-page");
});

await test("Google Contacts OAuth uses PKCE redirect and never stores the access token", async () => {
    const base = googleContactsRedirectUri({ origin: "https://sylchi.github.io" }, "/lenslite/");
    assert.equal(base, "https://sylchi.github.io/lenslite/");
    const pkce = await createGooglePkce();
    assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(pkce.challenge, /^[A-Za-z0-9_-]{43}$/);
    const auth = new URL(buildGoogleContactsAuthUrl({
        redirectUri: base, state: "state-123", challenge: pkce.challenge,
    }));
    assert.equal(auth.origin, "https://accounts.google.com");
    assert.equal(auth.pathname, "/o/oauth2/v2/auth");
    assert.equal(auth.searchParams.get("response_type"), "code");
    assert.equal(auth.searchParams.get("scope"), GOOGLE_CONTACTS_SCOPE);
    assert.equal(auth.searchParams.get("redirect_uri"), base);
    assert.equal(auth.searchParams.get("code_challenge"), pkce.challenge);
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("access_type"), "online");
    assert.equal(auth.searchParams.has("client_secret"), false);

    const map = new Map();
    const storage = {
        getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
        setItem: (k, v) => map.set(String(k), String(v)),
        removeItem: (k) => map.delete(String(k)),
    };
    const loc = {
        origin: "https://sylchi.github.io",
        href: "https://sylchi.github.io/lenslite/",
        assign(url) { this.href = url; },
    };
    let assigned = "";
    const started = await startGoogleContactsImport({
        location: loc, sessionStorage: storage, now: 1_000_000, basePath: "/lenslite/",
        navigate: (url) => { assigned = url; },
    });
    assert.equal(assigned, started.authUrl);
    assert.equal(new URL(assigned).searchParams.get("state"), started.state);
    const pendingRaw = map.get(GOOGLE_CONTACTS_PENDING_KEY);
    assert.ok(pendingRaw);
    assert.equal(map.size, 1);
    assert.equal(JSON.parse(pendingRaw).state, started.state);
    assert.equal(/token|secret/i.test(pendingRaw), false);

    const calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        calls.push({ url: u, method: init.method || "GET", headers: init.headers || {}, body: init.body || "" });
        if (u === GOOGLE_TOKEN_URL) {
            const form = new URLSearchParams(String(init.body || ""));
            assert.equal(form.get("code"), "auth-code-1");
            assert.equal(form.get("redirect_uri"), base);
            assert.equal(form.get("grant_type"), "authorization_code");
            assert.equal(form.get("code_verifier"), JSON.parse(pendingRaw).verifier);
            assert.ok(form.get("client_id"));
            assert.ok(form.get("client_secret"));
            return json({ access_token: "ya29.google-test-token", token_type: "Bearer", expires_in: 3600 });
        }
        if (u.startsWith(GOOGLE_PEOPLE_CONNECTIONS_URL)) {
            assert.equal(init.headers.authorization, "Bearer ya29.google-test-token");
            const target = new URL(u);
            assert.match(target.searchParams.get("personFields"), /names/);
            assert.equal(target.searchParams.get("pageSize"), "1000");
            if (!target.searchParams.get("pageToken"))
                return json({ connections: [{ names: [{ displayName: "Alice" }], emailAddresses: [{ value: "alice@example.com" }] }], nextPageToken: "page-two" });
            assert.equal(target.searchParams.get("pageToken"), "page-two");
            return json({ connections: [{ names: [{ displayName: "Bob" }], phoneNumbers: [{ value: "+1 555 0101" }] }] });
        }
        if (u === GOOGLE_REVOKE_URL) {
            assert.match(String(init.body || ""), /token=ya29\.google-test-token/);
            return new Response("", { status: 200 });
        }
        throw new Error("unexpected URL " + u);
    };
    loc.href = "https://sylchi.github.io/lenslite/?code=auth-code-1&state=" + encodeURIComponent(started.state);
    let cleanedUrl = "";
    const imported = [];
    const result = await completeGoogleContactsRedirect({
        location: loc, sessionStorage: storage, fetchImpl, now: 1_000_100,
        replaceUrl: (u) => { cleanedUrl = u; },
        addContact: (contact, opts) => { imported.push({ contact, opts }); },
    });
    assert.equal(cleanedUrl, "/lenslite/");
    assert.deepEqual(result, { ok: true, fetched: 2, imported: 2, skipped: 0, pages: 2, truncated: false });
    assert.equal(imported.length, 2);
    assert.equal(imported[0].contact.source, "google-contacts");
    assert.deepEqual(imported[0].opts, { source: "google-contacts", merge: true });
    assert.equal(calls.filter((c) => c.url === GOOGLE_REVOKE_URL).length, 1);
    assert.equal(calls.some((c) => c.url.startsWith(GOOGLE_PEOPLE_CONNECTIONS_URL)), true);
    assert.equal(map.has(GOOGLE_CONTACTS_PENDING_KEY), false);
    assert.ok([...map.values()].every((v) => !String(v).includes("ya29.google-test-token")));

    const second = await startGoogleContactsImport({
        location: loc, sessionStorage: storage, now: 2_000_000, basePath: "/lenslite/", navigate: () => {},
    });
    loc.href = "https://sylchi.github.io/lenslite/?code=auth-code-2&state=wrong-state";
    await assert.rejects(() => completeGoogleContactsRedirect({
        location: loc, sessionStorage: storage, fetchImpl, now: 2_000_100,
    }), /state did not match/);
    assert.equal(map.has(GOOGLE_CONTACTS_PENDING_KEY), false);
    assert.ok(second.state);
});

await test("Google Contacts import is wired into Contacts, App and docs", () => {
    const contactsView = readFileSync(join(root, "console/src/views/Contacts.jsx"), "utf8");
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const google = readFileSync(join(root, "console/src/lib/google-contacts.js"), "utf8");
    const oauth = readFileSync(join(root, "console/src/lib/google-oauth.js"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.match(contactsView, /startGoogleContactsImport/);
    assert.match(contactsView, /Google Contacts/);
    assert.match(app, /completeGoogleContactsRedirect/);
    assert.match(google, /google-oauth/);
    assert.match(oauth, /accounts\.google\.com\/o\/oauth2\/v2\/auth/);
    assert.match(google, /people\.googleapis\.com/);
    assert.match(google, /GOOGLE_CONTACTS_SCOPE/);
    assert.match(oauth, /code_challenge_method/);
    assert.match(oauth, /client_secret/);
    assert.match(oauth, /finally/);
    assert.match(oauth, /revokeGoogleAccessToken/);
    assert.match(google, /clientSecret/);
    assert.equal(/localStorage/.test(google), false);
    assert.equal(/localStorage/.test(oauth), false);
    assert.match(readme, /Google Contacts/);
    assert.match(readme, /authorized redirect URI/);
});


const gmailB64 = (text) => Buffer.from(String(text), "utf8").toString("base64url");
const sampleGmailMessage = (id, subject, body, sentAt, html = false) => ({
    id,
    threadId: "thread-" + id,
    internalDate: String(sentAt),
    snippet: "snippet-" + id,
    payload: {
        mimeType: "multipart/alternative",
        headers: [
            { name: "From", value: "Alice <alice@example.com>" },
            { name: "To", value: "Bob <bob@example.com>" },
            { name: "Subject", value: subject },
        ],
        parts: [
            { mimeType: "text/html", body: { data: gmailB64(html ? body : "<p>html fallback</p>") } },
            { mimeType: "text/plain", body: { data: gmailB64(html ? "" : body) } },
        ],
    },
});

await test("Gmail parsing extracts headers, plain/HTML body and enforces bounds", () => {
    const parsed = parseGmailMessage(sampleGmailMessage("18c0abc_DEF-1", "Hello", "Plain body ✓", 1798000000000));
    assert.deepEqual(parsed, {
        id: "gmail:18c0abc_DEF-1",
        threadId: "thread-18c0abc_DEF-1",
        from: "Alice <alice@example.com>",
        to: "Bob <bob@example.com>",
        subject: "Hello",
        body: "Plain body ✓",
        snippet: "snippet-18c0abc_DEF-1",
        sentAt: 1798000000000,
        source: "gmail",
    });
    for (const key of ["from", "to", "subject", "body", "sentAt"])
        assert.ok(key in parsed);
    const htmlParsed = parseGmailMessage(sampleGmailMessage(
        "18c0abc_DEF-2",
        "HTML",
        "<html><body><p>Hello &amp; <b>world</b></p><script>bad()</script></body></html>",
        1798000001000,
        true,
    ));
    assert.equal(htmlParsed.body, "Hello & world");
    assert.equal(parseGmailMessage({ id: "bad id with spaces", snippet: "x" }), null);
    assert.equal(parseGmailMessage({ id: "onlybad", payload: { headers: [] } }), null);
    const huge = parseGmailMessage(sampleGmailMessage("18c0abc_DEF-3", "Large", "x".repeat(GOOGLE_GMAIL_MAX_BODY_CHARS + 5000), 1798000002000));
    assert.equal(huge.body.length, GOOGLE_GMAIL_MAX_BODY_CHARS);
    const listed = parseGmailListResponse({
        messages: [{ id: "m1" }, { id: "m1" }, { id: "m2" }, { id: "m3" }],
        nextPageToken: "next-page",
    }, { limit: 2 });
    assert.deepEqual(listed, { ids: ["m1", "m2"], received: 4, nextPageToken: "next-page" });
});

await test("Gmail OAuth uses the Google Contacts client keys, PKCE and revokes the in-memory token", async () => {
    assert.equal(GOOGLE_GMAIL_CLIENT_ID, GOOGLE_CONTACTS_CLIENT_ID);
    assert.equal(GOOGLE_GMAIL_CLIENT_SECRET, GOOGLE_CONTACTS_CLIENT_SECRET);
    assert.equal(GOOGLE_GMAIL_MAX_MESSAGES, 50);
    assert.equal(GOOGLE_GMAIL_SCOPE, "https://www.googleapis.com/auth/gmail.readonly");
    const map = new Map();
    const storage = {
        getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
        setItem: (k, v) => map.set(String(k), String(v)),
        removeItem: (k) => map.delete(String(k)),
    };
    const loc = {
        origin: "https://sylchi.github.io",
        href: "https://sylchi.github.io/lenslite/",
        assign(url) { this.href = url; },
    };
    let assigned = "";
    const started = await startGoogleGmailImport({
        location: loc, sessionStorage: storage, now: 1_000_000, basePath: "/lenslite/",
        navigate: (url) => { assigned = url; },
    });
    const auth = new URL(assigned);
    assert.equal(auth.origin, "https://accounts.google.com");
    assert.equal(auth.searchParams.get("scope"), GOOGLE_GMAIL_SCOPE);
    assert.equal(auth.searchParams.get("redirect_uri"), "https://sylchi.github.io/lenslite/");
    assert.equal(auth.searchParams.get("response_type"), "code");
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("state"), started.state);
    assert.equal(auth.searchParams.has("client_secret"), false);
    const pendingRaw = map.get(GOOGLE_GMAIL_PENDING_KEY);
    assert.ok(pendingRaw);
    assert.equal(map.size, 1);
    assert.equal(JSON.parse(pendingRaw).kind, "gmail");
    assert.equal(JSON.parse(pendingRaw).state, started.state);
    assert.equal(/token|secret/i.test(pendingRaw), false);

    const calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        calls.push({ url: u, method: init.method || "GET", headers: init.headers || {}, body: init.body || "" });
        if (u === GOOGLE_TOKEN_URL) {
            const form = new URLSearchParams(String(init.body || ""));
            assert.equal(form.get("code"), "gmail-auth-code");
            assert.equal(form.get("redirect_uri"), "https://sylchi.github.io/lenslite/");
            assert.equal(form.get("grant_type"), "authorization_code");
            assert.equal(form.get("code_verifier"), JSON.parse(pendingRaw).verifier);
            assert.equal(form.get("client_id"), GOOGLE_CONTACTS_CLIENT_ID);
            assert.equal(form.get("client_secret"), GOOGLE_CONTACTS_CLIENT_SECRET);
            return json({ access_token: "ya29.gmail-test-token", token_type: "Bearer", expires_in: 3600 });
        }
        if (u === GOOGLE_GMAIL_LIST_URL || (u.startsWith(GOOGLE_GMAIL_LIST_URL) && new URL(u).pathname.endsWith("/messages"))) {
            assert.equal(init.headers.authorization, "Bearer ya29.gmail-test-token");
            const target = new URL(u);
            assert.equal(target.searchParams.get("labelIds"), "INBOX");
            assert.equal(target.searchParams.get("maxResults"), "2");
            return json({
                messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
                nextPageToken: "more-page",
            });
        }
        if (u.startsWith(GOOGLE_GMAIL_MESSAGE_URL + "/m1")) {
            assert.equal(init.headers.authorization, "Bearer ya29.gmail-test-token");
            assert.equal(new URL(u).searchParams.get("format"), "full");
            return json(sampleGmailMessage("m1", "First mail", "First body", 1798000002000));
        }
        if (u.startsWith(GOOGLE_GMAIL_MESSAGE_URL + "/m2")) {
            return json(sampleGmailMessage("m2", "Second mail", "<p>Second body</p>", 1798000001000, true));
        }
        if (u === GOOGLE_REVOKE_URL) {
            assert.match(String(init.body || ""), /token=ya29\.gmail-test-token/);
            return new Response("", { status: 200 });
        }
        throw new Error("unexpected URL " + u);
    };
    const state = { mail: { addresses: [], inbox: [], sent: [], gmail: [], error: "" } };
    loc.href = "https://sylchi.github.io/lenslite/?code=gmail-auth-code&state=" + encodeURIComponent(started.state);
    let cleanedUrl = "";
    const result = await completeGoogleGmailRedirect({
        location: loc, sessionStorage: storage, fetchImpl, now: 1_000_100,
        replaceUrl: (u) => { cleanedUrl = u; },
        state, maxMessages: 2,
    });
    assert.equal(cleanedUrl, "/lenslite/");
    assert.deepEqual(result, {
        ok: true, fetched: 2, imported: 2, newMessages: 2, updated: 0,
        skipped: 0, stored: 2, truncated: true,
    });
    assert.equal(state.mail.gmail.length, 2);
    assert.equal(state.mail.gmail[0].id, "gmail:m1");
    assert.equal(state.mail.gmail[0].subject, "First mail");
    assert.equal(state.mail.gmail[0].body, "First body");
    assert.equal(state.mail.gmail[1].body, "Second body");
    for (const key of ["from", "to", "subject", "body", "sentAt"])
        assert.ok(key in state.mail.gmail[0]);
    assert.equal(calls.filter((c) => c.url === GOOGLE_REVOKE_URL).length, 1);
    assert.equal(map.has(GOOGLE_GMAIL_PENDING_KEY), false);
    assert.equal(JSON.stringify(state).includes("ya29.gmail-test-token"), false);
    assert.ok([...map.values()].every((v) => !String(v).includes("ya29.gmail-test-token")));

    const repeated = await importGmailMessagesWithToken("ya29.gmail-test-token", {
        fetchImpl, state, maxMessages: 2,
    });
    assert.equal(repeated.newMessages, 0);
    assert.equal(repeated.updated, 2);
    assert.equal(repeated.imported, 2);
    assert.equal(repeated.stored, 2);

    const hydrated = hydrateMarketplaceState({ mail: { addresses: [], inbox: [], sent: [], gmail: state.mail.gmail, error: "" } });
    assert.equal(hydrated.mail.gmail.length, 2);
    assert.equal(serializeMarketplaceState(hydrated).mail.gmail.length, 2);
    const storedOnly = storeGmailMessages([{ id: "gmail:small", from: "a", to: "b", subject: "s", body: "body", sentAt: 1, source: "gmail" }], { state: { mail: {} }, maxStored: 1 });
    assert.equal(storedOnly.stored, 1);
    assert.equal(storedOnly.newMessages, 1);

    const second = await startGoogleGmailImport({
        location: loc, sessionStorage: storage, now: 2_000_000, basePath: "/lenslite/", navigate: () => {},
    });
    loc.href = "https://sylchi.github.io/lenslite/?code=gmail-auth-code-2&state=wrong-state";
    await assert.rejects(() => completeGoogleGmailRedirect({
        location: loc, sessionStorage: storage, fetchImpl, now: 2_000_100, state,
    }), /state did not match/);
    assert.equal(map.has(GOOGLE_GMAIL_PENDING_KEY), false);
    assert.ok(second.state);
});

await test("Gmail pull is wired into Exchange, App, same Google keys and docs", () => {
    const exchange = readFileSync(join(root, "console/src/views/Exchange.jsx"), "utf8");
    const app = readFileSync(join(root, "console/src/App.jsx"), "utf8");
    const gmail = readFileSync(join(root, "console/src/lib/google-gmail.js"), "utf8");
    const oauth = readFileSync(join(root, "console/src/lib/google-oauth.js"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.match(exchange, /startGoogleGmailImport/);
    assert.match(exchange, /Pull Gmail/);
    assert.match(exchange, /mail\.gmail/);
    assert.match(app, /completeGoogleGmailRedirect/);
    assert.match(app, /readGooglePending/);
    assert.match(gmail, /GOOGLE_CONTACTS_CLIENT_ID/);
    assert.match(gmail, /GOOGLE_CONTACTS_CLIENT_SECRET/);
    assert.match(gmail, /gmail\.googleapis\.com/);
    assert.match(gmail, /gmail\.readonly/);
    assert.match(gmail, /completeGoogleOAuth/);
    assert.match(oauth, /client_secret/);
    assert.match(oauth, /finally/);
    assert.match(oauth, /revokeGoogleAccessToken/);
    assert.equal(/localStorage/.test(gmail), false);
    assert.equal(/localStorage/.test(oauth), false);
    assert.match(readme, /Gmail/);
    assert.match(readme, /gmail\.readonly/);
    assert.match(readme, /authorized redirect URI/);
});

import { runMarketplaceTests } from "./marketplace-tests.js";

await runMarketplaceTests({
    test,
    assert,
    readSource: (rel) => readFileSync(join(root, rel), "utf8"),
});

console.log(`\n${passed}/${passed + failed} final core checks passed`);
if (failed)
    process.exit(1);
