/* Trusted shell-owned overlays.
 *
 * These surfaces live in the host shell and are intentionally absent from the
 * `lenslite-ui/v1` module protocol, the WASI manifest capability list and the
 * `lens` WASI import module. WASI modules cannot open, replace or dismiss them;
 * only host code imports these request functions.
 *
 * Each request returns a promise that settles when the user completes or
 * cancels the overlay. Gating surfaces (identity verification and transaction
 * signing) outrank general surfaces (calls, replies and action notifications),
 * and requests that arrive while another overlay is open wait in priority
 * order. */
import { createSignal } from "solid-js";
export const OVERLAY_PRIORITY = {
    identity: 100,
    transaction: 90,
    "incoming-call": 70,
    reply: 50,
    notification: 40,
};
const [shellOverlayList, setShellOverlayList] = createSignal([]);
export { shellOverlayList };
let overlaySeq = 0;
const overlayTimers = new Map();
function nextOverlayId(kind, seq) {
    return "overlay-" + kind + "-" + seq;
}
function pushOverlay(record) {
    setShellOverlayList([...shellOverlayList(), record]);
    if (record.kind === "notification") {
        const timeout = Number(record.request.timeoutMs || 0);
        if (timeout > 0) {
            overlayTimers.set(record.id, setTimeout(() => dismissOverlay(record.id), timeout));
        }
    }
}
export function overlayCount() {
    return shellOverlayList().length;
}
export function activeOverlay() {
    const list = shellOverlayList();
    if (!list.length)
        return null;
    let best = list[0];
    for (const item of list) {
        if (item.priority > best.priority ||
            (item.priority === best.priority &&
                (item.createdAt < best.createdAt ||
                    (item.createdAt === best.createdAt && item.seq < best.seq)))) {
            best = item;
        }
    }
    return best;
}
export function finishOverlay(id, result) {
    const list = shellOverlayList();
    const record = list.find((item) => item.id === id);
    if (!record)
        return;
    const timer = overlayTimers.get(id);
    if (timer) {
        clearTimeout(timer);
        overlayTimers.delete(id);
    }
    setShellOverlayList(list.filter((item) => item.id !== id));
    record.resolve(result);
}
export function dismissOverlay(id) {
    const record = shellOverlayList().find((item) => item.id === id);
    if (!record)
        return;
    try {
        record.cancel?.();
    }
    catch {
        /* dismissal still resolves the pending request */
    }
    finishOverlay(id, record.dismissResult);
}
function baseRecord(kind, appName, dismissResult, resolve, cancel) {
    overlaySeq += 1;
    return {
        id: nextOverlayId(kind, overlaySeq),
        kind,
        priority: OVERLAY_PRIORITY[kind],
        createdAt: Date.now(),
        seq: overlaySeq,
        appName,
        cancel,
        dismissResult,
        resolve,
    };
}
async function hostFingerprintVerify() {
    const [devices, store] = await Promise.all([import("./devices"), import("./store")]);
    const ok = await devices.fpVerify();
    if (!ok)
        throw new Error(store.S.fingerprint?.error || "Fingerprint was not recognised");
    return ok;
}
export function requestIdentityVerification(request) {
    const otp = request.otp
        ? { ...request.otp, length: Math.max(4, Math.min(12, Math.round(request.otp.length || 6))) }
        : undefined;
    const securityKey = request.securityKey;
    const platform = request.platform;
    const device = request.device;
    const hasFingerprint = typeof request.fingerprint === "function";
    const available = [];
    if (hasFingerprint || (!otp && !securityKey && !platform && !device))
        available.push("fingerprint");
    if (platform)
        available.push("platform");
    if (device)
        available.push("device");
    if (otp)
        available.push("otp");
    if (securityKey)
        available.push("security-key");
    const requested = request.methods && request.methods.length
        ? Array.from(new Set(request.methods))
        : available;
    const methods = requested.filter((method) => method === "fingerprint"
        ? true
        : method === "platform"
            ? !!platform
            : method === "device"
                ? !!device
                : method === "otp"
                    ? !!otp
                    : method === "security-key"
                        ? !!securityKey
                        : false);
    if (!methods.length) {
        return Promise.resolve({
            ok: false,
            error: "No identity verification method is configured for this request",
        });
    }
    const fingerprint = hasFingerprint ? request.fingerprint : hostFingerprintVerify;
    const normalized = {
        ...request,
        methods,
        fingerprint,
        platform,
        device,
        otp,
        securityKey,
    };
    return new Promise((resolve) => {
        const base = baseRecord("identity", request.appName, { ok: false, cancelled: true }, resolve);
        const record = {
            ...base,
            kind: "identity",
            title: request.appName || "Verify your identity",
            request: normalized,
        };
        pushOverlay(record);
    });
}
export function requestTransactionSigning(request) {
    return new Promise((resolve) => {
        const base = baseRecord("transaction", request.appName, { ok: false, cancelled: true }, resolve);
        const record = {
            ...base,
            kind: "transaction",
            request,
        };
        pushOverlay(record);
    });
}
export function requestIncomingCall(request) {
    return new Promise((resolve) => {
        let declinedSent = false;
        const sendDecline = () => {
            if (declinedSent)
                return;
            declinedSent = true;
            try {
                void Promise.resolve(request.onDecline?.()).catch(() => { });
            }
            catch {
                /* the call is still declined locally */
            }
        };
        const base = baseRecord("incoming-call", request.appName, { accepted: false, declined: true }, resolve, sendDecline);
        const record = {
            ...base,
            kind: "incoming-call",
            request,
        };
        pushOverlay(record);
    });
}
export function showActionNotification(request) {
    return new Promise((resolve) => {
        const base = baseRecord("notification", request.appName, { action: null, dismissed: true }, resolve);
        const record = {
            ...base,
            kind: "notification",
            request,
        };
        pushOverlay(record);
    });
}
export function requestReply(request) {
    return new Promise((resolve) => {
        const base = baseRecord("reply", request.appName, { ok: false, cancelled: true }, resolve);
        const record = {
            ...base,
            kind: "reply",
            request,
        };
        pushOverlay(record);
    });
}
