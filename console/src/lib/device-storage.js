/* Unified async storage backend for browser and Android shells.
 *
 * Android exposes an app-private vault and user-granted SAF folders through
 * NativeBridge.java; desktop/mobile browsers use OPFS when available and an
 * IndexedDB (or in-memory) fallback otherwise. All reads and writes are chunked
 * and binary-safe, and keys are validated as small relative paths so raw
 * content:// URIs never reach JavaScript.
 */
import { createSignal } from "solid-js";
import {
    nativeSupports,
    nativeStorageSupported,
    nativeStorageStatus,
    nativeStorageChooseRoot,
    nativeStorageForgetRoot,
    nativeStorageWriteChunk,
    nativeStorageReadChunk,
    nativeStorageStatObject,
    nativeStorageDeleteObject,
    nativeStorageListObjects,
} from "./native";

export const DEVICE_STORAGE_VAULT_DIR = "vision-vault";
export const DEVICE_STORAGE_CHUNK_BYTES = 256 * 1024;
export const DEVICE_STORAGE_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
export const DEVICE_STORAGE_ACTIVE_ROOT_KEY = "lenslite.storage.root.v1";
const FALLBACK_DB_NAME = "lenslite-device-storage";
const FALLBACK_DB_VERSION = 1;
const FALLBACK_STORE = "objects";
const MAX_KEY_SEGMENTS = 12;
const MAX_KEY_PART_CHARS = 120;
const MAX_KEY_CHARS = 512;
const MAX_LIST_OBJECTS = 10000;
const MAX_READ_OBJECT_BYTES = 256 * 1024 * 1024;
const KEY_PART = /^[A-Za-z0-9._-]+$/;

const [deviceStorageInfo, setDeviceStorageInfo] = createSignal({
    loaded: false,
    loading: false,
    error: "",
    platform: "browser",
    backend: "indexeddb",
    native: false,
    nativeSupported: false,
    opfs: false,
    vaultDirName: DEVICE_STORAGE_VAULT_DIR,
    roots: [],
    activeRootId: "",
    quota: 0,
    usage: 0,
    persisted: false,
    generatedAt: 0,
});
export { deviceStorageInfo };

let refreshSeq = 0;
let fallbackDbPromise = null;
const memoryStore = new Map();

function errorMessage(e, fallback = "Storage operation failed") {
    if (!e)
        return fallback;
    if (typeof e === "string")
        return e;
    return e.message || String(e) || fallback;
}

function now() {
    return Date.now();
}

function toUint8Array(value) {
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === "string")
        return new TextEncoder().encode(value);
    if (value == null)
        return new Uint8Array(0);
    return new Uint8Array(value);
}

function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/** Validate and normalize a storage key relative to a root's vault folder. */
export function normalizeStorageKey(key) {
    const raw = String(key ?? "").trim();
    if (!raw)
        throw new Error("Storage key is required");
    if (raw.length > MAX_KEY_CHARS)
        throw new Error("Storage key is too long");
    const parts = raw.split("/");
    if (!parts.length || parts.length > MAX_KEY_SEGMENTS)
        throw new Error("Storage key has too many path segments");
    for (const part of parts) {
        if (!part || part === "." || part === "..")
            throw new Error("Invalid storage key");
        if (part.length > MAX_KEY_PART_CHARS)
            throw new Error("Storage key segment is too long");
        if (!KEY_PART.test(part))
            throw new Error("Storage key may only use letters, digits, dot, dash and underscore");
    }
    return parts.join("/");
}

function normalizeStoragePrefix(prefix) {
    const raw = String(prefix ?? "").trim().replace(/\/+$/, "");
    if (!raw)
        return "";
    return normalizeStorageKey(raw);
}

function browserOpfsAvailable() {
    return typeof navigator !== "undefined"
        && !!navigator.storage
        && typeof navigator.storage.getDirectory === "function";
}

function browserBackendKind() {
    return browserOpfsAvailable() ? "opfs" : "indexeddb";
}

function readActiveRootPref() {
    try {
        return typeof localStorage !== "undefined" ? String(localStorage.getItem(DEVICE_STORAGE_ACTIVE_ROOT_KEY) || "") : "";
    }
    catch {
        return "";
    }
}

function writeActiveRootPref(rootId) {
    try {
        if (typeof localStorage !== "undefined") {
            if (rootId)
                localStorage.setItem(DEVICE_STORAGE_ACTIVE_ROOT_KEY, String(rootId));
            else
                localStorage.removeItem(DEVICE_STORAGE_ACTIVE_ROOT_KEY);
        }
    }
    catch {
        /* preference persistence is best effort */
    }
}

function normalizeNativeRoot(raw) {
    const kind = String(raw?.kind || "");
    const used = Math.max(0, Number(raw?.usedBytes) || 0);
    return {
        id: String(raw?.id || ""),
        kind,
        label: String(raw?.label || (kind === "android-app" ? "Vision app vault" : "Android folder")),
        backend: "native",
        available: raw?.available !== false,
        persisted: raw?.persisted !== false,
        revoked: !!raw?.revoked,
        usedBytes: used,
        vaultBytes: Math.max(0, Number(raw?.vaultBytes) || used),
        totalBytes: Math.max(0, Number(raw?.totalBytes) || 0),
        freeBytes: Math.max(0, Number(raw?.freeBytes) || 0),
        error: typeof raw?.error === "string" ? raw.error : "",
        addedAt: Number(raw?.addedAt) || 0,
    };
}

function makeBrowserRoot(backend, quota, usage, persisted, vaultBytes) {
    const total = Math.max(0, Number(quota) || 0);
    const used = Math.max(0, Number(usage) || 0);
    const isOpfs = backend === "opfs";
    return {
        id: "browser",
        kind: isOpfs ? "browser-opfs" : "browser-idb",
        label: isOpfs ? "Browser private storage (OPFS)" : "Browser storage (IndexedDB fallback)",
        backend: "browser",
        available: true,
        persisted: !!persisted,
        revoked: false,
        usedBytes: used,
        vaultBytes: Math.max(0, Number(vaultBytes) || 0),
        totalBytes: total,
        freeBytes: total > 0 ? Math.max(0, total - used) : 0,
        error: "",
        addedAt: 0,
    };
}

function pickActiveRootId(roots) {
    const preferred = readActiveRootPref();
    if (preferred && roots.some((root) => root.id === preferred))
        return preferred;
    const available = roots.find((root) => root.available);
    if (available)
        return available.id;
    return roots[0]?.id || "";
}

async function browserQuota() {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    if (!nav || !nav.storage)
        return { quota: 0, usage: 0, persisted: false };
    let est = {};
    try {
        if (typeof nav.storage.estimate === "function")
            est = (await nav.storage.estimate()) || {};
    }
    catch {
        est = {};
    }
    let persisted = false;
    try {
        if (typeof nav.storage.persisted === "function")
            persisted = !!(await nav.storage.persisted());
    }
    catch {
        persisted = false;
    }
    return {
        quota: Math.max(0, Number(est.quota) || 0),
        usage: Math.max(0, Number(est.usage) || 0),
        persisted,
    };
}

async function browserVaultUsage(backend) {
    try {
        const listed = backend === "opfs" ? await listOpfsObjects("") : await listIdbObjects("");
        return listed.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    }
    catch {
        return 0;
    }
}

/** Refresh native/browser storage roots and quota information. */
export async function refreshDeviceStorage() {
    const seq = ++refreshSeq;
    setDeviceStorageInfo({ ...deviceStorageInfo(), loading: true, error: "" });
    const native = nativeStorageSupported();
    let next;
    try {
        if (native) {
            const res = await nativeStorageStatus();
            if (!res || !res.ok)
                throw new Error(res?.error || "Native storage status failed");
            const roots = Array.isArray(res.roots) ? res.roots.map(normalizeNativeRoot).filter((root) => root.id) : [];
            const activeRootId = pickActiveRootId(roots);
            next = {
                loaded: true,
                loading: false,
                error: "",
                platform: String(res.platform || "android"),
                backend: "native",
                native: true,
                nativeSupported: true,
                opfs: false,
                vaultDirName: String(res.vaultDirName || DEVICE_STORAGE_VAULT_DIR),
                roots,
                activeRootId,
                quota: 0,
                usage: 0,
                persisted: true,
                generatedAt: Number(res.generatedAt) || now(),
            };
        }
        else {
            const backend = browserBackendKind();
            const quotaInfo = await browserQuota();
            const vaultBytes = await browserVaultUsage(backend);
            const roots = [makeBrowserRoot(backend, quotaInfo.quota, quotaInfo.usage, quotaInfo.persisted, vaultBytes)];
            next = {
                loaded: true,
                loading: false,
                error: "",
                platform: "browser",
                backend,
                native: false,
                nativeSupported: false,
                opfs: backend === "opfs",
                vaultDirName: DEVICE_STORAGE_VAULT_DIR,
                roots,
                activeRootId: "browser",
                quota: quotaInfo.quota,
                usage: quotaInfo.usage,
                persisted: quotaInfo.persisted,
                generatedAt: now(),
            };
        }
    }
    catch (e) {
        const prev = deviceStorageInfo();
        next = {
            ...prev,
            loaded: true,
            loading: false,
            error: errorMessage(e, "Could not read storage status"),
            native: native,
            nativeSupported: native,
            generatedAt: now(),
        };
    }
    if (seq !== refreshSeq)
        return deviceStorageInfo();
    setDeviceStorageInfo(next);
    return next;
}

export function activeDeviceStorageRoot() {
    const info = deviceStorageInfo();
    return info.roots.find((root) => root.id === info.activeRootId) || null;
}

export function setActiveDeviceStorageRoot(rootId) {
    const id = String(rootId || "");
    const info = deviceStorageInfo();
    const root = info.roots.find((item) => item.id === id);
    if (!root)
        return null;
    writeActiveRootPref(root.id);
    setDeviceStorageInfo({ ...info, activeRootId: root.id });
    return root;
}

/** Open the Android folder picker and add a persisted SAF root. */
export async function chooseDeviceStorageRoot() {
    if (!nativeStorageSupported())
        return { ok: false, error: "Folder selection is only available in the Android app" };
    try {
        const res = await nativeStorageChooseRoot();
        if (!res || !res.ok)
            return res || { ok: false, error: "Folder selection failed" };
        const rootId = String(res.rootId || "");
        if (rootId)
            writeActiveRootPref(rootId);
        const info = await refreshDeviceStorage();
        const normalizedRoot = info.roots.find((root) => root.id === rootId) || null;
        if (rootId && normalizedRoot)
            setActiveDeviceStorageRoot(rootId);
        return { ...res, rootId, root: normalizedRoot };
    }
    catch (e) {
        return { ok: false, error: errorMessage(e, "Folder selection failed") };
    }
}

/** Release Vision's persisted access to a SAF folder. Files are not deleted. */
export async function forgetDeviceStorageRoot(rootId) {
    const id = String(rootId || "");
    if (!id)
        return { ok: false, error: "Storage root is required" };
    if (!nativeStorageSupported())
        return { ok: false, error: "Only Android SAF folders can be forgotten" };
    try {
        const res = await nativeStorageForgetRoot(id);
        if (!res || !res.ok)
            return res || { ok: false, error: "Could not forget storage folder" };
        if (readActiveRootPref() === id)
            writeActiveRootPref("app");
        await refreshDeviceStorage();
        return res;
    }
    catch (e) {
        return { ok: false, error: errorMessage(e, "Could not forget storage folder") };
    }
}

/** Ask the browser for persistent storage so vault files are not evicted. */
export async function requestPersistentBrowserStorage() {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    if (!nav || !nav.storage || typeof nav.storage.persist !== "function")
        return { ok: false, error: "Persistent storage requests are not supported by this browser" };
    try {
        const persisted = !!(await nav.storage.persist());
        await refreshDeviceStorage();
        return { ok: true, persisted };
    }
    catch (e) {
        return { ok: false, error: errorMessage(e, "Could not request persistent storage") };
    }
}

/* ---------------- root dispatch ---------------- */

function resolveRootBackend(rootId) {
    const info = deviceStorageInfo();
    let id = String(rootId || "").trim();
    let root = null;
    if (id) {
        root = info.roots.find((item) => item.id === id) || null;
        if (info.loaded && info.roots.length && !root)
            throw new Error("Unknown storage root: " + id);
    }
    else if (info.loaded && info.roots.length) {
        id = info.activeRootId || pickActiveRootId(info.roots);
        root = info.roots.find((item) => item.id === id) || null;
    }
    else if (nativeStorageSupported()) {
        id = "app";
    }
    else {
        id = "browser";
    }
    if (root)
        return { id: root.id, backend: root.backend, root };
    if (id === "browser")
        return { id, backend: "browser", root: null };
    if (nativeStorageSupported())
        return { id, backend: "native", root: null };
    throw new Error("Unknown storage root: " + id);
}

/* ---------------- native backend ---------------- */

async function nativeWriteChunk(rootId, key, offset, bytes) {
    const res = await nativeStorageWriteChunk(rootId, key, offset, bytes);
    if (!res || !res.ok)
        return { ok: false, error: res?.error || "Native storage write failed" };
    return {
        ok: true,
        key: res.key || key,
        offset: Number(res.offset) || offset,
        written: Number(res.written) || bytes.length,
        size: Math.max(0, Number(res.size) || 0),
    };
}

async function nativeReadChunk(rootId, key, offset, length) {
    const res = await nativeStorageReadChunk(rootId, key, offset, length);
    if (!res || !res.ok)
        return { ok: false, error: res?.error || "Native storage read failed" };
    const data = toUint8Array(res.data);
    return {
        ok: true,
        key: res.key || key,
        offset: Number(res.offset) || offset,
        size: Math.max(0, Number(res.size) || 0),
        read: Number(res.read) || data.length,
        eof: !!res.eof,
        data,
    };
}

async function nativeStat(rootId, key) {
    const res = await nativeStorageStatObject(rootId, key);
    if (!res || !res.ok)
        return { ok: false, error: res?.error || "Native storage stat failed" };
    return {
        ok: true,
        key: res.key || key,
        exists: !!res.exists,
        size: Math.max(0, Number(res.size) || 0),
        updatedAt: Number(res.updatedAt) || 0,
    };
}

async function nativeDelete(rootId, key) {
    const res = await nativeStorageDeleteObject(rootId, key);
    if (!res || !res.ok)
        return { ok: false, error: res?.error || "Native storage delete failed" };
    return { ok: true, key: res.key || key, existed: !!res.existed };
}

async function nativeList(rootId, prefix) {
    const res = await nativeStorageListObjects(rootId, prefix);
    if (!res || !res.ok)
        return { ok: false, error: res?.error || "Native storage list failed" };
    const objects = Array.isArray(res.objects) ? res.objects.map((item) => ({
        key: String(item?.key || ""),
        size: Math.max(0, Number(item?.size) || 0),
        updatedAt: Number(item?.updatedAt) || 0,
    })).filter((item) => item.key) : [];
    return { ok: true, objects };
}

/* ---------------- OPFS backend ---------------- */

function isNotFoundError(e) {
    return !!e && (e.name === "NotFoundError" || e.name === "TypeMismatchError");
}

async function opfsVaultDir(create) {
    if (!browserOpfsAvailable())
        throw new Error("OPFS is not available in this browser");
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(DEVICE_STORAGE_VAULT_DIR, { create: !!create });
}

async function opfsParentDir(key, create) {
    const parts = key.split("/");
    let dir = await opfsVaultDir(create);
    for (let i = 0; i < parts.length - 1; i++)
        dir = await dir.getDirectoryHandle(parts[i], { create: !!create });
    return { dir, name: parts[parts.length - 1] };
}

async function opfsWriteChunk(key, offset, data) {
    const { dir, name } = await opfsParentDir(key, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: offset > 0 });
    try {
        await writable.write({ type: "write", position: offset, data });
        await writable.close();
    }
    catch (e) {
        try {
            if (typeof writable.abort === "function")
                await writable.abort();
        }
        catch {
            /* ignore abort cleanup errors */
        }
        throw e;
    }
    const file = await handle.getFile();
    return { ok: true, key, offset, written: data.length, size: file.size };
}

async function opfsReadChunk(key, offset, length) {
    const { dir, name } = await opfsParentDir(key, false);
    const handle = await dir.getFileHandle(name, { create: false });
    const file = await handle.getFile();
    const start = Math.min(offset, file.size);
    const end = Math.min(file.size, offset + length);
    const buffer = end > start ? await file.slice(start, end).arrayBuffer() : new ArrayBuffer(0);
    const data = new Uint8Array(buffer);
    return {
        ok: true,
        key,
        offset,
        size: file.size,
        read: data.length,
        eof: offset + data.length >= file.size,
        data,
    };
}

async function opfsStat(key) {
    try {
        const { dir, name } = await opfsParentDir(key, false);
        const handle = await dir.getFileHandle(name, { create: false });
        const file = await handle.getFile();
        return { ok: true, key, exists: true, size: file.size, updatedAt: file.lastModified || 0 };
    }
    catch (e) {
        if (isNotFoundError(e))
            return { ok: true, key, exists: false, size: 0, updatedAt: 0 };
        throw e;
    }
}

async function opfsDelete(key) {
    try {
        const { dir, name } = await opfsParentDir(key, false);
        await dir.removeEntry(name);
        return { ok: true, key, existed: true };
    }
    catch (e) {
        if (isNotFoundError(e))
            return { ok: true, key, existed: false };
        throw e;
    }
}

async function opfsWalk(dir, prefix, out) {
    if (out.length >= MAX_LIST_OBJECTS)
        return;
    for await (const handle of dir.values()) {
        if (out.length >= MAX_LIST_OBJECTS)
            return;
        const key = prefix ? prefix + "/" + handle.name : handle.name;
        if (handle.kind === "directory") {
            await opfsWalk(handle, key, out);
        }
        else {
            const file = await handle.getFile();
            out.push({ key, size: file.size, updatedAt: file.lastModified || 0 });
        }
    }
}

async function listOpfsObjects(prefix) {
    const out = [];
    try {
        const dir = await opfsVaultDir(false);
        await opfsWalk(dir, "", out);
    }
    catch (e) {
        if (isNotFoundError(e))
            return [];
        throw e;
    }
    const filtered = prefix ? out.filter((item) => item.key === prefix || item.key.startsWith(prefix + "/")) : out;
    filtered.sort((a, b) => a.key.localeCompare(b.key));
    return filtered;
}

/* ---------------- IndexedDB / memory fallback ---------------- */

function openFallbackDb() {
    if (fallbackDbPromise)
        return fallbackDbPromise;
    if (typeof indexedDB === "undefined")
        return Promise.reject(new Error("IndexedDB is unavailable"));
    fallbackDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(FALLBACK_DB_NAME, FALLBACK_DB_VERSION);
        req.onupgradeneeded = () => {
            const database = req.result;
            if (!database.objectStoreNames.contains(FALLBACK_STORE))
                database.createObjectStore(FALLBACK_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB is unavailable"));
    });
    return fallbackDbPromise;
}

async function idbGet(key) {
    const database = await openFallbackDb();
    return await new Promise((resolve, reject) => {
        const tx = database.transaction(FALLBACK_STORE, "readonly");
        const req = tx.objectStore(FALLBACK_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error("IndexedDB read failed"));
    });
}

async function idbPut(key, value) {
    const database = await openFallbackDb();
    await new Promise((resolve, reject) => {
        const tx = database.transaction(FALLBACK_STORE, "readwrite");
        tx.objectStore(FALLBACK_STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("IndexedDB write failed"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB write aborted"));
    });
}

async function idbDelete(key) {
    const database = await openFallbackDb();
    await new Promise((resolve, reject) => {
        const tx = database.transaction(FALLBACK_STORE, "readwrite");
        tx.objectStore(FALLBACK_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("IndexedDB delete failed"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB delete aborted"));
    });
}

async function idbAll() {
    const database = await openFallbackDb();
    return await new Promise((resolve, reject) => {
        const tx = database.transaction(FALLBACK_STORE, "readonly");
        const req = tx.objectStore(FALLBACK_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error || new Error("IndexedDB list failed"));
    });
}

function fallbackGetRecord(key) {
    if (typeof indexedDB === "undefined")
        return Promise.resolve(memoryStore.get(key) || null);
    return idbGet(key);
}

function fallbackPutRecord(key, record) {
    if (typeof indexedDB === "undefined") {
        memoryStore.set(key, record);
        return Promise.resolve();
    }
    return idbPut(key, record);
}

function fallbackDeleteRecord(key) {
    if (typeof indexedDB === "undefined") {
        memoryStore.delete(key);
        return Promise.resolve();
    }
    return idbDelete(key);
}

async function fallbackAllRecords() {
    if (typeof indexedDB === "undefined")
        return Array.from(memoryStore.values());
    return await idbAll();
}

function applyChunkWrite(existingBytes, offset, data) {
    const existing = existingBytes ? toUint8Array(existingBytes) : new Uint8Array(0);
    const end = offset + data.length;
    const size = offset === 0 ? data.length : Math.max(existing.length, end);
    const out = new Uint8Array(size);
    if (offset !== 0 && existing.length) {
        const keep = Math.min(existing.length, size);
        out.set(existing.subarray(0, keep), 0);
    }
    out.set(data, offset);
    return out;
}

async function idbWriteChunk(key, offset, data) {
    const existing = await fallbackGetRecord(key);
    const bytes = applyChunkWrite(existing?.data, offset, data);
    const updatedAt = now();
    await fallbackPutRecord(key, { key, data: bytes, updatedAt });
    return { ok: true, key, offset, written: data.length, size: bytes.length };
}

async function idbReadChunk(key, offset, length) {
    const existing = await fallbackGetRecord(key);
    if (!existing)
        throw new Error("Storage object not found: " + key);
    const bytes = toUint8Array(existing.data);
    const slice = offset >= bytes.length ? new Uint8Array(0) : bytes.slice(offset, offset + length);
    return {
        ok: true,
        key,
        offset,
        size: bytes.length,
        read: slice.length,
        eof: offset + slice.length >= bytes.length,
        data: slice,
    };
}

async function idbStat(key) {
    const existing = await fallbackGetRecord(key);
    if (!existing)
        return { ok: true, key, exists: false, size: 0, updatedAt: 0 };
    const bytes = toUint8Array(existing.data);
    return { ok: true, key, exists: true, size: bytes.length, updatedAt: Number(existing.updatedAt) || 0 };
}

async function idbDeleteObject(key) {
    const existing = await fallbackGetRecord(key);
    if (!existing)
        return { ok: true, key, existed: false };
    await fallbackDeleteRecord(key);
    return { ok: true, key, existed: true };
}

async function listIdbObjects(prefix) {
    const records = await fallbackAllRecords();
    const out = records
        .map((record) => ({
            key: String(record?.key || ""),
            size: Math.max(0, toUint8Array(record?.data).length),
            updatedAt: Number(record?.updatedAt) || 0,
        }))
        .filter((item) => item.key)
        .filter((item) => !prefix || item.key === prefix || item.key.startsWith(prefix + "/"));
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out.slice(0, MAX_LIST_OBJECTS);
}

/* ---------------- public chunk/object API ---------------- */

async function withRoot(rootId, fn) {
    try {
        const target = resolveRootBackend(rootId);
        return await fn(target);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
}

export async function writeDeviceStorageChunk(rootId, key, offset, bytes) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    const off = Number(offset);
    if (!Number.isFinite(off) || off < 0 || Math.floor(off) !== off)
        return { ok: false, error: "Storage offset must be a non-negative integer" };
    const data = toUint8Array(bytes);
    if (data.length > DEVICE_STORAGE_MAX_CHUNK_BYTES)
        return { ok: false, error: "Storage chunk is larger than " + DEVICE_STORAGE_MAX_CHUNK_BYTES + " bytes" };
    return await withRoot(rootId, async (target) => {
        if (target.backend === "native")
            return await nativeWriteChunk(target.id, safeKey, off, data);
        try {
            if (browserBackendKind() === "opfs")
                return await opfsWriteChunk(safeKey, off, data);
            return await idbWriteChunk(safeKey, off, data);
        }
        catch (e) {
            return { ok: false, error: errorMessage(e, "Browser storage write failed") };
        }
    });
}

export async function readDeviceStorageChunk(rootId, key, offset, length = DEVICE_STORAGE_CHUNK_BYTES) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    const off = Number(offset);
    if (!Number.isFinite(off) || off < 0 || Math.floor(off) !== off)
        return { ok: false, error: "Storage offset must be a non-negative integer" };
    const len = Math.max(1, Math.min(DEVICE_STORAGE_MAX_CHUNK_BYTES, Math.floor(Number(length) || DEVICE_STORAGE_CHUNK_BYTES)));
    return await withRoot(rootId, async (target) => {
        if (target.backend === "native")
            return await nativeReadChunk(target.id, safeKey, off, len);
        try {
            if (browserBackendKind() === "opfs")
                return await opfsReadChunk(safeKey, off, len);
            return await idbReadChunk(safeKey, off, len);
        }
        catch (e) {
            if (isNotFoundError(e))
                return { ok: false, error: "Storage object not found: " + safeKey };
            return { ok: false, error: errorMessage(e, "Browser storage read failed") };
        }
    });
}

export async function writeDeviceStorageObject(rootId, key, bytes, options = {}) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    const data = toUint8Array(bytes);
    const chunkBytes = Math.max(1024, Math.min(
        DEVICE_STORAGE_MAX_CHUNK_BYTES,
        Math.floor(Number(options.chunkBytes) || DEVICE_STORAGE_CHUNK_BYTES)
    ));
    let effectiveRoot;
    try {
        effectiveRoot = resolveRootBackend(rootId).id;
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    let size = 0;
    let chunks = 0;
    if (data.length === 0) {
        const res = await writeDeviceStorageChunk(effectiveRoot, safeKey, 0, data);
        if (!res.ok)
            return res;
        return { ok: true, key: safeKey, size: res.size || 0, written: 0, chunks: 1 };
    }
    for (let offset = 0; offset < data.length; offset += chunkBytes) {
        const part = data.subarray(offset, Math.min(data.length, offset + chunkBytes));
        const res = await writeDeviceStorageChunk(effectiveRoot, safeKey, offset, part);
        if (!res.ok)
            return res;
        size = res.size;
        chunks++;
    }
    return { ok: true, key: safeKey, size, written: data.length, chunks };
}

export async function readDeviceStorageObject(rootId, key, options = {}) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    const chunkBytes = Math.max(1024, Math.min(
        DEVICE_STORAGE_MAX_CHUNK_BYTES,
        Math.floor(Number(options.chunkBytes) || DEVICE_STORAGE_CHUNK_BYTES)
    ));
    const maxBytes = Math.max(1, Number(options.maxBytes) || MAX_READ_OBJECT_BYTES);
    let effectiveRoot;
    const parts = [];
    let offset = 0;
    let size = 0;
    try {
        effectiveRoot = resolveRootBackend(rootId).id;
        while (true) {
            const res = await readDeviceStorageChunk(effectiveRoot, safeKey, offset, chunkBytes);
            if (!res.ok)
                return res;
            size = res.size || size;
            if (!res.data || res.data.length === 0)
                break;
            if (offset + res.data.length > maxBytes)
                return { ok: false, error: "Storage object is larger than the read limit" };
            parts.push(res.data);
            offset += res.data.length;
            if (res.eof || res.read === 0)
                break;
        }
    }
    catch (e) {
        return { ok: false, error: errorMessage(e, "Storage read failed") };
    }
    const data = concatBytes(parts);
    return { ok: true, key: safeKey, size: size || data.length, data };
}

export async function statDeviceStorageObject(rootId, key) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    return await withRoot(rootId, async (target) => {
        if (target.backend === "native")
            return await nativeStat(target.id, safeKey);
        try {
            if (browserBackendKind() === "opfs")
                return await opfsStat(safeKey);
            return await idbStat(safeKey);
        }
        catch (e) {
            return { ok: false, error: errorMessage(e, "Storage stat failed") };
        }
    });
}

export async function deleteDeviceStorageObject(rootId, key) {
    let safeKey;
    try {
        safeKey = normalizeStorageKey(key);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    return await withRoot(rootId, async (target) => {
        if (target.backend === "native")
            return await nativeDelete(target.id, safeKey);
        try {
            if (browserBackendKind() === "opfs")
                return await opfsDelete(safeKey);
            return await idbDeleteObject(safeKey);
        }
        catch (e) {
            return { ok: false, error: errorMessage(e, "Storage delete failed") };
        }
    });
}

export async function listDeviceStorageObjects(rootId, prefix = "") {
    let safePrefix;
    try {
        safePrefix = normalizeStoragePrefix(prefix);
    }
    catch (e) {
        return { ok: false, error: errorMessage(e) };
    }
    return await withRoot(rootId, async (target) => {
        if (target.backend === "native")
            return await nativeList(target.id, safePrefix);
        try {
            const objects = browserBackendKind() === "opfs"
                ? await listOpfsObjects(safePrefix)
                : await listIdbObjects(safePrefix);
            return { ok: true, objects };
        }
        catch (e) {
            return { ok: false, error: errorMessage(e, "Storage list failed") };
        }
    });
}

/** Write, stat, read back and delete a small probe object on the active root. */
export async function selfTestDeviceStorage(rootId) {
    const started = now();
    const key = "selftest/roundtrip-" + started.toString(36) + ".bin";
    const payload = new Uint8Array(8192);
    for (let i = 0; i < payload.length; i++)
        payload[i] = (i * 31 + 7) & 0xff;
    try {
        const target = resolveRootBackend(rootId);
        const effectiveRoot = target.id;
        const written = await writeDeviceStorageObject(effectiveRoot, key, payload, { chunkBytes: 2048 });
        if (!written.ok)
            return { ...written, rootId: effectiveRoot, key };
        const stat = await statDeviceStorageObject(effectiveRoot, key);
        if (!stat.ok || !stat.exists || stat.size !== payload.length) {
            await deleteDeviceStorageObject(effectiveRoot, key);
            return { ok: false, rootId: effectiveRoot, key, error: stat.error || "Storage self-test size mismatch" };
        }
        const read = await readDeviceStorageObject(effectiveRoot, key, { chunkBytes: 2048 });
        if (!read.ok) {
            await deleteDeviceStorageObject(effectiveRoot, key);
            return { ...read, rootId: effectiveRoot, key };
        }
        const matches = read.data.length === payload.length && read.data.every((byte, index) => byte === payload[index]);
        const removed = await deleteDeviceStorageObject(effectiveRoot, key);
        if (!matches)
            return { ok: false, rootId: effectiveRoot, key, error: "Storage self-test data mismatch" };
        if (!removed.ok)
            return { ...removed, rootId: effectiveRoot, key };
        return {
            ok: true,
            rootId: effectiveRoot,
            key,
            bytes: payload.length,
            chunks: written.chunks,
            durationMs: Math.max(0, now() - started),
        };
    }
    catch (e) {
        await deleteDeviceStorageObject(rootId, key);
        return { ok: false, rootId: rootId || "", key, error: errorMessage(e, "Storage self-test failed") };
    }
}

/** Lightweight capability info used by host profile reporting. */
export function deviceStorageCapabilities() {
    return {
        native: nativeStorageSupported(),
        opfs: browserOpfsAvailable(),
        backend: nativeStorageSupported() ? "native" : browserBackendKind(),
    };
}

/** True when the native bridge exposes the complete storage method set. */
export function deviceStorageHasNative() {
    return nativeStorageSupported();
}

/** Exposed for diagnostics/tests without leaking native internals. */
export function deviceStorageMethodSupported(method) {
    return nativeSupports(method);
}
