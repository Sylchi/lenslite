/* Cross-chain signed payment requests and non-custodial HTLC swap protocol.
 *
 * This module is pure ECMAScript: no network, storage, browser globals or
 * signer lives here. It defines:
 *   - Signed payment requests bound to a chain, asset, base-unit amount and
 *     validated payee address.
 *   - Two-party hashlocked swaps: maker proposal (commitment to SHA-256
 *     preimage + deadlines), taker acceptance, per-leg funding evidence,
 *     claim evidence with preimage reveal, and refund evidence after expiry.
 *   - Chain-specific evidence checks using chain model descriptors, plus a
 *     deterministic state machine and async signature/evidence verification.
 *
 * Trust boundary: records are claims, not settlement. An external RPC adapter
 * (see crosschain-chains.js CHAIN_RPC_ACTIONS and the browser wrapper) must
 * broadcast transactions and observe funding/claim/refund confirmation before
 * an application treats value as moved. No central ledger or order book exists.
 */
import { canonicalJson } from "./mesh-dns-core.js";
import { sha256 } from "./msr/stdlib/hash.js";
import { bytesToHex } from "./msr/stdlib/bytes.js";
import { base58Decode, base58Encode } from "./solana.js";
import {
    CHAIN_RPC_ACTIONS,
    chainInfo,
    chainTimelock,
    normalizeAssetAmount,
    normalizeChainAddress,
    normalizeChainId,
    parseAssetRef,
    parseChainAddress,
    strictHexToBytes,
    toBytes,
    utf8Encode,
} from "./crosschain-chains.js";

export { CHAIN_RPC_ACTIONS, chainInfo, chainTimelock, normalizeChainId };

export const CROSSCHAIN_VERSION = 1;
export const CROSSCHAIN_KINDS = Object.freeze([
    "payment-request",
    "swap-proposal",
    "swap-accept",
    "swap-funding",
    "swap-claim",
    "swap-refund",
]);
export const CROSSCHAIN_RECORD_PREFIXES = Object.freeze({
    "payment-request": "vision-crosschain-payment-request-v1\n",
    "swap-proposal": "vision-crosschain-swap-proposal-v1\n",
    "swap-accept": "vision-crosschain-swap-accept-v1\n",
    "swap-funding": "vision-crosschain-swap-funding-v1\n",
    "swap-claim": "vision-crosschain-swap-claim-v1\n",
    "swap-refund": "vision-crosschain-swap-refund-v1\n",
});
export const MAX_CROSSCHAIN_RECORD_BYTES = 16 * 1024;
export const MAX_CROSSCHAIN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const CROSSCHAIN_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_SWAP_DEADLINE_MS = 10 * 60 * 1000;
export const MIN_SWAP_TIMELOCK_GAP_MS = 10 * 60 * 1000;
export const SWAP_ROLES = Object.freeze(["maker", "taker"]);
export const SWAP_LEGS = Object.freeze(["give", "want"]);

const ID_RE = /^[A-Za-z0-9_.:-]{4,96}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function isObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
function cleanText(value, max = 200) {
    return String(value == null ? "" : value).trim().slice(0, max);
}
function requireId(value, label) {
    const id = cleanText(value, 96);
    if (!ID_RE.test(id))
        throw new Error(label + " must be 4-96 characters of [A-Za-z0-9_.:-]");
    return id;
}
function requireOwner(value) {
    const owner = cleanText(value, 1024);
    if (!owner)
        throw new Error("owner public key is required");
    return owner;
}
function requireNodeId(value) {
    const nodeId = cleanText(value, 128);
    if (!nodeId)
        throw new Error("nodeId is required");
    return nodeId;
}
function requireTime(value, label) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0)
        throw new Error(label + " must be a non-negative integer timestamp");
    return n;
}
function normalizeMemo(value) {
    return cleanText(value, 200);
}

function stripSignature(record) {
    const out = {};
    for (const key of Object.keys(record || {})) {
        if (key !== "signature")
            out[key] = record[key];
    }
    return out;
}

export function crosschainSigningString(record) {
    if (!isObject(record) || !CROSSCHAIN_RECORD_PREFIXES[record.kind])
        throw new Error("unsupported crosschain record kind");
    return CROSSCHAIN_RECORD_PREFIXES[record.kind] + canonicalJson(stripSignature(record));
}

export function crosschainRecordBytes(record) {
    try {
        return utf8Encode(JSON.stringify(record)).length;
    }
    catch {
        return Infinity;
    }
}

function normalizeAssetAmountForChain(chainId, input) {
    const amount = normalizeAssetAmount(input);
    const parsed = parseAssetRef(amount.asset);
    if (parsed.chainId !== chainId)
        throw new Error("asset " + amount.asset + " does not belong to chain " + chainId);
    return { asset: amount.asset, amount: amount.amount, decimals: amount.decimals };
}

function normalizeAddressForAsset(assetRef, address, label) {
    const parsed = parseAssetRef(assetRef);
    try {
        return normalizeChainAddress(parsed.chainId, address);
    }
    catch (e) {
        throw new Error(label + ": " + (e && e.message ? e.message : String(e)));
    }
}

function normalizeHashLock(value) {
    const text = cleanText(value, 66).toLowerCase().replace(/^0x/, "");
    if (!HASH_RE.test(text))
        throw new Error("hashLock must be a 32-byte SHA-256 hex digest");
    return text;
}
function normalizePreimage(value) {
    const text = (typeof value === "string" ? value : bytesToHex(toBytes(value))).trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{64}$/.test(text))
        throw new Error("preimage must be 32-byte hex");
    return text;
}

/** SHA-256 commitment used by the HTLC legs (Bitcoin OP_SHA256, EVM/Solana
 * contracts checking SHA-256). */
export function swapHashLock(preimage) {
    return bytesToHex(sha256(strictHexToBytes(normalizePreimage(preimage), 32)));
}

/* ---------------- shape normalization ---------------- */

function buildPaymentRequestBody(input) {
    if (!isObject(input))
        throw new Error("payment request must be an object");
    const chainId = normalizeChainId(input.chainId || input.chain);
    let amountInput = input.asset || input.amountAsset;
    if (amountInput == null) {
        const chain = chainInfo(chainId);
        amountInput = chain.caip2 + "/slip44:" + chain.slip44;
    }
    const assetAmount = normalizeAssetAmountForChain(chainId, {
        asset: amountInput,
        amount: input.amount,
        decimals: input.decimals,
    });
    const issuedAt = requireTime(input.issuedAt, "issuedAt");
    const expiresAt = input.expiresAt !== undefined
        ? requireTime(input.expiresAt, "expiresAt")
        : issuedAt + MAX_CROSSCHAIN_LIFETIME_MS;
    if (expiresAt <= issuedAt)
        throw new Error("expiresAt must be after issuedAt");
    if (expiresAt - issuedAt > MAX_CROSSCHAIN_LIFETIME_MS)
        throw new Error("payment request lifetime exceeds 7 days");
    const body = {
        v: CROSSCHAIN_VERSION,
        kind: "payment-request",
        id: requireId(input.id, "payment request id"),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        chainId,
        asset: assetAmount.asset,
        amount: assetAmount.amount,
        decimals: assetAmount.decimals,
        payeeAddress: normalizeChainAddress(chainId, input.payeeAddress || input.address),
        issuedAt,
        expiresAt,
    };
    const memo = normalizeMemo(input.memo);
    if (memo)
        body.memo = memo;
    return body;
}

function buildSwapProposalBody(input) {
    if (!isObject(input))
        throw new Error("swap proposal must be an object");
    if (!isObject(input.give) || !isObject(input.want))
        throw new Error("swap proposal requires give and want asset amounts");
    const giveChainId = parseAssetRef(input.give.asset).chainId;
    const wantChainId = parseAssetRef(input.want.asset).chainId;
    const give = normalizeAssetAmountForChain(giveChainId, input.give);
    const want = normalizeAssetAmountForChain(wantChainId, input.want);
    const issuedAt = requireTime(input.issuedAt, "issuedAt");
    const giveDeadlineMs = requireTime(input.giveDeadlineMs, "giveDeadlineMs");
    const wantDeadlineMs = requireTime(input.wantDeadlineMs, "wantDeadlineMs");
    if (giveDeadlineMs <= issuedAt + MIN_SWAP_DEADLINE_MS)
        throw new Error("giveDeadlineMs must be at least 10 minutes after issuance");
    if (wantDeadlineMs < giveDeadlineMs + MIN_SWAP_TIMELOCK_GAP_MS)
        throw new Error("wantDeadlineMs must exceed giveDeadlineMs by at least 10 minutes");
    if (wantDeadlineMs >= issuedAt + MAX_CROSSCHAIN_LIFETIME_MS)
        throw new Error("swap deadlines must be before the 7-day proposal lifetime limit");
    const expiresAt = input.expiresAt !== undefined
        ? requireTime(input.expiresAt, "expiresAt")
        : Math.min(issuedAt + MAX_CROSSCHAIN_LIFETIME_MS, wantDeadlineMs + 60 * 60 * 1000);
    if (expiresAt <= issuedAt)
        throw new Error("expiresAt must be after issuedAt");
    if (expiresAt <= wantDeadlineMs)
        throw new Error("swap proposal expiresAt must be after wantDeadlineMs so refunds remain verifiable");
    if (expiresAt - issuedAt > MAX_CROSSCHAIN_LIFETIME_MS)
        throw new Error("swap proposal lifetime exceeds 7 days");
    // Validate that each deadline is representable as a chain-native timelock.
    chainTimelock(giveChainId, giveDeadlineMs);
    chainTimelock(wantChainId, wantDeadlineMs);
    const body = {
        v: CROSSCHAIN_VERSION,
        kind: "swap-proposal",
        id: requireId(input.id, "swap id"),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        hashLock: normalizeHashLock(input.hashLock),
        give,
        want,
        giveDeadlineMs,
        wantDeadlineMs,
        makerGiveRefundAddress: normalizeAddressForAsset(give.asset, input.makerGiveRefundAddress, "makerGiveRefundAddress"),
        makerWantReceiveAddress: normalizeAddressForAsset(want.asset, input.makerWantReceiveAddress, "makerWantReceiveAddress"),
        issuedAt,
        expiresAt,
    };
    const memo = normalizeMemo(input.memo);
    if (memo)
        body.memo = memo;
    return body;
}

function normalizeSwapParties(body, proposal, input) {
    const giveParsed = parseAssetRef(proposal.give.asset);
    const wantParsed = parseAssetRef(proposal.want.asset);
    const role = String(input.role || "").toLowerCase();
    if (!SWAP_ROLES.includes(role))
        throw new Error("swap role must be maker or taker");
    if (role === "taker") {
        body.takerGivePayoutAddress = normalizeAddressForAsset(proposal.give.asset, input.takerGivePayoutAddress, "takerGivePayoutAddress");
        body.takerWantRefundAddress = normalizeAddressForAsset(proposal.want.asset, input.takerWantRefundAddress, "takerWantRefundAddress");
    }
    void giveParsed;
    void wantParsed;
    return body;
}

function buildSwapAcceptanceBody(input) {
    if (!isObject(input))
        throw new Error("swap acceptance must be an object");
    if (!isObject(input.proposal))
        throw new Error("swap acceptance requires the proposal to bind its digest");
    const proposal = input.proposal;
    const body = {
        v: CROSSCHAIN_VERSION,
        kind: "swap-accept",
        id: requireId(input.id, "acceptance id"),
        proposalId: requireId(proposal.id, "proposal id"),
        proposalDigest: bytesToHex(sha256(utf8Encode(canonicalJson(stripSignature(proposal))))),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        issuedAt: requireTime(input.issuedAt, "issuedAt"),
    };
    normalizeSwapParties(body, proposal, { role: "taker", ...input });
    return body;
}

function normalizeLeg(input, kind = "funding") {
    const chainId = normalizeChainId(input.chainId || input.chain);
    const chain = chainInfo(chainId);
    // Funding records carry the asset amount; claim/refund evidence only
    // references the chain and leg, so do not require asset fields there.
    const amount = kind === "funding"
        ? normalizeAssetAmountForChain(chainId, input.asset != null
            ? { asset: input.asset, amount: input.amount, decimals: input.decimals }
            : { asset: chain.caip2 + "/slip44:" + chain.slip44, amount: input.amount, decimals: input.decimals })
        : null;
    const role = String(input.role || "").toLowerCase();
    const leg = String(input.leg || "").toLowerCase();
    if (!SWAP_ROLES.includes(role))
        throw new Error("swap role must be maker or taker");
    if (!SWAP_LEGS.includes(leg))
        throw new Error("swap leg must be give or want");
    if (kind === "claim") {
        // The maker claims the taker-funded want leg by revealing the
        // preimage; the taker claims the maker-funded give leg afterwards.
        if ((role === "maker" && leg !== "want") || (role === "taker" && leg !== "give"))
            throw new Error(role + " can only claim the " + (role === "maker" ? "want" : "give") + " leg");
    }
    else if ((role === "maker" && leg !== "give") || (role === "taker" && leg !== "want")) {
        throw new Error(role + " can only fund/refund the " + (role === "maker" ? "give" : "want") + " leg");
    }
    return amount ? { chainId, amount, role, leg } : { chainId, role, leg };
}

export function normalizeTxRef(chainInput, txRef) {
    const chain = chainInfo(chainInput);
    const raw = cleanText(txRef, 200);
    if (!raw)
        throw new Error("txRef is required");
    if (chain.family === "solana") {
        const bytes = base58Decode(raw);
        if (bytes.length !== 64)
            throw new Error("Solana tx signature must decode to 64 bytes");
        return base58Encode(bytes);
    }
    const bytes = strictHexToBytes(raw.replace(/^0x/i, ""), 32);
    const hex = bytesToHex(bytes);
    return chain.family === "evm" ? "0x" + hex : hex;
}

function buildSwapFundingBody(input) {
    if (!isObject(input))
        throw new Error("swap funding must be an object");
    const leg = normalizeLeg(input);
    const body = {
        v: CROSSCHAIN_VERSION,
        kind: "swap-funding",
        id: requireId(input.id, "funding id"),
        swapId: requireId(input.swapId || input.proposalId, "swapId"),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        role: leg.role,
        leg: leg.leg,
        chainId: leg.chainId,
        ...leg.amount,
        txRef: normalizeTxRef(leg.chainId, input.txRef || input.txid),
        address: normalizeChainAddress(leg.chainId, input.address || input.htlcAddress),
        issuedAt: requireTime(input.issuedAt, "issuedAt"),
    };
    if (chainInfo(leg.chainId).family === "utxo") {
        const outputIndex = Number(input.outputIndex == null ? input.vout : input.outputIndex);
        if (!Number.isInteger(outputIndex) || outputIndex < 0 || outputIndex > 0xffffffff)
            throw new Error("UTXO funding requires a non-negative outputIndex/vout");
        body.outputIndex = outputIndex;
    }
    if (input.locktime != null) {
        const lock = input.locktime;
        const value = isObject(lock) ? lock.value : lock;
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 0)
            throw new Error("funding locktime must be a non-negative integer");
        body.locktime = { kind: isObject(lock) && lock.kind ? cleanText(lock.kind, 32) : "timestamp", value: n };
    }
    if (input.confirmations != null) {
        const conf = Number(input.confirmations);
        if (!Number.isInteger(conf) || conf < 0)
            throw new Error("confirmations must be a non-negative integer");
        body.confirmations = conf;
    }
    const txData = input.txData != null ? cleanText(input.txData, 4096) : "";
    if (txData)
        body.txData = txData;
    return body;
}

function buildSwapClaimBody(input) {
    if (!isObject(input))
        throw new Error("swap claim must be an object");
    const leg = normalizeLeg(input, "claim");
    return {
        v: CROSSCHAIN_VERSION,
        kind: "swap-claim",
        id: requireId(input.id, "claim id"),
        swapId: requireId(input.swapId || input.proposalId, "swapId"),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        role: leg.role,
        leg: leg.leg,
        chainId: leg.chainId,
        txRef: normalizeTxRef(leg.chainId, input.txRef || input.txid),
        preimage: normalizePreimage(input.preimage),
        issuedAt: requireTime(input.issuedAt, "issuedAt"),
    };
}

function buildSwapRefundBody(input) {
    if (!isObject(input))
        throw new Error("swap refund must be an object");
    const leg = normalizeLeg(input, "refund");
    return {
        v: CROSSCHAIN_VERSION,
        kind: "swap-refund",
        id: requireId(input.id, "refund id"),
        swapId: requireId(input.swapId || input.proposalId, "swapId"),
        owner: requireOwner(input.owner),
        nodeId: requireNodeId(input.nodeId),
        role: leg.role,
        leg: leg.leg,
        chainId: leg.chainId,
        txRef: normalizeTxRef(leg.chainId, input.txRef || input.txid),
        issuedAt: requireTime(input.issuedAt, "issuedAt"),
    };
}

/** Normalize and shape-check any cross-chain record without signing. */
export function normalizeCrosschainRecord(record) {
    if (!isObject(record))
        throw new Error("crosschain record must be an object");
    if (!CROSSCHAIN_RECORD_PREFIXES[record.kind])
        throw new Error("unsupported crosschain record kind");
    switch (record.kind) {
        case "payment-request": return buildPaymentRequestBody(record);
        case "swap-proposal": return buildSwapProposalBody(record);
        case "swap-accept": return buildSwapAcceptanceBody(record);
        case "swap-funding": return buildSwapFundingBody(record);
        case "swap-claim": return buildSwapClaimBody(record);
        case "swap-refund": return buildSwapRefundBody(record);
        default: throw new Error("unsupported crosschain record kind");
    }
}

function validateCommon(record) {
    if (!isObject(record))
        return "crosschain record must be an object";
    const bytes = crosschainRecordBytes(record);
    if (!Number.isFinite(bytes))
        return "crosschain record is not serializable";
    if (bytes > MAX_CROSSCHAIN_RECORD_BYTES)
        return "crosschain record is too large";
    if (record.v !== CROSSCHAIN_VERSION)
        return "crosschain record version must be 1";
    if (!CROSSCHAIN_RECORD_PREFIXES[record.kind])
        return "unsupported crosschain record kind";
    if (!ID_RE.test(String(record.id || "")))
        return "invalid record id";
    if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 1024)
        return "owner public key is required";
    if (typeof record.nodeId !== "string" || !record.nodeId || record.nodeId.length > 128)
        return "nodeId is required";
    if (!Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0)
        return "issuedAt is invalid";
    if (typeof record.signature !== "string" || record.signature.length < 16 || record.signature.length > 2048)
        return "signature is required";
    return "";
}

/** Shape validation returning an empty string when valid, otherwise an error. */
export function validateCrosschainRecordShape(record) {
    const common = validateCommon(record);
    if (common)
        return common;
    if (record.expiresAt !== undefined) {
        if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
            return "expiresAt must be after issuedAt";
        if (record.expiresAt - record.issuedAt > MAX_CROSSCHAIN_LIFETIME_MS)
            return "record lifetime exceeds 7 days";
    }
    try {
        switch (record.kind) {
            case "payment-request": {
                const expected = buildPaymentRequestBody(record);
                if (canonicalJson(expected) !== canonicalJson(stripSignature(record)))
                    return "payment request fields are not normalized";
                return "";
            }
            case "swap-proposal": {
                const expected = buildSwapProposalBody(record);
                if (canonicalJson(expected) !== canonicalJson(stripSignature(record)))
                    return "swap proposal fields are not normalized";
                return "";
            }
            case "swap-accept": {
                const required = ["proposalId", "proposalDigest", "takerGivePayoutAddress", "takerWantRefundAddress"];
                for (const field of required) {
                    if (typeof record[field] !== "string" || !record[field])
                        return "swap accept " + field + " is required";
                }
                if (!/^[0-9a-f]{64}$/.test(record.proposalDigest))
                    return "swap accept proposalDigest is invalid";
                if (!/^[A-Za-z0-9_.:-]{4,96}$/.test(record.proposalId))
                    return "swap accept proposalId is invalid";
                return "";
            }
            case "swap-funding": {
                const normalized = buildSwapFundingBody(record);
                if (canonicalJson(normalized) !== canonicalJson(stripSignature(record)))
                    return "swap funding fields are not normalized";
                return "";
            }
            case "swap-claim":
            case "swap-refund": {
                const normalized = record.kind === "swap-claim" ? buildSwapClaimBody(record) : buildSwapRefundBody(record);
                if (canonicalJson(normalized) !== canonicalJson(stripSignature(record)))
                    return record.kind + " fields are not normalized";
                return "";
            }
            default:
                return "unsupported crosschain record kind";
        }
    }
    catch (e) {
        return e && e.message ? e.message : String(e);
    }
}

/* ---------------- creation ---------------- */

async function signRecord(body, sign) {
    if (typeof sign !== "function")
        throw new Error("signer is required");
    const signature = await sign(crosschainSigningString(body));
    if (typeof signature !== "string" || signature.length < 16)
        throw new Error("signer returned an invalid signature");
    const record = { ...body, signature };
    const shapeError = validateCrosschainRecordShape(record);
    if (shapeError)
        throw new Error(shapeError);
    return record;
}

export async function createPaymentRequest(input, sign, opts = {}) {
    const body = buildPaymentRequestBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}
export async function createSwapProposal(input, sign, opts = {}) {
    const body = buildSwapProposalBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}
export async function createSwapAcceptance(input, sign, opts = {}) {
    const body = buildSwapAcceptanceBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}
export async function createSwapFunding(input, sign, opts = {}) {
    const body = buildSwapFundingBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}
export async function createSwapClaim(input, sign, opts = {}) {
    const body = buildSwapClaimBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}
export async function createSwapRefund(input, sign, opts = {}) {
    const body = buildSwapRefundBody({ ...input, issuedAt: input.issuedAt ?? opts.issuedAt });
    return signRecord(body, sign);
}

/* ---------------- verification ---------------- */

function timeError(record, nowMs) {
    if (record.issuedAt > nowMs + CROSSCHAIN_CLOCK_SKEW_MS)
        return { ok: false, error: "record was issued in the future" };
    if (record.expiresAt !== undefined && record.expiresAt <= nowMs)
        return { ok: false, error: "record has expired" };
    return null;
}

async function verifySigned(record, opts = {}) {
    const shapeError = validateCrosschainRecordShape(record);
    if (shapeError)
        return { ok: false, error: shapeError };
    if (typeof opts.verifySignature !== "function")
        return { ok: false, error: "signature verifier is required" };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const tErr = timeError(record, nowMs);
    if (tErr)
        return tErr;
    if (opts.expectedOwner && record.owner !== opts.expectedOwner)
        return { ok: false, error: "record owner does not match expected owner" };
    if (opts.expectedNodeId && record.nodeId !== opts.expectedNodeId)
        return { ok: false, error: "record nodeId does not match expected node" };
    if (opts.pinnedKeys && opts.pinnedKeys[record.nodeId] && opts.pinnedKeys[record.nodeId] !== record.owner)
        return { ok: false, error: "pinned key mismatch for " + record.nodeId };
    let valid = false;
    try {
        valid = await opts.verifySignature(record.owner, crosschainSigningString(record), record.signature);
    }
    catch {
        valid = false;
    }
    if (!valid)
        return { ok: false, error: "signature is invalid" };
    return null;
}

export async function verifyPaymentRequest(record, opts = {}) {
    if (!isObject(record) || record.kind !== "payment-request")
        return { ok: false, error: "not a payment request" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    if (opts.expectedPayee && normalizeChainAddress(record.chainId, opts.expectedPayee) !== record.payeeAddress)
        return { ok: false, error: "payment request payee does not match expected payee" };
    return { ok: true, request: record };
}

export async function verifySwapProposal(record, opts = {}) {
    if (!isObject(record) || record.kind !== "swap-proposal")
        return { ok: false, error: "not a swap proposal" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    if (opts.expectedHashLock && normalizeHashLock(opts.expectedHashLock) !== record.hashLock)
        return { ok: false, error: "swap proposal hashLock mismatch" };
    return { ok: true, proposal: record };
}

function proposalDigest(proposal) {
    return bytesToHex(sha256(utf8Encode(canonicalJson(stripSignature(proposal)))));
}

export async function verifySwapAcceptance(record, opts = {}) {
    if (!isObject(record) || record.kind !== "swap-accept")
        return { ok: false, error: "not a swap acceptance" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    const proposal = opts.proposal;
    if (!isObject(proposal) || proposal.kind !== "swap-proposal")
        return { ok: false, error: "acceptance verification requires the proposal" };
    const acceptKeys = new Set(["v", "kind", "id", "proposalId", "proposalDigest", "owner", "nodeId", "issuedAt", "takerGivePayoutAddress", "takerWantRefundAddress"]);
    for (const key of Object.keys(stripSignature(record))) {
        if (!acceptKeys.has(key))
            return { ok: false, error: "unexpected swap accept field: " + key };
    }
    if (record.proposalId !== proposal.id)
        return { ok: false, error: "acceptance proposalId mismatch" };
    if (record.proposalDigest !== proposalDigest(proposal))
        return { ok: false, error: "acceptance proposal digest mismatch" };
    if (record.owner === proposal.owner)
        return { ok: false, error: "taker must be a different owner than maker" };
    try {
        const giveAddress = normalizeAddressForAsset(proposal.give.asset, record.takerGivePayoutAddress, "takerGivePayoutAddress");
        const refundAddress = normalizeAddressForAsset(proposal.want.asset, record.takerWantRefundAddress, "takerWantRefundAddress");
        if (giveAddress !== record.takerGivePayoutAddress)
            return { ok: false, error: "takerGivePayoutAddress is not normalized" };
        if (refundAddress !== record.takerWantRefundAddress)
            return { ok: false, error: "takerWantRefundAddress is not normalized" };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
    return { ok: true, acceptance: record };
}

function legMatchesProposal(record, proposal) {
    const claim = record.kind === "swap-claim";
    const expectedRole = record.leg === "give"
        ? (claim ? "taker" : "maker")
        : (claim ? "maker" : "taker");
    if (record.role !== expectedRole)
        return record.kind + " leg " + record.leg + " belongs to the " + expectedRole;
    const legAmount = record.leg === "give" ? proposal.give : proposal.want;
    const chainId = parseAssetRef(legAmount.asset).chainId;
    if (record.chainId !== chainId)
        return "record chainId does not match proposal leg";
    if (record.kind === "swap-funding" && (record.asset !== legAmount.asset || record.amount !== legAmount.amount || record.decimals !== legAmount.decimals))
        return "record asset/amount does not match proposal leg";
    return "";
}

function legOwnerError(record, proposal, acceptance) {
    const claim = record.kind === "swap-claim";
    let expectedOwner;
    let label;
    if (claim) {
        if (record.leg === "give") {
            if (!acceptance)
                return "give-leg claim requires the verified taker acceptance";
            expectedOwner = acceptance.owner;
            label = "taker";
        }
        else {
            expectedOwner = proposal.owner;
            label = "maker";
        }
    }
    else if (record.leg === "give") {
        expectedOwner = proposal.owner;
        label = "maker";
    }
    else {
        if (!acceptance)
            return record.kind + " of the want leg requires the verified taker acceptance";
        expectedOwner = acceptance.owner;
        label = "taker";
    }
    if (record.owner !== expectedOwner)
        return record.kind + " of the " + record.leg + " leg must be signed by the " + label;
    return "";
}

export async function verifySwapFunding(record, opts = {}) {
    if (!isObject(record) || record.kind !== "swap-funding")
        return { ok: false, error: "not a swap funding record" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    const proposal = opts.proposal;
    if (!isObject(proposal) || proposal.kind !== "swap-proposal")
        return { ok: false, error: "funding verification requires the proposal" };
    if (record.swapId !== proposal.id)
        return { ok: false, error: "funding swapId mismatch" };
    const legError = legMatchesProposal(record, proposal);
    if (legError)
        return { ok: false, error: legError };
    const ownerError = legOwnerError(record, proposal, opts.acceptance);
    if (ownerError)
        return { ok: false, error: ownerError };
    if (opts.txVerifier) {
        const tx = await opts.txVerifier(record);
        if (!tx || tx.ok !== true)
            return { ok: false, error: tx && tx.error ? tx.error : "on-chain funding evidence not verified" };
    }
    return { ok: true, funding: record };
}

export async function verifySwapClaim(record, opts = {}) {
    if (!isObject(record) || record.kind !== "swap-claim")
        return { ok: false, error: "not a swap claim record" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    const proposal = opts.proposal;
    if (!isObject(proposal) || proposal.kind !== "swap-proposal")
        return { ok: false, error: "claim verification requires the proposal" };
    if (record.swapId !== proposal.id)
        return { ok: false, error: "claim swapId mismatch" };
    const legError = legMatchesProposal(record, proposal);
    if (legError)
        return { ok: false, error: legError };
    const ownerError = legOwnerError(record, proposal, opts.acceptance);
    if (ownerError)
        return { ok: false, error: ownerError };
    if (swapHashLock(record.preimage) !== proposal.hashLock)
        return { ok: false, error: "claim preimage does not match hashLock" };
    if (opts.txVerifier) {
        const tx = await opts.txVerifier(record);
        if (!tx || tx.ok !== true)
            return { ok: false, error: tx && tx.error ? tx.error : "on-chain claim evidence not verified" };
    }
    return { ok: true, claim: record };
}

export async function verifySwapRefund(record, opts = {}) {
    if (!isObject(record) || record.kind !== "swap-refund")
        return { ok: false, error: "not a swap refund record" };
    const err = await verifySigned(record, opts);
    if (err)
        return err;
    const proposal = opts.proposal;
    if (!isObject(proposal) || proposal.kind !== "swap-proposal")
        return { ok: false, error: "refund verification requires the proposal" };
    if (record.swapId !== proposal.id)
        return { ok: false, error: "refund swapId mismatch" };
    const legError = legMatchesProposal(record, proposal);
    if (legError)
        return { ok: false, error: legError };
    const ownerError = legOwnerError(record, proposal, opts.acceptance);
    if (ownerError)
        return { ok: false, error: ownerError };
    const deadline = record.leg === "give" ? proposal.giveDeadlineMs : proposal.wantDeadlineMs;
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (nowMs < deadline || record.issuedAt < deadline)
        return { ok: false, error: "refund cannot be recorded before the leg deadline" };
    if (opts.txVerifier) {
        const tx = await opts.txVerifier(record);
        if (!tx || tx.ok !== true)
            return { ok: false, error: tx && tx.error ? tx.error : "on-chain refund evidence not verified" };
    }
    return { ok: true, refund: record };
}

export async function verifyCrosschainRecord(record, opts = {}) {
    if (!isObject(record))
        return { ok: false, error: "crosschain record must be an object" };
    switch (record.kind) {
        case "payment-request": return await verifyPaymentRequest(record, opts);
        case "swap-proposal": return await verifySwapProposal(record, opts);
        case "swap-accept": return await verifySwapAcceptance(record, opts);
        case "swap-funding": return await verifySwapFunding(record, opts);
        case "swap-claim": return await verifySwapClaim(record, opts);
        case "swap-refund": return await verifySwapRefund(record, opts);
        default: return { ok: false, error: "unsupported crosschain record kind" };
    }
}

/* ---------------- deterministic swap state machine ---------------- */

function recordsById(records) {
    const out = [];
    for (const rec of Array.isArray(records) ? records : []) {
        if (!isObject(rec))
            continue;
        out.push(rec);
    }
    return out;
}

/**
 * Derive a swap's state from proposal, acceptance and evidence records. This
 * is a pure consistency/state check (no signatures, no RPC). Use
 * verifySwapBundle() to verify signatures and optionally chain evidence first.
 */
export function deriveSwapState(bundle = {}, opts = {}) {
    const proposal = bundle.proposal;
    if (!isObject(proposal) || proposal.kind !== "swap-proposal")
        return { ok: false, error: "swap state requires a proposal", status: "invalid" };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const acceptance = bundle.acceptance || null;
    if (acceptance) {
        if (acceptance.kind !== "swap-accept")
            return { ok: false, error: "invalid acceptance record", status: "invalid" };
        if (acceptance.proposalId !== proposal.id || acceptance.proposalDigest !== proposalDigest(proposal))
            return { ok: false, error: "acceptance does not match proposal", status: "invalid" };
    }
    const fundings = recordsById(bundle.fundings);
    const claims = recordsById(bundle.claims);
    const refunds = recordsById(bundle.refunds);
    const result = {
        ok: true,
        swapId: proposal.id,
        crossChain: parseAssetRef(proposal.give.asset).chainId !== parseAssetRef(proposal.want.asset).chainId,
        hashLock: proposal.hashLock,
        giveDeadlineMs: proposal.giveDeadlineMs,
        wantDeadlineMs: proposal.wantDeadlineMs,
        giveFunded: false,
        wantFunded: false,
        giveClaimed: false,
        wantClaimed: false,
        giveRefunded: false,
        wantRefunded: false,
        preimage: null,
        funding: {},
        claims: {},
        refunds: {},
        status: "proposed",
        makerCanClaim: false,
        takerCanClaim: false,
        makerCanRefund: false,
        takerCanRefund: false,
    };
    if (acceptance) {
        if (acceptance.owner === proposal.owner)
            return { ok: false, error: "taker must differ from maker", status: "invalid" };
        result.accepted = true;
        result.taker = acceptance.owner;
        result.status = "accepted";
    }
    const apply = (record, target, flag) => {
        if (!isObject(record) || record.swapId !== proposal.id)
            return "record does not belong to swap";
        if (record.kind !== target.kind)
            return "unexpected record kind for " + target.kind;
        const legError = legMatchesProposal(record, proposal);
        if (legError)
            return legError;
        const ownerError = legOwnerError(record, proposal, acceptance);
        if (ownerError)
            return ownerError;
        if (target.kind === "swap-claim") {
            if (swapHashLock(record.preimage) !== proposal.hashLock)
                return "claim preimage does not match hashLock";
            if (result.preimage && result.preimage !== record.preimage)
                return "conflicting claim preimages";
            result.preimage = record.preimage;
        }
        const bucket = target.kind === "swap-funding" ? "funding" : (target.kind === "swap-claim" ? "claims" : "refunds");
        const slot = `${record.leg}:${record.owner}`;
        if (result[bucket][slot] && canonicalJson(result[bucket][slot]) !== canonicalJson(record))
            return "conflicting " + target.kind + " record for leg " + record.leg;
        result[bucket][slot] = record;
        result[flag] = true;
        return "";
    };
    for (const rec of fundings) {
        const flag = rec && rec.leg === "give" ? "giveFunded" : "wantFunded";
        const err = apply(rec, { kind: "swap-funding" }, flag);
        if (err)
            return { ok: false, error: err, status: "invalid" };
    }
    for (const rec of claims) {
        if (!result[rec && rec.leg === "give" ? "giveFunded" : "wantFunded"])
            return { ok: false, error: "claim requires the funding record for its leg", status: "invalid" };
        const flag = rec && rec.leg === "give" ? "giveClaimed" : "wantClaimed";
        const err = apply(rec, { kind: "swap-claim" }, flag);
        if (err)
            return { ok: false, error: err, status: "invalid" };
    }
    for (const rec of refunds) {
        if (!result[rec && rec.leg === "give" ? "giveFunded" : "wantFunded"])
            return { ok: false, error: "refund requires the funding record for its leg", status: "invalid" };
        const flag = rec && rec.leg === "give" ? "giveRefunded" : "wantRefunded";
        const err = apply(rec, { kind: "swap-refund" }, flag);
        if (err)
            return { ok: false, error: err, status: "invalid" };
    }
    const claimedKey = (leg) => Object.keys(result.claims).find((k) => k.startsWith(leg + ":"));
    const refundedKey = (leg) => Object.keys(result.refunds).find((k) => k.startsWith(leg + ":"));
    for (const leg of SWAP_LEGS) {
        if (claimedKey(leg) && refundedKey(leg))
            return { ok: false, error: "leg " + leg + " is both claimed and refunded", status: "disputed" };
    }
    if (result.giveFunded && result.giveClaimed && result.wantFunded && result.wantClaimed)
        result.status = "completed";
    else if (result.giveRefunded && result.wantRefunded)
        result.status = "refunded";
    else if (result.giveClaimed || result.wantClaimed)
        result.status = "claimed";
    else if (result.giveRefunded || result.wantRefunded)
        result.status = "partially-refunded";
    else if (result.giveFunded && result.wantFunded)
        result.status = "funded";
    else if (result.giveFunded)
        result.status = "funded-give";
    else if (result.wantFunded)
        result.status = "funded-want";
    else if (nowMs >= proposal.expiresAt && !acceptance)
        result.status = "expired";
    // Action hints: maker can claim the taker's funded want leg with the
    // preimage; taker can only claim the give leg once the preimage is known
    // (revealed by a claim or shared explicitly). Refunds are only safe after
    // the leg deadline and when that leg was not claimed.
    if (result.wantFunded && !result.wantClaimed && !result.wantRefunded && nowMs < proposal.wantDeadlineMs)
        result.makerCanClaim = true;
    if (result.giveFunded && !result.giveClaimed && !result.giveRefunded && nowMs < proposal.giveDeadlineMs && result.preimage)
        result.takerCanClaim = true;
    if (result.giveFunded && !result.giveClaimed && !result.giveRefunded && nowMs >= proposal.giveDeadlineMs)
        result.makerCanRefund = true;
    if (result.wantFunded && !result.wantClaimed && !result.wantRefunded && nowMs >= proposal.wantDeadlineMs)
        result.takerCanRefund = true;
    return result;
}

/** Verify every record signature (and optional txVerifier evidence) then
 * derive the swap state. */
export async function verifySwapBundle(bundle = {}, opts = {}) {
    const { proposal } = bundle;
    const proposalResult = await verifySwapProposal(proposal, opts);
    if (!proposalResult.ok)
        return proposalResult;
    let acceptance = null;
    if (bundle.acceptance) {
        const accepted = await verifySwapAcceptance(bundle.acceptance, { ...opts, proposal });
        if (!accepted.ok)
            return accepted;
        acceptance = bundle.acceptance;
    }
    const fundings = [];
    for (const rec of recordsById(bundle.fundings)) {
        const checked = await verifySwapFunding(rec, { ...opts, proposal, acceptance });
        if (!checked.ok)
            return checked;
        fundings.push(rec);
    }
    const claims = [];
    for (const rec of recordsById(bundle.claims)) {
        const checked = await verifySwapClaim(rec, { ...opts, proposal, acceptance });
        if (!checked.ok)
            return checked;
        claims.push(rec);
    }
    const refunds = [];
    for (const rec of recordsById(bundle.refunds)) {
        const checked = await verifySwapRefund(rec, { ...opts, proposal, acceptance });
        if (!checked.ok)
            return checked;
        refunds.push(rec);
    }
    const state = deriveSwapState({ proposal, acceptance, fundings, claims, refunds }, opts);
    return state.ok ? { ...state, proposal, acceptance } : state;
}

/* Re-export low-level helpers useful to wrappers/UI without importing chains. */
export { parseChainAddress, parseAssetRef };
