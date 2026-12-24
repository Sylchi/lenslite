/* Bluetooth invite handoff for the Vision Android shell.
 *
 * Classic RFCOMM carries the existing signed `LL1.` invite/join/accept
 * payloads unchanged between two Android phones. The native bridge owns the
 * Bluetooth socket; this module orchestrates the same mutual challenge
 * verification used by QR, NFC, deeplinks and the encrypted mesh relay.
 * Browsers without the native bridge simply do not offer the Bluetooth path.
 */
import { nativeCall, nativeSupports } from "./native";
import { devLog, joinWithInvite, submitManualAccept, submitManualJoin } from "./devices";

const REQUIRED_METHODS = [
    "bluetoothHost",
    "bluetoothJoin",
    "bluetoothScan",
    "bluetoothSend",
    "bluetoothCancel",
];

export function bluetoothSupported() {
    return REQUIRED_METHODS.every((method) => nativeSupports(method));
}

function bridgeError(res, fallback) {
    return {
        ok: false,
        error: res?.error || fallback,
        cancelled: !!res?.cancelled,
    };
}

export async function bluetoothScanNearby(opts = {}) {
    if (!bluetoothSupported())
        return { ok: false, error: "Bluetooth pairing is available in the Vision Android app" };
    const durationMs = Math.max(3000, Math.min(20000, Number(opts.durationMs) || 8000));
    const res = await nativeCall("bluetoothScan", { durationMs }, durationMs + 20000);
    if (!res?.ok)
        return bridgeError(res, "Bluetooth scan failed");
    const devices = Array.isArray(res.devices)
        ? res.devices.filter((d) => d && typeof d.address === "string" && d.address)
            .map((d) => ({
                name: String(d.name || d.address),
                address: String(d.address),
                bonded: !!d.bonded,
                rssi: typeof d.rssi === "number" ? d.rssi : null,
            }))
        : [];
    return { ok: true, devices, locationDisabled: !!res.locationDisabled };
}

export async function bluetoothCancel() {
    if (!nativeSupports("bluetoothCancel"))
        return { ok: false, error: "Bluetooth cancellation is unavailable" };
    return await nativeCall("bluetoothCancel", {}, 10000);
}

async function closeBluetoothSession(sessionId) {
    if (!sessionId)
        return;
    try {
        await nativeCall("bluetoothSend", { sessionId, code: "" }, 15000);
    }
    catch {
        /* best effort close */
    }
}

/** Inviter side: send the invite over Bluetooth, verify the returned signed
 * join, and return the signed accept code on the same link. */
export async function hostInviteOverBluetooth({ inviteId, code } = {}) {
    if (!bluetoothSupported())
        return { ok: false, error: "Bluetooth pairing is available in the Vision Android app" };
    if (!inviteId || !code)
        return { ok: false, error: "Create an invite before starting Bluetooth pairing" };
    const host = await nativeCall("bluetoothHost", { code: String(code) }, 420000);
    if (!host?.ok)
        return bridgeError(host, "Could not start Bluetooth invite handoff");
    const sessionId = String(host.sessionId || "");
    try {
        const joined = await submitManualJoin(String(inviteId), String(host.code || ""), { via: "bluetooth" });
        if (!joined.ok) {
            await closeBluetoothSession(sessionId);
            return { ok: false, error: joined.error || "Bluetooth join response was rejected" };
        }
        const acceptCode = joined.acceptCode || "";
        if (!acceptCode) {
            await closeBluetoothSession(sessionId);
            return { ok: false, error: "No signed accept code was produced for the Bluetooth device" };
        }
        const sent = await nativeCall("bluetoothSend", { sessionId, code: acceptCode }, 60000);
        if (!sent?.ok)
            return bridgeError(sent, "Could not return the signed accept code over Bluetooth");
        const peerName = host.peerName || joined.peerName || "nearby device";
        devLog("bluetooth", "Bluetooth invite handoff complete with " + peerName + " · signed join verified and accept returned");
        return {
            ok: true,
            peerName,
            peerDeviceId: joined.peerDeviceId || host.peerDeviceId || "",
            acceptCode,
        };
    }
    catch (e) {
        await closeBluetoothSession(sessionId);
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}

/** Joiner side: connect to a nearby Vision host, decode its invite, sign the
 * challenge, return the join over Bluetooth and verify the signed accept. */
export async function joinInviteOverBluetooth({ address } = {}) {
    if (!bluetoothSupported())
        return { ok: false, error: "Bluetooth pairing is available in the Vision Android app" };
    if (!address)
        return { ok: false, error: "Choose a nearby Bluetooth device first" };
    const conn = await nativeCall("bluetoothJoin", { address: String(address) }, 180000);
    if (!conn?.ok)
        return bridgeError(conn, "Could not connect over Bluetooth");
    const sessionId = String(conn.sessionId || "");
    try {
        const joined = await joinWithInvite(String(conn.code || ""), { skipPush: true, via: "bluetooth" });
        if (!joined.ok) {
            await closeBluetoothSession(sessionId);
            return { ok: false, error: joined.error || "Invite received over Bluetooth was rejected" };
        }
        const joinCode = joined.manualCode || joined.joinCode || "";
        if (!joinCode) {
            await closeBluetoothSession(sessionId);
            return { ok: false, error: "Could not prepare the signed join response" };
        }
        const exchange = await nativeCall("bluetoothSend", { sessionId, code: joinCode }, 360000);
        if (!exchange?.ok)
            return bridgeError(exchange, "Inviter did not finish the Bluetooth handshake");
        if (!exchange.code)
            return { ok: false, error: "Inviter closed the Bluetooth handoff without an accept code" };
        const accepted = await submitManualAccept(String(exchange.code));
        if (!accepted.ok)
            return { ok: false, error: accepted.error || "Inviter's accept signature did not verify" };
        const inviter = joined.inviter || conn.peerName || "nearby device";
        devLog("bluetooth", "Joined " + inviter + " over Bluetooth · inviter signature verified");
        return {
            ok: true,
            inviter,
            peerName: conn.peerName || inviter,
            joinCode,
            acceptCode: String(exchange.code),
            via: "bluetooth",
        };
    }
    catch (e) {
        await closeBluetoothSession(sessionId);
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}
