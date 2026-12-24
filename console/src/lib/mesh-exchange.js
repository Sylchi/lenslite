/* Browser-side mesh exchange: every node is its own gateway, registry,
 * compiler, storage node, load balancer, cache, CPU and GPU. Each device keeps
 * its own signed, hash-chained event log — its chain — and records resource
 * issuance, offers, cancellations and bilateral trades there. There is no
 * central ledger or order book: offers are signed objects relayed by peers or
 * any store-and-forward directory node, and each side records the trade in its
 * own chain.
 *
 * Local storage is untrusted cache. Chains are re-verified (hash links,
 * signatures, balances) and incoming offers/trades/profiles are re-verified
 * before use.
 */
import { S, save } from "./store";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature, sha256Hex } from "./push";
import { availableBalanceMicros } from "./mesh-time-core";
import {
    RESOURCE_TOKENS,
    NODE_ROLES,
    NODE_ROLE_IDS,
    normalizeTokenId,
    normalizeTokenMeta,
    tokenInfo,
    parseTokenAmount,
    formatTokenAmount,
    normalizeNodeRoles,
    roleCapabilities,
    createNodeProfile,
    verifyNodeProfile,
    createOffer,
    verifyOffer,
    offerSigningString,
    createOfferCancel,
    verifyOfferCancel,
    createTradeAcceptance,
    verifyTradeAcceptance,
    tradeBodyForTaker,
    tradeBodyForMaker,
    createGenesisEvent,
    createChainEvent,
    verifyChain,
    deriveChainState,
    findAcceptableOffers,
    canAffordOffer,
    tokenMetaFromOffers,
} from "./mesh-exchange-core";

let transport = {};
const updateHandlers = new Set();
let initialized = false;
let lastLocalChainError = "";

const encoder = new TextEncoder();
async function hashText(text) {
    return await sha256Hex(encoder.encode(String(text)));
}

export function setMeshExchangeTransport(next) {
    transport = { ...transport, ...(next || {}) };
}

export function onExchangeUpdate(handler) {
    updateHandlers.add(handler);
    return () => updateHandlers.delete(handler);
}

function notifyExchange(ev = {}) {
    for (const fn of updateHandlers) {
        try { fn(ev); } catch { /* listener isolation */ }
    }
}

function emptyExchange() {
    return {
        chain: [],
        peerOffers: [],
        peerProfiles: [],
        cancelledOffers: [],
        trades: [],
        tokenMeta: {},
        profile: { roles: [], capabilities: [], resources: [], name: "" },
        chainError: "",
        chainVerifiedAt: 0,
        updatedAt: 0,
        syncing: false,
    };
}

export function ensureExchangeState() {
    if (!S.exchange || typeof S.exchange !== "object")
        S.exchange = emptyExchange();
    const ex = S.exchange;
    if (!Array.isArray(ex.chain)) ex.chain = [];
    if (!Array.isArray(ex.peerOffers)) ex.peerOffers = [];
    if (!Array.isArray(ex.peerProfiles)) ex.peerProfiles = [];
    if (!Array.isArray(ex.cancelledOffers)) ex.cancelledOffers = [];
    if (!Array.isArray(ex.trades)) ex.trades = [];
    if (!ex.tokenMeta || typeof ex.tokenMeta !== "object" || Array.isArray(ex.tokenMeta)) ex.tokenMeta = {};
    if (!ex.profile || typeof ex.profile !== "object" || Array.isArray(ex.profile)) ex.profile = { roles: [], capabilities: [], resources: [], name: "" };
    if (!Array.isArray(ex.profile.roles)) ex.profile.roles = [];
    if (!Array.isArray(ex.profile.capabilities)) ex.profile.capabilities = [];
    if (!Array.isArray(ex.profile.resources)) ex.profile.resources = [];
    if (typeof ex.profile.name !== "string") ex.profile.name = "";
    if (typeof ex.chainError !== "string") ex.chainError = "";
    if (!Number.isFinite(Number(ex.chainVerifiedAt))) ex.chainVerifiedAt = 0;
    if (!Number.isFinite(Number(ex.updatedAt))) ex.updatedAt = 0;
    ex.syncing = false;
    return ex;
}

export function myNodeId() {
    return String(S.mesh?.nodeId || S.device?.id || "").trim();
}

/** Available MESH in the on-chain time wallet (mirrors mesh-time.js without
 * importing it, avoiding a module cycle through tor-mesh). */
export function meshTimeAvailableMicros() {
    const mt = S.meshTime || {};
    const microsPerSymbol = Number(mt.config?.microsPerSymbol || 1_000_000);
    return availableBalanceMicros(Number(mt.balanceMicros) || 0, Number(mt.pendingSymbols) || 0, microsPerSymbol);
}

async function signer() {
    const identity = await getOrCreateIdentity();
    return {
        identity,
        sign: (message) => signWithDeviceKey(identity.key, message),
        hashHex: hashText,
    };
}

export async function ensureLocalChain() {
    const ex = ensureExchangeState();
    if (ex.chain.length)
        return ex.chain;
    const { identity, sign, hashHex } = await signer();
    const nodeId = myNodeId() || identity.id || "node";
    const genesis = await createGenesisEvent({
        actor: identity.pub,
        nodeId,
        name: ex.profile.name || S.device?.name || identity.name || nodeId,
        roles: ex.profile.roles,
        capabilities: ex.profile.capabilities,
        resources: ex.profile.resources,
    }, { sign, hashHex });
    ex.chain = [genesis];
    ex.updatedAt = Date.now();
    save();
    return ex.chain;
}

async function appendEvent(kind, body) {
    const ex = ensureExchangeState();
    const chain = await ensureLocalChain();
    const { identity, sign, hashHex } = await signer();
    const event = await createChainEvent(chain, { kind, actor: identity.pub, body }, { sign, hashHex });
    chain.push(event);
    ex.updatedAt = Date.now();
    save();
    return event;
}

export async function verifyLocalChain(opts = {}) {
    const ex = ensureExchangeState();
    const chain = await ensureLocalChain();
    const { identity } = await signer();
    const result = await verifyChain(chain, {
        expectedActor: identity.pub,
        hashHex: hashText,
        verifySignature: verifyDeviceSignature,
        now: opts.now,
    });
    ex.chainError = result.ok ? "" : result.error;
    ex.chainVerifiedAt = Date.now();
    lastLocalChainError = ex.chainError;
    save();
    return result;
}

/** Synchronous view derived from the local chain. Call verifyLocalChain
 * before trusting it; the Exchange view does this on mount and after writes. */
export function localChainSnapshot(opts = {}) {
    const ex = ensureExchangeState();
    const state = deriveChainState(ex.chain, opts.actor, { now: opts.now ?? Date.now() });
    return {
        chain: ex.chain,
        state,
        valid: !ex.chainError,
        error: ex.chainError,
        verifiedAt: ex.chainVerifiedAt,
    };
}

export function localChainBalances() {
    const ex = ensureExchangeState();
    return deriveChainState(ex.chain, "", { now: Date.now() }).balances;
}

/** Effective spendable balances: resource tokens from the local chain and
 * MESH from the on-chain time wallet once it has loaded. */
export function effectiveBalances() {
    const balances = { ...localChainBalances() };
    if (S.meshTime?.loaded)
        balances.MESH = meshTimeAvailableMicros();
    return balances;
}

/** Reconcile MESH on the local chain with the on-chain time wallet. Earned
 * time credits are mirrored as issuance; spends/fees as burns. When the time
 * wallet has not loaded yet we never burn chain MESH blindly. */
export async function syncTimeCredits(opts = {}) {
    const ex = ensureExchangeState();
    await ensureLocalChain();
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid: " + verified.error);
    const { identity } = await signer();
    const chainBalances = deriveChainState(ex.chain, identity.pub).balances;
    const chainBal = Number(chainBalances.MESH || 0);
    const walletBal = meshTimeAvailableMicros();
    const delta = walletBal - chainBal;
    if (delta > 0) {
        await appendEvent("issue", { token: "MESH", amount: delta, memo: "online time credit bridge" });
        return { action: "issue", delta, balance: walletBal };
    }
    if (delta < 0 && (S.meshTime?.loaded || opts.force)) {
        const burn = Math.min(chainBal, -delta);
        if (burn > 0) {
            await appendEvent("burn", { token: "MESH", amount: burn, memo: "time credit reconciliation" });
            return { action: "burn", delta: -burn, balance: walletBal };
        }
    }
    return { action: "none", delta: 0, balance: walletBal };
}

export function exchangeTokenCatalog(extraMeta) {
    const ex = ensureExchangeState();
    const catalog = {};
    for (const id of Object.keys(RESOURCE_TOKENS))
        catalog[id] = { ...RESOURCE_TOKENS[id], builtin: true };
    for (const meta of [ex.tokenMeta, tokenMetaFromOffers(ex.peerOffers), tokenMetaFromOffers(localChainSnapshot().state.offers), extraMeta]) {
        if (!meta || typeof meta !== "object")
            continue;
        for (const key of Object.keys(meta)) {
            try {
                const id = normalizeTokenId(key);
                if (!catalog[id])
                    catalog[id] = tokenInfo(id, meta);
            }
            catch {
                /* ignore malformed cached metadata */
            }
        }
    }
    return catalog;
}

function metaForTokens(tokens, extra) {
    const ex = ensureExchangeState();
    const catalog = exchangeTokenCatalog(extra);
    const out = {};
    for (const raw of tokens) {
        let id;
        try { id = normalizeTokenId(raw); } catch { continue; }
        if (RESOURCE_TOKENS[id])
            continue;
        const meta = catalog[id];
        if (meta)
            out[id] = { symbol: id, name: meta.name || id, unit: meta.unit || "units", decimals: Number(meta.decimals) || 0 };
    }
    return Object.keys(out).length ? out : undefined;
}

export function registerTokenMeta(input) {
    const meta = normalizeTokenMeta(input);
    const ex = ensureExchangeState();
    ex.tokenMeta = { ...ex.tokenMeta, [meta.symbol]: meta };
    ex.updatedAt = Date.now();
    save();
    return meta;
}

/** Issue node-provided resource credits (CPU, GPU, STORAGE, ...) or a custom
 * resource token into the local chain. MESH is mirrored from the time wallet
 * through syncTimeCredits instead. */
export async function issueResourceToken(input = {}) {
    const token = normalizeTokenId(input.token);
    if (token === "MESH")
        throw new Error("MESH is issued by online time; use syncTimeCredits()");
    const amount = parseTokenAmount(input.amount, token, input.meta || ensureExchangeState().tokenMeta);
    if (!amount || amount <= 0)
        throw new Error("resource amount must be positive");
    if (input.meta)
        registerTokenMeta({ ...input.meta, symbol: token });
    const event = await appendEvent("issue", {
        token,
        amount,
        ...(input.memo ? { memo: String(input.memo).slice(0, 200) } : {}),
    });
    await verifyLocalChain();
    notifyExchange({ type: "issue", token, amount });
    return { event, token, amount };
}

export async function burnResourceToken(input = {}) {
    const token = normalizeTokenId(input.token);
    const amount = parseTokenAmount(input.amount, token, input.meta || ensureExchangeState().tokenMeta);
    if (!amount || amount <= 0)
        throw new Error("burn amount must be positive");
    const event = await appendEvent("burn", {
        token,
        amount,
        ...(input.memo ? { memo: String(input.memo).slice(0, 200) } : {}),
    });
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid: " + verified.error);
    notifyExchange({ type: "burn", token, amount });
    return { event, token, amount };
}

/** Update the node's resource roles/capabilities and record a signed profile
 * event in the local chain. Every node can advertise every role. */
export async function updateNodeProfile(input = {}) {
    const ex = ensureExchangeState();
    const roles = normalizeNodeRoles(input.roles !== undefined ? input.roles : ex.profile.roles);
    const capabilities = Array.isArray(input.capabilities)
        ? [...new Set([...roleCapabilities(roles), ...input.capabilities.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)])].sort().slice(0, 32)
        : roleCapabilities(roles);
    const resources = Array.isArray(input.resources)
        ? input.resources
            .map((r) => {
                const token = normalizeTokenId(r.token !== undefined ? r.token : r.symbol);
                const entry = { token };
                if (r.capacity !== undefined && r.capacity !== null) {
                    const cap = Number(r.capacity);
                    if (Number.isSafeInteger(cap) && cap >= 0)
                        entry.capacity = cap;
                }
                return entry;
            })
            .sort((a, b) => a.token.localeCompare(b.token))
            .slice(0, 16)
        : (input.resources === undefined ? ex.profile.resources : []);
    const name = String(input.name !== undefined ? input.name : ex.profile.name || "").trim().slice(0, 64);
    const nodeId = myNodeId() || (await signer()).identity.id || "node";
    await ensureLocalChain();
    await appendEvent("profile", { nodeId, name, roles, capabilities, resources });
    ex.profile = { roles, capabilities, resources, name };
    ex.updatedAt = Date.now();
    save();
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid: " + verified.error);
    notifyExchange({ type: "profile" });
    return { ...ex.profile };
}

/** Build, sign and publish this node's signed resource profile. */
export async function publishMyProfile() {
    const ex = ensureExchangeState();
    const { identity, sign } = await signer();
    const nodeId = myNodeId() || identity.id || "node";
    const profile = await createNodeProfile({
        owner: identity.pub,
        nodeId,
        name: ex.profile.name || S.device?.name || identity.name || nodeId,
        roles: ex.profile.roles,
        capabilities: ex.profile.capabilities,
        resources: ex.profile.resources,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    }, sign);
    if (typeof transport.publishProfile === "function")
        await transport.publishProfile(profile).catch(() => null);
    if (typeof transport.broadcastFrame === "function")
        await transport.broadcastFrame(profile).catch(() => null);
    return profile;
}

async function broadcastOffer(offer) {
    if (typeof transport.publishOffer === "function")
        await transport.publishOffer(offer).catch(() => null);
    if (typeof transport.broadcastFrame === "function")
        await transport.broadcastFrame(offer).catch(() => null);
}

async function broadcastCancel(cancel) {
    if (typeof transport.publishCancel === "function")
        await transport.publishCancel(cancel).catch(() => null);
    if (typeof transport.broadcastFrame === "function")
        await transport.broadcastFrame(cancel).catch(() => null);
}

function mergePeerOffer(offer) {
    const ex = ensureExchangeState();
    const id = offer.id;
    const existing = ex.peerOffers.find((o) => o && o.id === id);
    if (existing) {
        if (offerSigningString(existing) !== offerSigningString(offer))
            throw new Error("conflicting signed offer for id " + id);
        return { offer: existing, duplicate: true };
    }
    ex.peerOffers = [offer, ...ex.peerOffers.filter((o) => o && o.id !== id)].slice(0, 200);
    return { offer, duplicate: false };
}

export async function createExchangeOffer(input = {}) {
    const ex = ensureExchangeState();
    const { identity, sign } = await signer();
    const give = input.give;
    const want = input.want;
    if (!give || !want)
        throw new Error("offer needs give and want assets");
    const giveToken = normalizeTokenId(give.token !== undefined ? give.token : give.symbol);
    const wantToken = normalizeTokenId(want.token !== undefined ? want.token : want.symbol);
    if (giveToken === "MESH" || wantToken === "MESH")
        await syncTimeCredits().catch(() => null);
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid: " + verified.error);
    const balances = verified.balances || {};
    const giveAmount = Number(give.amount);
    if (!Number.isSafeInteger(giveAmount) || giveAmount <= 0)
        throw new Error("give amount must be a positive integer");
    if (Number(balances[giveToken] || 0) < giveAmount)
        throw new Error("insufficient " + giveToken + " balance: have " + (balances[giveToken] || 0) + ", need " + giveAmount);
    const nowMs = Date.now();
    const expiresAt = Math.trunc(input.expiresAt ?? (nowMs + 60 * 60 * 1000));
    const tokenMeta = metaForTokens([giveToken, wantToken], input.tokenMeta);
    const offer = await createOffer({
        owner: identity.pub,
        nodeId: myNodeId() || identity.id,
        give: { token: giveToken, amount: giveAmount },
        want: { token: wantToken, amount: Number(want.amount) },
        expiresAt,
        issuedAt: nowMs,
        memo: input.memo,
        tokenMeta,
    }, sign, { hashHex: hashText });
    await appendEvent("offer", { offer });
    const post = await verifyLocalChain();
    if (!post.ok)
        throw new Error("local chain is invalid after offer: " + post.error);
    notifyExchange({ type: "offer", offer });
    await broadcastOffer(offer);
    return offer;
}

export async function cancelExchangeOffer(offerId) {
    const ex = ensureExchangeState();
    const { identity, sign } = await signer();
    const id = String(offerId || "").trim();
    if (!id)
        throw new Error("offer id is required");
    await ensureLocalChain();
    const snapshot = deriveChainState(ex.chain, identity.pub);
    const mine = snapshot.offers.find((o) => o.id === id);
    if (!mine)
        throw new Error("offer not found in this node's chain");
    if (mine.status !== "active")
        throw new Error("offer is not active (" + mine.status + ")");
    const cancel = await createOfferCancel({ offerId: id, owner: identity.pub, at: Date.now() }, sign);
    await appendEvent("cancel", { offerId: id, cancel });
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid after cancel: " + verified.error);
    notifyExchange({ type: "cancel", offerId: id });
    await broadcastCancel(cancel);
    return cancel;
}

export async function acceptExchangeOffer(offer, opts = {}) {
    const ex = ensureExchangeState();
    const { identity, sign } = await signer();
    const nowMs = opts.now ?? Date.now();
    const checked = await verifyOffer(offer, { verifySignature: verifyDeviceSignature, now: nowMs });
    if (!checked.ok)
        throw new Error(checked.error);
    if (offer.owner === identity.pub)
        throw new Error("cannot accept your own offer");
    const offerId = offer.id;
    if (ex.cancelledOffers.includes(offerId))
        throw new Error("offer was cancelled by its owner");
    if (normalizeTokenId(offer.want.token) === "MESH" || normalizeTokenId(offer.give.token) === "MESH")
        await syncTimeCredits().catch(() => null);
    const verified = await verifyLocalChain();
    if (!verified.ok)
        throw new Error("local chain is invalid: " + verified.error);
    const balances = verified.balances || {};
    if (!canAffordOffer(offer, balances))
        throw new Error("insufficient " + offer.want.token + " balance: have " + (balances[offer.want.token] || 0) + ", need " + offer.want.amount);
    const offerHash = await hashText(offerSigningString(offer));
    const acceptance = await createTradeAcceptance({
        offer,
        taker: identity.pub,
        takerNodeId: myNodeId() || identity.id,
        offerHash,
        at: nowMs,
    }, sign);
    const tradeCheck = await verifyTradeAcceptance(acceptance, {
        verifySignature: verifyDeviceSignature,
        expectedOffer: offer,
        expectedTaker: identity.pub,
        offerHash,
        now: nowMs,
    });
    if (!tradeCheck.ok)
        throw new Error(tradeCheck.error);
    const body = tradeBodyForTaker(offer, acceptance);
    await appendEvent("trade", body);
    const post = await verifyLocalChain();
    if (!post.ok)
        throw new Error("local chain is invalid after trade: " + post.error);
    const receipt = {
        tradeId: acceptance.tradeId,
        offerId: offer.id,
        counterparty: offer.owner,
        role: "taker",
        give: body.give,
        receive: body.receive,
        at: body.at,
        offerHash,
        direction: "out",
        offer,
        acceptance,
        status: "recorded",
    };
    ex.trades = [receipt, ...(ex.trades || []).filter((t) => t.tradeId !== receipt.tradeId)].slice(0, 100);
    ex.peerOffers = ex.peerOffers.filter((o) => o && o.id !== offer.id);
    ex.updatedAt = Date.now();
    save();
    notifyExchange({ type: "trade", trade: receipt });
    if (typeof transport.sendFrame === "function") {
        const target = offer.nodeId || offer.owner;
        await transport.sendFrame(target, acceptance).catch(() => null);
    }
    return { offer, acceptance, trade: receipt };
}

/** Merge a verified peer offer into the local cache. */
export async function acceptPeerOffer(offer) {
    const verified = await verifyOffer(offer, { verifySignature: verifyDeviceSignature });
    if (!verified.ok)
        throw new Error(verified.error);
    const merged = mergePeerOffer(offer);
    save();
    notifyExchange({ type: "peer-offer", offer: merged.offer });
    return merged.offer;
}

export async function refreshPeerOffers(opts = {}) {
    const ex = ensureExchangeState();
    ex.syncing = true;
    try {
        let raw = [];
        let cancels = [];
        let profiles = [];
        if (typeof transport.queryOffers === "function") {
            const res = await transport.queryOffers({ limit: opts.limit || 64, token: opts.token });
            raw = Array.isArray(res) ? res : (res && Array.isArray(res.offers) ? res.offers : []);
            cancels = res && Array.isArray(res.cancels) ? res.cancels : [];
            profiles = res && Array.isArray(res.profiles) ? res.profiles : [];
        }
        const nowMs = opts.now ?? Date.now();
        for (const cancel of cancels.slice(0, 128)) {
            const checked = await verifyOfferCancel(cancel, { verifySignature: verifyDeviceSignature, now: nowMs });
            if (!checked.ok)
                continue;
            const existing = ex.peerOffers.find((o) => o && o.id === cancel.offerId);
            if (existing && existing.owner !== cancel.owner)
                continue;
            if (!ex.cancelledOffers.includes(cancel.offerId))
                ex.cancelledOffers = [cancel.offerId, ...ex.cancelledOffers].slice(0, 500);
            ex.peerOffers = ex.peerOffers.filter((o) => o && o.id !== cancel.offerId);
        }
        for (const candidate of raw.slice(0, 128)) {
            const checked = await verifyOffer(candidate, { verifySignature: verifyDeviceSignature, now: nowMs });
            if (!checked.ok)
                continue;
            if (ex.cancelledOffers.includes(candidate.id))
                continue;
            try { mergePeerOffer(candidate); } catch { /* conflicting id */ }
        }
        for (const profile of profiles.slice(0, 64)) {
            const checked = await verifyNodeProfile(profile, { verifySignature: verifyDeviceSignature, now: nowMs });
            if (!checked.ok)
                continue;
            ex.peerProfiles = [profile, ...ex.peerProfiles.filter((p) => p && p.owner !== profile.owner)].slice(0, 100);
        }
        await prunePeerOffers(nowMs);
        ex.updatedAt = Date.now();
        save();
        notifyExchange({ type: "peer-offers" });
        return ex.peerOffers.slice();
    }
    finally {
        ex.syncing = false;
    }
}

export async function prunePeerOffers(nowMs = Date.now()) {
    const ex = ensureExchangeState();
    const kept = [];
    for (const offer of ex.peerOffers || []) {
        if (!offer || ex.cancelledOffers.includes(offer.id))
            continue;
        const checked = await verifyOffer(offer, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (checked.ok)
            kept.push(offer);
    }
    ex.peerOffers = kept.slice(0, 200);
    return ex.peerOffers.length;
}

/** Verify all cached peer offers/profiles (local storage is untrusted). */
export async function verifyCachedExchange() {
    const ex = ensureExchangeState();
    const nowMs = Date.now();
    const offers = [];
    for (const offer of ex.peerOffers || []) {
        const checked = await verifyOffer(offer, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (checked.ok && !ex.cancelledOffers.includes(offer.id))
            offers.push(offer);
    }
    const profiles = [];
    for (const profile of ex.peerProfiles || []) {
        const checked = await verifyNodeProfile(profile, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (checked.ok)
            profiles.push(profile);
    }
    ex.peerOffers = offers.slice(0, 200);
    ex.peerProfiles = profiles.slice(0, 100);
    const chain = await verifyLocalChain();
    save();
    return { chain, offers: ex.peerOffers.length, profiles: ex.peerProfiles.length };
}

/** Process a signed exchange object received as a peer frame. Transport is
 * never authenticated: every object is verified by its owner key. */
export async function handleExchangePeerFrame(ev) {
    const frame = ev && typeof ev === "object" ? (ev.frame && typeof ev.frame === "object" ? ev.frame : ev) : null;
    if (!frame)
        return { ok: false, error: "empty exchange frame" };
    const ex = ensureExchangeState();
    const nowMs = Date.now();
    if (frame.kind === "offer") {
        const checked = await verifyOffer(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!checked.ok)
            return { ok: false, error: checked.error };
        if (ex.cancelledOffers.includes(frame.id))
            return { ok: false, error: "offer was cancelled" };
        const merged = mergePeerOffer(frame);
        ex.updatedAt = Date.now();
        save();
        notifyExchange({ type: "peer-offer", offer: merged.offer });
        return { ok: true, offer: merged.offer, duplicate: merged.duplicate };
    }
    if (frame.kind === "offer-cancel") {
        const checked = await verifyOfferCancel(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!checked.ok)
            return { ok: false, error: checked.error };
        const existing = ex.peerOffers.find((o) => o && o.id === frame.offerId);
        if (existing && existing.owner !== frame.owner)
            return { ok: false, error: "cancel owner does not match offer owner" };
        if (!ex.cancelledOffers.includes(frame.offerId))
            ex.cancelledOffers = [frame.offerId, ...ex.cancelledOffers].slice(0, 500);
        ex.peerOffers = ex.peerOffers.filter((o) => o && o.id !== frame.offerId);
        ex.updatedAt = Date.now();
        save();
        notifyExchange({ type: "peer-cancel", offerId: frame.offerId });
        return { ok: true, offerId: frame.offerId };
    }
    if (frame.kind === "trade") {
        const { identity } = await signer();
        await ensureLocalChain();
        const snapshot = deriveChainState(ex.chain, identity.pub);
        const mine = snapshot.offers.find((o) => o.id === frame.offerId && o.owner === identity.pub);
        if (!mine)
            return { ok: false, error: "trade acceptance does not match an offer in this chain" };
        const offerHash = await hashText(offerSigningString(mine));
        const checked = await verifyTradeAcceptance(frame, {
            verifySignature: verifyDeviceSignature,
            expectedOffer: mine,
            offerHash,
            now: nowMs,
        });
        if (!checked.ok)
            return { ok: false, error: checked.error };
        if (snapshot.traded.includes(mine.id))
            return { ok: true, duplicate: true, tradeId: frame.tradeId };
        const body = tradeBodyForMaker(mine, frame);
        await appendEvent("trade", body);
        const post = await verifyLocalChain();
        if (!post.ok)
            return { ok: false, error: "local chain is invalid after trade: " + post.error };
        const receipt = {
            tradeId: frame.tradeId,
            offerId: mine.id,
            counterparty: frame.taker,
            role: "maker",
            give: body.give,
            receive: body.receive,
            at: body.at,
            offerHash,
            direction: "in",
            offer: mine,
            acceptance: frame,
            status: "recorded",
        };
        ex.trades = [receipt, ...(ex.trades || []).filter((t) => t.tradeId !== receipt.tradeId)].slice(0, 100);
        ex.peerOffers = ex.peerOffers.filter((o) => o && o.id !== mine.id);
        ex.updatedAt = Date.now();
        save();
        notifyExchange({ type: "trade", trade: receipt });
        return { ok: true, trade: receipt };
    }
    if (frame.kind === "profile") {
        const checked = await verifyNodeProfile(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!checked.ok)
            return { ok: false, error: checked.error };
        const rest = ex.peerProfiles.filter((p) => p && p.owner !== frame.owner);
        ex.peerProfiles = [frame, ...rest].slice(0, 100);
        ex.updatedAt = Date.now();
        save();
        notifyExchange({ type: "peer-profile", profile: frame });
        return { ok: true, profile: frame };
    }
    return { ok: false, error: "unsupported exchange frame" };
}

/** Offers this node can accept (I give what they want, they give what I want). */
export function matchingPeerOffers(opts = {}) {
    const ex = ensureExchangeState();
    const now = opts.now ?? Date.now();
    return findAcceptableOffers(ex.peerOffers, {
        giveToken: opts.giveToken,
        wantToken: opts.wantToken,
        now,
        owner: opts.owner,
    }).filter((offer) => {
        if (opts.excludeOwner && offer.owner === opts.excludeOwner)
            return false;
        return true;
    });
}

export function formatExchangeAmount(amount, token, meta) {
    try {
        return formatTokenAmount(amount, token, meta || ensureExchangeState().tokenMeta);
    }
    catch {
        return String(amount);
    }
}

export function parseExchangeAmount(input, token, meta) {
    return parseTokenAmount(input, token, meta || ensureExchangeState().tokenMeta);
}

export function exchangeTokenInfo(token, meta) {
    try {
        return tokenInfo(token, meta || ensureExchangeState().tokenMeta);
    }
    catch {
        return { symbol: String(token || ""), name: String(token || ""), unit: "units", decimals: 0, category: "custom" };
    }
}

/** Initialize on app boot: make sure the local chain exists and re-verify the
 * cached exchange state. Never throws; UI shows errors from state. */
export function initMeshExchange() {
    if (initialized)
        return;
    initialized = true;
    const ex = ensureExchangeState();
    void (async () => {
        try {
            await ensureLocalChain();
            const res = await verifyLocalChain();
            if (!res.ok)
                ex.chainError = res.error;
            ex.updatedAt = Date.now();
            save();
        }
        catch (e) {
            ex.chainError = e && e.message ? e.message : String(e);
            save();
        }
    })();
}

export function stopMeshExchange() {
    initialized = false;
}

export { NODE_ROLES, NODE_ROLE_IDS, RESOURCE_TOKENS };
