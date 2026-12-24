/* Local-first direct messaging between trusted devices.
 *
 * Conversations and message metadata live in the persisted cluster document;
 * attachment bytes live in the IndexedDB `attachments` object store so large
 * photos/videos never bloat the state snapshot. Transport is the authenticated
 * WebRTC data channel from devices.js: text arrives in one frame, attachments
 * are chunked into small ordered frames and reassembled on the peer.
 */
import { S, save, idbGet, idbPut, idbDel } from "./store";
import { now, uid } from "./core";
import { toast } from "./toast";
import { formatMesh } from "./wallet";
import { chargeSymbolsForMessage, refreshTimeWallet, transferTimeTokens } from "./mesh-time";
import { generateAssistantReply, isAssistantId } from "./assistant";

const MIME_FALLBACK = "application/octet-stream";
const MAX_ATTACHMENT_BYTES = 250 * 1024 * 1024;
const pendingIncoming = new Map();

function logChat(text) {
    S.deviceLog = [{ id: uid("dl"), ts: now(), kind: "chat", text }, ...(S.deviceLog || [])].slice(0, 160);
    save();
}

function cleanBytes(value) {
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (value && value.buffer instanceof ArrayBuffer)
        return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
    return new Uint8Array(value || []);
}

export function chatById(id) {
    return (S.chats || []).find((c) => c.id === id) || null;
}
export function activeChat() {
    return chatById(S.ui?.activeChatId) || null;
}
export function messagesFor(chatId) {
    return (S.messages || []).filter((m) => m.chatId === chatId);
}
export function lastMessageFor(chatId) {
    const list = messagesFor(chatId);
    return list.length ? list[list.length - 1] : null;
}
export function unreadCountFor(chatId) {
    return (S.messages || []).filter((m) => m.chatId === chatId && m.from !== "me" && !m.readAt).length;
}
export function unreadChatCount() {
    return (S.chats || []).reduce((sum, c) => sum + Math.max(0, Number(c.unread || 0)), 0);
}
export function chatTitle(chat) {
    if (!chat)
        return "Chat";
    if (chat.kind === "self")
        return chat.title || "Notes to self";
    if (chat.deviceId) {
        const d = (S.devices || []).find((x) => x.id === chat.deviceId);
        if (d?.name)
            return d.name;
    }
    return chat.title || "Conversation";
}
export function chatSubtitle(chat) {
    if (!chat)
        return "";
    if (chat.kind === "self")
        return "Local · only on this device";
    const d = (S.devices || []).find((x) => x.id === chat.deviceId);
    if (!d)
        return "Not connected yet";
    const online = d.state === "Online";
    const isAgent = d.kind === "agent" || d.source === "agent";
    if (isAssistantId(d.id) || d.source === "assistant")
        return "Built-in assistant · runs in this browser";
    if (online) {
        if (isAgent) {
            const status = S.ui?.peerStatus?.[d.id];
            return status && status.text ? status.text : "AI assistant · online";
        }
        return d.transport === "mesh-relay" ? "Online · end-to-end encrypted relay" : "Online · direct WebRTC";
    }
    return "Offline · messages will queue";
}
export function messagePreview(message) {
    if (!message)
        return "No messages yet";
    if (message.kind === "transfer" && message.transfer) {
        const amount = formatMesh(Number(message.transfer.amountMicros) || 0);
        const label = (message.from === "me" ? "Sent " : "Received ") + amount + " MESH";
        return message.transfer.memo ? label + " · " + message.transfer.memo : label;
    }
    const atts = message.attachments || [];
    if (message.text && atts.length)
        return message.text.slice(0, 80);
    if (message.text)
        return message.text.slice(0, 100);
    if (!atts.length)
        return "Empty message";
    const a = atts[0];
    const label = message.kind === "image" || (a.mime || "").startsWith("image/") ? "Photo"
        : message.kind === "video" || (a.mime || "").startsWith("video/") ? "Video"
            : "File";
    return atts.length > 1 ? label + " · " + atts.length + " attachments" : label + " · " + (a.name || "attachment");
}
function chatColorFor(seed) {
    const palette = ["#3b82f6", "#8b5cf6", "#059669", "#d97706", "#db2777", "#0891b2", "#dc2626"];
    let h = 0;
    for (const ch of String(seed || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return palette[h % palette.length];
}
export function createChat(input = {}) {
    const deviceId = input.deviceId || null;
    if (deviceId) {
        const existing = (S.chats || []).find((c) => c.deviceId === deviceId && (c.kind || "direct") === "direct");
        if (existing)
            return existing;
    }
    const dev = deviceId ? (S.devices || []).find((d) => d.id === deviceId) : null;
    const chat = {
        id: uid("chat"),
        kind: input.kind || (deviceId ? "direct" : input.kind === "self" ? "self" : "direct"),
        title: String(input.title || dev?.name || (input.kind === "self" ? "Notes to self" : "New chat")).trim().slice(0, 80) || "Chat",
        deviceId,
        contactId: input.contactId || null,
        color: input.color || chatColorFor(deviceId || input.title || uid("c")),
        createdAt: now(),
        updatedAt: now(),
        lastPreview: "",
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        draft: "",
    };
    S.chats = [chat, ...(S.chats || []).filter((c) => c.id !== chat.id)];
    save();
    return chat;
}
export function ensureSelfChat() {
    return createChat({ kind: "self", title: "Notes to self" });
}
export function openChatWithDevice(deviceId) {
    const dev = (S.devices || []).find((d) => d.id === deviceId);
    const c = createChat({ deviceId, title: dev?.name || "Device chat" });
    S.ui.activeChatId = c.id;
    save();
    return c;
}
export function newChatCandidates() {
    const map = new Map();
    const assistantId = (S.contacts || []).find((c) => c.kind === "agent" && c.source === "assistant")?.deviceId || "";
    if (assistantId) {
        map.set(assistantId, {
            id: assistantId,
            name: "Assistant",
            subtitle: "Built-in browser assistant · local",
            kind: "agent",
            e2ePub: (S.devices || []).find((d) => d.id === assistantId)?.e2ePub || "",
        });
    }
    for (const d of S.devices || []) {
        if (!d.id || map.has(d.id))
            continue;
        map.set(d.id, {
            id: d.id,
            name: d.name || d.id,
            subtitle: d.kind === "agent" ? "Assistant" : (d.state === "Online" ? "Online device" : "Trusted device · offline"),
            kind: d.kind || "human",
            e2ePub: d.e2ePub || "",
        });
    }
    for (const c of S.mesh.contacts || []) {
        const id = c.nodeId || c.id;
        if (!id || map.has(id))
            continue;
        map.set(id, {
            id,
            name: c.name || id,
            subtitle: c.e2ePub ? "Mesh contact · encrypted relay" : "Mesh contact · re-share card for encryption key",
            kind: c.kind || "human",
            e2ePub: c.e2ePub || "",
        });
    }
    for (const c of S.contacts || []) {
        const id = c.deviceId || c.nodeId;
        if (!id || map.has(id))
            continue;
        map.set(id, {
            id,
            name: c.name || id,
            subtitle: c.kind === "agent" ? "Built-in assistant" : (c.e2ePub ? "Contact · encrypted relay" : "Contact · no mesh key yet"),
            kind: c.kind || "human",
            e2ePub: c.e2ePub || "",
        });
    }
    return [...map.values()].sort((a, b) => (a.kind === "agent" ? -1 : b.kind === "agent" ? 1 : 0) || a.name.localeCompare(b.name));
}
export function startSelfChat() {
    const c = ensureSelfChat();
    S.ui.activeChatId = c.id;
    save();
    return c;
}
export async function startChatWithPeer(peer) {
    if (!peer?.id)
        return null;
    let dev = (S.devices || []).find((d) => d.id === peer.id);
    if (!dev && peer.e2ePub) {
        dev = {
            id: peer.id,
            name: peer.name,
            pub: (S.contacts || []).find((c) => c.deviceId === peer.id || c.id === peer.id)?.pub || "",
            e2ePub: peer.e2ePub,
            kind: peer.kind || "human",
            source: peer.kind === "agent" ? "agent" : "contact",
            transport: "mesh-relay",
            state: "Offline",
            addedAt: Date.now(),
            lastSeen: 0,
        };
        S.devices = [...(S.devices || []), dev];
        save();
        const relay = await import("./relay");
        relay.syncRelayPeers();
    }
    return openChatWithDevice(peer.id);
}
export function updateChat(chatId, patch = {}) {
    const chat = chatById(chatId);
    if (!chat)
        return null;
    Object.assign(chat, patch);
    S.chats = S.chats.slice();
    save();
    return chat;
}
export function markChatRead(chatId) {
    const chat = chatById(chatId);
    if (!chat)
        return;
    chat.unread = 0;
    let changed = false;
    for (const m of S.messages || []) {
        if (m.chatId === chatId && m.from !== "me" && !m.readAt) {
            m.readAt = now();
            changed = true;
        }
    }
    if (changed || chat.unread)
        S.messages = S.messages.slice();
    save();
}
export function deleteChat(chatId) {
    const chat = chatById(chatId);
    S.chats = (S.chats || []).filter((c) => c.id !== chatId);
    S.messages = (S.messages || []).filter((m) => m.chatId !== chatId);
    if (S.ui?.activeChatId === chatId)
        S.ui.activeChatId = null;
    save();
    if (chat)
        toast("Conversation removed", "ok");
}
export function deleteMessage(messageId) {
    const msg = (S.messages || []).find((m) => m.id === messageId);
    if (!msg)
        return;
    const chat = chatById(msg.chatId);
    S.messages = S.messages.filter((m) => m.id !== messageId);
    if (chat) {
        const last = lastMessageFor(chat.id);
        chat.lastPreview = messagePreview(last);
        chat.updatedAt = last?.createdAt || chat.updatedAt;
    }
    save();
}

/* ---------------- attachments ---------------- */
export async function saveAttachment(file, meta = {}) {
    const bytes = cleanBytes(await file.arrayBuffer());
    if (bytes.length > MAX_ATTACHMENT_BYTES)
        throw new Error("Attachment exceeds the 250 MB local limit");
    return await storeAttachmentBytes(bytes, {
        name: meta.name || file.name || "attachment",
        mime: meta.mime || file.type || MIME_FALLBACK,
        size: bytes.length,
    });
}
export async function storeAttachmentBytes(bytes, meta = {}) {
    const u8 = cleanBytes(bytes);
    if (!u8.length)
        throw new Error("Cannot attach an empty file");
    const id = uid("att");
    const record = {
        id,
        name: String(meta.name || "attachment").slice(0, 220),
        mime: String(meta.mime || MIME_FALLBACK).slice(0, 120),
        size: u8.length,
        createdAt: now(),
    };
    try {
        await idbPut("attachments", { ...record, bytes: u8 }, id);
    }
    catch (e) {
        throw new Error("Could not store attachment: " + (e?.message || String(e)));
    }
    return { ...record, local: true, received: true };
}
export async function getAttachmentRecord(id) {
    try {
        return await idbGet("attachments", id);
    }
    catch {
        return null;
    }
}
export async function attachmentObjectUrl(id) {
    const rec = await getAttachmentRecord(id);
    if (!rec || !rec.bytes)
        return null;
    return URL.createObjectURL(new Blob([cleanBytes(rec.bytes)], { type: rec.mime || MIME_FALLBACK }));
}
export async function downloadAttachment(id, name) {
    const rec = await getAttachmentRecord(id);
    if (!rec)
        throw new Error("Attachment is not stored on this device yet");
    const url = URL.createObjectURL(new Blob([cleanBytes(rec.bytes)], { type: rec.mime || MIME_FALLBACK }));
    try {
        const a = document.createElement("a");
        a.href = url;
        a.download = name || rec.name || "attachment";
        a.click();
    }
    finally {
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
}
export async function removeAttachmentBytes(id) {
    try {
        await idbDel("attachments", id);
    }
    catch { /* best effort */ }
}

/* ---------------- sending ---------------- */
function outgoingPayload(message) {
    return {
        id: message.id,
        chatId: message.chatId,
        from: "me",
        kind: message.kind || "text",
        text: message.text || "",
        attachments: (message.attachments || []).map((a) => ({
            id: a.id, name: a.name, mime: a.mime, size: a.size, local: false, received: false,
        })),
        ...(message.transfer ? { transfer: { ...message.transfer } } : {}),
        createdAt: message.createdAt,
    };
}
function scheduleAssistantReply(chat, sourceMessage) {
    const assistantId = chat.deviceId;
    if (!S.ui.typing)
        S.ui.typing = {};
    S.ui.typing[assistantId] = { state: "working", at: now() };
    S.ui = { ...S.ui };
    const text = String(sourceMessage.text || "");
    const delay = 320 + Math.min(900, text.length * 12);
    setTimeout(() => {
        const clearTyping = () => {
            if (!S.ui?.typing?.[assistantId])
                return;
            const next = { ...S.ui.typing };
            delete next[assistantId];
            S.ui.typing = next;
            S.ui = { ...S.ui };
        };
        if (!chatById(chat.id)) {
            clearTyping();
            save();
            return;
        }
        const replyText = generateAssistantReply(text, { attachments: sourceMessage.attachments || [] });
        clearTyping();
        const reply = receivePeerChat(assistantId, {
            id: uid("msg"),
            from: assistantId,
            kind: "text",
            text: replyText,
            attachments: [],
            createdAt: now(),
        });
        const liveChat = chatById(chat.id);
        if (liveChat && S.ui?.activeChatId === chat.id && (typeof document === "undefined" || document.visibilityState === "visible")) {
            markMessageRead(reply.id);
            if (Number(liveChat.unread) > 0) {
                liveChat.unread = Math.max(0, (Number(liveChat.unread) || 0) - 1);
                S.chats = S.chats.slice();
            }
        }
        save();
    }, delay);
}

async function deliverMessage(message) {
    const chat = chatById(message.chatId);
    if (!chat)
        return false;
    message.error = "";
    if (chat.kind === "self" || !chat.deviceId) {
        message.status = "local";
        save();
        return true;
    }
    if (isAssistantId(chat.deviceId)) {
        message.status = "delivered";
        if (S.ui?.activeChatId === chat.id)
            message.readAt = now();
        save();
        scheduleAssistantReply(chat, message);
        return true;
    }
    const devices = await import("./devices");
    if (!devices.isPeerOnline(chat.deviceId)) {
        message.status = "pending";
        save();
        return false;
    }
    message.status = "sending";
    save();
    const ok = await devices.sendPeerMessage(chat.deviceId, outgoingPayload(message));
    if (!ok) {
        message.status = "pending";
        save();
        return false;
    }
    message.status = "sent";
    save();
    // Transfer attachment bytes after the message frame, in order.
    for (const att of message.attachments || []) {
        if (!att.local)
            continue;
        try {
            const rec = await getAttachmentRecord(att.id);
            if (!rec?.bytes)
                continue;
            await devices.sendPeerAttachment(chat.deviceId, message.id, {
                id: att.id, name: att.name, mime: att.mime, size: att.size,
            }, cleanBytes(rec.bytes));
        }
        catch (e) {
            message.error = "Attachment transfer failed: " + (e?.message || String(e));
            save();
            logChat("Attachment transfer failed for " + (att.name || att.id) + ": " + (e?.message || String(e)));
        }
    }
    return true;
}
export async function sendMessage(chatId, input = {}) {
    const chat = chatById(chatId);
    if (!chat)
        throw new Error("Conversation not found");
    const text = String(input.text || "").trim();
    const attachments = Array.isArray(input.attachments) ? input.attachments : [];
    const transfer = input.transfer && typeof input.transfer === "object" ? { ...input.transfer } : null;
    if (!text && !attachments.length && !transfer)
        return null;
    let kind = input.kind || (transfer ? "transfer" : "text");
    if (attachments.length) {
        const first = attachments[0];
        if ((first.mime || "").startsWith("image/"))
            kind = "image";
        else if ((first.mime || "").startsWith("video/"))
            kind = "video";
        else if (text)
            kind = "text";
        else
            kind = "file";
        if (attachments.some((a) => (a.mime || "").startsWith("video/")))
            kind = "video";
        else if (attachments.some((a) => (a.mime || "").startsWith("image/")) && !text)
            kind = "image";
    }
    const message = {
        id: uid("msg"),
        chatId,
        from: "me",
        kind,
        text,
        attachments,
        ...(transfer ? { transfer } : {}),
        status: "pending",
        createdAt: now(),
        error: "",
    };
    // Transferred symbols are paid from the sender's online-time credit.
    // Self notes stay local and free; peer text/attachments are charged before
    // the message is queued or delivered.
    if (chat.kind !== "self" && chat.deviceId && !isAssistantId(chat.deviceId)) {
        const charged = await chargeSymbolsForMessage({ text, attachments });
        if (charged.symbols) {
            message.symbols = charged.symbols;
            message.feeMicros = charged.feeMicros;
        }
    }
    S.messages = [...(S.messages || []), message];
    chat.lastPreview = messagePreview(message);
    chat.updatedAt = message.createdAt;
    if (chat.archived)
        chat.archived = false;
    S.chats = S.chats.slice();
    save();
    void deliverMessage(message).catch((e) => {
        message.status = "pending";
        message.error = e?.message || String(e);
        save();
    });
    return message;
}
export async function sendMeshTransfer(chatId, input = {}) {
    const chat = chatById(chatId);
    if (!chat)
        throw new Error("Conversation not found");
    if (!chat.deviceId || chat.kind === "self")
        throw new Error("Choose a contact conversation to send MESH");
    if (isAssistantId(chat.deviceId))
        throw new Error("The Assistant is built into this browser and has no MESH wallet");
    const amountMicros = Math.trunc(Number(input.amountMicros ?? input.meshMicros));
    if (!Number.isSafeInteger(amountMicros) || amountMicros <= 0)
        throw new Error("Enter a valid MESH amount");
    if (S.mesh?.status !== "connected")
        throw new Error("Connect to the mesh gateway to send MESH");
    const memo = String(input.memo || "").trim().slice(0, 200);
    const transferId = String(input.transferId || uid("trf"));
    const tor = await import("./tor-mesh");
    // Resolve the contact's bound Solana wallet through the mesh and send
    // time-credit MESH directly on-chain. The connected node only answers the
    // public binding; it never holds or moves the funds.
    const peerWallet = await tor.timePeerWallet(chat.deviceId);
    if (!peerWallet?.solPub)
        throw new Error("Recipient has not bound a Solana MESH wallet yet");
    const res = await transferTimeTokens({
        recipient: peerWallet.solPub,
        amountMicros,
        memo,
        to: chat.deviceId,
    });
    const transfer = {
        id: transferId,
        transferId,
        amountMicros,
        to: chat.deviceId,
        toWallet: res.recipient,
        txId: res.signature || "",
        memo,
        at: now(),
        status: "sent",
        already: false,
        chain: "solana",
    };
    const message = await sendMessage(chat.id, { kind: "transfer", transfer });
    return { message, transaction: { id: res.signature, amountMicros, kind: "transfer" }, wallet: null, recipient: { solPub: res.recipient } };
}
export async function retryMessage(messageId) {
    const message = (S.messages || []).find((m) => m.id === messageId);
    if (!message)
        return false;
    return await deliverMessage(message);
}
export async function flushPendingForDevice(deviceId) {
    const chats = (S.chats || []).filter((c) => c.deviceId === deviceId);
    for (const chat of chats) {
        const pending = (S.messages || []).filter((m) => m.chatId === chat.id && m.from === "me" && m.status === "pending");
        for (const msg of pending)
            await deliverMessage(msg).catch(() => false);
    }
}
export async function flushAllPending() {
    const pending = (S.messages || []).filter((m) => m.from === "me" && m.status === "pending");
    for (const msg of pending) {
        const chat = chatById(msg.chatId);
        if (chat?.deviceId)
            await deliverMessage(msg).catch(() => false);
    }
}
export function markChatDelivered(messageId) {
    const msg = (S.messages || []).find((m) => m.id === messageId);
    if (!msg)
        return;
    if (msg.status !== "delivered") {
        msg.status = "delivered";
        S.messages = S.messages.slice();
        save();
    }
}
export function markMessageRead(messageId) {
    const msg = (S.messages || []).find((m) => m.id === messageId);
    if (!msg || msg.readAt)
        return;
    msg.readAt = now();
    S.messages = S.messages.slice();
    save();
}

/* ---------------- receiving ---------------- */
export function receivePeerChat(deviceId, incoming) {
    const dev = (S.devices || []).find((d) => d.id === deviceId);
    let chat = (S.chats || []).find((c) => c.deviceId === deviceId && (c.kind || "direct") === "direct");
    if (!chat) {
        chat = {
            id: uid("chat"),
            kind: "direct",
            title: dev?.name || incoming.fromName || "Peer device",
            deviceId,
            contactId: null,
            color: chatColorFor(deviceId),
            createdAt: now(),
            updatedAt: now(),
            lastPreview: "",
            unread: 0,
            pinned: false,
            muted: false,
            archived: false,
            draft: "",
        };
        S.chats = [chat, ...(S.chats || [])];
    }
    const existing = (S.messages || []).find((m) => m.id === incoming.id);
    if (existing)
        return existing;
    const attachments = (incoming.attachments || []).map((a) => ({
        id: String(a.id || uid("att")),
        name: String(a.name || "attachment").slice(0, 220),
        mime: String(a.mime || MIME_FALLBACK).slice(0, 120),
        size: Number(a.size) || 0,
        local: false,
        received: false,
    }));
    const incomingTransfer = incoming.transfer && typeof incoming.transfer === "object" ? { ...incoming.transfer } : null;
    const message = {
        id: String(incoming.id || uid("msg")),
        chatId: chat.id,
        from: deviceId,
        kind: incoming.kind || "text",
        text: String(incoming.text || ""),
        attachments,
        ...(incomingTransfer ? { transfer: incomingTransfer } : {}),
        status: "delivered",
        createdAt: Number(incoming.createdAt) || now(),
        error: "",
    };
    S.messages = [...(S.messages || []), message];
    chat.lastPreview = messagePreview(message);
    chat.updatedAt = message.createdAt;
    chat.unread = (Number(chat.unread) || 0) + 1;
    if (message.kind === "transfer" && incomingTransfer) {
        const amount = formatMesh(Number(incomingTransfer.amountMicros) || 0);
        toast("Received " + amount + " MESH from " + chatTitle(chat), "ok");
        void import("./tor-mesh").then((m) => m.refreshWallet({ silent: true })).catch(() => { });
        void refreshTimeWallet({ silent: true }).catch(() => { });
    }
    else if (S.ui?.activeChatId !== chat.id) {
        if (!chat.muted)
            toast("New message from " + chatTitle(chat), "info");
    }
    S.chats = S.chats.slice();
    save();
    return message;
}
function appendIncomingChunk(messageId, attachmentId, index, total, data) {
    const key = messageId + "|" + attachmentId;
    let bucket = pendingIncoming.get(key);
    if (!bucket) {
        bucket = { parts: new Array(total), received: 0, total, messageId, attachmentId };
        pendingIncoming.set(key, bucket);
    }
    if (index < 0 || index >= bucket.total)
        return;
    if (bucket.parts[index] !== undefined)
        return;
    bucket.parts[index] = cleanBytes(data);
    bucket.received++;
}
export async function receivePeerAttachmentChunk(deviceId, frame) {
    const total = Math.max(1, Number(frame.total) || 0);
    const index = Number(frame.index) || 0;
    const messageId = String(frame.messageId || "");
    const attachmentId = String(frame.attachmentId || "");
    if (!messageId || !attachmentId)
        return;
    const data = frame.data ? fromB64Url(frame.data) : new Uint8Array();
    appendIncomingChunk(messageId, attachmentId, index, total, data);
    const key = messageId + "|" + attachmentId;
    const bucket = pendingIncoming.get(key);
    if (!bucket || bucket.received < bucket.total)
        return;
    pendingIncoming.delete(key);
    const totalBytes = bucket.parts.reduce((sum, part) => sum + (part ? part.length : 0), 0);
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of bucket.parts) {
        if (!part)
            continue;
        bytes.set(part, offset);
        offset += part.length;
    }
    const msg = (S.messages || []).find((m) => m.id === messageId);
    const att = msg?.attachments?.find((a) => a.id === attachmentId);
    try {
        await idbPut("attachments", {
            id: attachmentId,
            name: frame.name || att?.name || "attachment",
            mime: frame.mime || att?.mime || MIME_FALLBACK,
            size: bytes.length,
            createdAt: now(),
            bytes,
        }, attachmentId);
        if (att) {
            att.received = true;
            att.size = bytes.length;
            if (msg) {
                msg.attachments = msg.attachments.slice();
                S.messages = S.messages.slice();
            }
            save();
        }
        logChat("Received " + (frame.name || att?.name || "attachment") + " from " + (S.devices.find((d) => d.id === deviceId)?.name || deviceId));
        toast("Received " + (frame.name || att?.name || "attachment"), "ok");
    }
    catch (e) {
        logChat("Failed to store received attachment: " + (e?.message || String(e)));
    }
}
function fromB64Url(value) {
    const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
