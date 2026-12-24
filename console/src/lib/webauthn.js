/* Platform biometric unlock (Touch ID / Windows Hello / Android biometrics).
 *
 * WebAuthn is used only as a local, device-bound presence check for privileged
 * shell actions when the dedicated Goodix fingerprint daemon is unavailable.
 * No credential material leaves the authenticator; the credential id is stored
 * in this browser's IndexedDB and the private key never leaves secure hardware.
 */
import { idbGet, idbPut } from "./store";
import { getOrCreateIdentity } from "./identity";
import { randomBytes, toB64url, fromB64url } from "./push";
import { nativeAvailable, nativeBiometricStatus, nativeAuthenticate } from "./native";
const RP_NAME = "Vision";
const KEY = "platform-biometric";
export function platformApiAvailable() {
    return typeof window !== "undefined" && typeof navigator !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials;
}
export async function platformBiometricAvailable() {
    if (typeof window !== "undefined" && nativeAvailable()) {
        try {
            const res = await nativeBiometricStatus();
            if (res && res.ok && res.available)
                return true;
            // If the native bridge is present, its answer is authoritative for
            // this app shell (WebView often lacks WebAuthn entirely).
            if (res && res.ok)
                return false;
        }
        catch {
            /* fall through to browser WebAuthn */
        }
    }
    if (!platformApiAvailable() || !window.isSecureContext)
        return false;
    try {
        if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === "function")
            return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        return false;
    }
    catch {
        return false;
    }
}
async function readCredential() {
    try {
        const rec = await idbGet("device", KEY);
        return rec && rec.id ? rec : null;
    }
    catch {
        return null;
    }
}
async function ensureCredential(identity) {
    let rec = await readCredential();
    if (rec)
        return rec;
    if (!navigator.credentials || typeof navigator.credentials.create !== "function")
        throw new Error("This browser does not support platform credential enrollment");
    const userHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity.id)));
    const credential = await navigator.credentials.create({
        publicKey: {
            challenge: randomBytes(32),
            rp: { name: RP_NAME, id: location.hostname },
            user: { id: userHash, name: identity.id, displayName: identity.name || identity.id },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
            authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
            timeout: 60000,
            attestation: "none",
        },
    });
    if (!credential)
        throw new Error("No platform biometric authenticator is available");
    rec = { id: toB64url(new Uint8Array(credential.rawId)), createdAt: Date.now() };
    try {
        await idbPut("device", rec, KEY);
    }
    catch {
        /* the credential still works for this session */
    }
    return rec;
}
async function assertCredential(rec) {
    if (!navigator.credentials || typeof navigator.credentials.get !== "function")
        throw new Error("This browser does not support platform credential verification");
    const assertion = await navigator.credentials.get({
        publicKey: {
            challenge: randomBytes(32),
            rpId: location.hostname,
            allowCredentials: [{ type: "public-key", id: fromB64url(rec.id), transports: ["internal"] }],
            userVerification: "required",
            timeout: 60000,
        },
    });
    if (!assertion)
        throw new Error("Biometric verification was cancelled");
    return assertion;
}
/** Enroll (or confirm) the browser's platform authenticator as this
 * device's presence check. Browser sessions can enroll Touch ID / Windows
 * Hello / screen lock even when no Goodix WebUSB reader is attached. */
export async function enrollPlatformBiometric(reason = "enroll this device") {
    if (typeof window !== "undefined" && nativeAvailable()) {
        const status = await nativeBiometricStatus();
        if (!status || !status.ok || !status.available)
            throw new Error((status && status.reason) || "Device biometrics or screen lock is unavailable");
        const res = await nativeAuthenticate("Enroll device biometrics for " + reason);
        if (!res || !res.ok)
            throw new Error((res && res.error) || "Device authentication was cancelled");
        return { ok: true, method: res.method || "platform", native: true, credentialId: "android-device-biometric" };
    }
    if (!platformApiAvailable())
        throw new Error("Platform biometrics are unavailable in this browser (requires WebAuthn/Touch ID/Windows Hello/screen lock)");
    if (!window.isSecureContext)
        throw new Error("Platform biometric enrollment requires an HTTPS secure context");
    if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === "function") {
        const available = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
        if (!available)
            throw new Error("No platform biometric authenticator is available on this device");
    }
    const identity = await getOrCreateIdentity();
    const existing = await readCredential();
    if (existing) {
        await assertCredential(existing);
        return { ok: true, method: "platform", credentialId: existing.id, alreadyEnrolled: true };
    }
    const rec = await ensureCredential(identity);
    return { ok: true, method: "platform", credentialId: rec.id, created: true };
}
export async function verifyPlatformBiometric(reason = "confirm this action") {
    if (typeof window !== "undefined" && nativeAvailable()) {
        const res = await nativeAuthenticate(reason);
        if (res && res.ok)
            return { ok: true, reason, method: res.method || "platform", native: true };
        throw new Error((res && res.error) || "Device authentication was cancelled");
    }
    if (!platformApiAvailable())
        throw new Error("WebAuthn is not available in this browser");
    const identity = await getOrCreateIdentity();
    const rec = await ensureCredential(identity);
    await assertCredential(rec);
    return { ok: true, reason };
}
