/* Flux CD / GitOps: browser-native source, kustomize and helm controllers.
 *
 * Implements the Flux v1/v2 CRDs (source.toolkit.fluxcd.io, kustomize.toolkit.fluxcd.io,
 * helm.toolkit.fluxcd.io) over the console cluster state:
 *   - GitRepository: resolves GitHub / GitLab / generic tarball archive URLs,
 *     fetches directly from the browser (or through an explicitly configured
 *     CORS-capable egress relay), verifies the archive checksum with WebCrypto
 *     SHA-256 and extracts it with the same browser-native gunzip/tar decoder
 *     used for OCI layers.
 *   - OCIRepository: pulls OCI artifacts directly from docker.io / ghcr.io /
 *     quay.io in the browser (or through an explicitly configured CORS-capable
 *     OCI relay), verifying manifest and layer digests.
 *   - HelmRepository / HelmChart: fetch index.yaml and chart archives.
 *   - Kustomization: builds overlays (resources, bases, patches, strategic merge,
 *     JSON6902, generators, namePrefix/nameSuffix, namespace, commonLabels,
 *     commonAnnotations, images, postBuild substitution), applies manifests and
 *     prunes objects that left the inventory.
 *   - HelmRelease: browser-native Helm renderer for a documented subset of Go
 *     templates (values lookups, .Release / .Chart fields, quote/default/printf),
 *     applying rendered manifests with release inventory tracking.
 *
 * Upstream Flux controller binaries (Go) do not run in the browser. This module
 * is an independent implementation of Flux reconciliation semantics; unsupported
 * features and template constructs fail explicitly instead of being ignored.
 */
import * as yaml from "js-yaml";
import { uid, now } from "./core";
import { S, save } from "./store";
import { sha256Hex, gunzipLayer, extractTar, parseDockerRef, OCI_REGISTRIES } from "./oci";
import { fetchEgress } from "./egress";

const iso = (ts) => new Date(ts || now()).toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x == null ? {} : x));
const dec = new TextDecoder();
const enc = new TextEncoder();

function fluxErr(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
}
function errorMessage(e) {
    return e && e.message ? e.message : String(e);
}
function lower(v) {
    return String(v == null ? "" : v).trim().toLowerCase();
}
function nonEmptyMap(m) {
    return m && typeof m === "object" && !Array.isArray(m) && Object.keys(m).length ? m : undefined;
}

/* ============================================================
   Hooks registered by mutations.js so Flux can apply / delete
   manifests without importing the mutation layer (no cycle).
   ============================================================ */
let fluxHooks = { apply: null, remove: null };
export function setFluxHooks(hooks = {}) {
    fluxHooks = { apply: hooks.apply || null, remove: hooks.remove || null };
}
export function fluxHooksReady() {
    return typeof fluxHooks.apply === "function";
}
async function ensureFluxHooks() {
    if (fluxHooks.apply && fluxHooks.remove) return;
    try {
        const m = await import("./mutations");
        if (m && typeof m.registerFluxHooks === "function") m.registerFluxHooks();
    }
    catch { /* the missing-hook error below describes the failure */ }
}

/* ============================================================
   Mixed-case field names used by the Flux CRDs
   (metadata fields stay camelCase; spec keys mirror Flux docs).
   ============================================================ */
const FLUX_API = {
    GitRepository: { group: "source.toolkit.fluxcd.io", version: "v1", plural: "gitrepositories", kind: "GitRepository" },
    OCIRepository: { group: "source.toolkit.fluxcd.io", version: "v1", plural: "ocirepositories", kind: "OCIRepository" },
    HelmRepository: { group: "source.toolkit.fluxcd.io", version: "v1", plural: "helmrepositories", kind: "HelmRepository" },
    HelmChart: { group: "source.toolkit.fluxcd.io", version: "v1", plural: "helmcharts", kind: "HelmChart" },
    Kustomization: { group: "kustomize.toolkit.fluxcd.io", version: "v1", plural: "kustomizations", kind: "Kustomization" },
    HelmRelease: { group: "helm.toolkit.fluxcd.io", version: "v2", plural: "helmreleases", kind: "HelmRelease" },
};
const FLUX_COLLECTION = {
    GitRepository: "gitRepositories",
    OCIRepository: "ociRepositories",
    HelmRepository: "helmRepositories",
    HelmChart: "helmCharts",
    Kustomization: "kustomizations",
    HelmRelease: "helmReleases",
};

/* ============================================================
   Duration + semver helpers
   ============================================================ */
export function parseFluxDuration(input, fallbackMs = 600000) {
    if (typeof input === "number" && Number.isFinite(input)) return input >= 0 ? input : fallbackMs;
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(input == null ? "" : input).trim());
    if (!m) return fallbackMs;
    const n = parseFloat(m[1]);
    const mult = m[2] === "ms" ? 1 : m[2] === "s" ? 1000 : m[2] === "m" ? 60000 : 3600000;
    return Math.max(0, Math.floor(n * mult));
}

function parseSemver(v) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v == null ? "" : v).trim());
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
}
function compareSemver(a, b) {
    for (const k of ["major", "minor", "patch"]) {
        if (a[k] !== b[k]) return a[k] - b[k];
    }
    if (a.pre === b.pre) return 0;
    if (!a.pre) return 1;
    if (!b.pre) return -1;
    return a.pre < b.pre ? -1 : 1;
}
function satisfiesSimple(ver, constraint) {
    const c = String(constraint == null ? "" : constraint).trim();
    if (!c || c === "*" || c.toLowerCase() === "x") return true;
    if (c.startsWith("^")) {
        const base = parseSemver(c.slice(1));
        const v = parseSemver(ver);
        if (!base || !v) return false;
        if (compareSemver(v, base) < 0) return false;
        if (base.major > 0) return v.major === base.major;
        if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
        return v.major === 0 && v.minor === 0 && v.patch === base.patch;
    }
    if (c.startsWith("~")) {
        const base = parseSemver(c.slice(1));
        const v = parseSemver(ver);
        if (!base || !v) return false;
        if (compareSemver(v, base) < 0) return false;
        return v.major === base.major && v.minor === base.minor;
    }
    const op = /^(>=|<=|>|<|=)\s*(.+)$/.exec(c);
    if (op) {
        const base = parseSemver(op[2]);
        const v = parseSemver(ver);
        if (!base || !v) return false;
        const cmp = compareSemver(v, base);
        return op[1] === ">=" ? cmp >= 0 : op[1] === "<=" ? cmp <= 0 : op[1] === ">" ? cmp > 0 : op[1] === "<" ? cmp < 0 : cmp === 0;
    }
    if (/[xX*]/.test(c)) {
        const parts = c.replace(/^v/, "").split(".");
        const v = parseSemver(ver);
        if (!v) return false;
        const nums = [v.major, v.minor, v.patch];
        for (let i = 0; i < parts.length; i++) {
            if (parts[i] === "*" || parts[i] === "x" || parts[i] === "X") return true;
            if (Number(parts[i]) !== nums[i]) return false;
        }
        return parts.length === 3;
    }
    const base = parseSemver(c);
    const v = parseSemver(ver);
    if (base && v) return compareSemver(v, base) === 0;
    return c === String(ver);
}
function satisfiesSemver(ver, constraint) {
    if (!parseSemver(ver)) return false;
    const alternatives = String(constraint == null ? "" : constraint).split("||");
    return alternatives.some((alt) => {
        const tokens = alt.trim().replace(/,/g, " ").split(/\s+/).filter(Boolean);
        if (!tokens.length) return true;
        if (tokens.length === 1) return satisfiesSimple(ver, tokens[0]);
        // Hyphen range: 1.2.3 - 2.0.0
        const hyphen = alt.trim().match(/^(\S+)\s+-\s+(\S+)$/);
        if (hyphen) return satisfiesSimple(ver, ">=" + hyphen[1]) && satisfiesSimple(ver, "<=" + hyphen[2]);
        return tokens.every((t) => {
            if (/^(>=|<=|>|<|=)/.test(t)) return satisfiesSimple(ver, t);
            const parts = t.split(".");
            if (parts.length < 3) {
                // bare partial version is an x-range
                return satisfiesSimple(ver, t + (parts.length === 1 ? ".x.x" : ".x"));
            }
            return satisfiesSimple(ver, "=" + t);
        });
    });
}
export function selectSemverVersion(versions, constraint) {
    const list = (versions || []).filter((v) => parseSemver(v) && satisfiesSemver(v, constraint == null || constraint === "" ? "*" : constraint));
    list.sort((a, b) => compareSemver(parseSemver(b), parseSemver(a)));
    return list[0] || null;
}

/* ============================================================
   Condition helpers
   ============================================================ */
function setCondition(list, type, status, reason, message, ts) {
    const out = Array.isArray(list) ? list.slice() : [];
    const cur = out.find((c) => c.type === type);
    const same = cur && cur.status === status && cur.reason === reason && (cur.message || "") === (message || "");
    if (same) return { list: out, changed: false };
    const next = { type, status, reason: reason || "", message: message || "", lastTransitionTime: iso(ts) };
    const i = out.findIndex((c) => c.type === type);
    if (i >= 0) out[i] = next;
    else out.push(next);
    return { list: out, changed: true };
}
function readyOf(obj) {
    const c = (obj && obj.status && obj.status.conditions || []).find((x) => x.type === "Ready");
    return !!(c && c.status === "True");
}
function conditionOf(obj, type) {
    return (obj && obj.status && obj.status.conditions || []).find((x) => x.type === type) || null;
}
function assignStatus(obj, next) {
    const a = JSON.stringify(obj.status || {});
    const b = JSON.stringify(next || {});
    if (a === b) return false;
    obj.status = next;
    return true;
}
function finishStatus(obj, { ts, ready, reason, message, fields, keepArtifact }) {
    const prev = obj.status || {};
    const cond = setCondition(prev.conditions, "Ready", ready ? "True" : "False", reason, message, ts);
    const next = {
        ...prev,
        ...(fields || {}),
        observedGeneration: obj.generation || 1,
        conditions: cond.list,
    };
    if (!keepArtifact && next.artifact === undefined) delete next.artifact;
    if (ready) { delete next.lastError; delete next.lastErrorMessage; }
    else next.lastError = message || reason || "error";
    return assignStatus(obj, next);
}

const REASON_BY_CODE = {
    invalid_url: "InvalidURL", invalid_spec: "InvalidSpec", invalid_ref: "InvalidRef", invalid_archive: "InvalidArchive",
    invalid_tar: "InvalidArchive", invalid_gzip: "InvalidArchive", network_error: "FetchFailed", http_error: "FetchFailed",
    egress_denied: "FetchFailed", blocked_host: "FetchFailed", blocked_port: "FetchFailed", too_large: "FetchFailed",
    digest_mismatch: "DigestMismatch", unsupported_registry: "InvalidRef", unsupported_ref: "InvalidRef",
    unsupported_index: "UnsupportedArtifact", artifact_not_found: "ArtifactNotFound", source_not_found: "SourceNotFound",
    source_not_ready: "SourceNotReady", build_failed: "BuildFailed", apply_failed: "ApplyFailed", prune_failed: "PruneFailed",
    unsupported_template: "RenderFailed", invalid_template: "RenderFailed", applier_unavailable: "ReconciliationFailed",
    unsupported_repository_type: "InvalidSpec", unsupported_source_kind: "InvalidSpec", dependency_not_ready: "DependencyNotReady",
};

/* ============================================================
   Normalizers / serializers for the six Flux CRDs
   ============================================================ */
function commonMeta(input, nsFallback) {
    const meta = input.metadata || {};
    return {
        name: lower(meta.name || input.name),
        ns: input.ns || meta.namespace || nsFallback || S.ns || "default",
        labels: clone(meta.labels || input.labels || {}),
        annotations: clone(meta.annotations || input.annotations || {}),
        generation: Number(input.generation) || 1,
        createdAt: input.createdAt || now(),
        status: clone(input.status || {}),
    };
}
function fluxMetadata(obj) {
    const m = {
        name: obj.name,
        namespace: obj.ns,
        uid: obj.id,
        creationTimestamp: iso(obj.createdAt),
        generation: obj.generation || 1,
        resourceVersion: String(obj.createdAt || 1),
    };
    if (obj.labels && Object.keys(obj.labels).length) m.labels = clone(obj.labels);
    if (obj.annotations && Object.keys(obj.annotations).length) m.annotations = clone(obj.annotations);
    return m;
}
function normalizeSourceRef(ref) {
    if (!ref || typeof ref !== "object") return undefined;
    return {
        kind: String(ref.kind || "GitRepository"),
        name: lower(ref.name),
        ...(ref.namespace ? { namespace: lower(ref.namespace) } : {}),
    };
}
function normalizeDependsOn(list) {
    return (Array.isArray(list) ? list : []).filter((d) => d && d.name).map((d) => ({
        name: lower(d.name),
        ...(d.namespace ? { namespace: lower(d.namespace) } : {}),
    }));
}

export function normalizeGitRepository(input = {}) {
    const spec = input.spec || input;
    const ref = spec.ref || {};
    const meta = commonMeta(input);
    return {
        id: input.id || uid("gitrepo"), name: meta.name, ns: meta.ns,
        spec: {
            url: String(spec.url || "").trim(),
            interval: String(spec.interval || "5m"),
            ref: {
                ...(ref.branch ? { branch: String(ref.branch) } : {}),
                ...(ref.tag ? { tag: String(ref.tag) } : {}),
                ...(ref.semver ? { semver: String(ref.semver) } : {}),
                ...(ref.commit ? { commit: String(ref.commit) } : {}),
                ...(ref.name ? { name: String(ref.name) } : {}),
            },
            ...(spec.secretRef ? { secretRef: normalizeSourceRef(spec.secretRef) } : {}),
            ...(spec.ignore ? { ignore: String(spec.ignore) } : {}),
            ...(spec.timeout ? { timeout: String(spec.timeout) } : {}),
            ...(spec.suspend ? { suspend: true } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}
export function normalizeOciRepository(input = {}) {
    const spec = input.spec || input;
    const ref = spec.ref || {};
    const meta = commonMeta(input);
    return {
        id: input.id || uid("ocirepo"), name: meta.name, ns: meta.ns,
        spec: {
            url: String(spec.url || "").trim(),
            interval: String(spec.interval || "5m"),
            ref: {
                ...(ref.tag ? { tag: String(ref.tag) } : {}),
                ...(ref.digest ? { digest: String(ref.digest) } : {}),
                ...(ref.semver ? { semver: String(ref.semver) } : {}),
            },
            ...(spec.layerSelector ? { layerSelector: clone(spec.layerSelector) } : {}),
            ...(spec.ignore ? { ignore: String(spec.ignore) } : {}),
            ...(spec.serviceAccountName ? { serviceAccountName: String(spec.serviceAccountName) } : {}),
            ...(spec.suspend ? { suspend: true } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}
export function normalizeHelmRepository(input = {}) {
    const spec = input.spec || input;
    const meta = commonMeta(input);
    return {
        id: input.id || uid("helmrepo"), name: meta.name, ns: meta.ns,
        spec: {
            url: String(spec.url || "").trim(),
            type: String(spec.type || "default"),
            interval: String(spec.interval || "10m"),
            ...(spec.secretRef ? { secretRef: normalizeSourceRef(spec.secretRef) } : {}),
            ...(spec.suspend ? { suspend: true } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}
export function normalizeHelmChart(input = {}) {
    const spec = input.spec || input;
    const meta = commonMeta(input);
    return {
        id: input.id || uid("hc"), name: meta.name, ns: meta.ns,
        spec: {
            chart: String(spec.chart || "").trim(),
            version: String(spec.version || "*").trim(),
            interval: String(spec.interval || "10m"),
            sourceRef: normalizeSourceRef(spec.sourceRef) || { kind: "HelmRepository", name: "" },
            ...(spec.reconcileStrategy ? { reconcileStrategy: String(spec.reconcileStrategy) } : {}),
            ...(spec.suspend ? { suspend: true } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}
export function normalizeKustomization(input = {}) {
    const spec = input.spec || input;
    const meta = commonMeta(input);
    const patches = (Array.isArray(spec.patches) ? spec.patches : []).filter(Boolean).map((p) => ({
        patch: typeof p.patch === "string" ? p.patch : (p.patch && typeof p.patch === "object" ? clone(p.patch) : ""),
        ...(p.target ? { target: clone(p.target) } : {}),
    }));
    return {
        id: input.id || uid("ks"), name: meta.name, ns: meta.ns,
        spec: {
            interval: String(spec.interval || "10m"),
            path: String(spec.path || "./"),
            prune: !!spec.prune,
            ...(spec.suspend ? { suspend: true } : {}),
            ...(spec.targetNamespace ? { targetNamespace: lower(spec.targetNamespace) } : {}),
            sourceRef: normalizeSourceRef(spec.sourceRef) || { kind: "GitRepository", name: "" },
            dependsOn: normalizeDependsOn(spec.dependsOn),
            ...(patches.length ? { patches } : {}),
            ...(Array.isArray(spec.images) ? { images: clone(spec.images) } : {}),
            ...(spec.postBuild ? { postBuild: clone(spec.postBuild) } : {}),
            ...(spec.patchesStrategicMerge ? { patchesStrategicMerge: clone(spec.patchesStrategicMerge) } : {}),
            ...(spec.patchesJson6902 ? { patchesJson6902: clone(spec.patchesJson6902) } : {}),
            ...(Array.isArray(spec.serviceAccountName) ? {} : (spec.serviceAccountName ? { serviceAccountName: String(spec.serviceAccountName) } : {})),
            ...(spec.decryption ? { decryption: clone(spec.decryption) } : {}),
            ...(spec.timeout ? { timeout: String(spec.timeout) } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}
export function normalizeHelmRelease(input = {}) {
    const spec = input.spec || input;
    const meta = commonMeta(input);
    const chart = spec.chart && typeof spec.chart === "object" ? {
        ...(spec.chart.spec ? { spec: {
            chart: String(spec.chart.spec.chart || "").trim(),
            ...(spec.chart.spec.version ? { version: String(spec.chart.spec.version) } : {}),
            sourceRef: normalizeSourceRef(spec.chart.spec.sourceRef) || { kind: "HelmRepository", name: "" },
            ...(spec.chart.spec.interval ? { interval: String(spec.chart.spec.interval) } : {}),
        } } : {}),
    } : undefined;
    return {
        id: input.id || uid("hr"), name: meta.name, ns: meta.ns,
        spec: {
            interval: String(spec.interval || "10m"),
            ...(spec.suspend ? { suspend: true } : {}),
            releaseName: lower(spec.releaseName || meta.name),
            ...(spec.targetNamespace ? { targetNamespace: lower(spec.targetNamespace) } : {}),
            ...(spec.storageNamespace ? { storageNamespace: lower(spec.storageNamespace) } : {}),
            ...(chart ? { chart } : {}),
            ...(spec.chartRef ? { chartRef: { kind: String(spec.chartRef.kind || "HelmChart"), name: lower(spec.chartRef.name), ...(spec.chartRef.namespace ? { namespace: lower(spec.chartRef.namespace) } : {}) } } : {}),
            ...(spec.values ? { values: clone(spec.values) } : {}),
            dependsOn: normalizeDependsOn(spec.dependsOn),
            ...(spec.install ? { install: clone(spec.install) } : {}),
            ...(spec.upgrade ? { upgrade: clone(spec.upgrade) } : {}),
            ...(spec.rollback ? { rollback: clone(spec.rollback) } : {}),
            ...(spec.timeout ? { timeout: String(spec.timeout) } : {}),
        },
        labels: meta.labels, annotations: meta.annotations, generation: meta.generation, createdAt: meta.createdAt, status: meta.status,
    };
}

export function gitRepositoryResource(r) {
    return { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "GitRepository", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}
export function ociRepositoryResource(r) {
    return { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}
export function helmRepositoryResource(r) {
    return { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmRepository", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}
export function helmChartResource(r) {
    return { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "HelmChart", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}
export function kustomizationResource(r) {
    return { apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}
export function helmReleaseResource(r) {
    return { apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease", metadata: fluxMetadata(r), spec: clone(r.spec || {}), status: clone(r.status || {}) };
}

/* ============================================================
   In-memory source / chart caches + memory filesystem
   ============================================================ */
const sourceCache = new Map(); // "Client/ns/name" -> { revision, checksum, files: Map<path, Uint8Array> }
const helmRepoCache = new Map(); // "ns/name" -> { revision, checksum, indexUrl, baseUrl, index }
const helmChartCache = new Map(); // "ns/name" -> { revision, checksum, files, chartMeta, values }
export function clearFluxCache() {
    sourceCache.clear();
    helmRepoCache.clear();
    helmChartCache.clear();
}
function sourceKey(kind, ns, name) {
    return String(kind || "").replace(/^.*\//, "") + "/" + ns + "/" + name;
}

function createMemoryFs() {
    const entries = new Map(); // "/path" -> { type, bytes?, mode?, target? }
    const normalise = (p) => {
        let raw = String(p == null ? "" : p).replace(/\\/g, "/");
        const parts = [];
        for (const seg of raw.split("/")) {
            if (!seg || seg === ".") continue;
            if (seg === "..") { parts.pop(); continue; }
            parts.push(seg);
        }
        return "/" + parts.join("/");
    };
    const ensureDir = (p) => {
        const parts = normalise(p).split("/").filter(Boolean);
        let cur = "";
        for (const seg of parts) {
            cur += "/" + seg;
            const e = entries.get(cur);
            if (!e || e.type !== "dir") entries.set(cur, { type: "dir", mode: 0o755 });
        }
    };
    const fs = {
        entries,
        mkdirp(p, opts) {
            const path = normalise(p);
            ensureDir(path);
            if (opts && opts.mode != null) {
                const e = entries.get(path);
                if (e) e.mode = opts.mode;
            }
        },
        writeFile(p, data, opts) {
            const path = normalise(p);
            if (path === "/") throw new Error("cannot write root");
            const parent = path.slice(0, path.lastIndexOf("/")) || "/";
            ensureDir(parent);
            const bytes = data instanceof Uint8Array ? new Uint8Array(data) : (data instanceof ArrayBuffer ? new Uint8Array(data) : enc.encode(String(data)));
            entries.set(path, { type: "file", bytes, mode: (opts && opts.mode != null) ? opts.mode : 0o644 });
        },
        readFile(p) {
            const e = entries.get(normalise(p));
            if (!e || e.type !== "file") throw new Error("ENOENT: " + p);
            return new Uint8Array(e.bytes);
        },
        stat(p) {
            const path = normalise(p);
            if (path === "/") return { type: "dir", isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, mode: 0o755 };
            const e = entries.get(path);
            if (!e) return null;
            return {
                type: e.type,
                isDirectory: () => e.type === "dir",
                isFile: () => e.type === "file",
                isSymbolicLink: () => e.type === "symlink",
                mode: e.mode || 0o644,
                size: e.bytes ? e.bytes.length : 0,
            };
        },
        chmod(p, mode) {
            const e = entries.get(normalise(p));
            if (e) e.mode = mode;
        },
        rm(p, opts) {
            const path = normalise(p);
            if (entries.has(path)) entries.delete(path);
            if (opts && opts.recursive) {
                const prefix = path === "/" ? "/" : path + "/";
                for (const k of Array.from(entries.keys())) {
                    if (k.startsWith(prefix)) entries.delete(k);
                }
            }
        },
        readdir(p) {
            const path = normalise(p);
            const prefix = path === "/" ? "/" : path + "/";
            const names = [];
            for (const k of entries.keys()) {
                if (!k.startsWith(prefix)) continue;
                const rest = k.slice(prefix.length);
                if (!rest) continue;
                const seg = rest.split("/")[0];
                if (seg && !names.includes(seg)) names.push(seg);
            }
            return names;
        },
        list(p) {
            return fs.readdir(p);
        },
        writeLink(p, target) {
            const path = normalise(p);
            ensureDir(path.slice(0, path.lastIndexOf("/")) || "/");
            entries.set(path, { type: "symlink", target: String(target) });
        },
        fileMap(root = "") {
            const prefix = normalise("/" + root);
            const out = new Map();
            for (const [k, e] of entries.entries()) {
                if (e.type !== "file") continue;
                if (prefix !== "/" && k !== prefix && !k.startsWith(prefix + "/")) continue;
                const rel = prefix === "/" ? k.slice(1) : k.slice(prefix.length + 1);
                if (rel) out.set(rel, new Uint8Array(e.bytes));
            }
            return out;
        },
    };
    return fs;
}

function stripArchiveRoot(files) {
    const paths = Array.from(files.keys());
    if (!paths.length) return files;
    const segs = new Set(paths.map((p) => p.split("/")[0]));
    if (segs.size !== 1) return files;
    const root = Array.from(segs)[0];
    if (!paths.some((p) => p.includes("/"))) return files;
    const out = new Map();
    for (const [p, b] of files) {
        const i = p.indexOf("/");
        if (i < 0) continue;
        out.set(p.slice(i + 1), b);
    }
    return out;
}

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
async function unpackSourceArchive(bytes) {
    if (bytes.length > MAX_ARCHIVE_BYTES) throw fluxErr("too_large", "source archive exceeds 64 MiB");
    let tar;
    try {
        tar = await gunzipLayer(bytes);
    }
    catch (e) {
        throw fluxErr("invalid_archive", "source archive decompression failed: " + errorMessage(e));
    }
    const fs = createMemoryFs();
    try {
        extractTar(tar, fs);
    }
    catch (e) {
        throw fluxErr("invalid_archive", "source archive is not a valid tar: " + errorMessage(e));
    }
    return stripArchiveRoot(fs.fileMap(""));
}

/* ============================================================
   Source fetch through egress policy (direct browser fetch by
   default; an optional relay is used only when explicitly set)
   ============================================================ */
async function fetchFluxBytes(url, opts = {}) {
    let res;
    try {
        res = await fetchEgress(url, {
            method: "GET",
            headers: opts.headers || {},
            fetchImpl: opts.fetchImpl,
            relayUrl: opts.relayUrl,
            direct: opts.direct,
            ns: opts.ns || "flux-system",
            podLabels: { app: "flux", "app.kubernetes.io/name": "flux" },
            signal: opts.signal,
        });
    }
    catch (e) {
        throw fluxErr("network_error", errorMessage(e));
    }
    if (!res || !res.ok) {
        if (res && res.response) {
            let detail = "";
            try { detail = " " + (await res.response.text()).slice(0, 200); } catch { /* ignore */ }
            throw fluxErr("http_error", "GET " + url + " failed (" + res.status + ")" + detail);
        }
        throw fluxErr(res && res.error ? res.error : "network_error", (res && res.message) || ("GET " + url + " failed"));
    }
    let buf;
    try {
        buf = new Uint8Array(await res.response.arrayBuffer());
    }
    catch (e) {
        throw fluxErr("network_error", "reading " + url + " failed: " + errorMessage(e));
    }
    return buf;
}
function decodeUtf8(bytes) {
    return dec.decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []));
}
function globToRegExp(pattern) {
    let s = String(pattern || "").replace(/\\/g, "/").replace(/^\.?\//, "");
    let re = "";
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === "*") {
            if (s[i + 1] === "*") {
                re += ".*";
                i++;
                if (s[i + 1] === "/") i++;
            }
            else re += "[^/]*";
        }
        else if (c === "?") re += "[^/]";
        else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp("^" + re + "(/.*)?$");
}
function applyIgnoreRules(files, ignoreText) {
    if (!ignoreText || !String(ignoreText).trim()) return files;
    const rules = String(ignoreText).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((line, i, arr) => ({
        negated: line.startsWith("!"),
        pattern: line.startsWith("!") ? line.slice(1) : line,
        index: i,
        weight: arr.length - i,
    }));
    const out = new Map();
    for (const [p, b] of files) {
        let ignored = false;
        for (const r of rules) {
            if (globToRegExp(r.pattern).test(p)) ignored = !r.negated;
        }
        if (!ignored) out.set(p, b);
    }
    return out;
}

/* ============================================================
   GitRepository ref resolution + fetch
   ============================================================ */
function parseGitRepoUrl(raw) {
    const url = String(raw || "").trim();
    if (!/^https?:\/\//i.test(url))
        throw fluxErr("invalid_url", "GitRepository spec.url must be an http(s) URL");
    const u = new URL(url);
    const path = u.pathname.replace(/\.git$/i, "").replace(/\/+$/, "");
    const host = u.hostname.toLowerCase();
    if (host === "github.com") {
        const parts = path.split("/").filter(Boolean);
        if (parts.length !== 2) throw fluxErr("invalid_url", "GitHub repository URL must be https://github.com/<owner>/<repo>");
        return { provider: "github", owner: parts[0], repo: parts[1], fullPath: parts.join("/"), base: "https://github.com/" + parts.join("/") };
    }
    if (host === "gitlab.com") {
        const parts = path.split("/").filter(Boolean);
        if (parts.length < 2) throw fluxErr("invalid_url", "GitLab repository URL must be https://gitlab.com/<group>/<project>");
        return { provider: "gitlab", owner: parts.slice(0, -1).join("/"), repo: parts[parts.length - 1], fullPath: parts.join("/"), base: "https://gitlab.com/" + parts.join("/") };
    }
    return { provider: "generic", url, fullPath: path.replace(/^\/+/, "") };
}
async function fetchGitTags(info, opts) {
    if (info.provider === "github") {
        const bytes = await fetchFluxBytes("https://api.github.com/repos/" + info.owner + "/" + info.repo + "/tags?per_page=100", { ...opts, headers: { accept: "application/vnd.github+json" } });
        let parsed;
        try { parsed = JSON.parse(decodeUtf8(bytes)); } catch { throw fluxErr("invalid_ref", "GitHub tags response was not JSON"); }
        return (Array.isArray(parsed) ? parsed : []).map((t) => t && t.name).filter(Boolean);
    }
    if (info.provider === "gitlab") {
        const bytes = await fetchFluxBytes("https://gitlab.com/api/v4/projects/" + encodeURIComponent(info.fullPath) + "/repository/tags?per_page=100", { ...opts, headers: { accept: "application/json" } });
        let parsed;
        try { parsed = JSON.parse(decodeUtf8(bytes)); } catch { throw fluxErr("invalid_ref", "GitLab tags response was not JSON"); }
        return (Array.isArray(parsed) ? parsed : []).map((t) => t && t.name).filter(Boolean);
    }
    throw fluxErr("invalid_ref", "semver ref requires a GitHub or GitLab repository URL");
}
export async function resolveGitRepositoryRef(spec = {}, opts = {}) {
    const url = String(spec.url || "").trim();
    const ref = spec.ref || {};
    if (!url) throw fluxErr("invalid_spec", "GitRepository spec.url is required");
    const info = parseGitRepoUrl(url);
    if (ref.semver) {
        const tags = await fetchGitTags(info, opts);
        const picked = selectSemverVersion(tags, ref.semver);
        if (!picked) throw fluxErr("invalid_ref", "no tag in " + info.fullPath + " satisfies semver " + ref.semver);
        if (info.provider === "github")
            return { url: info.base + "/archive/refs/tags/" + encodeURIComponent(picked) + ".tar.gz", label: picked, provider: info.provider };
        return { url: info.base + "/-/archive/" + encodeURIComponent(picked) + "/" + encodeURIComponent(info.repo) + "-" + encodeURIComponent(picked) + ".tar.gz", label: picked, provider: info.provider };
    }
    if (info.provider === "generic") {
        const label = ref.branch || ref.tag || ref.commit || "main";
        if (!/\.(tar\.gz|tgz)$/i.test(new URL(info.url).pathname))
            throw fluxErr("invalid_url", "generic GitRepository URLs must point to a .tar.gz or .tgz archive");
        return { url: info.url, label, provider: "generic" };
    }
    if (ref.tag) {
        const urlOut = info.provider === "github"
            ? info.base + "/archive/refs/tags/" + encodeURIComponent(ref.tag) + ".tar.gz"
            : info.base + "/-/archive/" + encodeURIComponent(ref.tag) + "/" + encodeURIComponent(info.repo) + "-" + encodeURIComponent(ref.tag) + ".tar.gz";
        return { url: urlOut, label: ref.tag, provider: info.provider };
    }
    if (ref.commit) {
        const urlOut = info.provider === "github"
            ? info.base + "/archive/" + encodeURIComponent(ref.commit) + ".tar.gz"
            : info.base + "/-/archive/" + encodeURIComponent(ref.commit) + "/" + encodeURIComponent(info.repo) + "-" + encodeURIComponent(ref.commit) + ".tar.gz";
        return { url: urlOut, label: ref.commit, provider: info.provider };
    }
    const branch = ref.branch || ref.name || "main";
    const rev = ref.branch ? "refs/heads/" + branch : branch;
    const urlOut = info.provider === "github"
        ? info.base + "/archive/refs/heads/" + encodeURIComponent(branch) + ".tar.gz"
        : info.base + "/-/archive/" + encodeURIComponent(branch) + "/" + encodeURIComponent(info.repo) + "-" + encodeURIComponent(branch) + ".tar.gz";
    return { url: urlOut, label: branch, provider: info.provider, rev };
}

function sourceDue(obj, key, opts, ts) {
    if (opts.force === true) return true;
    if ((obj.status && obj.status.observedGeneration) !== (obj.generation || 1)) return true;
    if (!obj.status || !obj.status.artifact) return true;
    if (!sourceCache.has(key)) return true;
    const next = Number(obj.status.nextAttemptAt || 0);
    return !next || ts >= next;
}
async function reconcileGitRepository(repo, opts) {
    const ts = opts.nowMs || Date.now();
    const key = sourceKey("GitRepository", repo.ns, repo.name);
    if (repo.spec.suspend) {
        return finishStatus(repo, { ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended", keepArtifact: true, fields: { lastAttemptAt: ts } });
    }
    if (!sourceDue(repo, key, opts, ts)) return false;
    const interval = parseFluxDuration(repo.spec.interval, 5 * 60000);
    try {
        const resolved = await resolveGitRepositoryRef(repo.spec, { ...opts, ns: repo.ns });
        const bytes = await fetchFluxBytes(resolved.url, { ...opts, ns: repo.ns, headers: { accept: "application/gzip, application/x-gzip, application/octet-stream, */*" } });
        const checksum = await sha256Hex(bytes);
        const files = applyIgnoreRules(await unpackSourceArchive(bytes), repo.spec.ignore);
        const revision = resolved.label + "@sha256:" + checksum.slice(0, 16);
        sourceCache.set(key, { revision, checksum, files, url: resolved.url });
        const artifact = { revision, checksum, url: resolved.url, size: bytes.length, lastUpdateTime: iso(ts) };
        const changed = finishStatus(repo, {
            ts, ready: true, reason: "Succeeded", message: "stored artifact for revision '" + revision + "'",
            fields: { artifact, lastAttemptAt: ts, nextAttemptAt: ts + interval }, keepArtifact: true,
        });
        return changed;
    }
    catch (e) {
        const reason = REASON_BY_CODE[e && e.code] || "FetchFailed";
        const changed = finishStatus(repo, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: { lastAttemptAt: ts, nextAttemptAt: ts + Math.min(interval || 30000, 30000) },
        });
        return changed;
    }
}

/* ============================================================
   OCIRepository direct browser fetch (optional explicit relay)
   ============================================================ */
const OCI_ARTIFACT_ACCEPT = [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.oci.artifact.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.index.v1+json",
].join(", ");
function parseOciSourceUrl(raw) {
    const s = String(raw || "").trim();
    if (!/^oci:\/\//i.test(s)) throw fluxErr("invalid_url", "OCIRepository spec.url must start with oci://");
    const rest = s.slice(6);
    let parsed;
    try { parsed = parseDockerRef(rest); }
    catch (e) { throw fluxErr(e && e.code ? e.code : "invalid_ref", errorMessage(e)); }
    return parsed;
}
function ociEndpoint(apiBase, endpoint, parsed, params) {
    const q = new URLSearchParams();
    if (parsed.registry && parsed.registry !== "docker.io") q.set("registry", parsed.registry);
    for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") q.set(k, String(v));
    return apiBase + endpoint + "?" + q.toString();
}
function fluxOciCorsHint(parsed, detail) {
    return parsed.registry + " direct browser request failed (network error or missing CORS headers): " + detail + ". Configure a CORS-capable OCI relay if direct registry access is blocked.";
}
export async function pullOciArtifact(spec = {}, opts = {}) {
    const parsed = parseOciSourceUrl(spec.url);
    const ref = spec.ref || {};
    if (ref.semver) throw fluxErr("unsupported_ref", "OCIRepository semver selection is not supported in the browser; use ref.tag or ref.digest");
    let reference;
    if (ref.digest) {
        if (!/^sha256:[a-f0-9]{64}$/.test(String(ref.digest).toLowerCase())) throw fluxErr("invalid_ref", "OCIRepository spec.ref.digest must be sha256 followed by 64 hex characters");
        reference = String(ref.digest).toLowerCase();
    }
    else if (ref.tag) reference = String(ref.tag);
    else reference = parsed.tag || "latest";
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function") throw fluxErr("network_error", "fetch is unavailable");
    const reg = OCI_REGISTRIES[parsed.registry];
    if (!reg) throw fluxErr("unsupported_registry", "Unsupported registry " + parsed.registry);
    const relayBase = String(opts.ociApiBase || opts.ociRelay || opts.apiBase || "").trim().replace(/\/+$/, "");
    const tokenUrl = relayBase
        ? ociEndpoint(relayBase, "/token", parsed, { repo: parsed.repository })
        : reg.authUrl + "?" + new URLSearchParams({ service: reg.service, scope: "repository:" + parsed.repository + ":pull" }).toString();
    let res;
    try {
        res = await fetchImpl(tokenUrl, { headers: { accept: "application/json" }, cache: "no-store" });
    }
    catch (e) {
        const detail = errorMessage(e);
        throw fluxErr("network_error", relayBase ? parsed.registry + " token request failed: " + detail : fluxOciCorsHint(parsed, detail));
    }
    if (!res.ok) throw fluxErr("registry_error", parsed.registry + " token request failed (" + res.status + ")");
    let tokenBody;
    try { tokenBody = await res.json(); } catch { throw fluxErr("registry_error", "OCI token response was not JSON"); }
    const token = tokenBody && (tokenBody.token || tokenBody.access_token);
    if (!token) throw fluxErr("registry_error", "OCI token response had no token");
    const manifestUrl = relayBase
        ? ociEndpoint(relayBase, "/manifest", parsed, { repo: parsed.repository, ref: reference })
        : reg.registryUrl + "/v2/" + parsed.repository + "/manifests/" + encodeURIComponent(reference);
    try {
        res = await fetchImpl(manifestUrl, { headers: { authorization: "Bearer " + token, accept: OCI_ARTIFACT_ACCEPT }, cache: "no-store" });
    }
    catch (e) {
        const detail = errorMessage(e);
        throw fluxErr("network_error", relayBase ? parsed.registry + " manifest request failed: " + detail : fluxOciCorsHint(parsed, detail));
    }
    const manifestBytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
        const detail = decodeUtf8(manifestBytes).slice(0, 200);
        throw fluxErr(res.status === 404 ? "artifact_not_found" : "registry_error", parsed.display + " manifest " + reference + " fetch failed (" + res.status + ")" + (detail ? ": " + detail : ""));
    }
    const headerDigest = res.headers && typeof res.headers.get === "function" ? res.headers.get("docker-content-digest") : "";
    const manifestHex = await sha256Hex(manifestBytes);
    const computedDigest = "sha256:" + manifestHex;
    if (headerDigest && /^sha256:[a-f0-9]{64}$/i.test(headerDigest) && headerDigest.toLowerCase() !== computedDigest)
        throw fluxErr("digest_mismatch", "OCI manifest digest mismatch: header " + headerDigest + ", computed " + computedDigest);
    if (reference.startsWith("sha256:") && reference !== computedDigest)
        throw fluxErr("digest_mismatch", "OCI manifest does not match requested digest " + reference);
    let manifest;
    try { manifest = JSON.parse(decodeUtf8(manifestBytes)); } catch { throw fluxErr("invalid_manifest", "OCI manifest was not valid JSON"); }
    if (manifest && Array.isArray(manifest.manifests))
        throw fluxErr("unsupported_index", "OCI artifact index manifests are not supported; reference a single-platform artifact tag or digest");
    const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
    if (!layers.length) throw fluxErr("artifact_not_found", "OCI artifact manifest has no layers");
    const layer = layers.find((l) => /tar\+gzip|tgz|gzip/i.test(String(l.mediaType || ""))) || layers[0];
    if (!layer.digest || !/^sha256:[a-f0-9]{64}$/i.test(String(layer.digest)))
        throw fluxErr("invalid_manifest", "OCI artifact layer digest is invalid");
    const blobUrl = relayBase
        ? ociEndpoint(relayBase, "/blob", parsed, { repo: parsed.repository, digest: layer.digest })
        : reg.registryUrl + "/v2/" + parsed.repository + "/blobs/" + encodeURIComponent(layer.digest);
    try {
        res = await fetchImpl(blobUrl, { headers: { authorization: "Bearer " + token }, cache: "no-store" });
    }
    catch (e) {
        const detail = errorMessage(e);
        throw fluxErr("network_error", relayBase ? parsed.registry + " blob request failed: " + detail : fluxOciCorsHint(parsed, detail));
    }
    if (!res.ok) throw fluxErr("registry_error", parsed.display + " blob fetch failed (" + res.status + ")");
    const blob = new Uint8Array(await res.arrayBuffer());
    const blobHex = await sha256Hex(blob);
    if ("sha256:" + blobHex !== String(layer.digest).toLowerCase())
        throw fluxErr("digest_mismatch", "OCI artifact layer digest mismatch: expected " + layer.digest + ", got sha256:" + blobHex);
    let files;
    if (/tar\+gzip|tgz|gzip/i.test(String(layer.mediaType || "")) || (blob[0] === 0x1f && blob[1] === 0x8b)) {
        files = await unpackSourceArchive(blob);
    }
    else {
        // uncompressed tar layer
        const fs = createMemoryFs();
        try { extractTar(blob, fs); } catch (e) { throw fluxErr("invalid_archive", "OCI artifact layer is not a valid tar: " + errorMessage(e)); }
        files = stripArchiveRoot(fs.fileMap(""));
    }
    files = applyIgnoreRules(files, spec.ignore);
    const revision = reference + "@" + computedDigest.slice(0, 23);
    return {
        revision,
        checksum: manifestHex,
        artifact: { revision, checksum: manifestHex, url: spec.url, ref: reference, digest: computedDigest, size: blob.length, lastUpdateTime: iso(opts.nowMs || Date.now()) },
        files,
    };
}
async function reconcileOciRepository(repo, opts) {
    const ts = opts.nowMs || Date.now();
    const key = sourceKey("OCIRepository", repo.ns, repo.name);
    if (repo.spec.suspend) {
        return finishStatus(repo, { ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended", keepArtifact: true, fields: { lastAttemptAt: ts } });
    }
    if (!sourceDue(repo, key, opts, ts)) return false;
    const interval = parseFluxDuration(repo.spec.interval, 5 * 60000);
    try {
        const pulled = await pullOciArtifact(repo.spec, { ...opts, ns: repo.ns });
        sourceCache.set(key, { revision: pulled.revision, checksum: pulled.checksum, files: pulled.files, url: repo.spec.url });
        const changed = finishStatus(repo, {
            ts, ready: true, reason: "Succeeded", message: "stored artifact for revision '" + pulled.revision + "'",
            fields: { artifact: pulled.artifact, lastAttemptAt: ts, nextAttemptAt: ts + interval }, keepArtifact: true,
        });
        return changed;
    }
    catch (e) {
        const reason = REASON_BY_CODE[e && e.code] || "FetchFailed";
        const changed = finishStatus(repo, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: { lastAttemptAt: ts, nextAttemptAt: ts + Math.min(interval || 30000, 30000) },
        });
        return changed;
    }
}

/* ============================================================
   HelmRepository / HelmChart
   ============================================================ */
function normalizeHelmRepoBase(url) {
    const s = String(url || "").trim();
    if (!/^https?:\/\//i.test(s)) throw fluxErr("invalid_url", "HelmRepository spec.url must be an http(s) URL");
    return s.endsWith("/") ? s : s + "/";
}
async function reconcileHelmRepository(repo, opts) {
    const ts = opts.nowMs || Date.now();
    const key = repo.ns + "/" + repo.name;
    if (repo.spec.suspend) {
        return finishStatus(repo, { ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended", keepArtifact: true, fields: { lastAttemptAt: ts } });
    }
    if (!helmRepoCache.has(key) && repo.status && repo.status.artifact) {
        // cache cold (page reload): refresh below
    }
    else if (opts.force !== true && (repo.status && repo.status.observedGeneration) === (repo.generation || 1) && repo.status && repo.status.artifact && helmRepoCache.has(key)) {
        const next = Number(repo.status.nextAttemptAt || 0);
        if (next && ts < next) return false;
    }
    const interval = parseFluxDuration(repo.spec.interval, 10 * 60000);
    try {
        if (String(repo.spec.type || "default").toLowerCase() === "oci")
            throw fluxErr("unsupported_repository_type", "HelmRepository type oci is not supported; use an OCIRepository / HelmChart source or an HTTP chart repository");
        const baseUrl = normalizeHelmRepoBase(repo.spec.url);
        const indexUrl = baseUrl + "index.yaml";
        const bytes = await fetchFluxBytes(indexUrl, { ...opts, ns: repo.ns, headers: { accept: "application/x-yaml, text/yaml, application/yaml, text/plain, */*" } });
        let index;
        try { index = yaml.load(decodeUtf8(bytes)); } catch (e) { throw fluxErr("invalid_archive", "HelmRepository index.yaml parse error: " + errorMessage(e)); }
        if (!index || typeof index !== "object") throw fluxErr("invalid_archive", "HelmRepository index.yaml is empty or not a mapping");
        const checksum = await sha256Hex(bytes);
        const revision = "sha256:" + checksum.slice(0, 16);
        helmRepoCache.set(key, { revision, checksum, indexUrl, baseUrl, index });
        const artifact = { revision, checksum, url: indexUrl, size: bytes.length, lastUpdateTime: iso(ts) };
        return finishStatus(repo, {
            ts, ready: true, reason: "Succeeded", message: "stored artifact for revision '" + revision + "'",
            fields: { artifact, lastAttemptAt: ts, nextAttemptAt: ts + interval }, keepArtifact: true,
        });
    }
    catch (e) {
        const reason = REASON_BY_CODE[e && e.code] || "FetchFailed";
        return finishStatus(repo, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: { lastAttemptAt: ts, nextAttemptAt: ts + Math.min(interval || 30000, 30000) },
        });
    }
}

function getHelmRepoCache(ref, ownerNs) {
    const ns = (ref && ref.namespace) || ownerNs;
    const name = lower(ref && ref.name);
    const repo = (S.helmRepositories || []).find((r) => r.ns === ns && r.name === name);
    if (!repo) throw fluxErr("source_not_found", "HelmRepository " + ns + "/" + name + " not found");
    if (!readyOf(repo)) throw fluxErr("source_not_ready", "HelmRepository " + ns + "/" + name + " is not ready: " + ((conditionOf(repo, "Ready") || {}).message || "unknown error"));
    const cache = helmRepoCache.get(ns + "/" + name);
    if (!cache) throw fluxErr("source_not_ready", "HelmRepository " + ns + "/" + name + " index is not cached");
    return { repo, cache };
}
function chartEntryFiles(files) {
    // Helm chart archives typically extract under <chart-name>/ but stripArchiveRoot already removes it.
    const chartYamlBytes = files.get("Chart.yaml") || files.get("Chart.yml");
    if (!chartYamlBytes) throw fluxErr("invalid_archive", "Helm chart archive has no Chart.yaml");
    let chartMeta;
    try { chartMeta = yaml.load(decodeUtf8(chartYamlBytes)) || {}; } catch (e) { throw fluxErr("invalid_archive", "Chart.yaml parse error: " + errorMessage(e)); }
    let values = {};
    const valuesBytes = files.get("values.yaml") || files.get("values.yml");
    if (valuesBytes) {
        try { values = yaml.load(decodeUtf8(valuesBytes)) || {}; } catch (e) { throw fluxErr("invalid_archive", "values.yaml parse error: " + errorMessage(e)); }
    }
    return { chartMeta, values };
}
export async function resolveHelmChartArtifact({ chartName, version, sourceRef, ownerNs }, opts = {}) {
    const name = String(chartName || "").trim();
    if (!name) throw fluxErr("invalid_spec", "chart name is required");
    const ref = sourceRef || {};
    const kind = String(ref.kind || "HelmRepository");
    const refNs = ref.namespace || ownerNs;
    if (kind === "HelmRepository") {
        const { repo, cache } = getHelmRepoCache(ref, ownerNs);
        const versions = (cache.index.entries && cache.index.entries[name]) || (cache.index.entries && cache.index.entries[name.toLowerCase()]) || [];
        if (!Array.isArray(versions) || !versions.length) throw fluxErr("artifact_not_found", "chart " + name + " not found in HelmRepository " + refNs + "/" + ref.name);
        const byVersion = new Map();
        for (const v of versions) if (v && v.version) byVersion.set(String(v.version), v);
        const picked = selectSemverVersion(Array.from(byVersion.keys()), version || "*");
        if (!picked) throw fluxErr("artifact_not_found", "no chart version of " + name + " satisfies " + (version || "*"));
        const entry = byVersion.get(picked);
        const rawUrl = Array.isArray(entry.urls) && entry.urls[0] ? String(entry.urls[0]) : "";
        if (!rawUrl) throw fluxErr("invalid_archive", "chart " + name + " " + picked + " has no download URL in index.yaml");
        const chartUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : new URL(rawUrl, cache.baseUrl).href;
        const bytes = await fetchFluxBytes(chartUrl, { ...opts, ns: repo.ns, headers: { accept: "application/gzip, application/octet-stream, */*" } });
        const checksum = await sha256Hex(bytes);
        if (entry.digest && /^sha256:[a-f0-9]{64}$/i.test(String(entry.digest))) {
            if (entry.digest.toLowerCase() !== "sha256:" + checksum)
                throw fluxErr("digest_mismatch", "chart " + name + " " + picked + " checksum mismatch: expected " + entry.digest + ", got sha256:" + checksum);
        }
        const files = stripArchiveRoot(await unpackSourceArchive(bytes));
        const meta = chartEntryFiles(files);
        const revision = name + "@" + picked + "@sha256:" + checksum.slice(0, 16);
        return {
            revision, checksum, files, chartMeta: meta.chartMeta, values: meta.values, chartName: name, version: picked,
            url: chartUrl, size: bytes.length,
            artifact: { revision, checksum, url: chartUrl, chart: name, version: picked, size: bytes.length, lastUpdateTime: iso(opts.nowMs || Date.now()) },
        };
    }
    if (kind === "GitRepository") {
        const ns = refNs;
        const repo = (S.gitRepositories || []).find((r) => r.ns === ns && r.name === lower(ref.name));
        if (!repo) throw fluxErr("source_not_found", "GitRepository " + ns + "/" + ref.name + " not found");
        if (!readyOf(repo)) throw fluxErr("source_not_ready", "GitRepository " + ns + "/" + ref.name + " is not ready");
        const cache = sourceCache.get(sourceKey("GitRepository", ns, repo.name));
        if (!cache) throw fluxErr("source_not_ready", "GitRepository " + ns + "/" + ref.name + " artifact is not cached");
        const base = String(name).replace(/^\.?\//, "").replace(/\/+$/, "");
        const prefix = base ? base + "/" : "";
        const files = new Map();
        for (const [p, b] of cache.files) {
            if (!prefix || p.startsWith(prefix)) files.set(prefix ? p.slice(prefix.length) : p, b);
        }
        if (!files.size) throw fluxErr("artifact_not_found", "chart path '" + base + "' not found in GitRepository " + ns + "/" + repo.name);
        const meta = chartEntryFiles(files);
        const chartMeta = meta.chartMeta;
        const pickedVersion = String((version && version !== "*" ? version : chartMeta.version) || "*");
        const revision = chartMeta.name + "@" + pickedVersion + "@sha256:" + cache.checksum.slice(0, 16);
        // Verify chart version against requested semver constraint when specified.
        if (version && version !== "*" && !satisfiesSemver(String(chartMeta.version || "0.0.0"), version))
            throw fluxErr("artifact_not_found", "chart " + chartMeta.name + " version " + chartMeta.version + " does not satisfy " + version);
        return {
            revision, checksum: cache.checksum, files, chartMeta, values: meta.values, chartName: String(chartMeta.name || name), version: String(chartMeta.version || ""),
            url: "git+" + repo.spec.url + "#" + base, size: 0,
            artifact: { revision, checksum: cache.checksum, url: "git+" + repo.spec.url + "#" + base, chart: String(chartMeta.name || name), version: String(chartMeta.version || ""), lastUpdateTime: iso(opts.nowMs || Date.now()) },
        };
    }
    throw fluxErr("unsupported_source_kind", "HelmChart sourceRef.kind " + kind + " is not supported (HelmRepository, GitRepository)");
}
async function reconcileHelmChart(chart, opts) {
    const ts = opts.nowMs || Date.now();
    const key = chart.ns + "/" + chart.name;
    if (chart.spec.suspend) return finishStatus(chart, { ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended", keepArtifact: true, fields: { lastAttemptAt: ts } });
    const interval = parseFluxDuration(chart.spec.interval, 10 * 60000);
    const sameGen = (chart.status && chart.status.observedGeneration) === (chart.generation || 1);
    const next = Number(chart.status && chart.status.nextAttemptAt || 0);
    if (opts.force !== true && sameGen && chart.status && chart.status.artifact && helmChartCache.has(key) && next && ts < next) return false;
    try {
        const resolved = await resolveHelmChartArtifact({
            chartName: chart.spec.chart, version: chart.spec.version, sourceRef: chart.spec.sourceRef, ownerNs: chart.ns,
        }, { ...opts, ns: chart.ns });
        helmChartCache.set(key, { revision: resolved.revision, checksum: resolved.checksum, files: resolved.files, chartMeta: resolved.chartMeta, values: resolved.values });
        return finishStatus(chart, {
            ts, ready: true, reason: "Succeeded", message: "stored artifact for revision '" + resolved.revision + "'",
            fields: { artifact: resolved.artifact, lastAttemptAt: ts, nextAttemptAt: ts + interval }, keepArtifact: true,
        });
    }
    catch (e) {
        const reason = REASON_BY_CODE[e && e.code] || "FetchFailed";
        return finishStatus(chart, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: { lastAttemptAt: ts, nextAttemptAt: ts + Math.min(interval || 30000, 30000) },
        });
    }
}

/* ============================================================
   Kustomize build: patches, generators, transformers
   ============================================================ */
const CLUSTER_SCOPED_KINDS = new Set([
    "Namespace", "Node", "PersistentVolume", "StorageClass", "ClusterRole", "ClusterRoleBinding",
    "CustomResourceDefinition", "APIService", "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration",
    "PriorityClass", "RuntimeClass", "CSIDriver", "CSINode", "VolumeAttachment", "IngressClass",
    "GatewayClass", "ClusterIssuer", "CiliumEgressGatewayPolicy", "CiliumClusterwideNetworkPolicy",
    "ClusterRoleBindingList", "CertificateSigningRequest", "FlowSchema", "PriorityLevelConfiguration",
]);
function isClusterScopedKind(kind, apiVersion) {
    if (CLUSTER_SCOPED_KINDS.has(String(kind || ""))) return true;
    const g = String(apiVersion || "").split("/")[0];
    return false;
}
function asArray(v) {
    return Array.isArray(v) ? v : (v == null ? [] : [v]);
}
function posixDir(p) {
    const i = String(p || "").lastIndexOf("/");
    return i < 0 ? "" : String(p).slice(0, i);
}
function posixBase(p) {
    const s = String(p || "");
    const i = s.lastIndexOf("/");
    return i < 0 ? s : s.slice(i + 1);
}
function normalizeRelPath(input, { allowRoot = true } = {}) {
    let s = String(input == null ? "" : input).replace(/\\/g, "/").trim();
    if (!s || s === "." || s === "./" || s === "/") return allowRoot ? "" : (() => { throw fluxErr("build_failed", "directory path is empty"); })();
    const out = [];
    for (const seg of s.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (!out.length) throw fluxErr("build_failed", "path '" + input + "' escapes the source root");
            out.pop();
            continue;
        }
        out.push(seg);
    }
    return out.join("/");
}
function joinRel(...parts) {
    const segs = [];
    for (const p of parts) {
        for (const s of String(p || "").split("/")) {
            if (!s || s === ".") continue;
            if (s === "..") { if (segs.length) segs.pop(); continue; }
            segs.push(s);
        }
    }
    return segs.join("/");
}
function readSourceText(files, rel, label) {
    const bytes = files.get(rel);
    if (!bytes) throw fluxErr("build_failed", (label || "file") + " not found: " + rel);
    return decodeUtf8(bytes);
}
function parseYamlDocs(text, label) {
    try {
        return yaml.loadAll(text).filter((d) => d != null && (typeof d === "object" || typeof d === "string"));
    }
    catch (e) {
        throw fluxErr("build_failed", (label || "YAML") + " parse error: " + errorMessage(e));
    }
}
function parseYamlOne(text, label) {
    try {
        const v = yaml.load(text);
        return v == null ? {} : v;
    }
    catch (e) {
        throw fluxErr("build_failed", (label || "YAML") + " parse error: " + errorMessage(e));
    }
}
function deepMergeValues(base, override) {
    if (override === undefined) return clone(base || {});
    if (override === null) return null;
    if (Array.isArray(override)) return clone(override);
    if (typeof override !== "object") return override;
    const out = (base && typeof base === "object" && !Array.isArray(base)) ? clone(base) : {};
    for (const [k, v] of Object.entries(override)) {
        if (v === null) { delete out[k]; continue; }
        if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k]))
            out[k] = deepMergeValues(out[k], v);
        else
            out[k] = clone(v);
    }
    return out;
}
function pickMergeKey(arr) {
    const objs = arr.filter((x) => x && typeof x === "object" && !Array.isArray(x));
    if (!objs.length || objs.length !== arr.length) return null;
    for (const key of ["name", "containerPort", "mountPath", "port", "key", "ip"]) {
        if (objs.every((o) => o[key] !== undefined && (typeof o[key] === "string" || typeof o[key] === "number"))) return key;
    }
    return null;
}
function strategicArrayMerge(baseArr, patchArr) {
    if (!Array.isArray(baseArr)) return clone(patchArr);
    const key = pickMergeKey(patchArr);
    if (!key) return clone(patchArr);
    const out = clone(baseArr);
    for (const item of patchArr) {
        if (!item || typeof item !== "object" || Array.isArray(item)) { out.push(clone(item)); continue; }
        const id = item[key];
        if (item.$patch === "delete") {
            const i = out.findIndex((x) => x && typeof x === "object" && x[key] === id);
            if (i >= 0) out.splice(i, 1);
            continue;
        }
        const clean = { ...item };
        delete clean.$patch;
        const i = out.findIndex((x) => x && typeof x === "object" && x[key] === id);
        if (i >= 0) out[i] = strategicMerge(out[i], clean);
        else out.push(clone(clean));
    }
    return out;
}
function strategicMerge(base, patch) {
    if (patch === null) return null;
    if (Array.isArray(patch)) return strategicArrayMerge(base, patch);
    if (typeof patch !== "object") return patch;
    if (patch.$patch === "replace") {
        const rest = { ...patch };
        delete rest.$patch;
        if (Array.isArray(base) && rest) {
            // replace directive on a map replaces that map
        }
        return clone(rest);
    }
    if (patch.$patch === "delete") return undefined;
    const out = (base && typeof base === "object" && !Array.isArray(base)) ? clone(base) : {};
    for (const [k, v] of Object.entries(patch)) {
        if (k === "$patch") continue;
        if (v === null) { delete out[k]; continue; }
        if (Array.isArray(v)) {
            out[k] = strategicArrayMerge(out[k], v);
        }
        else if (v && typeof v === "object") {
            if (v.$patch === "delete") { delete out[k]; continue; }
            out[k] = strategicMerge(out[k], v);
        }
        else out[k] = v;
    }
    return out;
}

/* JSON6902 patch application */
function jsonPointerParts(ptr) {
    const s = String(ptr == null ? "" : ptr);
    if (s === "") return [];
    if (!s.startsWith("/")) throw fluxErr("build_failed", "invalid JSON pointer '" + s + "'");
    return s.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
}
function pointerParent(doc, ptr) {
    const parts = jsonPointerParts(ptr);
    if (!parts.length) throw fluxErr("build_failed", "JSON patch cannot target the document root");
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (cur == null || typeof cur !== "object") throw fluxErr("build_failed", "JSON pointer '" + ptr + "' does not resolve");
        if (Array.isArray(cur)) {
            const idx = Number(part);
            if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) throw fluxErr("build_failed", "JSON pointer '" + ptr + "' index does not exist");
            cur = cur[idx];
        }
        else {
            if (!(part in cur)) throw fluxErr("build_failed", "JSON pointer '" + ptr + "' path does not exist");
            cur = cur[part];
        }
    }
    return { parent: cur, key: parts[parts.length - 1] };
}
function pointerGet(doc, ptr) {
    const parts = jsonPointerParts(ptr);
    let cur = doc;
    for (const part of parts) {
        if (cur == null || typeof cur !== "object") throw fluxErr("build_failed", "JSON pointer '" + ptr + "' does not resolve");
        if (Array.isArray(cur)) {
            if (part === "-") throw fluxErr("build_failed", "JSON pointer '" + ptr + "' is invalid for get");
            const idx = Number(part);
            if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) throw fluxErr("build_failed", "JSON pointer '" + ptr + "' index does not exist");
            cur = cur[idx];
        }
        else {
            if (!(part in cur)) throw fluxErr("build_failed", "JSON pointer '" + ptr + "' path does not exist");
            cur = cur[part];
        }
    }
    return cur;
}
function pointerApply(doc, op) {
    const o = op || {};
    const action = String(o.op || "").toLowerCase();
    const ptr = o.path || "";
    const { parent, key } = action === "test" ? { parent: null, key: null } : pointerParent(doc, ptr);
    if (action === "add") {
        const value = clone(o.value);
        if (Array.isArray(parent)) {
            if (key === "-") parent.push(value);
            else {
                const idx = Number(key);
                if (!Number.isInteger(idx) || idx < 0 || idx > parent.length) throw fluxErr("build_failed", "JSON patch add index out of range: " + ptr);
                parent.splice(idx, 0, value);
            }
        }
        else if (parent && typeof parent === "object") parent[key] = value;
        else throw fluxErr("build_failed", "JSON patch add target is not a container: " + ptr);
        return;
    }
    if (action === "remove") {
        if (Array.isArray(parent)) {
            const idx = Number(key);
            if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) throw fluxErr("build_failed", "JSON patch remove index out of range: " + ptr);
            parent.splice(idx, 1);
        }
        else if (parent && typeof parent === "object" && key in parent) delete parent[key];
        else throw fluxErr("build_failed", "JSON patch remove path does not exist: " + ptr);
        return;
    }
    if (action === "replace") {
        if (Array.isArray(parent)) {
            const idx = Number(key);
            if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) throw fluxErr("build_failed", "JSON patch replace index out of range: " + ptr);
            parent[idx] = clone(o.value);
        }
        else if (parent && typeof parent === "object" && key in parent) parent[key] = clone(o.value);
        else throw fluxErr("build_failed", "JSON patch replace path does not exist: " + ptr);
        return;
    }
    if (action === "move" || action === "copy") {
        const from = o.from;
        const value = clone(pointerGet(doc, from));
        if (action === "move") {
            const fp = pointerParent(doc, from);
            if (Array.isArray(fp.parent)) fp.parent.splice(Number(fp.key), 1);
            else delete fp.parent[fp.key];
            // adding after removing changes indices for same-array moves; refresh parent
            const np = pointerParent(doc, ptr);
            if (Array.isArray(np.parent)) {
                if (np.key === "-") np.parent.push(value);
                else {
                    const idx = Number(np.key);
                    if (!Number.isInteger(idx) || idx < 0 || idx > np.parent.length) throw fluxErr("build_failed", "JSON patch move index out of range: " + ptr);
                    np.parent.splice(idx, 0, value);
                }
            }
            else np.parent[np.key] = value;
        }
        else {
            if (Array.isArray(parent)) {
                if (key === "-") parent.push(value);
                else {
                    const idx = Number(key);
                    if (!Number.isInteger(idx) || idx < 0 || idx > parent.length) throw fluxErr("build_failed", "JSON patch copy index out of range: " + ptr);
                    parent.splice(idx, 0, value);
                }
            }
            else parent[key] = value;
        }
        return;
    }
    if (action === "test") {
        const actual = pointerGet(doc, ptr);
        if (JSON.stringify(actual) !== JSON.stringify(o.value)) throw fluxErr("build_failed", "JSON patch test failed at " + ptr);
        return;
    }
    throw fluxErr("build_failed", "unsupported JSON patch op '" + o.op + "'");
}
function applyJson6902(doc, ops) {
    const out = clone(doc);
    for (const op of Array.isArray(ops) ? ops : []) pointerApply(out, op);
    return out;
}

function parseLabelSelector(selector) {
    if (!selector) return [];
    if (typeof selector === "object") return Object.entries(selector).map(([k, v]) => ({ key: k, value: String(v), op: "=" }));
    return String(selector).split(",").map((s) => s.trim()).filter(Boolean).map((part) => {
        const neq = /^([^!=]+)!=\s*(.*)$/.exec(part);
        if (neq) return { key: neq[1].trim(), value: neq[2].trim(), op: "!=" };
        const eq = /^([^=]+)=\s*(.*)$/.exec(part);
        if (eq) return { key: eq[1].trim(), value: eq[2].trim(), op: "=" };
        if (part.startsWith("!")) return { key: part.slice(1).trim(), op: "!exists" };
        return { key: part.trim(), op: "exists" };
    });
}
function selectorMatches(labels, selector) {
    const map = labels || {};
    for (const r of parseLabelSelector(selector)) {
        const has = Object.prototype.hasOwnProperty.call(map, r.key);
        if (r.op === "=" && (!has || String(map[r.key]) !== r.value)) return false;
        if (r.op === "!=" && has && String(map[r.key]) === r.value) return false;
        if (r.op === "exists" && !has) return false;
        if (r.op === "!exists" && has) return false;
    }
    return true;
}
function matchesTarget(doc, target) {
    if (!target) return true;
    const av = String(doc.apiVersion || "");
    const slash = av.indexOf("/");
    const group = slash >= 0 ? av.slice(0, slash) : "";
    const version = slash >= 0 ? av.slice(slash + 1) : av;
    const meta = doc.metadata || {};
    if (target.group != null && target.group !== "" && target.group !== group) return false;
    if (target.group === "" && group !== "" && target.version == null) { /* explicit core group */ return false; }
    if (target.version != null && target.version !== "" && target.version !== version) return false;
    if (target.kind != null && target.kind !== "" && target.kind !== doc.kind) return false;
    if (target.name != null && target.name !== "" && target.name !== meta.name) return false;
    if (target.namespace != null && target.namespace !== "" && target.namespace !== (meta.namespace || "")) return false;
    if (target.labelSelector && !selectorMatches(meta.labels || {}, target.labelSelector)) return false;
    if (target.annotationSelector && !selectorMatches(meta.annotations || {}, target.annotationSelector)) return false;
    return true;
}
function applyPatchTextToTarget(docs, patchText, target, label) {
    let docsParsed;
    try { docsParsed = yaml.loadAll(patchText).filter(Boolean); } catch (e) { throw fluxErr("build_failed", (label || "patch") + " parse error: " + errorMessage(e)); }
    const targets = docs.map((d, idx) => ({ d, idx })).filter(({ d }) => matchesTarget(d, target));
    if (!targets.length) return docs;
    for (const { d, idx } of targets) {
        if (Array.isArray(docsParsed) && docsParsed.length) {
            const first = docsParsed[0];
            if (Array.isArray(first)) {
                docs[idx] = applyJson6902(d, first);
            }
            else {
                let merged = d;
                for (const p of docsParsed) {
                    const next = strategicMerge(merged, p);
                    if (!next) throw fluxErr("build_failed", "strategic merge patch deleted the target object");
                    merged = next;
                }
                docs[idx] = merged;
            }
        }
    }
    return docs;
}

function rewriteImages(doc, images) {
    if (!Array.isArray(images) || !images.length) return doc;
    const out = clone(doc);
    const rewriteContainer = (c) => {
        if (!c || typeof c.image !== "string") return;
        const current = c.image;
        for (const img of images) {
            if (!img || !img.name) continue;
            const name = String(img.name);
            const matches = current === name || current.startsWith(name + ":") || current.startsWith(name + "@");
            if (!matches) continue;
            const newName = img.newName ? String(img.newName) : name;
            if (img.digest) {
                c.image = newName + "@" + String(img.digest);
            }
            else if (img.newTag) {
                c.image = newName + ":" + String(img.newTag);
            }
            else if (img.newName) {
                const rest = current.slice(name.length);
                c.image = newName + rest;
            }
            break;
        }
    };
    const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { for (const item of node) visit(item); return; }
        for (const key of ["containers", "initContainers", "ephemeralContainers"]) {
            if (Array.isArray(node[key])) for (const c of node[key]) rewriteContainer(c);
        }
        for (const v of Object.values(node)) visit(v);
    };
    visit(out);
    return out;
}

function bytesToB64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}
function fnv1aHex(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
}
function parseEnvLines(text) {
    const out = {};
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        out[line.slice(0, eq).trim()] = line.slice(eq + 1);
    }
    return out;
}
function buildGenerators(genList, kind, files, dir) {
    const docs = [];
    for (const gen of asArray(genList)) {
        if (!gen || typeof gen !== "object" || !gen.name) continue;
        const isSecret = kind === "Secret";
        const data = {};
        for (const lit of asArray(gen.literals)) {
            const s = String(lit);
            const eq = s.indexOf("=");
            if (eq <= 0) throw fluxErr("build_failed", kind + " generator literal must be key=value: " + s);
            const k = s.slice(0, eq);
            const v = s.slice(eq + 1);
            data[k] = isSecret ? bytesToB64(enc.encode(v)) : v;
        }
        for (const entry of asArray(gen.files)) {
            const s = String(entry);
            const eq = s.indexOf("=");
            let key, rel;
            if (eq > 0) { key = s.slice(0, eq); rel = joinRel(dir, s.slice(eq + 1)); }
            else { rel = joinRel(dir, s); key = posixBase(s); }
            const bytes = files.get(rel);
            if (!bytes) throw fluxErr("build_failed", kind + " generator file not found: " + rel);
            data[key] = isSecret ? bytesToB64(bytes) : decodeUtf8(bytes);
        }
        for (const entry of asArray(gen.envs)) {
            const rel = joinRel(dir, String(entry));
            const vals = parseEnvLines(readSourceText(files, rel, kind + " generator envs"));
            for (const [k, v] of Object.entries(vals)) data[k] = isSecret ? bytesToB64(enc.encode(v)) : v;
        }
        let name = String(gen.name);
        if (!gen.disableNameSuffixHash) {
            const ordered = {};
            for (const k of Object.keys(data).sort()) ordered[k] = data[k];
            name += "-" + fnv1aHex(JSON.stringify(ordered));
        }
        const meta = { name, ...(gen.namespace ? { namespace: String(gen.namespace) } : {}) };
        if (gen.labels && typeof gen.labels === "object") meta.labels = clone(gen.labels);
        if (gen.annotations && typeof gen.annotations === "object") meta.annotations = clone(gen.annotations);
        const doc = isSecret
            ? { apiVersion: "v1", kind: "Secret", metadata: meta, type: String(gen.type || "Opaque"), data }
            : { apiVersion: "v1", kind: "ConfigMap", metadata: meta, data };
        if (gen.options && typeof gen.options === "object") {
            if (gen.options.labels) meta.labels = { ...(meta.labels || {}), ...clone(gen.options.labels) };
            if (gen.options.annotations) meta.annotations = { ...(meta.annotations || {}), ...clone(gen.options.annotations) };
        }
        docs.push(doc);
    }
    return docs;
}

function kustomizationFile(files, dir) {
    for (const n of ["kustomization.yaml", "kustomization.yml", "Kustomization"]) {
        const p = joinRel(dir, n);
        if (files.has(p)) return p;
    }
    return null;
}
function validateManifestDocs(docs, label) {
    const out = [];
    for (const d of docs) {
        if (!d || typeof d !== "object" || Array.isArray(d)) continue;
        if (!d.apiVersion && !d.kind) continue; // ignore empty / partial YAML docs
        if (!d.apiVersion || !d.kind) throw fluxErr("build_failed", (label || "manifest") + ": object is missing apiVersion or kind");
        if (!d.metadata || !d.metadata.name) throw fluxErr("build_failed", (label || "manifest") + ": " + d.kind + " is missing metadata.name");
        out.push(d);
    }
    return out;
}
function loadManifestFile(files, rel, label) {
    const text = readSourceText(files, rel, label);
    return validateManifestDocs(parseYamlDocs(text, label), label);
}
function applyStrategicPatchDoc(docs, patchDoc, targetHint) {
    const target = targetHint || {
        ...(patchDoc.kind ? { kind: patchDoc.kind } : {}),
        ...(patchDoc.apiVersion ? { group: patchDoc.apiVersion.includes("/") ? patchDoc.apiVersion.split("/")[0] : "", version: patchDoc.apiVersion.includes("/") ? patchDoc.apiVersion.split("/")[1] : patchDoc.apiVersion } : {}),
        ...(patchDoc.metadata && patchDoc.metadata.name ? { name: patchDoc.metadata.name } : {}),
        ...(patchDoc.metadata && patchDoc.metadata.namespace ? { namespace: patchDoc.metadata.namespace } : {}),
    };
    let matched = 0;
    for (let i = docs.length - 1; i >= 0; i--) {
        if (!matchesTarget(docs[i], target)) continue;
        matched++;
        const merged = strategicMerge(docs[i], patchDoc);
        if (merged === undefined || merged === null) docs.splice(i, 1);
        else {
            if (merged.metadata && patchDoc.metadata) {
                // preserve target identity when the patch omitted kind/apiVersion
                if (!merged.kind) merged.kind = docs[i].kind;
                if (!merged.apiVersion) merged.apiVersion = docs[i].apiVersion;
            }
            docs[i] = merged;
        }
    }
    if (!matched) throw fluxErr("build_failed", "patch did not match any resource" + (target.kind ? " of kind " + target.kind : "") + (target.name ? " named " + target.name : ""));
}
function applyJsonPatchEntries(docs, entries, files, dir, label) {
    for (const entry of asArray(entries)) {
        if (!entry || typeof entry !== "object") continue;
        let ops;
        if (entry.path) {
            const text = readSourceText(files, joinRel(dir, String(entry.path)), label + " patch");
            ops = parseYamlOne(text, label + " patch");
            if (!Array.isArray(ops)) {
                try { ops = JSON.parse(text); } catch { /* parseYamlOne already handles JSON */ }
            }
        }
        else ops = typeof entry.patch === "string" ? parseYamlOne(entry.patch, label + " patch") : entry.patch;
        if (!Array.isArray(ops)) throw fluxErr("build_failed", label + " JSON6902 patch must be an array of operations");
        const target = entry.target || {};
        const indices = [];
        docs.forEach((d, i) => { if (matchesTarget(d, target)) indices.push(i); });
        if (!indices.length) throw fluxErr("build_failed", label + " JSON6902 patch did not match any resource");
        for (const i of indices) docs[i] = applyJson6902(docs[i], ops);
    }
}
function applyInlinePatchEntries(docs, entries, files, dir, label) {
    for (const entry of asArray(entries)) {
        if (!entry) continue;
        let text = null;
        let parsed = null;
        let target = entry.target;
        if (typeof entry === "string") text = files.has(joinRel(dir, entry)) ? readSourceText(files, joinRel(dir, entry), label) : entry;
        else if (entry.path) { text = readSourceText(files, joinRel(dir, String(entry.path)), label); target = entry.target || target; }
        else if (entry.patch != null) {
            if (typeof entry.patch === "string") text = entry.patch;
            else parsed = entry.patch;
        }
        else if (entry.kind && entry.metadata) parsed = entry;
        else continue;
        if (parsed == null) {
            const docsParsed = parseYamlDocs(text, label);
            if (docsParsed.length === 1 && Array.isArray(docsParsed[0])) {
                applyJsonPatchEntries(docs, [{ target: target || {}, patch: docsParsed[0] }], files, dir, label);
                continue;
            }
            // Strip document separators: parseYamlDocs already returns objects
            parsed = docsParsed;
        }
        const list = Array.isArray(parsed) && parsed.length && parsed[0] && typeof parsed[0] === "object" && !Array.isArray(parsed[0]) && (parsed[0].apiVersion || parsed[0].kind || parsed[0].metadata) ? parsed : (Array.isArray(parsed) ? parsed : [parsed]);
        for (const pdoc of list) {
            if (!pdoc || typeof pdoc !== "object") continue;
            if (Array.isArray(pdoc)) { applyJsonPatchEntries(docs, [{ target: target || {}, patch: pdoc }], files, dir, label); continue; }
            applyStrategicPatchDoc(docs, pdoc, target);
        }
    }
}
function applyMetadataTransform(docs, kust) {
    const namespace = kust.namespace ? String(kust.namespace) : "";
    const prefix = kust.namePrefix ? String(kust.namePrefix) : "";
    const suffix = kust.nameSuffix ? String(kust.nameSuffix) : "";
    const commonLabels = kust.commonLabels && typeof kust.commonLabels === "object" ? clone(kust.commonLabels) : {};
    const commonAnnotations = kust.commonAnnotations && typeof kust.commonAnnotations === "object" ? clone(kust.commonAnnotations) : {};
    const labelEntries = [];
    if (Object.keys(commonLabels).length) labelEntries.push({ pairs: commonLabels, includeSelectors: true, includeTemplates: true });
    for (const l of asArray(kust.labels)) {
        if (!l || typeof l !== "object" || !l.pairs || typeof l.pairs !== "object") continue;
        labelEntries.push({ pairs: clone(l.pairs), includeSelectors: !!l.includeSelectors, includeTemplates: !!l.includeTemplates });
    }
    for (const doc of docs) {
        const meta = doc.metadata || (doc.metadata = {});
        if (namespace && !isClusterScopedKind(doc.kind, doc.apiVersion)) meta.namespace = namespace;
        if (meta.name) meta.name = prefix + meta.name + suffix;
        for (const entry of labelEntries) {
            meta.labels = { ...(meta.labels || {}), ...entry.pairs };
            if (entry.includeSelectors) {
                const sel = doc.kind === "Service" ? (doc.spec && doc.spec.selector) : (doc.spec && doc.spec.selector && typeof doc.spec.selector === "object" ? (doc.spec.selector.matchLabels || (doc.kind === "Job" ? doc.spec.selector : null)) : null);
                if (sel && typeof sel === "object" && !Array.isArray(sel)) Object.assign(sel, entry.pairs);
                if (doc.kind === "Service" && doc.spec && !doc.spec.selector) doc.spec.selector = { ...entry.pairs };
            }
            if (entry.includeTemplates) {
                const tpl = doc.kind === "CronJob"
                    ? (doc.spec && doc.spec.jobTemplate && doc.spec.jobTemplate.spec && doc.spec.jobTemplate.spec.template)
                    : (doc.spec && doc.spec.template);
                if (tpl && typeof tpl === "object") {
                    tpl.metadata = tpl.metadata || {};
                    tpl.metadata.labels = { ...(tpl.metadata.labels || {}), ...entry.pairs };
                }
            }
        }
        if (Object.keys(commonAnnotations).length)
            meta.annotations = { ...(meta.annotations || {}), ...commonAnnotations };
    }
    for (let i = 0; i < docs.length; i++) docs[i] = rewriteImages(docs[i], kust.images || []);
    return docs;
}

function buildKustomizationDir(files, dir, stack) {
    const kfile = kustomizationFile(files, dir);
    if (!kfile) throw fluxErr("build_failed", "kustomization.yaml not found" + (dir ? " at path '" + dir + "'" : " at source root"));
    if (stack.includes(dir)) throw fluxErr("build_failed", "recursive kustomization resource detected at '" + dir + "'");
    const nextStack = stack.concat([dir]);
    const kust = parseYamlOne(readSourceText(files, kfile, "kustomization"), dir ? dir + "/kustomization" : "kustomization");
    if (!kust || typeof kust !== "object" || Array.isArray(kust)) throw fluxErr("build_failed", kfile + " must be a YAML mapping");
    let docs = [];
    const resources = [...asArray(kust.resources), ...asArray(kust.bases)];
    for (const res of resources) {
        if (typeof res !== "string" || !res.trim()) continue;
        const rel = joinRel(dir, res);
        if (files.has(rel)) {
            docs.push(...loadManifestFile(files, rel, rel));
            continue;
        }
        const prefix = rel ? rel + "/" : "";
        const dirHas = Array.from(files.keys()).some((p) => p.startsWith(prefix));
        if (dirHas) {
            docs.push(...buildKustomizationDir(files, rel, nextStack));
            continue;
        }
        if (/\.(ya?ml|json)$/i.test(rel)) throw fluxErr("build_failed", "kustomize resource not found: " + rel);
        throw fluxErr("build_failed", "kustomize resource path not found: " + (rel || res));
    }
    docs.push(...buildGenerators(kust.configMapGenerator, "ConfigMap", files, dir));
    docs.push(...buildGenerators(kust.secretGenerator, "Secret", files, dir));

    // patchesStrategicMerge
    for (const entry of asArray(kust.patchesStrategicMerge)) {
        if (entry == null) continue;
        let pdoc;
        if (typeof entry === "string") {
            const rel = joinRel(dir, entry);
            if (!entry.includes("\n") && files.has(rel)) {
                const parsed = parseYamlDocs(readSourceText(files, rel, "patchesStrategicMerge"), rel);
                for (const p of parsed) if (p && typeof p === "object") applyStrategicPatchDoc(docs, p);
                continue;
            }
            const parsed = parseYamlDocs(entry, "patchesStrategicMerge");
            for (const p of parsed) if (p && typeof p === "object") applyStrategicPatchDoc(docs, p);
        }
        else if (typeof entry === "object") applyStrategicPatchDoc(docs, entry);
    }
    // patchesJson6902
    if (kust.patchesJson6902) applyJsonPatchEntries(docs, kust.patchesJson6902, files, dir, "patchesJson6902");
    // patches
    if (kust.patches) applyInlinePatchEntries(docs, kust.patches, files, dir, "patches");

    docs = applyMetadataTransform(docs, kust);
    return validateManifestDocs(docs, kfile);
}

function kustomizationSubstituteVars(kust) {
    const pb = kust.spec && kust.spec.postBuild ? kust.spec.postBuild : {};
    const vars = {};
    for (const ref of asArray(pb.substituteFrom)) {
        if (!ref || !ref.name) continue;
        const ns = ref.namespace || kust.ns;
        const kind = String(ref.kind || "ConfigMap");
        if (kind === "Secret") {
            const sec = (S.secrets || []).find((x) => x.ns === ns && x.name === ref.name);
            if (!sec) {
                if (ref.optional) continue;
                throw fluxErr("build_failed", "substituteFrom Secret " + ns + "/" + ref.name + " not found");
            }
            for (const [k, v] of Object.entries(sec.data || {})) {
                try {
                    const bin = atob(String(v));
                    const bytes = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                    vars[k] = decodeUtf8(bytes);
                }
                catch { vars[k] = String(v); }
            }
        }
        else {
            const cm = (S.configMaps || []).find((x) => x.ns === ns && x.name === ref.name);
            if (!cm) {
                if (ref.optional) continue;
                throw fluxErr("build_failed", "substituteFrom ConfigMap " + ns + "/" + ref.name + " not found");
            }
            for (const [k, v] of Object.entries(cm.data || {})) vars[k] = String(v);
        }
    }
    if (pb.substitute && typeof pb.substitute === "object") {
        for (const [k, v] of Object.entries(pb.substitute)) vars[k] = String(v);
    }
    return vars;
}
function substituteStringVars(value, vars) {
    return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : m);
}
function substituteDocVars(value, vars) {
    if (typeof value === "string") return substituteStringVars(value, vars);
    if (Array.isArray(value)) return value.map((v) => substituteDocVars(v, vars));
    if (value && typeof value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = substituteDocVars(v, vars);
        return out;
    }
    return value;
}

/** Build a Flux Kustomization overlay from a source file map. */
export function buildKustomization(kust, files) {
    const dir = normalizeRelPath((kust.spec && kust.spec.path) || "./");
    let docs = buildKustomizationDir(files, dir, []);
    // Flux-level patches (kustomize.toolkit.fluxcd.io/v1 spec.patches)
    for (const entry of asArray(kust.spec && kust.spec.patches)) {
        if (!entry) continue;
        const patch = entry.patch;
        const target = entry.target || {};
        if (typeof patch === "string") {
            const trimmed = patch.trim();
            if (trimmed.startsWith("[")) {
                let ops;
                try { ops = JSON.parse(trimmed); } catch { ops = parseYamlOne(trimmed, "spec.patches"); }
                applyJsonPatchEntries(docs, [{ target, patch: ops }], new Map(), "", "spec.patches");
            }
            else {
                let pdocs;
                try { pdocs = parseYamlDocs(patch, "spec.patches"); } catch (e) { throw e; }
                if (!pdocs.length) continue;
                for (const pdoc of pdocs) if (pdoc && typeof pdoc === "object") {
                    const t = Object.keys(target).length ? target : {
                        ...(pdoc.kind ? { kind: pdoc.kind } : {}),
                        ...(pdoc.metadata && pdoc.metadata.name ? { name: pdoc.metadata.name } : {}),
                    };
                    applyStrategicPatchDoc(docs, pdoc, t);
                }
            }
        }
        else if (Array.isArray(patch)) applyJsonPatchEntries(docs, [{ target, patch }], new Map(), "", "spec.patches");
        else if (patch && typeof patch === "object") applyStrategicPatchDoc(docs, patch, Object.keys(target).length ? target : undefined);
    }
    if (kust.spec && kust.spec.patchesStrategicMerge) applyInlinePatchEntries(docs, kust.spec.patchesStrategicMerge, files, dir, "spec.patchesStrategicMerge");
    if (kust.spec && kust.spec.patchesJson6902) applyJsonPatchEntries(docs, kust.spec.patchesJson6902, files, dir, "spec.patchesJson6902");
    if (kust.spec && kust.spec.images) for (let i = 0; i < docs.length; i++) docs[i] = rewriteImages(docs[i], kust.spec.images);

    const vars = kustomizationSubstituteVars(kust);
    const targetNs = kust.spec && kust.spec.targetNamespace ? String(kust.spec.targetNamespace) : "";
    docs = docs.map((d) => {
        let out = d;
        if (Object.keys(vars).length) out = substituteDocVars(out, vars);
        out = clone(out);
        out.metadata = out.metadata || {};
        if (!isClusterScopedKind(out.kind, out.apiVersion)) {
            if (targetNs) out.metadata.namespace = targetNs;
            else if (!out.metadata.namespace) out.metadata.namespace = kust.ns || "default";
        }
        else delete out.metadata.namespace;
        return out;
    });
    return validateManifestDocs(docs, "kustomization output");
}

function inventoryId(obj) {
    const av = String(obj.apiVersion || "");
    const group = av.includes("/") ? av.slice(0, av.indexOf("/")) : "";
    return [group, obj.kind, obj.metadata && obj.metadata.namespace || "", obj.metadata && obj.metadata.name].join("|");
}
function inventoryEntry(obj) {
    return {
        id: inventoryId(obj),
        apiVersion: obj.apiVersion,
        kind: obj.kind,
        namespace: (obj.metadata && obj.metadata.namespace) || "",
        name: (obj.metadata && obj.metadata.name) || "",
    };
}

/* ============================================================
   Browser-native Helm template renderer (documented subset)
   ============================================================ */
const TEMPLATE_FUNCS = new Set(["default", "quote", "printf", "upper", "lower", "trim", "trimPrefix", "trimSuffix", "replace", "required", "toString", "int", "int64", "float64", "add", "sub", "mul", "div"]);
const TEMPLATE_CONTROL_RE = /^(if|else|end|range|with|define|template|block|break|continue)\b/;
const TEMPLATE_UNSUPPORTED_RE = /\b(toYaml|toJson|fromYaml|fromJson|include|tpl|lookup|nindent|indent|semverCompare|b64enc|b64dec|sha256sum|randAlphaNum|now|until|fail)\b/;
function tokenizeTemplateExpr(expr) {
    const tokens = [];
    let i = 0;
    while (i < expr.length) {
        while (i < expr.length && /\s/.test(expr[i])) i++;
        if (i >= expr.length) break;
        const c = expr[i];
        if (c === '"' || c === "'") {
            let j = i + 1;
            let s = "";
            while (j < expr.length) {
                if (expr[j] === "\\" && j + 1 < expr.length) { s += expr[j + 1]; j += 2; continue; }
                if (expr[j] === c) { j++; break; }
                s += expr[j++];
            }
            tokens.push({ quoted: true, value: s });
            i = j;
            continue;
        }
        let j = i;
        while (j < expr.length && !/\s/.test(expr[j])) j++;
        tokens.push({ quoted: false, value: expr.slice(i, j) });
        i = j;
    }
    return tokens;
}
function splitTemplatePipes(expr) {
    const out = [];
    let cur = "";
    let quote = null;
    for (let i = 0; i < expr.length; i++) {
        const c = expr[i];
        if (quote) {
            cur += c;
            if (c === quote && expr[i - 1] !== "\\") quote = null;
            continue;
        }
        if (c === '"' || c === "'") { quote = c; cur += c; continue; }
        if (c === "|") { out.push(cur.trim()); cur = ""; continue; }
        cur += c;
    }
    out.push(cur.trim());
    return out;
}
function lookupTemplatePath(root, expr) {
    const parts = String(expr).slice(1).split(".").filter(Boolean);
    let cur = root;
    for (const p of parts) {
        if (cur == null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
        cur = cur[p];
    }
    return cur;
}
function templateEmpty(v) {
    return v === undefined || v === null || v === "" || v === 0 || v === false;
}
function templateString(v, file) {
    if (v === undefined || v === null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    throw fluxErr("unsupported_template", (file || "template") + ": template produced a map/list value; toYaml/toJson are not supported by the browser renderer");
}
function evalTemplateOperand(tok, root, file) {
    if (tok.quoted) return tok.value;
    const t = tok.value;
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "nil" || t === "null") return null;
    if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
    if (t.startsWith(".")) {
        const v = lookupTemplatePath(root, t);
        return v;
    }
    if (t === "$") return root;
    throw fluxErr("unsupported_template", (file || "template") + ": unsupported template operand '" + t + "'");
}
function applyTemplateFunc(name, args, file) {
    const s = (v) => templateString(v, file);
    if (name === "default") return templateEmpty(args[1]) ? args[0] : args[1];
    if (name === "quote") return JSON.stringify(s(args[0]));
    if (name === "printf") {
        const fmt = s(args[0]);
        let idx = 1;
        return fmt.replace(/%%|%[-+0-9.#]*[sdvqft]/g, (m) => {
            if (m === "%%") return "%";
            const v = args[idx++];
            if (m.endsWith("q")) return JSON.stringify(s(v));
            if (m.endsWith("d")) return String(parseInt(v, 10) || 0);
            if (m.endsWith("f")) return String(parseFloat(v) || 0);
            return s(v);
        });
    }
    if (name === "upper") return s(args[0]).toUpperCase();
    if (name === "lower") return s(args[0]).toLowerCase();
    if (name === "trim") return s(args[0]).trim();
    if (name === "trimPrefix") { const v = s(args[1]); const p = s(args[0]); return v.startsWith(p) ? v.slice(p.length) : v; }
    if (name === "trimSuffix") { const v = s(args[1]); const p = s(args[0]); return v.endsWith(p) ? v.slice(0, v.length - p.length) : v; }
    if (name === "replace") { const v = s(args[2]); return v.split(s(args[0])).join(s(args[1])); }
    if (name === "required") {
        if (templateEmpty(args[1])) throw fluxErr("invalid_template", (file || "template") + ": required value is missing: " + s(args[0]));
        return args[1];
    }
    if (name === "toString") return s(args[0]);
    if (name === "int" || name === "int64") return parseInt(args[0], 10) || 0;
    if (name === "float64") return parseFloat(args[0]) || 0;
    if (name === "add") return args.reduce((a, b) => (Number(a) || 0) + (Number(b) || 0), 0);
    if (name === "sub") return (Number(args[0]) || 0) - (Number(args[1]) || 0);
    if (name === "mul") return args.reduce((a, b) => (Number(a) || 0) * (Number(b) || 0), 1);
    if (name === "div") return (Number(args[0]) || 0) / (Number(args[1]) || 1);
    throw fluxErr("unsupported_template", (file || "template") + ": unsupported template function '" + name + "'");
}
function evalTemplateSegment(segment, root, file, piped) {
    if (!segment) throw fluxErr("invalid_template", (file || "template") + ": empty template expression");
    const tokens = tokenizeTemplateExpr(segment);
    if (!tokens.length) throw fluxErr("invalid_template", (file || "template") + ": empty template expression");
    const first = tokens[0];
    if (!first.quoted && TEMPLATE_FUNCS.has(first.value)) {
        const args = tokens.slice(1).map((t) => evalTemplateOperand(t, root, file));
        if (piped !== undefined) args.push(piped);
        return applyTemplateFunc(first.value, args, file);
    }
    if (piped !== undefined) throw fluxErr("unsupported_template", (file || "template") + ": pipeline stage '" + segment + "' is not a supported function");
    if (tokens.length === 1) return evalTemplateOperand(first, root, file);
    if (!first.quoted) throw fluxErr("unsupported_template", (file || "template") + ": unsupported template expression '" + segment + "'");
    throw fluxErr("invalid_template", (file || "template") + ": unexpected tokens after string literal in '" + segment + "'");
}
function evalTemplateAction(expr, root, file) {
    const e = String(expr || "").trim();
    if (!e) return "";
    if (/^\/\*[\s\S]*\*\/$/.test(e)) return "";
    if (TEMPLATE_CONTROL_RE.test(e))
        throw fluxErr("unsupported_template", (file || "template") + ": control action '{{ " + e + " }}' is not supported by the browser renderer");
    const parts = splitTemplatePipes(e);
    let val = evalTemplateSegment(parts[0], root, file, undefined);
    for (let i = 1; i < parts.length; i++) {
        const seg = parts[i];
        if (!seg) continue;
        const tokens = tokenizeTemplateExpr(seg);
        if (!tokens.length || tokens[0].quoted || !TEMPLATE_FUNCS.has(tokens[0].value))
            throw fluxErr("unsupported_template", (file || "template") + ": unsupported pipeline stage '" + seg + "'");
        // evaluate arguments for the function, appending the piped value last
        let result;
        const funcName = tokens[0].value;
        const argTokens = tokens.slice(1);
        const args = argTokens.map((t) => evalTemplateOperand(t, root, file));
        args.push(val);
        result = applyTemplateFunc(funcName, args, file);
        val = result;
    }
    return templateString(val, file);
}
function renderGoTemplate(text, root, file) {
    let out = "";
    let i = 0;
    const re = /\{\{(-?)([\s\S]*?)(-?)\}\}/g;
    let m;
    while ((m = re.exec(text))) {
        let chunk = text.slice(i, m.index);
        if (m[1] === "-") {
            // trim trailing whitespace including newlines
            chunk = chunk.replace(/[ \t\r\n]+$/, "");
        }
        // treat unmatched {{ inside chunk as literal (only matched actions are evaluated)
        out += chunk;
        if (TEMPLATE_UNSUPPORTED_RE.test(m[2]))
            throw fluxErr("unsupported_template", (file || "template") + ": template action '{{" + m[2].trim() + "}}' is not supported by the browser renderer");
        out += evalTemplateAction(m[2], root, file);
        i = m.index + m[0].length;
        if (m[3] === "-") {
            const rest = text.slice(i);
            const ws = /^\s+/.exec(rest);
            if (ws) i += ws[0].length;
        }
    }
    out += text.slice(i);
    return out;
}

/** Render Helm chart files into Kubernetes objects for a HelmRelease. */
export function renderHelmReleaseDocs(chartFiles, chartMeta, values, releaseName, releaseNamespace, revision, isUpgrade, spec = {}, releaseOwnerNs = "default") {
    const root = {
        Values: values || {},
        Release: {
            Name: releaseName,
            Namespace: releaseNamespace,
            IsInstall: !isUpgrade,
            IsUpgrade: !!isUpgrade,
            Revision: 1,
            Service: "Helm",
        },
        Chart: {
            Name: String(chartMeta.name || ""),
            Version: String(chartMeta.version || ""),
            AppVersion: String(chartMeta.appVersion || ""),
            Description: String(chartMeta.description || ""),
        },
        Capabilities: {
            KubeVersion: { Version: "v1.31.0", GitVersion: "v1.31.0-lenslite", Major: "1", Minor: "31" },
            HelmVersion: { Version: "v3.16.0-lenslite" },
            APIVersions: [],
        },
    };
    const docs = [];
    const files = chartFiles instanceof Map ? chartFiles : new Map();
    // CRDs are installed verbatim before templates.
    const crdFiles = Array.from(files.keys()).filter((p) => /^crds\/[^/]+\.(ya?ml)$/i.test(p)).sort();
    for (const p of crdFiles) {
        const parsed = parseYamlDocs(decodeUtf8(files.get(p)), p);
        docs.push(...validateManifestDocs(parsed, p));
    }
    const templateFiles = Array.from(files.keys())
        .filter((p) => /^templates\/.+\.(ya?ml|tpl|json)$/i.test(p))
        .filter((p) => !/^templates\/_/.test(p) && !/(^|\/)NOTES\.txt$/i.test(p))
        .sort();
    for (const p of templateFiles) {
        root.Template = { Name: p, BasePath: "templates" };
        const source = decodeUtf8(files.get(p));
        const rendered = renderGoTemplate(source, root, p);
        if (!rendered.trim()) continue;
        const parsed = parseYamlDocs(rendered, p);
        docs.push(...validateManifestDocs(parsed, p));
    }
    return docs.map((d) => {
        const out = clone(d);
        out.metadata = out.metadata || {};
        const targetNs = spec.targetNamespace || releaseNamespace;
        if (!isClusterScopedKind(out.kind, out.apiVersion) && !out.metadata.namespace)
            out.metadata.namespace = targetNs || releaseOwnerNs || "default";
        else if (isClusterScopedKind(out.kind, out.apiVersion))
            delete out.metadata.namespace;
        return out;
    });
}

/* ============================================================
   Apply / prune helpers for Flux-managed manifests
   ============================================================ */
async function applyManifestDocs(docs, hookCtx, label) {
    await ensureFluxHooks();
    if (typeof fluxHooks.apply !== "function")
        throw fluxErr("applier_unavailable", "Flux manifest applier is not registered");
    const applied = [];
    for (const obj of docs) {
        let res;
        try {
            res = await fluxHooks.apply(obj, hookCtx || {});
        }
        catch (e) {
            throw fluxErr("apply_failed", label + " failed to apply " + obj.kind + "/" + obj.metadata.name + ": " + errorMessage(e));
        }
        if (!res || !res.ok)
            throw fluxErr("apply_failed", label + " failed to apply " + obj.kind + "/" + obj.metadata.name + ": " + ((res && res.error) || "apply failed"));
        applied.push(inventoryEntry(obj));
    }
    return applied;
}
async function pruneInventory(oldInventory, keepIds) {
    const keep = new Set(keepIds || []);
    const stale = (oldInventory || []).filter((e) => e && e.id && !keep.has(e.id));
    if (!stale.length) return { errors: [], failed: [], pruned: [] };
    await ensureFluxHooks();
    if (typeof fluxHooks.remove !== "function") return { errors: ["pruner is not registered"], failed: stale, pruned: [] };
    const errors = [];
    const failed = [];
    const pruned = [];
    for (const e of stale) {
        let ok = false;
        try { ok = await fluxHooks.remove(e); }
        catch (err) { errors.push(e.kind + "/" + e.name + ": " + errorMessage(err)); failed.push(e); continue; }
        if (!ok) { errors.push(e.kind + "/" + e.name + " could not be removed"); failed.push(e); }
        else pruned.push(e);
    }
    return { errors, failed, pruned };
}

/* ============================================================
   Kustomization controller
   ============================================================ */
function sourceRefCacheForKustomization(kust) {
    const ref = kust.spec.sourceRef || {};
    const kind = String(ref.kind || "GitRepository");
    const ns = ref.namespace || kust.ns;
    const name = lower(ref.name);
    if (!name) throw fluxErr("invalid_spec", "Kustomization spec.sourceRef.name is required");
    if (kind !== "GitRepository" && kind !== "OCIRepository")
        throw fluxErr("unsupported_source_kind", "Kustomization sourceRef.kind " + kind + " is not supported (GitRepository, OCIRepository)");
    const list = kind === "GitRepository" ? (S.gitRepositories || []) : (S.ociRepositories || []);
    const src = list.find((x) => x.ns === ns && x.name === name);
    if (!src) throw fluxErr("source_not_found", kind + " " + ns + "/" + name + " not found");
    if (src.spec && src.spec.suspend) throw fluxErr("source_not_ready", kind + " " + ns + "/" + name + " is suspended");
    if (!readyOf(src))
        throw fluxErr("source_not_ready", kind + " " + ns + "/" + name + " is not ready: " + (((conditionOf(src, "Ready") || {}).message) || "unknown error"));
    const cache = sourceCache.get(sourceKey(kind, ns, name));
    if (!cache) throw fluxErr("source_not_ready", kind + " " + ns + "/" + name + " artifact is not cached; source has not been fetched");
    const rev = src.status && src.status.artifact && src.status.artifact.revision;
    if (rev && cache.revision !== rev)
        throw fluxErr("source_not_ready", kind + " " + ns + "/" + name + " cached artifact revision does not match source status");
    return { src, cache, kind, ns, name, ref };
}
function kustomizationDue(kust, ctx) {
    if (ctx.opts.force === true) return true;
    if ((kust.status && kust.status.observedGeneration || 0) !== (kust.generation || 1)) return true;
    if (!kust.status || !kust.status.lastAttemptAt) return true;
    const next = Number(kust.status.nextAttemptAt || 0);
    if (next && ctx.ts >= next) return true;
    try {
        const { cache } = sourceRefCacheForKustomization(kust);
        if (cache.revision && cache.revision !== kust.status.lastAppliedRevision && ctx.ts - Number(kust.status.lastAttemptAt || 0) >= ctx.sourceWatchThrottleMs)
            return true;
    }
    catch { /* errors are reported when the controller runs */ }
    return false;
}
async function reconcileKustomization(kust, ctx, stack) {
    const ts = ctx.ts;
    if (kust.spec.suspend) {
        return finishStatus(kust, {
            ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended",
            keepArtifact: true, fields: { lastAttemptAt: ts, observedGeneration: kust.generation || 1 },
        });
    }
    if (!kustomizationDue(kust, ctx)) return false;
    const interval = parseFluxDuration(kust.spec.interval, 10 * 60000);
    const retryAt = ts + Math.min(interval || 30000, 30000);
    try {
        for (const dep of kust.spec.dependsOn || []) {
            const dns = dep.namespace || kust.ns;
            const dname = lower(dep.name);
            const depKey = dns + "/" + dname;
            if (stack.includes(depKey))
                throw fluxErr("dependency_not_ready", "dependency cycle detected involving Kustomization " + depKey);
            const depObj = (S.kustomizations || []).find((k) => k.ns === dns && k.name === dname);
            if (!depObj) throw fluxErr("dependency_not_ready", "dependency Kustomization " + depKey + " not found");
            await reconcileKustomizationTree(depObj, ctx, stack);
            if (!readyOf(depObj))
                throw fluxErr("dependency_not_ready", "dependency Kustomization " + depKey + " is not ready: " + (((conditionOf(depObj, "Ready") || {}).message) || "unknown error"));
        }
        const { cache } = sourceRefCacheForKustomization(kust);
        const revision = cache.revision;
        const docs = buildKustomization(kust, cache.files);
        const applied = await applyManifestDocs(docs, { flux: "kustomization", name: kust.name, namespace: kust.ns }, "Kustomization " + kust.ns + "/" + kust.name);
        let inventory = applied;
        if (kust.spec.prune) {
            const oldInventory = Array.isArray(kust.status && kust.status.inventory) ? kust.status.inventory : [];
            const pr = await pruneInventory(oldInventory, applied.map((e) => e.id));
            inventory = [...applied, ...(pr.failed || [])];
            if (pr.errors && pr.errors.length) {
                return finishStatus(kust, {
                    ts, ready: false, reason: "PruneFailed", message: "prune failed: " + pr.errors.join("; "), keepArtifact: true,
                    fields: { inventory, lastAppliedRevision: revision, lastAttemptedRevision: revision, lastAttemptAt: ts, nextAttemptAt: retryAt },
                });
            }
        }
        return finishStatus(kust, {
            ts, ready: true, reason: "ReconciliationSucceeded", message: "Applied revision: " + revision, keepArtifact: true,
            fields: { inventory, lastAppliedRevision: revision, lastAttemptedRevision: revision, lastApplyTime: iso(ts), lastAttemptAt: ts, nextAttemptAt: ts + interval },
        });
    }
    catch (e) {
        const reason = REASON_BY_CODE[e && e.code] || "ReconciliationFailed";
        return finishStatus(kust, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: {
                lastAttemptedRevision: (kust.status && (kust.status.lastAttemptedRevision || kust.status.lastAppliedRevision)) || "",
                lastAttemptAt: ts, nextAttemptAt: retryAt,
            },
        });
    }
}
async function reconcileKustomizationTree(kust, ctx, stack = []) {
    const key = kust.ns + "/" + kust.name;
    if (stack.includes(key)) return false;
    if (ctx.kustMemo.has(key)) return ctx.kustMemo.get(key);
    const p = (async () => {
        const changed = await reconcileKustomization(kust, ctx, stack.concat([key]));
        if (changed) ctx.changed = true;
        return changed;
    })();
    ctx.kustMemo.set(key, p);
    return p;
}

/* ============================================================
   HelmRelease controller
   ============================================================ */
async function resolveReleaseChart(hr, opts) {
    const spec = hr.spec || {};
    if (spec.chartRef) {
        const ns = spec.chartRef.namespace || hr.ns;
        const name = lower(spec.chartRef.name);
        const chart = (S.helmCharts || []).find((c) => c.ns === ns && c.name === name);
        if (!chart) throw fluxErr("source_not_found", "HelmChart " + ns + "/" + name + " not found");
        if (chart.spec && chart.spec.suspend) throw fluxErr("source_not_ready", "HelmChart " + ns + "/" + name + " is suspended");
        if (!readyOf(chart))
            throw fluxErr("source_not_ready", "HelmChart " + ns + "/" + name + " is not ready: " + (((conditionOf(chart, "Ready") || {}).message) || "unknown error"));
        const cache = helmChartCache.get(ns + "/" + name);
        if (!cache) throw fluxErr("source_not_ready", "HelmChart " + ns + "/" + name + " artifact is not cached");
        return {
            files: cache.files, chartMeta: cache.chartMeta, values: cache.values, revision: cache.revision,
            chartName: String(cache.chartMeta.name || chart.spec.chart || name),
            version: String(cache.chartMeta.version || chart.spec.version || ""),
        };
    }
    const chart = spec.chart && spec.chart.spec;
    if (!chart || !chart.chart) throw fluxErr("invalid_spec", "HelmRelease requires spec.chart.spec or spec.chartRef");
    const resolved = await resolveHelmChartArtifact({
        chartName: chart.chart, version: chart.version || "*",
        sourceRef: chart.sourceRef || { kind: "HelmRepository", name: "" }, ownerNs: hr.ns,
    }, { ...opts, ns: hr.ns });
    return resolved;
}
function helmReleaseDue(hr, ctx) {
    if (ctx.opts.force === true) return true;
    if ((hr.status && hr.status.observedGeneration || 0) !== (hr.generation || 1)) return true;
    if (!hr.status || !hr.status.lastAttemptAt) return true;
    const next = Number(hr.status.nextAttemptAt || 0);
    if (next && ctx.ts >= next) return true;
    if (hr.spec.chartRef) {
        const ns = hr.spec.chartRef.namespace || hr.ns;
        const name = lower(hr.spec.chartRef.name);
        if (!helmChartCache.has(ns + "/" + name) && ctx.ts - Number(hr.status.lastAttemptAt || 0) >= ctx.sourceWatchThrottleMs) return true;
        const chart = (S.helmCharts || []).find((c) => c.ns === ns && c.name === name);
        const cache = helmChartCache.get(ns + "/" + name);
        if (chart && cache && chart.status && chart.status.artifact && cache.revision !== chart.status.artifact.revision && cache.revision !== hr.status.lastAppliedRevision && ctx.ts - Number(hr.status.lastAttemptAt || 0) >= ctx.sourceWatchThrottleMs) return true;
    }
    return false;
}
async function reconcileHelmRelease(hr, ctx, stack) {
    const ts = ctx.ts;
    if (hr.spec.suspend) {
        return finishStatus(hr, {
            ts, ready: false, reason: "Suspended", message: "Reconciliation is suspended",
            keepArtifact: true, fields: { lastAttemptAt: ts, observedGeneration: hr.generation || 1 },
        });
    }
    if (!helmReleaseDue(hr, ctx)) return false;
    const interval = parseFluxDuration(hr.spec.interval, 10 * 60000);
    const retryAt = ts + Math.min(interval || 30000, 30000);
    const previousInventory = Array.isArray(hr.status && hr.status.inventory) ? hr.status.inventory : [];
    const isUpgrade = previousInventory.length > 0 || !!(hr.status && hr.status.lastAppliedRevision);
    try {
        for (const dep of hr.spec.dependsOn || []) {
            const dns = dep.namespace || hr.ns;
            const dname = lower(dep.name);
            const depKey = dns + "/" + dname;
            if (stack.includes(depKey)) throw fluxErr("dependency_not_ready", "dependency cycle detected involving HelmRelease " + depKey);
            const depObj = (S.helmReleases || []).find((r) => r.ns === dns && r.name === dname);
            if (!depObj) throw fluxErr("dependency_not_ready", "dependency HelmRelease " + depKey + " not found");
            await reconcileHelmReleaseTree(depObj, ctx, stack);
            if (!readyOf(depObj))
                throw fluxErr("dependency_not_ready", "dependency HelmRelease " + depKey + " is not ready: " + (((conditionOf(depObj, "Ready") || {}).message) || "unknown error"));
        }
        const resolved = await resolveReleaseChart(hr, ctx.opts);
        const releaseName = hr.spec.releaseName || hr.name;
        const releaseNamespace = hr.spec.targetNamespace || hr.ns;
        const values = deepMergeValues(resolved.values || {}, hr.spec.values || {});
        const docs = renderHelmReleaseDocs(resolved.files, resolved.chartMeta, values, releaseName, releaseNamespace, resolved.revision, isUpgrade, hr.spec, hr.ns);
        const applied = await applyManifestDocs(docs, { flux: "helmrelease", name: hr.name, namespace: hr.ns }, "HelmRelease " + hr.ns + "/" + hr.name);
        const pr = await pruneInventory(previousInventory, applied.map((e) => e.id));
        const inventory = [...applied, ...(pr.failed || [])];
        const lastRelease = {
            name: releaseName, namespace: releaseNamespace, chart: resolved.chartName, version: resolved.version,
            revision: resolved.revision, action: isUpgrade ? "upgrade" : "install", appliedAt: iso(ts), status: pr.errors && pr.errors.length ? "failed" : "deployed",
        };
        if (pr.errors && pr.errors.length) {
            return finishStatus(hr, {
                ts, ready: false, reason: isUpgrade ? "UpgradeFailed" : "InstallFailed", message: "prune failed: " + pr.errors.join("; "), keepArtifact: true,
                fields: { inventory, lastAppliedRevision: resolved.revision, lastAttemptedRevision: resolved.revision, lastRelease, lastAttemptAt: ts, nextAttemptAt: retryAt },
            });
        }
        return finishStatus(hr, {
            ts, ready: true, reason: isUpgrade ? "UpgradeSucceeded" : "InstallSucceeded",
            message: (isUpgrade ? "Helm upgrade" : "Helm install") + " succeeded: " + resolved.chartName + "@" + resolved.version, keepArtifact: true,
            fields: {
                inventory, lastAppliedRevision: resolved.revision, lastAttemptedRevision: resolved.revision, lastRelease,
                releaseName, releaseNamespace, lastAttemptAt: ts, nextAttemptAt: ts + interval,
            },
        });
    }
    catch (e) {
        const code = e && e.code;
        const reason = code === "unsupported_template" || code === "invalid_template" ? "RenderFailed"
            : code === "apply_failed" || code === "prune_failed" ? (isUpgrade ? "UpgradeFailed" : "InstallFailed")
                : (REASON_BY_CODE[code] || "ReconciliationFailed");
        return finishStatus(hr, {
            ts, ready: false, reason, message: errorMessage(e), keepArtifact: true,
            fields: {
                lastAttemptedRevision: (hr.status && (hr.status.lastAttemptedRevision || hr.status.lastAppliedRevision)) || "",
                lastAttemptAt: ts, nextAttemptAt: retryAt,
            },
        });
    }
}
async function reconcileHelmReleaseTree(hr, ctx, stack = []) {
    const key = hr.ns + "/" + hr.name;
    if (stack.includes(key)) return false;
    if (ctx.hrMemo.has(key)) return ctx.hrMemo.get(key);
    const p = (async () => {
        const changed = await reconcileHelmRelease(hr, ctx, stack.concat([key]));
        if (changed) ctx.changed = true;
        return changed;
    })();
    ctx.hrMemo.set(key, p);
    return p;
}

/* ============================================================
   Public controller entry point + summary
   ============================================================ */
export function ensureFluxCollections() {
    for (const key of Object.values(FLUX_COLLECTION)) {
        if (!Array.isArray(S[key])) S[key] = [];
    }
}
let activeFluxReconcile = null;
export async function reconcileFlux(opts = {}) {
    if (activeFluxReconcile) return await activeFluxReconcile;
    activeFluxReconcile = (async () => {
        ensureFluxCollections();
        const ts = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
        const ctx = {
            ts, opts, changed: false,
            kustMemo: new Map(), hrMemo: new Map(),
            sourceWatchThrottleMs: opts.sourceWatchThrottleMs != null ? Number(opts.sourceWatchThrottleMs) : 5000,
        };
        for (const repo of S.gitRepositories) {
            if (await reconcileGitRepository(repo, opts)) ctx.changed = true;
        }
        for (const repo of S.ociRepositories) {
            if (await reconcileOciRepository(repo, opts)) ctx.changed = true;
        }
        for (const repo of S.helmRepositories) {
            if (await reconcileHelmRepository(repo, opts)) ctx.changed = true;
        }
        for (const chart of S.helmCharts) {
            if (await reconcileHelmChart(chart, opts)) ctx.changed = true;
        }
        for (const kust of S.kustomizations) {
            await reconcileKustomizationTree(kust, ctx, []);
        }
        for (const hr of S.helmReleases) {
            await reconcileHelmReleaseTree(hr, ctx, []);
        }
        if (ctx.changed) save();
        return ctx.changed;
    })();
    try {
        return await activeFluxReconcile;
    }
    finally {
        activeFluxReconcile = null;
    }
}

function summarizeFluxList(list, extra) {
    return (list || []).map((r) => ({
        name: r.name, ns: r.ns, ready: readyOf(r),
        reason: (conditionOf(r, "Ready") || {}).reason || "",
        message: (conditionOf(r, "Ready") || {}).message || "",
        revision: (r.status && r.status.artifact && r.status.artifact.revision) || (r.status && r.status.lastAppliedRevision) || "",
        artifact: (r.status && r.status.artifact) || null,
        observedGeneration: (r.status && r.status.observedGeneration) || 0,
        generation: r.generation || 1,
        ...(extra ? extra(r) : {}),
    }));
}
export function fluxSummary() {
    return {
        gitRepositories: summarizeFluxList(S.gitRepositories, (r) => ({ url: r.spec && r.spec.url || "", ref: (r.spec && r.spec.ref) || {} })),
        ociRepositories: summarizeFluxList(S.ociRepositories, (r) => ({ url: r.spec && r.spec.url || "", ref: (r.spec && r.spec.ref) || {} })),
        helmRepositories: summarizeFluxList(S.helmRepositories, (r) => ({ url: r.spec && r.spec.url || "" })),
        helmCharts: summarizeFluxList(S.helmCharts, (r) => ({ chart: r.spec && r.spec.chart || "", version: r.spec && r.spec.version || "" })),
        kustomizations: summarizeFluxList(S.kustomizations, (r) => ({
            path: r.spec && r.spec.path || "./",
            source: ((r.spec && r.spec.sourceRef) || {}).kind + "/" + ((r.spec && r.spec.sourceRef) || {}).name,
            targetNamespace: r.spec && r.spec.targetNamespace || "",
            prune: !!(r.spec && r.spec.prune),
            inventory: Array.isArray(r.status && r.status.inventory) ? r.status.inventory : [],
            lastAppliedRevision: (r.status && r.status.lastAppliedRevision) || "",
        })),
        helmReleases: summarizeFluxList(S.helmReleases, (r) => ({
            releaseName: (r.spec && r.spec.releaseName) || r.name,
            releaseNamespace: (r.spec && r.spec.targetNamespace) || r.ns,
            chart: r.spec && r.spec.chart && r.spec.chart.spec && r.spec.chart.spec.chart || (r.spec && r.spec.chartRef && r.spec.chartRef.name) || "",
            inventory: Array.isArray(r.status && r.status.inventory) ? r.status.inventory : [],
            lastRelease: (r.status && r.status.lastRelease) || null,
        })),
    };
}
