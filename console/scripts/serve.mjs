import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { extname, join, normalize } from "node:path";

const root = process.argv[2] || new URL("../../", import.meta.url).pathname;
const port = Number(process.argv[3] || 8099);
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};
const SPA_PREFIXES = ["/home", "/vision", "/chats", "/contacts", "/apps", "/devices", "/studio", "/wallet", "/cluster", "/settings"];
function isSpaRoute(pathname) {
  return SPA_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + "/"));
}

/* Stateless OCI registry proxy for local development, mirroring
 * worker.js /api/oci/*. Supports docker.io, ghcr.io and quay.io via the
 * allowlisted `registry` query parameter. Redirects are followed manually so
 * credentials are dropped when registries send blob downloads to pre-signed
 * storage URLs. */
const OCI_REGISTRIES = {
  "docker.io": { id: "docker.io", authUrl: "https://auth.docker.io/token", registryUrl: "https://registry-1.docker.io", service: "registry.docker.io" },
  "ghcr.io": { id: "ghcr.io", authUrl: "https://ghcr.io/token", registryUrl: "https://ghcr.io", service: "ghcr.io" },
  "quay.io": { id: "quay.io", authUrl: "https://quay.io/v2/auth", registryUrl: "https://quay.io", service: "quay.io" },
};
function ociRegistryFor(url) {
  const id = String(url.searchParams.get("registry") || "docker.io").toLowerCase();
  if (id === "index.docker.io" || id === "registry-1.docker.io") return OCI_REGISTRIES["docker.io"];
  return OCI_REGISTRIES[id] || null;
}
const OCI_REPO_SEGMENT = "[a-z0-9]+(?:[._-][a-z0-9]+)*";
const OCI_REPO_RE = new RegExp("^" + OCI_REPO_SEGMENT + "(?:/" + OCI_REPO_SEGMENT + "){0,7}$");
const OCI_REF_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|sha256:[a-f0-9]{64})$/;
const OCI_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const OCI_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

async function ociFetchFollowing(url, init, maxRedirects = 5) {
  let current = url;
  let requestInit = { ...init };
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(current, { ...requestInit, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return res;
    const next = new URL(location, current);
    if (next.protocol !== "https:" && next.protocol !== "http:")
      throw new Error("registry redirect used an unsupported protocol");
    if (next.origin !== new URL(current).origin) {
      const headers = new Headers(requestInit.headers || {});
      headers.delete("authorization");
      requestInit = { ...requestInit, headers, redirect: "follow" };
    }
    try { await res.body?.cancel(); } catch { /* ignore */ }
    current = next.href;
  }
  throw new Error("too many registry redirects");
}

async function handleOci(req, res, url) {
  const sendJson = (status, obj) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(obj));
  };
  if (req.method !== "GET" && req.method !== "HEAD")
    return sendJson(405, { ok: false, error: "method_not_allowed", message: "OCI proxy is read-only" });
  if (url.pathname === "/api/oci/health")
    return sendJson(200, { ok: true, registry: "docker.io", registries: Object.keys(OCI_REGISTRIES), platform: "linux/arm64" });
  const reg = ociRegistryFor(url);
  if (!reg)
    return sendJson(400, { ok: false, error: "invalid_registry", message: "registry must be one of: " + Object.keys(OCI_REGISTRIES).join(", ") });
  const repo = String(url.searchParams.get("repo") || "");
  if (!repo || repo.length > 255 || !OCI_REPO_RE.test(repo))
    return sendJson(400, { ok: false, error: "invalid_repo", message: "repo must be a registry repository such as library/alpine" });
  try {
    if (url.pathname === "/api/oci/token") {
      const upstream = await fetch(reg.authUrl + "?service=" + encodeURIComponent(reg.service) + "&scope=" + encodeURIComponent("repository:" + repo + ":pull"));
      const body = await upstream.text();
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    if (url.pathname === "/api/oci/manifest") {
      const ref = String(url.searchParams.get("ref") || "");
      if (!OCI_REF_RE.test(ref) || (ref.startsWith("sha256:") && !OCI_DIGEST_RE.test(ref)))
        return sendJson(400, { ok: false, error: "invalid_reference", message: "manifest reference must be a tag or sha256 digest" });
      const headers = { accept: req.headers.accept || OCI_MANIFEST_ACCEPT };
      if (req.headers.authorization) headers.authorization = req.headers.authorization;
      const upstream = await ociFetchFollowing(reg.registryUrl + "/v2/" + repo + "/manifests/" + encodeURIComponent(ref), { method: req.method, headers });
      const out = { "cache-control": "no-store" };
      for (const name of ["content-type", "docker-content-digest", "etag", "content-length"]) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      if (!upstream.ok) out["content-type"] = "application/json; charset=utf-8";
      res.writeHead(upstream.status, out);
      if (req.method === "HEAD" || !upstream.body) return res.end();
      return Readable.fromWeb(upstream.body).pipe(res);
    }
    if (url.pathname === "/api/oci/blob") {
      const digest = String(url.searchParams.get("digest") || "");
      if (!OCI_DIGEST_RE.test(digest))
        return sendJson(400, { ok: false, error: "invalid_digest", message: "blob digest must be sha256:<64 lowercase hex>" });
      const headers = {};
      if (req.headers.authorization) headers.authorization = req.headers.authorization;
      if (req.headers.range) headers.range = req.headers.range;
      const upstream = await ociFetchFollowing(reg.registryUrl + "/v2/" + repo + "/blobs/" + digest, { method: req.method, headers });
      const out = { "cache-control": "public, max-age=31536000, immutable" };
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "docker-content-digest"]) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      res.writeHead(upstream.status, out);
      if (req.method === "HEAD" || !upstream.body) return res.end();
      return Readable.fromWeb(upstream.body).pipe(res);
    }
    return sendJson(404, { ok: false, error: "not_found", message: "Unknown OCI proxy endpoint" });
  }
  catch (err) {
    return sendJson(502, { ok: false, error: "registry_unreachable", message: (err && err.message) || reg.id + " is unreachable" });
  }
}

const EGRESS_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const EGRESS_PORTS = new Set([80, 443, 8080, 8443]);
const EGRESS_RESPONSE_HEADERS = ["content-type", "cache-control", "etag", "last-modified", "content-range", "accept-ranges"];
const EGRESS_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, range, x-lenslite-egress-host, x-lenslite-egress-ip, x-requested-with",
  "access-control-expose-headers": "content-type, content-length, content-range, etag, x-lenslite-egress",
};
function egressBlockedHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localdomain")) return true;
  if (h === "metadata" || h === "metadata.google.internal") return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) {
    if (h.includes(":")) return true;
    const [a, b] = h.split(".").map(Number);
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
  }
  return false;
}
function egressAllowedByEnv(host) {
  const raw = process.env.EGRESS_ALLOWED_HOSTS ? String(process.env.EGRESS_ALLOWED_HOSTS).trim() : "";
  if (!raw || raw === "*") return true;
  const h = String(host || "").toLowerCase();
  return raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).some((rule) => {
    if (rule.startsWith("*.")) return h.endsWith(rule.slice(1));
    if (rule.startsWith(".")) return h === rule.slice(1) || h.endsWith(rule);
    return h === rule;
  });
}
async function handleEgress(req, res, url) {
  if (req.method === "OPTIONS") { res.writeHead(204, EGRESS_CORS).end(); return; }
  const sendJson = (status, obj) => { res.writeHead(status, { ...EGRESS_CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(obj)); };
  if (!EGRESS_METHODS.has(req.method)) return sendJson(405, { ok: false, error: "method_not_allowed" });
  let target;
  try { target = new URL(String(url.searchParams.get("url") || req.headers["x-lenslite-egress-url"] || "")); }
  catch { return sendJson(400, { ok: false, error: "invalid_url", message: "url query parameter is required" }); }
  if (target.protocol !== "https:" && target.protocol !== "http:") return sendJson(400, { ok: false, error: "unsupported_scheme", message: "only http(s) egress is allowed" });
  if (target.username || target.password) return sendJson(400, { ok: false, error: "credentials_in_url", message: "credentials in egress URLs are not allowed" });
  const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
  if (!EGRESS_PORTS.has(port)) return sendJson(403, { ok: false, error: "blocked_port", message: "egress port is not allowed" });
  if (egressBlockedHost(target.hostname) || !egressAllowedByEnv(target.hostname)) return sendJson(403, { ok: false, error: "blocked_host", message: "egress destination is blocked" });
  const headers = {};
  for (const name of ["accept", "content-type", "range", "if-none-match", "if-modified-since", "x-lenslite-egress-ip"]) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  let body;
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) return sendJson(413, { ok: false, error: "body_too_large", message: "egress request body exceeds 2 MiB" });
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  }
  let current = target;
  let method = req.method;
  let currentHeaders = { ...headers };
  for (let i = 0; i <= 5; i++) {
    let upstream;
    try { upstream = await fetch(current, { method, headers: currentHeaders, body, redirect: "manual" }); }
    catch (err) { return sendJson(502, { ok: false, error: "egress_fetch_failed", message: (err && err.message) || "upstream fetch failed" }); }
    const location = upstream.headers.get("location");
    if (upstream.status >= 300 && upstream.status < 400 && location) {
      const next = new URL(location, current);
      const nextPort = Number(next.port) || (next.protocol === "https:" ? 443 : 80);
      if ((next.protocol !== "https:" && next.protocol !== "http:") || !EGRESS_PORTS.has(nextPort) || egressBlockedHost(next.hostname) || !egressAllowedByEnv(next.hostname))
        return sendJson(502, { ok: false, error: "bad_redirect", message: "redirect target is not allowed" });
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      if (next.origin !== current.origin) delete currentHeaders.authorization;
      if ([301, 302, 303].includes(upstream.status) && method !== "GET" && method !== "HEAD") { method = "GET"; body = undefined; }
      current = next;
      continue;
    }
    const out = { ...EGRESS_CORS, "cache-control": "no-store", "x-lenslite-egress": "relay" };
    for (const name of EGRESS_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) out[name] = value;
    }
    const len = upstream.headers.get("content-length");
    if (len && !upstream.headers.get("content-encoding")) out["content-length"] = len;
    res.writeHead(upstream.status, out);
    if (req.method === "HEAD" || !upstream.body) { res.end(); return; }
    Readable.fromWeb(upstream.body).pipe(res);
    return;
  }
  return sendJson(502, { ok: false, error: "too_many_redirects", message: "egress redirect limit exceeded" });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/oci" || url.pathname.startsWith("/api/oci/")) {
      await handleOci(req, res, url);
      return;
    }
    if (url.pathname === "/api/egress") {
      await handleEgress(req, res, url);
      return;
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    let file = normalize(join(root, rel));
    if (!file.startsWith(normalize(root))) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let servedFile = file;
    try {
      await readFile(file);
    }
    catch (err) {
      if ((req.method === "GET" || req.method === "HEAD") && !extname(rel) && (isSpaRoute(rel) || (req.headers.accept || "").includes("text/html"))) {
        servedFile = join(root, "index.html");
      }
      else {
        throw err;
      }
    }
    const data = await readFile(servedFile);
    res.writeHead(200, {
      "content-type": types[extname(servedFile)] || "application/octet-stream",
      "cache-control": "no-store",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cross-origin-resource-policy": "cross-origin",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  }
});
server.listen(port, "127.0.0.1", () => console.log(`[serve] static host on http://127.0.0.1:${port}/ (root ${root}) — COOP: same-origin + COEP: require-corp enabled for browser-native WASI/Web VMs`));
