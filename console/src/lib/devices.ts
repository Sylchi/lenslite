/* Peer-to-peer device cluster:
 *   - fixed non-exportable device keys (identity.ts)
 *   - WebUSB fingerprint reader driven by the signed `fingerprint-daemon` WASI pod
 *   - invite / join over direct browser<->browser WebRTC data channels
 *   - mutual challenge signatures: joiner signs inviter's challenge, then the
 *     inviter signs the joiner's nonce; both signatures are verified with the
 *     fixed device public keys
 *   - Web Push is only a doorbell (encrypted RFC 8291 signals via the stateless
 *     Worker forwarder); a compressed copy/paste code is the offline fallback
 */
import { S, save, logEvent } from "./store";
import { now, sleep, uid } from "./core";
import { toast } from "./toast";
import { getOrCreateIdentity, getOrCreateVapidKey, bindFingerprint } from "./identity";
import {
  toB64url, fromB64url, randomBytes, randomId, textEncoder,
  signWithDeviceKey, verifyDeviceSignature,
  deflateB64, inflateB64, deliverPush, ensurePushSubscription, registerServiceWorker,
  pushInboxAll, pushInboxDelete, type PushCapability,
} from "./push";
import { wasiPods, fingerprintDaemonPod } from "./wasi";

/* ============================================================
   Logging
   ============================================================ */
export function devLog(kind: string, text: string) {
  S.deviceLog = [{ id: uid("dl"), ts: now(), kind, text }, ...(S.deviceLog || [])].slice(0, 160);
  save();
}

export function lastFingerprintVerified(): number {
  return S.fingerprint && S.fingerprint.sessionVerified ? S.fingerprint.verifiedAt || 0 : 0;
}

/* ============================================================
   Fingerprint daemon RPC (WASI pod)
   ============================================================ */
async function waitFingerprintDaemon(timeoutMs = 12000): Promise<any> {
  const until = now() + timeoutMs;
  for (;;) {
    const pod = fingerprintDaemonPod();
    if (pod && pod.status === "Running" && wasiPods.running(pod.id)) return pod;
    if (now() > until) throw new Error("fingerprint-daemon WASI pod is not running (check kube-system pods)");
    await sleep(200);
  }
}

async function fpRequest(op: string, params: Record<string, any> = {}, timeoutMs = 60000): Promise<any> {
  const pod = await waitFingerprintDaemon();
  return wasiPods.request(pod.id, op, params, timeoutMs);
}

async function fpReleaseQuiet() {
  try {
    await fpRequest("release", {}, 8000);
  } catch {
    /* device may already be dirty or gone */
  }
}

export function fpDaemonPodInfo() {
  const pod = fingerprintDaemonPod();
  return { pod, running: !!pod && wasiPods.running(pod.id) };
}

/** Prompt for a WebUSB device (click handler) and inspect the daemon's view. */
export async function fpConnectReader(): Promise<boolean> {
  const { requestUsbDevice } = await import("./wasi");
  const picked = await requestUsbDevice();
  if (!picked.ok) {
    S.fingerprint.status = "error";
    S.fingerprint.error = picked.error || "No device selected";
    if (!/No device selected/i.test(S.fingerprint.error)) devLog("fp", "WebUSB request failed: " + S.fingerprint.error);
    return false;
  }
  const d: any = picked.device;
  S.fingerprint.readerName = (d.productName || "Goodix fingerprint reader") + " (" + Number(d.vendorId).toString(16) + ":" + Number(d.productId).toString(16) + ")";
  devLog("fp", "WebUSB device granted: " + S.fingerprint.readerName);
  toast("Fingerprint reader connected", "ok");
  await fpRefreshInfo();
  return true;
}

/** Fetch firmware info + enrolled templates through the WASI daemon. */
export async function fpRefreshInfo(): Promise<any> {
  if (S.fingerprint.busy) return null;
  S.fingerprint.busy = "info";
  S.fingerprint.error = "";
  try {
    const res = await fpRequest("info", {}, 20000);
    if (!res.ok) {
      S.fingerprint.status = "error";
      S.fingerprint.error = res.error || res.code || "reader unavailable";
      S.fingerprint.templates = [];
      devLog("fp", "Reader info failed: " + S.fingerprint.error);
      return res;
    }
    S.fingerprint.status = "connected";
    S.fingerprint.templates = Array.isArray(res.templates) ? res.templates : [];
    S.fingerprint.maxPrints = res.device?.maxPrints || 20;
    S.fingerprint.enrollStages = res.device?.maxEnrollStages || 12;
    const v = res.version || {};
    S.fingerprint.fwVersion = [v.fwType, v.fwVersion, v.mcu, v.sensor].filter(Boolean).join(" · ");
    if (!S.fingerprint.readerName) S.fingerprint.readerName = "Goodix MOC";
    // Adopt an existing enrollment binding if the device does not have one yet.
    const tpls = S.fingerprint.templates;
    if (tpls.length) {
      const bound = tpls.find((t: any) => t.templateId === S.device.fpTemplateId) || tpls[0];
      if (!S.device.fpUserId) {
        S.device.fpUserId = bound.userId;
        S.device.fpTemplateId = bound.templateId;
        S.device.fpVerifiedAt = S.device.fpVerifiedAt || 0;
        save();
      }
    }
    return res;
  } catch (e: any) {
    S.fingerprint.status = "error";
    S.fingerprint.error = e && e.message ? e.message : String(e);
    return { ok: false, error: S.fingerprint.error };
  } finally {
    S.fingerprint.busy = "";
    await fpReleaseQuiet();
  }
}

/** Hardware identity check: identify the user's finger on the reader. */
export async function fpVerify(): Promise<boolean> {
  if (S.fingerprint.busy) return false;
  S.fingerprint.busy = "verify";
  S.fingerprint.error = "";
  S.fingerprint.status = "reading";
  devLog("fp", "identify requested — touch the fingerprint reader");
  try {
    const res = await fpRequest("identify", { timeout_ms: 15000 }, 32000);
    S.fingerprint.lastIdentify = res;
    if (res.ok && res.match) {
      const at = now();
      S.fingerprint.sessionVerified = true;
      S.fingerprint.verifiedAt = at;
      S.fingerprint.status = "verified";
      S.fingerprint.error = "";
      S.device.fpVerifiedAt = at;
      S.device.fpUserId = res.userId;
      S.device.fpTemplateId = res.templateId;
      await bindFingerprint(res.userId, res.templateId, at);
      devLog("fp", "Fingerprint verified · score " + res.score + " · " + res.userId + " · " + res.elapsedMs + "ms");
      logEvent("Normal", "FingerprintVerified", "device/" + S.device.id, "Goodix reader identified enrolled user " + res.userId + " (score " + res.score + ")");
      toast("Fingerprint verified", "ok");
      return true;
    }
    S.fingerprint.status = S.fingerprint.templates.length ? "connected" : "connected";
    if (res.ok && res.match === false) {
      S.fingerprint.error = "Fingerprint not recognised — use an enrolled finger";
    } else if (res.code === "no_finger") {
      S.fingerprint.error = "No finger detected before the timeout — touch the reader and try again";
    } else {
      S.fingerprint.error = res.error || res.code || "identify failed";
    }
    devLog("fp", "Identify failed: " + S.fingerprint.error);
    return false;
  } catch (e: any) {
    S.fingerprint.error = e && e.message ? e.message : String(e);
    S.fingerprint.status = "error";
    return false;
  } finally {
    S.fingerprint.busy = "";
    await fpReleaseQuiet();
  }
}

/** Enroll the user's finger (multi-sample flow) and bind the template to this device. */
export async function fpEnroll(): Promise<boolean> {
  if (S.fingerprint.busy || S.fingerprint.enrolling) return false;
  const identity = await getOrCreateIdentity();
  S.fingerprint.enrolling = true;
  S.fingerprint.busy = "enroll";
  S.fingerprint.status = "enrolling";
  S.fingerprint.error = "";
  S.fingerprint.enrollStage = 0;
  devLog("fp", "Enrollment started — follow the on-reader prompts");
  let ok = false;
  try {
    const begin = await fpRequest("enroll_begin", {}, 25000);
    if (!begin.ok) throw new Error(begin.error || begin.code || "enroll_begin failed");
    const stages = begin.stages || 12;
    S.fingerprint.enrollStages = stages;
    let stage = 0;
    let lastReason = "";
    while (stage < stages) {
      if (!S.fingerprint.enrolling) {
        await fpRequest("enroll_cancel", {}, 15000).catch(() => {});
        throw new Error("Enrollment cancelled");
      }
      S.fingerprint.enrollStage = stage;
      const cap = await fpRequest("enroll_capture", { timeout_ms: 20000 }, 45000);
      if (!cap.ok) {
        if (cap.code === "no_finger") throw new Error("No finger detected before the timeout");
        throw new Error(cap.error || cap.code || "enroll_capture failed");
      }
      if (cap.retry) {
        lastReason = cap.reason || "retry";
        S.fingerprint.error = cap.reason === "coverage" ? "Cover more of the sensor — lift and place your finger again" : cap.reason === "quality" ? "Low quality sample — press firmly and hold still" : cap.reason === "overlap" ? "Too similar to the last sample — move your finger slightly" : "Sample rejected — try again";
        continue;
      }
      S.fingerprint.error = "";
      stage = cap.stage || stage + 1;
      S.fingerprint.enrollStage = stage;
      if (cap.complete) break;
    }
    if (stage < stages) throw new Error("Enrollment ended early (" + lastReason + ")");
    const commit = await fpRequest("enroll_commit", { user_id: "lenslite:" + identity.id }, 25000);
    if (!commit.ok) throw new Error(commit.error || commit.code || "enroll_commit failed");
    const at = now();
    S.fingerprint.templates = Array.isArray(commit.templates) ? commit.templates : S.fingerprint.templates;
    S.fingerprint.sessionVerified = true;
    S.fingerprint.verifiedAt = at;
    S.fingerprint.status = "verified";
    S.fingerprint.error = "";
    S.device.fpVerifiedAt = at;
    S.device.fpUserId = commit.userId;
    S.device.fpTemplateId = commit.templateId;
    await bindFingerprint(commit.userId, commit.templateId, at);
    devLog("fp", "Enrolled template " + String(commit.templateId).slice(0, 12) + "… as " + commit.userId);
    logEvent("Normal", "FingerprintEnrolled", "device/" + S.device.id, "Enrolled Goodix template " + String(commit.templateId).slice(0, 12) + "…");
    toast("Fingerprint enrolled & bound to this device", "ok");
    ok = true;
    return true;
  } catch (e: any) {
    S.fingerprint.error = e && e.message ? e.message : String(e);
    if (!/cancelled/i.test(S.fingerprint.error)) {
      S.fingerprint.status = S.fingerprint.sessionVerified ? "verified" : "connected";
      devLog("fp", "Enrollment failed: " + S.fingerprint.error);
    }
    return false;
  } finally {
    S.fingerprint.enrolling = false;
    S.fingerprint.busy = "";
    await fpReleaseQuiet();
  }
}

export function fpCancelEnroll() {
  if (S.fingerprint.enrolling) {
    S.fingerprint.enrolling = false;
    devLog("fp", "Enrollment cancellation requested");
  }
}

export async function fpDeleteAllTemplates(): Promise<boolean> {
  if (S.fingerprint.busy || S.fingerprint.enrolling) return false;
  S.fingerprint.busy = "delete";
  try {
    const res = await fpRequest("delete_all", {}, 20000);
    if (!res.ok) throw new Error(res.error || res.code || "delete failed");
    S.fingerprint.templates = [];
    S.fingerprint.sessionVerified = false;
    S.device.fpUserId = "";
    S.device.fpTemplateId = "";
    S.device.fpVerifiedAt = 0;
    save();
    devLog("fp", "All fingerprint templates deleted from the reader");
    toast("Templates deleted from reader", "ok");
    return true;
  } catch (e: any) {
    S.fingerprint.error = e && e.message ? e.message : String(e);
    return false;
  } finally {
    S.fingerprint.busy = "";
    await fpReleaseQuiet();
  }
}

/** Gate privileged device operations on the hardware identity. */
export function requireFingerprint(action: string): boolean {
  if (S.fingerprint.sessionVerified && now() - (S.fingerprint.verifiedAt || 0) < 10 * 60 * 1000) return true;
  toast("Verify your fingerprint before " + action, "warn");
  devLog("fp", "Action blocked — fingerprint verification required: " + action);
  return false;
}

/* ============================================================
   Push capability for this device
   ============================================================ */
export async function thisDevicePushCapability(): Promise<{ capability?: PushCapability; error?: string }> {
  const vapid = await getOrCreateVapidKey();
  const res = await ensurePushSubscription(vapid.publicKey);
  if ("error" in res) {
    S.device.pushStatus = "error";
    S.device.pushError = res.error;
    save();
    return { error: res.error };
  }
  const capability: PushCapability = { ...res.capability, vapid };
  S.device.pushStatus = "subscribed";
  S.device.pushError = "";
  S.device.pushEndpoint = capability.endpoint;
  S.device.pushEndpointHost = (() => { try { return new URL(capability.endpoint).hostname; } catch { return ""; } })();
  save();
  return { capability };
}

/* ============================================================
   WebRTC + signaling
   ============================================================ */
type OfferRuntime = {
  invite: any;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  channel: RTCDataChannel | null;
  accepted: boolean;
  peerDeviceId: string | null;
};

type JoinRuntime = {
  invite: any;
  join: any;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  acceptVerified: boolean;
  acceptSig?: string;
};

type PeerEntry = {
  deviceId: string;
  pc: RTCPeerConnection | null;
  channel: RTCDataChannel | null;
  online: boolean;
  rttMs: number;
  pingTimer: any;
  lastPong: number;
  hello?: any;
};

const offerRuntime = new Map<string, OfferRuntime>();
const pendingJoins = new Map<string, JoinRuntime>();
const peers = new Map<string, PeerEntry>();

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const CONTROL_PREFIX = "LL1.";

function encodeControl(obj: any): Promise<string> {
  return deflateB64(JSON.stringify(obj)).then((c) => CONTROL_PREFIX + c);
}

async function decodeControl(code: string): Promise<any> {
  let text = String(code || "").trim();
  const marker = text.indexOf("#join=");
  if (marker >= 0) text = text.slice(marker + 6);
  try {
    const url = new URL(text);
    if (url.hash.startsWith("#join=")) text = url.hash.slice(6);
  } catch { /* raw code */ }
  text = text.trim();
  if (!text.startsWith(CONTROL_PREFIX)) throw new Error("Invite code must start with LL1.");
  const inflated = await inflateB64(text.slice(CONTROL_PREFIX.length));
  return JSON.parse(inflated);
}

function createPeerConnection(): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" });
}

function waitIceGathering(pc: RTCPeerConnection, maxMs = 3000): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, maxMs);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

function waitChannelOpen(dc: RTCDataChannel | null, maxMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!dc) return reject(new Error("no data channel"));
    if (dc.readyState === "open") return resolve();
    const timer = setTimeout(() => reject(new Error("WebRTC data channel did not open within " + Math.round(maxMs / 1000) + "s (no direct path?)")), maxMs);
    const ok = () => {
      clearTimeout(timer);
      dc.removeEventListener("open", ok);
      resolve();
    };
    dc.addEventListener("open", ok);
    dc.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebRTC data channel error"));
    });
  });
}

function clusterSummary() {
  return {
    cluster: "lenslite-local",
    nodes: S.nodes.length,
    nodesReady: S.nodes.filter((n: any) => n.status === "Ready").length,
    pods: S.pods.length,
    podsRunning: S.pods.filter((p: any) => p.status === "Running").length,
    deployments: S.deployments.length,
    services: S.services.length,
    namespaces: S.namespaces.length,
    wasiImages: (S.wasiImages || []).length,
    fingerprintDaemon: (() => { const p = fingerprintDaemonPod(); return p ? p.status : "missing"; })(),
    updatedAt: now(),
  };
}

async function selfPublicInfo() {
  const identity = await getOrCreateIdentity();
  return {
    deviceId: identity.id,
    name: identity.name,
    pub: identity.pub,
    platform: identity.platform,
    fingerprint: {
      verified: !!S.fingerprint.sessionVerified,
      userId: S.device.fpUserId || "",
      templateId: S.device.fpTemplateId || "",
    },
    cluster: clusterSummary(),
  };
}

function ensureDeviceRecord(info: any, patch: any = {}): any {
  let rec = S.devices.find((d: any) => d.id === info.deviceId);
  if (!rec) {
    rec = {
      id: info.deviceId, name: info.name || "Unknown device", pub: info.pub || "", platform: info.platform || "",
      fingerprint: info.fingerprint || null, addedAt: now(), lastSeen: 0, state: "Offline",
      rttMs: null, transport: "webrtc-direct", cluster: info.cluster || null, source: "invite",
    };
    S.devices.push(rec);
  } else {
    if (info.name) rec.name = info.name;
    if (info.platform) rec.platform = info.platform;
    if (info.fingerprint) rec.fingerprint = info.fingerprint;
    if (info.cluster) rec.cluster = info.cluster;
    if (info.pub && rec.pub && info.pub !== rec.pub) {
      // A known device id must not rotate its fixed public key.
      devLog("sec", "Rejected device " + info.deviceId + " — public key mismatch");
      return null;
    }
    if (info.pub && !rec.pub) rec.pub = info.pub;
  }
  Object.assign(rec, patch);
  save();
  return rec;
}

function peerFor(deviceId: string): PeerEntry {
  let p = peers.get(deviceId);
  if (!p) {
    p = { deviceId, pc: null, channel: null, online: false, rttMs: 0, pingTimer: null, lastPong: 0 };
    peers.set(deviceId, p);
  }
  return p;
}

async function sendChannel(channel: RTCDataChannel | null, obj: any) {
  if (!channel || channel.readyState !== "open") return false;
  try {
    channel.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

async function sendHello(deviceId: string, channel: RTCDataChannel) {
  const info = await selfPublicInfo();
  const nonce = toB64url(randomBytes(16));
  const identity = await getOrCreateIdentity();
  const sig = await signWithDeviceKey(identity.key, "lenslite-hello-v1|" + info.deviceId + "|" + nonce + "|" + info.pub);
  await sendChannel(channel, { t: "hello", ...info, nonce, sig });
}

async function attachChannel(deviceId: string, channel: RTCDataChannel, opts: { trusted: boolean }) {
  const entry = peerFor(deviceId);
  entry.channel = channel;
  const setState = async (state: string, online: boolean) => {
    const rec = S.devices.find((d: any) => d.id === deviceId);
    if (rec) {
      rec.state = state;
      rec.lastSeen = now();
      rec.transport = "webrtc-direct";
      save();
    }
    entry.online = online;
  };
  channel.onopen = async () => {
    devLog("p2p", "Direct WebRTC data channel open with " + (S.devices.find((d: any) => d.id === deviceId)?.name || deviceId));
    await setState("Online", true);
    await sendHello(deviceId, channel);
    startPing(entry);
  };
  channel.onclose = async () => {
    devLog("p2p", "Data channel closed with " + (S.devices.find((d: any) => d.id === deviceId)?.name || deviceId));
    await setState("Offline", false);
    stopPing(entry);
  };
  channel.onerror = () => {
    devLog("p2p", "Data channel error with " + deviceId);
  };
  channel.onmessage = (ev) => void handleChannelMessage(entry, ev.data);
  if (channel.readyState === "open") {
    channel.onopen(new Event("open"));
  }
}

function stopPing(entry: PeerEntry) {
  if (entry.pingTimer) {
    clearInterval(entry.pingTimer);
    entry.pingTimer = null;
  }
}

function startPing(entry: PeerEntry) {
  stopPing(entry);
  entry.lastPong = now();
  entry.pingTimer = setInterval(async () => {
    if (!entry.channel || entry.channel.readyState !== "open") return;
    await sendChannel(entry.channel, { t: "ping", ts: now() });
    if (entry.online && now() - entry.lastPong > 15000) {
      entry.online = false;
      const rec = S.devices.find((d: any) => d.id === entry.deviceId);
      if (rec) {
        rec.state = "Offline";
        save();
      }
      devLog("p2p", "No pong from " + (rec?.name || entry.deviceId) + " — marking offline");
    }
  }, 5000);
}

async function handleChannelMessage(entry: PeerEntry, raw: any) {
  let msg: any;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (!msg || !msg.t) return;
  const deviceId = entry.deviceId;
  const rec = S.devices.find((d: any) => d.id === deviceId);
  if (msg.t === "hello") {
    if (msg.deviceId !== deviceId) {
      devLog("sec", "hello device id mismatch on channel (expected " + deviceId + ", got " + msg.deviceId + ")");
      return;
    }
    const valid = await verifyDeviceSignature(msg.pub, "lenslite-hello-v1|" + msg.deviceId + "|" + msg.nonce + "|" + msg.pub, msg.sig);
    if (!valid) {
      devLog("sec", "Rejected hello from " + msg.name + " — signature invalid");
      return;
    }
    if (rec && rec.pub && rec.pub !== msg.pub) {
      devLog("sec", "Rejected hello from " + msg.name + " — fixed device key mismatch");
      return;
    }
    const updated = ensureDeviceRecord(msg, { state: "Online", lastSeen: now(), transport: "webrtc-direct" });
    if (!updated) return;
    entry.hello = msg;
    entry.online = true;
    entry.lastPong = now();
    // Reply with our signed hello so the peer can verify our fixed key too.
    const info = await selfPublicInfo();
    const nonce = toB64url(randomBytes(16));
    const identity = await getOrCreateIdentity();
    const sig = await signWithDeviceKey(identity.key, "lenslite-hello-v1|" + info.deviceId + "|" + nonce + "|" + info.pub);
    await sendChannel(entry.channel, { t: "hello-ack", reply: msg.nonce, ...info, nonce, sig });
    devLog("p2p", "Authenticated peer " + msg.name + " (" + msg.deviceId.slice(0, 12) + "…) · " + (msg.cluster ? msg.cluster.pods + " pods / " + msg.cluster.nodes + " nodes" : "no cluster summary"));
    logEvent("Normal", "PeerConnected", "device/" + msg.deviceId, "Direct WebRTC channel established with " + msg.name + " (hardware fingerprint " + (msg.fingerprint && msg.fingerprint.verified ? "verified" : "unverified") + ")");
    return;
  }
  if (msg.t === "hello-ack") {
    if (msg.deviceId !== deviceId) return;
    const valid = await verifyDeviceSignature(msg.pub, "lenslite-hello-v1|" + msg.deviceId + "|" + msg.nonce + "|" + msg.pub, msg.sig);
    if (!valid) {
      devLog("sec", "hello-ack signature invalid from " + deviceId);
      return;
    }
    if (rec && rec.pub && rec.pub !== msg.pub) {
      devLog("sec", "hello-ack key mismatch from " + deviceId);
      return;
    }
    ensureDeviceRecord(msg, { state: "Online", lastSeen: now(), transport: "webrtc-direct" });
    entry.lastPong = now();
    return;
  }
  if (msg.t === "ping") {
    await sendChannel(entry.channel, { t: "pong", ts: msg.ts });
    return;
  }
  if (msg.t === "pong") {
    entry.lastPong = now();
    entry.rttMs = Math.max(0, now() - Number(msg.ts || now()));
    if (rec) {
      rec.rttMs = entry.rttMs;
      rec.lastSeen = now();
      rec.state = "Online";
      save();
    }
    return;
  }
  if (msg.t === "rpc" && msg.id) {
    const result = await handlePeerRpc(msg.method, msg.params || {});
    await sendChannel(entry.channel, { t: "rpc-result", id: msg.id, ok: true, result });
    return;
  }
  if (msg.t === "rpc-result" && msg.id) {
    const pending = rpcPending.get(msg.id);
    if (pending) {
      rpcPending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(msg.result);
    }
    return;
  }
  if (msg.t === "wake") {
    devLog("signal", "Wake received over data channel from " + (rec?.name || deviceId));
  }
}

const rpcPending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any }>();

async function handlePeerRpc(method: string, params: any): Promise<any> {
  if (method === "cluster-summary") return clusterSummary();
  if (method === "list-pods") {
    return S.pods.map((p: any) => ({ name: p.name, ns: p.ns, status: p.status, image: p.image, nodeName: p.nodeName, restarts: p.restarts || 0 }));
  }
  if (method === "list-nodes") {
    return S.nodes.map((n: any) => ({ name: n.name, roles: n.roles, status: n.status, cpu: n.capacity?.cpu, memory: n.capacity?.memory }));
  }
  if (method === "list-devices") {
    return S.devices.map((d: any) => ({ id: d.id, name: d.name, state: d.state, lastSeen: d.lastSeen }));
  }
  throw new Error("unknown rpc method " + method);
}

export async function peerRpc(deviceId: string, method: string, params: any = {}, timeoutMs = 5000): Promise<any> {
  const entry = peers.get(deviceId);
  if (!entry || !entry.channel || entry.channel.readyState !== "open") throw new Error("peer is not connected");
  const id = randomId("rpc", 6);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rpcPending.delete(id);
      reject(new Error("rpc timeout"));
    }, timeoutMs);
    rpcPending.set(id, { resolve, reject, timer });
    void sendChannel(entry.channel, { t: "rpc", id, method, params });
  });
}

/* ============================================================
   Invite flow (inviter side)
   ============================================================ */
export async function createInvite(): Promise<{ ok: boolean; link?: string; code?: string; pushWarning?: string; error?: string }> {
  if (!requireFingerprint("creating an invite")) return { ok: false, error: "fingerprint verification required" };
  const identity = await getOrCreateIdentity();
  // Expire leftovers from earlier page sessions (their peer connections are gone).
  S.invites = (S.invites || []).map((i: any) => (i.direction !== "join" && i.status === "waiting" && !offerRuntime.has(i.id) ? { ...i, status: "expired" } : i));
  const pc = createPeerConnection();
  const dc = pc.createDataChannel("lenslite", { ordered: true });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceGathering(pc, 3000);
  const push = await thisDevicePushCapability();
  const capability = push.capability || null;
  const inviteId = randomId("inv", 9);
  const invite = {
    v: 1, kind: "invite", id: inviteId, createdAt: now(),
    from: { deviceId: identity.id, name: identity.name, pub: identity.pub, platform: identity.platform, fingerprint: { verified: true, userId: S.device.fpUserId || "", templateId: S.device.fpTemplateId || "" } },
    challenge: toB64url(randomBytes(24)),
    push: capability,
    sdp: pc.localDescription?.sdp || "",
  };
  const code = await encodeControl(invite);
  const link = location.origin + location.pathname + "#join=" + code;
  const rt: OfferRuntime = { invite, pc, dc, channel: dc, accepted: false, peerDeviceId: null };
  offerRuntime.set(inviteId, rt);
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    const rec = S.invites.find((i: any) => i.id === inviteId);
    if (rec) rec.peerState = st;
    if (st === "failed" || st === "disconnected" || st === "closed") {
      devLog("p2p", "Invite " + inviteId.slice(0, 10) + " connection " + st);
    }
  };
  dc.onopen = () => {
    // Channel is attached after the joiner's challenge has been verified.
    if (rt.peerDeviceId) void attachChannel(rt.peerDeviceId, dc, { trusted: true });
  };
  S.invites.unshift({
    id: inviteId, direction: "invite", status: "waiting", peerName: "", createdAt: now(), code, link,
    pushReady: !!capability, challenge: invite.challenge,
  });
  save();
  devLog("invite", "Invite " + inviteId.slice(0, 10) + " created · push doorbell " + (capability ? "ready" : "unavailable (use copy/paste code)"));
  if (!capability) {
    const warning = push.error || "push subscription unavailable";
    devLog("invite", "Push capability unavailable: " + warning + " — the joiner will return a copy/paste code instead");
    return { ok: true, link, code, pushWarning: warning };
  }
  return { ok: true, link, code };
}

async function acceptJoin(inviteId: string, join: any): Promise<{ ok: boolean; sent?: boolean; manualCode?: string; error?: string }> {
  const rt = offerRuntime.get(inviteId);
  const rec = S.invites.find((i: any) => i.id === inviteId);
  if (!rt) {
    const error = "No live invite session for " + inviteId.slice(0, 10) + "… — create a new invite";
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    devLog("join", "Rejected join: " + error);
    return { ok: false, error };
  }
  if (!join || join.kind !== "join" || join.inviteId !== inviteId || !join.from || !join.from.pub || !join.answer) {
    return { ok: false, error: "malformed join payload" };
  }
  // 1. Verify the joining device's signature over the inviter's challenge.
  const joinMsg = "lenslite-join-v1|" + inviteId + "|" + rt.invite.challenge + "|" + join.from.pub + "|" + join.nonce;
  const valid = await verifyDeviceSignature(join.from.pub, joinMsg, join.sig);
  if (!valid) {
    const error = "Joining device's challenge signature did not verify";
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    devLog("sec", "Rejected join from " + (join.from.name || "unknown") + ": " + error);
    return { ok: false, error };
  }
  if (rec) { rec.status = "joining"; rec.peerName = join.from.name || "Unknown device"; rec.peerDeviceId = join.from.deviceId; rec.peerPub = join.from.pub; rec.error = ""; }
  save();
  devLog("join", "Verified challenge signature from " + join.from.name + " (" + String(join.from.deviceId).slice(0, 12) + "…) · nonce " + String(join.nonce).slice(0, 10) + "…");
  // 2. Complete WebRTC: set the remote answer.
  try {
    await rt.pc.setRemoteDescription({ type: "answer", sdp: join.answer });
  } catch (e: any) {
    const error = "setRemoteDescription(answer) failed: " + (e && e.message ? e.message : String(e));
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    devLog("p2p", error);
    return { ok: false, error };
  }
  rt.peerDeviceId = join.from.deviceId;
  rt.accepted = true;
  ensureDeviceRecord(join.from, { state: "Connecting", lastSeen: now(), transport: "webrtc-direct", addedAt: rec?.createdAt || now(), source: "invite" });
  // Attach channel now (it may already be open) — hello authenticates the joiner.
  attachChannel(join.from.deviceId, rt.channel || rt.dc!, { trusted: true });
  // 3. Inviter signs the joiner's nonce + public key: proves this is the same user's own device.
  const identity = await getOrCreateIdentity();
  const acceptMsg = "lenslite-accept-v1|" + inviteId + "|" + join.nonce + "|" + join.from.pub;
  const sig = await signWithDeviceKey(identity.key, acceptMsg);
  const accept = {
    v: 1, kind: "accept", inviteId, sig, nonce: join.nonce,
    from: { deviceId: identity.id, name: identity.name, pub: identity.pub, platform: identity.platform, cluster: clusterSummary() },
  };
  // Compact self-contained accept payload (also used as the copy/paste fallback code).
  const acceptCode = CONTROL_PREFIX + (await deflateB64(JSON.stringify(accept)));
  let sent = false;
  if (join.push) {
    const delivered = await deliverPush(join.push, {
      kind: "accept", inviteId, data: acceptCode,
      from: { deviceId: identity.id, name: identity.name },
      title: "LensLite cluster invite accepted",
      body: identity.name + " signed your join challenge. Open LensLite to finish connecting.",
    }, { ttl: 600 });
    if (delivered.ok) sent = true;
    else devLog("push", "Doorbell accept push failed: " + (delivered.error || "unknown") + " — falling back to copy/paste code");
  }
  const manualCode = acceptCode;
  if (rec) {
    rec.status = "accepted";
    rec.error = "";
    rec.acceptedAt = now();
    rec.sent = sent;
    rec.acceptCode = sent ? "" : manualCode;
  }
  save();
  logEvent("Normal", "InviteSigned", "device/" + identity.id, "Signed join nonce for " + join.from.name + " — mutual device authentication complete");
  devLog("join", "Signed joining device's nonce · accept " + (sent ? "sent through push doorbell" : "ready as copy/paste code"));
  // Wait briefly for the data channel so the UI can report online.
  const channelReady = await waitChannelOpen(rt.channel || rt.dc, 12000).then(() => true).catch(() => false);
  if (channelReady) {
    const d = S.devices.find((x: any) => x.id === join.from.deviceId);
    if (d) { d.state = "Online"; d.lastSeen = now(); save(); }
    devLog("p2p", "Direct WebRTC channel established with " + join.from.name);
  } else {
    devLog("p2p", "Accept signature delivered, but the data channel has not opened yet — ICE may still be negotiating");
  }
  return { ok: true, sent, manualCode };
}

/** Manual fallback: inviter pastes the joiner's LL1 code. */
export async function submitManualJoin(inviteId: string, code: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const join = await decodeControl(code);
    if (join.kind !== "join") return { ok: false, error: "That is not a join response code" };
    const res = await acceptJoin(inviteId, join);
    return { ok: res.ok, error: res.error };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/* ============================================================
   Join flow (joining device side)
   ============================================================ */
export async function joinWithInvite(codeOrLink: string): Promise<{ ok: boolean; sent?: boolean; manualCode?: string; error?: string; inviter?: string }> {
  if (!requireFingerprint("joining a cluster")) return { ok: false, error: "fingerprint verification required" };
  let invite: any;
  try {
    invite = await decodeControl(codeOrLink);
  } catch (e: any) {
    return { ok: false, error: "Invalid invite: " + (e && e.message ? e.message : String(e)) };
  }
  if (!invite || invite.kind !== "invite" || !invite.id || !invite.from || !invite.from.pub || !invite.sdp) {
    return { ok: false, error: "Invite payload is missing required fields" };
  }
  if (invite.from.deviceId === (await getOrCreateIdentity()).id) {
    return { ok: false, error: "This invite was created by this same device" };
  }
  const identity = await getOrCreateIdentity();
  const pc = createPeerConnection();
  const jr: JoinRuntime = { invite, join: null, pc, channel: null, acceptVerified: false };
  pc.ondatachannel = (ev) => {
    jr.channel = ev.channel;
    if (jr.join) void attachChannel(jr.invite.from.deviceId, ev.channel, { trusted: false });
    // Buffer channel until hello: attachChannel immediately, trust is granted by the verified accept signature.
  };
  try {
    await pc.setRemoteDescription({ type: "offer", sdp: invite.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceGathering(pc, 3000);
  } catch (e: any) {
    const error = "WebRTC negotiation failed: " + (e && e.message ? e.message : String(e));
    return { ok: false, error };
  }
  const nonce = toB64url(randomBytes(24));
  const joinMsg = "lenslite-join-v1|" + invite.id + "|" + invite.challenge + "|" + identity.pub + "|" + nonce;
  const sig = await signWithDeviceKey(identity.key, joinMsg);
  const push = await thisDevicePushCapability();
  const join = {
    v: 1, kind: "join", inviteId: invite.id,
    from: {
      deviceId: identity.id, name: identity.name, pub: identity.pub, platform: identity.platform,
      fingerprint: { verified: true, userId: S.device.fpUserId || "", templateId: S.device.fpTemplateId || "" },
    },
    answer: pc.localDescription?.sdp || "",
    sig, nonce,
    push: push.capability || null,
  };
  jr.join = join;
  pendingJoins.set(invite.id, jr);
  if (jr.channel) void attachChannel(invite.from.deviceId, jr.channel, { trusted: false });
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    const rec = S.invites.find((i: any) => i.id === invite.id && i.direction === "join");
    if (rec) rec.peerState = st;
    if (st === "failed") devLog("p2p", "Join connection failed — direct ICE path unavailable");
  };
  const rec: any = {
    id: invite.id, direction: "join", status: "waiting-accept", peerName: invite.from.name || "Unknown device", createdAt: now(),
    peerDeviceId: invite.from.deviceId, peerPub: invite.from.pub, inviterPush: !!invite.push, pushReady: !!push.capability,
    fallbackCode: null,
  };
  S.invites = [rec, ...S.invites.filter((i: any) => i.id !== invite.id)];
  save();
  devLog("join", "Invite decoded · inviter " + invite.from.name + " · signed challenge " + String(invite.challenge).slice(0, 10) + "… · nonce " + nonce.slice(0, 10) + "…");
  let sent = false;
  let manualCode: string | undefined;
  const signalData = await encodeControl(join);
  if (invite.push) {
    const delivered = await deliverPush(invite.push, {
      kind: "join", inviteId: invite.id, data: signalData,
      from: { deviceId: identity.id, name: identity.name },
      title: "LensLite cluster invite", body: identity.name + " wants to join your cluster. Open LensLite to approve the mutual challenge.",
    }, { ttl: 600, urgency: "high" });
    if (delivered.ok) sent = true;
    else devLog("push", "Doorbell join push failed: " + (delivered.error || "unknown") + " — use the copy/paste join code instead");
  } else {
    devLog("push", "Invite carries no push capability — use the copy/paste join code");
  }
  if (sent) {
    rec.status = "waiting-accept";
  } else {
    rec.status = "manual";
    manualCode = CONTROL_PREFIX + signalData;
    rec.fallbackCode = manualCode;
  }
  save();
  return { ok: true, sent, manualCode, inviter: invite.from.name };
}

/** Manual fallback: joiner pastes the inviter's accept code. */
export async function submitManualAccept(code: string): Promise<{ ok: boolean; error?: string }> {
  try {
    let obj = await decodeControl(code);
    if (obj && obj.body && obj.kind === "accept") obj = await decodeControl(obj.body);
    if (!obj || obj.kind !== "accept") return { ok: false, error: "That is not an accept response code" };
    const r = await handleAcceptSignal(obj);
    return r;
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function handleAcceptSignal(accept: any): Promise<{ ok: boolean; error?: string }> {
  if (!accept || accept.kind !== "accept") return { ok: false, error: "not an accept signal" };
  const jr = pendingJoins.get(accept.inviteId);
  const rec = S.invites.find((i: any) => i.id === accept.inviteId && i.direction === "join");
  if (!jr) {
    const error = "No pending join session for invite " + String(accept.inviteId || "").slice(0, 10) + "… (it may have expired after a reload)";
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    return { ok: false, error };
  }
  const expectedPub = jr.invite.from.pub;
  if (accept.from && (accept.from.deviceId !== jr.invite.from.deviceId || accept.from.pub !== expectedPub)) {
    const error = "Accept came from a different device key than the invite";
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    devLog("sec", error);
    return { ok: false, error };
  }
  const msg = "lenslite-accept-v1|" + accept.inviteId + "|" + jr.join.nonce + "|" + jr.join.from.pub;
  const valid = await verifyDeviceSignature(expectedPub, msg, accept.sig);
  if (!valid) {
    const error = "Inviter's signature over our nonce did not verify";
    if (rec) { rec.status = "error"; rec.error = error; }
    save();
    devLog("sec", error);
    return { ok: false, error };
  }
  jr.acceptVerified = true;
  jr.acceptSig = accept.sig;
  const info = accept.from || jr.invite.from;
  ensureDeviceRecord({ ...info, deviceId: jr.invite.from.deviceId, cluster: info.cluster || null }, {
    state: jr.channel && jr.channel.readyState === "open" ? "Online" : "Connecting",
    lastSeen: now(), transport: "webrtc-direct", addedAt: now(), source: "joined",
  });
  // Attach / promote channel now that the inviter has proven possession of its fixed key.
  if (jr.channel) {
    const entry = peerFor(jr.invite.from.deviceId);
    if (entry.channel !== jr.channel) await attachChannel(jr.invite.from.deviceId, jr.channel, { trusted: true });
    else if (jr.channel.readyState === "open") {
      const d = S.devices.find((x: any) => x.id === jr.invite.from.deviceId);
      if (d) { d.state = "Online"; d.lastSeen = now(); save(); }
      void sendHello(jr.invite.from.deviceId, jr.channel);
    }
  }
  if (rec) { rec.status = "accepted"; rec.error = ""; rec.acceptedAt = now(); }
  save();
  devLog("sec", "Verified inviter's signature over our nonce · mutual device authentication complete with " + info.name);
  logEvent("Normal", "DeviceTrusted", "device/" + jr.invite.from.deviceId, "Mutually authenticated trusted device " + info.name + " over direct WebRTC");
  toast("Device joined: " + info.name, "ok");
  return { ok: true };
}

/* ============================================================
   Incoming push / doorbell handling
   ============================================================ */
const seenSignals = new Set<string>();

export async function handlePushPayload(payload: any): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const env = payload.t === "lenslite" ? payload : payload;
  const signal = env.signal || env;
  const key = String(env.id || payload.id || "") + ":" + String(signal.kind || "");
  if (seenSignals.has(key)) return;
  seenSignals.add(key);
  if (seenSignals.size > 200) {
    const first = seenSignals.values().next().value;
    if (first) seenSignals.delete(first);
  }
  const fromName = signal.from && signal.from.name ? signal.from.name : "unknown device";
  S.signalLog = [{ id: uid("sig"), ts: now(), kind: signal.kind || "signal", from: fromName, summary: signal.title || signal.body || "" }, ...(S.signalLog || [])].slice(0, 100);
  save();
  if (!signal || !signal.kind) return;
  devLog("signal", "Doorbell: " + signal.kind + " from " + fromName);
  if (signal.kind === "accept") {
    try {
      let obj: any = null;
      if (signal.data) {
        obj = await decodeControl(signal.data);
        if (obj && obj.body && obj.kind !== "accept") obj = await decodeControl(obj.body);
      } else {
        // Compact form: accept fields inline in the signal.
        obj = { kind: "accept", inviteId: signal.inviteId, sig: signal.sig, nonce: signal.nonce, from: signal.from };
      }
      if (obj && obj.kind === "accept") await handleAcceptSignal(obj);
    } catch (e: any) {
      devLog("signal", "Could not process accept signal: " + (e && e.message ? e.message : String(e)));
    }
    return;
  }
  if (signal.kind === "join") {
    try {
      if (!signal.data) return;
      const join = await decodeControl(signal.data);
      if (join && join.kind === "join") await acceptJoin(join.inviteId, join);
    } catch (e: any) {
      devLog("signal", "Could not process join signal: " + (e && e.message ? e.message : String(e)));
    }
    return;
  }
  if (signal.kind === "wake") {
    devLog("signal", "Wake doorbell from " + fromName);
    return;
  }
}

async function drainPushInbox() {
  const items = await pushInboxAll();
  for (const item of items) {
    try {
      await handlePushPayload(item.payload);
    } catch {
      /* keep processing */
    }
    await pushInboxDelete(item.id);
  }
}

/** Wire the service worker + push inbox. Safe to call once during boot. */
export async function initDeviceLayer(): Promise<void> {
  try {
    await registerServiceWorker();
  } catch {
    /* service worker optional */
  }
  if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
    navigator.serviceWorker.addEventListener("message", (ev: any) => {
      const data = ev.data || {};
      if (data.type === "lenslite-push" && data.payload) void handlePushPayload(data.payload);
      if (data.type === "lenslite-wake") {
        devLog("signal", "Notification clicked — waking console");
        void drainPushInbox();
      }
    });
  }
  void drainPushInbox();
}

/* ============================================================
   Device management
   ============================================================ */
export function removeDevice(id: string) {
  const rec = S.devices.find((d: any) => d.id === id);
  const entry = peers.get(id);
  if (entry) {
    stopPing(entry);
    try { entry.channel?.close(); } catch { /* ignore */ }
    try { entry.pc?.close(); } catch { /* ignore */ }
    peers.delete(id);
  }
  S.devices = S.devices.filter((d: any) => d.id !== id);
  save();
  if (rec) devLog("p2p", "Removed device " + rec.name + " (" + id.slice(0, 12) + "…)");
}

export function cancelInvite(id: string) {
  const rt = offerRuntime.get(id);
  if (rt) {
    try { rt.pc.close(); } catch { /* ignore */ }
    offerRuntime.delete(id);
  }
  const rec = S.invites.find((i: any) => i.id === id);
  if (rec) rec.status = "cancelled";
  if (rec && rec.direction === "join") {
    const jr = pendingJoins.get(id);
    if (jr) {
      try { jr.pc.close(); } catch { /* ignore */ }
      pendingJoins.delete(id);
    }
  }
  save();
}

export function closeInvite(id: string) {
  S.invites = S.invites.filter((i: any) => i.id !== id);
  save();
}

export function clearDeviceLog() {
  S.deviceLog = [];
  S.signalLog = [];
  save();
}

export function onlinePeerCount(): number {
  return S.devices.filter((d: any) => d.state === "Online").length;
}
