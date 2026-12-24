/* Pure time-credit accounting helpers for MESH.
 *
 * One token is one second of MESH? No: the unit is literal online time:
 *   1 ms online  -> 1 MESH  (= 1_000_000 micro-MESH)
 *   1 symbol     -> 1 MESH  (= 1_000_000 micro-MESH)
 *
 * These helpers have no DOM, IndexedDB or Solana RPC dependencies so they can
 * be tested directly and shared by the wallet, chat and browser runtime.
 */
export const MICROS_PER_MESH = 1_000_000;
export const MICROS_PER_MS = 1_000_000;
export const MICROS_PER_SYMBOL = 1_000_000;
export const MESH_DECIMALS = 6;
export const TICK_MS = 1_000;
export const HEARTBEAT_GAP_MS = 3_000;
export const CLAIM_BATCH_MS = 15_000;
export const MAX_CLAIM_MS = 60_000;
export const MIN_CLAIM_MS = 1_000;

export function symbolCount(value) {
    if (value == null)
        return 0;
    if (typeof value === "number")
        return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
    if (typeof value === "string")
        return Array.from(value).length;
    if (value instanceof Uint8Array || value instanceof ArrayBuffer)
        return value.byteLength;
    if (Array.isArray(value))
        return value.length;
    if (typeof value.size === "number")
        return Math.max(0, Math.trunc(value.size));
    if (typeof value.byteLength === "number")
        return Math.max(0, Math.trunc(value.byteLength));
    return 0;
}

export function messageSymbolCount(message) {
    if (!message || typeof message !== "object")
        return 0;
    let count = symbolCount(message.text || "");
    for (const att of message.attachments || []) {
        if (!att)
            continue;
        count += symbolCount(att.size != null ? Number(att.size) : att.bytes || 0);
    }
    return count;
}

export function accrualMicros(onlineMs, microsPerMs = MICROS_PER_MS) {
    const ms = Math.max(0, Math.trunc(Number(onlineMs) || 0));
    const rate = Number(microsPerMs) || 0;
    const value = ms * rate;
    return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
}

export function symbolFeeMicros(symbols, microsPerSymbol = MICROS_PER_SYMBOL) {
    const n = Math.max(0, Math.trunc(Number(symbols) || 0));
    const rate = Number(microsPerSymbol) || 0;
    const value = n * rate;
    return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * Online time is credited only for a heartbeat gap within `maxGapMs`. A
 * suspended tab, closed socket or missed heartbeats produce a gap that is not
 * retroactively credited. Returns the milliseconds earned by this tick.
 */
export function heartbeatCreditMs(lastTick, nowMs, maxGapMs = HEARTBEAT_GAP_MS) {
    const last = Number(lastTick) || 0;
    const now = Number(nowMs) || 0;
    if (last <= 0 || now <= last)
        return 0;
    const gap = now - last;
    if (gap > maxGapMs)
        return 0;
    return Math.trunc(gap);
}

/**
 * Pure state transition for one online tick.
 * `session` is `{ sessionMs, lifetimeOnlineMs, lastTick }`.
 */
export function advanceOnline(session, nowMs, opts = {}) {
    const maxGapMs = opts.maxGapMs || HEARTBEAT_GAP_MS;
    const lastTick = Number(session && session.lastTick) || 0;
    const creditedMs = heartbeatCreditMs(lastTick, nowMs, maxGapMs);
    const next = {
        sessionMs: Math.max(0, Number(session && session.sessionMs) || 0) + creditedMs,
        lifetimeOnlineMs: Math.max(0, Number(session && session.lifetimeOnlineMs) || 0) + creditedMs,
        lastTick: Number(nowMs) || 0,
        creditedMs,
    };
    return next;
}

/** Whole-second claim amount that will satisfy the on-chain clock check. */
export function claimAmountMs(sessionMs, maxClaimMs = MAX_CLAIM_MS) {
    const session = Math.max(0, Math.trunc(Number(sessionMs) || 0));
    const max = Math.max(MIN_CLAIM_MS, Math.trunc(Number(maxClaimMs) || MAX_CLAIM_MS));
    const wholeSeconds = Math.floor(session / 1000) * 1000;
    if (wholeSeconds < MIN_CLAIM_MS)
        return 0;
    return Math.min(wholeSeconds, max);
}

/** True when a claim is worth submitting and the previous claim is settled. */
export function shouldClaim(sessionMs, opts = {}) {
    const batchMs = opts.batchMs || CLAIM_BATCH_MS;
    const minElapsedSinceLastClaimMs = opts.minElapsedSinceLastClaimMs || 0;
    const lastClaimAt = Number(opts.lastClaimAt) || 0;
    const now = Number(opts.now) || 0;
    if (claimAmountMs(sessionMs, opts.maxClaimMs || MAX_CLAIM_MS) <= 0)
        return false;
    if (lastClaimAt > 0) {
        const since = now - lastClaimAt;
        if (since < 0)
            return false;
        const claimed = Math.max(0, Math.trunc(Number(opts.claimedLastMs) || 0));
        if (claimed > 0 && since < claimed + minElapsedSinceLastClaimMs)
            return false;
    }
    return sessionMs >= batchMs;
}

export function symbolDebtMicros(pendingSymbols, microsPerSymbol = MICROS_PER_SYMBOL) {
    return symbolFeeMicros(pendingSymbols, microsPerSymbol);
}

export function availableBalanceMicros(balanceMicros, pendingSymbols, microsPerSymbol = MICROS_PER_SYMBOL) {
    const balance = Number(balanceMicros) || 0;
    return Math.max(0, balance - symbolDebtMicros(pendingSymbols, microsPerSymbol));
}
