/* End-to-end encryption for peer frames relayed by the mesh gateway.
 *
 * The gateway only forwards opaque envelopes; it never sees chat text or
 * attachments. Every message uses a fresh ephemeral P-256 ECDH key and
 * AES-128/256-GCM with keys derived through HKDF. The static recipient key is
 * published in contact cards and never leaves its device.
 *
 * This module is intentionally free of browser-only imports so the host
 * browser module can share the exact same wire format.
 */
import { hostRandomBytes } from "./host-entropy";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toB64url(input) {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (typeof Buffer !== "undefined" && typeof btoa === "undefined") {
        return Buffer.from(u8).toString("base64url");
    }
    let bin = "";
    for (let i = 0; i < u8.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromB64url(value) {
    const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    if (typeof Buffer !== "undefined" && typeof atob === "undefined") {
        const b = Buffer.from(s + pad, "base64");
        return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
export function peerEnvelopeInfo(from, to) {
    return "lenslite-peer-v1|" + String(from || "") + "|" + String(to || "");
}
/** Generate a P-256 ECDH keypair suitable for at-rest persistence. */
export async function generateE2eKey() {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    return { publicKeyB64: toB64url(publicRaw), privateKey: pair.privateKey, privateJwk };
}
export async function importE2ePrivateKey(privateJwk) {
    return await crypto.subtle.importKey(
        "jwk",
        { ...privateJwk, kty: "EC", crv: "P-256" },
        { name: "ECDH", namedCurve: "P-256" },
        false,
        ["deriveBits"]
    );
}
async function deriveKey(privateKey, peerPublicB64, info) {
    const raw = fromB64url(peerPublicB64);
    if (raw.length !== 65 || raw[0] !== 4)
        throw new Error("Invalid P-256 encryption public key");
    const peerKey = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256));
    const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const keyBits = new Uint8Array(await crypto.subtle.deriveBits({
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: textEncoder.encode(info),
    }, hkdf, 256));
    return await crypto.subtle.importKey("raw", keyBits, "AES-GCM", false, ["encrypt", "decrypt"]);
}
/** Encrypt a JSON-serialisable frame for one recipient. */
export async function encryptPeerPayload(recipientPubB64, payload, from, to) {
    const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const epk = toB64url(new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey)));
    const info = peerEnvelopeInfo(from, to);
    const key = await deriveKey(ephemeral.privateKey, recipientPubB64, info);
    const iv = hostRandomBytes(12);
    const plain = textEncoder.encode(JSON.stringify(payload));
    const ct = new Uint8Array(await crypto.subtle.encrypt({
        name: "AES-GCM",
        iv,
        additionalData: textEncoder.encode(info),
    }, key, plain));
    return { v: 1, alg: "P256-HKDF-AESGCM", epk, iv: toB64url(iv), ct: toB64url(ct) };
}
/** Decrypt an envelope from a known sender (outer authenticated node id). */
export async function decryptPeerEnvelope(privateKey, envelope, from, to) {
    if (!envelope || typeof envelope !== "object" || envelope.v !== 1 || envelope.alg !== "P256-HKDF-AESGCM")
        throw new Error("Unsupported peer envelope");
    if (!envelope.epk || !envelope.iv || !envelope.ct)
        throw new Error("Malformed peer envelope");
    const info = peerEnvelopeInfo(from, to);
    // Import the ephemeral public key as a raw ECDH key and derive with our static private key.
    const raw = fromB64url(envelope.epk);
    if (raw.length !== 65 || raw[0] !== 4)
        throw new Error("Malformed peer ephemeral key");
    const epkKey = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: epkKey }, privateKey, 256));
    const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const keyBits = new Uint8Array(await crypto.subtle.deriveBits({
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: textEncoder.encode(info),
    }, hkdf, 256));
    const key = await crypto.subtle.importKey("raw", keyBits, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({
        name: "AES-GCM",
        iv: fromB64url(envelope.iv),
        additionalData: textEncoder.encode(info),
    }, key, fromB64url(envelope.ct));
    return JSON.parse(textDecoder.decode(plain));
}
