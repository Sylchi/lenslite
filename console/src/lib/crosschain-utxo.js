/* Bitcoin-family UTXO transaction, script and timelock helpers.
 *
 * Supports legacy P2PKH and SegWit v0 P2WPKH signing (BIP-143 sighash),
 * base58check/Bech32 address scripts, and the HTLC redeem script used for
 * hashlocked atomic swaps (OP_IF/OP_ELSE with OP_SHA256 and
 * OP_CHECKLOCKTIMEVERIFY). P2WSH signing is exposed as a digest helper so a
 * caller can build the exact witness stack for its script.
 */
import {
    base58CheckEncode,
    bytesToHex,
    chainInfo,
    concatBytes,
    hash160,
    hexToBytes,
    parseChainAddress,
    sha256Bytes,
    doubleSha256,
    deriveSecp256k1PublicKeys,
    normalizePrivateKey,
    strictHexToBytes,
    toBytes,
    encodeSegwitAddress,
} from "./crosschain-chains.js";
import { ecdsaSignRecoverable } from "./msr/stdlib/ec.js";
import { encodeEcdsaSignature } from "./msr/stdlib/der.js";

export const SIGHASH_ALL = 1;
export const SIGHASH_NONE = 2;
export const SIGHASH_SINGLE = 3;
export const SIGHASH_ANYONECANPAY = 0x80;

const EMPTY = new Uint8Array(0);

/** Accept raw bytes or even-length hex for binary script/witness fields. */
function asBytes(value, label = "bytes") {
    if (value == null)
        return EMPTY;
    if (typeof value === "string") {
        const text = value.trim();
        if (text === "")
            return EMPTY;
        if (!/^(0x|0X)?[0-9a-fA-F]+$/.test(text) || text.replace(/^0x|^0X/, "").length % 2 !== 0)
            throw new Error(label + " must be bytes or even-length hex");
        return strictHexToBytes(text);
    }
    return toBytes(value);
}

function uintLE(value, size) {
    let n = BigInt(value);
    if (n < 0n)
        throw new Error("uint cannot be negative");
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    if (n !== 0n)
        throw new Error("uint overflow for " + size + " bytes");
    return out;
}

function reverseBytes(bytes) {
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++)
        out[i] = bytes[bytes.length - 1 - i];
    return out;
}

export function encodeVarInt(value) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0)
        throw new Error("varint must be a non-negative integer");
    if (n < 0xfd) return Uint8Array.of(n);
    if (n <= 0xffff) return concatBytes(Uint8Array.of(0xfd), uintLE(n, 2));
    if (n <= 0xffffffff) return concatBytes(Uint8Array.of(0xfe), uintLE(n, 4));
    return concatBytes(Uint8Array.of(0xff), uintLE(n, 8));
}

/** Minimal Bitcoin script push. */
export function pushData(data) {
    const bytes = asBytes(data, "push data");
    const n = bytes.length;
    if (n === 0) return Uint8Array.of(0x00);
    if (n < 0x4c) return concatBytes(Uint8Array.of(n), bytes);
    if (n <= 0xff) return concatBytes(Uint8Array.of(0x4c, n), bytes);
    if (n <= 0xffff) return concatBytes(Uint8Array.of(0x4d), uintLE(n, 2), bytes);
    return concatBytes(Uint8Array.of(0x4e), uintLE(n, 4), bytes);
}

function writeUInt64LE(out, value) {
    let n = BigInt(value);
    if (n < 0n) throw new Error("value cannot be negative");
    for (let i = 0; i < 8; i++) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    if (n !== 0n) throw new Error("value exceeds uint64");
}

/* ---------------- output scripts ---------------- */

export function bitcoinP2PKHScript(hash) {
    const h = asBytes(hash, "P2PKH hash");
    if (h.length !== 20) throw new Error("P2PKH hash must be 20 bytes");
    return concatBytes(Uint8Array.of(0x76, 0xa9, 0x14), h, Uint8Array.of(0x88, 0xac));
}

export function bitcoinP2SHScript(hash) {
    const h = asBytes(hash, "P2SH hash");
    if (h.length !== 20) throw new Error("P2SH hash must be 20 bytes");
    return concatBytes(Uint8Array.of(0xa9, 0x14), h, Uint8Array.of(0x87));
}

export function bitcoinP2WPKHScript(hash) {
    const h = asBytes(hash, "P2WPKH hash");
    if (h.length !== 20) throw new Error("P2WPKH hash must be 20 bytes");
    return concatBytes(Uint8Array.of(0x00, 0x14), h);
}

export function bitcoinP2WSHScript(hash) {
    const h = asBytes(hash, "P2WSH hash");
    if (h.length !== 32) throw new Error("P2WSH hash must be 32 bytes");
    return concatBytes(Uint8Array.of(0x00, 0x20), h);
}

/** Convert a validated address for a UTXO chain into its scriptPubKey. */
export function bitcoinScriptPubKey(chainInput, address) {
    const parsed = parseChainAddress(chainInput, address);
    if (parsed.type === "p2pkh")
        return bitcoinP2PKHScript(parsed.hash);
    if (parsed.type === "p2sh")
        return bitcoinP2SHScript(parsed.hash);
    if (parsed.type === "p2wpkh")
        return bitcoinP2WPKHScript(parsed.program);
    if (parsed.type === "p2wsh")
        return bitcoinP2WSHScript(parsed.program);
    throw new Error("unsupported output script type: " + parsed.type);
}

/* ---------------- transaction normalization / serialization ---------------- */

function toAmount(value, label) {
    if (typeof value === "bigint") {
        if (value < 0n) throw new Error(label + " cannot be negative");
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(label + " must be a non-negative safe integer or bigint");
        return BigInt(value);
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim()))
        return BigInt(value.trim());
    throw new Error(label + " must be an integer amount");
}

/** Normalize a transaction into the internal bigint/Uint8Array shape. */
export function normalizeBitcoinTransaction(tx, chainInput = "bitcoin") {
    if (!tx || typeof tx !== "object" || Array.isArray(tx))
        throw new Error("bitcoin transaction must be an object");
    const chain = chainInfo(chainInput);
    if (chain.family !== "utxo")
        throw new Error("not a UTXO chain: " + chain.id);
    const version = tx.version === undefined ? 2 : Number(tx.version);
    if (!Number.isInteger(version) || version < 0 || version > 0xffffffff)
        throw new Error("invalid transaction version");
    const lockTime = tx.lockTime === undefined ? 0 : Number(tx.lockTime);
    if (!Number.isInteger(lockTime) || lockTime < 0 || lockTime > 0xffffffff)
        throw new Error("invalid transaction lockTime");
    if (!Array.isArray(tx.inputs) || !tx.inputs.length)
        throw new Error("transaction needs at least one input");
    if (!Array.isArray(tx.outputs) || !tx.outputs.length)
        throw new Error("transaction needs at least one output");
    const inputs = tx.inputs.map((input, i) => {
        if (!input || typeof input !== "object")
            throw new Error("input " + i + " is invalid");
        let txid = String(input.txid || "").trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(txid))
            throw new Error("input " + i + " txid must be 64 hex characters");
        const vout = Number(input.vout);
        if (!Number.isInteger(vout) || vout < 0 || vout > 0xffffffff)
            throw new Error("input " + i + " vout is invalid");
        const sequence = input.sequence === undefined ? 0xffffffff : Number(input.sequence);
        if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff)
            throw new Error("input " + i + " sequence is invalid");
        const witness = Array.isArray(input.witness) ? input.witness.map((item) => asBytes(item, "witness item")) : [];
        const normalized = {
            txid,
            vout,
            sequence,
            scriptSig: asBytes(input.scriptSig, "scriptSig"),
            witness,
        };
        if (input.value !== undefined)
            normalized.value = toAmount(input.value, "input value");
        if (input.scriptPubKey !== undefined)
            normalized.scriptPubKey = asBytes(input.scriptPubKey, "scriptPubKey");
        return normalized;
    });
    const outputs = tx.outputs.map((output, i) => {
        if (!output || typeof output !== "object")
            throw new Error("output " + i + " is invalid");
        const value = toAmount(output.value, "output value");
        let scriptPubKey;
        if (output.scriptPubKey != null)
            scriptPubKey = asBytes(output.scriptPubKey, "scriptPubKey");
        else if (output.address != null)
            scriptPubKey = bitcoinScriptPubKey(chain, output.address);
        else
            throw new Error("output " + i + " needs an address or scriptPubKey");
        if (!scriptPubKey.length)
            throw new Error("output " + i + " scriptPubKey is empty");
        const normalized = { value, scriptPubKey };
        if (output.address != null)
            normalized.address = String(output.address);
        return normalized;
    });
    return { version, lockTime, inputs, outputs };
}

export function createBitcoinTransaction(input = {}) {
    return normalizeBitcoinTransaction(input, input.chain || "bitcoin");
}

function serializeInputs(inputs) {
    const parts = [encodeVarInt(inputs.length)];
    for (const input of inputs) {
        parts.push(reverseBytes(strictHexToBytes(input.txid, 32)));
        parts.push(uintLE(input.vout, 4));
        parts.push(encodeVarInt(input.scriptSig.length), input.scriptSig);
        parts.push(uintLE(input.sequence, 4));
    }
    return concatBytes(...parts);
}

function serializeOutputs(outputs) {
    const parts = [encodeVarInt(outputs.length)];
    for (const output of outputs) {
        const valueBytes = new Uint8Array(8);
        writeUInt64LE(valueBytes, output.value);
        parts.push(valueBytes, encodeVarInt(output.scriptPubKey.length), output.scriptPubKey);
    }
    return concatBytes(...parts);
}

/** Serialize a Bitcoin transaction (with witness marker when requested and
 * present). Use `{ includeWitness: false }` for the txid preimage. */
export function bitcoinSerializeTransaction(tx, opts = {}) {
    const chain = opts.chain || "bitcoin";
    const normalized = normalizeBitcoinTransaction(tx, chain);
    const includeWitness = opts.includeWitness !== false && normalized.inputs.some((input) => input.witness.length > 0);
    const parts = [uintLE(normalized.version, 4)];
    if (includeWitness)
        parts.push(Uint8Array.of(0x00, 0x01));
    parts.push(serializeInputs(normalized.inputs));
    parts.push(serializeOutputs(normalized.outputs));
    if (includeWitness) {
        for (const input of normalized.inputs) {
            parts.push(encodeVarInt(input.witness.length));
            for (const item of input.witness)
                parts.push(encodeVarInt(item.length), item);
        }
    }
    parts.push(uintLE(normalized.lockTime, 4));
    return concatBytes(...parts);
}

export function bitcoinTxid(tx, chain = "bitcoin") {
    const legacy = bitcoinSerializeTransaction(tx, { chain, includeWitness: false });
    return bytesToHex(reverseBytes(doubleSha256(legacy)));
}

export function bitcoinWtxid(tx, chain = "bitcoin") {
    const full = bitcoinSerializeTransaction(tx, { chain, includeWitness: true });
    return bytesToHex(reverseBytes(doubleSha256(full)));
}

function outpointBytes(input) {
    return concatBytes(reverseBytes(strictHexToBytes(input.txid, 32)), uintLE(input.vout, 4));
}

/* ---------------- sighashes ---------------- */

function stripCodeSeparators(script) {
    const data = asBytes(script, "scriptCode");
    const out = [];
    let i = 0;
    while (i < data.length) {
        const op = data[i];
        if (op === 0xab) {
            i++;
            continue;
        }
        if (op >= 0x01 && op <= 0x4b) {
            const end = i + 1 + op;
            if (end > data.length) throw new Error("truncated script push");
            for (let j = i; j < end; j++) out.push(data[j]);
            i = end;
        }
        else if (op === 0x4c) {
            const len = data[i + 1];
            const end = i + 2 + len;
            if (end > data.length) throw new Error("truncated OP_PUSHDATA1");
            for (let j = i; j < end; j++) out.push(data[j]);
            i = end;
        }
        else if (op === 0x4d) {
            const len = (data[i + 1] | (data[i + 2] << 8)) >>> 0;
            const end = i + 3 + len;
            if (end > data.length) throw new Error("truncated OP_PUSHDATA2");
            for (let j = i; j < end; j++) out.push(data[j]);
            i = end;
        }
        else if (op === 0x4e) {
            const len = (data[i + 1] | (data[i + 2] << 8) | (data[i + 3] << 16) | (data[i + 4] * 0x1000000)) >>> 0;
            const end = i + 5 + len;
            if (end > data.length) throw new Error("truncated OP_PUSHDATA4");
            for (let j = i; j < end; j++) out.push(data[j]);
            i = end;
        }
        else {
            out.push(op);
            i++;
        }
    }
    return Uint8Array.from(out);
}

/** Legacy (pre-SegWit) sighash. Supports ALL/NONE/SINGLE and ANYONECANPAY. */
export function bitcoinSighashLegacy({ chain = "bitcoin", tx, inputIndex, scriptCode, sighashType = SIGHASH_ALL }) {
    const normalized = normalizeBitcoinTransaction(tx, chain);
    const index = Number(inputIndex);
    if (!Number.isInteger(index) || index < 0 || index >= normalized.inputs.length)
        throw new Error("input index out of range");
    const type = Number(sighashType);
    if (!Number.isInteger(type) || type < 0 || type > 0xff)
        throw new Error("invalid sighash type");
    const baseType = type & 0x1f;
    if (![SIGHASH_ALL, SIGHASH_NONE, SIGHASH_SINGLE].includes(baseType))
        throw new Error("unsupported sighash base type: " + baseType);
    const anyoneCanPay = !!(type & SIGHASH_ANYONECANPAY);
    if (baseType === SIGHASH_SINGLE && index >= normalized.outputs.length) {
        const one = new Uint8Array(32);
        one[0] = 1;
        return one;
    }
    const copy = {
        version: normalized.version,
        lockTime: normalized.lockTime,
        inputs: normalized.inputs.map((input) => ({
            ...input,
            scriptSig: EMPTY,
            witness: [],
        })),
        outputs: normalized.outputs.map((output) => ({ value: output.value, scriptPubKey: output.scriptPubKey })),
    };
    for (let i = 0; i < copy.inputs.length; i++) {
        if (i !== index && (baseType === SIGHASH_NONE || baseType === SIGHASH_SINGLE))
            copy.inputs[i].sequence = 0;
    }
    if (baseType === SIGHASH_NONE) {
        copy.outputs = [];
    }
    else if (baseType === SIGHASH_SINGLE) {
        copy.outputs = copy.outputs.slice(0, index + 1);
        for (let i = 0; i < index; i++)
            copy.outputs[i] = { value: 0xffffffffffffffffn, scriptPubKey: EMPTY };
    }
    if (anyoneCanPay) {
        const current = copy.inputs[index];
        copy.inputs = [{ ...current, scriptSig: asBytes(scriptCode, "scriptCode") }];
    }
    else {
        copy.inputs[index].scriptSig = asBytes(scriptCode, "scriptCode");
    }
    const preimage = concatBytes(
        bitcoinSerializeLegacyUnchecked(copy),
        uintLE(type, 4),
    );
    return doubleSha256(preimage);
}

/** Serialize already-normalized inputs/outputs without re-validating scripts
 * (used by sighash with empty outputs for SIGHASH_NONE). */
function bitcoinSerializeLegacyUnchecked(tx) {
    const parts = [uintLE(tx.version, 4), serializeInputs(tx.inputs), serializeOutputs(tx.outputs), uintLE(tx.lockTime, 4)];
    return concatBytes(...parts);
}

/** BIP-143 SegWit v0 sighash. `value` is the satoshi value of the output
 * being spent (required for the BIP-143 preimage). */
export function bitcoinSighashSegwitV0({ chain = "bitcoin", tx, inputIndex, scriptCode, value, sighashType = SIGHASH_ALL }) {
    const normalized = normalizeBitcoinTransaction(tx, chain);
    const index = Number(inputIndex);
    if (!Number.isInteger(index) || index < 0 || index >= normalized.inputs.length)
        throw new Error("input index out of range");
    const type = Number(sighashType);
    if (!Number.isInteger(type) || type < 0 || type > 0xff)
        throw new Error("invalid sighash type");
    const baseType = type & 0x1f;
    if (![SIGHASH_ALL, SIGHASH_NONE, SIGHASH_SINGLE].includes(baseType))
        throw new Error("unsupported sighash base type: " + baseType);
    const anyoneCanPay = !!(type & SIGHASH_ANYONECANPAY);
    if (baseType === SIGHASH_SINGLE && index >= normalized.outputs.length)
        return new Uint8Array(32);
    const zero = new Uint8Array(32);
    let hashPrevouts = zero;
    let hashSequence = zero;
    if (!anyoneCanPay) {
        hashPrevouts = doubleSha256(concatBytes(...normalized.inputs.map(outpointBytes)));
        if (baseType === SIGHASH_ALL)
            hashSequence = doubleSha256(concatBytes(...normalized.inputs.map((input) => uintLE(input.sequence, 4))));
    }
    let hashOutputs = zero;
    if (baseType === SIGHASH_ALL) {
        const serializedOutputs = [];
        for (const output of normalized.outputs) {
            const v = new Uint8Array(8);
            writeUInt64LE(v, output.value);
            serializedOutputs.push(v, encodeVarInt(output.scriptPubKey.length), output.scriptPubKey);
        }
        hashOutputs = doubleSha256(concatBytes(...serializedOutputs));
    }
    else if (baseType === SIGHASH_SINGLE) {
        const output = normalized.outputs[index];
        const v = new Uint8Array(8);
        writeUInt64LE(v, output.value);
        hashOutputs = doubleSha256(concatBytes(v, encodeVarInt(output.scriptPubKey.length), output.scriptPubKey));
    }
    const current = normalized.inputs[index];
    const amountBytes = new Uint8Array(8);
    writeUInt64LE(amountBytes, toAmount(value, "spent output value"));
    const script = stripCodeSeparators(scriptCode);
    const preimage = concatBytes(
        uintLE(normalized.version, 4),
        hashPrevouts,
        hashSequence,
        outpointBytes(current),
        encodeVarInt(script.length),
        script,
        amountBytes,
        uintLE(current.sequence, 4),
        hashOutputs,
        uintLE(normalized.lockTime, 4),
        uintLE(type, 4),
    );
    return doubleSha256(preimage);
}

/* ---------------- signing ---------------- */

/** Sign a precomputed 32-byte sighash with secp256k1 and return both raw and
 * DER low-S signatures. */
export function bitcoinSignDigest(privateKey, digest) {
    const key = normalizePrivateKey(privateKey);
    const hash = asBytes(digest, "digest");
    if (hash.length !== 32)
        throw new Error("digest must be 32 bytes");
    const signed = ecdsaSignRecoverable("secp256k1", key, hash, { lowS: true });
    return {
        signature64: signed.signature,
        der: encodeEcdsaSignature(signed.signature),
        recovery: signed.recovery,
    };
}

/** Sign one P2PKH or P2WPKH input and return a new transaction clone. */
export function signBitcoinInput({
    chain = "bitcoin",
    tx,
    inputIndex,
    privateKey,
    scriptType = "p2wpkh",
    value,
    sighashType = SIGHASH_ALL,
} = {}) {
    const chainDesc = chainInfo(chain);
    if (chainDesc.family !== "utxo")
        throw new Error("not a UTXO chain: " + chainDesc.id);
    const normalized = normalizeBitcoinTransaction(tx, chainDesc.id);
    const index = Number(inputIndex);
    if (!Number.isInteger(index) || index < 0 || index >= normalized.inputs.length)
        throw new Error("input index out of range");
    const type = String(scriptType).toLowerCase();
    if (!["p2pkh", "p2wpkh"].includes(type))
        throw new Error("signBitcoinInput supports p2pkh and p2wpkh; use bitcoinSighashSegwitV0 + bitcoinSignDigest for " + type);
    const keys = deriveSecp256k1PublicKeys(privateKey);
    const pubHash = hash160(keys.compressed);
    const scriptCode = bitcoinP2PKHScript(pubHash);
    const digest = type === "p2pkh"
        ? bitcoinSighashLegacy({ chain: chainDesc.id, tx: normalized, inputIndex: index, scriptCode, sighashType })
        : bitcoinSighashSegwitV0({ chain: chainDesc.id, tx: normalized, inputIndex: index, scriptCode, value, sighashType });
    const signed = bitcoinSignDigest(privateKey, digest);
    const sigWithType = concatBytes(signed.der, Uint8Array.of(Number(sighashType) & 0xff));
    const copy = {
        version: normalized.version,
        lockTime: normalized.lockTime,
        inputs: normalized.inputs.map((input) => ({
            ...input,
            scriptSig: input.scriptSig,
            witness: input.witness.slice(),
        })),
        outputs: normalized.outputs.map((output) => ({ ...output })),
    };
    if (type === "p2pkh") {
        copy.inputs[index].scriptSig = concatBytes(pushData(sigWithType), pushData(keys.compressed));
        copy.inputs[index].witness = [];
    }
    else {
        copy.inputs[index].scriptSig = EMPTY;
        copy.inputs[index].witness = [sigWithType, keys.compressed];
    }
    return {
        transaction: copy,
        digest,
        signature: signed.signature64,
        signatureDer: signed.der,
        signatureWithType: sigWithType,
        pubkey: keys.compressed,
        sighashType: Number(sighashType),
    };
}

/* ---------------- HTLC script + addresses ---------------- */

function scriptNumber(value) {
    let n = BigInt(value);
    if (n < 0n) throw new Error("script number must be non-negative");
    if (n === 0n) return new Uint8Array(0);
    const out = [];
    while (n > 0n) {
        out.push(Number(n & 0xffn));
        n >>= 8n;
    }
    if (out[out.length - 1] & 0x80) out.push(0x00);
    return Uint8Array.from(out);
}

/**
 * HTLC redeem script:
 *   OP_IF
 *     OP_SHA256 <hash32> OP_EQUALVERIFY
 *     OP_DUP OP_HASH160 <recipientHash160>
 *   OP_ELSE
 *     <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP
 *     OP_DUP OP_HASH160 <refundHash160>
 *   OP_ENDIF
 *   OP_EQUALVERIFY OP_CHECKSIG
 *
 * Claim witness stack: [signature+sighash, pubkey, preimage, 01].
 * Refund witness stack: [signature+sighash, pubkey, empty].
 */
export function bitcoinHtlcScript({ hash, recipientHash160, refundHash160, locktime } = {}) {
    const hashBytes = asBytes(hash, "HTLC hash");
    if (hashBytes.length !== 32)
        throw new Error("HTLC hash must be 32 bytes (SHA-256)");
    const recipient = asBytes(recipientHash160, "recipientHash160");
    const refund = asBytes(refundHash160, "refundHash160");
    if (recipient.length !== 20 || refund.length !== 20)
        throw new Error("HTLC recipient/refund hashes must be 20 bytes");
    const lock = Number(locktime);
    if (!Number.isSafeInteger(lock) || lock < 0 || lock > 0xffffffff)
        throw new Error("HTLC locktime must be a uint32");
    return concatBytes(
        Uint8Array.of(0x63), // OP_IF
        Uint8Array.of(0xa8), // OP_SHA256
        pushData(hashBytes),
        Uint8Array.of(0x88), // OP_EQUALVERIFY
        Uint8Array.of(0x76, 0xa9), // OP_DUP OP_HASH160
        pushData(recipient),
        Uint8Array.of(0x67), // OP_ELSE
        pushData(scriptNumber(lock)),
        Uint8Array.of(0xb1, 0x75), // OP_CHECKLOCKTIMEVERIFY OP_DROP
        Uint8Array.of(0x76, 0xa9), // OP_DUP OP_HASH160
        pushData(refund),
        Uint8Array.of(0x68), // OP_ENDIF
        Uint8Array.of(0x88, 0xac), // OP_EQUALVERIFY OP_CHECKSIG
    );
}

export function bitcoinHtlcP2SHAddress(chainInput, script) {
    const chain = chainInfo(chainInput);
    if (chain.family !== "utxo")
        throw new Error("not a UTXO chain: " + chain.id);
    const hash = hash160(asBytes(script, "HTLC script"));
    return base58CheckEncode(concatBytes(Uint8Array.of(chain.p2shVersion), hash));
}

export function bitcoinHtlcP2WSHAddress(chainInput, script) {
    const chain = chainInfo(chainInput);
    if (chain.family !== "utxo" || !chain.supportsSegwit || !chain.bech32Hrp)
        throw new Error(chain.id + " does not support SegWit scripts");
    return encodeSegwitAddress(chain.bech32Hrp, 0, sha256Bytes(asBytes(script, "HTLC script")));
}

export function bitcoinHtlcAddress(chainInput, script, { type = "p2sh" } = {}) {
    const kind = String(type).toLowerCase();
    if (kind === "p2sh") return bitcoinHtlcP2SHAddress(chainInput, script);
    if (kind === "p2wsh") return bitcoinHtlcP2WSHAddress(chainInput, script);
    throw new Error("unsupported HTLC address type: " + type);
}

export function bitcoinHtlcClaimWitness({ signature, pubkey, preimage } = {}) {
    const pre = asBytes(preimage, "preimage");
    if (pre.length === 0) throw new Error("HTLC claim needs a preimage");
    return [asBytes(signature, "signature"), asBytes(pubkey, "pubkey"), pre, Uint8Array.of(1)];
}

export function bitcoinHtlcRefundWitness({ signature, pubkey } = {}) {
    return [asBytes(signature, "signature"), asBytes(pubkey, "pubkey"), EMPTY];
}

export { EMPTY as BITCOIN_EMPTY_BYTES };
