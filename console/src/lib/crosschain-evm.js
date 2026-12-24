/* EVM account-chain transaction and contract-call helpers.
 *
 * Implements RLP, EIP-155 replay-protected legacy transactions, EIP-1559
 * type-2 transactions (with access lists), low-S secp256k1 signatures with
 * recovery id, EIP-55 addresses and a small ABI encoder for HTLC-style escrow
 * calls. No node, signer daemon or network is contacted here.
 */
import {
    chainInfo,
    bytesToHex,
    concatBytes,
    deriveChainAddress,
    keccak256Bytes,
    normalizeChainAddress,
    normalizeEvmAddress,
    normalizePrivateKey,
    strictHexToBytes,
    toBytes,
    utf8Encode,
} from "./crosschain-chains.js";
import { ecdsaSignRecoverable } from "./msr/stdlib/ec.js";

function parseUint(value, label, fallback) {
    if (value === undefined || value === null) {
        if (fallback !== undefined) return BigInt(fallback);
        throw new Error(label + " is required");
    }
    if (typeof value === "bigint") {
        if (value < 0n) throw new Error(label + " cannot be negative");
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(label + " must be a non-negative integer");
        return BigInt(value);
    }
    if (typeof value === "string") {
        const text = value.trim();
        if (/^0x[0-9a-fA-F]+$/.test(text)) return BigInt(text);
        if (/^\d+$/.test(text)) return BigInt(text);
    }
    throw new Error(label + " must be an unsigned integer");
}

function uintToMinimalBytes(value) {
    let n = BigInt(value);
    if (n < 0n) throw new Error("RLP integers cannot be negative");
    if (n === 0n) return new Uint8Array(0);
    const out = [];
    while (n > 0n) {
        out.push(Number(n & 0xffn));
        n >>= 8n;
    }
    return Uint8Array.from(out.reverse());
}

function uintToFixed(value, size) {
    let n = BigInt(value);
    if (n < 0n) throw new Error("uint cannot be negative");
    const out = new Uint8Array(size);
    for (let i = size - 1; i >= 0; i--) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    if (n !== 0n) throw new Error("uint overflows " + size + " bytes");
    return out;
}

/** RLP encode bytes, unsigned bigint/number or nested arrays. */
export function rlpEncode(value) {
    if (value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
        return rlpEncodeBytes(toBytes(value));
    if (typeof value === "bigint" || typeof value === "number")
        return rlpEncodeBytes(uintToMinimalBytes(parseUint(value, "RLP integer")));
    if (value == null)
        return rlpEncodeBytes(new Uint8Array(0));
    if (Array.isArray(value)) {
        const payload = concatBytes(...value.map(rlpEncode));
        if (payload.length <= 55)
            return concatBytes(Uint8Array.of(0xc0 + payload.length), payload);
        const len = uintToMinimalBytes(payload.length);
        return concatBytes(Uint8Array.of(0xf7 + len.length), len, payload);
    }
    throw new Error("unsupported RLP value");
}

function rlpEncodeBytes(bytes) {
    if (bytes.length === 1 && bytes[0] < 0x80)
        return bytes;
    if (bytes.length <= 55)
        return concatBytes(Uint8Array.of(0x80 + bytes.length), bytes);
    const len = uintToMinimalBytes(bytes.length);
    return concatBytes(Uint8Array.of(0xb7 + len.length), len, bytes);
}

function normalizeBytesInput(value, label) {
    if (value == null || value === "")
        return new Uint8Array(0);
    if (value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
        return toBytes(value);
    if (typeof value === "string")
        return strictHexToBytes(value.replace(/^0x/i, ""));
    throw new Error(label + " must be bytes or hex");
}

function normalizeToAddress(value) {
    if (value == null || value === "")
        return { bytes: new Uint8Array(0), address: null };
    const address = normalizeEvmAddress(value);
    return { bytes: strictHexToBytes(address.slice(2), 20), address };
}

function normalizeAccessList(accessList) {
    if (accessList == null)
        return [];
    if (!Array.isArray(accessList))
        throw new Error("accessList must be an array");
    return accessList.map((entry, i) => {
        if (!entry || typeof entry !== "object")
            throw new Error("accessList[" + i + "] is invalid");
        const address = normalizeEvmAddress(entry.address);
        const keys = Array.isArray(entry.storageKeys) ? entry.storageKeys : [];
        return [
            strictHexToBytes(address.slice(2), 20),
            keys.map((key, j) => {
                try {
                    return strictHexToBytes(key, 32);
                }
                catch {
                    throw new Error("accessList[" + i + "].storageKeys[" + j + "] must be 32 bytes");
                }
            }),
        ];
    });
}

/** Sign a legacy or EIP-1559 Ethereum transaction. */
export function signEthereumTransaction(input = {}) {
    const chain = chainInfo(input.chain || "ethereum");
    if (chain.family !== "evm")
        throw new Error("not an EVM chain: " + chain.id);
    const chainId = input.chainId === undefined ? BigInt(chain.chainId) : parseUint(input.chainId, "chainId");
    if (chainId !== BigInt(chain.chainId))
        throw new Error("chainId " + chainId + " does not match " + chain.id + " (" + chain.chainId + ")");
    const privateKey = normalizePrivateKey(input.privateKey);
    const from = deriveChainAddress({ chain: chain.id, privateKey });
    const nonce = parseUint(input.nonce, "nonce", 0);
    if (nonce > 0xffffffffffffffffn)
        throw new Error("nonce is too large");
    const gasLimit = parseUint(input.gasLimit, "gasLimit", 21000n);
    const value = parseUint(input.value, "value", 0n);
    const data = normalizeBytesInput(input.data, "data");
    const to = normalizeToAddress(input.to);
    const typeRaw = input.type === undefined
        ? ((input.maxFeePerGas !== undefined || input.maxPriorityFeePerGas !== undefined) ? 2 : 0)
        : input.type;
    const type = typeRaw === "legacy" ? 0 : typeRaw === "eip1559" ? 2 : Number(typeRaw);
    if (type === 0) {
        const gasPrice = parseUint(input.gasPrice, "gasPrice", 0n);
        const fields = [nonce, gasPrice, gasLimit, to.bytes, value, data];
        const payload = chainId > 0n ? rlpEncode([...fields, chainId, 0n, 0n]) : rlpEncode(fields);
        const digest = keccak256Bytes(payload);
        const signed = ecdsaSignRecoverable("secp256k1", privateKey, digest, { lowS: true });
        const recovery = signed.recovery & 1;
        const v = chainId > 0n ? chainId * 2n + 35n + BigInt(recovery) : 27n + BigInt(recovery);
        const raw = rlpEncode([...fields, v, signed.r, signed.s]);
        return {
            type: 0,
            chainId: Number(chainId),
            from,
            to: to.address,
            nonce,
            gasPrice,
            gasLimit,
            value,
            data: bytesToHex(data),
            v,
            r: signed.r,
            s: signed.s,
            recovery,
            digest,
            rawTransaction: "0x" + bytesToHex(raw),
            hash: "0x" + bytesToHex(keccak256Bytes(raw)),
            signingPayload: payload,
        };
    }
    if (type === 2) {
        const maxPriorityFeePerGas = parseUint(input.maxPriorityFeePerGas, "maxPriorityFeePerGas", 0n);
        const maxFeePerGas = parseUint(input.maxFeePerGas, "maxFeePerGas", maxPriorityFeePerGas);
        if (maxFeePerGas < maxPriorityFeePerGas)
            throw new Error("maxFeePerGas cannot be lower than maxPriorityFeePerGas");
        const accessList = normalizeAccessList(input.accessList);
        const fields = [chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to.bytes, value, data, accessList];
        const signingPayload = concatBytes(Uint8Array.of(0x02), rlpEncode(fields));
        const digest = keccak256Bytes(signingPayload);
        const signed = ecdsaSignRecoverable("secp256k1", privateKey, digest, { lowS: true });
        const recovery = signed.recovery & 1;
        const raw = concatBytes(Uint8Array.of(0x02), rlpEncode([...fields, BigInt(recovery), signed.r, signed.s]));
        return {
            type: 2,
            chainId: Number(chainId),
            from,
            to: to.address,
            nonce,
            maxPriorityFeePerGas,
            maxFeePerGas,
            gasLimit,
            value,
            data: bytesToHex(data),
            accessList,
            yParity: recovery,
            r: signed.r,
            s: signed.s,
            recovery,
            digest,
            rawTransaction: "0x" + bytesToHex(raw),
            hash: "0x" + bytesToHex(keccak256Bytes(raw)),
            signingPayload,
        };
    }
    throw new Error("unsupported EVM transaction type: " + typeRaw);
}

export function ethereumTxHash(rawTransaction) {
    const bytes = normalizeBytesInput(rawTransaction, "rawTransaction");
    return "0x" + bytesToHex(keccak256Bytes(bytes));
}

/* ---------------- minimal ABI encoding for HTLC calls ---------------- */

export function evmFunctionSelector(signature) {
    if (typeof signature !== "string" || !signature.trim())
        throw new Error("function signature is required");
    return "0x" + bytesToHex(keccak256Bytes(utf8Encode(signature)).subarray(0, 4));
}

export function evmEncodeUint256(value) {
    return uintToFixed(parseUint(value, "uint256"), 32);
}

export function evmEncodeAddress(address) {
    const normalized = normalizeEvmAddress(address);
    return concatBytes(new Uint8Array(12), strictHexToBytes(normalized.slice(2), 20));
}

export function evmEncodeBytes32(value) {
    if (typeof value === "string") {
        const hex = value.startsWith("0x") || value.startsWith("0X") ? value : "0x" + value;
        return strictHexToBytes(hex.slice(2), 32);
    }
    const bytes = toBytes(value);
    if (bytes.length !== 32) throw new Error("bytes32 value must be 32 bytes");
    return bytes;
}

export const EVM_HTLC_ABI = Object.freeze({
    lock: "lock(bytes32,address,address,uint256)",
    claim: "claim(bytes32)",
    refund: "refund()",
});

/** Encode an HTLC contract call. The deployed contract is responsible for
 * checking the hashlock algorithm and enforcing the timelock. */
export function buildEvmHtlcCall({ action, hashLock, beneficiary, refundAddress, timelock, preimage } = {}) {
    const kind = String(action || "").toLowerCase();
    if (kind === "lock") {
        const signature = EVM_HTLC_ABI.lock;
        const selector = evmFunctionSelector(signature);
        const hash = evmEncodeBytes32(hashLock);
        const payee = evmEncodeAddress(beneficiary);
        const refund = evmEncodeAddress(refundAddress);
        const lock = evmEncodeUint256(timelock);
        return {
            action: kind,
            functionSignature: signature,
            selector,
            data: selector + bytesToHex(concatBytes(hash, payee, refund, lock)),
        };
    }
    if (kind === "claim") {
        const signature = EVM_HTLC_ABI.claim;
        const selector = evmFunctionSelector(signature);
        const pre = evmEncodeBytes32(preimage);
        return {
            action: kind,
            functionSignature: signature,
            selector,
            data: selector + bytesToHex(pre),
        };
    }
    if (kind === "refund") {
        const signature = EVM_HTLC_ABI.refund;
        const selector = evmFunctionSelector(signature);
        return { action: kind, functionSignature: signature, selector, data: selector };
    }
    throw new Error("unsupported EVM HTLC action: " + action);
}

/** Encode an ERC-20 `transfer(address,uint256)` call. The token contract is
 * the transaction `to`; value stays zero. */
export function buildEvmTokenTransfer({ token, recipient, amount } = {}) {
    const contract = normalizeEvmAddress(token);
    const payee = evmEncodeAddress(recipient);
    const value = evmEncodeUint256(amount);
    const signature = "transfer(address,uint256)";
    const selector = evmFunctionSelector(signature);
    return {
        action: "token-transfer",
        token: contract,
        recipient: normalizeEvmAddress(recipient),
        amount: parseUint(amount, "amount"),
        functionSignature: signature,
        selector,
        data: selector + bytesToHex(concatBytes(payee, value)),
    };
}

export { parseUint as parseEvmUint, normalizeEvmAddress as normalizeEthereumAddress };
