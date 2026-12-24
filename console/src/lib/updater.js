/* Configurable updater for the Android shell (and browser fallback check).
 *
 * On Android the native bridge downloads the APK, verifies SHA-256 and opens
 * the system package installer; the manifest URL, auto-check toggle and check
 * interval are configurable from Settings and persisted in native prefs +
 * localStorage. In a browser the same check reports the available APK link.
 */
import { createSignal } from "solid-js";
import { nativeAvailable, nativeCall } from "./native";

export const UPDATER_STORAGE_KEY = "lenslite.updater.v1";
export const APP_VERSION = "2.1.0";
export const APP_VERSION_CODE = 1;

function defaultManifestUrl() {
    const origin = typeof location !== "undefined" && location.origin && location.origin !== "null"
        ? location.origin
        : "https://sylchi.github.io";
    const base = typeof import.meta !== "undefined" && import.meta.env && import.meta.env.BASE_URL
        ? String(import.meta.env.BASE_URL)
        : "/";
    return origin.replace(/\/+$/, "") + base.replace(/\/+$/, "") + "/updates/android.json";
}

export const DEFAULT_UPDATER_CONFIG = {
    manifestUrl: defaultManifestUrl(),
    autoCheck: true,
    checkIntervalHours: 12,
    channel: "stable",
    lastCheckedAt: 0,
    lastResult: "",
};

function normalizeConfig(raw, base) {
    const src = raw && typeof raw === "object" ? raw : {};
    const fallback = base || DEFAULT_UPDATER_CONFIG;
    const url = typeof src.manifestUrl === "string" ? src.manifestUrl.trim().slice(0, 600) : fallback.manifestUrl;
    const hoursRaw = Number(src.checkIntervalHours);
    const hours = Number.isFinite(hoursRaw) ? Math.min(168, Math.max(1, Math.round(hoursRaw))) : fallback.checkIntervalHours;
    return {
        manifestUrl: url,
        autoCheck: src.autoCheck === undefined ? fallback.autoCheck : !!src.autoCheck,
        checkIntervalHours: hours,
        channel: typeof src.channel === "string" && src.channel.trim() ? src.channel.trim().slice(0, 32) : fallback.channel,
        lastCheckedAt: Number(src.lastCheckedAt) || Number(fallback.lastCheckedAt) || 0,
        lastResult: typeof src.lastResult === "string" ? src.lastResult.slice(0, 200) : (fallback.lastResult || ""),
    };
}

function readLocalConfig() {
    try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(UPDATER_STORAGE_KEY) : null;
        if (!raw)
            return { ...DEFAULT_UPDATER_CONFIG };
        return normalizeConfig(JSON.parse(raw));
    }
    catch {
        return { ...DEFAULT_UPDATER_CONFIG };
    }
}

function writeLocalConfig(cfg) {
    try {
        if (typeof localStorage !== "undefined")
            localStorage.setItem(UPDATER_STORAGE_KEY, JSON.stringify(cfg));
    }
    catch {
        /* storage may be unavailable */
    }
}

export const [updaterConfig, setUpdaterConfig] = createSignal(readLocalConfig());
export const [updaterInfo, setUpdaterInfo] = createSignal({
    native: false, versionCode: APP_VERSION_CODE, versionName: APP_VERSION, packageName: "", sdkInt: 0,
});
export const [updaterStatus, setUpdaterStatus] = createSignal({
    phase: "idle",
    checking: false,
    installing: false,
    checkedAt: 0,
    available: false,
    update: null,
    message: "",
    error: "",
});

function parseVersion(value) {
    const parts = String(value || "").replace(/^v/i, "").split(/[.+-]/).map((x) => parseInt(x, 10));
    return parts.map((n) => (Number.isFinite(n) ? n : 0));
}

export function compareVersions(a, b) {
    const av = parseVersion(a);
    const bv = parseVersion(b);
    const len = Math.max(av.length, bv.length, 3);
    for (let i = 0; i < len; i++) {
        const d = (av[i] || 0) - (bv[i] || 0);
        if (d !== 0)
            return d > 0 ? 1 : -1;
    }
    return 0;
}

function normalizeSha(value) {
    const s = String(value || "").trim().toLowerCase().replace(/^sha256:/, "");
    return /^[a-f0-9]{64}$/.test(s) ? s : "";
}

/** Normalize and validate an update manifest JSON object. */
export function validateUpdateManifest(raw, manifestUrl) {
    let data = raw;
    if (typeof data === "string") {
        try {
            data = JSON.parse(data);
        }
        catch {
            throw new Error("Update manifest is not valid JSON");
        }
    }
    if (!data || typeof data !== "object")
        throw new Error("Update manifest must be a JSON object");
    // Allow either a flat object or { latest: {...} }.
    if (data.latest && typeof data.latest === "object" && !data.versionCode && !data.versionName)
        data = data.latest;
    const versionCode = Math.max(0, parseInt(data.versionCode, 10) || 0);
    const versionName = String(data.versionName || data.version || "").trim().slice(0, 48);
    if (!versionCode && !versionName)
        throw new Error("Update manifest needs versionCode or versionName");
    let apkUrl = String(data.apkUrl || data.url || "").trim();
    if (apkUrl) {
        try {
            apkUrl = new URL(apkUrl, manifestUrl || defaultManifestUrl()).toString();
        }
        catch {
            throw new Error("Update manifest apkUrl is invalid");
        }
        if (!/^https?:\/\//i.test(apkUrl))
            throw new Error("Update apkUrl must use http or https");
    }
    return {
        versionCode,
        versionName,
        apkUrl,
        sha256: normalizeSha(data.sha256),
        notes: String(data.notes || data.changelog || "").slice(0, 4000),
        mandatory: !!data.mandatory,
        publishedAt: Number(data.publishedAt) || 0,
        size: Math.max(0, Number(data.size) || 0),
        manifestUrl: manifestUrl || "",
    };
}

/** True when the manifest is newer than the running app version. */
export function isUpdateNewer(manifest, current) {
    const cur = current || { versionCode: APP_VERSION_CODE, versionName: APP_VERSION };
    const sm = validateUpdateManifest(manifest, manifest?.manifestUrl || "");
    if (sm.versionCode && Number(cur.versionCode) > 0)
        return sm.versionCode > Number(cur.versionCode);
    return compareVersions(sm.versionName, cur.versionName || APP_VERSION) > 0;
}

function updateStatus(patch) {
    const prev = updaterStatus();
    setUpdaterStatus({ ...prev, ...patch });
}

/** Load persisted updater config (native preferences when on Android). */
export async function loadUpdaterConfig() {
    let cfg = readLocalConfig();
    if (nativeAvailable()) {
        const res = await nativeCall("updaterConfig", { action: "get" }, 15000);
        if (res && res.ok) {
            const info = res.info && typeof res.info === "object" ? res.info : {};
            setUpdaterInfo({
                native: true,
                versionCode: Number(info.versionCode) || APP_VERSION_CODE,
                versionName: String(info.versionName || APP_VERSION),
                packageName: String(info.packageName || ""),
                sdkInt: Number(info.sdkInt) || 0,
                canInstall: info.canInstall !== false,
            });
            if (res.config && typeof res.config === "object") {
                // Native prefs hold the last explicit values; normalizeConfig
                // preserves local check metadata when native lacks it.
                cfg = normalizeConfig(res.config, cfg);
            }
        }
    }
    else {
        setUpdaterInfo({ native: false, versionCode: APP_VERSION_CODE, versionName: APP_VERSION, packageName: "", sdkInt: 0 });
    }
    setUpdaterConfig(cfg);
    writeLocalConfig(cfg);
    return cfg;
}

/** Persist a partial config update in localStorage and native prefs. */
export async function saveUpdaterConfig(patch = {}) {
    const next = normalizeConfig({ ...updaterConfig(), ...patch }, updaterConfig());
    setUpdaterConfig(next);
    writeLocalConfig(next);
    if (nativeAvailable()) {
        const res = await nativeCall("updaterConfig", {
            action: "set",
            manifestUrl: next.manifestUrl,
            autoCheck: next.autoCheck,
            checkIntervalHours: next.checkIntervalHours,
            channel: next.channel,
        }, 15000);
        if (res && !res.ok)
            throw new Error(res.error || "Could not save updater settings");
        if (res?.info)
            setUpdaterInfo((prev) => ({ ...prev, ...res.info }));
    }
    return next;
}

async function fetchManifestBrowser(manifestUrl) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
    try {
        const res = await fetch(manifestUrl, { method: "GET", cache: "no-store", signal: controller?.signal });
        if (!res.ok)
            throw new Error("Update manifest returned HTTP " + res.status);
        const text = await res.text();
        if (text.length > 256 * 1024)
            throw new Error("Update manifest is too large");
        return validateUpdateManifest(text, manifestUrl);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}

/** Check the configured manifest for a newer version. */
export async function checkForUpdate(opts = {}) {
    const cfg = updaterConfig();
    const manifestUrl = String(opts.manifestUrl ?? cfg.manifestUrl ?? "").trim();
    if (!manifestUrl)
        return finishCheck({ ok: false, error: "No update manifest URL configured" }, opts);
    if (!/^https?:\/\//i.test(manifestUrl))
        return finishCheck({ ok: false, error: "Update manifest URL must start with http:// or https://" }, opts);
    if (updaterStatus().checking)
        return { ok: false, error: "An update check is already running" };
    updateStatus({ checking: true, phase: "checking", message: "Checking for updates…", error: "" });
    let result;
    try {
        if (nativeAvailable()) {
            const res = await nativeCall("checkForUpdate", { manifestUrl, channel: cfg.channel || "stable" }, 30000);
            if (!res || !res.ok)
                throw new Error((res && res.error) || "Update check failed");
            if (res.current && typeof res.current === "object") {
                setUpdaterInfo((prev) => ({
                    ...prev,
                    native: true,
                    versionCode: Number(res.current.versionCode) || prev.versionCode,
                    versionName: String(res.current.versionName || prev.versionName),
                    packageName: String(res.current.packageName || prev.packageName),
                    sdkInt: Number(res.current.sdkInt) || prev.sdkInt,
                }));
            }
            const manifest = res.manifest ? validateUpdateManifest(res.manifest, manifestUrl) : null;
            const available = !!res.available && !!manifest;
            result = { ok: true, available, manifest, current: res.current || null };
        }
        else {
            const manifest = await fetchManifestBrowser(manifestUrl);
            const info = updaterInfo();
            const available = isUpdateNewer(manifest, { versionCode: info.versionCode, versionName: info.versionName });
            result = { ok: true, available, manifest, current: { versionCode: info.versionCode, versionName: info.versionName } };
        }
    }
    catch (e) {
        result = { ok: false, error: (e && e.message) || String(e) };
    }
    return finishCheck(result, opts);
}

function finishCheck(result, opts = {}) {
    const cfg = updaterConfig();
    const checkedAt = Date.now();
    const nextCfg = normalizeConfig({
        ...cfg,
        lastCheckedAt: checkedAt,
        lastResult: result.ok
            ? (result.available ? "Update available: v" + (result.manifest?.versionName || result.manifest?.versionCode) : "You are up to date")
            : "Check failed: " + (result.error || "unknown error"),
    }, cfg);
    setUpdaterConfig(nextCfg);
    writeLocalConfig(nextCfg);
    if (result.ok) {
        const manifest = result.manifest || null;
        updateStatus({
            phase: result.available ? "available" : "current",
            checking: false,
            checkedAt,
            available: !!result.available,
            update: result.available ? manifest : null,
            message: result.available
                ? "Update available: v" + (manifest?.versionName || manifest?.versionCode)
                : "Vision is up to date",
            error: "",
        });
    }
    else {
        updateStatus({
            phase: "error",
            checking: false,
            checkedAt,
            available: false,
            update: null,
            message: "",
            error: result.error || "Update check failed",
        });
    }
    return result;
}

/** Download and hand the APK to the system installer (browser opens URL).
 * Pass an explicit manifest to download a published current-release APK. */
export async function downloadAndInstallUpdate(updateOverride = null) {
    const update = updateOverride || updaterStatus().update;
    if (!update || !update.apkUrl)
        return { ok: false, error: "No APK download URL is published in the update manifest" };
    if (updaterStatus().installing)
        return { ok: false, error: "Update download is already running" };
    updateStatus({ installing: true, phase: "downloading", message: "Downloading " + (update.versionName || "update") + "…", error: "" });
    try {
        if (nativeAvailable()) {
            const res = await nativeCall("downloadAndInstall", { update, manifestUrl: updaterConfig().manifestUrl }, 300000);
            if (!res || !res.ok) {
                const err = (res && res.error) || "Update download failed";
                updateStatus({ installing: false, phase: res?.needsPermission ? "permission" : "error", message: res?.needsPermission ? "Allow Vision to install updates, then tap Install again." : "", error: err });
                return { ok: false, error: err, needsPermission: !!res?.needsPermission };
            }
            updateStatus({
                installing: false,
                phase: res.started ? "installing" : "downloaded",
                message: res.started ? "Installer opened — confirm to install v" + (update.versionName || update.versionCode) : "Update downloaded",
                error: "",
            });
            return res;
        }
        const a = document.createElement("a");
        a.href = update.apkUrl;
        a.download = "lenslite-" + (update.versionName || update.versionCode) + ".apk";
        a.target = "_blank";
        a.rel = "noopener";
        a.click();
        updateStatus({ installing: false, phase: "downloaded", message: "APK download started — install it from your Downloads app.", error: "" });
        return { ok: true, started: false, browser: true };
    }
    catch (e) {
        const err = (e && e.message) || String(e);
        updateStatus({ installing: false, phase: "error", error: err });
        return { ok: false, error: err };
    }
}

/** Load config and optionally run a due background check. */
export async function initUpdater(opts = {}) {
    try {
        const cfg = await loadUpdaterConfig();
        const elapsed = Date.now() - (Number(cfg.lastCheckedAt) || 0);
        const intervalMs = Math.max(1, Number(cfg.checkIntervalHours) || 12) * 3600 * 1000;
        if (cfg.autoCheck && cfg.manifestUrl && (opts.force || elapsed >= intervalMs)) {
            setTimeout(() => { void checkForUpdate({ silent: true }).catch(() => { }); }, 1200);
        }
        return { ok: true, config: cfg };
    }
    catch (e) {
        updateStatus({ phase: "error", error: (e && e.message) || String(e) });
        return { ok: false, error: (e && e.message) || String(e) };
    }
}

/** Check the manifest now, then download/install the published APK. Used by
 * the prominent Download actions so users do not have to know the version. */
export async function checkAndDownloadUpdate() {
    const st = updaterStatus();
    if (st.checking || st.installing)
        return { ok: false, error: "An update check or download is already running" };
    if (!(st.available && st.update)) {
        const checked = await checkForUpdate({ force: true });
        if (!checked.ok)
            return { ok: false, error: checked.error || "Update check failed" };
        const manifest = checked.manifest || null;
        if (!checked.available) {
            if (manifest && manifest.apkUrl)
                return await downloadAndInstallUpdate(manifest);
            return { ok: true, available: false, current: true, manifest, message: "Vision is up to date — no APK download URL is published" };
        }
        if (manifest && manifest.apkUrl)
            return await downloadAndInstallUpdate(manifest);
        return { ok: false, error: "Update available but manifest has no apkUrl" };
    }
    return await downloadAndInstallUpdate();
}

/** Reset updater signals for tests. */
export function resetUpdaterForTests() {
    setUpdaterConfig({ ...DEFAULT_UPDATER_CONFIG });
    setUpdaterInfo({ native: false, versionCode: APP_VERSION_CODE, versionName: APP_VERSION, packageName: "", sdkInt: 0 });
    setUpdaterStatus({ phase: "idle", checking: false, installing: false, checkedAt: 0, available: false, update: null, message: "", error: "" });
}
