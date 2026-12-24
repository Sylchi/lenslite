import * as yaml from "js-yaml";
import { uid, now, randInt, imageRef, IMAGES, parseCpuRequest, parseMemRequest, validName, clamp, } from "./core";
import { S, save, flushSave, logEvent, normalizeVolPath, volGet, volWrite, volRemoveAll, volList, vfsRead, vfsWrite, vfsDelete, vfsKeys, hydrateClusterState, loadRuntimeFiles, detectHostProfile, seedVfsIfNeeded, makeNode, defaultNodes, defaultStorageClasses, exportBundle, importBundle, resetAllData as resetStoreData, nodeByName, nodeById, deploymentById, serviceById, volumeById, storageClassById, podsOf, runningPodsOf, endpointsFor, nodeInternalIP, nodeCapacity, nodeUsed, usedByDeployment, } from "./store";
import { startClusterAgent, removeClusterNode, shutdownClusterRuntime } from "./cluster-browser";
import { Controller, removePod, restartPod, syncRoutes, bootRuntime, depResources, } from "./controller";
import { pushLog, browserFetch } from "./runtime";
import { toast } from "./toast";
import { ensureAccessDefaults, applyAccessDoc, deleteAccessResource, kubeApi, createServiceAccount, createSecret, createConfigMap, createRole, createClusterRole, createRoleBinding, createClusterRoleBinding, createWebhookConfig, } from "./kubeapi";
import { setFluxHooks } from "./flux";
import { ensureWasiImages, hydrateWasiImages } from "./wasi";
import { initDeviceLayer } from "./devices";
import { getOrCreateIdentity } from "./identity";
import { initTorMesh } from "./tor-mesh";
import { ensureAssistantSeed } from "./assistant";
/* ============================================================
   Cluster mutations: workloads, services, volumes, nodes
   ============================================================ */
function realModeGuard(what) {
    if (S.clusterSource !== "real")
        return false;
    toast("Real cluster is connected — use Apply YAML to " + what + " on the cluster.", "warn");
    return true;
}
export function newClusterIP() {
    return "10.43." + randInt(0, 254) + "." + randInt(1, 254);
}
export function createDeployment(input) {
    if (realModeGuard("create workloads"))
        return null;
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("Name must be DNS-1123: lowercase letters, digits and dashes (max 40).", "err");
        return null;
    }
    if (S.deployments.some((d) => d.ns === ns && d.name === name)) {
        toast('A deployment named "' + name + '" already exists in ' + ns + ".", "err");
        return null;
    }
    const img = IMAGES[input.image] ? input.image : "hello-node";
    if (img === "custom" && !String(input.code || "").trim()) {
        toast("Custom images need a server.js body.", "err");
        return null;
    }
    const cpu = parseCpuRequest(input.cpu);
    const memory = parseMemRequest(input.memory);
    if (!cpu) {
        toast("CPU request must look like 100m or 1.", "err");
        return null;
    }
    if (!memory) {
        toast("Memory request must look like 128Mi or 1Gi.", "err");
        return null;
    }
    const gpu = Math.max(0, parseInt(input.gpu, 10) || 0);
    const mounts = (input.mounts || []).filter((m) => m && (m.claim || m.name)).map((m) => ({
        name: m.name || m.claim,
        claim: m.claim || m.name,
        mountPath: normalizeVolPath(m.mountPath || "/" + (m.claim || m.name)),
    }));
    const dep = {
        id: uid("dep"), name, ns, image: img,
        replicas: Math.max(0, parseInt(input.replicas, 10) || 0),
        port: !IMAGES[img].port ? 0 : clamp(parseInt(input.port, 10) || IMAGES[img].port || 3000, 1, 65535),
        env: input.env || {}, code: input.code || "", createdAt: now(),
        resources: { cpu, memory, gpu }, mounts,
    };
    S.deployments.push(dep);
    const liveDep = S.deployments[S.deployments.length - 1];
    logEvent("Normal", "Scaling", "deployment/" + name, "Created deployment with " + liveDep.replicas + " replica(s) (" + cpu + " CPU, " + memory + " RAM" + (gpu ? ", " + gpu + " GPU" : "") + ")");
    save();
    void Controller.reconcile();
    return liveDep;
}
export function scaleDeployment(id, replicas) {
    const dep = deploymentById(id);
    if (!dep)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) => m.realScaleDeployment(dep, replicas));
        return;
    }
    dep.replicas = Math.max(0, parseInt(String(replicas), 10) || 0);
    logEvent("Normal", "Scaling", "deployment/" + dep.name, "Scaled to " + dep.replicas + " replica(s)");
    toast(dep.name + " scaled to " + dep.replicas + " replica" + (dep.replicas === 1 ? "" : "s"), "ok");
    save();
    void Controller.reconcile();
}
export function deleteDeployment(id) {
    const dep = deploymentById(id);
    if (!dep)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) =>
            m.realDeleteResource("Deployment", dep.ns, dep.name, "Deployment " + dep.name + " deleted")
        ).then((ok) => {
            if (ok && S.detailId === id) {
                S.view = "deployments";
                S.detailId = null;
            }
        });
        return;
    }
    S.deployments = S.deployments.filter((d) => d.id !== id);
    const pods = S.pods.filter((p) => p.depId === id);
    pods.forEach((p) => void removePod(p, "Owner deployment deleted"));
    logEvent("Warning", "Deleted", "deployment/" + dep.name, "Deployment removed from " + dep.ns);
    if (S.detailId === id) {
        S.view = "deployments";
        S.detailId = null;
    }
    save();
    syncRoutes();
    toast("Deployment " + dep.name + " deleted", "ok");
}
export function restartDeployment(id) {
    const dep = deploymentById(id);
    if (!dep)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) => m.realRestartDeployment(dep));
        return;
    }
    const pods = podsOf(dep);
    logEvent("Normal", "Restarted", "deployment/" + dep.name, "Rolling restart of " + pods.length + " pod(s)");
    pods.forEach((p) => void restartPod(p, dep));
    toast("Restarting " + dep.name, "info");
}
export function createService(input) {
    if (realModeGuard("create services"))
        return null;
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("Service name must be DNS-1123.", "err");
        return null;
    }
    if (S.services.some((s) => s.ns === ns && s.name === name)) {
        toast('A service named "' + name + '" already exists in ' + ns + ".", "err");
        return null;
    }
    const dep = deploymentById(input.depId);
    if (!dep) {
        toast("Pick a deployment to route to.", "err");
        return null;
    }
    const svc = {
        id: uid("svc"), name, ns, depId: dep.id, depName: dep.name,
        port: clamp(parseInt(input.port, 10) || 80, 1, 65535),
        targetPort: clamp(parseInt(input.targetPort, 10) || dep.port, 1, 65535),
        type: input.type || "ClusterIP", clusterIP: newClusterIP(), createdAt: now(),
    };
    S.services.push(svc);
    const liveSvc = S.services[S.services.length - 1];
    logEvent("Normal", "Created", "service/" + name, "Routing " + liveSvc.port + " → " + dep.name + ":" + liveSvc.targetPort);
    save();
    syncRoutes();
    toast("Service " + name + " created", "ok");
    return liveSvc;
}
export function deleteService(id) {
    const svc = serviceById(id);
    if (!svc)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) => m.realDeleteResource("Service", svc.ns, svc.name, "Service " + svc.name + " deleted"));
        return;
    }
    S.services = S.services.filter((s) => s.id !== id);
    logEvent("Warning", "Deleted", "service/" + svc.name, "Service removed from " + svc.ns);
    save();
    syncRoutes();
    toast("Service " + svc.name + " deleted", "ok");
}
export function updateDeployment(id, patch) {
    const dep = deploymentById(id);
    if (!dep)
        return;
    Object.assign(dep, patch);
    save();
    void Controller.reconcile();
}
/* ---------- volumes (PersistentVolumeClaims + IndexedDB-backed files) ---------- */
export function createVolume(input) {
    if (realModeGuard("create PersistentVolumeClaims"))
        return null;
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("Volume name must be DNS-1123: lowercase letters, digits and dashes (max 40).", "err");
        return null;
    }
    if (S.volumes.some((v) => v.ns === ns && v.name === name)) {
        toast('A volume named "' + name + '" already exists in ' + ns + ".", "err");
        return null;
    }
    const rawCap = String(input.capacity || "1Gi").trim();
    if (!/^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti)$/.test(rawCap)) {
        toast("Capacity must look like 512Mi, 1Gi or 10Gi.", "err");
        return null;
    }
    const scName = input.storageClass || (S.storageClasses.find((sc) => sc.isDefault) || {}).name || "local-path";
    const sc = S.storageClasses.find((x) => x.name === scName);
    const accessModes = Array.isArray(input.accessModes) && input.accessModes.length ? input.accessModes.slice() : [input.accessMode || "ReadWriteOnce"];
    const vol = {
        id: uid("pvc"), name, ns, capacity: rawCap, storageClass: scName, accessModes,
        status: "Bound", volumeName: "pvc-" + uid("").replace(/^-/, "") + "-" + Math.random().toString(36).slice(2, 6),
        reclaimPolicy: sc ? sc.reclaimPolicy : "Delete", provisioner: sc ? sc.provisioner : "rancher.io/local-path",
        createdAt: now(),
    };
    if (sc && sc.rookManaged) {
        const cephfs = sc.provisioner === "rook-ceph.cephfs.csi.ceph.com";
        vol.ceph = {
            cephPool: sc.cephPool,
            ...(cephfs ? { cephFsPath: "/volumes/csi/csi-vol-" + String(vol.id).replace(/[^a-z0-9]/g, "") } : { cephImage: "csi-vol-" + String(vol.id).replace(/[^a-z0-9]/g, "") }),
        };
    }
    S.volumes.push(vol);
    const liveVol = S.volumes[S.volumes.length - 1];
    logEvent("Normal", "Provisioned", "persistentvolumeclaim/" + name, "Bound to " + liveVol.volumeName + " · " + rawCap + " · " + scName);
    save();
    return liveVol;
}
export function deleteVolume(id) {
    const vol = volumeById(id);
    if (!vol)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) =>
            m.realDeleteResource("PersistentVolumeClaim", vol.ns, vol.name, "PersistentVolumeClaim " + vol.name + " deleted")
        ).then((ok) => {
            if (ok && S.detailId === id) {
                S.view = "volumes";
                S.detailId = null;
            }
        });
        return;
    }
    const sc = (S.storageClasses || []).find((x) => x.name === vol.storageClass);
    const retainRook = !!(sc && sc.rookManaged && sc.reclaimPolicy === "Retain");
    if (!retainRook)
        volRemoveAll(vol.ns, vol.name);
    S.volumes = S.volumes.filter((v) => v.id !== id);
    logEvent("Warning", "Deleted", "persistentvolumeclaim/" + vol.name, retainRook
        ? "PVC removed; Rook CSI reclaimPolicy Retain kept the backing volume data in " + vol.ns
        : "Volume and its IndexedDB data were removed from " + vol.ns);
    if (S.detailId === id) {
        S.view = "volumes";
        S.detailId = null;
    }
    save();
    toast("Volume " + vol.name + " deleted", "ok");
}
/* ---------- storage classes ---------- */
export function createStorageClass(input) {
    if (realModeGuard("create StorageClasses"))
        return null;
    const name = String(input.name || "").trim().toLowerCase();
    if (!/^[a-z0-9]([-a-z0-9.]{0,50}[a-z0-9])?$/.test(name)) {
        toast("StorageClass name must be a valid DNS subdomain.", "err");
        return null;
    }
    if (S.storageClasses.some((sc) => sc.name === name)) {
        toast('A StorageClass named "' + name + '" already exists.', "err");
        return null;
    }
    const provisioner = String(input.provisioner || "").trim();
    if (!provisioner) {
        toast("Provisioner is required (e.g. rancher.io/local-path).", "err");
        return null;
    }
    const sc = {
        id: uid("sc"), name, provisioner,
        reclaimPolicy: input.reclaimPolicy || "Delete",
        volumeBindingMode: input.volumeBindingMode || "WaitForFirstConsumer",
        allowVolumeExpansion: input.allowVolumeExpansion !== false,
        isDefault: !!input.isDefault,
        createdAt: now(),
    };
    if (sc.isDefault)
        S.storageClasses.forEach((s) => { if (s.id !== sc.id)
            s.isDefault = false; });
    S.storageClasses.push(sc);
    logEvent("Normal", "Created", "storageclass/" + name, "StorageClass " + name + " · " + provisioner + " · " + sc.reclaimPolicy + " · " + sc.volumeBindingMode);
    save();
    toast("StorageClass " + name + " created", "ok");
    return sc;
}
export function deleteStorageClass(id) {
    const sc = storageClassById(id);
    if (!sc)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) => m.realDeleteResource("StorageClass", null, sc.name, "StorageClass " + sc.name + " deleted"));
        return true;
    }
    if (S.volumes.some((v) => v.storageClass === sc.name)) {
        toast("StorageClass " + sc.name + " is in use by PersistentVolumeClaims.", "err");
        return false;
    }
    S.storageClasses = S.storageClasses.filter((s) => s.id !== id);
    logEvent("Warning", "Deleted", "storageclass/" + sc.name, "StorageClass removed");
    save();
    toast("StorageClass " + sc.name + " deleted", "ok");
    return true;
}
/* ---------- nodes ---------- */
export function createNode(input) {
    if (realModeGuard("register nodes"))
        return null;
    const name = String(input.name || "").trim().toLowerCase();
    if (!/^[a-z0-9]([-a-z0-9.]{0,50}[a-z0-9])?$/.test(name)) {
        toast("Node name must be a valid DNS hostname.", "err");
        return null;
    }
    if (nodeByName(name)) {
        toast('A node named "' + name + '" already exists.', "err");
        return null;
    }
    const cpuCores = parseInt(input.cpuCores, 10);
    const memGi = parseInt(input.memGi, 10);
    const storageGi = parseInt(input.storageGi, 10);
    const gpuCount = parseInt(input.gpuCount, 10) || 0;
    const ip = String(input.internalIP || "").trim();
    if (!(cpuCores >= 1) || !(memGi >= 1) || !(storageGi >= 1)) {
        toast("CPU cores, memory (GiB) and storage (GiB) must be positive integers.", "err");
        return null;
    }
    if (gpuCount < 0) {
        toast("GPU count cannot be negative.", "err");
        return null;
    }
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
        toast("Internal IP must be an IPv4 address (e.g. 10.42.0.30).", "err");
        return null;
    }
    if (S.nodes.some((n) => nodeInternalIP(n) === ip)) {
        toast("Another node already uses InternalIP " + ip + ".", "err");
        return null;
    }
    const netVals = S.nodes.map((n) => n.podNet || 0);
    const podNet = Math.max(0, ...netVals) + 1;
    const node = makeNode({
        name, roles: ["worker"], cpuCores, memGi, storageGi,
        gpuCount, gpuModel: gpuCount ? (String(input.gpuModel || "").trim() || "NVIDIA A10G") : "",
        os: String(input.os || "linux").trim() || "linux", arch: String(input.arch || "amd64").trim() || "amd64",
        internalIP: ip, zone: String(input.zone || "us-east-1d").trim() || "us-east-1d",
        storageType: String(input.storageType || "nvme").trim() || "nvme",
        podNet, createdAt: now(),
    });
    S.nodes.push(node);
    logEvent("Normal", "NodeReady", "node/" + name, "Node " + name + " joined the cluster · " + cpuCores + " CPU · " + memGi + "Gi RAM · " + storageGi + "Gi storage" + (gpuCount ? " · " + gpuCount + "× " + node.labels["lenslite.io/gpu-model"] : ""));
    save();
    void Controller.reconcile();
    return node;
}
export function deleteNode(id) {
    const node = nodeById(id);
    if (!node)
        return;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) =>
            m.realDeleteResource("Node", null, node.name, "Node " + node.name + " deleted")
        ).then((ok) => {
            if (ok && S.detailId === id) {
                S.view = "nodes";
                S.detailId = null;
            }
        });
        return;
    }
    if (node.managedBy === "cluster-agent") {
        void removeClusterNode(id).then((res) => {
            if (res && res.removed)
                toast("Node " + node.name + " removed from the cluster", "ok");
        }).catch((err) => {
            toast("Could not remove " + node.name + ": " + (err && err.message ? err.message : String(err)), "err");
        });
        return;
    }
    S.nodes = S.nodes.filter((n) => n.id !== id);
    logEvent("Warning", "Deleted", "node/" + node.name, "Node " + node.name + " removed — its pods will be rescheduled");
    if (S.detailId === id) {
        S.view = "nodes";
        S.detailId = null;
    }
    save();
    void Controller.reconcile();
}
export function setNodeSchedulable(idOrName, schedulable) {
    const node = nodeById(idOrName) || nodeByName(idOrName);
    if (!node)
        return false;
    if (S.clusterSource === "real") {
        void import("./real-cluster").then((m) => m.realSetNodeSchedulable(node, schedulable));
        return true;
    }
    node.unschedulable = !schedulable;
    logEvent("Normal", schedulable ? "Uncordoned" : "Cordoned", "node/" + node.name, schedulable ? "Node " + node.name + " is schedulable again" : "Node " + node.name + " marked unschedulable — no new pods will be scheduled");
    save();
    return true;
}
export async function drainNode(idOrName) {
    const node = nodeById(idOrName) || nodeByName(idOrName);
    if (!node)
        return;
    if (S.clusterSource === "real") {
        const rc = await import("./real-cluster");
        const evicting = S.pods.filter((p) => p.nodeName === node.name && p.status !== "Terminating");
        await rc.realSetNodeSchedulable(node, false);
        for (const p of evicting)
            await rc.realDeleteResource("Pod", p.ns, p.name);
        toast("Drained " + node.name + " (" + evicting.length + " pod" + (evicting.length === 1 ? "" : "s") + " deleted)", "ok");
        return;
    }
    node.unschedulable = true;
    const pods = S.pods.filter((p) => p.nodeName === node.name && p.status !== "Terminating");
    logEvent("Normal", "Draining", "node/" + node.name, "Draining " + pods.length + " pod(s) from " + node.name);
    for (const p of pods) {
        await removePod(p, "Evicted by node drain");
    }
    save();
    void Controller.reconcile();
    toast("Drained " + node.name + " (" + pods.length + " pod" + (pods.length === 1 ? "" : "s") + " evicted)", "ok");
}
/* ---------- manifests ---------- */
export function mountArrays(mounts) {
    const list = mounts || [];
    return {
        volumeMounts: list.map((m) => ({ name: m.name || m.claim, mountPath: m.mountPath || "/" + (m.claim || m.name) })),
        volumes: list.map((m) => ({ name: m.name || m.claim, persistentVolumeClaim: { claimName: m.claim || m.name } })),
    };
}
export function deploymentManifest(dep) {
    const res = dep.resources || { cpu: "100m", memory: "128Mi", gpu: 0 };
    const gpu = parseInt(res.gpu, 10) || 0;
    const req = { cpu: res.cpu || "100m", memory: res.memory || "128Mi" };
    if (gpu)
        req["nvidia.com/gpu"] = String(gpu);
    const container = {
        name: dep.name,
        image: imageRef(dep),
        ports: [{ containerPort: dep.port, protocol: "TCP" }],
        env: Object.keys(dep.env || {}).map((k) => ({ name: k, value: String(dep.env[k]) })),
        resources: { requests: { ...req }, limits: { ...req } },
    };
    const podSpec = { containers: [container], restartPolicy: "Always" };
    const ma = mountArrays(dep.mounts);
    if (ma.volumeMounts.length) {
        container.volumeMounts = ma.volumeMounts;
        podSpec.volumes = ma.volumes;
    }
    return {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: dep.name, namespace: dep.ns, labels: { app: dep.name }, creationTimestamp: new Date(dep.createdAt || now()).toISOString() },
        spec: {
            replicas: dep.replicas,
            revisionHistoryLimit: 10,
            progressDeadlineSeconds: 600,
            selector: { matchLabels: { app: dep.name } },
            strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: "25%", maxSurge: "25%" } },
            template: { metadata: { labels: { app: dep.name } }, spec: podSpec },
        },
        status: {
            replicas: runningPodsOf(dep).length, readyReplicas: runningPodsOf(dep).length, availableReplicas: runningPodsOf(dep).length,
            updatedReplicas: dep.replicas, observedGeneration: 1,
        },
    };
}
export function serviceManifest(svc) {
    return {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: svc.name, namespace: svc.ns, labels: { app: svc.depName }, creationTimestamp: new Date(svc.createdAt || now()).toISOString() },
        spec: {
            type: svc.type, clusterIP: svc.clusterIP, clusterIPs: [svc.clusterIP], ipFamilies: ["IPv4"], ipFamilyPolicy: "SingleStack",
            internalTrafficPolicy: "Cluster", sessionAffinity: "None",
            selector: { app: svc.depName },
            ports: [{ port: svc.port, targetPort: svc.targetPort, protocol: "TCP" }],
        },
        status: { loadBalancer: {} },
    };
}
export function volumeManifest(vol) {
    return {
        apiVersion: "v1", kind: "PersistentVolumeClaim",
        metadata: {
            name: vol.name, namespace: vol.ns, creationTimestamp: new Date(vol.createdAt || now()).toISOString(),
            labels: { app: vol.name },
            annotations: { "volume.beta.kubernetes.io/storage-provisioner": vol.provisioner || "rancher.io/local-path", "volume.kubernetes.io/storage-provisioner": vol.provisioner || "rancher.io/local-path" },
            finalizers: ["kubernetes.io/pvc-protection"],
        },
        spec: {
            accessModes: vol.accessModes || ["ReadWriteOnce"],
            resources: { requests: { storage: vol.capacity || "1Gi" } },
            storageClassName: vol.storageClass || "local-path",
            volumeMode: "Filesystem",
            volumeName: vol.volumeName || "",
        },
        status: { phase: vol.status || "Bound", accessModes: vol.accessModes || ["ReadWriteOnce"], capacity: { storage: vol.capacity || "1Gi" } },
    };
}
export function storageClassManifest(sc) {
    const meta = { name: sc.name, creationTimestamp: new Date(sc.createdAt || now()).toISOString() };
    if (sc.isDefault)
        meta.annotations = { "storageclass.kubernetes.io/is-default-class": "true" };
    return {
        apiVersion: "storage.k8s.io/v1", kind: "StorageClass", metadata: meta,
        provisioner: sc.provisioner, reclaimPolicy: sc.reclaimPolicy, volumeBindingMode: sc.volumeBindingMode,
        allowVolumeExpansion: !!sc.allowVolumeExpansion,
    };
}
export function nodeManifestFor(node) {
    return {
        apiVersion: "v1", kind: "Node",
        metadata: { name: node.name, uid: node.id, creationTimestamp: new Date(node.createdAt || now()).toISOString(), labels: node.labels || {}, annotations: { "node.alpha.kubernetes.io/ttl": "0", "volumes.kubernetes.io/controller-managed-attach-detach": "true" } },
        spec: { podCIDR: "10.42." + (node.podNet || 0) + ".0/24", podCIDRs: ["10.42." + (node.podNet || 0) + ".0/24"], taints: node.taints || [], unschedulable: !!node.unschedulable },
        status: {
            capacity: node.capacity, allocatable: node.allocatable, conditions: node.conditions, addresses: node.addresses,
            nodeInfo: node.nodeInfo, images: [], daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
        },
    };
}
export function toYaml(obj) {
    return yaml.dump(obj, { lineWidth: 100, noRefs: true, sortKeys: false });
}
export function parseYaml(text) {
    return yaml.loadAll(text).filter(Boolean);
}
export function defaultDeployYaml(ns) {
    return (toYaml({
        apiVersion: "apps/v1", kind: "Deployment",
        metadata: { name: "demo", namespace: ns },
        spec: {
            replicas: 2,
            selector: { matchLabels: { app: "demo" } },
            template: {
                metadata: { labels: { app: "demo" } },
                spec: {
                    containers: [{
                            name: "demo", image: "lens/hello-node:latest",
                            ports: [{ containerPort: 3000 }],
                            env: [{ name: "GREETING", value: "hi" }],
                        }],
                },
            },
        },
    }) +
        "---\n" +
        toYaml({
            apiVersion: "v1", kind: "Service",
            metadata: { name: "demo", namespace: ns },
            spec: { type: "ClusterIP", selector: { app: "demo" }, ports: [{ port: 80, targetPort: 3000 }] },
        }));
}
export async function applyYaml(text, report, opts) {
    if (S.clusterSource === "real" && !(opts && opts.local)) {
        const rc = await import("./real-cluster");
        return await rc.realApplyYaml(text, report);
    }
    const say = (kind, message) => {
        if (report) {
            report.messages.push({ kind, msg: message });
            return;
        }
        toast(message, kind === "warn" ? "warn" : kind);
    };
    const note = (kind, name, action) => {
        if (report)
            report.results.push({ kind, name, action });
    };
    let docs;
    try {
        docs = parseYaml(text);
    }
    catch (e) {
        say("err", "YAML parse error: " + (e && e.message ? e.message : String(e)));
        return false;
    }
    if (!docs.length) {
        say("warn", "Nothing to apply — the document is empty.");
        return false;
    }
    let applied = 0;
    const toRestart = [];
    const defaultNs = (opts && opts.defaultNs) || S.ns;
    const kindRank = (d) => {
        const k = String(d.kind || "").toLowerCase();
        if (k === "gatewayclass" || k === "cephcluster" || k === "ciliumnetworkpolicy" || k === "ciliumegressgatewaypolicy")
            return 0;
        if (k === "gitrepository" || k === "ocirepository" || k === "helmrepository" || k === "helmchart" || k === "kustomization" || k === "helmrelease")
            return 0;
        if (k === "gateway" || k === "cephblockpool" || k === "cephfilesystem" || k === "persistentvolumeclaim" || k === "pvc")
            return 1;
        if (k === "httproute" || k === "grpcroute" || k === "fcmingress" || k === "certificate" || k === "issuer" || k === "clusterissuer")
            return 2;
        if (k === "deployment")
            return 3;
        if (k === "service")
            return 4;
        if (k === "storageclass")
            return 5;
        return 6;
    };
    const ordered = docs.map((d, i) => ({ d, i })).sort((a, b) => kindRank(a.d) - kindRank(b.d) || a.i - b.i).map((x) => x.d);
    for (const doc of ordered) {
        const kind = String(doc.kind || "").toLowerCase();
        const meta = doc.metadata || {};
        const name = String(meta.name || "").trim().toLowerCase();
        const ns = meta.namespace || defaultNs;
        if (!name) {
            say("err", "Every document needs metadata.name.");
            continue;
        }
        if (kind === "deployment") {
            const spec = doc.spec || {};
            const podSpec = ((spec.template || {}).spec) || {};
            const container = (podSpec.containers || [])[0] || {};
            const rawImage = String(container.image || "lens/hello-node:latest");
            const imageName = rawImage.split("/").pop().split(":")[0];
            const image = IMAGES[imageName] ? imageName : "hello-node";
            const env = {};
            (container.env || []).forEach((e) => { if (e && e.name)
                env[e.name] = String(e.value ?? ""); });
            const resIn = (container.resources && (container.resources.requests || container.resources.limits)) || {};
            const rawRep = spec.replicas == null ? 1 : spec.replicas;
            const replicas = Math.max(0, parseInt(rawRep, 10) || 0);
            const cpu = parseCpuRequest(resIn.cpu || "100m") || "100m";
            const memory = parseMemRequest(resIn.memory || "128Mi") || "128Mi";
            const gpu = Math.max(0, parseInt(resIn["nvidia.com/gpu"] || 0, 10) || 0);
            const claimByVol = {};
            (podSpec.volumes || []).forEach((v) => { if (v && v.name && v.persistentVolumeClaim)
                claimByVol[v.name] = v.persistentVolumeClaim.claimName || v.name; });
            const mounts = (container.volumeMounts || []).map((vm) => ({ name: vm.name, claim: claimByVol[vm.name] || vm.name, mountPath: normalizeVolPath(vm.mountPath || "/" + vm.name) }));
            const existing = S.deployments.find((d) => d.ns === ns && d.name === name);
            const patch = {
                image, replicas,
                port: clamp(parseInt((((container.ports || [])[0] || {}).containerPort), 10) || IMAGES[image].port || 3000, 1, 65535),
                env, resources: { cpu, memory, gpu }, mounts,
            };
            if (existing) {
                const changed = existing.image !== patch.image || existing.port !== patch.port || existing.replicas !== patch.replicas ||
                    JSON.stringify(existing.env || {}) !== JSON.stringify(patch.env) || JSON.stringify(existing.mounts || []) !== JSON.stringify(patch.mounts) ||
                    JSON.stringify(existing.resources || {}) !== JSON.stringify(patch.resources);
                Object.assign(existing, patch);
                logEvent("Normal", "Configured", "deployment/" + name, "Applied manifest");
                if (changed)
                    toRestart.push(existing.id);
                note("deployment", name, changed ? "configured" : "unchanged");
            }
            else {
                S.deployments.push(Object.assign({ id: uid("dep"), name, ns, code: "", createdAt: now() }, patch));
                logEvent("Normal", "Created", "deployment/" + name, "Applied manifest");
                note("deployment", name, "created");
            }
            applied++;
        }
        else if (kind === "service") {
            const spec = doc.spec || {};
            const selector = spec.selector || {};
            const dep = S.deployments.find((d) => d.ns === ns && d.name === (selector.app || selector.deployment)) ||
                S.deployments.find((d) => d.ns === ns && d.name === name);
            if (!dep) {
                say("err", "Service " + name + " has no matching deployment in " + ns + ".");
                continue;
            }
            const existing = S.services.find((s) => s.ns === ns && s.name === name);
            const portSpec = (spec.ports || [])[0] || {};
            const patch = {
                depId: dep.id, depName: dep.name, type: spec.type || "ClusterIP",
                port: clamp(parseInt(portSpec.port, 10) || 80, 1, 65535),
                targetPort: clamp(parseInt(portSpec.targetPort, 10) || dep.port, 1, 65535),
            };
            if (existing) {
                Object.assign(existing, patch);
                note("service", name, "configured");
            }
            else {
                S.services.push(Object.assign({ id: uid("svc"), name, ns, clusterIP: spec.clusterIP || newClusterIP(), createdAt: now() }, patch));
                note("service", name, "created");
            }
            logEvent("Normal", existing ? "Configured" : "Created", "service/" + name, "Applied manifest");
            applied++;
        }
        else if (kind === "persistentvolumeclaim" || kind === "pvc") {
            const spec = doc.spec || {};
            const capacity = (spec.resources && spec.resources.requests && spec.resources.requests.storage) || "1Gi";
            const existing = S.volumes.find((v) => v.ns === ns && v.name === name);
            if (existing) {
                const before = existing.capacity + "|" + existing.storageClass + "|" + (existing.accessModes || []).join(",");
                existing.capacity = String(capacity);
                if (spec.storageClassName)
                    existing.storageClass = String(spec.storageClassName);
                if (Array.isArray(spec.accessModes) && spec.accessModes.length)
                    existing.accessModes = spec.accessModes.slice();
                const after = existing.capacity + "|" + existing.storageClass + "|" + (existing.accessModes || []).join(",");
                note("persistentvolumeclaim", name, before === after ? "unchanged" : "configured");
                logEvent("Normal", "Configured", "persistentvolumeclaim/" + name, "Applied manifest");
            }
            else {
                const vol = createVolume({ name, ns, capacity: String(capacity), storageClass: spec.storageClassName || undefined, accessModes: spec.accessModes });
                if (!vol) {
                    say("err", "PersistentVolumeClaim " + name + " could not be created.");
                    continue;
                }
                note("persistentvolumeclaim", name, "created");
            }
            applied++;
        }
        else if (kind === "storageclass") {
            const existing = S.storageClasses.find((sc) => sc.name === name);
            const patch = {
                name, provisioner: doc.provisioner || "rancher.io/local-path", reclaimPolicy: doc.reclaimPolicy || "Delete",
                volumeBindingMode: doc.volumeBindingMode || "WaitForFirstConsumer", allowVolumeExpansion: !!doc.allowVolumeExpansion,
                isDefault: !!((meta.annotations || {})["storageclass.kubernetes.io/is-default-class"] === "true"),
            };
            if (existing)
                Object.assign(existing, patch);
            else
                S.storageClasses.push(Object.assign({ id: uid("sc"), createdAt: now() }, patch));
            if (patch.isDefault)
                S.storageClasses.forEach((s) => { if (s.name !== name)
                    s.isDefault = false; });
            note("storageclass.storage.k8s.io", name, existing ? "configured" : "created");
            logEvent("Normal", existing ? "Configured" : "Created", "storageclass/" + name, "Applied manifest");
            applied++;
        }
        else {
            const handled = applyAccessDoc(doc, defaultNs);
            if (handled.handled && !handled.error) {
                note(handled.kind || kind, handled.name || name, handled.action || "configured");
                if (handled.action !== "unchanged") {
                    logEvent("Normal", handled.action === "created" ? "Created" : "Configured", (handled.kind || kind) + "/" + (handled.name || name), "Applied manifest", ns);
                }
                applied++;
            }
            else if (handled.handled && handled.error) {
                say("err", 'Could not apply ' + kind + "/" + name + ": " + handled.error);
            }
            else {
                say("warn", 'Unsupported kind "' + (doc.kind || "?") + '" — supported: Deployment, Service, PersistentVolumeClaim, StorageClass, ServiceAccount, Secret, ConfigMap, Role, ClusterRole, RoleBinding, ClusterRoleBinding, ValidatingWebhookConfiguration, MutatingWebhookConfiguration, Issuer, ClusterIssuer, Certificate, GatewayClass, Gateway, HTTPRoute, GRPCRoute, CiliumNetworkPolicy, CiliumEgressGatewayPolicy, CephCluster, CephBlockPool, CephFilesystem, FcmIngress, GitRepository, OCIRepository, HelmRepository, HelmChart, Kustomization, HelmRelease.');
            }
        }
    }
    if (applied) {
        save();
        toRestart.forEach((id) => {
            const dep = deploymentById(id);
            if (dep)
                podsOf(dep).forEach((p) => void restartPod(p, dep));
        });
        void Controller.reconcile();
        syncRoutes();
        say("ok", "Applied " + applied + " resource" + (applied === 1 ? "" : "s"));
    }
    return applied > 0;
}
export function deploySample() {
    if (realModeGuard("deploy the sample stack"))
        return;
    const web = createDeployment({ name: "web", ns: S.ns, image: "static-site", replicas: 2, port: 3000, env: { GREETING: "hello from the mesh" }, resources: { cpu: "100m", memory: "128Mi", gpu: 0 } });
    const api = createDeployment({ name: "api", ns: S.ns, image: "api-node", replicas: 1, port: 3000, env: { LOG_LEVEL: "info" }, resources: { cpu: "150m", memory: "192Mi", gpu: 0 } });
    createDeployment({ name: "worker", ns: S.ns, image: "worker", replicas: 1, port: 3000, resources: { cpu: "50m", memory: "96Mi", gpu: 0 } });
    if (web)
        createService({ name: "web", ns: S.ns, depId: web.id, port: 80, targetPort: 3000 });
    if (api)
        createService({ name: "api", ns: S.ns, depId: api.id, port: 80, targetPort: 3000 });
    toast("Sample stack applied: web ×2, api, worker", "ok");
}
export async function seedCluster() {
    S.nodes = defaultNodes(S.host);
    S.storageClasses = defaultStorageClasses();
    const web = createDeployment({ name: "web", ns: "default", image: "static-site", replicas: 2, port: 3000, env: { GREETING: "hello from the mesh" }, resources: { cpu: "100m", memory: "128Mi", gpu: 0 } });
    const api = createDeployment({ name: "api", ns: "default", image: "api-node", replicas: 1, port: 3000, env: { LOG_LEVEL: "info" }, resources: { cpu: "150m", memory: "192Mi", gpu: 0 } });
    const vol = createVolume({ name: "web-content", ns: "default", capacity: "1Gi", storageClass: "local-path", accessModes: ["ReadWriteOnce"] });
    if (vol) {
        volWrite("default", "web-content", "/index.html", '<!doctype html>\n<html><head><meta charset="utf-8"><title>Northwind · from a volume</title>\n<style>body{font:15px/1.6 system-ui,sans-serif;background:#0b1220;color:#e2e8f0;margin:0;padding:48px}h1{font-size:30px;margin:0 0 10px}code{background:#1e293b;padding:2px 6px;border-radius:4px}.card{max-width:620px;background:#111827;border:1px solid #1f2937;border-radius:12px;padding:22px}</style></head>\n<body><div class="card"><h1>Served from <code>web-content</code></h1><p>This page lives in an IndexedDB-backed PersistentVolumeClaim mounted at <code>/data</code> in every web pod. Edit it in Storage → Volumes, or from the terminal with <code>cat /volumes/default/web-content/index.html</code>.</p></div></body></html>\n');
        volWrite("default", "web-content", "/config.json", JSON.stringify({ site: "northwind", theme: "dark", replicasServed: 2, persisted: "IndexedDB" }, null, 2) + "\n");
        volWrite("default", "web-content", "/assets/readme.txt", 'Volumes survive page reloads and are writable from kubectl shells.\nTry: echo "hello" > /volumes/default/web-content/hello.txt\n');
        if (web)
            web.mounts = [{ name: "web-content", claim: "web-content", mountPath: "/data" }];
    }
    if (web)
        createService({ name: "web", ns: "default", depId: web.id, port: 80, targetPort: 3000 });
    if (api)
        createService({ name: "api", ns: "default", depId: api.id, port: 80, targetPort: 3000 });
    S.events = [];
    logEvent("Normal", "Bootstrapped", "cluster/lenslite-local", "Seeded default namespace with web + api, 3 nodes and a PersistentVolumeClaim");
}
/* ============================================================
   State snapshot consumed by kube-core
   ============================================================ */
export function stateSnapshot() {
    const ctl = S.nodes.find((n) => (n.roles || []).indexOf("control-plane") >= 0) || S.nodes[0];
    const nodes = S.nodes.map((n) => {
        const cap = nodeCapacity(n);
        const used = nodeUsed(n.name);
        const base = typeof n.toJSON === "function" ? JSON.parse(JSON.stringify(n)) : n;
        return {
            ...base,
            uid: n.id,
            podCIDR: "10.42." + (n.podNet || 0) + ".0/24",
            createdAt: n.createdAt,
            usage: {
                cpuMilli: used.cpu,
                memBytes: used.mem,
                cpuPct: cap.cpu ? (used.cpu / cap.cpu) * 100 : 0,
                memPct: cap.mem ? (used.mem / cap.mem) * 100 : 0,
                pods: used.pods,
            },
        };
    });
    return {
        v: 2, ts: now(), ns: S.ns, namespaces: S.namespaces.slice(), mode: "browser",
        namespaceMeta: S.namespaceMeta || {},
        cluster: "lenslite-local", meshUrl: S.meshUrl || null, nodeName: ctl ? ctl.name : "lens-control-1",
        deployments: S.deployments.map((d) => ({
            id: d.id, name: d.name, ns: d.ns, image: d.image, imageRef: imageRef(d), replicas: d.replicas,
            ready: runningPodsOf(d).length, port: d.port, env: d.env || {}, resources: d.resources || {}, mounts: d.mounts || [],
            createdAt: d.createdAt,
        })),
        pods: S.pods.map((p) => {
            const dep = deploymentById(p.depId);
            const r = depResources(dep || {});
            return {
                id: p.id, name: p.name, ns: p.ns, depId: p.depId, depName: dep ? dep.name : "",
                image: p.image, imageRef: "lens/" + p.image + ":latest", status: p.status, ready: !!p.ready,
                restarts: p.restarts || 0, createdAt: p.createdAt, startedAt: p.startedAt || p.createdAt,
                port: p.port, url: p.url || null, ip: p.ip || null, nodeName: p.nodeName || null, hostIP: p.hostIP || null,
                mounts: p.mounts || (dep && dep.mounts) || [],
                cpuMilli: Math.round(p.cpu || 0), memBytes: Math.round(p.mem || 0),
                resources: {
                    cpu: (dep && dep.resources && dep.resources.cpu) || "100m",
                    memory: (dep && dep.resources && dep.resources.memory) || "128Mi",
                    cpuPct: 0, memPct: 0,
                },
            };
        }),
        services: S.services.map((s) => ({
            id: s.id, name: s.name, ns: s.ns, depId: s.depId, depName: s.depName, port: s.port,
            targetPort: s.targetPort, type: s.type, clusterIP: s.clusterIP, createdAt: s.createdAt,
            endpoints: endpointsFor(s).map((e) => ({ pod: e.pod.name, port: e.port })),
        })),
        events: S.events.slice(),
        images: Object.keys(IMAGES).map((id) => ({ id, port: IMAGES[id].port || 0, label: IMAGES[id].label, wasi: !!IMAGES[id].wasi })),
        files: vfsKeys().filter((k) => k.startsWith("/work/")).map((k) => k.slice(6)),
        nodes,
        pvcs: S.volumes.map((v) => ({
            ...v, uid: v.id, depName: v.name,
            usedBy: usedByDeployment(v).map((d) => d.name),
            mounts: S.deployments.filter((d) => d.ns === v.ns && (d.mounts || []).some((m) => (m.claim || m.name) === v.name))
                .flatMap((d) => (d.mounts || []).filter((m) => (m.claim || m.name) === v.name).map((m) => ({ mountPath: m.mountPath || "/" + v.name, deployment: d.name }))),
        })),
        pvs: S.volumes.map((v) => ({
            name: v.volumeName, uid: v.volumeName, capacity: v.capacity, accessModes: v.accessModes || ["ReadWriteOnce"],
            reclaimPolicy: v.reclaimPolicy || "Delete", status: v.status || "Bound", claimName: v.name, claimNs: v.ns,
            storageClass: v.storageClass, provisioner: v.provisioner, createdAt: v.createdAt,
        })),
        storageClasses: S.storageClasses.map((sc) => ({ ...sc })),
        serviceAccounts: (S.serviceAccounts || []).map((sa) => ({ ...sa, secrets: (sa.secrets || []).slice() })),
        secrets: (S.secrets || []).map((sec) => ({ ...sec, data: { ...(sec.data || {}) }, annotations: { ...(sec.annotations || {}) } })),
        configMaps: (S.configMaps || []).map((cm) => ({ ...cm, data: { ...(cm.data || {}) } })),
        clusterRoles: JSON.parse(JSON.stringify(S.clusterRoles || [])),
        roles: JSON.parse(JSON.stringify(S.roles || [])),
        clusterRoleBindings: JSON.parse(JSON.stringify(S.clusterRoleBindings || [])),
        roleBindings: JSON.parse(JSON.stringify(S.roleBindings || [])),
        validatingWebhooks: JSON.parse(JSON.stringify(S.validatingWebhooks || [])),
        mutatingWebhooks: JSON.parse(JSON.stringify(S.mutatingWebhooks || [])),
        certificates: JSON.parse(JSON.stringify(S.certificates || [])),
        certificateRequests: JSON.parse(JSON.stringify(S.certificateRequests || [])),
        issuers: JSON.parse(JSON.stringify(S.issuers || [])),
        clusterIssuers: JSON.parse(JSON.stringify(S.clusterIssuers || [])),
        gatewayClasses: JSON.parse(JSON.stringify(S.gatewayClasses || [])),
        gateways: JSON.parse(JSON.stringify(S.gateways || [])),
        httpRoutes: JSON.parse(JSON.stringify(S.httpRoutes || [])),
        grpcRoutes: JSON.parse(JSON.stringify(S.grpcRoutes || [])),
        ciliumNetworkPolicies: JSON.parse(JSON.stringify(S.ciliumNetworkPolicies || [])),
        ciliumEgressGatewayPolicies: JSON.parse(JSON.stringify(S.ciliumEgressGatewayPolicies || [])),
        cephClusters: JSON.parse(JSON.stringify(S.cephClusters || [])),
        cephBlockPools: JSON.parse(JSON.stringify(S.cephBlockPools || [])),
        cephFilesystems: JSON.parse(JSON.stringify(S.cephFilesystems || [])),
        fcmIngresses: JSON.parse(JSON.stringify(S.fcmIngresses || [])),
        gitRepositories: JSON.parse(JSON.stringify(S.gitRepositories || [])),
        ociRepositories: JSON.parse(JSON.stringify(S.ociRepositories || [])),
        helmRepositories: JSON.parse(JSON.stringify(S.helmRepositories || [])),
        helmCharts: JSON.parse(JSON.stringify(S.helmCharts || [])),
        kustomizations: JSON.parse(JSON.stringify(S.kustomizations || [])),
        helmReleases: JSON.parse(JSON.stringify(S.helmReleases || [])),
        network: JSON.parse(JSON.stringify(S.network || { egressRelay: "" })),
        apiAudit: JSON.parse(JSON.stringify((S.apiAudit || []).slice(0, 200))),
        wasiImages: JSON.parse(JSON.stringify(S.wasiImages || [])),
        device: S.device ? { ...S.device } : null,
        devices: JSON.parse(JSON.stringify(S.devices || [])),
        host: S.host || {},
    };
}
/* ============================================================
   Control ops executed on behalf of the terminal
   ============================================================ */
export async function executeCtl(op, p = {}) {
    p = p || {};
    const ns = p.ns || S.ns;
    const findDep = () => S.deployments.find((d) => d.ns === ns && d.name === p.name);
    switch (op) {
        case "apply": {
            const report = { messages: [], results: [] };
            await applyYaml(String(p.yaml || ""), report, { defaultNs: p.ns || null });
            return { ok: report.results.length > 0, messages: report.messages, results: report.results };
        }
        case "scale": {
            const dep = findDep();
            if (!dep)
                return { ok: false, message: 'Error from server (NotFound): deployments.apps "' + p.name + '" not found' };
            scaleDeployment(dep.id, p.replicas);
            return { ok: true };
        }
        case "delete": {
            if (p.kind === "deployment") {
                const dep = findDep();
                if (!dep)
                    return { ok: false, message: 'Error from server (NotFound): deployments.apps "' + p.name + '" not found' };
                deleteDeployment(dep.id);
                return { ok: true };
            }
            if (p.kind === "service") {
                const svc = S.services.find((s) => s.ns === ns && s.name === p.name);
                if (!svc)
                    return { ok: false, message: 'Error from server (NotFound): services "' + p.name + '" not found' };
                deleteService(svc.id);
                return { ok: true };
            }
            if (p.kind === "pod") {
                const pod = S.pods.find((x) => x.ns === ns && x.name === p.name && x.status !== "Terminating");
                if (!pod)
                    return { ok: false, message: 'Error from server (NotFound): pods "' + p.name + '" not found' };
                await removePod(pod, "Pod deleted");
                return { ok: true };
            }
            if (p.kind === "pvc") {
                const vol = S.volumes.find((v) => v.ns === ns && v.name === p.name);
                if (!vol)
                    return { ok: false, message: 'Error from server (NotFound): persistentvolumeclaims "' + p.name + '" not found' };
                deleteVolume(vol.id);
                return { ok: true };
            }
            if (p.kind === "node") {
                const node = nodeByName(p.name);
                if (!node)
                    return { ok: false, message: 'Error from server (NotFound): nodes "' + p.name + '" not found' };
                deleteNode(node.id);
                return { ok: true };
            }
            if (p.kind === "storageclass") {
                const sc = S.storageClasses.find((x) => x.name === p.name);
                if (!sc)
                    return { ok: false, message: 'Error from server (NotFound): storageclasses.storage.k8s.io "' + p.name + '" not found' };
                const ok = deleteStorageClass(sc.id);
                return ok === false ? { ok: false, message: "StorageClass " + p.name + " is in use by PersistentVolumeClaims" } : { ok: true };
            }
            if (p.kind === "certificate") {
                const cert = S.certificates.find((x) => x.ns === ns && x.name === p.name);
                if (!cert)
                    return { ok: false, message: 'Error from server (NotFound): certificates.cert-manager.io "' + p.name + '" not found' };
                S.certificates = S.certificates.filter((x) => x !== cert);
                S.certificateRequests = S.certificateRequests.filter((r) => !(r.ns === ns && r.ownerName === cert.name));
                S.secrets = S.secrets.filter((sec) => !(sec.ns === ns && (sec.annotations || {})["cert-manager.io/certificate-name"] === cert.name && (sec.ownerReferences || []).some((o) => o.kind === "Certificate" && o.name === cert.name)));
                save();
                return { ok: true };
            }
            if (p.kind === "certificaterequest") {
                const req = S.certificateRequests.find((x) => x.ns === ns && x.name === p.name);
                if (!req)
                    return { ok: false, message: 'Error from server (NotFound): certificaterequests.cert-manager.io "' + p.name + '" not found' };
                S.certificateRequests = S.certificateRequests.filter((x) => x !== req);
                save();
                return { ok: true };
            }
            if (p.kind === "issuer") {
                const issuer = S.issuers.find((x) => x.ns === ns && x.name === p.name);
                if (!issuer)
                    return { ok: false, message: 'Error from server (NotFound): issuers.cert-manager.io "' + p.name + '" not found' };
                S.issuers = S.issuers.filter((x) => x !== issuer);
                save();
                return { ok: true };
            }
            if (p.kind === "clusterissuer") {
                const issuer = S.clusterIssuers.find((x) => x.name === p.name);
                if (!issuer)
                    return { ok: false, message: 'Error from server (NotFound): clusterissuers.cert-manager.io "' + p.name + '" not found' };
                S.clusterIssuers = S.clusterIssuers.filter((x) => x !== issuer);
                save();
                return { ok: true };
            }
            const accessDelete = {
                serviceaccount: { kind: "serviceaccount", ns }, secret: { kind: "secret", ns }, configmap: { kind: "configmap", ns },
                role: { kind: "role", ns }, rolebinding: { kind: "rolebinding", ns },
                clusterrole: { kind: "clusterrole", ns: null }, clusterrolebinding: { kind: "clusterrolebinding", ns: null },
                validatingwebhookconfiguration: { kind: "validatingwebhookconfiguration", ns: null },
                mutatingwebhookconfiguration: { kind: "mutatingwebhookconfiguration", ns: null },
            };
            if (p.kind && accessDelete[p.kind]) {
                const ad = accessDelete[p.kind];
                if (deleteAccessResource(ad.kind, ad.ns, p.name))
                    return { ok: true };
                return { ok: false, message: 'Error from server (NotFound): ' + p.kind + 's "' + p.name + '" not found' };
            }
            return { ok: false, message: "error: unsupported resource kind for delete" };
        }
        case "kube-api": {
            return await kubeApi(p.req || p);
        }
        case "create-sa": {
            if (S.serviceAccounts.some((x) => x.ns === ns && x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): serviceaccounts "' + p.name + '" already exists' };
            const sa = createServiceAccount({ name: p.name, ns });
            return sa ? { ok: true } : { ok: false, message: "error: the ServiceAccount could not be created" };
        }
        case "create-secret": {
            if (S.secrets.some((x) => x.ns === ns && x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): secrets "' + p.name + '" already exists' };
            const sec = createSecret({ name: p.name, ns, type: p.type, stringData: p.stringData || {}, data: p.data || {} });
            return sec ? { ok: true } : { ok: false, message: "error: the Secret could not be created" };
        }
        case "create-configmap": {
            if (S.configMaps.some((x) => x.ns === ns && x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): configmaps "' + p.name + '" already exists' };
            const cm = createConfigMap({ name: p.name, ns, data: p.data || {} });
            return cm ? { ok: true } : { ok: false, message: "error: the ConfigMap could not be created" };
        }
        case "create-role": {
            if (S.roles.some((x) => x.ns === ns && x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): roles.rbac.authorization.k8s.io "' + p.name + '" already exists' };
            const role = createRole({ name: p.name, ns, rules: p.rules || [] });
            return role ? { ok: true } : { ok: false, message: "error: the Role could not be created" };
        }
        case "create-clusterrole": {
            if (S.clusterRoles.some((x) => x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): clusterroles.rbac.authorization.k8s.io "' + p.name + '" already exists' };
            const cr = createClusterRole({ name: p.name, rules: p.rules || [] });
            return cr ? { ok: true } : { ok: false, message: "error: the ClusterRole could not be created" };
        }
        case "create-rolebinding": {
            if (S.roleBindings.some((x) => x.ns === ns && x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): rolebindings.rbac.authorization.k8s.io "' + p.name + '" already exists' };
            const rb = createRoleBinding({ name: p.name, ns, roleRef: p.roleRef, subjects: p.subjects || [] });
            return rb ? { ok: true } : { ok: false, message: "error: the RoleBinding could not be created" };
        }
        case "create-clusterrolebinding": {
            if (S.clusterRoleBindings.some((x) => x.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): clusterrolebindings.rbac.authorization.k8s.io "' + p.name + '" already exists' };
            const crb = createClusterRoleBinding({ name: p.name, roleRef: p.roleRef, subjects: p.subjects || [] });
            return crb ? { ok: true } : { ok: false, message: "error: the ClusterRoleBinding could not be created" };
        }
        case "create-webhook": {
            const rec = createWebhookConfig(p.kind === "mutating" ? "mutating" : "validating", { name: p.name, webhooks: p.webhooks || [] });
            return rec ? { ok: true } : { ok: false, message: "error: the webhook configuration could not be created" };
        }
        case "restart": {
            const dep = findDep();
            if (!dep)
                return { ok: false, message: 'Error from server (NotFound): deployments.apps "' + p.name + '" not found' };
            restartDeployment(dep.id);
            return { ok: true };
        }
        case "create-deployment": {
            if (S.deployments.some((d) => d.ns === ns && d.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): deployments.apps "' + p.name + '" already exists' };
            const dep = createDeployment({ name: p.name, ns, image: p.image, replicas: p.replicas, port: p.port, env: p.env || {} });
            if (!dep)
                return { ok: false, message: "error: the deployment could not be created" };
            return { ok: true };
        }
        case "create-service": {
            if (S.services.some((s) => s.ns === ns && s.name === p.name))
                return { ok: false, message: 'Error from server (AlreadyExists): services "' + p.name + '" already exists' };
            const dep = S.deployments.find((d) => d.ns === ns && d.name === p.depName);
            if (!dep)
                return { ok: false, message: 'Error from server (NotFound): deployments.apps "' + p.depName + '" not found' };
            const svc = createService({ name: p.name, ns, depId: dep.id, port: p.port, targetPort: p.targetPort, type: p.type });
            if (!svc)
                return { ok: false, message: "error: the service could not be created" };
            return { ok: true };
        }
        case "create-volume": {
            const vol = createVolume({ name: p.name, ns, capacity: p.capacity, storageClass: p.storageClass, accessModes: p.accessModes });
            if (!vol)
                return { ok: false, message: "error: the PersistentVolumeClaim could not be created" };
            return { ok: true };
        }
        case "delete-volume": {
            const vol = S.volumes.find((v) => v.ns === ns && v.name === p.name);
            if (!vol)
                return { ok: false, message: 'Error from server (NotFound): persistentvolumeclaims "' + p.name + '" not found' };
            deleteVolume(vol.id);
            return { ok: true };
        }
        case "create-node": {
            const node = createNode(p);
            if (!node)
                return { ok: false, message: "error: the node could not be registered" };
            return { ok: true };
        }
        case "delete-node": {
            const node = nodeByName(p.name);
            if (!node)
                return { ok: false, message: 'Error from server (NotFound): nodes "' + p.name + '" not found' };
            deleteNode(node.id);
            return { ok: true };
        }
        case "cordon-node": {
            const ok = setNodeSchedulable(p.name, false);
            return ok ? { ok: true } : { ok: false, message: 'Error from server (NotFound): nodes "' + p.name + '" not found' };
        }
        case "uncordon-node": {
            const ok = setNodeSchedulable(p.name, true);
            return ok ? { ok: true } : { ok: false, message: 'Error from server (NotFound): nodes "' + p.name + '" not found' };
        }
        case "drain-node": {
            const node = nodeByName(p.name);
            if (!node)
                return { ok: false, message: 'Error from server (NotFound): nodes "' + p.name + '" not found' };
            await drainNode(node.id);
            return { ok: true };
        }
        case "create-storageclass": {
            const sc = createStorageClass(p);
            if (!sc)
                return { ok: false, message: "error: the StorageClass could not be created" };
            return { ok: true };
        }
        case "delete-storageclass": {
            const sc = S.storageClasses.find((x) => x.name === p.name);
            if (!sc)
                return { ok: false, message: 'Error from server (NotFound): storageclasses.storage.k8s.io "' + p.name + '" not found' };
            const ok = deleteStorageClass(sc.id);
            return ok === false ? { ok: false, message: "StorageClass " + p.name + " is in use by PersistentVolumeClaims" } : { ok: true };
        }
        case "logs": {
            const pod = S.pods.find((x) => x.ns === ns && x.name === p.name);
            if (!pod)
                return { ok: false, message: 'Error from server (NotFound): pods "' + p.name + '" not found' };
            return { ok: true, lines: (pod.logs || []).slice() };
        }
        case "set-namespace": {
            if (!S.namespaces.includes(p.ns))
                return { ok: false, message: 'error: no namespace "' + p.ns + '" exists (available: ' + S.namespaces.join(", ") + ")" };
            S.ns = p.ns;
            S.detailId = null;
            if (S.view === "deployment") {
                S.view = "deployments";
                S.tab = "overview";
            }
            save();
            return { ok: true };
        }
        case "create-namespace": {
            const name = String(p.name || "").trim().toLowerCase();
            if (!validName(name))
                return { ok: false, message: "error: invalid namespace name" };
            if (S.namespaces.includes(name))
                return { ok: false, message: 'Error from server (AlreadyExists): namespaces "' + name + '" already exists' };
            S.namespaces.push(name);
            S.namespaceMeta = { ...(S.namespaceMeta || {}), [name]: { createdAt: now() } };
            logEvent("Normal", "Created", "namespace/" + name, "Namespace " + name + " created", name);
            save();
            return { ok: true };
        }
        default:
            return { ok: false, message: 'error: unknown console op "' + op + '"' };
    }
}
/* ============================================================
   Browser host filesystem: /work (IndexedDB VFS) + /volumes/<ns>/<claim>
   ============================================================ */
function normAbs(p) {
    const parts = [];
    for (const seg of String(p || "/").split("/")) {
        if (!seg || seg === ".")
            continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return "/" + parts.join("/");
}
function volumeFromPath(p) {
    const parts = p.split("/").filter(Boolean);
    if (parts[0] !== "volumes" || parts.length < 3)
        return null;
    return { ns: parts[1], name: parts[2], sub: "/" + parts.slice(3).join("/") };
}
function vfsChildren(dir) {
    const prefix = dir === "/" ? "/" : dir + "/";
    const out = new Map();
    for (const k of vfsKeys()) {
        if (!k.startsWith(prefix))
            continue;
        const rest = k.slice(prefix.length);
        const i = rest.indexOf("/");
        const nm = i < 0 ? rest : rest.slice(0, i);
        if (!nm)
            continue;
        if (i >= 0)
            out.set(nm, true);
        else if (!out.has(nm))
            out.set(nm, false);
    }
    return out;
}
function volDirExists(ns, name, sub) {
    const p = normalizeVolPath(sub);
    if (p === "/")
        return true;
    return volList(ns, name, p).length > 0 || volList(ns, name, "/").some((e) => e.dir && (e.path === p || p.startsWith((e.path || "") + "/")));
}
export const hostFS = {
    read(p) {
        const a = normAbs(p);
        if (a.startsWith("/work/"))
            return vfsRead(a);
        const v = volumeFromPath(a);
        if (v)
            return volGet(v.ns, v.name, v.sub);
        return null;
    },
    write(p, data) {
        const a = normAbs(p);
        if (a === "/" || a === "/work" || a === "/volumes")
            return false;
        if (a.startsWith("/work/"))
            return vfsWrite(a, String(data));
        const v = volumeFromPath(a);
        if (v) {
            const vol = S.volumes.find((x) => x.ns === v.ns && x.name === v.name);
            if (!vol)
                return false;
            return volWrite(v.ns, v.name, v.sub, String(data));
        }
        return false;
    },
    isDir(p) {
        const a = normAbs(p);
        if (a === "/" || a === "/work" || a === "/volumes")
            return true;
        if (a.startsWith("/work/")) {
            return vfsKeys().some((k) => k === a || k.startsWith(a + "/"));
        }
        const parts = a.split("/").filter(Boolean);
        if (parts[0] === "volumes") {
            if (parts.length === 1)
                return true;
            if (parts.length === 2)
                return S.namespaces.includes(parts[1]) || S.volumes.some((v) => v.ns === parts[1]);
            const v = volumeFromPath(a);
            if (!v)
                return false;
            if (!S.volumes.some((x) => x.ns === v.ns && x.name === v.name))
                return false;
            return volDirExists(v.ns, v.name, v.sub);
        }
        return false;
    },
    list(p) {
        const a = normAbs(p);
        if (a === "/") {
            return [{ name: "work", dir: true, size: null }, { name: "volumes", dir: true, size: null }];
        }
        if (a === "/work" || a.startsWith("/work/")) {
            const found = vfsChildren(a);
            return Array.from(found, ([name, dir]) => ({
                name, dir, size: dir ? null : String(vfsRead(a === "/" ? "/" + name : a + "/" + name) || "").length,
            })).sort((x, y) => Number(y.dir) - Number(x.dir) || x.name.localeCompare(y.name));
        }
        if (a === "/volumes") {
            const names = Array.from(new Set([...S.namespaces, ...S.volumes.map((v) => v.ns)])).sort();
            return names.map((n) => ({ name: n, dir: true, size: null }));
        }
        const parts = a.split("/").filter(Boolean);
        if (parts[0] === "volumes" && parts.length === 2) {
            return S.volumes.filter((v) => v.ns === parts[1]).map((v) => ({ name: v.name, dir: true, size: null })).sort((x, y) => x.name.localeCompare(y.name));
        }
        const v = volumeFromPath(a);
        if (v) {
            const vol = S.volumes.find((x) => x.ns === v.ns && x.name === v.name);
            if (!vol)
                return [];
            return volList(v.ns, v.name, v.sub).map((e) => ({ name: e.name, dir: e.dir, size: e.size }));
        }
        return [];
    },
};
/* ============================================================
   Node.js runner for the terminal (`node ...`)
   ============================================================ */
function makeNodeModules(cwd, scriptDir) {
    const fsShim = {
        readFileSync(p, enc) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            const data = hostFS.read(abs);
            if (data == null) {
                const e = new Error("ENOENT: no such file or directory, open '" + p + "'");
                e.code = "ENOENT";
                throw e;
            }
            return enc ? data : new TextEncoder().encode(data);
        },
        writeFileSync(p, data) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            if (!hostFS.write(abs, typeof data === "string" ? data : new TextDecoder().decode(data)))
                throw new Error("EACCES: cannot write '" + p + "'");
        },
        appendFileSync(p, data) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            const prev = hostFS.read(abs) || "";
            hostFS.write(abs, prev + (typeof data === "string" ? data : new TextDecoder().decode(data)));
        },
        existsSync(p) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            return hostFS.read(abs) != null || hostFS.isDir(abs);
        },
        readdirSync(p) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            return hostFS.list(abs).map((e) => e.name);
        },
        unlinkSync(p) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            if (abs.startsWith("/work/"))
                vfsDelete(abs);
            else {
                const v = volumeFromPath(abs);
                if (v) {
                    const vol = S.volumes.find((x) => x.ns === v.ns && x.name === v.name);
                    if (vol) {
                        volWrite(v.ns, v.name, v.sub, "");
                    }
                }
            }
        },
        mkdirSync(p) { const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p); if (!hostFS.isDir(abs) && !hostFS.read(abs)) {
            hostFS.write(abs + "/.keep", "");
        } },
        statSync(p) {
            const abs = normAbs(p.startsWith("/") ? p : scriptDir + "/" + p);
            const dir = hostFS.isDir(abs);
            const data = hostFS.read(abs);
            if (!dir && data == null) {
                const e = new Error("ENOENT: no such file or directory, stat '" + p + "'");
                e.code = "ENOENT";
                throw e;
            }
            return { isDirectory: () => dir, isFile: () => !dir, size: data ? data.length : 0 };
        },
    };
    const pathShim = {
        sep: "/",
        join(...xs) { return normAbs(xs.join("/")); },
        resolve(...xs) {
            let out = cwd;
            for (const x of xs)
                out = x.startsWith("/") ? x : out + "/" + x;
            return normAbs(out);
        },
        normalize(p) { return normAbs(p); },
        basename(p, ext) { let b = String(p).split("/").filter(Boolean).pop() || ""; if (ext && b.endsWith(ext))
            b = b.slice(0, -ext.length); return b; },
        dirname(p) { const parts = String(p).split("/").filter(Boolean); parts.pop(); return "/" + parts.join("/"); },
        extname(p) { const b = String(p).split("/").pop() || ""; const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; },
        relative(from, to) { return to; },
    };
    const osShim = {
        platform: () => "linux",
        arch: () => (S.host && S.host.arch) || "amd64",
        type: () => "Linux",
        release: () => "6.8.0-lenslite",
        hostname: () => (S.host && S.host.os === "darwin" ? "lenslite-mac" : "lenslite"),
        cpus: () => Array.from({ length: Math.max(1, (S.host && S.host.cores) || 4) }, () => ({ model: "cluster runtime vCPU", speed: 2400 })),
        totalmem: () => ((S.host && S.host.memGb) || 8) * 1073741824,
        freemem: () => Math.round(((S.host && S.host.memGb) || 8) * 0.6 * 1073741824),
        homedir: () => "/work",
        tmpdir: () => "/work",
        EOL: "\n",
        uptime: () => Math.floor(performance.now() / 1000),
    };
    const resolveFile = (spec, fromDir) => {
        const base = spec.startsWith("/") ? normAbs(spec) : normAbs(fromDir + "/" + spec);
        const tries = [base, base + ".js", base + ".json", base + "/index.js"];
        for (const t of tries)
            if (hostFS.read(t) != null)
                return t;
        return null;
    };
    const makeRequire = (fromDir) => {
        const req = (spec) => {
            if (spec === "fs" || spec === "node:fs")
                return fsShim;
            if (spec === "path" || spec === "node:path")
                return pathShim;
            if (spec === "os" || spec === "node:os")
                return osShim;
            if (spec === "process" || spec === "node:process")
                return proc;
            if (spec === "buffer" || spec === "node:buffer")
                return { Buffer };
            const file = resolveFile(spec, fromDir);
            if (!file)
                throw new Error("Cannot find module '" + spec + "' (local Node runtime provides fs, path, os, process and persisted /work + /volumes files)");
            const src = hostFS.read(file) || "";
            if (file.endsWith(".json"))
                return JSON.parse(src);
            const mod = { exports: {} };
            runScript(src, file, ["node", file], mod, mod.exports);
            return mod.exports;
        };
        req.resolve = (spec) => resolveFile(spec, fromDir);
        return req;
    };
    const proc = {
        env: { HOME: "/work", PWD: cwd, TERM: "xterm-256color", USER: "lens", PATH: "/usr/local/bin:/usr/bin:/bin" },
        argv: ["node"],
        argv0: "node",
        version: "v22.4.0-lenslite",
        versions: { node: "22.4.0-lenslite", v8: "12.4" },
        platform: "linux",
        arch: (S.host && S.host.arch) || "amd64",
        cwd: () => cwd,
        exitCode: 0,
    };
    return { fsShim, pathShim, osShim, makeRequire, proc };
}
function prepareRunner(io, cwd, scriptDir, proc, makeRequire) {
    const sink = (prefix = "") => (...xs) => {
        const parts = xs.map((x) => {
            if (typeof x === "string")
                return x;
            try {
                return typeof x === "object" && x !== null ? JSON.stringify(x, null, 2) : String(x);
            }
            catch {
                return String(x);
            }
        });
        io.write(prefix + parts.join(" ") + "\n");
    };
    const shimConsole = {
        log: sink(""), info: sink(""), warn: sink(""), error: sink(""), debug: sink(""),
        dir: (x) => io.write(JSON.stringify(x, null, 2) + "\n"),
    };
    const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
    const run = async (src, file, argv, mod, exp) => {
        const req = makeRequire(file ? file.slice(0, file.lastIndexOf("/")) || "/" : scriptDir);
        proc.argv = argv;
        const fn = new AsyncFunction("console", "require", "module", "exports", "process", "__filename", "__dirname", "Buffer", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "URL", "TextEncoder", "TextDecoder", "fetch", "structuredClone", src);
        const result = fn(shimConsole, req, mod, exp, proc, file || "<eval>", file ? file.slice(0, file.lastIndexOf("/")) || "/" : scriptDir, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, URL, TextEncoder, TextDecoder, (input, init) => browserFetch(input, init), structuredClone);
        await result;
        return result;
    };
    return run;
}
export async function browserNode(args, cwd, io) {
    const a = args.slice();
    if (!a.length) {
        io.write('node: interactive REPL is not available — run a file (node hello.js) or use node -e "console.log(1)"\n');
        return 1;
    }
    if (a[0] === "-v" || a[0] === "--version" || a[0] === "-V") {
        io.write("v22.4.0-lenslite\n");
        return 0;
    }
    const { makeRequire, proc } = makeNodeModules(cwd, cwd);
    const evalIdx = a.findIndex((x) => x === "-e" || x === "--eval" || x === "-p" || x === "--print");
    if (evalIdx >= 0) {
        const flag = a[evalIdx];
        const print = flag === "-p" || flag === "--print";
        const code = a[evalIdx + 1] || "";
        const src = print ? "return (" + code + "\n);" : code;
        const run = prepareRunner(io, cwd, cwd, proc, makeRequire);
        const mod = { exports: {} };
        try {
            const result = await run(src, "", ["node"], mod, mod.exports);
            if (print)
                io.write((typeof result === "string" ? result : (() => { try {
                    return JSON.stringify(result);
                }
                catch {
                    return String(result);
                } })()) + "\n");
            return 0;
        }
        catch (e) {
            io.write((e && e.stack ? e.stack : String(e)) + "\n");
            return 1;
        }
    }
    const script = a.find((x) => x.indexOf("-") !== 0);
    if (!script) {
        io.write("node: no script specified\n");
        return 1;
    }
    const abs = normAbs(script.startsWith("/") ? script : cwd + "/" + script);
    const src = hostFS.read(abs);
    if (src == null) {
        io.write("node: cannot find module '" + script + "' (" + abs + ")\n");
        return 1;
    }
    const rest = a.slice(a.indexOf(script) + 1);
    const run = prepareRunner(io, cwd, abs.slice(0, abs.lastIndexOf("/")) || "/", proc, makeRequire);
    const mod = { exports: {} };
    try {
        const argv = ["node", abs, ...rest];
        await run(src, abs, argv, mod, mod.exports);
        return 0;
    }
    catch (e) {
        io.write((e && e.stack ? e.stack : String(e)) + "\n");
        return 1;
    }
}
/* ============================================================
   Boot: load persisted state, probe host, seed if empty, start runtime
   ============================================================ */
let bootPromise = null;
export function bootCluster(onLog) {
    if (bootPromise)
        return bootPromise;
    bootPromise = (async () => {
        const log = (line) => {
            S.bootLog = [...S.bootLog, line];
            if (onLog)
                onLog(line);
        };
        S.booting = true;
        log("Hydrating cluster state from IndexedDB…");
        const had = await hydrateClusterState();
        log("Loading persisted volumes and terminal files…");
        await loadRuntimeFiles();
        S.host = await detectHostProfile();
        seedVfsIfNeeded();
        log("Host: " + S.host.cores + " vCPU · " + S.host.memGb + " GiB RAM · " + S.host.os + "/" + S.host.arch);
        log("GPU (WebGL): " + String(S.host.gpu || "").slice(0, 90));
        if (!had || (!S.deployments.length && !S.nodes.length)) {
            log("No saved cluster found — seeding lenslite-local (3 nodes, web + api, web-content PVC)…");
            S.deployments = [];
            S.pods = [];
            S.services = [];
            S.volumes = [];
            S.events = [];
            S.nodes = [];
            S.storageClasses = [];
            await seedCluster();
        }
        else {
            log("Restored cluster state: " + S.deployments.length + " deployments, " + S.nodes.length + " nodes, " + S.volumes.length + " volumes");
            for (const p of S.pods) {
                if (p.status === "Terminating")
                    continue;
                /* A restored pod belongs to a new runtime session: drop stale stdout
                 * from the previous browser worker/WASI instance so `kubectl logs` only
                 * shows this run. */
                p.logs = [];
                p.status = "Pending";
                p.ready = false;
                p.url = null;
                p.nodeName = null;
                p.ip = null;
                p.hostIP = null;
                p.port = 0;
                p.starting = false;
                p.restartPending = false;
                p.restarting = false;
                p.cpu = 0;
                p.mem = 0;
                pushLog(p, stamp() + "  [cluster] node runtime restarted — rescheduling pod onto the live cluster runtime");
            }
        }
        if (!S.namespaces.includes("kube-system"))
            S.namespaces = [...(S.namespaces || []), "kube-system"];
        if (!S.namespaceMeta || !Object.keys(S.namespaceMeta || {}).length) {
            const meta = {};
            (S.namespaces || []).forEach((n) => { meta[n] = { createdAt: now() - 6 * 86400000 }; });
            S.namespaceMeta = meta;
        }
        if (!S.namespaceMeta["kube-system"])
            S.namespaceMeta = { ...(S.namespaceMeta || {}), ["kube-system"]: { createdAt: now() } };
        log("Ensuring RBAC, ServiceAccounts, Secrets, ConfigMaps and admission defaults…");
        ensureAccessDefaults();
        log("Loading device identity (non-extractable ECDSA P-256) and WASI image signatures…");
        await getOrCreateIdentity();
        await initDeviceLayer();
        ensureAssistantSeed();
        await ensureWasiImages();
        await hydrateWasiImages();
        if (!S.deployments.some((d) => d.ns === "kube-system" && d.name === "fingerprint-daemon")) {
            log("Scheduling fingerprint-daemon WASI workload in kube-system…");
            const daemon = createDeployment({
                name: "fingerprint-daemon", ns: "kube-system", image: "fingerprint-daemon", replicas: 1, port: 0,
                resources: { cpu: "50m", memory: "64Mi", gpu: 0 },
            });
            if (daemon)
                daemon.wasi = true;
        }
        log("Starting browser-native node agent (etcd/Raft over BroadcastChannel)…");
        try {
            await startClusterAgent();
            log("Node " + (S.clusterAgent.nodeId || "?") + " " + (S.clusterAgent.state || "?") +
                " · cluster " + (S.clusterAgent.clusterId || "?") +
                (S.clusterAgent.isLeader ? " · etcd leader" : " · leader " + (S.clusterAgent.leaderId || "electing")));
        }
        catch (err) {
            log("Cluster node agent unavailable: " + (err && err.message ? err.message : String(err)) + " — running without etcd");
        }
        log("Booting cluster runtime (browser workers + WASI) + service mesh…");
        await bootRuntime();
        log("Runtime online · starting controller (reconcile loop)…");
        Controller.start();
        log("Opening Tor mesh transport…");
        void import("./relay")
            .then((m) => m.initPeerRelay())
            .catch(() => { });
        void initTorMesh().catch(() => { });
        void import("./updater")
            .then((m) => m.initUpdater())
            .catch(() => { });
        log("Cluster is ready.");
        S.booting = false;
        S.booted = true;
        S.bootLog = [];
    })();
    return bootPromise;
}
/* ============================================================
   Flux applier / pruner hooks (browser-native GitOps)
   ============================================================ */
export async function fluxApplyObject(obj, ctx = {}) {
    const report = { messages: [], results: [] };
    const ns = (ctx && ctx.namespace) || (obj.metadata && obj.metadata.namespace) || S.ns;
    const ok = await applyYaml(yaml.dump(obj), report, { defaultNs: ns, local: true });
    if (!ok) {
        const errs = (report.messages || []).filter((m) => m.kind === "err" || m.kind === "warn").map((m) => m.msg);
        return { ok: false, error: errs.join("; ") || "manifest was not applied" };
    }
    return { ok: true, results: report.results || [] };
}
const FLUX_EXISTS_ARRAYS = {
    deployment: "deployments", service: "services",
    pvc: "volumes", persistentvolumeclaim: "volumes",
    storageclass: "storageClasses", configmap: "configMaps", secret: "secrets",
    serviceaccount: "serviceAccounts", role: "roles", clusterrole: "clusterRoles",
    rolebinding: "roleBindings", clusterrolebinding: "clusterRoleBindings",
    validatingwebhookconfiguration: "validatingWebhooks", mutatingwebhookconfiguration: "mutatingWebhooks",
    certificate: "certificates", certificaterequest: "certificateRequests",
    issuer: "issuers", clusterissuer: "clusterIssuers",
    gatewayclass: "gatewayClasses", gateway: "gateways", httproute: "httpRoutes", grpcroute: "grpcRoutes",
    ciliumnetworkpolicy: "ciliumNetworkPolicies", ciliumegressgatewaypolicy: "ciliumEgressGatewayPolicies",
    cephcluster: "cephClusters", cephblockpool: "cephBlockPools", cephfilesystem: "cephFilesystems",
    fcmingress: "fcmIngresses",
    gitrepository: "gitRepositories", ocirepository: "ociRepositories",
    helmrepository: "helmRepositories", helmchart: "helmCharts",
    kustomization: "kustomizations", helmrelease: "helmReleases",
};
export async function fluxRemoveObject(entry) {
    if (!entry || !entry.kind || !entry.name) return false;
    const kind = String(entry.kind).toLowerCase();
    const ns = entry.namespace || "";
    const name = String(entry.name).toLowerCase();
    if (kind === "namespace") {
        if (name === "default" || name === "kube-system") return true;
        if (!S.namespaces.includes(name)) return true;
        S.namespaces = S.namespaces.filter((n) => n !== name);
        if (S.namespaceMeta) delete S.namespaceMeta[name];
        save();
        return true;
    }
    if (kind === "deployment") {
        const dep = S.deployments.find((d) => d.ns === ns && d.name === name);
        if (!dep) return true;
        S.deployments = S.deployments.filter((d) => d !== dep);
        for (const pod of S.pods.filter((p) => p.depId === dep.id)) await removePod(pod, "Pruned by Flux");
        save();
        syncRoutes();
        return true;
    }
    if (kind === "service") {
        const svc = S.services.find((s) => s.ns === ns && s.name === name);
        if (!svc) return true;
        S.services = S.services.filter((s) => s !== svc);
        save();
        syncRoutes();
        return true;
    }
    if (kind === "pvc" || kind === "persistentvolumeclaim") {
        const vol = S.volumes.find((v) => v.ns === ns && v.name === name);
        if (!vol) return true;
        const sc = (S.storageClasses || []).find((x) => x.name === vol.storageClass);
        const retainRook = !!(sc && sc.rookManaged && sc.reclaimPolicy === "Retain");
        if (!retainRook) volRemoveAll(vol.ns, vol.name);
        S.volumes = S.volumes.filter((v) => v !== vol);
        save();
        return true;
    }
    if (kind === "storageclass") {
        const sc = S.storageClasses.find((x) => x.name === name);
        if (!sc) return true;
        if (S.volumes.some((v) => v.storageClass === name)) return false;
        S.storageClasses = S.storageClasses.filter((x) => x !== sc);
        save();
        return true;
    }
    const arrKey = FLUX_EXISTS_ARRAYS[kind];
    if (arrKey) {
        const list = S[arrKey] || [];
        const exists = list.some((x) => x && String(x.name || "").toLowerCase() === name && (!ns || x.ns === ns));
        if (!exists) return true;
    }
    const ok = deleteAccessResource(kind, ns, name);
    return !!ok;
}
export function registerFluxHooks() {
    setFluxHooks({ apply: fluxApplyObject, remove: fluxRemoveObject });
}
registerFluxHooks();
/* ---------- host object for kube-core ---------- */
export function makeKubeHost() {
    return {
        state: async () => stateSnapshot(),
        call: async (op, payload) => executeCtl(op, payload || {}),
        fs: hostFS,
        node: (args, cwd, io) => browserNode(args, cwd, io),
    };
}
export async function resetAllData() {
    await shutdownClusterRuntime();
    await resetStoreData();
}
export { exportBundle, importBundle, flushSave };
export { buildRoutes as buildRoutesExport } from "./controller";
