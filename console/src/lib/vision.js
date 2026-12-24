/* Vision data layer.
 *
 * Everything the shell knows about is projected into one connected graph:
 * trusted devices, the mesh gateway, wallet tokens, cluster nodes, workloads
 * and storage. Edges only exist where a real relationship exists, so islands
 * (unmounted claims, offline devices) stay isolated clusters instead of being
 * wired into a decorative fabric. The same module owns the timeline stream,
 * the single prompt interpreter and the floating response chat heads.
 */
import { createSignal } from "solid-js";
import {
    S,
    volFilesSnapshot,
    visibleDeployments,
    visiblePods,
    visibleServices,
    visibleVolumes,
    runningPodsOf,
    endpointsFor,
} from "./store";
import { formatMesh } from "./wallet";
import { storageSyncSummary } from "./storage-sync";
import { gitInfo } from "./git";
import { go, openInvite, openTerminal, openPreview, openChat, openModal } from "./ui";

/* ============================================================
   Response chat heads
   ============================================================ */
let headSeq = 0;
export const [visionHeads, setVisionHeads] = createSignal([]);

export function pushVisionHead(input = {}) {
    const head = {
        id: input.id || "vh_" + Date.now().toString(36) + "_" + (++headSeq),
        kind: input.kind || "response",
        title: String(input.title || "Vision"),
        text: String(input.text || ""),
        detail: String(input.detail || ""),
        nodeId: input.nodeId || null,
        ts: Number(input.ts) || Date.now(),
        open: input.open !== false,
    };
    setVisionHeads((list) => [
        ...list.map((h) => ({ ...h, open: false })),
        head,
    ].slice(-5));
    return head;
}
export function toggleVisionHead(id) {
    setVisionHeads((list) => list.map((h) => (h.id === id ? { ...h, open: !h.open } : { ...h, open: false })));
}
export function closeVisionHeads() {
    setVisionHeads((list) => list.map((h) => ({ ...h, open: false })));
}
export function dismissVisionHead(id) {
    setVisionHeads((list) => list.filter((h) => h.id !== id));
}

/* ============================================================
   Graph construction
   ============================================================ */
function meshStatusLabel() {
    const s = S.mesh?.status || "disconnected";
    if (s === "connected")
        return "connected · encrypted relay";
    if (s === "connecting")
        return "connecting…";
    return "not connected";
}
function walletText() {
    if (S.wallet?.error)
        return "sync error";
    if (S.wallet?.loaded)
        return formatMesh(S.wallet.balanceMicros || 0) + " MESH";
    return "not synced";
}
function deviceOnline(d) {
    return d && d.state === "Online";
}

export function buildVisionGraph() {
    const nodes = new Map();
    const edges = [];
    const clusterMeta = new Map();

    const ensureCluster = (id, label, tone = "neutral", kind = "normal") => {
        if (!clusterMeta.has(id))
            clusterMeta.set(id, { id, label, tone, kind });
        return id;
    };
    const addNode = (node) => {
        nodes.set(node.id, { meta: "", badge: "", ...node });
        return node.id;
    };
    const addEdge = (from, to, kind, label = "") => {
        if (!nodes.has(from) || !nodes.has(to) || from === to)
            return;
        if (edges.some((e) => e.from === from && e.to === to && e.kind === kind))
            return;
        edges.push({ id: "e" + edges.length, from, to, kind, label });
    };

    const core = ensureCluster("core", "Core", "cyan", "core");
    const meshId = addNode({
        id: "hub:mesh",
        kind: "mesh",
        label: "Mesh",
        sub: meshStatusLabel(),
        meta: "Gateway " + (S.mesh?.url || "mesh"),
        badge: S.mesh?.status === "connected" ? "live" : "",
        clusterId: core,
    });
    const selfId = addNode({
        id: "self",
        kind: "self",
        label: S.device?.name || "This device",
        sub: S.device?.id ? String(S.device.id).slice(0, 12) : "local identity",
        meta: "Device identity " + (S.device?.id || "initializing"),
        badge: "you",
        clusterId: core,
    });
    const walletId = addNode({
        id: "wallet",
        kind: "wallet",
        label: "Wallet",
        sub: walletText(),
        meta: "MESH spend balance · " + walletText(),
        clusterId: core,
    });
    const storageId = addNode({
        id: "storage",
        kind: "storage",
        label: "Storage",
        sub: volFilesSnapshot().length + " files",
        meta: "IndexedDB volume store · " + (S.storageSync?.lastResult || "local"),
        clusterId: core,
    });
    addEdge(selfId, meshId, "control", "control");
    addEdge(walletId, meshId, "token", "MESH");
    addEdge(storageId, meshId, "traffic", "sync");
    addEdge(selfId, storageId, "control", "local");

    /* Git mirror and CAS packages exist only when the app has real state. */
    const git = gitInfo();
    if (git && (git.connected || git.configured || git.repo)) {
        const connected = !!git.connected;
        const gid = "git";
        const gcid = connected ? core : ensureCluster("isolated-git", "isolated git", "zinc", "single");
        addNode({
            id: gid,
            kind: "git",
            label: "Git",
            sub: connected ? (git.repo || "repository") + (git.branch ? "@" + git.branch : "") : "not connected",
            meta: "Git mirror · " + (connected ? (git.repo || "repository") + " · " + (git.branch || "main") : "GitHub token not configured"),
            badge: connected ? "sync" : "",
            clusterId: gcid,
        });
        if (connected)
            addEdge(gid, storageId, "sync", "mirror");
    }
    const casPackages = S.cas?.packages || [];
    const casInstalled = S.cas?.installed || [];
    if (casPackages.length || casInstalled.length) {
        const casId = "cas";
        const online = S.mesh?.status === "connected";
        addNode({
            id: casId,
            kind: "package",
            label: "Packages",
            sub: casInstalled.length + " installed · " + casPackages.length + " in CAS",
            meta: "Mesh package registry · " + casPackages.length + " package(s) in CAS · " + casInstalled.length + " installed locally",
            badge: online ? "live" : "",
            clusterId: core,
        });
        if (online)
            addEdge(casId, meshId, "traffic", "pull");
        addEdge(casId, storageId, "mount", "cache");
    }

    /* Trusted devices. Offline devices stay in isolated single-node islands. */
    const devicesCluster = ensureCluster("devices", "Trusted devices", "violet", "normal");
    for (const d of S.devices || []) {
        if (!d?.id)
            continue;
        const online = deviceOnline(d);
        const isolated = !online;
        const cid = isolated ? ensureCluster("isolated-device:" + d.id, "isolated device", "zinc", "single") : devicesCluster;
        const nid = addNode({
            id: "device:" + d.id,
            kind: d.kind === "agent" ? "agent" : "device",
            label: d.name || "Device",
            sub: online ? (d.transport === "mesh-relay" ? "relay" : "online") : "offline",
            meta: (d.kind === "agent" ? "Assistant" : "Trusted device") + " · " + (d.state || "Unknown") + (d.transport ? " · " + d.transport : ""),
            badge: d.kind === "agent" ? "AI" : online ? "online" : "",
            deviceId: d.id,
            kindHint: "device",
            clusterId: cid,
        });
        if (online) {
            // Online devices share the same gateway, so every one of them has a
            // real path through the mesh hub. Direct WebRTC peers also keep
            // their point-to-point path to this device; nothing is invented
            // for offline nodes, which stay isolated single-node clusters.
            const direct = d.transport === "webrtc-direct" && d.kind !== "agent";
            addEdge(meshId, nid, "traffic", direct ? "gateway" : "relay");
            if (direct)
                addEdge(selfId, nid, "traffic", "direct");
        }
    }

    /* Compute node cluster. */
    const hubCluster = ensureCluster("hardware", "Compute nodes", "sky", "normal");
    const nodeIdByName = new Map();
    for (const n of S.nodes || []) {
        const nid = "node:" + n.id;
        nodeIdByName.set(n.name, nid);
        addNode({
            id: nid,
            kind: "node",
            label: n.name,
            sub: n.status === "Ready" && !n.unschedulable ? "ready" : (n.unschedulable ? "cordoned" : (n.status || "pending")),
            meta: "Node · " + (n.status || "Ready") + (n.unschedulable ? " · scheduling disabled" : ""),
            badge: n.labels?.["lenslite.io/gpu-count"] ? "gpu" : "",
            resourceId: n.id,
            kindHint: "node",
            clusterId: S.nodes.length ? hubCluster : hubCluster,
        });
        addEdge(meshId, nid, "control", "ships");
    }

    /* Namespace islands: deployments, pods, services, bound volumes. */
    const namespaces = Array.from(new Set([
        ...(S.namespaces || []),
        ...(S.deployments || []).map((d) => d.ns),
        ...(S.pods || []).map((p) => p.ns),
        ...(S.services || []).map((s) => s.ns),
        ...(S.volumes || []).map((v) => v.ns),
    ].filter(Boolean)));
    const nsTones = ["blue", "emerald", "amber", "rose", "cyan", "violet"];
    const nsCluster = new Map();
    namespaces.forEach((ns, i) => {
        nsCluster.set(ns, ensureCluster("ns:" + ns, "ns / " + ns, nsTones[i % nsTones.length], "namespace"));
    });

    /* Deployments and their pods. */
    for (const d of S.deployments || []) {
        const did = "deployment:" + d.id;
        const ready = runningPodsOf(d).length;
        addNode({
            id: did,
            kind: "deployment",
            label: d.name,
            sub: ready + "/" + d.replicas + " pods",
            meta: "Deployment · " + d.ns + "/" + d.name + " · " + ready + "/" + d.replicas + " ready · image " + (d.image || "—"),
            badge: ready === d.replicas && d.replicas > 0 ? "ok" : "",
            resourceId: d.id,
            resourceKind: "deployment",
            clusterId: nsCluster.get(d.ns) || core,
        });
    }
    for (const p of S.pods || []) {
        if (p.status === "Terminating")
            continue;
        const pid = "pod:" + p.id;
        const cid = nsCluster.get(p.ns) || core;
        addNode({
            id: pid,
            kind: "pod",
            label: p.name,
            sub: p.status || "Pending",
            meta: "Pod · " + p.ns + "/" + p.name + " · " + (p.status || "Pending") + " · node " + (p.nodeName || "unscheduled"),
            resourceId: p.id,
            resourceKind: "pod",
            clusterId: cid,
        });
        if (p.depId && nodes.has("deployment:" + p.depId))
            addEdge("deployment:" + p.depId, pid, "traffic", "replica");
        const nid = nodeIdByName.get(p.nodeName);
        if (nid)
            addEdge(pid, nid, "schedule", "on");
    }

    /* Services and their endpoints. */
    for (const s of S.services || []) {
        const sid = "service:" + s.id;
        const linkedDep = s.depId && nodes.has("deployment:" + s.depId);
        const eps = endpointsFor(s);
        const isolated = !linkedDep && !eps.length;
        const cid = isolated ? ensureCluster("isolated-service:" + s.id, "isolated service", "zinc", "single") : (nsCluster.get(s.ns) || core);
        addNode({
            id: sid,
            kind: "service",
            label: s.name,
            sub: ":" + (s.port || "—"),
            meta: "Service · " + s.ns + "/" + s.name + " · " + (s.clusterIP || "ClusterIP") + " · " + eps.length + " endpoint(s)",
            resourceId: s.id,
            resourceKind: "service",
            clusterId: cid,
        });
        if (linkedDep)
            addEdge(sid, "deployment:" + s.depId, "traffic", "targets");
        for (const ep of eps) {
            if (ep?.pod?.id)
                addEdge(sid, "pod:" + ep.pod.id, "traffic", "routes");
        }
        if (!isolated && linkedDep)
            addEdge(meshId, sid, "traffic", "gateway");
    }

    /* Volumes: mount relationships, or isolated islands when unbound. */
    for (const v of S.volumes || []) {
        const vid = "volume:" + v.id;
        const mountedBy = (S.deployments || []).filter((d) => (d.mounts || []).some((m) => (m.claim || m.name) === v.name && d.ns === v.ns));
        const podMounted = (S.pods || []).filter((p) => p.ns === v.ns && (p.mounts || []).some((m) => (m.claim || m.name) === v.name));
        const bound = mountedBy.length > 0 || podMounted.length > 0;
        const cid = bound ? (nsCluster.get(v.ns) || core) : ensureCluster("isolated-volume:" + v.id, "isolated volume", "zinc", "single");
        addNode({
            id: vid,
            kind: "volume",
            label: v.name,
            sub: v.capacity || "volume",
            meta: "PersistentVolumeClaim · " + v.ns + "/" + v.name + " · " + (v.capacity || "—") + " · " + (v.storageClass || "—") + (bound ? "" : " · not mounted"),
            resourceId: v.id,
            resourceKind: "volume",
            clusterId: cid,
        });
        for (const d of mountedBy)
            addEdge("deployment:" + d.id, vid, "mount", "mounts");
        for (const p of podMounted)
            addEdge("pod:" + p.id, vid, "mount", "mounts");
    }

    /* Drop cluster metadata with no surviving nodes and detect single clusters. */
    const clusters = [];
    const counts = new Map();
    for (const n of nodes.values())
        counts.set(n.clusterId, (counts.get(n.clusterId) || 0) + 1);
    for (const [id, meta] of clusterMeta) {
        if (!counts.has(id))
            continue;
        const list = Array.from(nodes.values()).filter((n) => n.clusterId === id);
        clusters.push({
            ...meta,
            nodeCount: list.length,
            single: list.length === 1 && meta.kind !== "core",
            label: list.length === 1 && meta.kind === "single" ? list[0].label : meta.label,
        });
    }
    // Stable order puts the core cluster first for layout.
    clusters.sort((a, b) => (a.kind === "core" ? -1 : b.kind === "core" ? 1 : 0));

    return {
        nodes: Array.from(nodes.values()),
        edges,
        clusters,
    };
}

/* ============================================================
   Responsive cluster-island layout
   ============================================================ */
function hashSeed(text) {
    let h = 2166136261;
    for (const ch of String(text || "")) {
        h ^= ch.charCodeAt(0);
        h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
}

export function layoutVisionGraph(raw, width = 1000, height = 620) {
    const w = Math.max(320, Math.round(width));
    const h = Math.max(360, Math.round(height));
    const mobile = w < 720;
    const clusters = raw.clusters.map((c) => ({ ...c }));
    const nodeById = new Map(raw.nodes.map((n) => [n.id, { ...n }]));
    const byCluster = new Map();
    for (const n of nodeById.values()) {
        if (!byCluster.has(n.clusterId))
            byCluster.set(n.clusterId, []);
        byCluster.get(n.clusterId).push(n);
    }
    const cx = w / 2;
    const cy = mobile ? h * 0.445 : h * 0.47;
    const R = Math.max(112, Math.min(w * (mobile ? 0.415 : 0.325), h * (mobile ? 0.295 : 0.38)));
    const globe = { cx, cy, r: R, dots: [], land: [], cities: [], lon0: 8, lat0: 14 };
    if (!clusters.length) {
        return { width: w, height: h, mobile, globe, nodes: [], edges: [], clusters: [], clustersById: new Map() };
    }

    /* Cluster centres live in the unit disk over the front hemisphere. */
    const core = clusters.find((c) => c.kind === "core") || clusters[0];
    const others = clusters.filter((c) => c !== core);
    core.ux = 0;
    core.uy = 0;
    others.forEach((c, idx) => {
        let ring = 0;
        let pos = idx;
        let count = Math.min(others.length, 8);
        let radius = count <= 4 ? 0.68 : 0.70;
        if (idx >= 8) {
            ring = 1 + Math.floor((idx - 8) / 12);
            const start = 8 + (ring - 1) * 12;
            const bucket = others.slice(start, start + 12);
            count = bucket.length;
            pos = idx - start;
            radius = Math.min(0.94, 0.84 + (ring - 1) * 0.03);
        }
        const angle = -Math.PI / 2 + (pos / Math.max(1, count)) * Math.PI * 2 + (ring ? Math.PI / Math.max(1, count) * 0.5 : 0);
        c.ux = Math.cos(angle) * radius;
        c.uy = Math.sin(angle) * radius * 0.9;
    });

    const baseNodeR = mobile ? 10 : 15;
    const ringOffsets = (n, local, seed) => {
        if (n <= 1)
            return [[0, 0]];
        const out = [];
        const phases = (hashSeed(seed) % 13) * 0.04;
        if (n <= 5) {
            for (let i = 0; i < n; i++) {
                const a = -Math.PI / 2 + (i / n) * Math.PI * 2 + phases;
                out.push([Math.cos(a) * local, Math.sin(a) * local * 0.86]);
            }
            return out;
        }
        if (n <= 12) {
            const outer = Math.ceil(n * 0.58);
            const inner = n - outer;
            for (let i = 0; i < outer; i++) {
                const a = -Math.PI / 2 + (i / outer) * Math.PI * 2 + phases;
                out.push([Math.cos(a) * local, Math.sin(a) * local * 0.86]);
            }
            for (let i = 0; i < inner; i++) {
                const a = -Math.PI / 2 + ((i + 0.5) / inner) * Math.PI * 2 - phases;
                out.push([Math.cos(a) * local * 0.48, Math.sin(a) * local * 0.48 * 0.86]);
            }
            return out;
        }
        const outer = Math.ceil(n * 0.5);
        const mid = Math.ceil((n - outer) * 0.55);
        const inner = n - outer - mid;
        for (let i = 0; i < outer; i++) {
            const a = -Math.PI / 2 + (i / outer) * Math.PI * 2 + phases;
            out.push([Math.cos(a) * local, Math.sin(a) * local * 0.86]);
        }
        for (let i = 0; i < mid; i++) {
            const a = -Math.PI / 2 + ((i + 0.5) / mid) * Math.PI * 2;
            out.push([Math.cos(a) * local * 0.66, Math.sin(a) * local * 0.66 * 0.86]);
        }
        for (let i = 0; i < inner; i++) {
            const a = -Math.PI / 2 + (i / Math.max(1, inner)) * Math.PI * 2 + phases;
            out.push([Math.cos(a) * local * 0.33, Math.sin(a) * local * 0.33 * 0.86]);
        }
        return out;
    };
    for (const c of clusters) {
        const list = byCluster.get(c.id) || [];
        const n = list.length;
        const local = n <= 1
            ? 0
            : Math.min(c.kind === "core" ? 0.24 : 0.26, (c.kind === "core" ? 0.11 : 0.075) + Math.sqrt(n) * (c.kind === "core" ? 0.05 : 0.062));
        const offsets = ringOffsets(n, local, c.id);
        list.forEach((node, i) => {
            const off = offsets[i] || [0, 0];
            let u = c.ux + off[0];
            let v = c.uy + off[1];
            const rr = Math.hypot(u, v);
            if (rr > 0.95) {
                u = (u / rr) * 0.95;
                v = (v / rr) * 0.95;
            }
            const ur = Math.hypot(u, v);
            const z = Math.sqrt(Math.max(0.16, 1 - ur * ur));
            node.ux = u;
            node.uy = v;
            node.z = z;
            node.x = cx + u * R;
            node.y = cy + v * R;
            node.scale = 0.86 + z * 0.18;
            node.opacity = 0.8 + z * 0.2;
            node.r = baseNodeR * node.scale;
            node.isolated = c.kind === "single" || (c.nodeCount === 1 && c.kind !== "core");
            node.clusterLabel = c.label;
            node.clusterTone = c.tone;
            node.zIndex = Math.round(10 + z * 20);
        });
        c.nodes = list;
        c.cx = cx + c.ux * R;
        c.cy = cy + c.uy * R;
        c.rx = 0;
        c.ry = 0;
    }

    /* Deterministic starfield, city-light speckle and faint ocean shimmer. */
    const seed = hashSeed("vision-globe-2026");
    const rand = (i, n) => {
        const x = Math.sin((i + 1) * 12.9898 + n * 78.233 + seed) * 43758.5453;
        return x - Math.floor(x);
    };
    globe.stars = [];
    for (let i = 0; i < 170; i++) {
        globe.stars.push({
            x: +(rand(i, 61) * w).toFixed(1),
            y: +(rand(i, 67) * h * 0.92).toFixed(1),
            r: +(0.35 + rand(i, 71) * 1.05).toFixed(2),
            o: +(0.12 + rand(i, 73) * 0.5).toFixed(2),
            tw: i % 7 === 0,
        });
    }
    for (let i = 0; i < 96; i++) {
        const angle = rand(i, 1) * Math.PI * 2;
        const rad = Math.sqrt(rand(i, 2)) * 0.93;
        globe.dots.push({
            x: cx + Math.cos(angle) * rad * R,
            y: cy + Math.sin(angle) * rad * R,
            r: 0.5 + rand(i, 3) * 0.95,
            o: 0.05 + rand(i, 4) * 0.22,
        });
    }

    /* Stylized land dots projected onto the front hemisphere of the sphere.
       This gives the globe a recognizable Earth silhouette without shipping
       external textures or tiles. */
    const LAND = [
        [[-168,65],[-140,70],[-110,72],[-85,70],[-60,60],[-55,50],[-65,45],[-70,42],[-75,35],[-81,25],[-90,29],[-97,26],[-105,22],[-115,30],[-125,40],[-130,55],[-150,60]],
        [[-105,22],[-95,17],[-85,10],[-78,8],[-80,12],[-90,16],[-100,20]],
        [[-80,10],[-75,0],[-70,-15],[-65,-25],[-70,-40],[-73,-55],[-68,-55],[-60,-40],[-50,-30],[-40,-20],[-35,-8],[-48,2],[-60,8],[-75,10]],
        [[-55,82],[-25,80],[-20,70],[-40,60],[-55,65]],
        [[-10,36],[-8,44],[-5,48],[2,51],[5,57],[12,55],[20,55],[30,60],[40,65],[45,55],[40,48],[30,45],[28,40],[23,36],[15,40],[12,45],[3,43],[-4,36]],
        [[-17,35],[0,37],[10,34],[25,32],[35,30],[42,15],[52,11],[45,0],[42,-15],[35,-25],[25,-34],[18,-34],[12,-18],[8,-5],[10,4],[-8,5],[-17,14],[-17,25]],
        [[30,60],[50,70],[80,75],[110,75],[140,72],[170,66],[170,60],[160,55],[145,45],[135,35],[122,30],[120,22],[108,5],[100,12],[95,20],[80,10],[70,22],[60,25],[55,38],[45,45],[40,48],[45,55],[55,60],[70,65],[90,70],[110,68],[130,58],[140,52],[130,42],[115,40],[105,35],[95,42],[80,45],[60,50],[50,55],[40,58],[35,55]],
        [[95,5],[105,-5],[119,-8],[130,-5],[145,-6],[135,-2],[120,2],[105,0]],
        [[113,-22],[122,-18],[132,-12],[142,-11],[153,-25],[150,-37],[140,-38],[128,-32],[115,-34]],
        [[130,31],[140,35],[145,44],[141,45],[135,36],[130,32]],
        [[-6,50],[-2,51],[-2,57],[-5,58],[-6,54]],
        [[44,-12],[50,-14],[50,-25],[45,-25]],
        [[166,-46],[178,-38],[174,-35],[168,-42],[170,-46]],
    ];
    const pointInPoly = (lon, lat, poly) => {
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i][0], yi = poly[i][1];
            const xj = poly[j][0], yj = poly[j][1];
            if (((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi))
                inside = !inside;
        }
        return inside;
    };
    const DEG = Math.PI / 180;
    const lon0 = globe.lon0 * DEG;
    const lat0 = globe.lat0 * DEG;
    const project = (lon, lat) => {
        const lam = (lon - globe.lon0) * DEG;
        const phi = lat * DEG;
        const cosc = Math.sin(lat0) * Math.sin(phi) + Math.cos(lat0) * Math.cos(phi) * Math.cos(lam);
        if (cosc <= 0.03)
            return null;
        const x = cx + R * Math.cos(phi) * Math.sin(lam);
        const y = cy - R * (Math.cos(lat0) * Math.sin(phi) - Math.sin(lat0) * Math.cos(phi) * Math.cos(lam));
        return { x, y, z: cosc };
    };
    let dotSeed = 0;
    for (let lat = -56; lat <= 78; lat += 2.4) {
        const lonStep = 2.4 / Math.max(0.28, Math.cos((lat + lat0 * 0.2) * DEG) * 0.9 + 0.1);
        const latJ = lat + (rand(dotSeed, 31) - 0.5) * 1.3;
        for (let lon = -178; lon <= 178; lon += lonStep) {
            dotSeed++;
            if (!LAND.some((poly) => pointInPoly(lon, latJ, poly)))
                continue;
            const p = project(lon, latJ);
            if (!p)
                continue;
            const bright = rand(dotSeed, 37);
            const jx = (rand(dotSeed, 41) - 0.5) * 1.2;
            const jy = (rand(dotSeed, 43) - 0.5) * 1.2;
            if (bright > 0.84) {
                globe.cities.push({
                    x: +(p.x + jx).toFixed(2),
                    y: +(p.y + jy).toFixed(2),
                    lon, lat: latJ,
                    r: +(1.0 + rand(dotSeed, 47) * 1.2).toFixed(2),
                    o: +(0.42 + rand(dotSeed, 53) * 0.42).toFixed(2),
                });
            }
            else {
                globe.land.push({
                    x: +(p.x + jx).toFixed(2),
                    y: +(p.y + jy).toFixed(2),
                    lon, lat: latJ,
                    r: +(0.5 + rand(dotSeed, 47) * 0.62).toFixed(2),
                    o: +(0.16 + p.z * 0.24 + rand(dotSeed, 53) * 0.1).toFixed(2),
                });
            }
        }
    }

    const layoutNodes = Array.from(nodeById.values());
    const layoutEdges = raw.edges.map((e, idx) => {
        const a = nodeById.get(e.from);
        const b = nodeById.get(e.to);
        if (!a || !b)
            return null;
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        let nx = mx - cx;
        let ny = my - cy;
        let nl = Math.hypot(nx, ny);
        if (nl < R * 0.16) {
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const cl = Math.hypot(dx, dy) || 1;
            nx = -dy / cl;
            ny = dx / cl;
            if (idx % 2) {
                nx = -nx;
                ny = -ny;
            }
            nl = 1;
        }
        else {
            nx /= nl;
            ny /= nl;
        }
        const chord = Math.hypot(b.x - a.x, b.y - a.y);
        const bulge = Math.min(R * 0.2, chord * 0.16 + R * 0.035);
        const qx = mx + nx * bulge;
        const qy = my + ny * bulge;
        return {
            ...e,
            x1: a.x, y1: a.y, x2: b.x, y2: b.y,
            path: `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
            labelX: ((a.x + b.x + qx) / 3).toFixed(1),
            labelY: ((a.y + b.y + qy) / 3).toFixed(1),
        };
    }).filter(Boolean);

    return {
        width: w,
        height: h,
        mobile,
        globe,
        nodes: layoutNodes,
        edges: layoutEdges,
        clusters,
        clustersById: new Map(clusters.map((c) => [c.id, c])),
    };
}

export function visionGraph(width, height) {
    return layoutVisionGraph(buildVisionGraph(), width, height);
}

/* ============================================================
   Timeline stream
   ============================================================ */
function clockLabel(ts) {
    try {
        return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    }
    catch {
        return "—";
    }
}
function findNodeForObject(obj) {
    const text = String(obj || "");
    if (!text)
        return null;
    const [maybeKind, maybeName] = text.includes("/") ? text.split("/") : ["", text];
    if (maybeKind === "deployment") {
        const d = (S.deployments || []).find((x) => x.name === maybeName);
        return d ? "deployment:" + d.id : null;
    }
    if (maybeKind === "service") {
        const s = (S.services || []).find((x) => x.name === maybeName);
        return s ? "service:" + s.id : null;
    }
    if (maybeKind === "persistentvolumeclaim") {
        const v = (S.volumes || []).find((x) => x.name === maybeName);
        return v ? "volume:" + v.id : null;
    }
    if (maybeKind === "node") {
        const n = (S.nodes || []).find((x) => x.name === maybeName);
        return n ? "node:" + n.id : null;
    }
    if (maybeKind === "device") {
        return "self";
    }
    const pod = (S.pods || []).find((p) => p.name === text || p.name === maybeName);
    if (pod)
        return "pod:" + pod.id;
    const node = (S.nodes || []).find((n) => n.name === text || n.name === maybeName);
    if (node)
        return "node:" + node.id;
    return null;
}
export function buildVisionTimeline(limit = 80) {
    const out = [];
    for (const e of S.events || []) {
        if (!e?.ts)
            continue;
        out.push({
            id: "ev:" + (e.id || e.ts),
            ts: Number(e.ts) || 0,
            kind: e.kind === "Warning" ? "event-warn" : "event",
            title: e.reason || "Event",
            detail: (e.obj ? e.obj + " · " : "") + (e.msg || ""),
            short: e.reason || "Event",
            nodeId: findNodeForObject(e.obj),
            clusterId: null,
        });
    }
    for (const l of S.deviceLog || []) {
        if (!l?.ts)
            continue;
        out.push({
            id: "dev:" + (l.id || l.ts),
            ts: Number(l.ts) || 0,
            kind: "packet",
            title: l.kind === "chat" ? "Encrypted chat" : "Device packet",
            detail: l.text || "",
            short: l.kind === "chat" ? "chat" : "packet",
            nodeId: l.kind === "chat" ? "hub:mesh" : "self",
        });
    }
    for (const l of S.signalLog || []) {
        if (!l?.ts)
            continue;
        out.push({
            id: "sig:" + (l.id || l.ts),
            ts: Number(l.ts) || 0,
            kind: "packet",
            title: "Wake signal",
            detail: (l.from ? "from " + l.from + " · " : "") + (l.summary || ""),
            short: "signal",
            nodeId: "hub:mesh",
        });
    }
    for (const tx of S.wallet?.transactions || []) {
        const ts = Number(tx.ts || tx.at || tx.createdAt || tx.updatedAt || 0);
        if (!ts)
            continue;
        const delta = Number(tx.deltaMicros || 0);
        const sign = delta > 0 ? "+" : "";
        out.push({
            id: "tx:" + (tx.id || ts),
            ts,
            kind: "token",
            title: (sign + formatMesh(delta)) + " MESH",
            detail: (tx.kind || "token movement") + (tx.memo ? " · " + tx.memo : ""),
            short: "token",
            nodeId: "wallet",
            edgeKind: "token",
        });
    }
    if (S.storageSync?.lastSyncAt) {
        out.push({
            id: "sync:" + S.storageSync.lastSyncAt,
            ts: Number(S.storageSync.lastSyncAt) || 0,
            kind: "sync",
            title: "Storage sync",
            detail: S.storageSync.lastResult || "Storage state advertised to trusted devices",
            short: "sync",
            nodeId: "storage",
            edgeKind: "traffic",
        });
    }
    if (S.mesh?.connectedAt) {
        out.push({
            id: "mesh:" + S.mesh.connectedAt,
            ts: Number(S.mesh.connectedAt) || 0,
            kind: "packet",
            title: "Mesh gateway connected",
            detail: S.mesh.url || "",
            short: "mesh",
            nodeId: "hub:mesh",
        });
    }
    for (const m of (S.messages || []).slice(-20)) {
        const ts = Number(m.createdAt || 0);
        if (!ts)
            continue;
        out.push({
            id: "msg:" + (m.id || ts),
            ts,
            kind: "chat",
            title: m.from === "me" ? "Sent message" : "Message received",
            detail: String(m.text || (m.attachments?.length ? "attachment" : "message")).slice(0, 120),
            short: "chat",
            nodeId: "hub:mesh",
        });
    }
    out.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    return out.slice(-limit).map((e) => ({ ...e, time: clockLabel(e.ts) }));
}

/* ============================================================
   Single prompt interpreter
   ============================================================ */
const VIEW_ALIASES = [
    ["vision", "home"], ["home", "home"], ["graph", "home"], ["map", "home"], ["canvas", "home"],
    ["chat", "chats"], ["chats", "chats"], ["messages", "chats"], ["inbox", "chats"],
    ["contacts", "contacts"], ["people", "contacts"], ["apps", "apps"], ["cluster", "cluster"],
    ["deployment", "deployments"], ["deployments", "deployments"], ["deploy", "deployments"], ["workloads", "deployments"],
    ["pod", "pods"], ["pods", "pods"], ["service", "services"], ["services", "services"],
    ["node", "nodes"], ["nodes", "nodes"], ["volume", "volumes"], ["volumes", "volumes"], ["storage", "volumes"],
    ["mesh", "network"], ["network", "network"], ["tor", "network"], ["events", "events"], ["access", "access"],
    ["rbac", "access"], ["secrets", "access"], ["security", "access"],
    ["devices", "devices"], ["fingerprint", "devices"], ["biometrics", "devices"], ["studio", "studio"],
    ["wallet", "wallet"], ["balance", "wallet"], ["settings", "settings"], ["config", "settings"],
    ["terminal", "terminal"], ["shell", "terminal"], ["git", "git"],
];
function viewFromText(text) {
    const lower = text.toLowerCase();
    for (const [alias, view] of VIEW_ALIASES) {
        if (new RegExp("(^|\\s)" + alias + "(\\s|$)").test(lower))
            return view;
    }
    return null;
}
function locateNode(text) {
    const q = text.toLowerCase();
    const candidates = [];
    for (const d of S.deployments || [])
        candidates.push({ q: d.name, label: "Deployment " + d.ns + "/" + d.name, id: "deployment:" + d.id, view: "deployments" });
    for (const p of S.pods || [])
        candidates.push({ q: p.name, label: "Pod " + p.ns + "/" + p.name + " (" + (p.status || "Pending") + ")", id: "pod:" + p.id, view: "pods" });
    for (const s of S.services || [])
        candidates.push({ q: s.name, label: "Service " + s.ns + "/" + s.name, id: "service:" + s.id, view: "services" });
    for (const n of S.nodes || [])
        candidates.push({ q: n.name, label: "Node " + n.name, id: "node:" + n.id, view: "nodes" });
    for (const v of S.volumes || [])
        candidates.push({ q: v.name, label: "Volume " + v.ns + "/" + v.name, id: "volume:" + v.id, view: "volumes" });
    for (const d of S.devices || [])
        candidates.push({ q: d.name || d.id, label: (d.kind === "agent" ? "Assistant " : "Device ") + (d.name || d.id), id: "device:" + d.id, view: "devices" });
    const hit = candidates
        .filter((c) => c.q && q.includes(String(c.q).toLowerCase()))
        .sort((a, b) => String(b.q).length - String(a.q).length)[0];
    return hit || null;
}

export function runVisionPrompt(raw) {
    const text = String(raw || "").trim();
    if (!text) {
        return { ok: false, error: "Type a message or command for Vision." };
    }
    const lower = text.toLowerCase();
    const push = (title, detail, extra = {}) => {
        const head = pushVisionHead({ title, text: detail, detail: extra.headDetail || "", nodeId: extra.nodeId || null, kind: extra.kind || "response", open: true });
        return { ok: true, head, ...extra };
    };

    if (/^(help|\?|commands?)$/.test(lower) || /\bwhat can (you|vision) do\b/.test(lower)) {
        return push("Vision command surface", [
            "Navigate  ·  open pods, deployments, services, nodes, volumes, events, mesh, devices, wallet, git, studio, settings, terminal",
            "Create  ·  new deployment, new service, apply yaml, new volume, new storageclass, add node",
            "Filter  ·  show packets, show tokens, show events, show all, trace <node>",
            "Control  ·  pause traffic, resume traffic, recenter globe, clear responses",
            "Find  ·  inspect <resource>, chat <device>, invite device, or run any kubectl / node command",
        ].join("\n"), { title: "Command surface" });
    }

    if (/^(clear|dismiss)\s+(heads?|responses?|overlays?|chat|all)$/.test(lower) || /^clear$/.test(lower)) {
        setVisionHeads([]);
        return { ok: true, cleared: true };
    }

    /* Live canvas controls: motion, data layers and viewport actions. */
    if (/\b(pause|stop|freeze|hide|disable)\b.*\b(traffic|flow|animation|motion|movement)\b/.test(lower) || /^(pause|stop|freeze)\s+(flow|traffic|motion)$/.test(lower)) {
        return push("Traffic paused", "Packet and token motion is frozen. Ask to resume traffic when ready.", { control: { showFlow: false } });
    }
    if (/\b(resume|play|enable|start)\b.*\b(traffic|flow|animation|motion|movement)\b/.test(lower) || /^(resume|play|start)\s+(flow|traffic|motion)$/.test(lower)) {
        return push("Traffic live", "Packet and token motion resumed across the active layers.", { control: { showFlow: true } });
    }
    if (/^(recenter|re-centre|recenter globe|recenter graph|center|fit|reset view|reset canvas)\b/.test(lower)) {
        return push("Viewport recentered", "Graph and data layers are centered in the viewport.", { control: { recenter: true } });
    }
    /* Interactive canvas modes, fluid background, assistant wall and timeline playback. */
    if (/\bfluid\b/.test(lower)) {
        if (/\b(off|disable|stop|hide|calm|quiet)\b/.test(lower))
            return push("Fluid background off", "The WebGL fluid layer is off; the calm particle waves are back. Vision remembers this preference.", { control: { fluid: false } });
        if (/\b(toggle|switch)\b/.test(lower) || /^fluid$/.test(lower))
            return push("Fluid background", "Toggled the interactive fluid layer. Move your pointer to stir it.", { control: { fluid: "toggle" } });
        return push("Fluid background on", "The WebGL fluid layer is live. Move your pointer across the canvas to stir the ink — ask to turn fluid off any time.", { control: { fluid: true } });
    }
    if (/^(graph|graph view|graph mode|show graph|relationship graph|relationships)$/.test(lower)) {
        return push("Graph view", "Canvas switched to the relationship graph of the active MongoDB layer. Drag to pan, scroll to zoom, right-click or long-press a node for actions.", { control: { viewMode: "graph" } });
    }
    if (/^(globe|globe view|globe mode|show globe|3d globe|world)$/.test(lower)) {
        return push("Globe view", "Canvas switched to the interactive globe. Drag to rotate it, scroll to zoom, click any point to inspect it.", { control: { viewMode: "globe" } });
    }
    if (/^(orbit|orbital|orbital timeline|orbit view|orbit mode|show orbital|radial timeline)$/.test(lower)) {
        return push("Orbital timeline", "Canvas switched to the radial orbital timeline. Tap a node to expand its card, drag the ring to explore.", { control: { viewMode: "orbit" } });
    }
    if (/^(wall|assistant wall|show wall|show assistant wall|open wall|open assistant wall|assistant cards|close wall|hide wall)$/.test(lower)) {
        const close = /^(close|hide)/.test(lower);
        return push(close ? "Assistant wall closed" : "Assistant wall", close ? "Assistant wall dismissed." : "Opening the frosted-glass assistant wall with your responses, live status and hints.", { control: { assistantWall: !close } });
    }
    if (/^(play|start|resume)\s+timeline$/.test(lower)) {
        return push("Timeline playing", "The timeline advances automatically along the active layer.", { control: { timelinePlay: true } });
    }
    if (/^(pause|stop|freeze)\s+timeline$/.test(lower)) {
        return push("Timeline paused", "Automatic timeline playback is paused.", { control: { timelinePlay: false } });
    }
    const layerMatch = lower.match(/^(show|filter|layer|only|focus)\s+(?:the\s+)?(all|packets?|traffic|tokens?|events?|warnings?|sync|chat)\b/);
    if (layerMatch) {
        const word = layerMatch[2];
        const kindFilter = /^(packet|traffic)/.test(word) ? "packet" : /^token/.test(word) ? "token" : /^(event|warning)/.test(word) ? "event" : null;
        const label = kindFilter === "packet" ? "packet & sync layer" : kindFilter === "token" ? "token layer" : kindFilter === "event" ? "event & warning layer" : "all data layers";
        return push("Layer focus", "Timeline and edge flow now emphasize the " + label + ".", { control: { kindFilter: kindFilter || "all", clearTrace: true } });
    }

    /* Everything the shell can create is reachable from the prompt. */
    if (/\b(new|create|add|apply)\b/.test(lower)) {
        const forms = [
            [/\b(yaml|manifest|apply)\b/, "yaml", "YAML manifest"],
            [/\b(storageclass|storage class)\b/, "storageclass", "StorageClass"],
            [/\b(deployment|workload|app)\b/, "deploy", "deployment"],
            [/\b(service|expose)\b/, "service", "service"],
            [/\b(volume|pvc|claim)\b/, "volume", "PersistentVolumeClaim"],
            [/\b(node)\b/, "node", "node"],
        ];
        const hitForm = forms.find(([re]) => re.test(lower));
        if (hitForm) {
            openModal(hitForm[1]);
            return push("New " + hitForm[2], "Opened the create form in the shell. The graph updates as soon as it is applied.", { openModal: hitForm[1] });
        }
    }

    /* Shell/terminal commands run in the Terminal data layer. */
    const runPrefix = text.match(/^run\s+(.+)$/i);
    const terminalCmd = runPrefix ? runPrefix[1] : text.startsWith("/sh ") ? text.slice(4).trim() : text;
    if (runPrefix || /^(kubectl|kube|node|npm|ls|cat|pwd|cd|echo|help)\b/.test(terminalCmd) || text.startsWith("/sh ")) {
        openTerminal("shell");
        void import("./terminal").then((m) => {
            try {
                m.terminalRun(terminalCmd);
            }
            catch { /* terminal boots asynchronously */ }
        }).catch(() => {});
        return push("Running in Terminal", terminalCmd, { title: "Terminal command", openView: "terminal" });
    }

    if (/^(open|show|go|navigate|view)\b/.test(lower) || /^(pods?|deployments?|services?|nodes?|volumes?|devices?|wallet|settings|terminal|events|mesh|network|tor|chats?|contacts|studio|apps|cluster|git|access|rbac|secrets)\s*$/.test(lower)) {
        const cleaned = text.replace(/^(open|show|go to|go|navigate to|navigate|view)\s+/i, "");
        const view = viewFromText(cleaned);
        if (view) {
            go(view);
            return push("Opening " + view, "Navigated to the " + view + " surface.", { openView: view });
        }
    }

    const askedWhere = /\b(where|find|locate|focus|select|inspect)\b/.test(lower);
    const hit = locateNode(text);
    if (hit && (askedWhere || lower.includes("open") || lower.includes("show") || lower.includes("chat"))) {
        if (lower.includes("chat") && hit.view === "devices") {
            const devId = hit.id.replace(/^device:/, "");
            const existing = (S.chats || []).find((c) => c.deviceId === devId);
            if (existing) {
                S.ui.activeChatId = existing.id;
                go("chats");
                return push("Opening chat", hit.label, { nodeId: hit.id, openView: "chats" });
            }
        }
        if (lower.includes("inspect") && hit.view !== "devices") {
            const kind = hit.view === "deployments" ? "deployment" : hit.view === "nodes" ? "node" : hit.view === "volumes" ? "volume" : hit.view.replace(/s$/, "");
            const resourceId = hit.id.split(":")[1];
            try {
                openPreview(kind, resourceId);
            }
            catch { /* preview kind may not exist */ }
        }
        return push(hit.label, "Selected in the topology. Long-press any node for its radial actions.", { nodeId: hit.id });
    }

    if (/\b(invite|pair|share)\b/.test(lower)) {
        openInvite(lower.includes("join") ? "join" : "invite");
        return push("Invite flow", "Opened the invite and join dialog. QR, link, NFC and Bluetooth handoff are available there.", { openView: null });
    }

    if (/\b(token|wallet|balance|mesh|funds|usdc|transaction|token movement)\b/.test(lower)) {
        const w = S.wallet || {};
        const balance = w.loaded ? formatMesh(w.balanceMicros || 0) + " MESH" : "wallet not synced";
        const txCount = (w.transactions || []).length;
        return push("Wallet & token flow", balance + " · " + txCount + " ledger entr" + (txCount === 1 ? "y" : "ies") + ". Token movement animates between Wallet and Mesh.", { nodeId: "wallet" });
    }

    if (/\b(mesh|packet|relay|gateway|network)\b/.test(lower)) {
        return push("Mesh traffic", "Gateway " + (S.mesh?.status || "disconnected") + " · " + ((S.devices || []).filter((d) => d.state === "Online").length) + " online device(s) · inbound " + (S.mesh?.stats?.inbound || 0) + " · outbound " + (S.mesh?.stats?.outbound || 0) + ".", { nodeId: "hub:mesh", edgeKind: "traffic" });
    }

    if (/\b(device|phone|assistant|biometric|fingerprint)\b/.test(lower)) {
        const online = (S.devices || []).filter((d) => d.state === "Online").length;
        return push("Trusted devices", online + " online of " + (S.devices || []).length + " trusted device(s). Offline devices remain isolated islands in the graph.", { nodeId: "self" });
    }

    if (/\b(pod|deployment|workload|cluster|namespace|service|node|storage|volume|sync)\b/.test(lower)) {
        const pods = visiblePods();
        const deps = visibleDeployments();
        const svcs = visibleServices();
        const vols = visibleVolumes();
        const running = pods.filter((p) => p.status === "Running").length;
        const sync = storageSyncSummary();
        const detail = running + "/" + pods.length + " pods running · " + deps.length + " deployment(s) · " + svcs.length + " service(s) · " + vols.length + " volume(s) · " + S.nodes.length + " node(s) · " + sync.files + " synced file(s).";
        return push("Cluster snapshot", detail, { nodeId: "hub:mesh" });
    }

    const score = (a, b) => (a + " " + b).toLowerCase().includes(lower);
    const matching = (S.events || []).filter((e) => score(e.reason || "", e.msg || "")).slice(0, 3);
    if (matching.length) {
        return push("Events matching “" + text + "”", matching.map((e) => e.reason + ": " + e.msg).join("\n"), { nodeId: findNodeForObject(matching[0].obj) });
    }

    const online = (S.devices || []).filter((d) => d.state === "Online").length;
    const podsRunning = (S.pods || []).filter((p) => p.status === "Running").length;
    const summary = "Vision sees " + (S.pods || []).length + " pods (" + podsRunning + " running), " + (S.deployments || []).length + " deployments, " + S.nodes.length + " nodes, " + online + " online device(s), and " + (S.wallet?.loaded ? formatMesh(S.wallet.balanceMicros || 0) + " MESH" : "an unsynced wallet") + ". Ask about a node, pods, mesh, tokens or devices — or try “kubectl get pods -A”.";
    return push("Vision overview", summary, {});
}

/* Resolve a chat-head target so the view can keep its own selection in sync. */
export function visionTargetForView(view) {
    if (view === "network")
        return "hub:mesh";
    if (view === "wallet")
        return "wallet";
    if (view === "devices")
        return "self";
    if (view === "volumes")
        return "storage";
    return null;
}
