/* Docker Hub / OCI image client, layer cache and rootfs materializer.
 *
 * Browser-native pulls from Docker Hub, GHCR (ghcr.io) and Quay (quay.io)
 * talk directly to the registries' token, manifest and blob endpoints from
 * this tab. Major registries do not normally send CORS headers for browser
 * origins, so direct pulls fail explicitly with a CORS/network error; an
 * optional user-configured CORS-capable relay (opts.apiBase / opts.ociRelay)
 * can be used when available. There is no bundled proxy or Worker dependency.
 * Images are resolved for linux/arm64 because the unkernel full-system VM runs
 * aarch64 Linux userlands. Integrity is checked against every OCI digest
 * (manifest, config and layers) with host WebCrypto SHA-256; missing host
 * crypto fails closed. Nothing here claims to support other architectures,
 * privileged containers or arbitrary OCI registries.
 */

export const DEFAULT_OCI_API = "";
export const OCI_TARGET_PLATFORM = { os: "linux", architecture: "arm64", variant: "v8" };
export const OCI_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/* Registries the browser client and the host proxy understand. They are
 * keyed by their public host name; `canonicalHost` is used for display in
 * canonical image references. Docker Hub keeps its short canonical form
 * (`library/nginx:tag`) for compatibility with earlier pulls. */
export const OCI_REGISTRIES = Object.freeze({
    "docker.io": {
        id: "docker.io", hosts: ["docker.io", "index.docker.io", "registry-1.docker.io"], canonicalHost: "",
        authUrl: "https://auth.docker.io/token", registryUrl: "https://registry-1.docker.io", service: "registry.docker.io",
    },
    "ghcr.io": {
        id: "ghcr.io", hosts: ["ghcr.io"], canonicalHost: "ghcr.io",
        authUrl: "https://ghcr.io/token", registryUrl: "https://ghcr.io", service: "ghcr.io",
    },
    "quay.io": {
        id: "quay.io", hosts: ["quay.io"], canonicalHost: "quay.io",
        authUrl: "https://quay.io/v2/auth", registryUrl: "https://quay.io", service: "quay.io",
    },
});
export function knownOciRegistry(host) {
    const h = String(host || "").trim().toLowerCase();
    for (const reg of Object.values(OCI_REGISTRIES)) {
        if (reg.hosts.includes(h)) return reg;
    }
    return null;
}

const REPO_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*";
const REPO_RE = new RegExp("^" + REPO_COMPONENT + "(?:/" + REPO_COMPONENT + "){0,7}$");
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const GZIP_MAGIC = [0x1f, 0x8b];
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

function ociError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

/* ============================================================
   Reference parsing
   ============================================================ */
/** Parse an OCI image reference for Docker Hub, GHCR or Quay. Docker Hub
 * references keep their short canonical form (`nginx` -> `library/nginx:latest`,
 * `user/app:tag`). Other registries keep the host prefix
 * (`ghcr.io/owner/app:tag`, `quay.io/org/app@sha256:...`). Unknown registries
 * fail explicitly instead of silently pulling from the wrong place. */
export function parseDockerRef(input) {
    let raw = String(input == null ? "" : input).trim();
    if (!raw) throw ociError("invalid_ref", "Docker image reference is empty");
    if (/\s/.test(raw)) throw ociError("invalid_ref", "Docker image reference must not contain whitespace");
    if (raw.includes("://")) throw ociError("invalid_ref", "Use an image reference like nginx:latest or quay.io/org/app:tag, not a URL");
    let name = raw;
    let registry = OCI_REGISTRIES["docker.io"];
    const slash = name.indexOf("/");
    if (slash > 0) {
        const first = name.slice(0, slash).toLowerCase();
        const knownHost = OCI_REGISTRIES["docker.io"].hosts.includes(first);
        if (knownHost || first.includes(".") || first.includes(":") || first === "localhost") {
            const known = knownOciRegistry(first);
            if (!known)
                throw ociError("unsupported_registry", 'Unsupported registry "' + first + '"; supported registries are docker.io, ghcr.io and quay.io');
            registry = known;
            name = name.slice(slash + 1);
        }
    }
    if (!name) throw ociError("invalid_ref", "Docker image repository is empty");
    let digest = "";
    const at = name.indexOf("@");
    if (at >= 0) {
        digest = name.slice(at + 1).toLowerCase();
        name = name.slice(0, at);
        if (!DIGEST_RE.test(digest))
            throw ociError("invalid_ref", "OCI digest must be sha256 followed by 64 lowercase hex characters");
    }
    let tag = "";
    const lastSlash = name.lastIndexOf("/");
    const colon = name.lastIndexOf(":");
    if (colon > lastSlash) {
        tag = name.slice(colon + 1);
        name = name.slice(0, colon);
        if (!TAG_RE.test(tag))
            throw ociError("invalid_ref", 'Invalid Docker image tag "' + tag + '"');
    }
    if (registry.id === "docker.io" && !name.includes("/"))
        name = "library/" + name;
    if (name.length > 255 || !REPO_RE.test(name))
        throw ociError("invalid_ref", 'Invalid image repository "' + name + '" (lowercase letters, digits and separators only; max 8 path segments)');
    if (!tag && !digest)
        tag = "latest";
    const repository = name;
    const reference = digest || tag;
    const prefix = registry.canonicalHost ? registry.canonicalHost + "/" : "";
    const canonical = prefix + repository + (tag ? ":" + tag : "") + (digest ? "@" + digest : "");
    return {
        input: raw,
        registry: registry.id,
        registryHost: registry.id,
        repository,
        tag,
        digest,
        reference,
        canonical,
        display: canonical,
    };
}

export function tryParseDockerRef(input) {
    try {
        return parseDockerRef(input);
    }
    catch {
        return null;
    }
}

/** True when `input` parses as a Docker Hub reference. Built-in catalog ids
 * (passed as `opts.builtinIds`, an array or Set) take precedence and are not
 * Docker references; a bare unknown word such as `nginx` is a valid official
 * Docker Hub image (`library/nginx:latest`), not an error. */
export function looksLikeDockerRef(input, opts = {}) {
    const raw = String(input == null ? "" : input).trim();
    if (!raw || /\s/.test(raw)) return false;
    const builtins = opts && opts.builtinIds;
    if (builtins) {
        if (typeof builtins.has === "function" ? builtins.has(raw) : Array.isArray(builtins) && builtins.includes(raw))
            return false;
    }
    return !!tryParseDockerRef(raw);
}

function isDockerHubHost(url) {
    return url === "docker.io" || url === "index.docker.io" || url === "registry-1.docker.io";
}

/* ============================================================
   Hashing + compression
   ============================================================ */
function hostSubtle() {
    const c = globalThis.crypto;
    return c && c.subtle && typeof c.subtle.digest === "function" ? c.subtle : null;
}

export async function sha256Hex(bytes) {
    const subtle = hostSubtle();
    if (!subtle) throw ociError("host_crypto_missing", "host WebCrypto is unavailable; cannot verify OCI digests");
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = await subtle.digest("SHA-256", view);
    let hex = "";
    for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, "0");
    return hex;
}

export async function sha256Bytes(bytes) {
    const subtle = hostSubtle();
    if (!subtle) throw ociError("host_crypto_missing", "host WebCrypto is unavailable; cannot verify OCI digests");
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return new Uint8Array(await subtle.digest("SHA-256", view));
}

function startsWith(bytes, magic) {
    if (!bytes || bytes.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
    return true;
}

export async function gunzipLayer(bytes) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!startsWith(input, GZIP_MAGIC)) return input;
    if (typeof DecompressionStream !== "function")
        throw ociError("gunzip_unavailable", "This browser has no DecompressionStream('gzip'); cannot unpack gzip OCI layers");
    const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ============================================================
   Registry API (direct browser fetch, optional explicit relay)
   ============================================================ */
function resolveFetch(opts) {
    const fn = (opts && opts.fetchImpl) || globalThis.fetch;
    if (typeof fn !== "function")
        throw ociError("network_unavailable", "No fetch implementation is available to pull images");
    return fn;
}

/* Optional relay: only used when explicitly configured by the caller
 * (or through opts.apiBase for backward compatibility). The default path is
 * direct browser fetch against the registry. */
function ociRelayBase(opts) {
    const raw = String((opts && (opts.apiBase || opts.ociRelay || opts.relayUrl)) || "").trim();
    return raw ? raw.replace(/\/+$/, "") : "";
}

function ociRelayUrl(base, endpoint, parsed, params) {
    const q = new URLSearchParams();
    if (parsed.registry && parsed.registry !== "docker.io")
        q.set("registry", parsed.registry);
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            if (v != null && v !== "")
                q.set(k, String(v));
        }
    }
    return base + endpoint + "?" + q.toString();
}

function registryAuthUrl(parsed) {
    const reg = OCI_REGISTRIES[parsed.registry];
    const q = new URLSearchParams({ service: reg.service, scope: "repository:" + parsed.repository + ":pull" });
    return reg.authUrl + "?" + q.toString();
}

function registryUrl(parsed, suffix) {
    const reg = OCI_REGISTRIES[parsed.registry];
    return reg.registryUrl + "/v2/" + parsed.repository + "/" + suffix;
}

function corsHint(parsed, detail) {
    return parsed.registry + " direct browser request failed (network error or missing CORS headers on " + parsed.registry + "): " + detail + ". Configure a CORS-capable OCI relay if direct registry access is blocked.";
}

async function fetchToken(parsed, opts) {
    const fetchImpl = resolveFetch(opts);
    const relay = ociRelayBase(opts);
    const url = relay
        ? ociRelayUrl(relay, "/token", parsed, { repo: parsed.repository })
        : registryAuthUrl(parsed);
    let res;
    try {
        res = await fetchImpl(url, { headers: { accept: "application/json" }, cache: "no-store" });
    }
    catch (e) {
        const detail = e && e.message ? e.message : String(e);
        throw ociError("network_error", relay ? parsed.registry + " token request failed: " + detail : corsHint(parsed, detail));
    }
    if (!res.ok) throw ociError("registry_error", parsed.registry + " token request failed (" + res.status + ")");
    let body;
    try {
        body = await res.json();
    }
    catch {
        throw ociError("registry_error", parsed.registry + " token response was not JSON");
    }
    const token = body && (typeof body.token === "string" && body.token ? body.token : (typeof body.access_token === "string" && body.access_token ? body.access_token : ""));
    if (!token)
        throw ociError("registry_error", parsed.registry + " token response had no token");
    return token;
}

async function fetchManifestBytes(parsed, reference, token, opts) {
    const fetchImpl = resolveFetch(opts);
    const relay = ociRelayBase(opts);
    const url = relay
        ? ociRelayUrl(relay, "/manifest", parsed, { repo: parsed.repository, ref: reference })
        : registryUrl(parsed, "manifests/" + encodeURIComponent(reference));
    let res;
    try {
        res = await fetchImpl(url, {
            headers: { authorization: "Bearer " + token, accept: OCI_MANIFEST_ACCEPT },
            cache: "no-store",
        });
    }
    catch (e) {
        const detail = e && e.message ? e.message : String(e);
        throw ociError("network_error", relay ? parsed.registry + " manifest request failed: " + detail : corsHint(parsed, detail));
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
        let detail = "";
        try {
            const text = new TextDecoder().decode(bytes);
            const parsedErr = JSON.parse(text);
            detail = parsedErr && (parsedErr.message || (Array.isArray(parsedErr.errors) && parsedErr.errors[0] && parsedErr.errors[0].message)) || "";
            if (!detail && text) detail = text.slice(0, 200);
        }
        catch { /* keep status */ }
        if (res.status === 404) {
            throw ociError("image_not_found", parsed.registry + ' has no image "' + parsed.canonical + '" (' + (detail || "manifest not found") + ")");
        }
        if (res.status === 401 || res.status === 403) {
            throw ociError("registry_denied", parsed.registry + " denied access to " + parsed.canonical + " (" + res.status + (detail ? ": " + detail : "") + ")");
        }
        throw ociError("registry_error", parsed.registry + " manifest request failed (" + res.status + (detail ? ": " + detail : "") + ")");
    }
    const headerDigest = res.headers && res.headers.get ? res.headers.get("docker-content-digest") : "";
    let hex;
    let digest;
    if (headerDigest && DIGEST_RE.test(headerDigest)) {
        digest = headerDigest;
        hex = headerDigest.slice(7);
    }
    else {
        hex = await sha256Hex(bytes);
        digest = "sha256:" + hex;
    }
    return { bytes, digest, hex };
}

function parseJsonBytes(bytes, label) {
    try {
        return JSON.parse(new TextDecoder().decode(bytes));
    }
    catch {
        throw ociError("invalid_manifest", label + " was not valid JSON");
    }
}

function isIndexManifest(manifest) {
    return !!(manifest && Array.isArray(manifest.manifests));
}

function platformLabel(p) {
    if (!p) return "unknown";
    return [p.os || "?", p.architecture || "?", p.variant || ""].filter(Boolean).join("/");
}

export function selectPlatformManifest(index, target = OCI_TARGET_PLATFORM) {
    const list = index && Array.isArray(index.manifests) ? index.manifests : [];
    const matches = list.filter((m) => m && m.platform && m.platform.os === target.os && m.platform.architecture === target.architecture);
    if (!matches.length) {
        const available = list.map((m) => platformLabel(m && m.platform)).filter((x) => x !== "unknown");
        throw ociError(
            "unsupported_platform",
            "Image has no " + platformLabel(target) + " manifest" +
                (available.length ? " (available: " + available.join(", ") + ")" : "") +
                "; the in-browser VM only runs linux/arm64 images"
        );
    }
    const preferred = matches.find((m) => !m.platform.variant || m.platform.variant === target.variant) || matches[0];
    if (!preferred.digest || !DIGEST_RE.test(preferred.digest))
        throw ociError("invalid_manifest", "Selected platform manifest has no valid digest");
    return {
        digest: preferred.digest,
        mediaType: preferred.mediaType || "",
        platform: {
            os: preferred.platform.os,
            architecture: preferred.platform.architecture,
            variant: preferred.platform.variant || "",
        },
    };
}

async function downloadBlob(parsed, descriptor, token, opts) {
    const fetchImpl = resolveFetch(opts);
    const relay = ociRelayBase(opts);
    const digest = descriptor.digest;
    if (!DIGEST_RE.test(digest || ""))
        throw ociError("invalid_manifest", "Layer descriptor has an invalid digest");
    const url = relay
        ? ociRelayUrl(relay, "/blob", parsed, { repo: parsed.repository, digest })
        : registryUrl(parsed, "blobs/" + encodeURIComponent(digest));
    let res;
    try {
        res = await fetchImpl(url, {
            headers: { authorization: "Bearer " + token },
            cache: "no-store",
        });
    }
    catch (e) {
        const detail = e && e.message ? e.message : String(e);
        throw ociError("network_error", relay ? parsed.registry + " blob download failed for " + digest + ": " + detail : corsHint(parsed, detail));
    }
    if (!res.ok) throw ociError("registry_error", parsed.registry + " blob request failed for " + digest + " (" + res.status + ")");
    const expectedSize = descriptor.size != null ? Number(descriptor.size) : Number(res.headers && res.headers.get ? res.headers.get("content-length") : 0) || 0;
    const chunks = [];
    let loaded = 0;
    if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.length) continue;
            chunks.push(value);
            loaded += value.length;
            if (typeof opts?.onProgress === "function") {
                try {
                    opts.onProgress({
                        phase: "layer-download",
                        digest,
                        loaded,
                        total: expectedSize || null,
                    });
                }
                catch { /* progress listeners must not break pulls */ }
            }
        }
    }
    else {
        const buf = new Uint8Array(await res.arrayBuffer());
        chunks.push(buf);
        loaded = buf.length;
    }
    let bytes;
    if (chunks.length === 1) bytes = chunks[0] instanceof Uint8Array ? chunks[0] : new Uint8Array(chunks[0]);
    else {
        bytes = new Uint8Array(loaded);
        let offset = 0;
        for (const c of chunks) {
            bytes.set(c, offset);
            offset += c.length;
        }
    }
    const actual = "sha256:" + (await sha256Hex(bytes));
    if (actual !== digest)
        throw ociError("digest_mismatch", "Downloaded blob digest mismatch: expected " + digest + ", got " + actual);
    return bytes;
}

async function loadBlobCached(parsed, descriptor, token, opts, required) {
    const storage = opts && opts.storage;
    const digest = descriptor.digest;
    if (storage && typeof storage.getBlob === "function") {
        try {
            const cached = await storage.getBlob(digest);
            if (cached) {
                const bytes = cached instanceof Uint8Array ? cached : new Uint8Array(cached);
                const actual = "sha256:" + (await sha256Hex(bytes));
                if (actual === digest) return bytes;
            }
        }
        catch { /* cache read failures fall back to download */ }
    }
    if (required)
        throw ociError("layer_missing", "Cached image is missing layer " + digest + "; re-pull the image");
    const bytes = await downloadBlob(parsed, descriptor, token, opts);
    if (storage && typeof storage.putBlob === "function") {
        try { await storage.putBlob(digest, bytes); }
        catch { /* cache write is best-effort; the pod can still run */ }
    }
    return bytes;
}

function normalizeConfig(config) {
    const c = config || {};
    return {
        architecture: c.architecture || "",
        os: c.os || "",
        variant: c.variant || "",
        env: Array.isArray(c.config && c.config.Env) ? c.config.Env.map(String) : (Array.isArray(c.Env) ? c.Env.map(String) : []),
        entrypoint: Array.isArray(c.config && c.config.Entrypoint)
            ? c.config.Entrypoint.map(String)
            : (Array.isArray(c.Entrypoint) ? c.Entrypoint.map(String) : null),
        cmd: Array.isArray(c.config && c.config.Cmd)
            ? c.config.Cmd.map(String)
            : (Array.isArray(c.Cmd) ? c.Cmd.map(String) : null),
        workingDir: (c.config && c.config.WorkingDir) || c.WorkingDir || "",
        user: (c.config && c.config.User) || c.User || "",
        exposedPorts: (c.config && c.config.ExposedPorts) || c.ExposedPorts || {},
        volumes: (c.config && c.config.Volumes) || c.Volumes || {},
        labels: (c.config && c.config.Labels) || c.Labels || {},
    };
}

function isZstdLayer(descriptor) {
    return typeof descriptor.mediaType === "string" && /zstd/i.test(descriptor.mediaType);
}

function cacheRecordComplete(rec) {
    return !!(rec && typeof rec === "object" && rec.platform && rec.platform.architecture === OCI_TARGET_PLATFORM.architecture && Array.isArray(rec.layers) && rec.layers.length > 0 && rec.config);
}

/** Resolve and pull a Docker Hub image into the provided storage cache.
 * `storage` is optional; without it bytes stay in memory for this call. */
export async function pullImage(input, opts = {}) {
    const parsed = typeof input === "object" && input && input.repository ? input : parseDockerRef(input);
    const storage = opts.storage || null;
    if (!opts.force && cacheRecordComplete(opts.cached) && parsed.canonical === opts.cached.ref) {
        return { ...opts.cached, cached: true };
    }
    if (!opts.force && storage && typeof storage.getImage === "function") {
        try {
            const rec = await storage.getImage(parsed.canonical);
            if (cacheRecordComplete(rec) && rec.ref === parsed.canonical) {
                if (!rec.digest || !parsed.digest || rec.digest === parsed.digest)
                    return { ...rec, cached: true };
            }
        }
        catch { /* re-pull if metadata cannot be read */ }
    }
    const progress = typeof opts.onProgress === "function" ? opts.onProgress : () => { };
    progress({ phase: "token", ref: parsed.canonical });
    const token = opts.token || await fetchToken(parsed, opts);
    progress({ phase: "manifest", ref: parsed.canonical, reference: parsed.reference });
    let fetched = await fetchManifestBytes(parsed, parsed.reference, token, opts);
    if (parsed.digest && fetched.digest !== parsed.digest) {
        // Digest references must resolve to exactly that manifest. Some
        // registries return the digest of a child index; verify the bytes too.
        throw ociError("digest_mismatch", "Manifest digest mismatch: requested " + parsed.digest + ", got " + fetched.digest);
    }
    let manifest = parseJsonBytes(fetched.bytes, "OCI manifest");
    let platform = null;
    let manifestDigest = fetched.digest;
    if (isIndexManifest(manifest)) {
        const selected = selectPlatformManifest(manifest, opts.platform || OCI_TARGET_PLATFORM);
        platform = selected.platform;
        progress({ phase: "manifest", ref: parsed.canonical, reference: selected.digest, platform: platformLabel(platform) });
        fetched = await fetchManifestBytes(parsed, selected.digest, token, opts);
        if (fetched.digest !== selected.digest) {
            const actual = await sha256Hex(fetched.bytes);
            if ("sha256:" + actual !== selected.digest)
                throw ociError("digest_mismatch", "Platform manifest digest mismatch: expected " + selected.digest + ", got sha256:" + actual);
        }
        manifestDigest = selected.digest;
        manifest = parseJsonBytes(fetched.bytes, "OCI image manifest");
        if (isIndexManifest(manifest))
            throw ociError("invalid_manifest", "Nested OCI image index is not supported");
    }
    else {
        platform = opts.platform || OCI_TARGET_PLATFORM;
    }
    if (!manifest || typeof manifest !== "object")
        throw ociError("invalid_manifest", "OCI image manifest is not an object");
    if (!manifest.config || !manifest.config.digest || !DIGEST_RE.test(manifest.config.digest))
        throw ociError("invalid_manifest", "OCI image manifest has no config digest");
    if (!Array.isArray(manifest.layers) || !manifest.layers.length)
        throw ociError("invalid_manifest", "OCI image manifest has no layers");
    for (const layer of manifest.layers) {
        if (!layer || !DIGEST_RE.test(layer.digest || ""))
            throw ociError("invalid_manifest", "OCI layer descriptor has an invalid digest");
        if (isZstdLayer(layer))
            throw ociError("unsupported_compression", "zstd-compressed OCI layers are not supported by this browser runtime (" + layer.mediaType + ")");
    }
    progress({ phase: "config", ref: parsed.canonical, digest: manifest.config.digest });
    const configBytes = await loadBlobCached(parsed, manifest.config, token, opts, false);
    const configJson = parseJsonBytes(configBytes, "OCI image config");
    const config = normalizeConfig(configJson);
    if (config.os && config.os !== "linux")
        throw ociError("unsupported_platform", 'Image OS "' + config.os + '" is not linux; the in-browser VM runs linux/arm64 only');
    if (config.architecture && config.architecture !== "arm64") {
        throw ociError(
            "unsupported_platform",
            'Image architecture "' + config.architecture + '" is not supported; the in-browser VM runs linux/arm64 (aarch64) userlands only. Use an arm64/multi-arch tag.'
        );
    }
    const layers = [];
    let totalSize = 0;
    for (let i = 0; i < manifest.layers.length; i++) {
        const layer = manifest.layers[i];
        progress({
            phase: "layer-start", ref: parsed.canonical, index: i, total: manifest.layers.length,
            digest: layer.digest, size: Number(layer.size) || 0,
        });
        const bytes = await loadBlobCached(parsed, layer, token, opts, !!opts.cacheOnly);
        layers.push({
            digest: layer.digest,
            size: bytes.length,
            mediaType: layer.mediaType || "",
            descriptorSize: Number(layer.size) || bytes.length,
        });
        totalSize += bytes.length;
        progress({
            phase: "layer-done", ref: parsed.canonical, index: i, total: manifest.layers.length,
            digest: layer.digest, loaded: bytes.length, size: bytes.length,
        });
    }
    const record = {
        ref: parsed.canonical,
        registry: parsed.registry,
        repository: parsed.repository,
        tag: parsed.tag,
        requestedDigest: parsed.digest || "",
        digest: manifestDigest,
        mediaType: manifest.mediaType || "",
        platform: {
            os: platform.os || "linux",
            architecture: platform.architecture || "arm64",
            variant: platform.variant || "",
        },
        config,
        layers,
        totalSize,
        pulledAt: Date.now(),
    };
    if (storage && typeof storage.putImage === "function") {
        try { await storage.putImage(parsed.canonical, record); }
        catch { /* metadata cache is best-effort */ }
    }
    progress({ phase: "done", ref: parsed.canonical, digest: manifestDigest, size: totalSize, layers: layers.length });
    return { ...record, cached: false };
}

/** Return a cached image record or pull it. */
export async function ensureImage(input, opts = {}) {
    const parsed = typeof input === "object" && input && input.repository ? input : parseDockerRef(input);
    return pullImage(parsed, { ...opts, force: false });
}

/* ============================================================
   Tar extraction with OCI whiteouts
   ============================================================ */
function parseTarNumber(field) {
    if (!field || !field.length) return 0;
    if (field[0] & 0x80) {
        // GNU base-256 (positive values)
        let value = field[0] & 0x7f;
        for (let i = 1; i < field.length; i++) value = value * 256 + field[i];
        return Number.isSafeInteger(value) ? value : 0;
    }
    let text = "";
    for (let i = 0; i < field.length; i++) {
        const b = field[i];
        if (b === 0 || b === 32) continue;
        text += String.fromCharCode(b);
    }
    text = text.trim();
    if (!text) return 0;
    const v = parseInt(text, 8);
    return Number.isFinite(v) ? v : 0;
}

function tarString(bytes, start, length) {
    let end = start + length;
    for (let i = start; i < end; i++) {
        if (bytes[i] === 0) {
            end = i;
            break;
        }
    }
    return new TextDecoder().decode(bytes.subarray(start, end));
}

function parsePax(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const decoder = new TextDecoder();
    const out = {};
    let i = 0;
    while (i < bytes.length) {
        let sp = -1;
        for (let j = i; j < bytes.length && j < i + 16; j++) {
            if (bytes[j] === 32) {
                sp = j;
                break;
            }
            if (bytes[j] < 48 || bytes[j] > 57)
                break;
        }
        if (sp < 0)
            break;
        const len = parseInt(decoder.decode(bytes.subarray(i, sp)), 10);
        if (!Number.isFinite(len) || len <= 0 || i + len > bytes.length)
            break;
        let rec = bytes.subarray(sp + 1, i + len);
        let end = rec.length;
        while (end > 0 && (rec[end - 1] === 10 || rec[end - 1] === 0))
            end--;
        rec = rec.subarray(0, end);
        const eq = rec.indexOf(61);
        if (eq > 0)
            out[decoder.decode(rec.subarray(0, eq))] = decoder.decode(rec.subarray(eq + 1));
        i += len;
    }
    return out;
}

function normalizeTarPath(input) {
    let p = String(input || "").replace(/\\/g, "/");
    while (p.startsWith("./")) p = p.slice(2);
    p = p.replace(/^\/+/, "").replace(/\/+/g, "/");
    while (p.endsWith("/")) p = p.slice(0, -1);
    if (!p || p === ".") return "";
    const parts = [];
    for (const part of p.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") return null;
        if (part.includes("\0")) return null;
        parts.push(part);
    }
    return parts.join("/");
}

function dirnamePosix(p) {
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
}

function basenamePosix(p) {
    const i = p.lastIndexOf("/");
    return i < 0 ? p : p.slice(i + 1);
}

function joinPosix(dir, name) {
    return dir ? dir + "/" + name : name;
}

function normalizeMode(mode, fallback) {
    const m = (Number(mode) || 0) & 0o7777;
    if (!m) return fallback;
    return m & 0o777;
}

function fsStatType(fs, path) {
    if (!path) return "dir";
    let st;
    try {
        st = typeof fs.stat === "function" ? fs.stat("/" + path) : null;
    }
    catch {
        st = undefined;
    }
    if (!st) return null;
    if (st.type === "dir" || st.type === "file" || st.type === "symlink") return st.type;
    if (typeof st.isDirectory === "function" && st.isDirectory()) return "dir";
    if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) return "symlink";
    if (typeof st.isFile === "function" && st.isFile()) return "file";
    return st.type || "unknown";
}

function fsRemove(fs, path) {
    if (!path || path === "." || typeof fs.rm !== "function") return false;
    try {
        fs.rm("/" + path, { recursive: true, force: true });
        return true;
    }
    catch {
        return false;
    }
}

function fsSetMode(fs, path, mode) {
    if (!path || mode == null) return;
    try {
        if (typeof fs.chmod === "function") fs.chmod("/" + path, mode);
        else if (typeof fs.setattr === "function") fs.setattr("/" + path, { mode });
    }
    catch { /* mode updates are best-effort on generic fs */ }
}

/** Create `path` directory by directory, replacing files/symlinks in the way
 * (like `mkdir -p` over a merged OCI layer). Works with MemoryFs and plain Fs
 * doubles (`stat` returning type/isDirectory or undefined when absent). */
function fsEnsureDir(fs, path, mode = 0o755) {
    const segs = String(path || "").split("/").filter(Boolean);
    let cur = "";
    for (const seg of segs) {
        cur = cur ? cur + "/" + seg : seg;
        const st = fsStatType(fs, cur);
        if (st === "dir") continue;
        if (st) fsRemove(fs, cur);
        try {
            fs.mkdirp("/" + cur, { mode });
        }
        catch {
            fsRemove(fs, cur);
            fs.mkdirp("/" + cur, { mode });
        }
    }
}

function fsWriteFile(fs, path, data, mode) {
    const parent = dirnamePosix(path);
    if (parent) fsEnsureDir(fs, parent, 0o755);
    const st = fsStatType(fs, path);
    if (st && st !== "file") fsRemove(fs, path);
    try {
        fs.writeFile("/" + path, data, { mode });
    }
    catch {
        fsRemove(fs, path);
        fs.writeFile("/" + path, data, { mode });
    }
    fsSetMode(fs, path, mode);
}

function fsListNames(fs, path) {
    const target = "/" + (path || "");
    try {
        if (typeof fs.list === "function") return fs.list(target).map(String);
        if (typeof fs.readdir === "function") {
            return fs.readdir(target)
                .map((e) => (typeof e === "string" ? e : e && e.name))
                .filter(Boolean)
                .map(String);
        }
    }
    catch { /* missing / not a directory */ }
    return null;
}

function fsWriteLink(fs, path, target) {
    const parent = dirnamePosix(path);
    if (parent) fsEnsureDir(fs, parent, 0o755);
    const st = fsStatType(fs, path);
    if (st) fsRemove(fs, path);
    if (typeof fs.writeLink !== "function") return false;
    try {
        fs.writeLink("/" + path, target);
        return true;
    }
    catch {
        fsRemove(fs, path);
        fs.writeLink("/" + path, target);
        return true;
    }
}

function tarChecksumValid(header) {
    const stored = parseTarNumber(header.subarray(148, 156));
    let sum = 0;
    let signed = 0;
    for (let i = 0; i < 512; i++) {
        const b = i >= 148 && i < 156 ? 32 : header[i];
        sum += b;
        signed += b >= 128 ? b - 256 : b;
    }
    return stored === sum || stored === signed;
}

function touchPath(touched, path) {
    let cur = path;
    while (cur) {
        touched.add(cur);
        cur = dirnamePosix(cur);
    }
}

function clearOpaqueDir(fs, dir, touched) {
    if (dir) fsEnsureDir(fs, dir, 0o755);
    const walk = (rel) => {
        const names = fsListNames(fs, rel);
        if (!names) return;
        for (const name of names) {
            const child = joinPosix(rel, name);
            const type = fsStatType(fs, child);
            if (type === "dir") {
                walk(child);
                if (!touched.has(child)) {
                    const remaining = fsListNames(fs, child);
                    if (remaining && remaining.length === 0) fsRemove(fs, child);
                }
            }
            else if (!touched.has(child)) {
                fsRemove(fs, child);
            }
        }
    };
    walk(dir);
}

/** Apply a decompressed tar stream to an fs-like target (unkernel MemoryFs
 * or a test double). Handles ustar prefix, GNU long names/links, pax extended
 * headers, symlinks, hardlinks and OCI whiteouts (`.wh.<name>` and
 * `.wh..wh..opq`). */
export function extractTar(tarBytes, fs, opts = {}) {
    const bytes = tarBytes instanceof Uint8Array ? tarBytes : new Uint8Array(tarBytes);
    if (!fs || typeof fs.writeFile !== "function" || typeof fs.mkdirp !== "function")
        throw new TypeError("extractTar: target fs must provide mkdirp() and writeFile()");
    const stats = { files: 0, dirs: 0, links: 0, hardlinks: 0, whiteouts: 0, ignored: 0, rejected: 0, bytes: 0 };
    const pendingHardlinks = [];
    const touched = new Set();
    const opaqueDirs = [];
    let off = 0;
    let gnuLongName = null;
    let gnuLongLink = null;
    let pax = null;
    let globalPax = {};
    let sawZeroBlock = false;
    const decoder = new TextDecoder();
    while (off + 512 <= bytes.length) {
        const header = bytes.subarray(off, off + 512);
        let allZero = true;
        for (let i = 0; i < 512; i++) {
            if (header[i] !== 0) {
                allZero = false;
                break;
            }
        }
        if (allZero) {
            sawZeroBlock = true;
            break;
        }
        if (!tarChecksumValid(header))
            throw ociError("invalid_tar", "Bad tar header checksum at offset " + off);
        const nameField = tarString(header, 0, 100);
        const modeField = header.subarray(100, 108);
        const sizeField = header.subarray(124, 136);
        const typeByte = header[156];
        const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
        const linkField = tarString(header, 157, 100);
        const prefix = tarString(header, 345, 155);
        const headerSize = parseTarNumber(sizeField);
        const mode = parseTarNumber(modeField);
        if (!Number.isFinite(headerSize) || headerSize < 0)
            throw ociError("invalid_tar", "Negative tar entry size in layer");
        const isMeta = type === "L" || type === "K" || type === "x" || type === "g";
        let size = headerSize;
        if (!isMeta) {
            const paxSize = pax && pax.size != null ? parseInt(pax.size, 10) : NaN;
            const globalSize = globalPax.size != null ? parseInt(globalPax.size, 10) : NaN;
            if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
            else if (Number.isFinite(globalSize) && globalSize >= 0) size = globalSize;
        }
        const dataStart = off + 512;
        if (dataStart + size > bytes.length)
            throw ociError("invalid_tar", "Truncated tar layer: entry extends past end of buffer");
        const data = bytes.subarray(dataStart, dataStart + size);
        off = dataStart + Math.ceil(size / 512) * 512;
        if (type === "L") {
            gnuLongName = decoder.decode(data).replace(/\0.*$/s, "");
            continue;
        }
        if (type === "K") {
            gnuLongLink = decoder.decode(data).replace(/\0.*$/s, "");
            continue;
        }
        if (type === "x") {
            pax = { ...(pax || {}), ...parsePax(data) };
            continue;
        }
        if (type === "g") {
            globalPax = { ...globalPax, ...parsePax(data) };
            continue;
        }
        const ex = pax || {};
        const rawName = prefix ? prefix + "/" + nameField : nameField;
        let entryName = rawName;
        if (globalPax.path) entryName = globalPax.path;
        if (gnuLongName != null) {
            entryName = gnuLongName;
            gnuLongName = null;
        }
        if (ex.path) entryName = ex.path;
        let linkname = linkField;
        if (globalPax.linkpath) linkname = globalPax.linkpath;
        if (gnuLongLink != null) {
            linkname = gnuLongLink;
            gnuLongLink = null;
        }
        if (ex.linkpath) linkname = ex.linkpath;
        pax = null;
        const path = normalizeTarPath(entryName);
        if (path == null) {
            stats.rejected++;
            stats.ignored++;
            continue;
        }
        if (!path) {
            stats.ignored++;
            continue;
        }
        const base = basenamePosix(path);
        const dir = dirnamePosix(path);
        if (base.startsWith(".wh.")) {
            if (base === ".wh..wh..opq") {
                if (dir) fsEnsureDir(fs, dir, 0o755);
                if (!opaqueDirs.includes(dir)) opaqueDirs.push(dir);
                stats.whiteouts++;
            }
            else {
                const targetName = base.slice(4);
                if (targetName) {
                    const target = joinPosix(dir, targetName);
                    fsRemove(fs, target);
                    touched.delete(target);
                    stats.whiteouts++;
                }
            }
            continue;
        }
        if (type === "5") {
            fsEnsureDir(fs, path, normalizeMode(mode, 0o755));
            fsSetMode(fs, path, normalizeMode(mode, 0o755));
            touchPath(touched, path);
            stats.dirs++;
        }
        else if (type === "2") {
            const target = linkname || "";
            if (!target) {
                stats.ignored++;
                continue;
            }
            if (!fsWriteLink(fs, path, target)) {
                stats.ignored++;
                continue;
            }
            touchPath(touched, path);
            stats.links++;
        }
        else if (type === "1") {
            const target = normalizeTarPath(linkname || "");
            if (target == null || !target) {
                stats.rejected++;
                stats.ignored++;
                continue;
            }
            let linked = false;
            if (fsStatType(fs, target) === "file" && typeof fs.readFile === "function") {
                try {
                    const content = fs.readFile("/" + target);
                    fsWriteFile(fs, path, content, normalizeMode(mode, 0o644));
                    touchPath(touched, path);
                    stats.hardlinks++;
                    linked = true;
                }
                catch {
                    linked = false;
                }
            }
            if (!linked) pendingHardlinks.push({ path, target, mode });
        }
        else if (type === "0" || type === "7") {
            fsWriteFile(fs, path, data, normalizeMode(mode, 0o644));
            touchPath(touched, path);
            stats.files++;
            stats.bytes += data.length;
        }
        else if (type === "3" || type === "4" || type === "6") {
            // Device nodes and FIFOs are not materialized in the unprivileged
            // VM userland; devtmpfs/proc supply the devices containers use.
            stats.ignored++;
        }
        else {
            stats.ignored++;
        }
        if (typeof opts.onEntry === "function") {
            try { opts.onEntry({ path, type, size }); } catch { /* ignore */ }
        }
    }
    // Resolve hardlinks that pointed at files appearing later in the same layer.
    let progress = true;
    while (pendingHardlinks.length && progress) {
        progress = false;
        for (let i = 0; i < pendingHardlinks.length;) {
            const hl = pendingHardlinks[i];
            if (fsStatType(fs, hl.target) !== "file" || typeof fs.readFile !== "function") {
                i++;
                continue;
            }
            try {
                const content = fs.readFile("/" + hl.target);
                fsWriteFile(fs, hl.path, content, normalizeMode(hl.mode, 0o644));
                touchPath(touched, hl.path);
                stats.hardlinks++;
                pendingHardlinks.splice(i, 1);
                progress = true;
            }
            catch {
                i++;
            }
        }
    }
    if (pendingHardlinks.length) {
        stats.ignored += pendingHardlinks.length;
        if (opts.strictHardlinks)
            throw ociError("invalid_tar", "Tar hardlink targets missing: " + pendingHardlinks.map((h) => h.target).join(", "));
    }
    // Opaque directory whiteouts hide lower layers while keeping entries
    // created by this same layer. Apply after all entries so tar order inside
    // the layer does not matter.
    for (const dir of opaqueDirs) clearOpaqueDir(fs, dir, touched);
    if (!sawZeroBlock) {
        // Some layer builders omit the trailing zero blocks; tolerate it as
        // long as at least one valid entry was parsed.
    }
    return stats;
}

/** Unpack one compressed OCI layer into fs. */
export async function unpackLayer(bytes, fs, opts = {}) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (startsWith(input, ZSTD_MAGIC))
        throw ociError("unsupported_compression", "zstd-compressed OCI layers are not supported");
    const tar = startsWith(input, GZIP_MAGIC) ? await gunzipLayer(input) : input;
    return extractTar(tar, fs, opts);
}

/** Materialize all layers of a pulled image record into fs, in order. */
export async function extractRootfs(record, fs, opts = {}) {
    if (!record || !Array.isArray(record.layers) || !record.layers.length)
        throw ociError("invalid_image", "Image record has no layers");
    const storage = opts.storage || null;
    const totals = { layers: 0, files: 0, dirs: 0, links: 0, hardlinks: 0, whiteouts: 0, ignored: 0, rejected: 0, bytes: 0 };
    for (let i = 0; i < record.layers.length; i++) {
        const layer = record.layers[i];
        let bytes = null;
        if (storage && typeof storage.getBlob === "function") {
            try {
                const stored = await storage.getBlob(layer.digest);
                if (stored) bytes = stored instanceof Uint8Array ? stored : new Uint8Array(stored);
            }
            catch { /* fall through */ }
        }
        if (!bytes) bytes = opts.inlineBlobs && opts.inlineBlobs.get ? opts.inlineBlobs.get(layer.digest) : null;
        if (!bytes)
            throw ociError("layer_missing", "Image layer " + layer.digest + " is not in the local cache; re-pull " + record.ref);
        if (opts.verify !== false) {
            const actual = "sha256:" + (await sha256Hex(bytes));
            if (actual !== layer.digest)
                throw ociError("digest_mismatch", "Cached layer " + layer.digest + " is corrupt (digest " + actual + ")");
        }
        if (typeof opts.onProgress === "function") {
            try { opts.onProgress({ phase: "extract", index: i, total: record.layers.length, digest: layer.digest }); }
            catch { /* ignore */ }
        }
        const stats = await unpackLayer(bytes, fs, opts);
        for (const k of Object.keys(totals)) {
            if (k === "layers") continue;
            if (typeof stats[k] === "number") totals[k] += stats[k];
        }
        totals.layers++;
    }
    return totals;
}

/** Write the runtime directories and minimal /etc files a container expects. */
export function prepareRootfs(fs, opts = {}) {
    for (const [dir, mode] of [
        ["/proc", 0o555], ["/sys", 0o555], ["/dev", 0o755], ["/tmp", 0o1777],
        ["/run", 0o755], ["/dev/shm", 0o1777], ["/var/tmp", 0o1777],
        ["/etc", 0o755], ["/root", 0o700], ["/home", 0o755], ["/mnt", 0o755],
    ]) {
        try { fs.mkdirp(dir, { mode }); } catch { /* existing path */ }
    }
    try {
        const resolv = opts.resolvConf || "nameserver 10.0.2.3\n";
        if (typeof fs.readFile !== "function" || !safeHasFile(fs, "/etc/resolv.conf"))
            fs.writeFile("/etc/resolv.conf", resolv, { mode: 0o644 });
    }
    catch { /* image may have a read-only/special resolv path */ }
    try {
        if (typeof fs.readFile !== "function" || !safeHasFile(fs, "/etc/hosts"))
            fs.writeFile("/etc/hosts", "127.0.0.1 localhost\n::1 localhost\n", { mode: 0o644 });
    }
    catch { /* ignore */ }
}

function safeHasFile(fs, path) {
    try {
        fs.readFile(path);
        return true;
    }
    catch {
        return false;
    }
}

/** Materialize PersistentVolumeClaim files under their container mount paths. */
export function applyVolumeFiles(fs, dep, { volList } = {}) {
    if (!dep || !Array.isArray(dep.mounts) || !dep.mounts.length || typeof volList !== "function") return 0;
    let count = 0;
    for (const m of dep.mounts) {
        const claim = m.claim || m.name;
        if (!claim) continue;
        let mountPath = String(m.mountPath || "/" + claim).replace(/\/+$/, "") || "/";
        if (!mountPath.startsWith("/")) mountPath = "/" + mountPath;
        let files = [];
        try { files = volList(dep.ns, claim) || []; } catch { files = []; }
        for (const f of files) {
            if (!f || !f.path) continue;
            const rel = String(f.path).replace(/^\/+/, "");
            if (!rel) continue;
            const target = mountPath === "/" ? "/" + rel : mountPath + "/" + rel;
            const parent = dirnamePosix(target.slice(1));
            if (parent) { try { fs.mkdirp("/" + parent, { mode: 0o755 }); } catch { /* ignore */ } }
            try {
                fs.writeFile(target, String(f.content ?? ""), { mode: 0o644 });
                count++;
            }
            catch { /* ignore individual file errors */ }
        }
    }
    return count;
}

/* ============================================================
   Container configuration -> argv/env
   ============================================================ */
function parseEnvArray(list) {
    const env = {};
    for (const item of list || []) {
        const s = String(item);
        const i = s.indexOf("=");
        if (i > 0) env[s.slice(0, i)] = s.slice(i + 1);
    }
    return env;
}

/** Resolve image Entrypoint/Cmd and deployment command/args/env overrides. */
export function resolveContainerCommand(config, opts = {}) {
    const imageEntry = Array.isArray(config && config.entrypoint) ? config.entrypoint.slice() : [];
    const imageCmd = Array.isArray(config && config.cmd) ? config.cmd.slice() : [];
    const overrideEntry = Array.isArray(opts.entrypoint) && opts.entrypoint.length ? opts.entrypoint.slice() : null;
    const overrideArgs = Array.isArray(opts.args) && opts.args.length ? opts.args.slice() : null;
    const entry = overrideEntry || imageEntry;
    const args = overrideArgs || imageCmd;
    const argv = [...entry, ...args];
    if (!argv.length)
        throw ociError("no_command", 'Image has no Entrypoint or Cmd; provide container.command/args for ' + (opts.image || "the image"));
    const env = parseEnvArray(config && config.env);
    const merged = { ...env, ...(opts.env || {}) };
    for (const [k, v] of Object.entries(merged)) {
        if (v == null) delete merged[k];
        else merged[k] = String(v);
    }
    if (!merged.PATH) merged.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    if (!merged.HOME) merged.HOME = "/root";
    const workingDir = String(opts.workingDir || (config && config.workingDir) || "/").trim() || "/";
    return { argv: argv.map(String), env: merged, workingDir: workingDir.startsWith("/") ? workingDir : "/" + workingDir };
}

/** Tolerant shell-style split for optional command/args text inputs. */
export function splitArgList(text) {
    const s = String(text == null ? "" : text).trim();
    if (!s) return [];
    const out = [];
    let cur = "";
    let quote = "";
    let has = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
            if (ch === quote) { quote = ""; continue; }
            if (ch === "\\" && quote === '"' && i + 1 < s.length) { cur += s[++i]; continue; }
            cur += ch;
            has = true;
        }
        else if (ch === "'" || ch === '"') {
            quote = ch;
            has = true;
        }
        else if (ch === "\\" && i + 1 < s.length) {
            cur += s[++i];
            has = true;
        }
        else if (/\s/.test(ch)) {
            if (has) { out.push(cur); cur = ""; has = false; }
        }
        else {
            cur += ch;
            has = true;
        }
    }
    if (has) out.push(cur);
    return out;
}

export function imageSummary(record) {
    const cfg = (record && record.config) || {};
    return {
        ref: record.ref,
        digest: record.digest,
        platform: record.platform,
        layers: (record.layers || []).length,
        totalSize: record.totalSize || 0,
        entrypoint: cfg.entrypoint || [],
        cmd: cfg.cmd || [],
        workingDir: cfg.workingDir || "/",
    };
}
