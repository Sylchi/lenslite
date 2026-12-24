/* Browser-native cross-chain payment and HTLC swap tests, shared by the Node
 * core runner and the QuickJS marketplace runner. No node:* imports here. */
import { S, serializeCrosschainState } from "../src/lib/store";
import {
    CHAIN_IDS, CHAINS, CHAIN_RPC_ACTIONS,
    chainInfo, normalizeChainId, listChains, nativeAsset, tokenAsset, parseAssetRef,
    normalizeChainAddress, isValidChainAddress, parseChainAddress,
    deriveChainAddress, parseDecimalAmount, formatDecimalAmount,
    parseAssetRef as parseAsset, normalizeAssetAmount,
    eip55Checksum, encodeSegwitAddress, decodeSegwitAddress,
    chainRpcAction, chainTimelock, hash160, sha256Bytes,
} from "../src/lib/crosschain-chains";
import {
    bitcoinSighashSegwitV0, signBitcoinInput, createBitcoinTransaction,
    bitcoinSerializeTransaction, bitcoinTxid, bitcoinWtxid,
    bitcoinHtlcScript, bitcoinHtlcAddress, bitcoinHtlcP2SHAddress, bitcoinHtlcP2WSHAddress,
    bitcoinHtlcClaimWitness, bitcoinHtlcRefundWitness, SIGHASH_ALL, SIGHASH_NONE,
} from "../src/lib/crosschain-utxo";
import {
    signEthereumTransaction, ethereumTxHash, buildEvmTokenTransfer,
    buildEvmHtlcCall, EVM_HTLC_ABI, evmFunctionSelector,
} from "../src/lib/crosschain-evm";
import {
    buildSolanaTransfer, buildSolanaSplTransfer, solanaPdaAddress,
    solanaProgramInstruction, SOLANA_ESCROW_NOTE, SYSTEM_PROGRAM_ID,
} from "../src/lib/crosschain-solana";
import {
    createPaymentRequest, verifyPaymentRequest, createSwapProposal, verifySwapProposal,
    createSwapAcceptance, verifySwapAcceptance, createSwapFunding, verifySwapFunding,
    createSwapClaim, verifySwapClaim, createSwapRefund, verifySwapRefund,
    verifySwapBundle, deriveSwapState, swapHashLock, crosschainSigningString,
    validateCrosschainRecordShape, CROSSCHAIN_RECORD_PREFIXES,
} from "../src/lib/crosschain-core";
import { base58Encode, base58Decode } from "../src/lib/solana";
import { verifyDeviceSignature } from "../src/lib/push";
import {
    setCrosschainTransport, ensureCrosschainState, configureChainAccount, getChainAccount,
    hasChainSigningKey, forgetChainAccount, chainRpcCall, prepareChainPayment,
    broadcastChainPayment, createLocalPaymentRequest, createLocalSwapProposal,
    acceptLocalSwapProposal, createLocalSwapFunding, createLocalSwapClaim,
    createLocalSwapRefund, getSwapBundle, getSwapState, getSwapPreimage,
    handleCrosschainPeerFrame, refreshCrosschainRecords, resetCrosschainForTests,
    crosschainSummary, crosschainChainCatalog,
} from "../src/lib/crosschain";

const encoder = new TextEncoder();
const KEY1 = "00".repeat(31) + "01";
const KEY2 = "00".repeat(31) + "02";
const KEY46 = "46".repeat(32);

function bytesToB64url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(value) {
    const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
async function signP256(key, message) {
    const data = typeof message === "string" ? encoder.encode(message) : message;
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data));
    return bytesToB64url(sig);
}
async function verifyP256(pub, message, sig) {
    try {
        const raw = b64urlToBytes(pub);
        if (raw.length !== 65 || raw[0] !== 4)
            return false;
        const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        const bytes = b64urlToBytes(sig);
        if (bytes.length !== 64)
            return false;
        const data = typeof message === "string" ? encoder.encode(message) : message;
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, data);
    }
    catch {
        return false;
    }
}
async function p256Keypair() {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return { key: pair.privateKey, pub: bytesToB64url(raw) };
}

function parseTxHex(hex) {
    const b = hexTo(hex);
    let i = 0;
    const u32 = () => {
        const v = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
        i += 4;
        return v;
    };
    const u64 = () => {
        let v = 0n;
        for (let j = 0; j < 8; j++) v |= BigInt(b[i + j]) << BigInt(8 * j);
        i += 8;
        return v;
    };
    const vi = () => {
        const n = b[i++];
        if (n < 253) return n;
        if (n === 253) { const v = b[i] | (b[i + 1] << 8); i += 2; return v; }
        if (n === 254) { const v = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; i += 4; return v; }
        throw new Error("unsupported varint in test parser");
    };
    const reverse = (arr) => Uint8Array.from(arr).reverse();
    const version = u32();
    const nIn = vi();
    const inputs = [];
    for (let k = 0; k < nIn; k++) {
        const txid = hexOf(reverse(b.slice(i, i + 32)));
        i += 32;
        const vout = u32();
        const sl = vi();
        const scriptSig = hexOf(b.slice(i, i + sl));
        i += sl;
        const sequence = u32();
        inputs.push({ txid, vout, scriptSig, sequence, witness: [] });
    }
    const nOut = vi();
    const outputs = [];
    for (let k = 0; k < nOut; k++) {
        const value = u64();
        const sl = vi();
        const scriptPubKey = hexOf(b.slice(i, i + sl));
        i += sl;
        outputs.push({ value, scriptPubKey });
    }
    return { version, inputs, outputs, lockTime: u32() };
}
function hexTo(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}
function hexOf(bytes) {
    let out = "";
    for (const x of bytes) out += x.toString(16).padStart(2, "0");
    return out;
}

export async function runCrosschainTests({ test, assert, readSource }) {
    const btcKey1P2PKH = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH";
    const btcKey1P2WPKH = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const ethKey1 = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";
    const ethKey46 = "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F";

    await test("cross-chain chain catalog covers UTXO/EVM/Solana models and address encodings", () => {
        assert.equal(CHAIN_IDS.length, 10);
        for (const id of ["bitcoin", "bitcoin-testnet", "litecoin", "dogecoin", "ethereum", "polygon", "arbitrum", "optimism", "base", "solana"])
            assert.ok(CHAINS[id], "missing chain " + id);
        assert.equal(chainInfo("btc").id, "bitcoin");
        assert.equal(chainInfo("ETH").id, "ethereum");
        assert.equal(chainInfo("sol").id, "solana");
        assert.equal(normalizeChainId("bip122:000000000019d6689c085ae165831e93"), "bitcoin");
        assert.equal(chainInfo("bitcoin").family, "utxo");
        assert.equal(chainInfo("bitcoin").curve, "secp256k1");
        assert.equal(chainInfo("ethereum").family, "evm");
        assert.equal(chainInfo("ethereum").model, "account");
        assert.equal(chainInfo("solana").curve, "ed25519");
        assert.equal(chainInfo("solana").family, "solana");
        assert.equal(listChains().length, 10);
        assert.throws(() => deriveChainAddress({ chain: "dogecoin", privateKey: KEY1, scriptType: "p2wpkh" }), /unsupported script type/);

        assert.equal(deriveChainAddress({ chain: "bitcoin", privateKey: KEY1, scriptType: "p2pkh" }), btcKey1P2PKH);
        assert.equal(deriveChainAddress({ chain: "bitcoin", privateKey: KEY1, scriptType: "p2wpkh" }), btcKey1P2WPKH);
        assert.equal(deriveChainAddress({ chain: "ethereum", privateKey: KEY1 }), ethKey1);
        assert.equal(deriveChainAddress({ chain: "ethereum", privateKey: "0x" + KEY46 }), ethKey46);
        assert.equal(eip55Checksum("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf"), ethKey1);
        assert.equal(normalizeChainAddress("ethereum", "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf"), ethKey1);
        assert.equal(isValidChainAddress("ethereum", "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf"), true);
        assert.equal(isValidChainAddress("ethereum", "0x7E5F4552091a69125d5DfCb7b8C2659029395Bdf"), false);
        assert.equal(parseChainAddress("bitcoin", btcKey1P2PKH).type, "p2pkh");
        assert.equal(parseChainAddress("bitcoin", btcKey1P2WPKH).type, "p2wpkh");
        assert.equal(parseChainAddress("ethereum", ethKey1).type, "account");
        const seg = decodeSegwitAddress(btcKey1P2WPKH, "bc");
        assert.equal(seg.version, 0);
        assert.equal(encodeSegwitAddress("bc", seg.version, seg.program), btcKey1P2WPKH);

        const solKey = "22".repeat(32);
        const solAddr = deriveChainAddress({ chain: "solana", privateKey: solKey });
        assert.equal(isValidChainAddress("solana", solAddr), true);
        assert.equal(base58Decode(solAddr).length, 32);
        assert.equal(parseChainAddress("solana", solAddr).type, "account");

        const btc = nativeAsset("bitcoin");
        assert.match(btc, /^bip122:000000000019d6689c085ae165831e93\/slip44:0$/);
        assert.equal(parseAsset("BTC").chainId, "bitcoin");
        const token = tokenAsset("ethereum", "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
        assert.equal(token, "eip155:1/token:0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
        assert.equal(parseAsset(token).standard, "token");
        assert.equal(parseAsset(token).token, "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
        assert.equal(parseAsset(btc).chainId, "bitcoin");
        assert.throws(() => parseAsset("bitcoin/slip44:1"));
        assert.throws(() => tokenAsset("bitcoin", btcKey1P2PKH));

        assert.equal(parseDecimalAmount("0.001", 8), "100000");
        assert.equal(formatDecimalAmount("100000", 8), "0.001");
        assert.equal(parseDecimalAmount("1.5", 18), "1500000000000000000");
        assert.throws(() => parseDecimalAmount("0.123456789", 8));
        const amount = normalizeAssetAmount({ asset: btc, amount: "100000", decimals: 8 });
        assert.equal(amount.asset, btc);
        assert.throws(() => normalizeAssetAmount({ asset: btc, amount: "0", decimals: 8 }));
        assert.throws(() => normalizeAssetAmount({ asset: btc, amount: "1", decimals: 9 }));

        const deadline = 1_700_000_000_000;
        assert.equal(chainTimelock("bitcoin", deadline).kind, "timestamp");
        assert.equal(chainTimelock("bitcoin", deadline).value, 1_700_000_000);
        assert.throws(() => chainTimelock("bitcoin", 1000), /500000000/);
        assert.match(chainTimelock("solana", deadline).note, /escrow program/);
        assert.equal(chainRpcAction("ethereum", "nonce").method, "nonce");
        assert.equal(chainRpcAction("solana", "fees").method, "getRecentBlockhash");
        assert.equal(chainRpcAction("bitcoin", "broadcast").boundary, "external-rpc");
        assert.throws(() => chainRpcAction("ethereum", "utxos"));
        assert.throws(() => chainRpcAction("bitcoin", "nonce"));
        assert.throws(() => chainRpcAction("bitcoin", "blockhash"));
        for (const act of CHAIN_RPC_ACTIONS) assert.ok(act.length > 0);
    });

    await test("Bitcoin UTXO signing matches BIP-143 vectors and builds HTLC scripts/witnesses", () => {
        const hex = "0100000002fff7f7881a8099afa6940d42d1e7f6362bec38171ea3edf433541db4e4ad969f0000000000eeffffffef51e1b804cc89d182d279655c3aa89e815b1b309fe287d9b2b55d57b90ec68a0100000000ffffffff02202cb206000000001976a9148280b37df378db99f66f85c95a783a76ac7a6d5988ac9093510d000000001976a9143bde42dbee7e4dbe6a21b2d50ce2f0167faa815988ac11000000";
        const tx = parseTxHex(hex);
        const d0 = bitcoinSighashSegwitV0({
            chain: "bitcoin", tx, inputIndex: 1,
            scriptCode: "76a9141d0f172a0ecb48aee1be1f2687d2963ae33f71a188ac",
            value: 600000000n, sighashType: SIGHASH_ALL,
        });
        assert.equal(hexOf(d0), "c37af31116d1b27caf68aae9e3ac82f1477929014d5b917657d0eb49478cb670");
        const hex2 = "0100000001db6b1b20aa0fd7b23880be2ecbd4a98130974cf4748fb66092ac4d3ceb1a54770100000000feffffff02b8b4eb0b000000001976a914a457b684d7f0d539a46a45bbc043f35b59d0d96388ac0008af2f000000001976a914fd270b1ee6abcaea97fea7ad0402e8bd8ad6d77c88ac92040000";
        const tx2 = parseTxHex(hex2);
        const d2 = bitcoinSighashSegwitV0({
            chain: "bitcoin", tx: tx2, inputIndex: 0,
            scriptCode: "76a91479091972186c449eb1ded22b78e40d009bdf008988ac",
            value: 1000000000n, sighashType: SIGHASH_ALL,
        });
        assert.equal(hexOf(d2), "64f3b0f4dd2bb3aa1ce8566d220cc74dda9df97d8490cc81d89d735c92e59fb6");

        const dest = deriveChainAddress({ chain: "bitcoin", privateKey: KEY2, scriptType: "p2wpkh" });
        const legacy = createBitcoinTransaction({
            inputs: [{ txid: "11".repeat(32), vout: 0 }],
            outputs: [{ address: dest, value: 90000n }],
            lockTime: 0,
        });
        const signedLegacy = signBitcoinInput({
            chain: "bitcoin", tx: legacy, inputIndex: 0, privateKey: KEY1,
            scriptType: "p2pkh", value: 100000n, sighashType: SIGHASH_ALL,
        });
        assert.ok(signedLegacy.signatureDer.length > 60);
        assert.equal(signedLegacy.transaction.inputs[0].witness.length, 0);
        assert.ok(signedLegacy.transaction.inputs[0].scriptSig.length > 40);
        assert.match(bitcoinTxid(signedLegacy.transaction, "bitcoin"), /^[0-9a-f]{64}$/);

        const segwit = createBitcoinTransaction({
            inputs: [{ txid: "22".repeat(32), vout: 1 }],
            outputs: [{ address: dest, value: 90000n }],
            lockTime: 0,
        });
        const signedSegwit = signBitcoinInput({
            chain: "bitcoin", tx: segwit, inputIndex: 0, privateKey: KEY1,
            scriptType: "p2wpkh", value: 100000n, sighashType: SIGHASH_ALL,
        });
        assert.equal(signedSegwit.transaction.inputs[0].witness.length, 2);
        assert.equal(signedSegwit.transaction.inputs[0].scriptSig.length, 0);
        assert.notEqual(bitcoinTxid(signedSegwit.transaction, "bitcoin"), bitcoinWtxid(signedSegwit.transaction, "bitcoin"));
        assert.ok(bitcoinSerializeTransaction(signedSegwit.transaction, { chain: "bitcoin" }).length > 100);
        assert.throws(() => signBitcoinInput({
            chain: "bitcoin", tx: legacy, inputIndex: 0, privateKey: KEY1,
            scriptType: "p2pkh", value: 100000n, sighashType: SIGHASH_NONE & 0,
        }));
        // NONE is valid; a genuinely unsupported base type is rejected.
        assert.throws(() => bitcoinSighashSegwitV0({
            chain: "bitcoin", tx: parseTxHex(hex), inputIndex: 0,
            scriptCode: "76a9141d0f172a0ecb48aee1be1f2687d2963ae33f71a188ac",
            value: 100n, sighashType: 0x04,
        }), /unsupported sighash base type/);

        const preimage = "11".repeat(32);
        const hash = swapHashLock(preimage);
        const keys = [KEY1, KEY2];
        const recipientHash = hash160(parseChainAddress("bitcoin", btcKey1P2WPKH).hash);
        const refundHash = hash160(parseChainAddress("bitcoin", btcKey1P2WPKH).hash);
        assert.equal(recipientHash.length, 20);
        void keys;
        const script = bitcoinHtlcScript({
            hash, recipientHash160: recipientHash, refundHash160: refundHash, locktime: 1_700_000_000,
        });
        assert.equal(script[0], 0x63);
        assert.ok(script.length > 60);
        const p2sh = bitcoinHtlcAddress("bitcoin", script, { type: "p2sh" });
        const p2wsh = bitcoinHtlcAddress("bitcoin", script, { type: "p2wsh" });
        assert.equal(p2sh, bitcoinHtlcP2SHAddress("bitcoin", script));
        assert.equal(p2wsh, bitcoinHtlcP2WSHAddress("bitcoin", script));
        assert.match(p2sh, /^3/);
        assert.match(p2wsh, /^bc1q/);
        assert.equal(isValidChainAddress("bitcoin", p2sh), true);
        assert.equal(isValidChainAddress("bitcoin", p2wsh), true);
        const claim = bitcoinHtlcClaimWitness({ signature: new Uint8Array(71), pubkey: new Uint8Array(33), preimage });
        assert.equal(claim.length, 4);
        assert.deepEqual(Array.from(claim[3]), [1]);
        assert.equal(bitcoinHtlcRefundWitness({ signature: new Uint8Array(71), pubkey: new Uint8Array(33) })[2].length, 0);
    });

    await test("EVM RLP/EIP-155/EIP-1559 signing, token calldata and HTLC ABI encoding", () => {
        const signed = signEthereumTransaction({
            chain: "ethereum", privateKey: KEY46, nonce: 9,
            gasPrice: 20_000_000_000n, gasLimit: 21000,
            to: "0x3535353535353535353535353535353535353535", value: 1_000_000_000_000_000_000n,
        });
        assert.equal(signed.rawTransaction, "0xf86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025a028ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276a067cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83");
        assert.equal(signed.from, ethKey46);
        assert.equal(signed.type, 0);
        assert.equal(signed.chainId, 1);

        const eip1559 = signEthereumTransaction({
            chain: "ethereum", privateKey: KEY46, nonce: 0, gasLimit: 21000,
            maxPriorityFeePerGas: 1_000_000_000n, maxFeePerGas: 2_000_000_000n,
            to: "0x3535353535353535353535353535353535353535", value: 1000n,
        });
        assert.equal(eip1559.type, 2);
        assert.match(eip1559.rawTransaction, /^0x02/);
        assert.equal(ethereumTxHash(eip1559.rawTransaction), eip1559.hash);
        assert.equal(eip1559.from, ethKey46);
        assert.throws(() => signEthereumTransaction({
            chain: "ethereum", chainId: 137, privateKey: KEY46, nonce: 0,
            gasPrice: 1n, gasLimit: 21000, to: "0x3535353535353535353535353535353535353535", value: 0n,
        }), /does not match/);
        assert.throws(() => signEthereumTransaction({
            chain: "ethereum", privateKey: KEY46, nonce: 0,
            maxPriorityFeePerGas: 2n, maxFeePerGas: 1n, gasLimit: 21000,
            to: "0x3535353535353535353535353535353535353535", value: 0n,
        }), /maxFeePerGas/);

        assert.equal(evmFunctionSelector("transfer(address,uint256)"), "0xa9059cbb");
        const transfer = buildEvmTokenTransfer({
            token: "0x3535353535353535353535353535353535353535",
            recipient: ethKey1, amount: 1000n,
        });
        assert.equal(transfer.data, "0xa9059cbb0000000000000000000000007e5f4552091a69125d5dfcb7b8c2659029395bdf00000000000000000000000000000000000000000000000000000000000003e8");
        const lock = buildEvmHtlcCall({
            action: "lock", hashLock: swapHashLock("11".repeat(32)),
            beneficiary: ethKey1, refundAddress: ethKey46, timelock: 1_700_000_000,
        });
        assert.equal(lock.functionSignature, EVM_HTLC_ABI.lock);
        assert.equal(lock.data.length, 10 + 64 * 4);
        assert.ok(lock.data.startsWith(evmFunctionSelector(EVM_HTLC_ABI.lock)));
        const claim = buildEvmHtlcCall({ action: "claim", preimage: "11".repeat(32) });
        assert.equal(claim.data, evmFunctionSelector(EVM_HTLC_ABI.claim) + "11".repeat(32));
        assert.equal(buildEvmHtlcCall({ action: "refund" }).data, evmFunctionSelector(EVM_HTLC_ABI.refund));
        assert.throws(() => buildEvmHtlcCall({ action: "bogus" }));
    });

    await test("Solana transfer, SPL transfer, escrow program instruction and PDA helpers compile", () => {
        const seed = "22".repeat(32);
        const from = deriveChainAddress({ chain: "solana", privateKey: seed });
        const to = deriveChainAddress({ chain: "solana", privateKey: "23".repeat(32) });
        const blockhash = base58Encode(new Uint8Array(32).fill(7));
        const transfer = buildSolanaTransfer({ from, to, lamports: 1_000_000n, recentBlockhash: blockhash, seed });
        assert.equal(transfer.chainId, "solana");
        assert.equal(transfer.payer, from);
        assert.equal(transfer.signers[0], from);
        assert.equal(base58Decode(transfer.signature).length, 64);
        assert.ok(transfer.serializedBytes.length > 100);
        assert.equal(transfer.signatureCount, 1);
        const again = buildSolanaTransfer({ from, to, lamports: 1_000_000n, recentBlockhash: blockhash, seed });
        assert.equal(again.signature, transfer.signature);
        assert.throws(() => buildSolanaTransfer({ from, to: from, lamports: 1n, recentBlockhash: blockhash, seed }));
        assert.throws(() => buildSolanaTransfer({ from, to, lamports: 0n, recentBlockhash: blockhash, seed }));
        assert.throws(() => buildSolanaTransfer({ from, to, lamports: 1n, recentBlockhash: "not-a-blockhash", seed }));

        const mint = deriveChainAddress({ chain: "solana", privateKey: "24".repeat(32) });
        const spl = buildSolanaSplTransfer({
            from, to, owner: from, mint, amount: 5000n, recentBlockhash: blockhash, seed,
        });
        assert.equal(spl.tokenMint, mint);
        assert.notEqual(spl.sourceAta, spl.destinationAta);
        assert.equal(base58Decode(spl.signature).length, 64);

        const programId = deriveChainAddress({ chain: "solana", privateKey: "25".repeat(32) });
        const ix = solanaProgramInstruction({ programId, keys: [{ pubkey: from, isSigner: true, isWritable: true }], data: "0x01020304" });
        assert.equal(ix.programId, programId);
        assert.equal(ix.keys.length, 1);
        assert.deepEqual(Array.from(ix.data), [1, 2, 3, 4]);
        const pda = solanaPdaAddress({ seeds: ["swap", "order-1"], programId });
        const pdaAgain = solanaPdaAddress({ seeds: ["swap", "order-1"], programId });
        assert.equal(pda.address, pdaAgain.address);
        assert.equal(pda.bump, pdaAgain.bump);
        assert.notEqual(solanaPdaAddress({ seeds: ["swap", "order-2"], programId }).address, pda.address);
        assert.match(SOLANA_ESCROW_NOTE, /escrow program/);
        assert.equal(SYSTEM_PROGRAM_ID, "11111111111111111111111111111111");
    });

    await test("cross-chain signed payment requests, swap lifecycle, expiry, role and tamper rejection", async () => {
        const maker = await p256Keypair();
        const taker = await p256Keypair();
        const makerSign = (msg) => signP256(maker.key, msg);
        const takerSign = (msg) => signP256(taker.key, msg);
        const verifySignature = verifyP256;
        const now = 1_700_000_000_000;
        const preimage = "11".repeat(32);
        const hashLock = swapHashLock(preimage);
        const btcA = deriveChainAddress({ chain: "bitcoin", privateKey: KEY1, scriptType: "p2wpkh" });
        const btcB = deriveChainAddress({ chain: "bitcoin", privateKey: KEY2, scriptType: "p2wpkh" });
        const ethA = deriveChainAddress({ chain: "ethereum", privateKey: KEY1 });
        const ethB = deriveChainAddress({ chain: "ethereum", privateKey: KEY2 });
        const giveAsset = nativeAsset("bitcoin");
        const wantAsset = nativeAsset("ethereum");

        const request = await createPaymentRequest({
            id: "pay_req_1", owner: maker.pub, nodeId: "node-maker", chainId: "bitcoin",
            asset: giveAsset, amount: "100000", decimals: 8, payeeAddress: btcB,
            issuedAt: now, expiresAt: now + 60_000, memo: "invoice 1",
        }, makerSign);
        assert.ok(request.signature.length > 16);
        assert.equal(request.memo, "invoice 1");
        assert.match(crosschainSigningString(request), /^vision-crosschain-payment-request-v1\n/);
        assert.equal(validateCrosschainRecordShape(request), "");
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now: now + 1 })).ok, true);
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now: now + 60_000 })).ok, false);
        assert.match((await verifyPaymentRequest(request, { verifySignature, now: now + 60_000 })).error, /expired/);
        assert.equal((await verifyPaymentRequest({ ...request, amount: "200000" }, { verifySignature, now })).ok, false);
        assert.equal((await verifyPaymentRequest({ ...request, owner: taker.pub }, { verifySignature, now })).ok, false);
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now, expectedOwner: taker.pub })).ok, false);
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now, pinnedKeys: { "node-maker": taker.pub } })).ok, false);
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now, expectedPayee: btcA })).ok, false);
        assert.equal((await verifyPaymentRequest(request, { verifySignature, now, expectedPayee: btcB })).ok, true);
        const future = await createPaymentRequest({
            id: "pay_req_future", owner: maker.pub, nodeId: "node-maker", chainId: "bitcoin",
            asset: giveAsset, amount: "1", decimals: 8, payeeAddress: btcB,
            issuedAt: now + 600_000, expiresAt: now + 660_000,
        }, makerSign);
        assert.match((await verifyPaymentRequest(future, { verifySignature, now })).error, /future/);
        await assert.rejects(() => createPaymentRequest({
            id: "pay_req_bad_chain", owner: maker.pub, nodeId: "node-maker", chainId: "ethereum",
            asset: giveAsset, amount: "1", decimals: 8, payeeAddress: ethB,
            issuedAt: now, expiresAt: now + 60_000,
        }, makerSign), /does not belong to chain/);
        await assert.rejects(() => createPaymentRequest({
            id: "pay_req_bad_shape", owner: maker.pub, nodeId: "node-maker", chainId: "bitcoin",
            asset: giveAsset, amount: "1", decimals: 8, payeeAddress: "not-an-address",
            issuedAt: now, expiresAt: now + 60_000,
        }, makerSign));

        const proposal = await createSwapProposal({
            id: "swap_test_1", owner: maker.pub, nodeId: "node-maker", hashLock,
            give: { asset: giveAsset, amount: "100000", decimals: 8 },
            want: { asset: wantAsset, amount: "50000000000000000", decimals: 18 },
            giveDeadlineMs: now + 2 * 60 * 60 * 1000,
            wantDeadlineMs: now + 4 * 60 * 60 * 1000,
            makerGiveRefundAddress: btcA, makerWantReceiveAddress: ethA,
            issuedAt: now,
        }, makerSign);
        assert.ok(proposal.expiresAt > proposal.wantDeadlineMs);
        assert.equal(proposal.expiresAt, proposal.wantDeadlineMs + 60 * 60 * 1000);
        assert.equal((await verifySwapProposal(proposal, { verifySignature, now })).ok, true);
        assert.equal((await verifySwapProposal(proposal, { verifySignature, now, expectedHashLock: hashLock })).ok, true);
        assert.equal((await verifySwapProposal(proposal, { verifySignature, now, expectedHashLock: "00".repeat(32) })).ok, false);
        assert.equal(deriveSwapState({ proposal }, { now }).status, "proposed");
        await assert.rejects(() => createSwapProposal({
            id: "swap_bad_deadline", owner: maker.pub, nodeId: "node-maker", hashLock,
            give: { asset: giveAsset, amount: "100000", decimals: 8 },
            want: { asset: wantAsset, amount: "1", decimals: 18 },
            giveDeadlineMs: now + 4 * 60 * 60 * 1000,
            wantDeadlineMs: now + 2 * 60 * 60 * 1000,
            makerGiveRefundAddress: btcA, makerWantReceiveAddress: ethA,
            issuedAt: now,
        }, makerSign), /wantDeadlineMs/);
        await assert.rejects(() => createSwapProposal({
            id: "swap_bad_expiry", owner: maker.pub, nodeId: "node-maker", hashLock,
            give: { asset: giveAsset, amount: "100000", decimals: 8 },
            want: { asset: wantAsset, amount: "1", decimals: 18 },
            giveDeadlineMs: now + 2 * 60 * 60 * 1000,
            wantDeadlineMs: now + 4 * 60 * 60 * 1000,
            makerGiveRefundAddress: btcA, makerWantReceiveAddress: ethA,
            issuedAt: now, expiresAt: now + 3 * 60 * 60 * 1000,
        }, makerSign), /after wantDeadlineMs/);

        const acceptance = await createSwapAcceptance({
            id: "accept_test_1", proposal, owner: taker.pub, nodeId: "node-taker",
            takerGivePayoutAddress: btcB, takerWantRefundAddress: ethB, issuedAt: now + 1_000,
        }, takerSign);
        assert.equal((await verifySwapAcceptance(acceptance, { verifySignature, now, proposal })).ok, true);
        const wrongProposal = { ...proposal, want: { ...proposal.want, amount: "1" } };
        assert.equal((await verifySwapAcceptance(acceptance, { verifySignature, now, proposal: wrongProposal })).ok, false);
        const selfAcceptance = await createSwapAcceptance({
            id: "accept_self_1", proposal, owner: maker.pub, nodeId: "node-maker",
            takerGivePayoutAddress: btcB, takerWantRefundAddress: ethB, issuedAt: now + 1_000,
        }, makerSign);
        assert.match((await verifySwapAcceptance(selfAcceptance, { verifySignature, now, proposal })).error, /different owner/);
        assert.equal(deriveSwapState({ proposal, acceptance }, { now: now + 2_000 }).status, "accepted");

        const fundGive = await createSwapFunding({
            id: "fund_give_1", swapId: proposal.id, owner: maker.pub, nodeId: "node-maker",
            role: "maker", leg: "give", chainId: "bitcoin", asset: giveAsset, amount: "100000", decimals: 8,
            txRef: "aa".repeat(32), address: btcA, outputIndex: 0, issuedAt: now + 2_000,
        }, makerSign);
        const fundWant = await createSwapFunding({
            id: "fund_want_1", swapId: proposal.id, owner: taker.pub, nodeId: "node-taker",
            role: "taker", leg: "want", chainId: "ethereum", asset: wantAsset, amount: "50000000000000000", decimals: 18,
            txRef: "0x" + "bb".repeat(32), address: ethB, issuedAt: now + 3_000,
        }, takerSign);
        assert.equal((await verifySwapFunding(fundGive, { verifySignature, now: now + 4_000, proposal, acceptance })).ok, true);
        assert.equal((await verifySwapFunding(fundWant, { verifySignature, now: now + 4_000, proposal, acceptance })).ok, true);
        assert.match((await verifySwapFunding(fundWant, { verifySignature, now: now + 4_000, proposal })).error, /requires the verified taker acceptance/);
        assert.equal(deriveSwapState({ proposal, acceptance, fundings: [fundGive] }, { now: now + 4_000 }).status, "funded-give");
        assert.equal(deriveSwapState({ proposal, acceptance, fundings: [fundGive, fundWant] }, { now: now + 4_000 }).status, "funded");

        const fakeGive = await createSwapFunding({
            id: "fund_give_fake", swapId: proposal.id, owner: taker.pub, nodeId: "node-taker",
            role: "maker", leg: "give", chainId: "bitcoin", asset: giveAsset, amount: "100000", decimals: 8,
            txRef: "ab".repeat(32), address: btcB, outputIndex: 0, issuedAt: now + 2_000,
        }, takerSign);
        assert.match((await verifySwapFunding(fakeGive, { verifySignature, now: now + 4_000, proposal, acceptance })).error, /must be signed by the maker/);
        const fakeClaim = await createSwapClaim({
            id: "claim_fake_1", swapId: proposal.id, owner: taker.pub, nodeId: "node-taker",
            role: "maker", leg: "want", chainId: "ethereum", txRef: "0x" + "cc".repeat(32),
            preimage, issuedAt: now + 4_000,
        }, takerSign);
        assert.match((await verifySwapClaim(fakeClaim, { verifySignature, now: now + 5_000, proposal, acceptance })).error, /must be signed by the maker/);
        const wrongPreimage = await createSwapClaim({
            id: "claim_wrong_pre", swapId: proposal.id, owner: maker.pub, nodeId: "node-maker",
            role: "maker", leg: "want", chainId: "ethereum", txRef: "0x" + "cc".repeat(32),
            preimage: "22".repeat(32), issuedAt: now + 4_000,
        }, makerSign);
        assert.match((await verifySwapClaim(wrongPreimage, { verifySignature, now: now + 5_000, proposal, acceptance })).error, /preimage/);

        const claimWant = await createSwapClaim({
            id: "claim_want_1", swapId: proposal.id, owner: maker.pub, nodeId: "node-maker",
            role: "maker", leg: "want", chainId: "ethereum", txRef: "0x" + "cc".repeat(32),
            preimage, issuedAt: now + 4_000,
        }, makerSign);
        const claimGive = await createSwapClaim({
            id: "claim_give_1", swapId: proposal.id, owner: taker.pub, nodeId: "node-taker",
            role: "taker", leg: "give", chainId: "bitcoin", txRef: "dd".repeat(32),
            preimage, issuedAt: now + 5_000,
        }, takerSign);
        assert.equal((await verifySwapClaim(claimWant, { verifySignature, now: now + 6_000, proposal, acceptance })).ok, true);
        assert.equal((await verifySwapClaim(claimGive, { verifySignature, now: now + 6_000, proposal, acceptance })).ok, true);
        assert.match((await verifySwapClaim(claimGive, { verifySignature, now: now + 6_000, proposal })).error, /requires the verified taker acceptance/);
        assert.equal(deriveSwapState({ proposal, acceptance, fundings: [fundGive, fundWant], claims: [claimWant] }, { now: now + 6_000 }).status, "claimed");
        assert.equal(deriveSwapState({ proposal, acceptance, fundings: [fundGive, fundWant], claims: [claimWant] }, { now: now + 6_000 }).takerCanClaim, true);

        const bundle = { proposal, acceptance, fundings: [fundGive, fundWant], claims: [claimWant, claimGive], refunds: [] };
        const verified = await verifySwapBundle(bundle, { verifySignature, now: now + 7_000 });
        assert.equal(verified.ok, true, verified.error);
        assert.equal(verified.status, "completed");
        assert.equal(verified.preimage, preimage);
        assert.equal(verified.owner === undefined, true);
        assert.equal(verified.swapId, proposal.id);
        const unconfirmed = await verifySwapBundle(bundle, {
            verifySignature, now: now + 7_000,
            txVerifier: async (record) => ({ ok: false, error: "unconfirmed " + record.kind }),
        });
        assert.equal(unconfirmed.ok, false);
        assert.match(unconfirmed.error, /unconfirmed/);
        const confirmed = await verifySwapBundle(bundle, {
            verifySignature, now: now + 7_000,
            txVerifier: async () => ({ ok: true }),
        });
        assert.equal(confirmed.ok, true);
        const tampered = {
            ...bundle,
            proposals: undefined,
            proposal: { ...proposal, give: { ...proposal.give, amount: "999999" } },
        };
        assert.equal((await verifySwapBundle(tampered, { verifySignature, now: now + 7_000 })).ok, false);
        const pinned = await verifySwapBundle(bundle, { verifySignature, now: now + 7_000, pinnedKeys: { "node-maker": taker.pub } });
        assert.equal(pinned.ok, false);

        const refundGive = await createSwapRefund({
            id: "refund_give_1", swapId: proposal.id, owner: maker.pub, nodeId: "node-maker",
            role: "maker", leg: "give", chainId: "bitcoin", txRef: "ee".repeat(32),
            issuedAt: proposal.giveDeadlineMs + 1_000,
        }, makerSign);
        assert.equal((await verifySwapRefund(refundGive, { verifySignature, now: proposal.giveDeadlineMs - 1_000, proposal, acceptance })).ok, false);
        assert.equal((await verifySwapRefund(refundGive, { verifySignature, now: proposal.giveDeadlineMs + 1_000, proposal, acceptance })).ok, true);
        const refundWant = await createSwapRefund({
            id: "refund_want_1", swapId: proposal.id, owner: taker.pub, nodeId: "node-taker",
            role: "taker", leg: "want", chainId: "ethereum", txRef: "0x" + "ff".repeat(32),
            issuedAt: proposal.wantDeadlineMs + 1_000,
        }, takerSign);
        assert.equal((await verifySwapRefund(refundWant, { verifySignature, now: proposal.wantDeadlineMs + 1_000, proposal, acceptance })).ok, true);
        assert.match((await verifySwapRefund(refundWant, { verifySignature, now: proposal.wantDeadlineMs + 1_000, proposal })).error, /requires the verified taker acceptance/);
        const refundState = deriveSwapState({
            proposal, acceptance,
            fundings: [fundGive, fundWant],
            refunds: [refundGive, refundWant],
        }, { now: proposal.wantDeadlineMs + 2_000 });
        assert.equal(refundState.ok, true, refundState.error);
        assert.equal(refundState.status, "refunded");
        const disputed = deriveSwapState({
            proposal, acceptance,
            fundings: [fundGive, fundWant],
            claims: [claimWant],
            refunds: [refundWant],
        }, { now: proposal.wantDeadlineMs + 2_000 });
        assert.equal(disputed.ok, false);
        assert.equal(disputed.status, "disputed");
    });

    await test("cross-chain wrapper derives accounts privately, signs payment requests and broadcasts via explicit RPC adapter", async () => {
        resetCrosschainForTests();
        const published = [];
        const rpcCalls = [];
        setCrosschainTransport({
            publish: async (record) => { published.push(record); return { ok: true }; },
            query: null,
            rpc: async (req) => {
                rpcCalls.push(req);
                if (req.action === "nonce") return { nonce: 3 };
                if (req.action === "fees") return { gasPrice: "1000000000", fee: "1000", feeRate: 2 };
                if (req.action === "broadcast") return { ok: true, txHash: req.params.txHash };
                if (req.action === "utxos") return { utxos: [{ txid: "11".repeat(32), vout: 0, value: "100000" }] };
                if (req.action === "blockhash") return { blockhash: base58Encode(new Uint8Array(32).fill(9)) };
                return { ok: true };
            },
            verifyTx: async () => ({ ok: true }),
            sendFrame: null,
            broadcastFrame: null,
        });
        assert.equal(crosschainChainCatalog().length, 10);

        const btcAccount = configureChainAccount({ chain: "bitcoin", privateKey: KEY1, label: "BTC" });
        assert.equal(btcAccount.address, btcKey1P2WPKH);
        assert.equal(btcAccount.scriptType, "p2wpkh");
        const ethAccount = configureChainAccount({ chain: "ethereum", privateKey: KEY46, label: "ETH" });
        assert.equal(ethAccount.address, ethKey46);
        const solSeed = "22".repeat(32);
        const solAddress = deriveChainAddress({ chain: "solana", privateKey: solSeed });
        const solAccount = configureChainAccount({ chain: "solana", privateKey: solSeed });
        assert.equal(solAccount.address, solAddress);
        assert.equal(hasChainSigningKey("bitcoin"), true);
        assert.equal(getChainAccount("ethereum").address, ethKey46);
        const serialized = JSON.stringify(serializeCrosschainState(S.crosschain));
        assert.equal(serialized.includes(KEY1), false);
        assert.equal(serialized.includes(KEY46), false);
        assert.equal(serialized.includes(solSeed), false);
        assert.equal(serialized.includes("privateKey"), false);
        assert.equal(serialized.includes(btcAccount.address), true);

        const request = await createLocalPaymentRequest({ chain: "bitcoin", amountText: "0.001", memo: "rent" });
        assert.equal(request.amount, "100000");
        assert.equal(request.decimals, 8);
        assert.equal(request.payeeAddress, btcAccount.address);
        assert.equal(published.some((r) => r.kind === "payment-request" && r.id === request.id), true);
        assert.equal((await verifyPaymentRequest(request, { verifySignature: verifyDeviceSignature, now: Date.now() })).ok, true);
        await assert.rejects(() => createLocalPaymentRequest({ chain: "bitcoin", amountText: "0.001", payeeAddress: "bad-address" }), /address|invalid/i);

        // Explicit RPC boundary: calls are forwarded, unsupported actions fail.
        const nonceRes = await chainRpcCall("ethereum", "nonce", { address: ethKey46 });
        assert.equal(nonceRes.nonce, 3);
        assert.equal(rpcCalls[rpcCalls.length - 1].action, "nonce");
        assert.equal(rpcCalls[rpcCalls.length - 1].method, "nonce");
        await assert.rejects(() => chainRpcCall("ethereum", "utxos", {}), /only valid for UTXO/);
        setCrosschainTransport({ rpc: null });
        await assert.rejects(() => chainRpcCall("bitcoin", "fees", {}), /RPC adapter is not configured/);
        await assert.rejects(() => prepareChainPayment({ chain: "ethereum", to: ethAccount.address, amount: 1000n }), /RPC adapter is not configured/);
        setCrosschainTransport({
            rpc: async (req) => {
                rpcCalls.push(req);
                if (req.action === "nonce") return { nonce: 3 };
                if (req.action === "fees") return { gasPrice: "1000000000", fee: "1000", feeRate: 2 };
                if (req.action === "broadcast") return { ok: true, txHash: req.params.txHash };
                if (req.action === "utxos") return { utxos: [{ txid: "11".repeat(32), vout: 0, value: "100000" }] };
                if (req.action === "blockhash") return { blockhash: base58Encode(new Uint8Array(32).fill(9)) };
                return { ok: true };
            },
        });

        const otherEth = deriveChainAddress({ chain: "ethereum", privateKey: KEY2 });
        const evmPayment = await prepareChainPayment({
            chain: "ethereum", to: otherEth, amount: 1_000_000_000_000_000n,
            nonce: 0, gasPrice: 1_000_000_000n, gasLimit: 21000,
        });
        assert.equal(evmPayment.chainId, "ethereum");
        assert.equal(evmPayment.txType, 0);
        assert.equal(evmPayment.from, ethKey46);
        assert.match(evmPayment.rawTransaction, /^0xf8/);
        assert.match(evmPayment.txHash, /^0x[0-9a-f]{64}$/);
        assert.equal((await verifyDeviceSignature(evmPayment.signed.from ? ethKey46 : "", "x", "")), false);
        const bcastEvm = await broadcastChainPayment(evmPayment);
        assert.equal(bcastEvm.ok, true);
        assert.equal(rpcCalls[rpcCalls.length - 1].action, "broadcast");
        assert.equal(rpcCalls[rpcCalls.length - 1].params.rawTransaction, evmPayment.rawTransaction);

        const rpcEvm = await prepareChainPayment({ chain: "ethereum", to: otherEth, amount: 1000n });
        assert.equal(rpcEvm.nonce, "3");
        const tokenPayment = await prepareChainPayment({
            chain: "ethereum", token: ethAccount.address, to: otherEth, amount: 1000n,
            nonce: 1, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gasLimit: 60000,
        });
        assert.equal(tokenPayment.txType, 2);
        assert.match(tokenPayment.signed.data, /^a9059cbb|^0xa9059cbb/);

        const btcOther = deriveChainAddress({ chain: "bitcoin", privateKey: KEY2, scriptType: "p2wpkh" });
        const btcPayment = await prepareChainPayment({
            chain: "bitcoin", to: btcOther, amount: 50_000n, fee: 1_000n,
            utxos: [{ txid: "11".repeat(32), vout: 0, value: 100_000n }],
        });
        assert.equal(btcPayment.family, "utxo");
        assert.equal(btcPayment.change, "49000");
        assert.match(btcPayment.txHash, /^[0-9a-f]{64}$/);
        assert.ok(btcPayment.rawTransaction.length > 100);
        const bcastBtc = await broadcastChainPayment(btcPayment);
        assert.equal(bcastBtc.ok, true);
        const rpcBtc = await prepareChainPayment({ chain: "bitcoin", to: btcOther, amount: 50_000n });
        assert.equal(rpcBtc.amount, "50000");

        const solOther = deriveChainAddress({ chain: "solana", privateKey: "23".repeat(32) });
        const solPayment = await prepareChainPayment({ chain: "solana", to: solOther, amount: 1_000_000n });
        assert.equal(solPayment.family, "solana");
        assert.equal(solPayment.from, solAddress);
        assert.equal(typeof solPayment.rawTransaction, "string");
        assert.equal(base58Decode(solPayment.txHash).length, 64);
        const solBlockhash = base58Encode(new Uint8Array(32).fill(9));
        const solTokenPayment = await prepareChainPayment({
            chain: "solana", token: deriveChainAddress({ chain: "solana", privateKey: "24".repeat(32) }),
            to: solOther, amount: 5000n, recentBlockhash: solBlockhash,
        });
        assert.equal(solTokenPayment.tokenMint.length > 30, true);
        const bcastSol = await broadcastChainPayment(solPayment);
        assert.equal(bcastSol.ok, true);
        assert.equal(rpcCalls[rpcCalls.length - 1].action, "broadcast");
        assert.equal(rpcCalls[rpcCalls.length - 1].params.serializedBase64, solPayment.rawTransaction);

        resetCrosschainForTests();
        const summary = crosschainSummary();
        assert.equal(summary.accounts, 0);
        assert.equal(summary.rpcConfigured, true);
        assert.equal(configureChainAccount({ chain: "bitcoin", privateKey: KEY1 }).address, btcKey1P2WPKH);
        assert.equal(forgetChainAccount("bitcoin"), true);
        assert.equal(getChainAccount("bitcoin"), null);
        assert.equal(hasChainSigningKey("bitcoin"), false);
        setCrosschainTransport({ publish: null, query: null, rpc: null, verifyTx: null });
    });

    await test("cross-chain wrapper runs a non-custodial maker/taker swap with signed peer frames and state derivation", async () => {
        resetCrosschainForTests();
        const published = [];
        const queryRecords = [];
        setCrosschainTransport({
            publish: async (record) => { published.push(record); return { ok: true }; },
            query: async () => ({ ok: true, records: queryRecords }),
            rpc: null,
            verifyTx: async () => ({ ok: true }),
            sendFrame: null,
            broadcastFrame: null,
        });
        configureChainAccount({ chain: "bitcoin", privateKey: KEY1 });
        configureChainAccount({ chain: "ethereum", privateKey: KEY46 });
        const peer = await p256Keypair();
        const peerSign = (msg) => signP256(peer.key, msg);
        const btcPeer = deriveChainAddress({ chain: "bitcoin", privateKey: KEY2, scriptType: "p2wpkh" });
        const ethPeer = deriveChainAddress({ chain: "ethereum", privateKey: KEY2 });

        const proposal = await createLocalSwapProposal({
            give: { chain: "bitcoin", amountText: "0.001" },
            want: { chain: "ethereum", amountText: "0.02" },
        });
        assert.ok(proposal.expiresAt > proposal.wantDeadlineMs);
        assert.match(proposal.hashLock, /^[0-9a-f]{64}$/);
        assert.equal(published.some((r) => r.kind === "swap-proposal" && r.id === proposal.id), true);
        assert.equal(getSwapPreimage(proposal.id).length, 64);
        assert.equal((await getSwapState(proposal.id)).status, "proposed");

        const acceptance = await createSwapAcceptance({
            id: "accept_peer_1", proposal, owner: peer.pub, nodeId: "node-peer",
            takerGivePayoutAddress: btcPeer, takerWantRefundAddress: ethPeer,
            issuedAt: Date.now(),
        }, peerSign);
        const accepted = await handleCrosschainPeerFrame({ frame: acceptance });
        assert.equal(accepted.ok, true, accepted.error);
        assert.equal((await getSwapState(proposal.id)).status, "accepted");

        const fundGive = await createLocalSwapFunding({
            proposalId: proposal.id, role: "maker", txRef: "aa".repeat(32),
            address: proposal.makerGiveRefundAddress, outputIndex: 0,
        });
        assert.equal(fundGive.leg, "give");
        assert.equal(fundGive.owner, ensureCrosschainState().owner);
        assert.equal((await getSwapState(proposal.id)).status, "funded-give");

        const peerFundWant = await createSwapFunding({
            id: "fund_peer_want_1", swapId: proposal.id, owner: peer.pub, nodeId: "node-peer",
            role: "taker", leg: "want", chainId: "ethereum", asset: proposal.want.asset,
            amount: proposal.want.amount, decimals: proposal.want.decimals,
            txRef: "0x" + "bb".repeat(32), address: ethPeer, issuedAt: Date.now(),
        }, peerSign);
        const funded = await handleCrosschainPeerFrame({ frame: peerFundWant });
        assert.equal(funded.ok, true, funded.error);
        const fundedState = await getSwapState(proposal.id);
        assert.equal(fundedState.ok, true, fundedState.error);
        assert.equal(fundedState.status, "funded");
        assert.equal(fundedState.makerCanClaim, true);

        const claimWant = await createLocalSwapClaim({
            proposalId: proposal.id, role: "maker", txRef: "0x" + "cc".repeat(32),
        });
        assert.equal(claimWant.leg, "want");
        assert.equal(claimWant.preimage, getSwapPreimage(proposal.id));
        const claimedState = await getSwapState(proposal.id);
        assert.equal(claimedState.ok, true, claimedState.error);
        assert.equal(claimedState.status, "claimed");
        assert.equal(claimedState.wantClaimed, true);
        assert.equal(claimedState.takerCanClaim, true);

        const peerClaimGive = await createSwapClaim({
            id: "claim_peer_give_1", swapId: proposal.id, owner: peer.pub, nodeId: "node-peer",
            role: "taker", leg: "give", chainId: "bitcoin", txRef: "dd".repeat(32),
            preimage: claimWant.preimage, issuedAt: Date.now(),
        }, peerSign);
        const claimedGive = await handleCrosschainPeerFrame({ frame: peerClaimGive });
        assert.equal(claimedGive.ok, true, claimedGive.error);
        const complete = await getSwapState(proposal.id);
        assert.equal(complete.ok, true, complete.error);
        assert.equal(complete.status, "completed");
        assert.equal(complete.giveClaimed, true);
        assert.equal(complete.wantClaimed, true);
        assert.equal(getSwapBundle(proposal.id).claims.length, 2);
        assert.equal(published.some((r) => r.kind === "swap-claim" && r.id === claimWant.id), true);

        const tamperedPeer = { ...peerFundWant, id: "fund_peer_bad_1", txRef: "0x" + "99".repeat(32) };
        const rejectedPeer = await handleCrosschainPeerFrame({ frame: tamperedPeer });
        assert.equal(rejectedPeer.ok, false);
        assert.match(rejectedPeer.error, /signature is invalid/);

        const peerRequest = await createPaymentRequest({
            id: "pay_peer_1", owner: peer.pub, nodeId: "node-peer", chainId: "ethereum",
            asset: nativeAsset("ethereum"), amount: "1000000000000000", decimals: 18,
            payeeAddress: ethPeer, issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
        }, peerSign);
        const badRequest = { ...peerRequest, id: "pay_peer_bad", amount: "9" };
        queryRecords.push(peerRequest, badRequest, proposal);
        const refreshed = await refreshCrosschainRecords({ limit: 10 });
        assert.equal(refreshed.ok, true);
        assert.equal(refreshed.accepted, 1);
        assert.equal(ensureCrosschainState().peerPaymentRequests.length, 1);
        assert.equal(ensureCrosschainState().peerPaymentRequests[0].id, peerRequest.id);
        assert.equal(crosschainSummary().signingChains >= 2, true);
        resetCrosschainForTests();
        setCrosschainTransport({ publish: null, query: null, rpc: null, verifyTx: null });
        assert.equal(crosschainSummary().accounts, 0);
    });

    await test("cross-chain modules, store, App, transport, gateway and Exchange UI are wired", () => {
        const chainsSrc = readSource("console/src/lib/crosschain-chains.js");
        const utxoSrc = readSource("console/src/lib/crosschain-utxo.js");
        const evmSrc = readSource("console/src/lib/crosschain-evm.js");
        const solSrc = readSource("console/src/lib/crosschain-solana.js");
        const coreSrc = readSource("console/src/lib/crosschain-core.js");
        const wrapperSrc = readSource("console/src/lib/crosschain.js");
        const storeSrc = readSource("console/src/lib/store.js");
        const torSrc = readSource("console/src/lib/tor-mesh.js");
        const gatewaySrc = readSource("mesh-gateway/gateway.mjs");
        const appSrc = readSource("console/src/App.jsx");
        const viewSrc = readSource("console/src/views/Exchange.jsx");
        const readme = readSource("README.md");

        assert.match(chainsSrc, /export const CHAINS/);
        assert.match(chainsSrc, /export const CHAIN_RPC_ACTIONS/);
        assert.match(chainsSrc, /export function deriveChainAddress/);
        assert.match(chainsSrc, /export function chainRpcAction/);
        assert.match(chainsSrc, /export function chainTimelock/);
        assert.match(chainsSrc, /eip55Checksum/);
        assert.match(chainsSrc, /bech32/);
        assert.match(chainsSrc, /base58Check/);
        assert.notMatch?.(chainsSrc, /node:/);
        assert.equal(/from\s+["']node:/.test(chainsSrc), false);

        assert.match(utxoSrc, /export function bitcoinSighashSegwitV0/);
        assert.match(utxoSrc, /export function bitcoinSighashLegacy/);
        assert.match(utxoSrc, /export function signBitcoinInput/);
        assert.match(utxoSrc, /export function bitcoinHtlcScript/);
        assert.match(utxoSrc, /OP_CHECKLOCKTIMEVERIFY/);
        assert.match(evmSrc, /export function rlpEncode/);
        assert.match(evmSrc, /export function signEthereumTransaction/);
        assert.match(evmSrc, /export function buildEvmHtlcCall/);
        assert.match(evmSrc, /export function buildEvmTokenTransfer/);
        assert.match(solSrc, /export function buildSolanaTransfer/);
        assert.match(solSrc, /export function buildSolanaSplTransfer/);
        assert.match(solSrc, /export function solanaPdaAddress/);
        assert.match(solSrc, /SOLANA_ESCROW_NOTE/);
        assert.match(coreSrc, /export async function createPaymentRequest/);
        assert.match(coreSrc, /export async function verifyPaymentRequest/);
        assert.match(coreSrc, /export async function createSwapProposal/);
        assert.match(coreSrc, /export async function verifySwapBundle/);
        assert.match(coreSrc, /export function deriveSwapState/);
        assert.match(coreSrc, /CROSSCHAIN_RECORD_PREFIXES/);
        assert.equal(/from\s+["']node:/.test(coreSrc), false);

        assert.match(wrapperSrc, /export function setCrosschainTransport/);
        assert.match(wrapperSrc, /export function configureChainAccount/);
        assert.match(wrapperSrc, /export async function chainRpcCall/);
        assert.match(wrapperSrc, /export async function prepareChainPayment/);
        assert.match(wrapperSrc, /export async function createLocalSwapProposal/);
        assert.match(wrapperSrc, /export async function handleCrosschainPeerFrame/);
        assert.match(wrapperSrc, /export async function initCrosschain/);
        assert.match(wrapperSrc, /export async function broadcastChainPayment/);
        assert.equal(/from\s+["']node:/.test(wrapperSrc), false);

        assert.match(storeSrc, /crosschain: emptyCrosschainState\(\)/);
        assert.match(storeSrc, /export function serializeCrosschainState/);
        assert.match(storeSrc, /export function hydrateCrosschainState/);
        assert.match(storeSrc, /crosschain: serializeCrosschainState\(S\.crosschain\)/);
        assert.match(storeSrc, /S\.crosschain = hydrateCrosschainState\(data\.crosschain\)/);

        assert.match(torSrc, /setCrosschainTransport/);
        assert.match(torSrc, /handleCrosschainPeerFrame/);
        assert.match(torSrc, /type: "crosschain-publish"/);
        assert.match(torSrc, /type: "crosschain-query"/);

        assert.match(gatewaySrc, /async function handleCrosschainMessage/);
        assert.match(gatewaySrc, /msg\.type === "crosschain-publish"/);
        assert.match(gatewaySrc, /msg\.type === "crosschain-query"/);
        assert.match(gatewaySrc, /const crosschainRecords = \{/);
        assert.match(gatewaySrc, /type: "crosschain-query-response"/);
        assert.match(gatewaySrc, /msg\.type === "crosschain-publish" \|\| msg\.type === "crosschain-query"/);

        assert.match(appSrc, /initCrosschain/);
        assert.match(viewSrc, /tab\(\) === "crosschain"/);
        assert.match(viewSrc, /Cross-chain payments and non-custodial HTLC swaps/);
        assert.match(viewSrc, /Configure local chain account/);
        assert.match(viewSrc, /Signed cross-chain payment request/);
        assert.match(viewSrc, /Signed HTLC swap proposal/);
        assert.match(viewSrc, /Swap evidence: funding, claim and refund records/);
        assert.match(viewSrc, /Test RPC boundary/);

        assert.match(readme, /marketplace/i);
        assert.match(readme, /browser-native/i);
        assert.match(readme, /WebGPU/);
        assert.match(readme, /attestation/i);
        assert.match(readme, /cross-chain/i);
        assert.match(readme, /Bitcoin/);
        assert.match(readme, /UTXO/);
        assert.match(readme, /Ethereum/);
        assert.match(readme, /Solana/);
        assert.match(readme, /HTLC/);
        assert.match(readme, /RPC/);
    });
}
