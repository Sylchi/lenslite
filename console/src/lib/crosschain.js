/* Browser-side cross-chain payments and exchange wrapper.
 *
 * Pure protocol logic lives in crosschain-core.js; chain encodings live in
 * crosschain-chains.js / crosschain-utxo.js / crosschain-evm.js /
 * crosschain-solana.js. This module adds browser state (S.crosschain), device
 * key signing/publishing, an in-memory key vault and an explicit external RPC
 * adapter boundary. Private keys and swap preimages are never written into
 * serialized state or published records.
 */
import { S, save, emptyCrosschainState } from "./store";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature, sha256Hex, randomId } from "./push";
import { hostRandomBytes } from "./host-entropy";
import {
    chainInfo,
    chainRpcAction,
    deriveChainAddress,
    listChains,
    nativeAsset,
    normalizeChainAddress,
    normalizeChainId,
    normalizeEvmAddress,
    parseAssetRef,
    parseDecimalAmount,
    parseChainAddress,
    strictHexToBytes,
    bytesToHex,
    hexToBytes,
    tokenAsset,
    CHAIN_RPC_ACTIONS,
} from "./crosschain-chains";
import {
    createBitcoinTransaction,
    signBitcoinInput,
    bitcoinSerializeTransaction,
    bitcoinTxid,
} from "./crosschain-utxo";
import {
    signEthereumTransaction,
    buildEvmTokenTransfer,
} from "./crosschain-evm";
import {
    buildSolanaTransfer,
    buildSolanaSplTransfer,
} from "./crosschain-solana";
import {
    CROSSCHAIN_KINDS,
    validateCrosschainRecordShape,
    createPaymentRequest,
    verifyPaymentRequest,
    createSwapProposal,
    verifySwapProposal,
    createSwapAcceptance,
    verifySwapAcceptance,
    createSwapFunding,
    verifySwapFunding,
    createSwapClaim,
    verifySwapClaim,
    createSwapRefund,
    verifySwapRefund,
    verifyCrosschainRecord,
    verifySwapBundle,
    deriveSwapState,
    swapHashLock,
    crosschainSigningString,
} from "./crosschain-core";

const encoder = new TextEncoder();
const updateHandlers = new Set();
const vault = new Map();
const swapSecrets = new Map();
let transport = {};
let initPromise = null;

export function setCrosschainTransport(next) {
    transport = { ...transport, ...(next || {}) };
}
export function onCrosschainUpdate(handler) {
    if (typeof handler !== "function")
        return () => { };
    updateHandlers.add(handler);
    return () => updateHandlers.delete(handler);
}
function notify(ev = {}) {
    for (const fn of updateHandlers) {
        try { fn(ev); } catch { /* listener isolation */ }
    }
}

export function ensureCrosschainState() {
    if (!S.crosschain || typeof S.crosschain !== "object")
        S.crosschain = emptyCrosschainState();
    const st = S.crosschain;
    const base = emptyCrosschainState();
    for (const key of [
        "accounts", "paymentRequests", "proposals", "acceptances", "fundings", "claims", "refunds",
        "peerPaymentRequests", "peerProposals", "peerAcceptances", "peerFundings", "peerClaims", "peerRefunds",
    ]) {
        if (!Array.isArray(st[key]))
            st[key] = base[key];
    }
    if (typeof st.enabled !== "boolean")
        st.enabled = true;
    if (typeof st.owner !== "string")
        st.owner = "";
    if (typeof st.nodeId !== "string")
        st.nodeId = "";
    if (typeof st.selectedChain !== "string" || !st.selectedChain)
        st.selectedChain = "bitcoin";
    if (typeof st.error !== "string")
        st.error = "";
    return st;
}

async function currentSigner() {
    const identity = await getOrCreateIdentity();
    const st = ensureCrosschainState();
    st.owner = identity.pub;
    st.nodeId = String(S.mesh?.nodeId || S.device?.id || st.nodeId || identity.id || "").trim();
    return {
        identity,
        nodeId: st.nodeId || identity.id,
        sign: (message) => signWithDeviceKey(identity.key, message),
    };
}
async function hashText(text) {
    return await sha256Hex(encoder.encode(String(text)));
}

/* ---------------- key vault (in-memory only, never serialized) ---------------- */

function keyBytes(privateKey) {
    const bytes = privateKey instanceof Uint8Array ? new Uint8Array(privateKey) : strictHexToBytes(privateKey, 32);
    if (bytes.length !== 32)
        throw new Error("private key must be 32 bytes");
    return bytes;
}
function defaultScriptType(chain) {
    if (chain.family !== "utxo")
        return "";
    return chain.supportsSegwit ? "p2wpkh" : "p2pkh";
}

/** Derive and remember a public chain account. The private key stays only in
 * this module's in-memory vault and is never persisted or published. */
export function configureChainAccount(input = {}) {
    const chain = chainInfo(input.chain || input.chainId);
    const scriptType = String(input.scriptType || defaultScriptType(chain) || "").toLowerCase();
    const privateKey = keyBytes(input.privateKey);
    const address = deriveChainAddress({ chain: chain.id, privateKey, scriptType: scriptType || undefined });
    const account = {
        chainId: chain.id,
        address,
        scriptType,
        label: String(input.label || chain.name).trim().slice(0, 64) || chain.name,
        configuredAt: Date.now(),
    };
    vault.set(chain.id, { privateKey, scriptType });
    const st = ensureCrosschainState();
    st.accounts = [account, ...(st.accounts || []).filter((a) => !(a && a.chainId === chain.id))].slice(0, 32);
    st.updatedAt = Date.now();
    save();
    notify({ type: "account", account });
    return account;
}
export function forgetChainAccount(chainInput) {
    const chain = chainInfo(chainInput);
    vault.delete(chain.id);
    const st = ensureCrosschainState();
    st.accounts = (st.accounts || []).filter((a) => !(a && a.chainId === chain.id));
    save();
    notify({ type: "account-removed", chainId: chain.id });
    return true;
}
export function getChainAccount(chainInput) {
    const chain = chainInfo(chainInput);
    return (ensureCrosschainState().accounts || []).find((a) => a && a.chainId === chain.id) || null;
}
export function hasChainSigningKey(chainInput) {
    try { return vault.has(chainInfo(chainInput).id); }
    catch { return false; }
}
function requireChainKey(chainInput, override) {
    const chain = chainInfo(chainInput);
    if (override != null)
        return { privateKey: keyBytes(override), entry: vault.get(chain.id) || null };
    const entry = vault.get(chain.id);
    if (!entry)
        throw new Error("no local key configured for " + chain.id + "; call configureChainAccount or pass privateKey");
    return { privateKey: new Uint8Array(entry.privateKey), entry };
}

/* ---------------- RPC / broadcast adapter boundary ---------------- */

/** Call an external chain RPC adapter. There is no built-in node or implicit
 * public endpoint: without `transport.rpc` this fails explicitly. */
export async function chainRpcCall(chainInput, action, params = {}) {
    const meta = chainRpcAction(chainInput, action);
    if (typeof transport.rpc !== "function")
        throw new Error("chain RPC adapter is not configured (" + meta.chainId + " " + meta.action + ")");
    const res = await transport.rpc({ chainId: meta.chainId, action: meta.action, method: meta.method, params: params || {} });
    return res;
}

function toBaseUnits(value, label) {
    if (typeof value === "bigint") {
        if (value < 0n) throw new Error(label + " cannot be negative");
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(label + " must be a non-negative safe integer");
        return BigInt(value);
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim()))
        return BigInt(value.trim());
    throw new Error(label + " must be a non-negative base-unit integer");
}

function amountSpec(spec, label) {
    if (!spec || typeof spec !== "object")
        throw new Error(label + " requires a chain and amount");
    const chainId = normalizeChainId(spec.chain || spec.chainId);
    const chain = chainInfo(chainId);
    const assetRaw = spec.asset || (spec.token ? tokenAsset(chainId, spec.token) : nativeAsset(chainId));
    const parsed = parseAssetRef(assetRaw);
    if (parsed.chainId !== chainId)
        throw new Error(label + " asset does not belong to " + chainId);
    let decimals = spec.decimals;
    if (decimals == null)
        decimals = parsed.standard === "native" ? chain.decimals : null;
    let amount;
    if (spec.amountText != null) {
        if (decimals == null)
            throw new Error(label + " token amountText requires token decimals");
        amount = parseDecimalAmount(spec.amountText, Number(decimals));
    }
    else
        amount = spec.amount;
    if (amount == null)
        throw new Error(label + " amount is required");
    return { asset: parsed.ref, amount: String(amount), decimals: decimals == null ? undefined : Number(decimals) };
}

/* ---------------- local chain payment construction / signing ---------------- */

/** Build and sign a chain-native payment or token transfer. Missing nonce,
 * fee, blockhash or UTXO data is fetched only through `transport.rpc`;
 * otherwise the call fails explicitly. */
export async function prepareChainPayment(input = {}) {
    const chain = chainInfo(input.chain || input.chainId);
    const { privateKey, entry } = requireChainKey(chain.id, input.privateKey);
    const account = getChainAccount(chain.id);
    const scriptType = String(input.scriptType || entry?.scriptType || defaultScriptType(chain) || "").toLowerCase();
    const from = input.from || account?.address || deriveChainAddress({ chain: chain.id, privateKey, scriptType: scriptType || undefined });
    const amount = toBaseUnits(input.amount, "amount");
    if (amount <= 0n)
        throw new Error("amount must be positive");

    if (chain.family === "evm") {
        let target;
        let data = typeof input.data === "string" ? input.data : "";
        let value = amount;
        if (input.token) {
            const call = buildEvmTokenTransfer({ token: input.token, recipient: input.to, amount });
            target = call.token;
            data = call.data;
            value = 0n;
            input = { ...input, to: target };
        }
        else {
            target = normalizeEvmAddress(input.to);
        }
        let nonce = input.nonce;
        if (nonce == null) {
            const res = await chainRpcCall(chain.id, "nonce", { address: from });
            nonce = res && typeof res === "object" ? res.nonce : res;
            if (nonce == null)
                throw new Error("RPC nonce response is invalid");
        }
        let feeFields;
        if (input.maxFeePerGas != null || input.maxPriorityFeePerGas != null) {
            feeFields = {
                maxFeePerGas: input.maxFeePerGas,
                maxPriorityFeePerGas: input.maxPriorityFeePerGas ?? input.maxFeePerGas,
                type: 2,
            };
        }
        else if (input.gasPrice != null) {
            feeFields = { gasPrice: input.gasPrice, type: 0 };
        }
        else {
            const fees = await chainRpcCall(chain.id, "fees", {});
            if (fees && fees.maxFeePerGas != null) {
                feeFields = {
                    maxFeePerGas: fees.maxFeePerGas,
                    maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? fees.maxFeePerGas,
                    type: 2,
                };
            }
            else if (fees && fees.gasPrice != null) {
                feeFields = { gasPrice: fees.gasPrice, type: 0 };
            }
            else {
                throw new Error("fee data is required (set gasPrice/maxFeePerGas or configure an RPC fees adapter)");
            }
        }
        let gasLimit = input.gasLimit;
        if (gasLimit == null) {
            const hasData = data && data !== "0x";
            if (hasData) {
                const res = await chainRpcCall(chain.id, "estimateGas", { from, to: target, value, data });
                gasLimit = res && typeof res === "object" ? (res.gasLimit ?? res.gas) : res;
                if (gasLimit == null)
                    throw new Error("RPC estimateGas response is invalid");
            }
            else
                gasLimit = 21000;
        }
        const signed = signEthereumTransaction({
            chain: chain.id,
            privateKey,
            nonce,
            gasLimit,
            to: target,
            value,
            data,
            ...feeFields,
        });
        const payment = {
            chainId: chain.id,
            family: chain.family,
            from: signed.from,
            to: target,
            amount: amount.toString(),
            token: input.token || null,
            nonce: signed.nonce.toString(),
            txType: signed.type,
            rawTransaction: signed.rawTransaction,
            txHash: signed.hash,
            signed,
            createdAt: Date.now(),
        };
        const st = ensureCrosschainState();
        st.lastPayment = payment;
        st.updatedAt = Date.now();
        save();
        notify({ type: "payment-prepared", payment });
        return payment;
    }

    if (chain.family === "utxo") {
        const to = normalizeChainAddress(chain.id, input.to);
        let utxos = input.utxos;
        if (!utxos) {
            const res = await chainRpcCall(chain.id, "utxos", { address: from });
            utxos = Array.isArray(res) ? res : res?.utxos;
        }
        if (!Array.isArray(utxos) || !utxos.length)
            throw new Error("UTXO data is required (pass utxos or configure an RPC utxos adapter)");
        const inputs = utxos.map((u, i) => {
            if (!u || typeof u !== "object")
                throw new Error("utxo " + i + " is invalid");
            const txid = String(u.txid || "").replace(/^0x/i, "").toLowerCase();
            if (!/^[0-9a-f]{64}$/.test(txid))
                throw new Error("utxo " + i + " txid is invalid");
            const vout = Number(u.vout);
            if (!Number.isInteger(vout) || vout < 0)
                throw new Error("utxo " + i + " vout is invalid");
            return { txid, vout, value: toBaseUnits(u.value, "utxo value") };
        });
        const total = inputs.reduce((sum, item) => sum + item.value, 0n);
        let fee = input.fee != null ? toBaseUnits(input.fee, "fee") : null;
        if (fee == null) {
            const fees = await chainRpcCall(chain.id, "fees", {});
            if (fees && fees.fee != null)
                fee = toBaseUnits(fees.fee, "RPC fee");
            else if (fees && fees.feeRate != null) {
                const vsize = 10 + 68 * inputs.length + 31 * 2;
                fee = BigInt(Math.ceil(Number(fees.feeRate) * vsize));
            }
            if (fee == null)
                throw new Error("fee is required (pass fee or configure an RPC fees adapter)");
        }
        const changeAddress = input.changeAddress ? normalizeChainAddress(chain.id, input.changeAddress) : from;
        const change = total - amount - fee;
        if (change < 0n)
            throw new Error("insufficient UTXO value for amount plus fee");
        const outputs = [{ address: to, value: amount }];
        if (change > 546n)
            outputs.push({ address: changeAddress, value: change });
        let current = createBitcoinTransaction({
            chain: chain.id,
            version: input.version == null ? 2 : input.version,
            lockTime: input.lockTime == null ? 0 : input.lockTime,
            inputs,
            outputs,
        });
        for (let i = 0; i < inputs.length; i++) {
            const signed = signBitcoinInput({
                chain: chain.id,
                tx: current,
                inputIndex: i,
                privateKey,
                scriptType,
                value: inputs[i].value,
                sighashType: input.sighashType == null ? 1 : input.sighashType,
            });
            current = signed.transaction;
        }
        const rawBytes = bitcoinSerializeTransaction(current, { chain: chain.id });
        const payment = {
            chainId: chain.id,
            family: chain.family,
            from,
            to,
            amount: amount.toString(),
            fee: fee.toString(),
            change: change > 546n ? change.toString() : "0",
            scriptType,
            rawTransaction: bytesToHex(rawBytes),
            txHash: bitcoinTxid(current, chain.id),
            transaction: current,
            signedDigest: undefined,
            createdAt: Date.now(),
        };
        const st = ensureCrosschainState();
        st.lastPayment = payment;
        st.updatedAt = Date.now();
        save();
        notify({ type: "payment-prepared", payment });
        return payment;
    }

    if (chain.family === "solana") {
        const to = normalizeChainAddress(chain.id, input.to);
        let recentBlockhash = input.recentBlockhash;
        if (!recentBlockhash) {
            const res = await chainRpcCall(chain.id, "blockhash", {});
            recentBlockhash = typeof res === "string" ? res : (res?.blockhash || res?.recentBlockhash);
            if (!recentBlockhash)
                throw new Error("recentBlockhash is required (pass recentBlockhash or configure an RPC blockhash adapter)");
        }
        const built = input.token || input.mint
            ? buildSolanaSplTransfer({
                from,
                to,
                owner: from,
                mint: input.token || input.mint,
                amount,
                recentBlockhash,
                seed: privateKey,
            })
            : buildSolanaTransfer({ from, to, lamports: amount, recentBlockhash, seed: privateKey });
        const payment = {
            chainId: chain.id,
            family: chain.family,
            from,
            to,
            amount: amount.toString(),
            tokenMint: built.tokenMint || null,
            recentBlockhash,
            rawTransaction: built.serializedBase64,
            txHash: built.signature,
            signature: built.signature,
            built,
            createdAt: Date.now(),
        };
        const st = ensureCrosschainState();
        st.lastPayment = payment;
        st.updatedAt = Date.now();
        save();
        notify({ type: "payment-prepared", payment });
        return payment;
    }
    throw new Error("unsupported chain family: " + chain.family);
}

/** Broadcast a prepared payment through the explicit chain RPC adapter. */
export async function broadcastChainPayment(payment) {
    const tx = payment || ensureCrosschainState().lastPayment;
    if (!tx)
        throw new Error("no prepared chain payment to broadcast");
    const chain = chainInfo(tx.chainId);
    const payload = chain.family === "solana"
        ? { serializedBase64: tx.rawTransaction, txHash: tx.txHash }
        : { rawTransaction: tx.rawTransaction, txHash: tx.txHash };
    const res = await chainRpcCall(chain.id, "broadcast", payload);
    notify({ type: "payment-broadcast", payment: tx, result: res });
    return res;
}

/* ---------------- signed payment requests ---------------- */

function buildAmountInput(input, chainId) {
    const chain = chainInfo(chainId);
    let asset = input.asset || (input.token ? tokenAsset(chainId, input.token) : nativeAsset(chainId));
    const parsed = parseAssetRef(asset);
    if (parsed.chainId !== chainId)
        throw new Error("payment asset does not belong to " + chainId);
    let decimals = input.decimals;
    if (decimals == null)
        decimals = parsed.standard === "native" ? chain.decimals : undefined;
    let amount = input.amount;
    if (input.amountText != null) {
        if (decimals == null)
            throw new Error("token amountText requires decimals");
        amount = parseDecimalAmount(input.amountText, Number(decimals));
    }
    if (amount == null)
        throw new Error("amount is required");
    return { asset: parsed.ref, amount, decimals };
}

export async function createLocalPaymentRequest(input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const chainId = normalizeChainId(input.chainId || input.chain || st.selectedChain || "bitcoin");
    const chain = chainInfo(chainId);
    const amount = buildAmountInput(input, chainId);
    const payeeAddress = input.payeeAddress || input.address || getChainAccount(chainId)?.address;
    const now = Date.now();
    const issuedAt = Number.isFinite(Number(input.issuedAt)) ? Number(input.issuedAt) : now;
    const ttl = Number.isFinite(Number(input.ttlMs)) ? Number(input.ttlMs) : 60 * 60 * 1000;
    const record = await createPaymentRequest({
        id: input.id || randomId("pay", 12),
        owner: identity.pub,
        nodeId,
        chainId,
        ...amount,
        payeeAddress,
        memo: input.memo,
        issuedAt,
        expiresAt: input.expiresAt ?? issuedAt + ttl,
    }, sign);
    st.paymentRequests = [record, ...(st.paymentRequests || []).filter((r) => r.id !== record.id)].slice(0, 64);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "payment-request", record });
    return record;
}

/* ---------------- swap lifecycle ---------------- */

function allProposals() {
    const st = ensureCrosschainState();
    return [...(st.proposals || []), ...(st.peerProposals || [])];
}
function findProposal(proposalOrId) {
    const id = typeof proposalOrId === "string" ? proposalOrId : proposalOrId?.id;
    const found = allProposals().find((p) => p && p.id === id);
    if (!found)
        throw new Error("swap proposal not found: " + id);
    return found;
}
function allAcceptances() {
    const st = ensureCrosschainState();
    return [...(st.acceptances || []), ...(st.peerAcceptances || [])];
}
function allRecords(kind) {
    const st = ensureCrosschainState();
    const local = { funding: st.fundings, claim: st.claims, refund: st.refunds }[kind] || [];
    const peer = { funding: st.peerFundings, claim: st.peerClaims, refund: st.peerRefunds }[kind] || [];
    return [...local, ...peer];
}

export async function createLocalSwapProposal(input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const give = amountSpec(input.give, "give");
    const want = amountSpec(input.want, "want");
    const giveParsed = parseAssetRef(give.asset);
    const wantParsed = parseAssetRef(want.asset);
    let preimage = input.preimage != null ? String(input.preimage).trim().toLowerCase().replace(/^0x/, "") : null;
    let hashLock = input.hashLock != null ? String(input.hashLock).trim().toLowerCase().replace(/^0x/, "") : null;
    if (preimage != null) {
        const derived = swapHashLock(preimage);
        if (hashLock && hashLock !== derived)
            throw new Error("hashLock does not match preimage");
        hashLock = derived;
    }
    else if (!hashLock) {
        preimage = bytesToHex(hostRandomBytes(32));
        hashLock = swapHashLock(preimage);
    }
    const now = Date.now();
    const issuedAt = Number.isFinite(Number(input.issuedAt)) ? Number(input.issuedAt) : now;
    const giveChainId = giveParsed.chainId;
    const wantChainId = wantParsed.chainId;
    const makerGiveRefundAddress = input.makerGiveRefundAddress || getChainAccount(giveChainId)?.address;
    const makerWantReceiveAddress = input.makerWantReceiveAddress || getChainAccount(wantChainId)?.address;
    if (!makerGiveRefundAddress)
        throw new Error("makerGiveRefundAddress is required (configure a " + giveChainId + " account or pass the address)");
    if (!makerWantReceiveAddress)
        throw new Error("makerWantReceiveAddress is required (configure a " + wantChainId + " account or pass the address)");
    const proposalInput = {
        id: input.id || randomId("swap", 12),
        owner: identity.pub,
        nodeId,
        hashLock,
        give,
        want,
        giveDeadlineMs: input.giveDeadlineMs ?? issuedAt + 2 * 60 * 60 * 1000,
        wantDeadlineMs: input.wantDeadlineMs ?? issuedAt + 4 * 60 * 60 * 1000,
        makerGiveRefundAddress,
        makerWantReceiveAddress,
        memo: input.memo,
        issuedAt,
    };
    if (input.expiresAt != null)
        proposalInput.expiresAt = input.expiresAt;
    const record = await createSwapProposal(proposalInput, sign);
    if (preimage)
        swapSecrets.set(record.id, preimage);
    st.proposals = [record, ...(st.proposals || []).filter((p) => p.id !== record.id)].slice(0, 64);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "swap-proposal", record });
    return record;
}

export async function acceptLocalSwapProposal(proposalOrId, input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const proposal = findProposal(proposalOrId);
    const checked = await verifySwapProposal(proposal, { verifySignature: verifyDeviceSignature, now: Date.now() });
    if (!checked.ok)
        throw new Error(checked.error || "swap proposal verification failed");
    if (proposal.owner === identity.pub)
        throw new Error("cannot accept your own swap proposal");
    const giveChainId = parseAssetRef(proposal.give.asset).chainId;
    const wantChainId = parseAssetRef(proposal.want.asset).chainId;
    const takerGivePayoutAddress = input.takerGivePayoutAddress || getChainAccount(giveChainId)?.address;
    const takerWantRefundAddress = input.takerWantRefundAddress || getChainAccount(wantChainId)?.address;
    if (!takerGivePayoutAddress)
        throw new Error("takerGivePayoutAddress is required (configure a " + giveChainId + " account or pass the address)");
    if (!takerWantRefundAddress)
        throw new Error("takerWantRefundAddress is required (configure a " + wantChainId + " account or pass the address)");
    const record = await createSwapAcceptance({
        id: input.id || randomId("accept", 12),
        proposal,
        owner: identity.pub,
        nodeId,
        takerGivePayoutAddress,
        takerWantRefundAddress,
        issuedAt: Date.now(),
    }, sign);
    st.acceptances = [record, ...(st.acceptances || []).filter((a) => a.id !== record.id)].slice(0, 64);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "swap-accept", record });
    return record;
}

function legDetails(proposal, role, leg, claim = false) {
    const expectedRole = claim
        ? (leg === "give" ? "taker" : "maker")
        : (leg === "give" ? "maker" : "taker");
    if (role !== expectedRole)
        throw new Error(role + " can only use the " + leg + " leg");
    const legAmount = leg === "give" ? proposal.give : proposal.want;
    const chainId = parseAssetRef(legAmount.asset).chainId;
    return { chainId, asset: legAmount.asset, amount: legAmount.amount, decimals: legAmount.decimals };
}

export async function createLocalSwapFunding(input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const proposal = findProposal(input.proposalId || input.swapId || input.proposal);
    const role = String(input.role || "").toLowerCase();
    const leg = String(input.leg || (role === "maker" ? "give" : "want")).toLowerCase();
    const details = legDetails(proposal, role, leg);
    const now = Date.now();
    const record = await createSwapFunding({
        id: input.id || randomId("fund", 12),
        swapId: proposal.id,
        owner: identity.pub,
        nodeId,
        role,
        leg,
        ...details,
        txRef: input.txRef || input.txid,
        address: input.address || input.htlcAddress,
        outputIndex: input.outputIndex ?? input.vout,
        locktime: input.locktime,
        confirmations: input.confirmations,
        txData: input.txData,
        issuedAt: now,
    }, sign);
    st.fundings = [record, ...(st.fundings || []).filter((r) => r.id !== record.id)].slice(0, 128);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "swap-funding", record });
    return record;
}

function findRevealedPreimage(swapId) {
    if (swapSecrets.has(swapId))
        return swapSecrets.get(swapId);
    const claim = allRecords("claim").find((c) => c && c.swapId === swapId && typeof c.preimage === "string");
    return claim ? claim.preimage : null;
}
export function getSwapPreimage(swapId) {
    return findRevealedPreimage(swapId);
}

export async function createLocalSwapClaim(input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const proposal = findProposal(input.proposalId || input.swapId || input.proposal);
    const role = String(input.role || "").toLowerCase();
    const leg = String(input.leg || (role === "maker" ? "want" : "give")).toLowerCase();
    const details = legDetails(proposal, role, leg, true);
    const preimage = input.preimage != null ? input.preimage : findRevealedPreimage(proposal.id);
    if (!preimage)
        throw new Error("preimage is required (maker holds it or taker reads it from a revealed claim)");
    const record = await createSwapClaim({
        id: input.id || randomId("claim", 12),
        swapId: proposal.id,
        owner: identity.pub,
        nodeId,
        role,
        leg,
        chainId: details.chainId,
        txRef: input.txRef || input.txid,
        preimage,
        issuedAt: Date.now(),
    }, sign);
    st.claims = [record, ...(st.claims || []).filter((r) => r.id !== record.id)].slice(0, 128);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "swap-claim", record });
    return record;
}

export async function createLocalSwapRefund(input = {}) {
    const { identity, nodeId, sign } = await currentSigner();
    const st = ensureCrosschainState();
    const proposal = findProposal(input.proposalId || input.swapId || input.proposal);
    const role = String(input.role || "").toLowerCase();
    const leg = String(input.leg || (role === "maker" ? "give" : "want")).toLowerCase();
    const details = legDetails(proposal, role, leg);
    const deadline = leg === "give" ? proposal.giveDeadlineMs : proposal.wantDeadlineMs;
    const now = Date.now();
    if (now < deadline)
        throw new Error("refund is only available after the " + leg + " leg deadline");
    const record = await createSwapRefund({
        id: input.id || randomId("refund", 12),
        swapId: proposal.id,
        owner: identity.pub,
        nodeId,
        role,
        leg,
        chainId: details.chainId,
        txRef: input.txRef || input.txid,
        issuedAt: now,
    }, sign);
    st.refunds = [record, ...(st.refunds || []).filter((r) => r.id !== record.id)].slice(0, 128);
    st.updatedAt = Date.now();
    save();
    await publishCrosschainRecord(record);
    notify({ type: "swap-refund", record });
    return record;
}

export function getSwapBundle(swapId) {
    const proposal = allProposals().find((p) => p && p.id === swapId);
    if (!proposal)
        return null;
    const acceptance = allAcceptances().find((a) => a && a.proposalId === swapId) || null;
    const fundings = allRecords("funding").filter((r) => r && r.swapId === swapId);
    const claims = allRecords("claim").filter((r) => r && r.swapId === swapId);
    const refunds = allRecords("refund").filter((r) => r && r.swapId === swapId);
    return { proposal, acceptance, fundings, claims, refunds };
}

export async function getSwapState(swapId, opts = {}) {
    const bundle = getSwapBundle(swapId);
    if (!bundle)
        return { ok: false, error: "swap not found: " + swapId, status: "unknown" };
    return await verifySwapBundle(bundle, {
        verifySignature: opts.verifySignature || verifyDeviceSignature,
        txVerifier: opts.txVerifier || transport.verifyTx,
        now: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
    });
}

/* ---------------- relay publishing / verification ---------------- */

export async function publishCrosschainRecord(record) {
    const shapeError = validateCrosschainRecordShape(record);
    if (shapeError)
        return { ok: false, error: shapeError };
    if (typeof transport.publish !== "function")
        return { ok: false, error: "crosschain transport is not available" };
    try {
        const res = await transport.publish(record);
        if (res && res.ok === false)
            return { ok: false, error: res.error || "crosschain publish failed" };
        return { ok: true, result: res };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}

async function attachPeerRecord(frame, nowMs) {
    const st = ensureCrosschainState();
    if (frame.kind === "payment-request") {
        const checked = await verifyPaymentRequest(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!checked.ok) return checked;
        const rest = (st.peerPaymentRequests || []).filter((r) => !(r && r.owner === frame.owner && r.id === frame.id));
        st.peerPaymentRequests = [frame, ...rest].slice(0, 128);
        st.updatedAt = Date.now();
        save();
        notify({ type: "peer-payment-request", record: frame });
        return { ok: true, request: frame };
    }
    if (frame.kind === "swap-proposal") {
        const checked = await verifySwapProposal(frame, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!checked.ok) return checked;
        const rest = (st.peerProposals || []).filter((p) => !(p && p.owner === frame.owner && p.id === frame.id));
        st.peerProposals = [frame, ...rest].slice(0, 128);
        st.updatedAt = Date.now();
        save();
        notify({ type: "peer-swap-proposal", record: frame });
        return { ok: true, proposal: frame };
    }
    if (frame.kind === "swap-accept") {
        const proposal = allProposals().find((p) => p && p.id === frame.proposalId);
        if (!proposal)
            return { ok: false, error: "proposal not found for acceptance" };
        const proposalChecked = await verifySwapProposal(proposal, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!proposalChecked.ok)
            return { ok: false, error: proposalChecked.error || "proposal verification failed" };
        const checked = await verifySwapAcceptance(frame, { verifySignature: verifyDeviceSignature, now: nowMs, proposal });
        if (!checked.ok) return checked;
        const rest = (st.peerAcceptances || []).filter((a) => !(a && a.owner === frame.owner && a.proposalId === frame.proposalId));
        st.peerAcceptances = [frame, ...rest].slice(0, 128);
        st.updatedAt = Date.now();
        save();
        notify({ type: "peer-swap-accept", record: frame });
        return { ok: true, acceptance: frame };
    }
    if (frame.kind === "swap-funding" || frame.kind === "swap-claim" || frame.kind === "swap-refund") {
        const proposal = allProposals().find((p) => p && p.id === frame.swapId);
        if (!proposal)
            return { ok: false, error: "proposal not found for " + frame.kind };
        const proposalChecked = await verifySwapProposal(proposal, { verifySignature: verifyDeviceSignature, now: nowMs });
        if (!proposalChecked.ok)
            return { ok: false, error: proposalChecked.error || "proposal verification failed" };
        const acceptance = allAcceptances().find((a) => a && a.proposalId === frame.swapId) || null;
        let checked;
        if (frame.kind === "swap-funding")
            checked = await verifySwapFunding(frame, { verifySignature: verifyDeviceSignature, now: nowMs, proposal, acceptance });
        else if (frame.kind === "swap-claim")
            checked = await verifySwapClaim(frame, { verifySignature: verifyDeviceSignature, now: nowMs, proposal, acceptance });
        else
            checked = await verifySwapRefund(frame, { verifySignature: verifyDeviceSignature, now: nowMs, proposal, acceptance });
        if (!checked.ok) return checked;
        if (frame.kind === "swap-claim")
            swapSecrets.set(frame.swapId, frame.preimage);
        const key = frame.kind === "swap-funding" ? "peerFundings" : (frame.kind === "swap-claim" ? "peerClaims" : "peerRefunds");
        const rest = (st[key] || []).filter((r) => !(r && r.owner === frame.owner && r.id === frame.id && r.swapId === frame.swapId));
        st[key] = [frame, ...rest].slice(0, 256);
        st.updatedAt = Date.now();
        save();
        notify({ type: "peer-" + frame.kind, record: frame });
        return { ok: true, [frame.kind === "swap-funding" ? "funding" : frame.kind === "swap-claim" ? "claim" : "refund"]: frame };
    }
    return { ok: false, error: "unsupported crosschain record kind" };
}

export async function handleCrosschainPeerFrame(ev) {
    const raw = ev && typeof ev === "object" ? (ev.frame !== undefined ? ev.frame : ev) : null;
    if (!raw || typeof raw !== "object")
        return { ok: false, error: "empty crosschain frame" };
    const frame = raw.kind === "crosschain" && raw.record && typeof raw.record === "object" ? raw.record : raw;
    const nowMs = Number.isFinite(Number(ev?.now)) ? Number(ev.now) : Date.now();
    try {
        return await attachPeerRecord(frame, nowMs);
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}

export async function refreshCrosschainRecords(opts = {}) {
    const st = ensureCrosschainState();
    if (typeof transport.query !== "function")
        return { ok: false, error: "crosschain transport is not available" };
    const res = await transport.query({ kind: opts.kind, limit: opts.limit || 64 });
    const collected = [];
    const add = (list) => {
        if (Array.isArray(list)) collected.push(...list);
    };
    add(res?.records);
    add(res?.paymentRequests);
    add(res?.proposals);
    add(res?.acceptances);
    add(res?.fundings);
    add(res?.claims);
    add(res?.refunds);
    const rank = { "payment-request": 0, "swap-proposal": 1, "swap-accept": 2, "swap-funding": 3, "swap-claim": 4, "swap-refund": 5 };
    const unique = [];
    const seen = new Set();
    for (const rec of collected) {
        if (!rec || typeof rec !== "object" || rank[rec.kind] === undefined)
            continue;
        if (st.owner && rec.owner === st.owner)
            continue;
        const key = rec.kind + "\n" + rec.owner + "\n" + rec.id;
        if (seen.has(key))
            continue;
        seen.add(key);
        unique.push(rec);
    }
    unique.sort((a, b) => rank[a.kind] - rank[b.kind]);
    let accepted = 0;
    for (const record of unique) {
        const checked = await attachPeerRecord(record, Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now());
        if (checked && checked.ok)
            accepted += 1;
    }
    st.updatedAt = Date.now();
    save();
    return {
        ok: true,
        records: unique.length,
        accepted,
        proposals: (st.peerProposals || []).length,
        paymentRequests: (st.peerPaymentRequests || []).length,
    };
}

/* ---------------- lifecycle / summary ---------------- */

export async function initCrosschain() {
    if (initPromise)
        return initPromise;
    initPromise = (async () => {
        const st = ensureCrosschainState();
        try {
            const identity = await getOrCreateIdentity();
            st.owner = identity.pub;
            if (!st.nodeId)
                st.nodeId = String(S.mesh?.nodeId || S.device?.id || identity.id || "").trim();
            save();
        }
        catch (e) {
            st.error = e && e.message ? e.message : String(e);
            save();
        }
        return st;
    })();
    initPromise.catch(() => { initPromise = null; });
    return initPromise;
}
export function resetCrosschainForTests() {
    vault.clear();
    swapSecrets.clear();
    initPromise = null;
    S.crosschain = emptyCrosschainState();
}
export function crosschainSummary() {
    const st = ensureCrosschainState();
    return {
        chains: listChains().length,
        accounts: (st.accounts || []).length,
        paymentRequests: (st.paymentRequests || []).length,
        peerPaymentRequests: (st.peerPaymentRequests || []).length,
        proposals: (st.proposals || []).length,
        peerProposals: (st.peerProposals || []).length,
        acceptances: (st.acceptances || []).length + (st.peerAcceptances || []).length,
        fundings: (st.fundings || []).length + (st.peerFundings || []).length,
        claims: (st.claims || []).length + (st.peerClaims || []).length,
        refunds: (st.refunds || []).length + (st.peerRefunds || []).length,
        signingChains: vault.size,
        rpcConfigured: typeof transport.rpc === "function",
        at: Date.now(),
    };
}
export function crosschainChainCatalog() {
    return listChains();
}
export {
    CROSSCHAIN_KINDS,
    CHAIN_RPC_ACTIONS,
    chainInfo,
    normalizeChainId,
    parseChainAddress,
    parseAssetRef,
    swapHashLock,
    deriveSwapState,
    validateCrosschainRecordShape,
    crosschainSigningString,
    hashText,
};
