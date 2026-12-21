import { createSignal } from "solid-js";
import { createMutable } from "solid-js/store";
import { uid, now, cpuMillis, memBytes, validName } from "./core";

/* ============================================================
   IndexedDB persistence
   ============================================================ */
const DB_NAME = "lenslite";
const DB_VERSION = 2;
const LEGACY_LS_KEY = "lenslite.cluster.v1";

let db: IDBDatabase | null = null;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("cluster")) d.createObjectStore("cluster");
      if (!d.objectStoreNames.contains("volumeFiles")) d.createObjectStore("volumeFiles");
      if (!d.objectStoreNames.contains("fs")) d.createObjectStore("fs");
      if (!d.objectStoreNames.contains("device")) d.createObjectStore("device");
    };
    req.onsuccess = () => {
      db = req.result;
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function idbReq<T = any>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest | void): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error("IndexedDB is not open"));
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve((req && "result" in req ? (req as IDBRequest).result : undefined) as T);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const idbGet = <T = any>(store: string, key: IDBValidKey) => idbReq<T>(store, "readonly", (s) => s.get(key));
export const idbPut = (store: string, value: any, key?: IDBValidKey) =>
  idbReq(store, "readwrite", (s) => (key == null ? s.put(value) : s.put(value, key)));
export const idbDel = (store: string, key: IDBValidKey) => idbReq(store, "readwrite", (s) => s.delete(key));
export const idbAll = <T = any>(store: string) => idbReq<T[]>(store, "readonly", (s) => s.getAll());
export const idbClear = (store: string) => idbReq(store, "readwrite", (s) => s.clear());

/* ============================================================
   Cluster state
   ============================================================ */
export interface ClusterState {
  booted: boolean;
  booting: boolean;
  bootLog: string[];
  mode: string;
  meshUrl: string;
  view: string;
  detailId: string | null;
  tab: string;
  ns: string;
  namespaces: string[];
  namespaceMeta: Record<string, { createdAt: number }>;
  query: string;
  deployments: any[];
  pods: any[];
  services: any[];
  events: any[];
  access: string[];
  nodes: any[];
  volumes: any[];
  storageClasses: any[];
  host: any;
  stats: { cpu: number; mem: number };
  ui: {
    eventFilter: string;
    eventAll: boolean;
    terminal: { heightPct: number; minimized: boolean; open: boolean; fontSize: number; tab: string; logPod: string | null };
    logPod: string | null;
    followLogs: boolean;
    check: { output: string } | null;
    volumeDir: string;
    volumeFile: string | null;
    volumeDraft: string | null;
    yamlDraft: string | null;
    yamlTarget: string | null;
    yamlScope: any;
    scSelected: string | null;
  };
  reconcile: { last: number; busy: boolean; count: number };
  /* Peer-to-peer device cluster */
  device: any;
  devices: any[];
  invites: any[];
  deviceLog: any[];
  signalLog: any[];
  fingerprint: any;
  wasiImages: any[];
  /* Kubernetes access + configuration resources */
  serviceAccounts: any[];
  clusterRoles: any[];
  roles: any[];
  clusterRoleBindings: any[];
  roleBindings: any[];
  secrets: any[];
  configMaps: any[];
  validatingWebhooks: any[];
  mutatingWebhooks: any[];
  apiAudit: any[];
}

export const S = createMutable<ClusterState>({
  booted: false,
  booting: true,
  bootLog: [],
  mode: "browser",
  meshUrl: "mesh.lenslite.local:7070",
  view: "overview",
  detailId: null,
  tab: "overview",
  ns: "default",
  namespaces: ["default", "dev", "prod"],
  namespaceMeta: {},
  query: "",
  deployments: [],
  pods: [],
  services: [],
  events: [],
  access: [],
  nodes: [],
  volumes: [],
  storageClasses: [],
  host: {},
  stats: { cpu: 0, mem: 0 },
  ui: {
    eventFilter: "all",
    eventAll: false,
    terminal: { heightPct: 56, minimized: false, open: false, fontSize: 13, tab: "shell", logPod: null },
    logPod: null,
    followLogs: true,
    check: null,
    volumeDir: "/",
    volumeFile: null,
    volumeDraft: null,
    yamlDraft: null,
    yamlTarget: null,
    yamlScope: null,
    scSelected: null,
  },
  reconcile: { last: 0, busy: false, count: 0 },
  device: { id: "", name: "", pub: "", createdAt: 0, platform: "", fpUserId: "", fpTemplateId: "", fpVerifiedAt: 0 },
  devices: [],
  invites: [],
  deviceLog: [],
  signalLog: [],
  fingerprint: {
    status: "idle", error: "", readerName: "", fwVersion: "", templates: [], maxPrints: 20,
    lastIdentify: null, enrolling: false, enrollStage: 0, enrollStages: 12, sessionVerified: false, verifiedAt: 0, busy: "",
  },
  wasiImages: [],
  serviceAccounts: [],
  clusterRoles: [],
  roles: [],
  clusterRoleBindings: [],
  roleBindings: [],
  secrets: [],
  configMaps: [],
  validatingWebhooks: [],
  mutatingWebhooks: [],
  apiAudit: [],
});

export function serialize() {
  return {
    v: 2,
    savedAt: now(),
    view: S.view === "terminal" ? "terminal" : "overview",
    ns: S.ns,
    ui: {
      terminal: { ...S.ui.terminal },
    },
    namespaces: S.namespaces.slice(),
    namespaceMeta: JSON.parse(JSON.stringify(S.namespaceMeta || {})),
    deployments: S.deployments.map((d) => ({
      ...d,
      env: { ...(d.env || {}) },
      mounts: (d.mounts || []).map((m: any) => ({ ...m })),
      resources: { ...(d.resources || {}) },
    })),
    services: S.services.map((s) => ({ ...s })),
    nodes: JSON.parse(JSON.stringify(S.nodes)),
    volumes: S.volumes.map((v) => ({ ...v, accessModes: (v.accessModes || ["ReadWriteOnce"]).slice() })),
    storageClasses: S.storageClasses.map((sc) => ({ ...sc })),
    events: S.events.map((e) => ({ ...e })),
    access: S.access.slice(),
    device: JSON.parse(JSON.stringify(S.device || {})),
    devices: JSON.parse(JSON.stringify(S.devices || [])),
    invites: JSON.parse(JSON.stringify((S.invites || []).map((i: any) => ({ ...i, pc: undefined, dc: undefined })))),
    deviceLog: (S.deviceLog || []).slice(0, 120),
    signalLog: (S.signalLog || []).slice(0, 120),
    wasiImages: JSON.parse(JSON.stringify(S.wasiImages || [])),
    serviceAccounts: JSON.parse(JSON.stringify(S.serviceAccounts || [])),
    clusterRoles: JSON.parse(JSON.stringify(S.clusterRoles || [])),
    roles: JSON.parse(JSON.stringify(S.roles || [])),
    clusterRoleBindings: JSON.parse(JSON.stringify(S.clusterRoleBindings || [])),
    roleBindings: JSON.parse(JSON.stringify(S.roleBindings || [])),
    secrets: JSON.parse(JSON.stringify(S.secrets || [])),
    configMaps: JSON.parse(JSON.stringify(S.configMaps || [])),
    validatingWebhooks: JSON.parse(JSON.stringify(S.validatingWebhooks || [])),
    mutatingWebhooks: JSON.parse(JSON.stringify(S.mutatingWebhooks || [])),
    apiAudit: (S.apiAudit || []).slice(0, 100),
  };
}

let saveTimer: any = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void idbPut("cluster", serialize(), "state");
  }, 120);
}

export async function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  await idbPut("cluster", serialize(), "state");
}

/* ============================================================
   Volume files — persisted in IndexedDB, cached in memory
   ============================================================ */
const VOL_FILES = new Map<string, { content: string; updatedAt: number }>();
const [volRev, setVolRev] = createSignal(0);
export { volRev };
export function bumpVol() {
  setVolRev((v) => v + 1);
}

export function normalizeVolPath(p: any) {
  const parts = String(p == null ? "" : p).split("/").filter(Boolean);
  return "/" + parts.join("/");
}

function volKey(ns: string, name: string, path: string) {
  const p = normalizeVolPath(path);
  return ns + "/" + name + (p === "/" ? "" : p);
}

export function volGet(ns: string, name: string, path: string): string | null {
  const f = VOL_FILES.get(volKey(ns, name, path));
  return f ? f.content : null;
}

export function volList(ns: string, name: string, dir = "/") {
  const base = normalizeVolPath(dir);
  const prefix = ns + "/" + name + (base === "/" ? "/" : base + "/");
  const out = new Map<string, { name: string; dir: boolean; path: string; size: number | null; updatedAt: number | null }>();
  for (const [k, v] of VOL_FILES) {
    if (!k.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length);
    if (!rest) continue;
    const i = rest.indexOf("/");
    if (i < 0) {
      out.set(rest, {
        name: rest, dir: false,
        path: (base === "/" ? "" : base) + "/" + rest,
        size: v.content.length, updatedAt: v.updatedAt,
      });
    } else {
      const d = rest.slice(0, i);
      if (!out.has(d)) out.set(d, { name: d, dir: true, path: (base === "/" ? "" : base) + "/" + d, size: null, updatedAt: null });
    }
  }
  return Array.from(out.values()).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

/* Optional bridge to the WebContainer filesystem: UI writes are mirrored into
   the VM so containers and the terminal see them immediately. */
export interface FsMirror {
  writeVol(ns: string, name: string, path: string, content: string): void;
  removeVol(ns: string, name: string, path: string): void;
  writeVfs(path: string, content: string): void;
  removeVfs(path: string): void;
}
let fsMirror: FsMirror | null = null;
export function setFsMirror(m: FsMirror | null) {
  fsMirror = m;
}

export function volWrite(ns: string, name: string, path: string, content: string) {
  const p = normalizeVolPath(path);
  if (p === "/") return false;
  const key = ns + "/" + name + p;
  const entry = { ns, name, path: p, content: String(content), updatedAt: now() };
  VOL_FILES.set(key, { content: entry.content, updatedAt: entry.updatedAt });
  void idbPut("volumeFiles", entry, key);
  if (fsMirror) fsMirror.writeVol(ns, name, p, entry.content);
  bumpVol();
  return true;
}

export function volRemove(ns: string, name: string, path: string) {
  const p = normalizeVolPath(path);
  const exact = volKey(ns, name, p);
  let removed = false;
  for (const k of Array.from(VOL_FILES.keys())) {
    if (p === "/" ? k.startsWith(ns + "/" + name + "/") : (k === exact || k.startsWith(exact + "/"))) {
      VOL_FILES.delete(k);
      void idbDel("volumeFiles", k);
      removed = true;
    }
  }
  if (removed) {
    if (fsMirror) fsMirror.removeVol(ns, name, p);
    bumpVol();
  }
  return removed;
}

export function volRemoveAll(ns: string, name: string) {
  const prefix = ns + "/" + name + "/";
  for (const k of Array.from(VOL_FILES.keys())) {
    if (k.startsWith(prefix)) {
      VOL_FILES.delete(k);
      void idbDel("volumeFiles", k);
    }
  }
  if (fsMirror) fsMirror.removeVol(ns, name, "/");
  bumpVol();
}

export function volEntries(ns: string, name: string) {
  const prefix = ns + "/" + name + "/";
  const res: string[] = [];
  for (const k of VOL_FILES.keys()) {
    if (k.startsWith(prefix)) res.push(k.slice(prefix.length - 1));
  }
  return res.sort();
}

export function volBytes(ns: string, name: string) {
  const prefix = ns + "/" + name + "/";
  let n = 0;
  for (const [k, v] of VOL_FILES) if (k.startsWith(prefix)) n += v.content.length;
  return n;
}

/* Reconcile files written inside the VM (terminal, Node scripts, containers)
   back into the persisted cache. keepKeys protects in-flight UI writes. */
export function syncDiskVolumes(files: { ns: string; name: string; path: string; content: string }[], keepKeys?: Set<string>) {
  const seen = new Set<string>();
  let changed = false;
  for (const f of files) {
    const p = normalizeVolPath(f.path);
    const key = volKey(f.ns, f.name, p);
    seen.add(key);
    const cur = VOL_FILES.get(key);
    if (!cur || cur.content !== f.content) {
      const entry = { ns: f.ns, name: f.name, path: p, content: f.content, updatedAt: now() };
      VOL_FILES.set(key, { content: entry.content, updatedAt: entry.updatedAt });
      void idbPut("volumeFiles", entry, key);
      changed = true;
    }
  }
  for (const k of Array.from(VOL_FILES.keys())) {
    if (seen.has(k) || (keepKeys && keepKeys.has(k))) continue;
    VOL_FILES.delete(k);
    void idbDel("volumeFiles", k);
    changed = true;
  }
  if (changed) bumpVol();
  return changed;
}

export function volFilesSnapshot() {
  return Array.from(VOL_FILES.entries()).map(([key, v]) => {
    const parts = key.split("/");
    const ns = parts[0];
    const name = parts[1];
    const path = "/" + parts.slice(2).join("/");
    return { key, ns, name, path, content: v.content, updatedAt: v.updatedAt };
  });
}

/* ============================================================
   Shell workspace VFS — persisted in IndexedDB
   ============================================================ */
const VFS_FILES = new Map<string, { content: string; updatedAt: number }>();

export function vfsNormalize(p: any) {
  const parts = String(p == null ? "/" : p).split("/").filter(Boolean);
  return "/" + parts.join("/");
}

export function vfsRead(path: string) {
  const f = VFS_FILES.get(vfsNormalize(path));
  return f ? f.content : null;
}

export function vfsWrite(path: string, content: string) {
  const p = vfsNormalize(path);
  if (p === "/") return false;
  const entry = { path: p, content: String(content), updatedAt: now() };
  VFS_FILES.set(p, { content: entry.content, updatedAt: entry.updatedAt });
  void idbPut("fs", entry, p);
  if (fsMirror) fsMirror.writeVfs(p, entry.content);
  return true;
}

export function vfsDelete(path: string) {
  const p = vfsNormalize(path);
  let removed = false;
  for (const k of Array.from(VFS_FILES.keys())) {
    if (k === p || k.startsWith(p + "/")) {
      VFS_FILES.delete(k);
      void idbDel("fs", k);
      removed = true;
    }
  }
  if (removed && fsMirror) fsMirror.removeVfs(p);
  return removed;
}

export function syncDiskVfs(files: { path: string; content: string }[], keepKeys?: Set<string>) {
  const seen = new Set<string>();
  let changed = false;
  for (const f of files) {
    const p = vfsNormalize(f.path);
    if (!p.startsWith("/work/")) continue;
    seen.add(p);
    const cur = VFS_FILES.get(p);
    if (!cur || cur.content !== f.content) {
      const entry = { path: p, content: f.content, updatedAt: now() };
      VFS_FILES.set(p, { content: entry.content, updatedAt: entry.updatedAt });
      void idbPut("fs", entry, p);
      changed = true;
    }
  }
  for (const k of Array.from(VFS_FILES.keys())) {
    if (!k.startsWith("/work/")) continue;
    if (seen.has(k) || (keepKeys && keepKeys.has(k))) continue;
    VFS_FILES.delete(k);
    void idbDel("fs", k);
    changed = true;
  }
  return changed;
}

export function vfsKeys() {
  return Array.from(VFS_FILES.keys());
}

export function vfsSnapshot() {
  return Array.from(VFS_FILES.entries()).map(([path, v]) => ({ path, content: v.content, updatedAt: v.updatedAt }));
}

/* ============================================================
   Host capability detection
   ============================================================ */
export async function detectHostProfile() {
  const uaData: any = (navigator as any).userAgentData || {};
  let high: any = {};
  if (uaData.getHighEntropyValues) {
    high = await uaData
      .getHighEntropyValues(["architecture", "bitness", "platformVersion", "model"])
      .catch(() => ({}));
  }
  const est = await navigator.storage.estimate();
  const cvs = document.createElement("canvas");
  const gl: any = cvs.getContext("webgl2") || cvs.getContext("webgl");
  let gpu = "WebGL unavailable";
  if (gl) {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    try {
      gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch {
      gpu = "WebGL renderer";
    }
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
  }
  const platform = uaData.platform || navigator.platform || "Linux";
  const os = /mac/i.test(platform) ? "darwin" : /win/i.test(platform) ? "windows" : "linux";
  const arch = /arm/i.test(high.architecture || "") ? "arm64" : "amd64";
  return {
    cores: navigator.hardwareConcurrency || 4,
    memGb: (navigator as any).deviceMemory || 8,
    storageGb: Math.max(1, Math.round((est.quota || 0) / 1073741824)),
    quota: est.quota || 0,
    usage: est.usage || 0,
    gpu,
    os,
    arch,
    platform,
    ua: navigator.userAgent,
    languages: (navigator.languages || [navigator.language]).join(", "),
    touch: navigator.maxTouchPoints || 0,
  };
}

/* ============================================================
   Node model
   ============================================================ */
export function makeNode(spec: any) {
  const name = spec.name;
  const os = spec.os || "linux";
  const arch = spec.arch || "amd64";
  const gpuCount = Math.max(0, parseInt(spec.gpuCount, 10) || 0);
  const gpuModel = gpuCount ? spec.gpuModel || "NVIDIA A10G" : "";
  const roles = spec.roles || ["worker"];
  const labels: Record<string, string> = Object.assign(
    {
      "kubernetes.io/hostname": name,
      "kubernetes.io/os": os,
      "kubernetes.io/arch": arch,
      "beta.kubernetes.io/os": os,
      "beta.kubernetes.io/arch": arch,
      "topology.kubernetes.io/zone": spec.zone || "us-east-1a",
      "topology.kubernetes.io/region": spec.region || "us-east-1",
      "node.kubernetes.io/instance-type":
        spec.instanceType || "lens." + roles.join("-") + "." + spec.cpuCores + "x" + spec.memGi,
      "lenslite.io/internal-ip": spec.internalIP,
      "lenslite.io/gpu": gpuCount ? "true" : "false",
      "lenslite.io/gpu-count": String(gpuCount),
      "lenslite.io/gpu-model": gpuModel || "none",
      "lenslite.io/ram-gb": String(spec.memGi),
      "lenslite.io/storage-gb": String(spec.storageGi),
      "lenslite.io/storage-type": spec.storageType || "nvme",
      "lenslite.io/os": os,
      "lenslite.io/arch": arch,
      "lenslite.io/cpu-cores": String(spec.cpuCores),
    },
    spec.labels || {},
  );
  if (gpuCount) {
    labels["nvidia.com/gpu.present"] = "true";
    labels["nvidia.com/gpu.count"] = String(gpuCount);
    labels["nvidia.com/gpu.product"] = gpuModel;
  }
  roles.forEach((r: string) => {
    labels[r === "control-plane" ? "node-role.kubernetes.io/control-plane" : "node-role.kubernetes.io/" + r] = "";
  });
  const capacity: Record<string, string> = {
    cpu: String(spec.cpuCores),
    memory: spec.memGi + "Gi",
    pods: "110",
    "ephemeral-storage": spec.storageGi + "Gi",
  };
  if (gpuCount) capacity["nvidia.com/gpu"] = String(gpuCount);
  const taints =
    spec.taints ||
    (roles.indexOf("control-plane") >= 0 ? [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] : []);
  return {
    id: spec.id || "node-" + name,
    name,
    roles: roles.slice(),
    status: spec.status || "Ready",
    unschedulable: !!spec.unschedulable,
    taints,
    createdAt: spec.createdAt || now() - 3 * 86400000,
    labels,
    addresses: [
      { type: "InternalIP", address: spec.internalIP },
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
      kernelVersion: "6.8.0-lenslite",
      osImage: os === "linux" ? "Ubuntu 24.04.2 LTS" : os === "darwin" ? "macOS 15" : "Windows Server 2025",
      containerRuntimeVersion: "containerd://1.7.13",
      kubeletVersion: "v1.31.0-lenslite",
      kubeProxyVersion: "v1.31.0-lenslite",
      operatingSystem: os,
      architecture: arch,
    },
    podNet: spec.podNet != null ? spec.podNet : 0,
  };
}

export function defaultNodes(host: any) {
  host = host || {};
  const baseTime = now() - 6 * 86400000;
  const hCores = Math.max(2, host.cores || 4);
  const hMem = Math.max(4, host.memGb || 8);
  const hStorage = Math.max(64, Math.min(host.storageGb || 256, 4096));
  return [
    makeNode({
      name: "lens-control-1",
      roles: ["control-plane"],
      cpuCores: hCores,
      memGi: hMem,
      storageGi: hStorage,
      os: host.os || "linux",
      arch: host.arch || "amd64",
      internalIP: "10.42.0.10",
      zone: "us-east-1a",
      instanceType: "lens.control." + hCores + "x" + hMem,
      storageType: "nvme",
      createdAt: baseTime,
      podNet: 0,
      labels: {
        "lenslite.io/host-cores": String(host.cores || hCores),
        "lenslite.io/host-gpu": host.gpu || "unknown",
        "lenslite.io/host-languages": host.languages || "en",
      },
    }),
    makeNode({
      name: "lens-gpu-1",
      roles: ["worker"],
      cpuCores: 16,
      memGi: 64,
      storageGi: 2048,
      os: "linux",
      arch: host.arch || "amd64",
      internalIP: "10.42.0.21",
      zone: "us-east-1b",
      instanceType: "lens.gpu.xlarge",
      storageType: "nvme",
      gpuCount: 1,
      gpuModel: "NVIDIA A10G",
      createdAt: baseTime + 90000,
      podNet: 2,
    }),
    makeNode({
      name: "lens-worker-1",
      roles: ["worker"],
      cpuCores: 8,
      memGi: 32,
      storageGi: 1024,
      os: "linux",
      arch: host.arch || "amd64",
      internalIP: "10.42.0.22",
      zone: "us-east-1c",
      instanceType: "lens.general.medium",
      storageType: "ssd",
      createdAt: baseTime + 180000,
      podNet: 3,
    }),
  ];
}

export function defaultStorageClasses() {
  const t = now() - 6 * 86400000;
  return [
    {
      id: "sc-local-path", name: "local-path", provisioner: "rancher.io/local-path", reclaimPolicy: "Delete",
      volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true, isDefault: true, createdAt: t,
    },
    {
      id: "sc-fast-ssd", name: "fast-ssd", provisioner: "lenslite.io/local-nvme", reclaimPolicy: "Retain",
      volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true, isDefault: false, createdAt: t,
    },
    {
      id: "sc-shared-nfs", name: "shared-nfs", provisioner: "lenslite.io/nfs", reclaimPolicy: "Retain",
      volumeBindingMode: "Immediate", allowVolumeExpansion: true, isDefault: false, createdAt: t,
    },
  ];
}

export function ensureNodeShape(n: any) {
  if (n.capacity && n.labels && n.addresses) return n;
  const ip = (n.addresses || []).filter((a: any) => a.type === "InternalIP")[0];
  return makeNode({
    id: n.id, name: n.name, roles: n.roles || ["worker"], cpuCores: 8, memGi: 32, storageGi: 512,
    internalIP: ip ? ip.address : "10.42.0.30",
    os: (n.labels && n.labels["kubernetes.io/os"]) || "linux",
    arch: (n.labels && n.labels["kubernetes.io/arch"]) || "amd64",
    createdAt: n.createdAt, podNet: 3,
  });
}

export function applyLoaded(data: any) {
  S.ns = data.ns || "default";
  const legacyH = (() => { try { const v = parseFloat(localStorage.getItem("lenslite.term.heightPct") || ""); return Number.isFinite(v) ? v : null; } catch { return null; } })();
  const legacyFont = (() => { try { const v = parseInt(localStorage.getItem("lenslite.term.fontSize") || "", 10); return Number.isFinite(v) ? v : null; } catch { return null; } })();
  const t = (data.ui && data.ui.terminal) || {};
  const h = Number(t.heightPct);
  const f = Number(t.fontSize);
  const open = t.open === true || data.view === "terminal";
  S.ui.terminal = {
    heightPct: Math.max(22, Math.min(100, Math.round((Number.isFinite(h) && h > 0 ? h : legacyH ?? 56) * 10) / 10)),
    minimized: !!t.minimized,
    open,
    fontSize: Math.max(9, Math.min(28, Number.isFinite(f) && f > 0 ? Math.round(f) : legacyFont ?? 13)),
    tab: t.tab === "logs" ? "logs" : "shell",
    logPod: typeof t.logPod === "string" ? t.logPod : null,
  };
  if (open) S.view = "terminal";
  S.namespaces = Array.isArray(data.namespaces) && data.namespaces.length ? data.namespaces.slice() : S.namespaces;
  S.namespaceMeta = data.namespaceMeta || {};
  S.deployments = (data.deployments || []).map((d: any) => ({
    ...d,
    env: d.env || {},
    mounts: d.mounts || [],
    resources: Object.assign({ cpu: "100m", memory: "128Mi", gpu: 0 }, d.resources || {}),
    createdAt: d.createdAt || now(),
    status: "Applied",
  }));
  S.services = (data.services || []).map((s: any) => ({ ...s, createdAt: s.createdAt || now() }));
  S.nodes = (data.nodes || []).map((n: any) => ensureNodeShape(n));
  S.volumes = (data.volumes || []).map((v: any) => ({
    ...v, accessModes: v.accessModes || ["ReadWriteOnce"], status: v.status || "Bound",
  }));
  S.storageClasses = (data.storageClasses || []).map((sc: any) => ({ ...sc }));
  S.events = Array.isArray(data.events) ? data.events.slice() : [];
  S.access = Array.isArray(data.access) ? data.access.slice() : [];
  S.device = Object.assign({ id: "", name: "", pub: "", createdAt: 0, platform: "", fpUserId: "", fpTemplateId: "", fpVerifiedAt: 0 }, data.device || {});
  S.devices = Array.isArray(data.devices) ? JSON.parse(JSON.stringify(data.devices)) : [];
  S.invites = Array.isArray(data.invites) ? JSON.parse(JSON.stringify(data.invites.map((i: any) => ({ ...i, pc: undefined, dc: undefined })))) : [];
  S.deviceLog = Array.isArray(data.deviceLog) ? data.deviceLog.slice() : [];
  S.signalLog = Array.isArray(data.signalLog) ? data.signalLog.slice() : [];
  S.wasiImages = Array.isArray(data.wasiImages) ? JSON.parse(JSON.stringify(data.wasiImages)) : [];
  S.serviceAccounts = Array.isArray(data.serviceAccounts) ? JSON.parse(JSON.stringify(data.serviceAccounts)) : [];
  S.clusterRoles = Array.isArray(data.clusterRoles) ? JSON.parse(JSON.stringify(data.clusterRoles)) : [];
  S.roles = Array.isArray(data.roles) ? JSON.parse(JSON.stringify(data.roles)) : [];
  S.clusterRoleBindings = Array.isArray(data.clusterRoleBindings) ? JSON.parse(JSON.stringify(data.clusterRoleBindings)) : [];
  S.roleBindings = Array.isArray(data.roleBindings) ? JSON.parse(JSON.stringify(data.roleBindings)) : [];
  S.secrets = Array.isArray(data.secrets) ? JSON.parse(JSON.stringify(data.secrets)) : [];
  S.configMaps = Array.isArray(data.configMaps) ? JSON.parse(JSON.stringify(data.configMaps)) : [];
  S.validatingWebhooks = Array.isArray(data.validatingWebhooks) ? JSON.parse(JSON.stringify(data.validatingWebhooks)) : [];
  S.mutatingWebhooks = Array.isArray(data.mutatingWebhooks) ? JSON.parse(JSON.stringify(data.mutatingWebhooks)) : [];
  S.apiAudit = Array.isArray(data.apiAudit) ? data.apiAudit.slice(0, 100) : [];
}

export async function loadAll(): Promise<boolean> {
  await openDatabase();
  const vf = await idbAll("volumeFiles");
  vf.forEach((f: any) => {
    VOL_FILES.set(f.ns + "/" + f.name + f.path, { content: f.content, updatedAt: f.updatedAt });
  });
  const fsFiles = await idbAll("fs");
  fsFiles.forEach((f: any) => {
    VFS_FILES.set(f.path, { content: f.content, updatedAt: f.updatedAt });
  });
  let data: any = await idbGet("cluster", "state");
  let had = false;
  if (!data) {
    try {
      const raw = localStorage.getItem(LEGACY_LS_KEY);
      if (raw) {
        data = JSON.parse(raw);
        localStorage.removeItem(LEGACY_LS_KEY);
      }
    } catch {
      data = null;
    }
  }
  if (data && (Array.isArray(data.deployments) || (data.cluster && Array.isArray(data.cluster.deployments)))) {
    applyLoaded(data.cluster || data);
    had = true;
  }
  bumpVol();
  return had;
}

const SEED_FILES: Record<string, string> = {
  "/work/manifests/greeter.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: greeter
  labels:
    app: greeter
spec:
  replicas: 1
  selector:
    matchLabels:
      app: greeter
  template:
    metadata:
      labels:
        app: greeter
    spec:
      containers:
        - name: greeter
          image: lens/hello-node:latest
          ports:
            - containerPort: 3000
          env:
            - name: GREETING
              value: hello from kubectl
---
apiVersion: v1
kind: Service
metadata:
  name: greeter
spec:
  type: ClusterIP
  selector:
    app: greeter
  ports:
    - port: 80
      targetPort: 3000
`,
  "/work/manifests/worker.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: worker
spec:
  replicas: 1
  selector:
    matchLabels:
      app: worker
  template:
    metadata:
      labels:
        app: worker
    spec:
      containers:
        - name: worker
          image: lens/worker:latest
          env:
            - name: JOB_INTERVAL_MS
              value: "2500"
`,
  "/work/manifests/storage-demo.yaml": `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: reports
  namespace: default
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 2Gi
  storageClassName: fast-ssd
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reports-web
  namespace: default
spec:
  replicas: 1
  selector:
    matchLabels:
      app: reports-web
  template:
    metadata:
      labels:
        app: reports-web
    spec:
      containers:
        - name: reports-web
          image: lens/static-site:latest
          ports:
            - containerPort: 3000
          volumeMounts:
            - name: reports
              mountPath: /data
      volumes:
        - name: reports
          persistentVolumeClaim:
            claimName: reports
`,
  "/work/hello.js": `// Runs as a real Node.js process inside the WebContainer.
// Try: node hello.js
//      node -e "console.log(process.version, process.cwd())"
//      node -e "const fs = require('fs'); console.log(fs.readdirSync('/volumes/default/web-content'))"
const os = require('os');
console.log('hello from', process.version, 'on', os.platform() + '/' + os.arch());
console.log('cwd:', process.cwd());
console.log('argv:', process.argv.join(' '));
`,
  "/work/fetch.js": `// fetch() is the browser's real fetch API.
const res = await fetch('https://example.com/');
console.log('GET https://example.com/ ->', res.status, res.statusText);
`,
  "/work/README.md": `# /work — shell workspace

Everything under /work is persisted in IndexedDB. Mounted PersistentVolumeClaims
are visible under /volumes/<namespace>/<claim>/.

  kubectl get nodes -o wide
  kubectl get pvc -A
  kubectl describe node lens-gpu-1
  kubectl top nodes
  cat /volumes/default/web-content/config.json
  echo "hello" > /volumes/default/web-content/hello.txt
  node hello.js
  node -e "const fs = require('fs'); console.log(fs.readdirSync('/volumes/default/web-content'))"
`,
};

export function seedVfsIfNeeded() {
  const empty = VFS_FILES.size === 0;
  if (!empty) return;
  Object.keys(SEED_FILES).forEach((path) => vfsWrite(path, SEED_FILES[path]));
}

export async function exportBundle() {
  await flushSave();
  const cluster = await idbGet("cluster", "state");
  return {
    format: "lenslite-export",
    version: 2,
    savedAt: now(),
    cluster: cluster || serialize(),
    volumeFiles: volFilesSnapshot(),
    fs: vfsSnapshot(),
  };
}

export async function importBundle(parsed: any) {
  if (!parsed || typeof parsed !== "object") throw new Error("not a LensLite export");
  const legacy = Array.isArray(parsed.deployments);
  if (!legacy && !parsed.cluster) throw new Error("missing cluster state");
  await openDatabase();
  await idbClear("cluster");
  await idbPut("cluster", legacy ? parsed : parsed.cluster, "state");
  if (Array.isArray(parsed.volumeFiles)) {
    await idbClear("volumeFiles");
    for (const f of parsed.volumeFiles) {
      const key = f.key || f.ns + "/" + f.name + f.path;
      await idbPut("volumeFiles", { ns: f.ns, name: f.name, path: f.path, content: f.content, updatedAt: f.updatedAt || now() }, key);
    }
  }
  if (Array.isArray(parsed.fs)) {
    await idbClear("fs");
    for (const f of parsed.fs) {
      await idbPut("fs", { path: f.path, content: f.content, updatedAt: f.updatedAt || now() }, f.path);
    }
  }
}

export async function resetAllData() {
  if (!db) await openDatabase();
  await Promise.all([idbClear("cluster"), idbClear("volumeFiles"), idbClear("fs")]);
  try {
    localStorage.removeItem(LEGACY_LS_KEY);
  } catch {
    /* noop */
  }
}

/* ============================================================
   Events
   ============================================================ */
export function logEvent(kind: string, reason: string, obj: string, msg: string, ns?: string) {
  S.events.unshift({ id: uid("ev"), ts: now(), kind, reason, obj, msg, ns: ns || S.ns });
}

/* ============================================================
   Selectors
   ============================================================ */
export const podsOf = (dep: any) => S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating");
export const runningPodsOf = (dep: any) => S.pods.filter((p) => p.depId === dep.id && p.status === "Running");
export const servicesFor = (dep: any) => S.services.filter((s) => s.depId === dep.id);
export const deploymentById = (id: string | null) => S.deployments.find((d) => d.id === id);
export const serviceById = (id: string | null) => S.services.find((s) => s.id === id);
export const podById = (id: string | null) => S.pods.find((p) => p.id === id);
export const nodeByName = (name: string | null) => S.nodes.find((n) => n.name === name);
export const nodeById = (id: string | null) => S.nodes.find((n) => n.id === id);
export const volumeById = (id: string | null) => S.volumes.find((v) => v.id === id);
export const storageClassById = (id: string | null) => S.storageClasses.find((sc) => sc.id === id);

export function nodeInternalIP(node: any) {
  const a = (node.addresses || []).find((x: any) => x.type === "InternalIP");
  return a ? a.address : "10.42.0.1";
}

export function nodeCapacity(node: any) {
  const cap = node.allocatable || node.capacity || {};
  return {
    cpu: cpuMillis(cap.cpu || 0),
    mem: memBytes(cap.memory || 0),
    gpu: parseInt(cap["nvidia.com/gpu"] || 0, 10),
    pods: parseInt(cap.pods || 110, 10),
    storage: memBytes(cap["ephemeral-storage"] || 0),
  };
}

export function depResources(dep: any) {
  const r = (dep && dep.resources) || {};
  return {
    cpu: cpuMillis(r.cpu || "100m"),
    mem: memBytes(r.memory || "128Mi"),
    gpu: parseInt(r.gpu, 10) || 0,
  };
}

export function nodeUsed(nodeName: string, excludePodId?: string) {
  let cpu = 0, mem = 0, gpu = 0, pods = 0;
  for (const p of S.pods) {
    if (p.nodeName !== nodeName || p.id === excludePodId || p.status === "Terminating" || p.status === "Succeeded") continue;
    const r = depResources(deploymentById(p.depId) || {});
    cpu += r.cpu;
    mem += r.mem;
    gpu += r.gpu;
    pods++;
  }
  return { cpu, mem, gpu, pods };
}

export function nodeUsageInfo(node: any) {
  const cap = nodeCapacity(node);
  const used = nodeUsed(node.name);
  return {
    used,
    cap,
    cpuPct: cap.cpu ? (used.cpu / cap.cpu) * 100 : 0,
    memPct: cap.mem ? (used.mem / cap.mem) * 100 : 0,
    podPct: cap.pods ? (used.pods / cap.pods) * 100 : 0,
    gpuPct: cap.gpu ? (used.gpu / cap.gpu) * 100 : 0,
  };
}

export function clusterCapacity() {
  let cpu = 0, mem = 0, gpu = 0, pods = 0;
  let ucpu = 0, umem = 0, ugpu = 0, upods = 0;
  for (const n of S.nodes) {
    const c = nodeCapacity(n);
    const u = nodeUsed(n.name);
    cpu += c.cpu; mem += c.mem; gpu += c.gpu; pods += c.pods;
    ucpu += u.cpu; umem += u.mem; ugpu += u.gpu; upods += u.pods;
  }
  return { cpu, mem, gpu, pods, ucpu, umem, ugpu, upods };
}

export function endpointsFor(svc: any) {
  const dep = deploymentById(svc.depId);
  if (!dep) return [];
  return runningPodsOf(dep)
    .filter((p) => p.port > 0)
    .map((p) => ({ pod: p, port: p.port }));
}

export function usedByDeployment(vol: any) {
  return S.deployments.filter(
    (d) => d.ns === vol.ns && (d.mounts || []).some((m: any) => (m.claim || m.name) === vol.name),
  );
}

export function matchesQuery(text: string) {
  const q = S.query.trim().toLowerCase();
  return !q || String(text).toLowerCase().includes(q);
}

export const visibleDeployments = () =>
  S.deployments.filter((d) => d.ns === S.ns && matchesQuery(d.name + " " + d.image));
export const visiblePods = () =>
  S.pods.filter((p) => p.ns === S.ns && matchesQuery(p.name + " " + p.image + " " + (p.nodeName || "")));
export const visibleServices = () =>
  S.services.filter((s) => s.ns === S.ns && matchesQuery(s.name + " " + s.depName));
export const visibleVolumes = () =>
  S.volumes.filter((v) => v.ns === S.ns && matchesQuery(v.name + " " + v.storageClass + " " + v.capacity));
export const visibleNodes = () => S.nodes.filter((n) => matchesQuery(n.name + " " + JSON.stringify(n.labels || {})));

export function nodeRoleLabel(node: any) {
  const roles = node.roles && node.roles.length ? node.roles : ["worker"];
  return roles.join(", ");
}

export function shortMesh() {
  return (S.meshUrl || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
}

export function runningCount() {
  return S.pods.filter((p) => p.status === "Running").length;
}

export const SAMPLE_NAMESPACES = ["default", "dev", "prod"];

export function addNamespace(name: string) {
  const ns = String(name || "").trim().toLowerCase();
  if (!validName(ns)) return false;
  if (S.namespaces.includes(ns)) return false;
  S.namespaces.push(ns);
  return true;
}
