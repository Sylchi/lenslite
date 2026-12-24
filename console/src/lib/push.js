/* Browser-side Web Push primitives for the Vision device doorbell.
 *
 * Web Push is only a doorbell: a peer encrypts a tiny signal for the receiving
 * browser's push subscription (RFC 8291, aes128gcm) and POSTs it directly to
 * the browser's push service endpoint with VAPID authorization headers. No
 * Worker, proxy or server stores keys, subscriptions or cluster state, and no
 * plaintext leaves the browser in the encrypted payload. Push services differ
 * in CORS support; when direct delivery is blocked the console falls back to
 * the copy/paste or mesh-relay join path.
 */
import { NATIVE_DEVICE_KEY, nativeSign } from "./native";
import { hostRandomBytes } from "./host-entropy";
export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();
export function toB64url(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = "";
    for (let i = 0; i < u8.length; i++)
        bin += String.fromCharCode(u8[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromB64url(value) {
    const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
export function concatBytes(...chunks) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.length;
    }
    return out;
}
/** @param {number} n @returns {Uint8Array} */
export function randomBytes(n) {
    return hostRandomBytes(n);
}
export function randomId(prefix = "id", bytes = 12) {
    return prefix + "_" + toB64url(randomBytes(bytes));
}
export async function generateDeviceKey() {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]));
    // The public half is always exportable; the private half can never leave WebCrypto.
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return { privateKey: pair.privateKey, publicKeyB64: toB64url(raw) };
}
export async function importVerifyKey(publicKeyB64) {
    const raw = fromB64url(publicKeyB64);
    if (raw.length !== 65 || raw[0] !== 4)
        throw new Error("invalid P-256 public key");
    return crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}
export async function signWithDeviceKey(privateKey, message) {
    if (privateKey === NATIVE_DEVICE_KEY) {
        const text = typeof message === "string" ? message : textDecoder.decode(message);
        const res = await nativeSign(text);
        if (!res || !res.ok || !res.sig)
            throw new Error((res && res.error) || "Android Keystore signing failed");
        if (fromB64url(res.sig).length !== 64)
            throw new Error("Android Keystore returned a malformed P-256 signature");
        return res.sig;
    }
    const data = typeof message === "string" ? textEncoder.encode(message) : message;
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data);
    return toB64url(new Uint8Array(sig));
}
export async function verifyDeviceSignature(publicKeyB64, message, signatureB64) {
    try {
        const key = await importVerifyKey(publicKeyB64);
        const data = typeof message === "string" ? textEncoder.encode(message) : message;
        const sig = fromB64url(signatureB64);
        if (sig.length !== 64)
            return false;
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data);
    }
    catch {
        return false;
    }
}
export async function sha256Hex(bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function generateVapidKey() {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    return { publicKey: toB64url(publicRaw), privateJwk };
}
export async function signVapidJwt(vapid, endpoint, nowMs = Date.now()) {
    const aud = new URL(endpoint).origin;
    const nowSec = Math.floor(nowMs / 1000);
    const header = { typ: "JWT", alg: "ES256" };
    const claims = { aud, exp: nowSec + 12 * 3600, sub: "mailto:lenslite@localhost" };
    const unsigned = toB64url(textEncoder.encode(JSON.stringify(header))) + "." + toB64url(textEncoder.encode(JSON.stringify(claims)));
    const key = await crypto.subtle.importKey("jwk", { ...vapid.privateJwk, kty: "EC", crv: "P-256" }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, textEncoder.encode(unsigned)));
    return unsigned + "." + toB64url(sig);
}
export const MAX_PUSH_PLAINTEXT = 3600;
export async function encryptPushPayload(subscription, plaintext) {
    if (!plaintext.length || plaintext.length > MAX_PUSH_PLAINTEXT)
        throw new Error("Push payload is outside the allowed size");
    const uaPublic = fromB64url(subscription.keys.p256dh);
    if (uaPublic.length !== 65 || uaPublic[0] !== 4)
        throw new Error("Invalid p256dh subscription key");
    const authSecret = fromB64url(subscription.keys.auth);
    if (authSecret.length !== 16)
        throw new Error("Invalid push auth secret");
    const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
    const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, ephemeral.privateKey, 256));
    const sharedKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const ikm = new Uint8Array(await crypto.subtle.deriveBits({
        name: "HKDF",
        hash: "SHA-256",
        salt: authSecret,
        info: concatBytes(textEncoder.encode("WebPush: info\0"), uaPublic, asPublic),
    }, sharedKey, 256));
    const salt = randomBytes(16);
    const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const cek = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: textEncoder.encode("Content-Encoding: aes128gcm\0") }, ikmKey, 128));
    const nonce = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: textEncoder.encode("Content-Encoding: nonce\0") }, ikmKey, 96));
    const recordSize = 4096;
    const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
    // RFC 8291: final record delimiter 0x02, padded with zeros to fill one record.
    const padded = new Uint8Array(plaintext.length + 1);
    padded.set(plaintext, 0);
    padded[plaintext.length] = 0x02;
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, padded));
    const header = new Uint8Array(21 + 65);
    header.set(salt, 0);
    new DataView(header.buffer).setUint32(16, recordSize, false);
    header[20] = 65;
    header.set(asPublic, 21);
    return concatBytes(header, ciphertext);
}
/* ============================================================
   Signal compression (deflate-raw) for compact doorbell payloads
   ============================================================ */
async function streamThrough(data, transform) {
    const Ctor = globalThis.CompressionStream;
    const Dtor = globalThis.DecompressionStream;
    const stream = transform === "deflate" ? new Ctor("deflate-raw") : new Dtor("deflate-raw");
    const writer = stream.writable.getWriter();
    void writer.write(data);
    void writer.close();
    const chunks = [];
    const reader = stream.readable.getReader();
    for (;;) {
        const { value, done } = await reader.read();
        if (done)
            break;
        if (value)
            chunks.push(value);
    }
    return concatBytes(...chunks);
}
export async function deflateB64(text) {
    return toB64url(await streamThrough(textEncoder.encode(text), "deflate"));
}
export async function inflateB64(data) {
    return textDecoder.decode(await streamThrough(fromB64url(data), "inflate"));
}
/* ============================================================
   Direct delivery to the browser's push service endpoint
   ============================================================ */
export const PUSH_HOST_SUFFIXES = Object.freeze([
    "fcm.googleapis.com",
    "android.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
]);
export function allowedPushEndpoint(endpoint) {
    try {
        const url = new URL(endpoint);
        if (url.protocol !== "https:") return false;
        if (url.username || url.password) return false;
        if (url.port && url.port !== "443") return false;
        const host = url.hostname.toLowerCase().replace(/\.$/, "");
        return PUSH_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith("." + suffix));
    }
    catch {
        return false;
    }
}
export async function deliverPush(capability, signal, opts = {}) {
    if (!capability || !capability.endpoint || !capability.keys || !capability.vapid)
        return { ok: false, code: "no_capability", error: "recipient has no push capability" };
    const endpoint = String(capability.endpoint);
    if (!allowedPushEndpoint(endpoint)) {
        let host = "";
        try { host = new URL(endpoint).hostname; } catch { /* invalid endpoint */ }
        return {
            ok: false,
            code: "unsupported_push_host",
            error: "Push endpoint host " + (host || "(invalid)") + " is not supported for direct browser delivery; use browser-local notifications or the copy/paste fallback",
        };
    }
    const envelope = { t: "lenslite", v: 1, id: randomId("push", 8), sentAt: Date.now(), signal };
    const plain = textEncoder.encode(JSON.stringify(envelope));
    if (plain.length > MAX_PUSH_PLAINTEXT)
        return { ok: false, code: "payload_too_large", error: "signal too large for one push (" + plain.length + " bytes)" };
    let encrypted;
    let jwt;
    try {
        encrypted = await encryptPushPayload({ endpoint, keys: capability.keys }, plain);
        jwt = await signVapidJwt(capability.vapid, endpoint);
    }
    catch (e) {
        return { ok: false, code: "encrypt_failed", error: e && e.message ? e.message : String(e) };
    }
    const ttlRaw = parseInt(opts.ttl ?? 600, 10);
    const ttl = Math.max(0, Math.min(2419200, Number.isFinite(ttlRaw) ? ttlRaw : 600));
    const urgency = ["very-low", "low", "normal", "high"].includes(opts.urgency) ? opts.urgency : "normal";
    let res;
    try {
        res = await fetch(endpoint, {
            method: "POST",
            headers: {
                authorization: "vapid t=" + jwt + ", k=" + capability.vapid.publicKey,
                "content-encoding": "aes128gcm",
                "content-type": "application/octet-stream",
                ttl: String(ttl),
                urgency,
            },
            body: encrypted,
            mode: "cors",
            cache: "no-store",
            credentials: "omit",
        });
    }
    catch (e) {
        const detail = e && e.message ? e.message : String(e);
        let host = "";
        try { host = new URL(endpoint).hostname; } catch { /* ignore */ }
        return {
            ok: false,
            code: "push_delivery_blocked",
            error: "Direct push delivery to " + (host || endpoint) + " failed (network error or missing CORS on the push service): " + detail + ". Use browser-local notifications or the copy/paste fallback",
        };
    }
    try { await res.text(); } catch { /* drain or ignore unreadable body */ }
    if (res.status === 200 || res.status === 201 || res.status === 202)
        return { ok: true, status: res.status, bytes: encrypted.length };
    return { ok: false, code: "push_rejected", status: res.status, error: "Push service rejected the message (" + res.status + ")" };
}
/* ============================================================
   Service worker registration + push subscription
   ============================================================ */
export function appBaseUrl() {
    try {
        return (import.meta.env && import.meta.env.BASE_URL) || "/";
    }
    catch {
        return "/";
    }
}
export async function registerServiceWorker() {
    if (!("serviceWorker" in navigator))
        return null;
    try {
        const base = appBaseUrl();
        const reg = await navigator.serviceWorker.register(base + "sw.js", { scope: base });
        return reg;
    }
    catch {
        return null;
    }
}
/** On static hosts without COOP/COEP headers, let sw.js add them and reload once. */
export async function ensureCrossOriginIsolation() {
    if (typeof window === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator))
        return;
    if (window.crossOriginIsolated)
        return;
    try {
        const reg = await registerServiceWorker();
        if (!reg)
            return;
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 1500);
                navigator.serviceWorker.addEventListener("controllerchange", () => {
                    clearTimeout(timer);
                    resolve();
                }, { once: true });
            });
        }
        if (window.crossOriginIsolated || !navigator.serviceWorker.controller)
            return;
        if (sessionStorage.getItem("lenslite.coi-reload") === "1")
            return;
        sessionStorage.setItem("lenslite.coi-reload", "1");
        location.reload();
    }
    catch {
        /* cross-origin isolation unavailable */
    }
}
export async function ensurePushSubscription(vapidPublicB64) {
    if (!("serviceWorker" in navigator) || !("PushManager" in window))
        return { error: "This browser does not expose Web Push" };
    if (!("Notification" in window))
        return { error: "This browser does not expose notifications" };
    try {
        if (Notification.permission === "default") {
            const permission = await Notification.requestPermission();
            if (permission !== "granted")
                return { error: "Notification permission was not granted" };
        }
        if (Notification.permission !== "granted")
            return { error: "Notification permission is " + Notification.permission };
        const reg = await registerServiceWorker();
        if (!reg)
            return { error: "Service worker registration failed (is sw.js reachable?)" };
        await navigator.serviceWorker.ready;
        const appServerKey = fromB64url(vapidPublicB64);
        let sub = await reg.pushManager.getSubscription();
        if (sub) {
            const existingKey = sub.options.applicationServerKey;
            if (existingKey) {
                const raw = new Uint8Array(existingKey);
                const same = raw.length === appServerKey.length && raw.every((b, i) => b === appServerKey[i]);
                if (!same) {
                    await sub.unsubscribe().catch(() => { });
                    sub = null;
                }
            }
        }
        if (!sub) {
            sub = await reg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: appServerKey,
            });
        }
        const json = sub.toJSON();
        if (!json.keys || !json.keys.p256dh || !json.keys.auth)
            return { error: "Push subscription did not include encryption keys" };
        return {
            capability: {
                endpoint: json.endpoint,
                keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
                vapid: { publicKey: vapidPublicB64, privateJwk: {} },
                expiresAt: json.expirationTime ?? null,
            },
        };
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        return { error: "Push subscribe failed: " + msg };
    }
}
/* ============================================================
   Service worker push inbox (IndexedDB shared with /sw.js)
   ============================================================ */
const PUSH_DB = "lenslite-push";
const PUSH_STORE = "inbox";
function openInboxDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(PUSH_DB, 1);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(PUSH_STORE))
                req.result.createObjectStore(PUSH_STORE, { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
export async function pushInboxAll() {
    try {
        const db = await openInboxDb();
        const list = await new Promise((resolve, reject) => {
            const tx = db.transaction(PUSH_STORE, "readonly");
            const req = tx.objectStore(PUSH_STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
        db.close();
        return list.sort((a, b) => (a.receivedAt || 0) - (b.receivedAt || 0));
    }
    catch {
        return [];
    }
}
export async function pushInboxDelete(id) {
    try {
        const db = await openInboxDb();
        await new Promise((resolve) => {
            const tx = db.transaction(PUSH_STORE, "readwrite");
            tx.objectStore(PUSH_STORE).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
        db.close();
    }
    catch {
        /* ignore */
    }
}
export async function pushInboxClear() {
    try {
        const db = await openInboxDb();
        await new Promise((resolve) => {
            const tx = db.transaction(PUSH_STORE, "readwrite");
            tx.objectStore(PUSH_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
        db.close();
    }
    catch {
        /* ignore */
    }
}
