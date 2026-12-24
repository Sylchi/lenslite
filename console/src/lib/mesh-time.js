/* Browser time-credit wallet for MESH.
 *
 * MESH is time online: every millisecond the device is connected and observed
 * by the mesh earns 1 MESH, and every symbol transferred to a peer costs 1
 * MESH paid to the node that serves the transfer. The private Ed25519 wallet
 * key stays in this device's IndexedDB; the gateway (or any other mesh node
 * acting as a gateway) only witnesses observed online time and never holds
 * user funds.
 */
import { S, save, idbGet, idbPut, ensureDatabaseOpen } from "./store";
import "./host-entropy";
import { now } from "./core";
import { formatMesh } from "./wallet";
import {
    base58Decode,
    decodeBase64,
    encodeBase64,
    generateKeypair,
    MeshTimeClient,
} from "./solana";
import {
    MICROS_PER_MS,
    MICROS_PER_SYMBOL,
    MAX_CLAIM_MS,
    CLAIM_BATCH_MS,
    TICK_MS,
    HEARTBEAT_GAP_MS,
    advanceOnline,
    accrualMicros,
    symbolFeeMicros,
    symbolCount,
    messageSymbolCount,
    claimAmountMs,
    shouldClaim,
    availableBalanceMicros,
} from "./mesh-time-core";
import {
    onMeshState,
    timeBindWallet,
    timeWitnessInfo,
    timeWitnessSign,
} from "./tor-mesh";

const KEY_STORE = "device";
const KEY_ID = "mesh-time-key";
const CLAIM_RETRY_MS = 10_000;
const SETTLE_RETRY_MS = 5_000;

let keyPromise = null;
let onlineTimer = null;
let lastTickAt = 0;
let boundAt = 0;
let initialized = false;
let flushTimer = null;
let nextClaimRetryAt = 0;
let nextSettleRetryAt = 0;
let unsubscribeMesh = null;
let tickSaveCounter = 0;

function errorText(e, fallback) {
    return e && e.message ? e.message : (String(e || fallback || "time wallet error"));
}

function pushTransaction(tx) {
    if (!tx || !tx.id)
        return;
    const list = (S.meshTime.transactions || []).filter((t) => t.id !== tx.id);
    list.unshift({ ...tx });
    S.meshTime.transactions = list.slice(0, 100);
}

async function loadOrCreateKey() {
    if (keyPromise)
        return keyPromise;
    keyPromise = (async () => {
        let seed = null;
        try {
            await ensureDatabaseOpen();
            const rec = await idbGet(KEY_STORE, KEY_ID);
            if (rec && typeof rec.seed === "string" && rec.seed) {
                const decoded = decodeBase64(rec.seed);
                if (decoded.length === 32)
                    seed = decoded;
            }
        }
        catch {
            seed = null;
        }
        if (!seed) {
            seed = generateKeypair().seed;
            try {
                await idbPut(KEY_STORE, { seed: encodeBase64(seed), createdAt: Date.now() }, KEY_ID);
            }
            catch {
                /* key still lives for this session */
            }
        }
        const pair = generateKeypair(seed);
        S.meshTime.address = pair.address;
        return pair;
    })();
    keyPromise.catch(() => {
        keyPromise = null;
    });
    return keyPromise;
}

/** Resolve (creating once) the device's local time-wallet signer. */
export async function getTimeKeypair() {
    return await loadOrCreateKey();
}

/** Export the seed for backup; only call from an explicit user action. */
export async function exportTimeSeed() {
    const pair = await loadOrCreateKey();
    return encodeBase64(pair.seed);
}

/** Replace the local time-wallet seed from a backup. */
export async function importTimeSeed(seedBase64) {
    const decoded = decodeBase64(String(seedBase64 || "").trim());
    if (decoded.length !== 32)
        throw new Error("Time wallet backup must be a 32-byte base64 seed");
    await ensureDatabaseOpen();
    await idbPut(KEY_STORE, { seed: encodeBase64(decoded), createdAt: Date.now() }, KEY_ID);
    keyPromise = null;
    boundAt = 0;
    S.meshTime.binding = "";
    S.meshTime.gateway = null;
    S.meshTime.loaded = false;
    S.meshTime.config = null;
    S.meshTime.balanceMicros = 0;
    const pair = await loadOrCreateKey();
    save();
    return pair.address;
}

export function timeClient() {
    return new MeshTimeClient({ rpcUrl: S.meshTime.rpcUrl, programId: S.meshTime.programId });
}

export function timeRates() {
    const config = S.meshTime.config;
    return {
        microsPerMs: Number(config?.microsPerMs || MICROS_PER_MS),
        microsPerSymbol: Number(config?.microsPerSymbol || MICROS_PER_SYMBOL),
        maxClaimMs: Number(config?.maxClaimMs || MAX_CLAIM_MS),
        minWitnesses: Number(config?.minWitnesses || 1),
    };
}

export function timeSymbolFeeMicros(symbols) {
    return symbolFeeMicros(symbols, timeRates().microsPerSymbol);
}

export function timeAvailableMicros() {
    return availableBalanceMicros(S.meshTime.balanceMicros, S.meshTime.pendingSymbols, timeRates().microsPerSymbol);
}

export function timeSessionEarnedMicros() {
    return accrualMicros(S.meshTime.sessionMs, timeRates().microsPerMs);
}

/** Fetch the on-chain MESH program config and this wallet's token balance. */
export async function refreshTimeWallet(opts = {}) {
    const pair = await loadOrCreateKey();
    const client = timeClient();
    S.meshTime.syncing = true;
    try {
        const config = await client.getConfig();
        let balance = 0n;
        if (config)
            balance = (await client.meshBalance(pair.address)).amount || 0n;
        S.meshTime.config = config;
        S.meshTime.balanceMicros = Number(balance);
        S.meshTime.loaded = true;
        S.meshTime.error = "";
        S.meshTime.updatedAt = now();
        save();
        return { config, address: pair.address, balanceMicros: S.meshTime.balanceMicros };
    }
    catch (e) {
        S.meshTime.error = errorText(e, "time wallet refresh failed");
        S.meshTime.loaded = true;
        S.meshTime.updatedAt = now();
        save();
        throw e;
    }
    finally {
        S.meshTime.syncing = false;
    }
}

/** Bind this device's Solana wallet on the connected witness/gateway node. */
export async function refreshTimeWitness() {
    if (S.mesh.status !== "connected")
        throw new Error("Connect to the mesh to reach a time witness");
    const pair = await loadOrCreateKey();
    if (boundAt && S.meshTime.binding === pair.address && S.meshTime.gateway)
        return S.meshTime.gateway;
    const bind = await timeBindWallet(pair.address);
    const info = await timeWitnessInfo();
    if (bind && bind.witness && info && info.pubkey && bind.witness !== info.pubkey)
        throw new Error("gateway witness key changed during binding");
    if (info && info.bound && info.bound !== pair.address)
        throw new Error("gateway already witnesses another wallet for this device");
    S.meshTime.binding = pair.address;
    S.meshTime.gateway = info || null;
    boundAt = Date.now();
    S.meshTime.updatedAt = now();
    save();
    return info;
}

function addOnlineTick() {
    if (S.mesh.status !== "connected") {
        stopOnlineTracking();
        return;
    }
    const t = Date.now();
    if (!lastTickAt)
        lastTickAt = t;
    const next = advanceOnline({
        sessionMs: S.meshTime.sessionMs,
        lifetimeOnlineMs: S.meshTime.lifetimeOnlineMs,
        lastTick: lastTickAt,
    }, t, { maxGapMs: HEARTBEAT_GAP_MS });
    S.meshTime.sessionMs = next.sessionMs;
    S.meshTime.lifetimeOnlineMs = next.lifetimeOnlineMs;
    S.meshTime.online = true;
    lastTickAt = next.lastTick;
    if (next.creditedMs > 0) {
        tickSaveCounter += 1;
        if (tickSaveCounter % 5 === 0)
            save();
        maybeAutoClaim(t);
        if (S.meshTime.pendingSymbols > 0)
            maybeAutoSettle(t);
    }
}

function maybeAutoClaim(t) {
    if (S.meshTime.claiming || S.mesh.status !== "connected" || !S.meshTime.loaded || !S.meshTime.config)
        return;
    if (t < nextClaimRetryAt)
        return;
    const rates = timeRates();
    const due = shouldClaim(S.meshTime.sessionMs, {
        maxClaimMs: rates.maxClaimMs,
        batchMs: Math.min(CLAIM_BATCH_MS, rates.maxClaimMs),
        claimedLastMs: S.meshTime.claimedLastMs,
        lastClaimAt: S.meshTime.lastClaimAt,
        now: t,
        minElapsedSinceLastClaimMs: 1_000,
    });
    if (!due)
        return;
    void claimTimeCredit({ auto: true }).catch(() => {
        nextClaimRetryAt = Date.now() + CLAIM_RETRY_MS;
    });
}

function maybeAutoSettle(t) {
    if (S.meshTime.settling || S.mesh.status !== "connected" || !S.meshTime.pendingSymbols)
        return;
    if (t < nextSettleRetryAt)
        return;
    scheduleSymbolSettlement(200);
}

function startOnlineTracking() {
    if (onlineTimer)
        return;
    lastTickAt = Date.now();
    S.meshTime.online = true;
    onlineTimer = setInterval(addOnlineTick, TICK_MS);
}

function stopOnlineTracking() {
    if (onlineTimer) {
        clearInterval(onlineTimer);
        onlineTimer = null;
    }
    S.meshTime.online = false;
    lastTickAt = 0;
}

async function handleConnected() {
    try {
        await loadOrCreateKey();
    }
    catch (e) {
        S.meshTime.error = errorText(e, "could not create time wallet");
        save();
        return;
    }
    S.meshTime.sessionMs = 0;
    startOnlineTracking();
    try {
        await refreshTimeWitness();
    }
    catch (e) {
        S.meshTime.error = errorText(e, "time witness binding failed");
        save();
    }
    try {
        await refreshTimeWallet({ silent: true });
    }
    catch {
        /* keep the last cached snapshot; online tracking still works */
    }
    if (S.meshTime.pendingSymbols > 0)
        scheduleSymbolSettlement(700);
}

function handleDisconnected() {
    stopOnlineTracking();
    clearTimeout(flushTimer);
    flushTimer = null;
    boundAt = 0;
    nextClaimRetryAt = 0;
    nextSettleRetryAt = 0;
    S.meshTime.sessionMs = 0;
    S.meshTime.error = "";
    save();
}

/** Start online-time accounting and follow the mesh connection state. */
export function initMeshTime() {
    if (initialized)
        return;
    initialized = true;
    void loadOrCreateKey().catch(() => {});
    unsubscribeMesh = onMeshState((state) => {
        if (state === "connected")
            void handleConnected();
        else
            handleDisconnected();
    });
    if (S.mesh.status === "connected")
        void handleConnected();
}

/** Stop timers (tests/hot reload). */
export function stopMeshTime() {
    stopOnlineTracking();
    clearTimeout(flushTimer);
    flushTimer = null;
    if (unsubscribeMesh) {
        unsubscribeMesh();
        unsubscribeMesh = null;
    }
    initialized = false;
}

/**
 * Claim earned online milliseconds. The connected gateway co-signs the claim
 * transaction as a witness, capped by the time it actually observed. Calls
 * with `{ auto: true }` respect the batch and elapsed-time rules silently.
 */
export async function claimTimeCredit(opts = {}) {
    if (S.meshTime.claiming)
        return null;
    if (S.mesh.status !== "connected")
        throw new Error("Connect to the mesh to claim online time");
    const pair = await loadOrCreateKey();
    if (!S.meshTime.config) {
        try {
            await refreshTimeWallet({ silent: true });
        }
        catch {
            /* reported below */
        }
    }
    if (!S.meshTime.config)
        throw new Error("The MESH time program is not initialized on this Solana RPC");
    const rates = timeRates();
    if (opts.auto) {
        const due = shouldClaim(S.meshTime.sessionMs, {
            maxClaimMs: rates.maxClaimMs,
            batchMs: CLAIM_BATCH_MS,
            claimedLastMs: S.meshTime.claimedLastMs,
            lastClaimAt: S.meshTime.lastClaimAt,
            now: Date.now(),
            minElapsedSinceLastClaimMs: 1_000,
        });
        if (!due)
            return null;
    }
    const claimedMs = claimAmountMs(S.meshTime.sessionMs, rates.maxClaimMs);
    if (claimedMs <= 0)
        throw new Error("No whole seconds of online time are ready to claim yet");
    if (S.meshTime.lastClaimAt > 0) {
        const elapsed = Date.now() - S.meshTime.lastClaimAt;
        const needed = Math.max(claimedMs, S.meshTime.claimedLastMs || 0) + 1_000;
        if (elapsed < needed) {
            const wait = Math.ceil((needed - elapsed) / 1000);
            throw new Error("Next uptime claim is available in about " + wait + "s");
        }
    }
    const gateway = await refreshTimeWitness();
    if (!gateway || !gateway.pubkey)
        throw new Error("The connected node did not advertise a time witness");
    if (gateway.programId && gateway.programId !== S.meshTime.programId)
        throw new Error("Connected gateway witnesses a different MESH program");
    S.meshTime.claiming = true;
    S.meshTime.error = "";
    save();
    try {
        const client = timeClient();
        const signature = await client.claimUptimeWithWitness({
            user: pair.address,
            signer: pair,
            claimedMs,
            witnesses: [gateway.pubkey],
            timeoutMs: opts.timeoutMs || 60_000,
            witnessSigner: async ({ pubkey, messageBase64 }) => {
                const res = await timeWitnessSign(messageBase64);
                if (res && res.pubkey && res.pubkey !== pubkey)
                    throw new Error("Time witness returned a different key");
                if (!res || !res.signature)
                    throw new Error("Time witness returned no signature");
                return res.signature;
            },
        });
        const minted = accrualMicros(claimedMs, rates.microsPerMs);
        S.meshTime.sessionMs = Math.max(0, S.meshTime.sessionMs - claimedMs);
        S.meshTime.claimedMs = (S.meshTime.claimedMs || 0) + claimedMs;
        S.meshTime.lastClaimAt = Date.now();
        S.meshTime.claimedLastMs = claimedMs;
        S.meshTime.balanceMicros = Math.max(0, Number(S.meshTime.balanceMicros || 0) + minted);
        S.meshTime.updatedAt = now();
        S.meshTime.error = "";
        pushTransaction({
            id: signature,
            kind: "claim",
            at: S.meshTime.lastClaimAt,
            deltaMicros: minted,
            claimedMs,
            witness: gateway.pubkey,
            ref: signature,
            memo: claimedMs + " ms online" + (gateway.pubkey ? " · witnessed by " + gateway.pubkey.slice(0, 8) + "…" : ""),
        });
        save();
        try {
            const balance = await client.meshBalance(pair.address);
            S.meshTime.balanceMicros = Number(balance.amount || 0n);
            save();
        }
        catch {
            /* optimistic balance above */
        }
        if (S.meshTime.pendingSymbols > 0)
            scheduleSymbolSettlement(300);
        return { signature, claimedMs, mintedMicros: minted, witness: gateway.pubkey };
    }
    catch (e) {
        S.meshTime.error = errorText(e, "uptime claim failed");
        S.meshTime.updatedAt = now();
        save();
        throw e;
    }
    finally {
        S.meshTime.claiming = false;
        save();
    }
}

/**
 * Debit time credit for symbols transferred to another node. The debit is
 * immediate locally (pending) and settled on-chain to the serving node.
 * Strings are counted in Unicode code points, binary payloads in bytes.
 */
export async function chargeSymbols(symbols, meta = {}) {
    const count = Math.max(0, Math.trunc(Number(symbols) || 0));
    if (!count)
        return { symbols: 0, feeMicros: 0 };
    const fee = timeSymbolFeeMicros(count);
    const available = timeAvailableMicros();
    if (fee > available) {
        throw new Error("Insufficient MESH time credit: " + count + " symbol" + (count === 1 ? "" : "s") +
            " cost " + formatMesh(fee) + " MESH, but only " + formatMesh(available) +
            " MESH is available. Stay online longer or claim your online time.");
    }
    S.meshTime.pendingSymbols = (Number(S.meshTime.pendingSymbols) || 0) + count;
    S.meshTime.lifetimeSymbols = (Number(S.meshTime.lifetimeSymbols) || 0) + count;
    S.meshTime.updatedAt = now();
    save();
    scheduleSymbolSettlement(900);
    return { symbols: count, feeMicros: fee, ...meta };
}
export async function chargeSymbolsForMessage(message) {
    const symbols = messageSymbolCount(message);
    if (!symbols)
        return { symbols: 0, feeMicros: 0 };
    return await chargeSymbols(symbols, { kind: "chat" });
}
export function symbolsIn(value) {
    return symbolCount(value);
}

/**
 * Send time-credit MESH directly to another device's bound Solana wallet.
 * Pending symbol fees stay reserved against the available balance.
 */
export async function transferTimeTokens({ recipient, amountMicros, memo = "", to = "", timeoutMs = 60_000 } = {}) {
    const amount = Math.trunc(Number(amountMicros) || 0);
    if (!Number.isSafeInteger(amount) || amount <= 0)
        throw new Error("Enter a valid MESH amount");
    const pair = await loadOrCreateKey();
    const recipientAddress = String(recipient || "").trim();
    let decoded = null;
    try {
        decoded = base58Decode(recipientAddress);
    }
    catch {
        decoded = null;
    }
    if (!decoded || decoded.length !== 32)
        throw new Error("Recipient has not bound a valid Solana MESH wallet");
    if (recipientAddress === pair.address)
        throw new Error("Choose a contact conversation to send MESH");
    const available = timeAvailableMicros();
    if (amount > available) {
        throw new Error("Insufficient MESH time credit: " + formatMesh(amount) + " MESH requested, but only " +
            formatMesh(available) + " MESH is available after pending symbol fees. Stay online longer or claim online time.");
    }
    if (!S.meshTime.config) {
        try {
            await refreshTimeWallet({ silent: true });
        }
        catch {
            /* transferTokens only needs the mint, not the config account */
        }
    }
    const client = timeClient();
    const signature = await client.transferTokens({
        sender: pair.address,
        signer: pair,
        recipient: recipientAddress,
        amountMicros: amount,
        timeoutMs,
    });
    S.meshTime.balanceMicros = Math.max(0, Number(S.meshTime.balanceMicros || 0) - amount);
    S.meshTime.updatedAt = now();
    S.meshTime.error = "";
    pushTransaction({
        id: signature,
        kind: "transfer",
        at: now(),
        deltaMicros: -amount,
        amountMicros: amount,
        recipient: recipientAddress,
        to: to || "",
        ref: signature,
        memo: memo ? memo : "MESH transfer to " + recipientAddress.slice(0, 8) + "…",
    });
    save();
    try {
        const balance = await client.meshBalance(pair.address);
        S.meshTime.balanceMicros = Number(balance.amount || 0n);
        save();
    }
    catch {
        /* optimistic balance above */
    }
    return { signature, recipient: recipientAddress, amountMicros: amount };
}
function scheduleSymbolSettlement(delayMs = 900) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
        flushTimer = null;
        if (S.mesh.status !== "connected" || !S.meshTime.pendingSymbols || S.meshTime.settling)
            return;
        void settleSymbolPayments().catch(() => {
            nextSettleRetryAt = Date.now() + SETTLE_RETRY_MS;
        });
    }, Math.max(0, delayMs));
}

/** Settle locally debited symbols to the connected serving node on Solana. */
export async function settleSymbolPayments(opts = {}) {
    if (S.meshTime.settling)
        return null;
    if (S.mesh.status !== "connected")
        throw new Error("Connect to the mesh to settle symbol fees");
    const symbols = Math.max(0, Math.trunc(Number(S.meshTime.pendingSymbols) || 0));
    if (!symbols)
        return null;
    const pair = await loadOrCreateKey();
    const gateway = await refreshTimeWitness();
    const provider = String(gateway?.provider || gateway?.pubkey || "").trim();
    if (!provider)
        throw new Error("The serving node did not advertise a Solana fee address");
    const fee = timeSymbolFeeMicros(symbols);
    S.meshTime.settling = true;
    S.meshTime.error = "";
    save();
    try {
        const client = timeClient();
        const signature = await client.paySymbols({
            sender: pair.address,
            signer: pair,
            provider,
            symbols,
            timeoutMs: opts.timeoutMs || 60_000,
        });
        S.meshTime.pendingSymbols = Math.max(0, (Number(S.meshTime.pendingSymbols) || 0) - symbols);
        S.meshTime.spentMicros = (Number(S.meshTime.spentMicros) || 0) + fee;
        S.meshTime.balanceMicros = Math.max(0, Number(S.meshTime.balanceMicros || 0) - fee);
        S.meshTime.updatedAt = now();
        S.meshTime.error = "";
        pushTransaction({
            id: signature,
            kind: "symbols",
            at: now(),
            deltaMicros: -fee,
            amountMicros: fee,
            symbols,
            provider,
            ref: signature,
            memo: symbols + " symbol" + (symbols === 1 ? "" : "s") + " → serving node " + provider.slice(0, 8) + "…",
        });
        save();
        try {
            const balance = await client.meshBalance(pair.address);
            S.meshTime.balanceMicros = Number(balance.amount || 0n);
            save();
        }
        catch {
            /* optimistic balance above */
        }
        return { signature, symbols, feeMicros: fee, provider };
    }
    catch (e) {
        S.meshTime.error = errorText(e, "symbol settlement failed");
        S.meshTime.updatedAt = now();
        save();
        throw e;
    }
    finally {
        S.meshTime.settling = false;
        save();
    }
}

/** Update the Solana RPC / MESH program used by the local time wallet. */
export async function configureTimeWallet({ rpcUrl, programId } = {}) {
    const nextRpc = rpcUrl != null ? String(rpcUrl).trim() : S.meshTime.rpcUrl;
    const nextProgram = programId != null ? String(programId).trim() : S.meshTime.programId;
    if (!/^https?:\/\//i.test(nextRpc))
        throw new Error("Solana RPC URL must start with http:// or https://");
    let decoded;
    try {
        decoded = base58Decode(nextProgram);
    }
    catch {
        decoded = null;
    }
    if (!decoded || decoded.length !== 32)
        throw new Error("MESH program id must be a base58 Solana address");
    S.meshTime.rpcUrl = nextRpc;
    S.meshTime.programId = nextProgram;
    S.meshTime.config = null;
    S.meshTime.balanceMicros = 0;
    S.meshTime.loaded = false;
    S.meshTime.error = "";
    save();
    return await refreshTimeWallet({ silent: true });
}

/** One-time on-chain initialization; the payer wallet needs SOL for rent. */
export async function initializeTimeProgram(opts = {}) {
    const pair = await loadOrCreateKey();
    const rates = timeRates();
    const signature = await timeClient().initialize({
        payer: pair.address,
        signer: pair,
        microsPerMs: opts.microsPerMs ?? rates.microsPerMs,
        microsPerSymbol: opts.microsPerSymbol ?? rates.microsPerSymbol,
        maxClaimMs: opts.maxClaimMs ?? rates.maxClaimMs,
        minWitnesses: opts.minWitnesses ?? 1,
    });
    await refreshTimeWallet({ silent: true });
    pushTransaction({
        id: signature,
        kind: "init",
        at: now(),
        deltaMicros: 0,
        ref: signature,
        memo: "MESH time program initialized",
    });
    save();
    return signature;
}
