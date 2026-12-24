/* Mesh overlay core — multi-endpoint contacts and signed reach records.
 *
 * Trust model:
 *   - Transport is never authenticated. A WebSocket, Tor circuit, gateway or
 *     relay is only a middleman that stores and forwards bytes.
 *   - Local storage is an untrusted cache. Records are useful only after
 *     their owner signature, expiry, sequence, rotation and revocation are
 *     verified again.
 *   - The network is a commons because nobody controls all of it: every node
 *     may store and forward signed records, and receivers verify signatures
 *     directly.
 *
 * A contact is a key, not a hostname. One contact may have many endpoints:
 *   - fixed handles: email, phone (E.164) — stable addresses owned elsewhere;
 *   - leased handles: ip4, ip6, onion, node, relay — routing addresses that
 *     expire, can be shared with other nodes for public reach, and feed the
 *     peer-to-peer resource economy.
 *
 * No browser, store or network dependencies live here.
 */
import {
    canonicalJson,
    normalizeDnsName,
    MeshDnsCache,
    ONION_V3_RE,
} from "./mesh-dns-core.js";
import { normalizeE164 } from "./mesh-telephony-core.js";

export { MeshDnsCache, canonicalJson };

export const MESH_OVERLAY_VERSION = 1;
export const REACH_SUFFIX = ".reach.mesh";
export const MAX_REACH_RECORD_BYTES = 16384;
export const MAX_REACH_ENDPOINTS = 32;
export const MAX_REACH_CAPABILITIES = 16;
export const MAX_REACH_RECORD_TTL = 86400;
export const MAX_REACH_RECORD_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ENDPOINT_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
export const REACH_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_ENDPOINT_VALUE_LENGTH = 512;

export const ENDPOINT_HANDLES = Object.freeze({
    email: "fixed",
    phone: "fixed",
    ip4: "leased",
    ip6: "leased",
    onion: "leased",
    node: "leased",
    relay: "leased",
});
export const ENDPOINT_TRANSPORTS = Object.freeze({
    email: "email",
    phone: "pstn",
    ip4: "ip",
    ip6: "ip",
    onion: "tor",
    node: "mesh-relay",
    relay: "relay",
});
export const ENDPOINT_REACH = Object.freeze(["private", "shared", "public"]);
export const FIXED_ENDPOINT_KINDS = Object.freeze(["email", "phone"]);
export const LEASED_ENDPOINT_KINDS = Object.freeze(["ip4", "ip6", "onion", "node", "relay"]);

const NODE_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const REACH_LABEL_RE = /^[a-z0-9](?:[a-z0-9._-]{4,126}[a-z0-9])$/;
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const encoder = new TextEncoder();

const KIND_ALIASES = Object.freeze({
    ipv4: "ip4",
    ipv6: "ip6",
    tel: "phone",
    e164: "phone",
    mail: "email",
    tor: "onion",
    mesh: "node",
    nodeid: "node",
    ws: "relay",
    wss: "relay",
    url: "relay",
});

function cleanString(value, max = 256) {
    return String(value == null ? "" : value).trim().slice(0, max);
}

export function endpointHandleClass(kind) {
    const normalized = KIND_ALIASES[String(kind || "").toLowerCase()] || String(kind || "").toLowerCase();
    return ENDPOINT_HANDLES[normalized] || "";
}

export function endpointTransport(kind) {
    const normalized = KIND_ALIASES[String(kind || "").toLowerCase()] || String(kind || "").toLowerCase();
    return ENDPOINT_TRANSPORTS[normalized] || "";
}

function normalizeKind(kind) {
    const raw = cleanString(kind, 24).toLowerCase();
    const normalized = KIND_ALIASES[raw] || raw;
    if (!Object.prototype.hasOwnProperty.call(ENDPOINT_HANDLES, normalized))
        throw new Error("unsupported endpoint kind: " + kind);
    return normalized;
}

function normalizeEmail(input) {
    const email = cleanString(input, 254).toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email))
        throw new Error("email endpoint is invalid");
    return email;
}

function normalizeIp4(input) {
    const raw = cleanString(input, 64);
    if (!IPV4_RE.test(raw))
        throw new Error("IPv4 endpoint is invalid");
    const parts = raw.split(".").map((p) => {
        const n = Number(p);
        if (!Number.isInteger(n) || n < 0 || n > 255)
            throw new Error("IPv4 endpoint is invalid");
        return String(n);
    });
    return parts.join(".");
}

function normalizeIp6(input) {
    const raw = cleanString(input, 128).toLowerCase();
    if (!raw || raw.includes("%") || !raw.includes(":"))
        throw new Error("IPv6 endpoint is invalid");
    let host = "";
    try {
        host = new URL("http://[" + raw + "]/").hostname;
    }
    catch {
        throw new Error("IPv6 endpoint is invalid");
    }
    if (host.startsWith("[") && host.endsWith("]"))
        host = host.slice(1, -1);
    if (!host.includes(":"))
        throw new Error("IPv6 endpoint is invalid");
    return host.toLowerCase();
}

function normalizeRelayUrl(input) {
    const raw = cleanString(input, MAX_ENDPOINT_VALUE_LENGTH);
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new Error("relay endpoint URL is invalid");
    }
    if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol))
        throw new Error("relay endpoint must use ws, wss, http or https");
    if (!url.hostname || url.username || url.password)
        throw new Error("relay endpoint must not contain credentials");
    if (url.pathname.length > 256)
        throw new Error("relay endpoint path is too long");
    return url.toString();
}

function normalizePort(raw) {
    if (raw === undefined || raw === null || raw === "")
        return undefined;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("endpoint port is invalid");
    return port;
}

function normalizeCapabilities(input) {
    if (input === undefined)
        return undefined;
    if (!Array.isArray(input))
        throw new Error("endpoint capabilities must be an array");
    const out = [];
    for (const raw of input) {
        const cap = cleanString(raw, 32).toLowerCase();
        if (!cap)
            throw new Error("endpoint capability is invalid");
        if (!out.includes(cap))
            out.push(cap);
    }
    if (out.length > MAX_REACH_CAPABILITIES)
        throw new Error("too many endpoint capabilities");
    return out.sort();
}

function inferEndpointKind(value) {
    const raw = cleanString(value, MAX_ENDPOINT_VALUE_LENGTH);
    if (!raw)
        throw new Error("endpoint value is required");
    if (raw.includes("@"))
        return "email";
    if (/^(?:ws|wss|http|https):\/\//i.test(raw))
        return "relay";
    if (ONION_V3_RE.test(raw.toLowerCase()))
        return "onion";
    if (IPV4_RE.test(raw))
        return "ip4";
    if (raw.includes(":") && /^[0-9a-fA-F:]+$/.test(raw))
        return "ip6";
    if (/^\+?[\d\s().-]{7,}$/.test(raw) && raw.replace(/[^\d]/g, "").length >= 7)
        return "phone";
    return "node";
}

/** Normalize one endpoint into its canonical, signable shape. */
export function normalizeEndpoint(input) {
    let raw = input;
    if (typeof raw === "string")
        raw = { kind: inferEndpointKind(raw), value: raw };
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("endpoint must be an object");
    const valueInput = raw.value !== undefined ? raw.value
        : raw.address !== undefined ? raw.address
            : raw.url !== undefined ? raw.url
                : raw.handle !== undefined ? raw.handle
                    : raw.id !== undefined ? raw.id : "";
    const kind = normalizeKind(raw.kind !== undefined ? raw.kind : inferEndpointKind(valueInput));
    const handle = ENDPOINT_HANDLES[kind];
    const transport = ENDPOINT_TRANSPORTS[kind];
    let value;
    let port = normalizePort(raw.port);
    if (kind === "email")
        value = normalizeEmail(valueInput);
    else if (kind === "phone")
        value = normalizeE164(valueInput);
    else if (kind === "ip4")
        value = normalizeIp4(valueInput);
    else if (kind === "ip6")
        value = normalizeIp6(valueInput);
    else if (kind === "onion") {
        value = cleanString(valueInput, 80).toLowerCase();
        if (!ONION_V3_RE.test(value))
            throw new Error("onion endpoint must be a v3 onion address");
    }
    else if (kind === "node") {
        value = cleanString(valueInput, 128);
        if (!NODE_ID_RE.test(value))
            throw new Error("node endpoint id is invalid");
    }
    else {
        value = normalizeRelayUrl(valueInput);
        if (port === undefined && value.startsWith("ws")) {
            try { port = normalizePort(new URL(value).port); } catch { /* ignore */ }
        }
    }
    if (kind === "email" || kind === "phone")
        port = undefined;
    if (value.length > MAX_ENDPOINT_VALUE_LENGTH)
        throw new Error("endpoint value is too long");
    const reachRaw = raw.reach !== undefined ? raw.reach : raw.visibility;
    const reach = reachRaw === undefined || reachRaw === null || reachRaw === "" ? "shared" : cleanString(reachRaw, 16).toLowerCase();
    if (!ENDPOINT_REACH.includes(reach))
        throw new Error("endpoint reach must be private, shared or public");
    const endpoint = { kind, value, handle, transport, reach };
    if (port !== undefined)
        endpoint.port = port;
    const capabilities = normalizeCapabilities(raw.capabilities);
    if (capabilities && capabilities.length)
        endpoint.capabilities = capabilities;
    if (raw.priority !== undefined) {
        const priority = Number(raw.priority);
        if (!Number.isInteger(priority) || priority < 0 || priority > 1000)
            throw new Error("endpoint priority must be 0..1000");
        endpoint.priority = priority;
    }
    if (raw.label !== undefined && raw.label !== null && raw.label !== "") {
        const label = cleanString(raw.label, 64);
        if (label)
            endpoint.label = label;
    }
    if (handle === "leased") {
        if (raw.expiresAt !== undefined && raw.expiresAt !== null && raw.expiresAt !== 0) {
            const expiresAt = Number(raw.expiresAt);
            if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)
                throw new Error("leased endpoint expiresAt is invalid");
            endpoint.expiresAt = expiresAt;
        }
    }
    else if (raw.expiresAt !== undefined && raw.expiresAt !== null && raw.expiresAt !== 0) {
        throw new Error("fixed handle cannot carry a lease expiry");
    }
    return endpoint;
}

/** Stable dedupe key for an endpoint handle. */
export function endpointKey(endpoint) {
    const ep = normalizeEndpoint(endpoint);
    return ep.kind + ":" + ep.value + (ep.port !== undefined ? ":" + ep.port : "");
}

function mergeEndpointMetadata(base, incoming) {
    const capabilities = Array.from(new Set([...(base.capabilities || []), ...(incoming.capabilities || [])])).sort();
    return normalizeEndpoint({
        ...base,
        ...incoming,
        capabilities: capabilities.length ? capabilities : undefined,
    });
}

/** Normalize and dedupe a list of endpoints. Invalid entries are skipped unless strict. */
export function normalizeEndpointList(input, opts = {}) {
    const out = [];
    for (const raw of Array.isArray(input) ? input : []) {
        let ep;
        try {
            ep = normalizeEndpoint(raw);
        }
        catch (e) {
            if (opts.strict)
                throw e;
            continue;
        }
        const key = endpointKey(ep);
        const idx = out.findIndex((existing) => endpointKey(existing) === key);
        if (idx >= 0)
            out[idx] = mergeEndpointMetadata(out[idx], ep);
        else
            out.push(ep);
    }
    out.sort((a, b) => (a.priority ?? 500) - (b.priority ?? 500) || endpointKey(a).localeCompare(endpointKey(b)));
    return out.slice(0, Math.max(1, opts.max || MAX_REACH_ENDPOINTS));
}

/** Merge endpoint lists without losing old handles. */
export function mergeEndpointLists(existing, incoming, opts = {}) {
    return normalizeEndpointList([...(existing || []), ...(incoming || [])], opts);
}

/** Derive the full endpoint list from a contact card/record, including legacy
 * single-value fields. */
export function deriveContactEndpoints(contact) {
    if (!contact || typeof contact !== "object")
        return [];
    const raw = [];
    if (Array.isArray(contact.endpoints))
        raw.push(...contact.endpoints);
    const emails = [contact.email, ...(Array.isArray(contact.emails) ? contact.emails : [])].filter(Boolean);
    for (const email of emails)
        raw.push({ kind: "email", value: email });
    const phones = [contact.phone, ...(Array.isArray(contact.phones) ? contact.phones : [])].filter(Boolean);
    for (const phone of phones)
        raw.push({ kind: "phone", value: phone });
    if (contact.onion)
        raw.push({ kind: "onion", value: contact.onion, port: contact.onionPort });
    if (contact.nodeId || contact.deviceId)
        raw.push({ kind: "node", value: contact.nodeId || contact.deviceId });
    if (contact.relayUrl)
        raw.push({ kind: "relay", value: contact.relayUrl });
    return normalizeEndpointList(raw);
}

/** Choose usable endpoints for a contact in fallback order. Expired leases are
 * ignored; callers may filter by capability, transport or visibility. */
export function selectEndpoints(endpoints, opts = {}) {
    const now = opts.now ?? Date.now();
    const capability = opts.capability ? String(opts.capability).trim().toLowerCase() : "";
    const allowedKinds = opts.kinds ? new Set(opts.kinds.map((k) => KIND_ALIASES[String(k).toLowerCase()] || String(k).toLowerCase())) : null;
    const allowedTransports = opts.transports ? new Set(opts.transports.map((t) => String(t).toLowerCase())) : null;
    const allowedReach = opts.reach ? new Set(opts.reach.map((r) => String(r).toLowerCase())) : null;
    const order = Array.isArray(opts.order) ? opts.order.map((v) => String(v).toLowerCase()) : [];
    const usable = [];
    for (const raw of Array.isArray(endpoints) ? endpoints : []) {
        let ep;
        try {
            ep = normalizeEndpoint(raw);
        }
        catch {
            continue;
        }
        if (ep.handle === "leased" && ep.expiresAt !== undefined && ep.expiresAt <= now)
            continue;
        if (allowedKinds && !allowedKinds.has(ep.kind))
            continue;
        if (allowedTransports && !allowedTransports.has(ep.transport))
            continue;
        if (allowedReach && !allowedReach.has(ep.reach || "shared"))
            continue;
        if (capability && ep.capabilities && ep.capabilities.length && !ep.capabilities.includes(capability))
            continue;
        usable.push(ep);
    }
    const rank = (ep) => {
        const kindIdx = order.indexOf(ep.kind);
        if (kindIdx >= 0)
            return kindIdx;
        const transportIdx = order.indexOf(ep.transport);
        return transportIdx >= 0 ? transportIdx : 1000;
    };
    usable.sort((a, b) => rank(a) - rank(b) || (a.priority ?? 500) - (b.priority ?? 500) || endpointKey(a).localeCompare(endpointKey(b)));
    return usable;
}

export function pickEndpoint(endpoints, opts = {}) {
    return selectEndpoints(endpoints, opts)[0] || null;
}

/* ============================================================
 * Signed reach records
 * ============================================================ */

function normalizeReachLabel(nodeId) {
    const lower = cleanString(nodeId, 128).toLowerCase();
    if (!REACH_LABEL_RE.test(lower))
        throw new Error("reach nodeId must be 6..128 lowercase letters, digits, dots, hyphens or underscores");
    return lower;
}

export function reachName(nodeId) {
    return normalizeReachLabel(nodeId) + REACH_SUFFIX;
}

export function parseReachName(input) {
    let name;
    try {
        name = normalizeDnsName(input);
    }
    catch {
        return null;
    }
    if (!name.endsWith(REACH_SUFFIX))
        return null;
    const label = name.slice(0, -REACH_SUFFIX.length);
    if (!REACH_LABEL_RE.test(label))
        return null;
    return { nodeId: label, name };
}

function stripSignature(record) {
    const body = {};
    for (const key of Object.keys(record || {})) {
        if (key !== "signature")
            body[key] = record[key];
    }
    return body;
}

function stripRotationSignature(record) {
    const body = stripSignature(record);
    if (body.rotation) {
        const rotation = { ...body.rotation };
        delete rotation.signature;
        body.rotation = rotation;
    }
    return body;
}

export function reachRecordSigningString(record) {
    return "vision-mesh-reach-v1\n" + canonicalJson(stripSignature(record));
}

export function reachRotationSigningString(record) {
    return "vision-mesh-reach-rotate-v1\n" + canonicalJson(stripRotationSignature(record));
}

function normalizeReachCapabilities(input) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input))
        throw new Error("reach capabilities must be an array");
    const out = [];
    for (const raw of input) {
        const cap = cleanString(raw, 32).toLowerCase();
        if (!cap)
            throw new Error("reach capability is invalid");
        if (!out.includes(cap))
            out.push(cap);
    }
    if (out.length > MAX_REACH_CAPABILITIES)
        throw new Error("too many reach capabilities");
    return out.sort();
}

export function validateReachRecordShape(record) {
    const errors = [];
    if (!record || typeof record !== "object" || Array.isArray(record))
        return { ok: false, errors: ["record must be an object"] };
    if (record.v !== MESH_OVERLAY_VERSION)
        errors.push("record version must be " + MESH_OVERLAY_VERSION);
    if (record.kind !== "reach")
        errors.push("record kind must be reach");
    try {
        const canonical = normalizeDnsName(record.name);
        if (canonical !== record.name)
            errors.push("record name must be canonical lowercase");
        const parsed = parseReachName(record.name);
        if (!parsed)
            errors.push("record name must be <nodeId>.reach.mesh");
        else {
            const nodeId = cleanString(record.nodeId, 128);
            if (!NODE_ID_RE.test(nodeId))
                errors.push("record nodeId is invalid");
            else if (nodeId.toLowerCase() !== parsed.nodeId)
                errors.push("record nodeId does not match record name");
        }
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid record name");
    }
    if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024)
        errors.push("record owner public key is required");
    if (!Number.isSafeInteger(record.seq) || record.seq < 1)
        errors.push("record seq must be a positive integer");
    if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > MAX_REACH_RECORD_TTL)
        errors.push("record ttl must be 1.." + MAX_REACH_RECORD_TTL);
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        errors.push("record issuedAt is invalid");
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
        errors.push("record expiresAt must be after issuedAt");
    if (Number.isSafeInteger(record.issuedAt) && Number.isSafeInteger(record.expiresAt) && record.expiresAt - record.issuedAt > MAX_REACH_RECORD_LIFETIME_MS)
        errors.push("record lifetime is too long");
    if (record.revoked !== undefined && typeof record.revoked !== "boolean")
        errors.push("record revoked must be boolean");
    if (!Array.isArray(record.endpoints) || record.endpoints.length > MAX_REACH_ENDPOINTS)
        errors.push("record endpoints must be an array of at most " + MAX_REACH_ENDPOINTS);
    else {
        record.endpoints.forEach((raw, index) => {
            const prefix = "endpoints[" + index + "]";
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                errors.push(prefix + " must be an object");
                return;
            }
            let ep;
            try {
                ep = normalizeEndpoint(raw);
            }
            catch (e) {
                errors.push(prefix + " is invalid: " + (e && e.message ? e.message : String(e)));
                return;
            }
            if (canonicalJson(ep) !== canonicalJson(raw))
                errors.push(prefix + " must be canonical");
            if (ep.reach === "private")
                errors.push(prefix + " private endpoints cannot be published in a reach record");
            if (ep.handle === "leased") {
                if (!Number.isSafeInteger(ep.expiresAt))
                    errors.push(prefix + " leased handle requires a lease expiry");
                else if (Number.isSafeInteger(record.issuedAt) && ep.expiresAt <= record.issuedAt)
                    errors.push(prefix + " lease expiry must be after record issuedAt");
                else if (Number.isSafeInteger(record.expiresAt) && ep.expiresAt > record.expiresAt)
                    errors.push(prefix + " lease expiry cannot outlive the record");
            }
        });
    }
    if (record.capabilities !== undefined) {
        if (!Array.isArray(record.capabilities) || record.capabilities.length > MAX_REACH_CAPABILITIES)
            errors.push("record capabilities are invalid");
        else {
            try {
                if (canonicalJson(normalizeReachCapabilities(record.capabilities)) !== canonicalJson(record.capabilities))
                    errors.push("record capabilities must be canonical");
            }
            catch (e) {
                errors.push(e && e.message ? e.message : "record capabilities are invalid");
            }
        }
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
        size = MAX_REACH_RECORD_BYTES + 1;
    }
    if (size > MAX_REACH_RECORD_BYTES)
        errors.push("record is too large");
    return { ok: errors.length === 0, errors };
}

export async function createReachRecord(input, sign, signPrevious) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!input || typeof input !== "object")
        throw new Error("reach record input is required");
    const nodeId = cleanString(input.nodeId, 128);
    if (!NODE_ID_RE.test(nodeId))
        throw new Error("reach nodeId is required");
    const ttl = Math.trunc(input.ttl ?? 3600);
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + ttl * 1000);
    const endpoints = normalizeEndpointList(input.endpoints || [], { strict: true }).map((ep) => {
        if (ep.handle === "leased" && ep.expiresAt === undefined)
            return { ...ep, expiresAt: Math.min(expiresAt, issuedAt + MAX_ENDPOINT_LEASE_MS) };
        return ep;
    });
    const body = {
        v: MESH_OVERLAY_VERSION,
        kind: "reach",
        name: reachName(nodeId),
        nodeId,
        owner: String(input.owner || ""),
        endpoints,
        capabilities: normalizeReachCapabilities(input.capabilities),
        seq: Math.trunc(input.seq ?? issuedAt),
        ttl,
        issuedAt,
        expiresAt,
        revoked: input.revoked === true,
    };
    if (input.previousOwner) {
        if (typeof signPrevious !== "function")
            throw new Error("signPrevious function is required for key rotation");
        body.rotation = { from: String(input.previousOwner), signature: "pending" };
        const proof = await signPrevious(reachRotationSigningString(body));
        body.rotation = { from: String(input.previousOwner), signature: proof };
    }
    else if (input.rotation) {
        body.rotation = { ...input.rotation };
    }
    const check = validateReachRecordShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid mesh reach record: " + check.errors.join("; "));
    const signature = await sign(reachRecordSigningString(body));
    const record = { ...body, signature };
    const finalCheck = validateReachRecordShape(record);
    if (!finalCheck.ok)
        throw new Error("invalid signed mesh reach record: " + finalCheck.errors.join("; "));
    return record;
}

export async function verifyReachRecord(record, opts = {}) {
    const shape = validateReachRecordShape(record);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (opts.expectedName && record.name !== normalizeDnsName(opts.expectedName))
        return { ok: false, error: "record name does not match query" };
    if (record.issuedAt > now + REACH_CLOCK_SKEW_MS)
        return { ok: false, error: "record was issued in the future" };
    if (now > record.expiresAt)
        return { ok: false, error: "record has expired" };
    if (opts.pinnedKeys) {
        const pin = opts.pinnedKeys[record.name];
        if (pin && pin !== record.owner)
            return { ok: false, error: "record owner does not match pinned key" };
    }
    if (opts.verifySignature) {
        let valid = false;
        try {
            valid = await opts.verifySignature(record.owner, reachRecordSigningString(record), record.signature);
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
            proof = await opts.verifySignature(record.rotation.from, reachRotationSigningString(record), record.rotation.signature);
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
        if (record.seq === opts.existing.seq && reachRecordSigningString(record) !== reachRecordSigningString(opts.existing))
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

/** Client-side reach resolver with TTL cache, pinning and terminal
 * revocation tombstones. Every candidate is verified again on read. */
export class MeshReachResolver {
    constructor(opts = {}) {
        this.verifySignature = opts.verifySignature || null;
        this.lookupRecords = opts.lookupRecords || (async () => []);
        this.cache = opts.cache || new MeshDnsCache({ clock: opts.clock });
        this.clock = opts.clock || (() => Date.now());
        this.pinnedKeys = { ...(opts.pinnedKeys || {}) };
        this.revocations = opts.revocations || new Map();
        this.maxRevocations = Math.max(1, opts.maxRevocations || 256);
    }

    pinNode(nodeId, owner) {
        const name = reachName(nodeId);
        if (typeof owner !== "string" || !owner.trim())
            throw new Error("pinned owner key is required");
        this.pinnedKeys[name] = owner.trim();
    }

    unpinNode(nodeId) {
        try {
            delete this.pinnedKeys[reachName(nodeId)];
        }
        catch {
            /* ignore */
        }
    }

    _rememberRevocation(name, record) {
        const existing = this.revocations.get(name);
        if (existing && existing.seq > record.seq)
            return;
        if (this.revocations.size >= this.maxRevocations && !this.revocations.has(name)) {
            const oldest = this.revocations.keys().next().value;
            if (oldest !== undefined)
                this.revocations.delete(oldest);
        }
        this.revocations.set(name, { seq: record.seq, owner: record.owner, expiresAt: record.expiresAt });
    }

    async _baseRecordsFor(name, opts, now) {
        const pins = { ...this.pinnedKeys, ...(opts.pinnedKeys || {}) };
        let cached = opts.fresh ? null : this.cache.get(name, now);
        const tombstone = this.revocations.get(name) || null;
        if (cached && tombstone && cached.seq <= tombstone.seq) {
            this.cache.delete(name);
            cached = null;
        }
        let fetched = opts.records;
        if (!Array.isArray(fetched)) {
            try {
                fetched = await this.lookupRecords(name, opts);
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
            const result = await verifyReachRecord(candidate, {
                verifySignature: this.verifySignature,
                now,
                expectedName: name,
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
            const signing = reachRecordSigningString(result.record);
            if (!valid.some((v) => v.signing === signing))
                valid.push({ record: result.record, signing });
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
                const checked = await verifyReachRecord(chosen, {
                    verifySignature: this.verifySignature,
                    now,
                    expectedName: name,
                    pinnedKeys: pins,
                    existing: cached,
                });
                if (!checked.ok)
                    return { record: cached.owner === chosen.owner ? cached : null, rejected: rejected + 1 };
                chosen = checked.record;
            }
        }
        if (chosen.revoked) {
            this._rememberRevocation(name, chosen);
            this.cache.delete(name);
            return { record: null, rejected, revoked: true };
        }
        this.cache.put(name, chosen, now);
        return { record: chosen, rejected };
    }

    async resolveNode(nodeId, opts = {}) {
        let canonicalNode;
        let name;
        try {
            const raw = cleanString(nodeId, 128);
            if (!NODE_ID_RE.test(raw))
                throw new Error("reach nodeId is invalid");
            canonicalNode = raw;
            name = reachName(raw);
        }
        catch (e) {
            return { ok: false, code: "NXDOMAIN", error: e && e.message ? e.message : "invalid reach nodeId" };
        }
        const now = this.clock();
        const found = await this._baseRecordsFor(name, opts, now);
        if (!found.record) {
            if (found.revoked)
                return { ok: false, nodeId: canonicalNode, name, code: "NXDOMAIN", revoked: true, error: "reach record was revoked: " + canonicalNode };
            if (found.rejected > 0)
                return { ok: false, nodeId: canonicalNode, name, code: "SERVFAIL", error: "no valid signed reach record for " + canonicalNode };
            return { ok: false, nodeId: canonicalNode, name, code: "NXDOMAIN", error: "reach record not found: " + canonicalNode };
        }
        const verified = await verifyReachRecord(found.record, {
            verifySignature: this.verifySignature,
            now,
            expectedName: name,
            pinnedKeys: { ...this.pinnedKeys, ...(opts.pinnedKeys || {}) },
        });
        if (!verified.ok)
            return { ok: false, nodeId: canonicalNode, name, code: "SERVFAIL", error: verified.error };
        const record = verified.record;
        const visibility = opts.reach || ["shared", "public"];
        const endpoints = selectEndpoints(record.endpoints, {
            now,
            reach: visibility,
            capability: opts.capability,
            kinds: opts.kinds,
            transports: opts.transports,
            order: opts.order,
        });
        const ttl = Math.max(1, Math.min(record.ttl || 300, Math.floor((record.expiresAt - now) / 1000) || 1));
        return {
            ok: true,
            nodeId: record.nodeId,
            name,
            source: "record",
            owner: record.owner,
            endpoints,
            allEndpoints: record.endpoints.map((ep) => ({ ...ep })),
            capabilities: (record.capabilities || []).slice(),
            record,
            ttl,
        };
    }

    async resolveName(name, opts = {}) {
        const parsed = parseReachName(name);
        if (!parsed)
            return { ok: false, code: "NXDOMAIN", error: "invalid reach name" };
        return await this.resolveNode(parsed.nodeId, { ...opts, records: opts.records });
    }

    clearCache() {
        this.cache.clear();
    }
}

/* ============================================================
 * Signed contact cards
 * ============================================================ */

export function contactCardSigningString(card) {
    const body = {};
    for (const key of Object.keys(card || {})) {
        if (key !== "signature")
            body[key] = card[key];
    }
    return "vision-mesh-contact-v1\n" + canonicalJson(body);
}

export async function signContactCard(card, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!card || typeof card !== "object" || Array.isArray(card))
        throw new Error("contact card must be an object");
    const owner = cleanString(card.owner || card.pub, 1024);
    if (!owner)
        throw new Error("contact card owner public key is required");
    const endpoints = normalizeEndpointList(card.endpoints !== undefined ? card.endpoints : deriveContactEndpoints(card), { strict: true });
    const body = { ...card, v: 1, owner, endpoints };
    delete body.signature;
    const signature = await sign(contactCardSigningString(body));
    return { ...body, signature };
}

export async function verifyContactCard(card, opts = {}) {
    if (!card || typeof card !== "object" || Array.isArray(card))
        return { ok: false, error: "contact card must be an object" };
    let endpoints;
    try {
        endpoints = normalizeEndpointList(card.endpoints !== undefined ? card.endpoints : deriveContactEndpoints(card), { strict: true });
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : "contact card endpoints are invalid" };
    }
    if (card.signature === undefined)
        return { ok: true, signed: false, card, endpoints };
    if (typeof card.signature !== "string" || !card.signature.trim() || card.signature.length > 2048)
        return { ok: false, error: "contact card signature is invalid" };
    const owner = cleanString(card.owner, 1024);
    if (!owner)
        return { ok: false, error: "contact card owner public key is required" };
    if (card.pub && card.pub !== owner)
        return { ok: false, error: "contact card signing key does not match owner" };
    if (opts.expectedOwner && opts.expectedOwner !== owner)
        return { ok: false, error: "contact card owner does not match pinned key" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "signature verifier is required" };
    let valid = false;
    try {
        valid = await opts.verifySignature(owner, contactCardSigningString(card), card.signature);
    }
    catch {
        valid = false;
    }
    if (!valid)
        return { ok: false, error: "contact card signature is invalid" };
    return { ok: true, signed: true, owner, card, endpoints };
}
