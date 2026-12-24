/* Browser integration for the browser-native cluster node agent.
 *
 * One browser tab runs one ClusterAgent. The node id lives in sessionStorage
 * so a reload keeps the same node identity and its per-node etcd snapshot,
 * while a duplicated tab (which copies sessionStorage) is detected by the
 * agent's presence claim handshake and rotates to a fresh node identity here.
 * Persistence is per node in IndexedDB (`nodeEtcd` / `nodeWorker`) so tabs do
 * not overwrite each other's Raft snapshots. When BroadcastChannel is not
 * available the node still runs solo on an isolated in-tab transport.
 *
 * Entropy comes from the host WebCrypto adapter via an explicit rng() passed
 * to ClusterAgent; this module never uses Math.random.
 */
import { S, save, logEvent, idbGet, idbPut, idbDel, ensureDatabaseOpen } from "./store";
import { hostRandomBytes } from "./host-entropy";
import { ClusterAgent } from "./cluster-agent";
import { createBrowserNetwork, createMemoryNetwork } from "./cluster-transport";

const IDENTITY_KEY = "lenslite.node.identity.v1";
const MANAGED_BY = "cluster-agent";
const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/;
const memoryStores = { nodeEtcd: new Map(), nodeWorker: new Map() };

let runtime = null;
let starting = null;

function sessionStorageOrNull() {
    try {
        if (typeof sessionStorage !== "undefined")
            return sessionStorage;
    }
    catch { /* storage may be blocked */ }
    return null;
}

function hostRng() {
    return () => {
        // New bytes on every call so the Raft core's election jitter never
        // reuses a stale sample.
        const b = hostRandomBytes(4);
        return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) / 4294967296;
    };
}

function bytesToHex(bytes) {
    let out = "";
    for (const b of bytes)
        out += b.toString(16).padStart(2, "0");
    return out;
}

function newIdentity() {
    const nodeId = "node-" + bytesToHex(hostRandomBytes(8));
    return { nodeId, nodeName: nodeId };
}

function readIdentity() {
    const ss = sessionStorageOrNull();
    if (!ss)
        return null;
    try {
        const raw = ss.getItem(IDENTITY_KEY);
        if (!raw)
            return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !NODE_ID_RE.test(String(parsed.nodeId || "")))
            return null;
        return { nodeId: String(parsed.nodeId), nodeName: String(parsed.nodeName || parsed.nodeId).slice(0, 63) };
    }
    catch {
        return null;
    }
}

function writeIdentity(identity) {
    const ss = sessionStorageOrNull();
    if (!ss)
        return;
    try { ss.setItem(IDENTITY_KEY, JSON.stringify(identity)); }
    catch { /* session storage may be blocked */ }
}

function clearStoredIdentity() {
    const ss = sessionStorageOrNull();
    if (!ss)
        return;
    try { ss.removeItem(IDENTITY_KEY); }
    catch { /* ignore */ }
}

export function currentClusterIdentity() {
    return readIdentity();
}

function cloneValue(value) {
    if (value === undefined || value === null)
        return value;
    return JSON.parse(JSON.stringify(value));
}

/** Per-node IndexedDB storage with an in-memory fallback if IDB is blocked. */
export function nodeStorage(nodeId) {
    const id = String(nodeId || "");
    const memEtcd = memoryStores.nodeEtcd;
    const memWorker = memoryStores.nodeWorker;
    async function load(store, map) {
        let value = null;
        try {
            await ensureDatabaseOpen();
            value = await idbGet(store, id);
        }
        catch {
            value = map.has(id) ? map.get(id) : null;
        }
        if (value == null && map.has(id))
            value = map.get(id);
        return value == null ? null : cloneValue(value);
    }
    async function write(store, map, value) {
        const plain = cloneValue(value);
        map.set(id, plain);
        try {
            await ensureDatabaseOpen();
            await idbPut(store, plain, id);
        }
        catch { /* memory copy remains authoritative for this session */ }
    }
    async function remove(store, map) {
        map.delete(id);
        try {
            await ensureDatabaseOpen();
            await idbDel(store, id);
        }
        catch { /* ignore */ }
    }
    return {
        nodeId: id,
        loadEtcd: () => load("nodeEtcd", memEtcd),
        saveEtcd: (value) => write("nodeEtcd", memEtcd, value),
        clearEtcd: () => remove("nodeEtcd", memEtcd),
        loadWorker: () => load("nodeWorker", memWorker),
        saveWorker: (value) => write("nodeWorker", memWorker, value),
        clearWorker: () => remove("nodeWorker", memWorker),
    };
}

function hostNodeSpec() {
    const host = S.host || {};
    const cpuCores = Math.max(1, Math.min(64, Math.round(Number(host.cores) || 4)));
    const memGi = Math.max(1, Math.min(1024, Math.round(Number(host.memGb) || 8)));
    const storageGi = Math.max(1, Math.min(4096, Math.round(Number(host.storageGb) || 64)));
    return {
        cpuCores,
        memGi,
        storageGi,
        gpuCount: 0,
        os: typeof host.os === "string" && host.os ? host.os : "linux",
        arch: typeof host.arch === "string" && host.arch ? host.arch : "amd64",
        zone: "browser-tab",
        region: "local",
        storageType: "origin-storage",
        instanceType: "lens.browser." + cpuCores + "x" + memGi,
        internalIP: "127.0.0.1",
        labels: {
            "lenslite.io/runtime": "browser-tab",
        },
    };
}

function nodeSig(nodes) {
    return (nodes || []).map((n) => [
        n && n.id, n && n.name, n && n.status, n && (n.roles || []).join(","),
        n && n.unschedulable ? "1" : "0", n && n.capacity && n.capacity.cpu, n && n.capacity && n.capacity.memory,
    ].join(":")).join("|");
}

function syncClusterNodes(status, rt) {
    const state = status.state;
    const raw = Array.isArray(status.nodes) ? status.nodes : [];
    const managed = raw.filter((n) => n && typeof n.id === "string" && n.id).map((n) => ({
        ...n,
        managedBy: MANAGED_BY,
    }));
    if (!managed.length)
        return;
    const memberCount = Array.isArray(status.members) && status.members.length ? status.members.length : 0;
    const solo = state === "control-plane" && memberCount <= 1 && managed.length <= 1;
    let next;
    if (!solo && (state === "control-plane" || state === "worker" || state === "reconnecting" || state === "unauthorized" || state === "removed")) {
        // Joined cluster: the etcd node registry is authoritative.
        next = managed;
    }
    else {
        // Solo control-plane keeps the seeded local demo nodes and adds this tab.
        const others = S.nodes.filter((n) => n && n.managedBy !== MANAGED_BY);
        next = [...others, ...managed];
    }
    if (nodeSig(S.nodes) !== nodeSig(next)) {
        S.nodes = next;
        if (rt && rt.startedSignature !== nodeSig(next)) {
            rt.startedSignature = nodeSig(next);
            save();
        }
    }
}

function mirrorStatus(status, rt, prev) {
    const snap = status.snapshot || {};
    return {
        ready: status.state === "control-plane" || status.state === "worker",
        state: status.state,
        nodeId: status.nodeId,
        nodeName: status.nodeName,
        roles: Array.isArray(status.roles) ? status.roles.slice() : [],
        controlPlane: !!status.controlPlane,
        clusterId: status.clusterId || "",
        clusterName: status.clusterName || "",
        leaderId: status.leaderId || "",
        isLeader: !!status.isLeader,
        hasEtcd: !!status.hasEtcd,
        learner: !!status.learner,
        term: Number(status.term) || 0,
        revision: Number(status.revision) || 0,
        members: Array.isArray(status.members) ? status.members.slice() : [],
        nodes: Array.isArray(status.nodes) ? status.nodes.map((n) => ({ ...n })) : [],
        tokens: Array.isArray(status.tokens) ? status.tokens.map((t) => ({ ...t })) : [],
        peers: Array.isArray(status.peers) ? status.peers.map((p) => ({ ...p })) : [],
        workerCount: Number(status.workerCount) || 0,
        etcd: status.etcd ? { ...status.etcd } : null,
        lease: status.lease ? { ...status.lease } : null,
        worker: status.worker ? { ...status.worker } : null,
        config: status.config ? { ...status.config } : null,
        snapshotRevision: Number(snap.revision) || 0,
        transport: rt ? (rt.isolated ? "isolated" : "broadcast") : "",
        lastSnapshotAt: Number(status.lastSnapshotAt) || 0,
        error: status.lastError || (prev && prev.error) || "",
        errorCode: status.lastErrorCode || (prev && prev.errorCode) || "",
    };
}

function logTransition(rt, status) {
    const state = status.state;
    if (rt.lastLoggedState === state)
        return;
    const prev = rt.lastLoggedState;
    rt.lastLoggedState = state;
    if (state === "control-plane" && prev !== "control-plane") {
        logEvent("Normal", "NodeReady", "node/" + status.nodeName,
            "Control-plane node " + status.nodeName + " attached to etcd cluster " + (status.clusterId || "") +
            " (leader " + (status.leaderId || "electing") + ", " + ((status.members || []).length) + " member(s))");
    }
    else if (state === "worker" && prev !== "worker") {
        logEvent("Normal", "NodeReady", "node/" + status.nodeName,
            "Worker node " + status.nodeName + " registered with etcd cluster " + (status.clusterId || "") +
            " (leader " + (status.leaderId || "unknown") + ")");
    }
    else if (state === "removed") {
        logEvent("Warning", "Removed", "node/" + status.nodeName, "This node was removed from its cluster by the leader");
    }
    else if (state === "unauthorized") {
        logEvent("Warning", "Failed", "node/" + status.nodeName, "Worker credentials were rejected by the cluster leader");
    }
    else if (state === "conflict") {
        logEvent("Warning", "Conflict", "node/" + status.nodeName, "Another tab owns this node identity; rotating to a new node id");
    }
    else if (state === "error") {
        logEvent("Warning", "Failed", "node/" + status.nodeName, "Cluster agent error: " + (status.lastError || status.lastErrorCode || "unknown"));
    }
}

function applyStatus(status, rt) {
    if (!status || !rt)
        return;
    syncClusterNodes(status, rt);
    const prev = S.clusterAgent || {};
    S.clusterAgent = mirrorStatus(status, rt, prev);
    logTransition(rt, status);
}

function describeError(err) {
    if (!err)
        return "unknown error";
    return (err.code ? err.code + ": " : "") + (err.message || String(err));
}

async function launchRuntime() {
    let identity = readIdentity();
    if (!identity) {
        identity = newIdentity();
        writeIdentity(identity);
    }
    let attempt = 0;
    while (attempt < 3) {
        const storage = nodeStorage(identity.nodeId);
        let savedWorker = null;
        try { savedWorker = await storage.loadWorker(); }
        catch { savedWorker = null; }
        const roles = savedWorker && savedWorker.secret && savedWorker.nodeId === identity.nodeId ? ["worker"] : ["control-plane"];
        const browserNet = createBrowserNetwork();
        const isolated = !browserNet;
        const network = browserNet || createMemoryNetwork();
        const rt = {
            identity,
            storage,
            network,
            isolated,
            agent: null,
            lastLoggedState: "",
            startedSignature: "",
            closed: false,
        };
        const agent = new ClusterAgent({
            nodeId: identity.nodeId,
            nodeName: identity.nodeName,
            roles,
            mode: "auto",
            nodeInfo: hostNodeSpec(),
            rng: hostRng(),
            network,
            claimWaitMs: 160,
            leaseTtl: 30,
            keepAliveMs: 10000,
            snapshotMs: 2000,
            presenceMs: 1200,
            onChange: (status) => {
                if (runtime === rt && !rt.closed)
                    applyStatus(status, rt);
            },
            onError: (err) => {
                if (runtime !== rt || rt.closed)
                    return;
                S.clusterAgent = {
                    ...S.clusterAgent,
                    error: err && err.message ? err.message : String(err || ""),
                    errorCode: err && err.code ? err.code : "",
                };
            },
        });
        rt.agent = agent;
        runtime = rt;
        try {
            await agent.start();
            if (rt.closed)
                throw new Error("cluster runtime closed during startup");
            try { await agent.refresh(); } catch { /* initial snapshot is best effort */ }
            S.clusterAgent = mirrorStatus(agent.getStatus(), rt, S.clusterAgent);
            S.clusterAgent.transport = isolated ? "isolated" : "broadcast";
            return agent;
        }
        catch (err) {
            if (runtime === rt)
                runtime = null;
            try { await agent.close(); } catch { /* ignore */ }
            try { network.close(); } catch { /* ignore */ }
            if (err && err.code === "IDENTITY_CONFLICT" && attempt < 2) {
                attempt += 1;
                identity = newIdentity();
                writeIdentity(identity);
                continue;
            }
            S.clusterAgent = {
                ...S.clusterAgent,
                ready: false,
                state: err && err.code === "IDENTITY_CONFLICT" ? "conflict" : "error",
                error: err && err.message ? err.message : String(err || "cluster start failed"),
                errorCode: err && err.code ? err.code : "CLUSTER_START_FAILED",
            };
            throw err;
        }
    }
    throw new Error("could not establish a unique node identity");
}

/** Start the cluster agent for this tab. Safe to call repeatedly. */
export function startClusterAgent() {
    if (runtime && runtime.agent && runtime.agent.running)
        return Promise.resolve(runtime.agent);
    if (starting)
        return starting;
    starting = (async () => {
        const stale = runtime;
        if (stale) {
            runtime = null;
            stale.closed = true;
            try { await stale.agent.close(); } catch { /* ignore */ }
            try { stale.network.close(); } catch { /* ignore */ }
        }
        return await launchRuntime();
    })().finally(() => {
        starting = null;
    });
    return starting;
}

function requireAgent() {
    if (!runtime || !runtime.agent)
        throw new Error("cluster node agent is not running");
    return runtime.agent;
}

export async function joinClusterWithToken(token, opts = {}) {
    const agent = await startClusterAgent();
    const role = opts.role === "worker" ? "worker" : "control-plane";
    const status = await agent.joinWithToken(String(token || "").trim(), { role, targetNodeId: opts.targetNodeId });
    if (runtime && runtime.agent === agent)
        applyStatus(status || agent.getStatus(), runtime);
    return status || agent.getStatus();
}

export async function createClusterToken(opts = {}) {
    const agent = requireAgent();
    const result = await agent.createToken(opts);
    if (runtime)
        applyStatus(agent.getStatus(), runtime);
    return result;
}

export async function revokeClusterToken(id) {
    const agent = requireAgent();
    const result = await agent.revokeToken(id);
    if (runtime)
        applyStatus(agent.getStatus(), runtime);
    return result;
}

export async function removeClusterNode(nodeId) {
    const agent = requireAgent();
    const result = await agent.removeNode(String(nodeId || ""));
    if (runtime)
        applyStatus(agent.getStatus(), runtime);
    return result;
}

export async function refreshClusterStatus() {
    const agent = requireAgent();
    await agent.refresh();
    if (runtime)
        applyStatus(agent.getStatus(), runtime);
    return S.clusterAgent;
}

/** Stop the agent and close its transport without touching stored identity. */
export async function stopClusterAgent(opts = {}) {
    if (starting) {
        try { await starting; } catch { /* ignore */ }
    }
    const rt = runtime;
    runtime = null;
    if (!rt)
        return;
    rt.closed = true;
    try { await rt.agent.close(); } catch { /* ignore */ }
    try { rt.network.close(); } catch { /* ignore */ }
    if (opts.clearStorage) {
        try { await rt.storage.clearEtcd(); } catch { /* ignore */ }
        try { await rt.storage.clearWorker(); } catch { /* ignore */ }
    }
    if (opts.clearIdentity)
        clearStoredIdentity();
    if (opts.resetStatus) {
        S.clusterAgent = {
            ...S.clusterAgent,
            ready: false,
            state: "stopped",
            etcd: null,
            lease: null,
            worker: null,
            peers: [],
            nodes: [],
        };
    }
}

/** Remove this tab's node from service, clear its stored node state and join
 * fresh as a new solo control-plane identity. Used after eviction/revocation. */
export async function restartClusterNodeFresh() {
    await stopClusterAgent({ clearStorage: true, clearIdentity: true, resetStatus: true });
    return await startClusterAgent();
}

/** Used before wiping all local data so the running agent cannot re-persist. */
export async function shutdownClusterRuntime() {
    await stopClusterAgent({ resetStatus: true });
    memoryStores.nodeEtcd.clear();
    memoryStores.nodeWorker.clear();
}
