/* Tor mesh transport.
 *
 * Each node keeps one duplex WebSocket to the bootstrap gateway. Inbound
 * traffic arrives through the node's own Tor onion service (created on the
 * gateway and routed over this socket); outbound requests to peer onion
 * services are tunnelled over the same socket through Tor. Contacts are
 * exchanged out of band and stored locally; there is no global directory.
 */
import { S, save, visibleServices, DEFAULT_MESH_URL, idbGet, idbPut } from "./store";
import { getOrCreateIdentity } from "./identity";
import { getRuntime } from "./runtime";
import { handleMeshDnsRequest, setMeshDnsRecordLookup } from "./mesh-dns";
import { setMeshTelephonyRecordLookup, setMeshTelephonyTransport, handleTelephonyPeerFrame } from "./mesh-telephony";
import { setMeshReachLookup, setMeshOverlayTransport } from "./mesh-overlay";
import { setMeshExchangeTransport, handleExchangePeerFrame } from "./mesh-exchange";
import { setMarketplaceTransport, handleMarketplacePeerFrame } from "./marketplace";
import { setCrosschainTransport, handleCrosschainPeerFrame } from "./crosschain";
import { signTelephonyRequest } from "./mesh-telephony-core";
import { signWithDeviceKey } from "./push";
import { blake3Hex } from "./blake3";
import { hostRandomBytes } from "./host-entropy";
import { toast } from "./toast";
import { now, bytes } from "./core";
let socket = null;
let wanted = false;
let connecting = false;
let retryTimer = null;
let retryDelay = 1500;
let initPromise = null;
let pingTimer = null;
let lastSeenAt = 0;
const pending = new Map();
let seq = 0;
const peerFrameHandlers = new Set();
const peerPresenceHandlers = new Set();
const meshStateHandlers = new Set();
const peerPresence = new Map();
let watchedPeers = new Set();
function enc64(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    }
    return btoa(bin);
}
function dec64(b64) {
    const bin = atob(b64 || "");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
function str64(text) {
    return enc64(new TextEncoder().encode(text));
}
function from64(b64) {
    return new TextDecoder().decode(dec64(b64));
}
function randomToken() {
    const b = hostRandomBytes(18);
    let s = "";
    for (const v of b)
        s += String.fromCharCode(v);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function ensureToken() {
    if (!S.mesh.token) {
        S.mesh.token = randomToken();
        save();
    }
    return S.mesh.token;
}
function normalizeUrl(raw) {
    const text = (raw || "").trim();
    if (!text)
        return DEFAULT_MESH_URL;
    if (/^https:\/\//i.test(text))
        return text.replace(/^https:/i, "wss:");
    if (/^http:\/\//i.test(text))
        return text.replace(/^http:/i, "ws:");
    return text;
}
function meshReset(extra = "") {
    S.mesh.onion = "";
    S.mesh.serviceId = "";
    S.mesh.connectedAt = 0;
    S.mesh.error = extra;
}
function scheduleRetry() {
    clearTimeout(retryTimer);
    if (!wanted)
        return;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        if (wanted)
            void openSocket();
    }, retryDelay);
    retryDelay = Math.min(Math.round(retryDelay * 1.6), 15000);
}
function rejectPending(reason) {
    for (const [id, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
        pending.delete(id);
    }
}
function sendJSON(obj) {
    if (!socket || socket.readyState !== WebSocket.OPEN)
        return false;
    try {
        socket.send(JSON.stringify(obj));
        return true;
    }
    catch {
        return false;
    }
}
function baseHeaders() {
    return { "user-agent": "lenslite-mesh/1", "accept": "*/*" };
}
async function handleInbound(msg) {
    const id = msg.id;
    const reply = (status, headers, bodyB64) => {
        sendJSON({ type: "inbound-response", id, status, headers, body: bodyB64 });
    };
    const jsonReply = (status, obj) => {
        const body = JSON.stringify(obj);
        reply(status, { "content-type": "application/json; charset=utf-8" }, str64(body));
    };
    S.mesh.stats.inbound++;
    try {
        const u = new URL(String(msg.path || "/"), "http://mesh.local");
        const parts = u.pathname.split("/").filter(Boolean);
        if (parts[0] !== "m" || !parts[1]) {
            jsonReply(404, { error: "not found", hint: "use /m/<invite-token>/<namespace>/<service>/" });
            return;
        }
        const token = decodeURIComponent(parts[1]);
        if (token !== S.mesh.token) {
            jsonReply(403, { error: "invalid invite token" });
            return;
        }
        if (parts[2] === "__lens" && parts[3] === "services") {
            jsonReply(200, {
                nodeId: S.mesh.nodeId,
                name: S.device.name || "node",
                services: visibleServices().map((s) => ({ ns: s.ns, name: s.name, port: s.port || 80 })),
            });
            return;
        }
        if (parts[2] === "__lens" && (parts[3] === "dns-query" || parts[3] === "dns")) {
            const bodyBytes = typeof msg.body === "string" && msg.body ? dec64(msg.body) : new Uint8Array();
            const dnsPath = "/__dns/" + parts.slice(3).join("/") + (u.search || "");
            const res = await handleMeshDnsRequest({
                method: msg.method || "GET",
                path: dnsPath,
                headers: msg.headers || {},
                bytes: bodyBytes,
            });
            reply(res.status, res.headers || {}, enc64(res.bytes || new Uint8Array()));
            return;
        }
        const ns = decodeURIComponent(parts[2] || "");
        const name = decodeURIComponent(parts[3] || "");
        if (!ns || !name) {
            jsonReply(404, { error: "missing service" });
            return;
        }
        const svc = S.services.find((s) => s.ns === ns && s.name === name);
        if (!svc) {
            jsonReply(404, { error: "service not found", service: ns + "/" + name });
            return;
        }
        const rt = getRuntime();
        if (!rt) {
            jsonReply(503, { error: "cluster runtime is not ready" });
            return;
        }
        const restPath = "/" + parts.slice(4).join("/");
        const fullPath = restPath + (u.search || "");
        const body = typeof msg.body === "string" ? msg.body : "";
        const res = await rt.proxyServiceRequest(ns + "/" + name, {
            method: msg.method || "GET",
            path: fullPath,
            headers: msg.headers || {},
            body,
        });
        if (res.ok) {
            reply(res.status, res.headers || {}, res.body || "");
        }
        else {
            jsonReply(res.status || 502, { error: res.error || "upstream request failed", service: ns + "/" + name });
        }
    }
    catch (e) {
        jsonReply(500, { error: e && e.message ? e.message : String(e) });
    }
}
function applyPeerPresence(entry) {
    if (!entry || !entry.nodeId)
        return;
    const prev = peerPresence.get(entry.nodeId);
    const next = {
        nodeId: String(entry.nodeId),
        online: !!entry.online,
        name: String(entry.name || prev?.name || "").slice(0, 80),
        kind: String(entry.kind || prev?.kind || "").slice(0, 24),
        capabilities: Array.isArray(entry.capabilities)
            ? entry.capabilities.map((c) => String(c || "").slice(0, 32)).filter(Boolean).slice(0, 32)
            : (prev?.capabilities || []),
        at: Date.now(),
    };
    peerPresence.set(next.nodeId, next);
    for (const fn of peerPresenceHandlers) {
        try { fn(next); } catch { /* listener isolation */ }
    }
}
function notifyMeshState(state) {
    for (const fn of meshStateHandlers) {
        try { fn(state); } catch { /* listener isolation */ }
    }
}
function markWatchedPeersOffline() {
    for (const id of watchedPeers) {
        const prev = peerPresence.get(id);
        if (prev && prev.online)
            applyPeerPresence({ ...prev, online: false });
    }
}
export function onPeerFrame(handler) {
    peerFrameHandlers.add(handler);
    return () => peerFrameHandlers.delete(handler);
}
export function onPeerPresence(handler) {
    peerPresenceHandlers.add(handler);
    return () => peerPresenceHandlers.delete(handler);
}
export function onMeshState(handler) {
    meshStateHandlers.add(handler);
    return () => meshStateHandlers.delete(handler);
}
export function relayPeerPresence(nodeId) {
    return peerPresence.get(nodeId) || { nodeId, online: false, name: "", kind: "", capabilities: [] };
}
export function relayPeerOnline(nodeId) {
    return S.mesh.status === "connected" && !!peerPresence.get(nodeId)?.online;
}
export function relayPresenceSnapshot() {
    return Object.fromEntries([...peerPresence.entries()].map(([id, p]) => [id, { ...p }]));
}
export function relayWatchPeers(nodeIds) {
    const next = new Set();
    for (const raw of nodeIds || []) {
        const id = String(raw || "").trim();
        if (id)
            next.add(id);
    }
    watchedPeers = next;
    if (S.mesh.status === "connected")
        void subscribeWatchedPeers();
}
async function subscribeWatchedPeers() {
    if (!watchedPeers.size || S.mesh.status !== "connected")
        return;
    try {
        const res = await requestResponse({ type: "peer-presence-sub", nodeIds: [...watchedPeers] }, 10000);
        if (res && Array.isArray(res.presence))
            res.presence.forEach(applyPeerPresence);
    }
    catch { /* reconnect will retry */ }
}
export async function relaySendPeer(to, frame, timeoutMs = 15000) {
    const res = await requestResponse({ type: "peer-send", to, frame }, timeoutMs);
    if (!res || res.ok === false)
        throw new Error((res && res.error) || "peer relay failed");
    return res;
}
function handleMessage(msg) {
    if (!msg || typeof msg !== "object")
        return;
    lastSeenAt = Date.now();
    if (msg.type === "welcome") {
        S.mesh.onion = msg.onion || "";
        S.mesh.serviceId = msg.serviceId || "";
        S.mesh.status = "connected";
        S.mesh.error = "";
        S.mesh.connectedAt = now();
        S.mesh.nodeId = msg.nodeId || S.mesh.nodeId;
        S.mesh.lastProbe = null;
        retryDelay = 1500;
        save();
        notifyMeshState("connected");
        void subscribeWatchedPeers();
        void refreshWallet({ silent: true }).catch(() => { /* wallet is optional until the gateway exposes it */ });
        return;
    }
    if (msg.type === "pong")
        return;
    if (msg.type === "inbound-request") {
        void handleInbound(msg);
        return;
    }
    if (msg.type === "peer-frame") {
        try { void handleTelephonyPeerFrame({ from: String(msg.from || ""), frame: msg.frame }).catch(() => { /* listener isolation */ }); } catch { /* listener isolation */ }
        try { void handleExchangePeerFrame({ from: String(msg.from || ""), frame: msg.frame }).catch(() => { /* listener isolation */ }); } catch { /* listener isolation */ }
        try { void handleMarketplacePeerFrame({ from: String(msg.from || ""), frame: msg.frame }).catch(() => { /* listener isolation */ }); } catch { /* listener isolation */ }
        try { void handleCrosschainPeerFrame({ from: String(msg.from || ""), frame: msg.frame }).catch(() => { /* listener isolation */ }); } catch { /* listener isolation */ }
        for (const fn of peerFrameHandlers) {
            try { fn({ from: String(msg.from || ""), frame: msg.frame }); } catch { /* listener isolation */ }
        }
        return;
    }
    if (msg.type === "peer-presence") {
        applyPeerPresence(msg);
        return;
    }
    if (msg.type === "peer-presence-sub-response") {
        if (Array.isArray(msg.presence))
            msg.presence.forEach(applyPeerPresence);
        // fall through so the pending request resolves as well
    }
    if (msg.type === "tor-fetch-response" || msg.type === "response" ||
        (typeof msg.type === "string" && msg.id && msg.type.endsWith("-response"))) {
        const p = pending.get(msg.id);
        if (!p)
            return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
    }
    if (msg.type === "error") {
        const text = String(msg.error || msg.reason || "mesh error");
        S.mesh.error = text;
        if (msg.id) {
            const p = pending.get(msg.id);
            if (p) {
                clearTimeout(p.timer);
                pending.delete(msg.id);
                p.reject(new Error(text));
            }
        }
    }
}
const HEARTBEAT_MS = 25000;
const STALE_MS = 75000;
const AUTH_PREFIX = "lenslite-mesh-auth:";
function startHeartbeat(ws) {
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
        if (socket !== ws || ws.readyState !== WebSocket.OPEN)
            return;
        if (Date.now() - lastSeenAt > STALE_MS) {
            try {
                ws.close(4000, "stale");
            }
            catch { /* close event retries */ }
            return;
        }
        sendJSON({ type: "ping" });
    }, HEARTBEAT_MS);
}
function stopHeartbeat() {
    clearInterval(pingTimer);
    pingTimer = null;
}
async function onServerMessage(ws, raw) {
    if (socket !== ws)
        return;
    let msg;
    try {
        msg = JSON.parse(typeof raw === "string" ? raw : "");
    }
    catch {
        return;
    }
    if (!msg || typeof msg !== "object")
        return;
    lastSeenAt = Date.now();
    if (msg.type === "challenge") {
        const nonce = String(msg.nonce || msg.id || "");
        try {
            const identity = await getOrCreateIdentity();
            const sig = await signWithDeviceKey(identity.key, AUTH_PREFIX + nonce);
            if (socket === ws) {
                lastSeenAt = Date.now();
                sendJSON({ type: "auth", id: msg.id || nonce, sig });
            }
        }
        catch (e) {
            S.mesh.error = e && e.message ? e.message : "mesh authentication failed";
            try {
                ws.close(1008, "auth failed");
            }
            catch { /* close event retries */ }
        }
        return;
    }
    handleMessage(msg);
}
function closeErrorText(ev, prior) {
    if (prior)
        return prior;
    if (ev.code === 1006)
        return "Gateway unreachable — retrying";
    if (ev.reason)
        return "Gateway closed the connection: " + ev.reason;
    return "Gateway disconnected — retrying";
}
async function openSocket() {
    if (connecting)
        return;
    if (!wanted)
        return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING))
        return;
    const url = normalizeUrl(S.mesh.url);
    S.mesh.url = url;
    connecting = true;
    S.mesh.status = "connecting";
    S.mesh.error = "";
    try {
        const id = await getOrCreateIdentity();
        S.mesh.nodeId = id.id;
    }
    catch (e) {
        connecting = false;
        S.mesh.status = "error";
        S.mesh.error = e && e.message ? e.message : "device identity is unavailable";
        S.mesh.lastErrorAt = now();
        scheduleRetry();
        return;
    }
    if (!wanted) {
        connecting = false;
        return;
    }
    let ws;
    try {
        ws = new WebSocket(url);
    }
    catch (e) {
        connecting = false;
        S.mesh.status = "error";
        S.mesh.error = e && e.message ? e.message : "invalid mesh URL";
        S.mesh.lastErrorAt = now();
        scheduleRetry();
        return;
    }
    socket = ws;
    ws.addEventListener("open", () => {
        if (socket !== ws)
            return;
        connecting = false;
        lastSeenAt = Date.now();
        S.mesh.status = "connecting";
        S.mesh.error = "";
        startHeartbeat(ws);
        sendJSON({
            type: "hello",
            nodeId: S.mesh.nodeId || S.device.id,
            name: S.device.name || "node",
            pub: S.device.pub || "",
            kind: "browser",
            capabilities: ["chat", "cas", "wallet"],
            version: 2,
        });
    });
    ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
            void onServerMessage(ws, ev.data);
        }
        else if (ev.data && typeof ev.data.text === "function") {
            void ev.data.text().then((text) => onServerMessage(ws, text)).catch(() => { });
        }
    });
    ws.addEventListener("error", () => {
        if (socket !== ws)
            return;
        if (!S.mesh.error)
            S.mesh.error = "Gateway connection failed";
    });
    ws.addEventListener("close", (ev) => {
        if (socket !== ws)
            return;
        stopHeartbeat();
        connecting = false;
        socket = null;
        const priorError = S.mesh.error;
        meshReset();
        markWatchedPeersOffline();
        notifyMeshState("disconnected");
        rejectPending("mesh connection closed");
        if (wanted) {
            S.mesh.error = closeErrorText(ev, priorError);
            S.mesh.lastErrorAt = now();
            S.mesh.status = "connecting";
            scheduleRetry();
        }
        else {
            S.mesh.status = "disconnected";
        }
    });
}
/** Initialise the mesh transport after the cluster has booted. */
export function initTorMesh() {
    if (!initPromise) {
        initPromise = (async () => {
            try {
                const id = await getOrCreateIdentity();
                S.mesh.nodeId = id.id;
            }
            catch {
                S.mesh.nodeId = S.device.id || "";
            }
            ensureToken();
            if (S.mesh.autoConnect) {
                wanted = true;
                await openSocket();
            }
        })();
        initPromise.catch(() => {
            initPromise = null;
        });
    }
    return initPromise;
}
export function setMeshUrl(url) {
    S.mesh.url = normalizeUrl(url);
    save();
}
export async function connectTorMesh(url) {
    if (url != null)
        setMeshUrl(url);
    wanted = true;
    S.mesh.autoConnect = true;
    save();
    retryDelay = 1500;
    clearTimeout(retryTimer);
    await initTorMesh();
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING))
        return;
    await openSocket();
}
export function disconnectTorMesh() {
    wanted = false;
    connecting = false;
    clearTimeout(retryTimer);
    retryTimer = null;
    stopHeartbeat();
    S.mesh.autoConnect = false;
    if (socket) {
        const ws = socket;
        socket = null;
        try {
            ws.close(1000, "disconnect");
        }
        catch { /* ignore */ }
    }
    meshReset();
    markWatchedPeersOffline();
    notifyMeshState("disconnected");
    rejectPending("disconnected");
    S.mesh.status = "disconnected";
    save();
}
export function reconnectTorMesh() {
    wanted = true;
    S.mesh.autoConnect = true;
    connecting = false;
    retryDelay = 1500;
    clearTimeout(retryTimer);
    retryTimer = null;
    stopHeartbeat();
    if (socket) {
        const ws = socket;
        socket = null;
        try {
            ws.close(1000, "reconnect");
        }
        catch { /* ignore */ }
    }
    meshReset();
    rejectPending("reconnecting");
    S.mesh.status = "connecting";
    save();
    void openSocket();
}
export function rotateMeshInvite() {
    let next = S.mesh.token;
    for (let i = 0; i < 4 && next === S.mesh.token; i++)
        next = randomToken();
    S.mesh.token = next;
    save();
    toast("Invite token rotated — share the new contact card", "ok");
}
export function meshContactCard() {
    const svc = visibleServices().map((s) => ({ ns: s.ns, name: s.name, port: s.port || 80 }));
    return {
        v: 1,
        kind: "human",
        nodeId: S.mesh.nodeId || S.device.id,
        name: S.device.name || "node",
        pub: S.device.pub || "",
        e2ePub: S.device.e2ePub || "",
        onion: S.mesh.onion,
        token: S.mesh.token,
        services: svc,
        createdAt: now(),
    };
}
export function addMeshContact(raw) {
    const text = String(raw || "").trim();
    if (!text)
        throw new Error("Paste a contact card or onion address");
    let card = null;
    if (text.startsWith("{")) {
        try {
            card = JSON.parse(text);
        }
        catch {
            throw new Error("Contact card is not valid JSON");
        }
    }
    else {
        const parts = text.split(/\s+/);
        const onion = parts.find((p) => p.endsWith(".onion"));
        const token = parts.find((p) => p !== onion && /^[A-Za-z0-9_-]{12,}$/.test(p)) || "";
        if (!onion)
            throw new Error("No .onion address in contact");
        card = { onion, token, nodeId: onion, name: "Peer " + onion.slice(0, 8) };
    }
    const onion = String(card.onion || "").trim().toLowerCase();
    const token = String(card.token || "").trim();
    if (!/^[a-z2-7]{56}\.onion$/.test(onion))
        throw new Error("Contact onion address is invalid");
    if (!/^[A-Za-z0-9_-]{12,}$/.test(token))
        throw new Error("Contact invite token is missing or invalid");
    const nodeId = String(card.nodeId || onion).slice(0, 120);
    const contact = {
        id: nodeId,
        nodeId,
        name: String(card.name || nodeId).slice(0, 80),
        pub: typeof card.pub === "string" ? card.pub.slice(0, 200) : "",
        e2ePub: typeof card.e2ePub === "string" ? card.e2ePub.slice(0, 200) : "",
        kind: String(card.kind || "human").slice(0, 24),
        onion,
        token,
        services: Array.isArray(card.services)
            ? card.services.filter((s) => s && s.ns && s.name).map((s) => ({ ns: String(s.ns), name: String(s.name), port: Number(s.port) || 80 }))
            : [],
        addedAt: now(),
        lastSeen: 0,
        lastServices: [],
    };
    const list = (S.mesh.contacts || []).filter((c) => c.id !== contact.id && c.onion !== contact.onion);
    list.push(contact);
    S.mesh.contacts = list;
    save();
    toast("Mesh contact " + contact.name + " added", "ok");
    return contact;
}
export function removeMeshContact(id) {
    const contact = (S.mesh.contacts || []).find((c) => c.id === id);
    S.mesh.contacts = (S.mesh.contacts || []).filter((c) => c.id !== id);
    save();
    if (contact)
        toast("Mesh contact " + contact.name + " dropped", "ok");
}
async function gatewayRequest(path, opts = {}) {
    if (!socket || socket.readyState !== WebSocket.OPEN)
        throw new Error("Tor mesh is not connected");
    const id = "r" + (++seq) + "-" + Date.now().toString(36);
    const bodyBytes = opts.body ? (typeof opts.body === "string" ? new TextEncoder().encode(opts.body) : opts.body) : new Uint8Array();
    const headers = Object.assign(baseHeaders(), opts.headers || {});
    const msg = {
        type: "tor-fetch",
        id,
        host: opts.host,
        port: opts.port || 80,
        method: (opts.method || "GET").toUpperCase(),
        path,
        headers,
        body: bodyBytes.length ? enc64(bodyBytes) : "",
    };
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("Tor request timed out"));
        }, opts.timeoutMs || 75000);
        pending.set(id, { resolve, reject, timer });
        if (!sendJSON(msg)) {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error("Tor mesh is not connected"));
        }
    });
}
function formatProbe(label, status, headers, body, elapsed) {
    let text = body;
    try {
        const ct = (headers["content-type"] || "").toLowerCase();
        if (ct.includes("json"))
            text = JSON.stringify(JSON.parse(body), null, 2);
    }
    catch {
        /* raw body */
    }
    return "> GET " + label + " via tor\n< HTTP " + status + "  " + elapsed + "ms\n" + text.slice(0, 4000);
}
export async function refreshContactServices(contactId) {
    const contact = (S.mesh.contacts || []).find((c) => c.id === contactId);
    if (!contact)
        throw new Error("Unknown contact");
    const t0 = now();
    const res = await gatewayRequest("/m/" + encodeURIComponent(contact.token) + "/__lens/services", { host: contact.onion, port: 80 });
    if (!res.ok)
        throw new Error(res.error || "Tor request failed");
    if (Number(res.status) >= 400) {
        let detail = "";
        try {
            const err = JSON.parse(from64(res.body || ""));
            detail = err && err.error ? ": " + err.error : "";
        }
        catch {
            /* non-JSON error body */
        }
        throw new Error("Peer returned HTTP " + res.status + detail);
    }
    const data = JSON.parse(from64(res.body || ""));
    contact.services = Array.isArray(data.services)
        ? data.services.filter((s) => s && s.ns && s.name).map((s) => ({ ns: String(s.ns), name: String(s.name), port: Number(s.port) || 80 }))
        : [];
    contact.name = String(data.name || contact.name || "").slice(0, 80);
    contact.lastSeen = now();
    S.mesh.stats.outbound++;
    S.mesh.contacts = S.mesh.contacts.slice();
    save();
    const elapsed = now() - t0;
    toast("Contact services refreshed · " + elapsed + "ms", "ok");
    return contact.services;
}
async function runTorProbe(label, host, target) {
    const t0 = performance.now();
    let res;
    try {
        res = await gatewayRequest(target, { host, port: 80 });
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        S.mesh.lastProbe = { ok: false, error: msg, at: now() };
        S.ui.check = { output: "probe failed: " + msg };
        throw e;
    }
    const elapsed = Math.round(performance.now() - t0);
    if (!res.ok) {
        const msg = res.error || "Tor request failed";
        S.mesh.lastProbe = { ok: false, error: msg, at: now() };
        S.ui.check = { output: "probe failed: " + msg };
        throw new Error(msg);
    }
    const status = Number(res.status) || 0;
    const headers = res.headers || {};
    const body = from64(res.body || "");
    const output = formatProbe(label, status, headers, body, elapsed);
    S.mesh.stats.outbound++;
    S.mesh.lastProbe = {
        ok: status < 400,
        status,
        elapsedMs: elapsed,
        at: now(),
        bytes: bytes(dec64(res.body || "").length),
    };
    S.ui.check = { output };
    return { status, headers, body, output, elapsedMs: elapsed };
}
export async function probeMeshContact(contactId, ns, name, path = "/") {
    const contact = (S.mesh.contacts || []).find((c) => c.id === contactId);
    if (!contact)
        throw new Error("Unknown contact");
    const p = "/" + String(path || "/").replace(/^\/+/, "");
    const target = "/m/" + encodeURIComponent(contact.token) + "/" + encodeURIComponent(ns) + "/" + encodeURIComponent(name) + (p === "/" ? "/" : p);
    const result = await runTorProbe(contact.onion.slice(0, 10) + "…/" + ns + "/" + name + p, contact.onion, target);
    contact.lastSeen = now();
    S.mesh.lastProbe = { ...(S.mesh.lastProbe || {}), contactId, ns, name, path: p, label: "contact" };
    S.mesh.contacts = S.mesh.contacts.slice();
    save();
    return result;
}
export async function probeSelfMesh(ns, name, path = "/") {
    if (S.mesh.status !== "connected" || !S.mesh.onion)
        throw new Error("Tor mesh is not connected");
    const token = S.mesh.token;
    const base = "/m/" + encodeURIComponent(token);
    let target = base + "/__lens/services";
    let label = "self/__lens/services";
    if (ns && name) {
        const p = "/" + String(path || "/").replace(/^\/+/, "");
        target = base + "/" + encodeURIComponent(ns) + "/" + encodeURIComponent(name) + (p === "/" ? "/" : p);
        label = "self/" + ns + "/" + name + p;
    }
    const result = await runTorProbe(label, S.mesh.onion, target);
    S.mesh.lastProbe = { ...(S.mesh.lastProbe || {}), self: true };
    return result;
}
function requestResponse(payload, timeoutMs = 30000) {
    if (!socket || socket.readyState !== WebSocket.OPEN)
        return Promise.reject(new Error("Tor mesh is not connected"));
    const id = "c" + (++seq) + "-" + Date.now().toString(36);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("Mesh request timed out"));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        if (!sendJSON({ ...payload, id })) {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error("Tor mesh is not connected"));
        }
    });
}
function requireOk(res, fallback) {
    if (!res || res.ok === false)
        throw new Error((res && res.error) || fallback || "mesh request failed");
    return res;
}
function rememberEntitlement(ent) {
    if (!ent || !ent.packageId)
        return;
    const list = (S.cas.entitlements || []).filter((e) => e.packageId !== ent.packageId);
    list.unshift({ ...ent });
    S.cas.entitlements = list.slice(0, 500);
    save();
}
/* ---------------- MESH wallet: identity-bound balance, USDC entry/exit ---------------- */
function applyWalletPayload(res, opts = {}) {
    const w = res && res.wallet ? res.wallet : null;
    const next = { ...S.wallet };
    if (w) {
        next.nodeId = String(w.nodeId || next.nodeId || "");
        next.address = String(w.address || next.address || "");
        next.pub = String(w.pub || next.pub || "");
        next.balanceMicros = Number.isSafeInteger(Number(w.balanceMicros)) ? Number(w.balanceMicros) : next.balanceMicros;
        next.lifetimeInMicros = Number.isSafeInteger(Number(w.lifetimeInMicros)) ? Number(w.lifetimeInMicros) : next.lifetimeInMicros;
        next.lifetimeOutMicros = Number.isSafeInteger(Number(w.lifetimeOutMicros)) ? Number(w.lifetimeOutMicros) : next.lifetimeOutMicros;
    }
    if (res && res.config && typeof res.config === "object")
        next.config = res.config;
    if (res && Array.isArray(res.transactions))
        next.transactions = res.transactions.slice(0, 100);
    if (res && Array.isArray(res.intents))
        next.intents = res.intents.slice(0, 20);
    if (res && Array.isArray(res.withdrawals))
        next.withdrawals = res.withdrawals.slice(0, 50);
    next.loaded = true;
    next.syncing = false;
    next.error = "";
    next.updatedAt = now();
    S.wallet = next;
    if (!opts.silent)
        save();
    return S.wallet;
}
function mergeWalletTransaction(tx) {
    if (!tx || !tx.id)
        return;
    const list = (S.wallet.transactions || []).filter((t) => t.id !== tx.id);
    list.unshift(tx);
    S.wallet.transactions = list.slice(0, 100);
}
function mergeWalletWithdrawal(wd) {
    if (!wd || !wd.id)
        return;
    const list = (S.wallet.withdrawals || []).filter((w) => w.id !== wd.id);
    list.unshift(wd);
    S.wallet.withdrawals = list.slice(0, 50);
}
export async function refreshWallet(opts = {}) {
    if (!socket || socket.readyState !== WebSocket.OPEN)
        throw new Error("Tor mesh is not connected");
    if (S.wallet.syncing)
        return S.wallet;
    S.wallet.syncing = true;
    try {
        const res = requireOk(await requestResponse({ type: "wallet-get", limit: opts.limit || 100 }, opts.timeoutMs || 20000), "wallet refresh failed");
        applyWalletPayload(res, opts);
        return res;
    }
    catch (e) {
        S.wallet.error = e && e.message ? e.message : "wallet refresh failed";
        S.wallet.syncing = false;
        throw e;
    }
}
export async function createDepositIntent(usdcMicros) {
    const res = requireOk(await requestResponse({ type: "wallet-deposit-intent", usdcMicros }, 20000), "deposit quote failed");
    if (res.config)
        S.wallet.config = res.config;
    if (res.intent) {
        const list = (S.wallet.intents || []).filter((i) => i.quoteId !== res.intent.quoteId);
        list.unshift(res.intent);
        S.wallet.intents = list.slice(0, 20);
    }
    save();
    return res;
}
export async function verifyDeposit(quoteId, signature) {
    const res = requireOk(await requestResponse({ type: "wallet-deposit-verify", quoteId, signature }, 90000), "deposit verification failed");
    applyWalletPayload(res);
    S.wallet.intents = (S.wallet.intents || []).filter((i) => i.quoteId !== quoteId);
    mergeWalletTransaction(res.transaction);
    save();
    return res;
}
export async function withdrawMesh(input) {
    const payload = { type: "wallet-withdraw", address: String(input.address || "").trim(), note: String(input.note || "") };
    if (input.meshMicros != null)
        payload.meshMicros = input.meshMicros;
    else
        payload.amountMesh = input.amountMesh;
    const res = requireOk(await requestResponse(payload, 30000), "withdrawal request failed");
    applyWalletPayload(res);
    mergeWalletWithdrawal(res.withdrawal);
    mergeWalletTransaction(res.transaction);
    save();
    return res;
}
export async function transferMesh(input) {
    const payload = {
        type: "wallet-transfer",
        to: String(input.to || input.recipient || "").trim(),
        memo: String(input.memo || "").slice(0, 200),
    };
    if (input.transferId)
        payload.transferId = String(input.transferId);
    if (input.meshMicros != null)
        payload.meshMicros = input.meshMicros;
    else
        payload.amountMesh = input.amountMesh;
    const res = requireOk(await requestResponse(payload, 30000), "transfer failed");
    applyWalletPayload(res);
    mergeWalletTransaction(res.transaction);
    save();
    return res;
}
export async function leasePod(podId, hours = 1) {
    const res = requireOk(await requestResponse({ type: "wallet-pod-lease", podId: String(podId), hours }, 20000), "pod lease failed");
    applyWalletPayload(res);
    mergeWalletTransaction(res.transaction);
    save();
    return res;
}
export async function getPodLease(podId) {
    const res = requireOk(await requestResponse({ type: "wallet-pod-lease-get", podId: String(podId) }, 15000), "pod lease lookup failed");
    return res.lease || null;
}
export async function adminWithdrawals(adminToken, status = "") {
    return requireOk(await requestResponse({ type: "wallet-admin-withdrawals", adminToken, status }, 20000), "withdrawal queue failed");
}
export async function adminSettleWithdrawal(adminToken, withdrawalId, txSignature) {
    return requireOk(await requestResponse({ type: "wallet-admin-settle", adminToken, withdrawalId, txSignature }, 20000), "withdrawal settlement failed");
}
/* ---------------- MESH time-credit witness protocol ---------------- */
export async function timeBindWallet(solPub) {
    const res = requireOk(await requestResponse({ type: "time-bind", solPub: String(solPub || "") }, 15000), "time wallet bind failed");
    save();
    return res;
}
export async function timeWitnessInfo() {
    return requireOk(await requestResponse({ type: "time-witness-info" }, 15000), "time witness info failed");
}
export async function timeWitnessSign(messageBase64) {
    return requireOk(await requestResponse({ type: "time-witness-sign", message: messageBase64 }, 20000), "time witness signature failed");
}
export async function timePeerWallet(nodeId) {
    return requireOk(await requestResponse({ type: "time-peer-wallet", nodeId: String(nodeId || "") }, 15000), "could not resolve peer MESH wallet");
}

/* ---------------- mesh DNS signed-record directory ---------------- */
export async function meshDnsQuery(name, opts = {}) {
    const res = requireOk(await requestResponse({ type: "dns-query", name: String(name || ""), limit: opts.limit || 4 }, opts.timeoutMs || 15000), "mesh DNS query failed");
    return Array.isArray(res.records) ? res.records : [];
}
export async function meshDnsPublish(record) {
    return requireOk(await requestResponse({ type: "dns-publish", record }, 20000), "mesh DNS publish failed");
}
setMeshDnsRecordLookup(async (host, opts) => {
    if (S.mesh.status !== "connected")
        return [];
    return await meshDnsQuery(host, opts);
});

/* ---------------- signed reach / overlay endpoint directory ---------------- */
export async function reachQuery(target, opts = {}) {
    const payload = { type: "reach-query", limit: opts.limit || 4 };
    if (opts.nodeId !== undefined) payload.nodeId = String(opts.nodeId);
    else if (opts.name !== undefined) payload.name = String(opts.name);
    else {
        const raw = String(target || "").trim().toLowerCase();
        if (raw.endsWith(".reach.mesh")) payload.name = raw;
        else payload.nodeId = raw;
    }
    const res = requireOk(await requestResponse(payload, opts.timeoutMs || 15000), "mesh reach query failed");
    return Array.isArray(res.records) ? res.records : [];
}
export async function reachPublish(record) {
    return requireOk(await requestResponse({ type: "reach-publish", record }, 20000), "mesh reach publish failed");
}
setMeshReachLookup(async (name, opts) => {
    if (S.mesh.status !== "connected")
        return [];
    try {
        return await reachQuery(name, { ...opts, name });
    }
    catch {
        return [];
    }
});
setMeshOverlayTransport({ publish: reachPublish });

/* ---------------- signed exchange relay (store-and-forward, no ledger) ----------------
 * Any node may relay signed offers, cancellations and resource profiles. The
 * relay is never an authority: clients verify every object with its owner key
 * and record trades in their own local chains. */
export async function exchangePublish(record) {
    return requireOk(await requestResponse({ type: "exchange-publish", record }, 20000), "exchange publish failed");
}
export async function exchangeQuery(opts = {}) {
    const payload = { type: "exchange-query", limit: opts.limit || 64 };
    if (opts.token) payload.token = String(opts.token);
    return requireOk(await requestResponse(payload, opts.timeoutMs || 15000), "exchange query failed");
}
export async function exchangeBroadcastFrame(frame) {
    if (S.mesh.status !== "connected")
        return { sent: 0 };
    const targets = [...peerPresence.values()]
        .filter((p) => p && p.online && p.nodeId && p.nodeId !== S.mesh.nodeId)
        .map((p) => p.nodeId)
        .slice(0, 32);
    let sent = 0;
    for (const to of targets) {
        try {
            await relaySendPeer(to, frame, 8000);
            sent++;
        }
        catch {
            /* best-effort gossip to online peers */
        }
    }
    return { sent };
}
setMeshExchangeTransport({
    publishOffer: exchangePublish,
    publishCancel: exchangePublish,
    publishProfile: exchangePublish,
    queryOffers: exchangeQuery,
    broadcastFrame: exchangeBroadcastFrame,
    sendFrame: (to, frame) => relaySendPeer(to, frame),
});

/* ---------------- signed marketplace relay (store-and-forward, no ledger) ----------------
 * Signed services, attestations, availability receipts and mail are relayed
 * as opaque signed records. The relay stores and forwards; every client
 * verifies signatures, expiry, challenges and chain links itself. */
export async function marketplaceRelayPublish(record) {
    return requireOk(await requestResponse({ type: "marketplace-publish", record }, 20000), "marketplace publish failed");
}
export async function marketplaceRelayQuery(opts = {}) {
    const payload = { type: "marketplace-query", limit: opts.limit || 64 };
    if (opts.kind)
        payload.kind = String(opts.kind);
    return requireOk(await requestResponse(payload, opts.timeoutMs || 15000), "marketplace query failed");
}
setMarketplaceTransport({
    publish: marketplaceRelayPublish,
    query: marketplaceRelayQuery,
    broadcastFrame: exchangeBroadcastFrame,
    sendFrame: (to, frame) => relaySendPeer(to, frame),
});

/* ---------------- signed cross-chain relay (store-and-forward, no bridge) ----------------
 * Signed payment requests and HTLC swap evidence are relayed as opaque
 * records. The gateway stores shape-checked, owner-signed records and never
 * holds funds, keys or a ledger; clients verify every record and chain
 * funding/broadcast through their explicit RPC adapter. */
export async function crosschainRelayPublish(record) {
    return requireOk(await requestResponse({ type: "crosschain-publish", record }, 20000), "crosschain publish failed");
}
export async function crosschainRelayQuery(opts = {}) {
    const payload = { type: "crosschain-query", limit: opts.limit || 64 };
    if (opts.kind)
        payload.kind = String(opts.kind);
    return requireOk(await requestResponse(payload, opts.timeoutMs || 15000), "crosschain query failed");
}
setCrosschainTransport({
    publish: crosschainRelayPublish,
    query: crosschainRelayQuery,
    broadcastFrame: exchangeBroadcastFrame,
    sendFrame: (to, frame) => relaySendPeer(to, frame),
});

/* ---------------- federated telephony provider / number directory ---------------- */
/* Every telephony request is signed by its explicit owner key. The transport
 * WebSocket is only a relay and is never treated as sender identity. */
async function signedTelPayload(payload) {
    const identity = await getOrCreateIdentity();
    return await signTelephonyRequest({
        ...payload,
        owner: identity.pub,
        issuedAt: Date.now(),
    }, (message) => signWithDeviceKey(identity.key, message));
}
export async function telInfo() {
    const payload = await signedTelPayload({ type: "tel-info" });
    return requireOk(await requestResponse(payload, 15000), "telephony provider info failed");
}
export async function telAllocate(opts = {}) {
    const base = { type: "tel-allocate" };
    if (opts.number) base.number = String(opts.number);
    if (opts.capabilities !== undefined) base.capabilities = opts.capabilities;
    return requireOk(await requestResponse(await signedTelPayload(base), 20000), "telephony allocation failed");
}
export async function telRelease() {
    return requireOk(await requestResponse(await signedTelPayload({ type: "tel-release" }), 15000), "telephony release failed");
}
export async function telPublish(record) {
    return requireOk(await requestResponse(await signedTelPayload({ type: "tel-publish", record }), 20000), "telephony publish failed");
}
export async function telQuery(opts = {}) {
    const base = { type: "tel-query", limit: opts.limit || 4 };
    if (opts.number !== undefined) base.number = String(opts.number);
    else if (opts.providerId !== undefined) base.providerId = String(opts.providerId);
    else if (opts.name !== undefined) base.name = String(opts.name);
    const res = requireOk(await requestResponse(await signedTelPayload(base), opts.timeoutMs || 15000), "telephony query failed");
    return Array.isArray(res.records) ? res.records : [];
}
export async function telCallStart(payload) {
    return requireOk(await requestResponse(await signedTelPayload({ type: "tel-call-start", ...payload }), 30000), "call start failed");
}
export async function telCallSignal(payload) {
    return requireOk(await requestResponse(await signedTelPayload({ ...payload, type: "tel-call-signal" }), 20000), "call signal failed");
}
export async function telMockIncoming(payload) {
    return requireOk(await requestResponse(await signedTelPayload({ type: "tel-mock-incoming", ...payload }), 15000), "mock inbound call failed");
}
setMeshTelephonyRecordLookup(async (host, opts) => {
    if (S.mesh.status !== "connected")
        return [];
    try {
        const res = await requestResponse(await signedTelPayload({ type: "tel-query", name: host, limit: opts?.limit || 4 }), 15000);
        if (!res || res.ok === false)
            return [];
        return Array.isArray(res.records) ? res.records : [];
    }
    catch {
        return [];
    }
});
setMeshTelephonyTransport({
    info: telInfo,
    allocate: telAllocate,
    release: telRelease,
    publish: telPublish,
    callStart: telCallStart,
    callSignal: telCallSignal,
    peerSend: (to, frame) => relaySendPeer(to, frame),
});

/* ---------------- CAS + WASM package registry ---------------- */
export async function refreshCasStats() {
    const res = requireOk(await requestResponse({ type: "cas-stats" }, 15000), "CAS stats failed");
    return { blobs: res.blobs || 0, bytes: res.bytes || 0, packages: res.packages || 0, licenses: res.licenses || 0, receipts: res.receipts || 0 };
}
export async function refreshPackages(opts = {}) {
    const res = requireOk(await requestResponse({ type: "pkg-list", query: opts.query || "", language: opts.language || "", kind: opts.kind || "" }, 20000), "package list failed");
    S.cas.packages = Array.isArray(res.packages) ? res.packages : [];
    save();
    return S.cas.packages;
}
export async function refreshEntitlements() {
    const res = requireOk(await requestResponse({ type: "pkg-entitlements" }, 20000), "could not load entitlements");
    S.cas.entitlements = Array.isArray(res.entitlements) ? res.entitlements : [];
    save();
    return S.cas.entitlements;
}
export async function casPut(bytes, opts = {}) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!u8.length)
        throw new Error("Cannot upload an empty package");
    const digest = blake3Hex(u8);
    if (opts.digest && String(opts.digest).toLowerCase() !== digest)
        throw new Error("BLAKE3 digest mismatch before upload");
    const res = requireOk(await requestResponse({ type: "cas-put", data: enc64(u8), digest }, opts.timeoutMs || 60000), "CAS upload failed");
    if (res.digest !== digest)
        throw new Error("Registry returned a different BLAKE3 digest");
    if (res.feeMicros > 0)
        void refreshWallet({ silent: true }).catch(() => { });
    return { digest, size: res.size, existed: !!res.existed, feeMicros: res.feeMicros || 0 };
}
export async function casGet(digest, opts = {}) {
    const d = String(digest || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(d))
        throw new Error("Invalid BLAKE3 digest");
    try {
        const cached = await idbGet("cas", d);
        if (cached) {
            const bytes = cached instanceof Uint8Array ? cached : new Uint8Array(cached.bytes || cached);
            if (blake3Hex(bytes) === d)
                return { digest: d, bytes, size: bytes.length, cached: true };
        }
    }
    catch { /* no local cache */ }
    const res = requireOk(await requestResponse({ type: "cas-get", digest: d }, opts.timeoutMs || 60000), "CAS download failed");
    const bytes = dec64(res.data || "");
    if (blake3Hex(bytes) !== d)
        throw new Error("Downloaded blob failed BLAKE3 verification");
    try { await idbPut("cas", bytes, d); } catch { /* cache is best effort */ }
    if (res.feeMicros > 0)
        void refreshWallet({ silent: true }).catch(() => { });
    return { digest: d, bytes, size: bytes.length, cached: false, feeMicros: res.feeMicros || 0 };
}
export async function casHas(digests) {
    const res = requireOk(await requestResponse({ type: "cas-has", digests: digests.slice(0, 256) }, 20000), "CAS lookup failed");
    return res.present || {};
}
export async function publishPackage(input) {
    const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes || []);
    if (!bytes.length)
        throw new Error("Choose a wasm or package payload to publish");
    const put = await casPut(bytes, { timeoutMs: 60000 });
    const pkg = {
        name: String(input.name || "").trim(),
        version: String(input.version || "").trim(),
        digest: put.digest,
        language: String(input.language || "wasm"),
        kind: String(input.kind || "wasm"),
        description: String(input.description || ""),
        entry: String(input.entry || ""),
        license: String(input.license || ""),
        price: {
            buy: Number(input.price?.buy || 0),
            rentPerDay: Number(input.price?.rentPerDay || 0),
        },
    };
    const res = requireOk(await requestResponse({ type: "pkg-publish", package: pkg }, 20000), "package publish failed");
    await refreshPackages().catch(() => {});
    return { ...res.package, feeMicros: put.feeMicros || 0 };
}
export async function unpublishPackage(name, version) {
    const res = requireOk(await requestResponse({ type: "pkg-unpublish", name, version }, 20000), "package unpublish failed");
    S.cas.packages = (S.cas.packages || []).filter((p) => !(p.name === name && p.version === version));
    save();
    return res;
}
export async function buyPackage(name, version) {
    const res = requireOk(await requestResponse({ type: "pkg-buy", name, version }, 30000), "package purchase failed");
    rememberEntitlement(res.entitlement);
    void refreshWallet({ silent: true }).catch(() => { });
    return res;
}
export async function rentPackage(name, version, days = 7) {
    const res = requireOk(await requestResponse({ type: "pkg-rent", name, version, days }, 30000), "package rent failed");
    rememberEntitlement(res.entitlement);
    void refreshWallet({ silent: true }).catch(() => { });
    return res;
}
export async function installPackage(name, version, opts = {}) {
    const res = requireOk(await requestResponse({ type: "pkg-install", name, version }, opts.timeoutMs || 60000), "package install failed");
    const bytes = dec64(res.data || "");
    const digest = String(res.package?.digest || "").toLowerCase();
    if (!digest || blake3Hex(bytes) !== digest)
        throw new Error("Installed payload failed BLAKE3 verification");
    try { await idbPut("cas", bytes, digest); } catch { /* cache is best effort */ }
    rememberEntitlement(res.entitlement);
    const entry = {
        name: res.package.name,
        version: res.package.version,
        digest,
        size: bytes.length,
        language: res.package.language || "wasm",
        kind: res.package.kind || "wasm",
        description: res.package.description || "",
        installedAt: now(),
        entitlement: res.entitlement || null,
        free: !!res.free,
        feeMicros: res.feeMicros || 0,
    };
    const installed = (S.cas.installed || []).filter((e) => !(e.name === entry.name && e.version === entry.version));
    installed.unshift(entry);
    S.cas.installed = installed.slice(0, 200);
    save();
    if (res.feeMicros > 0)
        void refreshWallet({ silent: true }).catch(() => { });
    return entry;
}
export async function installedPackageBytes(digest) {
    const got = await casGet(digest);
    return got.bytes;
}
export function removeInstalledPackage(name, version) {
    S.cas.installed = (S.cas.installed || []).filter((e) => !(e.name === name && e.version === version));
    save();
}
export function meshContactCount() {
    return (S.mesh.contacts || []).length;
}
