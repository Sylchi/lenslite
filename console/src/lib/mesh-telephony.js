/* Browser-side mesh telephony wrapper.
 *
 * Pure numbering, signed-record validation, call state and budget math live in
 * mesh-telephony-core.js. This module wires the resolver to Vision's device
 * identity and to the optional gateway telephony role through callbacks that
 * tor-mesh.js registers (avoiding an import cycle with runtime/store).
 *
 * PSTN numbers remain a distinct namespace from mesh-native identities:
 * "+<digits>" is E.164, while mesh calls use "mesh:<nodeId>". Upstream carrier
 * credentials are never handled here; the browser only sees signed number
 * records, allocations and signaling.
 */
import { S, save } from "./store";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature } from "./push";
import {
    MeshTelephonyResolver,
    MeshDnsCache,
    createNumberRecord,
    normalizeE164,
    normalizeProviderId,
    classifyCallTarget,
    createCallId,
    validateCallSignal,
    signCallSignal,
    verifyCallSignal,
    verifyNumberRecord,
    MAX_TEL_RECORD_TTL,
} from "./mesh-telephony-core";

let recordLookup = null;
let resolver = null;
let transport = {};
const frameHandlers = new Set();

export function setMeshTelephonyRecordLookup(fn) {
    recordLookup = typeof fn === "function" ? fn : null;
    if (resolver)
        resolver.lookupRecords = lookupRecords;
}

export function setMeshTelephonyTransport(next) {
    transport = { ...transport, ...(next || {}) };
}

function requireTransport(name) {
    const fn = transport[name];
    if (typeof fn !== "function")
        throw new Error("mesh telephony transport is not available");
    return fn;
}

async function lookupRecords(host, opts) {
    if (!recordLookup)
        return [];
    const result = await recordLookup(host, opts);
    if (Array.isArray(result))
        return result;
    if (result && Array.isArray(result.records))
        return result.records;
    return [];
}

async function lookupProvider(providerId, opts) {
    if (!recordLookup)
        return null;
    const result = await recordLookup(providerId + ".provider.tel.mesh", opts);
    if (Array.isArray(result))
        return result[0] || null;
    if (result && Array.isArray(result.records))
        return result.records[0] || null;
    return result && result.record ? result.record : result || null;
}

export function createMeshTelephonyResolver(opts = {}) {
    return new MeshTelephonyResolver({
        verifySignature: verifyDeviceSignature,
        lookupRecords: opts.lookupRecords || lookupRecords,
        lookupProvider: opts.lookupProvider || lookupProvider,
        cache: opts.cache || new MeshDnsCache(),
        pinnedKeys: opts.pinnedKeys || {},
        pinnedProviderKeys: opts.pinnedProviderKeys || {},
        clock: opts.clock,
    });
}

export function getMeshTelephonyResolver() {
    if (!resolver)
        resolver = createMeshTelephonyResolver();
    return resolver;
}

export function resetMeshTelephonyResolver() {
    resolver = null;
}

export function clearMeshTelephonyCache() {
    if (resolver)
        resolver.cache.clear();
}

export async function resolvePhoneNumber(input, opts = {}) {
    return await getMeshTelephonyResolver().resolveNumber(input, opts);
}

export async function resolveTelephonyProvider(providerId, opts = {}) {
    return await getMeshTelephonyResolver().resolveProvider(providerId, opts);
}

export async function telephonyProviderInfo() {
    return await requireTransport("info")();
}

export async function allocatePhoneNumber(input = {}) {
    const identity = await getOrCreateIdentity();
    const nodeId = S.mesh.nodeId || S.device?.id || identity.id;
    const capabilities = input.capabilities;
    const res = await requireTransport("allocate")({ number: input.number, capabilities });
    if (!res || !res.allocation)
        throw new Error("telephony provider did not return an allocation");
    const allocation = res.allocation;
    const issuedAt = Date.now();
    const remainingSec = Math.max(60, Math.floor((allocation.expiresAt - issuedAt) / 1000));
    const ttl = Math.min(MAX_TEL_RECORD_TTL, Math.min(remainingSec, Number(input.ttl) || 3600));
    const routes = Array.isArray(input.routes) && input.routes.length ? input.routes : [{ nodeId }];
    const record = await createNumberRecord({
        number: allocation.number,
        owner: identity.pub,
        providerId: allocation.providerId,
        providerKey: allocation.providerKey,
        capabilities: allocation.capabilities,
        routes,
        allocation,
        ttl,
        issuedAt,
    }, (message) => signWithDeviceKey(identity.key, message));
    if (input.publish !== false)
        await requireTransport("publish")(record);
    const stored = {
        number: allocation.number,
        providerId: allocation.providerId,
        allocation,
        providerRecord: res.providerRecord || null,
        record,
        addedAt: issuedAt,
    };
    const numbers = (S.telephony?.numbers || []).filter((n) => n.number !== stored.number);
    numbers.unshift(stored);
    S.telephony = { ...(S.telephony || {}), numbers: numbers.slice(0, 16) };
    save();
    return { ...stored, providerRecord: res.providerRecord || null };
}

export async function revokePhoneNumber(input) {
    const number = normalizeE164(input);
    const stored = (S.telephony?.numbers || []).find((n) => n.number === number);
    if (!stored || !stored.record)
        throw new Error("no locally managed number record for " + number);
    const identity = await getOrCreateIdentity();
    const record = await createNumberRecord({
        number,
        owner: identity.pub,
        providerId: stored.record.providerId,
        providerKey: stored.record.providerKey,
        capabilities: [],
        routes: [],
        revoked: true,
        seq: (Number(stored.record.seq) || 0) + 1,
        ttl: 3600,
        issuedAt: Date.now(),
    }, (message) => signWithDeviceKey(identity.key, message));
    await requireTransport("publish")(record);
    S.telephony = {
        ...(S.telephony || {}),
        numbers: (S.telephony?.numbers || []).filter((n) => n.number !== number),
    };
    save();
    return record;
}

export async function publishTelephonyRecord(record) {
    return await requireTransport("publish")(record);
}

/** Local persistence is an untrusted cache: re-verify a stored number's owner
 * signature, allocation proof and expiry before trusting it. */
export async function verifyStoredTelephonyEntry(entry, opts = {}) {
    if (!entry || !entry.record)
        return { ok: false, error: "stored number is missing its signed record" };
    const providerRecord = entry.providerRecord || opts.providerRecord || null;
    const result = await verifyNumberRecord(entry.record, {
        verifySignature: verifyDeviceSignature,
        now: opts.now ?? Date.now(),
        providerRecord,
        requireProvider: !!providerRecord,
    });
    if (!result.ok)
        return result;
    if (entry.allocation && (entry.allocation.number !== entry.record.number || entry.allocation.owner !== entry.record.owner))
        return { ok: false, error: "stored allocation does not match its signed number record" };
    if (entry.number && entry.number !== entry.record.number)
        return { ok: false, error: "stored number does not match its signed record" };
    return result;
}

export async function verifiedPhoneNumbers() {
    const out = [];
    for (const entry of S.telephony?.numbers || []) {
        try {
            const check = await verifyStoredTelephonyEntry(entry);
            if (check.ok)
                out.push(entry);
        }
        catch {
            /* untrusted cache entry rejected */
        }
    }
    return out;
}

/** Start an outbound call to a PSTN E.164 number through the connected
 * telephony provider role. Mesh-native call targets are rejected here because
 * they use peer signaling instead of a PSTN gateway. */
export async function startPstnCall(input = {}) {
    const target = classifyCallTarget(input.to);
    if (target.kind !== "pstn")
        throw new Error("mesh-native calls use peer signaling, not the PSTN gateway");
    const numbers = await verifiedPhoneNumbers();
    let providerId = input.providerId ? normalizeProviderId(input.providerId) : "";
    if (!providerId) {
        const own = input.fromNumber
            ? numbers.find((n) => n.number === normalizeE164(input.fromNumber))
            : numbers[0];
        providerId = own?.providerId || "";
    }
    if (!providerId)
        throw new Error("allocate a phone number from a telephony provider first or pass providerId");
    const callId = input.callId ? String(input.callId) : createCallId("call");
    const sdp = String(input.sdp || "");
    if (!sdp)
        throw new Error("an SDP offer is required to start a call");
    const res = await requireTransport("callStart")({
        callId,
        providerId,
        to: target.number,
        from: input.fromNumber ? normalizeE164(input.fromNumber) : "",
        sdp,
    });
    logTelephonyCall({
        callId,
        direction: "outbound",
        peer: providerId,
        target: target.number,
        state: res.state || "ringing",
        startedAt: Date.now(),
    });
    return res;
}

export async function signalPstnCall(callId, type, payload = {}) {
    const signal = {
        v: 1,
        callId,
        type,
        ...payload,
    };
    const check = validateCallSignal(signal);
    if (!check.ok)
        throw new Error("invalid call signal: " + check.errors.join("; "));
    const res = await requireTransport("callSignal")({
        callId: signal.callId,
        signal: signal.type,
        sdp: signal.sdp,
        candidate: signal.candidate,
        reason: signal.reason,
        seq: signal.seq,
    });
    if (res && res.state === "ended") {
        logTelephonyCall({
            callId: signal.callId,
            direction: payload.direction || "outbound",
            peer: payload.peer || "",
            target: payload.target || "",
            state: "ended",
            endedAt: Date.now(),
            reason: res.reason || signal.reason || signal.type,
        });
    }
    return res;
}

/** Sign and send a transport-independent call signal to a mesh-native peer.
 * The receiver verifies the owner key signature; the relay only forwards bytes. */
export async function sendTelephonyPeerSignal(toNodeId, input = {}) {
    const target = String(toNodeId || "").trim();
    if (!target)
        throw new Error("a mesh peer node id is required");
    const identity = await getOrCreateIdentity();
    const base = {
        v: 1,
        kind: "tel",
        callId: input.callId,
        type: input.type,
        from: input.from,
        to: input.to || "mesh:" + target,
        owner: identity.pub,
        issuedAt: input.issuedAt ?? Date.now(),
    };
    if (input.sdp !== undefined)
        base.sdp = input.sdp;
    if (input.candidate !== undefined)
        base.candidate = input.candidate;
    if (input.reason !== undefined)
        base.reason = input.reason;
    if (input.seq !== undefined)
        base.seq = input.seq;
    if (input.providerId !== undefined)
        base.providerId = input.providerId;
    const frame = await signCallSignal(base, (message) => signWithDeviceKey(identity.key, message));
    await requireTransport("peerSend")(target, frame);
    return frame;
}

export function onTelephonyFrame(handler) {
    if (typeof handler === "function")
        frameHandlers.add(handler);
    return () => frameHandlers.delete(handler);
}

/** Called by tor-mesh.js for every inbound peer frame; only telephony frames
 * are validated, signature-verified against their explicit owner key and
 * dispatched here. The transport `from` is informational only. */
export async function handleTelephonyPeerFrame(ev) {
    const frame = ev && ev.frame;
    if (!frame || typeof frame !== "object" || frame.kind !== "tel")
        return false;
    const verified = await verifyCallSignal({ ...frame }, { verifySignature: verifyDeviceSignature });
    if (!verified.ok)
        return false;
    const event = {
        from: String(ev && ev.from ? ev.from : ""),
        frame: { ...frame },
        signal: verified.signal,
    };
    for (const fn of frameHandlers) {
        try { await fn(event); } catch { /* listener isolation */ }
    }
    return true;
}

export function logTelephonyCall(entry) {
    const current = S.telephony?.callLog || [];
    const id = entry.callId;
    const list = id ? current.filter((c) => c.callId !== id) : current.slice();
    list.unshift({ ...entry, at: Date.now() });
    S.telephony = { ...(S.telephony || {}), callLog: list.slice(0, 100) };
    save();
}
