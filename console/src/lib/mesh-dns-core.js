/* Mesh DNS core — pure naming, signed records, cache and resolution.
 *
 * This module is deliberately free of browser/IndexedDB/store dependencies so
 * it can run in the console, in a worker, in Node tests or inside a gateway
 * role. It uses Vision's existing RFC 1035 codec for wire encoding/decoding;
 * transport and trust callbacks are injected by the caller.
 *
 * Names are virtual mesh names, not public DNS:
 *   <service>.<namespace>.<node>.mesh   signed service record
 *   <node>.node.mesh                    signed node record
 *   <alias>.mesh                        local contact/alias or signed record
 *   <service>.<namespace>.svc.mesh      in-browser runtime service
 *   <pod>.<namespace>.pod.mesh          in-browser runtime pod
 *   <pod>.<namespace>.mesh.lenslite.local legacy runtime name
 *   <56-char-v3>.onion                  Tor onion route (not a DNS A record)
 */
import { TYPE, CLASS, RCODE, encodeDnsResponse, decodeDnsMessage } from "./jstool/protocols/dns.js";

export const MESH_DNS_VERSION = 1;
export const MESH_TLD = "mesh";
export const DEFAULT_RECORD_TTL = 300;
export const MAX_RECORD_TTL = 86400;
export const MAX_RECORD_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECORD_BYTES = 8192;
export const MAX_SERVICES = 16;
export const MAX_DELEGATIONS = 8;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_ALIAS_DEPTH = 8;
export const MAX_DNS_QUERY_BYTES = 512;
export const MAX_DNS_JSON_BODY_BYTES = 4096;
export const MAX_DNS_RESPONSE_BYTES = 16384;
export const ONION_V3_RE = /^[a-z2-7]{56}\.onion$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;

function base64UrlDecode(value) {
    const raw = String(value || "");
    if (!/^[A-Za-z0-9_-]+$/.test(raw))
        throw new Error("invalid base64url");
    const s = raw.replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}

/** Strip a URL/path/port and return a normalized hostname. */
export function hostFromInput(input) {
    let raw = String(input == null ? "" : input).trim();
    if (!raw)
        return "";
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        try {
            let host = new URL(raw).hostname.toLowerCase();
            if (host.startsWith("[") && host.endsWith("]"))
                host = host.slice(1, -1);
            return host;
        }
        catch {
            /* fall through to manual parsing */
        }
    }
    raw = raw.replace(/^\/+/, "").split("/")[0].split("?")[0].split("#")[0];
    if (raw.startsWith("[")) {
        const end = raw.indexOf("]");
        if (end > 0)
            return raw.slice(1, end).toLowerCase();
    }
    // Strip a trailing :port for hostnames (not IPv6 literals in brackets).
    if (!raw.startsWith("[") && /^[^:]+:\d+$/.test(raw))
        raw = raw.replace(/:\d+$/, "");
    return raw;
}

/** Validate and canonicalize a DNS name. */
export function normalizeDnsName(input) {
    let name = String(input == null ? "" : input).trim().toLowerCase();
    if (name.endsWith("."))
        name = name.slice(0, -1);
    if (!name)
        throw new Error("dns name is required");
    if (name.length > 253)
        throw new Error("dns name is too long");
    if (name.startsWith(".") || name.includes(".."))
        throw new Error("dns name has an empty label");
    const labels = name.split(".");
    for (const label of labels) {
        if (!label || label.length > 63)
            throw new Error("dns label length is invalid");
        if (!LABEL_RE.test(label))
            throw new Error("dns label contains unsupported characters: " + label);
    }
    return labels.join(".");
}

/** True for a bare IPv6 literal (no zone id, no brackets). */
export function isIpv6Literal(value) {
    const host = String(value || "").trim().toLowerCase();
    if (!host || !host.includes(":") || /[^0-9a-f:.]/.test(host))
        return false;
    try {
        // URL parses canonical IPv6 literals and rejects malformed ones.
        return new URL("http://[" + host + "]/").hostname.startsWith("[");
    }
    catch {
        return false;
    }
}

/** Classify a host into the route family Vision should use. */
export function classifyHost(input) {
    const raw = hostFromInput(input).toLowerCase();
    if (raw === "localhost" || raw === "127.0.0.1" || raw === "::1")
        return { host: raw, kind: "local" };
    if (isIpv6Literal(raw))
        return { host: raw, kind: "ipv6" };
    const host = normalizeDnsName(raw);
    if (host.endsWith(".onion")) {
        if (ONION_V3_RE.test(host))
            return { host, kind: "onion" };
        return { host, kind: "invalid-onion" };
    }
    if (host === "mesh" || host === "mesh.lenslite.local" || host.endsWith(".mesh.lenslite.local"))
        return { host, kind: "runtime", legacy: true };
    if (host.endsWith("." + MESH_TLD))
        return { host, kind: "mesh" };
    return { host, kind: "clearnet" };
}

/** Parse a `.mesh` name into its role. */
export function parseMeshName(input) {
    const host = normalizeDnsName(hostFromInput(input));
    if (!host.endsWith("." + MESH_TLD))
        return null;
    const labels = host.slice(0, -(MESH_TLD.length + 1)).split(".");
    if (labels.length === 1)
        return { kind: "alias", alias: labels[0], host };
    if (labels.length === 2 && labels[1] === "node")
        return { kind: "node", node: labels[0], host };
    if (labels.length === 3) {
        if (labels[2] === "svc")
            return { kind: "runtime-service", service: labels[0], namespace: labels[1], host };
        if (labels[2] === "pod")
            return { kind: "runtime-pod", pod: labels[0], namespace: labels[1], host };
        return { kind: "service", service: labels[0], namespace: labels[1], node: labels[2], host };
    }
    return { kind: "unknown", labels, host };
}

/** Parse legacy runtime hosts such as web.default.mesh.lenslite.local. */
export function parseLegacyRuntimeHost(input) {
    const host = normalizeDnsName(hostFromInput(input));
    if (host === "mesh" || host === "mesh.lenslite.local")
        return { kind: "runtime-root", host, legacy: true };
    const suffix = ".mesh.lenslite.local";
    if (!host.endsWith(suffix))
        return null;
    const labels = host.slice(0, -suffix.length).split(".");
    if (labels.length >= 2)
        return { kind: "runtime-pod", pod: labels[0], namespace: labels[1], host, legacy: true };
    return null;
}

export function meshNameForService({ service, namespace, node }) {
    return normalizeDnsName([service, namespace, node, MESH_TLD].join("."));
}
export function runtimeServiceName({ service, namespace }) {
    return normalizeDnsName([service, namespace, "svc", MESH_TLD].join("."));
}
export function runtimePodName({ pod, namespace }) {
    return normalizeDnsName([pod, namespace, "pod", MESH_TLD].join("."));
}
export function nodeMeshName(node) {
    return normalizeDnsName([node, "node", MESH_TLD].join("."));
}

/** Deterministic JSON used as the signed record payload. */
export function canonicalJson(value) {
    if (value === null || value === undefined)
        return "null";
    if (typeof value !== "object")
        return JSON.stringify(value);
    if (Array.isArray(value))
        return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export function recordSigningString(record) {
    const body = {};
    for (const key of Object.keys(record || {})) {
        if (key !== "signature")
            body[key] = record[key];
    }
    return "vision-mesh-dns-v1\n" + canonicalJson(body);
}

export function rotationSigningString(record) {
    const body = {};
    for (const key of Object.keys(record || {})) {
        if (key === "signature")
            continue;
        if (key === "rotation") {
            const rotation = { ...(record.rotation || {}) };
            delete rotation.signature;
            body.rotation = rotation;
        }
        else {
            body[key] = record[key];
        }
    }
    return "vision-mesh-dns-rotate-v1\n" + canonicalJson(body);
}

function validateService(service, errors, index) {
    const prefix = "services[" + index + "]";
    if (!service || typeof service !== "object" || Array.isArray(service)) {
        errors.push(prefix + " must be an object");
        return;
    }
    if (service.proto !== undefined && (typeof service.proto !== "string" || service.proto.length > 64))
        errors.push(prefix + ".proto is invalid");
    for (const key of ["nodeId", "onion", "namespace", "service", "path", "transport"]) {
        if (service[key] !== undefined && typeof service[key] !== "string")
            errors.push(prefix + "." + key + " must be a string");
    }
    if (!service.service || !String(service.service).trim())
        errors.push(prefix + ".service is required");
    if (service.namespace !== undefined && (typeof service.namespace !== "string" || service.namespace.length > 63))
        errors.push(prefix + ".namespace is invalid");
    if (service.service && service.service.length > 63)
        errors.push(prefix + ".service is too long");
    if (service.path !== undefined && (service.path.length > 512 || !service.path.startsWith("/")))
        errors.push(prefix + ".path must start with / and be <= 512 chars");
    if (service.onion !== undefined && service.onion && !ONION_V3_RE.test(service.onion))
        errors.push(prefix + ".onion must be a v3 onion address");
    if (service.port !== undefined && (!Number.isInteger(service.port) || service.port < 1 || service.port > 65535))
        errors.push(prefix + ".port is invalid");
    if (service.addresses !== undefined) {
        if (!Array.isArray(service.addresses) || service.addresses.length > 8 || service.addresses.some((a) => typeof a !== "string" || a.length > 64))
            errors.push(prefix + ".addresses is invalid");
    }
}

export function validateRecordShape(record) {
    const errors = [];
    if (!record || typeof record !== "object" || Array.isArray(record)) {
        return { ok: false, errors: ["record must be an object"] };
    }
    if (record.v !== MESH_DNS_VERSION)
        errors.push("record version must be " + MESH_DNS_VERSION);
    try {
        const canonical = normalizeDnsName(record.name);
        if (canonical !== record.name)
            errors.push("record name must be canonical lowercase");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid record name");
    }
    if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024)
        errors.push("record owner public key is required");
    if (record.ownerKey !== undefined && (typeof record.ownerKey !== "string" || record.ownerKey.length > 256))
        errors.push("record ownerKey is invalid");
    if (!Number.isSafeInteger(record.seq) || record.seq < 1)
        errors.push("record seq must be a positive integer");
    if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > MAX_RECORD_TTL)
        errors.push("record ttl must be 1.." + MAX_RECORD_TTL);
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        errors.push("record issuedAt is invalid");
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
        errors.push("record expiresAt must be after issuedAt");
    if (Number.isSafeInteger(record.issuedAt) && Number.isSafeInteger(record.expiresAt) && record.expiresAt - record.issuedAt > MAX_RECORD_LIFETIME_MS)
        errors.push("record lifetime is too long");
    if (record.revoked !== undefined && typeof record.revoked !== "boolean")
        errors.push("record revoked must be boolean");
    if (!Array.isArray(record.services) || record.services.length > MAX_SERVICES)
        errors.push("record services must be an array of at most " + MAX_SERVICES);
    else
        record.services.forEach((service, index) => validateService(service, errors, index));
    if (record.delegations !== undefined) {
        if (!Array.isArray(record.delegations) || record.delegations.length > MAX_DELEGATIONS)
            errors.push("record delegations is invalid");
        else
            record.delegations.forEach((d, i) => {
                if (!d || typeof d !== "object" || typeof d.name !== "string" || typeof d.owner !== "string" || !d.owner.trim() || !Number.isSafeInteger(d.expiresAt) || d.expiresAt <= 0)
                    errors.push("delegations[" + i + "] is invalid");
                else {
                    try {
                        normalizeDnsName(d.name);
                    }
                    catch {
                        errors.push("delegations[" + i + "].name is invalid");
                    }
                }
            });
    }
    if (record.rotation !== undefined) {
        if (!record.rotation || typeof record.rotation !== "object" || typeof record.rotation.from !== "string" || !record.rotation.from.trim() || typeof record.rotation.signature !== "string" || !record.rotation.signature.trim())
            errors.push("record rotation proof is invalid");
    }
    if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048)
        errors.push("record signature is required");
    let size = 0;
    try {
        size = encoder.encode(JSON.stringify(record)).length;
    }
    catch {
        size = MAX_RECORD_BYTES + 1;
    }
    if (size > MAX_RECORD_BYTES)
        errors.push("record is too large");
    return { ok: errors.length === 0, errors };
}

/** Create and sign a versioned DNS record. `sign(message)` returns base64url. */
export async function createSignedRecord(input, sign, signPrevious) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    const ttl = Math.trunc(input.ttl ?? DEFAULT_RECORD_TTL);
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + ttl * 1000);
    const body = {
        v: MESH_DNS_VERSION,
        name: normalizeDnsName(input.name),
        owner: String(input.owner || ""),
        ownerKey: input.ownerKey ? String(input.ownerKey) : undefined,
        seq: Math.trunc(input.seq ?? issuedAt),
        ttl,
        issuedAt,
        expiresAt,
        revoked: input.revoked === true,
        services: Array.isArray(input.services) ? input.services.map((s) => ({ ...s })) : [],
        delegations: Array.isArray(input.delegations) ? input.delegations.map((d) => ({ ...d })) : [],
    };
    if (input.previousOwner) {
        if (typeof signPrevious !== "function")
            throw new Error("signPrevious function is required for key rotation");
        body.rotation = { from: String(input.previousOwner), signature: "pending" };
        const previousSignature = await signPrevious(rotationSigningString(body));
        body.rotation = { from: String(input.previousOwner), signature: previousSignature };
    }
    else if (input.rotation) {
        body.rotation = { ...input.rotation };
    }
    const check = validateRecordShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid mesh DNS record: " + check.errors.join("; "));
    const signature = await sign(recordSigningString(body));
    const record = { ...body, signature };
    const finalCheck = validateRecordShape(record);
    if (!finalCheck.ok)
        throw new Error("invalid signed mesh DNS record: " + finalCheck.errors.join("; "));
    return record;
}

/** Verify a record's shape, signature, expiry, pinning, rollback and rotation rules. */
export async function verifyRecord(record, opts = {}) {
    const shape = validateRecordShape(record);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    const expectedName = opts.expectedName ? normalizeDnsName(opts.expectedName) : null;
    if (expectedName && record.name !== expectedName)
        return { ok: false, error: "record name does not match query" };
    if (record.issuedAt > now + CLOCK_SKEW_MS)
        return { ok: false, error: "record was issued in the future" };
    if (now > record.expiresAt)
        return { ok: false, error: "record has expired" };
    if (opts.pinnedKeys) {
        const pin = opts.pinnedKeys[record.name] || (record.ownerKey && opts.pinnedKeys[record.ownerKey]);
        if (pin && pin !== record.owner)
            return { ok: false, error: "record owner does not match pinned key" };
    }
    if (opts.verifySignature) {
        let valid = false;
        try {
            valid = await opts.verifySignature(record.owner, recordSigningString(record), record.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "record signature is invalid" };
    }
    if (record.rotation) {
        if (record.rotation.from === record.owner)
            return { ok: false, error: "record key rotation must name a previous owner" };
        if (opts.existing && record.rotation.from !== opts.existing.owner)
            return { ok: false, error: "record key rotation does not match the previous owner" };
        if (!opts.verifySignature)
            return { ok: false, error: "key rotation proof cannot be verified" };
        let proof = false;
        try {
            proof = await opts.verifySignature(record.rotation.from, rotationSigningString(record), record.rotation.signature);
        }
        catch {
            proof = false;
        }
        if (!proof)
            return { ok: false, error: "record key rotation proof is invalid" };
    }
    if (opts.existing) {
        if (record.seq < opts.existing.seq)
            return { ok: false, error: "record sequence rollback rejected" };
        if (record.seq === opts.existing.seq && recordSigningString(record) !== recordSigningString(opts.existing))
            return { ok: false, error: "conflicting record at the same sequence" };
        if (opts.existing.revoked && !record.revoked)
            return { ok: false, error: "revoked record cannot be resurrected" };
        if (record.owner !== opts.existing.owner && (!record.rotation || record.rotation.from !== opts.existing.owner))
            return { ok: false, error: "record owner changed without a key rotation proof" };
        if (record.owner === opts.existing.owner && record.rotation)
            return { ok: false, error: "unexpected key rotation for an unchanged owner" };
    }
    return { ok: true, record: { ...record, revoked: record.revoked === true } };
}

/** Find the most specific active delegation authorizing a child name. */
export function findDelegation(parentRecord, childName, now = Date.now()) {
    if (!parentRecord || parentRecord.revoked)
        return null;
    if (now > parentRecord.expiresAt)
        return null;
    let child;
    try {
        child = normalizeDnsName(childName);
    }
    catch {
        return null;
    }
    if (!child.endsWith("." + parentRecord.name))
        return null;
    let best = null;
    for (const d of Array.isArray(parentRecord.delegations) ? parentRecord.delegations : []) {
        if (!d || typeof d.name !== "string" || typeof d.owner !== "string")
            continue;
        if (d.expiresAt <= now)
            continue;
        let delegatedName;
        try {
            delegatedName = normalizeDnsName(d.name);
        }
        catch {
            continue;
        }
        if (child === delegatedName || child.endsWith("." + delegatedName)) {
            if (!best || delegatedName.length > best.name.length)
                best = { ...d, name: delegatedName };
        }
    }
    return best;
}

export function authorizeChildRecord(parentRecord, childName, childOwner, now = Date.now()) {
    if (!parentRecord || parentRecord.revoked)
        return { ok: false, error: "parent record is revoked or missing" };
    if (now > parentRecord.expiresAt)
        return { ok: false, error: "parent record has expired" };
    let child;
    try {
        child = normalizeDnsName(childName);
    }
    catch {
        return { ok: false, error: "child name is invalid" };
    }
    if (!child.endsWith("." + parentRecord.name))
        return { ok: false, error: "child name is not under the parent record" };
    const delegation = findDelegation(parentRecord, child, now);
    if (delegation) {
        if (delegation.owner !== childOwner)
            return { ok: false, error: "child record owner does not match its delegation" };
        return { ok: true, delegated: true, delegation };
    }
    if (parentRecord.owner !== childOwner)
        return { ok: false, error: "child record is not signed by the parent owner or a delegated key" };
    return { ok: true, delegated: false };
}

/** Small TTL cache for verified records. */
export class MeshDnsCache {
    constructor(opts = {}) {
        this.maxEntries = Math.max(1, opts.maxEntries || 256);
        this.clock = opts.clock || (() => Date.now());
        this.entries = new Map();
    }
    get(name, now = this.clock()) {
        let key;
        try {
            key = normalizeDnsName(name);
        }
        catch {
            return null;
        }
        const entry = this.entries.get(key);
        if (!entry)
            return null;
        if (entry.expiresAt <= now) {
            this.entries.delete(key);
            return null;
        }
        return { ...entry.record };
    }
    put(name, record, now = this.clock()) {
        if (!record || record.revoked === true)
            return;
        const key = normalizeDnsName(name);
        const ttl = Math.max(1, Math.trunc(record.ttl || DEFAULT_RECORD_TTL));
        const expiresAt = Math.min(Number(record.expiresAt) || now + ttl * 1000, now + ttl * 1000);
        if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined)
                this.entries.delete(oldest);
        }
        this.entries.set(key, { record: { ...record }, expiresAt });
    }
    delete(name) {
        try {
            this.entries.delete(normalizeDnsName(name));
        }
        catch {
            /* ignore */
        }
    }
    clear() {
        this.entries.clear();
    }
    get size() {
        return this.entries.size;
    }
}

/** Resolver with injected trust, record lookup and runtime callbacks. */
export class MeshDnsResolver {
    constructor(opts = {}) {
        this.verifySignature = opts.verifySignature || null;
        this.lookupRecords = opts.lookupRecords || (async () => []);
        this.lookupAlias = opts.lookupAlias || (async () => null);
        this.lookupTrusted = opts.lookupTrusted || null;
        this.lookupParent = opts.lookupParent || null;
        this.resolveRuntime = opts.resolveRuntime || null;
        this.resolveOnion = opts.resolveOnion || ((host) => ({ kind: "onion", host, transport: "tor" }));
        this.resolveClearnet = opts.resolveClearnet || ((host) => ({ kind: "clearnet", host, transport: "direct" }));
        this.cache = opts.cache || new MeshDnsCache({ clock: opts.clock });
        this.clock = opts.clock || (() => Date.now());
        this.pinnedKeys = { ...(opts.pinnedKeys || {}) };
        this.hosts = opts.hosts || {};
        // Revocation tombstones: once a signed revocation is seen, an older
        // non-revoked record (or a stale peer replay) must never resurrect it.
        this.revocations = opts.revocations || new Map();
        this.maxRevocations = Math.max(1, opts.maxRevocations || 256);
        // Clearnet is opt-in: it needs an exit-fetch role separate from tor-fetch.
        this.allowClearnet = opts.allowClearnet === true;
    }

    /** Pin a canonical name to an owner public key. */
    pinKey(name, owner) {
        const key = normalizeDnsName(name);
        if (typeof owner !== "string" || !owner.trim())
            throw new Error("pinned owner key is required");
        this.pinnedKeys[key] = owner.trim();
    }

    unpinKey(name) {
        try {
            delete this.pinnedKeys[normalizeDnsName(name)];
        }
        catch {
            /* ignore */
        }
    }

    _pins(opts) {
        if (!opts.pinnedKeys)
            return this.pinnedKeys;
        return { ...this.pinnedKeys, ...opts.pinnedKeys };
    }

    async _parentFor(host, parsed, opts, now) {
        let parent = opts.parentRecord || null;
        if (!parent && this.lookupParent) {
            try {
                parent = await this.lookupParent(host, parsed, opts);
            }
            catch {
                parent = null;
            }
        }
        if (!parent)
            return null;
        const verified = await verifyRecord(parent, {
            verifySignature: this.verifySignature,
            now,
            expectedName: parent.name,
            pinnedKeys: this._pins(opts),
        });
        if (!verified.ok)
            return { invalid: verified.error || "parent record is invalid" };
        return { record: verified.record };
    }

    _rememberRevocation(host, record) {
        const existing = this.revocations.get(host);
        if (existing && existing.seq > record.seq)
            return;
        if (this.revocations.size >= this.maxRevocations && !this.revocations.has(host)) {
            const oldest = this.revocations.keys().next().value;
            if (oldest !== undefined)
                this.revocations.delete(oldest);
        }
        this.revocations.set(host, { seq: record.seq, owner: record.owner, expiresAt: record.expiresAt });
    }

    async _recordsFor(host, opts, now) {
        const pins = this._pins(opts);
        let cached = opts.fresh ? null : this.cache.get(host, now);
        const tombstone = this.revocations.get(host) || null;
        if (cached && tombstone && cached.seq <= tombstone.seq) {
            this.cache.delete(host);
            cached = null;
        }
        const shouldFetch = !cached || opts.fresh || opts.records !== undefined;
        let fetched = opts.records;
        if (shouldFetch && !Array.isArray(fetched)) {
            try {
                fetched = await this.lookupRecords(host, opts);
            }
            catch {
                fetched = [];
            }
        }
        if (fetched && Array.isArray(fetched.records))
            fetched = fetched.records;
        const candidates = [];
        if (cached)
            candidates.push(cached);
        if (Array.isArray(fetched))
            candidates.push(...fetched);
        if (!candidates.length)
            return { record: null, rejected: 0, revoked: !!tombstone };

        let rejected = 0;
        const valid = [];
        for (const candidate of candidates) {
            const result = await verifyRecord(candidate, {
                verifySignature: this.verifySignature,
                now,
                expectedName: host,
                pinnedKeys: pins,
            });
            if (!result.ok) {
                rejected += 1;
                continue;
            }
            if (tombstone) {
                if (result.record.revoked !== true || result.record.seq < tombstone.seq) {
                    rejected += 1;
                    continue;
                }
            }
            const signing = recordSigningString(result.record);
            const duplicate = valid.find((v) => v.signing === signing);
            if (!duplicate)
                valid.push({ record: result.record, signing, fromCache: candidate === cached });
        }
        if (!valid.length)
            return { record: null, rejected, revoked: !!tombstone };

        const maxSeq = Math.max(...valid.map((v) => v.record.seq));
        const top = valid.filter((v) => v.record.seq === maxSeq);
        if (new Set(top.map((v) => v.signing)).size > 1)
            return { record: null, rejected: rejected + 1, conflict: true, revoked: !!tombstone };
        let chosen = top[0].record;

        if (cached) {
            if (chosen.seq < cached.seq)
                return { record: null, rejected: rejected + 1 };
            if (cached.owner !== chosen.owner || chosen.rotation) {
                const checked = await verifyRecord(chosen, {
                    verifySignature: this.verifySignature,
                    now,
                    expectedName: host,
                    pinnedKeys: pins,
                    existing: cached,
                });
                if (!checked.ok) {
                    // A bad rotation or owner change must not disturb a valid cached record.
                    return { record: cached.owner === chosen.owner ? cached : null, rejected: rejected + 1 };
                }
                chosen = checked.record;
            }
        }
        else if (chosen.rotation) {
            const checked = await verifyRecord(chosen, {
                verifySignature: this.verifySignature,
                now,
                expectedName: host,
                pinnedKeys: pins,
            });
            if (!checked.ok)
                return { record: null, rejected: rejected + 1 };
        }

        if (chosen.revoked) {
            this._rememberRevocation(host, chosen);
            this.cache.delete(host);
            return { record: null, rejected, revoked: true };
        }

        const parsed = parseMeshName(host);
        const parent = await this._parentFor(host, parsed, opts, now);
        if (parent && parent.invalid)
            return { record: null, rejected: rejected + 1 };
        if (parent && parent.record) {
            const auth = authorizeChildRecord(parent.record, host, chosen.owner, now);
            if (!auth.ok)
                return { record: null, rejected: rejected + 1 };
        }

        this.cache.put(host, chosen, now);
        return { record: chosen, rejected };
    }

    async resolve(input, opts = {}) {
        const rawHost = hostFromInput(input);
        const lowerRaw = rawHost.toLowerCase();
        if (lowerRaw === "localhost" || lowerRaw === "127.0.0.1" || lowerRaw === "::1")
            return { ok: true, host: lowerRaw, kind: "local", source: "local", route: { kind: "local", host: lowerRaw } };
        if (isIpv6Literal(lowerRaw)) {
            if (!this.allowClearnet)
                return { ok: false, host: lowerRaw, code: "REFUSED", error: "direct IPv6 routes require an opt-in exit-fetch route" };
            try {
                const route = await this.resolveClearnet(lowerRaw, opts);
                return { ok: true, host: lowerRaw, kind: "ipv6", source: "clearnet", route: route || { kind: "ipv6", host: lowerRaw } };
            }
            catch (e) {
                return { ok: false, host: lowerRaw, code: "SERVFAIL", error: e && e.message ? e.message : "IPv6 resolution failed" };
            }
        }
        let host;
        try {
            host = normalizeDnsName(rawHost);
        }
        catch (e) {
            return { ok: false, host: String(input || ""), code: "NXDOMAIN", error: e && e.message ? e.message : "invalid name" };
        }
        const now = this.clock();
        const hosts = { ...(this.hosts || {}), ...(opts.hosts || {}) };
        if (Object.prototype.hasOwnProperty.call(hosts, host)) {
            const route = hosts[host];
            return { ok: true, host, kind: "override", source: "hosts", route: typeof route === "string" ? { kind: "redirect", host: route } : route };
        }
        const cls = classifyHost(host);
        if (cls.kind === "local")
            return { ok: true, host, kind: "local", source: "local", route: { kind: "local", host } };
        if (cls.kind === "ipv6") {
            if (!this.allowClearnet)
                return { ok: false, host, code: "REFUSED", error: "direct IPv6 routes require an opt-in exit-fetch route" };
            try {
                const route = await this.resolveClearnet(host, opts);
                return { ok: true, host, kind: "ipv6", source: "clearnet", route: route || { kind: "ipv6", host } };
            }
            catch (e) {
                return { ok: false, host, code: "SERVFAIL", error: e && e.message ? e.message : "IPv6 resolution failed" };
            }
        }
        if (cls.kind === "onion") {
            try {
                const route = await this.resolveOnion(host, opts);
                return { ok: true, host, kind: "onion", source: "onion", route: route || { kind: "onion", host, transport: "tor" } };
            }
            catch (e) {
                return { ok: false, host, code: "SERVFAIL", error: e && e.message ? e.message : "onion route failed" };
            }
        }
        if (cls.kind === "invalid-onion")
            return { ok: false, host, code: "NXDOMAIN", error: "invalid v3 onion host" };
        if (cls.kind === "runtime") {
            const parsed = parseLegacyRuntimeHost(host);
            if (!this.resolveRuntime)
                return { ok: false, host, code: "SERVFAIL", error: "runtime resolver is unavailable" };
            try {
                const route = await this.resolveRuntime(parsed, opts);
                if (!route)
                    return { ok: false, host, code: "NXDOMAIN", error: "runtime service not found" };
                return { ok: true, host, kind: "runtime", source: "runtime", route };
            }
            catch (e) {
                return { ok: false, host, code: "SERVFAIL", error: e && e.message ? e.message : "runtime resolution failed" };
            }
        }
        if (cls.kind === "mesh") {
            const parsed = parseMeshName(host);
            if (!parsed)
                return { ok: false, host, code: "NXDOMAIN", error: "invalid mesh name" };
            const depth = Number(opts._aliasDepth || 0);
            if (parsed.kind === "alias" && this.lookupAlias) {
                let alias = null;
                try {
                    alias = await this.lookupAlias(parsed.alias, opts);
                }
                catch {
                    alias = null;
                }
                if (typeof alias === "string") {
                    if (depth >= MAX_ALIAS_DEPTH)
                        return { ok: false, host, code: "SERVFAIL", error: "alias loop" };
                    return await this.resolve(alias, { ...opts, _aliasDepth: depth + 1 });
                }
                if (alias && typeof alias === "object")
                    return { ok: true, host, kind: "alias", source: "alias", route: alias };
            }
            if (parsed.kind === "runtime-service" || parsed.kind === "runtime-pod") {
                if (!this.resolveRuntime)
                    return { ok: false, host, code: "SERVFAIL", error: "runtime resolver is unavailable" };
                try {
                    const route = await this.resolveRuntime(parsed, opts);
                    if (!route)
                        return { ok: false, host, code: "NXDOMAIN", error: "runtime service not found" };
                    return { ok: true, host, kind: "runtime", source: "runtime", route };
                }
                catch (e) {
                    return { ok: false, host, code: "SERVFAIL", error: e && e.message ? e.message : "runtime resolution failed" };
                }
            }
            if (this.lookupTrusted) {
                try {
                    const trusted = await this.lookupTrusted(host, parsed, opts);
                    if (trusted)
                        return { ok: true, host, kind: "mesh", source: "contact", route: trusted, ttl: 0 };
                }
                catch {
                    /* fall through to signed records */
                }
            }
            const { record, rejected, revoked } = await this._recordsFor(host, opts, now);
            if (!record) {
                if (revoked)
                    return { ok: false, host, code: "NXDOMAIN", error: "mesh name was revoked: " + host, revoked: true };
                if (rejected > 0)
                    return { ok: false, host, code: "SERVFAIL", error: "no valid signed record for " + host };
                return { ok: false, host, code: "NXDOMAIN", error: "mesh name not found: " + host };
            }
            let service = null;
            if (parsed.kind === "service") {
                service = record.services.find((s) => String(s.namespace || "") === parsed.namespace && String(s.service || "") === parsed.service) || null;
            }
            else {
                service = record.services[0] || null;
            }
            if (!service)
                return { ok: false, host, code: "NXDOMAIN", error: "service not present in record: " + host };
            const ttl = Math.max(1, Math.min(record.ttl || DEFAULT_RECORD_TTL, Math.floor((record.expiresAt - now) / 1000) || 1));
            const route = {
                kind: "mesh",
                host,
                owner: record.owner,
                ownerKey: record.ownerKey || "",
                seq: record.seq,
                nodeId: service.nodeId || record.ownerKey || parsed.node || "",
                onion: service.onion || "",
                namespace: service.namespace || parsed.namespace || "",
                service: service.service || parsed.service || "",
                path: service.path || "/",
                port: service.port || 80,
                transport: service.transport || "mesh",
                addresses: Array.isArray(service.addresses) ? service.addresses.slice() : [],
                services: record.services.map((s) => ({ ...s })),
            };
            return { ok: true, host, kind: "mesh", source: "record", route, record, owner: record.owner, seq: record.seq, ttl };
        }
        if (!this.allowClearnet)
            return { ok: false, host, code: "REFUSED", error: "clearnet resolution requires an opt-in exit-fetch route" };
        try {
            const route = await this.resolveClearnet(host, opts);
            return { ok: true, host, kind: "clearnet", source: "clearnet", route };
        }
        catch (e) {
            return { ok: false, host, code: "SERVFAIL", error: e && e.message ? e.message : "clearnet resolution failed" };
        }
    }
}

export function dnsAnswerPayload(result, includeRecord = false) {
    const out = {
        v: MESH_DNS_VERSION,
        host: result.host,
        kind: result.kind,
        source: result.source,
        route: result.route,
    };
    if (result.owner)
        out.owner = result.owner;
    if (result.seq)
        out.seq = result.seq;
    if (result.ttl)
        out.ttl = result.ttl;
    if (includeRecord && result.record)
        out.record = result.record;
    return out;
}

function rcodeForResult(result) {
    if (result && result.ok !== false)
        return RCODE.NOERROR;
    const code = result && result.code;
    if (code === "NXDOMAIN")
        return RCODE.NXDOMAIN;
    if (code === "REFUSED")
        return RCODE.REFUSED;
    if (code === "NOTIMP")
        return RCODE.NOTIMPL;
    return RCODE.SERVFAIL;
}

/** Answer one RFC 1035 query using a MeshDnsResolver. */
export async function answerDnsQuery(queryBytes, resolver, opts = {}) {
    const bytes = queryBytes instanceof Uint8Array ? queryBytes : new Uint8Array(queryBytes || []);
    if (!bytes.length || bytes.length > MAX_DNS_QUERY_BYTES)
        return encodeDnsResponse({ id: 0, questions: [], answers: [], rcode: RCODE.FORMERR });
    let msg;
    try {
        msg = decodeDnsMessage(bytes);
    }
    catch {
        return encodeDnsResponse({ id: 0, questions: [], answers: [], rcode: RCODE.FORMERR });
    }
    const q = msg.questions[0];
    if (msg.qr || msg.opcode !== 0 || !q || msg.questions.length !== 1)
        return encodeDnsResponse({ id: msg.id, questions: [], answers: [], rcode: RCODE.FORMERR });
    if (q.qclass !== CLASS.IN && q.qclass !== 255)
        return encodeDnsResponse({ id: msg.id, questions: msg.questions, answers: [], rcode: RCODE.REFUSED });
    if (![TYPE.A, TYPE.AAAA, TYPE.TXT, TYPE.ANY].includes(q.qtype))
        return encodeDnsResponse({ id: msg.id, questions: msg.questions, answers: [], aa: true, rd: !!msg.rd, ra: true, rcode: RCODE.NOTIMPL });
    let result;
    try {
        result = await resolver.resolve(q.name, { ...opts, qtype: q.qtype });
    }
    catch (e) {
        result = { ok: false, host: q.name, code: "SERVFAIL", error: e && e.message ? e.message : "resolver failed" };
    }
    const answers = [];
    const rcode = rcodeForResult(result);
    if (rcode === RCODE.NOERROR) {
        const ttl = Math.max(1, Math.min(MAX_RECORD_TTL, Math.trunc(result.ttl ?? result.record?.ttl ?? DEFAULT_RECORD_TTL) || DEFAULT_RECORD_TTL));
        if (q.qtype === TYPE.TXT || q.qtype === TYPE.ANY) {
            answers.push({
                name: q.name,
                type: TYPE.TXT,
                klass: CLASS.IN,
                ttl,
                decoded: JSON.stringify(dnsAnswerPayload(result, opts.includeRecord === true)),
            });
        }
        const addresses = Array.isArray(result.route?.addresses) ? result.route.addresses : [];
        if (q.qtype === TYPE.A || q.qtype === TYPE.ANY) {
            for (const addr of addresses) {
                if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr) && addr.split(".").every((p) => Number(p) <= 255))
                    answers.push({ name: q.name, type: TYPE.A, klass: CLASS.IN, ttl, decoded: addr });
            }
        }
    }
    let response;
    try {
        response = encodeDnsResponse({ id: msg.id, questions: msg.questions, answers, aa: true, rd: !!msg.rd, ra: true, rcode });
    }
    catch {
        response = encodeDnsResponse({ id: msg.id, questions: msg.questions, answers: [], aa: true, rd: !!msg.rd, ra: true, rcode: RCODE.SERVFAIL });
    }
    if (response.length > MAX_DNS_RESPONSE_BYTES)
        return encodeDnsResponse({ id: msg.id, questions: msg.questions, answers: [], aa: true, rd: !!msg.rd, ra: true, rcode: RCODE.SERVFAIL });
    return response;
}

function jsonResponse(status, obj) {
    return {
        status,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        bytes: encoder.encode(JSON.stringify(obj, null, 2)),
    };
}

/** Handle a JSON resolve request or a DoH (RFC 8484 wire) request. */
export async function handleDohRequest(req, resolver, opts = {}) {
    const method = String(req.method || "GET").toUpperCase();
    const rawPath = String(req.path || "/");
    let url;
    try {
        url = new URL(rawPath, "http://mesh.local");
    }
    catch {
        return jsonResponse(400, { ok: false, error: "invalid DNS request path" });
    }
    if (method !== "GET" && method !== "POST")
        return jsonResponse(405, { ok: false, error: "method not allowed" });
    const headers = req.headers || {};
    const contentType = String(headers["content-type"] || headers["Content-Type"] || "").toLowerCase();
    const rawBytes = req.bytes instanceof Uint8Array ? req.bytes : new Uint8Array(req.bytes || []);
    const nameParam = url.searchParams.get("name");
    const resolveJson = async (name, type) => {
        if (typeof name !== "string" || !name.trim() || name.length > 512)
            return jsonResponse(400, { ok: false, error: "DNS name is required" });
        try {
            const result = await resolver.resolve(name, { ...opts, type: type || "TXT" });
            const status = result.ok !== false ? 200 : result.code === "NXDOMAIN" ? 404 : result.code === "REFUSED" ? 403 : 502;
            return jsonResponse(status, result);
        }
        catch (e) {
            return jsonResponse(500, { ok: false, error: e && e.message ? e.message : "DNS resolve failed" });
        }
    };
    const parseJsonBody = () => {
        if (rawBytes.length > MAX_DNS_JSON_BODY_BYTES)
            return { error: jsonResponse(413, { ok: false, error: "JSON body is too large" }) };
        try {
            const body = JSON.parse(decoder.decode(rawBytes));
            if (!body || typeof body !== "object" || Array.isArray(body))
                return { error: jsonResponse(400, { ok: false, error: "JSON body must be an object" }) };
            return { body };
        }
        catch {
            return { error: jsonResponse(400, { ok: false, error: "invalid JSON body" }) };
        }
    };
    if (url.pathname === "/__dns/resolve") {
        if (method === "GET")
            return await resolveJson(nameParam || "", url.searchParams.get("type") || "TXT");
        if (!contentType.includes("application/json"))
            return jsonResponse(415, { ok: false, error: "JSON content-type is required" });
        const parsed = parseJsonBody();
        if (parsed.error)
            return parsed.error;
        return await resolveJson(String(parsed.body.name || ""), parsed.body.type || "TXT");
    }
    if (method === "GET" && nameParam && !url.searchParams.get("dns"))
        return await resolveJson(nameParam, url.searchParams.get("type") || "TXT");
    let queryBytes = null;
    if (method === "GET") {
        const dnsParam = url.searchParams.get("dns");
        if (!dnsParam)
            return jsonResponse(400, { ok: false, error: "dns query parameter is required" });
        if (dnsParam.length > 2048)
            return jsonResponse(413, { ok: false, error: "DNS query is too large" });
        try {
            queryBytes = base64UrlDecode(dnsParam);
        }
        catch {
            return jsonResponse(400, { ok: false, error: "dns query parameter is not base64url" });
        }
    }
    else if (method === "POST") {
        if (contentType.includes("application/json")) {
            const parsed = parseJsonBody();
            if (parsed.error)
                return parsed.error;
            return await resolveJson(String(parsed.body.name || ""), parsed.body.type || "TXT");
        }
        if (contentType && !contentType.startsWith("application/dns-message"))
            return jsonResponse(415, { ok: false, error: "application/dns-message content-type is required" });
        queryBytes = rawBytes;
    }
    if (!queryBytes || !queryBytes.length)
        return jsonResponse(400, { ok: false, error: "empty DNS query" });
    if (queryBytes.length > MAX_DNS_QUERY_BYTES)
        return jsonResponse(413, { ok: false, error: "DNS query is too large" });
    let wire;
    try {
        wire = await answerDnsQuery(queryBytes, resolver, opts);
    }
    catch (e) {
        return jsonResponse(500, { ok: false, error: e && e.message ? e.message : "DNS query failed" });
    }
    return {
        status: 200,
        headers: { "content-type": "application/dns-message", "cache-control": "no-store" },
        bytes: wire,
    };
}
