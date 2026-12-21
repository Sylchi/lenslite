import { now, uid, stamp, randInt, imageOf } from "./core";
import {
  S,
  deploymentById, podsOf, endpointsFor, logEvent, save, nodeByName,
} from "./store";
import { WebContainerRuntime, getRuntime, setRuntime, pushLog, updateStats } from "./runtime";
import { wasiPods, wasiImageBytes, fingerprintDaemonPod } from "./wasi";
import { toast } from "./toast";

/* ============================================================
   Scheduler + cluster controller
   ============================================================ */

export function podSuffix() {
  const abc = "bcdfghjklmnpqrstvwxz2456789";
  let s = "";
  for (let i = 0; i < 5; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}
export function podName(dep: any) {
  return dep.name + "-" + podSuffix();
}

function nodeInternalIP(node: any) {
  const a = (node.addresses || []).find((x: any) => x.type === "InternalIP");
  return a ? a.address : "10.42.0.1";
}
function nodeCapacity(node: any) {
  const cap = node.allocatable || node.capacity || {};
  return {
    cpu: cpuMs(cap.cpu || 0),
    mem: memBytesLocal(cap.memory || 0),
    gpu: parseInt(cap["nvidia.com/gpu"] || 0, 10),
    pods: parseInt(cap.pods || 110, 10),
    storage: memBytesLocal(cap["ephemeral-storage"] || 0),
  };
}
function cpuMs(v: any) {
  if (typeof v === "number") return Math.round(v * 1000);
  const m = /^([0-9.]+)m$/.exec(String(v == null ? "" : v).trim());
  if (m) return Math.round(parseFloat(m[1]));
  return Math.round(parseFloat(v) * 1000) || 0;
}
function memBytesLocal(v: any) {
  if (typeof v === "number") return v;
  const m = /^([0-9.]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(v == null ? "" : v).trim());
  if (!m) return 0;
  const mult: Record<string, number> = {
    Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776,
    K: 1000, M: 1e6, G: 1e9, T: 1e12,
  };
  return Math.round(parseFloat(m[1]) * (mult[m[2] || ""] || 1));
}
export function depResources(dep: any) {
  const r = (dep && dep.resources) || {};
  return {
    cpu: cpuMs(r.cpu || "100m"),
    mem: memBytesLocal(r.memory || "128Mi"),
    gpu: parseInt(r.gpu, 10) || 0,
  };
}
export function nodeUsed(nodeName: string, excludePodId?: string) {
  let cpu = 0, mem = 0, gpu = 0, pods = 0;
  for (const p of S.pods) {
    if (p.nodeName !== nodeName || p.id === excludePodId || p.status === "Terminating" || p.status === "Succeeded") continue;
    const r = depResources(deploymentById(p.depId) || {});
    cpu += r.cpu; mem += r.mem; gpu += r.gpu; pods++;
  }
  return { cpu, mem, gpu, pods };
}
export function nodeIsSchedulable(node: any) {
  if (!node || node.status !== "Ready" || node.unschedulable) return false;
  return !(node.taints || []).some((t: any) => t.effect === "NoSchedule" || t.effect === "NoExecute");
}
export function nodeFits(node: any, req: any, excludePodId?: string) {
  if (!nodeIsSchedulable(node)) return false;
  const cap = nodeCapacity(node), used = nodeUsed(node.name, excludePodId);
  if (used.pods + 1 > cap.pods) return false;
  if (used.cpu + req.cpu > cap.cpu) return false;
  if (used.mem + req.mem > cap.mem) return false;
  if (req.gpu > 0 && used.gpu + req.gpu > cap.gpu) return false;
  return true;
}
export function scheduleNodeFor(dep: any, excludePodId?: string) {
  const req = depResources(dep);
  const candidates = S.nodes.filter((n) => nodeFits(n, req, excludePodId));
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const ua = nodeUsed(a.name, excludePodId), ub = nodeUsed(b.name, excludePodId);
    const ca = nodeCapacity(a), cb = nodeCapacity(b);
    if (req.gpu > 0) {
      const ga = ca.gpu - ua.gpu - req.gpu, gb = cb.gpu - ub.gpu - req.gpu;
      if (ga !== gb) return ga - gb;
    }
    if (ua.pods !== ub.pods) return ua.pods - ub.pods;
    const fa = (ca.cpu - ua.cpu) / Math.max(1, ca.cpu), fb = (cb.cpu - ub.cpu) / Math.max(1, cb.cpu);
    return fb - fa;
  });
  return candidates[0];
}
function allocPodIP(node: any) {
  const net = node.podNet != null ? node.podNet : S.nodes.indexOf(node) + 1;
  const used = new Set(S.pods.filter((p) => p.nodeName === node.name && p.ip).map((p) => p.ip));
  for (let i = 2; i < 250; i++) {
    const ip = "10.42." + net + "." + i;
    if (!used.has(ip)) return ip;
  }
  return "10.42." + net + ".250";
}
export function assignPodToNode(pod: any, dep: any, node: any) {
  pod.nodeName = node.name;
  pod.ip = allocPodIP(node);
  pod.hostIP = nodeInternalIP(node);
  const dep2 = dep || deploymentById(pod.depId);
  if (dep2 && dep2.mounts) pod.mounts = dep2.mounts.map((m: any) => ({ ...m }));
}
function unschedulableReason(dep: any) {
  const req = depResources(dep);
  if (!S.nodes.length) return "no nodes registered";
  if (req.gpu > 0 && !S.nodes.some((n) => nodeCapacity(n).gpu >= req.gpu)) return "no node has nvidia.com/gpu available";
  if (!S.nodes.some(nodeIsSchedulable)) return "all nodes are tainted or unschedulable";
  return "insufficient cpu/memory on schedulable nodes";
}

export function buildRoutes() {
  const services: Record<string, any> = {};
  for (const svc of S.services) {
    const eps = endpointsFor(svc);
    services[svc.ns + "/" + svc.name] = {
      ns: svc.ns, name: svc.name, clusterIP: svc.clusterIP,
      targets: eps.map((e: any) => ({ pod: e.pod.name, port: e.pod.port })),
    };
  }
  return { services };
}

let routesTimer: any = null;
export async function syncRoutesNow() {
  const runtime = getRuntime();
  if (!runtime) return;
  await runtime.syncRoutes(buildRoutes());
}
export function syncRoutes() {
  clearTimeout(routesTimer);
  routesTimer = setTimeout(() => { void syncRoutesNow(); }, 40);
}

async function startWasiPod(pod: any, dep: any) {
  const img = imageOf(dep);
  pod.status = "Pending";
  pod.ready = false;
  pod.url = null;
  pod.startedAt = now();
  await wasiPods.start(pod, dep, (p: any, code: number, error?: string) => {
    if (p.status === "Terminating") return;
    p.status = "CrashLoopBackOff";
    p.ready = false;
    p.url = null;
    p.cpu = 0;
    p.mem = 0;
    p.restarts = (p.restarts || 0) + 1;
    pushLog(p, stamp() + "  [wasi] module exited with code " + code + (error ? " · " + error : ""));
    updateStats();
    logEvent("Warning", "BackOff", p.name, "Back-off restarting failed WASI module " + dep.name + " in pod " + p.ns + "/" + p.name);
  });
  pod.status = "Running";
  pod.ready = true;
  pod.url = "wasi://" + pod.name;
  pod.cpu = 2;
  pod.mem = Math.max(65536, (wasiImageBytes(img.id)?.length || 0) * 4);
  pushLog(pod, stamp() + "  [pod] " + pod.name + " is running (" + dep.name + ", " + dep.image + " · " + imageOf(dep).label + ")");
  void fingerprintDaemonPod;
}

export async function createPod(dep: any) {
  const runtime = getRuntime();
  const img = imageOf(dep);
  const node = scheduleNodeFor(dep);
  const pod: any = {
    id: uid("pod"), name: podName(dep), depId: dep.id, ns: dep.ns, image: dep.image,
    status: "Pending", ready: false, restarts: 0, createdAt: now(), startedAt: now(),
    port: img.port && runtime ? runtime.allocPort() : 0, url: null, logs: [], cpu: 0, mem: 0,
    nodeName: null, ip: null, hostIP: null,
    mounts: (dep.mounts || []).map((m: any) => ({ ...m })),
  };
  S.pods.push(pod);
  if (!node) {
    logEvent("Warning", "FailedScheduling", pod.name, "0/" + S.nodes.length + " nodes are available: " + unschedulableReason(dep));
    return;
  }
  assignPodToNode(pod, dep, node);
  logEvent("Normal", "Scheduled", pod.name, "Successfully assigned " + pod.ns + "/" + pod.name + " to " + node.name);
  try {
    if (img.wasi) await startWasiPod(pod, dep);
    else if (runtime) await runtime.startPod(pod, dep);
    if (pod.status === "Running") logEvent("Normal", "Started", pod.name, "Started container " + dep.name + " on " + node.name);
  } catch (e: any) {
    pod.status = "CrashLoopBackOff";
    pushLog(pod, stamp() + "  [pod] failed to start: " + (e && e.message ? e.message : String(e)));
    logEvent("Warning", "Failed", pod.name, e && e.message ? e.message : String(e));
  }
  syncRoutes();
}

export async function removePod(pod: any, reason?: string) {
  if (pod.status === "Terminating") return;
  const runtime = getRuntime();
  pod.terminatedAt = now();
  const d = deploymentById(pod.depId);
  logEvent("Normal", "Killing", pod.name, reason || "Stopping container " + (d ? d.name : pod.name));
  if (d && imageOf(d).wasi) await wasiPods.stop(pod);
  else if (runtime) await runtime.stopPod(pod);
}

export async function restartPod(pod: any, dep: any) {
  if (!dep || pod.restarting) return;
  const runtime = getRuntime();
  const img = imageOf(dep);
  pod.restarting = true;
  try {
    if (img.wasi) await wasiPods.stop(pod);
    else if (runtime) await runtime.stopPod(pod);
    const node = scheduleNodeFor(dep, pod.id) || (pod.nodeName ? nodeByName(pod.nodeName) : null);
    if (node) {
      assignPodToNode(pod, dep, node);
      logEvent("Normal", "Scheduled", pod.name, "Successfully assigned " + pod.ns + "/" + pod.name + " to " + node.name);
    } else {
      pod.nodeName = null; pod.ip = null; pod.hostIP = null;
      logEvent("Warning", "FailedScheduling", pod.name, "0/" + S.nodes.length + " nodes are available: " + unschedulableReason(dep));
    }
    pod.port = img.port && runtime ? runtime.allocPort() : 0;
    if (node && (img.wasi || runtime)) {
      if (img.wasi) await startWasiPod(pod, dep);
      else await runtime!.startPod(pod, dep);
      logEvent(pod.status === "Running" ? "Normal" : "Warning", "Restarted", pod.name, "Container " + dep.name + " restarted on " + node.name);
    } else {
      pod.status = "Pending"; pod.ready = false;
    }
  } catch (e: any) {
    pod.status = "CrashLoopBackOff";
    pod.ready = false;
    pushLog(pod, stamp() + "  [pod] failed to start: " + (e && e.message ? e.message : String(e)));
    logEvent("Warning", "Failed", pod.name, e && e.message ? e.message : String(e));
  } finally {
    pod.restarting = false;
    syncRoutes();
  }
}

export const Controller = {
  timer: null as any,
  busy: false,
  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => { void this.reconcile(); }, 1500);
    void this.reconcile();
  },
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  },
  async reconcile() {
    const runtime = getRuntime();
    if (!runtime || this.busy) return;
    this.busy = true;
    S.reconcile.busy = true;
    try {
      for (const dep of S.deployments.slice()) {
        const pods = S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating");
        if (pods.length > dep.replicas) {
          await Promise.all(pods.slice(dep.replicas).map((p) => removePod(p, "Scaled down to " + dep.replicas)));
        }
        if (pods.length < dep.replicas) {
          const n = dep.replicas - pods.length;
          await Promise.all(Array.from({ length: n }, () => createPod(dep)));
        }
        const live = S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating");
        for (const p of live) {
          if (p.status === "Terminating" || p.restarting || p.starting) continue;
          if (p.nodeName && !nodeByName(p.nodeName)) {
            const gone = p.nodeName;
            if (imageOf(dep).wasi) await wasiPods.stop(p);
            else await runtime.stopPod(p);
            p.nodeName = null; p.ip = null; p.hostIP = null; p.status = "Pending"; p.ready = false;
            logEvent("Warning", "Evicted", p.name, "Node " + gone + " is gone — rescheduling");
          }
          if (p.status === "Pending" && !p.nodeName) {
            const node = scheduleNodeFor(dep, p.id);
            if (node) {
              assignPodToNode(p, dep, node);
              logEvent("Normal", "Scheduled", p.name, "Successfully assigned " + p.ns + "/" + p.name + " to " + node.name);
              p.starting = true;
              const startPromise = imageOf(dep).wasi ? startWasiPod(p, dep) : runtime.startPod(p, dep);
              startPromise.then(() => {
                if (p.status === "Running") logEvent("Normal", "Started", p.name, "Started container " + dep.name + " on " + node.name);
              }).catch((e: any) => {
                p.status = "CrashLoopBackOff";
                pushLog(p, stamp() + "  [pod] failed to start: " + (e && e.message ? e.message : String(e)));
                logEvent("Warning", "Failed", p.name, e && e.message ? e.message : String(e));
              }).finally(() => { p.starting = false; syncRoutes(); });
            }
          } else if (p.status === "CrashLoopBackOff" && !p.restartPending) {
            p.restartPending = true;
            setTimeout(async () => {
              p.restartPending = false;
              if (!S.pods.includes(p)) return;
              const d = deploymentById(p.depId);
              if (d) await restartPod(p, d);
            }, 1400);
          }
        }
      }
      const stale = S.pods.filter((p) => p.status === "Terminating" && now() - (p.terminatedAt || 0) > 700);
      if (stale.length) S.pods = S.pods.filter((p) => !stale.includes(p));
      await syncRoutesNow();
      updateStats();
      S.reconcile.last = now();
    } finally {
      this.busy = false;
      S.reconcile.busy = false;
    }
  },
};

export async function bootRuntime() {
  const rt = await WebContainerRuntime.create((line: string) => {
    S.bootLog = [...S.bootLog, line];
  });
  setRuntime(rt);
  rt.onChange = () => { /* Solid's store is reactive; nothing to re-render manually */ };
  rt.onPodExit = (pod: any) => {
    const dep = deploymentById(pod.depId);
    if (dep) {
      logEvent("Warning", "BackOff", pod.name, "Back-off restarting failed container " + dep.name + " in pod " + pod.ns + "/" + pod.name);
    }
  };
  S.meshUrl = rt.meshUrl;
  S.mode = "webcontainer";
  return rt;
}

export function reconcileNow() {
  void Controller.reconcile();
  toast("Reconciling cluster…", "info");
}
