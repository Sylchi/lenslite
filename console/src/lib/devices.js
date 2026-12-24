/* Peer-to-peer device cluster:
 *   - fixed non-exportable device keys (identity.ts)
 *   - WebUSB fingerprint reader driven by the signed `fingerprint-daemon` WASI pod
 *   - invite / join over direct browser<->browser WebRTC data channels
 *   - mutual challenge signatures: joiner signs inviter's challenge, then the
 *     inviter signs the joiner's nonce; both signatures are verified with the
 *     fixed device public keys
 *   - Web Push is only a doorbell (encrypted RFC 8291 signals POSTed directly
 *     to the browser's push service); a compressed copy/paste code is the
 *     offline fallback
 */
import { S, save, logEvent } from "./store";
import { now, sleep, uid } from "./core";
import { toast } from "./toast";
import { getOrCreateIdentity, getOrCreateVapidKey, bindFingerprint } from "./identity";
import { toB64url, randomBytes, randomId, signWithDeviceKey, verifyDeviceSignature, deflateB64, inflateB64, deliverPush, ensurePushSubscription, registerServiceWorker, pushInboxAll, pushInboxDelete, } from "./push";
import { wasiPods, fingerprintDaemonPod } from "./wasi";
import { requestIdentityVerification } from "./overlays";
import { platformBiometricAvailable, verifyPlatformBiometric, enrollPlatformBiometric } from "./webauthn";
/* ============================================================
   Logging
   ============================================================ */
export function devLog(kind, text) {
    S.deviceLog = [{ id: uid("dl"), ts: now(), kind, text }, ...(S.deviceLog || [])].slice(0, 160);
    save();
}
export function lastFingerprintVerified() {
    return S.fingerprint && S.fingerprint.sessionVerified ? S.fingerprint.verifiedAt || 0 : 0;
}
/** True only when the dedicated fingerprint hardware reader actually
 * identified an enrolled finger in the current session. Platform biometrics
 * and explicit device-key approval are represented separately. */
export function fingerprintVerified() {
    return !!(fingerprintFresh() && S.fingerprint.verifiedBy === "fingerprint");
}
/** Accurate summary of the current local identity check. */
export function currentIdentityVerification() {
    const fp = fingerprintVerified();
    const verified = fp || privilegedFresh();
    const method = fp ? "fingerprint" : (privilegedFresh() ? String(S.privilege?.method || "device") : "none");
    const at = fp ? (S.fingerprint.verifiedAt || 0) : (verified ? Number(S.privilege?.verifiedAt || 0) : 0);
    return {
        verified,
        method,
        fingerprintVerified: fp,
        verifiedAt: at,
        userId: fp ? String(S.device?.fpUserId || "") : "",
        templateId: fp ? String(S.device?.fpTemplateId || "") : "",
    };
}
/** Public metadata sent in invites/joins without overstating hardware checks. */
export function publicFingerprintInfo() {
    const v = currentIdentityVerification();
    return {
        verified: v.fingerprintVerified,
        method: v.method,
        userId: v.userId,
        templateId: v.templateId,
    };
}
function normalizeFingerprintInfo(fp) {
    if (!fp || typeof fp !== "object")
        return null;
    const verified = fp.verified === true;
    const method = typeof fp.method === "string" && fp.method.trim() ? fp.method.trim().slice(0, 32) : (verified ? "fingerprint" : "none");
    return {
        verified,
        method,
        userId: verified ? String(fp.userId || "").slice(0, 160) : "",
        templateId: verified ? String(fp.templateId || "").slice(0, 160) : "",
    };
}
function peerVerificationLabel(info) {
    const fp = info && info.fingerprint;
    if (fp && fp.verified === true)
        return "fingerprint hardware verified";
    const method = fp && typeof fp.method === "string" ? fp.method : "none";
    if (method && method !== "none" && method !== "unknown")
        return "device identity checked (" + method + "), fingerprint not bound";
    return "fixed device key authenticated, no fingerprint verification reported";
}
/* ============================================================
   Fingerprint daemon RPC (WASI pod)
   ============================================================ */
async function waitFingerprintDaemon(timeoutMs = 12000) {
    const until = now() + timeoutMs;
    for (;;) {
        const pod = fingerprintDaemonPod();
        if (pod && pod.status === "Running" && wasiPods.running(pod.id))
            return pod;
        if (now() > until)
            throw new Error("fingerprint-daemon WASI pod is not running (check kube-system pods)");
        await sleep(200);
    }
}
async function fpRequest(op, params = {}, timeoutMs = 60000) {
    const pod = await waitFingerprintDaemon();
    return wasiPods.request(pod.id, op, params, timeoutMs);
}
async function fpReleaseQuiet() {
    try {
        await fpRequest("release", {}, 8000);
    }
    catch {
        /* device may already be dirty or gone */
    }
}
export function fpDaemonPodInfo() {
    const pod = fingerprintDaemonPod();
    return { pod, running: !!pod && wasiPods.running(pod.id) };
}
/** True only when the signed reader daemon is live and a reader has been
 * connected/identified in this session. Used to hide the reader UI and omit
 * the hardware method from verification prompts when it is not available. */
export function fingerprintReaderAvailable() {
    const { pod, running } = fpDaemonPodInfo();
    if (!pod || !running)
        return false;
    const fp = S.fingerprint || {};
    return fp.status === "connected" || fp.status === "reading" || fp.status === "enrolling" ||
        !!fp.readerName || (fp.sessionVerified && fp.verifiedBy === "fingerprint");
}
/** Prompt for a WebUSB device (click handler) and inspect the daemon's view. */
export async function fpConnectReader() {
    const { requestUsbDevice } = await import("./wasi");
    const picked = await requestUsbDevice();
    if (!picked.ok) {
        const msg = picked.error || "No device selected";
        if (/No device selected|cancel/i.test(msg)) {
            S.fingerprint.status = S.fingerprint.sessionVerified ? "verified" : (S.fingerprint.readerName ? "connected" : "idle");
            S.fingerprint.error = "";
            devLog("fp", "WebUSB selection cancelled");
        }
        else {
            S.fingerprint.status = "error";
            S.fingerprint.error = msg;
            devLog("fp", "WebUSB request failed: " + msg);
        }
        return false;
    }
    const d = picked.device;
    S.fingerprint.readerName = (d.productName || "Goodix fingerprint reader") + " (" + Number(d.vendorId).toString(16) + ":" + Number(d.productId).toString(16) + ")";
    devLog("fp", "WebUSB device granted: " + S.fingerprint.readerName);
    toast("Fingerprint reader connected", "ok");
    await fpRefreshInfo();
    return true;
}
/** Fetch firmware info + enrolled templates through the WASI daemon. */
export async function fpRefreshInfo() {
    if (S.fingerprint.busy)
        return null;
    S.fingerprint.busy = "info";
    S.fingerprint.error = "";
    try {
        const res = await fpRequest("info", {}, 35000);
        if (!res.ok) {
            S.fingerprint.status = "error";
            S.fingerprint.error = res.error || res.code || "reader unavailable";
            // Keep the last known list: a transport failure must not look like an
            // empty reader and wipe evidence of existing templates.
            devLog("fp", "Reader info failed: " + S.fingerprint.error);
            toast("Reader info failed: " + S.fingerprint.error, "err");
            return res;
        }
        S.fingerprint.status = "connected";
        S.fingerprint.templates = Array.isArray(res.templates) ? res.templates : [];
        devLog("fp", "Reader info: " + S.fingerprint.templates.length + " stored template(s), max " + (res.device?.maxPrints || 20));
        S.fingerprint.maxPrints = res.device?.maxPrints || 20;
        S.fingerprint.enrollStages = res.device?.maxEnrollStages || 12;
        const issues = Array.isArray(res.listIssues) ? res.listIssues : [];
        if (issues.length) {
            S.fingerprint.error = "Reader returned template record(s) the daemon could not decode: " + issues[0];
            devLog("fp", "Template list issue: " + issues.join(" | "));
            if (res.listRaw)
                devLog("fp", "Finger list raw payload: " + String(res.listRaw).slice(0, 400));
        }
        else if (!S.fingerprint.templates.length && res.listRaw) {
            devLog("fp", "Reader reports 0 stored templates; raw finger list payload: " + String(res.listRaw).slice(0, 120));
            if (!S.fingerprint.sessionVerified)
                S.fingerprint.error = "";
        }
        else if (!S.fingerprint.sessionVerified) {
            S.fingerprint.error = "";
        }
        const v = res.version || {};
        S.fingerprint.fwVersion = [v.fwType, v.fwVersion, v.mcu, v.sensor].filter(Boolean).join(" · ");
        if (!S.fingerprint.readerName)
            S.fingerprint.readerName = "Goodix MOC";
        // Adopt an existing enrollment binding if the device does not have one yet.
        const tpls = S.fingerprint.templates;
        if (tpls.length) {
            const bound = tpls.find((t) => t.templateId === S.device.fpTemplateId) || tpls[0];
            if (!S.device.fpUserId) {
                S.device.fpUserId = bound.userId;
                S.device.fpTemplateId = bound.templateId;
                S.device.fpVerifiedAt = S.device.fpVerifiedAt || 0;
                save();
            }
        }
        return res;
    }
    catch (e) {
        S.fingerprint.status = "error";
        S.fingerprint.error = e && e.message ? e.message : String(e);
        devLog("fp", "Reader info failed: " + S.fingerprint.error);
        toast("Reader info failed: " + S.fingerprint.error, "err");
        return { ok: false, error: S.fingerprint.error };
    }
    finally {
        S.fingerprint.busy = "";
        await fpReleaseQuiet();
    }
}
/** Hardware identity check: identify the user's finger on the reader. */
export async function fpVerify() {
    if (S.fingerprint.busy)
        return false;
    S.fingerprint.busy = "verify";
    S.fingerprint.error = "";
    S.fingerprint.status = "reading";
    devLog("fp", "identify requested — touch the fingerprint reader");
    try {
        const res = await fpRequest("identify", { timeout_ms: 15000 }, 45000);
        S.fingerprint.lastIdentify = res;
        if (res.ok && res.match) {
            const at = now();
            S.fingerprint.sessionVerified = true;
            S.fingerprint.verifiedAt = at;
            S.fingerprint.verifiedBy = "fingerprint";
            S.fingerprint.status = "verified";
            S.fingerprint.error = "";
            S.device.fpVerifiedAt = at;
            S.device.fpUserId = res.userId;
            S.device.fpTemplateId = res.templateId;
            S.privilege = { verifiedAt: at, method: "fingerprint" };
            await bindFingerprint(res.userId, res.templateId, at);
            devLog("fp", "Fingerprint verified · score " + res.score + " · " + res.userId + " · " + res.elapsedMs + "ms");
            logEvent("Normal", "FingerprintVerified", "device/" + S.device.id, "Goodix reader identified enrolled user " + res.userId + " (score " + res.score + ")");
            toast("Fingerprint verified", "ok");
            return true;
        }
        S.fingerprint.status = S.fingerprint.templates.length ? "connected" : "connected";
        if (res.ok && res.match === false) {
            S.fingerprint.error = "Fingerprint not recognised — use an enrolled finger";
        }
        else if (res.code === "no_finger") {
            S.fingerprint.error = "No finger detected before the timeout — touch the reader and try again";
        }
        else {
            S.fingerprint.error = res.error || res.code || "identify failed";
        }
        devLog("fp", "Identify failed: " + S.fingerprint.error);
        return false;
    }
    catch (e) {
        S.fingerprint.error = e && e.message ? e.message : String(e);
        S.fingerprint.status = "error";
        return false;
    }
    finally {
        S.fingerprint.busy = "";
        await fpReleaseQuiet();
    }
}
/** Enroll or confirm this device's platform biometrics/screen lock as an
 * identity-presence method. Works in secure browser sessions (WebAuthn
 * platform authenticator) and through the Android BiometricPrompt bridge,
 * without requiring the Goodix WASI daemon. Never claims a hardware reader match. */
export async function fpEnrollDeviceBiometrics() {
    if (S.fingerprint.busy || S.fingerprint.enrolling)
        return false;
    S.fingerprint.busy = "enroll-platform";
    S.fingerprint.error = "";
    try {
        const res = await enrollPlatformBiometric("enroll this device for Vision identity verification");
        if (!res || !res.ok)
            throw new Error((res && res.error) || "Device biometric enrollment was not completed");
        const at = now();
        const method = res.method || "platform";
        S.privilege = { verifiedAt: at, method };
        S.device.platformEnrolledAt = at;
        S.device.platformCredentialId = res.credentialId || "";
        S.device.platformMethod = method;
        // Keep hardware fingerprint claims separate from platform biometrics.
        S.fingerprint.enrolling = false;
        S.fingerprint.enrollStage = 0;
        S.fingerprint.error = "";
        save();
        devLog("identity", "Device biometrics enrolled (" + method + ")");
        logEvent("Normal", "DeviceBiometricsEnrolled", "device/" + S.device.id, "Platform authenticator enrolled for privileged actions (" + method + ")");
        toast(res.alreadyEnrolled ? "Device biometrics confirmed" : "Device biometrics enrolled", "ok");
        return true;
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        const cancelled = /cancel|not allowed|timed out|abort/i.test(msg);
        S.fingerprint.error = cancelled ? "Device biometric enrollment was cancelled" : msg;
        devLog("identity", "Device biometrics enrollment failed: " + msg);
        toast(S.fingerprint.error, "err");
        return false;
    }
    finally {
        S.fingerprint.busy = "";
    }
}
/** Enroll the user's finger (multi-sample flow) and bind the template to this device.
 * In browser sessions without an attached Goodix reader, automatically uses
 * platform biometrics (Touch ID / Windows Hello / screen lock) when available. */
export async function fpEnroll(opts = {}) {
    if (S.fingerprint.busy || S.fingerprint.enrolling)
        return false;
    const target = String(opts && opts.target || "");
    const readerReady = fingerprintReaderAvailable();
    if (target === "platform")
        return await fpEnrollDeviceBiometrics();
    if (target !== "fingerprint" && !readerReady) {
        const platformOk = await platformBiometricAvailable().catch(() => false);
        if (platformOk)
            return await fpEnrollDeviceBiometrics();
        S.fingerprint.error = "No fingerprint reader is connected and this browser has no platform biometric authenticator. Connect a Goodix reader or use a device with Touch ID, Windows Hello or screen lock.";
        S.fingerprint.status = S.fingerprint.sessionVerified ? "verified" : "idle";
        devLog("identity", "Device biometrics enrollment unavailable: " + S.fingerprint.error);
        toast("No fingerprint reader or platform biometrics available", "err");
        return false;
    }
    const identity = await getOrCreateIdentity();
    S.fingerprint.enrolling = true;
    S.fingerprint.busy = "enroll";
    S.fingerprint.status = "enrolling";
    S.fingerprint.error = "";
    S.fingerprint.enrollStage = 0;
    devLog("fp", "Enrollment started — follow the on-reader prompts");
    let ok = false;
    try {
        const begin = await fpRequest("enroll_begin", {}, 45000);
        if (!begin.ok)
            throw new Error(begin.error || begin.code || "enroll_begin failed");
        const stages = begin.stages || 12;
        S.fingerprint.enrollStages = stages;
        let stage = 0;
        let lastReason = "";
        while (stage < stages) {
            if (!S.fingerprint.enrolling) {
                await fpRequest("enroll_cancel", {}, 15000).catch(() => { });
                throw new Error("Enrollment cancelled");
            }
            S.fingerprint.enrollStage = stage;
            const cap = await fpRequest("enroll_capture", { timeout_ms: 30000 }, 70000);
            if (!cap.ok) {
                if (cap.code === "no_finger")
                    throw new Error("No finger detected before the timeout");
                throw new Error(cap.error || cap.code || "enroll_capture failed");
            }
            if (cap.retry) {
                lastReason = cap.reason || "retry";
                S.fingerprint.error =
                    cap.reason === "lift" ? "Lift your finger from the sensor to continue" :
                        cap.reason === "coverage" ? "Cover more of the sensor — lift and place your finger again" :
                            cap.reason === "quality" ? "Low quality sample — press firmly and hold still" :
                                cap.reason === "overlap" ? "Too similar to the last sample — move your finger slightly" :
                                    cap.reason === "rollback" ? "Sample rolled back — place your finger again" :
                                        "Sample rejected — try again";
                devLog("fp", "Enrollment sample retry: " + cap.reason + (cap.quality != null ? " (q=" + cap.quality + " cov=" + cap.coverage + ")" : ""));
                continue;
            }
            S.fingerprint.error = "";
            stage = cap.stage || stage + 1;
            S.fingerprint.enrollStage = stage;
            if (cap.complete)
                break;
        }
        if (stage < stages)
            throw new Error("Enrollment ended early (" + lastReason + ")");
        const commit = await fpRequest("enroll_commit", { user_id: "lenslite:" + identity.id }, 60000);
        if (!commit.ok)
            throw new Error(commit.error || commit.code || "enroll_commit failed");
        const at = now();
        S.fingerprint.templates = Array.isArray(commit.templates) ? commit.templates : S.fingerprint.templates;
        S.fingerprint.sessionVerified = true;
        S.fingerprint.verifiedAt = at;
        S.fingerprint.verifiedBy = "fingerprint";
        S.fingerprint.status = "verified";
        S.fingerprint.error = "";
        S.device.fpVerifiedAt = at;
        S.device.fpUserId = commit.userId;
        S.device.fpTemplateId = commit.templateId;
        await bindFingerprint(commit.userId, commit.templateId, at);
        devLog("fp", "Enrolled template " + String(commit.templateId).slice(0, 12) + "… as " + commit.userId);
        logEvent("Normal", "FingerprintEnrolled", "device/" + S.device.id, "Enrolled Goodix template " + String(commit.templateId).slice(0, 12) + "…");
        toast("Fingerprint enrolled & bound to this device", "ok");
        ok = true;
        return true;
    }
    catch (e) {
        S.fingerprint.error = e && e.message ? e.message : String(e);
        if (!/cancelled/i.test(S.fingerprint.error)) {
            S.fingerprint.status = S.fingerprint.sessionVerified ? "verified" : "connected";
            devLog("fp", "Enrollment failed: " + S.fingerprint.error);
        }
        return false;
    }
    finally {
        S.fingerprint.enrolling = false;
        S.fingerprint.busy = "";
        await fpReleaseQuiet();
    }
}
export function fpCancelEnroll() {
    if (S.fingerprint.enrolling) {
        S.fingerprint.enrolling = false;
        devLog("fp", "Enrollment cancellation requested");
    }
}
export async function fpDeleteAllTemplates() {
    if (S.fingerprint.busy || S.fingerprint.enrolling)
        return false;
    S.fingerprint.busy = "delete";
    S.fingerprint.error = "";
    const before = Array.isArray(S.fingerprint.templates) ? S.fingerprint.templates.length : 0;
    try {
        devLog("fp", "Clearing all fingerprint templates on the reader…");
        const res = await fpRequest("delete_all", {}, 45000);
        if (!res.ok)
            throw new Error(res.error || res.code || "delete failed");
        const remaining = Array.isArray(res.templates) ? res.templates : [];
        S.fingerprint.templates = remaining;
        S.fingerprint.sessionVerified = false;
        S.fingerprint.verifiedBy = "";
        S.device.fpUserId = "";
        S.device.fpTemplateId = "";
        S.device.fpVerifiedAt = 0;
        save();
        if (res.listVerified === false) {
            const extra = Array.isArray(res.listIssues) && res.listIssues.length ? " (" + res.listIssues[0] + ")" : "";
            const msg = "Clear command accepted, but the reader template list could not be re-read" + extra;
            S.fingerprint.error = msg;
            devLog("fp", msg);
            toast(msg, "info");
        }
        else {
            devLog("fp", "All fingerprint templates deleted from the reader (" + before + " → " + remaining.length + ")");
            toast(before > 0 ? "Deleted " + before + " template(s) from reader" : "Reader template list is empty", "ok");
        }
        return true;
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        S.fingerprint.error = msg;
        devLog("fp", "Clear templates failed: " + msg);
        toast("Clear templates failed: " + msg, "err");
        return false;
    }
    finally {
        S.fingerprint.busy = "";
        await fpReleaseQuiet();
    }
}
/** Fresh hardware identity match, valid for ten minutes on this device. */
export function fingerprintFresh() {
    return !!(S.fingerprint.sessionVerified && now() - (S.fingerprint.verifiedAt || 0) < 10 * 60 * 1000);
}
/** Gate privileged device operations on the hardware identity. */
export function requireFingerprint(action) {
    if (fingerprintFresh())
        return true;
    toast("Verify your fingerprint before " + action, "warn");
    devLog("fp", "Action blocked — fingerprint verification required: " + action);
    return false;
}
/** True when this device unlocked privileged actions in the last ten minutes. */
export function privilegedFresh() {
    if (fingerprintFresh())
        return true;
    const at = Number(S.privilege?.verifiedAt || 0);
    return at > 0 && now() - at < 10 * 60 * 1000;
}
/** Mark a successful shell identity check as a ten-minute privileged session. */
export function markPrivileged(method = "identity", at = now()) {
    S.privilege = { verifiedAt: at, method };
    save();
}
/** Gate a privileged operation with the shell-owned identity overlay. */
export async function requireIdentity(action) {
    if (privilegedFresh())
        return true;
    const platformOk = await platformBiometricAvailable();
    const readerOk = fingerprintReaderAvailable();
    const methods = [];
    if (platformOk)
        methods.push("platform");
    if (readerOk)
        methods.push("fingerprint");
    methods.push("device");
    const result = await requestIdentityVerification({
        appName: "Vision",
        reason: "Verify your identity before " + action + ". Use device biometrics/passcode" + (readerOk ? ", the connected fingerprint reader," : "") + " or explicit approval on this device. The check unlocks privileged actions for 10 minutes here; the fixed device key still signs every peer challenge.",
        methods,
        ...(readerOk ? {
            fingerprint: async () => {
                const ok = await fpVerify();
                if (!ok)
                    throw new Error(S.fingerprint.error || "Fingerprint was not recognised");
                return true;
            },
        } : {}),
        ...(platformOk ? {
            platform: {
                label: "Device biometrics / screen lock",
                hint: "Use Android biometrics, device PIN/pattern, Touch ID, Windows Hello or your device's screen lock.",
                verify: async () => {
                    const res = await verifyPlatformBiometric(action);
                    return !!res.ok;
                },
            },
        } : {}),
        device: {
            label: "Approve on this device",
            hint: "Confirm with this device's fixed identity key. No fingerprint reader or screen lock is required; peers still verify the signed challenge.",
            verify: async () => true,
        },
    });
    if (result.ok)
        markPrivileged(result.method || "identity");
    else
        devLog("identity", "Identity verification not completed for " + action);
    return result.ok;
}
/* ============================================================
   Push capability for this device
   ============================================================ */
export async function thisDevicePushCapability() {
    const vapid = await getOrCreateVapidKey();
    const res = await ensurePushSubscription(vapid.publicKey);
    if ("error" in res) {
        S.device.pushStatus = "error";
        S.device.pushError = res.error;
        save();
        return { error: res.error };
    }
    const capability = { ...res.capability, vapid };
    S.device.pushStatus = "subscribed";
    S.device.pushError = "";
    S.device.pushEndpoint = capability.endpoint;
    S.device.pushEndpointHost = (() => { try {
        return new URL(capability.endpoint).hostname;
    }
    catch {
        return "";
    } })();
    save();
    return { capability };
}
const offerRuntime = new Map();
const pendingJoins = new Map();
const peers = new Map();
const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const CONTROL_PREFIX = "LL1.";
function encodeControl(obj) {
    return deflateB64(JSON.stringify(obj)).then((c) => CONTROL_PREFIX + c);
}
async function decodeControl(code) {
    let text = String(code || "").trim();
    const marker = text.indexOf("#join=");
    if (marker >= 0)
        text = text.slice(marker + 6);
    try {
        const url = new URL(text);
        if (url.hash.startsWith("#join="))
            text = url.hash.slice(6);
    }
    catch { /* raw code */ }
    text = text.trim();
    if (!text.startsWith(CONTROL_PREFIX))
        throw new Error("Invite code must start with LL1.");
    const inflated = await inflateB64(text.slice(CONTROL_PREFIX.length));
    return JSON.parse(inflated);
}
function createPeerConnection() {
    return new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" });
}
function waitIceGathering(pc, maxMs = 3000) {
    if (pc.iceGatheringState === "complete")
        return Promise.resolve();
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            pc.removeEventListener("icegatheringstatechange", onChange);
            resolve();
        };
        const onChange = () => {
            if (pc.iceGatheringState === "complete")
                finish();
        };
        const timer = setTimeout(finish, maxMs);
        pc.addEventListener("icegatheringstatechange", onChange);
    });
}
function waitChannelOpen(dc, maxMs = 15000) {
    return new Promise((resolve, reject) => {
        if (!dc)
            return reject(new Error("no data channel"));
        if (dc.readyState === "open")
            return resolve();
        const timer = setTimeout(() => reject(new Error("WebRTC data channel did not open within " + Math.round(maxMs / 1000) + "s (no direct path?)")), maxMs);
        const ok = () => {
            clearTimeout(timer);
            dc.removeEventListener("open", ok);
            resolve();
        };
        dc.addEventListener("open", ok);
        dc.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("WebRTC data channel error"));
        });
    });
}
function clusterSummary() {
    return {
        cluster: "lenslite-local",
        nodes: S.nodes.length,
        nodesReady: S.nodes.filter((n) => n.status === "Ready").length,
        pods: S.pods.length,
        podsRunning: S.pods.filter((p) => p.status === "Running").length,
        deployments: S.deployments.length,
        services: S.services.length,
        namespaces: S.namespaces.length,
        wasiImages: (S.wasiImages || []).length,
        fingerprintDaemon: (() => { const p = fingerprintDaemonPod(); return p ? p.status : "missing"; })(),
        updatedAt: now(),
    };
}
async function selfPublicInfo() {
    const identity = await getOrCreateIdentity();
    return {
        deviceId: identity.id,
        name: identity.name,
        pub: identity.pub,
        e2ePub: identity.e2ePub || "",
        kind: "human",
        platform: identity.platform,
        fingerprint: publicFingerprintInfo(),
        cluster: clusterSummary(),
    };
}
function ensureDeviceRecord(info, patch = {}) {
    const fp = normalizeFingerprintInfo(info.fingerprint);
    let rec = S.devices.find((d) => d.id === info.deviceId);
    if (!rec) {
        rec = {
            id: info.deviceId, name: info.name || "Unknown device", pub: info.pub || "", e2ePub: info.e2ePub || "", kind: info.kind || "human", platform: info.platform || "",
            fingerprint: fp, addedAt: now(), lastSeen: 0, state: "Offline",
            rttMs: null, transport: "webrtc-direct", cluster: info.cluster || null, source: "invite",
        };
        S.devices.push(rec);
    }
    else {
        if (info.name)
            rec.name = info.name;
        if (info.platform)
            rec.platform = info.platform;
        if (fp)
            rec.fingerprint = fp;
        if (info.cluster)
            rec.cluster = info.cluster;
        if (info.pub && rec.pub && info.pub !== rec.pub) {
            // A known device id must not rotate its fixed public key.
            devLog("sec", "Rejected device " + info.deviceId + " — public key mismatch");
            return null;
        }
        if (info.pub && !rec.pub)
            rec.pub = info.pub;
        if (info.e2ePub && !rec.e2ePub)
            rec.e2ePub = info.e2ePub;
        if (info.kind && !rec.kind)
            rec.kind = info.kind;
    }
    Object.assign(rec, patch);
    save();
    return rec;
}
function peerFor(deviceId) {
    let p = peers.get(deviceId);
    if (!p) {
        p = { deviceId, pc: null, channel: null, online: false, rttMs: 0, pingTimer: null, lastPong: 0 };
        peers.set(deviceId, p);
    }
    return p;
}
async function sendChannel(channel, obj) {
    if (!channel || channel.readyState !== "open")
        return false;
    try {
        channel.send(JSON.stringify(obj));
        return true;
    }
    catch {
        return false;
    }
}
async function sendHello(deviceId, channel) {
    const info = await selfPublicInfo();
    const nonce = toB64url(randomBytes(16));
    const identity = await getOrCreateIdentity();
    const sig = await signWithDeviceKey(identity.key, "lenslite-hello-v1|" + info.deviceId + "|" + nonce + "|" + info.pub);
    await sendChannel(channel, { t: "hello", ...info, nonce, sig });
}
async function attachChannel(deviceId, channel, opts) {
    const entry = peerFor(deviceId);
    entry.channel = channel;
    const setState = async (state, online) => {
        const rec = S.devices.find((d) => d.id === deviceId);
        if (rec) {
            rec.state = state;
            rec.lastSeen = now();
            rec.transport = "webrtc-direct";
            save();
        }
        entry.online = online;
    };
    channel.onopen = async () => {
        devLog("p2p", "Direct WebRTC data channel open with " + (S.devices.find((d) => d.id === deviceId)?.name || deviceId));
        await setState("Online", true);
        await sendHello(deviceId, channel);
        startPing(entry);
        void import("./chat").then((m) => m.flushPendingForDevice(deviceId)).catch(() => { });
    };
    channel.onclose = async () => {
        devLog("p2p", "Data channel closed with " + (S.devices.find((d) => d.id === deviceId)?.name || deviceId));
        await setState("Offline", false);
        stopPing(entry);
    };
    channel.onerror = () => {
        devLog("p2p", "Data channel error with " + deviceId);
    };
    channel.onmessage = (ev) => void handleChannelMessage(entry, ev.data);
    if (channel.readyState === "open") {
        channel.onopen(new Event("open"));
    }
}
function stopPing(entry) {
    if (entry.pingTimer) {
        clearInterval(entry.pingTimer);
        entry.pingTimer = null;
    }
}
function startPing(entry) {
    stopPing(entry);
    entry.lastPong = now();
    entry.pingTimer = setInterval(async () => {
        if (!entry.channel || entry.channel.readyState !== "open")
            return;
        await sendChannel(entry.channel, { t: "ping", ts: now() });
        if (entry.online && now() - entry.lastPong > 15000) {
            entry.online = false;
            const rec = S.devices.find((d) => d.id === entry.deviceId);
            if (rec) {
                rec.state = "Offline";
                save();
            }
            devLog("p2p", "No pong from " + (rec?.name || entry.deviceId) + " — marking offline");
        }
    }, 5000);
}
async function handleChannelMessage(entry, raw) {
    let msg;
    try {
        msg = JSON.parse(String(raw));
    }
    catch {
        return;
    }
    if (!msg || !msg.t)
        return;
    const deviceId = entry.deviceId;
    const rec = S.devices.find((d) => d.id === deviceId);
    if (msg.t === "hello") {
        if (msg.deviceId !== deviceId) {
            devLog("sec", "hello device id mismatch on channel (expected " + deviceId + ", got " + msg.deviceId + ")");
            return;
        }
        const valid = await verifyDeviceSignature(msg.pub, "lenslite-hello-v1|" + msg.deviceId + "|" + msg.nonce + "|" + msg.pub, msg.sig);
        if (!valid) {
            devLog("sec", "Rejected hello from " + msg.name + " — signature invalid");
            return;
        }
        if (rec && rec.pub && rec.pub !== msg.pub) {
            devLog("sec", "Rejected hello from " + msg.name + " — fixed device key mismatch");
            return;
        }
        const updated = ensureDeviceRecord(msg, { state: "Online", lastSeen: now(), transport: "webrtc-direct" });
        if (!updated)
            return;
        entry.hello = msg;
        entry.online = true;
        entry.lastPong = now();
        // Reply with our signed hello so the peer can verify our fixed key too.
        const info = await selfPublicInfo();
        const nonce = toB64url(randomBytes(16));
        const identity = await getOrCreateIdentity();
        const sig = await signWithDeviceKey(identity.key, "lenslite-hello-v1|" + info.deviceId + "|" + nonce + "|" + info.pub);
        await sendChannel(entry.channel, { t: "hello-ack", reply: msg.nonce, ...info, nonce, sig });
        devLog("p2p", "Authenticated peer " + msg.name + " (" + msg.deviceId.slice(0, 12) + "…) · " + (msg.cluster ? msg.cluster.pods + " pods / " + msg.cluster.nodes + " nodes" : "no cluster summary"));
        logEvent("Normal", "PeerConnected", "device/" + msg.deviceId, "Direct WebRTC channel established with " + msg.name + " (" + peerVerificationLabel(msg) + ")");
        void import("./chat").then((m) => m.flushPendingForDevice(deviceId)).catch(() => { });
        return;
    }
    if (msg.t === "hello-ack") {
        if (msg.deviceId !== deviceId)
            return;
        const valid = await verifyDeviceSignature(msg.pub, "lenslite-hello-v1|" + msg.deviceId + "|" + msg.nonce + "|" + msg.pub, msg.sig);
        if (!valid) {
            devLog("sec", "hello-ack signature invalid from " + deviceId);
            return;
        }
        if (rec && rec.pub && rec.pub !== msg.pub) {
            devLog("sec", "hello-ack key mismatch from " + deviceId);
            return;
        }
        ensureDeviceRecord(msg, { state: "Online", lastSeen: now(), transport: "webrtc-direct" });
        entry.lastPong = now();
        return;
    }
    if (msg.t === "ping") {
        await sendChannel(entry.channel, { t: "pong", ts: msg.ts });
        return;
    }
    if (msg.t === "pong") {
        entry.lastPong = now();
        entry.rttMs = Math.max(0, now() - Number(msg.ts || now()));
        if (rec) {
            rec.rttMs = entry.rttMs;
            rec.lastSeen = now();
            rec.state = "Online";
            save();
        }
        return;
    }
    if (msg.t === "rpc" && msg.id) {
        const result = await handlePeerRpc(msg.method, msg.params || {});
        await sendChannel(entry.channel, { t: "rpc-result", id: msg.id, ok: true, result });
        return;
    }
    if (msg.t === "rpc-result" && msg.id) {
        const pending = rpcPending.get(msg.id);
        if (pending) {
            rpcPending.delete(msg.id);
            clearTimeout(pending.timer);
            pending.resolve(msg.result);
        }
        return;
    }
    if (msg.t === "chat" && msg.message) {
        if (!entry.online) {
            devLog("sec", "Ignored chat message before peer handshake from " + deviceId);
            return;
        }
        try {
            const chat = await import("./chat");
            await chat.receivePeerChat(deviceId, msg.message);
            await sendChannel(entry.channel, { t: "chat-ack", id: msg.message.id });
        }
        catch (e) {
            devLog("p2p", "Chat receive failed: " + (e && e.message ? e.message : String(e)));
        }
        return;
    }
    if (msg.t === "chat-ack" && msg.id) {
        try {
            const chat = await import("./chat");
            chat.markChatDelivered(msg.id);
        }
        catch { /* chat module might not be loaded */ }
        return;
    }
    if (msg.t === "chat-chunk") {
        if (!entry.online) {
            devLog("sec", "Ignored chat attachment chunk before peer handshake from " + deviceId);
            return;
        }
        try {
            const chat = await import("./chat");
            await chat.receivePeerAttachmentChunk(deviceId, msg);
        }
        catch (e) {
            devLog("p2p", "Chat attachment receive failed: " + (e && e.message ? e.message : String(e)));
        }
        return;
    }
    if (msg.t === "wake") {
        devLog("signal", "Wake received over data channel from " + (rec?.name || deviceId));
    }
    if (typeof msg.t === "string" && msg.t.startsWith("storage-sync-")) {
        if (!entry.online) {
            devLog("sec", "Ignored storage sync frame before peer handshake from " + deviceId);
            return;
        }
        try {
            const storageSync = await import("./storage-sync");
            await storageSync.handleStorageSyncPayload(deviceId, msg);
        }
        catch (e) {
            devLog("p2p", "Storage sync frame failed: " + (e && e.message ? e.message : String(e)));
        }
    }
}
const rpcPending = new Map();
async function handlePeerRpc(method, params) {
    if (method === "cluster-summary")
        return clusterSummary();
    if (method === "list-pods") {
        return S.pods.map((p) => ({ name: p.name, ns: p.ns, status: p.status, image: p.image, nodeName: p.nodeName, restarts: p.restarts || 0 }));
    }
    if (method === "list-nodes") {
        return S.nodes.map((n) => ({ name: n.name, roles: n.roles, status: n.status, cpu: n.capacity?.cpu, memory: n.capacity?.memory }));
    }
    if (method === "list-devices") {
        return S.devices.map((d) => ({ id: d.id, name: d.name, state: d.state, lastSeen: d.lastSeen }));
    }
    throw new Error("unknown rpc method " + method);
}
export async function peerRpc(deviceId, method, params = {}, timeoutMs = 5000) {
    const entry = peers.get(deviceId);
    if (!entry || !entry.channel || entry.channel.readyState !== "open")
        throw new Error("peer is not connected");
    const id = randomId("rpc", 6);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            rpcPending.delete(id);
            reject(new Error("rpc timeout"));
        }, timeoutMs);
        rpcPending.set(id, { resolve, reject, timer });
        void sendChannel(entry.channel, { t: "rpc", id, method, params });
    });
}
/* ============================================================
   Invite flow (inviter side)
   ============================================================ */
export async function createInvite() {
    if (!(await requireIdentity("creating an invite")))
        return { ok: false, error: "identity verification required" };
    const identity = await getOrCreateIdentity();
    // Expire stale leftovers whose peer connection is gone for a while. Recent
    // invites remain usable for the out-of-band challenge handshake even after
    // the page reloads (the WebRTC offer simply becomes optional).
    S.invites = (S.invites || []).map((i) => (i.direction !== "join" && i.status === "waiting" && !offerRuntime.has(i.id) && now() - Number(i.createdAt || 0) > 30 * 60 * 1000 ? { ...i, status: "expired" } : i));
    // WebRTC is an optimization, not a prerequisite: the signed LL1
    // challenge + encrypted mesh relay must still pair devices when a
    // WebView/browser cannot create a peer connection.
    let pc = null;
    let dc = null;
    let sdp = "";
    let webrtcError = "";
    try {
        pc = createPeerConnection();
        dc = pc.createDataChannel("lenslite", { ordered: true });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitIceGathering(pc, 3000);
        sdp = pc.localDescription?.sdp || "";
        if (!sdp)
            throw new Error("WebRTC produced an empty local offer");
    }
    catch (e) {
        webrtcError = e && e.message ? e.message : String(e);
        try {
            pc?.close();
        }
        catch { /* ignore */ }
        pc = null;
        dc = null;
        sdp = "";
        devLog("p2p", "WebRTC offer unavailable (" + webrtcError + ") — invite will use the signed out-of-band code and encrypted mesh relay");
    }
    const push = await thisDevicePushCapability();
    const capability = push.capability || null;
    const inviteId = randomId("inv", 9);
    const invite = {
        v: 1, kind: "invite", id: inviteId, createdAt: now(),
        from: { deviceId: identity.id, name: identity.name, pub: identity.pub, e2ePub: identity.e2ePub || "", kind: "human", platform: identity.platform, fingerprint: publicFingerprintInfo() },
        challenge: toB64url(randomBytes(24)),
        push: capability,
        sdp,
    };
    const code = await encodeControl(invite);
    const link = location.origin + location.pathname + "#join=" + code;
    if (pc && dc) {
        const rt = { invite, pc, dc, channel: dc, accepted: false, peerDeviceId: null };
        offerRuntime.set(inviteId, rt);
        pc.onconnectionstatechange = () => {
            const st = pc.connectionState;
            const rec = S.invites.find((i) => i.id === inviteId);
            if (rec)
                rec.peerState = st;
            if (st === "failed" || st === "disconnected" || st === "closed") {
                devLog("p2p", "Invite " + inviteId.slice(0, 10) + " connection " + st);
            }
        };
        dc.onopen = () => {
            // Channel is attached after the joiner's challenge has been verified.
            if (rt.peerDeviceId)
                void attachChannel(rt.peerDeviceId, dc, { trusted: true });
        };
    }
    const warning = !capability
        ? (push.error || "push subscription unavailable")
        : "";
    if (warning) {
        devLog("invite", "Push capability unavailable: " + warning + " — the joiner will return a copy/paste code instead");
        logEvent("Normal", "InviteCreated", "device/" + identity.id, "Out-of-band invite created without a push doorbell; challenge signature and mesh relay remain available");
    }
    if (webrtcError)
        logEvent("Normal", "InviteCreated", "device/" + identity.id, "WebRTC unavailable (" + webrtcError + "); invite uses signed out-of-band exchange and encrypted mesh relay");
    S.invites.unshift({
        id: inviteId, direction: "invite", status: "waiting", peerName: "", createdAt: now(), code, link,
        pushReady: !!capability, transport: pc ? "webrtc" : "mesh-relay", challenge: invite.challenge,
        webrtcError: webrtcError || undefined,
    });
    save();
    devLog("invite", "Invite " + inviteId.slice(0, 10) + " created · push doorbell " + (capability ? "ready" : "unavailable (use copy/paste or mesh relay)") + (pc ? " · WebRTC offer ready" : " · out-of-band only"));
    return { ok: true, id: inviteId, link, code, pushWarning: warning || undefined, webrtcError: webrtcError || undefined };
}
async function acceptJoin(inviteId, join, opts = {}) {
    const rt = offerRuntime.get(inviteId);
    const rec = S.invites.find((i) => i.id === inviteId);
    const challenge = rt?.invite?.challenge || rec?.challenge || "";
    if (!challenge) {
        const error = "No invite record or challenge for " + String(inviteId || "").slice(0, 10) + "… — create a new invite";
        if (rec) {
            rec.status = "error";
            rec.error = error;
        }
        save();
        devLog("join", "Rejected join: " + error);
        return { ok: false, error };
    }
    if (!join || join.kind !== "join" || join.inviteId !== inviteId || !join.from || !join.from.pub || !join.from.deviceId || !join.sig) {
        return { ok: false, error: "malformed join payload" };
    }
    // 1. Verify the joining device's signature over the inviter's challenge.
    const joinMsg = "lenslite-join-v1|" + inviteId + "|" + challenge + "|" + join.from.pub + "|" + join.nonce;
    const valid = await verifyDeviceSignature(join.from.pub, joinMsg, join.sig);
    if (!valid) {
        const error = "Joining device's challenge signature did not verify";
        if (rec) {
            rec.status = "error";
            rec.error = error;
        }
        save();
        devLog("sec", "Rejected join from " + (join.from.name || "unknown") + ": " + error);
        return { ok: false, error };
    }
    if (rec) {
        rec.status = "joining";
        rec.peerName = join.from.name || "Unknown device";
        rec.peerDeviceId = join.from.deviceId;
        rec.peerPub = join.from.pub;
        rec.error = "";
    }
    save();
    devLog("join", "Verified challenge signature from " + join.from.name + " (" + String(join.from.deviceId).slice(0, 12) + "…) · nonce " + String(join.nonce).slice(0, 10) + "…" + (opts.via === "bluetooth" ? " · received over Bluetooth" : ""));
    // 2. Complete WebRTC when the original offer is still live. If the page
    // was reloaded or the ICE path is gone, the signed challenge/accept
    // exchange still completes and the encrypted mesh relay carries traffic.
    let direct = false;
    if (rt && join.answer) {
        try {
            await rt.pc.setRemoteDescription({ type: "answer", sdp: join.answer });
            rt.peerDeviceId = join.from.deviceId;
            rt.accepted = true;
            direct = true;
        }
        catch (e) {
            const msg = "WebRTC answer could not be applied (" + (e && e.message ? e.message : String(e)) + ") — continuing with the signed out-of-band accept and mesh relay";
            devLog("p2p", msg);
        }
    }
    else if (rt) {
        devLog("p2p", "Join response carried no WebRTC answer — continuing with the signed out-of-band accept and mesh relay");
    }
    ensureDeviceRecord(join.from, {
        state: "Connecting", lastSeen: now(),
        transport: direct ? "webrtc-direct" : "mesh-relay",
        addedAt: rec?.createdAt || now(), source: "invite",
    });
    if (direct && rt) {
        // Attach channel now (it may already be open) — hello authenticates the joiner.
        attachChannel(join.from.deviceId, rt.channel || rt.dc, { trusted: true });
    }
    // 3. Inviter signs the joiner's nonce + public key: proves this is the same user's own device.
    const identity = await getOrCreateIdentity();
    const acceptMsg = "lenslite-accept-v1|" + inviteId + "|" + join.nonce + "|" + join.from.pub;
    const sig = await signWithDeviceKey(identity.key, acceptMsg);
    const accept = {
        v: 1, kind: "accept", inviteId, sig, nonce: join.nonce,
        from: { deviceId: identity.id, name: identity.name, pub: identity.pub, e2ePub: identity.e2ePub || "", kind: "human", platform: identity.platform, fingerprint: publicFingerprintInfo(), cluster: clusterSummary() },
    };
    // Compact self-contained accept payload (also used as the copy/paste fallback code).
    const acceptCode = CONTROL_PREFIX + (await deflateB64(JSON.stringify(accept)));
    let sent = false;
    if (join.push) {
        const delivered = await deliverPush(join.push, {
            kind: "accept", inviteId, data: acceptCode,
            from: { deviceId: identity.id, name: identity.name },
            title: "Vision cluster invite accepted",
            body: identity.name + " signed your join challenge. Open Vision to finish connecting.",
        }, { ttl: 600 });
        if (delivered.ok)
            sent = true;
        else
            devLog("push", "Accept push delivery failed: " + (delivered.error || "unknown") + " — falling back to copy/paste code");
    }
    const manualCode = acceptCode;
    if (rec) {
        rec.status = "accepted";
        rec.error = "";
        rec.acceptedAt = now();
        rec.sent = sent;
        rec.transport = direct ? "webrtc-direct" : "mesh-relay";
        rec.acceptCode = sent ? "" : manualCode;
    }
    save();
    logEvent("Normal", "InviteSigned", "device/" + identity.id, "Signed join nonce for " + join.from.name + " — mutual device authentication complete");
    devLog("join", "Signed joining device's nonce · accept " + (sent ? "sent via Web Push" : "ready as copy/paste code") + (direct ? " · WebRTC accepted" : " · out-of-band / mesh-relay path"));
    // Wait briefly for the data channel so the UI can report online.
    let channelReady = false;
    if (direct && rt)
        channelReady = await waitChannelOpen(rt.channel || rt.dc, 12000).then(() => true).catch(() => false);
    if (channelReady) {
        const d = S.devices.find((x) => x.id === join.from.deviceId);
        if (d) {
            d.state = "Online";
            d.lastSeen = now();
            save();
        }
        devLog("p2p", "Direct WebRTC channel established with " + join.from.name);
    }
    else if (direct) {
        devLog("p2p", "Accept signature delivered, but the data channel has not opened yet — ICE may still be negotiating; mesh relay fallback remains available");
    }
    else {
        devLog("join", "Mutual challenge verified without a live WebRTC session — the device is trusted and can reconnect through the encrypted mesh relay");
    }
    return { ok: true, sent, manualCode, direct };
}
/** Manual fallback: inviter pastes the joiner's LL1 code. */
export async function submitManualJoin(inviteId, code, opts = {}) {
    try {
        const join = await decodeControl(code);
        if (join.kind !== "join")
            return { ok: false, error: "That is not a join response code" };
        const res = await acceptJoin(inviteId, join, opts);
        const rec = S.invites.find((i) => i.id === inviteId);
        return {
            ok: res.ok,
            error: res.error,
            acceptCode: res.ok ? res.manualCode : undefined,
            peerName: rec?.peerName || join.from?.name || "",
            peerDeviceId: rec?.peerDeviceId || join.from?.deviceId || "",
        };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}
/* ============================================================
   Join flow (joining device side)
   ============================================================ */
export async function joinWithInvite(codeOrLink, opts = {}) {
    const skipPush = !!opts?.skipPush;
    if (!(await requireIdentity("joining a cluster")))
        return { ok: false, error: "identity verification required" };
    let invite;
    try {
        invite = await decodeControl(codeOrLink);
    }
    catch (e) {
        return { ok: false, error: "Invalid invite: " + (e && e.message ? e.message : String(e)) };
    }
    if (!invite || invite.kind !== "invite" || !invite.id || !invite.from || !invite.from.pub) {
        return { ok: false, error: "Invite payload is missing required fields" };
    }
    if (invite.from.deviceId === (await getOrCreateIdentity()).id) {
        return { ok: false, error: "This invite was created by this same device" };
    }
    const identity = await getOrCreateIdentity();
    const jr = { invite, join: null, pc: null, channel: null, acceptVerified: false };
    let answer = "";
    let webrtcError = "";
    if (!invite.sdp) {
        webrtcError = "invite carries no WebRTC offer";
        devLog("p2p", "Invite has no WebRTC offer — using the signed out-of-band join and encrypted mesh relay");
    }
    else {
        try {
            const pc = createPeerConnection();
            jr.pc = pc;
            pc.ondatachannel = (ev) => {
                jr.channel = ev.channel;
                if (jr.join)
                    void attachChannel(jr.invite.from.deviceId, ev.channel, { trusted: false });
                // Buffer channel until hello: attachChannel immediately, trust is granted by the verified accept signature.
            };
            await pc.setRemoteDescription({ type: "offer", sdp: invite.sdp });
            const localAnswer = await pc.createAnswer();
            await pc.setLocalDescription(localAnswer);
            await waitIceGathering(pc, 3000);
            answer = pc.localDescription?.sdp || "";
        }
        catch (e) {
            // A stale/invalid WebRTC offer must not block the signed out-of-band
            // handshake: the invite challenge/signature and mesh relay still work.
            webrtcError = e && e.message ? e.message : String(e);
            try {
                jr.pc?.close();
            }
            catch { /* ignore */ }
            jr.pc = null;
            jr.channel = null;
            answer = "";
            devLog("p2p", "WebRTC offer could not be applied (" + webrtcError + ") — continuing with signed manual/push join and mesh relay");
        }
    }
    const nonce = toB64url(randomBytes(24));
    const joinMsg = "lenslite-join-v1|" + invite.id + "|" + invite.challenge + "|" + identity.pub + "|" + nonce;
    const sig = await signWithDeviceKey(identity.key, joinMsg);
    const push = skipPush ? { capability: null, error: "" } : await thisDevicePushCapability();
    const join = {
        v: 1, kind: "join", inviteId: invite.id,
        from: {
            deviceId: identity.id, name: identity.name, pub: identity.pub, e2ePub: identity.e2ePub || "", kind: "human", platform: identity.platform,
            fingerprint: publicFingerprintInfo(),
        },
        answer,
        sig, nonce,
        push: push.capability || null,
    };
    jr.join = join;
    pendingJoins.set(invite.id, jr);
    if (jr.channel)
        void attachChannel(invite.from.deviceId, jr.channel, { trusted: false });
    if (jr.pc) {
        jr.pc.onconnectionstatechange = () => {
            const st = jr.pc?.connectionState;
            const rec = S.invites.find((i) => i.id === invite.id && i.direction === "join");
            if (rec)
                rec.peerState = st;
            if (st === "failed")
                devLog("p2p", "Join connection failed — direct ICE path unavailable");
        };
    }
    const createdAt = now();
    const rec = {
        id: invite.id, direction: "join", status: "waiting-accept", peerName: invite.from.name || "Unknown device", createdAt,
        peerDeviceId: invite.from.deviceId, peerPub: invite.from.pub, inviterPush: !!invite.push, pushReady: !!push.capability,
        fallbackCode: null,
        joinMeta: {
            inviteId: invite.id,
            inviterDeviceId: invite.from.deviceId,
            inviterPub: invite.from.pub,
            inviterName: invite.from.name || "Unknown device",
            challenge: invite.challenge,
            nonce,
            ourId: identity.id,
            ourPub: identity.pub,
            webrtcError,
            via: opts.via || "",
            createdAt,
        },
    };
    S.invites = [rec, ...S.invites.filter((i) => i.id !== invite.id)];
    save();
    devLog("join", "Invite decoded · inviter " + invite.from.name + " · signed challenge " + String(invite.challenge).slice(0, 10) + "… · nonce " + nonce.slice(0, 10) + "…");
    let sent = false;
    let manualCode;
    const signalData = await encodeControl(join);
    if (skipPush) {
        rec.status = "manual";
        // encodeControl() already prepends the LL1. prefix — do not add another.
        manualCode = signalData;
        rec.fallbackCode = manualCode;
        devLog("join", "Join challenge prepared for " + (opts.via || "out-of-band") + " handoff · no push needed");
    }
    else if (invite.push) {
        const delivered = await deliverPush(invite.push, {
            kind: "join", inviteId: invite.id, data: signalData,
            from: { deviceId: identity.id, name: identity.name },
            title: "Vision cluster invite", body: identity.name + " wants to join your cluster. Open Vision to approve the mutual challenge.",
        }, { ttl: 600, urgency: "high" });
        if (delivered.ok)
            sent = true;
        else {
            devLog("push", "Join push delivery failed: " + (delivered.error || "unknown") + " — use the copy/paste join code instead");
            manualCode = signalData;
            rec.status = "manual";
            rec.fallbackCode = manualCode;
        }
    }
    else {
        devLog("push", "Invite carries no push capability — use the copy/paste join code");
        manualCode = signalData;
        rec.status = "manual";
        rec.fallbackCode = manualCode;
    }
    save();
    return { ok: true, sent, manualCode, joinCode: signalData, inviter: invite.from.name, webrtcError: webrtcError || undefined };
}
/** Manual fallback: joiner pastes the inviter's accept code. */
export async function submitManualAccept(code) {
    try {
        let obj = await decodeControl(code);
        if (obj && obj.body && obj.kind === "accept")
            obj = await decodeControl(obj.body);
        if (!obj || obj.kind !== "accept")
            return { ok: false, error: "That is not an accept response code" };
        const r = await handleAcceptSignal(obj);
        return r;
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}
async function handleAcceptSignal(accept) {
    if (!accept || accept.kind !== "accept")
        return { ok: false, error: "not an accept signal" };
    const inviteId = String(accept.inviteId || "");
    const jr = pendingJoins.get(inviteId);
    const rec = S.invites.find((i) => i.id === inviteId && i.direction === "join");
    const meta = rec?.joinMeta || null;
    const expectedPub = jr?.invite?.from?.pub || meta?.inviterPub || "";
    const expectedDeviceId = jr?.invite?.from?.deviceId || meta?.inviterDeviceId || rec?.peerDeviceId || "";
    const ourNonce = jr?.join?.nonce || meta?.nonce || "";
    const ourPub = jr?.join?.from?.pub || meta?.ourPub || "";
    if (!expectedPub || !ourNonce || !ourPub || !expectedDeviceId) {
        const error = "No pending join record for invite " + inviteId.slice(0, 10) + "… — paste the join code again or recreate the invite";
        if (rec) {
            rec.status = "error";
            rec.error = error;
        }
        save();
        return { ok: false, error };
    }
    if (accept.from && ((accept.from.deviceId && accept.from.deviceId !== expectedDeviceId) || (accept.from.pub && accept.from.pub !== expectedPub))) {
        const error = "Accept came from a different device key than the invite";
        if (rec) {
            rec.status = "error";
            rec.error = error;
        }
        save();
        devLog("sec", error);
        return { ok: false, error };
    }
    const msg = "lenslite-accept-v1|" + inviteId + "|" + ourNonce + "|" + ourPub;
    const valid = await verifyDeviceSignature(expectedPub, msg, accept.sig);
    if (!valid) {
        const error = "Inviter's signature over our nonce did not verify";
        if (rec) {
            rec.status = "error";
            rec.error = error;
        }
        save();
        devLog("sec", error);
        return { ok: false, error };
    }
    if (jr) {
        jr.acceptVerified = true;
        jr.acceptSig = accept.sig;
    }
    const info = accept.from
        ? { ...accept.from, deviceId: expectedDeviceId, pub: expectedPub, name: accept.from.name || rec?.peerName || "Unknown device" }
        : { deviceId: expectedDeviceId, pub: expectedPub, name: rec?.peerName || "Unknown device" };
    const channel = jr?.channel || null;
    const channelOpen = !!(channel && channel.readyState === "open");
    ensureDeviceRecord({ ...info, cluster: info.cluster || null }, {
        state: channelOpen ? "Online" : "Offline",
        lastSeen: now(),
        transport: channel ? "webrtc-direct" : "mesh-relay",
        addedAt: rec?.createdAt || now(),
        source: "joined",
    });
    if (rec)
        rec.transport = channel ? "webrtc-direct" : "mesh-relay";
    // Attach / promote channel now that the inviter has proven possession of its fixed key.
    if (jr && channel) {
        const entry = peerFor(expectedDeviceId);
        if (entry.channel !== channel)
            await attachChannel(expectedDeviceId, channel, { trusted: true });
        else if (channel.readyState === "open") {
            const d = S.devices.find((x) => x.id === expectedDeviceId);
            if (d) {
                d.state = "Online";
                d.lastSeen = now();
                save();
            }
            void sendHello(expectedDeviceId, channel);
        }
    }
    if (rec) {
        rec.status = "accepted";
        rec.error = "";
        rec.acceptedAt = now();
        rec.acceptSig = accept.sig;
    }
    save();
    const via = channel ? "direct WebRTC" : "mesh relay / out-of-band";
    devLog("sec", "Verified inviter's signature over our nonce · mutual device authentication complete with " + info.name + " (" + via + ")");
    logEvent("Normal", "DeviceTrusted", "device/" + expectedDeviceId, "Mutually authenticated trusted device " + info.name + " via " + via);
    toast("Device joined: " + info.name, "ok");
    if (!jr)
        void import("./relay").then((m) => m.syncRelayPeers?.()).catch(() => { });
    return { ok: true, via: channel ? "webrtc" : "relay" };
}
/* ============================================================
   Direct peer chat transport (chat.js owns conversations/messages)
   ============================================================ */
let relayOnlineProbe = null;
/** Registered by relay.js once the encrypted gateway relay is initialised. */
export function setRelayOnlineProbe(fn) {
    relayOnlineProbe = typeof fn === "function" ? fn : null;
}
function directPeerOnline(deviceId) {
    const entry = peers.get(deviceId);
    return !!(entry && entry.online && entry.channel && entry.channel.readyState === "open");
}
export function isPeerOnline(deviceId) {
    if (directPeerOnline(deviceId))
        return true;
    try {
        return !!(relayOnlineProbe && relayOnlineProbe(deviceId));
    }
    catch {
        return false;
    }
}
export async function sendPeerMessage(deviceId, message) {
    const entry = peers.get(deviceId);
    if (entry && entry.channel && entry.channel.readyState === "open" && entry.online)
        return await sendChannel(entry.channel, { t: "chat", message });
    try {
        const relay = await import("./relay");
        await relay.sendRelayPayload(deviceId, { t: "chat", message });
        return true;
    }
    catch (e) {
        devLog("relay", "Relay send failed: " + (e && e.message ? e.message : String(e)));
        return false;
    }
}
/** Send one already-authenticated frame over an open direct WebRTC channel, if any. */
export async function sendDirectChannelPayload(deviceId, payload) {
    const entry = peers.get(deviceId);
    if (!entry || !entry.online || !entry.channel || entry.channel.readyState !== "open")
        return false;
    while (entry.channel.bufferedAmount > 512 * 1024)
        await sleep(12);
    return await sendChannel(entry.channel, payload);
}
/** Stream an attachment to a trusted peer in ordered base64url chunks. */
export async function sendPeerAttachment(deviceId, messageId, attachment, bytes) {
    const entry = peers.get(deviceId);
    const direct = !!(entry && entry.channel && entry.channel.readyState === "open" && entry.online);
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const CHUNK = 24 * 1024;
    const total = Math.max(1, Math.ceil(u8.length / CHUNK));
    const relay = direct ? null : await import("./relay");
    for (let index = 0; index < total; index++) {
        if (direct && entry.channel.readyState !== "open")
            throw new Error("Peer disconnected during transfer");
        if (direct) {
            while (entry.channel.bufferedAmount > 512 * 1024)
                await sleep(12);
        }
        const chunk = u8.subarray(index * CHUNK, Math.min(u8.length, (index + 1) * CHUNK));
        const frame = {
            t: "chat-chunk",
            messageId,
            attachmentId: attachment.id,
            name: attachment.name,
            mime: attachment.mime,
            size: u8.length,
            index,
            total,
            data: toB64url(chunk),
        };
        if (direct) {
            const ok = await sendChannel(entry.channel, frame);
            if (!ok)
                throw new Error("Could not send attachment chunk " + (index + 1) + "/" + total);
        }
        else {
            await relay.sendRelayPayload(deviceId, frame);
        }
    }
    return total;
}
/* ============================================================
   Incoming push / doorbell handling
   ============================================================ */
const seenSignals = new Set();
export async function handlePushPayload(payload) {
    if (!payload || typeof payload !== "object")
        return;
    if (payload.fcm === true || (payload.message && typeof payload.message === "object" && !payload.signal) || (payload.data && payload.from && !payload.signal)) {
        try {
            const mod = await import("./fcm");
            const res = await mod.handleFcmPushPayload(payload);
            if (res)
                devLog("fcm", "FCM ingress " + (res.accepted ? "accepted" : "rejected") + " (" + (res.status || 0) + ") from " + ((payload.from) || "fcm"));
            if (res)
                return;
        }
        catch (e) {
            devLog("fcm", "FCM ingress failed: " + (e && e.message ? e.message : String(e)));
            return;
        }
    }
    const env = payload.t === "lenslite" ? payload : payload;
    const signal = env.signal || env;
    const key = String(env.id || payload.id || "") + ":" + String(signal.kind || "");
    if (seenSignals.has(key))
        return;
    seenSignals.add(key);
    if (seenSignals.size > 200) {
        const first = seenSignals.values().next().value;
        if (first)
            seenSignals.delete(first);
    }
    const fromName = signal.from && signal.from.name ? signal.from.name : "unknown device";
    S.signalLog = [{ id: uid("sig"), ts: now(), kind: signal.kind || "signal", from: fromName, summary: signal.title || signal.body || "" }, ...(S.signalLog || [])].slice(0, 100);
    save();
    if (!signal || !signal.kind)
        return;
    devLog("signal", "Doorbell: " + signal.kind + " from " + fromName);
    if (signal.kind === "accept") {
        try {
            let obj = null;
            if (signal.data) {
                obj = await decodeControl(signal.data);
                if (obj && obj.body && obj.kind !== "accept")
                    obj = await decodeControl(obj.body);
            }
            else {
                // Compact form: accept fields inline in the signal.
                obj = { kind: "accept", inviteId: signal.inviteId, sig: signal.sig, nonce: signal.nonce, from: signal.from };
            }
            if (obj && obj.kind === "accept")
                await handleAcceptSignal(obj);
        }
        catch (e) {
            devLog("signal", "Could not process accept signal: " + (e && e.message ? e.message : String(e)));
        }
        return;
    }
    if (signal.kind === "join") {
        try {
            if (!signal.data)
                return;
            const join = await decodeControl(signal.data);
            if (join && join.kind === "join")
                await acceptJoin(join.inviteId, join);
        }
        catch (e) {
            devLog("signal", "Could not process join signal: " + (e && e.message ? e.message : String(e)));
        }
        return;
    }
    if (signal.kind === "wake") {
        devLog("signal", "Wake doorbell from " + fromName);
        return;
    }
}
async function drainPushInbox() {
    const items = await pushInboxAll();
    for (const item of items) {
        try {
            await handlePushPayload(item.payload);
        }
        catch {
            /* keep processing */
        }
        await pushInboxDelete(item.id);
    }
}
/** Wire the service worker + push inbox. Safe to call once during boot. */
export async function initDeviceLayer() {
    try {
        await registerServiceWorker();
    }
    catch {
        /* service worker optional */
    }
    if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
        navigator.serviceWorker.addEventListener("message", (ev) => {
            const data = ev.data || {};
            if (data.type === "lenslite-push" && data.payload)
                void handlePushPayload(data.payload);
            if (data.type === "lenslite-wake") {
                devLog("signal", "Notification clicked — waking console");
                void drainPushInbox();
            }
        });
    }
    void drainPushInbox();
}
/* ============================================================
   Device management
   ============================================================ */
export function removeDevice(id) {
    const rec = S.devices.find((d) => d.id === id);
    const entry = peers.get(id);
    if (entry) {
        stopPing(entry);
        try {
            entry.channel?.close();
        }
        catch { /* ignore */ }
        try {
            entry.pc?.close();
        }
        catch { /* ignore */ }
        peers.delete(id);
    }
    S.devices = S.devices.filter((d) => d.id !== id);
    save();
    if (rec)
        devLog("p2p", "Removed device " + rec.name + " (" + id.slice(0, 12) + "…)");
}
export function cancelInvite(id) {
    const rt = offerRuntime.get(id);
    if (rt) {
        try {
            rt.pc.close();
        }
        catch { /* ignore */ }
        offerRuntime.delete(id);
    }
    const rec = S.invites.find((i) => i.id === id);
    if (rec)
        rec.status = "cancelled";
    if (rec && rec.direction === "join") {
        const jr = pendingJoins.get(id);
        if (jr) {
            try {
                jr.pc.close();
            }
            catch { /* ignore */ }
            pendingJoins.delete(id);
        }
    }
    save();
}
export function closeInvite(id) {
    S.invites = S.invites.filter((i) => i.id !== id);
    save();
}
export function clearDeviceLog() {
    S.deviceLog = [];
    S.signalLog = [];
    save();
}
export function onlinePeerCount() {
    return S.devices.filter((d) => d.state === "Online").length;
}
