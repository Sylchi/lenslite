/* In-browser WASI Preview 1 runtime + signed image store.
 *
 * Workloads flagged `wasi` in the image catalog are wasm32-wasip1 modules. They
 * execute in a dedicated Web Worker (see wasi-worker.js) so blocking WASI
 * stdin reads never freeze the page. The `lens` host module bridges WebUSB
 * bulk transfers from the guest to the page's WebUSB device handle.
 */
import workerSrc from "./wasi-worker.js?raw";
import { FP_DAEMON_WASM_B64, FP_DAEMON_VERSION } from "./fp-daemon.generated";
import { S, save } from "./store";
import { now, stamp } from "./core";
import { getOrCreateIdentity } from "./identity";
import { sha256Hex, signWithDeviceKey, verifyDeviceSignature, textEncoder } from "./push";

const USB_CTRL_OFFSET = 65536;
const USB_SAB_SIZE = 65536 + 64;
const STDIN_SAB_SIZE = 32 + 8192;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let fpBytesCache: Uint8Array | null = null;
export function fpDaemonBytes(): Uint8Array {
  if (!fpBytesCache) fpBytesCache = b64ToBytes(FP_DAEMON_WASM_B64);
  return fpBytesCache;
}

export function wasiImageBytes(imageId: string): Uint8Array | null {
  if (imageId === "fingerprint-daemon") return fpDaemonBytes();
  return null;
}

export function wasiImageRef(imageId: string): string {
  if (imageId === "fingerprint-daemon") return "lens/fingerprint-daemon:" + FP_DAEMON_VERSION;
  return "lens/" + imageId + ":latest";
}

function imageSignMessage(name: string, version: string, sha: string): string {
  return "lenslite-wasi-image-v1|" + name + "|" + version + "|" + sha;
}

/** Make sure the embedded WASI images are signed with this device's
 * non-exportable identity key and recorded in the cluster image store. */
export async function ensureWasiImages(): Promise<void> {
  const identity = await getOrCreateIdentity();
  const bytes = fpDaemonBytes();
  const sha = await sha256Hex(bytes);
  const msg = imageSignMessage("fingerprint-daemon", FP_DAEMON_VERSION, sha);
  const existing = (S.wasiImages || []).find((i: any) => i.name === "fingerprint-daemon");
  let valid = false;
  if (existing && existing.sha256 === sha && existing.signature && existing.signedByPub === identity.pub) {
    valid = await verifyDeviceSignature(identity.pub, msg, existing.signature);
  }
  if (!valid) {
    const signature = await signWithDeviceKey(identity.key, msg);
    const rec = {
      name: "fingerprint-daemon",
      ref: wasiImageRef("fingerprint-daemon"),
      version: FP_DAEMON_VERSION,
      runtime: "wasi-preview1",
      mediaType: "application/wasm",
      size: bytes.length,
      sha256: sha,
      signature,
      sigAlg: "ES256",
      signedBy: identity.id,
      signedByPub: identity.pub,
      signedAt: now(),
      imports: ["wasi_snapshot_preview1", "lens:usb", "lens:log"],
    };
    const rest = (S.wasiImages || []).filter((i: any) => i.name !== "fingerprint-daemon");
    S.wasiImages = [...rest, rec];
    save();
  }
}

/** Verify the embedded bytes match a signature made by this cluster's device
 * identity before the runtime instantiates them. */
export async function verifyWasiImage(name: string, bytes: Uint8Array, version: string): Promise<{ ok: boolean; record?: any; error?: string }> {
  const sha = await sha256Hex(bytes);
  const rec = (S.wasiImages || []).find((i: any) => i.name === name && i.sha256 === sha);
  if (!rec) return { ok: false, error: "no signed image record matches sha256 " + sha.slice(0, 16) + "…" };
  const identity = await getOrCreateIdentity();
  if (rec.signedByPub !== identity.pub) return { ok: false, error: "image was signed by a different device key" };
  const ok = await verifyDeviceSignature(identity.pub, imageSignMessage(name, version, sha), rec.signature);
  if (!ok) return { ok: false, error: "image signature verification failed" };
  return { ok: true, record: rec };
}

type PendingRpc = {
  id: number;
  op: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: any;
};

type UsbHandle = { device: any };

export class WasiPod {
  pod: any;
  dep: any;
  bytes: Uint8Array;
  imageId: string;
  worker: Worker | null = null;
  workerUrl = "";
  usbSab: SharedArrayBuffer;
  stdinSab: SharedArrayBuffer;
  usbData: Uint8Array;
  usbCtrl: Int32Array;
  stdinCtrl: Int32Array;
  stdinData: Uint8Array;
  pending = new Map<number, PendingRpc>();
  chain: Promise<any> = Promise.resolve();
  nextId = 1;
  usbTimer: any = null;
  usbBusy = false;
  usbError = "";
  handles = new Map<number, UsbHandle>();
  nextHandle = 1;
  started = false;
  stopped = false;
  onLog: (line: string) => void;
  onExit: (code: number, error?: string) => void;

  constructor(pod: any, dep: any, bytes: Uint8Array, onLog: (line: string) => void, onExit: (code: number, error?: string) => void) {
    this.pod = pod;
    this.dep = dep;
    this.bytes = bytes;
    this.imageId = dep.image;
    this.onLog = onLog;
    this.onExit = onExit;
    this.usbSab = new SharedArrayBuffer(USB_SAB_SIZE);
    this.stdinSab = new SharedArrayBuffer(STDIN_SAB_SIZE);
    this.usbData = new Uint8Array(this.usbSab, 0, 65536);
    this.usbCtrl = new Int32Array(this.usbSab, USB_CTRL_OFFSET, 16);
    this.stdinCtrl = new Int32Array(this.stdinSab, 0, 8);
    this.stdinData = new Uint8Array(this.stdinSab, 32);
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      try {
        const blob = new Blob([workerSrc], { type: "text/javascript" });
        this.workerUrl = URL.createObjectURL(blob);
        this.worker = new Worker(this.workerUrl);
      } catch (e: any) {
        reject(new Error("could not create WASI worker: " + (e && e.message ? e.message : String(e))));
        return;
      }
      this.worker.onerror = (ev: any) => {
        const msg = ev && ev.message ? ev.message : "WASI worker error";
        this.onLog("worker error: " + msg);
        fail(new Error(msg));
        if (this.started && !this.stopped) this.onExit(1, msg);
      };
      this.worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data || {};
        if (msg.type === "started") {
          if (!settled) {
            settled = true;
            this.started = true;
            resolve();
          }
          return;
        }
        if (msg.type === "log") {
          this.onLog(String(msg.text || ""));
          return;
        }
        if (msg.type === "stdout") {
          this.handleStdout(String(msg.line || ""));
          return;
        }
        if (msg.type === "exit") {
          this.onLog("module exited with code " + msg.code);
          if (!settled) fail(new Error("WASI module exited before becoming ready (code " + msg.code + ")"));
          if (this.started && !this.stopped) this.onExit(msg.code | 0);
          return;
        }
        if (msg.type === "error") {
          this.onLog("module error: " + String(msg.error || ""));
          if (!settled) fail(new Error(String(msg.error || "WASI module failed")));
          if (this.started && !this.stopped) this.onExit(1, String(msg.error || ""));
        }
      };
      const env = [
        "POD_NAME=" + this.pod.name,
        "NAMESPACE=" + this.pod.ns,
        "DEPLOYMENT=" + this.dep.name,
        "LENS_WASI_PREVIEW=1",
        ...Object.entries(this.dep.env || {}).map(([k, v]) => k + "=" + String(v)),
      ];
      this.worker.postMessage({
        type: "init",
        wasm: this.bytes,
        usbSab: this.usbSab,
        stdinSab: this.stdinSab,
        args: [],
        env,
      });
      this.usbTimer = setInterval(() => this.pumpUsb(), 4);
      setTimeout(() => fail(new Error("WASI module did not start within 8s")), 8000);
    });
  }

  handleStdout(line: string) {
    if (!line) return;
    // JSON-RPC response line?
    if (line.startsWith("{") && line.indexOf("\"id\"") >= 0) {
      try {
        const obj = JSON.parse(line);
        if (typeof obj.id === "number" && this.pending.has(obj.id)) {
          const p = this.pending.get(obj.id)!;
          clearTimeout(p.timer);
          this.pending.delete(obj.id);
          this.onLog("rpc " + p.op + (obj.ok ? " → ok" : " → " + (obj.code || "error") + ": " + (obj.error || "")));
          p.resolve(obj);
          return;
        }
      } catch {
        /* not JSON, fall through to log */
      }
    }
    if (line.indexOf("\"event\":\"ready\"") >= 0) {
      try {
        const evt = JSON.parse(line);
        this.onLog("daemon ready · service=" + evt.service + " version=" + evt.version + " wasi=" + evt.wasi);
        return;
      } catch {
        /* fall through */
      }
    }
    this.onLog(line);
  }

  request(op: string, params: Record<string, any> = {}, timeoutMs = 60000): Promise<any> {
    const run = () => this.sendRequest(op, params, timeoutMs);
    const result = this.chain.then(run, run);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  private sendRequest(op: string, params: Record<string, any>, timeoutMs: number): Promise<any> {
    if (this.stopped || !this.worker) return Promise.reject(new Error("WASI pod is not running"));
    const id = this.nextId++;
    const line = JSON.stringify({ id, op, ...params }) + "\n";
    const bytes = textEncoder.encode(line);
    if (bytes.length > this.stdinData.length) return Promise.reject(new Error("request too large for stdin mailbox"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("WASI RPC '" + op + "' timed out after " + Math.round(timeoutMs / 1000) + "s"));
      }, Math.max(1000, timeoutMs));
      this.pending.set(id, { id, op, resolve, reject, timer });
      // Publish one line through the shared-memory stdin mailbox and wake the worker.
      this.stdinData.fill(0, 0, Math.min(this.stdinData.length, bytes.length + 1));
      this.stdinData.set(bytes, 0);
      Atomics.store(this.stdinCtrl, 1, bytes.length);
      Atomics.add(this.stdinCtrl, 0, 1);
      Atomics.notify(this.stdinCtrl, 0);
    });
  }

  /* ---------- WebUSB host bridge ---------- */
  usb(): any {
    return (navigator as any).usb || null;
  }

  async grantedDevices(): Promise<any[]> {
    const usb = this.usb();
    if (!usb || !usb.getDevices) return [];
    try {
      return await usb.getDevices();
    } catch {
      return [];
    }
  }

  pumpUsb() {
    if (this.stopped || this.usbBusy) return;
    if (Atomics.load(this.usbCtrl, 0) !== 1) return;
    this.usbBusy = true;
    // Snapshot the request fields before awaiting, then answer through the SAB.
    const op = Atomics.load(this.usbCtrl, 1) | 0;
    const handle = Atomics.load(this.usbCtrl, 2) | 0;
    const ep = Atomics.load(this.usbCtrl, 3) | 0;
    const len = Atomics.load(this.usbCtrl, 4) | 0;
    const timeout = Atomics.load(this.usbCtrl, 6) | 0;
    const dataCopy = new Uint8Array(this.usbData.subarray(0, Math.max(0, Math.min(len, this.usbData.length))));
    this.usbError = "";
    this.handleUsbRequest(op, handle, ep, len, timeout, dataCopy)
      .then((result) => {
        Atomics.store(this.usbCtrl, 5, result | 0);
        Atomics.store(this.usbCtrl, 0, 2);
        Atomics.notify(this.usbCtrl, 0);
      })
      .catch((e: any) => {
        this.usbError = e && e.message ? e.message : String(e);
        Atomics.store(this.usbCtrl, 5, -1);
        Atomics.store(this.usbCtrl, 0, 2);
        Atomics.notify(this.usbCtrl, 0);
      })
      .finally(() => {
        this.usbBusy = false;
      });
  }

  writeUsbData(bytes: Uint8Array): void {
    const n = Math.min(bytes.length, this.usbData.length);
    this.usbData.set(bytes.subarray(0, n), 0);
  }

  async handleUsbRequest(op: number, handle: number, ep: number, len: number, timeout: number, data: Uint8Array): Promise<number> {
    const usb = this.usb();
    if (op === 8) {
      // usb_list
      const devs = await this.grantedDevices();
      const list = devs.map((d: any) => ({
        vendorId: d.vendorId,
        productId: d.productId,
        productName: d.productName || "",
        manufacturerName: d.manufacturerName || "",
        serialNumber: d.serialNumber || "",
        vid: "0x" + Number(d.vendorId).toString(16).padStart(4, "0"),
        pid: "0x" + Number(d.productId).toString(16).padStart(4, "0"),
      }));
      this.writeUsbData(textEncoder.encode(JSON.stringify(list)));
      return Math.min(textEncoder.encode(JSON.stringify(list)).length, this.usbData.length);
    }
    if (op === 7) {
      // usb_last_error
      const bytes = textEncoder.encode(this.usbError || "unknown usb error");
      this.writeUsbData(bytes);
      return Math.min(bytes.length, this.usbData.length);
    }
    if (op === 1) {
      // usb_open(index)
      if (!usb) {
        this.usbError = "WebUSB is not available in this browser";
        return -1;
      }
      const devs = await this.grantedDevices();
      const dev = devs[handle];
      if (!dev) {
        this.usbError = "No WebUSB device granted. Use Connect fingerprint reader first.";
        return -1;
      }
      try {
        if (!dev.opened) await dev.open();
        if (!dev.configuration || dev.configuration.configurationValue !== 1) {
          try { await dev.selectConfiguration(1); } catch { /* may already be configured */ }
        }
        try {
          await dev.claimInterface(0);
        } catch (e: any) {
          if (!/already claimed/i.test(String(e && e.message))) throw e;
        }
        const h = this.nextHandle++;
        this.handles.set(h, { device: dev });
        return h;
      } catch (e: any) {
        this.usbError = e && e.message ? e.message : String(e);
        return -1;
      }
    }
    const entry = this.handles.get(handle);
    if (op === 2) {
      // usb_close
      if (entry) {
        try { await entry.device.close(); } catch { /* already closed */ }
        this.handles.delete(handle);
      }
      return 0;
    }
    if (!entry) {
      this.usbError = "invalid usb handle";
      return -1;
    }
    const dev = entry.device;
    if (op === 4) {
      // usb_release (leave the device open; usb_close follows)
      try { await dev.releaseInterface(0); } catch { /* interface may be gone */ }
      return 0;
    }
    if (op === 3) {
      // usb_reset: Goodix MOC re-enumerates, so release, reset, wait, re-open.
      const vid = dev.vendorId;
      const pid = dev.productId;
      const serial = dev.serialNumber;
      try { await dev.releaseInterface(0); } catch { /* ignore */ }
      try { await dev.close(); } catch { /* ignore */ }
      try { await dev.reset(); } catch { /* reset can reject as the device re-enumerates */ }
      await new Promise((r) => setTimeout(r, 450));
      try {
        const fresh = (await this.grantedDevices()).find((d: any) => d.vendorId === vid && d.productId === pid && (!serial || d.serialNumber === serial)) || (await this.grantedDevices())[0];
        if (!fresh) {
          this.usbError = "fingerprint reader did not re-enumerate after reset";
          return -1;
        }
        await fresh.open();
        try { await fresh.selectConfiguration(1); } catch { /* default config */ }
        await fresh.claimInterface(0);
        entry.device = fresh;
        return 0;
      } catch (e: any) {
        this.usbError = e && e.message ? e.message : String(e);
        return -1;
      }
    }
    if (op === 5) {
      // usb_bulk_out
      try {
        const result: any = await dev.transferOut(ep & 0x0f, data);
        return result && typeof result.bytesWritten === "number" ? result.bytesWritten : data.length;
      } catch (e: any) {
        this.usbError = e && e.message ? e.message : String(e);
        return -1;
      }
    }
    if (op === 6) {
      // usb_bulk_in with a host-side timeout race; a timed-out transfer is
      // abandoned and aborted by the next usb_reset.
      const cap = Math.max(1, Math.min(len, this.usbData.length));
      const wait = Math.max(250, timeout);
      let timer: any;
      try {
        const res: any = await Promise.race([
          dev.transferIn(ep & 0x0f, cap),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ __timeout: true }), wait);
          }),
        ]);
        clearTimeout(timer);
        if (res && res.__timeout) return 0;
        const view: DataView | undefined = res && res.data;
        if (!view || !view.byteLength) return 0;
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        this.writeUsbData(bytes);
        return bytes.length;
      } catch (e: any) {
        clearTimeout(timer);
        const name = e && e.name ? e.name : "";
        if (name === "TimeoutError") return 0;
        this.usbError = e && e.message ? e.message : String(e);
        return -1;
      }
    }
    return -1;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.usbTimer);
    try { Atomics.store(this.stdinCtrl, 2, 1); Atomics.add(this.stdinCtrl, 0, 1); Atomics.notify(this.stdinCtrl, 0); } catch { /* ignore */ }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("WASI pod stopped"));
    }
    this.pending.clear();
    try { this.worker?.terminate(); } catch { /* ignore */ }
    if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
    for (const [, entry] of this.handles) {
      const d = entry.device;
      try { await d.releaseInterface(0); } catch { /* ignore */ }
      try { await d.close(); } catch { /* ignore */ }
    }
    this.handles.clear();
  }
}

/** WebUSB permission prompt — must be called from a user gesture. */
export async function requestUsbDevice(): Promise<{ ok: boolean; device?: any; error?: string }> {
  const usb = (navigator as any).usb;
  if (!usb) return { ok: false, error: "WebUSB is not available in this browser" };
  try {
    const device = await usb.requestDevice({
      filters: [{ vendorId: 0x27c6 }, { vendorId: 0x27c6, productId: 0x609c }, { classCode: 0xff }],
    });
    return { ok: true, device };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

export async function listUsbDevices(): Promise<any[]> {
  const usb = (navigator as any).usb;
  if (!usb || !usb.getDevices) return [];
  try {
    return await usb.getDevices();
  } catch {
    return [];
  }
}

export class WasiPodManager {
  pods = new Map<string, WasiPod>();

  get(podId: string): WasiPod | null {
    return this.pods.get(podId) || null;
  }

  running(podId: string): boolean {
    const wp = this.pods.get(podId);
    return !!wp && !wp.stopped;
  }

  isWasiImage(imageId: string): boolean {
    return imageId === "fingerprint-daemon";
  }

  async start(pod: any, dep: any, onExit: (pod: any, code: number, error?: string) => void): Promise<WasiPod> {
    const imageId = dep.image;
    const bytes = wasiImageBytes(imageId);
    if (!bytes) throw new Error("no embedded WASI image for " + imageId);
    if (!this.isWasiImage(dep.image)) throw new Error(dep.image + " is not a WASI image");
    await ensureWasiImages();
    const version = imageId === "fingerprint-daemon" ? FP_DAEMON_VERSION : "latest";
    const check = await verifyWasiImage(imageId, bytes, version);
    if (!check.ok) throw new Error("refusing to run unsigned/tampered WASI image: " + check.error);
    const rec = check.record;
    const log = (line: string) => {
      const podLogs = pod.logs || (pod.logs = []);
      podLogs.push(stamp() + "  [wasi] " + line);
      if (podLogs.length > 2000) podLogs.splice(0, podLogs.length - 2000);
    };
    log("image " + rec.ref + " verified · sha256 " + rec.sha256.slice(0, 16) + "… · sig ES256 " + String(rec.signature).slice(0, 16) + "… · signed by " + rec.signedBy);
    const wp = new WasiPod(pod, dep, bytes, log, (code, error) => {
      this.pods.delete(pod.id);
      if (!wp.stopped) onExit(pod, code, error);
    });
    this.pods.set(pod.id, wp);
    try {
      await wp.start();
      const pong = await wp.request("ping", {}, 8000);
      if (!pong || !pong.ok) throw new Error("daemon did not answer ping: " + (pong && pong.error ? pong.error : "no response"));
    } catch (e) {
      this.pods.delete(pod.id);
      await wp.stop().catch(() => {});
      throw e;
    }
    log("WASI Preview 1 preview1 runtime online · module bytes " + bytes.length + " · signed image store verified");
    return wp;
  }

  async stop(pod: any): Promise<void> {
    const wp = this.pods.get(pod.id);
    if (wp) {
      this.pods.delete(pod.id);
      await wp.stop();
    }
  }

  async request(podId: string, op: string, params: Record<string, any> = {}, timeoutMs = 60000): Promise<any> {
    const wp = this.pods.get(podId);
    if (!wp) throw new Error("WASI pod is not running");
    return wp.request(op, params, timeoutMs);
  }
}

export const wasiPods = new WasiPodManager();

export function fingerprintDaemonPod(): any | null {
  return (
    S.pods.find((p: any) => p.image === "fingerprint-daemon" && p.status === "Running") ||
    S.pods.find((p: any) => p.image === "fingerprint-daemon" && p.status !== "Terminating") ||
    null
  );
}
