/* Cross-chain chain metadata, encodings, assets and address derivation.
 *
 * Pure ECMAScript: no DOM, Node Buffer, WebCrypto or network calls. It covers
 * three chain models explicitly:
 *   - UTXO secp256k1 chains (Bitcoin mainnet/testnet, Litecoin, Dogecoin):
 *     base58check P2PKH/P2SH, Bech32/Bech32m SegWit addresses (where the chain
 *     supports SegWit), HASH160 = RIPEMD160(SHA256(pubkey)).
 *   - EVM account chains (Ethereum and L2s): Keccak-256, EIP-55 checksums and
 *     chain IDs, with RLP and transaction signing in ./crosschain-tx.js.
 *   - Solana account/program chains: Ed25519 public keys, base58 addresses and
 *     the existing Solana legacy transaction compiler.
 */
import { sha256 } from "./msr/stdlib/hash.js";
import { keccak256 } from "./msr/stdlib/sha3.js";
import { ripemd160 } from "./msr/stdlib/ripemd160.js";
import { ecdsaSignRecoverable, ecPublicKey } from "./msr/stdlib/ec.js";
import {
    bytesToHex,
    concatBytes,
    hexToBytes,
    toBytes,
    utf8Encode,
} from "./msr/stdlib/bytes.js";
import { base58Decode, base58Encode, publicKeyFromSeed } from "./solana.js";

export const CROSSCHAIN_VERSION = 1;

/** Chain catalog. Every entry is explicit about its accounting model and
 * supported client-side encodings; unsupported chains fail closed. */
export const CHAINS = Object.freeze({
    bitcoin: Object.freeze({
        id: "bitcoin",
        name: "Bitcoin",
        family: "utxo",
        model: "utxo",
        curve: "secp256k1",
        symbol: "BTC",
        decimals: 8,
        slip44: 0,
        caip2: "bip122:000000000019d6689c085ae165831e93",
        hashAlgorithm: "sha256",
        p2pkhVersion: 0,
        p2shVersion: 5,
        bech32Hrp: "bc",
        scriptTypes: ["p2pkh", "p2wpkh", "p2wsh", "p2sh"],
        supportsSegwit: true,
        supportsTimelock: true,
        timelockModel: "nLockTime + OP_CHECKLOCKTIMEVERIFY",
        memo: "UTXO outputs are spent whole; change is a new output.",
    }),
    "bitcoin-testnet": Object.freeze({
        id: "bitcoin-testnet",
        name: "Bitcoin Testnet",
        family: "utxo",
        model: "utxo",
        curve: "secp256k1",
        symbol: "TBTC",
        decimals: 8,
        slip44: 1,
        caip2: "bip122:000000000933ea01ad0ee984209779ba",
        hashAlgorithm: "sha256",
        p2pkhVersion: 111,
        p2shVersion: 196,
        bech32Hrp: "tb",
        scriptTypes: ["p2pkh", "p2wpkh", "p2wsh", "p2sh"],
        supportsSegwit: true,
        supportsTimelock: true,
        timelockModel: "nLockTime + OP_CHECKLOCKTIMEVERIFY",
        testnet: true,
        memo: "Testnet coins have no market value.",
    }),
    litecoin: Object.freeze({
        id: "litecoin",
        name: "Litecoin",
        family: "utxo",
        model: "utxo",
        curve: "secp256k1",
        symbol: "LTC",
        decimals: 8,
        slip44: 2,
        caip2: "bip122:12a765e31ffd4059bada1e25190f6e98",
        hashAlgorithm: "sha256",
        p2pkhVersion: 48,
        p2shVersion: 50,
        bech32Hrp: "ltc",
        scriptTypes: ["p2pkh", "p2wpkh", "p2wsh", "p2sh"],
        supportsSegwit: true,
        supportsTimelock: true,
        timelockModel: "nLockTime + OP_CHECKLOCKTIMEVERIFY",
    }),
    dogecoin: Object.freeze({
        id: "dogecoin",
        name: "Dogecoin",
        family: "utxo",
        model: "utxo",
        curve: "secp256k1",
        symbol: "DOGE",
        decimals: 8,
        slip44: 3,
        caip2: "bip122:1a91e3dace36e2be3bf030a65679fe82",
        hashAlgorithm: "sha256",
        p2pkhVersion: 30,
        p2shVersion: 22,
        bech32Hrp: null,
        scriptTypes: ["p2pkh", "p2sh"],
        supportsSegwit: false,
        supportsTimelock: true,
        timelockModel: "nLockTime + OP_CHECKLOCKTIMEVERIFY",
    }),
    ethereum: Object.freeze({
        id: "ethereum",
        name: "Ethereum",
        family: "evm",
        model: "account",
        curve: "secp256k1",
        symbol: "ETH",
        decimals: 18,
        slip44: 60,
        caip2: "eip155:1",
        chainId: 1,
        hashAlgorithm: "keccak256",
        txTypes: ["legacy", "eip1559"],
        memo: "Accounts carry a nonce; transactions pay gas and can call contracts.",
    }),
    polygon: Object.freeze({
        id: "polygon",
        name: "Polygon",
        family: "evm",
        model: "account",
        curve: "secp256k1",
        symbol: "POL",
        decimals: 18,
        slip44: 60,
        caip2: "eip155:137",
        chainId: 137,
        hashAlgorithm: "keccak256",
        txTypes: ["legacy", "eip1559"],
    }),
    arbitrum: Object.freeze({
        id: "arbitrum",
        name: "Arbitrum One",
        family: "evm",
        model: "account",
        curve: "secp256k1",
        symbol: "ETH",
        decimals: 18,
        slip44: 60,
        caip2: "eip155:42161",
        chainId: 42161,
        hashAlgorithm: "keccak256",
        txTypes: ["legacy", "eip1559"],
    }),
    optimism: Object.freeze({
        id: "optimism",
        name: "OP Mainnet",
        family: "evm",
        model: "account",
        curve: "secp256k1",
        symbol: "ETH",
        decimals: 18,
        slip44: 60,
        caip2: "eip155:10",
        chainId: 10,
        hashAlgorithm: "keccak256",
        txTypes: ["legacy", "eip1559"],
    }),
    base: Object.freeze({
        id: "base",
        name: "Base",
        family: "evm",
        model: "account",
        curve: "secp256k1",
        symbol: "ETH",
        decimals: 18,
        slip44: 60,
        caip2: "eip155:8453",
        chainId: 8453,
        hashAlgorithm: "keccak256",
        txTypes: ["legacy", "eip1559"],
    }),
    solana: Object.freeze({
        id: "solana",
        name: "Solana",
        family: "solana",
        model: "account-program",
        curve: "ed25519",
        symbol: "SOL",
        decimals: 9,
        slip44: 501,
        caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        hashAlgorithm: "sha256",
        txTypes: ["legacy"],
        memo: "No UTXO scripts or native timelocks: swaps need an escrow program with PDA, hashlock and expiry checks.",
    }),
});

export const CHAIN_IDS = Object.freeze(Object.keys(CHAINS));

const CHAIN_ALIASES = Object.freeze({
    btc: "bitcoin",
    "btc-testnet": "bitcoin-testnet",
    tbch: "bitcoin-testnet",
    testnet: "bitcoin-testnet",
    ltc: "litecoin",
    doge: "dogecoin",
    eth: "ethereum",
    mainnet: "ethereum",
    matic: "polygon",
    pol: "polygon",
    arb: "arbitrum",
    arb1: "arbitrum",
    op: "optimism",
    sol: "solana",
});

function cleanString(value, max = 256) {
    return String(value == null ? "" : value).trim().slice(0, max);
}

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {Uint8Array} bytes */
export function bytesToHexLower(bytes) {
    return bytesToHex(bytes);
}

/** Parse strict hex (optional 0x) into bytes; throws on odd/invalid input. */
export function strictHexToBytes(value, expectedLength) {
    let text = String(value == null ? "" : value).trim();
    if (text.startsWith("0x") || text.startsWith("0X"))
        text = text.slice(2);
    if (!/^[0-9a-fA-F]*$/.test(text) || text.length % 2 !== 0)
        throw new Error("invalid hex");
    const bytes = hexToBytes(text);
    if (expectedLength != null && bytes.length !== expectedLength)
        throw new Error("expected " + expectedLength + " bytes, got " + bytes.length);
    return bytes;
}

function normalizeChainIdValue(input) {
    if (isPlainObject(input)) {
        if (input.id != null) return normalizeChainIdValue(input.id);
        if (input.caip2 != null) return normalizeChainIdValue(input.caip2);
    }
    const raw = cleanString(input, 160);
    if (!raw) throw new Error("chain is required");
    const lower = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(CHAINS, lower))
        return lower;
    const alias = CHAIN_ALIASES[lower];
    if (alias && CHAINS[alias])
        return alias;
    for (const chain of Object.values(CHAINS)) {
        if (chain.caip2.toLowerCase() === lower)
            return chain.id;
    }
    throw new Error("unsupported chain: " + raw);
}

/** Resolve a chain key, alias or CAIP-2 id to its catalog key. */
export function normalizeChainId(input) {
    return normalizeChainIdValue(input);
}

/** Return the chain descriptor (throws `unsupported chain`). */
export function chainInfo(input) {
    return CHAINS[normalizeChainIdValue(input)];
}

export function listChains() {
    return CHAIN_IDS.map((id) => CHAINS[id]);
}

/* ---------------- hashes ---------------- */

export function sha256Bytes(input) {
    return sha256(toBytes(input));
}

export function doubleSha256(input) {
    return sha256(sha256(toBytes(input)));
}

export function hash160(input) {
    return ripemd160(sha256(toBytes(input)));
}

export function keccak256Bytes(input) {
    return keccak256(toBytes(input));
}

export function sha256Hex(input) {
    const data = typeof input === "string" ? utf8Encode(input) : toBytes(input);
    return bytesToHex(sha256(data));
}

export function keccak256Hex(input) {
    const data = typeof input === "string" ? utf8Encode(input) : toBytes(input);
    return bytesToHex(keccak256(data));
}

/* ---------------- base58check ---------------- */

export function base58CheckEncode(payload) {
    const body = toBytes(payload);
    const checksum = doubleSha256(body).subarray(0, 4);
    return base58Encode(concatBytes(body, checksum));
}

export function base58CheckDecode(text) {
    const raw = base58Decode(text);
    if (raw.length < 5)
        throw new Error("base58check payload is too short");
    const body = raw.subarray(0, raw.length - 4);
    const checksum = raw.subarray(raw.length - 4);
    const expected = doubleSha256(body).subarray(0, 4);
    for (let i = 0; i < 4; i++) {
        if (checksum[i] !== expected[i])
            throw new Error("base58check checksum mismatch");
    }
    return body;
}

/* ---------------- Bech32 / Bech32m (BIP-173 / BIP-350) ---------------- */

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_MAP = new Map([...BECH32_CHARSET].map((ch, i) => [ch, i]));
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function bech32Polymod(values) {
    const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const value of values) {
        const top = chk >>> 25;
        chk = (((chk & 0x1ffffff) << 5) ^ value) >>> 0;
        for (let i = 0; i < 5; i++) {
            if ((top >>> i) & 1)
                chk = (chk ^ GEN[i]) >>> 0;
        }
    }
    return chk >>> 0;
}

function bech32HrpExpand(hrp) {
    const out = [];
    for (let i = 0; i < hrp.length; i++)
        out.push(hrp.charCodeAt(i) >>> 5);
    out.push(0);
    for (let i = 0; i < hrp.length; i++)
        out.push(hrp.charCodeAt(i) & 31);
    return out;
}

function bech32Checksum(hrp, words, spec) {
    const values = bech32HrpExpand(hrp).concat(words, [0, 0, 0, 0, 0, 0]);
    const mod = (bech32Polymod(values) ^ spec) >>> 0;
    const out = [];
    for (let i = 0; i < 6; i++)
        out.push((mod >>> (5 * (5 - i))) & 31);
    return out;
}

function convertBits(data, from, to, pad) {
    let acc = 0;
    let bits = 0;
    const out = [];
    const maxv = (1 << to) - 1;
    for (const value of data) {
        if (value < 0 || value >> from !== 0)
            throw new Error("invalid bit-group value");
        acc = (acc << from) | value;
        bits += from;
        while (bits >= to) {
            bits -= to;
            out.push((acc >>> bits) & maxv);
        }
    }
    if (pad) {
        if (bits > 0)
            out.push((acc << (to - bits)) & maxv);
    }
    else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
        throw new Error("invalid bit-group padding");
    }
    return out;
}

export function bech32Encode(hrp, words, spec = "bech32") {
    const prefix = String(hrp || "").toLowerCase();
    if (!prefix || prefix.length > 83 || !/^[a-z0-9]+$/.test(prefix))
        throw new Error("invalid bech32 hrp");
    const constant = spec === "bech32m" ? BECH32M_CONST : BECH32_CONST;
    const combined = [...words, ...bech32Checksum(prefix, words, constant)];
    return prefix + "1" + combined.map((v) => BECH32_CHARSET[v]).join("");
}

export function bech32Decode(text) {
    const source = String(text == null ? "" : text).trim();
    if (source.length < 8 || source.length > 100)
        throw new Error("invalid bech32 length");
    if (source !== source.toLowerCase() && source !== source.toUpperCase())
        throw new Error("mixed-case bech32 string");
    const lower = source.toLowerCase();
    const sep = lower.lastIndexOf("1");
    if (sep < 1 || sep + 7 > lower.length)
        throw new Error("invalid bech32 separator");
    const hrp = lower.slice(0, sep);
    if (!/^[a-z0-9]+$/.test(hrp))
        throw new Error("invalid bech32 hrp");
    const words = [];
    for (let i = sep + 1; i < lower.length; i++) {
        const value = BECH32_MAP.get(lower[i]);
        if (value === undefined)
            throw new Error("invalid bech32 character");
        words.push(value);
    }
    const data = words.slice(0, -6);
    const checksum = words.slice(-6);
    const mod = bech32Polymod(bech32HrpExpand(hrp).concat(words));
    let spec;
    if (mod === BECH32_CONST)
        spec = "bech32";
    else if (mod === BECH32M_CONST)
        spec = "bech32m";
    else
        throw new Error("invalid bech32 checksum");
    return { hrp, words: data, checksum, spec };
}

export function encodeSegwitAddress(hrp, version, program) {
    const bytes = toBytes(program);
    if (!Number.isInteger(version) || version < 0 || version > 16)
        throw new Error("invalid witness version");
    if (bytes.length < 2 || bytes.length > 40)
        throw new Error("invalid witness program length");
    if (version === 0 && bytes.length !== 20 && bytes.length !== 32)
        throw new Error("witness v0 program must be 20 or 32 bytes");
    const data = [version, ...convertBits(bytes, 8, 5, true)];
    return bech32Encode(hrp, data, version === 0 ? "bech32" : "bech32m");
}

export function decodeSegwitAddress(address, expectedHrp) {
    const decoded = bech32Decode(address);
    if (expectedHrp && decoded.hrp !== String(expectedHrp).toLowerCase())
        throw new Error("unexpected bech32 hrp");
    if (!decoded.words.length || decoded.words[0] > 16)
        throw new Error("invalid witness version");
    const version = decoded.words[0];
    if (version === 0 && decoded.spec !== "bech32")
        throw new Error("witness v0 requires bech32");
    if (version > 0 && decoded.spec !== "bech32m")
        throw new Error("witness v1+ requires bech32m");
    const program = Uint8Array.from(convertBits(decoded.words.slice(1), 5, 8, false));
    if (program.length < 2 || program.length > 40)
        throw new Error("invalid witness program length");
    if (version === 0 && program.length !== 20 && program.length !== 32)
        throw new Error("witness v0 program must be 20 or 32 bytes");
    return { version, program };
}

/* ---------------- EVM addresses ---------------- */

export function eip55Checksum(address) {
    const raw = String(address == null ? "" : address).trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{40}$/.test(raw))
        throw new Error("invalid EVM address");
    const lower = raw.toLowerCase();
    const hash = keccak256Hex(lower);
    let out = "0x";
    for (let i = 0; i < 40; i++) {
        const ch = lower[i];
        if (ch >= "a" && ch <= "f" && parseInt(hash[i], 16) >= 8)
            out += ch.toUpperCase();
        else
            out += ch;
    }
    return out;
}

export function normalizeEvmAddress(address) {
    const raw = String(address == null ? "" : address).trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw))
        throw new Error("EVM address must be 0x-prefixed 20-byte hex");
    const body = raw.slice(2);
    const hasLower = /[a-f]/.test(body);
    const hasUpper = /[A-F]/.test(body);
    const checksummed = eip55Checksum(body);
    if (hasLower && hasUpper && raw !== checksummed)
        throw new Error("EIP-55 checksum mismatch");
    return checksummed;
}

/* ---------------- chain addresses ---------------- */

function normalizeUtxoAddress(chain, address) {
    const text = cleanString(address, 128);
    if (!text) throw new Error("address is required");
    if (text.toLowerCase() !== text && text.toUpperCase() !== text) {
        // Bech32 forbids mixed case; base58 is case-sensitive and handled below.
        if (!chain.bech32Hrp || text.toLowerCase().startsWith(chain.bech32Hrp + "1"))
            throw new Error("mixed-case address");
    }
    if (chain.bech32Hrp && /^[a-zA-Z0-9]+$/.test(text) && text.toLowerCase().startsWith(chain.bech32Hrp + "1")) {
        const segwit = decodeSegwitAddress(text, chain.bech32Hrp);
        const lowercase = text.toLowerCase();
        return lowercase;
    }
    const payload = base58CheckDecode(text);
    if (payload.length !== 21)
        throw new Error("invalid base58check address payload");
    const version = payload[0];
    if (version !== chain.p2pkhVersion && version !== chain.p2shVersion)
        throw new Error("address version does not match " + chain.name);
    return text;
}

function normalizeSolanaAddress(address) {
    const text = cleanString(address, 64);
    if (!text) throw new Error("address is required");
    const bytes = base58Decode(text);
    if (bytes.length !== 32)
        throw new Error("Solana address must decode to 32 bytes");
    return base58Encode(bytes);
}

/** Validate and canonicalize an address for a chain (throws on bad input). */
export function normalizeChainAddress(chainInput, address) {
    const chain = chainInfo(chainInput);
    if (chain.family === "utxo")
        return normalizeUtxoAddress(chain, address);
    if (chain.family === "evm")
        return normalizeEvmAddress(address);
    if (chain.family === "solana")
        return normalizeSolanaAddress(address);
    throw new Error("unsupported chain family: " + chain.family);
}

export function isValidChainAddress(chainInput, address) {
    try {
        normalizeChainAddress(chainInput, address);
        return true;
    }
    catch {
        return false;
    }
}

/** Decode a validated address into its raw script/account components. */
export function parseChainAddress(chainInput, address) {
    const chain = chainInfo(chainInput);
    const normalized = normalizeChainAddress(chain, address);
    if (chain.family === "utxo") {
        if (chain.bech32Hrp && normalized.toLowerCase().startsWith(chain.bech32Hrp + "1")) {
            const segwit = decodeSegwitAddress(normalized, chain.bech32Hrp);
            return {
                chain: chain.id,
                address: normalized,
                type: segwit.version === 0 ? (segwit.program.length === 20 ? "p2wpkh" : "p2wsh") : "p2tr-or-future",
                version: segwit.version,
                program: segwit.program,
            };
        }
        const payload = base58CheckDecode(normalized);
        const version = payload[0];
        return {
            chain: chain.id,
            address: normalized,
            type: version === chain.p2pkhVersion ? "p2pkh" : "p2sh",
            version,
            hash: payload.subarray(1),
        };
    }
    if (chain.family === "evm") {
        return {
            chain: chain.id,
            address: normalized,
            type: "account",
            bytes: strictHexToBytes(normalized, 20),
        };
    }
    return {
        chain: chain.id,
        address: normalized,
        type: "account",
        bytes: base58Decode(normalized),
    };
}

/* ---------------- secp256k1 / Ed25519 key derivation ---------------- */

/** Normalize a 32-byte private key from bytes/hex. */
export function normalizePrivateKey(privateKey) {
    const bytes = typeof privateKey === "string" ? strictHexToBytes(privateKey, 32) : toBytes(privateKey);
    if (bytes.length !== 32)
        throw new Error("private key must be 32 bytes");
    return bytes;
}

/** Compressed (33-byte) and uncompressed (65-byte) secp256k1 public keys. */
export function deriveSecp256k1PublicKeys(privateKey) {
    const uncompressed = ecPublicKey("secp256k1", normalizePrivateKey(privateKey));
    const compressed = new Uint8Array(33);
    compressed[0] = (uncompressed[64] & 1) ? 0x03 : 0x02;
    compressed.set(uncompressed.subarray(1, 33), 1);
    return { compressed, uncompressed };
}

/** Derive an address for one chain from a raw private key/seed. */
export function deriveChainAddress({ chain: chainInput, privateKey, scriptType } = {}) {
    const chain = chainInfo(chainInput);
    if (chain.family === "utxo") {
        const keys = deriveSecp256k1PublicKeys(privateKey);
        const type = String(scriptType || (chain.supportsSegwit ? "p2wpkh" : "p2pkh")).toLowerCase();
        if (!chain.scriptTypes.includes(type))
            throw new Error("unsupported script type for " + chain.id + ": " + type);
        if (type === "p2pkh") {
            const hash = hash160(keys.compressed);
            return base58CheckEncode(concatBytes(Uint8Array.of(chain.p2pkhVersion), hash));
        }
        if (type === "p2wpkh") {
            if (!chain.supportsSegwit || !chain.bech32Hrp)
                throw new Error(chain.id + " does not support SegWit");
            return encodeSegwitAddress(chain.bech32Hrp, 0, hash160(keys.compressed));
        }
        throw new Error("address derivation is not supported for script type " + type);
    }
    if (chain.family === "evm") {
        const keys = deriveSecp256k1PublicKeys(privateKey);
        const hash = keccak256(keys.uncompressed.subarray(1));
        return eip55Checksum(bytesToHex(hash.subarray(12)));
    }
    if (chain.family === "solana") {
        const seed = normalizePrivateKey(privateKey);
        return base58Encode(publicKeyFromSeed(seed));
    }
    throw new Error("unsupported chain family: " + chain.family);
}

/* ---------------- assets and decimal amounts ---------------- */

export function nativeAsset(chainInput) {
    const chain = chainInfo(chainInput);
    return chain.caip2 + "/slip44:" + chain.slip44;
}

export function tokenAsset(chainInput, tokenAddress) {
    const chain = chainInfo(chainInput);
    if (chain.family !== "evm" && chain.family !== "solana")
        throw new Error(chain.name + " does not use token contract/mint addresses");
    const canonical = normalizeChainAddress(chain, tokenAddress);
    const ref = chain.family === "evm" ? canonical.toLowerCase() : canonical;
    return chain.caip2 + "/token:" + ref;
}

export function parseAssetRef(input) {
    let ref = input;
    if (isPlainObject(ref)) {
        if (ref.token || ref.mint)
            return parseAssetRef(tokenAsset(ref.chain, ref.token || ref.mint));
        if (ref.native || ref.asset === undefined)
            return parseAssetRef(nativeAsset(ref.chain || ref.id));
        ref = ref.asset;
    }
    let text = cleanString(ref, 200);
    if (!text) throw new Error("asset is required");
    const slash = text.indexOf("/");
    if (slash === -1) {
        // Accept bare native chain ids/aliases and common symbols.
        const symbol = text.toUpperCase();
        const bySymbol = {
            BTC: "bitcoin",
            TBTC: "bitcoin-testnet",
            LTC: "litecoin",
            DOGE: "dogecoin",
            ETH: "ethereum",
            POL: "polygon",
            MATIC: "polygon",
            SOL: "solana",
        };
        text = nativeAsset(bySymbol[symbol] || text);
    }
    const parts = text.split("/");
    if (parts.length !== 2) throw new Error("asset must be <chain>/<assetNamespace>:<reference>");
    const chain = chainInfo(parts[0]);
    const [namespace, ...rest] = parts[1].split(":");
    const reference = rest.join(":");
    if (!namespace || !reference) throw new Error("asset reference is incomplete");
    const ns = namespace.toLowerCase();
    if (ns === "slip44") {
        if (reference !== String(chain.slip44))
            throw new Error("slip44 asset does not match " + chain.id);
        return { ref: nativeAsset(chain), chainId: chain.id, chain, standard: "native" };
    }
    if (ns === "token") {
        if (chain.family !== "evm" && chain.family !== "solana")
            throw new Error(chain.id + " does not support token asset references");
        const canonicalToken = normalizeChainAddress(chain, reference);
        const canonical = (chain.family === "evm" ? canonicalToken.toLowerCase() : canonicalToken);
        return {
            ref: chain.caip2 + "/token:" + canonical,
            chainId: chain.id,
            chain,
            standard: "token",
            token: canonical,
        };
    }
    throw new Error("unsupported asset namespace: " + namespace);
}

export function normalizeAssetRef(input) {
    return parseAssetRef(input).ref;
}

/** Parse a human decimal string into base units (BigInt as string). */
export function parseDecimalAmount(text, decimals) {
    const places = Number(decimals);
    if (!Number.isInteger(places) || places < 0 || places > 36)
        throw new Error("decimals must be an integer between 0 and 36");
    const raw = String(text == null ? "" : text).trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw))
        throw new Error("amount must be a non-negative decimal string");
    const [whole, frac = ""] = raw.split(".");
    if (frac.length > places)
        throw new Error("amount has more than " + places + " decimal places");
    const base = BigInt(whole || "0") * (10n ** BigInt(places)) + BigInt((frac + "0".repeat(places)).slice(0, places) || "0");
    return base.toString();
}

/** Format base units (string/bigint) as a trimmed decimal string. */
export function formatDecimalAmount(amount, decimals) {
    const places = Number(decimals);
    if (!Number.isInteger(places) || places < 0 || places > 36)
        throw new Error("decimals must be an integer between 0 and 36");
    const raw = String(amount == null ? "" : amount).trim();
    if (!/^\d+$/.test(raw))
        throw new Error("base-unit amount must be a non-negative integer string");
    const value = BigInt(raw);
    if (places === 0)
        return value.toString();
    const base = 10n ** BigInt(places);
    const whole = value / base;
    const frac = (value % base).toString().padStart(places, "0").replace(/0+$/, "");
    return frac ? whole.toString() + "." + frac : whole.toString();
}

/** Normalize an `{asset, amount, decimals}` amount record. `amount` is in
 * base units (integer string). Native assets require the chain's decimals;
 * token records supply their own decimals (0..36). */
export function normalizeAssetAmount(input) {
    if (!isPlainObject(input))
        throw new Error("asset amount must be an object");
    const parsed = parseAssetRef(input.asset);
    let decimals = input.decimals;
    if (decimals === undefined || decimals === null) {
        if (parsed.standard !== "native")
            throw new Error("decimals are required for token assets");
        decimals = parsed.chain.decimals;
    }
    decimals = Number(decimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)
        throw new Error("decimals must be an integer between 0 and 36");
    if (parsed.standard === "native" && decimals !== parsed.chain.decimals)
        throw new Error("native asset decimals must be " + parsed.chain.decimals);
    let amount = input.amount;
    if (typeof amount === "bigint")
        amount = amount.toString();
    else if (typeof amount === "number") {
        if (!Number.isSafeInteger(amount))
            throw new Error("amount must be an integer string in base units");
        amount = String(amount);
    }
    else
        amount = String(amount == null ? "" : amount).trim();
    if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n)
        throw new Error("amount must be a positive base-unit integer string");
    return { asset: parsed.ref, amount, decimals };
}

/** Convenience for UI/tests: parse a human amount into a normalized record. */
export function humanAssetAmount(assetInput, text, tokenDecimals) {
    const parsed = parseAssetRef(assetInput);
    const decimals = tokenDecimals != null ? Number(tokenDecimals)
        : (parsed.standard === "native" ? parsed.chain.decimals : null);
    if (decimals == null)
        throw new Error("decimals are required for token amounts");
    return normalizeAssetAmount({
        asset: parsed.ref,
        amount: parseDecimalAmount(text, decimals),
        decimals,
    });
}

export function formatAssetAmount(input) {
    const amount = normalizeAssetAmount(input);
    return formatDecimalAmount(amount.amount, amount.decimals);
}

export function assetAmountsEqual(a, b) {
    try {
        const left = normalizeAssetAmount(a);
        const right = normalizeAssetAmount(b);
        return left.asset === right.asset && left.amount === right.amount && left.decimals === right.decimals;
    }
    catch {
        return false;
    }
}

/* ---------------- RPC / broadcast boundary ---------------- */

/** Actions an external RPC adapter must implement. There is no built-in node
 * or public endpoint here: broadcast and on-chain verification are explicit
 * external capabilities. */
export const CHAIN_RPC_ACTIONS = Object.freeze([
    "balance",
    "nonce",
    "estimateGas",
    "utxos",
    "fees",
    "blockhash",
    "broadcast",
    "txStatus",
]);

export function chainRpcAction(chainInput, action) {
    const chain = chainInfo(chainInput);
    const act = cleanString(action, 32);
    if (!CHAIN_RPC_ACTIONS.includes(act))
        throw new Error("unsupported chain RPC action: " + act);
    if (act === "utxos" && chain.family !== "utxo")
        throw new Error("utxos RPC action is only valid for UTXO chains");
    if ((act === "nonce" || act === "estimateGas") && chain.family !== "evm")
        throw new Error(act + " RPC action is only valid for EVM chains");
    if (act === "fees" && chain.family === "solana")
        return { chainId: chain.id, action: act, method: "getRecentBlockhash", note: "Solana fees are paid per signature in lamports." };
    if (act === "blockhash" && chain.family !== "solana")
        throw new Error("blockhash RPC action is only valid for Solana");
    return { chainId: chain.id, action: act, method: act, boundary: "external-rpc" };
}

/** Compute a chain-native timelock value from a wall-clock deadline. */
export function chainTimelock(chainInput, deadlineMs) {
    const chain = chainInfo(chainInput);
    const ms = Number(deadlineMs);
    if (!Number.isFinite(ms) || ms <= 0)
        throw new Error("deadline must be a positive timestamp");
    const seconds = Math.floor(ms / 1000);
    if (chain.family === "utxo") {
        // Bitcoin-family nLockTime values below 500,000,000 are block heights;
        // timestamps must be >= that threshold (BIP-65 / CLTV semantics).
        if (seconds < 500_000_000)
            throw new Error("timestamp locktime must be >= 500000000 seconds; use a block height instead");
        return { chainId: chain.id, kind: "timestamp", value: seconds, seconds };
    }
    if (chain.family === "evm")
        return { chainId: chain.id, kind: "timestamp", value: seconds, seconds };
    return {
        chainId: chain.id,
        kind: "expiry",
        value: seconds,
        seconds,
        note: "Solana has no native CLTV; the escrow program must enforce expiry with its on-chain clock.",
    };
}

export { bytesToHex, concatBytes, hexToBytes, toBytes, utf8Encode };
