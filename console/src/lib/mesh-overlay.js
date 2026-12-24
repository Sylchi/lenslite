/* Browser-side mesh overlay: signed reach records and multi-endpoint contacts.
 *
 * Pure record/endpoint logic lives in mesh-overlay-core.js. This module wires
 * it to Vision's device identity and to the optional signed reach directory
 * registered by tor-mesh.js. Local storage is only a cache: every reach
 * record and contact card is re-verified before use.
 */
import { S, save } from "./store";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature } from "./push";
import {
    MeshReachResolver,
    MeshDnsCache,
    createReachRecord,
    verifyReachRecord,
    normalizeEndpointList,
    deriveContactEndpoints,
    selectEndpoints,
    signContactCard,
    verifyContactCard,
} from "./mesh-overlay-core";

let reachLookup = null;
let resolver = null;
let transport = {};

export function setMeshReachLookup(fn) {
    reachLookup = typeof fn === "function" ? fn : null;
    if (resolver)
        resolver.lookupRecords = lookupRecords;
}

export function setMeshOverlayTransport(next) {
    transport = { ...transport, ...(next || {}) };
}

async function lookupRecords(name, opts) {
    if (!reachLookup)
        return [];
    const result = await reachLookup(name, opts);
    if (Array.isArray(result))
        return result;
    if (result && Array.isArray(result.records))
        return result.records;
    return [];
}

export function createMeshReachResolver(opts = {}) {
    return new MeshReachResolver({
        verifySignature: verifyDeviceSignature,
        lookupRecords: opts.lookupRecords || lookupRecords,
        cache: opts.cache || new MeshDnsCache(),
        pinnedKeys: opts.pinnedKeys || {},
        clock: opts.clock,
    });
}

export function getMeshReachResolver() {
    if (!resolver)
        resolver = createMeshReachResolver();
    return resolver;
}

export function resetMeshReachResolver() {
    resolver = null;
}

export function clearMeshReachCache() {
    if (resolver)
        resolver.cache.clear();
}

export async function resolveReachNode(nodeId, opts = {}) {
    return await getMeshReachResolver().resolveNode(nodeId, opts);
}

export async function resolveReachName(name, opts = {}) {
    return await getMeshReachResolver().resolveName(name, opts);
}

export async function publishReachRecord(record) {
    if (typeof transport.publish !== "function")
        throw new Error("mesh reach directory is not connected");
    return await transport.publish(record);
}

/** Endpoints this device is willing to publish as public/shared reach. */
export function defaultReachEndpoints(opts = {}) {
    const raw = [];
    if (opts.endpoints)
        raw.push(...opts.endpoints);
    const nodeId = opts.nodeId || S.mesh?.nodeId || S.device?.id || "";
    if (nodeId)
        raw.push({ kind: "node", value: nodeId, reach: opts.reach || "public", capabilities: opts.capabilities });
    if (S.mesh?.onion)
        raw.push({ kind: "onion", value: S.mesh.onion, reach: opts.reach || "public", capabilities: opts.capabilities });
    if (opts.relayUrl)
        raw.push({ kind: "relay", value: opts.relayUrl, reach: opts.reach || "shared", capabilities: opts.capabilities });
    if (opts.publicIp)
        raw.push({ kind: opts.publicIp.includes(":") ? "ip6" : "ip4", value: opts.publicIp, port: opts.port, reach: "public", capabilities: opts.capabilities });
    return normalizeEndpointList(raw, { strict: false });
}

/** Build and sign this device's reach record, then publish it to the
 * connected directory role (any node may host it). */
export async function publishMyReachRecord(input = {}) {
    const identity = await getOrCreateIdentity();
    const nodeId = String(input.nodeId || S.mesh?.nodeId || S.device?.id || identity.id || "").trim();
    if (!nodeId)
        throw new Error("this device has no node id to publish");
    const endpoints = input.endpoints
        ? normalizeEndpointList(input.endpoints, { strict: true })
        : defaultReachEndpoints({ ...input, nodeId });
    const nowMs = Date.now();
    const ttl = Math.trunc(input.ttl || 3600);
    const record = await createReachRecord({
        nodeId,
        owner: identity.pub,
        endpoints,
        capabilities: input.capabilities,
        seq: input.seq ?? nowMs,
        ttl,
        issuedAt: input.issuedAt ?? nowMs,
        expiresAt: input.expiresAt ?? nowMs + ttl * 1000,
        revoked: input.revoked === true,
        previousOwner: input.previousOwner,
        rotation: input.rotation,
    }, (message) => signWithDeviceKey(identity.key, message),
        input.previousSigner ? (message) => input.previousSigner(message) : undefined);
    const res = await publishReachRecord(record);
    if (S.overlay && typeof S.overlay === "object") {
        const current = Array.isArray(S.overlay.reachRecords) ? S.overlay.reachRecords : [];
        S.overlay = {
            ...S.overlay,
            reachRecords: [record, ...current.filter((r) => r && r.name !== record.name)].slice(0, 16),
        };
        save();
    }
    return { record, res };
}

/** Resolve a contact's endpoints from the signed reach directory. */
export async function resolveContactReach(contact, opts = {}) {
    if (!contact)
        return { ok: false, code: "NXDOMAIN", error: "contact is required" };
    const nodeId = String(contact.nodeId || contact.deviceId || contact.id || "").trim();
    if (!nodeId)
        return { ok: false, code: "NXDOMAIN", error: "contact has no reach node id" };
    const resolved = await resolveReachNode(nodeId, opts);
    if (!resolved.ok)
        return resolved;
    if (contact.pub && resolved.owner !== contact.pub && !opts.allowOwnerChange)
        return { ok: false, code: "SERVFAIL", error: "reach record owner does not match the contact's signing key" };
    return resolved;
}

/** Merge cached local contact endpoints with freshly verified reach endpoints.
 * Local endpoints are treated as untrusted metadata and re-normalized. */
export async function contactEndpointsWithReach(contact, opts = {}) {
    const local = selectEndpoints(deriveContactEndpoints(contact), { now: opts.now ?? Date.now(), reach: opts.reach });
    const resolved = await resolveContactReach(contact, opts).catch(() => ({ ok: false }));
    if (!resolved.ok)
        return { endpoints: local, reach: resolved };
    return { endpoints: normalizeEndpointList([...local, ...(resolved.endpoints || [])], { strict: false }), reach: resolved };
}

export async function signedContactCardFor(card, signerKey) {
    const identity = await getOrCreateIdentity();
    const key = signerKey || identity.key;
    const owner = card.owner || card.pub || identity.pub;
    return await signContactCard({ ...card, owner }, (message) => signWithDeviceKey(key, message));
}

export async function verifyContactCardSignature(card, opts = {}) {
    return await verifyContactCard(card, { verifySignature: verifyDeviceSignature, ...opts });
}

export async function verifyStoredReachRecord(record, opts = {}) {
    return await verifyReachRecord(record, { verifySignature: verifyDeviceSignature, ...opts });
}
