/* Solana account/program transaction helpers.
 *
 * Solana has no UTXO scripts or native timelocks. Value moves as account
 * debits/credits or program instructions; an atomic swap therefore requires a
 * deployed escrow program (PDA-controlled token account, hashlock + expiry
 * checks) and a recent blockhash. These helpers compile/sign legacy messages
 * with the existing Ed25519 primitives in ./solana.js and expose the explicit
 * program-instruction / PDA boundary.
 */
import {
    bytesToHex,
    chainInfo,
    normalizeChainAddress,
    normalizePrivateKey,
    strictHexToBytes,
    toBytes,
    utf8Encode,
} from "./crosschain-chains.js";
import {
    SYSTEM_PROGRAM_ID,
    accountMeta,
    associatedTokenAddress,
    base58Decode,
    base58Encode,
    createAssociatedTokenAccountIdempotentInstruction,
    encodeBase64,
    findProgramAddress,
    publicKeyFromSeed,
    serializeTransaction,
    splTransferInstruction,
    u64Le,
} from "./solana.js";

function toLamports(value) {
    if (typeof value === "bigint") {
        if (value < 0n) throw new Error("lamports cannot be negative");
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("lamports must be a non-negative safe integer");
        return BigInt(value);
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim()))
        return BigInt(value.trim());
    throw new Error("lamports must be a non-negative integer");
}

function u32Le(value) {
    let n = BigInt(value);
    if (n < 0n || n > 0xffffffffn)
        throw new Error("u32 out of range");
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    return out;
}

function requireBlockhash(value) {
    const text = String(value == null ? "" : value).trim();
    const bytes = base58Decode(text);
    if (bytes.length !== 32)
        throw new Error("recentBlockhash must decode to 32 bytes");
    return text;
}

/** System program Transfer instruction (index 2, u64 lamports). */
export function solanaSystemTransferInstruction({ from, to, lamports } = {}) {
    const source = normalizeChainAddress("solana", from);
    const destination = normalizeChainAddress("solana", to);
    if (source === destination)
        throw new Error("source and destination accounts must differ");
    const amount = toLamports(lamports);
    if (amount <= 0n)
        throw new Error("lamports must be positive");
    return {
        programId: SYSTEM_PROGRAM_ID,
        keys: [
            accountMeta(source, true, true),
            accountMeta(destination, false, true),
        ],
        data: new Uint8Array([...u32Le(2), ...u64Le(amount)]),
    };
}

/** Compile and sign a legacy Solana transaction from generic instructions. */
export function buildSolanaTransaction({ payer, instructions, recentBlockhash, signers = [] } = {}) {
    const payerAddress = normalizeChainAddress("solana", payer);
    if (!Array.isArray(instructions) || !instructions.length)
        throw new Error("Solana transaction needs at least one instruction");
    if (!Array.isArray(signers) || !signers.length)
        throw new Error("Solana transaction needs at least one signer");
    const blockhash = requireBlockhash(recentBlockhash);
    const normalizedSigners = signers.map((entry, i) => {
        const seed = normalizePrivateKey(
            entry instanceof Uint8Array ? entry
                : (entry && (entry.seed || entry.secretKey || entry.privateKey)) || entry,
        );
        const pub = base58Encode(publicKeyFromSeed(seed));
        const expected = entry && typeof entry === "object" && entry.address ? normalizeChainAddress("solana", entry.address) : null;
        if (expected && expected !== pub)
            throw new Error("signer " + i + " seed does not match its address");
        return { seed, address: pub };
    });
    if (!normalizedSigners.some((s) => s.address === payerAddress))
        throw new Error("payer must be one of the signers");
    const { transaction, message } = serializeTransaction({
        payer: payerAddress,
        instructions,
        recentBlockhash: blockhash,
        signers: normalizedSigners.map((s) => ({ seed: s.seed })),
    });
    const signatureCount = transaction[0];
    const firstSignature = new Uint8Array(transaction.subarray(1, 65));
    return {
        chainId: "solana",
        payer: payerAddress,
        signers: normalizedSigners.map((s) => s.address),
        recentBlockhash: blockhash,
        signatureCount,
        signature: base58Encode(firstSignature),
        signatures: normalizedSigners.map((s, i) => base58Encode(transaction.subarray(1 + i * 64, 1 + (i + 1) * 64))),
        messageBytes: message.length,
        serializedBytes: transaction,
        serializedBase64: encodeBase64(transaction),
        serializedHex: bytesToHex(transaction),
    };
}

/** Convenience: native SOL transfer transaction. */
export function buildSolanaTransfer({ from, to, lamports, recentBlockhash, seed } = {}) {
    if (seed == null)
        throw new Error("seed is required");
    const source = normalizeChainAddress("solana", from);
    const ix = solanaSystemTransferInstruction({ from: source, to, lamports });
    return buildSolanaTransaction({
        payer: source,
        instructions: [ix],
        recentBlockhash,
        signers: [{ seed, address: source }],
    });
}

/** Build an SPL token transfer transaction (payer/owner signs; recipient ATA
 * is created idempotently if absent). Source ATA must already exist or be
 * created by the caller's preceding instruction. */
export function buildSolanaSplTransfer({ from, to, owner, mint, amount, recentBlockhash, seed } = {}) {
    if (seed == null)
        throw new Error("seed is required");
    const sourceOwner = normalizeChainAddress("solana", owner || from);
    const recipient = normalizeChainAddress("solana", to);
    const mintAddress = normalizeChainAddress("solana", mint);
    const sourceAta = base58Encode(associatedTokenAddress(sourceOwner, mintAddress));
    const destAta = base58Encode(associatedTokenAddress(recipient, mintAddress));
    const amountValue = toLamports(amount);
    if (amountValue <= 0n)
        throw new Error("token amount must be positive");
    const ixCreate = createAssociatedTokenAccountIdempotentInstruction({
        payer: sourceOwner,
        owner: recipient,
        mint: mintAddress,
    });
    const ixTransfer = splTransferInstruction({
        source: sourceAta,
        destination: destAta,
        owner: sourceOwner,
        amountMicros: amountValue,
    });
    const built = buildSolanaTransaction({
        payer: sourceOwner,
        instructions: [ixCreate, ixTransfer],
        recentBlockhash,
        signers: [{ seed, address: sourceOwner }],
    });
    return {
        ...built,
        tokenMint: mintAddress,
        sourceAta,
        destinationAta: destAta,
        recipient,
    };
}

/** Generic program instruction wrapper; use this for escrow programs. */
export function solanaProgramInstruction({ programId, keys = [], data } = {}) {
    const program = normalizeChainAddress("solana", programId);
    if (!Array.isArray(keys))
        throw new Error("instruction keys must be an array");
    const normalizedKeys = keys.map((key, i) => {
        if (!key || typeof key !== "object")
            throw new Error("instruction key " + i + " is invalid");
        return accountMeta(
            normalizeChainAddress("solana", key.pubkey != null ? key.pubkey : key.address),
            !!key.isSigner,
            !!key.isWritable,
        );
    });
    let payload;
    if (typeof data === "string") {
        const stripped = data.replace(/^0x/i, "");
        payload = strictHexToBytes(stripped);
    }
    else {
        payload = toBytes(data);
    }
    return { programId: program, keys: normalizedKeys, data: payload };
}

/** Derive a program address (PDA) and return base58 text plus bump. */
export function solanaPdaAddress({ seeds = [], programId } = {}) {
    const program = normalizeChainAddress("solana", programId);
    const normalizedSeeds = seeds.map((seed) => (typeof seed === "string" ? utf8Encode(seed) : toBytes(seed)));
    const found = findProgramAddress(normalizedSeeds, base58Decode(program));
    if (!found)
        throw new Error("no viable program address bump");
    return { address: base58Encode(found.address), bump: found.bump };
}

/** Explicit note used by UI and docs. */
export const SOLANA_ESCROW_NOTE =
    "Solana swaps require a deployed escrow program (PDA token vault + hashlock + expiry); native SOL/SPL transfers alone cannot enforce a timelock.";

export { SYSTEM_PROGRAM_ID };
