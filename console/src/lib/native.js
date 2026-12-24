/* Optional Android WebView native bridge.
 *
 * The native shell injects `window.LensLiteAndroidRaw` and calls back through
 * `window.__lensliteNativeResolve(id, payloadJson)`. Everything here degrades
 * to a no-op/browser fallback when the bridge is absent, so the same console
 * bundle runs in desktop browsers and in the Android app. */
export const NATIVE_DEVICE_KEY = "native:android-keystore-v1";
const pending = new Map();
let seq = 0;

export function nativeRaw() {
    return typeof window !== "undefined" && window.LensLiteAndroidRaw ? window.LensLiteAndroidRaw : null;
}
export function nativeAvailable() {
    return !!nativeRaw();
}
export function nativeDeviceIdentitySupported() {
    const raw = nativeRaw();
    return !!(raw && typeof raw.identity === "function");
}
export function nativeSupports(method) {
    const raw = nativeRaw();
    return !!(raw && typeof raw[method] === "function");
}
function installDispatcher() {
    if (typeof window === "undefined")
        return;
    if (window.__lensliteNativeResolve)
        return;
    window.__lensliteNativeResolve = (id, payload) => {
        const entry = pending.get(String(id));
        if (!entry)
            return;
        pending.delete(String(id));
        clearTimeout(entry.timer);
        let data = payload;
        if (typeof payload === "string") {
            try {
                data = JSON.parse(payload);
            }
            catch {
                data = { ok: false, error: payload };
            }
        }
        if (!data || typeof data !== "object")
            data = { ok: false, error: "native bridge returned an invalid payload" };
        entry.resolve(data);
    };
}
installDispatcher();
export function nativeCall(method, args = {}, timeoutMs = 120000) {
    installDispatcher();
    const raw = nativeRaw();
    if (!raw || typeof raw[method] !== "function")
        return Promise.resolve({ ok: false, error: "native bridge method unavailable: " + method });
    return new Promise((resolve) => {
        const id = "n" + (++seq) + "_" + Math.random().toString(36).slice(2, 8);
        const timer = setTimeout(() => {
            pending.delete(id);
            resolve({ ok: false, error: "native bridge timed out: " + method });
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        try {
            raw[method](id, JSON.stringify(args || {}));
        }
        catch (e) {
            pending.delete(id);
            clearTimeout(timer);
            resolve({ ok: false, error: e && e.message ? e.message : String(e) });
        }
    });
}
export async function nativeDeviceIdentity() {
    if (!nativeDeviceIdentitySupported())
        return { ok: false, error: "native identity unavailable" };
    return await nativeCall("identity", {});
}
export async function nativeRenameDevice(name) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("setDeviceName", { name: String(name || "") });
}
export async function nativeSign(message) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("sign", { message: String(message || "") }, 60000);
}
export async function nativeBiometricStatus() {
    if (!nativeAvailable())
        return { ok: false, available: false, error: "native bridge unavailable" };
    return await nativeCall("biometricStatus", {});
}
export async function nativeAuthenticate(reason) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("authenticate", { reason: String(reason || "confirm this action") }, 180000);
}
export async function nativeShare(payload) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("share", payload || {});
}
export async function nativeCopyText(text) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("copyText", { text: String(text || "") });
}
export async function nativeSaveFile(name, mime, bytes) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    return await nativeCall("saveFile", { name: String(name || "download.bin"), mime: String(mime || "application/octet-stream"), data: bytesToBase64(u8) }, 180000);
}
export async function nativePickFile(mimeTypes = []) {
    if (!nativeAvailable())
        return { ok: false, error: "native bridge unavailable" };
    return await nativeCall("pickFile", { mimeTypes }, 180000);
}
const NATIVE_STORAGE_METHODS = [
    "storageStatus",
    "storageChooseRoot",
    "storageForgetRoot",
    "storageWriteChunk",
    "storageReadChunk",
    "storageStatObject",
    "storageDeleteObject",
    "storageListObjects",
];
export function nativeStorageSupported() {
    return NATIVE_STORAGE_METHODS.every((method) => nativeSupports(method));
}
function nativeStorageUnavailable() {
    return { ok: false, error: "native storage bridge unavailable" };
}
export async function nativeStorageStatus() {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageStatus", {}, 60000);
}
export async function nativeStorageChooseRoot() {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageChooseRoot", {}, 180000);
}
export async function nativeStorageForgetRoot(rootId) {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageForgetRoot", { rootId: String(rootId || "") }, 30000);
}
export async function nativeStorageWriteChunk(rootId, key, offset, bytes) {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    return await nativeCall("storageWriteChunk", {
        rootId: String(rootId || "app"),
        key: String(key || ""),
        offset: Number(offset) || 0,
        data: bytesToBase64(u8),
    }, 120000);
}
export async function nativeStorageReadChunk(rootId, key, offset, length = 256 * 1024) {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    const res = await nativeCall("storageReadChunk", {
        rootId: String(rootId || "app"),
        key: String(key || ""),
        offset: Number(offset) || 0,
        length: Math.max(1, Number(length) || 256 * 1024),
    }, 120000);
    if (res && res.ok && typeof res.data === "string")
        return { ...res, data: base64ToBytes(res.data) };
    return res;
}
export async function nativeStorageStatObject(rootId, key) {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageStatObject", { rootId: String(rootId || "app"), key: String(key || "") }, 60000);
}
export async function nativeStorageDeleteObject(rootId, key) {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageDeleteObject", { rootId: String(rootId || "app"), key: String(key || "") }, 60000);
}
export async function nativeStorageListObjects(rootId, prefix = "") {
    if (!nativeStorageSupported())
        return nativeStorageUnavailable();
    return await nativeCall("storageListObjects", { rootId: String(rootId || "app"), prefix: String(prefix || "") }, 60000);
}
export function bytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step)
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    return btoa(bin);
}
export function base64ToBytes(b64) {
    const bin = atob(String(b64 || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
