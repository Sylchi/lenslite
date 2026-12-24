/* Mesh telephony core — pure numbering, signed number/provider records and
 * client-side resolution. No browser, store or network dependencies.
 *
 * Numbering model:
 *   - PSTN numbers are canonical E.164 strings (+<country><national>).
 *   - Each number has a signed record at <digits>.tel.mesh.
 *   - Each operator has a signed provider record at
 *     <provider-id>.provider.tel.mesh.
 *   - A number record carries an allocation proof signed by the provider key,
 *     binding the number to the owner device key, node id, capabilities and
 *     expiry. Clients verify both signatures and check that the provider's
 *     advertised prefix block covers the number.
 *
 * This module only implements numbering/identity. Call signaling, media and
 * the PSTN trunk adapter are separate layers.
 */
import {
    canonicalJson,
    normalizeDnsName,
    MeshDnsCache,
    ONION_V3_RE,
} from "./mesh-dns-core.js";
import { hostRandomBytes } from "./host-entropy.js";

export { MeshDnsCache };

export const MESH_TELEPHONY_VERSION = 1;
export const TEL_SUFFIX = ".tel.mesh";
export const PROVIDER_SUFFIX = ".provider.tel.mesh";
export const TEL_CAPABILITIES = Object.freeze(["voice", "sms", "mms", "voicemail"]);
export const MAX_TEL_RECORD_BYTES = 8192;
export const MAX_TEL_RECORD_TTL = 86400;
export const MAX_TEL_RECORD_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TEL_ALLOCATION_LIFETIME_MS = 5 * 365 * 24 * 60 * 60 * 1000;
export const MAX_TEL_ROUTES = 4;
export const MAX_TEL_PREFIXES = 32;
export const MAX_TEL_CAPABILITIES = 4;
export const TEL_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_TEL_MICROS = 1_000_000_000_000_000;
const PROVIDER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const PREFIX_RE = /^\+\d{1,15}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;

const encoder = new TextEncoder();

/** Validate and canonicalize an E.164 phone number. Accepts +, 00 or digits. */
export function normalizeE164(input) {
    let raw = String(input == null ? "" : input).trim();
    if (!raw)
        throw new Error("phone number is required");
    if (/^tel:/i.test(raw))
        raw = raw.slice(4);
    raw = raw.replace(/[\s().-]+/g, "");
    if (raw.startsWith("00"))
        raw = "+" + raw.slice(2);
    else if (!raw.startsWith("+")) {
        if (!/^\d+$/.test(raw))
            throw new Error("phone number must be in international E.164 format");
        raw = "+" + raw;
    }
    if (!/^\+\d+$/.test(raw))
        throw new Error("phone number contains unsupported characters");
    const digits = raw.slice(1);
    if (digits.length < 7 || digits.length > 15)
        throw new Error("phone number must contain 7..15 digits");
    if (digits.startsWith("0"))
        throw new Error("E.164 country code cannot start with 0");
    if (!E164_RE.test("+" + digits))
        throw new Error("invalid E.164 phone number");
    return "+" + digits;
}

export function phoneDigits(input) {
    return normalizeE164(input).slice(1);
}

/** DNS-compatible record name for an E.164 number. */
export function telephonyNumberName(input) {
    return phoneDigits(input) + TEL_SUFFIX;
}

export function normalizeProviderId(input) {
    const id = String(input == null ? "" : input).trim().toLowerCase();
    if (!PROVIDER_ID_RE.test(id))
        throw new Error("provider id must be 2..32 lowercase letters, digits or hyphens");
    return id;
}

export function telephonyProviderName(providerId) {
    return normalizeProviderId(providerId) + PROVIDER_SUFFIX;
}

export function parseTelephonyName(input) {
    let name;
    try {
        name = normalizeDnsName(input);
    }
    catch {
        return null;
    }
    if (!name.endsWith(TEL_SUFFIX))
        return null;
    if (name.endsWith(PROVIDER_SUFFIX)) {
        const providerId = name.slice(0, -PROVIDER_SUFFIX.length);
        try {
            if (normalizeProviderId(providerId) === providerId)
                return { kind: "provider", providerId, name };
        }
        catch {
            return null;
        }
        return null;
    }
    const label = name.slice(0, -TEL_SUFFIX.length);
    if (!/^\d{7,15}$/.test(label) || label.startsWith("0"))
        return null;
    try {
        const number = normalizeE164("+" + label);
        return { kind: "number", number, name };
    }
    catch {
        return null;
    }
}

export function normalizeCapabilities(input, opts = {}) {
    if (!Array.isArray(input))
        throw new Error("capabilities must be an array");
    const out = [];
    for (const raw of input) {
        const cap = String(raw || "").trim().toLowerCase();
        if (!TEL_CAPABILITIES.includes(cap))
            throw new Error("unsupported telephony capability: " + raw);
        if (!out.includes(cap))
            out.push(cap);
    }
    if (!out.length && !opts.allowEmpty)
        throw new Error("at least one telephony capability is required");
    if (out.length > MAX_TEL_CAPABILITIES)
        throw new Error("too many telephony capabilities");
    return out.sort();
}

export function normalizePrefix(input) {
    let raw = String(input == null ? "" : input).trim().replace(/[\s().-]+/g, "");
    if (raw.startsWith("00"))
        raw = "+" + raw.slice(2);
    else if (/^\d+$/.test(raw))
        raw = "+" + raw;
    if (!PREFIX_RE.test(raw) || raw.startsWith("+0"))
        throw new Error("prefix must be + followed by 1..15 digits");
    return raw;
}

export function normalizePrefixes(input) {
    if (!Array.isArray(input))
        throw new Error("prefixes must be an array");
    const out = [];
    for (const raw of input) {
        const prefix = normalizePrefix(raw);
        if (!out.includes(prefix))
            out.push(prefix);
    }
    if (out.length > MAX_TEL_PREFIXES)
        throw new Error("too many number prefixes");
    return out.sort();
}

export function normalizeRoutes(input, opts = {}) {
    if (input == null)
        input = [];
    if (!Array.isArray(input))
        throw new Error("routes must be an array");
    if (input.length > MAX_TEL_ROUTES)
        throw new Error("too many telephony routes");
    if (!input.length && !opts.allowEmpty)
        throw new Error("at least one telephony route is required");
    const out = [];
    for (const raw of input) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw new Error("route must be an object");
        const nodeId = String(raw.nodeId || "").trim();
        if (!nodeId || nodeId.length > 128)
            throw new Error("route nodeId is required");
        const route = { nodeId };
        if (raw.onion) {
            const onion = String(raw.onion).trim().toLowerCase();
            if (!ONION_V3_RE.test(onion))
                throw new Error("route onion must be a v3 onion address");
            route.onion = onion;
        }
        if (raw.priority !== undefined) {
            const priority = Number(raw.priority);
            if (!Number.isInteger(priority) || priority < 0 || priority > 1000)
                throw new Error("route priority must be 0..1000");
            route.priority = priority;
        }
        out.push(route);
    }
    return out.sort((a, b) => (a.priority ?? 500) - (b.priority ?? 500));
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

export function telephonyRecordSigningString(record) {
    return "vision-mesh-tel-v1\n" + canonicalJson(stripSignature(record));
}

export function telephonyRotationSigningString(record) {
    return "vision-mesh-tel-rotate-v1\n" + canonicalJson(stripRotationSignature(record));
}

export function telephonyAllocationSigningString(allocation) {
    return "vision-mesh-tel-allocate-v1\n" + canonicalJson(stripSignature(allocation));
}

export function validateAllocationShape(allocation) {
    const errors = [];
    if (!allocation || typeof allocation !== "object" || Array.isArray(allocation))
        return { ok: false, errors: ["allocation must be an object"] };
    if (allocation.v !== MESH_TELEPHONY_VERSION)
        errors.push("allocation version must be " + MESH_TELEPHONY_VERSION);
    try {
        if (normalizeE164(allocation.number) !== allocation.number)
            errors.push("allocation number must be canonical E.164");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid allocation number");
    }
    if (typeof allocation.nodeId !== "string" || !allocation.nodeId.trim() || allocation.nodeId.length > 128)
        errors.push("allocation nodeId is required");
    if (typeof allocation.owner !== "string" || !allocation.owner.trim() || allocation.owner.length > 1024)
        errors.push("allocation owner public key is required");
    try {
        if (normalizeProviderId(allocation.providerId) !== allocation.providerId)
            errors.push("allocation providerId must be canonical");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid allocation providerId");
    }
    if (typeof allocation.providerKey !== "string" || !allocation.providerKey.trim() || allocation.providerKey.length > 1024)
        errors.push("allocation providerKey is required");
    if (!Array.isArray(allocation.capabilities) || !allocation.capabilities.length || allocation.capabilities.length > MAX_TEL_CAPABILITIES)
        errors.push("allocation capabilities are invalid");
    else {
        const seen = new Set();
        for (const cap of allocation.capabilities) {
            if (!TEL_CAPABILITIES.includes(cap) || seen.has(cap))
                errors.push("allocation capability is invalid: " + cap);
            seen.add(cap);
        }
    }
    if (!Number.isSafeInteger(allocation.issuedAt) || allocation.issuedAt < 0)
        errors.push("allocation issuedAt is invalid");
    if (!Number.isSafeInteger(allocation.expiresAt) || allocation.expiresAt <= allocation.issuedAt)
        errors.push("allocation expiresAt must be after issuedAt");
    if (Number.isSafeInteger(allocation.issuedAt) && Number.isSafeInteger(allocation.expiresAt) && allocation.expiresAt - allocation.issuedAt > MAX_TEL_ALLOCATION_LIFETIME_MS)
        errors.push("allocation lifetime is too long");
    if (typeof allocation.signature !== "string" || !allocation.signature.trim() || allocation.signature.length > 2048)
        errors.push("allocation signature is required");
    let size = 0;
    try {
        size = encoder.encode(JSON.stringify(allocation)).length;
    }
    catch {
        size = MAX_TEL_RECORD_BYTES + 1;
    }
    if (size > MAX_TEL_RECORD_BYTES)
        errors.push("allocation is too large");
    return { ok: errors.length === 0, errors };
}

function validateCommonShape(record, errors) {
    if (record.v !== MESH_TELEPHONY_VERSION)
        errors.push("record version must be " + MESH_TELEPHONY_VERSION);
    if (record.kind !== "provider" && record.kind !== "number")
        errors.push("record kind must be provider or number");
    try {
        if (normalizeDnsName(record.name) !== record.name)
            errors.push("record name must be canonical lowercase");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid record name");
    }
    if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024)
        errors.push("record owner public key is required");
    if (!Number.isSafeInteger(record.seq) || record.seq < 1)
        errors.push("record seq must be a positive integer");
    if (!Number.isInteger(record.ttl) || record.ttl < 1 || record.ttl > MAX_TEL_RECORD_TTL)
        errors.push("record ttl must be 1.." + MAX_TEL_RECORD_TTL);
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        errors.push("record issuedAt is invalid");
    if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
        errors.push("record expiresAt must be after issuedAt");
    if (Number.isSafeInteger(record.issuedAt) && Number.isSafeInteger(record.expiresAt) && record.expiresAt - record.issuedAt > MAX_TEL_RECORD_LIFETIME_MS)
        errors.push("record lifetime is too long");
    if (record.revoked !== undefined && typeof record.revoked !== "boolean")
        errors.push("record revoked must be boolean");
    if (record.rotation !== undefined) {
        if (!record.rotation || typeof record.rotation !== "object" || typeof record.rotation.from !== "string" || !record.rotation.from.trim() || typeof record.rotation.signature !== "string" || !record.rotation.signature.trim())
            errors.push("record rotation proof is invalid");
    }
    if (typeof record.signature !== "string" || !record.signature.trim() || record.signature.length > 2048)
        errors.push("record signature is required");
}

function validateCapabilityList(list, label, errors, opts = {}) {
    if (!Array.isArray(list) || list.length > MAX_TEL_CAPABILITIES || (!list.length && !opts.allowEmpty)) {
        errors.push(label + " is invalid");
        return;
    }
    const seen = new Set();
    for (const cap of list) {
        if (!TEL_CAPABILITIES.includes(cap) || seen.has(cap))
            errors.push(label + " contains an invalid capability: " + cap);
        seen.add(cap);
    }
}

function validateProviderShape(record, errors) {
    try {
        if (normalizeProviderId(record.providerId) !== record.providerId)
            errors.push("providerId must be canonical");
        if (telephonyProviderName(record.providerId) !== record.name)
            errors.push("provider record name does not match providerId");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid providerId");
    }
    if (!Array.isArray(record.prefixes) || record.prefixes.length > MAX_TEL_PREFIXES || (!record.prefixes.length && record.revoked !== true))
        errors.push("provider prefixes are invalid");
    else {
        const seen = new Set();
        for (const prefix of record.prefixes) {
            if (typeof prefix !== "string" || !PREFIX_RE.test(prefix) || prefix.startsWith("+0") || seen.has(prefix))
                errors.push("provider prefix is invalid: " + prefix);
            seen.add(prefix);
        }
    }
    validateCapabilityList(record.capabilities, "provider capabilities", errors, { allowEmpty: record.revoked === true });
    if (record.nodeId !== undefined && (typeof record.nodeId !== "string" || record.nodeId.length > 128))
        errors.push("provider nodeId is invalid");
    if (record.regions !== undefined) {
        if (!Array.isArray(record.regions) || record.regions.length > 16 || record.regions.some((r) => typeof r !== "string" || !r.trim() || r.length > 64))
            errors.push("provider regions are invalid");
    }
    if (record.pricing !== undefined) {
        if (!record.pricing || typeof record.pricing !== "object" || Array.isArray(record.pricing))
            errors.push("provider pricing is invalid");
        else {
            for (const key of ["voicePerMinuteMicros", "smsMicros"]) {
                const value = record.pricing[key];
                if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > MAX_TEL_MICROS))
                    errors.push("provider pricing." + key + " is invalid");
            }
        }
    }
}

function validateNumberShape(record, errors) {
    try {
        if (normalizeE164(record.number) !== record.number)
            errors.push("number must be canonical E.164");
        if (telephonyNumberName(record.number) !== record.name)
            errors.push("number record name does not match number");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid phone number");
    }
    try {
        if (normalizeProviderId(record.providerId) !== record.providerId)
            errors.push("providerId must be canonical");
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid providerId");
    }
    if (typeof record.providerKey !== "string" || !record.providerKey.trim() || record.providerKey.length > 1024)
        errors.push("providerKey is required");
    validateCapabilityList(record.capabilities, "number capabilities", errors, { allowEmpty: record.revoked === true });
    if (!Array.isArray(record.routes) || record.routes.length > MAX_TEL_ROUTES) {
        errors.push("number routes are invalid");
    }
    else {
        for (let i = 0; i < record.routes.length; i++) {
            const route = record.routes[i];
            if (!route || typeof route !== "object" || Array.isArray(route) || typeof route.nodeId !== "string" || !route.nodeId.trim() || route.nodeId.length > 128)
                errors.push("routes[" + i + "].nodeId is invalid");
            else {
                if (route.onion !== undefined && route.onion !== "" && (typeof route.onion !== "string" || !ONION_V3_RE.test(route.onion)))
                    errors.push("routes[" + i + "].onion is invalid");
                if (route.priority !== undefined && (!Number.isInteger(route.priority) || route.priority < 0 || route.priority > 1000))
                    errors.push("routes[" + i + "].priority is invalid");
            }
        }
    }
    if (record.allocation !== undefined) {
        const alloc = validateAllocationShape(record.allocation);
        if (!alloc.ok)
            errors.push(...alloc.errors.map((e) => "allocation: " + e));
    }
    else if (record.revoked !== true) {
        errors.push("number record requires a provider allocation proof");
    }
}

export function validateTelephonyRecordShape(record) {
    const errors = [];
    if (!record || typeof record !== "object" || Array.isArray(record))
        return { ok: false, errors: ["record must be an object"] };
    let size = 0;
    try {
        size = encoder.encode(JSON.stringify(record)).length;
    }
    catch {
        size = MAX_TEL_RECORD_BYTES + 1;
    }
    if (size > MAX_TEL_RECORD_BYTES)
        errors.push("record is too large");
    validateCommonShape(record, errors);
    if (record.kind === "provider")
        validateProviderShape(record, errors);
    else if (record.kind === "number")
        validateNumberShape(record, errors);
    return { ok: errors.length === 0, errors };
}

export async function createAllocationProof(input, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + 365 * 24 * 60 * 60 * 1000);
    const body = {
        v: MESH_TELEPHONY_VERSION,
        number: normalizeE164(input.number),
        nodeId: String(input.nodeId || ""),
        owner: String(input.owner || ""),
        providerId: normalizeProviderId(input.providerId),
        providerKey: String(input.providerKey || ""),
        capabilities: normalizeCapabilities(input.capabilities || TEL_CAPABILITIES),
        issuedAt,
        expiresAt,
    };
    const check = validateAllocationShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid telephony allocation: " + check.errors.join("; "));
    const signature = await sign(telephonyAllocationSigningString(body));
    const allocation = { ...body, signature };
    const finalCheck = validateAllocationShape(allocation);
    if (!finalCheck.ok)
        throw new Error("invalid signed telephony allocation: " + finalCheck.errors.join("; "));
    return allocation;
}

export async function createProviderRecord(input, sign, signPrevious) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    const providerId = normalizeProviderId(input.providerId);
    const ttl = Math.trunc(input.ttl ?? 300);
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + ttl * 1000);
    const body = {
        v: MESH_TELEPHONY_VERSION,
        kind: "provider",
        providerId,
        name: telephonyProviderName(providerId),
        owner: String(input.owner || ""),
        nodeId: input.nodeId ? String(input.nodeId) : undefined,
        prefixes: normalizePrefixes(input.prefixes || []),
        capabilities: normalizeCapabilities(input.capabilities || TEL_CAPABILITIES, { allowEmpty: input.revoked === true }),
        regions: Array.isArray(input.regions) ? input.regions.map((r) => String(r)) : undefined,
        pricing: input.pricing && typeof input.pricing === "object" ? { ...input.pricing } : undefined,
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
        const previousSignature = await signPrevious(telephonyRotationSigningString(body));
        body.rotation = { from: String(input.previousOwner), signature: previousSignature };
    }
    else if (input.rotation) {
        body.rotation = { ...input.rotation };
    }
    const check = validateTelephonyRecordShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid telephony provider record: " + check.errors.join("; "));
    const signature = await sign(telephonyRecordSigningString(body));
    const record = { ...body, signature };
    const finalCheck = validateTelephonyRecordShape(record);
    if (!finalCheck.ok)
        throw new Error("invalid signed telephony provider record: " + finalCheck.errors.join("; "));
    return record;
}

export async function createNumberRecord(input, sign, signPrevious) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    const number = normalizeE164(input.number);
    const providerId = normalizeProviderId(input.providerId);
    const ttl = Math.trunc(input.ttl ?? 300);
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + ttl * 1000);
    const body = {
        v: MESH_TELEPHONY_VERSION,
        kind: "number",
        number,
        name: telephonyNumberName(number),
        owner: String(input.owner || ""),
        providerId,
        providerKey: String(input.providerKey || ""),
        capabilities: normalizeCapabilities(input.capabilities || TEL_CAPABILITIES, { allowEmpty: input.revoked === true }),
        routes: normalizeRoutes(input.routes || [], { allowEmpty: input.revoked === true }),
        allocation: input.allocation ? { ...input.allocation } : undefined,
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
        const previousSignature = await signPrevious(telephonyRotationSigningString(body));
        body.rotation = { from: String(input.previousOwner), signature: previousSignature };
    }
    else if (input.rotation) {
        body.rotation = { ...input.rotation };
    }
    const check = validateTelephonyRecordShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid telephony number record: " + check.errors.join("; "));
    const signature = await sign(telephonyRecordSigningString(body));
    const record = { ...body, signature };
    const finalCheck = validateTelephonyRecordShape(record);
    if (!finalCheck.ok)
        throw new Error("invalid signed telephony number record: " + finalCheck.errors.join("; "));
    return record;
}

async function verifyLifecycleRecord(record, opts, signingString, validateShape) {
    const shape = validateShape(record);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (opts.expectedName && record.name !== normalizeDnsName(opts.expectedName))
        return { ok: false, error: "record name does not match query" };
    if (opts.expectedKind && record.kind !== opts.expectedKind)
        return { ok: false, error: "record kind does not match expected kind" };
    if (record.issuedAt > now + TEL_CLOCK_SKEW_MS)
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
            valid = await opts.verifySignature(record.owner, signingString(record), record.signature);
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
            proof = await opts.verifySignature(record.rotation.from, telephonyRotationSigningString(record), record.rotation.signature);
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
        if (record.seq === opts.existing.seq && signingString(record) !== signingString(opts.existing))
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

export async function verifyProviderRecord(record, opts = {}) {
    const result = await verifyLifecycleRecord(record, { ...opts, expectedKind: "provider" }, telephonyRecordSigningString, validateTelephonyRecordShape);
    if (!result.ok)
        return result;
    if (opts.pinnedProviderKeys) {
        const pin = opts.pinnedProviderKeys[result.record.providerId] || opts.pinnedProviderKeys[result.record.name];
        if (pin && pin !== result.record.owner)
            return { ok: false, error: "provider key does not match pinned provider key" };
    }
    return result;
}

function verifyNumberLifecycle(record, opts = {}) {
    return verifyLifecycleRecord(record, { ...opts, expectedKind: "number" }, telephonyRecordSigningString, validateTelephonyRecordShape);
}

export async function verifyAllocationProof(allocation, opts = {}) {
    const shape = validateAllocationShape(allocation);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (opts.expectedNumber && allocation.number !== normalizeE164(opts.expectedNumber))
        return { ok: false, error: "allocation number does not match" };
    if (opts.expectedNodeId && allocation.nodeId !== opts.expectedNodeId)
        return { ok: false, error: "allocation nodeId does not match" };
    if (opts.expectedOwner && allocation.owner !== opts.expectedOwner)
        return { ok: false, error: "allocation owner does not match" };
    if (opts.expectedProviderId && allocation.providerId !== normalizeProviderId(opts.expectedProviderId))
        return { ok: false, error: "allocation providerId does not match" };
    if (opts.expectedProviderKey && allocation.providerKey !== opts.expectedProviderKey)
        return { ok: false, error: "allocation providerKey does not match" };
    if (allocation.issuedAt > now + TEL_CLOCK_SKEW_MS)
        return { ok: false, error: "allocation was issued in the future" };
    if (now > allocation.expiresAt)
        return { ok: false, error: "allocation has expired" };
    if (opts.expectedCapabilities && !opts.expectedCapabilities.every((cap) => allocation.capabilities.includes(cap)))
        return { ok: false, error: "allocation does not cover the requested capabilities" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "signature verifier is required" };
    let valid = false;
    try {
        valid = await opts.verifySignature(allocation.providerKey, telephonyAllocationSigningString(allocation), allocation.signature);
    }
    catch {
        valid = false;
    }
    if (!valid)
        return { ok: false, error: "allocation signature is invalid" };
    return { ok: true, allocation: { ...allocation } };
}

export async function verifyNumberRecord(record, opts = {}) {
    const base = await verifyNumberLifecycle(record, opts);
    if (!base.ok)
        return base;
    const rec = base.record;
    if (rec.revoked)
        return base;
    const now = opts.now ?? Date.now();
    const allocation = await verifyAllocationProof(rec.allocation, {
        verifySignature: opts.verifySignature,
        now,
        expectedNumber: rec.number,
        expectedProviderId: rec.providerId,
        expectedProviderKey: rec.providerKey,
        expectedCapabilities: rec.capabilities,
    });
    if (!allocation.ok)
        return { ok: false, error: "number allocation is invalid: " + allocation.error };
    // The allocation binds the original owner. A proven key rotation may move
    // the record to a new owner; a further rotation requires provider reissue.
    if (rec.allocation.owner !== rec.owner && !(rec.rotation && rec.allocation.owner === rec.rotation.from))
        return { ok: false, error: "number allocation owner does not match" };
    if (rec.allocation.expiresAt < rec.expiresAt)
        return { ok: false, error: "number record outlives its provider allocation" };
    if (!opts.providerRecord && opts.requireProvider !== false)
        return { ok: false, error: "provider record is required to verify a number allocation" };
    if (opts.providerRecord) {
        const provider = await verifyProviderRecord(opts.providerRecord, {
            verifySignature: opts.verifySignature,
            now,
            expectedName: telephonyProviderName(rec.providerId),
            pinnedKeys: opts.pinnedKeys,
            pinnedProviderKeys: opts.pinnedProviderKeys,
        });
        if (!provider.ok)
            return { ok: false, error: "provider record is invalid: " + provider.error };
        if (provider.record.providerId !== rec.providerId)
            return { ok: false, error: "provider record does not match number provider" };
        if (provider.record.owner !== rec.providerKey)
            return { ok: false, error: "number provider key does not match provider record" };
        if (!provider.record.prefixes.some((prefix) => rec.number.startsWith(prefix)))
            return { ok: false, error: "provider is not authorized for this number prefix" };
        if (!rec.capabilities.every((cap) => provider.record.capabilities.includes(cap)))
            return { ok: false, error: "provider does not advertise the number capabilities" };
    }
    return base;
}

/** Client-side resolver with TTL cache, pinning and revocation tombstones. */
export class MeshTelephonyResolver {
    constructor(opts = {}) {
        this.verifySignature = opts.verifySignature || null;
        this.lookupRecords = opts.lookupRecords || (async () => []);
        this.lookupProvider = opts.lookupProvider || null;
        this.cache = opts.cache || new MeshDnsCache({ clock: opts.clock });
        this.clock = opts.clock || (() => Date.now());
        this.pinnedKeys = { ...(opts.pinnedKeys || {}) };
        this.pinnedProviderKeys = { ...(opts.pinnedProviderKeys || {}) };
        this.revocations = opts.revocations || new Map();
        this.maxRevocations = Math.max(1, opts.maxRevocations || 256);
    }

    pinNumber(number, owner) {
        const name = telephonyNumberName(number);
        if (typeof owner !== "string" || !owner.trim())
            throw new Error("pinned owner key is required");
        this.pinnedKeys[name] = owner.trim();
    }

    pinProvider(providerId, owner) {
        const id = normalizeProviderId(providerId);
        if (typeof owner !== "string" || !owner.trim())
            throw new Error("pinned provider key is required");
        this.pinnedProviderKeys[id] = owner.trim();
        this.pinnedKeys[telephonyProviderName(id)] = owner.trim();
    }

    unpinNumber(number) {
        try {
            delete this.pinnedKeys[telephonyNumberName(number)];
        }
        catch {
            /* ignore */
        }
    }

    unpinProvider(providerId) {
        try {
            const id = normalizeProviderId(providerId);
            delete this.pinnedProviderKeys[id];
            delete this.pinnedKeys[telephonyProviderName(id)];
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

    async _baseRecordsFor(name, kind, opts, now) {
        const pins = { ...this.pinnedKeys, ...(opts.pinnedKeys || {}) };
        const providerPins = { ...this.pinnedProviderKeys, ...(opts.pinnedProviderKeys || {}) };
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

        const verify = kind === "provider"
            ? (candidate, options) => verifyProviderRecord(candidate, options)
            : (candidate, options) => verifyNumberLifecycle(candidate, options);
        const baseOpts = {
            verifySignature: this.verifySignature,
            now,
            expectedName: name,
            pinnedKeys: pins,
            pinnedProviderKeys: providerPins,
        };
        let rejected = 0;
        const valid = [];
        for (const candidate of candidates) {
            const result = await verify(candidate, baseOpts);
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
            const signing = telephonyRecordSigningString(result.record);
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
                const checked = await verify(chosen, { ...baseOpts, existing: cached });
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

    async _providerRecordFor(providerId, opts, now) {
        if (opts.providerRecord)
            return opts.providerRecord;
        if (this.lookupProvider) {
            try {
                const result = await this.lookupProvider(providerId, opts);
                if (Array.isArray(result))
                    return result[0] || null;
                if (result && result.record)
                    return result.record;
                if (result)
                    return result;
            }
            catch {
                /* fall back to the generic directory lookup */
            }
        }
        if (opts.records === undefined) {
            const result = await this._baseRecordsFor(telephonyProviderName(providerId), "provider", { ...opts, fresh: false }, now);
            return result.record;
        }
        return null;
    }

    async resolveProvider(providerId, opts = {}) {
        let id;
        let name;
        try {
            id = normalizeProviderId(providerId);
            name = telephonyProviderName(id);
        }
        catch (e) {
            return { ok: false, code: "NXDOMAIN", error: e && e.message ? e.message : "invalid provider id" };
        }
        const now = this.clock();
        const found = await this._baseRecordsFor(name, "provider", opts, now);
        if (!found.record) {
            if (found.revoked)
                return { ok: false, providerId: id, name, code: "NXDOMAIN", revoked: true, error: "telephony provider was revoked: " + id };
            if (found.rejected > 0)
                return { ok: false, providerId: id, name, code: "SERVFAIL", error: "no valid signed provider record for " + id };
            return { ok: false, providerId: id, name, code: "NXDOMAIN", error: "telephony provider not found: " + id };
        }
        const verified = await verifyProviderRecord(found.record, {
            verifySignature: this.verifySignature,
            now,
            expectedName: name,
            pinnedKeys: { ...this.pinnedKeys, ...(opts.pinnedKeys || {}) },
            pinnedProviderKeys: { ...this.pinnedProviderKeys, ...(opts.pinnedProviderKeys || {}) },
        });
        if (!verified.ok)
            return { ok: false, providerId: id, name, code: "SERVFAIL", error: verified.error };
        const record = verified.record;
        const ttl = Math.max(1, Math.min(record.ttl || 300, Math.floor((record.expiresAt - now) / 1000) || 1));
        return {
            ok: true,
            providerId: id,
            name,
            source: "record",
            owner: record.owner,
            prefixes: record.prefixes.slice(),
            capabilities: record.capabilities.slice(),
            pricing: record.pricing ? { ...record.pricing } : null,
            record,
            ttl,
        };
    }

    async resolveNumber(input, opts = {}) {
        let number;
        let name;
        try {
            number = normalizeE164(input);
            name = telephonyNumberName(number);
        }
        catch (e) {
            return { ok: false, code: "NXDOMAIN", error: e && e.message ? e.message : "invalid phone number" };
        }
        const now = this.clock();
        const found = await this._baseRecordsFor(name, "number", opts, now);
        if (!found.record) {
            if (found.revoked)
                return { ok: false, number, name, code: "NXDOMAIN", revoked: true, error: "phone number was revoked: " + number };
            if (found.rejected > 0)
                return { ok: false, number, name, code: "SERVFAIL", error: "no valid signed number record for " + number };
            return { ok: false, number, name, code: "NXDOMAIN", error: "phone number not found: " + number };
        }
        const providerRecord = await this._providerRecordFor(found.record.providerId, opts, now);
        const verified = await verifyNumberRecord(found.record, {
            verifySignature: this.verifySignature,
            now,
            providerRecord,
            pinnedKeys: { ...this.pinnedKeys, ...(opts.pinnedKeys || {}) },
            pinnedProviderKeys: { ...this.pinnedProviderKeys, ...(opts.pinnedProviderKeys || {}) },
        });
        if (!verified.ok)
            return { ok: false, number, name, code: "SERVFAIL", error: verified.error };
        const record = verified.record;
        const ttl = Math.max(1, Math.min(record.ttl || 300, Math.floor((record.expiresAt - now) / 1000) || 1, Math.floor((record.allocation.expiresAt - now) / 1000) || 1));
        return {
            ok: true,
            number,
            name,
            source: "record",
            owner: record.owner,
            providerId: record.providerId,
            providerKey: record.providerKey,
            capabilities: record.capabilities.slice(),
            routes: record.routes.map((r) => ({ ...r })),
            allocation: { ...record.allocation },
            record,
            ttl,
        };
    }

    clearCache() {
        this.cache.clear();
    }
}

/* ============================================================
 * Call targets, signaling sessions and budgeted pricing
 *
 * Mesh-native identities and PSTN E.164 numbers are deliberately distinct
 * address types. Raw digits are never treated as a mesh node id; mesh targets
 * use the explicit "mesh:<nodeId-or-host>" form. Call signaling only carries
 * opaque WebRTC SDP/ICE data; media never traverses the signaling directory.
 * ============================================================ */
export const CALL_PROTOCOL_VERSION = 1;
export const MESH_CALL_PREFIX = "mesh:";
export const CALL_SIGNAL_TYPES = Object.freeze([
    "offer", "ringing", "answer", "reject", "hangup", "hold", "resume", "ice", "renegotiate", "error",
]);
export const CALL_STATES = Object.freeze(["ringing", "active", "held", "ended"]);
export const MAX_CALL_SIGNAL_BYTES = 32768;
export const MAX_CALL_SDP_BYTES = 16384;
export const MAX_CALL_ID_LENGTH = 96;
export const MAX_CALL_REASON_LENGTH = 160;
export const DEFAULT_BILLING_GRANULARITY_MS = 60000;
export const TEL_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;
export const TEL_SIGNAL_MAX_AGE_MS = 60 * 60 * 1000;
const MESH_CALL_ADDR_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const CALL_PEER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Explicitly classify a call target. PSTN numbers and mesh identities never
 * share a namespace: E.164 is "+digits", mesh targets are "mesh:<id>". */
export function classifyCallTarget(input) {
    const raw = String(input == null ? "" : input).trim();
    if (!raw)
        throw new Error("call target is required");
    if (raw.toLowerCase().startsWith(MESH_CALL_PREFIX)) {
        const id = raw.slice(MESH_CALL_PREFIX.length).trim();
        if (!id || !MESH_CALL_ADDR_RE.test(id))
            throw new Error("invalid mesh call identity");
        return { kind: "mesh", nodeId: id, address: MESH_CALL_PREFIX + id };
    }
    if (raw.startsWith("+") || raw.startsWith("00") || /^tel:/i.test(raw)) {
        const number = normalizeE164(raw);
        return { kind: "pstn", number, address: number };
    }
    throw new Error("call target must be an E.164 number or mesh:<nodeId>");
}

export function formatMeshCallAddress(nodeId) {
    const id = String(nodeId == null ? "" : nodeId).trim();
    if (!id || !MESH_CALL_ADDR_RE.test(id))
        throw new Error("invalid mesh call identity");
    return MESH_CALL_PREFIX + id;
}

export function normalizeCallId(input) {
    const id = String(input == null ? "" : input).trim();
    if (!CALL_ID_RE.test(id) || id.length > MAX_CALL_ID_LENGTH)
        throw new Error("call id is invalid");
    return id;
}

export function createCallId(prefix = "call") {
    const p = String(prefix || "call").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "call";
    const bytes = hostRandomBytes(12);
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    const token = (typeof btoa === "function" ? btoa(bin) : Buffer.from(bytes).toString("base64"))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return normalizeCallId(p + "_" + token);
}

export function validateCallSignal(signal) {
    const errors = [];
    if (!signal || typeof signal !== "object" || Array.isArray(signal))
        return { ok: false, errors: ["call signal must be an object"] };
    if (signal.v !== CALL_PROTOCOL_VERSION)
        errors.push("call signal version must be " + CALL_PROTOCOL_VERSION);
    if (!CALL_SIGNAL_TYPES.includes(signal.type))
        errors.push("unsupported call signal type: " + signal.type);
    try {
        normalizeCallId(signal.callId);
    }
    catch (e) {
        errors.push(e && e.message ? e.message : "invalid call id");
    }
    if (signal.from !== undefined) {
        if (typeof signal.from !== "string" || !signal.from.trim() || signal.from.length > 128)
            errors.push("signal from is invalid");
    }
    if (signal.to !== undefined) {
        if (typeof signal.to !== "string" || !signal.to.trim() || signal.to.length > 128)
            errors.push("signal to is invalid");
    }
    if (signal.seq !== undefined && (!Number.isSafeInteger(signal.seq) || signal.seq < 0))
        errors.push("signal seq must be a non-negative integer");
    if (signal.sdp !== undefined) {
        if (typeof signal.sdp !== "string" || signal.sdp.length > MAX_CALL_SDP_BYTES)
            errors.push("signal sdp is invalid or too large");
    }
    if (signal.candidate !== undefined) {
        if (!signal.candidate || typeof signal.candidate !== "object" || Array.isArray(signal.candidate))
            errors.push("signal candidate must be an object");
    }
    if (signal.reason !== undefined) {
        if (typeof signal.reason !== "string" || signal.reason.length > MAX_CALL_REASON_LENGTH)
            errors.push("signal reason is invalid");
    }
    if (signal.owner !== undefined && (typeof signal.owner !== "string" || !signal.owner.trim() || signal.owner.length > 1024))
        errors.push("signal owner public key is invalid");
    if (signal.issuedAt !== undefined && (!Number.isSafeInteger(signal.issuedAt) || signal.issuedAt < 0))
        errors.push("signal issuedAt is invalid");
    if (signal.signature !== undefined && (typeof signal.signature !== "string" || !signal.signature.trim() || signal.signature.length > 2048))
        errors.push("signal signature is invalid");
    let size = 0;
    try {
        size = encoder.encode(JSON.stringify(signal)).length;
    }
    catch {
        size = MAX_CALL_SIGNAL_BYTES + 1;
    }
    if (size > MAX_CALL_SIGNAL_BYTES)
        errors.push("call signal is too large");
    return { ok: errors.length === 0, errors };
}

function normalizeMicros(value, label) {
    if (value === undefined)
        return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_TEL_MICROS)
        throw new Error(label + " must be a non-negative safe integer");
    return n;
}

/** Validate a per-minute / per-message pricing object. Pricing is budgeted
 * time credit, not a blind 1-MESH-per-symbol charge. */
export function normalizeCallPricing(input) {
    if (input == null)
        return { voicePerMinuteMicros: 0, relayPerMinuteMicros: 0, smsMicros: 0, billingGranularityMs: DEFAULT_BILLING_GRANULARITY_MS };
    if (typeof input !== "object" || Array.isArray(input))
        throw new Error("call pricing must be an object");
    const voice = normalizeMicros(input.voicePerMinuteMicros, "voicePerMinuteMicros") ?? 0;
    const relay = normalizeMicros(input.relayPerMinuteMicros, "relayPerMinuteMicros") ?? 0;
    const sms = normalizeMicros(input.smsMicros, "smsMicros") ?? 0;
    let granularity = input.billingGranularityMs === undefined ? DEFAULT_BILLING_GRANULARITY_MS : Number(input.billingGranularityMs);
    if (!Number.isInteger(granularity) || granularity < 1000 || granularity > 60000 || granularity % 1000 !== 0)
        throw new Error("billingGranularityMs must be 1000..60000 in whole seconds");
    return {
        voicePerMinuteMicros: voice,
        relayPerMinuteMicros: relay,
        smsMicros: sms,
        billingGranularityMs: granularity,
    };
}

function chargeForDuration(elapsedMs, perMinuteMicros, granularityMs) {
    if (!perMinuteMicros)
        return 0;
    const ms = Math.max(0, Math.trunc(Number(elapsedMs) || 0));
    if (!ms)
        return 0;
    const units = Math.ceil(ms / granularityMs);
    const perUnit = Math.ceil((perMinuteMicros * granularityMs) / 60000);
    const total = units * perUnit;
    if (!Number.isSafeInteger(total) || total > MAX_TEL_MICROS)
        throw new Error("call charge exceeds supported range");
    return total;
}

export function voiceChargeMicros(elapsedMs, pricing) {
    const p = normalizeCallPricing(pricing);
    return chargeForDuration(elapsedMs, p.voicePerMinuteMicros, p.billingGranularityMs);
}

export function relayChargeMicros(elapsedMs, pricing) {
    const p = normalizeCallPricing(pricing);
    return chargeForDuration(elapsedMs, p.relayPerMinuteMicros, p.billingGranularityMs);
}

/** Total voice + relay charge for a call duration. */
export function callChargeMicros(elapsedMs, pricing) {
    const p = normalizeCallPricing(pricing);
    const voice = chargeForDuration(elapsedMs, p.voicePerMinuteMicros, p.billingGranularityMs);
    const relay = chargeForDuration(elapsedMs, p.relayPerMinuteMicros, p.billingGranularityMs);
    const total = voice + relay;
    if (!Number.isSafeInteger(total) || total > MAX_TEL_MICROS)
        throw new Error("call charge exceeds supported range");
    return total;
}

export function smsChargeMicros(parts, pricing) {
    const p = normalizeCallPricing(pricing);
    const count = Math.max(1, Math.trunc(Number(parts) || 1));
    const total = p.smsMicros * count;
    if (!Number.isSafeInteger(total) || total > MAX_TEL_MICROS)
        throw new Error("SMS charge exceeds supported range");
    return total;
}

/** Maximum active call duration affordable by a fixed budget. Because billing
 * is per started granularity unit, the result is a whole number of units. */
export function maxCallDurationMs(budgetMicros, pricing) {
    const budget = normalizeMicros(budgetMicros, "budgetMicros") ?? 0;
    const p = normalizeCallPricing(pricing);
    const voiceUnit = p.voicePerMinuteMicros ? Math.ceil((p.voicePerMinuteMicros * p.billingGranularityMs) / 60000) : 0;
    const relayUnit = p.relayPerMinuteMicros ? Math.ceil((p.relayPerMinuteMicros * p.billingGranularityMs) / 60000) : 0;
    const perUnit = voiceUnit + relayUnit;
    if (!perUnit)
        return Infinity;
    const units = Math.floor(budget / perUnit);
    const ms = units * p.billingGranularityMs;
    return Number.isSafeInteger(ms) ? ms : Math.floor(Number.MAX_SAFE_INTEGER / p.billingGranularityMs) * p.billingGranularityMs;
}

export function callWithinBudget(elapsedMs, budgetMicros, pricing) {
    return callChargeMicros(elapsedMs, pricing) <= (normalizeMicros(budgetMicros, "budgetMicros") ?? 0);
}

export function createCallBudget(input = {}) {
    const budgetMicros = normalizeMicros(input.budgetMicros, "budgetMicros") ?? 0;
    const pricing = normalizeCallPricing(input.pricing);
    return {
        budgetMicros,
        pricing,
        spentMicros: 0,
        remainingMicros: budgetMicros,
        maxDurationMs: maxCallDurationMs(budgetMicros, pricing),
        exhausted: false,
    };
}

export function settleCallBudget(budget, elapsedMs) {
    if (!budget || typeof budget !== "object")
        throw new Error("call budget is required");
    const charge = callChargeMicros(elapsedMs, budget.pricing);
    const cap = normalizeMicros(budget.budgetMicros, "budgetMicros") ?? 0;
    const spent = Math.min(cap, charge);
    return {
        ...budget,
        spentMicros: spent,
        remainingMicros: Math.max(0, cap - spent),
        chargedMicros: charge,
        exhausted: charge >= cap,
        withinBudget: charge <= cap,
    };
}

export function createCallSession(input = {}) {
    const direction = input.direction === "inbound" ? "inbound" : input.direction === "outbound" ? "outbound" : "";
    if (!direction)
        throw new Error("call direction must be inbound or outbound");
    const callId = input.callId ? normalizeCallId(input.callId) : createCallId();
    const peer = String(input.peer || "").trim();
    if (!peer || !CALL_PEER_RE.test(peer))
        throw new Error("call peer node id is required");
    const at = Math.trunc(input.now ?? Date.now());
    let target = null;
    if (input.target !== undefined && input.target !== null && input.target !== "")
        target = classifyCallTarget(input.target);
    const pricing = normalizeCallPricing(input.pricing);
    const budgetMicros = normalizeMicros(input.budgetMicros, "budgetMicros") ?? 0;
    return {
        v: CALL_PROTOCOL_VERSION,
        callId,
        direction,
        state: "ringing",
        peer,
        target,
        from: input.from ? String(input.from) : "",
        to: input.to ? String(input.to) : "",
        muted: false,
        createdAt: at,
        updatedAt: at,
        answeredAt: 0,
        endedAt: 0,
        endReason: "",
        pricing,
        budgetMicros,
        lastSignalSeq: -1,
    };
}

const END_REASONS = {
    reject: "rejected",
    hangup: "hangup",
    cancel: "cancelled",
    timeout: "timeout",
    failed: "failed",
    "budget-exhausted": "budget-exhausted",
};

/** Pure call state machine. Returns a new session; invalid transitions throw. */
export function applyCallEvent(session, event, at = Date.now()) {
    if (!session || typeof session !== "object" || !CALL_STATES.includes(session.state))
        throw new Error("invalid call session");
    const type = typeof event === "string" ? event : String(event?.type || "");
    const when = Math.trunc(at);
    const next = { ...session, updatedAt: when };
    if (typeof event === "object" && event && Number.isSafeInteger(event.seq)) {
        if (event.seq <= (session.lastSignalSeq ?? -1))
            throw new Error("call signal sequence must increase");
        next.lastSignalSeq = event.seq;
    }
    if (session.state === "ended") {
        if (type === "hangup")
            return next;
        throw new Error("call session has already ended");
    }
    if (type === "answer") {
        if (session.state !== "ringing")
            throw new Error("call can only be answered while ringing");
        next.state = "active";
        next.answeredAt = when;
        return next;
    }
    if (type === "reject") {
        if (session.state !== "ringing")
            throw new Error("call can only be rejected while ringing");
        next.state = "ended";
        next.endedAt = when;
        next.endReason = END_REASONS.reject;
        return next;
    }
    if (type === "hangup" || type === "cancel" || type === "timeout" || type === "failed" || type === "budget-exhausted") {
        if (type === "cancel" && session.state !== "ringing")
            throw new Error("call can only be cancelled while ringing");
        if (type === "budget-exhausted" && session.state !== "active" && session.state !== "held")
            throw new Error("budget exhaustion only applies to an answered call");
        next.state = "ended";
        next.endedAt = when;
        next.endReason = END_REASONS[type] || type;
        return next;
    }
    if (type === "hold") {
        if (session.state !== "active")
            throw new Error("only an active call can be held");
        next.state = "held";
        return next;
    }
    if (type === "resume") {
        if (session.state !== "held")
            throw new Error("only a held call can be resumed");
        next.state = "active";
        return next;
    }
    if (type === "offer" || type === "ringing" || type === "ice" || type === "renegotiate" || type === "error") {
        if (type === "offer" && session.state !== "ringing")
            throw new Error("offer is only valid while ringing");
        if (type === "ringing" && session.state !== "ringing")
            throw new Error("ringing is only valid while ringing");
        if (type === "renegotiate" && session.state !== "active")
            throw new Error("renegotiation requires an active call");
        return next;
    }
    throw new Error("unsupported call event: " + type);
}

export function callDurationMs(session, nowMs = Date.now()) {
    if (!session || !session.answeredAt)
        return 0;
    const end = session.endedAt || Math.trunc(nowMs);
    return Math.max(0, end - session.answeredAt);
}


/* ============================================================
 * Transport-independent proofs
 *
 * No WebSocket, Tor circuit, gateway node id or local store is trusted.
 * Requests and call signals carry an explicit owner public key and a
 * signature over canonical JSON; receivers verify it directly. Transport
 * relays are only middlemen that store and forward bytes.
 * ============================================================ */
export function telephonyRequestSigningString(request) {
    const body = {};
    for (const key of Object.keys(request || {})) {
        if (key === "signature" || key === "id")
            continue;
        body[key] = request[key];
    }
    return "vision-mesh-tel-request-v1\n" + canonicalJson(body);
}

export async function signTelephonyRequest(request, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!request || typeof request !== "object" || Array.isArray(request))
        throw new Error("telephony request must be an object");
    const owner = typeof request.owner === "string" ? request.owner.trim() : "";
    if (!owner)
        throw new Error("telephony request owner public key is required");
    if (!Number.isSafeInteger(request.issuedAt) || request.issuedAt < 0)
        throw new Error("telephony request issuedAt is required");
    const signature = await sign(telephonyRequestSigningString(request));
    return { ...request, owner, signature };
}

export async function verifyTelephonyRequest(request, opts = {}) {
    if (!request || typeof request !== "object" || Array.isArray(request))
        return { ok: false, error: "telephony request must be an object" };
    const owner = typeof request.owner === "string" ? request.owner.trim() : "";
    if (!owner || owner.length > 1024)
        return { ok: false, error: "telephony request owner public key is required" };
    if (!Number.isSafeInteger(request.issuedAt) || request.issuedAt < 0)
        return { ok: false, error: "telephony request issuedAt is required" };
    const now = opts.now ?? Date.now();
    const maxAge = opts.maxAgeMs ?? TEL_REQUEST_MAX_AGE_MS;
    if (request.issuedAt > now + TEL_CLOCK_SKEW_MS)
        return { ok: false, error: "telephony request was issued in the future" };
    if (now - request.issuedAt > maxAge)
        return { ok: false, error: "telephony request is stale" };
    if (typeof request.signature !== "string" || !request.signature.trim() || request.signature.length > 2048)
        return { ok: false, error: "telephony request signature is required" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "signature verifier is required" };
    let valid = false;
    try {
        valid = await opts.verifySignature(owner, telephonyRequestSigningString(request), request.signature);
    }
    catch {
        valid = false;
    }
    if (!valid)
        return { ok: false, error: "telephony request signature is invalid" };
    return { ok: true, owner, request };
}

export function callSignalSigningString(signal) {
    const body = {};
    for (const key of Object.keys(signal || {})) {
        if (key === "signature")
            continue;
        body[key] = signal[key];
    }
    return "vision-mesh-tel-signal-v1\n" + canonicalJson(body);
}

export async function signCallSignal(signal, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    const check = validateCallSignal(signal);
    if (!check.ok)
        throw new Error("invalid call signal: " + check.errors.join("; "));
    const owner = typeof signal.owner === "string" ? signal.owner.trim() : "";
    if (!owner)
        throw new Error("call signal owner public key is required");
    if (!Number.isSafeInteger(signal.issuedAt) || signal.issuedAt < 0)
        throw new Error("call signal issuedAt is required");
    const signature = await sign(callSignalSigningString({ ...signal, owner }));
    return { ...signal, owner, signature };
}

export async function verifyCallSignal(signal, opts = {}) {
    const check = validateCallSignal(signal);
    if (!check.ok)
        return { ok: false, error: check.errors.join("; ") };
    const owner = typeof signal.owner === "string" ? signal.owner.trim() : "";
    if (!owner)
        return { ok: false, error: "call signal owner public key is required" };
    if (!Number.isSafeInteger(signal.issuedAt) || signal.issuedAt < 0)
        return { ok: false, error: "call signal issuedAt is required" };
    const now = opts.now ?? Date.now();
    const maxAge = opts.maxAgeMs ?? TEL_SIGNAL_MAX_AGE_MS;
    if (signal.issuedAt > now + TEL_CLOCK_SKEW_MS)
        return { ok: false, error: "call signal was issued in the future" };
    if (now - signal.issuedAt > maxAge)
        return { ok: false, error: "call signal is stale" };
    if (opts.expectedOwner && signal.owner !== opts.expectedOwner)
        return { ok: false, error: "call signal owner does not match" };
    if (typeof signal.signature !== "string" || !signal.signature.trim() || signal.signature.length > 2048)
        return { ok: false, error: "call signal signature is required" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "signature verifier is required" };
    let valid = false;
    try {
        valid = await opts.verifySignature(signal.owner, callSignalSigningString(signal), signal.signature);
    }
    catch {
        valid = false;
    }
    if (!valid)
        return { ok: false, error: "call signal signature is invalid" };
    return { ok: true, signal };
}
