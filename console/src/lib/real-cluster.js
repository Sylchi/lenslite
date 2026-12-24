/* Real Kubernetes cluster integration (browser-native).
 *
 * Vision normally runs a browser-native cluster whose state lives in
 * IndexedDB. This module lets a tab attach to a *real* Kubernetes cluster by
 * talking directly to its API server over HTTPS with a bearer token from the
 * browser. No local proxy or host process is required. The API server must
 * allow CORS from the console origin (or the console must be served from the
 * same origin as the API server / an authenticating proxy).
 *
 * While attached, the local controller is paused and the live projection is
 * never persisted over the local cluster in IndexedDB. Disconnecting restores
 * the local cluster exactly as it was.
 */
import yamlLib from "js-yaml";
import { S, save } from "./store";
import { Controller } from "./controller";
import { toast } from "./toast";

const LS_URL = "lenslite.real.apiUrl";
const LS_AUTO = "lenslite.real.auto";
const LS_CTX = "lenslite.real.context";
const SS_TOKEN = "lenslite.real.token";
export const DEFAULT_REAL_URL = "";

const SNAPSHOT_FIELDS = [
    "namespaces", "namespaceMeta", "nodes", "deployments", "pods", "services", "events",
    "volumes", "storageClasses", "serviceAccounts", "secrets", "configMaps", "clusterRoles",
    "roles", "clusterRoleBindings", "roleBindings", "validatingWebhooks", "mutatingWebhooks",
    "access", "apiAudit",
];

let pollTimer = null;
let pollBusy = null;
let sessionSeq = 0;
let localBackup = null;
const inflight = new Set();
let inited = false;

function clone(v) {
    if (v === undefined || v === null)
        return v;
    return JSON.parse(JSON.stringify(v));
}
function normalizeUrl(url) {
    let u = String(url || "").trim();
    if (!u)
        return "";
    if (!/^https?:\/\//i.test(u))
        u = "https://" + u;
    return u.replace(/\/+$/, "");
}
function loadTokenPref() {
    try {
        return sessionStorage.getItem(SS_TOKEN) || "";
    }
    catch {
        return "";
    }
}
function saveTokenPref(token) {
    try {
        if (token)
            sessionStorage.setItem(SS_TOKEN, token);
        else
            sessionStorage.removeItem(SS_TOKEN);
    }
    catch { /* storage may be blocked */ }
}
function loadPrefs() {
    try {
        const url = localStorage.getItem(LS_URL);
        if (url)
            S.realCluster.url = normalizeUrl(url);
        const auto = localStorage.getItem(LS_AUTO);
        S.realCluster.autoConnect = auto == null ? false : auto === "1";
        const ctx = localStorage.getItem(LS_CTX);
        if (ctx)
            S.realCluster.context = ctx;
    }
    catch { /* storage may be blocked */ }
    const token = loadTokenPref();
    if (token)
        S.realCluster.token = token;
}
function saveUrlPref(url) {
    try { localStorage.setItem(LS_URL, url); } catch { /* ignore */ }
}
function saveAutoPref(auto) {
    try { localStorage.setItem(LS_AUTO, auto ? "1" : "0"); } catch { /* ignore */ }
}
function saveContextPref(ctx) {
    try {
        if (ctx)
            localStorage.setItem(LS_CTX, ctx);
        else
            localStorage.removeItem(LS_CTX);
    }
    catch { /* ignore */ }
}

function backupLocalState() {
    if (localBackup)
        return;
    const b = { ns: S.ns, nsAll: !!S.ui.nsAll };
    for (const f of SNAPSHOT_FIELDS)
        b[f] = clone(S[f]);
    localBackup = b;
}
function restoreLocalState() {
    if (!localBackup)
        return;
    const b = localBackup;
    localBackup = null;
    S.clusterSource = "local";
    for (const f of SNAPSHOT_FIELDS)
        S[f] = b[f];
    if (b.ns && (S.namespaces || []).includes(b.ns))
        S.ns = b.ns;
    S.ui.nsAll = b.nsAll;
    Controller.start();
    save();
}

function clearPollTimer() {
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}
function abortInflight() {
    for (const ctrl of inflight) {
        try { ctrl.abort(); } catch { /* ignore */ }
    }
    inflight.clear();
}

/* ------------------------------------------------------------
   Direct Kubernetes API requests
   ------------------------------------------------------------ */
function authHeaders(token, extra = {}) {
    const headers = { accept: "application/json", ...extra };
    const t = String(token || "").trim();
    if (t)
        headers.authorization = "Bearer " + t;
    return headers;
}

async function apiRaw(url, path, { method = "GET", headers, body, timeoutMs = 12000, token } = {}) {
    const base = normalizeUrl(url || S.realCluster.url);
    if (!base)
        throw new Error("Enter the Kubernetes API server URL first");
    const ctrl = new AbortController();
    inflight.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        let res;
        try {
            res = await fetch(base + path, {
                method,
                headers: authHeaders(token ?? S.realCluster.token, headers),
                body,
                signal: ctrl.signal,
                cache: "no-store",
                mode: "cors",
            });
        }
        catch (err) {
            if (err && err.name === "AbortError")
                throw new Error("Timed out reaching the Kubernetes API at " + base);
            throw new Error("Could not reach the Kubernetes API at " + base + " — check the URL, network access and that the API server allows CORS from this page");
        }
        const text = await res.text();
        let parsed = text;
        if (text) {
            try {
                parsed = JSON.parse(text);
            }
            catch { /* plain text response (logs etc.) */ }
        }
        return { status: res.status, ok: res.ok, body: parsed, text };
    }
    catch (err) {
        if (err && err.name === "AbortError")
            throw new Error("Timed out reaching the Kubernetes API at " + base);
        throw err;
    }
    finally {
        clearTimeout(timer);
        inflight.delete(ctrl);
    }
}

function errorText(body, status) {
    if (body && typeof body === "object")
        return String(body.message || body.reason || body.error || ("HTTP " + status));
    const text = String(body || "").trim();
    return text || ("HTTP " + status);
}

async function apiJson(url, path, opts = {}) {
    const res = await apiRaw(url, path, opts);
    if (!res.ok) {
        if (res.status === 401)
            throw new Error("Kubernetes API rejected the bearer token (401 Unauthorized). Check the cluster admin token.");
        if (res.status === 403)
            throw new Error("Kubernetes API denied access (403 Forbidden): " + errorText(res.body, res.status));
        throw new Error(errorText(res.body, res.status));
    }
    return res.body;
}

const LIST_PATHS = {
    nodes: "/api/v1/nodes",
    namespaces: "/api/v1/namespaces",
    pods: "/api/v1/pods",
    services: "/api/v1/services",
    configmaps: "/api/v1/configmaps",
    secrets: "/api/v1/secrets",
    pvcs: "/api/v1/persistentvolumeclaims",
    pvs: "/api/v1/persistentvolumes",
    serviceaccounts: "/api/v1/serviceaccounts",
    events: "/api/v1/events?limit=500",
    deployments: "/apis/apps/v1/deployments",
    replicasets: "/apis/apps/v1/replicasets",
    statefulsets: "/apis/apps/v1/statefulsets",
    daemonsets: "/apis/apps/v1/daemonsets",
    storageclasses: "/apis/storage.k8s.io/v1/storageclasses",
    clusterroles: "/apis/rbac.authorization.k8s.io/v1/clusterroles",
    clusterrolebindings: "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
    roles: "/apis/rbac.authorization.k8s.io/v1/roles",
    rolebindings: "/apis/rbac.authorization.k8s.io/v1/rolebindings",
    validatingwebhooks: "/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations",
    mutatingwebhooks: "/apis/admissionregistration.k8s.io/v1/mutatingwebhookconfigurations",
};

/* ------------------------------------------------------------
   Quantity helpers + normalization into Vision shapes
   ------------------------------------------------------------ */
function ts(v) {
    if (v == null || v === "")
        return 0;
    if (typeof v === "number")
        return Number.isFinite(v) ? v : 0;
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? t : 0;
}
function cpuMillis(v) {
    if (v == null || v === "")
        return 0;
    if (typeof v === "number")
        return Math.round(v * 1000);
    const m = /^([0-9.]+)(n|u|m)?$/.exec(String(v).trim());
    if (!m)
        return 0;
    const n = parseFloat(m[1]) || 0;
    if (m[2] === "n")
        return Math.round(n / 1e6);
    if (m[2] === "u")
        return Math.round(n / 1000);
    if (m[2] === "m")
        return Math.round(n);
    return Math.round(n * 1000);
}
function memBytes(v) {
    if (v == null || v === "")
        return 0;
    if (typeof v === "number")
        return Math.round(v);
    const m = /^([0-9.]+)\s*(Ki|Mi|Gi|Ti|Pi|Ei|K|M|G|T|P|E)?$/.exec(String(v).trim());
    if (!m)
        return 0;
    const n = parseFloat(m[1]) || 0;
    const mult = {
        Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
        K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
    };
    return Math.round(n * (mult[m[2] || ""] || 1));
}
function nameOf(obj) {
    return (obj && obj.metadata && obj.metadata.name) || "";
}
function nsOf(obj) {
    return (obj && obj.metadata && obj.metadata.namespace) || "default";
}
function createdAtOf(obj) {
    return ts(obj && obj.metadata && obj.metadata.creationTimestamp);
}
function uidOf(obj, fallback) {
    return (obj && obj.metadata && obj.metadata.uid) || fallback;
}
function volumeMountsFor(podSpec, container) {
    const volumes = new Map();
    for (const vol of (podSpec && podSpec.volumes) || []) {
        if (!vol || !vol.name)
            continue;
        let claim = vol.name;
        if (vol.persistentVolumeClaim && vol.persistentVolumeClaim.claimName)
            claim = vol.persistentVolumeClaim.claimName;
        else if (vol.configMap && vol.configMap.name)
            claim = "configmap/" + vol.configMap.name;
        else if (vol.secret && vol.secret.secretName)
            claim = "secret/" + vol.secret.secretName;
        else if (vol.emptyDir)
            claim = "emptyDir";
        volumes.set(vol.name, claim);
    }
    const mounts = [];
    for (const vm of (container && container.volumeMounts) || []) {
        if (!vm || !vm.name)
            continue;
        mounts.push({
            name: vm.name,
            claim: volumes.get(vm.name) || vm.name,
            mountPath: vm.mountPath || ("/" + vm.name),
        });
    }
    return mounts;
}
function infoFromPodSpec(podSpec, fallbackMeta) {
    const spec = podSpec || {};
    const containers = spec.containers || [];
    const c0 = containers[0] || {};
    const env = {};
    for (const e of c0.env || []) {
        if (!e || !e.name)
            continue;
        if (e.value != null)
            env[e.name] = String(e.value);
        else if (e.valueFrom?.fieldRef)
            env[e.name] = "fieldRef:" + (e.valueFrom.fieldRef.fieldPath || "");
        else if (e.valueFrom?.configMapKeyRef)
            env[e.name] = "configMap:" + e.valueFrom.configMapKeyRef.name + "/" + (e.valueFrom.configMapKeyRef.key || "");
        else if (e.valueFrom?.secretKeyRef)
            env[e.name] = "secret:" + e.valueFrom.secretKeyRef.name + "/" + (e.valueFrom.secretKeyRef.key || "");
        else
            env[e.name] = "";
    }
    let cpu = 0;
    let memory = 0;
    let gpu = 0;
    for (const c of containers) {
        const req = (c && c.resources && (c.resources.requests || c.resources.limits)) || {};
        cpu += cpuMillis(req.cpu);
        memory += memBytes(req.memory);
        gpu += parseInt(req["nvidia.com/gpu"] || 0, 10) || 0;
    }
    const ports = c0.ports || [];
    const port = ports.length ? Number(ports[0].containerPort) || 0 : 0;
    const mounts = volumeMountsFor(spec, c0);
    const labels = (fallbackMeta && fallbackMeta.labels) || {};
    return {
        image: c0.image || "",
        images: containers.map((c) => c && c.image).filter(Boolean),
        port,
        env,
        mounts,
        labels,
        resources: {
            cpu: cpu ? cpu + "m" : "0",
            memory: memory ? Math.max(1, Math.round(memory / 1024)) + "Ki" : "0",
            gpu,
        },
    };
}
function selectorMatches(selector, labels) {
    const keys = Object.keys(selector || {});
    if (!keys.length)
        return false;
    return keys.every((k) => labels && String(labels[k]) === String(selector[k]));
}

function normalize(lists, metricsPods, metricsNodes) {
    /* -------- Nodes -------- */
    const nodeMetrics = new Map();
    for (const item of metricsPods?.items || []) {
        const ns = nsOf(item);
        const name = nameOf(item);
        if (name) {
            nodeMetrics.set(ns + "/" + name, {
                cpu: cpuMillis(item.usage && item.usage.cpu),
                mem: memBytes(item.usage && item.usage.memory),
            });
        }
    }
    const nodeUsage = new Map();
    for (const item of metricsNodes?.items || []) {
        nodeUsage.set(nameOf(item), {
            cpu: cpuMillis(item.usage && item.usage.cpu),
            mem: memBytes(item.usage && item.usage.memory),
        });
    }
    const nodes = (lists.nodes || []).map((n, idx) => {
        const meta = n.metadata || {};
        const spec = n.spec || {};
        const status = n.status || {};
        const labels = meta.labels || {};
        const roles = [];
        for (const k of Object.keys(labels)) {
            const prefix = "node-role.kubernetes.io/";
            if (k.startsWith(prefix)) {
                const r = k.slice(prefix.length);
                if (r)
                    roles.push(r);
            }
        }
        if (!roles.length)
            roles.push("worker");
        const conditions = status.conditions || [];
        const ready = conditions.find((c) => c && c.type === "Ready");
        const addr = (status.addresses || []).length
            ? status.addresses
            : [{ type: "InternalIP", address: "10.42.0.1" }, { type: "Hostname", address: meta.name }];
        return {
            id: "node-" + meta.name,
            name: meta.name,
            roles,
            status: ready && ready.status === "True" && !meta.deletionTimestamp ? "Ready" : "NotReady",
            unschedulable: !!spec.unschedulable,
            taints: (spec.taints || []).map((t) => ({ key: t.key, value: t.value, effect: t.effect, timeAdded: t.timeAdded })),
            createdAt: createdAtOf(n),
            labels: { ...labels },
            annotations: { ...(meta.annotations || {}) },
            addresses: addr,
            capacity: { ...(status.capacity || {}) },
            allocatable: { ...(status.allocatable || status.capacity || {}) },
            conditions: conditions.map((c) => ({ ...c })),
            nodeInfo: { ...(status.nodeInfo || {}) },
            podNet: idx,
            metrics: nodeUsage.get(meta.name) || null,
            source: "real",
        };
    });

    /* -------- Workloads: Deployments, StatefulSets, DaemonSets -------- */
    const deployments = [];
    const depByKey = new Map();
    const workloadFrom = (raw, kind, idPrefix, replicasFallback) => {
        const meta = raw.metadata || {};
        const spec = raw.spec || {};
        const status = raw.status || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const template = spec.template || {};
        const info = infoFromPodSpec(template.spec || {}, template.metadata || {});
        const id = `${idPrefix}:${ns}/${name}`;
        let replicas = 1;
        if (kind === "DaemonSet") {
            replicas = Number.isFinite(Number(status.desiredNumberScheduled))
                ? Number(status.desiredNumberScheduled)
                : Number.isFinite(Number(spec.replicas)) ? Number(spec.replicas) : nodes.length;
        }
        else if (spec.replicas != null) {
            replicas = Number(spec.replicas) || 0;
        }
        else if (replicasFallback != null) {
            replicas = replicasFallback;
        }
        const dep = {
            id,
            name,
            ns,
            kind,
            image: info.image,
            replicas,
            port: info.port || 80,
            env: info.env,
            code: "",
            createdAt: createdAtOf(raw),
            resources: info.resources,
            mounts: info.mounts,
            readyReplicas: Number(status.readyReplicas != null ? status.readyReplicas : status.numberReady) || 0,
            availableReplicas: Number(status.availableReplicas) || 0,
            labels: { ...(template.metadata && template.metadata.labels ? template.metadata.labels : {}) },
            annotations: { ...(meta.annotations || {}) },
            source: "real",
        };
        deployments.push(dep);
        depByKey.set(ns + "/" + name, { id, name, ns, labels: dep.labels });
        return dep;
    };
    for (const d of lists.deployments || [])
        workloadFrom(d, "Deployment", "real:deployment", null);
    for (const s of lists.statefulsets || [])
        workloadFrom(s, "StatefulSet", "real:statefulset", null);
    for (const d of lists.daemonsets || [])
        workloadFrom(d, "DaemonSet", "real:daemonset", null);

    /* -------- ReplicaSets -> owning Deployment -------- */
    const rsOwner = new Map();
    for (const rs of lists.replicasets || []) {
        const ns = nsOf(rs);
        const name = nameOf(rs);
        const owner = (rs.metadata?.ownerReferences || []).find((o) => o && o.kind === "Deployment");
        if (owner && owner.name)
            rsOwner.set(ns + "/" + name, owner.name);
    }
    function deploymentIdForPod(pod) {
        const ns = nsOf(pod);
        const refs = pod.metadata?.ownerReferences || [];
        for (const ref of refs) {
            if (!ref || !ref.kind || !ref.name)
                continue;
            if (ref.kind === "ReplicaSet") {
                const depName = rsOwner.get(ns + "/" + ref.name);
                if (depName) {
                    const hit = depByKey.get(ns + "/" + depName);
                    if (hit)
                        return hit.id;
                }
            }
            else if (ref.kind === "StatefulSet" || ref.kind === "DaemonSet" || ref.kind === "Deployment") {
                const hit = depByKey.get(ns + "/" + ref.name);
                if (hit)
                    return hit.id;
            }
        }
        return null;
    }

    /* -------- Pods -------- */
    const pods = (lists.pods || []).map((pod) => {
        const meta = pod.metadata || {};
        const spec = pod.spec || {};
        const status = pod.status || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const info = infoFromPodSpec(spec, meta);
        const cs = status.containerStatuses || [];
        let restarts = 0;
        for (const c of cs)
            restarts += Number(c.restartCount) || 0;
        const readyCond = (status.conditions || []).find((c) => c && c.type === "Ready");
        const waiting = cs.map((c) => c && c.state && c.state.waiting && c.state.waiting.reason).filter(Boolean);
        let statusLabel = "Pending";
        if (meta.deletionTimestamp) {
            statusLabel = "Terminating";
        }
        else if (status.phase === "Succeeded") {
            statusLabel = "Succeeded";
        }
        else if (status.phase === "Failed") {
            statusLabel = "CrashLoopBackOff";
        }
        else if (status.phase === "Running") {
            if (waiting.includes("CrashLoopBackOff"))
                statusLabel = "CrashLoopBackOff";
            else if (readyCond ? readyCond.status === "True" : (cs.length > 0 && cs.every((c) => c.ready)))
                statusLabel = "Running";
            else
                statusLabel = "Pending";
        }
        else if (waiting.some((r) => /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError/.test(String(r)))) {
            statusLabel = waiting.includes("CrashLoopBackOff") ? "CrashLoopBackOff" : "Pending";
        }
        const met = nodeMetrics.get(ns + "/" + name);
        const ready = readyCond ? readyCond.status === "True" : (cs.length > 0 && cs.every((c) => c.ready));
        return {
            id: "real:pod:" + uidOf(pod, ns + "/" + name),
            name,
            ns,
            depId: deploymentIdForPod(pod),
            image: info.image,
            images: info.images,
            status: statusLabel,
            phase: status.phase || "",
            ready,
            restarts,
            createdAt: createdAtOf(pod),
            startedAt: ts(status.startTime) || createdAtOf(pod),
            port: info.port || 0,
            url: null,
            logs: [],
            cpu: met ? met.cpu : 0,
            mem: met ? met.mem : 0,
            nodeName: spec.nodeName || null,
            ip: status.podIP || null,
            hostIP: status.hostIP || null,
            mounts: info.mounts,
            labels: { ...(meta.labels || {}) },
            containers: (spec.containers || []).map((c) => c && c.image).filter(Boolean),
            qosClass: status.qosClass || "",
            source: "real",
        };
    });

    /* -------- StorageClasses, PVs, PVCs -------- */
    const storageClasses = (lists.storageclasses || []).map((sc) => {
        const meta = sc.metadata || {};
        const ann = meta.annotations || {};
        return {
            id: "real:sc:" + uidOf(sc, meta.name),
            name: meta.name || "",
            provisioner: sc.provisioner || "",
            reclaimPolicy: sc.reclaimPolicy || "Delete",
            volumeBindingMode: sc.volumeBindingMode || "Immediate",
            allowVolumeExpansion: !!sc.allowVolumeExpansion,
            isDefault: ann["storageclass.kubernetes.io/is-default-class"] === "true" ||
                ann["storageclass.beta.kubernetes.io/is-default-class"] === "true",
            createdAt: createdAtOf(sc),
            source: "real",
        };
    });
    const scByName = new Map(storageClasses.map((sc) => [sc.name, sc]));
    const defaultSc = storageClasses.find((sc) => sc.isDefault);
    const pvByName = new Map((lists.pvs || []).map((pv) => [nameOf(pv), pv]));
    const volumes = (lists.pvcs || []).map((pvc) => {
        const meta = pvc.metadata || {};
        const spec = pvc.spec || {};
        const status = pvc.status || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const scName = spec.storageClassName || (defaultSc ? defaultSc.name : "");
        const sc = scByName.get(scName);
        const pv = pvByName.get(spec.volumeName);
        return {
            id: "real:pvc:" + uidOf(pvc, ns + "/" + name),
            name,
            ns,
            capacity: (spec.resources && spec.resources.requests && spec.resources.requests.storage) || "0",
            storageClass: scName,
            accessModes: Array.isArray(spec.accessModes) && spec.accessModes.length ? spec.accessModes.slice() : ["ReadWriteOnce"],
            status: status.phase || "Pending",
            volumeName: spec.volumeName || "",
            reclaimPolicy: (pv && pv.spec && pv.spec.persistentVolumeReclaimPolicy) || (sc ? sc.reclaimPolicy : "Delete"),
            provisioner: sc ? sc.provisioner : "",
            requestedAt: ts(spec.createdAt) || createdAtOf(pvc),
            createdAt: createdAtOf(pvc),
            source: "real",
        };
    });

    /* -------- Services -------- */
    const services = (lists.services || []).map((svc) => {
        const meta = svc.metadata || {};
        const spec = svc.spec || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const ports = spec.ports || [];
        const p0 = ports[0] || {};
        const selector = spec.selector || {};
        let ownerDep = null;
        for (const d of deployments) {
            if (d.ns !== ns)
                continue;
            if (selectorMatches(selector, d.labels)) {
                ownerDep = d;
                break;
            }
        }
        return {
            id: "real:service:" + uidOf(svc, ns + "/" + name),
            name,
            ns,
            depId: ownerDep ? ownerDep.id : null,
            depName: ownerDep ? ownerDep.name : "",
            port: Number(p0.port) || 80,
            targetPort: p0.targetPort != null ? p0.targetPort : (Number(p0.port) || 80),
            protocol: p0.protocol || "TCP",
            nodePort: p0.nodePort || null,
            type: spec.type || "ClusterIP",
            clusterIP: spec.clusterIP || "",
            externalIPs: Array.isArray(spec.externalIPs) ? spec.externalIPs.slice() : [],
            selector: { ...selector },
            createdAt: createdAtOf(svc),
            source: "real",
        };
    });

    /* -------- Events -------- */
    const eventTime = (e) => {
        const meta = e.metadata || {};
        return ts(e.lastTimestamp) ||
            ts(e.eventTime) ||
            ts(e.series && e.series.lastObservedTime) ||
            ts(e.firstTimestamp) ||
            ts(meta.creationTimestamp) ||
            ts(e.deprecatedLastTimestamp);
    };
    const events = (lists.events || [])
        .map((e) => {
            const meta = e.metadata || {};
            const io = e.involvedObject || e.regarding || {};
            const t = eventTime(e);
            const ns = meta.namespace || io.namespace || "";
            return {
                id: "real:ev:" + uidOf(e, (ns || "_") + "/" + (meta.name || "") + "/" + t),
                ts: t,
                kind: e.type === "Warning" ? "Warning" : "Normal",
                reason: e.reason || "Event",
                obj: (io.kind || "Object") + "/" + (io.name || "unknown"),
                msg: String(e.message || e.note || "").slice(0, 1200),
                ns: ns || "default",
                source: "real",
            };
        })
        .sort((a, b) => (b.ts || 0) - (a.ts || 0))
        .slice(0, 600);

    /* -------- Namespaces -------- */
    const namespaces = [];
    const namespaceMeta = {};
    for (const ns of lists.namespaces || []) {
        const name = nameOf(ns);
        if (!name)
            continue;
        namespaces.push(name);
        namespaceMeta[name] = {
            createdAt: createdAtOf(ns),
            status: (ns.status && ns.status.phase) || "Active",
            labels: { ...(ns.metadata && ns.metadata.labels ? ns.metadata.labels : {}) },
        };
    }
    namespaces.sort();
    if (!namespaces.length) {
        namespaces.push("default");
        namespaceMeta.default = { createdAt: 0, status: "Active" };
    }

    /* -------- Access / RBAC / configuration (metadata only for secrets) -------- */
    const serviceAccounts = (lists.serviceaccounts || []).map((sa) => {
        const ns = nsOf(sa);
        const name = nameOf(sa);
        return {
            id: "real:sa:" + uidOf(sa, ns + "/" + name),
            name,
            ns,
            secrets: (sa.secrets || []).map((s) => s && s.name).filter(Boolean),
            automountServiceAccountToken: sa.automountServiceAccountToken,
            createdAt: createdAtOf(sa),
            source: "real",
        };
    });
    const secrets = (lists.secrets || []).map((sec) => {
        const meta = sec.metadata || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const keys = Object.keys(sec.data || {});
        const data = {};
        for (const k of keys)
            data[k] = "";
        return {
            id: "real:secret:" + uidOf(sec, ns + "/" + name),
            name,
            ns,
            type: sec.type || "Opaque",
            data,
            redacted: true,
            annotations: { ...(meta.annotations || {}) },
            createdAt: createdAtOf(sec),
            source: "real",
        };
    });
    const configMaps = (lists.configmaps || []).map((cm) => {
        const meta = cm.metadata || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const data = {};
        for (const [k, v] of Object.entries(cm.data || {}))
            data[k] = String(v);
        return {
            id: "real:cm:" + uidOf(cm, ns + "/" + name),
            name,
            ns,
            data,
            annotations: { ...(meta.annotations || {}) },
            createdAt: createdAtOf(cm),
            source: "real",
        };
    });
    const clusterRoles = (lists.clusterroles || []).map((cr) => {
        const meta = cr.metadata || {};
        return {
            id: "real:cr:" + uidOf(cr, meta.name),
            name: meta.name || "",
            rules: Array.isArray(cr.rules) ? cr.rules : [],
            labels: { ...(meta.labels || {}) },
            aggregated: !!cr.aggregationRule,
            createdAt: createdAtOf(cr),
            source: "real",
        };
    });
    const roles = (lists.roles || []).map((role) => {
        const meta = role.metadata || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        return {
            id: "real:role:" + uidOf(role, ns + "/" + name),
            name,
            ns,
            rules: Array.isArray(role.rules) ? role.rules : [],
            labels: { ...(meta.labels || {}) },
            createdAt: createdAtOf(role),
            source: "real",
        };
    });
    const mapBinding = (b, prefix, namespaced) => {
        const meta = b.metadata || {};
        const ns = meta.namespace || "default";
        const name = meta.name || "";
        const out = {
            id: prefix + ":" + uidOf(b, (namespaced ? ns + "/" : "") + name),
            name,
            roleRef: b.roleRef || {},
            subjects: Array.isArray(b.subjects) ? b.subjects : [],
            createdAt: createdAtOf(b),
            source: "real",
        };
        if (namespaced)
            out.ns = ns;
        return out;
    };
    const clusterRoleBindings = (lists.clusterrolebindings || []).map((b) => mapBinding(b, "real:crb", false));
    const roleBindings = (lists.rolebindings || []).map((b) => mapBinding(b, "real:rb", true));
    const webhookConfigs = (list, prefix) => (list || []).map((w) => {
        const meta = w.metadata || {};
        return {
            id: prefix + ":" + uidOf(w, meta.name),
            name: meta.name || "",
            webhooks: Array.isArray(w.webhooks) ? w.webhooks : [],
            createdAt: createdAtOf(w),
            source: "real",
        };
    });
    const validatingWebhooks = webhookConfigs(lists.validatingwebhooks, "real:vw");
    const mutatingWebhooks = webhookConfigs(lists.mutatingwebhooks, "real:mw");

    return {
        namespaces,
        namespaceMeta,
        nodes,
        deployments,
        pods,
        services,
        events,
        volumes,
        storageClasses,
        serviceAccounts,
        secrets,
        configMaps,
        clusterRoles,
        roles,
        clusterRoleBindings,
        roleBindings,
        validatingWebhooks,
        mutatingWebhooks,
        access: [],
        apiAudit: [],
    };
}

/* ------------------------------------------------------------
   Snapshot assembly (read directly from the API server)
   ------------------------------------------------------------ */
async function buildSnapshot(url, token) {
    const warnings = [];
    const keys = Object.keys(LIST_PATHS);
    const settled = await Promise.allSettled(keys.map(async (k) => {
        const body = await apiJson(url, LIST_PATHS[k], { token, timeoutMs: 12000 });
        return Array.isArray(body && body.items) ? body.items : [];
    }));
    const lists = {};
    let okCount = 0;
    let firstError = null;
    let authError = null;
    for (let i = 0; i < keys.length; i++) {
        const r = settled[i];
        if (r.status === "fulfilled") {
            lists[keys[i]] = r.value;
            okCount += 1;
        }
        else {
            lists[keys[i]] = [];
            const msg = r.reason && r.reason.message ? r.reason.message : String(r.reason);
            if (!firstError)
                firstError = msg;
            if (/401|403/.test(msg))
                authError = msg;
            if (warnings.length < 16 && !/404|not found/i.test(msg))
                warnings.push(keys[i] + ": " + msg);
        }
    }
    if (!okCount)
        throw new Error(authError || firstError || "Could not read the Kubernetes API");
    if (authError)
        warnings.unshift(authError);

    const [metricsPods, metricsNodes, version] = await Promise.all([
        apiJson(url, "/apis/metrics.k8s.io/v1beta1/pods", { token }).catch(() => null),
        apiJson(url, "/apis/metrics.k8s.io/v1beta1/nodes", { token }).catch(() => null),
        apiJson(url, "/version", { token }).catch(() => null),
    ]);

    const snapshot = normalize(lists, metricsPods, metricsNodes);
    return {
        ok: true,
        source: "real",
        fetchedAt: Date.now(),
        context: "",
        contexts: [],
        cluster: "",
        server: normalizeUrl(url),
        user: "",
        namespace: "default",
        version: version && version.gitVersion ? String(version.gitVersion) : "",
        platform: version && version.platform ? String(version.platform) : "",
        warnings,
        snapshot,
    };
}

export function isRealCluster() {
    return S.clusterSource === "real";
}

function applySnapshot(payload) {
    if (S.clusterSource !== "real" || !localBackup)
        backupLocalState();
    const snap = payload.snapshot || {};
    const prevPods = new Map((S.pods || []).map((p) => [p.id, p]));

    Controller.stop();
    S.clusterSource = "real";

    const namespaces = Array.isArray(snap.namespaces) && snap.namespaces.length ? snap.namespaces.slice() : ["default"];
    S.namespaces = namespaces;
    const meta = snap.namespaceMeta && typeof snap.namespaceMeta === "object" ? { ...snap.namespaceMeta } : {};
    for (const ns of namespaces) {
        if (!meta[ns])
            meta[ns] = { createdAt: 0, status: "Active" };
    }
    S.namespaceMeta = meta;

    for (const f of SNAPSHOT_FIELDS) {
        if (f === "namespaces" || f === "namespaceMeta")
            continue;
        const val = snap[f];
        if (f === "pods" && Array.isArray(val)) {
            S.pods = val.map((p) => {
                const old = prevPods.get(p.id);
                if (old && old.logs && old.logs.length)
                    return { ...p, logs: old.logs.slice(), logsFetchedAt: old.logsFetchedAt || 0 };
                return p;
            });
        }
        else {
            S[f] = Array.isArray(val) ? val : [];
        }
    }
    if (!S.namespaces.includes(S.ns))
        S.ns = S.namespaces.includes("default") ? "default" : S.namespaces[0];

    const rc = S.realCluster;
    rc.status = "connected";
    rc.error = "";
    rc.context = payload.context || rc.context || "";
    rc.contexts = Array.isArray(payload.contexts) ? payload.contexts : [];
    rc.cluster = payload.cluster || "";
    rc.server = payload.server || normalizeUrl(rc.url);
    rc.version = payload.version || "";
    rc.platform = payload.platform || "";
    rc.warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
    rc.lastSyncAt = Date.now();
    rc.syncCount = (rc.syncCount || 0) + 1;
    rc.switching = false;

    if (S.ui.logPod && !S.pods.some((p) => p.id === S.ui.logPod))
        S.ui.logPod = null;
}

async function refreshRealCluster() {
    if (S.realCluster.status !== "connected" || S.clusterSource !== "real")
        return false;
    if (pollBusy)
        return pollBusy;
    const seq = sessionSeq;
    pollBusy = (async () => {
        try {
            const payload = await buildSnapshot(S.realCluster.url, S.realCluster.token);
            if (seq !== sessionSeq)
                return false;
            applySnapshot(payload);
            return true;
        }
        catch (err) {
            if (seq !== sessionSeq)
                return false;
            S.realCluster.error = err && err.message ? err.message : String(err);
            return false;
        }
        finally {
            pollBusy = null;
        }
    })();
    return pollBusy;
}

function schedulePoll() {
    clearPollTimer();
    if (S.realCluster.status !== "connected")
        return;
    pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (S.realCluster.status !== "connected")
            return;
        await refreshRealCluster();
        if (S.realCluster.status === "connected")
            schedulePoll();
    }, 2500);
}

export async function initRealCluster() {
    if (inited)
        return;
    inited = true;
    loadPrefs();
    if (S.realCluster.autoConnect && S.realCluster.url && S.realCluster.token) {
        const ok = await connectRealCluster({ quiet: true });
        if (!ok) {
            S.realCluster.status = "disconnected";
            S.realCluster.error = "";
        }
    }
}

export async function connectRealCluster(opts = {}) {
    const quiet = !!opts.quiet;
    const url = normalizeUrl(opts.url || S.realCluster.url);
    if (!url) {
        if (!quiet)
            toast("Enter the Kubernetes API server URL", "warn");
        return false;
    }
    const token = opts.token != null ? String(opts.token || "").trim() : String(S.realCluster.token || "").trim();
    S.realCluster.url = url;
    S.realCluster.token = token;
    saveUrlPref(url);
    saveTokenPref(token);
    if (opts.context != null) {
        S.realCluster.context = String(opts.context || "");
        saveContextPref(S.realCluster.context);
    }
    if (S.realCluster.status === "connected" && S.clusterSource === "real" && !opts.force)
        return true;

    const seq = ++sessionSeq;
    clearPollTimer();
    abortInflight();
    S.realCluster.status = "connecting";
    S.realCluster.error = "";
    S.realCluster.autoConnect = true;
    saveAutoPref(true);

    try {
        const payload = await buildSnapshot(url, token);
        if (seq !== sessionSeq)
            return false;
        applySnapshot(payload);
        schedulePoll();
        if (!quiet)
            toast("Connected to real cluster" + (payload.version ? " " + payload.version : ""), "ok");
        return true;
    }
    catch (err) {
        if (seq !== sessionSeq)
            return false;
        const msg = err && err.message ? err.message : String(err);
        if (S.clusterSource === "real") {
            if (S.realCluster.status === "connecting")
                S.realCluster.status = "connected";
            S.realCluster.error = msg;
        }
        else {
            S.realCluster.status = quiet ? "disconnected" : "error";
            S.realCluster.error = quiet ? "" : msg;
        }
        if (!quiet)
            toast("Real cluster: " + msg, "err");
        return false;
    }
}

export function disconnectRealCluster(opts = {}) {
    const notify = opts.notify !== false;
    sessionSeq++;
    clearPollTimer();
    abortInflight();
    pollBusy = null;
    const wasReal = S.clusterSource === "real";
    restoreLocalState();
    const rc = S.realCluster;
    rc.status = "disconnected";
    rc.error = "";
    rc.cluster = "";
    rc.server = "";
    rc.version = "";
    rc.platform = "";
    rc.contexts = [];
    rc.lastSyncAt = 0;
    rc.syncCount = 0;
    rc.warnings = [];
    rc.switching = false;
    rc.autoConnect = false;
    saveAutoPref(false);
    if (notify && wasReal)
        toast("Disconnected from real cluster — local cluster restored", "info");
}

export function setRealClusterUrl(url) {
    const next = normalizeUrl(url);
    S.realCluster.url = next;
    saveUrlPref(next);
}

export function setRealClusterToken(token) {
    const next = String(token || "").trim();
    S.realCluster.token = next;
    saveTokenPref(next);
}

export async function setRealClusterContext(context) {
    const ctx = String(context || "");
    S.realCluster.context = ctx;
    saveContextPref(ctx);
    if (S.realCluster.status !== "connected" || S.clusterSource !== "real")
        return;
    /* Direct API connections have no kubeconfig contexts; refresh instead. */
    S.realCluster.switching = true;
    const ok = await refreshRealCluster();
    S.realCluster.switching = false;
    if (!ok && S.realCluster.error)
        toast("Real cluster refresh failed: " + S.realCluster.error, "err");
}

export async function reloadRealCluster() {
    const ok = await connectRealCluster({ quiet: false, force: true });
    return ok;
}

/* ------------------------------------------------------------
   Actions sent directly to the Kubernetes API
   ------------------------------------------------------------ */
const RESOURCES = {
    pod: { kind: "Pod", api: "/api/v1", plural: "pods", namespaced: true },
    pods: { kind: "Pod", api: "/api/v1", plural: "pods", namespaced: true },
    service: { kind: "Service", api: "/api/v1", plural: "services", namespaced: true },
    services: { kind: "Service", api: "/api/v1", plural: "services", namespaced: true },
    configmap: { kind: "ConfigMap", api: "/api/v1", plural: "configmaps", namespaced: true },
    secret: { kind: "Secret", api: "/api/v1", plural: "secrets", namespaced: true },
    serviceaccount: { kind: "ServiceAccount", api: "/api/v1", plural: "serviceaccounts", namespaced: true },
    persistentvolumeclaim: { kind: "PersistentVolumeClaim", api: "/api/v1", plural: "persistentvolumeclaims", namespaced: true },
    pvc: { kind: "PersistentVolumeClaim", api: "/api/v1", plural: "persistentvolumeclaims", namespaced: true },
    persistentvolume: { kind: "PersistentVolume", api: "/api/v1", plural: "persistentvolumes", namespaced: false },
    node: { kind: "Node", api: "/api/v1", plural: "nodes", namespaced: false },
    nodes: { kind: "Node", api: "/api/v1", plural: "nodes", namespaced: false },
    namespace: { kind: "Namespace", api: "/api/v1", plural: "namespaces", namespaced: false },
    event: { kind: "Event", api: "/api/v1", plural: "events", namespaced: true },
    deployment: { kind: "Deployment", api: "/apis/apps/v1", plural: "deployments", namespaced: true },
    deployments: { kind: "Deployment", api: "/apis/apps/v1", plural: "deployments", namespaced: true },
    statefulset: { kind: "StatefulSet", api: "/apis/apps/v1", plural: "statefulsets", namespaced: true },
    daemonset: { kind: "DaemonSet", api: "/apis/apps/v1", plural: "daemonsets", namespaced: true },
    replicaset: { kind: "ReplicaSet", api: "/apis/apps/v1", plural: "replicasets", namespaced: true },
    job: { kind: "Job", api: "/apis/batch/v1", plural: "jobs", namespaced: true },
    cronjob: { kind: "CronJob", api: "/apis/batch/v1", plural: "cronjobs", namespaced: true },
    storageclass: { kind: "StorageClass", api: "/apis/storage.k8s.io/v1", plural: "storageclasses", namespaced: false },
    clusterrole: { kind: "ClusterRole", api: "/apis/rbac.authorization.k8s.io/v1", plural: "clusterroles", namespaced: false },
    role: { kind: "Role", api: "/apis/rbac.authorization.k8s.io/v1", plural: "roles", namespaced: true },
    clusterrolebinding: { kind: "ClusterRoleBinding", api: "/apis/rbac.authorization.k8s.io/v1", plural: "clusterrolebindings", namespaced: false },
    rolebinding: { kind: "RoleBinding", api: "/apis/rbac.authorization.k8s.io/v1", plural: "rolebindings", namespaced: true },
    validatingwebhookconfiguration: { kind: "ValidatingWebhookConfiguration", api: "/apis/admissionregistration.k8s.io/v1", plural: "validatingwebhookconfigurations", namespaced: false },
    mutatingwebhookconfiguration: { kind: "MutatingWebhookConfiguration", api: "/apis/admissionregistration.k8s.io/v1", plural: "mutatingwebhookconfigurations", namespaced: false },
};

function resourceDef(kind) {
    const key = String(kind || "").trim().toLowerCase();
    const def = RESOURCES[key] || RESOURCES[key.replace(/s$/, "")];
    if (!def)
        throw new Error("Unsupported resource kind: " + kind);
    return def;
}
function resourceBase(def, namespace) {
    if (!def.namespaced)
        return def.api + "/" + def.plural;
    const ns = encodeURIComponent(namespace || "default");
    return `${def.api}/namespaces/${ns}/${def.plural}`;
}

async function doDelete(action) {
    const def = resourceDef(action.kind || action.resource);
    const name = String(action.name || "").trim();
    if (!name)
        throw new Error("delete requires a resource name");
    const path = resourceBase(def, action.namespace) + "/" + encodeURIComponent(name);
    const res = await apiRaw(S.realCluster.url, path, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: action.propagationPolicy || "Background" }),
    });
    if (!res.ok && res.status !== 404)
        throw new Error(errorText(res.body, res.status));
    return { deleted: true, kind: def.kind, name, namespace: action.namespace || null, status: res.status };
}

async function doScale(action) {
    const def = resourceDef(action.kind || "Deployment");
    if (!["Deployment", "StatefulSet", "ReplicaSet"].includes(def.kind))
        throw new Error("Scaling is not supported for " + def.kind);
    const name = String(action.name || "").trim();
    const replicas = Math.max(0, parseInt(action.replicas, 10) || 0);
    if (!name)
        throw new Error("scale requires a deployment name");
    const path = resourceBase(def, action.namespace) + "/" + encodeURIComponent(name) + "/scale";
    const res = await apiRaw(S.realCluster.url, path, {
        method: "PATCH",
        headers: { "content-type": "application/merge-patch+json" },
        body: JSON.stringify({ spec: { replicas } }),
    });
    if (!res.ok)
        throw new Error(errorText(res.body, res.status));
    return { scaled: true, kind: def.kind, name, namespace: action.namespace || "default", replicas };
}

async function doRestart(action) {
    const def = resourceDef(action.kind || "Deployment");
    if (!["Deployment", "StatefulSet", "DaemonSet"].includes(def.kind))
        throw new Error("Rollout restart is not supported for " + def.kind);
    const name = String(action.name || "").trim();
    if (!name)
        throw new Error("restart requires a workload name");
    const path = resourceBase(def, action.namespace) + "/" + encodeURIComponent(name);
    const res = await apiRaw(S.realCluster.url, path, {
        method: "PATCH",
        headers: { "content-type": "application/merge-patch+json" },
        body: JSON.stringify({ spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": new Date().toISOString() } } } } }),
    });
    if (!res.ok)
        throw new Error(errorText(res.body, res.status));
    return { restarted: true, kind: def.kind, name, namespace: action.namespace || "default" };
}

async function doCordon(action) {
    const name = String(action.name || "").trim();
    if (!name)
        throw new Error("cordon requires a node name");
    const path = "/api/v1/nodes/" + encodeURIComponent(name);
    const res = await apiRaw(S.realCluster.url, path, {
        method: "PATCH",
        headers: { "content-type": "application/merge-patch+json" },
        body: JSON.stringify({ spec: { unschedulable: !!action.unschedulable } }),
    });
    if (!res.ok)
        throw new Error(errorText(res.body, res.status));
    return { cordoned: true, name, unschedulable: !!action.unschedulable };
}

async function doApply(action) {
    const text = String(action.yaml || action.manifest || "");
    if (!text.trim())
        throw new Error("apply requires a YAML manifest");
    let docs;
    try {
        docs = yamlLib.loadAll(text).filter((d) => d && typeof d === "object");
    }
    catch (err) {
        throw new Error("Could not parse YAML: " + (err && err.message ? err.message : String(err)));
    }
    if (!docs.length)
        throw new Error("No Kubernetes objects found in the manifest");
    const lines = [];
    for (const doc of docs) {
        const apiVersion = String(doc.apiVersion || "");
        const kind = String(doc.kind || "");
        const meta = doc.metadata || {};
        const name = String(meta.name || "").trim();
        if (!apiVersion || !kind || !name)
            throw new Error("Each manifest document needs apiVersion, kind and metadata.name");
        const def = resourceDef(kind);
        const ns = def.namespaced ? (meta.namespace || action.namespace || "default") : null;
        const itemPath = resourceBase(def, ns) + "/" + encodeURIComponent(name);
        const body = yamlLib.dump(doc);
        let res = await apiRaw(S.realCluster.url, itemPath + "?fieldManager=vision-console&force=true", {
            method: "PATCH",
            headers: { "content-type": "application/apply-patch+yaml" },
            body,
            timeoutMs: 20000,
        });
        let verb = "configured";
        if (!res.ok && (res.status === 404 || res.status === 415 || res.status === 400)) {
            /* Older API servers may not support server-side apply; fall back to create/update. */
            const existing = await apiRaw(S.realCluster.url, itemPath, { token: S.realCluster.token });
            if (existing.ok && existing.body && typeof existing.body === "object") {
                const merged = { ...doc, metadata: { ...(doc.metadata || {}), resourceVersion: existing.body.metadata?.resourceVersion } };
                res = await apiRaw(S.realCluster.url, itemPath, {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(merged),
                    timeoutMs: 20000,
                });
            }
            else {
                const createPath = resourceBase(def, ns);
                const createBody = def.namespaced ? { ...doc, metadata: { ...(doc.metadata || {}), namespace: ns } } : doc;
                res = await apiRaw(S.realCluster.url, createPath, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(createBody),
                    timeoutMs: 20000,
                });
                verb = "created";
            }
        }
        if (!res.ok)
            throw new Error(`${kind}/${name}: ${errorText(res.body, res.status)}`);
        lines.push(`${kind.toLowerCase()}/${name} ${verb}`);
    }
    return { applied: true, output: lines.join("\n") };
}

async function doLogs(namespace, pod, tail) {
    if (!pod)
        throw new Error("logs requires a pod name");
    const ns = namespace || "default";
    const n = Math.max(1, Math.min(5000, parseInt(tail, 10) || 200));
    const path = `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(pod)}/log?tailLines=${n}&timestamps=true`;
    const res = await apiRaw(S.realCluster.url, path, { timeoutMs: 20000 });
    if (!res.ok)
        throw new Error(errorText(res.body, res.status));
    return { logs: typeof res.text === "string" ? res.text : String(res.body || "") };
}

async function runAction(action) {
    const type = String(action.type || action.action || "").trim().toLowerCase();
    switch (type) {
        case "delete":
            return doDelete(action);
        case "scale":
            return doScale(action);
        case "restart":
        case "rollout-restart":
            return doRestart(action);
        case "cordon":
        case "uncordon":
            return doCordon(action);
        case "apply":
            return doApply(action);
        default:
            throw new Error("Unknown action: " + (type || "(none)"));
    }
}

export async function realClusterAction(action, opts = {}) {
    if (!String(S.realCluster.url || "").trim()) {
        const e = new Error("Kubernetes API server URL is not configured");
        if (!opts.silent)
            toast("Real cluster: " + e.message, "err");
        throw e;
    }
    let out;
    try {
        out = await runAction(action);
    }
    catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (!opts.silent)
            toast("Real cluster: " + msg, "err");
        throw err;
    }
    if (!opts.skipRefresh)
        void refreshRealCluster();
    return { ok: true, action: action.type || action.action, ...out };
}

export async function refreshRealClusterNow() {
    const ok = await refreshRealCluster();
    if (!ok && S.realCluster.error)
        toast("Real cluster: " + S.realCluster.error, "err");
    return ok;
}

export async function realDeleteResource(kind, namespace, name, successLabel) {
    try {
        await realClusterAction({ type: "delete", kind, namespace: namespace || null, name });
        if (successLabel)
            toast(successLabel, "ok");
        return true;
    }
    catch {
        return false;
    }
}

export async function realScaleDeployment(dep, replicas) {
    const n = Math.max(0, parseInt(String(replicas), 10) || 0);
    try {
        await realClusterAction({
            type: "scale", kind: dep.kind || "Deployment",
            namespace: dep.ns, name: dep.name, replicas: n,
        });
        toast(dep.name + " scaled to " + n + " replica" + (n === 1 ? "" : "s"), "ok");
        return true;
    }
    catch {
        return false;
    }
}

export async function realRestartDeployment(dep) {
    try {
        await realClusterAction({
            type: "restart", kind: dep.kind || "Deployment",
            namespace: dep.ns, name: dep.name,
        });
        toast("Restarting " + dep.name, "info");
        return true;
    }
    catch {
        return false;
    }
}

export async function realSetNodeSchedulable(node, schedulable) {
    try {
        await realClusterAction({
            type: schedulable ? "uncordon" : "cordon",
            name: node.name,
            unschedulable: !schedulable,
        });
        toast(schedulable ? "Node " + node.name + " uncordoned" : "Node " + node.name + " cordoned", "ok");
        return true;
    }
    catch {
        return false;
    }
}

export async function realApplyYaml(yaml, report) {
    try {
        const out = await realClusterAction({ type: "apply", yaml }, { silent: true, skipRefresh: true });
        const lines = String(out.output || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (report) {
            for (const line of lines) {
                const m = /^([a-z0-9.-]+)\/(\S+)\s+(\w+)/.exec(line);
                if (m)
                    report.results.push({ kind: m[1], name: m[2], action: m[3] });
                else
                    report.messages.push({ kind: "ok", msg: line });
            }
            if (!lines.length)
                report.messages.push({ kind: "ok", msg: "Manifest applied to the real cluster" });
        }
        await refreshRealCluster();
        return true;
    }
    catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (report)
            report.messages.push({ kind: "err", msg });
        else
            toast("Real cluster: " + msg, "err");
        return false;
    }
}

export async function loadRealPodLogs(podId) {
    const pod = S.pods.find((p) => p.id === podId);
    if (!pod)
        return false;
    try {
        const data = await doLogs(pod.ns, pod.name, 500);
        const lines = String(data.logs || "").split(/\r?\n/).filter((l) => l.length > 0);
        const target = S.pods.find((p) => p.id === podId);
        if (target) {
            target.logs = lines.length ? lines : [new Date().toISOString().slice(11, 19) + "  [real cluster] no log lines returned"];
            target.logsFetchedAt = Date.now();
        }
        return true;
    }
    catch (err) {
        const msg = err && err.message ? err.message : String(err);
        toast("Real cluster logs: " + msg, "err");
        return false;
    }
}
