/* Browser-side compute resource marketplace.
 *
 * This is the browser wrapper around the pure marketplace-core.js helpers.
 * It keeps no central ledger: hosted service records, availability receipts,
 * attestation records and mail are signed by the device key and can be
 * verified by any peer. Gateway website hosting is wired through a registered
 * internal backend hook so the existing Gateway API / HTTPRoute path is the
 * single source of routing truth.
 */
import { S, save, emptyMarketplaceState, makeNode, detectHostProfile } from "./store";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature, sha256Hex, randomId } from "./push";
import { allocatePhoneNumber } from "./mesh-telephony";
import {
    ensureGatewayDefaults,
    normalizeGateway,
    normalizeHttpRoute,
    reconcileGateways,
    setGatewayInternalHandler,
    resolveGatewayRequest,
    dispatchGatewayRequest,
    CILIUM_GATEWAY_CLASS,
} from "./gateway";
import {
    TAB_HEARTBEAT_INTERVAL_MS,
    TAB_MAX_GAP_MS,
    TAB_MICROS_PER_MS,
    HARDWARE_BUSES,
    SERVICE_KINDS,
    SERVICE_KIND_IDS,
    normalizeWebGPUAdapter,
    webgpuCapabilitySummary,
    selectComputeBackend,
    planWebGPUCompute,
    normalizeAttestationClaims,
    normalizeAttestationEvidence,
    createAttestationChallenge,
    validateAttestationChallenge,
    createAttestationRecord,
    verifyAttestation,
    attestationSigningString,
    accrueTabTime,
    createAvailabilityReceipt,
    verifyAvailabilityReceipt,
    verifyAvailabilityChain,
    availabilitySigningString,
    normalizeServiceName,
    normalizeHostname,
    createServiceRecord,
    verifyServiceRecord,
    normalizeMailAddress,
    parseMailAddress,
    mailboxAddress,
    createMailMessage,
    verifyMailMessage,
    mailSigningString,
    normalizeWebsiteFiles,
    resolveWebsiteRequest,
    createDatabaseState,
    databasePut,
    databaseGet,
    databaseDelete,
    databaseQuery,
    databaseStats,
} from "./marketplace-core";

const encoder = new TextEncoder();
const updateHandlers = new Set();
let transport = {};
let initialized = false;
let initPromise = null;
let heartbeatTimer = null;
let heartbeatBusy = false;
let tabListenersInstalled = false;

function cleanServiceName(raw, fallback = "service", max = 40) {
    let value = String(raw == null ? "" : raw).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
    value = value.slice(0, max).replace(/-+$/g, "");
    return value || fallback;
}
function cleanNodeName(raw, fallback = "browser-node") {
    let value = String(raw == null ? "" : raw).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
    value = value.slice(0, 48).replace(/-+$/g, "");
    if (!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(value))
        return fallback;
    return value;
}
function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
}
function clone(value) {
    if (value === undefined)
        return undefined;
    return JSON.parse(JSON.stringify(value));
}
async function hashText(text) {
    return await sha256Hex(encoder.encode(String(text)));
}

export function setMarketplaceTransport(next) {
    transport = { ...transport, ...(next || {}) };
}

export function onMarketplaceUpdate(handler) {
    if (typeof handler !== "function")
        return () => { };
    updateHandlers.add(handler);
    return () => updateHandlers.delete(handler);
}
function notify(ev = {}) {
    for (const fn of updateHandlers) {
        try { fn(ev); } catch { /* listener isolation */ }
    }
}

export function ensureMarketplaceState() {
    if (!S.marketplace || typeof S.marketplace !== "object")
        S.marketplace = emptyMarketplaceState();
    const st = S.marketplace;
    const base = emptyMarketplaceState();
    if (!st.tab || typeof st.tab !== "object")
        st.tab = base.tab;
    if (!st.availability || typeof st.availability !== "object")
        st.availability = base.availability;
    if (!Array.isArray(st.availability.receipts))
        st.availability.receipts = [];
    if (!st.hardware || typeof st.hardware !== "object")
        st.hardware = base.hardware;
    if (!st.attestation || typeof st.attestation !== "object")
        st.attestation = base.attestation;
    if (!st.webgpu || typeof st.webgpu !== "object")
        st.webgpu = base.webgpu;
    if (!st.webgpu.adapter || typeof st.webgpu.adapter !== "object")
        st.webgpu.adapter = base.webgpu.adapter;
    if (!Array.isArray(st.services))
        st.services = [];
    if (!Array.isArray(st.peerServices))
        st.peerServices = [];
    if (!Array.isArray(st.websites))
        st.websites = [];
    if (!Array.isArray(st.peerAttestations))
        st.peerAttestations = [];
    if (!Array.isArray(st.peerAvailability))
        st.peerAvailability = [];
    if (!st.mail || typeof st.mail !== "object")
        st.mail = base.mail;
    if (!Array.isArray(st.mail.addresses))
        st.mail.addresses = [];
    if (!Array.isArray(st.mail.inbox))
        st.mail.inbox = [];
    if (!Array.isArray(st.mail.sent))
        st.mail.sent = [];
    if (!Array.isArray(st.databases))
        st.databases = [];
    if (!st.compute || typeof st.compute !== "object")
        st.compute = base.compute;
    if (!Array.isArray(st.compute.jobs))
        st.compute.jobs = [];
    if (typeof st.owner !== "string")
        st.owner = "";
    if (typeof st.nodeId !== "string")
        st.nodeId = "";
    if (typeof st.error !== "string")
        st.error = "";
    return st;
}

async function currentSigner() {
    const identity = await getOrCreateIdentity();
    const st = ensureMarketplaceState();
    st.owner = identity.pub;
    st.nodeId = String(S.mesh?.nodeId || S.device?.id || st.nodeId || identity.id || "").trim();
    return {
        identity,
        nodeId: st.nodeId || identity.id,
        sign: (message) => signWithDeviceKey(identity.key, message),
        hashHex: hashText,
    };
}

/* ============================================================
 * Lifecycle + tab-open availability earning (Date.now() wall clock)
 * ============================================================ */
function currentVisibility() {
    try {
        if (typeof document !== "undefined" && document && typeof document.visibilityState === "string" && document.visibilityState)
            return document.visibilityState;
    }
    catch { /* ignore */ }
    return "visible";
}
function onVisibilityChange() {
    const st = ensureMarketplaceState();
    const vis = currentVisibility();
    st.tab.visibility = vis;
    const nowMs = Date.now();
    if (vis === "hidden") {
        st.tab.paused = true;
        // Drop hidden time from the next credit window instead of crediting
        // it retroactively when the tab becomes visible again.
        st.tab.lastTickMs = nowMs;
    }
    else if (st.tab.active) {
        st.tab.paused = false;
        st.tab.lastTickMs = nowMs;
    }
    save();
    notify({ type: "visibility", visibility: vis });
}
function installTabListeners() {
    if (tabListenersInstalled)
        return;
    tabListenersInstalled = true;
    try {
        if (typeof document !== "undefined" && document && typeof document.addEventListener === "function")
            document.addEventListener("visibilitychange", onVisibilityChange);
        if (typeof window !== "undefined" && window && typeof window.addEventListener === "function")
            window.addEventListener("pagehide", () => stopMarketplaceTab());
    }
    catch { /* non-DOM test environment */ }
}
function scheduleHeartbeat() {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    const st = ensureMarketplaceState();
    if (!st.enabled || !st.tab.active || st.tab.paused)
        return;
    const interval = clampInt(st.tab.heartbeatIntervalMs, 1000, 300000, TAB_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer = setInterval(() => {
        if (heartbeatBusy)
            return;
        heartbeatBusy = true;
        void heartbeatMarketplaceTab().catch(() => null).finally(() => { heartbeatBusy = false; });
    }, interval);
    if (heartbeatTimer && typeof heartbeatTimer.unref === "function")
        heartbeatTimer.unref();
}

export function startMarketplaceTab(opts = {}) {
    const st = ensureMarketplaceState();
    installTabListeners();
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const vis = currentVisibility();
    if (!st.availability.chainId)
        st.availability.chainId = randomId("avail", 12);
    if (!st.tab.active) {
        st.tab.sessionId = st.tab.sessionId || randomId("tab", 9);
        st.tab.active = true;
        st.tab.startedAt = nowMs;
        st.tab.lastTickMs = nowMs;
        st.tab.lastHeartbeatAt = nowMs;
    }
    st.tab.visibility = vis;
    st.tab.paused = vis === "hidden";
    if (st.tab.paused)
        st.tab.lastTickMs = nowMs;
    save();
    scheduleHeartbeat();
    notify({ type: "tab-start" });
    return { ...st.tab };
}

export function stopMarketplaceTab() {
    const st = ensureMarketplaceState();
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    if (st.tab.active) {
        st.tab.active = false;
        st.tab.paused = true;
        st.tab.lastTickMs = 0;
        save();
        notify({ type: "tab-stop" });
    }
    return { ...st.tab };
}

export function setMarketplaceEnabled(enabled) {
    const st = ensureMarketplaceState();
    st.enabled = !!enabled;
    if (!st.enabled)
        stopMarketplaceTab();
    else if (!st.tab.active)
        startMarketplaceTab();
    save();
    notify({ type: "enabled", enabled: st.enabled });
    return st.enabled;
}

/** Advance the tab-open session to the given Date.now() reading. Credits only
 * observed forward wall-clock time up to TAB_MAX_GAP_MS; longer gaps (closed
 * tabs, suspended devices, offline periods) are never backfilled. Each credit
 * window is recorded as a device-key signed, hash-linked receipt. */
export async function heartbeatMarketplaceTab(nowMs = Date.now()) {
    const st = ensureMarketplaceState();
    if (!st.tab.active || st.tab.paused || !st.enabled)
        return { creditedMs: 0, earnedMicros: 0, skipped: true, reason: "tab is not actively earning" };
    if (currentVisibility() === "hidden") {
        st.tab.paused = true;
        st.tab.lastTickMs = Number(nowMs) || Date.now();
        save();
        return { creditedMs: 0, earnedMicros: 0, skipped: true, reason: "tab is hidden" };
    }
    const before = { ...st.tab };
    const acc = accrueTabTime(before, nowMs, { maxGapMs: TAB_MAX_GAP_MS, rateMicrosPerMs: TAB_MICROS_PER_MS });
    const next = acc.next;
    const tab = st.tab;
    tab.lastTickMs = next.lastTickMs;
    tab.tabOpenMs = next.tabOpenMs;
    tab.earnedMicros = next.earnedMicros;
    tab.ticks = next.ticks;
    tab.gapMissedMs = next.gapMissedMs;
    tab.lastGapMs = Number(acc.gapMs) || 0;
    tab.lastHeartbeatAt = Number(nowMs) || Date.now();
    if (acc.missed) {
        st.availability.chainError = "";
        save();
        notify({ type: "heartbeat-gap", gapMs: acc.gapMs, creditedMs: 0 });
        return { creditedMs: 0, earnedMicros: 0, gapMs: acc.gapMs, missed: true };
    }
    if (!acc.creditedMs) {
        save();
        return {
            creditedMs: 0, earnedMicros: 0, gapMs: acc.gapMs,
            clockBackwards: !!acc.clockBackwards, skipped: true,
        };
    }
    const fromMs = Number(before.lastTickMs);
    const toMs = Number(nowMs);
    let receipt = null;
    try {
        const { identity, nodeId, sign } = await currentSigner();
        const availability = st.availability;
        if (!availability.chainId)
            availability.chainId = randomId("avail", 12);
        receipt = await createAvailabilityReceipt({
            owner: identity.pub,
            nodeId,
            sessionId: availability.chainId,
            seq: (Number(availability.seq) || 0) + 1,
            fromMs,
            toMs,
            creditedMs: acc.creditedMs,
            roles: ["worker", ...(st.hardware.joined ? ["marketplace"] : [])],
            services: (st.services || []).map((s) => s && s.name).filter(Boolean).slice(0, 32),
            prev: availability.prev || "",
            issuedAt: toMs,
        }, sign, { maxGapMs: TAB_MAX_GAP_MS, rateMicrosPerMs: TAB_MICROS_PER_MS });
        availability.seq = receipt.seq;
        availability.prev = await hashText(availabilitySigningString(receipt));
        availability.receipts = [...(availability.receipts || []), receipt].slice(-512);
        availability.totalCreditedMs = (Number(availability.totalCreditedMs) || 0) + receipt.creditedMs;
        availability.totalEarnedMicros = (Number(availability.totalEarnedMicros) || 0) + receipt.earnedMicros;
        availability.lastReceiptAt = receipt.issuedAt;
        availability.chainError = "";
        st.error = "";
    }
    catch (e) {
        st.availability.chainError = e && e.message ? e.message : String(e);
        st.error = st.availability.chainError;
    }
    st.updatedAt = Date.now();
    save();
    notify({ type: "heartbeat", creditedMs: acc.creditedMs, earnedMicros: receipt ? receipt.earnedMicros : 0, receipt });
    return {
        creditedMs: acc.creditedMs,
        earnedMicros: receipt ? receipt.earnedMicros : 0,
        gapMs: acc.gapMs,
        receipt,
        error: receipt ? "" : st.availability.chainError,
    };
}
export const recordTabHeartbeat = heartbeatMarketplaceTab;
export const tabHeartbeat = heartbeatMarketplaceTab;

export async function verifyAvailabilityChainLocal(opts = {}) {
    const st = ensureMarketplaceState();
    const result = await verifyAvailabilityChain(st.availability.receipts || [], {
        verifySignature: verifyDeviceSignature,
        hashHex: hashText,
        now: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
        maxGapMs: TAB_MAX_GAP_MS,
        rateMicrosPerMs: TAB_MICROS_PER_MS,
    });
    st.availability.chainError = result.ok ? "" : result.error;
    st.availability.chainVerifiedAt = Date.now();
    save();
    return result;
}
export const verifyMarketplaceAvailability = verifyAvailabilityChainLocal;

/* ============================================================
 * WebGPU detection and compute (explicit CPU fallback)
 * ============================================================ */
export async function detectWebGPU(opts = {}) {
    const st = ensureMarketplaceState();
    let adapter;
    if (opts.adapter)
        adapter = normalizeWebGPUAdapter(opts.adapter);
    else {
        const gpu = typeof navigator !== "undefined" ? navigator.gpu : null;
        if (!gpu || typeof gpu.requestAdapter !== "function") {
            adapter = normalizeWebGPUAdapter({
                available: false,
                reason: "navigator.gpu is not available in this browser",
            });
        }
        else {
            try {
                const raw = await gpu.requestAdapter(opts.adapterOptions || { powerPreference: "high-performance" });
                if (!raw) {
                    adapter = normalizeWebGPUAdapter({ available: false, reason: "WebGPU requestAdapter returned no adapter" });
                }
                else {
                    let info = raw.info || {};
                    if ((!info || !Object.keys(info).length) && typeof raw.requestAdapterInfo === "function") {
                        try { info = (await raw.requestAdapterInfo()) || {}; } catch { info = {}; }
                    }
                    const features = raw.features ? Array.from(raw.features) : [];
                    const sourceLimits = raw.limits || {};
                    const limits = {};
                    for (const key of [
                        "maxBufferSize", "maxStorageBufferBindingSize", "maxUniformBufferBindingSize",
                        "maxComputeWorkgroupStorageSize", "maxComputeInvocationsPerWorkgroup",
                        "maxComputeWorkgroupSizeX", "maxComputeWorkgroupSizeY", "maxComputeWorkgroupSizeZ",
                        "maxComputeWorkgroupsPerDimension", "maxBindGroups", "maxTextureDimension2D", "maxTextureArrayLayers",
                    ]) {
                        if (sourceLimits[key] != null)
                            limits[key] = sourceLimits[key];
                    }
                    adapter = normalizeWebGPUAdapter({
                        available: true,
                        vendor: info.vendor || raw.vendor || "",
                        architecture: info.architecture || raw.architecture || "",
                        device: info.device || raw.device || "",
                        description: info.description || raw.description || "",
                        features,
                        limits,
                    });
                }
            }
            catch (e) {
                adapter = normalizeWebGPUAdapter({
                    available: false,
                    reason: "WebGPU adapter probe failed: " + (e && e.message ? e.message : String(e)),
                });
            }
        }
    }
    const selected = selectComputeBackend({ adapter });
    if (opts.persist !== false) {
        st.webgpu = {
            ...st.webgpu,
            adapter,
            summary: webgpuCapabilitySummary(adapter),
            selected,
            detectedAt: Date.now(),
            error: adapter.available ? "" : adapter.reason || "",
        };
        save();
        notify({ type: "webgpu", adapter, selected });
    }
    return { adapter, summary: webgpuCapabilitySummary(adapter), selected };
}

export function selectLocalComputeBackend(opts = {}) {
    const st = ensureMarketplaceState();
    const selected = selectComputeBackend({
        adapter: opts.adapter || st.webgpu.adapter,
        requiredFeatures: opts.requiredFeatures || [],
    });
    if (!opts.adapter) {
        st.webgpu.selected = selected;
        save();
    }
    return selected;
}

function cpuAdd(a, b) {
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++)
        out[i] = Math.fround(Number(a[i]) + Number(b[i]));
    return out;
}

async function webgpuAdd(a, b, workgroupSize) {
    const gpu = typeof navigator !== "undefined" ? navigator.gpu : null;
    if (!gpu || typeof gpu.requestAdapter !== "function")
        throw new Error("navigator.gpu is not available");
    const adapter = await gpu.requestAdapter();
    if (!adapter)
        throw new Error("WebGPU adapter is not available");
    const device = await adapter.requestDevice();
    const count = a.length;
    const byteLength = Math.max(4, count * 4);
    const maxWg = Number(adapter.limits?.maxComputeWorkgroupSizeX) || 256;
    const wg = Math.max(1, Math.min(workgroupSize, maxWg, 1024));
    const dispatchGroups = Math.ceil(count / wg);
    const shader = [
        "@group(0) @binding(0) var<storage, read> a: array<f32>;",
        "@group(0) @binding(1) var<storage, read> b: array<f32>;",
        "@group(0) @binding(2) var<storage, read_write> out: array<f32>;",
        "@compute @workgroup_size(" + wg + ") fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
        "  let i = gid.x;",
        "  if (i < " + count + "u) { out[i] = a[i] + b[i]; }",
        "}",
    ].join("\n");
    const aBuf = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const bBuf = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const outBuf = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readBuf = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
        const aData = new Float32Array(count);
        const bData = new Float32Array(count);
        for (let i = 0; i < count; i++) {
            aData[i] = Number(a[i]);
            bData[i] = Number(b[i]);
        }
        device.queue.writeBuffer(aBuf, 0, aData);
        device.queue.writeBuffer(bBuf, 0, bData);
        const module = device.createShaderModule({ code: shader });
        const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: aBuf } },
                { binding: 1, resource: { buffer: bBuf } },
                { binding: 2, resource: { buffer: outBuf } },
            ],
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(Math.max(1, dispatchGroups));
        pass.end();
        encoder.copyBufferToBuffer(outBuf, 0, readBuf, 0, byteLength);
        device.queue.submit([encoder.finish()]);
        await readBuf.mapAsync(GPUMapMode.READ);
        const mapped = new Float32Array(readBuf.getMappedRange().slice(0));
        readBuf.unmap();
        return mapped.slice(0, count);
    }
    finally {
        for (const buf of [aBuf, bBuf, outBuf, readBuf]) {
            try { buf.destroy(); } catch { /* ignore */ }
        }
        try { device.destroy(); } catch { /* ignore */ }
    }
}

/** Run an element-wise f32 addition job. Uses WebGPU when an adapter and the
 * requested features are available. If WebGPU is unavailable or the device
 * fails, falls back to CPU and reports `fallback: true` + an explicit reason. */
export async function runComputeJob(input = {}) {
    const st = ensureMarketplaceState();
    const a = Array.isArray(input.a) || ArrayBuffer.isView(input.a) ? Array.from(input.a, Number) : [];
    const length = a.length;
    let b;
    if (Array.isArray(input.b) || ArrayBuffer.isView(input.b)) {
        b = Array.from(input.b, Number);
        if (b.length !== length)
            throw new Error("compute inputs a and b must have the same length");
    }
    else {
        const addend = input.addend === undefined ? 0 : Number(input.addend);
        if (!Number.isFinite(addend))
            throw new Error("compute addend must be finite");
        b = new Array(length).fill(addend);
    }
    const plan = planWebGPUCompute({
        workItems: length,
        workgroupSize: input.workgroupSize ?? 64,
        maxWorkgroupsPerDimension: input.maxWorkgroupsPerDimension,
    });
    const selected = selectLocalComputeBackend({ requiredFeatures: input.requiredFeatures || [] });
    let backend = selected.backend;
    let fallback = !!selected.fallback;
    let reason = selected.reason || "";
    let output = null;
    const startedAt = Date.now();
    if (backend === "webgpu" && length > 0) {
        try {
            output = await webgpuAdd(a, b, plan.workgroupSize);
        }
        catch (e) {
            backend = "cpu-fallback";
            fallback = true;
            reason = "WebGPU compute failed: " + (e && e.message ? e.message : String(e));
            output = cpuAdd(a, b);
            st.webgpu.error = reason;
        }
    }
    else {
        if (backend === "webgpu")
            backend = "webgpu";
        output = cpuAdd(a, b);
    }
    const result = {
        backend,
        fallback,
        reason,
        workItems: length,
        workgroupSize: plan.workgroupSize,
        dispatchGroups: plan.dispatchGroups,
        result: Array.from(output || []),
        durationMs: Date.now() - startedAt,
        at: Date.now(),
    };
    st.compute.lastResult = result;
    st.compute.jobs = [{
        backend: result.backend, fallback: result.fallback, reason: result.reason,
        workItems: result.workItems, durationMs: result.durationMs, at: result.at,
    }, ...(st.compute.jobs || [])].slice(0, 20);
    st.updatedAt = Date.now();
    save();
    notify({ type: "compute", result });
    return result;
}
export const computeJob = runComputeJob;

/* ============================================================
 * Hardware capability probe + attestation
 * ============================================================ */
export function hardwareAccessSupport() {
    const nav = typeof navigator !== "undefined" ? navigator : {};
    return {
        bluetooth: !!(nav.bluetooth && (nav.bluetooth.requestDevice || nav.bluetooth.getAvailability)),
        gamepad: typeof nav.getGamepads === "function",
        hid: !!(nav.hid && (nav.hid.requestDevice || nav.hid.getDevices)),
        midi: typeof nav.requestMIDIAccess === "function" || !!(nav.midi && nav.midi.requestMIDIAccess),
        nfc: !!(nav.nfc && (nav.nfc.scan || nav.nfc.write)),
        serial: !!(nav.serial && (nav.serial.requestPort || nav.serial.getPorts)),
        usb: !!(nav.usb && (nav.usb.requestDevice || nav.usb.getDevices)),
        video: !!(nav.mediaDevices && (nav.mediaDevices.getUserMedia || nav.mediaDevices.enumerateDevices)),
        webxr: !!(nav.xr && nav.xr.requestSession),
    };
}

function defaultCapabilities(adapter, buses) {
    const caps = ["browser", "marketplace", "tab-open-earning", "hardware.join", "compute.cpu", "storage", "relay"];
    for (const bus of HARDWARE_BUSES) {
        if (buses[bus])
            caps.push("hardware." + bus);
    }
    if (adapter.available)
        caps.push("compute.webgpu");
    return caps;
}

function guessDeviceClass(host, nav) {
    const ua = String(nav.userAgent || "").toLowerCase();
    if (/ipad|tablet/.test(ua))
        return "tablet";
    if (/mobi|android|iphone/.test(ua))
        return "phone";
    if (Number(host.touch || nav.maxTouchPoints || 0) > 0)
        return "touch-device";
    return "desktop";
}

/** Normalize the local browser/device into attestation claims. This reports
 * what the browser exposes; it never invents unavailable hardware. */
export async function probeHardware(input = {}) {
    const st = ensureMarketplaceState();
    const host = input.host && typeof input.host === "object" ? input.host : await detectHostProfile().catch(() => ({}));
    const nav = typeof navigator !== "undefined" ? navigator : {};
    const liveBuses = hardwareAccessSupport();
    const buses = {};
    for (const bus of HARDWARE_BUSES)
        buses[bus] = input.buses && typeof input.buses === "object" && typeof input.buses[bus] === "boolean"
            ? input.buses[bus]
            : liveBuses[bus] === true;
    let adapter;
    if (input.webgpu !== undefined || input.adapter !== undefined)
        adapter = normalizeWebGPUAdapter(input.webgpu || input.adapter);
    else if (input.detectWebGPU === false)
        adapter = normalizeWebGPUAdapter(st.webgpu.adapter);
    else
        adapter = (await detectWebGPU({ persist: input.persistWebGPU !== false })).adapter;
    const webgl = input.webgl !== undefined
        ? input.webgl === true
        : !!(host.gpu && !/unavailable/i.test(String(host.gpu)));
    const claims = normalizeAttestationClaims({
        platform: input.platform ?? host.platform ?? "unknown",
        os: input.os ?? host.os ?? "linux",
        arch: input.arch ?? host.arch ?? "amd64",
        deviceClass: input.deviceClass ?? guessDeviceClass(host, nav),
        cpuCores: input.cpuCores ?? host.cores ?? nav.hardwareConcurrency ?? 2,
        memoryGb: input.memoryGb ?? host.memGb ?? nav.deviceMemory ?? 0,
        storageGb: input.storageGb ?? host.storageGb ?? 0,
        touchPoints: input.touchPoints ?? host.touch ?? nav.maxTouchPoints ?? 0,
        webgpu: adapter,
        webgl,
        buses,
        capabilities: input.capabilities ?? defaultCapabilities(adapter, buses),
    });
    return { claims, buses, webgpu: adapter, host };
}
export const detectHardwareProfile = probeHardware;

export function beginAttestation(opts = {}) {
    const st = ensureMarketplaceState();
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const nodeId = String(opts.nodeId || st.hardware.nodeId || st.tab.sessionId || "marketplace-node").trim().slice(0, 128);
    const challenge = createAttestationChallenge({
        nodeId,
        nonce: opts.nonce || randomId("att", 18),
        purpose: opts.purpose || "marketplace",
        issuedAt: nowMs,
        expiresAt: nowMs + 5 * 60 * 1000,
    });
    st.attestation.challenge = challenge;
    st.attestation.verified = false;
    st.attestation.error = "";
    save();
    notify({ type: "attestation-challenge", challenge });
    return challenge;
}

function evidenceVerifierForLocal(evidence) {
    if (evidence && evidence.kind === "device-key")
        return true;
    if (evidence && evidence.kind === "platform-authenticator")
        return typeof evidence.credentialId === "string" && evidence.credentialId.length >= 4;
    return false;
}

/** Sign an attestation for this device over a fresh nonce. The default
 * evidence level is `device-key` (proof of possession of this device key +
 * claim binding); platform/hardware evidence must be supplied explicitly. */
export async function attestHardware(opts = {}) {
    const st = ensureMarketplaceState();
    const { identity, sign, nodeId: signerNodeId } = await currentSigner();
    const nodeId = String(opts.nodeId || st.hardware.nodeId || signerNodeId || identity.id).slice(0, 128);
    let claims;
    if (opts.claims)
        claims = normalizeAttestationClaims(opts.claims);
    else if (st.hardware.profile)
        claims = normalizeAttestationClaims(st.hardware.profile);
    else
        claims = (await probeHardware(opts)).claims;
    let challenge = opts.challenge || null;
    if (challenge) {
        const challengeError = validateAttestationChallenge(challenge);
        if (challengeError)
            throw new Error(challengeError);
        if (challenge.nodeId !== nodeId)
            throw new Error("attestation challenge nodeId does not match");
    }
    else {
        challenge = beginAttestation({ nodeId, nonce: opts.nonce, purpose: opts.purpose, nowMs: opts.nowMs });
    }
    const evidence = normalizeAttestationEvidence(opts.evidence || { kind: "device-key" });
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const record = await createAttestationRecord({
        owner: identity.pub,
        nodeId,
        nonce: challenge.nonce,
        purpose: challenge.purpose,
        claims,
        evidence,
        issuedAt: nowMs,
        ttlMs: opts.ttlMs,
    }, sign);
    const verification = await verifyAttestation(record, {
        verifySignature: verifyDeviceSignature,
        verifyEvidence: opts.verifyEvidence || (async (ev) => evidenceVerifierForLocal(ev)),
        now: nowMs,
        challenge,
        expectedOwner: identity.pub,
        expectedNodeId: nodeId,
        requiredCapabilities: opts.requiredCapabilities || [],
        requireWebGPU: opts.requireWebGPU === true,
        pinnedKeys: opts.pinnedKeys,
    });
    if (!verification.ok) {
        st.attestation.error = verification.error || "attestation verification failed";
        st.attestation.verified = false;
        save();
        throw new Error(st.attestation.error);
    }
    const digest = await hashText(attestationSigningString(record));
    st.attestation.challenge = challenge;
    st.attestation.record = record;
    st.attestation.verified = true;
    st.attestation.verifiedAt = nowMs;
    st.attestation.error = "";
    st.hardware.profile = claims;
    st.hardware.attestationDigest = digest;
    const node = (S.nodes || []).find((n) => n && (n.id === st.hardware.nodeId || n.name === nodeId || n.id === nodeId));
    if (node) {
        node.labels = {
            ...(node.labels || {}),
            "lenslite.io/marketplace": "true",
            "lenslite.io/attested": "true",
            "lenslite.io/attestation-evidence": evidence.kind,
            "lenslite.io/webgpu": claims.webgpu.available ? "true" : "false",
            "lenslite.io/webgpu-tier": claims.webgpu.tier,
        };
        node.marketplace = {
            ...(node.marketplace || {}),
            attestationDigest: digest,
            attestationEvidence: evidence.kind,
            attestationVerifiedAt: nowMs,
            attestationExpiresAt: record.expiresAt,
            webgpu: claims.webgpu,
        };
    }
    st.updatedAt = Date.now();
    save();
    notify({ type: "attestation", record, digest, claims });
    return { ok: true, record, claims, digest, challenge, verification };
}

export async function verifyLocalAttestation(opts = {}) {
    const st = ensureMarketplaceState();
    const record = opts.record || st.attestation.record;
    if (!record)
        return { ok: false, error: "no attestation record to verify" };
    const result = await verifyAttestation(record, {
        verifySignature: verifyDeviceSignature,
        verifyEvidence: opts.verifyEvidence || (async (ev) => evidenceVerifierForLocal(ev)),
        now: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
        challenge: opts.challenge !== undefined ? opts.challenge : st.attestation.challenge,
        expectedOwner: opts.expectedOwner,
        expectedNodeId: opts.expectedNodeId,
        requiredCapabilities: opts.requiredCapabilities || [],
        requireWebGPU: opts.requireWebGPU === true,
        pinnedKeys: opts.pinnedKeys,
    });
    st.attestation.verified = result.ok;
    st.attestation.error = result.ok ? "" : result.error;
    st.attestation.verifiedAt = Date.now();
    save();
    return result;
}

/** Join any browser-exposed hardware to the cluster as a Ready node, attaching
 * WebGPU/bus claims and (by default) a fresh signed attestation digest. */
export async function joinHardware(input = {}) {
    const st = ensureMarketplaceState();
    const { identity, nodeId: signerNodeId } = await currentSigner();
    const probe = input.claims
        ? { claims: normalizeAttestationClaims(input.claims), buses: input.buses || {}, webgpu: normalizeWebGPUAdapter(input.claims.webgpu), host: input.host || {} }
        : await probeHardware(input);
    const claims = probe.claims;
    const adapter = claims.webgpu;
    const baseName = cleanNodeName(input.name || st.hardware.nodeName || ("browser-" + (signerNodeId || identity.id).replace(/[^a-z0-9-]+/gi, "-").slice(-12)), "browser-node");
    let nodeName = baseName;
    const nodeId = String(input.nodeId || st.hardware.nodeId || ("node-" + nodeName)).slice(0, 128);
    // Avoid colliding with an unrelated existing node name.
    if ((S.nodes || []).some((n) => n && n.name === nodeName && n.id !== nodeId))
        nodeName = (nodeName.slice(0, 40) + "-" + String((S.nodes || []).length + 1)).slice(0, 48);
    const cpuCores = Math.max(1, claims.cpuCores || 2);
    const memGi = Math.max(1, claims.memoryGb || 2);
    const storageGi = Math.max(1, claims.storageGb || 16);
    let ipHash = 0;
    for (const ch of String(identity.id || nodeId)) ipHash = (ipHash * 31 + ch.charCodeAt(0)) >>> 0;
    const internalIP = "10.42.250." + (1 + (ipHash % 240));
    const activeBuses = HARDWARE_BUSES.filter((b) => claims.buses[b] === true);
    const node = makeNode({
        id: nodeId,
        name: nodeName,
        roles: input.roles && input.roles.length ? input.roles : ["worker"],
        cpuCores,
        memGi,
        storageGi,
        os: claims.os,
        arch: claims.arch,
        internalIP,
        zone: "marketplace",
        region: "browser",
        instanceType: "lens.marketplace." + cpuCores + "x" + memGi,
        storageType: "browser",
        status: "Ready",
        createdAt: Date.now(),
        labels: {
            "lenslite.io/marketplace": "true",
            "lenslite.io/marketplace-hardware": "true",
            "lenslite.io/hardware-source": "browser",
            "lenslite.io/hardware-buses": activeBuses.join(",") || "none",
            "lenslite.io/webgpu": adapter.available ? "true" : "false",
            "lenslite.io/webgpu-tier": adapter.tier,
            "lenslite.io/webgpu-adapter": adapter.adapterId.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 63),
            "lenslite.io/device-class": claims.deviceClass,
            "lenslite.io/attested": "false",
            ...(input.labels && typeof input.labels === "object" ? input.labels : {}),
        },
    });
    node.capacity["lenslite.io/webgpu"] = adapter.available ? "1" : "0";
    node.allocatable["lenslite.io/webgpu"] = adapter.available ? "1" : "0";
    node.marketplace = {
        hardwareId: identity.id,
        source: "browser",
        claims,
        buses: probe.buses,
        joinedAt: Date.now(),
        webgpu: adapter,
    };
    const existing = (S.nodes || []).findIndex((n) => n && (n.id === nodeId || n.name === nodeName));
    if (existing >= 0)
        S.nodes = S.nodes.map((n, i) => (i === existing ? node : n));
    else
        S.nodes = [...(S.nodes || []), node];
    st.hardware = {
        ...st.hardware,
        profile: claims,
        joined: true,
        nodeName,
        nodeId,
        joinedAt: Date.now(),
        buses: { ...probe.buses },
    };
    st.nodeId = st.nodeId || signerNodeId || identity.id;
    let attestationResult = null;
    let attestationError = "";
    if (input.attest !== false) {
        try {
            attestationResult = await attestHardware({
                nodeId,
                claims,
                evidence: input.evidence,
                ttlMs: input.ttlMs,
                verifyEvidence: input.verifyEvidence,
                requireWebGPU: input.requireWebGPU,
            });
        }
        catch (e) {
            attestationError = e && e.message ? e.message : String(e);
            st.attestation.error = attestationError;
        }
    }
    st.updatedAt = Date.now();
    save();
    notify({ type: "hardware-joined", node, claims, attestation: attestationResult });
    return {
        node,
        claims,
        buses: probe.buses,
        webgpu: adapter,
        attestation: attestationResult,
        attestationError,
    };
}

/* ============================================================
 * Signed service catalog + hosting
 * ============================================================ */
export function ensureLocalMailboxAddress(identityOrNodeId) {
    const st = ensureMarketplaceState();
    const nodeKey = String(identityOrNodeId || st.nodeId || "node");
    let address;
    try {
        address = mailboxAddress(nodeKey, "inbox");
    }
    catch {
        address = mailboxAddress("node", "inbox");
    }
    if (!st.mail.addresses.includes(address))
        st.mail.addresses = [...st.mail.addresses, address].slice(0, 16);
    return address;
}

async function publishRecordBestEffort(record) {
    let published = false;
    let error = "";
    try {
        if (typeof transport.publish === "function") {
            await transport.publish(record);
            published = true;
        }
        else if (typeof transport.publishService === "function" && record.kind === "service") {
            await transport.publishService(record);
            published = true;
        }
        else if (typeof transport.publishMail === "function" && record.kind === "mail") {
            await transport.publishMail(record);
            published = true;
        }
    }
    catch (e) {
        error = e && e.message ? e.message : String(e);
    }
    try {
        if (typeof transport.broadcastFrame === "function")
            await transport.broadcastFrame(record);
    }
    catch { /* best effort gossip */ }
    return { published, error };
}

function upsertLocalService(record) {
    const st = ensureMarketplaceState();
    const rest = (st.services || []).filter((s) => !(s && s.owner === record.owner && s.name === record.name));
    st.services = [...rest, record].slice(-64);
    return record;
}

/** Build, sign and remember a marketplace service record for any supported
 * service kind (website, email, phone, database, compute, storage, relay). */
export async function publishMarketplaceService(input = {}) {
    const st = ensureMarketplaceState();
    const { identity, nodeId, sign } = await currentSigner();
    let attestationDigest = input.attestationDigest;
    if (attestationDigest === undefined) {
        if (st.hardware.attestationDigest)
            attestationDigest = st.hardware.attestationDigest;
        else if (st.attestation.record && st.attestation.verified)
            attestationDigest = await hashText(attestationSigningString(st.attestation.record));
    }
    const recordInput = {
        owner: identity.pub,
        nodeId: input.nodeId || st.hardware.nodeId || nodeId || identity.id,
        serviceKind: input.serviceKind,
        name: input.name,
        title: input.title,
        protocol: input.protocol,
        hostnames: input.hostnames,
        pricing: input.pricing,
        capabilities: input.capabilities,
        webgpu: input.webgpu !== undefined ? normalizeWebGPUAdapter(input.webgpu) : st.webgpu.adapter,
        issuedAt: Number.isFinite(Number(input.issuedAt)) ? Number(input.issuedAt) : Date.now(),
        ttlMs: input.ttlMs,
        expiresAt: input.expiresAt,
    };
    if (input.mailDomain !== undefined) recordInput.mailDomain = input.mailDomain;
    if (input.mailbox !== undefined) recordInput.mailbox = input.mailbox;
    if (input.phoneNumber !== undefined) recordInput.phoneNumber = input.phoneNumber;
    if (attestationDigest !== undefined && attestationDigest !== null && attestationDigest !== "")
        recordInput.attestationDigest = attestationDigest;
    const record = await createServiceRecord(recordInput, sign);
    const checked = await verifyServiceRecord(record, { verifySignature: verifyDeviceSignature, now: Date.now() });
    if (!checked.ok)
        throw new Error(checked.error || "service record verification failed");
    upsertLocalService(record);
    st.updatedAt = Date.now();
    save();
    const published = await publishRecordBestEffort(record);
    notify({ type: "service", record, ...published });
    return record;
}

/* ---------------- Website hosting via Gateway API ---------------- */
function serviceNameFor(siteName, namespace) {
    const ns = namespace || "default";
    if (!Array.isArray(S.namespaces))
        S.namespaces = ["default"];
    if (!S.namespaces.includes(ns))
        S.namespaces = [...S.namespaces, ns];
}

function ensureMarketplaceGateway(namespace) {
    ensureGatewayDefaults();
    const gwName = "marketplace-gateway";
    let gw = (S.gateways || []).find((g) => g && g.ns === namespace && g.name === gwName);
    if (!gw) {
        gw = normalizeGateway({
            metadata: { name: gwName, namespace, labels: { "lenslite.io/marketplace": "true" } },
            spec: {
                gatewayClassName: CILIUM_GATEWAY_CLASS,
                listeners: [{ name: "http", port: 80, protocol: "HTTP", allowedRoutes: { namespaces: { from: "Same" } } }],
            },
        });
        S.gateways = [...(S.gateways || []), gw];
    }
    return gw;
}

function upsertWebsiteWorkload(namespace, serviceName) {
    const depId = "mp-dep-" + namespace + "-" + serviceName;
    const podId = "mp-pod-" + namespace + "-" + serviceName + "-1";
    const svcId = "mp-svc-" + namespace + "-" + serviceName;
    const existingSvc = (S.services || []).find((s) => s && s.ns === namespace && s.name === serviceName);
    if (existingSvc && !(existingSvc.labels && existingSvc.labels["lenslite.io/marketplace"] === "marketplace")) {
        // A non-marketplace service with the same name wins; never overwrite it.
        throw new Error("service " + namespace + "/" + serviceName + " already exists");
    }
    const nodeName = (S.nodes || []).find((n) => n && n.status === "Ready")?.name || "lens-control-1";
    const deployment = {
        id: depId,
        ns: namespace,
        name: serviceName,
        replicas: 1,
        image: "marketplace/static-site:1",
        labels: { "lenslite.io/marketplace": "marketplace", "lenslite.io/marketplace-website": "true" },
        createdAt: existingSvc?.createdAt || Date.now(),
    };
    const pod = {
        id: podId, depId, ns: namespace, name: serviceName + "-mp-1",
        status: "Running", ready: true, port: 8080, ip: "10.43.250.10", nodeName,
        image: deployment.image,
        labels: { ...deployment.labels },
        createdAt: Date.now(),
    };
    const service = {
        id: svcId, ns: namespace, name: serviceName, depId, depName: serviceName,
        port: 8080, targetPort: 8080, clusterIP: "10.43.250.10",
        labels: { ...deployment.labels },
        createdAt: existingSvc?.createdAt || Date.now(),
    };
    S.deployments = [...(S.deployments || []).filter((d) => !(d && d.id === depId)), deployment];
    S.pods = [...(S.pods || []).filter((p) => !(p && p.id === podId)), pod];
    S.services = [...(S.services || []).filter((s) => !(s && s.id === svcId)), service];
    return { deployment, pod, service };
}

/** Host a static website through Gateway API: registers a synthetic Service/
 * Deployment/Pod backend, a Gateway listener and an HTTPRoute, and serves the
 * files through the gateway internal-backend hook. */
export async function hostWebsite(input = {}) {
    const st = ensureMarketplaceState();
    const siteName = cleanServiceName(input.name || input.site || "site", "site", 32);
    const namespace = String(input.namespace || S.ns || "default").trim().toLowerCase() || "default";
    if (!/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace))
        throw new Error("website namespace is invalid");
    const serviceName = cleanServiceName(input.serviceName || ("site-" + siteName), "site-" + siteName, 48);
    const hostnames = (Array.isArray(input.hostnames) ? input.hostnames : (input.hostname ? [input.hostname] : []))
        .map((h) => normalizeHostname(h));
    if (!hostnames.length)
        throw new Error("website hosting requires at least one hostname");
    const files = normalizeWebsiteFiles(input.files);
    serviceNameFor(siteName, namespace);
    const workload = upsertWebsiteWorkload(namespace, serviceName);
    const gateway = ensureMarketplaceGateway(namespace);
    const routeName = ("mp-" + serviceName).slice(0, 63).replace(/-+$/g, "");
    let route = (S.httpRoutes || []).find((r) => r && r.ns === namespace && r.name === routeName);
    const routeObj = normalizeHttpRoute({
        id: route?.id,
        metadata: { name: routeName, namespace, labels: { "lenslite.io/marketplace": "true", "lenslite.io/marketplace-website": "true" } },
        spec: {
            parentRefs: [{ name: gateway.name, namespace: gateway.ns }],
            hostnames,
            rules: [{
                matches: [{ path: { type: "PathPrefix", value: "/" } }],
                backendRefs: [{ name: serviceName, port: workload.service.port }],
            }],
        },
    });
    S.httpRoutes = route ? S.httpRoutes.map((r) => (r === route ? routeObj : r)) : [...(S.httpRoutes || []), routeObj];
    reconcileGateways();
    const existing = (st.websites || []).find((w) => w && w.namespace === namespace && w.serviceName === serviceName);
    const record = existing ? { ...existing, name: siteName, hostnames, files, updatedAt: Date.now() } : {
        name: siteName, namespace, serviceName, gatewayName: gateway.name, routeName,
        hostnames, files, createdAt: Date.now(), updatedAt: Date.now(),
    };
    st.websites = existing
        ? st.websites.map((w) => (w === existing ? record : w))
        : [...(st.websites || []), record].slice(-32);
    st.updatedAt = Date.now();
    save();
    let serviceRecord = null;
    try {
        serviceRecord = await publishMarketplaceService({
            serviceKind: "website",
            name: serviceName,
            title: input.title || siteName + " website",
            protocol: "http",
            hostnames,
            pricing: input.pricing,
            capabilities: input.capabilities,
            webgpu: input.webgpu,
        });
    }
    catch (e) {
        st.error = e && e.message ? e.message : String(e);
    }
    record.service = serviceRecord;
    notify({ type: "website", website: record, route: routeObj, gateway });
    return record;
}

export async function removeWebsite(nameOrService, namespace = S.ns || "default") {
    const st = ensureMarketplaceState();
    const site = (st.websites || []).find((w) => w && w.namespace === namespace && (w.name === nameOrService || w.serviceName === nameOrService));
    if (!site)
        return false;
    st.websites = st.websites.filter((w) => w !== site);
    S.httpRoutes = (S.httpRoutes || []).filter((r) => !(r && r.ns === site.namespace && r.name === site.routeName));
    S.services = (S.services || []).filter((s) => !(s && s.ns === site.namespace && s.name === site.serviceName));
    S.deployments = (S.deployments || []).filter((d) => !(d && d.ns === site.namespace && d.name === site.serviceName));
    S.pods = (S.pods || []).filter((p) => !(p && p.ns === site.namespace && p.name === site.serviceName + "-mp-1"));
    reconcileGateways();
    save();
    notify({ type: "website-removed", website: site });
    return true;
}

function decodePathSegment(value) {
    try { return decodeURIComponent(value); } catch { return null; }
}

/** Internal gateway backend hook: serves registered marketplace websites. */
export async function marketplaceInternalFetch(svcPath, opts = {}, decision) {
    const raw = String(svcPath || "");
    const queryAt = raw.indexOf("?");
    const pathname = queryAt >= 0 ? raw.slice(0, queryAt) : raw;
    const query = queryAt >= 0 ? raw.slice(queryAt) : "";
    const match = /^\/__svc\/([^/]+)\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!match)
        return null;
    const ns = decodePathSegment(match[1]);
    const name = decodePathSegment(match[2]);
    if (!ns || !name)
        return null;
    const st = ensureMarketplaceState();
    const website = (st.websites || []).find((w) => w && w.namespace === ns && w.serviceName === name);
    if (!website)
        return null;
    const requestPath = ((match[3] || "/") + query) || "/";
    const method = opts.method || (decision?.kind === "grpc" ? "POST" : "GET");
    const response = resolveWebsiteRequest(website, { method, path: requestPath });
    return {
        status: response.status,
        headers: { ...(response.headers || {}), "x-lenslite-marketplace": "website" },
        body: response.body,
        bytes: encoder.encode(response.body || ""),
        file: response.file,
    };
}
setGatewayInternalHandler(marketplaceInternalFetch);
export function registerMarketplaceGatewayHandler() {
    setGatewayInternalHandler(marketplaceInternalFetch);
}

export function resolveMarketplaceRequest(req = {}) {
    return resolveGatewayRequest(req);
}
export async function dispatchMarketplaceRequest(req = {}, opts = {}) {
    registerMarketplaceGatewayHandler();
    return await dispatchGatewayRequest(req, opts);
}

/* ---------------- Email hosting (.mail.mesh store-and-forward) ---------------- */
function isLocalMailAddress(address) {
    const st = ensureMarketplaceState();
    try {
        const normalized = normalizeMailAddress(address);
        return (st.mail.addresses || []).includes(normalized);
    }
    catch {
        return false;
    }
}

export async function hostEmail(input = {}) {
    const st = ensureMarketplaceState();
    const { identity, nodeId } = await currentSigner();
    let address;
    if (input.mailbox) {
        address = normalizeMailAddress(input.mailbox);
    }
    else if (input.address) {
        address = normalizeMailAddress(input.address);
    }
    else {
        let parsedLocal = "";
        if (input.from) {
            try { parsedLocal = parseMailAddress(input.from).local; }
            catch { parsedLocal = ""; }
        }
        address = mailboxAddress(nodeId || identity.id, input.localPart || parsedLocal || "inbox");
    }
    const parsed = parseMailAddress(address);
    if (!st.mail.addresses.includes(parsed.address))
        st.mail.addresses = [...st.mail.addresses, parsed.address].slice(0, 16);
    const fallbackName = "mail-" + cleanServiceName(parsed.local, "inbox", 32);
    const record = await publishMarketplaceService({
        serviceKind: "email",
        name: input.name || fallbackName,
        title: input.title || parsed.address,
        protocol: "mail-store-and-forward",
        hostnames: input.hostnames || [],
        mailDomain: parsed.domain,
        mailbox: parsed.address,
        pricing: input.pricing,
        capabilities: input.capabilities || ["mail.receive", "mail.send"],
        webgpu: input.webgpu,
    });
    st.mail.error = "";
    save();
    notify({ type: "mailbox", address: parsed.address, service: record });
    return { address: parsed.address, mailbox: parsed.address, local: parsed.local, domain: parsed.domain, service: record };
}

export async function sendMailMessage(input = {}) {
    const st = ensureMarketplaceState();
    const { identity, nodeId, sign } = await currentSigner();
    if (!st.mail.addresses.length)
        ensureLocalMailboxAddress(nodeId || identity.id);
    const from = input.from ? normalizeMailAddress(input.from) : st.mail.addresses[0];
    const to = normalizeMailAddress(input.to);
    const message = await createMailMessage({
        id: input.id || randomId("mail", 12),
        from,
        to,
        subject: input.subject || "",
        body: input.body || "",
        sentAt: Number.isFinite(Number(input.sentAt)) ? Number(input.sentAt) : Date.now(),
        owner: identity.pub,
        inReplyTo: input.inReplyTo,
    }, sign);
    const verified = await verifyMailMessage(message, { verifySignature: verifyDeviceSignature, now: Date.now() });
    if (!verified.ok)
        throw new Error(verified.error || "mail message verification failed");
    st.mail.sent = [message, ...(st.mail.sent || []).filter((m) => m && m.id !== message.id)].slice(0, 200);
    let deliveredLocally = false;
    if (isLocalMailAddress(to)) {
        const delivered = await deliverMailMessage(message, { expectedRecipient: to });
        deliveredLocally = delivered.ok && delivered.delivered === true;
        if (!delivered.ok)
            throw new Error(delivered.error || "local mail delivery failed");
    }
    else {
        await publishRecordBestEffort(message);
    }
    st.updatedAt = Date.now();
    save();
    notify({ type: "mail-sent", message, deliveredLocally });
    return { message, deliveredLocally };
}

export async function deliverMailMessage(message, opts = {}) {
    const st = ensureMarketplaceState();
    const verified = await verifyMailMessage(message, {
        verifySignature: verifyDeviceSignature,
        now: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
        expectedRecipient: opts.expectedRecipient,
        expectedOwner: opts.expectedOwner,
    });
    if (!verified.ok)
        return { ok: false, error: verified.error || "mail verification failed" };
    const recipient = normalizeMailAddress(message.to);
    if (!isLocalMailAddress(recipient))
        return { ok: true, delivered: false, reason: "recipient mailbox is not hosted on this node", message };
    const existing = (st.mail.inbox || []).find((m) => m && m.id === message.id);
    if (existing)
        return { ok: true, delivered: true, duplicate: true, message: existing };
    st.mail.inbox = [message, ...(st.mail.inbox || [])].slice(0, 200);
    st.mail.error = "";
    st.updatedAt = Date.now();
    save();
    notify({ type: "mail-received", message });
    return { ok: true, delivered: true, duplicate: false, message };
}
export const receiveMailMessage = deliverMailMessage;

export async function verifyMailbox(opts = {}) {
    const st = ensureMarketplaceState();
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const results = [];
    for (const box of ["inbox", "sent"]) {
        for (const message of st.mail[box] || []) {
            const checked = await verifyMailMessage(message, {
                verifySignature: verifyDeviceSignature,
                now: nowMs,
                expectedRecipient: box === "inbox" && isLocalMailAddress(message?.to) ? message.to : undefined,
            });
            if (!checked.ok)
                results.push({ box, id: message?.id || "", error: checked.error });
        }
    }
    st.mail.error = results.length ? results[0].error : "";
    save();
    return { ok: results.length === 0, errors: results, inbox: (st.mail.inbox || []).length, sent: (st.mail.sent || []).length };
}

/* ---------------- Phone hosting through mesh telephony ---------------- */
export async function hostPhone(input = {}) {
    const st = ensureMarketplaceState();
    const allocate = typeof input.allocate === "function" ? input.allocate : allocatePhoneNumber;
    const allocated = await allocate({
        number: input.number,
        capabilities: input.capabilities,
        ttl: input.ttl,
        routes: input.routes,
        publish: input.publish,
    });
    const number = allocated && allocated.number ? allocated.number : allocated && allocated.allocation ? allocated.allocation.number : "";
    if (!number)
        throw new Error("telephony provider did not allocate a phone number");
    const tail = cleanServiceName(number.replace(/^\+/, "").slice(-4), "line", 12);
    const record = await publishMarketplaceService({
        serviceKind: "phone",
        name: input.name || ("phone-" + tail),
        title: input.title || number,
        protocol: "mesh-telephony",
        hostnames: input.hostnames || [],
        phoneNumber: number,
        pricing: input.pricing,
        capabilities: input.serviceCapabilities || ["voice", "sms"],
        webgpu: input.webgpu,
    });
    st.updatedAt = Date.now();
    save();
    notify({ type: "phone", number, allocation: allocated, service: record });
    return { number, allocation: allocated, allocationRecord: allocated.record || null, service: record };
}

/* ---------------- Hosted document DBMS (docdb+v1) ---------------- */
function findDatabaseEntry(id) {
    const st = ensureMarketplaceState();
    const key = String(id == null ? "" : id).trim();
    if (!key)
        return null;
    return (st.databases || []).find((entry) => entry && (entry.name === key || entry.serviceName === key)) || null;
}

export async function hostDatabase(input = {}) {
    const st = ensureMarketplaceState();
    const name = cleanServiceName(input.name || "main", "db", 40);
    let entry = findDatabaseEntry(name);
    if (!entry) {
        entry = {
            name,
            serviceName: cleanServiceName(input.serviceName || ("db-" + name), "db-" + name, 48),
            state: createDatabaseState(name),
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        st.databases = [...(st.databases || []), entry].slice(-32);
    }
    const record = await publishMarketplaceService({
        serviceKind: "database",
        name: entry.serviceName,
        title: input.title || "Hosted database " + name,
        protocol: "docdb+v1",
        hostnames: input.hostnames || [],
        pricing: input.pricing || { token: "MESH", unit: "month", priceMicros: 0 },
        capabilities: input.capabilities || ["db.document", "db.query"],
        webgpu: input.webgpu,
    });
    entry.service = record;
    entry.updatedAt = Date.now();
    st.updatedAt = Date.now();
    save();
    notify({ type: "database", database: entry, service: record });
    return { name: entry.name, serviceName: entry.serviceName, state: clone(entry.state), service: record };
}

export function databaseState(id) {
    const entry = findDatabaseEntry(id);
    return entry ? clone(entry.state) : null;
}

export function databasePutDoc(id, collection, docId, doc) {
    const entry = findDatabaseEntry(id);
    if (!entry)
        throw new Error("hosted database not found: " + id);
    entry.state = databasePut(entry.state, collection, docId, doc, Date.now());
    entry.updatedAt = Date.now();
    ensureMarketplaceState().updatedAt = Date.now();
    save();
    notify({ type: "database-write", database: entry.name, collection });
    return databaseGet(entry.state, collection, docId);
}

export function databaseGetDoc(id, collection, docId) {
    const entry = findDatabaseEntry(id);
    return entry ? databaseGet(entry.state, collection, docId) : null;
}

export function databaseDeleteDoc(id, collection, docId) {
    const entry = findDatabaseEntry(id);
    if (!entry)
        throw new Error("hosted database not found: " + id);
    const result = databaseDelete(entry.state, collection, docId, Date.now());
    if (!result.deleted)
        return false;
    entry.state = result.state;
    entry.updatedAt = Date.now();
    save();
    notify({ type: "database-delete", database: entry.name, collection, docId });
    return true;
}

export function queryDatabase(id, query = {}) {
    const entry = findDatabaseEntry(id);
    if (!entry)
        return [];
    return databaseQuery(entry.state, query);
}

export function databaseStatsFor(id) {
    const entry = findDatabaseEntry(id);
    return entry ? databaseStats(entry.state) : { collections: {}, documents: 0, collectionCount: 0, ops: 0 };
}

/* ============================================================
 * Peer records, relay frames and refresh
 * ============================================================ */
export async function handleMarketplacePeerFrame(ev) {
    const raw = ev && typeof ev === "object" ? (ev.frame !== undefined ? ev.frame : ev) : null;
    if (!raw || typeof raw !== "object")
        return { ok: false, error: "empty marketplace frame" };
    const frame = raw.kind === "marketplace" && raw.record && typeof raw.record === "object" ? raw.record : raw;
    const st = ensureMarketplaceState();
    const nowMs = Number.isFinite(Number(ev?.now)) ? Number(ev.now) : Date.now();
    try {
        if (frame.kind === "mail") {
            return await deliverMailMessage(frame, { now: nowMs, expectedRecipient: frame.to });
        }
        if (frame.kind === "service") {
            const checked = await verifyServiceRecord(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
            if (!checked.ok)
                return { ok: false, error: checked.error };
            const rest = (st.peerServices || []).filter((s) => !(s && s.owner === frame.owner && s.name === frame.name));
            st.peerServices = [frame, ...rest].slice(0, 128);
            st.updatedAt = Date.now();
            save();
            notify({ type: "peer-service", record: frame, from: ev?.from || "" });
            return { ok: true, service: frame };
        }
        if (frame.kind === "attestation") {
            const checked = await verifyAttestation(frame, {
                verifySignature: verifyDeviceSignature,
                now: nowMs,
                expectedOwner: ev?.expectedOwner,
                expectedNodeId: ev?.expectedNodeId,
                pinnedKeys: ev?.pinnedKeys,
                verifyEvidence: ev?.verifyEvidence,
            });
            if (!checked.ok)
                return { ok: false, error: checked.error };
            const rest = (st.peerAttestations || []).filter((a) => !(a && a.owner === frame.owner && a.nodeId === frame.nodeId));
            st.peerAttestations = [frame, ...rest].slice(0, 64);
            st.updatedAt = Date.now();
            save();
            notify({ type: "peer-attestation", record: frame, from: ev?.from || "" });
            return { ok: true, attestation: frame };
        }
        if (frame.kind === "availability") {
            const checked = await verifyAvailabilityReceipt(frame, {
                verifySignature: verifyDeviceSignature,
                hashHex: hashText,
                now: nowMs,
                expectedOwner: ev?.expectedOwner,
                expectedNodeId: ev?.expectedNodeId,
            });
            if (!checked.ok)
                return { ok: false, error: checked.error };
            const rest = (st.peerAvailability || []).filter((a) => !(a && a.owner === frame.owner && a.sessionId === frame.sessionId && a.seq === frame.seq));
            st.peerAvailability = [frame, ...rest].slice(0, 64);
            st.updatedAt = Date.now();
            save();
            notify({ type: "peer-availability", record: frame, from: ev?.from || "" });
            return { ok: true, availability: frame };
        }
        return { ok: false, error: "unsupported marketplace frame" };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}

export async function refreshMarketplaceRecords(opts = {}) {
    const st = ensureMarketplaceState();
    if (typeof transport.query !== "function")
        return { ok: false, error: "marketplace transport is not available", services: 0 };
    const res = await transport.query({ kind: opts.kind, limit: opts.limit || 64 });
    const records = [];
    if (Array.isArray(res?.records))
        records.push(...res.records);
    if (Array.isArray(res?.services))
        records.push(...res.services);
    if (Array.isArray(res?.attestations))
        records.push(...res.attestations);
    if (Array.isArray(res?.mail))
        records.push(...res.mail);
    let accepted = 0;
    for (const record of records) {
        const checked = await handleMarketplacePeerFrame({ frame: record, now: opts.now });
        if (checked && checked.ok)
            accepted += 1;
    }
    st.updatedAt = Date.now();
    save();
    return { ok: true, records: records.length, accepted, services: (st.peerServices || []).length };
}

export async function publishMarketplaceRecord(record) {
    const result = await publishRecordBestEffort(record);
    return result;
}

/* ============================================================
 * Initialization / lifecycle / summary
 * ============================================================ */
export async function initMarketplace(opts = {}) {
    if (initPromise && !opts.force)
        return initPromise;
    initPromise = (async () => {
        initialized = true;
        const st = ensureMarketplaceState();
        installTabListeners();
        registerMarketplaceGatewayHandler();
        try {
            const identity = await getOrCreateIdentity();
            st.owner = identity.pub;
            if (!st.nodeId)
                st.nodeId = String(S.mesh?.nodeId || S.device?.id || identity.id || "").trim();
            if (st.enabled && !st.tab.active)
                startMarketplaceTab();
            if (opts.detectWebGPU !== false)
                await detectWebGPU().catch(() => null);
            save();
        }
        catch (e) {
            st.error = e && e.message ? e.message : String(e);
            save();
        }
        return st;
    })();
    initPromise.catch(() => { initPromise = null; });
    return initPromise;
}

export function stopMarketplace() {
    stopMarketplaceTab();
    initialized = false;
    initPromise = null;
}

export function resetMarketplaceForTests() {
    stopMarketplaceTab();
    initPromise = null;
    initialized = false;
    S.marketplace = emptyMarketplaceState();
}

export function marketplaceSummary() {
    const st = ensureMarketplaceState();
    const nowMs = Date.now();
    return {
        enabled: st.enabled !== false,
        tabActive: !!st.tab.active,
        tabOpenMs: Number(st.tab.tabOpenMs) || 0,
        tabEarnedMicros: Number(st.tab.earnedMicros) || 0,
        tabEarned: Number(st.availability.totalEarnedMicros) || 0,
        receipts: (st.availability.receipts || []).length,
        availabilityVerified: !st.availability.chainError,
        hardwareJoined: !!st.hardware.joined,
        nodeName: st.hardware.nodeName || "",
        webgpuAvailable: !!st.webgpu.adapter?.available,
        webgpuTier: st.webgpu.adapter?.tier || "none",
        attested: !!st.attestation.verified,
        attestationEvidence: st.attestation.record?.evidence?.kind || "",
        services: (st.services || []).length,
        peerServices: (st.peerServices || []).length,
        websites: (st.websites || []).length,
        mailboxes: (st.mail.addresses || []).length,
        inbox: (st.mail.inbox || []).length,
        databases: (st.databases || []).length,
        updatedAt: st.updatedAt || 0,
        at: nowMs,
    };
}

/* Re-export service catalog metadata for the UI without importing core there. */
export { SERVICE_KINDS, SERVICE_KIND_IDS, HARDWARE_BUSES };
