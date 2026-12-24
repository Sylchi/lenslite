/* Minimal Solana wallet + transaction helpers for the MESH time-credit program.
 *
 * No @solana/web3.js dependency: base58, PDA derivation, legacy transaction
 * compilation and Ed25519 signing are implemented here so the same code runs
 * in the browser and in Node tests.
 */
import { ed25519GenerateKeyPair, ed25519PublicKey, ed25519Sign } from "./msr/stdlib/curve25519.js";
import { sha256 } from "./msr/stdlib/hash.js";

export const SOLANA_PROGRAM_ID = "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const MESH_DECIMALS = 6;
export const MESH_MICROS = 1_000_000;

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map([...BASE58_ALPHABET].map((ch, i) => [ch, BigInt(i)]));
const ED_P = (1n << 255n) - 19n;
const ED_D = 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n;
const ED_SQRT_M1 = 0x2b8324804fc1df0b2b4d00993dfbd7a72f431806ad2fe478c4ee1b274a0ea0b0n;
const textEncoder = new TextEncoder();

export function base58Encode(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    let zeros = 0;
    while (zeros < bytes.length && bytes[zeros] === 0)
        zeros++;
    let n = 0n;
    for (const b of bytes)
        n = (n << 8n) + BigInt(b);
    let out = "";
    while (n > 0n) {
        out = BASE58_ALPHABET[Number(n % 58n)] + out;
        n /= 58n;
    }
    return "1".repeat(zeros) + out;
}
export function base58Decode(text) {
    const s = String(text || "").trim();
    if (!s)
        return new Uint8Array(0);
    let n = 0n;
    let zeros = 0;
    for (let i = 0; i < s.length; i++) {
        const v = BASE58_MAP.get(s[i]);
        if (v === undefined)
            throw new Error("Invalid base58 character");
        if (n === 0n && v === 0n)
            zeros++;
        n = n * 58n + v;
    }
    let hex = n.toString(16);
    if (hex.length % 2)
        hex = "0" + hex;
    const body = n === 0n ? new Uint8Array(0) : hexToBytes(hex);
    const out = new Uint8Array(zeros + body.length);
    out.set(body, zeros);
    return out;
}
function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++)
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}
export function bytesToHex(bytes) {
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function concatBytes(...parts) {
    const list = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
    const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of list) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}
export function encodeBase64(bytes) {
    if (typeof Buffer !== "undefined" && typeof btoa === "undefined")
        return Buffer.from(bytes).toString("base64");
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}
export function decodeBase64(text) {
    if (typeof Buffer !== "undefined" && typeof atob === "undefined")
        return new Uint8Array(Buffer.from(String(text || ""), "base64"));
    const bin = atob(String(text || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
function readU16(bytes) {
    return bytes[0] | (bytes[1] << 8);
}
export function shortVec(value) {
    const bytes = [];
    let n = Number(value);
    for (;;) {
        const b = n & 0x7f;
        n >>>= 7;
        if (n)
            bytes.push(b | 0x80);
        else {
            bytes.push(b);
            return new Uint8Array(bytes);
        }
    }
}
function mod(value, m = ED_P) {
    const r = value % m;
    return r >= 0n ? r : r + m;
}
function modPow(base, exp, m = ED_P) {
    let result = 1n;
    let b = mod(base, m);
    let e = exp;
    while (e > 0n) {
        if (e & 1n)
            result = (result * b) % m;
        b = (b * b) % m;
        e >>= 1n;
    }
    return result;
}
function modInverse(value, m = ED_P) {
    return modPow(value, m - 2n, m);
}
function ed25519PointOnCurve(bytes) {
    if (bytes.length !== 32)
        return false;
    const sign = (bytes[31] >>> 7) & 1;
    let y = 0n;
    for (let i = 31; i >= 0; i--)
        y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
    if (y >= ED_P)
        return false;
    const y2 = mod(y * y);
    const u = mod(y2 - 1n);
    const v = mod(ED_D * y2 + 1n);
    if (v === 0n)
        return false;
    const target = mod(u * modInverse(v));
    let x = modPow(target, (ED_P + 3n) >> 3n);
    if (mod(x * x - target) !== 0n)
        x = mod(x * ED_SQRT_M1);
    if (mod(x * x - target) !== 0n)
        return false;
    if (Number(x & 1n) !== sign)
        x = mod(-x);
    if (x === 0n && sign === 1)
        return false;
    return true;
}
/** Derive a program address, returning null when no off-curve bump exists. */
export function findProgramAddress(seeds, programId) {
    const pid = typeof programId === "string" ? base58Decode(programId) : programId;
    const marker = textEncoder.encode("ProgramDerivedAddress");
    for (let bump = 255; bump >= 0; bump--) {
        const parts = seeds.map((s) => (typeof s === "string" ? textEncoder.encode(s) : s));
        const hash = sha256(concatBytes(...parts, new Uint8Array([bump]), pid, marker));
        if (!ed25519PointOnCurve(hash))
            return { address: hash, bump };
    }
    return null;
}
export function createProgramAddress(seeds, programId) {
    const pid = typeof programId === "string" ? base58Decode(programId) : programId;
    const hash = sha256(concatBytes(
        ...seeds.map((s) => (typeof s === "string" ? textEncoder.encode(s) : s)),
        pid,
        textEncoder.encode("ProgramDerivedAddress"),
    ));
    if (ed25519PointOnCurve(hash))
        throw new Error("Program address is on the Ed25519 curve");
    return hash;
}
export function u64Le(value) {
    let n = BigInt(value);
    if (n < 0n)
        throw new Error("u64 cannot be negative");
    const out = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
        out[i] = Number(n & 0xffn);
        n >>= 8n;
    }
    if (n !== 0n)
        throw new Error("u64 overflow");
    return out;
}
export function i64Le(value) {
    let n = BigInt(value);
    if (n < 0n)
        n = (1n << 64n) + n;
    return u64Le(n);
}
export function readU64Le(bytes, offset = 0) {
    let n = 0n;
    for (let i = 7; i >= 0; i--)
        n = (n << 8n) | BigInt(bytes[offset + i] || 0);
    return n;
}
export function generateKeypair(seed) {
    const pair = ed25519GenerateKeyPair(seed);
    return {
        privateKey: pair.privateKey,
        seed: pair.privateKey,
        secretKey: pair.privateKey,
        publicKey: pair.publicKey,
        address: base58Encode(pair.publicKey),
    };
}
export function publicKeyFromSeed(seed) {
    return ed25519PublicKey(seed);
}
export function signMessage(seed, message) {
    return ed25519Sign(seed, message);
}
export function associatedTokenAddress(owner, mint, tokenProgram = TOKEN_PROGRAM_ID) {
    const ownerBytes = typeof owner === "string" ? base58Decode(owner) : owner;
    const mintBytes = typeof mint === "string" ? base58Decode(mint) : mint;
    const tokenBytes = typeof tokenProgram === "string" ? base58Decode(tokenProgram) : tokenProgram;
    return findProgramAddress([ownerBytes, tokenBytes, mintBytes], ATA_PROGRAM_ID).address;
}
export function meshProgramAccounts(programId = SOLANA_PROGRAM_ID) {
    const config = findProgramAddress(["mesh-config"], programId);
    const mint = findProgramAddress(["mesh-mint"], programId);
    const programBytes = base58Decode(programId);
    return {
        programId,
        config: config.address,
        configBump: config.bump,
        mint: mint.address,
        mintBump: mint.bump,
        programBytes,
    };
}
export function presenceAddress(owner, programId = SOLANA_PROGRAM_ID) {
    const ownerBytes = typeof owner === "string" ? base58Decode(owner) : owner;
    return findProgramAddress(["mesh-presence", ownerBytes], programId);
}
export function escrowAddress(buyer, escrowId, programId = SOLANA_PROGRAM_ID) {
    const buyerBytes = typeof buyer === "string" ? base58Decode(buyer) : buyer;
    return findProgramAddress(["mesh-escrow", buyerBytes, u64Le(escrowId)], programId);
}

/* ---------------- transaction compilation ---------------- */

/**
 * @param {{pubkey: Uint8Array|string, isSigner?: boolean, isWritable?: boolean}} meta
 */
export function accountMeta(pubkey, isSigner = false, isWritable = false) {
    return { pubkey, isSigner: !!isSigner, isWritable: !!isWritable };
}
function keyBytes(key) {
    return typeof key === "string" ? base58Decode(key) : key;
}
function keyText(key) {
    return typeof key === "string" ? key : base58Encode(key);
}
/** Compile a legacy Solana message from instructions. */
export function compileMessage({ payer, instructions, recentBlockhash }) {
    const metas = new Map();
    const add = (key, signer, writable) => {
        const text = keyText(keyBytes(key));
        const prev = metas.get(text);
        if (prev) {
            prev.isSigner = prev.isSigner || signer;
            prev.isWritable = prev.isWritable || writable;
            return;
        }
        metas.set(text, { pubkey: keyBytes(key), isSigner: signer, isWritable: writable });
    };
    const payerKey = keyBytes(payer);
    add(payerKey, true, true);
    const compiledIx = [];
    for (const ix of instructions) {
        const programId = ix.programId;
        add(programId, false, false);
        const accounts = (ix.keys || []).map((k) => {
            add(k.pubkey, !!k.isSigner, !!k.isWritable);
            return keyText(keyBytes(k.pubkey));
        });
        compiledIx.push({ programId: keyText(keyBytes(programId)), accounts, data: ix.data || new Uint8Array(0) });
    }
    const payerText = keyText(payerKey);
    const order = (m) => {
        if (m.isSigner && m.isWritable)
            return 0;
        if (m.isSigner)
            return 1;
        if (m.isWritable)
            return 2;
        return 3;
    };
    const sorted = [...metas.values()].sort((a, b) => {
        const ao = order(a), bo = order(b);
        if (ao !== bo)
            return ao - bo;
        if (keyText(a.pubkey) === payerText)
            return -1;
        if (keyText(b.pubkey) === payerText)
            return 1;
        return 0;
    });
    const index = new Map(sorted.map((m, i) => [keyText(m.pubkey), i]));
    const signers = sorted.filter((m) => m.isSigner);
    const readonlySigned = sorted.filter((m) => m.isSigner && !m.isWritable).length;
    const readonlyUnsigned = sorted.filter((m) => !m.isSigner && !m.isWritable).length;
    if (sorted.length > 256)
        throw new Error("Too many accounts for a legacy Solana transaction");
    if (signers.length > 127)
        throw new Error("Too many signers");
    const blockhash = typeof recentBlockhash === "string" ? base58Decode(recentBlockhash) : recentBlockhash;
    if (blockhash.length !== 32)
        throw new Error("Recent blockhash must decode to 32 bytes");
    const parts = [];
    parts.push(new Uint8Array([signers.length, readonlySigned, readonlyUnsigned]));
    parts.push(shortVec(sorted.length));
    for (const m of sorted)
        parts.push(m.pubkey);
    parts.push(blockhash);
    parts.push(shortVec(compiledIx.length));
    for (const ix of compiledIx) {
        const data = ix.data instanceof Uint8Array ? ix.data : new Uint8Array(ix.data);
        parts.push(new Uint8Array([index.get(ix.programId)]));
        parts.push(shortVec(ix.accounts.length));
        for (const a of ix.accounts)
            parts.push(new Uint8Array([index.get(a)]));
        parts.push(shortVec(data.length));
        parts.push(data);
    }
    const message = concatBytes(...parts);
    return { message, signers, signerKeys: signers.map((m) => keyText(m.pubkey)) };
}
/** Sign a compiled message. `signerMap` maps base58 pubkey -> {secretKey} seed. */
export function assembleSignedTransaction(compiled, signatureMap) {
    const signatures = [];
    for (const pub of compiled.signerKeys) {
        const sig = signatureMap[pub];
        if (!sig)
            throw new Error("Missing signature for " + pub);
        const bytes = sig instanceof Uint8Array ? sig : new Uint8Array(sig);
        if (bytes.length !== 64)
            throw new Error("Signature for " + pub + " must be 64 bytes");
        signatures.push(bytes);
    }
    return concatBytes(shortVec(signatures.length), ...signatures, compiled.message);
}
export function signCompiledMessage(compiled, signerMap) {
    const signatures = [];
    for (const pub of compiled.signerKeys) {
        const entry = signerMap[pub];
        if (!entry)
            throw new Error("Missing signer for " + pub);
        const seed = entry.secretKey || entry.seed || entry.privateKey || entry;
        const pubBytes = publicKeyFromSeed(seed);
        if (base58Encode(pubBytes) !== pub)
            throw new Error("Signer key does not match " + pub);
        signatures.push(signMessage(seed, compiled.message));
    }
    return assembleSignedTransaction(compiled, Object.fromEntries(compiled.signerKeys.map((pub, i) => [pub, signatures[i]])));
}
export function serializeTransaction({ payer, instructions, recentBlockhash, signers }) {
    const compiled = compileMessage({ payer, instructions, recentBlockhash });
    const signerMap = {};
    for (const s of signers || []) {
        const pub = s.publicKey
            ? keyText(keyBytes(s.publicKey))
            : base58Encode(publicKeyFromSeed(s.secretKey || s.seed || s.privateKey));
        signerMap[pub] = s;
    }
    const tx = signCompiledMessage(compiled, signerMap);
    return { transaction: tx, message: compiled.message, signerKeys: compiled.signerKeys };
}

/* ---------------- RPC ---------------- */

export class SolanaRpc {
    constructor(url) {
        this.url = String(url || "").trim();
        this.id = 0;
    }
    async call(method, params = []) {
        if (!/^https?:\/\//i.test(this.url))
            throw new Error("Solana RPC URL is not configured");
        const res = await fetch(this.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        });
        if (!res.ok)
            throw new Error("Solana RPC HTTP " + res.status);
        const data = await res.json();
        if (data && data.error)
            throw new Error("Solana RPC error: " + (data.error.message || JSON.stringify(data.error)));
        return data ? data.result : null;
    }
    async latestBlockhash() {
        const res = await this.call("getLatestBlockhash", [{ commitment: "confirmed" }]);
        return res && res.value ? res.value.blockhash : (res && res.blockhash);
    }
    async sendRawTransaction(txBytes) {
        return await this.call("sendTransaction", [
            encodeBase64(txBytes),
            { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
        ]);
    }
    async confirmSignature(signature, timeoutMs = 30000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const res = await this.call("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
            const status = res && res.value ? res.value[0] : null;
            if (status && status.err)
                throw new Error("Transaction failed: " + JSON.stringify(status.err));
            if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" || status.confirmations === null)) {
                return status;
            }
            if (Date.now() > deadline)
                throw new Error("Transaction confirmation timed out");
            await new Promise((resolve) => setTimeout(resolve, 350));
        }
    }
    async getTokenBalance(address) {
        try {
            const res = await this.call("getTokenAccountBalance", [address, { commitment: "confirmed" }]);
            const value = res && res.value ? res.value : res;
            return {
                amount: BigInt(value.amount),
                decimals: Number(value.decimals),
                uiAmountString: String(value.uiAmountString || "0"),
            };
        }
        catch {
            return { amount: 0n, decimals: MESH_DECIMALS, uiAmountString: "0" };
        }
    }
    async getAccountInfo(address) {
        const res = await this.call("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
        return res && res.value ? res.value : null;
    }
    async airdrop(address, lamports) {
        return await this.call("requestAirdrop", [address, lamports]);
    }
}

/* ---------------- MESH program instructions ---------------- */

export const MESH_IX = Object.freeze({
    initialize: 0,
    claimUptime: 1,
    paySymbols: 2,
    openEscrow: 3,
    releaseEscrow: 4,
    refundEscrow: 5,
});

export function encodeInitialize({ microsPerMs, microsPerSymbol, maxClaimMs, minWitnesses }) {
    return concatBytes(
        new Uint8Array([MESH_IX.initialize]),
        u64Le(microsPerMs),
        u64Le(microsPerSymbol),
        u64Le(maxClaimMs),
        new Uint8Array([Number(minWitnesses) || 1]),
    );
}
export function encodeClaimUptime(claimedMs) {
    return concatBytes(new Uint8Array([MESH_IX.claimUptime]), u64Le(claimedMs));
}
export function encodePaySymbols(symbols) {
    return concatBytes(new Uint8Array([MESH_IX.paySymbols]), u64Le(symbols));
}
export function encodeOpenEscrow({ escrowId, amountMicros, releaseAfter, termsHash }) {
    const hash = typeof termsHash === "string" ? hexToBytes(termsHash) : new Uint8Array(termsHash || new Uint8Array(32));
    if (hash.length !== 32)
        throw new Error("termsHash must be 32 bytes");
    return concatBytes(
        new Uint8Array([MESH_IX.openEscrow]),
        u64Le(escrowId),
        u64Le(amountMicros),
        i64Le(releaseAfter),
        hash,
    );
}
export function encodeReleaseEscrow() {
    return new Uint8Array([MESH_IX.releaseEscrow]);
}
export function encodeRefundEscrow() {
    return new Uint8Array([MESH_IX.refundEscrow]);
}
/** Associated Token Account CreateIdempotent instruction (ATA program tag 1). */
export function createAssociatedTokenAccountIdempotentInstruction({ payer, owner, mint }) {
    return {
        programId: ATA_PROGRAM_ID,
        keys: [
            accountMeta(payer, true, true),
            accountMeta(associatedTokenAddress(owner, mint), false, true),
            accountMeta(owner, false, false),
            accountMeta(mint, false, false),
            accountMeta(SYSTEM_PROGRAM_ID, false, false),
            accountMeta(TOKEN_PROGRAM_ID, false, false),
        ],
        data: new Uint8Array([1]),
    };
}
/** SPL Token Transfer instruction (tag 3 + u64 amount). */
export function splTransferInstruction({ source, destination, owner, amountMicros }) {
    return {
        programId: TOKEN_PROGRAM_ID,
        keys: [
            accountMeta(source, false, true),
            accountMeta(destination, false, true),
            accountMeta(owner, true, false),
        ],
        data: concatBytes(new Uint8Array([3]), u64Le(amountMicros)),
    };
}
function signerPubText(signer) {
    if (!signer)
        throw new Error("Missing signer");
    if (signer.address)
        return String(signer.address);
    if (signer.publicKey)
        return keyText(keyBytes(signer.publicKey));
    const seed = signer.secretKey || signer.seed || signer.privateKey || signer;
    return base58Encode(publicKeyFromSeed(seed));
}
function signerSeed(signer) {
    return signer.secretKey || signer.seed || signer.privateKey || signer;
}

export class MeshTimeClient {
    constructor({ rpcUrl, programId = SOLANA_PROGRAM_ID } = {}) {
        this.rpc = new SolanaRpc(rpcUrl);
        this.programId = programId;
        this.accounts = meshProgramAccounts(programId);
    }
    configAddress() { return this.accounts.config; }
    mintAddress() { return this.accounts.mint; }
    ownerTokenAddress(owner) { return associatedTokenAddress(owner, this.accounts.mint); }
    presence(owner) { return presenceAddress(owner, this.programId).address; }
    escrow(buyer, escrowId) { return escrowAddress(buyer, escrowId, this.programId).address; }
    async sendInstructions({ payer, instructions, signers, timeoutMs = 30000 }) {
        const recentBlockhash = await this.rpc.latestBlockhash();
        const { transaction } = serializeTransaction({ payer, instructions, recentBlockhash, signers });
        const signature = await this.rpc.sendRawTransaction(transaction);
        await this.rpc.confirmSignature(signature, timeoutMs);
        return signature;
    }
    initializeInstruction({ payer, microsPerMs = MESH_MICROS, microsPerSymbol = MESH_MICROS, maxClaimMs = 60_000, minWitnesses = 1 }) {
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, true),
                accountMeta(this.accounts.mint, false, true),
                accountMeta(payer, true, true),
                accountMeta(SYSTEM_PROGRAM_ID, false, false),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
            ],
            data: encodeInitialize({ microsPerMs, microsPerSymbol, maxClaimMs, minWitnesses }),
        };
    }
    async initialize({ payer, signer, microsPerMs = MESH_MICROS, microsPerSymbol = MESH_MICROS, maxClaimMs = 60_000, minWitnesses = 1 }) {
        const ix = this.initializeInstruction({ payer, microsPerMs, microsPerSymbol, maxClaimMs, minWitnesses });
        return await this.sendInstructions({ payer, instructions: [ix], signers: [signer] });
    }
    claimUptimeInstruction({ user, claimedMs, witnesses = [] }) {
        const userMesh = this.ownerTokenAddress(user);
        const presence = this.presence(user);
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, false),
                accountMeta(presence, false, true),
                accountMeta(this.accounts.mint, false, true),
                accountMeta(userMesh, false, true),
                accountMeta(user, true, true),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
                accountMeta(SYSTEM_PROGRAM_ID, false, false),
                accountMeta(ATA_PROGRAM_ID, false, false),
                ...witnesses.map((w) => accountMeta(w, true, false)),
            ],
            data: encodeClaimUptime(claimedMs),
        };
    }
    async claimUptime({ user, signer, witnesses = [], witnessSigners = [], claimedMs, timeoutMs }) {
        const ix = this.claimUptimeInstruction({ user, claimedMs, witnesses });
        return await this.sendInstructions({
            payer: user,
            instructions: [ix],
            signers: [signer, ...witnessSigners],
            timeoutMs,
        });
    }
    /**
     * Claim uptime with witness signatures supplied asynchronously (for
     * example from a remote mesh node). `witnessSigner({ pubkey, message,
     * messageBase64 })` returns a 64-byte signature or base64 string.
     */
    async claimUptimeWithWitness({ user, signer, witnesses = [], claimedMs, witnessSigner, timeoutMs }) {
        if (typeof witnessSigner !== "function")
            throw new Error("witnessSigner callback is required");
        const recentBlockhash = await this.rpc.latestBlockhash();
        const ix = this.claimUptimeInstruction({ user, claimedMs, witnesses });
        const compiled = compileMessage({ payer: user, instructions: [ix], recentBlockhash });
        const signatureMap = {};
        const userPub = signerPubText(signer);
        for (const pub of compiled.signerKeys) {
            if (pub === userPub) {
                signatureMap[pub] = signMessage(signerSeed(signer), compiled.message);
            }
            else {
                const res = await witnessSigner({
                    pubkey: pub,
                    message: compiled.message,
                    messageBase64: encodeBase64(compiled.message),
                    claimedMs,
                });
                const raw = res && typeof res === "object" && !(res instanceof Uint8Array)
                    ? (res.signature || res.sig || "")
                    : res;
                signatureMap[pub] = typeof raw === "string" ? decodeBase64(raw) : raw;
            }
        }
        const transaction = assembleSignedTransaction(compiled, signatureMap);
        const signature = await this.rpc.sendRawTransaction(transaction);
        await this.rpc.confirmSignature(signature, timeoutMs || 30000);
        return signature;
    }
    async getConfig() {
        const info = await this.rpc.getAccountInfo(this.accounts.config);
        if (!info || !info.data)
            return null;
        const raw = Array.isArray(info.data) ? decodeBase64(info.data[0]) : decodeBase64(info.data);
        if (raw.length < 64)
            return null;
        return {
            mint: base58Encode(raw.subarray(0, 32)),
            microsPerMs: Number(readU64Le(raw, 32)),
            microsPerSymbol: Number(readU64Le(raw, 40)),
            maxClaimMs: Number(readU64Le(raw, 48)),
            minWitnesses: raw[56],
            bump: raw[57],
            mintBump: raw[58],
            version: raw[59],
        };
    }
    async transferTokens({ sender, signer, recipient, amountMicros, timeoutMs }) {
        const amount = BigInt(amountMicros);
        if (amount <= 0n)
            throw new Error("Transfer amount must be positive");
        const recipientOwner = typeof recipient === "string" ? base58Decode(recipient) : recipient;
        const recipientAta = associatedTokenAddress(recipientOwner, this.accounts.mint);
        const info = await this.rpc.getAccountInfo(base58Encode(recipientAta));
        const instructions = [];
        if (!info) {
            instructions.push(createAssociatedTokenAccountIdempotentInstruction({
                payer: sender,
                owner: recipientOwner,
                mint: this.accounts.mint,
            }));
        }
        instructions.push(splTransferInstruction({
            source: this.ownerTokenAddress(sender),
            destination: recipientAta,
            owner: sender,
            amountMicros: amount,
        }));
        return await this.sendInstructions({ payer: sender, instructions, signers: [signer], timeoutMs });
    }
    paySymbolsInstruction({ sender, providerTokenAccount, symbols }) {
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, false),
                accountMeta(sender, true, false),
                accountMeta(this.ownerTokenAddress(sender), false, true),
                accountMeta(providerTokenAccount, false, true),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
            ],
            data: encodePaySymbols(symbols),
        };
    }
    async paySymbols({ sender, signer, provider, providerTokenAccount, symbols, timeoutMs }) {
        const destination = providerTokenAccount || this.ownerTokenAddress(provider);
        const instructions = [];
        const providerOwner = typeof provider === "string" ? base58Decode(provider) : provider;
        const ataInfo = await this.rpc.getAccountInfo(base58Encode(destination));
        if (!ataInfo && !providerTokenAccount) {
            instructions.push(createAssociatedTokenAccountIdempotentInstruction({
                payer: sender,
                owner: providerOwner,
                mint: this.accounts.mint,
            }));
        }
        instructions.push(this.paySymbolsInstruction({
            sender,
            providerTokenAccount: destination,
            symbols,
        }));
        return await this.sendInstructions({ payer: sender, instructions, signers: [signer], timeoutMs });
    }
    openEscrowInstruction({ buyer, provider, escrowId, amountMicros, releaseAfter = 0, termsHash }) {
        const escrow = this.escrow(buyer, escrowId);
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, false),
                accountMeta(this.accounts.mint, false, false),
                accountMeta(escrow, false, true),
                accountMeta(associatedTokenAddress(escrow, this.accounts.mint), false, true),
                accountMeta(buyer, true, true),
                accountMeta(this.ownerTokenAddress(buyer), false, true),
                accountMeta(provider, false, false),
                accountMeta(SYSTEM_PROGRAM_ID, false, false),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
                accountMeta(ATA_PROGRAM_ID, false, false),
            ],
            data: encodeOpenEscrow({ escrowId, amountMicros, releaseAfter, termsHash }),
        };
    }
    async openEscrow({ buyer, signer, provider, escrowId, amountMicros, releaseAfter = 0, termsHash, timeoutMs }) {
        const ix = this.openEscrowInstruction({ buyer, provider, escrowId, amountMicros, releaseAfter, termsHash });
        return await this.sendInstructions({ payer: buyer, instructions: [ix], signers: [signer], timeoutMs });
    }
    releaseEscrowInstruction({ buyer, provider, escrowId, caller }) {
        const escrow = this.escrow(buyer, escrowId);
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, false),
                accountMeta(escrow, false, true),
                accountMeta(associatedTokenAddress(escrow, this.accounts.mint), false, true),
                accountMeta(this.ownerTokenAddress(provider), false, true),
                accountMeta(caller, true, false),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
            ],
            data: encodeReleaseEscrow(),
        };
    }
    async releaseEscrow({ buyer, provider, escrowId, caller, signer, timeoutMs }) {
        const ix = this.releaseEscrowInstruction({ buyer, provider, escrowId, caller });
        return await this.sendInstructions({ payer: caller, instructions: [ix], signers: [signer], timeoutMs });
    }
    refundEscrowInstruction({ buyer, escrowId }) {
        const escrow = this.escrow(buyer, escrowId);
        return {
            programId: this.programId,
            keys: [
                accountMeta(this.accounts.config, false, false),
                accountMeta(escrow, false, true),
                accountMeta(associatedTokenAddress(escrow, this.accounts.mint), false, true),
                accountMeta(this.ownerTokenAddress(buyer), false, true),
                accountMeta(buyer, true, false),
                accountMeta(TOKEN_PROGRAM_ID, false, false),
            ],
            data: encodeRefundEscrow(),
        };
    }
    async refundEscrow({ buyer, signer, escrowId, timeoutMs }) {
        const ix = this.refundEscrowInstruction({ buyer, escrowId });
        return await this.sendInstructions({ payer: buyer, instructions: [ix], signers: [signer], timeoutMs });
    }
    async meshBalance(owner) {
        return await this.rpc.getTokenBalance(base58Encode(this.ownerTokenAddress(owner)));
    }
}

export function keypairRecord(secretKey) {
    const seed = secretKey instanceof Uint8Array ? secretKey : new Uint8Array(secretKey);
    const publicKey = publicKeyFromSeed(seed);
    return {
        privateKey: seed,
        seed,
        secretKey: seed,
        publicKey,
        address: base58Encode(publicKey),
    };
}
export function decodeSecretKey(textOrBytes, format = "array") {
    if (textOrBytes instanceof Uint8Array)
        return textOrBytes.length === 64 ? textOrBytes.subarray(0, 32) : textOrBytes;
    if (Array.isArray(textOrBytes))
        return Uint8Array.from(textOrBytes.slice(0, 32));
    if (format === "hex")
        return hexToBytes(String(textOrBytes));
    return decodeBase64(textOrBytes).slice(0, 32);
}
