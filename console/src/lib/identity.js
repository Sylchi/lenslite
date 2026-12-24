/* Fixed device identity: a non-extractable ECDSA P-256 key kept in IndexedDB.
 * The private key can only be used through WebCrypto sign(); it is never
 * exported, serialized into cluster state or shared with peers. Only the
 * public point and the stable device id travel in invites and handshakes. */
import { S, save, idbGet, idbPut } from "./store";
import { generateDeviceKey, generateVapidKey, randomId } from "./push";
import { generateE2eKey, importE2ePrivateKey } from "./e2e";
import { NATIVE_DEVICE_KEY, nativeDeviceIdentitySupported, nativeDeviceIdentity, nativeRenameDevice } from "./native";
let identityPromise = null;
let vapidPromise = null;
function kvGet(key) {
    return idbGet("device", key);
}
async function kvPut(key, value) {
    await idbPut("device", value, key);
}
function guessDeviceName() {
    const ua = navigator.userAgent || "";
    const brand = /Brave/i.test(navigator.brave ? "Brave" : "") ? "Brave" : /Firefox/i.test(ua) ? "Firefox" : /Edg/i.test(ua) ? "Edge" : /Chrome/i.test(ua) ? "Chrome" : /Safari/i.test(ua) ? "Safari" : "Browser";
    const os = /Mac/i.test(ua) ? "macOS" : /Win/i.test(ua) ? "Windows" : /Android/i.test(ua) ? "Android" : /Linux/i.test(ua) ? "Linux" : "device";
    return brand + " on " + os;
}
/** Load (or create once) the browser's fixed device identity. */
export function getOrCreateIdentity() {
    if (identityPromise)
        return identityPromise;
    identityPromise = (async () => {
        let rec = null;
        try {
            rec = await kvGet("identity");
        }
        catch {
            rec = null;
        }
        let changed = false;
        const native = nativeDeviceIdentitySupported() ? await nativeDeviceIdentity().catch(() => null) : null;
        if (native && native.ok && native.id && native.pub) {
            const sameNative = !!(rec && rec.nativeKey && rec.id === native.id && rec.pub === native.pub);
            if (!sameNative) {
                // The Android Keystore key is the fixed device identity. If an
                // older browser-only WebCrypto identity existed in this WebView,
                // it cannot be migrated (the private key is non-exportable), so
                // adopt the native identity with a fresh E2E key.
                const e2e = await generateE2eKey();
                rec = {
                    id: native.id,
                    name: (rec && rec.name) || native.name || "Android device",
                    pub: native.pub,
                    key: NATIVE_DEVICE_KEY,
                    nativeKey: true,
                    e2ePub: e2e.publicKeyB64,
                    e2ePrivateJwk: e2e.privateJwk,
                    createdAt: Date.now(),
                    platform: native.platform || "Android",
                    fpUserId: rec?.fpUserId || "",
                    fpTemplateId: rec?.fpTemplateId || "",
                    fpVerifiedAt: rec?.fpVerifiedAt || 0,
                };
                changed = true;
            }
            else {
                rec = { ...rec, key: NATIVE_DEVICE_KEY, nativeKey: true, pub: native.pub, id: native.id, platform: native.platform || "Android" };
                if (!rec.name && native.name)
                    rec.name = native.name;
                if (rec.name && native.name && rec.name !== native.name)
                    void nativeRenameDevice(rec.name).catch(() => { });
                if (!rec.e2ePub || !rec.e2ePrivateJwk) {
                    const e2e = await generateE2eKey();
                    rec = { ...rec, e2ePub: e2e.publicKeyB64, e2ePrivateJwk: e2e.privateJwk };
                    changed = true;
                }
            }
        }
        else if (!rec || !rec.key || !rec.pub || !rec.id) {
            const [fresh, e2e] = await Promise.all([generateDeviceKey(), generateE2eKey()]);
            rec = {
                id: randomId("dev", 9),
                name: guessDeviceName(),
                pub: fresh.publicKeyB64,
                key: fresh.privateKey,
                e2ePub: e2e.publicKeyB64,
                e2ePrivateJwk: e2e.privateJwk,
                createdAt: Date.now(),
                platform: navigator.platform || "unknown",
            };
            changed = true;
        }
        else if (!rec.e2ePub || !rec.e2ePrivateJwk) {
            const e2e = await generateE2eKey();
            rec = { ...rec, e2ePub: e2e.publicKeyB64, e2ePrivateJwk: e2e.privateJwk };
            changed = true;
        }
        if (changed) {
            try {
                await kvPut("identity", rec);
            }
            catch {
                /* identity still lives for this session */
            }
        }
        let e2ePrivateKey = null;
        try {
            e2ePrivateKey = await importE2ePrivateKey(rec.e2ePrivateJwk);
        }
        catch {
            e2ePrivateKey = null;
        }
        const identity = {
            id: rec.id, name: rec.name, pub: rec.pub, key: rec.key, createdAt: rec.createdAt, platform: rec.platform || "unknown",
            e2ePub: rec.e2ePub || "", e2ePrivateKey,
            fpUserId: rec.fpUserId || "", fpTemplateId: rec.fpTemplateId || "", fpVerifiedAt: rec.fpVerifiedAt || 0,
        };
        S.device = Object.assign({}, S.device || {}, {
            id: identity.id, name: identity.name, pub: identity.pub, createdAt: identity.createdAt, platform: identity.platform,
            e2ePub: identity.e2ePub || (S.device && S.device.e2ePub) || "",
            fpUserId: identity.fpUserId || (S.device && S.device.fpUserId) || "",
            fpTemplateId: identity.fpTemplateId || (S.device && S.device.fpTemplateId) || "",
            fpVerifiedAt: identity.fpVerifiedAt || (S.device && S.device.fpVerifiedAt) || 0,
        });
        save();
        return identity;
    })();
    return identityPromise;
}
/** Rename this device (updates both the public record and IndexedDB). */
export async function renameDevice(name) {
    const identity = await getOrCreateIdentity();
    const clean = String(name || "").trim().slice(0, 48) || identity.name;
    identity.name = clean;
    S.device = { ...(S.device || {}), name: clean };
    if (identity.key === NATIVE_DEVICE_KEY)
        void nativeRenameDevice(clean).catch(() => { });
    try {
        const rec = (await kvGet("identity")) || {};
        await kvPut("identity", { ...rec, id: identity.id, pub: identity.pub, key: identity.key, nativeKey: rec.nativeKey === true || identity.key === NATIVE_DEVICE_KEY, e2ePub: identity.e2ePub, e2ePrivateJwk: rec.e2ePrivateJwk || null, createdAt: identity.createdAt, name: clean, platform: identity.platform, fpUserId: S.device?.fpUserId || "", fpTemplateId: S.device?.fpTemplateId || "", fpVerifiedAt: S.device?.fpVerifiedAt || 0 });
    }
    catch {
        /* keep in-memory rename */
    }
    save();
}
/** VAPID signing keypair owned by this browser. It only authenticates pushes
 * to *this* browser's subscription and is shared inside the user's own push
 * capabilities — it is never used as device identity. */
export function getOrCreateVapidKey() {
    if (vapidPromise)
        return vapidPromise;
    vapidPromise = (async () => {
        let rec = null;
        try {
            rec = await kvGet("vapid");
        }
        catch {
            rec = null;
        }
        if (!rec || !rec.publicKey || !rec.privateJwk) {
            rec = await generateVapidKey();
            try {
                await kvPut("vapid", rec);
            }
            catch {
                /* session-only key */
            }
        }
        return { publicKey: rec.publicKey, privateJwk: rec.privateJwk };
    })();
    return vapidPromise;
}
/** Persist a fingerprint binding (userId + templateId) alongside the identity. */
export async function bindFingerprint(userId, templateId, verifiedAt = Date.now()) {
    const identity = await getOrCreateIdentity();
    S.device = { ...(S.device || {}), fpUserId: userId, fpTemplateId: templateId, fpVerifiedAt: verifiedAt };
    try {
        const rec = (await kvGet("identity")) || {};
        await kvPut("identity", {
            ...rec, id: identity.id, pub: identity.pub, key: identity.key, nativeKey: rec.nativeKey === true || identity.key === NATIVE_DEVICE_KEY, e2ePub: identity.e2ePub, e2ePrivateJwk: rec.e2ePrivateJwk || null, createdAt: identity.createdAt, name: identity.name,
            platform: identity.platform, fpUserId: userId, fpTemplateId: templateId, fpVerifiedAt: verifiedAt,
        });
    }
    catch {
        /* best effort */
    }
    save();
}
