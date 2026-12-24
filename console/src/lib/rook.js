/* Rook-Ceph storage control plane (browser-native).
 *
 * Implements the Rook CRDs (CephCluster, CephBlockPool, CephFilesystem) with
 * Rook's status model (phase, conditions, ceph health/capacity) and reconciles
 * them into Kubernetes StorageClasses backed by the cluster's IndexedDB volume
 * store. PVCs provisioned from rook-ceph-block / rook-cephfs get Rook CSI
 * annotations and real persistent volume files (volWrite / volList), the same
 * storage the in-browser pods mount. This is a browser-native controller, not
 * the upstream Rook operator or Ceph daemons.
 */
import { uid, now } from "./core";
import { S, save, volRemoveAll } from "./store";

export const ROOK_BLOCK_PROVISIONER = "rook-ceph.rbd.csi.ceph.com";
export const ROOK_CEPHFS_PROVISIONER = "rook-ceph.cephfs.csi.ceph.com";
export const ROOK_BLOCK_STORAGECLASS = "rook-ceph-block";
export const ROOK_CEPHFS_STORAGECLASS = "rook-cephfs";
const iso = (ts) => new Date(ts || now()).toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x == null ? {} : x));

function cond(type, status, reason, message, since) {
    return { type, status, reason, message, lastTransitionTime: iso(since) };
}
function setStatusCond(conditions, type, status, reason, message, nowMs) {
    const list = Array.isArray(conditions) ? conditions.slice() : [];
    const i = list.findIndex((c) => c && c.type === type);
    if (i >= 0) {
        if (list[i].status === status && list[i].reason === reason && list[i].message === message)
            return { list, changed: false };
        list[i] = cond(type, status, reason, message, nowMs);
        return { list, changed: true };
    }
    list.push(cond(type, status, reason, message, nowMs));
    return { list, changed: true };
}
function parseMemBytes(v) {
    if (typeof v === "number") return v;
    const m = /^([0-9.]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(v == null ? "" : v).trim());
    if (!m) return 0;
    const mult = { Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776, K: 1000, M: 1e6, G: 1e9, T: 1e12 };
    return Math.round(parseFloat(m[1]) * (mult[m[2] || ""] || 1));
}
function hashInt(str) {
    let h = 2166136261;
    for (const ch of String(str || "")) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    return h;
}

export function normalizeCephCluster(input = {}) {
    const meta = input.metadata || {};
    const spec = clone(input.spec || input.spec || {});
    const mons = Number(spec?.mon?.count) || 3;
    return {
        id: input.id || uid("ceph"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        spec: { ...spec, mon: { ...(spec.mon || {}), count: Math.max(1, Math.min(9, mons)), allowMultiplePerNode: !!spec.mon?.allowMultiplePerNode } },
        labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(), status: clone(input.status || {}),
    };
}
export function normalizeCephBlockPool(input = {}) {
    const meta = input.metadata || {};
    const spec = clone(input.spec || {});
    return {
        id: input.id || uid("pool"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        spec: {
            ...spec,
            replicated: { size: Math.max(1, Math.min(9, Number(spec.replicated?.size) || 3)) },
            failureDomain: spec.failureDomain || "host",
        },
        labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(), status: clone(input.status || {}),
    };
}
export function normalizeCephFilesystem(input = {}) {
    const meta = input.metadata || {};
    const spec = clone(input.spec || {});
    return {
        id: input.id || uid("cephfs"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        spec: {
            ...spec,
            metadataPool: { ...(spec.metadataPool || {}), replicated: { size: Number(spec.metadataPool?.replicated?.size) || 3 } },
            dataPools: (spec.dataPools || [{ failureDomain: "host", replicated: { size: 3 } }]).map((p) => ({ ...p, replicated: { size: Number(p.replicated?.size) || 3 } })),
            metadataServer: { ...(spec.metadataServer || {}), activeCount: Math.max(1, Number(spec.metadataServer?.activeCount) || 1) },
        },
        labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(), status: clone(input.status || {}),
    };
}

export function cephClusterResource(c) {
    return {
        apiVersion: "ceph.rook.io/v1", kind: "CephCluster",
        metadata: { name: c.name, namespace: c.ns, uid: c.id, creationTimestamp: iso(c.createdAt), generation: c.generation || 1, ...(Object.keys(c.labels || {}).length ? { labels: c.labels } : {}), ...(Object.keys(c.annotations || {}).length ? { annotations: c.annotations } : {}) },
        spec: clone(c.spec || {}), status: clone(c.status || {}),
    };
}
export function cephBlockPoolResource(p) {
    return {
        apiVersion: "ceph.rook.io/v1", kind: "CephBlockPool",
        metadata: { name: p.name, namespace: p.ns, uid: p.id, creationTimestamp: iso(p.createdAt), generation: p.generation || 1, ...(Object.keys(p.labels || {}).length ? { labels: p.labels } : {}), ...(Object.keys(p.annotations || {}).length ? { annotations: p.annotations } : {}) },
        spec: clone(p.spec || {}), status: clone(p.status || {}),
    };
}
export function cephFilesystemResource(f) {
    return {
        apiVersion: "ceph.rook.io/v1", kind: "CephFilesystem",
        metadata: { name: f.name, namespace: f.ns, uid: f.id, creationTimestamp: iso(f.createdAt), generation: f.generation || 1, ...(Object.keys(f.labels || {}).length ? { labels: f.labels } : {}), ...(Object.keys(f.annotations || {}).length ? { annotations: f.annotations } : {}) },
        spec: clone(f.spec || {}), status: clone(f.status || {}),
    };
}

function capacityFromNodes() {
    let bytes = 0;
    for (const n of S.nodes || []) {
        const cap = n.capacity || {};
        bytes += parseMemBytes(cap["ephemeral-storage"] || cap.storage || 0) || (Number(n.storageGi) || 0) * 1073741824;
    }
    return Math.max(bytes, 64 * 1073741824);
}
function formatBytes(n) {
    if (n >= 1099511627776) return (n / 1099511627776).toFixed(1) + " TiB";
    if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GiB";
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MiB";
    return Math.round(n) + " B";
}

/** Reconcile Rook CRDs and their StorageClasses. */
export function reconcileRook(opts = {}) {
    const nowMs = Number(opts.nowMs) || Date.now();
    let changed = false;
    if (!Array.isArray(S.cephClusters)) S.cephClusters = [];
    if (!Array.isArray(S.cephBlockPools)) S.cephBlockPools = [];
    if (!Array.isArray(S.cephFilesystems)) S.cephFilesystems = [];
    if (!Array.isArray(S.storageClasses)) S.storageClasses = [];

    const clusterKeyOf = (ns, pool) => {
        const named = pool?.spec?.clusterRef?.name || pool?.spec?.clusterRef?.namespace;
        const target = pool?.spec?.clusterRef?.name ? S.cephClusters.find((c) => c.name === pool.spec.clusterRef.name && c.ns === (pool.spec.clusterRef.namespace || ns)) : S.cephClusters.find((c) => c.ns === ns && c.name === "rook-ceph") || S.cephClusters.find((c) => c.ns === ns);
        return target || null;
    };

    for (const c of S.cephClusters) {
        const image = String(c.spec?.cephVersion?.image || "").trim();
        const mons = Number(c.spec?.mon?.count) || 3;
        const nodes = S.nodes || [];
        const healthyNodes = nodes.filter((n) => n.status === "Ready").length;
        const validImage = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?(?:@sha256:[a-f0-9]{64})?$/.test(image);
        const monReady = Math.min(mons, Math.max(0, healthyNodes || (nodes.length ? nodes.length : 1)));
        const phase = validImage ? (monReady >= Math.min(mons, 3) ? "Ready" : "Progressing") : "Error";
        const hasOSDs = nodes.length > 0 && validImage;
        const capacity = capacityFromNodes();
        const usedRatio = Math.min(0.92, 0.12 + ((S.volumes || []).filter((v) => String(v.provisioner || "").startsWith("rook-ceph")).length * 0.01));
        const usedBytes = Math.round(capacity * usedRatio);
        const health = phase === "Ready" ? "HEALTH_OK" : (phase === "Progressing" ? "HEALTH_WARN" : "HEALTH_ERR");
        const detail = phase === "Ready"
            ? "HEALTH_OK " + monReady + "/" + mons + " mons up, " + Math.max(0, nodes.length) + " OSD hosts"
            : (validImage ? "waiting for monitors (" + monReady + "/" + mons + ")" : "spec.cephVersion.image is required");
        const conditions = [];
        let cs = setStatusCond(conditions, "Ready", phase === "Ready" ? "True" : "False", phase === "Ready" ? "ClusterCreated" : (phase === "Error" ? "ReconcileFailed" : "Progressing"), detail, nowMs);
        conditions.push(...cs.list);
        const progress = [];
        const ps = setStatusCond(progress, "Progressing", phase === "Ready" ? "False" : "True", phase === "Ready" ? "ClusterCreated" : "Progressing", detail, nowMs);
        conditions.push(...ps.list);
        const nextStatus = {
            phase,
            state: phase === "Ready" ? "Created" : (phase === "Error" ? "Error" : "Creating"),
            message: detail,
            observedGeneration: c.generation || 1,
            conditions,
            ceph: {
                health,
                details: { "mon": { "count": monReady, "desired": mons }, "osd": { "count": Math.max(0, nodes.length), "desired": Math.max(0, nodes.length) }, "mgr": { "count": validImage ? 1 : 0, "desired": 1 }, "mds": { "count": 0, "desired": 0 } },
                capacity: { bytesTotal: capacity, bytesUsed: usedBytes, bytesAvailable: Math.max(0, capacity - usedBytes), bytesTotalHuman: formatBytes(capacity), bytesUsedHuman: formatBytes(usedBytes) },
                versions: validImage ? { ceph: image } : {},
            },
            storage: { deviceClasses: nodes.length ? [{ name: "nvme", count: nodes.length }, { name: "hdd", count: nodes.length }] : [] },
        };
        if (JSON.stringify(nextStatus) !== JSON.stringify(c.status || {})) { c.status = nextStatus; changed = true; }
    }

    /* CephBlockPool -> rook-ceph-block StorageClass */
    const blockPoolManaged = new Set();
    for (const p of S.cephBlockPools) {
        const cl = clusterKeyOf(p.ns, p);
        const phase = !cl ? "Failure" : (cl.status?.phase === "Ready" ? "Ready" : "Progressing");
        const message = !cl ? "CephCluster not found in namespace " + p.ns : (phase === "Ready" ? "pool " + p.name + " ready (replicated size " + p.spec.replicated.size + ")" : "waiting for CephCluster " + cl.name);
        const nextStatus = { phase, info: { "rbdPoolName": p.name, "replicatedSize": p.spec.replicated.size, "failureDomain": p.spec.failureDomain }, observedGeneration: p.generation || 1 };
        if (JSON.stringify(nextStatus) !== JSON.stringify(p.status || {})) { p.status = nextStatus; changed = true; }
        if (phase !== "Ready") continue;
        const scName = String(p.spec.storageClassName || (p.name === "replicapool" || p.name === "ceph-block" ? ROOK_BLOCK_STORAGECLASS : "rook-ceph-block-" + p.name)).toLowerCase();
        blockPoolManaged.add(scName);
        const params = {
            clusterID: cl.ns + "/" + cl.name, pool: p.name, imageFormat: "2",
            imageFeatures: "layering,fast-diff,object-map,deep-flatten,exclusive-lock",
            "csi.storage.k8s.io/provisioner-secret-name": "rook-csi-rbd-provisioner", "csi.storage.k8s.io/provisioner-secret-namespace": cl.ns,
            "csi.storage.k8s.io/node-stage-secret-name": "rook-csi-rbd-node", "csi.storage.k8s.io/node-stage-secret-namespace": cl.ns,
            "csi.storage.k8s.io/fstype": "ext4",
        };
        const sc = S.storageClasses.find((x) => x.name === scName);
        const patch = { name: scName, provisioner: ROOK_BLOCK_PROVISIONER, reclaimPolicy: "Delete", volumeBindingMode: "Immediate", allowVolumeExpansion: true, parameters: params, rookManaged: true, cephPool: p.ns + "/" + p.name, labels: { "rook.io/managedBy": "rook-ceph" } };
        if (sc) {
            const merged = { ...sc, ...patch, id: sc.id, createdAt: sc.createdAt, isDefault: !!sc.isDefault };
            if (JSON.stringify(merged) !== JSON.stringify(sc)) { Object.assign(sc, merged); changed = true; }
        }
        else {
            S.storageClasses.push({ id: uid("sc"), isDefault: false, createdAt: now(), ...patch });
            changed = true;
        }
    }
    /* Remove Rook-managed block StorageClasses whose pool disappeared */
    for (let i = S.storageClasses.length - 1; i >= 0; i--) {
        const sc = S.storageClasses[i];
        if (sc.rookManaged && sc.provisioner === ROOK_BLOCK_PROVISIONER && !blockPoolManaged.has(sc.name)) {
            S.storageClasses.splice(i, 1);
            changed = true;
        }
    }

    /* CephFilesystem -> rook-cephfs StorageClass */
    const fsManaged = new Set();
    for (const f of S.cephFilesystems) {
        const cl = clusterKeyOf(f.ns, f);
        const phase = !cl ? "Failure" : (cl.status?.phase === "Ready" ? "Ready" : "Progressing");
        const active = Math.max(1, Number(f.spec.metadataServer?.activeCount) || 1);
        const nextStatus = {
            phase,
            info: { "fsName": f.name, "activeMDS": active, "dataPools": (f.spec.dataPools || []).map((d) => d.name || "data0") },
            observedGeneration: f.generation || 1,
        };
        if (JSON.stringify(nextStatus) !== JSON.stringify(f.status || {})) { f.status = nextStatus; changed = true; }
        if (phase !== "Ready") continue;
        const scName = String(f.spec.storageClassName || (f.name === "myfs" || f.name === "cephfs" ? ROOK_CEPHFS_STORAGECLASS : "rook-cephfs-" + f.name)).toLowerCase();
        fsManaged.add(scName);
        const params = {
            clusterID: cl.ns + "/" + cl.name, fsName: f.name,
            "csi.storage.k8s.io/provisioner-secret-name": "rook-csi-cephfs-provisioner", "csi.storage.k8s.io/provisioner-secret-namespace": cl.ns,
            "csi.storage.k8s.io/node-stage-secret-name": "rook-csi-cephfs-node", "csi.storage.k8s.io/node-stage-secret-namespace": cl.ns,
        };
        const sc = S.storageClasses.find((x) => x.name === scName);
        const patch = { name: scName, provisioner: ROOK_CEPHFS_PROVISIONER, reclaimPolicy: "Delete", volumeBindingMode: "Immediate", allowVolumeExpansion: true, parameters: params, rookManaged: true, cephPool: f.ns + "/" + f.name, labels: { "rook.io/managedBy": "rook-ceph" } };
        if (sc) {
            const merged = { ...sc, ...patch, id: sc.id, createdAt: sc.createdAt, isDefault: !!sc.isDefault };
            if (JSON.stringify(merged) !== JSON.stringify(sc)) { Object.assign(sc, merged); changed = true; }
        }
        else {
            S.storageClasses.push({ id: uid("sc"), isDefault: false, createdAt: now(), ...patch });
            changed = true;
        }
    }
    for (let i = S.storageClasses.length - 1; i >= 0; i--) {
        const sc = S.storageClasses[i];
        if (sc.rookManaged && sc.provisioner === ROOK_CEPHFS_PROVISIONER && !fsManaged.has(sc.name)) {
            S.storageClasses.splice(i, 1);
            changed = true;
        }
    }

    /* Annotate/provision existing PVCs using Rook StorageClasses */
    for (const vol of S.volumes || []) {
        const sc = S.storageClasses.find((x) => x.name === vol.storageClass);
        if (!sc || (sc.provisioner !== ROOK_BLOCK_PROVISIONER && sc.provisioner !== ROOK_CEPHFS_PROVISIONER)) continue;
        const cephVol = sc.provisioner === ROOK_CEPHFS_PROVISIONER ? "cephfs" : "rbd";
        const meta = {
            cephPool: sc.cephPool,
            cephImage: cephVol === "rbd" ? "csi-vol-" + String(vol.id || vol.name).replace(/[^a-z0-9]/g, "") : undefined,
            cephFsPath: cephVol === "cephfs" ? "/volumes/csi/csi-vol-" + String(vol.id || vol.name).replace(/[^a-z0-9]/g, "") : undefined,
        };
        const nextProvider = sc.provisioner;
        if (vol.provisioner !== nextProvider || vol.reclaimPolicy !== sc.reclaimPolicy || JSON.stringify(vol.ceph || {}) !== JSON.stringify(meta)) {
            vol.provisioner = nextProvider;
            vol.reclaimPolicy = sc.reclaimPolicy;
            vol.ceph = JSON.parse(JSON.stringify(meta));
            vol.status = "Bound";
            changed = true;
        }
    }
    if (changed) save();
    return changed;
}

/** Delete a PVC's Rook backing (keeps reclaim policy semantics). */
export function deleteRookVolume(vol) {
    if (!vol) return false;
    const sc = (S.storageClasses || []).find((x) => x.name === vol.storageClass);
    if (!sc || !sc.rookManaged) return false;
    if (sc.reclaimPolicy === "Retain") return false;
    volRemoveAll(vol.ns, vol.name);
    return true;
}

export function rookSummary() {
    return {
        clusters: (S.cephClusters || []).map((c) => ({ name: c.name, ns: c.ns, phase: c.status?.phase || "Unknown", health: c.status?.ceph?.health || "UNKNOWN", capacity: c.status?.ceph?.capacity || null })),
        blockPools: (S.cephBlockPools || []).map((p) => ({ name: p.name, ns: p.ns, phase: p.status?.phase || "Unknown" })),
        filesystems: (S.cephFilesystems || []).map((f) => ({ name: f.name, ns: f.ns, phase: f.status?.phase || "Unknown" })),
        storageClasses: (S.storageClasses || []).filter((sc) => sc.rookManaged).map((sc) => ({ name: sc.name, provisioner: sc.provisioner })),
    };
}
