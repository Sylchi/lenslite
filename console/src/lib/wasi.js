/* In-browser WASI Preview 1 runtime + signed image store.
 *
 * Workloads flagged `wasi` in the image catalog are wasm32-wasip1 modules. They
 * execute in a dedicated Web Worker (see wasi-worker.js) so blocking WASI
 * stdin reads never freeze the page. The `lens` host module bridges WebUSB
 * bulk transfers from the guest to the page's WebUSB device handle.
 */
import workerSrc from "./wasi-worker.js?raw";
import { FP_DAEMON_WASM_B64, FP_DAEMON_VERSION } from "./fp-daemon.generated";
import { S, save, idbGet, idbPut, idbDel } from "./store";
import { now, stamp, IMAGES } from "./core";
import { getOrCreateIdentity } from "./identity";
import { sha256Hex, signWithDeviceKey, verifyDeviceSignature, textEncoder } from "./push";
import { canonicalWasiManifestJson, parseWasiManifest } from "./wasi-manifest";
import { parseWasiUi } from "./wasi-ui";
import { blake3Hex } from "./blake3";
const USB_CTRL_OFFSET = 65536;
const USB_SAB_SIZE = 65536 + 64;
const STDIN_SAB_SIZE = 32 + 8192;
function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
let fpBytesCache = null;
export function fpDaemonBytes() {
    if (!fpBytesCache)
        fpBytesCache = b64ToBytes(FP_DAEMON_WASM_B64);
    return fpBytesCache;
}
const imageCache = new Map();
export function wasiImageBytes(imageId) {
    const cached = imageCache.get(imageId);
    if (cached)
        return cached.bytes;
    if (imageId === "fingerprint-daemon")
        return fpDaemonBytes();
    return null;
}
export function wasiImagePath(imageId, version) {
    return "images/" + imageId + "/" + version + "/" + imageId + ".wasm";
}
function isWasmBytes(buf) {
    return buf.length >= 8 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d;
}
/* Signed WASI image bytes live in IndexedDB (the `cas` object store, keyed by
 * BLAKE3 digest). The self-hosted Tor mesh CAS is an optional replication
 * layer: when a record carries a BLAKE3 digest and the blob is not present on
 * this device yet, it is fetched once from the gateway and persisted locally.
 * GitHub is never used as an image store or lazy download fallback. */
function bytesFromStored(value) {
    if (!value)
        return null;
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
    if (typeof value === "object" && value.bytes)
        return bytesFromStored(value.bytes);
    return null;
}
async function readLocalWasiImage(name, rec) {
    const digest = rec?.casDigest || rec?.blake3 || "";
    if (digest) {
        try {
            const stored = bytesFromStored(await idbGet("cas", digest));
            if (stored && blake3Hex(stored) === digest) {
                if (!rec?.sha256 || (await sha256Hex(stored)) === rec.sha256)
                    return stored;
            }
        }
        catch { /* fall through to legacy migration */ }
    }
    // Migrate the old base64 `device` store records into binary CAS storage once.
    try {
        const legacy = await idbGet("device", "wasi-image:" + name);
        if (legacy?.bytesB64) {
            const bytes = bytesFromB64(legacy.bytesB64);
            const sha = await sha256Hex(bytes);
            const meta = rec || (S.wasiImages || []).find((i) => i.name === name) || null;
            if (!meta || !meta.sha256 || meta.sha256 === sha) {
                const migratedDigest = blake3Hex(bytes);
                await idbPut("cas", bytes, migratedDigest);
                if (meta) {
                    meta.blake3 = migratedDigest;
                    meta.casDigest = migratedDigest;
                    save();
                }
                await idbDel("device", "wasi-image:" + name).catch(() => { });
                return bytes;
            }
        }
    }
    catch { /* no legacy record */ }
    return null;
}
/** Resolve bytes for a signed WASI image: embedded build, local IndexedDB
 * cache, then optional self-hosted mesh CAS. Never downloads from GitHub. */
export async function loadWasiImageBytes(imageId, version) {
    const cached = imageCache.get(imageId);
    if (cached?.bytes)
        return cached.bytes;
    if (imageId === "fingerprint-daemon") {
        const bytes = fpDaemonBytes();
        imageCache.set(imageId, { bytes, source: "embedded" });
        return bytes;
    }
    const rec = (S.wasiImages || []).find((i) => i.name === imageId) || null;
    const local = await readLocalWasiImage(imageId, rec);
    if (local) {
        imageCache.set(imageId, { bytes: local, source: "indexeddb" });
        if (rec && rec.casDigest !== blake3Hex(local)) {
            rec.blake3 = blake3Hex(local);
            rec.casDigest = rec.blake3;
            save();
        }
        return local;
    }
    const digest = rec?.casDigest || rec?.blake3 || "";
    if (!digest)
        return null;
    if (S.mesh?.status === "connected") {
        try {
            const { casGet } = await import("./tor-mesh");
            const got = await casGet(digest);
            if (rec?.sha256 && (await sha256Hex(got.bytes)) !== rec.sha256)
                throw new Error("CAS image sha256 does not match the signed record");
            imageCache.set(imageId, { bytes: got.bytes, source: "mesh-cas" });
            return got.bytes;
        }
        catch {
            return null;
        }
    }
    return null;
}
/** Compatibility alias: resolve a WASI image from local storage/CAS. */
export async function fetchWasiImage(imageId, version) {
    return await loadWasiImageBytes(imageId, version);
}
export const fetchGitWasiImage = fetchWasiImage;
export function wasiImageRef(imageId, version) {
    if (version)
        return "lens/" + imageId + ":" + version;
    if (imageId === "fingerprint-daemon")
        return "lens/fingerprint-daemon:" + FP_DAEMON_VERSION;
    return "lens/" + imageId + ":latest";
}
export function imageSignMessage(name, version, sha) {
    return "lenslite-wasi-image-v1|" + name + "|" + version + "|" + sha;
}
function bytesFromB64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
/** Mirror signed WASI records (including Studio-published images) into the
 * deployment image catalog so they can be created and scheduled like any
 * other workload image. */
export function syncWasiCatalog() {
    for (const rec of S.wasiImages || []) {
        if (!rec || !rec.name || rec.runtime !== "wasi-preview1")
            continue;
        const manifest = rec.manifest || null;
        const metadata = manifest ? {
            manifest,
            category: manifest.category,
            vendor: manifest.vendor,
            devices: manifest.devices,
            provides: manifest.provides,
            requires: manifest.requires,
            dependencies: manifest.dependencies,
            ui: manifest.ui,
        } : {};
        const existing = IMAGES[rec.name];
        if (existing) {
            if (existing.wasi)
                existing.version = rec.version || existing.version;
            Object.assign(existing, metadata);
            continue;
        }
        IMAGES[rec.name] = {
            id: rec.name,
            label: rec.name,
            desc: manifest
                ? manifest.name + " · " + manifest.category + " · signed WASI Preview 1 module"
                : "Signed AssemblyScript WASI container · " + rec.version + " · " + rec.runtime,
            port: 0,
            wasi: true,
            version: rec.version,
            ...metadata,
        };
    }
}
/** Persist a locally signed WASI image in the device store and register it in
 * the in-memory runtime catalog + image cache. */
export function registerSignedWasiImage(bytes, rec) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = rec.blake3 || blake3Hex(u8);
    rec.blake3 = digest;
    rec.casDigest = rec.casDigest || digest;
    imageCache.set(rec.name, { bytes: u8, source: "indexeddb" });
    S.wasiImages = [...(S.wasiImages || []).filter((i) => i.name !== rec.name), rec];
    syncWasiCatalog();
    save();
    void idbPut("cas", u8, digest).catch(() => { });
}
/** Rehydrate signed Studio images from IndexedDB after a reload. No network
 * fetch is performed on boot; mesh CAS is only consulted when an image is
 * actually started or previewed. */
export async function hydrateWasiImages() {
    syncWasiCatalog();
    for (const rec of S.wasiImages || []) {
        if (!rec || !rec.name || rec.name === "fingerprint-daemon" || imageCache.has(rec.name))
            continue;
        try {
            const bytes = await readLocalWasiImage(rec.name, rec);
            if (!bytes)
                continue;
            const digest = blake3Hex(bytes);
            if (rec.casDigest !== digest) {
                rec.blake3 = digest;
                rec.casDigest = digest;
                save();
            }
            imageCache.set(rec.name, { bytes, source: "indexeddb" });
        }
        catch {
            /* image bytes remain in CAS and will be fetched when needed */
        }
    }
}
/** Make sure the embedded WASI images are signed with this device's
 * non-exportable identity key and recorded in the cluster image store. */
export async function ensureWasiImages(preferredBytes) {
    const identity = await getOrCreateIdentity();
    const source = "embedded";
    // The built-in wasm is shipped with this exact console build; there is no
    // remote Git fallback that could shadow local fixes.
    const bytes = preferredBytes || wasiImageBytes("fingerprint-daemon") || fpDaemonBytes();
    const sha = await sha256Hex(bytes);
    const parsedManifest = parseWasiManifest(bytes);
    const manifest = parsedManifest.ok ? parsedManifest.manifest : null;
    const manifestBlake3 = parsedManifest.ok ? parsedManifest.blake3 : "";
    const msg = imageSignMessage("fingerprint-daemon", FP_DAEMON_VERSION, sha);
    const existing = (S.wasiImages || []).find((i) => i.name === "fingerprint-daemon");
    let valid = false;
    if (existing && existing.version === FP_DAEMON_VERSION && existing.sha256 === sha && existing.signature && existing.signedByPub === identity.pub) {
        valid = await verifyDeviceSignature(identity.pub, msg, existing.signature);
        if (valid && manifest) {
            const existingManifest = existing.manifest ? canonicalWasiManifestJson(existing.manifest) : "";
            valid = existingManifest === canonicalWasiManifestJson(manifest) && existing.manifestBlake3 === manifestBlake3;
        }
        else if (valid && !manifest) {
            valid = false;
        }
    }
    if (!valid) {
        const signature = await signWithDeviceKey(identity.key, msg);
        const rec = {
            name: "fingerprint-daemon",
            ref: wasiImageRef("fingerprint-daemon", FP_DAEMON_VERSION),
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
            source,
            imports: ["wasi_snapshot_preview1", "lens:usb", "lens:log"],
            manifest,
            manifestBlake3,
        };
        if (!manifest)
            rec.manifestError = parsedManifest.error;
        const rest = (S.wasiImages || []).filter((i) => i.name !== "fingerprint-daemon");
        S.wasiImages = [...rest, rec];
        syncWasiCatalog();
        save();
    }
    else if (manifest) {
        syncWasiCatalog();
    }
}
/** Verify the embedded bytes match a signature made by this cluster's device
 * identity before the runtime instantiates them. */
export async function verifyWasiImage(name, bytes, version) {
    const sha = await sha256Hex(bytes);
    const rec = (S.wasiImages || []).find((i) => i.name === name && i.sha256 === sha);
    if (!rec)
        return { ok: false, error: "no signed image record matches sha256 " + sha.slice(0, 16) + "…" };
    const parsedManifest = parseWasiManifest(bytes);
    if (!parsedManifest.ok)
        return { ok: false, error: "image manifest verification failed: " + parsedManifest.error };
    const manifest = parsedManifest.manifest;
    if (manifest.id !== name)
        return { ok: false, error: "image manifest id '" + manifest.id + "' does not match '" + name + "'" };
    if (manifest.version !== version)
        return { ok: false, error: "image manifest version '" + manifest.version + "' does not match '" + version + "'" };
    if (!rec.manifest || canonicalWasiManifestJson(rec.manifest) !== canonicalWasiManifestJson(manifest)) {
        return { ok: false, error: "image manifest does not match the signed record" };
    }
    if (rec.manifestBlake3 !== parsedManifest.blake3) {
        return { ok: false, error: "image manifest BLAKE3 digest does not match the signed record" };
    }
    const identity = await getOrCreateIdentity();
    if (rec.signedByPub !== identity.pub)
        return { ok: false, error: "image was signed by a different device key" };
    const ok = await verifyDeviceSignature(identity.pub, imageSignMessage(name, version, sha), rec.signature);
    if (!ok)
        return { ok: false, error: "image signature verification failed" };
    return { ok: true, record: rec };
}
export class WasiPod {
    pod;
    dep;
    bytes;
    imageId;
    worker = null;
    workerUrl = "";
    usbSab;
    stdinSab;
    usbData;
    usbCtrl;
    stdinCtrl;
    stdinData;
    pending = new Map();
    chain = Promise.resolve();
    nextId = 1;
    usbTimer = null;
    usbBusy = false;
    usbError = "";
    handles = new Map();
    nextHandle = 1;
    started = false;
    stopped = false;
    ui = null;
    onUi = null;
    onLog;
    onExit;
    constructor(pod, dep, bytes, onLog, onExit) {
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
    start() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (err) => {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            };
            try {
                const blob = new Blob([workerSrc], { type: "text/javascript" });
                this.workerUrl = URL.createObjectURL(blob);
                this.worker = new Worker(this.workerUrl);
            }
            catch (e) {
                reject(new Error("could not create WASI worker: " + (e && e.message ? e.message : String(e))));
                return;
            }
            this.worker.onerror = (ev) => {
                const msg = ev && ev.message ? ev.message : "WASI worker error";
                this.onLog("worker error: " + msg);
                fail(new Error(msg));
                if (this.started && !this.stopped)
                    this.onExit(1, msg);
            };
            this.worker.onmessage = (ev) => {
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
                    if (!settled)
                        fail(new Error("WASI module exited before becoming ready (code " + msg.code + ")"));
                    if (this.started && !this.stopped)
                        this.onExit(msg.code | 0);
                    return;
                }
                if (msg.type === "error") {
                    this.onLog("module error: " + String(msg.error || ""));
                    if (!settled)
                        fail(new Error(String(msg.error || "WASI module failed")));
                    if (this.started && !this.stopped)
                        this.onExit(1, String(msg.error || ""));
                }
            };
            const env = [
                "POD_NAME=" + this.pod.name,
                "NAMESPACE=" + this.pod.ns,
                "DEPLOYMENT=" + this.dep.name,
                "APP_NAME=" + (this.dep.image || "wasi-module"),
                "PORT=" + String(this.dep.port || 0),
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
    handleStdout(line) {
        if (!line)
            return;
        let obj = null;
        if (line.trimStart().startsWith("{")) {
            try {
                obj = JSON.parse(line);
            }
            catch {
                obj = null;
            }
        }
        if (obj && typeof obj.id === "number" && this.pending.has(obj.id)) {
            const p = this.pending.get(obj.id);
            clearTimeout(p.timer);
            this.pending.delete(obj.id);
            this.onLog("rpc " + p.op + (obj.ok ? " → ok" : " → " + (obj.code || "error") + ": " + (obj.error || "")));
            p.resolve(obj);
            return;
        }
        if (obj && obj.event === "ui") {
            const parsed = parseWasiUi(obj);
            if (!parsed.ok) {
                this.onLog("ui protocol rejected: " + parsed.error);
                return;
            }
            this.ui = parsed.ui;
            try {
                this.onUi?.(parsed.ui);
            }
            catch {
                /* host listener errors stay out of the protocol stream */
            }
            return;
        }
        if (obj && obj.event === "ready") {
            this.onLog("daemon ready · service=" + obj.service + " version=" + obj.version + " wasi=" + obj.wasi);
            return;
        }
        this.onLog(line);
    }
    request(op, params = {}, timeoutMs = 60000) {
        const run = () => this.sendRequest(op, params, timeoutMs);
        const result = this.chain.then(run, run);
        this.chain = result.then(() => undefined, () => undefined);
        return result;
    }
    sendRequest(op, params, timeoutMs) {
        if (this.stopped || !this.worker)
            return Promise.reject(new Error("WASI pod is not running"));
        const id = this.nextId++;
        const line = JSON.stringify({ id, op, ...params }) + "\n";
        const bytes = textEncoder.encode(line);
        if (bytes.length > this.stdinData.length)
            return Promise.reject(new Error("request too large for stdin mailbox"));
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
    usb() {
        return navigator.usb || null;
    }
    async grantedDevices() {
        const usb = this.usb();
        if (!usb || !usb.getDevices)
            return [];
        try {
            return await usb.getDevices();
        }
        catch {
            return [];
        }
    }
    pumpUsb() {
        if (this.stopped || this.usbBusy)
            return;
        if (Atomics.load(this.usbCtrl, 0) !== 1)
            return;
        this.usbBusy = true;
        // Snapshot the request fields before awaiting, then answer through the SAB.
        const op = Atomics.load(this.usbCtrl, 1) | 0;
        const handle = Atomics.load(this.usbCtrl, 2) | 0;
        const ep = Atomics.load(this.usbCtrl, 3) | 0;
        const len = Atomics.load(this.usbCtrl, 4) | 0;
        const timeout = Atomics.load(this.usbCtrl, 6) | 0;
        const dataCopy = new Uint8Array(this.usbData.subarray(0, Math.max(0, Math.min(len, this.usbData.length))));
        // op 7 reads the last error; clearing it here made every USB failure
        // surface as "unknown usb error".
        if (op !== 7)
            this.usbError = "";
        this.handleUsbRequest(op, handle, ep, len, timeout, dataCopy)
            .then((result) => {
            Atomics.store(this.usbCtrl, 5, result | 0);
            Atomics.store(this.usbCtrl, 0, 2);
            Atomics.notify(this.usbCtrl, 0);
        })
            .catch((e) => {
            this.usbError = e && e.message ? e.message : String(e);
            Atomics.store(this.usbCtrl, 5, -1);
            Atomics.store(this.usbCtrl, 0, 2);
            Atomics.notify(this.usbCtrl, 0);
        })
            .finally(() => {
            this.usbBusy = false;
        });
    }
    writeUsbData(bytes) {
        const n = Math.min(bytes.length, this.usbData.length);
        this.usbData.set(bytes.subarray(0, n), 0);
    }
    /** Open/configure/claim the sole vendor interface, tolerating devices that
     *  are already configured or have just re-enumerated after a USB reset. */
    async ensureUsbReady(dev) {
        if (!dev)
            throw new Error("no USB device");
        if (!dev.opened)
            await dev.open();
        try {
            if (!dev.configuration || dev.configuration.configurationValue !== 1) {
                await dev.selectConfiguration(1);
            }
        }
        catch {
            /* may already be configured; claim below will confirm */
        }
        try {
            await dev.claimInterface(0);
        }
        catch (e) {
            if (/already claimed/i.test(String(e && e.message)))
                return;
            // The reset may have dropped the configuration; retry once.
            try {
                await dev.selectConfiguration(1);
            }
            catch { /* ignore */ }
            try {
                await dev.claimInterface(0);
            }
            catch (e2) {
                if (!/already claimed/i.test(String(e2 && e2.message)))
                    throw e2;
            }
        }
    }
    async handleUsbRequest(op, handle, ep, len, timeout, data) {
        const usb = this.usb();
        if (op === 8) {
            // usb_list
            const devs = await this.grantedDevices();
            const list = devs.map((d) => ({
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
            // The daemon opens index 0; prefer the Goodix reader when several WebUSB
            // devices have already been granted.
            const goodix = devs.find((d) => d.vendorId === 0x27c6 || d.vendorId === 0x27C6);
            const dev = handle === 0 && goodix ? goodix : (devs[handle] || goodix);
            if (!dev) {
                this.usbError = "No WebUSB device granted. Use Connect fingerprint reader first.";
                return -1;
            }
            try {
                await this.ensureUsbReady(dev);
                const h = this.nextHandle++;
                this.handles.set(h, { device: dev });
                return h;
            }
            catch (e) {
                this.usbError = e && e.message ? e.message : String(e);
                return -1;
            }
        }
        const entry = this.handles.get(handle);
        if (op === 2) {
            // usb_close
            if (entry) {
                try {
                    await entry.device.close();
                }
                catch { /* already closed */ }
                this.handles.delete(handle);
            }
            return 0;
        }
        if (!entry) {
            this.usbError = "invalid usb handle";
            return -1;
        }
        let dev = entry.device;
        if (op === 4) {
            // usb_release (leave the device open; usb_close follows)
            try {
                await dev.releaseInterface(0);
            }
            catch { /* interface may be gone */ }
            return 0;
        }
        if (op === 3) {
            // usb_reset: WebUSB reset() rejects unless the device is open, so never
            // close first. This also aborts any abandoned bulk IN transfer that
            // timed out above. Goodix may re-enumerate after reset, so wait and
            // re-open/reconfigure/re-claim with retries.
            const vid = dev.vendorId;
            const pid = dev.productId;
            const serial = dev.serialNumber;
            const matches = (d) => !!d && d.vendorId === vid && d.productId === pid && (!serial || d.serialNumber === serial);
            let resetOk = false;
            let resetError = "";
            for (let pass = 0; pass < 4 && !resetOk; pass++) {
                const expired = [dev];
                if (pass > 0) {
                    for (const c of await this.grantedDevices())
                        if (matches(c) && !expired.includes(c))
                            expired.push(c);
                }
                for (const cand of expired) {
                    try {
                        if (!cand.opened)
                            await cand.open();
                        await cand.reset();
                        resetOk = true;
                        dev = cand;
                        break;
                    }
                    catch (e) {
                        resetError = e && e.message ? e.message : String(e);
                        try {
                            await cand.releaseInterface(0);
                        }
                        catch { /* ignore */ }
                        await new Promise((r) => setTimeout(r, 120));
                    }
                }
                if (!resetOk)
                    await new Promise((r) => setTimeout(r, 150));
            }
            if (!resetOk) {
                this.usbError = "usb reset failed: " + (resetError || "unknown error");
                return -1;
            }
            await new Promise((r) => setTimeout(r, 500));
            let lastErr = "";
            for (let attempt = 0; attempt < 24; attempt++) {
                const pool = [];
                if (matches(dev))
                    pool.push(dev);
                for (const c of await this.grantedDevices())
                    if (matches(c) && !pool.includes(c))
                        pool.push(c);
                for (const cand of pool) {
                    try {
                        await this.ensureUsbReady(cand);
                        entry.device = cand;
                        await new Promise((r) => setTimeout(r, 150));
                        return 0;
                    }
                    catch (e) {
                        lastErr = e && e.message ? e.message : String(e);
                        try {
                            await cand.close();
                        }
                        catch { /* ignore */ }
                    }
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            this.usbError = "fingerprint reader did not come back after reset: " + (lastErr || resetError || "unknown error");
            return -1;
        }
        if (op === 5) {
            // usb_bulk_out
            try {
                const result = await dev.transferOut(ep & 0x0f, data);
                return result && typeof result.bytesWritten === "number" ? result.bytesWritten : data.length;
            }
            catch (e) {
                this.usbError = e && e.message ? e.message : String(e);
                return -1;
            }
        }
        if (op === 6) {
            // usb_bulk_in with a host-side timeout race; a timed-out transfer is
            // abandoned and aborted by the next usb_reset.
            const cap = Math.max(1, Math.min(len, this.usbData.length));
            const wait = Math.max(250, timeout);
            let timer;
            try {
                const res = await Promise.race([
                    dev.transferIn(ep & 0x0f, cap),
                    new Promise((resolve) => {
                        timer = setTimeout(() => resolve({ __timeout: true }), wait);
                    }),
                ]);
                clearTimeout(timer);
                if (res && res.__timeout)
                    return 0;
                const view = res && res.data;
                if (!view || !view.byteLength)
                    return 0;
                const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
                this.writeUsbData(bytes);
                return bytes.length;
            }
            catch (e) {
                clearTimeout(timer);
                const name = e && e.name ? e.name : "";
                if (name === "TimeoutError")
                    return 0;
                this.usbError = e && e.message ? e.message : String(e);
                return -1;
            }
        }
        return -1;
    }
    async stop() {
        this.stopped = true;
        clearInterval(this.usbTimer);
        try {
            Atomics.store(this.stdinCtrl, 2, 1);
            Atomics.add(this.stdinCtrl, 0, 1);
            Atomics.notify(this.stdinCtrl, 0);
        }
        catch { /* ignore */ }
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error("WASI pod stopped"));
        }
        this.pending.clear();
        try {
            this.worker?.terminate();
        }
        catch { /* ignore */ }
        if (this.workerUrl)
            URL.revokeObjectURL(this.workerUrl);
        for (const [, entry] of this.handles) {
            const d = entry.device;
            try {
                await d.releaseInterface(0);
            }
            catch { /* ignore */ }
            try {
                await d.close();
            }
            catch { /* ignore */ }
        }
        this.handles.clear();
    }
}
/** Execute a WASI module once in a short-lived worker for Studio previews.
 * Standard input is wired to EOF so one-shot and stdin-draining modules finish
 * cleanly; stdout/log lines are streamed back until exit or timeout. */
export function runWasiPreview(bytes, opts = {}) {
    const startedAt = performance.now();
    const stdoutLines = [];
    const logs = [];
    return new Promise((resolve) => {
        let worker;
        let url = "";
        let done = false;
        let timer = null;
        const finish = (result) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            try {
                worker?.terminate();
            }
            catch { /* ignore */ }
            if (url)
                URL.revokeObjectURL(url);
            const stdout = stdoutLines.length ? stdoutLines.join("\n") + "\n" : "";
            resolve({ ...result, stdout, logs, durationMs: Math.round(performance.now() - startedAt) });
        };
        try {
            url = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
            worker = new Worker(url);
        }
        catch (e) {
            resolve({ ok: false, code: null, stdout: "", logs: [], error: e && e.message ? e.message : String(e), durationMs: Math.round(performance.now() - startedAt) });
            return;
        }
        worker.onerror = (ev) => finish({ ok: false, code: null, error: ev && ev.message ? ev.message : "WASI worker error" });
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "stdout") {
                stdoutLines.push(String(msg.line || ""));
            }
            else if (msg.type === "log") {
                logs.push(String(msg.text || ""));
            }
            else if (msg.type === "exit") {
                const code = msg.code | 0;
                finish({ ok: code === 0, code });
            }
            else if (msg.type === "error") {
                finish({ ok: false, code: null, error: String(msg.error || "WASI module failed") });
            }
        };
        const usbSab = new SharedArrayBuffer(USB_SAB_SIZE);
        const stdinSab = new SharedArrayBuffer(STDIN_SAB_SIZE);
        const stdinCtrl = new Int32Array(stdinSab, 0, 8);
        Atomics.store(stdinCtrl, 2, 1); // stdin is closed (EOF)
        timer = setTimeout(() => {
            finish({ ok: false, code: null, error: "Preview timed out after " + Math.round((opts.timeoutMs || 8000) / 1000) + "s — is the module waiting for input?" });
        }, Math.max(500, opts.timeoutMs || 8000));
        worker.postMessage({
            type: "init",
            wasm: bytes,
            usbSab,
            stdinSab,
            argv: ["lens-studio", ...(opts.args || [])],
            env: opts.env || [],
        });
    });
}
/** WebUSB permission prompt — must be called from a user gesture. */
export async function requestUsbDevice() {
    const usb = navigator.usb;
    if (!usb)
        return { ok: false, error: "WebUSB is not available in this browser" };
    try {
        const device = await usb.requestDevice({
            filters: [{ vendorId: 0x27c6 }, { vendorId: 0x27c6, productId: 0x609c }, { classCode: 0xff }],
        });
        return { ok: true, device };
    }
    catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
    }
}
export async function listUsbDevices() {
    const usb = navigator.usb;
    if (!usb || !usb.getDevices)
        return [];
    try {
        return await usb.getDevices();
    }
    catch {
        return [];
    }
}
export class WasiPodManager {
    pods = new Map();
    get(podId) {
        return this.pods.get(podId) || null;
    }
    running(podId) {
        const wp = this.pods.get(podId);
        return !!wp && !wp.stopped;
    }
    isWasiImage(imageId) {
        return imageId === "fingerprint-daemon" || !!IMAGES[imageId]?.wasi || (S.wasiImages || []).some((i) => i.name === imageId);
    }
    async start(pod, dep, onExit) {
        const imageId = dep.image;
        if (!this.isWasiImage(dep.image))
            throw new Error(dep.image + " is not a WASI image");
        const meta = (S.wasiImages || []).find((i) => i.name === imageId);
        const version = meta?.version || (imageId === "fingerprint-daemon" ? FP_DAEMON_VERSION : "latest");
        let bytes = await loadWasiImageBytes(imageId, version);
        if (imageId === "fingerprint-daemon")
            await ensureWasiImages(bytes);
        else
            await ensureWasiImages();
        if (!bytes)
            bytes = wasiImageBytes(imageId);
        if (!bytes)
            throw new Error("no WASI image available for " + imageId + " (not stored in IndexedDB or mesh CAS)");
        const check = await verifyWasiImage(imageId, bytes, version);
        if (!check.ok)
            throw new Error("refusing to run unsigned/tampered WASI image: " + check.error);
        const rec = check.record;
        const log = (line) => {
            const podLogs = pod.logs || (pod.logs = []);
            podLogs.push(stamp() + "  [wasi] " + line);
            if (podLogs.length > 2000)
                podLogs.splice(0, podLogs.length - 2000);
        };
        const sourceLabel = imageCache.get(imageId)?.source || rec.source || "local";
        log("image " + rec.ref + " verified · sha256 " + rec.sha256.slice(0, 16) + "… · sig ES256 " + String(rec.signature).slice(0, 16) + "… · signed by " + rec.signedBy + " · source " + sourceLabel);
        const wp = new WasiPod(pod, dep, bytes, log, (code, error) => {
            this.clearUi(pod.id);
            this.pods.delete(pod.id);
            if (!wp.stopped)
                onExit(pod, code, error);
        });
        wp.onUi = (ui) => {
            S.wasiUi = { ...(S.wasiUi || {}), [pod.id]: ui };
        };
        this.pods.set(pod.id, wp);
        try {
            await wp.start();
            if (imageId === "fingerprint-daemon") {
                const pong = await wp.request("ping", {}, 8000);
                if (!pong || !pong.ok)
                    throw new Error("daemon did not answer ping: " + (pong && pong.error ? pong.error : "no response"));
            }
        }
        catch (e) {
            this.clearUi(pod.id);
            this.pods.delete(pod.id);
            await wp.stop().catch(() => { });
            throw e;
        }
        log("WASI Preview 1 preview1 runtime online · module bytes " + bytes.length + " · signed image store verified");
        return wp;
    }
    clearUi(podId) {
        if (!S.wasiUi || !(podId in S.wasiUi))
            return;
        const next = {};
        for (const [key, value] of Object.entries(S.wasiUi)) {
            if (key !== podId)
                next[key] = value;
        }
        S.wasiUi = next;
    }
    ui(podId) {
        return S.wasiUi?.[podId] || this.pods.get(podId)?.ui || null;
    }
    async stop(pod) {
        const wp = this.pods.get(pod.id);
        this.clearUi(pod.id);
        if (wp) {
            this.pods.delete(pod.id);
            await wp.stop();
        }
    }
    async request(podId, op, params = {}, timeoutMs = 60000) {
        const wp = this.pods.get(podId);
        if (!wp)
            throw new Error("WASI pod is not running");
        return wp.request(op, params, timeoutMs);
    }
    /** Dispatch an action declared by a module's live UI surface. The action
     * capability must be present in the signed image manifest's `requires` list;
     * host handlers are consulted first, then the declared RPC op. */
    async dispatchUiAction(podId, action, handlers = {}) {
        const wp = this.pods.get(podId);
        if (!wp || wp.stopped)
            throw new Error("WASI pod is not running");
        if (!action || typeof action.id !== "string" || !action.id)
            throw new Error("UI action is missing an id");
        if (action.capability) {
            const manifest = wasiManifestForImage(wp.imageId);
            if (!manifest)
                throw new Error("WASI image " + wp.imageId + " has no signed manifest");
            if (!(manifest.requires || []).includes(action.capability)) {
                throw new Error("UI action capability '" + action.capability + "' is not declared by " + wp.imageId + "'s manifest");
            }
        }
        const handler = handlers[action.id];
        if (handler)
            return await handler(action, podId);
        if (action.rpc)
            return await this.request(podId, action.rpc, action.params || {});
        throw new Error("no host handler for UI action '" + action.id + "'");
    }
}
function wasiManifestForImage(imageId) {
    const records = S.wasiImages || [];
    for (let i = records.length - 1; i >= 0; i--) {
        const rec = records[i];
        if (rec && rec.name === imageId && rec.manifest)
            return rec.manifest;
    }
    const meta = IMAGES[imageId];
    return meta && meta.manifest ? meta.manifest : null;
}
export const wasiPods = new WasiPodManager();
export function fingerprintDaemonPod() {
    return (S.pods.find((p) => p.image === "fingerprint-daemon" && p.status === "Running") ||
        S.pods.find((p) => p.image === "fingerprint-daemon" && p.status !== "Terminating") ||
        null);
}
