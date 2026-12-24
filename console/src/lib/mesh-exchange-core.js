/* Mesh exchange core — self-sovereign resource tokens, signed offers and
 * per-node event-log chains. No browser, store, WebCrypto or network
 * dependencies live here.
 *
 * Model:
 *   - There is no central ledger. Every node keeps its own append-only,
 *     hash-linked, signed event log — that log is its chain.
 *   - A resource is always traded for another resource. Tokens are either
 *     built-in resource units (MESH time, CPU, GPU, storage, ...) or custom
 *     symbols. Every node can issue credits for resources it provides.
 *   - Offers, trade acceptances and cancellations are standalone signed
 *     objects. Transport is never authenticated: peers verify signatures and
 *     keep their own mirrored trade event in their own chain.
 *   - Local storage is only a cache; chains are re-verified (hash links,
 *     sequence, signatures, balance semantics) before balances are trusted.
 */
import { canonicalJson } from "./mesh-dns-core.js";

export { canonicalJson };

export const MESH_EXCHANGE_VERSION = 1;
export const EXCHANGE_OFFER_PREFIX = "vision-mesh-exchange-offer-v1\n";
export const EXCHANGE_TRADE_PREFIX = "vision-mesh-exchange-trade-v1\n";
export const EXCHANGE_CANCEL_PREFIX = "vision-mesh-exchange-cancel-v1\n";
export const EXCHANGE_CHAIN_PREFIX = "vision-mesh-exchange-event-v1\n";
export const EXCHANGE_PROFILE_PREFIX = "vision-mesh-exchange-profile-v1\n";

export const MAX_OFFER_BYTES = 8192;
export const MAX_OFFER_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_OFFER_MEMO = 200;
export const MAX_TRADE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const EXCHANGE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_CHAIN_EVENTS = 10000;
export const MAX_CHAIN_BODY_BYTES = 8192;
export const MAX_TOKEN_META = 16;
export const MAX_PROFILE_RESOURCES = 16;
export const MAX_PROFILE_CAPABILITIES = 32;
export const MAX_PROFILE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();
const ID_RE = /^[A-Za-z0-9_.:-]{4,96}$/;
const NODE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOKEN_RE = /^[A-Z0-9][A-Z0-9._-]{1,23}$/;
const ROLE_ALIASES = Object.freeze({
    lb: "load-balancer",
    loadbalancer: "load-balancer",
    "load_balancer": "load-balancer",
    "load-balancer": "load-balancer",
    loadbalancing: "load-balancer",
    compile: "compiler",
    compier: "compiler",
    "storage-node": "storage",
    storage_node: "storage",
    "storage node": "storage",
    registry: "ripe",
    routing: "asn",
    network: "relay",
    bandwidth: "relay",
});
const TOKEN_ALIASES = Object.freeze({
    TIME: "MESH",
    ONLINE: "MESH",
    COMPILE: "COMPILER",
    COMP: "COMPILER",
    BANDWIDTH: "RELAY",
    NETWORK: "RELAY",
    REGISTRY: "RIPE",
    "STORAGE-NODE": "STORAGE",
    STORAGE_NODE: "STORAGE",
    LOADBALANCER: "LB",
    "LOAD-BALANCER": "LB",
    LOAD_BALANCER: "LB",
    ROUTING: "ASN",
});

/** Built-in resource tokens. Every role a node can perform maps to one. */
export const RESOURCE_TOKENS = Object.freeze({
    MESH: {
        symbol: "MESH",
        name: "MESH time credit",
        unit: "milliseconds online",
        decimals: 6,
        category: "time",
        description: "Earned per millisecond online, spent per symbol transferred; also usable in resource-for-resource swaps.",
    },
    CPU: {
        symbol: "CPU",
        name: "CPU time",
        unit: "cpu-ms",
        decimals: 0,
        category: "compute",
        description: "CPU execution time provided by a node.",
    },
    GPU: {
        symbol: "GPU",
        name: "GPU time",
        unit: "gpu-ms",
        decimals: 0,
        category: "compute",
        description: "GPU execution time provided by a node.",
    },
    COMPILER: {
        symbol: "COMPILER",
        name: "Compiler time",
        unit: "compile-ms",
        decimals: 0,
        category: "compute",
        description: "Compilation and build service time.",
    },
    STORAGE: {
        symbol: "STORAGE",
        name: "Storage",
        unit: "byte-hours",
        decimals: 0,
        category: "storage",
        description: "Durable storage capacity leased to peers.",
    },
    CACHE: {
        symbol: "CACHE",
        name: "Cache",
        unit: "byte-hours",
        decimals: 0,
        category: "storage",
        description: "Cache capacity and store-and-forward buffering.",
    },
    RELAY: {
        symbol: "RELAY",
        name: "Relay bandwidth",
        unit: "bytes forwarded",
        decimals: 0,
        category: "network",
        description: "Store-and-forward relay traffic carried for peers.",
    },
    GATEWAY: {
        symbol: "GATEWAY",
        name: "Gateway service",
        unit: "requests",
        decimals: 0,
        category: "network",
        description: "Gateway, rendezvous and mailbox service.",
    },
    LB: {
        symbol: "LB",
        name: "Load balancing",
        unit: "requests",
        decimals: 0,
        category: "network",
        description: "Load-balanced request routing.",
    },
    ASN: {
        symbol: "ASN",
        name: "ASN routing",
        unit: "prefix-days",
        decimals: 0,
        category: "network",
        description: "ASN-like routing and reachability announcements.",
    },
    RIPE: {
        symbol: "RIPE",
        name: "Registry records",
        unit: "record-days",
        decimals: 0,
        category: "registry",
        description: "Registry / RIPE-like allocation and delegation records.",
    },
});

/** Every node can perform every role: gateway, RIPE, ASN, compiler, storage,
 * load balancer, cache, CPU, GPU and relay. */
export const NODE_ROLES = Object.freeze({
    gateway: { id: "gateway", label: "Gateway", token: "GATEWAY", capability: "gateway", description: "Serve as a gateway, rendezvous or mailbox node." },
    ripe: { id: "ripe", label: "RIPE / registry", token: "RIPE", capability: "ripe", description: "Keep registry-style records and delegations for peers." },
    asn: { id: "asn", label: "ASN / routing", token: "ASN", capability: "asn", description: "Advertise routing and reachability like an ASN." },
    compiler: { id: "compiler", label: "Compiler", token: "COMPILER", capability: "compiler", description: "Compile WASI/WASM workloads for peers." },
    storage: { id: "storage", label: "Storage node", token: "STORAGE", capability: "storage", description: "Store encrypted content and volume data." },
    "load-balancer": { id: "load-balancer", label: "Load balancer", token: "LB", capability: "load-balancer", description: "Distribute requests across available peers." },
    cache: { id: "cache", label: "Cache", token: "CACHE", capability: "cache", description: "Cache content and store-and-forward buffers." },
    cpu: { id: "cpu", label: "CPU", token: "CPU", capability: "cpu", description: "Offer general CPU execution time." },
    gpu: { id: "gpu", label: "GPU", token: "GPU", capability: "gpu", description: "Offer GPU execution time." },
    relay: { id: "relay", label: "Relay / bandwidth", token: "RELAY", capability: "relay", description: "Forward signed data and messages for peers." },
});
export const NODE_ROLE_IDS = Object.freeze(Object.keys(NODE_ROLES));
export const CHAIN_EVENT_KINDS = Object.freeze(["genesis", "profile", "issue", "burn", "offer", "cancel", "trade"]);

function cleanString(value, max = 256) {
    return String(value == null ? "" : value).trim().slice(0, max);
}

function isSafeInt(value) {
    return Number.isSafeInteger(value);
}

function isPositiveAmount(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function isPubKey(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 1024;
}

function stripSignature(value) {
    const body = {};
    for (const key of Object.keys(value || {})) {
        if (key !== "signature")
            body[key] = value[key];
    }
    return body;
}

function stripSignatureAndHash(value) {
    const body = {};
    for (const key of Object.keys(value || {})) {
        if (key !== "signature" && key !== "hash")
            body[key] = value[key];
    }
    return body;
}

function jsonBytes(value) {
    try {
        return encoder.encode(JSON.stringify(value)).length;
    }
    catch {
        return MAX_OFFER_BYTES + MAX_CHAIN_BODY_BYTES + 1;
    }
}

function randomSuffix() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/* ============================================================
 * Resource tokens and amounts
 * ============================================================ */

export function normalizeTokenId(input) {
    let raw = input;
    if (raw && typeof raw === "object")
        raw = raw.symbol !== undefined ? raw.symbol : raw.token !== undefined ? raw.token : raw.id;
    let text = String(raw == null ? "" : raw).trim().toUpperCase();
    if (!text)
        throw new Error("token is required");
    if (TOKEN_ALIASES[text])
        text = TOKEN_ALIASES[text];
    if (RESOURCE_TOKENS[text])
        return text;
    if (!TOKEN_RE.test(text))
        throw new Error("token symbol is invalid");
    return text;
}

export function normalizeTokenMeta(input) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("token metadata must be an object");
    const symbol = normalizeTokenId(input.symbol !== undefined ? input.symbol : input.token !== undefined ? input.token : input.id);
    const name = cleanString(input.name !== undefined ? input.name : symbol, 64) || symbol;
    const unit = cleanString(input.unit !== undefined ? input.unit : "units", 48) || "units";
    const decimals = input.decimals === undefined ? 0 : Number(input.decimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9)
        throw new Error("token decimals must be 0..9");
    return { symbol, name, unit, decimals };
}

function normalizeTokenMetaMap(input) {
    if (input === undefined)
        return undefined;
    if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("tokenMeta must be an object");
    const out = {};
    const keys = Object.keys(input);
    if (keys.length > MAX_TOKEN_META)
        throw new Error("too many token metadata entries");
    for (const key of keys) {
        const id = normalizeTokenId(key);
        const meta = normalizeTokenMeta({ ...input[key], symbol: id });
        if (meta.symbol !== id)
            throw new Error("token metadata key does not match symbol");
        out[id] = meta;
    }
    return out;
}

/** Resolve built-in or custom token metadata. `meta` may be a map, an array or
 * one descriptor. Unknown custom tokens default to whole units. */
export function tokenInfo(tokenId, meta) {
    const id = normalizeTokenId(tokenId);
    if (RESOURCE_TOKENS[id])
        return { ...RESOURCE_TOKENS[id] };
    let candidate = null;
    if (Array.isArray(meta))
        candidate = meta.find((entry) => {
            if (!entry || typeof entry !== "object")
                return false;
            try {
                return normalizeTokenId(entry.symbol !== undefined ? entry.symbol : entry.token !== undefined ? entry.token : entry.id) === id;
            }
            catch {
                return false;
            }
        }) || null;
    else if (meta && typeof meta === "object") {
        if (meta[id])
            candidate = meta[id];
        else {
            try {
                const sym = meta.symbol !== undefined ? meta.symbol : meta.token !== undefined ? meta.token : meta.id;
                if (sym !== undefined && normalizeTokenId(sym) === id)
                    candidate = meta;
            }
            catch {
                candidate = null;
            }
        }
    }
    if (candidate) {
        try {
            return { ...normalizeTokenMeta({ ...candidate, symbol: id }), category: "custom", custom: true };
        }
        catch {
            /* fall through to generic descriptor */
        }
    }
    return { symbol: id, name: id, unit: "units", decimals: 0, category: "custom", custom: true };
}

/** Parse a human amount into integer base units. Returns null when invalid. */
export function parseTokenAmount(input, tokenId, meta) {
    let info;
    try {
        info = tokenInfo(tokenId, meta);
    }
    catch {
        return null;
    }
    if (typeof input === "number") {
        if (!Number.isSafeInteger(input) || input < 0)
            return null;
        return input;
    }
    const raw = String(input == null ? "" : input).trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw))
        return null;
    const [whole, frac = ""] = raw.split(".");
    if (frac.length > info.decimals)
        return null;
    let value;
    try {
        const fracPart = info.decimals ? BigInt((frac + "0".repeat(info.decimals)).slice(0, info.decimals) || "0") : 0n;
        value = BigInt(whole) * (10n ** BigInt(info.decimals)) + fracPart;
    }
    catch {
        return null;
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
        return null;
    return Number(value);
}

/** Format integer base units as a decimal string. */
export function formatTokenAmount(amount, tokenId, meta) {
    let info;
    try {
        info = tokenInfo(tokenId, meta);
    }
    catch {
        info = { decimals: 0 };
    }
    const n = Math.trunc(Number(amount) || 0);
    const neg = n < 0;
    const abs = Math.abs(n);
    const base = 10 ** info.decimals;
    const whole = Math.floor(abs / base);
    const frac = info.decimals ? String(abs % base).padStart(info.decimals, "0").replace(/0+$/, "") : "";
    return (neg ? "-" : "") + String(whole) + (frac ? "." + frac : "");
}

/* ============================================================
 * Node roles and signed profiles
 * ============================================================ */

export function normalizeRoleId(input) {
    const raw = cleanString(input, 32).toLowerCase();
    if (!raw)
        throw new Error("node role is required");
    const id = ROLE_ALIASES[raw] || raw;
    if (!Object.prototype.hasOwnProperty.call(NODE_ROLES, id))
        throw new Error("unsupported node role: " + input);
    return id;
}

/** Normalize roles from an array or a boolean map, in canonical catalog order. */
export function normalizeNodeRoles(input) {
    let raw;
    if (Array.isArray(input))
        raw = input;
    else if (input && typeof input === "object")
        raw = Object.keys(input).filter((key) => input[key]);
    else if (input === undefined || input === null)
        raw = [];
    else
        throw new Error("node roles must be an array or map");
    const set = new Set();
    for (const entry of raw)
        set.add(normalizeRoleId(entry));
    return NODE_ROLE_IDS.filter((id) => set.has(id));
}

export function roleCapabilities(roles) {
    const out = new Set();
    for (const role of normalizeNodeRoles(roles)) {
        out.add(NODE_ROLES[role].capability);
        out.add(NODE_ROLES[role].token.toLowerCase());
    }
    return [...out].sort();
}

function normalizeCapabilities(input) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input))
        throw new Error("capabilities must be an array");
    const out = new Set();
    for (const raw of input) {
        const cap = cleanString(raw, 32).toLowerCase();
        if (!cap)
            throw new Error("capability is invalid");
        out.add(cap);
    }
    if (out.size > MAX_PROFILE_CAPABILITIES)
        throw new Error("too many capabilities");
    return [...out].sort();
}

function normalizeResources(input) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input))
        throw new Error("resources must be an array");
    const out = [];
    for (const raw of input) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw new Error("resource entry must be an object");
        const token = normalizeTokenId(raw.token !== undefined ? raw.token : raw.symbol);
        const entry = { token };
        if (raw.capacity !== undefined && raw.capacity !== null) {
            const cap = Number(raw.capacity);
            if (!Number.isSafeInteger(cap) || cap < 0)
                throw new Error("resource capacity must be a non-negative integer");
            entry.capacity = cap;
        }
        out.push(entry);
    }
    if (out.length > MAX_PROFILE_RESOURCES)
        throw new Error("too many resources");
    out.sort((a, b) => a.token.localeCompare(b.token));
    return out;
}

export function profileSigningString(profile) {
    return EXCHANGE_PROFILE_PREFIX + canonicalJson(stripSignature(profile));
}

export function validateNodeProfileShape(profile) {
    const errors = [];
    if (!profile || typeof profile !== "object" || Array.isArray(profile))
        return { ok: false, errors: ["profile must be an object"] };
    if (profile.v !== MESH_EXCHANGE_VERSION)
        errors.push("profile version must be " + MESH_EXCHANGE_VERSION);
    if (profile.kind !== "profile")
        errors.push("profile kind must be profile");
    if (!isPubKey(profile.owner))
        errors.push("profile owner public key is required");
    if (typeof profile.nodeId !== "string" || !NODE_ID_RE.test(profile.nodeId))
        errors.push("profile nodeId is invalid");
    if (profile.name !== undefined && (typeof profile.name !== "string" || profile.name.length > 64))
        errors.push("profile name is invalid");
    if (!Array.isArray(profile.roles))
        errors.push("profile roles must be an array");
    else {
        try {
            const normalized = normalizeNodeRoles(profile.roles);
            if (canonicalJson(normalized) !== canonicalJson(profile.roles))
                errors.push("profile roles must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "profile roles are invalid");
        }
    }
    if (profile.capabilities !== undefined) {
        try {
            const normalized = normalizeCapabilities(profile.capabilities);
            if (canonicalJson(normalized) !== canonicalJson(profile.capabilities))
                errors.push("profile capabilities must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "profile capabilities are invalid");
        }
    }
    if (profile.resources !== undefined) {
        try {
            const normalized = normalizeResources(profile.resources);
            if (canonicalJson(normalized) !== canonicalJson(profile.resources))
                errors.push("profile resources must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "profile resources are invalid");
        }
    }
    if (!isSafeInt(profile.issuedAt) || profile.issuedAt < 0)
        errors.push("profile issuedAt is invalid");
    if (profile.expiresAt !== undefined) {
        if (!isSafeInt(profile.expiresAt) || profile.expiresAt <= profile.issuedAt)
            errors.push("profile expiresAt must be after issuedAt");
        else if (isSafeInt(profile.issuedAt) && profile.expiresAt - profile.issuedAt > MAX_PROFILE_LIFETIME_MS)
            errors.push("profile lifetime is too long");
    }
    if (typeof profile.signature !== "string" || !profile.signature.trim() || profile.signature.length > 2048)
        errors.push("profile signature is required");
    return { ok: errors.length === 0, errors };
}

export async function createNodeProfile(input, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!input || typeof input !== "object")
        throw new Error("node profile input is required");
    const roles = normalizeNodeRoles(input.roles || []);
    const capabilities = normalizeCapabilities([
        ...roleCapabilities(roles),
        ...(Array.isArray(input.capabilities) ? input.capabilities : []),
    ]);
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const body = {
        v: MESH_EXCHANGE_VERSION,
        kind: "profile",
        owner: String(input.owner || ""),
        nodeId: cleanString(input.nodeId, 128),
        roles,
        capabilities,
        resources: normalizeResources(input.resources || []),
        issuedAt,
    };
    if (input.name !== undefined)
        body.name = cleanString(input.name, 64);
    if (input.expiresAt !== undefined)
        body.expiresAt = Math.trunc(input.expiresAt);
    const check = validateNodeProfileShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid node profile: " + check.errors.join("; "));
    const signature = await sign(profileSigningString(body));
    const profile = { ...body, signature };
    const finalCheck = validateNodeProfileShape(profile);
    if (!finalCheck.ok)
        throw new Error("invalid signed node profile: " + finalCheck.errors.join("; "));
    return profile;
}

export async function verifyNodeProfile(profile, opts = {}) {
    const shape = validateNodeProfileShape(profile);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (profile.issuedAt > now + EXCHANGE_CLOCK_SKEW_MS)
        return { ok: false, error: "profile was issued in the future" };
    if (profile.expiresAt !== undefined && profile.expiresAt <= now)
        return { ok: false, error: "profile has expired" };
    if (opts.expectedOwner && profile.owner !== opts.expectedOwner)
        return { ok: false, error: "profile owner does not match the expected key" };
    if (typeof opts.verifySignature === "function") {
        let valid = false;
        try {
            valid = await opts.verifySignature(profile.owner, profileSigningString(profile), profile.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "profile signature is invalid" };
    }
    return { ok: true, profile: { ...profile } };
}

/* ============================================================
 * Signed offers, cancellations and trade acceptances
 * ============================================================ */

export function normalizeAsset(input) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("asset must be an object");
    const token = normalizeTokenId(input.token !== undefined ? input.token : input.symbol);
    const amount = input.amount;
    if (!isPositiveAmount(amount))
        throw new Error("asset amount must be a positive safe integer");
    return { token, amount };
}

export function offerSigningString(offer) {
    return EXCHANGE_OFFER_PREFIX + canonicalJson(stripSignature(offer));
}

export function validateOfferShape(offer) {
    const errors = [];
    if (!offer || typeof offer !== "object" || Array.isArray(offer))
        return { ok: false, errors: ["offer must be an object"] };
    if (jsonBytes(offer) > MAX_OFFER_BYTES)
        errors.push("offer is too large");
    if (offer.v !== MESH_EXCHANGE_VERSION)
        errors.push("offer version must be " + MESH_EXCHANGE_VERSION);
    if (offer.kind !== "offer")
        errors.push("offer kind must be offer");
    if (typeof offer.id !== "string" || !ID_RE.test(offer.id))
        errors.push("offer id is invalid");
    if (!isPubKey(offer.owner))
        errors.push("offer owner public key is required");
    if (offer.nodeId !== undefined && (typeof offer.nodeId !== "string" || !NODE_ID_RE.test(offer.nodeId)))
        errors.push("offer nodeId is invalid");
    if (!isSafeInt(offer.issuedAt) || offer.issuedAt < 0)
        errors.push("offer issuedAt is invalid");
    if (!isSafeInt(offer.expiresAt) || offer.expiresAt <= offer.issuedAt)
        errors.push("offer expiresAt must be after issuedAt");
    else if (isSafeInt(offer.issuedAt) && offer.expiresAt - offer.issuedAt > MAX_OFFER_LIFETIME_MS)
        errors.push("offer lifetime is too long");
    for (const side of ["give", "want"]) {
        try {
            const normalized = normalizeAsset(offer[side]);
            if (canonicalJson(normalized) !== canonicalJson(offer[side]))
                errors.push(side + " must be canonical");
        }
        catch (e) {
            errors.push(side + " is invalid: " + (e && e.message ? e.message : String(e)));
        }
    }
    if (offer.give && offer.want) {
        try {
            const give = normalizeAsset(offer.give);
            const want = normalizeAsset(offer.want);
            if (give.token === want.token)
                errors.push("give and want tokens must differ");
        }
        catch {
            /* already reported */
        }
    }
    if (offer.memo !== undefined && (typeof offer.memo !== "string" || offer.memo.length > MAX_OFFER_MEMO))
        errors.push("offer memo is invalid");
    if (offer.tokenMeta !== undefined) {
        try {
            const normalized = normalizeTokenMetaMap(offer.tokenMeta);
            if (canonicalJson(normalized) !== canonicalJson(offer.tokenMeta))
                errors.push("offer tokenMeta must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "offer tokenMeta is invalid");
        }
    }
    if (typeof offer.signature !== "string" || !offer.signature.trim() || offer.signature.length > 2048)
        errors.push("offer signature is required");
    return { ok: errors.length === 0, errors };
}

export async function createOffer(input, sign, opts = {}) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!input || typeof input !== "object")
        throw new Error("offer input is required");
    const issuedAt = Math.trunc(input.issuedAt ?? Date.now());
    const expiresAt = Math.trunc(input.expiresAt ?? issuedAt + 60 * 60 * 1000);
    const give = normalizeAsset(input.give);
    const want = normalizeAsset(input.want);
    if (give.token === want.token)
        throw new Error("give and want tokens must differ");
    const base = {
        v: MESH_EXCHANGE_VERSION,
        kind: "offer",
        owner: String(input.owner || ""),
        issuedAt,
        expiresAt,
        give,
        want,
    };
    if (input.nodeId !== undefined)
        base.nodeId = cleanString(input.nodeId, 128);
    if (input.memo !== undefined)
        base.memo = cleanString(input.memo, MAX_OFFER_MEMO);
    if (input.tokenMeta !== undefined)
        base.tokenMeta = normalizeTokenMetaMap(input.tokenMeta);
    let id = input.id !== undefined ? String(input.id) : "";
    if (!id) {
        if (typeof opts.hashHex === "function")
            id = "off_" + String(await opts.hashHex(EXCHANGE_OFFER_PREFIX + canonicalJson(base))).slice(0, 24);
        else
            id = "off_" + randomSuffix();
    }
    base.id = id;
    const check = validateOfferShape({ ...base, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid exchange offer: " + check.errors.join("; "));
    const signature = await sign(offerSigningString(base));
    const offer = { ...base, signature };
    const finalCheck = validateOfferShape(offer);
    if (!finalCheck.ok)
        throw new Error("invalid signed exchange offer: " + finalCheck.errors.join("; "));
    return offer;
}

export async function verifyOffer(offer, opts = {}) {
    const shape = validateOfferShape(offer);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (offer.issuedAt > now + EXCHANGE_CLOCK_SKEW_MS)
        return { ok: false, error: "offer was issued in the future" };
    if (now >= offer.expiresAt)
        return { ok: false, error: "offer has expired" };
    if (opts.expectedOwner && offer.owner !== opts.expectedOwner)
        return { ok: false, error: "offer owner does not match the expected key" };
    if (opts.expectedId && offer.id !== opts.expectedId)
        return { ok: false, error: "offer id does not match" };
    if (typeof opts.verifySignature === "function") {
        let valid = false;
        try {
            valid = await opts.verifySignature(offer.owner, offerSigningString(offer), offer.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "offer signature is invalid" };
    }
    return { ok: true, offer: { ...offer } };
}

export function offerCancelSigningString(cancel) {
    return EXCHANGE_CANCEL_PREFIX + canonicalJson(stripSignature(cancel));
}

export function validateOfferCancelShape(cancel) {
    const errors = [];
    if (!cancel || typeof cancel !== "object" || Array.isArray(cancel))
        return { ok: false, errors: ["cancel must be an object"] };
    if (cancel.v !== MESH_EXCHANGE_VERSION)
        errors.push("cancel version must be " + MESH_EXCHANGE_VERSION);
    if (cancel.kind !== "offer-cancel")
        errors.push("cancel kind must be offer-cancel");
    if (typeof cancel.offerId !== "string" || !ID_RE.test(cancel.offerId))
        errors.push("cancel offerId is invalid");
    if (!isPubKey(cancel.owner))
        errors.push("cancel owner public key is required");
    if (!isSafeInt(cancel.at) || cancel.at < 0)
        errors.push("cancel at is invalid");
    if (typeof cancel.signature !== "string" || !cancel.signature.trim() || cancel.signature.length > 2048)
        errors.push("cancel signature is required");
    return { ok: errors.length === 0, errors };
}

export async function createOfferCancel(input, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!input || typeof input !== "object")
        throw new Error("cancel input is required");
    const base = {
        v: MESH_EXCHANGE_VERSION,
        kind: "offer-cancel",
        offerId: String(input.offerId || ""),
        owner: String(input.owner || ""),
        at: Math.trunc(input.at ?? Date.now()),
    };
    const check = validateOfferCancelShape({ ...base, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid offer cancel: " + check.errors.join("; "));
    const signature = await sign(offerCancelSigningString(base));
    return { ...base, signature };
}

export async function verifyOfferCancel(cancel, opts = {}) {
    const shape = validateOfferCancelShape(cancel);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    if (cancel.at > now + EXCHANGE_CLOCK_SKEW_MS)
        return { ok: false, error: "cancel was issued in the future" };
    if (opts.expectedOwner && cancel.owner !== opts.expectedOwner)
        return { ok: false, error: "cancel owner does not match the expected key" };
    if (opts.expectedOfferId && cancel.offerId !== opts.expectedOfferId)
        return { ok: false, error: "cancel offerId does not match" };
    if (typeof opts.verifySignature === "function") {
        let valid = false;
        try {
            valid = await opts.verifySignature(cancel.owner, offerCancelSigningString(cancel), cancel.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "cancel signature is invalid" };
    }
    return { ok: true, cancel: { ...cancel } };
}

export function tradeSigningString(trade) {
    return EXCHANGE_TRADE_PREFIX + canonicalJson(stripSignature(trade));
}

export function validateTradeShape(trade) {
    const errors = [];
    if (!trade || typeof trade !== "object" || Array.isArray(trade))
        return { ok: false, errors: ["trade must be an object"] };
    if (trade.v !== MESH_EXCHANGE_VERSION)
        errors.push("trade version must be " + MESH_EXCHANGE_VERSION);
    if (trade.kind !== "trade")
        errors.push("trade kind must be trade");
    if (typeof trade.tradeId !== "string" || !ID_RE.test(trade.tradeId))
        errors.push("tradeId is invalid");
    if (typeof trade.offerId !== "string" || !ID_RE.test(trade.offerId))
        errors.push("offerId is invalid");
    if (!isPubKey(trade.offerOwner))
        errors.push("trade offerOwner public key is required");
    if (!isPubKey(trade.taker))
        errors.push("trade taker public key is required");
    if (trade.takerNodeId !== undefined && (typeof trade.takerNodeId !== "string" || !NODE_ID_RE.test(trade.takerNodeId)))
        errors.push("trade takerNodeId is invalid");
    if (!isSafeInt(trade.at) || trade.at < 0)
        errors.push("trade at is invalid");
    for (const side of ["give", "receive"]) {
        try {
            const normalized = normalizeAsset(trade[side]);
            if (canonicalJson(normalized) !== canonicalJson(trade[side]))
                errors.push(side + " must be canonical");
        }
        catch (e) {
            errors.push(side + " is invalid: " + (e && e.message ? e.message : String(e)));
        }
    }
    if (trade.give && trade.receive) {
        try {
            const give = normalizeAsset(trade.give);
            const receive = normalizeAsset(trade.receive);
            if (give.token === receive.token)
                errors.push("trade give and receive tokens must differ");
        }
        catch {
            /* already reported */
        }
    }
    if (trade.offerHash !== undefined && (typeof trade.offerHash !== "string" || !trade.offerHash.trim() || trade.offerHash.length > 128))
        errors.push("trade offerHash is invalid");
    if (typeof trade.signature !== "string" || !trade.signature.trim() || trade.signature.length > 2048)
        errors.push("trade signature is required");
    return { ok: errors.length === 0, errors };
}

export async function createTradeAcceptance(input, sign) {
    if (typeof sign !== "function")
        throw new Error("sign function is required");
    if (!input || !input.offer || typeof input.offer !== "object")
        throw new Error("offer is required to accept a trade");
    const offer = input.offer;
    const offerCheck = validateOfferShape(offer);
    if (!offerCheck.ok)
        throw new Error("invalid offer: " + offerCheck.errors.join("; "));
    const give = normalizeAsset(offer.want);
    const receive = normalizeAsset(offer.give);
    const body = {
        v: MESH_EXCHANGE_VERSION,
        kind: "trade",
        tradeId: input.tradeId !== undefined ? String(input.tradeId) : "trade_" + randomSuffix(),
        offerId: offer.id,
        offerOwner: offer.owner,
        taker: String(input.taker || ""),
        at: Math.trunc(input.at ?? Date.now()),
        give,
        receive,
    };
    if (input.takerNodeId !== undefined)
        body.takerNodeId = cleanString(input.takerNodeId, 128);
    if (input.offerHash !== undefined)
        body.offerHash = cleanString(input.offerHash, 128);
    const check = validateTradeShape({ ...body, signature: "pending" });
    if (!check.ok)
        throw new Error("invalid trade acceptance: " + check.errors.join("; "));
    const signature = await sign(tradeSigningString(body));
    const trade = { ...body, signature };
    const finalCheck = validateTradeShape(trade);
    if (!finalCheck.ok)
        throw new Error("invalid signed trade acceptance: " + finalCheck.errors.join("; "));
    return trade;
}

export async function verifyTradeAcceptance(trade, opts = {}) {
    const shape = validateTradeShape(trade);
    if (!shape.ok)
        return { ok: false, error: shape.errors.join("; ") };
    const now = opts.now ?? Date.now();
    const maxAge = opts.maxAgeMs ?? MAX_TRADE_LIFETIME_MS;
    if (trade.at > now + EXCHANGE_CLOCK_SKEW_MS)
        return { ok: false, error: "trade acceptance was issued in the future" };
    if (now - trade.at > maxAge)
        return { ok: false, error: "trade acceptance has expired" };
    if (opts.expectedTaker && trade.taker !== opts.expectedTaker)
        return { ok: false, error: "trade taker does not match" };
    if (opts.expectedOffer) {
        const offer = opts.expectedOffer;
        const offerCheck = validateOfferShape(offer);
        if (!offerCheck.ok)
            return { ok: false, error: "offer is invalid: " + offerCheck.errors.join("; ") };
        if (trade.offerId !== offer.id || trade.offerOwner !== offer.owner)
            return { ok: false, error: "trade acceptance does not match the offer" };
        if (trade.taker === offer.owner)
            return { ok: false, error: "offer owner cannot accept their own offer" };
        if (canonicalJson(normalizeAsset(trade.give)) !== canonicalJson(normalizeAsset(offer.want)) ||
            canonicalJson(normalizeAsset(trade.receive)) !== canonicalJson(normalizeAsset(offer.give))) {
            return { ok: false, error: "trade acceptance terms do not match the offer" };
        }
        if (trade.offerHash && opts.offerHash && trade.offerHash !== opts.offerHash)
            return { ok: false, error: "trade acceptance offer hash does not match" };
    }
    if (typeof opts.verifySignature === "function") {
        let valid = false;
        try {
            valid = await opts.verifySignature(trade.taker, tradeSigningString(trade), trade.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "trade acceptance signature is invalid" };
    }
    return { ok: true, trade: { ...trade } };
}

export function tradeBodyForTaker(offer, acceptance) {
    const offerCheck = validateOfferShape(offer);
    if (!offerCheck.ok)
        throw new Error("invalid offer: " + offerCheck.errors.join("; "));
    const tradeCheck = validateTradeShape(acceptance);
    if (!tradeCheck.ok)
        throw new Error("invalid trade acceptance: " + tradeCheck.errors.join("; "));
    if (acceptance.offerId !== offer.id || acceptance.offerOwner !== offer.owner || acceptance.taker === offer.owner)
        throw new Error("trade acceptance does not match the offer");
    if (canonicalJson(normalizeAsset(acceptance.give)) !== canonicalJson(normalizeAsset(offer.want)) ||
        canonicalJson(normalizeAsset(acceptance.receive)) !== canonicalJson(normalizeAsset(offer.give)))
        throw new Error("trade acceptance terms do not match the offer");
    const body = {
        tradeId: acceptance.tradeId,
        offerId: offer.id,
        counterparty: offer.owner,
        role: "taker",
        give: normalizeAsset(acceptance.give),
        receive: normalizeAsset(acceptance.receive),
        at: acceptance.at,
    };
    if (acceptance.offerHash)
        body.offerHash = acceptance.offerHash;
    return body;
}

export function tradeBodyForMaker(offer, acceptance) {
    const offerCheck = validateOfferShape(offer);
    if (!offerCheck.ok)
        throw new Error("invalid offer: " + offerCheck.errors.join("; "));
    const tradeCheck = validateTradeShape(acceptance);
    if (!tradeCheck.ok)
        throw new Error("invalid trade acceptance: " + tradeCheck.errors.join("; "));
    if (acceptance.offerId !== offer.id || acceptance.offerOwner !== offer.owner || acceptance.taker === offer.owner)
        throw new Error("trade acceptance does not match the offer");
    if (canonicalJson(normalizeAsset(acceptance.give)) !== canonicalJson(normalizeAsset(offer.want)) ||
        canonicalJson(normalizeAsset(acceptance.receive)) !== canonicalJson(normalizeAsset(offer.give)))
        throw new Error("trade acceptance terms do not match the offer");
    const body = {
        tradeId: acceptance.tradeId,
        offerId: offer.id,
        counterparty: acceptance.taker,
        role: "maker",
        give: normalizeAsset(offer.give),
        receive: normalizeAsset(offer.want),
        at: acceptance.at,
    };
    if (acceptance.offerHash)
        body.offerHash = acceptance.offerHash;
    return body;
}

/* ============================================================
 * Per-node event-log chain
 * ============================================================ */

export function chainEventSigningString(event) {
    return EXCHANGE_CHAIN_PREFIX + canonicalJson(stripSignatureAndHash(event));
}

function validateChainBody(kind, body, actor) {
    const errors = [];
    if (!body || typeof body !== "object" || Array.isArray(body))
        return ["event body must be an object"];
    if (jsonBytes(body) > MAX_CHAIN_BODY_BYTES)
        errors.push("event body is too large");
    if (kind === "genesis" || kind === "profile") {
        if (body.nodeId !== undefined && (typeof body.nodeId !== "string" || !NODE_ID_RE.test(body.nodeId)))
            errors.push("event body nodeId is invalid");
        if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 64))
            errors.push("event body name is invalid");
        if (kind === "genesis") {
            if (body.roles !== undefined) {
                try {
                    const normalized = normalizeNodeRoles(body.roles);
                    if (canonicalJson(normalized) !== canonicalJson(body.roles))
                        errors.push("event body roles must be canonical");
                }
                catch (e) {
                    errors.push(e && e.message ? e.message : "event body roles are invalid");
                }
            }
        }
        else {
            if (!Array.isArray(body.roles))
                errors.push("profile event body roles must be an array");
            else {
                try {
                    const normalized = normalizeNodeRoles(body.roles);
                    if (canonicalJson(normalized) !== canonicalJson(body.roles))
                        errors.push("event body roles must be canonical");
                }
                catch (e) {
                    errors.push(e && e.message ? e.message : "event body roles are invalid");
                }
            }
            if (body.capabilities !== undefined) {
                try {
                    const normalized = normalizeCapabilities(body.capabilities);
                    if (canonicalJson(normalized) !== canonicalJson(body.capabilities))
                        errors.push("event body capabilities must be canonical");
                }
                catch (e) {
                    errors.push(e && e.message ? e.message : "event body capabilities are invalid");
                }
            }
            if (body.resources !== undefined) {
                try {
                    const normalized = normalizeResources(body.resources);
                    if (canonicalJson(normalized) !== canonicalJson(body.resources))
                        errors.push("event body resources must be canonical");
                }
                catch (e) {
                    errors.push(e && e.message ? e.message : "event body resources are invalid");
                }
            }
        }
    }
    else if (kind === "issue") {
        try {
            const token = normalizeTokenId(body.token);
            if (token !== body.token)
                errors.push("issue token must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "issue token is invalid");
        }
        if (!isPositiveAmount(body.amount))
            errors.push("issue amount must be a positive safe integer");
        if (body.memo !== undefined && (typeof body.memo !== "string" || body.memo.length > MAX_OFFER_MEMO))
            errors.push("issue memo is invalid");
    }
    else if (kind === "burn") {
        try {
            const token = normalizeTokenId(body.token);
            if (token !== body.token)
                errors.push("burn token must be canonical");
        }
        catch (e) {
            errors.push(e && e.message ? e.message : "burn token is invalid");
        }
        if (!isPositiveAmount(body.amount))
            errors.push("burn amount must be a positive safe integer");
        if (body.memo !== undefined && (typeof body.memo !== "string" || body.memo.length > MAX_OFFER_MEMO))
            errors.push("burn memo is invalid");
    }
    else if (kind === "offer") {
        const check = validateOfferShape(body.offer);
        if (!check.ok)
            errors.push(...check.errors.map((e) => "offer: " + e));
        else if (body.offer.owner !== actor)
            errors.push("offer owner must match the chain actor");
    }
    else if (kind === "cancel") {
        if (typeof body.offerId !== "string" || !ID_RE.test(body.offerId))
            errors.push("cancel offerId is invalid");
    }
    else if (kind === "trade") {
        if (typeof body.tradeId !== "string" || !ID_RE.test(body.tradeId))
            errors.push("tradeId is invalid");
        if (typeof body.offerId !== "string" || !ID_RE.test(body.offerId))
            errors.push("trade offerId is invalid");
        if (!isPubKey(body.counterparty))
            errors.push("trade counterparty public key is required");
        if (!["maker", "taker"].includes(body.role))
            errors.push("trade role must be maker or taker");
        for (const side of ["give", "receive"]) {
            try {
                const normalized = normalizeAsset(body[side]);
                if (canonicalJson(normalized) !== canonicalJson(body[side]))
                    errors.push("trade " + side + " must be canonical");
            }
            catch (e) {
                errors.push("trade " + side + " is invalid: " + (e && e.message ? e.message : String(e)));
            }
        }
        if (body.give && body.receive) {
            try {
                if (normalizeAsset(body.give).token === normalizeAsset(body.receive).token)
                    errors.push("trade give and receive tokens must differ");
            }
            catch {
                /* already reported */
            }
        }
        if (body.offerHash !== undefined && (typeof body.offerHash !== "string" || !body.offerHash.trim() || body.offerHash.length > 128))
            errors.push("trade offerHash is invalid");
        if (body.at !== undefined && (!isSafeInt(body.at) || body.at < 0))
            errors.push("trade at is invalid");
    }
    return errors;
}

export function validateChainEventShape(event) {
    const errors = [];
    if (!event || typeof event !== "object" || Array.isArray(event))
        return { ok: false, errors: ["chain event must be an object"] };
    if (event.v !== MESH_EXCHANGE_VERSION)
        errors.push("chain event version must be " + MESH_EXCHANGE_VERSION);
    if (!isSafeInt(event.seq) || event.seq < 1)
        errors.push("chain event seq must be a positive integer");
    if (!CHAIN_EVENT_KINDS.includes(event.kind))
        errors.push("chain event kind is invalid");
    if (!isSafeInt(event.at) || event.at < 0)
        errors.push("chain event at is invalid");
    if (!isPubKey(event.actor))
        errors.push("chain event actor public key is required");
    if (typeof event.prev !== "string" || event.prev.length > 256)
        errors.push("chain event prev is invalid");
    if (typeof event.hash !== "string" || !event.hash.trim() || event.hash.length > 256)
        errors.push("chain event hash is required");
    if (typeof event.signature !== "string" || !event.signature.trim() || event.signature.length > 2048)
        errors.push("chain event signature is required");
    if (typeof event.kind === "string" && CHAIN_EVENT_KINDS.includes(event.kind))
        errors.push(...validateChainBody(event.kind, event.body, event.actor));
    return { ok: errors.length === 0, errors };
}

export async function createChainEvent(chain, input, deps = {}) {
    if (!Array.isArray(chain))
        throw new Error("chain must be an array");
    if (typeof deps.sign !== "function")
        throw new Error("chain sign function is required");
    if (typeof deps.hashHex !== "function")
        throw new Error("chain hash function is required");
    if (chain.length >= MAX_CHAIN_EVENTS)
        throw new Error("local chain is full");
    if (!input || typeof input !== "object")
        throw new Error("chain event input is required");
    const last = chain.length ? chain[chain.length - 1] : null;
    if (!last && input.kind !== "genesis")
        throw new Error("first chain event must be genesis");
    if (last && (!isSafeInt(last.seq) || !last.hash))
        throw new Error("previous chain event is invalid");
    const actor = String(input.actor || "");
    const body = input.body === undefined ? {} : input.body;
    const base = {
        v: MESH_EXCHANGE_VERSION,
        seq: last ? last.seq + 1 : 1,
        kind: input.kind,
        at: Math.trunc(input.at ?? Date.now()),
        actor,
        body,
        prev: last ? last.hash : "",
    };
    const signing = chainEventSigningString(base);
    const hash = await deps.hashHex(signing);
    if (typeof hash !== "string" || !hash.trim())
        throw new Error("chain hash function returned no digest");
    const signature = await deps.sign(signing);
    const event = { ...base, hash, signature };
    const check = validateChainEventShape(event);
    if (!check.ok)
        throw new Error("invalid chain event: " + check.errors.join("; "));
    return event;
}

export async function createGenesisEvent(input, deps) {
    if (!input || typeof input !== "object")
        throw new Error("genesis input is required");
    const body = {
        nodeId: cleanString(input.nodeId || "node", 128),
        name: cleanString(input.name || "node", 64),
        roles: normalizeNodeRoles(input.roles || []),
    };
    if (input.capabilities !== undefined)
        body.capabilities = normalizeCapabilities(input.capabilities);
    if (input.resources !== undefined)
        body.resources = normalizeResources(input.resources);
    return await createChainEvent([], {
        kind: "genesis",
        actor: input.actor,
        at: input.at,
        body,
    }, deps);
}

/** Derive balances, own offers, trade history and profile from a chain.
 * Call verifyChain first before trusting the result. */
export function deriveChainState(chain, actor, opts = {}) {
    const balances = {};
    const ownOffers = [];
    const cancelled = new Set();
    const traded = new Set();
    const trades = [];
    let profile = null;
    let genesis = null;
    let chainActor = actor || "";
    for (const event of Array.isArray(chain) ? chain : []) {
        if (!event || typeof event !== "object")
            continue;
        if (!chainActor && event.actor)
            chainActor = event.actor;
        const body = event.body && typeof event.body === "object" ? event.body : {};
        if (event.kind === "genesis")
            genesis = { ...body, at: event.at, seq: event.seq };
        else if (event.kind === "profile")
            profile = { ...body, at: event.at, seq: event.seq };
        else if (event.kind === "issue") {
            try {
                const token = normalizeTokenId(body.token);
                const amount = Number(body.amount);
                if (isPositiveAmount(amount))
                    balances[token] = (balances[token] || 0) + amount;
            }
            catch {
                /* verified chains never reach this */
            }
        }
        else if (event.kind === "burn") {
            try {
                const token = normalizeTokenId(body.token);
                const amount = Number(body.amount);
                if (isPositiveAmount(amount))
                    balances[token] = (balances[token] || 0) - amount;
            }
            catch {
                /* verified chains never reach this */
            }
        }
        else if (event.kind === "offer" && body.offer && typeof body.offer === "object") {
            ownOffers.push({ ...body.offer });
        }
        else if (event.kind === "cancel" && typeof body.offerId === "string") {
            cancelled.add(body.offerId);
        }
        else if (event.kind === "trade") {
            try {
                const give = normalizeAsset(body.give);
                const receive = normalizeAsset(body.receive);
                balances[give.token] = (balances[give.token] || 0) - give.amount;
                balances[receive.token] = (balances[receive.token] || 0) + receive.amount;
                if (typeof body.offerId === "string")
                    traded.add(body.offerId);
                trades.push({ ...body, seq: event.seq, at: body.at !== undefined ? body.at : event.at, hash: event.hash });
            }
            catch {
                /* verified chains never reach this */
            }
        }
    }
    const now = opts.now ?? Date.now();
    const offers = ownOffers.map((offer) => ({
        ...offer,
        status: cancelled.has(offer.id) ? "cancelled" : traded.has(offer.id) ? "filled" : (offer.expiresAt <= now ? "expired" : "active"),
    }));
    return {
        actor: chainActor,
        balances,
        offers,
        cancelled: [...cancelled],
        traded: [...traded],
        trades,
        profile,
        genesis,
    };
}

export function chainBalances(chain, actor) {
    return deriveChainState(chain, actor).balances;
}

/** Verify a full local chain: genesis, sequence, hash links, signatures and
 * non-negative resource balances after every event. */
export async function verifyChain(chain, opts = {}) {
    if (!Array.isArray(chain))
        return { ok: false, error: "chain must be an array" };
    if (chain.length > MAX_CHAIN_EVENTS)
        return { ok: false, error: "chain is too long" };
    if (typeof opts.hashHex !== "function")
        return { ok: false, error: "chain hash function is required" };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "chain signature verifier is required" };
    if (!chain.length) {
        const actor = opts.expectedActor || opts.actor || "";
        return { ok: true, length: 0, head: "", actor, balances: {}, state: deriveChainState([], actor) };
    }
    const balances = {};
    let actor = "";
    let prev = null;
    for (let i = 0; i < chain.length; i++) {
        const event = chain[i];
        const shape = validateChainEventShape(event);
        if (!shape.ok)
            return { ok: false, error: "chain event " + (i + 1) + ": " + shape.errors.join("; ") };
        if (event.seq !== i + 1)
            return { ok: false, error: "chain sequence gap at seq " + event.seq };
        if (i === 0) {
            if (event.kind !== "genesis")
                return { ok: false, error: "chain must start with genesis" };
            if (event.prev !== "")
                return { ok: false, error: "genesis event must not have a previous hash" };
            actor = event.actor;
            if (opts.expectedActor && actor !== opts.expectedActor)
                return { ok: false, error: "chain actor does not match the expected key" };
        }
        else {
            if (event.prev !== prev.hash)
                return { ok: false, error: "chain hash link mismatch at seq " + event.seq };
            if (event.actor !== actor && !opts.allowActorChange)
                return { ok: false, error: "chain actor changed at seq " + event.seq };
        }
        const signing = chainEventSigningString(event);
        let expectedHash;
        try {
            expectedHash = await opts.hashHex(signing);
        }
        catch {
            expectedHash = "";
        }
        if (expectedHash !== event.hash)
            return { ok: false, error: "chain hash mismatch at seq " + event.seq };
        let valid = false;
        try {
            valid = await opts.verifySignature(event.actor, signing, event.signature);
        }
        catch {
            valid = false;
        }
        if (!valid)
            return { ok: false, error: "chain signature is invalid at seq " + event.seq };
        if (event.kind === "issue") {
            const token = normalizeTokenId(event.body.token);
            balances[token] = (balances[token] || 0) + event.body.amount;
        }
        else if (event.kind === "burn") {
            const token = normalizeTokenId(event.body.token);
            balances[token] = (balances[token] || 0) - event.body.amount;
            if (balances[token] < 0)
                return { ok: false, error: "chain balance underflow at seq " + event.seq + " for " + token };
        }
        else if (event.kind === "trade") {
            const give = normalizeAsset(event.body.give);
            const receive = normalizeAsset(event.body.receive);
            balances[give.token] = (balances[give.token] || 0) - give.amount;
            if (balances[give.token] < 0)
                return { ok: false, error: "chain balance underflow at seq " + event.seq + " for " + give.token };
            balances[receive.token] = (balances[receive.token] || 0) + receive.amount;
        }
        prev = event;
    }
    const state = deriveChainState(chain, actor);
    return {
        ok: true,
        length: chain.length,
        head: prev.hash,
        actor,
        balances: { ...balances },
        state,
    };
}

/* ============================================================
 * Offer discovery helpers
 * ============================================================ */

/** Find offers I can accept when I give `giveToken` and want `wantToken`. */
export function findAcceptableOffers(offers, opts = {}) {
    const giveToken = opts.giveToken ? normalizeTokenId(opts.giveToken) : "";
    const wantToken = opts.wantToken ? normalizeTokenId(opts.wantToken) : "";
    const now = opts.now ?? Date.now();
    return (Array.isArray(offers) ? offers : []).filter((offer) => {
        if (!offer || typeof offer !== "object" || !offer.give || !offer.want)
            return false;
        if (offer.expiresAt !== undefined && now >= offer.expiresAt)
            return false;
        if (opts.owner && offer.owner !== opts.owner)
            return false;
        if (giveToken && normalizeTokenId(offer.want.token) !== giveToken)
            return false;
        if (wantToken && normalizeTokenId(offer.give.token) !== wantToken)
            return false;
        return true;
    });
}

export function canAffordOffer(offer, balances) {
    if (!offer || !offer.want)
        return false;
    const have = Number((balances || {})[offer.want.token] || 0);
    return have >= Number(offer.want.amount || 0);
}

/** Collect custom token metadata advertised in offers for display. */
export function tokenMetaFromOffers(offers) {
    const out = {};
    for (const offer of Array.isArray(offers) ? offers : []) {
        if (!offer || !offer.tokenMeta || typeof offer.tokenMeta !== "object")
            continue;
        for (const key of Object.keys(offer.tokenMeta)) {
            try {
                const id = normalizeTokenId(key);
                if (!out[id])
                    out[id] = normalizeTokenMeta({ ...offer.tokenMeta[key], symbol: id });
            }
            catch {
                /* ignore invalid cache metadata */
            }
        }
    }
    return out;
}
