/* Browser-native cluster node agent.
 *
 * Each browser tab runs one ClusterAgent. A control-plane node runs a real
 * Raft/etcd server (etcd-core.js) over a cross-tab transport; a worker node
 * registers an etcd lease/heartbeat-backed Node record and never joins Raft.
 * Shared state lives in etcd KV under /lenslite/:
 *
 *   /lenslite/config              cluster id/name/createdAt
 *   /lenslite/members/<nodeId>    Raft member metadata
 *   /lenslite/nodes/<nodeId>      Node record attached to a liveness lease
 *   /lenslite/tokens/<id>         hashed join tokens (never the raw token)
 *   /lenslite/workers/<nodeId>    hashed worker rejoin credential
 *
 * The module is UI-free and Node-testable: pass a transport/network, an
 * explicit rng(), and storage callbacks. Entropy is never synthesized here.
 */
import { EtcdServer, randomToken } from "./etcd-core";
import { createBrowserNetwork } from "./cluster-transport";
import { blake3Hex } from "./blake3";

export const CLUSTER_KEYS = Object.freeze({
    PREFIX: "/lenslite/",
    CONFIG: "/lenslite/config",
    TOKENS: "/lenslite/tokens/",
    MEMBERS: "/lenslite/members/",
    NODES: "/lenslite/nodes/",
    WORKERS: "/lenslite/workers/",
});

const CONTROL_CHANNEL = "cluster";
const PRESENCE_TOPIC = "lenslite.cluster.presence";
const NODE_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,50}[a-z0-9])?$/;
const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/;
const TOKEN_RE = /^lkt\.([A-Za-z0-9_-]{8,32})\.([A-Za-z0-9_-]{16,128})$/;
const TOKEN_HASH_PREFIX = "lenslite-join-token.v1:";
const WORKER_HASH_PREFIX = "lenslite-worker-secret.v1:";
const TOKEN_ROLES = ["worker", "control-plane", "any"];
const ROUTE_RETRY_CODES = new Set(["NO_HANDLER", "REQUEST_TIMEOUT", "NO_LEADER", "NOT_LEADER", "NO_TARGET", "RPC_ERROR", "HANDLER_ERROR", "NOT_CONTROL_PLANE"]);
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export class ClusterError extends Error {
    constructor(message, code, extra) {
        super(message || code || "cluster error");
        this.name = "ClusterError";
        this.code = code || "CLUSTER_ERROR";
        if (extra && typeof extra === "object")
            Object.assign(this, extra);
    }
}

export function asClusterError(err, fallbackCode = "CLUSTER_ERROR") {
    if (err instanceof ClusterError)
        return err;
    const code = (err && err.code) || fallbackCode;
    const out = new ClusterError(err && err.message ? err.message : String(err || code), code);
    if (err && err.leaderId)
        out.leaderId = err.leaderId;
    return out;
}

function clampInt(value, lo, hi, fallback) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(lo, Math.min(hi, n));
}

function normStr(value, max = 256) {
    return String(value == null ? "" : value).slice(0, max);
}

function posInt(value, fallback) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/* Deterministic id generator from the explicit host-entropy rng. */
function rngId(length, rng, alphabet = ID_ALPHABET) {
    let out = "";
    for (let i = 0; i < length; i++) {
        const r = Number(rng());
        if (!Number.isFinite(r))
            throw new ClusterError("rng() returned a non-finite value", "ENTROPY_INVALID");
        out += alphabet[Math.floor(Math.max(0, Math.min(0.999999, r)) * alphabet.length)];
    }
    return out;
}

function sanitizeNodeId(nodeId) {
    const id = String(nodeId || "");
    if (!NODE_ID_RE.test(id))
        throw new ClusterError("invalid node id (expected 4-64 lowercase alphanumerics, - or _)", "INVALID_NODE_ID");
    return id;
}

function sanitizeNodeName(name, fallbackId) {
    const clean = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^[^a-z0-9]+/g, "").replace(/[^a-z0-9]+$/g, "").slice(0, 63);
    let out = clean(name);
    if (!out)
        out = clean(String(fallbackId || "node").replace(/_/g, "-"));
    if (!out || !NODE_NAME_RE.test(out))
        out = "node";
    return out;
}

function safeParse(raw) {
    try { return JSON.parse(raw); }
    catch { return null; }
}

export function sanitizeNodeSpec(raw) {
    const out = {};
    if (!raw || typeof raw !== "object")
        return out;
    for (const k of ["cpuCores", "memGi", "storageGi", "gpuCount", "podNet"]) {
        const n = Number(raw[k]);
        if (Number.isFinite(n) && n >= 0 && n <= 4096)
            out[k] = n;
    }
    for (const k of ["os", "arch", "gpuModel", "zone", "region", "internalIP", "instanceType", "storageType"]) {
        if (typeof raw[k] === "string" && raw[k])
            out[k] = raw[k].slice(0, 96);
    }
    if (raw.labels && typeof raw.labels === "object" && !Array.isArray(raw.labels)) {
        const labels = {};
        let count = 0;
        for (const [k, v] of Object.entries(raw.labels)) {
            if (count >= 40)
                break;
            if (typeof k !== "string" || typeof v !== "string" || !k)
                continue;
            labels[k.slice(0, 128)] = v.slice(0, 256);
            count++;
        }
        out.labels = labels;
    }
    return out;
}

/* Pure K8s-style Node record builder (mirrors store.js makeNode shape). */
export function makeClusterNodeRecord(rawSpec, ctx = {}) {
    const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
    const nodeId = String(ctx.nodeId || spec.id || "");
    const name = String(ctx.nodeName || spec.name || nodeId);
    const roles = Array.isArray(ctx.roles) && ctx.roles.length ? ctx.roles.slice() : (Array.isArray(spec.roles) && spec.roles.length ? spec.roles.slice() : ["worker"]);
    const controlPlane = roles.includes("control-plane");
    const os = typeof spec.os === "string" && spec.os ? spec.os : "linux";
    const arch = typeof spec.arch === "string" && spec.arch ? spec.arch : "amd64";
    const cpuCores = Math.max(1, Math.round(Number(spec.cpuCores) || 4));
    const memGi = Math.max(1, Math.round(Number(spec.memGi) || 8));
    const storageGi = Math.max(1, Math.round(Number(spec.storageGi) || 64));
    const gpuCount = Math.max(0, Math.round(Number(spec.gpuCount) || 0));
    const gpuModel = gpuCount ? (typeof spec.gpuModel === "string" && spec.gpuModel ? spec.gpuModel.slice(0, 96) : "NVIDIA A10G") : "";
    const internalIP = typeof spec.internalIP === "string" && spec.internalIP ? spec.internalIP.slice(0, 64) : "127.0.0.1";
    const nowMs = Number(ctx.now) || Date.now();
    const createdAt = Number(ctx.createdAt || spec.createdAt) || nowMs;
    const labels = Object.assign({
        "kubernetes.io/hostname": name,
        "kubernetes.io/os": os,
        "kubernetes.io/arch": arch,
        "beta.kubernetes.io/os": os,
        "beta.kubernetes.io/arch": arch,
        "topology.kubernetes.io/zone": typeof spec.zone === "string" && spec.zone ? spec.zone : "browser-tab",
        "topology.kubernetes.io/region": typeof spec.region === "string" && spec.region ? spec.region : "local",
        "node.kubernetes.io/instance-type": typeof spec.instanceType === "string" && spec.instanceType ? spec.instanceType : "lens." + roles.join("-") + "." + cpuCores + "x" + memGi,
        "lenslite.io/internal-ip": internalIP,
        "lenslite.io/gpu": gpuCount ? "true" : "false",
        "lenslite.io/gpu-count": String(gpuCount),
        "lenslite.io/gpu-model": gpuModel || "none",
        "lenslite.io/ram-gb": String(memGi),
        "lenslite.io/storage-gb": String(storageGi),
        "lenslite.io/storage-type": typeof spec.storageType === "string" && spec.storageType ? spec.storageType : "browser",
        "lenslite.io/os": os,
        "lenslite.io/arch": arch,
        "lenslite.io/cpu-cores": String(cpuCores),
        "lenslite.io/runtime": "browser-tab",
    }, sanitizeNodeSpec(spec).labels || {});
    if (gpuCount) {
        labels["nvidia.com/gpu.present"] = "true";
        labels["nvidia.com/gpu.count"] = String(gpuCount);
        labels["nvidia.com/gpu.product"] = gpuModel;
    }
    roles.forEach((r) => {
        labels[r === "control-plane" ? "node-role.kubernetes.io/control-plane" : "node-role.kubernetes.io/" + r] = "";
    });
    const capacity = {
        cpu: String(cpuCores),
        memory: memGi + "Gi",
        pods: "110",
        "ephemeral-storage": storageGi + "Gi",
    };
    if (gpuCount)
        capacity["nvidia.com/gpu"] = String(gpuCount);
    const taints = controlPlane ? [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] : [];
    return {
        id: nodeId,
        name,
        roles,
        controlPlane,
        clusterId: normStr(ctx.clusterId || spec.clusterId, 96),
        status: "Ready",
        unschedulable: false,
        taints,
        createdAt,
        updatedAt: nowMs,
        labels,
        addresses: [
            { type: "InternalIP", address: internalIP },
            { type: "Hostname", address: name },
        ],
        capacity,
        allocatable: { ...capacity },
        conditions: [
            { type: "MemoryPressure", status: "False", reason: "KubeletHasSufficientMemory" },
            { type: "DiskPressure", status: "False", reason: "KubeletHasNoDiskPressure" },
            { type: "PIDPressure", status: "False", reason: "KubeletHasSufficientPID" },
            { type: "Ready", status: "True", reason: "KubeletReady", message: "kubelet is posting ready status" },
        ],
        nodeInfo: {
            machineID: "lens-" + name,
            systemUUID: "lens-" + name,
            bootID: "lens-" + name,
            kernelVersion: "browser-tab/" + os,
            osImage: os === "linux" ? "Browser tab (WebAssembly)" : os,
            containerRuntimeVersion: "lenslite://wasm",
            kubeletVersion: "v1.31.0-lenslite",
            kubeProxyVersion: "v1.31.0-lenslite",
            operatingSystem: os,
            architecture: arch,
        },
        podNet: posInt(spec.podNet, 0),
    };
}

function parseTokenMeta(token) {
    const m = TOKEN_RE.exec(String(token || ""));
    if (!m)
        throw new ClusterError("join token format is invalid", "TOKEN_INVALID");
    return { id: m[1], secret: m[2] };
}

function tokenAllows(recordRole, requestedRole) {
    if (!requestedRole)
        return true;
    return recordRole === "any" || recordRole === requestedRole;
}

function joinRoleOf(value) {
    return value === "control-plane" ? "control-plane" : "worker";
}

export class ClusterAgent {
    constructor(opts = {}) {
        if (!opts || typeof opts.rng !== "function")
            throw new ClusterError("ClusterAgent requires an explicit rng() host-entropy source", "ENTROPY_REQUIRED");
        this.nodeId = sanitizeNodeId(opts.nodeId);
        this.nodeName = sanitizeNodeName(opts.nodeName || this.nodeId, this.nodeId);
        this.instanceId = opts.instanceId || rngId(12, opts.rng);
        this.rng = opts.rng;
        this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
        this.setTimer = typeof opts.setTimer === "function" ? opts.setTimer : ((fn, ms) => setTimeout(fn, ms));
        this.clearTimer = typeof opts.clearTimer === "function" ? opts.clearTimer : ((t) => clearTimeout(t));
        const roles = Array.isArray(opts.roles) && opts.roles.length ? opts.roles.filter((r) => r === "control-plane" || r === "worker") : ["control-plane"];
        this.roles = roles.length ? Array.from(new Set(roles)) : ["control-plane"];
        this.controlPlane = this.roles.includes("control-plane");
        this.mode = opts.mode || "auto"; // auto | bootstrap | join | idle
        this.clusterName = normStr(opts.clusterName || "lenslite-local", 96);
        this.nodeSpec = sanitizeNodeSpec(opts.nodeInfo || opts.spec || {});
        this.nodeCreatedAt = Number(opts.createdAt) || 0;
        this.electionMin = Number(opts.electionMin) || undefined;
        this.electionMax = Number(opts.electionMax) || undefined;
        this.heartbeatMs = Number(opts.heartbeatMs) || undefined;
        this.snapshotThreshold = Number(opts.snapshotThreshold) || undefined;
        this.leaseTtl = Math.max(1, Number(opts.leaseTtl) || 30);
        this.keepAliveMs = Math.max(100, Number(opts.keepAliveMs) || Math.floor(this.leaseTtl * 1000 / 3));
        this.snapshotMs = Math.max(100, Number(opts.snapshotMs) || 2000);
        this.presenceMs = Math.max(100, Number(opts.presenceMs) || 2000);
        this.peerTimeoutMs = Math.max(1000, Number(opts.peerTimeoutMs) || this.presenceMs * 3);
        this.claimWaitMs = Math.max(0, Number(opts.claimWaitMs) >= 0 ? Number(opts.claimWaitMs) : 120);
        this.rpcTimeoutMs = Math.max(200, Number(opts.rpcTimeoutMs) || 3000);
        this.joinTimeoutMs = Math.max(300, Number(opts.joinTimeoutMs) || 8000);
        this.catchUpTimeoutMs = Math.max(300, Number(opts.catchUpTimeoutMs) || 8000);

        const st = opts.storage || {};
        this.storage = {
            loadEtcd: typeof st.loadEtcd === "function" ? st.loadEtcd : async () => null,
            saveEtcd: typeof st.saveEtcd === "function" ? st.saveEtcd : async () => { },
            clearEtcd: typeof st.clearEtcd === "function" ? st.clearEtcd : async () => { },
            loadWorker: typeof st.loadWorker === "function" ? st.loadWorker : async () => null,
            saveWorker: typeof st.saveWorker === "function" ? st.saveWorker : async () => { },
            clearWorker: typeof st.clearWorker === "function" ? st.clearWorker : async () => { },
        };

        this.transport = opts.transport || null;
        this.network = opts.network || null;
        this._ownsNetwork = false;
        this._ownsEndpoint = false;
        if (!this.transport) {
            if (this.network && typeof this.network.join === "function") {
                this.transport = this.network.join(this.nodeId);
                this._ownsEndpoint = true;
            }
            else if (opts.useBroadcast !== false) {
                const net = createBrowserNetwork({ channelName: opts.channelName });
                if (net) {
                    this.network = net;
                    this.transport = net.join(this.nodeId);
                    this._ownsNetwork = true;
                    this._ownsEndpoint = true;
                }
            }
        }
        else {
            this._ownsEndpoint = !!opts.closeTransport;
        }
        if (!this.transport)
            throw new ClusterError("cluster transport is unavailable (BroadcastChannel unsupported)", "TRANSPORT_UNAVAILABLE");

        this.onChange = typeof opts.onChange === "function" ? opts.onChange : () => { };
        this.onError = typeof opts.onError === "function" ? opts.onError : () => { };
        this.onIdentityConflict = typeof opts.onIdentityConflict === "function" ? opts.onIdentityConflict : null;

        this.running = false;
        this.state = "stopped";
        this.server = null;
        this.clusterId = normStr(opts.clusterId, 96);
        this.leaderId = "";
        this.etcdStatus = null;
        this.wasLeader = false;
        this.snapshot = { clusterId: "", clusterName: this.clusterName, config: null, nodes: [], members: [], tokens: [], workerCount: 0, leaderId: "", revision: 0, now: 0 };
        this.nodeRecord = null;
        this.peers = new Map();
        this.lastSnapshotAt = 0;
        this.lastError = "";
        this.lastErrorCode = "";
        this.conflictError = null;
        this._yielding = false;
        this._persistAllowed = true;
        this._timers = new Set();
        this._intervalIds = new Set();
        this._presenceTimer = null;
        this._leaseTimer = null;
        this._leaseBusy = false;
        this._leaseId = 0;
        this._leaseExpiresAt = 0;
        this._leaseRenewedAt = 0;
        this._leaseHealthy = false;
        this._leaseError = "";
        this._worker = null;
        this._workerAuthFailed = false;
        this._workerHealthy = false;
        this._workerLeaseExpiresAt = 0;
        this._workerLeaseTtl = 0;
        this._workerLastKeepAliveAt = 0;
        this._workerKeepAliveTimer = null;
        this._workerSnapshotTimer = null;
        this._workerError = "";
        this._workerBusy = false;
        this._unwatch = null;
        this._snapshotScheduled = false;
        this._notifyPending = false;
        this._announceScheduled = false;
        this._joinPromise = null;
        this._tokenLocks = new Map();
        this._subRequest = null;
        this._subBroadcast = null;
        this._joinPrev = null;
        this._joinTargets = [];
    }

    _safeSetTimer(fn, ms) {
        const wrapped = () => {
            try { fn(); }
            catch (e) { this._noteError(e); }
        };
        let t;
        try { t = this.setTimer(wrapped, ms); }
        catch { return null; }
        if (this._timers) {
            this._timers.add(t);
        }
        return t;
    }

    _clearSafeTimer(t) {
        if (t == null)
            return;
        try { this.clearTimer(t); } catch { /* ignore */ }
        if (this._timers)
            this._timers.delete(t);
    }

    _clearIntervalHandle(t) {
        if (t == null)
            return;
        try { clearInterval(t); } catch { /* ignore */ }
        try { clearTimeout(t); } catch { /* ignore */ }
        this._intervalIds.delete(t);
        this._timers.delete(t);
    }

    _setInterval(fn, ms) {
        const tick = () => {
            if (!this.running)
                return;
            try {
                const r = fn();
                if (r && typeof r.catch === "function")
                    r.catch((e) => this._noteError(e));
            }
            catch (e) { this._noteError(e); }
        };
        const t = setInterval(tick, ms);
        this._intervalIds.add(t);
        return t;
    }

    _clearIntervals() {
        for (const t of Array.from(this._intervalIds))
            this._clearIntervalHandle(t);
        this._intervalIds.clear();
        if (this._presenceTimer != null) { this._clearSafeTimer(this._presenceTimer); this._presenceTimer = null; }
        if (this._leaseTimer != null) { this._clearSafeTimer(this._leaseTimer); this._leaseTimer = null; }
        if (this._workerKeepAliveTimer != null) { this._clearSafeTimer(this._workerKeepAliveTimer); this._workerKeepAliveTimer = null; }
        if (this._workerSnapshotTimer != null) { this._clearSafeTimer(this._workerSnapshotTimer); this._workerSnapshotTimer = null; }
    }

    _delay(ms) {
        return new Promise((resolve) => {
            const t = this._safeSetTimer(() => { this._timers.delete(t); resolve(); }, ms);
        });
    }

    _noteError(err) {
        if (!err)
            return;
        const e = asClusterError(err);
        this.lastError = e.message;
        this.lastErrorCode = e.code;
        try { this.onError(e); } catch { /* listener isolation */ }
    }

    _notify() {
        if (this._notifyPending)
            return;
        this._notifyPending = true;
        queueMicrotask(() => {
            this._notifyPending = false;
            try { this.onChange(this.getStatus()); } catch { /* listener isolation */ }
        });
    }

    _scheduleAnnounce() {
        if (this._announceScheduled)
            return;
        this._announceScheduled = true;
        queueMicrotask(() => {
            this._announceScheduled = false;
            this._announce("announce");
        });
    }

    _announce(kind = "announce") {
        if (!this.transport || typeof this.transport.broadcast !== "function")
            return;
        try {
            this.transport.broadcast(PRESENCE_TOPIC, { ...this._info(), kind });
        }
        catch { /* presence is best effort */ }
    }

    _info() {
        const etcd = this.server ? this.server.status() : null;
        return {
            kind: "info",
            nodeId: this.nodeId,
            nodeName: this.nodeName,
            instanceId: this.instanceId,
            roles: this.roles.slice(),
            controlPlane: this.controlPlane,
            state: this.state,
            clusterId: this.clusterId,
            clusterName: this.clusterName,
            leaderId: this._currentLeaderId(),
            isLeader: !!(this.server && this.server.isLeader()),
            hasEtcd: !!this.server,
            joinable: this.state === "control-plane" && !!this.server,
            member: !!(etcd && Array.isArray(etcd.members) && etcd.members.includes(this.nodeId)),
            members: etcd && Array.isArray(etcd.members) ? etcd.members.slice() : [],
            term: etcd ? Number(etcd.term) || 0 : 0,
            now: this.now(),
        };
    }

    _currentLeaderId() {
        if (this.server) {
            if (this.server.isLeader())
                return this.nodeId;
            const l = this.server.leaderId();
            if (l)
                return l;
        }
        return this.leaderId || "";
    }

    _startPresence() {
        if (this._presenceTimer != null)
            return;
        this._presenceTimer = this._setInterval(() => {
            this._announce("announce");
            const cutoff = this.now() - this.peerTimeoutMs;
            let removed = false;
            for (const [id, peer] of Array.from(this.peers.entries())) {
                if ((peer.seenAt || 0) < cutoff) {
                    this.peers.delete(id);
                    removed = true;
                }
            }
            if (removed)
                this._notify();
        }, this.presenceMs);

    }

    _onPresence(from, payload) {
        if (!payload || typeof payload !== "object")
            return;
        if (payload.instanceId && payload.instanceId === this.instanceId)
            return;
        if (payload.nodeId === this.nodeId) {
            if (payload.instanceId && payload.instanceId !== this.instanceId) {
                this._handleIdentityConflict(String(payload.instanceId));
                if (!this._yielding && (payload.kind === "claim" || payload.kind === "hello"))
                    this._announce("announce");
            }
            return;
        }
        if (from && payload.nodeId && from !== payload.nodeId)
            return;
        if (payload.kind === "leave") {
            if (this.peers.delete(payload.nodeId))
                this._notify();
            return;
        }
        if ((payload.kind === "hello" || payload.kind === "claim") && this.controlPlane && this.state !== "conflict" && this.state !== "stopped") {
            this._announce("announce");
        }
        if (payload.kind === "claim" || payload.kind === "hello" || payload.kind === "announce") {
            const prev = this.peers.get(payload.nodeId);
            const entry = {
                nodeId: payload.nodeId,
                nodeName: payload.nodeName || payload.nodeId,
                roles: Array.isArray(payload.roles) ? payload.roles.slice() : [],
                controlPlane: !!payload.controlPlane,
                state: payload.state || "",
                clusterId: payload.clusterId || "",
                clusterName: payload.clusterName || "",
                leaderId: payload.leaderId || "",
                isLeader: !!payload.isLeader,
                hasEtcd: !!payload.hasEtcd,
                joinable: !!payload.joinable,
                member: !!payload.member,
                members: Array.isArray(payload.members) ? payload.members.slice() : [],
                term: Number(payload.term) || 0,
                seenAt: this.now(),
            };
            this.peers.set(payload.nodeId, entry);
            if (entry.controlPlane && entry.isLeader && (this.state === "worker" || this.state === "reconnecting" || !this.controlPlane) && entry.clusterId && (!this.clusterId || entry.clusterId === this.clusterId))
                this.leaderId = entry.nodeId;
            const changed = !prev || prev.isLeader !== entry.isLeader || prev.state !== entry.state || prev.clusterId !== entry.clusterId || prev.leaderId !== entry.leaderId || prev.members.length !== entry.members.length || prev.controlPlane !== entry.controlPlane;
            if (changed && (this.running || this.controlPlane))
                this._notify();
        }
    }

    _handleIdentityConflict(otherInstanceId) {
        if (this._yielding || this.state === "stopped" || this.state === "conflict")
            return;
        /* Deterministic winner: the lexicographically smaller instance id. */
        if (this.instanceId <= otherInstanceId)
            return;
        const err = new ClusterError("another browser tab already owns node identity " + this.nodeId, "IDENTITY_CONFLICT", { nodeId: this.nodeId });
        this.conflictError = err;
        this._yielding = true;
        this._lastErrorBeforeConflict = this.lastError;
        try { this.onError(err); } catch { /* ignore */ }
        void this._yieldToConflict(err);
    }

    async _yieldToConflict(err) {
        this._clearIntervals();
        if (this._unwatch) {
            try { this._unwatch(); } catch { /* ignore */ }
            this._unwatch = null;
        }
        if (this.server) {
            this._persistAllowed = false;
            const s = this.server;
            this.server = null;
            try { s.stop(); } catch { /* ignore */ }
        }
        this.state = "conflict";
        this.conflictError = err;
        this.running = false;
        if (typeof this.onIdentityConflict === "function") {
            try { this.onIdentityConflict(err); } catch { /* ignore */ }
        }
        this._notify();
    }

    _candidateControlPlanes() {
        const list = [];
        for (const p of this.peers.values()) {
            if (!p.controlPlane || !p.nodeId || p.nodeId === this.nodeId)
                continue;
            if (p.state === "conflict" || p.state === "stopped")
                continue;
            list.push(p);
        }
        list.sort((a, b) => (Number(b.isLeader) - Number(a.isLeader)) || ((a.seenAt || 0) - (b.seenAt || 0)) || String(a.nodeId).localeCompare(String(b.nodeId)));
        return list;
    }

    _leaderTargets(extra = []) {
        const out = [];
        const add = (id) => {
            if (id && id !== this.nodeId && !out.includes(id))
                out.push(id);
        };
        for (const id of extra)
            add(id);
        if (this.server && this.server.leaderId())
            add(this.server.leaderId());
        if (this.snapshot && this.snapshot.leaderId)
            add(this.snapshot.leaderId);
        if (this.leaderId)
            add(this.leaderId);
        const peers = this._candidateControlPlanes();
        for (const p of peers)
            if (p.isLeader && (!this.clusterId || !p.clusterId || p.clusterId === this.clusterId))
                add(p.nodeId);
        for (const p of peers)
            if (this.clusterId && p.clusterId === this.clusterId)
                add(p.nodeId);
        for (const p of peers) {
            if (!this.clusterId || !p.clusterId || p.clusterId === this.clusterId || this.state === "joining")
                add(p.nodeId);
        }
        return out;
    }

    async _startInternal() {
        if (this.running)
            return this;
        this.running = true;
        this.state = "booting";
        this._yielding = false;
        this.conflictError = null;
        this._subRequest = this.transport.onRequest(CONTROL_CHANNEL, async (payload, from) => await this._handleClusterRpc(payload, from));
        this._subBroadcast = this.transport.onBroadcast(PRESENCE_TOPIC, (from, payload) => this._onPresence(from, payload));
        this._announce("claim");
        if (this.claimWaitMs > 0)
            await this._delay(this.claimWaitMs);
        if (this.state === "conflict" || this._yielding)
            throw this.conflictError || new ClusterError("another tab owns node identity " + this.nodeId, "IDENTITY_CONFLICT", { nodeId: this.nodeId });
        if (!this.running || this.state === "stopped")
            throw new ClusterError("cluster agent stopped during startup", "STOPPED");
        this._startPresence();
        if (this.controlPlane) {
            if (this.mode === "idle" || this.mode === "join") {
                this.state = "idle";
                this._notify();
            }
            else {
                let saved = null;
                try { saved = await this.storage.loadEtcd(); }
                catch (e) { this._noteError(e); }
                if (saved && saved.raft) {
                    const restored = await this._startSavedServer(saved);
                    if (!restored) {
                        this.state = "removed";
                        this.lastError = "this node was removed from its cluster";
                        this.lastErrorCode = "NODE_REMOVED";
                    }
                }
                else if (this.mode === "auto" || this.mode === "bootstrap") {
                    await this._bootstrapSolo();
                }
                else {
                    this.state = "idle";
                }
            }
        }
        else {
            this.state = "idle";
            let savedWorker = null;
            try { savedWorker = await this.storage.loadWorker(); }
            catch (e) { this._noteError(e); }
            if (savedWorker && savedWorker.secret && savedWorker.clusterId && savedWorker.nodeId === this.nodeId) {
                this._worker = {
                    nodeId: this.nodeId,
                    clusterId: String(savedWorker.clusterId),
                    secret: String(savedWorker.secret),
                    leaseId: Number(savedWorker.leaseId) || 0,
                    leaseTtl: this.leaseTtl,
                };
                this.clusterId = this._worker.clusterId;
                this.clusterName = normStr(savedWorker.clusterName || this.clusterName, 96);
                if (savedWorker.nodeSpec)
                    this.nodeSpec = sanitizeNodeSpec(savedWorker.nodeSpec);
                this.state = "reconnecting";
                this._startWorkerLoops(true);
            }
            this._notify();
        }
        this._announce("announce");
        return this;
    }

    start() {
        if (this.running)
            return Promise.resolve(this);
        if (this._starting)
            return this._starting;
        const p = this._startInternal().catch(async (err) => {
            const e = asClusterError(err);
            this.lastError = e.message;
            this.lastErrorCode = e.code;
            if (e.code === "IDENTITY_CONFLICT" || this.state === "conflict") {
                this.running = false;
                this.state = "conflict";
                this._notify();
                throw e;
            }
            this._noteError(e);
            try { await this.stop(); } catch { /* ignore */ }
            this.state = "error";
            this.lastError = e.message;
            this.lastErrorCode = e.code;
            this._notify();
            throw e;
        }).finally(() => {
            if (this._starting === p)
                this._starting = null;
        });
        this._starting = p;
        return p;
    }

    async stop() {
        if (this.state === "stopped")
            return;
        this.running = false;
        this._announce("leave");
        this._clearIntervals();
        this._yielding = false;
        if (this._unwatch) {
            try { this._unwatch(); } catch { /* ignore */ }
            this._unwatch = null;
        }
        if (this.server) {
            const s = this.server;
            try { await s.flushPersist(); } catch { /* ignore */ }
            this.server = null;
            this._persistAllowed = false;
            try { s.stop(); } catch { /* ignore */ }
        }
        if (this._subRequest) {
            try { this._subRequest(); } catch { /* ignore */ }
            this._subRequest = null;
        }
        if (this._subBroadcast) {
            try { this._subBroadcast(); } catch { /* ignore */ }
            this._subBroadcast = null;
        }
        this.state = "stopped";
        this._notify();
    }

    async close() {
        await this.stop();
        try {
            if (this._ownsEndpoint && this.transport && typeof this.transport.close === "function")
                this.transport.close();
        } catch { /* ignore */ }
        if (this._ownsNetwork && this.network && typeof this.network.close === "function") {
            try { this.network.close(); } catch { /* ignore */ }
        }
        this._ownsEndpoint = false;
        this._ownsNetwork = false;
    }

    /* ---------- etcd server plumbing ---------- */

    _createServer(opts = {}) {
        const server = new EtcdServer({
            id: this.nodeId,
            members: opts.members,
            learner: !!opts.learner,
            transport: this.transport,
            rng: this.rng,
            now: this.now,
            setTimer: (fn, ms) => {
                const wrapped = () => {
                    try { fn(); }
                    catch (e) { this._noteError(e); }
                };
                const t = setTimeout(wrapped, ms);
                if (t && typeof t.unref === "function")
                    t.unref();
                return t;
            },
            clearTimer: (t) => clearTimeout(t),
            electionMin: this.electionMin,
            electionMax: this.electionMax,
            heartbeatMs: this.heartbeatMs,
            snapshotThreshold: this.snapshotThreshold,
            persistence: {
                load: async () => null,
                save: async (snap) => {
                    if (!this._persistAllowed)
                        return;
                    await this.storage.saveEtcd(snap);
                },
            },
            loadState: opts.loadState,
            onStatus: (st) => this._onServerStatus(server, st),
            onError: (e) => this._noteError(e),
        });
        return server;
    }

    _onServerStatus(server, st) {
        if (server !== this.server)
            return;
        this.etcdStatus = st;
        const prevLeader = this.leaderId;
        const leader = st.isLeader ? this.nodeId : (st.leaderId || "");
        if (leader)
            this.leaderId = leader;
        let changed = false;
        if (!!st.isLeader !== this.wasLeader) {
            this.wasLeader = !!st.isLeader;
            changed = true;
            if (st.isLeader)
                this._ensureControlLeaseSoon();
        }
        if (leader && leader !== prevLeader) {
            changed = true;
            this._scheduleAnnounce();
            if (this.state === "control-plane")
                this._scheduleSnapshotRefresh();
        }
        if (st.learner !== this._wasLearner) {
            this._wasLearner = st.learner;
            changed = true;
        }
        if (changed || st.isLeader)
            this._notify();
    }

    _readConfigFromRange(res) {
        const kv = res && Array.isArray(res.kvs) && res.kvs[0];
        if (!kv)
            return null;
        const rec = safeParse(kv.value);
        return rec && typeof rec === "object" ? rec : null;
    }

    _bootstrapSolo() {
        if (!this.controlPlane)
            throw new ClusterError("only control-plane nodes can bootstrap", "INVALID_ROLE");
        const clusterId = "lens-" + rngId(12, this.rng);
        const createdAt = this.now();
        this._persistAllowed = true;
        this.server = this._createServer({
            members: [this.nodeId],
            loadState: async () => null,
        });
        return (async () => {
            const server = this.server;
            await server.start();
            await server.campaign();
            await server.waitForLeader(this.joinTimeoutMs);
            if (!server.isLeader())
                throw new ClusterError("bootstrap campaign did not become leader", "NO_LEADER");
            const config = { version: 1, clusterId, name: this.clusterName, createdAt };
            const memberRecord = {
                id: this.nodeId,
                nodeId: this.nodeId,
                name: this.nodeName,
                roles: this.roles.slice(),
                controlPlane: true,
                clusterId,
                joinedAt: createdAt,
                instanceId: this.instanceId,
                spec: sanitizeNodeSpec(this.nodeSpec),
            };
            await server.put(CLUSTER_KEYS.CONFIG, JSON.stringify(config));
            await server.put(CLUSTER_KEYS.MEMBERS + this.nodeId, JSON.stringify(memberRecord));
            this.clusterId = clusterId;
            this.leaderId = this.nodeId;
            this.state = "control-plane";
            this._persistAllowed = true;
            this._installWatch(server);
            this._startControlLoops();
            try { await this._ensureControlLease(); } catch (e) { this._noteError(e); }
            server.schedulePersist();
            try { await server.flushPersist(); } catch { /* ignore */ }
            await this._refreshSnapshot();
            this._scheduleAnnounce();
            this._notify();
        })();
    }

    async _startSavedServer(saved) {
        const raft = saved && saved.raft;
        if (!raft || !Array.isArray(raft.members) || !raft.members.length)
            return false;
        if (!raft.members.includes(this.nodeId))
            return false;
        this._persistAllowed = true;
        const server = this._createServer({
            members: raft.members.slice(),
            loadState: async () => saved,
        });
        this.server = server;
        await server.start();
        const cfg = this._readConfigFromRange(server.rangeLocal({ key: CLUSTER_KEYS.CONFIG }));
        if (cfg) {
            this.clusterId = String(cfg.clusterId || "");
            this.clusterName = normStr(cfg.name || this.clusterName, 96);
        }
        else if (!this.clusterId) {
            this.clusterId = normStr(saved.clusterId, 96);
        }
        this.roles = ["control-plane"];
        this.controlPlane = true;
        this.state = "control-plane";
        this._installWatch(server);
        if (raft.members.length === 1) {
            try {
                await server.campaign();
                await server.waitForLeader(this.joinTimeoutMs);
            }
            catch (e) { this._noteError(e); }
        }
        else {
            try { await server.waitForLeader(Math.min(this.joinTimeoutMs, Math.max(1200, (this.electionMax || 700) * 3))); }
            catch (e) { /* election retries continue on the Raft timer */ }
        }
        this.leaderId = server.isLeader() ? this.nodeId : (server.leaderId() || "");
        this._startControlLoops();
        this._scheduleSnapshotRefresh();
        this._announce("announce");
        this._notify();
        return true;
    }

    _makeSelfNodeRecord() {
        const createdAt = this.nodeCreatedAt || (this.nodeRecord && Number(this.nodeRecord.createdAt)) || this.now();
        this.nodeCreatedAt = createdAt;
        return makeClusterNodeRecord(this.nodeSpec, {
            nodeId: this.nodeId,
            nodeName: this.nodeName,
            roles: this.roles,
            clusterId: this.clusterId,
            createdAt,
            now: this.now(),
        });
    }

    _installWatch(server) {
        if (this._unwatch) {
            try { this._unwatch(); } catch { /* ignore */ }
            this._unwatch = null;
        }
        try {
            this._unwatch = server.watch({ key: CLUSTER_KEYS.PREFIX, prefix: true }, () => {
                this._scheduleSnapshotRefresh();
            });
        }
        catch { /* watch is best effort; periodic refresh still runs */ }
    }

    _scheduleSnapshotRefresh() {
        if (this._snapshotScheduled)
            return;
        this._snapshotScheduled = true;
        queueMicrotask(() => {
            this._snapshotScheduled = false;
            if (this.controlPlane && this.state === "control-plane" && this.server)
                void this._refreshSnapshot().catch((e) => this._noteError(e));
        });
    }

    _refreshSnapshotSoon() {
        this._scheduleSnapshotRefresh();
    }

    _startControlLoops() {
        if (this._leaseTimer != null)
            return;
        this._leaseTimer = this._setInterval(() => {
            if (this.state === "control-plane" && this.controlPlane && this.server)
                void this._ensureControlLease();
        }, this.keepAliveMs);

        if (!this._controlSnapshotTimer) {
            this._controlSnapshotTimer = this._setInterval(() => {
                if (this.state === "control-plane" && this.controlPlane && this.server)
                    void this._refreshSnapshot().catch(() => { });
            }, this.snapshotMs);

        }
    }

    _ensureControlLeaseSoon() {
        if (this._leaseSoonScheduled)
            return;
        this._leaseSoonScheduled = true;
        this._safeSetTimer(() => {
            this._leaseSoonScheduled = false;
            if (this.state === "control-plane" && this.controlPlane && this.server)
                void this._ensureControlLease();
        }, 0);
    }

    async _ensureControlLease() {
        if (this._leaseBusy || !this.server || !this.controlPlane || this.state !== "control-plane")
            return;
        this._leaseBusy = true;
        const server = this.server;
        try {
            let entry = null;
            try {
                const res = await server.range({ key: CLUSTER_KEYS.NODES + this.nodeId });
                entry = res && res.kvs && res.kvs[0] ? res.kvs[0] : null;
            }
            catch (e) {
                if (e && e.code === "NO_LEADER") {
                    this._leaseHealthy = false;
                    this._leaseError = "no leader";
                    return;
                }
                throw e;
            }
            if (entry && entry.lease) {
                const r = await server.leaseKeepAlive(entry.lease);
                this._leaseId = entry.lease;
                this._leaseExpiresAt = r.expiresAt;
                this._leaseRenewedAt = this.now();
                this._leaseHealthy = true;
                this._leaseError = "";
                return;
            }
            const lease = await server.leaseGrant(this.leaseTtl);
            const record = this._makeSelfNodeRecord();
            await server.put(CLUSTER_KEYS.NODES + this.nodeId, JSON.stringify(record), { lease: lease.id });
            this._leaseId = lease.id;
            this._leaseExpiresAt = lease.expiresAt;
            this._leaseRenewedAt = this.now();
            this._leaseHealthy = true;
            this._leaseError = "";
            this.nodeRecord = record;
            this._scheduleSnapshotRefresh();
            this._notify();
        }
        catch (e) {
            const err = asClusterError(e);
            this._leaseHealthy = false;
            this._leaseError = err.message;
            if (err.code !== "NO_LEADER" && err.code !== "NOT_LEADER" && err.code !== "LEASE_NOT_FOUND" && err.code !== "LEASE_EXPIRED")
                this._noteError(err);
        }
        finally {
            this._leaseBusy = false;
        }
    }

    /* ---------- snapshots ---------- */

    _parseSnapshotRange(res, status) {
        const snap = {
            v: 1,
            clusterId: this.clusterId,
            clusterName: this.clusterName,
            config: null,
            nodes: [],
            members: [],
            tokens: [],
            workerCount: 0,
            leaderId: this._currentLeaderId(),
            isLeader: !!(this.server && this.server.isLeader()),
            status: status || (this.server ? this.server.status() : null),
            revision: res && Number(res.revision) || 0,
            now: this.now(),
        };
        const workers = new Set();
        for (const kv of res && Array.isArray(res.kvs) ? res.kvs : []) {
            if (!kv || typeof kv.key !== "string")
                continue;
            if (kv.key === CLUSTER_KEYS.CONFIG) {
                const cfg = safeParse(kv.value);
                if (cfg) {
                    snap.config = {
                        clusterId: normStr(cfg.clusterId, 96),
                        name: normStr(cfg.name || "lenslite-local", 96),
                        version: Number(cfg.version) || 1,
                        createdAt: Number(cfg.createdAt) || 0,
                    };
                    if (cfg.clusterId)
                        snap.clusterId = String(cfg.clusterId);
                    if (cfg.name)
                        snap.clusterName = String(cfg.name);
                }
            }
            else if (kv.key.startsWith(CLUSTER_KEYS.NODES)) {
                const rec = safeParse(kv.value);
                if (rec && typeof rec === "object") {
                    rec.leaseId = Number(kv.lease) || 0;
                    const lease = this.server && this.server.state && this.server.state.leases.get(kv.lease);
                    if (lease)
                        rec.leaseExpiresAt = lease.expiresAt;
                    snap.nodes.push(rec);
                }
            }
            else if (kv.key.startsWith(CLUSTER_KEYS.MEMBERS)) {
                const rec = safeParse(kv.value);
                if (rec && typeof rec === "object")
                    snap.members.push(rec);
            }
            else if (kv.key.startsWith(CLUSTER_KEYS.TOKENS)) {
                const rec = safeParse(kv.value);
                if (rec && typeof rec === "object") {
                    const nowMs = this.now();
                    if (Number(rec.expiresAt) > nowMs && (Number(rec.uses) || 0) < (Number(rec.maxUses) || 1)) {
                        snap.tokens.push({
                            id: rec.id,
                            role: rec.role,
                            label: rec.label || "",
                            createdAt: Number(rec.createdAt) || 0,
                            expiresAt: Number(rec.expiresAt) || 0,
                            maxUses: Number(rec.maxUses) || 1,
                            uses: Number(rec.uses) || 0,
                        });
                    }
                }
            }
            else if (kv.key.startsWith(CLUSTER_KEYS.WORKERS)) {
                workers.add(kv.key);
            }
        }
        snap.workerCount = workers.size;
        snap.nodes.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
        snap.members.sort((a, b) => String(a.id || a.nodeId).localeCompare(String(b.id || b.nodeId)));
        snap.tokens.sort((a, b) => String(a.id).localeCompare(String(b.id)));
        return snap;
    }

    _applySnapshot(snap) {
        if (!snap || typeof snap !== "object" || !snap.v)
            return;
        this.snapshot = {
            v: 1,
            clusterId: String(snap.clusterId || this.clusterId || ""),
            clusterName: String(snap.clusterName || this.clusterName || ""),
            nodeRecord: this.nodeRecord ? { ...this.nodeRecord } : null,
            config: snap.config || null,
            nodes: Array.isArray(snap.nodes) ? snap.nodes.map((n) => ({ ...n })) : [],
            members: Array.isArray(snap.members) ? snap.members.map((m) => ({ ...m })) : [],
            tokens: Array.isArray(snap.tokens) ? snap.tokens.map((t) => ({ ...t })) : [],
            workerCount: Number(snap.workerCount) || 0,
            leaderId: String(snap.leaderId || ""),
            isLeader: !!snap.isLeader,
            status: snap.status || null,
            revision: Number(snap.revision) || 0,
            now: Number(snap.now) || this.now(),
        };
        if (this.snapshot.clusterId)
            this.clusterId = this.snapshot.clusterId;
        if (this.snapshot.clusterName)
            this.clusterName = this.snapshot.clusterName;
        if (this.state === "worker" || this.state === "reconnecting") {
            if (this.snapshot.leaderId)
                this.leaderId = this.snapshot.leaderId;
        }
        const mine = this.snapshot.nodes.find((n) => n.id === this.nodeId);
        if (mine)
            this.nodeRecord = mine;
        else if (this.snapshot.nodes.length || this.state === "worker" || this.state === "control-plane")
            this.nodeRecord = null;
        this.lastSnapshotAt = this.now();
        this._notify();
    }

    async _refreshSnapshot() {
        if (!this.server || !this.controlPlane)
            return null;
        let res;
        try {
            res = await this.server.range({ key: CLUSTER_KEYS.PREFIX, prefix: true });
        }
        catch {
            res = this.server.rangeLocal({ key: CLUSTER_KEYS.PREFIX, prefix: true });
        }
        const snap = this._parseSnapshotRange(res);
        this._applySnapshot(snap);
        return snap;
    }

    async _collectSnapshot() {
        if (!this.server)
            throw new ClusterError("etcd server is not running", "NOT_CONTROL_PLANE");
        const res = this.server.rangeLocal({ key: CLUSTER_KEYS.PREFIX, prefix: true });
        const snap = this._parseSnapshotRange(res, this.server.status());
        this._applySnapshot(snap);
        return snap;
    }

    async _refreshWorkerSnapshot() {
        if (!this._worker || !this.running)
            return;
        if (this.state !== "worker" && this.state !== "reconnecting")
            return;
        try {
            const snap = await this._callLeader({ op: "snapshot" }, { targets: this._leaderTargets() });
            if (snap)
                this._applySnapshot(snap);
        }
        catch (e) {
            const err = asClusterError(e);
            if (err.code !== "NO_TARGET" && err.code !== "NO_LEADER" && err.code !== "REQUEST_TIMEOUT" && err.code !== "NOT_LEADER")
                this._workerError = err.message;
        }
    }

    /* ---------- joining a cluster ---------- */

    joinWithToken(token, opts = {}) {
        if (this._joinPromise)
            return Promise.reject(new ClusterError("a join is already in progress", "JOIN_IN_PROGRESS"));
        const p = this._joinWithTokenInternal(token, opts).finally(() => {
            if (this._joinPromise === p)
                this._joinPromise = null;
        });
        this._joinPromise = p;
        return p;
    }

    async _joinWithTokenInternal(token, opts = {}) {
        if (!this.running)
            await this.start();
        const raw = String(token || "").trim();
        parseTokenMeta(raw);
        const role = joinRoleOf(opts.role || (this.controlPlane ? "control-plane" : "worker"));
        const targets = [];
        const addTarget = (id) => {
            if (id && id !== this.nodeId && !targets.includes(id))
                targets.push(id);
        };
        addTarget(opts.targetNodeId || opts.target);
        for (const p of this._candidateControlPlanes())
            addTarget(p.nodeId);
        if (!targets.length)
            throw new ClusterError("no control-plane node found to join (open a control-plane tab first)", "NO_TARGET");
        let precheck = null;
        let lastErr = null;
        for (const target of targets) {
            try {
                const res = await this.transport.request(target, CONTROL_CHANNEL, { op: "join-precheck", token: raw, role, nodeId: this.nodeId }, this.rpcTimeoutMs);
                if (res && res.ok) {
                    precheck = { ...res, observedBy: target };
                    break;
                }
            }
            catch (e) {
                const err = asClusterError(e);
                if (err.code === "TOKEN_INVALID" || err.code === "TOKEN_EXPIRED" || err.code === "TOKEN_EXHAUSTED" || err.code === "TOKEN_ROLE_MISMATCH" || err.code === "TOKEN_WRONG_CLUSTER")
                    throw err;
                lastErr = err;
            }
        }
        if (!precheck)
            throw lastErr || new ClusterError("no control-plane node accepted the join precheck", "NO_TARGET");
        if (!tokenAllows(precheck.token && precheck.token.role, role))
            throw new ClusterError("join token is not valid for role " + role, "TOKEN_ROLE_MISMATCH");
        if (precheck.occupied)
            throw new ClusterError("this node identity is already a member of that cluster", "NODE_EXISTS");
        const primaryTargets = [precheck.observedBy, precheck.leaderId, ...(Array.isArray(precheck.members) ? precheck.members : []), ...targets];
        if (role === "control-plane")
            return await this._joinControlPlane(raw, precheck, primaryTargets);
        return await this._joinWorker(raw, precheck, primaryTargets);
    }

    _clearControlTimers() {
        if (this._leaseTimer != null) { this._clearIntervalHandle(this._leaseTimer); this._leaseTimer = null; }
        if (this._controlSnapshotTimer != null) { this._clearIntervalHandle(this._controlSnapshotTimer); this._controlSnapshotTimer = null; }
    }

    async _joinControlPlane(raw, precheck, primaryTargets) {
        const prev = { roles: this.roles.slice(), controlPlane: this.controlPlane };
        const hadSolo = !!this.server;
        if (hadSolo) {
            try { await this.server.flushPersist(); } catch { /* ignore */ }
            this._persistAllowed = false;
            this._clearControlTimers();
            if (this._unwatch) {
                try { this._unwatch(); } catch { /* ignore */ }
                this._unwatch = null;
            }
            const old = this.server;
            this.server = null;
            try { old.stop(); } catch { /* ignore */ }
        }
        const members = Array.from(new Set((Array.isArray(precheck.members) ? precheck.members : []).filter((m) => m !== this.nodeId)));
        let server = null;
        let joinRequested = false;
        try {
            if (!members.length)
                throw new ClusterError("target cluster has no existing members to learn from", "INVALID_MEMBERS");
            this.state = "joining";
            this._notify();
            server = this._createServer({ members, learner: true, loadState: async () => null });
            this.server = server;
            this._persistAllowed = false;
            await server.start();
            joinRequested = true;
            const reply = await this._callLeader({
                op: "join-control",
                token: raw,
                role: "control-plane",
                nodeId: this.nodeId,
                nodeName: this.nodeName,
                roles: ["control-plane"],
                spec: sanitizeNodeSpec(this.nodeSpec),
                instanceId: this.instanceId,
            }, { targets: primaryTargets });
            await this._waitUntil(async () => {
                const st = server.status();
                if (!st.members.includes(this.nodeId))
                    return false;
                let cfg, mem;
                try {
                    cfg = server.rangeLocal({ key: CLUSTER_KEYS.CONFIG });
                    mem = server.rangeLocal({ key: CLUSTER_KEYS.MEMBERS + this.nodeId });
                }
                catch { return false; }
                return !!(cfg && cfg.kvs && cfg.kvs.length && mem && mem.kvs && mem.kvs.length);
            }, this.catchUpTimeoutMs, 25);
            this._persistAllowed = true;
            this.roles = ["control-plane"];
            this.controlPlane = true;
            this.clusterId = String(reply.clusterId || precheck.clusterId || this.clusterId || "");
            this.clusterName = normStr(reply.clusterName || precheck.clusterName || this.clusterName, 96);
            this.leaderId = server.leaderId() || reply.leaderId || "";
            this.wasLeader = server.isLeader();
            this.state = "control-plane";
            this._installWatch(server);
            this._startControlLoops();
            await this._ensureControlLease();
            server.schedulePersist();
            try { await server.flushPersist(); } catch { /* ignore */ }
            try { await this.storage.clearWorker?.(); } catch { /* ignore */ }
            await this._refreshSnapshot().catch(() => null);
            this._scheduleAnnounce();
            this._notify();
            return this.getStatus();
        }
        catch (err) {
            const e = asClusterError(err, "JOIN_FAILED");
            if (server) {
                try { server.stop(); } catch { /* ignore */ }
            }
            if (this.server === server)
                this.server = null;
            this._persistAllowed = false;
            if (joinRequested) {
                try { await this._callLeader({ op: "join-abort", nodeId: this.nodeId }, { targets: primaryTargets, timeout: 1200 }); }
                catch { /* best effort */ }
            }
            this.roles = prev.roles;
            this.controlPlane = prev.controlPlane;
            if (hadSolo) {
                let restored = false;
                try {
                    const saved = await this.storage.loadEtcd();
                    restored = await this._startSavedServer(saved);
                }
                catch { restored = false; }
                if (!restored) {
                    this.state = "error";
                    this._noteError(new ClusterError("could not restore local etcd after failed join", "ROLLBACK_FAILED"));
                }
            }
            else {
                this.state = "idle";
            }
            this._notify();
            throw e;
        }
    }

    async _joinWorker(raw, precheck, primaryTargets) {
        const reply = await this._callLeader({
            op: "join-worker",
            token: raw,
            role: "worker",
            nodeId: this.nodeId,
            nodeName: this.nodeName,
            spec: sanitizeNodeSpec(this.nodeSpec),
            instanceId: this.instanceId,
        }, { targets: primaryTargets });
        if (!reply || !reply.secret)
            throw new ClusterError("leader returned an invalid worker join response", "JOIN_FAILED");
        if (this.server) {
            try { await this.server.flushPersist(); } catch { /* ignore */ }
            this._persistAllowed = false;
            this._clearControlTimers();
            if (this._unwatch) {
                try { this._unwatch(); } catch { /* ignore */ }
                this._unwatch = null;
            }
            const old = this.server;
            this.server = null;
            try { old.stop(); } catch { /* ignore */ }
        }
        this._persistAllowed = false;
        this.roles = ["worker"];
        this.controlPlane = false;
        this.clusterId = String(reply.clusterId || precheck.clusterId || "");
        this.clusterName = normStr(reply.clusterName || precheck.clusterName || this.clusterName, 96);
        this.leaderId = String(reply.leaderId || "");
        this._worker = {
            nodeId: this.nodeId,
            clusterId: this.clusterId,
            secret: String(reply.secret),
            leaseId: Number(reply.leaseId) || 0,
            leaseTtl: Number(reply.leaseTtl) || this.leaseTtl,
        };
        this._workerLeaseExpiresAt = Number(reply.expiresAt) || (this.now() + this._worker.leaseTtl * 1000);
        this._workerLeaseTtl = this._worker.leaseTtl;
        this._workerLastKeepAliveAt = this.now();
        this._workerHealthy = true;
        this._workerAuthFailed = false;
        this._workerError = "";
        this.state = "worker";
        if (reply.node)
            this.nodeRecord = reply.node;
        try {
            await this.storage.saveWorker({
                nodeId: this.nodeId,
                clusterId: this.clusterId,
                clusterName: this.clusterName,
                nodeName: this.nodeName,
                secret: this._worker.secret,
                nodeSpec: sanitizeNodeSpec(this.nodeSpec),
            });
        }
        catch (e) { this._noteError(e); }
        try { await this.storage.clearEtcd?.(); } catch { /* ignore */ }
        this._startWorkerLoops(true);
        this._scheduleAnnounce();
        this._notify();
        return this.getStatus();
    }

    /* ---------- worker keepalive / snapshot loops ---------- */

    _startWorkerLoops(runNow) {
        if (this._workerSnapshotTimer != null) {
            this._clearIntervalHandle(this._workerSnapshotTimer);
            this._workerSnapshotTimer = null;
        }
        this._workerSnapshotTimer = this._setInterval(() => {
            if (this.state === "worker" || this.state === "reconnecting")
                void this._refreshWorkerSnapshot();
        }, this.snapshotMs);

        if (runNow) {
            queueMicrotask(() => {
                if (this.state === "worker" || this.state === "reconnecting")
                    void this._refreshWorkerSnapshot();
            });
        }
        this._scheduleWorkerKeepAlive(runNow ? 0 : this.keepAliveMs);
    }

    _scheduleWorkerKeepAlive(delay) {
        if (this._workerKeepAliveTimer != null) {
            this._clearSafeTimer(this._workerKeepAliveTimer);
            this._workerKeepAliveTimer = null;
        }
        this._workerKeepAliveTimer = this._safeSetTimer(() => {
            this._workerKeepAliveTimer = null;
            void this._workerKeepAliveTick();
        }, Math.max(0, delay));
    }

    async _workerKeepAliveTick() {
        if (!this._worker || !this.running || this._workerAuthFailed || this._workerBusy)
            return;
        this._workerBusy = true;
        const w = this._worker;
        try {
            const res = await this._callLeader({
                op: "worker-keepalive",
                nodeId: this.nodeId,
                secret: w.secret,
                clusterId: w.clusterId,
            }, { targets: this._leaderTargets() });
            if (!this.running || this._worker !== w)
                return;
            w.leaseId = Number(res.leaseId) || w.leaseId;
            this._workerLeaseExpiresAt = Number(res.expiresAt) || (this.now() + this.keepAliveMs * 3);
            this._workerLeaseTtl = Number(res.ttl) || w.leaseTtl;
            this._workerLastKeepAliveAt = this.now();
            this._workerHealthy = true;
            this._workerError = "";
            this._workerAuthFailed = false;
            if (res.leaderId)
                this.leaderId = String(res.leaderId);
            if (this.state !== "worker") {
                this.state = "worker";
                this._scheduleAnnounce();
            }
            this._scheduleWorkerKeepAlive(this.keepAliveMs);
            this._notify();
            return;
        }
        catch (err) {
            const e = asClusterError(err);
            if (e.code === "WORKER_AUTH_FAILED" || e.code === "TOKEN_WRONG_CLUSTER") {
                this._workerAuthFailed = true;
                this._workerHealthy = false;
                this._workerError = e.message;
                this.state = "unauthorized";
                this._noteError(e);
                this._notify();
                return;
            }
            if (e.code === "LEASE_NOT_FOUND" || e.code === "LEASE_EXPIRED" || e.code === "NODE_NOT_FOUND") {
                try {
                    const res = await this._callLeader({
                        op: "worker-rejoin",
                        nodeId: this.nodeId,
                        secret: w.secret,
                        clusterId: w.clusterId,
                        nodeName: this.nodeName,
                        spec: sanitizeNodeSpec(this.nodeSpec),
                    }, { targets: this._leaderTargets() });
                    if (!this.running || this._worker !== w)
                        return;
                    w.leaseId = Number(res.leaseId) || w.leaseId;
                    this._workerLeaseExpiresAt = Number(res.expiresAt) || (this.now() + this.keepAliveMs * 3);
                    this._workerLeaseTtl = Number(res.leaseTtl) || w.leaseTtl;
                    this._workerLastKeepAliveAt = this.now();
                    this._workerHealthy = true;
                    this._workerError = "";
                    this._workerAuthFailed = false;
                    if (res.leaderId)
                        this.leaderId = String(res.leaderId);
                    if (res.node)
                        this.nodeRecord = res.node;
                    this.state = "worker";
                    this._scheduleWorkerKeepAlive(this.keepAliveMs);
                    void this._refreshWorkerSnapshot();
                    this._notify();
                }
                catch (e2) {
                    const ee = asClusterError(e2);
                    if (ee.code === "WORKER_AUTH_FAILED") {
                        this._workerAuthFailed = true;
                        this._workerHealthy = false;
                        this._workerError = ee.message;
                        this.state = "unauthorized";
                        this._noteError(ee);
                    }
                    else {
                        this._workerHealthy = false;
                        this._workerError = ee.message;
                        if (this.state === "worker")
                            this.state = "reconnecting";
                        this._scheduleWorkerKeepAlive(Math.min(1000, Math.max(150, this.keepAliveMs)));
                    }
                    this._notify();
                }
                return;
            }
            if (!this.running)
                return;
            this._workerHealthy = false;
            this._workerError = e.message;
            if (this.state === "worker")
                this.state = "reconnecting";
            this._scheduleWorkerKeepAlive(Math.min(1000, Math.max(150, this.keepAliveMs)));
            this._notify();
        }
        finally {
            this._workerBusy = false;
        }
    }

    async _waitUntil(predicate, timeoutMs, intervalMs = 30) {
        const deadline = this.now() + timeoutMs;
        for (;;) {
            if (!this.running)
                throw new ClusterError("agent stopped while joining", "STOPPED");
            let ok = false;
            try { ok = await predicate(); }
            catch { ok = false; }
            if (ok)
                return true;
            if (this.now() >= deadline)
                throw new ClusterError("timed out waiting for cluster state", "TIMEOUT");
            await this._delay(intervalMs);
        }
    }

    /* ---------- cluster RPC routing ---------- */

    async _handleClusterRpc(payload, from) {
        if (!payload || typeof payload !== "object")
            throw new ClusterError("invalid cluster RPC payload", "INVALID_ARGUMENT");
        const op = String(payload.op || "");
        if (op === "info")
            return this._info();
        if (op === "ping")
            return { ok: true, nodeId: this.nodeId, clusterId: this.clusterId, now: this.now() };
        if (op === "evicted") {
            if (String(payload.nodeId || "") !== this.nodeId)
                throw new ClusterError("eviction notice does not match this node", "INVALID_ARGUMENT");
            await this._handleEvicted(payload.clusterId || "");
            return { ok: true, evicted: true };
        }
        const leaderOps = new Set([
            "join-precheck", "join-control", "join-worker", "worker-keepalive", "worker-rejoin",
            "token-create", "token-revoke", "node-remove", "join-abort", "snapshot",
        ]);
        if (!leaderOps.has(op))
            throw new ClusterError("unknown cluster RPC op: " + op, "UNKNOWN_OP");
        if (this.server && this.server.isLeader())
            return await this._handleLeaderRpc(payload);
        if (!this.controlPlane || !this.server)
            throw new ClusterError("this node is not a control-plane member", "NOT_CONTROL_PLANE");
        const hops = Number(payload._hops) || 0;
        if (hops >= 4)
            throw new ClusterError("cluster RPC forwarding loop", "NO_LEADER", { leaderId: "" });
        const leaderId = this.server.leaderId() || "";
        if (!leaderId || leaderId === this.nodeId)
            throw new ClusterError("no leader available on this control-plane node", "NO_LEADER", { leaderId: "" });
        const forwarded = { ...payload, _hops: hops + 1 };
        try {
            return await this.transport.request(leaderId, CONTROL_CHANNEL, forwarded, this.rpcTimeoutMs);
        }
        catch (e) {
            const err = asClusterError(e);
            if (err.leaderId && err.leaderId !== leaderId && err.leaderId !== this.nodeId && hops + 1 < 4)
                return await this.transport.request(err.leaderId, CONTROL_CHANNEL, { ...payload, _hops: hops + 2 }, this.rpcTimeoutMs);
            throw err;
        }
    }

    async _callLeader(payload, opts = {}) {
        if (!this.running)
            throw new ClusterError("cluster agent is not running", "STOPPED");
        if (this.server && this.server.isLeader())
            return await this._handleLeaderRpc(payload);
        const targets = this._leaderTargets(opts.targets || []);
        if (!targets.length)
            throw new ClusterError("no control-plane node available", "NO_TARGET");
        let lastErr = null;
        for (const candidate of targets) {
            let target = candidate;
            for (let hop = 0; hop < 3; hop++) {
                try {
                    return await this.transport.request(target, CONTROL_CHANNEL, payload, opts.timeout || this.rpcTimeoutMs);
                }
                catch (e) {
                    const err = asClusterError(e);
                    lastErr = err;
                    if (err.leaderId && err.leaderId !== target && err.leaderId !== this.nodeId) {
                        target = err.leaderId;
                        continue;
                    }
                    break;
                }
            }
            if (lastErr && !ROUTE_RETRY_CODES.has(lastErr.code))
                throw lastErr;
        }
        throw lastErr || new ClusterError("no control-plane node available", "NO_TARGET");
    }

    async _handleLeaderRpc(payload) {
        if (!this.server || !this.server.isLeader())
            throw new ClusterError("not leader", "NOT_LEADER", { leaderId: this._currentLeaderId() });
        switch (payload.op) {
            case "join-precheck": return await this._leaderJoinPrecheck(payload);
            case "join-control": return await this._leaderJoinControl(payload);
            case "join-worker": return await this._leaderJoinWorker(payload);
            case "worker-keepalive": return await this._leaderWorkerKeepAlive(payload);
            case "worker-rejoin": return await this._leaderWorkerRejoin(payload);
            case "token-create": return await this._leaderTokenCreate(payload);
            case "token-revoke": return await this._leaderTokenRevoke(payload);
            case "node-remove": return await this._leaderNodeRemove(payload);
            case "join-abort": return await this._leaderJoinAbort(payload);
            case "snapshot": return await this._collectSnapshot();
            default:
                throw new ClusterError("unknown leader op: " + String(payload.op || ""), "UNKNOWN_OP");
        }
    }

    async _handleEvicted(clusterId) {
        if (clusterId && this.clusterId && clusterId !== this.clusterId)
            return;
        this._clearIntervals();
        this._clearControlTimers();
        if (this._unwatch) {
            try { this._unwatch(); } catch { /* ignore */ }
            this._unwatch = null;
        }
        this._persistAllowed = false;
        if (this.server) {
            const s = this.server;
            this.server = null;
            try { s.stop(); } catch { /* ignore */ }
        }
        try { await this.storage.clearEtcd?.(); } catch { /* ignore */ }
        this.state = "removed";
        this.lastError = "this node was removed from the cluster";
        this.lastErrorCode = "NODE_REMOVED";
        this._scheduleAnnounce();
        this._notify();
    }

    /* ---------- leader token / join / node ops ---------- */

    async _leaderKvEntry(key) {
        const res = this.server.rangeLocal({ key });
        return res && Array.isArray(res.kvs) && res.kvs[0] ? res.kvs[0] : null;
    }

    async _leaderKvExists(key) {
        return !!(await this._leaderKvEntry(key));
    }

    async _withTokenLock(tokenId, fn) {
        const prev = this._tokenLocks.get(tokenId) || Promise.resolve();
        let release;
        const gate = new Promise((r) => { release = r; });
        const tail = prev.then(() => gate);
        this._tokenLocks.set(tokenId, tail);
        await prev.catch(() => { });
        try { return await fn(); }
        finally {
            release();
            if (this._tokenLocks.get(tokenId) === tail)
                this._tokenLocks.delete(tokenId);
        }
    }

    async _validateToken(rawToken, role) {
        const parsed = parseTokenMeta(rawToken);
        const entry = await this._leaderKvEntry(CLUSTER_KEYS.TOKENS + parsed.id);
        if (!entry)
            throw new ClusterError("join token is not valid", "TOKEN_INVALID");
        const rec = safeParse(entry.value);
        if (!rec || typeof rec !== "object")
            throw new ClusterError("join token record is corrupt", "TOKEN_INVALID");
        if (rec.clusterId && this.clusterId && rec.clusterId !== this.clusterId)
            throw new ClusterError("join token belongs to another cluster", "TOKEN_WRONG_CLUSTER");
        const expected = blake3Hex(TOKEN_HASH_PREFIX + rawToken);
        if (typeof rec.hash !== "string" || !hashEquals(rec.hash, expected))
            throw new ClusterError("join token is not valid", "TOKEN_INVALID");
        if (Number(rec.expiresAt) <= this.now())
            throw new ClusterError("join token has expired", "TOKEN_EXPIRED");
        if ((Number(rec.uses) || 0) >= (Number(rec.maxUses) || 1))
            throw new ClusterError("join token has already been used", "TOKEN_EXHAUSTED");
        if (role && !tokenAllows(rec.role, role))
            throw new ClusterError("join token is restricted to role " + rec.role, "TOKEN_ROLE_MISMATCH");
        return { id: parsed.id, record: rec, raw: rawToken };
    }

    async _consumeToken(v) {
        const key = CLUSTER_KEYS.TOKENS + v.id;
        for (let attempt = 0; attempt < 4; attempt++) {
            const entry = await this._leaderKvEntry(key);
            if (!entry)
                throw new ClusterError("join token is not valid", "TOKEN_INVALID");
            const rec = safeParse(entry.value);
            if (!rec || typeof rec !== "object")
                throw new ClusterError("join token record is corrupt", "TOKEN_INVALID");
            if (!hashEquals(rec.hash, v.record.hash))
                throw new ClusterError("join token is not valid", "TOKEN_INVALID");
            if (Number(rec.expiresAt) <= this.now())
                throw new ClusterError("join token has expired", "TOKEN_EXPIRED");
            const used = Number(rec.uses) || 0;
            const max = Number(rec.maxUses) || 1;
            if (used >= max)
                throw new ClusterError("join token has already been used", "TOKEN_EXHAUSTED");
            const next = { ...rec, uses: used + 1, lastUsedAt: this.now() };
            const res = await this.server.txn({
                compares: [{ key, target: "modRevision", result: "equal", value: entry.modRevision }],
                success: used + 1 >= max
                    ? [{ op: "delete", key }]
                    : [{ op: "put", key, value: JSON.stringify(next) }],
                failure: [],
            });
            if (res && res.succeeded)
                return { id: v.id, uses: used + 1, remaining: Math.max(0, max - used - 1) };
        }
        throw new ClusterError("join token was consumed concurrently", "TOKEN_CONFLICT");
    }

    async _leaderJoinPrecheck(p) {
        const token = String(p.token || "");
        const role = p.role ? joinRoleOf(p.role) : null;
        const v = await this._validateToken(token, role);
        const members = this.server.status().members.slice();
        const nodeId = p.nodeId ? String(p.nodeId) : "";
        let occupied = false;
        if (nodeId) {
            occupied = members.includes(nodeId)
                || await this._leaderKvExists(CLUSTER_KEYS.NODES + nodeId)
                || await this._leaderKvExists(CLUSTER_KEYS.MEMBERS + nodeId)
                || await this._leaderKvExists(CLUSTER_KEYS.WORKERS + nodeId);
            if (nodeId === this.nodeId)
                occupied = true;
        }
        return {
            ok: true,
            clusterId: this.clusterId,
            clusterName: this.clusterName,
            leaderId: this.nodeId,
            members,
            occupied,
            token: {
                id: v.id,
                role: v.record.role,
                label: v.record.label || "",
                expiresAt: Number(v.record.expiresAt) || 0,
                maxUses: Number(v.record.maxUses) || 1,
                uses: Number(v.record.uses) || 0,
            },
            now: this.now(),
        };
    }

    _nodeOccupied(nodeId) {
        const members = this.server.status().members;
        return members.includes(nodeId)
            || this._leaderKvExists(CLUSTER_KEYS.NODES + nodeId)
            || this._leaderKvExists(CLUSTER_KEYS.MEMBERS + nodeId)
            || this._leaderKvExists(CLUSTER_KEYS.WORKERS + nodeId);
    }

    async _leaderJoinControl(p) {
        const token = String(p.token || "");
        const parsed = parseTokenMeta(token);
        const nodeId = sanitizeNodeId(p.nodeId);
        if (nodeId === this.nodeId)
            throw new ClusterError("node id is already in use by the leader", "NODE_EXISTS");
        const nodeName = sanitizeNodeName(p.nodeName || nodeId, nodeId);
        return await this._withTokenLock(parsed.id, async () => {
            const v = await this._validateToken(token, "control-plane");
            if (await this._nodeOccupied(nodeId))
                throw new ClusterError("node identity is already a member of this cluster", "NODE_EXISTS");
            await this.server.addMember(nodeId);
            try {
                const record = {
                    id: nodeId,
                    nodeId,
                    name: nodeName,
                    roles: ["control-plane"],
                    controlPlane: true,
                    clusterId: this.clusterId,
                    joinedAt: this.now(),
                    instanceId: normStr(p.instanceId, 64),
                    spec: sanitizeNodeSpec(p.spec),
                };
                await this.server.put(CLUSTER_KEYS.MEMBERS + nodeId, JSON.stringify(record));
                await this._consumeToken(v);
                this._scheduleSnapshotRefresh();
                return {
                    ok: true,
                    role: "control-plane",
                    clusterId: this.clusterId,
                    clusterName: this.clusterName,
                    leaderId: this.nodeId,
                    members: this.server.status().members.slice(),
                    config: this.clusterConfig(),
                };
            }
            catch (e) {
                try {
                    if (this.server && this.server.isLeader() && this.server.status().members.includes(nodeId))
                        await this.server.removeMember(nodeId);
                }
                catch { /* best effort */ }
                try { if (this.server && this.server.isLeader()) await this.server.delete(CLUSTER_KEYS.MEMBERS + nodeId); } catch { /* ignore */ }
                throw e;
            }
        });
    }

    async _leaderJoinWorker(p) {
        const token = String(p.token || "");
        const parsed = parseTokenMeta(token);
        const nodeId = sanitizeNodeId(p.nodeId);
        if (nodeId === this.nodeId)
            throw new ClusterError("node id is already in use by the leader", "NODE_EXISTS");
        const nodeName = sanitizeNodeName(p.nodeName || nodeId, nodeId);
        return await this._withTokenLock(parsed.id, async () => {
            const v = await this._validateToken(token, "worker");
            if (await this._nodeOccupied(nodeId))
                throw new ClusterError("node identity is already registered", "NODE_EXISTS");
            const secret = randomToken(24, this.rng);
            const lease = await this.server.leaseGrant(this.leaseTtl);
            const record = makeClusterNodeRecord(sanitizeNodeSpec(p.spec), {
                nodeId,
                nodeName,
                roles: ["worker"],
                clusterId: this.clusterId,
                createdAt: this.now(),
                now: this.now(),
            });
            const workerRec = {
                nodeId,
                clusterId: this.clusterId,
                hash: blake3Hex(WORKER_HASH_PREFIX + secret),
                createdAt: this.now(),
            };
            try {
                await this.server.put(CLUSTER_KEYS.WORKERS + nodeId, JSON.stringify(workerRec));
                await this.server.put(CLUSTER_KEYS.NODES + nodeId, JSON.stringify(record), { lease: lease.id });
                await this._consumeToken(v);
                this._scheduleSnapshotRefresh();
                return {
                    ok: true,
                    role: "worker",
                    nodeId,
                    clusterId: this.clusterId,
                    clusterName: this.clusterName,
                    leaderId: this.nodeId,
                    leaseId: lease.id,
                    leaseTtl: lease.ttl,
                    expiresAt: lease.expiresAt,
                    secret,
                    node: record,
                    config: this.clusterConfig(),
                    now: this.now(),
                };
            }
            catch (e) {
                try {
                    if (this.server && this.server.isLeader()) {
                        await this.server.delete(CLUSTER_KEYS.NODES + nodeId).catch(() => { });
                        await this.server.delete(CLUSTER_KEYS.WORKERS + nodeId).catch(() => { });
                        await this.server.leaseRevoke(lease.id).catch(() => { });
                    }
                }
                catch { /* best effort */ }
                throw e;
            }
        });
    }

    async _verifyWorkerSecret(nodeId, secret) {
        if (typeof nodeId !== "string" || !NODE_ID_RE.test(nodeId) || typeof secret !== "string" || !secret)
            throw new ClusterError("invalid worker credentials", "WORKER_AUTH_FAILED");
        const entry = await this._leaderKvEntry(CLUSTER_KEYS.WORKERS + nodeId);
        if (!entry)
            throw new ClusterError("worker credential was revoked", "WORKER_AUTH_FAILED");
        const rec = safeParse(entry.value);
        if (!rec || typeof rec.hash !== "string")
            throw new ClusterError("worker credential is corrupt", "WORKER_AUTH_FAILED");
        if (rec.clusterId && this.clusterId && rec.clusterId !== this.clusterId)
            throw new ClusterError("worker belongs to another cluster", "WORKER_AUTH_FAILED");
        const hash = blake3Hex(WORKER_HASH_PREFIX + secret);
        if (!hashEquals(rec.hash, hash))
            throw new ClusterError("worker credential was rejected", "WORKER_AUTH_FAILED");
        return rec;
    }

    async _leaderWorkerKeepAlive(p) {
        const nodeId = sanitizeNodeId(p.nodeId);
        await this._verifyWorkerSecret(nodeId, String(p.secret || ""));
        const entry = await this._leaderKvEntry(CLUSTER_KEYS.NODES + nodeId);
        if (!entry)
            throw new ClusterError("worker node record is missing", "LEASE_NOT_FOUND");
        if (!entry.lease)
            throw new ClusterError("worker node record has no lease", "LEASE_NOT_FOUND");
        try {
            const r = await this.server.leaseKeepAlive(entry.lease);
            return {
                ok: true,
                leaseId: entry.lease,
                ttl: r.ttl,
                expiresAt: r.expiresAt,
                leaderId: this.nodeId,
                now: this.now(),
            };
        }
        catch (e) {
            if (e && e.code === "LEASE_NOT_FOUND")
                throw new ClusterError("worker lease has expired", "LEASE_NOT_FOUND");
            throw e;
        }
    }

    async _leaderWorkerRejoin(p) {
        const nodeId = sanitizeNodeId(p.nodeId);
        await this._verifyWorkerSecret(nodeId, String(p.secret || ""));
        const entry = await this._leaderKvEntry(CLUSTER_KEYS.NODES + nodeId);
        if (entry && entry.lease) {
            try {
                const r = await this.server.leaseKeepAlive(entry.lease);
                return {
                    ok: true,
                    leaseId: entry.lease,
                    leaseTtl: r.ttl,
                    expiresAt: r.expiresAt,
                    leaderId: this.nodeId,
                    reattached: true,
                    now: this.now(),
                };
            }
            catch (e) {
                if (!e || e.code !== "LEASE_NOT_FOUND")
                    throw e;
            }
        }
        const spec = sanitizeNodeSpec(p.spec);
        let record = entry ? safeParse(entry.value) : null;
        if (!record || typeof record !== "object") {
            record = makeClusterNodeRecord(spec, {
                nodeId,
                nodeName: sanitizeNodeName(p.nodeName || nodeId, nodeId),
                roles: ["worker"],
                clusterId: this.clusterId,
                createdAt: this.now(),
                now: this.now(),
            });
        }
        const lease = await this.server.leaseGrant(this.leaseTtl);
        await this.server.put(CLUSTER_KEYS.NODES + nodeId, JSON.stringify(record), { lease: lease.id });
        this._scheduleSnapshotRefresh();
        return {
            ok: true,
            leaseId: lease.id,
            leaseTtl: lease.ttl,
            expiresAt: lease.expiresAt,
            leaderId: this.nodeId,
            reattached: false,
            node: record,
            now: this.now(),
        };
    }

    async _leaderTokenCreate(p) {
        const role = String(p.role || "worker");
        if (!TOKEN_ROLES.includes(role))
            throw new ClusterError("token role must be worker, control-plane or any", "INVALID_ARGUMENT");
        const ttlSeconds = clampInt(p.ttlSeconds != null ? p.ttlSeconds : p.ttl, 30, 7 * 86400, 3600);
        const maxUses = clampInt(p.maxUses, 1, 1000, 1);
        const label = normStr(p.label || "", 80);
        const id = rngId(10, this.rng);
        const secret = randomToken(24, this.rng);
        const token = "lkt." + id + "." + secret;
        const nowMs = this.now();
        const rec = {
            id,
            clusterId: this.clusterId,
            role,
            hash: blake3Hex(TOKEN_HASH_PREFIX + token),
            label,
            createdAt: nowMs,
            expiresAt: nowMs + ttlSeconds * 1000,
            maxUses,
            uses: 0,
        };
        await this._pruneExpiredTokens();
        await this.server.put(CLUSTER_KEYS.TOKENS + id, JSON.stringify(rec));
        this._scheduleSnapshotRefresh();
        return {
            ok: true,
            token,
            id,
            role,
            label,
            clusterId: this.clusterId,
            createdAt: rec.createdAt,
            expiresAt: rec.expiresAt,
            maxUses,
            uses: 0,
            joinRole: role === "any" ? "worker" : role,
        };
    }

    async _pruneExpiredTokens() {
        try {
            const res = this.server.rangeLocal({ key: CLUSTER_KEYS.TOKENS, prefix: true });
            const nowMs = this.now();
            for (const kv of res.kvs || []) {
                const rec = safeParse(kv.value);
                if (!rec || Number(rec.expiresAt) <= nowMs || (Number(rec.uses) || 0) >= (Number(rec.maxUses) || 1))
                    await this.server.delete(kv.key).catch(() => { });
            }
        }
        catch { /* pruning is best effort */ }
    }

    async _leaderTokenRevoke(p) {
        const id = String(p.id || "");
        if (!/^[A-Za-z0-9_-]{8,32}$/.test(id))
            throw new ClusterError("invalid token id", "INVALID_ARGUMENT");
        const entry = await this._leaderKvEntry(CLUSTER_KEYS.TOKENS + id);
        if (entry)
            await this.server.delete(CLUSTER_KEYS.TOKENS + id);
        this._scheduleSnapshotRefresh();
        return { ok: true, id, revoked: !!entry };
    }

    async _leaderNodeRemove(p) {
        const nodeId = sanitizeNodeId(p.nodeId);
        if (nodeId === this.nodeId)
            throw new ClusterError("a leader cannot remove itself", "CANNOT_REMOVE_SELF");
        const members = this.server.status().members.slice();
        const nodeEntry = await this._leaderKvEntry(CLUSTER_KEYS.NODES + nodeId);
        const memberEntry = await this._leaderKvEntry(CLUSTER_KEYS.MEMBERS + nodeId);
        const workerEntry = await this._leaderKvEntry(CLUSTER_KEYS.WORKERS + nodeId);
        const isMember = members.includes(nodeId);
        if (!isMember && !nodeEntry && !memberEntry && !workerEntry)
            throw new ClusterError("node not found: " + nodeId, "NODE_NOT_FOUND");
        if (isMember) {
            try { await this.server.removeMember(nodeId); }
            catch (e) {
                if (!e || e.code !== "NOT_LEADER")
                    throw e;
            }
        }
        const deleteKey = async (key) => {
            try {
                const entry = await this._leaderKvEntry(key);
                if (entry)
                    await this.server.delete(key);
            }
            catch { /* best effort */ }
        };
        await deleteKey(CLUSTER_KEYS.MEMBERS + nodeId);
        await deleteKey(CLUSTER_KEYS.NODES + nodeId);
        await deleteKey(CLUSTER_KEYS.WORKERS + nodeId);
        if (nodeEntry && nodeEntry.lease) {
            try { await this.server.leaseRevoke(nodeEntry.lease); } catch { /* ignore */ }
        }
        if (isMember) {
            try {
                void this.transport.request(nodeId, CONTROL_CHANNEL, { op: "evicted", nodeId, clusterId: this.clusterId }, 500).catch(() => { });
            }
            catch { /* removed member may already be gone */ }
        }
        this._scheduleSnapshotRefresh();
        return { ok: true, nodeId, removed: true };
    }

    async _leaderJoinAbort(p) {
        const nodeId = sanitizeNodeId(p.nodeId);
        if (nodeId === this.nodeId)
            return { ok: true, absent: true };
        const members = this.server.status().members.slice();
        if (!members.includes(nodeId))
            return { ok: true, absent: true };
        if (await this._leaderKvExists(CLUSTER_KEYS.NODES + nodeId))
            throw new ClusterError("cannot abort an established member", "CANNOT_ABORT_ESTABLISHED");
        try { await this.server.removeMember(nodeId); }
        catch (e) {
            if (!e || e.code !== "NOT_LEADER")
                throw e;
        }
        try {
            if (await this._leaderKvExists(CLUSTER_KEYS.MEMBERS + nodeId))
                await this.server.delete(CLUSTER_KEYS.MEMBERS + nodeId);
        }
        catch { /* ignore */ }
        this._scheduleSnapshotRefresh();
        return { ok: true, aborted: true };
    }

    clusterConfig() {
        return {
            clusterId: this.clusterId,
            name: this.clusterName,
            leaderId: this._currentLeaderId(),
            createdAt: this.snapshot && this.snapshot.config ? Number(this.snapshot.config.createdAt) || 0 : 0,
            revision: (this.server && this.server.status().revision) || (this.snapshot && this.snapshot.revision) || 0,
        };
    }

    /* ---------- public API ---------- */

    async createToken(opts = {}) {
        return await this._callLeader({
            op: "token-create",
            role: opts.role || "worker",
            ttlSeconds: opts.ttlSeconds != null ? opts.ttlSeconds : opts.ttl,
            maxUses: opts.maxUses,
            label: opts.label || "",
        });
    }

    async revokeToken(id) {
        return await this._callLeader({ op: "token-revoke", id });
    }

    async removeNode(nodeId) {
        return await this._callLeader({ op: "node-remove", nodeId });
    }

    async refresh() {
        if (this.server && this.controlPlane && this.state === "control-plane")
            return await this._refreshSnapshot();
        if (this._worker) {
            await this._refreshWorkerSnapshot();
            return this.snapshot;
        }
        return this.snapshot;
    }

    getNodes() {
        return (this.snapshot && Array.isArray(this.snapshot.nodes) ? this.snapshot.nodes : []).slice();
    }

    getStatus() {
        const etcd = this.server ? this.server.status() : null;
        const peers = Array.from(this.peers.values()).map((p) => ({
            nodeId: p.nodeId,
            nodeName: p.nodeName,
            roles: Array.isArray(p.roles) ? p.roles.slice() : [],
            controlPlane: !!p.controlPlane,
            state: p.state,
            clusterId: p.clusterId,
            clusterName: p.clusterName,
            leaderId: p.leaderId,
            isLeader: !!p.isLeader,
            hasEtcd: !!p.hasEtcd,
            joinable: !!p.joinable,
            member: !!p.member,
            lastSeenAt: p.seenAt,
        }));
        const snap = this.snapshot || {};
        return {
            nodeId: this.nodeId,
            nodeName: this.nodeName,
            instanceId: this.instanceId,
            roles: this.roles.slice(),
            controlPlane: this.controlPlane,
            mode: this.mode,
            state: this.state,
            clusterId: this.clusterId,
            clusterName: this.clusterName,
            leaderId: this._currentLeaderId(),
            isLeader: !!(this.server && this.server.isLeader()),
            hasEtcd: !!this.server,
            learner: !!(etcd && etcd.learner),
            members: etcd && Array.isArray(etcd.members) ? etcd.members.slice() : [],
            term: etcd ? Number(etcd.term) || 0 : 0,
            commitIndex: etcd ? Number(etcd.commitIndex) || 0 : 0,
            appliedIndex: etcd ? Number(etcd.appliedIndex) || 0 : 0,
            revision: etcd ? Number(etcd.revision) || 0 : Number(snap.revision) || 0,
            etcd: etcd ? {
                state: etcd.state,
                isLeader: !!etcd.isLeader,
                leaderId: etcd.leaderId || "",
                term: Number(etcd.term) || 0,
                commitIndex: Number(etcd.commitIndex) || 0,
                appliedIndex: Number(etcd.appliedIndex) || 0,
                lastLogIndex: Number(etcd.lastLogIndex) || 0,
                members: Array.isArray(etcd.members) ? etcd.members.slice() : [],
                learner: !!etcd.learner,
                revision: Number(etcd.revision) || 0,
                lastPersistError: etcd.lastPersistError || "",
            } : null,
            lease: {
                id: this._leaseId,
                ttl: this.leaseTtl,
                expiresAt: this._leaseExpiresAt,
                renewedAt: this._leaseRenewedAt,
                healthy: this._leaseHealthy,
                error: this._leaseError,
            },
            worker: this._worker ? {
                registered: this._workerHealthy && !this._workerAuthFailed,
                leaseId: this._worker.leaseId,
                leaseTtl: this._workerLeaseTtl,
                expiresAt: this._workerLeaseExpiresAt,
                lastKeepAliveAt: this._workerLastKeepAliveAt,
                healthy: this._workerHealthy,
                authFailed: this._workerAuthFailed,
                error: this._workerError,
            } : null,
            peers,
            snapshot: {
                clusterId: snap.clusterId || "",
                clusterName: snap.clusterName || "",
                config: snap.config || null,
                nodes: Array.isArray(snap.nodes) ? snap.nodes.map((n) => ({ ...n })) : [],
                members: Array.isArray(snap.members) ? snap.members.map((m) => ({ ...m })) : [],
                tokens: Array.isArray(snap.tokens) ? snap.tokens.map((t) => ({ ...t })) : [],
                workerCount: Number(snap.workerCount) || 0,
                leaderId: snap.leaderId || "",
                isLeader: !!snap.isLeader,
                status: snap.status || null,
                revision: Number(snap.revision) || 0,
                now: this.lastSnapshotAt,
            },
            nodeRecord: this.nodeRecord ? { ...this.nodeRecord } : null,
            config: snap.config || null,
            nodes: Array.isArray(snap.nodes) ? snap.nodes.map((n) => ({ ...n })) : [],
            membersInfo: Array.isArray(snap.members) ? snap.members.map((m) => ({ ...m })) : [],
            tokens: Array.isArray(snap.tokens) ? snap.tokens.map((t) => ({ ...t })) : [],
            workerCount: Number(snap.workerCount) || 0,
            lastSnapshotAt: this.lastSnapshotAt,
            lastError: this.lastError,
            lastErrorCode: this.lastErrorCode,
        };
    }
}

function hashEquals(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}
