import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

const root = resolve(process.argv[2] || new URL("../../", import.meta.url).pathname);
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

const base = (process.env.VITE_BASE || "/").replace(/\/?$/, "/");
const basePrefix = base.replace(/\/$/, "");

function stripBase(pathname) {
  if (!basePrefix || basePrefix === "/") return pathname;
  if (pathname === basePrefix) return "/";
  if (pathname.startsWith(basePrefix + "/")) return pathname.slice(basePrefix.length) || "/";
  return null;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const routePath = stripBase(decodeURIComponent(url.pathname));
    if (routePath == null) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    let rel = routePath;
    if (rel === "/") rel = "/index.html";
    const rootNorm = normalize(root).replace(/[\\/]+$/, "");
    const file = normalize(join(rootNorm, rel));
    if (file !== rootNorm && !file.startsWith(rootNorm + sep)) {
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
