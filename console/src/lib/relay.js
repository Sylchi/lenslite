/* Encrypted peer relay over the mesh gateway.
 *
 * The gateway authenticates each node with its device key and forwards opaque
 * peer frames. Chat messages and attachment chunks are wrapped in per-message
 * P-256 ECDH + AES-GCM envelopes here so the gateway only ever relays
 * ciphertext. Human peers that negotiated a direct WebRTC data channel keep
 * using it; relay is the fallback for peers without a direct channel.
 */
import { S, save } from "./store";
import { getOrCreateIdentity } from "./identity";
import { peerEnvelopeInfo, encryptPeerPayload, decryptPeerEnvelope } from "./e2e";
import { onPeerFrame, onPeerPresence, onMeshState, relaySendPeer, relayWatchPeers, relayPeerOnline, relayPeerPresence } from "./tor-mesh";
import { setRelayOnlineProbe } from "./devices";
import { now } from "./core";

let started = false;
let startPromise = null;
let ourId = "";
let ourKey = null;
let ourPub = "";

function safeDevLog(kind, text) {
    S.deviceLog = [{ id: "dl_" + Math.random().toString(36).slice(2, 10), ts: now(), kind, text }, ...(S.deviceLog || [])].slice(0, 160);
    save();
}

function normalizeId(value) {
    return String(value || "").trim();
}

export function peerE2ePub(nodeId) {
    const id = normalizeId(nodeId);
    if (!id)
        return "";
    const dev = (S.devices || []).find((d) => d.id === id);
    if (dev?.e2ePub)
        return dev.e2ePub;
    const mesh = (S.mesh.contacts || []).find((c) => c.id === id || c.nodeId === id || c.onion === id);
    if (mesh?.e2ePub)
        return mesh.e2ePub;
    const contact = (S.contacts || []).find((c) => c.id === id || c.nodeId === id || c.deviceId === id);
    return contact?.e2ePub || "";
}

export function relayStatusFor(nodeId) {
    return relayPeerPresence(nodeId);
}

export function isRelayPeerOnline(nodeId) {
    return relayPeerOnline(nodeId);
}

/** Collect every peer we may exchange relay traffic with and ask the gateway. */
export function syncRelayPeers() {
    const ids = new Set();
    for (const chat of S.chats || [])
        if (chat.deviceId)
            ids.add(chat.deviceId);
    for (const dev of S.devices || []) {
        if (dev.source === "assistant" || dev.transport === "local")
            continue;
        if (dev.source === "agent" || dev.kind === "agent" || dev.transport === "mesh-relay")
            ids.add(dev.id);
    }
    for (const c of S.mesh.contacts || [])
        if (c.nodeId)
            ids.add(c.nodeId);
    for (const c of S.contacts || [])
        if (c.nodeId && c.e2ePub && c.source !== "assistant")
            ids.add(c.nodeId);
    if (ourId)
        ids.delete(ourId);
    relayWatchPeers([...ids]);
}

async function handlePayload(from, payload) {
    if (!payload || typeof payload !== "object" || typeof payload.t !== "string")
        return;
    const chat = await import("./chat");
    if (payload.t === "chat") {
        const msg = payload.message;
        if (!msg || typeof msg !== "object" || !msg.id)
            return;
        chat.receivePeerChat(from, msg);
        void sendRelayPayload(from, { t: "chat-ack", messageId: msg.id, status: "delivered" }).catch(() => { });
        if (S.ui?.activeChatId && document.visibilityState === "visible") {
            const active = chat.chatById(S.ui.activeChatId);
            if (active?.deviceId === from) {
                chat.markChatRead(active.id);
                void sendRelayPayload(from, { t: "chat-read", messageId: msg.id }).catch(() => { });
            }
        }
        return;
    }
    if (payload.t === "chat-ack") {
        if (payload.messageId)
            chat.markChatDelivered(String(payload.messageId));
        if (payload.status === "read" && payload.messageId)
            chat.markMessageRead(String(payload.messageId));
        return;
    }
    if (payload.t === "chat-read") {
        if (payload.messageId)
            chat.markMessageRead(String(payload.messageId));
        return;
    }
    if (payload.t === "chat-chunk") {
        await chat.receivePeerAttachmentChunk(from, payload);
        return;
    }
    if (payload.t === "typing") {
        if (!S.ui.typing)
            S.ui.typing = {};
        const state = String(payload.state || "typing").slice(0, 24);
        if (!state || state === "idle") {
            delete S.ui.typing[from];
        }
        else {
            S.ui.typing[from] = { state, at: now() };
            setTimeout(() => {
                if (S.ui.typing?.[from]?.at && now() - S.ui.typing[from].at > 12000) {
                    delete S.ui.typing[from];
                    S.ui = { ...S.ui };
                    save();
                }
            }, 13000);
        }
        S.ui = { ...S.ui };
        return;
    }
    if (payload.t === "agent-status") {
        if (!S.ui.peerStatus)
            S.ui.peerStatus = {};
        S.ui.peerStatus[from] = { text: String(payload.text || "").slice(0, 160), state: String(payload.state || "").slice(0, 24), at: now() };
        S.ui = { ...S.ui };
        return;
    }
    if (payload.t.startsWith("storage-sync-")) {
        const storageSync = await import("./storage-sync");
        await storageSync.handleStorageSyncPayload(from, payload);
        return;
    }

}

async function handleFrame({ from, frame }) {
    const sender = normalizeId(from);
    if (!sender || !frame || typeof frame !== "object")
        return;
    if (!ourKey || !ourId)
        return;
    if (!frame.e2e || typeof frame.e2e !== "object") {
        safeDevLog("relay", "Dropped unencrypted relay frame from " + sender.slice(0, 12) + "…");
        return;
    }
    try {
        const payload = await decryptPeerEnvelope(ourKey, frame.e2e, sender, ourId);
        await handlePayload(sender, payload);
    }
    catch (e) {
        safeDevLog("relay", "Could not decrypt relay frame from " + sender.slice(0, 12) + "…: " + (e?.message || String(e)));
    }
}

function applyPresence(entry) {
    if (!entry || !entry.nodeId)
        return;
    const id = entry.nodeId;
    if (id === ourId)
        return;
    const existingDev = (S.devices || []).find((d) => d.id === id);
    if (existingDev?.source === "assistant" || existingDev?.transport === "local")
        return;
    const state = entry.online ? "Online" : "Offline";
    let dev = existingDev;
    if (!dev && entry.online && entry.kind && entry.kind !== "browser") {
        const contact = (S.contacts || []).find((c) => c.deviceId === id || c.nodeId === id || c.id === id);
        const mesh = (S.mesh.contacts || []).find((c) => c.nodeId === id || c.id === id);
        if (contact || mesh) {
            dev = {
                id,
                name: entry.name || contact?.name || mesh?.name || id,
                pub: contact?.pub || mesh?.pub || "",
                e2ePub: contact?.e2ePub || mesh?.e2ePub || "",
                kind: entry.kind,
                source: entry.kind === "agent" ? "agent" : "mesh",
                transport: "mesh-relay",
                state: "Offline",
                addedAt: now(),
                lastSeen: 0,
            };
            S.devices = [...(S.devices || []), dev];
        }
    }
    if (dev) {
        const wasOnline = dev.state === "Online";
        dev.state = state;
        if (entry.online) {
            dev.lastSeen = now();
            if (dev.name && entry.name && (dev.kind === "agent" || dev.source === "agent"))
                dev.name = entry.name;
            if (entry.kind === "agent") {
                dev.kind = "agent";
                dev.source = dev.source || "agent";
            }
            const caps = Array.isArray(entry.capabilities) ? entry.capabilities.slice(0, 32) : [];
            if (caps.length)
                dev.capabilities = caps;
            if (!wasOnline) {
                // Flush anything that queued while the peer was unreachable.
                import("./chat").then((m) => m.flushPendingForDevice(id)).catch(() => { });
            }
        }
        save();
    }
    const mesh = (S.mesh.contacts || []).find((c) => c.id === id || c.nodeId === id);
    if (mesh && entry.online) {
        mesh.lastSeen = now();
        S.mesh.contacts = S.mesh.contacts.slice();
        save();
    }
    if (entry.online) {
        if (!S.ui.presence)
            S.ui.presence = {};
        S.ui.presence[id] = { online: true, at: now() };
    }
    else if (S.ui.presence?.[id]) {
        S.ui.presence[id] = { online: false, at: now() };
    }
    S.ui = { ...S.ui };
}

async function start() {
    if (started)
        return;
    started = true;
    const identity = await getOrCreateIdentity();
    ourId = identity.id;
    ourKey = identity.e2ePrivateKey;
    ourPub = identity.e2ePub || S.device?.e2ePub || "";
    if (!ourKey || !ourPub) {
        safeDevLog("relay", "Peer relay disabled: device encryption key unavailable");
        return;
    }
    setRelayOnlineProbe((id) => isRelayPeerOnline(id));
    const storageSync = await import("./storage-sync");
    storageSync.initStorageSync();
    onPeerFrame((ev) => { void handleFrame(ev); });
    onPeerPresence(applyPresence);
    onMeshState((state) => {
        if (state === "connected") {
            syncRelayPeers();
            storageSync.notifyStorageMeshConnected();
            return;
        }
        // Gateway gone: relay-only peers are unreachable until we reconnect.
        for (const dev of S.devices || []) {
            if (dev.transport === "mesh-relay" || dev.source === "agent") {
                dev.state = "Offline";
            }
        }
        if (S.ui.presence) {
            for (const id of Object.keys(S.ui.presence))
                S.ui.presence[id] = { online: false, at: now() };
        }
        S.ui = { ...S.ui };
        save();
    });
    syncRelayPeers();
    if (S.mesh.status === "connected")
        storageSync.notifyStorageMeshConnected();
}

/** Wire relay listeners once after the device identity is available. */
export function initPeerRelay() {
    if (!startPromise)
        startPromise = start().catch((e) => {
            safeDevLog("relay", "Peer relay init failed: " + (e?.message || String(e)));
        });
    return startPromise;
}

/** Encrypt and send one payload to a known peer; throws with a clear reason. */
export async function sendRelayPayload(to, payload) {
    const target = normalizeId(to);
    const identity = await getOrCreateIdentity();
    const sender = identity.id || ourId;
    const recipientPub = peerE2ePub(target);
    if (!recipientPub) {
        const err = new Error("No end-to-end encryption key for this peer yet");
        err.code = "no_e2e_key";
        throw err;
    }
    if (S.mesh.status !== "connected")
        throw new Error("Mesh gateway is not connected");
    // Peer cards are exchanged inside the encrypted payload; the receiver needs
    // our E2E public key before it can encrypt a reply.
    const withSender = {
        ...payload,
        senderE2ePub: payload.senderE2ePub || ourPub || identity.e2ePub || "",
        senderPub: payload.senderPub || S.device?.pub || identity.pub || "",
        senderName: payload.senderName || S.device?.name || identity.name || "Vision device",
    };
    const e2e = await encryptPeerPayload(recipientPub, withSender, sender, target);
    const res = await relaySendPeer(target, { v: 1, e2e });
    return res;
}

export { peerEnvelopeInfo };
