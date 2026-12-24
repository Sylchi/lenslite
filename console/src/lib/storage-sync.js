/* Cross-device PersistentVolume sync over encrypted peer relay frames.
 *
 * Files stay in IndexedDB (`volumeFiles`) and are exchanged as an
 * end-to-end-encrypted manifest + chunked file transfer with last-write-wins
 * timestamps. Deletes are represented by tombstones persisted in cluster state
 * so a removed file does not resurrect from another device.
 */
import { S, save, volFilesSnapshot, volImportFile, volApplyTombstone, setStorageChangeHook } from "./store";
import { now, uid } from "./core";
import { toB64url, fromB64url } from "./e2e";

const CHUNK_BYTES = 16 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_FILES = 400;
const MAX_TRANSFER_CHUNKS = 512;
const MAX_MANIFEST_TOMBSTONES = 800;
const BROADCAST_DEBOUNCE_MS = 1200;

const pendingTransfers = new Map();
let transport = null;
let listening = false;
let broadcastTimer = null;
let broadcastQueued = false;
let transferSeq = 0;

export function setStorageSyncTransport(fn) {
    transport = typeof fn === "function" ? fn : null;
}

async function sendPayload(to, payload) {
    if (transport)
        return await transport(to, payload);
    try {
        const devices = await import("./devices");
        if (typeof devices.sendDirectChannelPayload === "function" && await devices.sendDirectChannelPayload(to, payload))
            return { ok: true, direct: true };
    }
    catch {
        /* fall back to encrypted mesh relay */
    }
    const relay = await import("./relay");
    return await relay.sendRelayPayload(to, payload);
}

function syncState() {
    if (!S.storageSync || typeof S.storageSync !== "object") {
        S.storageSync = {
            enabled: true, autoSync: true, lastSyncAt: 0, lastPeerId: "", lastResult: "",
            peers: {}, tombstones: {}, persisted: false,
        };
    }
    if (!S.storageSync.peers || typeof S.storageSync.peers !== "object")
        S.storageSync.peers = {};
    if (!S.storageSync.tombstones || typeof S.storageSync.tombstones !== "object")
        S.storageSync.tombstones = {};
    return S.storageSync;
}

function hashText(text) {
    const s = String(text ?? "");
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0") + ":" + s.length.toString(36);
}

function cleanKey(key) {
    const k = String(key || "");
    if (!k || k.length > 400 || k.includes(".."))
        return "";
    return k;
}

function fileKey(f) {
    return String(f.key || (f.ns + "/" + f.name + "/" + String(f.path || "").replace(/^\/+/, "")));
}

function peerStats(peerId) {
    const st = syncState();
    const prev = st.peers[peerId] && typeof st.peers[peerId] === "object" ? st.peers[peerId] : {};
    return {
        lastSyncAt: Number(prev.lastSyncAt) || 0,
        lastManifestAt: Number(prev.lastManifestAt) || 0,
        filesSent: Number(prev.filesSent) || 0,
        filesReceived: Number(prev.filesReceived) || 0,
        bytesSent: Number(prev.bytesSent) || 0,
        bytesReceived: Number(prev.bytesReceived) || 0,
        lastResult: typeof prev.lastResult === "string" ? prev.lastResult : "",
        lastError: typeof prev.lastError === "string" ? prev.lastError : "",
    };
}

function recordPeer(peerId, patch = {}) {
    const st = syncState();
    const prev = peerStats(peerId);
    const next = { ...prev };
    for (const [k, v] of Object.entries(patch)) {
        if (typeof v === "number")
            next[k] = k === "filesSent" || k === "filesReceived" || k === "bytesSent" || k === "bytesReceived"
                ? (Number(prev[k]) || 0) + v
                : v;
        else if (typeof v === "string")
            next[k] = v.slice(0, 240);
    }
    st.peers[peerId] = next;
    return next;
}

function setResult(text, peerId) {
    const st = syncState();
    st.lastResult = String(text || "").slice(0, 240);
    if (peerId)
        st.lastPeerId = peerId;
    st.lastSyncAt = now();
    recordPeer(peerId || st.lastPeerId || "local", { lastSyncAt: now(), lastResult: st.lastResult, lastError: "" });
    save();
}

/** Local snapshot metadata advertised to peers (no file contents). */
export function localStorageManifest() {
    const st = syncState();
    const files = volFilesSnapshot()
        .slice(0, MAX_SYNC_FILES)
        .map((f) => ({
            key: fileKey(f),
            ns: f.ns,
            name: f.name,
            path: f.path,
            updatedAt: Number(f.updatedAt) || 0,
            size: String(f.content ?? "").length,
            hash: hashText(f.content),
        }))
        .filter((f) => cleanKey(f.key));
    const tombstones = {};
    for (const [k, ts] of Object.entries(st.tombstones || {}).slice(-MAX_MANIFEST_TOMBSTONES)) {
        if (cleanKey(k) && Number(ts) > 0)
            tombstones[k] = Number(ts);
    }
    return { files, tombstones, sentAt: now() };
}

function localFileByKey() {
    const map = new Map();
    for (const f of volFilesSnapshot()) {
        const key = fileKey(f);
        map.set(key, { ...f, key, hash: hashText(f.content), size: String(f.content ?? "").length });
    }
    return map;
}

async function sendFile(to, file, reqId = "") {
    if (!file)
        return false;
    const text = String(file.content ?? "");
    if (text.length > MAX_FILE_BYTES)
        throw new Error("File too large to sync (" + text.length + " bytes)");
    const bytes = new TextEncoder().encode(text);
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    if (total > MAX_TRANSFER_CHUNKS)
        throw new Error("File needs too many chunks");
    const transferId = reqId ? reqId + ":" + file.key : uid("sst");
    const hash = file.hash || hashText(text);
    for (let index = 0; index < total; index++) {
        const chunk = bytes.subarray(index * CHUNK_BYTES, Math.min(bytes.length, (index + 1) * CHUNK_BYTES));
        await sendPayload(to, {
            t: "storage-sync-chunk",
            reqId: reqId || "",
            transferId,
            key: file.key,
            ns: file.ns,
            name: file.name,
            path: file.path,
            updatedAt: Number(file.updatedAt) || now(),
            hash,
            size: bytes.length,
            index,
            total,
            data: toB64url(chunk),
        });
    }
    return true;
}

/** Compare a remote manifest with local storage; request, push and delete. */
async function handleManifest(from, payload) {
    if (!syncState().enabled)
        return;
    const remoteFilesList = Array.isArray(payload.files) ? payload.files.slice(0, MAX_SYNC_FILES) : [];
    const remoteFiles = new Map();
    for (const raw of remoteFilesList) {
        if (!raw || typeof raw !== "object")
            continue;
        const key = cleanKey(raw.key);
        if (!key || !raw.ns || !raw.name)
            continue;
        remoteFiles.set(key, {
            key,
            ns: String(raw.ns),
            name: String(raw.name),
            path: String(raw.path || "/"),
            updatedAt: Math.max(1, Number(raw.updatedAt) || 0),
            size: Math.max(0, Number(raw.size) || 0),
            hash: String(raw.hash || ""),
        });
    }
    const remoteTombstones = {};
    if (payload.tombstones && typeof payload.tombstones === "object") {
        for (const [k, v] of Object.entries(payload.tombstones).slice(-MAX_MANIFEST_TOMBSTONES)) {
            const key = cleanKey(k);
            const ts = Math.max(0, Number(v) || 0);
            if (key && ts)
                remoteTombstones[key] = ts;
        }
    }
    recordPeer(from, { lastManifestAt: now(), lastSyncAt: now() });

    const localBefore = localFileByKey();
    const localTombstones = { ...(syncState().tombstones || {}) };
    let tombstonesApplied = 0;
    for (const [key, ts] of Object.entries(remoteTombstones)) {
        const localFile = localBefore.get(key);
        const localTs = Number(localTombstones[key] || 0);
        if (ts > localTs && (!localFile || localFile.updatedAt <= ts)) {
            if (volApplyTombstone(key, ts)) {
                tombstonesApplied++;
                localBefore.delete(key);
                localTombstones[key] = ts;
            }
            else {
                localTombstones[key] = Math.max(localTs, ts);
                syncState().tombstones[key] = Math.max(Number(syncState().tombstones[key] || 0), ts);
            }
        }
    }

    const local = localFileByKey();
    const need = [];
    const push = [];
    for (const [key, rf] of remoteFiles) {
        const lf = local.get(key);
        const localTomb = Number(localTombstones[key] || 0);
        if (localTomb >= rf.updatedAt)
            continue;
        if (!lf) {
            need.push(key);
            continue;
        }
        if (rf.updatedAt > lf.updatedAt) {
            need.push(key);
        }
        else if (lf.updatedAt > rf.updatedAt) {
            push.push(lf);
        }
        else if (rf.hash && lf.hash && rf.hash !== lf.hash) {
            if (rf.hash > lf.hash)
                need.push(key);
            else
                push.push(lf);
        }
    }
    const localRaw = localFileByKey();
    for (const [key, lf] of localRaw) {
        if (remoteFiles.has(key))
            continue;
        const remoteTomb = Number(remoteTombstones[key] || 0);
        if (remoteTomb >= lf.updatedAt)
            continue;
        if (need.indexOf(key) < 0)
            push.push(lf);
    }

    const pushTombstones = {};
    for (const [key, ts] of Object.entries(syncState().tombstones || {})) {
        const remoteTs = Number(remoteTombstones[key] || 0);
        const rf = remoteFiles.get(key);
        if (ts > remoteTs && (!rf || rf.updatedAt <= ts) && cleanKey(key))
            pushTombstones[key] = ts;
    }
    const reqId = String(payload.reqId || uid("ssm"));
    if (need.length) {
        await sendPayload(from, {
            t: "storage-sync-request",
            reqId: reqId + ":req",
            keys: need.slice(0, MAX_SYNC_FILES),
        });
    }
    let sent = 0;
    let sentBytes = 0;
    for (const file of push.slice(0, MAX_SYNC_FILES)) {
        try {
            await sendFile(from, file, reqId);
            sent++;
            sentBytes += file.size;
        }
        catch (e) {
            recordPeer(from, { lastError: (e && e.message) || String(e) });
        }
    }
    if (Object.keys(pushTombstones).length) {
        await sendPayload(from, { t: "storage-sync-tombstones", reqId: reqId + ":del", tombstones: pushTombstones });
    }
    const summary = "Manifest with " + from.slice(0, 16) + ": requested " + need.length + ", sent " + sent + ", deleted " + tombstonesApplied;
    setResult(summary, from);
    recordPeer(from, {
        filesSent: sent,
        bytesSent: sentBytes,
        lastResult: summary,
        lastError: "",
    });
    save();
}

async function handleRequest(from, payload) {
    if (!syncState().enabled)
        return;
    const keys = Array.isArray(payload.keys) ? payload.keys.slice(0, MAX_SYNC_FILES) : [];
    const local = localFileByKey();
    const reqId = String(payload.reqId || uid("ssr"));
    let sent = 0;
    let sentBytes = 0;
    for (const rawKey of keys) {
        const key = cleanKey(rawKey);
        const file = local.get(key);
        if (!file)
            continue;
        try {
            await sendFile(from, file, reqId);
            sent++;
            sentBytes += file.size;
        }
        catch (e) {
            recordPeer(from, { lastError: (e && e.message) || String(e) });
        }
    }
    setResult("Sent " + sent + " requested file" + (sent === 1 ? "" : "s") + " to " + from.slice(0, 16), from);
    recordPeer(from, { filesSent: sent, bytesSent: sentBytes, lastResult: "Sent " + sent + " requested file(s)" });
    save();
}

async function handleChunk(from, payload) {
    if (!syncState().enabled)
        return;
    const key = cleanKey(payload.key);
    const transferId = String(payload.transferId || "");
    const total = Math.max(1, Number(payload.total) || 0);
    const index = Number(payload.index);
    if (!key || !transferId || total > MAX_TRANSFER_CHUNKS || !Number.isInteger(index) || index < 0 || index >= total)
        return;
    const mapKey = from + "|" + transferId;
    let transfer = pendingTransfers.get(mapKey);
    if (!transfer) {
        transfer = {
            key,
            ns: String(payload.ns || ""),
            name: String(payload.name || ""),
            path: String(payload.path || "/"),
            updatedAt: Number(payload.updatedAt) || now(),
            hash: String(payload.hash || ""),
            size: Number(payload.size) || 0,
            total,
            parts: new Array(total),
            received: 0,
            bytes: 0,
            startedAt: now(),
        };
        pendingTransfers.set(mapKey, transfer);
        if (pendingTransfers.size > 64) {
            const oldest = pendingTransfers.keys().next().value;
            if (oldest)
                pendingTransfers.delete(oldest);
        }
    }
    if (transfer.parts[index] !== undefined)
        return;
    let chunk;
    try {
        chunk = fromB64url(String(payload.data || ""));
    }
    catch {
        pendingTransfers.delete(mapKey);
        return;
    }
    if (chunk.length > CHUNK_BYTES)
        return;
    transfer.parts[index] = chunk;
    transfer.received++;
    transfer.bytes += chunk.length;
    if (transfer.received < transfer.total)
        return;
    pendingTransfers.delete(mapKey);
    if (transfer.bytes > MAX_FILE_BYTES) {
        recordPeer(from, { lastError: "Incoming file exceeds sync limit" });
        save();
        return;
    }
    const bytes = new Uint8Array(transfer.bytes);
    let offset = 0;
    for (const part of transfer.parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    let content;
    try {
        content = new TextDecoder().decode(bytes);
    }
    catch {
        recordPeer(from, { lastError: "Incoming file could not be decoded" });
        save();
        return;
    }
    if (transfer.hash && hashText(content) !== transfer.hash) {
        recordPeer(from, { lastError: "Incoming file checksum mismatch" });
        save();
        return;
    }
    const applied = volImportFile({
        ns: transfer.ns,
        name: transfer.name,
        path: transfer.path,
        content,
        updatedAt: transfer.updatedAt,
    });
    if (applied) {
        setResult("Received " + transfer.path + " from " + from.slice(0, 16), from);
        recordPeer(from, { filesReceived: 1, bytesReceived: transfer.bytes, lastResult: "Received " + transfer.path, lastError: "" });
        save();
    }
}

function handleTombstones(from, payload) {
    if (!syncState().enabled)
        return;
    const tombstones = payload.tombstones && typeof payload.tombstones === "object" ? payload.tombstones : {};
    let applied = 0;
    for (const [rawKey, rawTs] of Object.entries(tombstones).slice(-MAX_MANIFEST_TOMBSTONES)) {
        const key = cleanKey(rawKey);
        const ts = Math.max(0, Number(rawTs) || 0);
        if (!key || !ts)
            continue;
        if (volApplyTombstone(key, ts))
            applied++;
    }
    if (applied) {
        setResult("Applied " + applied + " remote delete" + (applied === 1 ? "" : "s") + " from " + from.slice(0, 16), from);
        save();
    }
}

/** Route one decryptable storage-sync relay payload from a peer. */
export async function handleStorageSyncPayload(from, payload) {
    if (!payload || typeof payload !== "object")
        return false;
    switch (payload.t) {
        case "storage-sync-manifest":
            await handleManifest(from, payload);
            return true;
        case "storage-sync-request":
            await handleRequest(from, payload);
            return true;
        case "storage-sync-chunk":
            await handleChunk(from, payload);
            return true;
        case "storage-sync-tombstones":
            handleTombstones(from, payload);
            return true;
        case "storage-sync-ack":
            recordPeer(from, { lastSyncAt: now(), lastResult: String(payload.text || "Acknowledged").slice(0, 160) });
            save();
            return true;
        default:
            return false;
    }
}

function manifestPeers(all) {
    const ids = new Set();
    for (const dev of S.devices || []) {
        if (!dev || !dev.id || dev.kind === "agent")
            continue;
        if (!dev.e2ePub)
            continue;
        if (all || dev.state === "Online")
            ids.add(dev.id);
    }
    for (const c of S.mesh.contacts || []) {
        const id = c?.nodeId || c?.id;
        if (!id || !c?.e2ePub || c?.kind === "agent")
            continue;
        if (all || S.devices?.some((d) => d.id === id && d.state === "Online"))
            ids.add(id);
    }
    return [...ids];
}

/** Advertise this device's local volume manifest to one peer. */
export async function syncStorageWithPeer(peerId, opts = {}) {
    const st = syncState();
    const id = String(peerId || "").trim();
    if (!st.enabled)
        return { ok: false, error: "Storage sync is disabled" };
    if (!id)
        return { ok: false, error: "No peer selected" };
    const reqId = uid("ss");
    const manifest = localStorageManifest();
    recordPeer(id, { lastSyncAt: now(), lastResult: "Syncing manifest…", lastError: "" });
    try {
        await sendPayload(id, {
            t: "storage-sync-manifest",
            reqId,
            files: manifest.files,
            tombstones: manifest.tombstones,
            sentAt: manifest.sentAt,
        });
        if (!opts.quiet) {
            st.lastPeerId = id;
            st.lastSyncAt = now();
            st.lastResult = "Advertised " + manifest.files.length + " file" + (manifest.files.length === 1 ? "" : "s") + " to " + id.slice(0, 16);
            save();
        }
        return { ok: true, files: manifest.files.length };
    }
    catch (e) {
        const msg = (e && e.message) || String(e);
        st.lastResult = "Sync failed: " + msg;
        recordPeer(id, { lastError: msg, lastResult: "Sync failed" });
        save();
        return { ok: false, error: msg };
    }
}

/** Sync with all eligible trusted peers (online by default, or every known peer). */
export async function syncStorageWithPeers(opts = {}) {
    const st = syncState();
    if (!st.enabled)
        return { ok: false, error: "Storage sync is disabled", peers: [] };
    const ids = Array.isArray(opts.peerIds) ? opts.peerIds : manifestPeers(!!opts.all);
    if (!ids.length) {
        if (!opts.silent) {
            st.lastResult = "No online trusted peers with an encryption key";
            save();
        }
        return { ok: true, peers: [], skipped: true };
    }
    const results = [];
    for (const id of ids) {
        results.push(await syncStorageWithPeer(id, { quiet: true }));
    }
    const ok = results.filter((r) => r.ok).length;
    st.lastSyncAt = now();
    st.lastResult = ok
        ? "Synced storage manifest with " + ok + " peer" + (ok === 1 ? "" : "s")
        : "Storage sync failed: " + (results.find((r) => !r.ok)?.error || "unknown error");
    save();
    if (!opts.silent && ok)
        return { ok: true, peers: ids, results };
    return { ok: ok > 0, peers: ids, results };
}

/** Called after successful changes to local storage; debounced manifest push. */
export function scheduleStorageSync() {
    const st = syncState();
    if (!st.enabled || !st.autoSync)
        return;
    broadcastQueued = true;
    if (broadcastTimer)
        clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        if (!broadcastQueued)
            return;
        broadcastQueued = false;
        void syncStorageWithPeers({ silent: true }).catch(() => { });
    }, BROADCAST_DEBOUNCE_MS);
}

/** Called when the Tor mesh connects: catch up with online peers. */
export function notifyStorageMeshConnected() {
    const st = syncState();
    if (!st.enabled || !st.autoSync)
        return;
    setTimeout(() => { void syncStorageWithPeers({ silent: true }).catch(() => { }); }, 600);
}

/** Register storage change hook once. */
export function initStorageSync() {
    if (listening)
        return;
    listening = true;
    setStorageChangeHook((kind, detail) => {
        if (detail && detail.remote)
            return;
        if (kind === "write" || kind === "remove" || kind === "disk-sync")
            scheduleStorageSync();
    });
}

export function storageSyncEnabled() {
    return syncState().enabled !== false;
}

/** Enable/disable automatic and manual storage sync. */
export function setStorageSyncOptions(patch = {}) {
    const st = syncState();
    if (patch.enabled !== undefined)
        st.enabled = !!patch.enabled;
    if (patch.autoSync !== undefined)
        st.autoSync = !!patch.autoSync;
    save();
    if (st.enabled && st.autoSync)
        scheduleStorageSync();
    return { enabled: st.enabled, autoSync: st.autoSync };
}

/** Summary used by Volumes, Home and Settings. */
export function storageSyncSummary() {
    const st = syncState();
    const files = volFilesSnapshot();
    const bytes = files.reduce((sum, f) => sum + String(f.content ?? "").length, 0);
    const peerEntries = Object.entries(st.peers || {});
    const synced = peerEntries.filter(([, p]) => p && Number(p.lastSyncAt) > 0);
    return {
        enabled: st.enabled !== false,
        autoSync: st.autoSync !== false,
        files: files.length,
        bytes,
        tombstones: Object.keys(st.tombstones || {}).length,
        peers: peerEntries.length,
        syncedPeers: synced.length,
        lastSyncAt: Number(st.lastSyncAt) || 0,
        lastPeerId: st.lastPeerId || "",
        lastResult: st.lastResult || "",
        persisted: !!st.persisted,
        peerDetails: peerEntries.map(([id, p]) => ({ id, ...p })),
    };
}

/** Clear pending in-flight chunks (used by tests). */
export function resetStorageSyncTransfers() {
    pendingTransfers.clear();
}
