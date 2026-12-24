import { now, stamp, rand, randInt, pick, sleep, envOf, imageOf, imageRef, } from "./core";
import { S, deploymentById, endpointsFor, normalizeVolPath, volGet, volWrite, volRemove, vfsWrite, vfsDelete, volFilesSnapshot, vfsSnapshot } from "./store";
import { handleMeshDnsRequest } from "./mesh-dns";
import workerSrc from "./wc/browser-worker.js?raw";
import { resolveGatewayRequest } from "./gateway";
/* ============================================================
   Service preview responses (static-site reads mounted volumes)
   ============================================================ */
const MOCK_CSS = "body{margin:0;font:14px/1.6 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;color:#1f2430;background:#f6f7f9}" +
    ".wrap{max-width:720px;margin:0 auto;padding:48px 24px 70px}.eyebrow{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#6b7280;font-weight:600}" +
    "h1{font-size:32px;line-height:1.15;letter-spacing:-.02em;margin:8px 0 12px}p{color:#4b5563;margin:0 0 12px}" +
    ".card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:18px;margin-top:16px}" +
    "table{width:100%;border-collapse:collapse;font-size:12px}td{padding:5px 0;border-top:1px solid #f0f1f4;vertical-align:top}td:first-child{color:#6b7280;width:42%}" +
    "code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;white-space:pre-wrap}" +
    ".pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;background:#ecfdf5;color:#047857;padding:3px 9px;font-size:11.5px;font-weight:600}" +
    ".dot{width:6px;height:6px;border-radius:99px;background:#10b981}.hero{background:linear-gradient(135deg,#1e293b,#0f172a);color:#fff;border-radius:16px;padding:30px;margin-bottom:16px}" +
    ".hero h1{color:#fff;margin-top:6px}.hero p{color:#cbd5e1}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:14px}" +
    ".tile{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px}.tile b{display:block;font-size:12.5px;margin-bottom:3px}.tile span{font-size:11.5px;color:#6b7280}" +
    ".pod{position:fixed;right:12px;bottom:10px;background:#111827;color:#9ca3af;font:10.5px ui-monospace,monospace;padding:4px 8px;border-radius:6px;opacity:.85}";
function escHtml(v) {
    return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function mockShell(title, body, pod) {
    return ('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
        escHtml(title) + "</title><style>" + MOCK_CSS + "</style></head><body><div class=\"wrap\">" + body + "</div>" +
        '<div class="pod">' + escHtml(pod.name) + " · " + escHtml(pod.ns) + "</div></body></html>");
}
function mockEnvTable(dep, pod) {
    const env = envOf(dep);
    return ("<table>" +
        Object.keys(env)
            .map((k) => "<tr><td><code>" + escHtml(k) + "</code></td><td><code>" + escHtml(env[k]) + "</code></td></tr>")
            .join("") +
        "</table>");
}
function volumeFileForRequest(dep, reqPath) {
    const p = normalizeVolPath(reqPath);
    for (const m of dep.mounts || []) {
        const claim = m.claim || m.name;
        const mp = normalizeVolPath(m.mountPath || "/" + claim);
        if (p === mp || p.startsWith(mp + "/")) {
            const rel = p === mp ? "/index.html" : p.slice(mp.length);
            const data = volGet(dep.ns, claim, rel);
            if (data != null)
                return { data, file: rel };
        }
        if (p === "/" && mp === "/data") {
            const index = volGet(dep.ns, claim, "/index.html");
            if (index != null)
                return { data: index, file: "/index.html" };
        }
    }
    return null;
}
export function mockDoc(dep, pod, path = "/") {
    const img = imageOf(dep);
    const up = Math.max(1, Math.round((now() - (pod.startedAt || now())) / 1000));
    if (path === "/health" || path === "/healthz") {
        return {
            status: 200, type: "application/json",
            body: JSON.stringify({ ok: true, pod: pod.name, image: dep.image, uptime: up + "s" }, null, 2),
        };
    }
    if (img.id === "echo-server") {
        return {
            status: 200, type: "application/json",
            body: JSON.stringify({ method: "GET", path, headers: { host: "mesh", "user-agent": "lenslite-probe" }, pod: pod.name, namespace: dep.ns }, null, 2),
        };
    }
    if (img.id === "api-node") {
        if (path === "/items") {
            return {
                status: 200, type: "application/json",
                body: JSON.stringify({ items: [{ id: 1, name: "web", replicas: 2 }, { id: 2, name: "worker", replicas: 1 }], servedBy: pod.name }, null, 2),
            };
        }
        return {
            status: 200, type: "text/html",
            body: mockShell(dep.name, '<div class="eyebrow">JSON API</div><h1>' + escHtml(dep.name) + "</h1>" +
                "<p>Responding from <code>" + escHtml(pod.name) + "</code>.</p>" +
                '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">GET /</h2>' +
                "<pre>" + escHtml(JSON.stringify({ service: dep.name, pod: pod.name, namespace: dep.ns, endpoints: ["/health", "/items"] }, null, 2)) + "</pre></div>" +
                '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Environment</h2>' + mockEnvTable(dep, pod) + "</div>", pod),
        };
    }
    if (img.id === "static-site") {
        const vf = volumeFileForRequest(dep, path);
        if (vf) {
            const mime = /\.json$/.test(vf.file)
                ? "application/json"
                : /\.css$/.test(vf.file)
                    ? "text/css"
                    : /\.js$/.test(vf.file)
                        ? "application/javascript"
                        : /\.html?$/.test(vf.file)
                            ? "text/html"
                            : "text/plain";
            return { status: 200, type: mime, body: vf.data };
        }
        return {
            status: 200, type: "text/html",
            body: mockShell("Northwind", '<div class="hero"><div class="eyebrow" style="color:#93c5fd">Northwind labs</div>' +
                "<h1>Ship faster on the edge.</h1><p>A tiny static site, served from a container you just deployed.</p></div>" +
                '<div class="grid"><div class="tile"><b>Zero config</b><span>Every pod gets a port and a mesh identity.</span></div>' +
                '<div class="tile"><b>Observable</b><span>Logs and restarts stream into the console.</span></div>' +
                '<div class="tile"><b>Composable</b><span>Point a service here and scale it up.</span></div></div>' +
                '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Served by</h2>' + mockEnvTable(dep, pod) + "</div>", pod),
        };
    }
    if (img.id === "worker") {
        return {
            status: 200, type: "text/html",
            body: mockShell("worker", '<div class="eyebrow">Background worker</div><h1>' + escHtml(dep.name) + "</h1>" +
                "<p>This workload does not listen on a port. It is running on <code>" + escHtml(pod.name) + "</code>.</p>" +
                '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Container environment</h2>' + mockEnvTable(dep, pod) + "</div>", pod),
        };
    }
    return {
        status: 200, type: "text/html",
        body: mockShell("Hello from " + dep.name, '<div class="eyebrow">Vision deployment</div>' +
            "<h1>Hello from the mesh 👋</h1><p>This page is served by <code>" + escHtml(pod.name) + "</code>, one replica of <code>" +
            escHtml(dep.name) + "</code>. Traffic reached it through the service mesh on port " + dep.port + ".</p>" +
            '<p><span class="pill"><span class="dot"></span>Running · up ' + up + "s</span></p>" +
            '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Container environment</h2>' + mockEnvTable(dep, pod) + "</div>" +
            '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">From another container</h2>' +
            "<pre>curl $MESH_URL/__svc/" + escHtml(dep.ns) + "/" + escHtml(dep.name) + "/health</pre></div>", pod),
    };
}
export function mockServiceDoc(svc, endpoints) {
    const responses = endpoints.map((e) => {
        const dep = deploymentById(svc.depId);
        const r = dep ? mockDoc(dep, e.pod) : { status: 200, type: "text/html", body: "<p>no deployment</p>" };
        return { pod: e.pod.name, port: e.port, status: r.status, doc: r.body };
    });
    const data = JSON.stringify(responses).replace(/</g, "\\u003c");
    return ('<!doctype html><html><head><meta charset="utf-8"><style>' + MOCK_CSS +
        ".bar{position:sticky;top:0;z-index:2;background:#0f1319;color:#cbd5e1;padding:10px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-bottom:1px solid #232a34;font:12px ui-sans-serif,system-ui}" +
        ".bar b{font-size:12.5px;color:#e5e7eb}.ep{background:#1b212a;border:1px solid #2c3440;color:#c3cbd6;border-radius:5px;padding:3px 8px;cursor:pointer;font:11px ui-monospace,monospace}" +
        ".ep.on{background:#1d4ed8;border-color:#3b82f6;color:#fff}.meta{color:#7d8797;font-size:11px;margin-left:auto}iframe{width:100%;height:calc(100vh - 41px);border:0;display:block;background:#f6f7f9}</style></head><body>" +
        '<div class="bar"><b>' + escHtml(svc.ns) + "/" + escHtml(svc.name) + "</b><span class=\"meta\">" + endpoints.length +
        " endpoints · round robin</span></div>" +
        '<div class="bar" id="tabs" style="padding-top:6px;padding-bottom:6px"></div><iframe id="view"></iframe>' +
        '<script>(function(){var R=' + data + ';var f=document.getElementById("view"),t=document.getElementById("tabs");' +
        'function show(i){f.srcdoc=R[i].doc;Array.prototype.forEach.call(t.children,function(b,j){b.className="ep"+(j===i?" on":"")})}' +
        'R.forEach(function(r,i){var b=document.createElement("button");b.className="ep";b.textContent=r.pod+" :"+r.port;b.onclick=function(){show(i)};t.appendChild(b)});' +
        "if(R.length)show(0);})();<\/script></body></html>");
}
export function simLogLine(dep, pod) {
    const img = imageOf(dep);
    const t = stamp();
    if (img.id === "worker")
        return t + "  [worker] tick · queue=" + randInt(0, 3) + " · heap=" + rand(24, 48).toFixed(1) + "MiB";
    if (img.id === "api-node")
        return t + "  GET /items 200 " + randInt(1, 9) + "ms · " + pick(["200", "304"]) + " cached";
    if (img.id === "echo-server")
        return t + "  GET /echo 200 " + randInt(1, 5) + "ms";
    if (img.id === "crashloop-demo")
        return t + "  [warn] health probe slow (" + randInt(400, 1200) + "ms)";
    return t + "  GET " + pick(["/", "/health", "/favicon.ico"]) + " 200 " + randInt(1, 12) + "ms";
}
export function seedLogs(dep, pod) {
    const img = imageOf(dep);
    const lines = [
        stamp() + "  [pod] " + pod.name + " starting (image=" + imageRef(dep) + ")",
        stamp() + "  [pod] namespace=" + dep.ns + " port=" + dep.port + " mesh=http://mesh:7070",
    ];
    if (img.port === 0)
        lines.push(stamp() + "  [pod] worker started, no listening port");
    else
        lines.push(stamp() + "  [pod] listening on :" + pod.port);
    if (dep.env && Object.keys(dep.env).length)
        lines.push(stamp() + "  [pod] env " + Object.keys(dep.env).join(", "));
    return lines;
}
export function pushLog(pod, line) {
    if (!pod.logs)
        pod.logs = [];
    pod.logs.push(line.replace(/\r/g, "").replace(/\x1b\[[0-9;]*m/g, ""));
}
export function updateStats() {
    const running = S.pods.filter((p) => p.status === "Running");
    S.stats.cpu = running.reduce((a, p) => a + (p.cpu || 0), 0);
    S.stats.mem = running.reduce((a, p) => a + (p.mem || 0), 0);
}
/* ============================================================
   Browser runtime — built-in handlers + Web Workers for server.js
   ============================================================ */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function enc64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step)
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    return btoa(bin);
}
function dec64(b64) {
    const bin = atob(String(b64 || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
function textBytes(value) {
    if (value == null)
        return new Uint8Array();
    if (typeof value === "string")
        return encoder.encode(value);
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return encoder.encode(String(value));
}
function normHeaders(headers) {
    const out = {};
    if (!headers)
        return out;
    if (typeof Headers !== "undefined" && headers instanceof Headers) {
        headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
        return out;
    }
    for (const [k, v] of Object.entries(headers)) {
        if (v == null)
            continue;
        out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    }
    return out;
}
function makeResp(status, headers, bytes) {
    const h = normHeaders(headers);
    const readHeader = (name) => {
        const k = String(name || "").toLowerCase();
        return Object.prototype.hasOwnProperty.call(h, k) ? h[k] : null;
    };
    if (typeof h.get !== "function")
        Object.defineProperty(h, "get", { value: readHeader, enumerable: false });
    if (typeof h.has !== "function")
        Object.defineProperty(h, "has", { value: (name) => readHeader(name) != null, enumerable: false });
    const body = bytes instanceof Uint8Array ? bytes : textBytes(bytes);
    const text = decoder.decode(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: h,
        body,
        text: async () => text,
        json: async () => JSON.parse(text),
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
}
function jsonResult(status, obj, extraHeaders) {
    const body = encoder.encode(JSON.stringify(obj, null, 2));
    return {
        status,
        headers: Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, extraHeaders || {}),
        bytes: body,
    };
}
function htmlResult(status, html, extraHeaders) {
    return {
        status,
        headers: Object.assign({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, extraHeaders || {}),
        bytes: encoder.encode(html),
    };
}
function clock() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
const MIME = {
    ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".xml": "application/xml",
};
function safeRel(p) {
    return normalizeVolPath("/" + String(p || "/"));
}
function extname(p) {
    const b = String(p || "").split("/").pop() || "";
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(i).toLowerCase() : "";
}
function rawHostname(input) {
    let raw = String(input == null ? "" : input).trim().toLowerCase();
    if (!raw)
        return "";
    if (raw.includes("://")) {
        try {
            raw = new URL(raw).hostname.toLowerCase();
        }
        catch {
            return "";
        }
    }
    else {
        raw = raw.split("/")[0].split("?")[0].split("#")[0];
    }
    if (raw.startsWith("[") && raw.endsWith("]"))
        raw = raw.slice(1, -1);
    if (!raw.startsWith("[") && /^[^:]+:\d+$/.test(raw))
        raw = raw.replace(/:\d+$/, "");
    return raw.replace(/\.$/, "");
}
/** True for names that only exist inside the browser-local cluster mesh. */
export function isInternalRuntimeHost(input) {
    const host = rawHostname(input);
    if (!host)
        return false;
    if (host === "mesh" || host === "mesh.lenslite.local" || host === "localhost" || host === "127.0.0.1" || host === "::1")
        return true;
    if (host.endsWith(".mesh.lenslite.local"))
        return true;
    if (host === "cluster.local" || host.endsWith(".cluster.local"))
        return true;
    if (host === "svc" || host.endsWith(".svc") || host.endsWith(".svc.mesh") || host.endsWith(".pod.mesh"))
        return true;
    return false;
}
/** Parse Kubernetes service/pod DNS names handled by the in-browser proxy. */
export function parseRuntimeHost(input) {
    const host = rawHostname(input);
    if (!host)
        return null;
    const labels = host.split(".");
    const match = (suffix) => {
        if (labels.length !== suffix.length + 2)
            return null;
        for (let i = 0; i < suffix.length; i++)
            if (labels[labels.length - suffix.length + i] !== suffix[i])
                return null;
        return { name: labels[0], ns: labels[1] };
    };
    for (const suffix of [["svc", "cluster", "local"], ["svc"], ["svc", "mesh"], ["cluster", "local"]]) {
        const m = match(suffix);
        if (m)
            return { kind: "service", name: m.name, ns: m.ns };
    }
    for (const suffix of [["pod", "cluster", "local"], ["pod"], ["pod", "mesh"]]) {
        const m = match(suffix);
        if (m)
            return { kind: "pod", name: m.name, ns: m.ns };
    }
    return null;
}
export class BrowserRuntime {
    kind = "browser";
    meshUrl = "http://mesh.lenslite.local";
    meshInternal = "http://mesh.lenslite.local";
    routes = { services: {} };
    access = [];
    pods = new Map();
    starting = new Map();
    timers = new Map();
    rr = Object.create(null);
    reqSeq = 0;
    nextPort = 3100;
    usedPorts = new Set();
    ticker = null;
    tickCount = 0;
    onPodExit = () => { };
    onChange = () => { };
    log = () => { };
    constructor() { }
    static async create(log = () => { }) {
        const rt = new BrowserRuntime();
        rt.log = log;
        await rt.init();
        return rt;
    }
    emit() {
        try {
            this.onChange();
        }
        catch { /* reactive updates are non-fatal */ }
    }
    allocPort() {
        while (this.usedPorts.has(this.nextPort))
            this.nextPort++;
        const p = this.nextPort++;
        this.usedPorts.add(p);
        return p;
    }
    releasePort(p) {
        if (p)
            this.usedPorts.delete(p);
    }
    async init() {
        this.log("Browser runtime ready · built-in handlers + Web Workers + WASI modules");
        this.log("Service mesh ready · " + this.meshUrl.replace(/^https?:\/\//, ""));
        this.startTicker();
    }
    startTicker() {
        clearInterval(this.ticker);
        this.ticker = setInterval(() => { this.tick(); }, 1000);
    }
    tick() {
        this.tickCount++;
        let changed = false;
        const t = now();
        for (const pod of S.pods) {
            if (pod.status !== "Running")
                continue;
            const dep = deploymentById(pod.depId);
            if (dep && imageOf(dep).wasi)
                continue;
            const baseCpu = pod.port ? 18 : 4;
            const cpu = Math.max(1, Math.round((baseCpu + Math.sin((t / 900) + pod.name.length) * 8) * 10) / 10);
            const mem = Math.max(8 * 1048576, Math.round((36 + Math.cos(t / 1300 + pod.name.length) * 5) * 1048576) + (pod.port ? 4 * 1048576 : 0));
            if (Math.abs((pod.cpu || 0) - cpu) > 0.5 || Math.abs((pod.mem || 0) - mem) > 1048576) {
                pod.cpu = cpu;
                pod.mem = mem;
                changed = true;
            }
        }
        updateStats();
        if (changed)
            this.emit();
    }
    podHost(pod) {
        return pod.name + "." + pod.ns + ".mesh.lenslite.local";
    }
    podUrl(pod) {
        return "http://" + this.podHost(pod) + (pod.port ? ":" + pod.port : "");
    }
    builtinFiles(dep, pod) {
        const files = {};
        for (const f of vfsSnapshot())
            files[f.path] = f.content;
        for (const f of volFilesSnapshot())
            files["/volumes/" + f.ns + "/" + f.name + (f.path === "/" ? "" : f.path)] = f.content;
        if (dep && pod)
            files["/work/" + pod.ns + "/" + pod.name + "/server.js"] = dep.code || 'console.log("empty custom image");';
        return files;
    }
    async startPod(pod, dep) {
        const inflight = this.starting.get(pod.id);
        if (inflight)
            return inflight;
        const run = this.startPodInner(pod, dep).finally(() => {
            if (this.starting.get(pod.id) === run)
                this.starting.delete(pod.id);
        });
        this.starting.set(pod.id, run);
        return run;
    }
    async startPodInner(pod, dep) {
        const img = imageOf(dep);
        pod.status = "Pending";
        pod.ready = false;
        pod.url = null;
        pod.startedAt = now();
        pod.cpu = 0;
        pod.mem = 0;
        this.emit();
        const env = Object.assign({}, dep.env || {}, {
            POD_NAME: pod.name,
            NAMESPACE: pod.ns,
            DEPLOYMENT: dep.name,
            IMAGE: dep.image,
            PORT: String(pod.port || 0),
            MESH_URL: this.meshInternal,
            ENV_JSON: JSON.stringify(dep.env || {}),
            MOUNTS_JSON: JSON.stringify(pod.mounts || dep.mounts || []),
        });
        if (img.custom) {
            const ok = await this.startCustomPod(pod, dep, env);
            if (!ok && pod.status !== "Terminating")
                return;
        }
        else {
            pushLog(pod, clock() + "  [pod] " + pod.name + " starting (image=" + imageRef(dep) + ", browser handler)");
            if (img.port === 0) {
                pushLog(pod, clock() + "  [pod] worker started, no listening port");
                this.startWorkerTicker(pod, dep);
            }
            else {
                pushLog(pod, clock() + "  [pod] " + pod.name + " listening on :" + pod.port + " image=" + dep.image);
            }
            pod.status = "Running";
            pod.ready = true;
            pod.url = img.port ? this.podUrl(pod) : null;
            pod.cpu = img.port ? 18 : 4;
            pod.mem = 36 * 1048576;
            if (img.id === "crashloop-demo") {
                const timer = setTimeout(() => {
                    if (!S.pods.includes(pod) || pod.status === "Terminating")
                        return;
                    pushLog(pod, clock() + "  [pod] fatal: health probe failed, exiting with code 1");
                    this.failPod(pod, 1);
                }, img.crashAfter || 18000);
                this.timers.set(pod.id, timer);
            }
            if (img.port) {
                pushLog(pod, stamp() + "  [pod] " + pod.name + " is live on :" + pod.port + " (" + dep.name + ", " + dep.image + ")");
            }
            else {
                pushLog(pod, stamp() + "  [pod] " + pod.name + " started as worker on " + (pod.nodeName || "node"));
            }
            this.emit();
            return;
        }
        pod.status = "Running";
        pod.ready = true;
        pod.url = img.port ? this.podUrl(pod) : null;
        pod.cpu = img.port ? 18 : 4;
        pod.mem = 40 * 1048576;
        if (img.port)
            pushLog(pod, stamp() + "  [pod] " + pod.name + " is live on :" + pod.port + " (" + dep.name + ", " + dep.image + ")");
        else
            pushLog(pod, stamp() + "  [pod] " + pod.name + " started as worker on " + (pod.nodeName || "node"));
        this.emit();
    }
    startWorkerTicker(pod, dep) {
        let n = 0;
        const timer = setInterval(() => {
            if (!S.pods.includes(pod) || pod.status !== "Running") {
                clearInterval(timer);
                return;
            }
            n++;
            const mb = ((pod.mem || 36 * 1048576) / 1048576).toFixed(1);
            pushLog(pod, clock() + "  [worker] tick " + n + " · queue=0 · heap=" + mb + "MiB");
            this.emit();
        }, 4500);
        this.timers.set(pod.id, timer);
    }
    async startCustomPod(pod, dep, env) {
        let url = "";
        let worker = null;
        try {
            url = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
            worker = new Worker(url);
        }
        catch (e) {
            pushLog(pod, stamp() + "  [pod] spawn failed: " + (e && e.message ? e.message : String(e)));
            this.failPod(pod, 1);
            return false;
        }
        const entry = { worker, url, pending: new Map(), resolveListen: null, exitWait: null, failed: false };
        this.pods.set(pod.id, entry);
        const listenPromise = new Promise((resolve) => { entry.resolveListen = resolve; });
        const exitPromise = new Promise((resolve) => { entry.exitWait = resolve; });
        worker.onerror = (ev) => {
            const text = ev && ev.message ? ev.message : "worker error";
            pushLog(pod, stamp() + "  [pod] worker error: " + text);
            this.finishWorkerPod(pod, 1, entry);
        };
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "log") {
                pushLog(pod, String(msg.line || ""));
                this.emit();
                return;
            }
            if (msg.type === "listening") {
                if (entry.resolveListen) {
                    const fn = entry.resolveListen;
                    entry.resolveListen = null;
                    fn(Number(msg.port) || pod.port || 3000);
                }
                return;
            }
            if (msg.type === "exit") {
                this.finishWorkerPod(pod, Number(msg.code) || 0, entry);
                return;
            }
            if (msg.type === "fs") {
                this.applyWorkerFs(msg);
                return;
            }
            if (msg.type === "http-get") {
                const headers = (msg.options && msg.options.headers) || {};
                const method = (msg.options && msg.options.method) || "GET";
                const bodyBytes = msg.body ? dec64(msg.body) : new Uint8Array();
                void this.fetchInternalUrl(msg.url, {
                    method, headers,
                    body: bodyBytes.length ? bodyBytes : undefined,
                    namespace: pod.ns,
                    podName: pod.name,
                }).then((res) => {
                    try {
                        entry.worker.postMessage({
                            type: "http-get-response", id: msg.id, status: res.status,
                            headers: res.headers, body: enc64(res.bytes || new Uint8Array()),
                        });
                    }
                    catch { /* worker gone */ }
                }).catch((e) => {
                    try {
                        entry.worker.postMessage({
                            type: "http-get-response", id: msg.id, status: 502,
                            headers: { "content-type": "application/json" },
                            body: enc64(encoder.encode(JSON.stringify({ error: e && e.message ? e.message : String(e) }))),
                        });
                    }
                    catch { /* worker gone */ }
                });
                return;
            }
            if (msg.type === "response") {
                const p = entry.pending.get(msg.id);
                if (!p)
                    return;
                clearTimeout(p.timer);
                entry.pending.delete(msg.id);
                p.resolve({
                    status: Number(msg.status) || 502,
                    headers: normHeaders(msg.headers || {}),
                    bytes: dec64(msg.body || ""),
                });
            }
        };
        const code = dep.code || 'console.log("empty custom image");';
        const files = this.builtinFiles(dep, pod);
        files["/work/server.js"] = code;
        worker.postMessage({ type: "init", code, env, files });
        pushLog(pod, clock() + "  [pod] " + pod.name + " starting (image=" + imageRef(dep) + ", Web Worker)");
        const img = imageOf(dep);
        if (img.port) {
            const port = await Promise.race([
                listenPromise,
                exitPromise.then(() => null),
                sleep(10000).then(() => null),
            ]);
            if (pod.status === "Terminating")
                return false;
            if (entry.failed || !port) {
                if (!entry.failed) {
                    pushLog(pod, stamp() + "  [pod] process never bound port " + pod.port);
                    this.finishWorkerPod(pod, 1, entry);
                }
                return false;
            }
            pod.status = "Running";
            pod.ready = true;
            pod.url = this.podUrl(pod);
            pushLog(pod, clock() + "  [pod] " + pod.name + " listening on :" + (pod.port || port) + " image=" + dep.image);
            this.emit();
            return true;
        }
        else {
            await Promise.race([sleep(100), exitPromise]);
            if (pod.status === "Terminating")
                return false;
            if (entry.failed)
                return false;
            pod.status = "Running";
            pod.ready = true;
            pushLog(pod, clock() + "  [pod] " + pod.name + " started as worker (no port)");
            this.emit();
            return true;
        }
    }
    applyWorkerFs(msg) {
        const p = String(msg.path || "/");
        if (p.startsWith("/volumes/")) {
            const rest = p.slice("/volumes/".length).split("/").filter(Boolean);
            if (rest.length >= 3) {
                const ns = rest[0], name = rest[1], rel = "/" + rest.slice(2).join("/");
                if (msg.op === "write")
                    volWrite(ns, name, rel, msg.value ?? "");
                else if (msg.op === "delete")
                    volRemove(ns, name, rel);
            }
            return;
        }
        if (p.startsWith("/work/")) {
            if (msg.op === "write")
                vfsWrite(p, msg.value ?? "");
            else if (msg.op === "delete")
                vfsDelete(p);
        }
    }
    finishWorkerPod(pod, exitCode, entry) {
        if (entry.failed || this.pods.get(pod.id) !== entry)
            return;
        entry.failed = true;
        this.pods.delete(pod.id);
        for (const [, p] of entry.pending) {
            clearTimeout(p.timer);
            p.reject(new Error("pod stopped"));
        }
        entry.pending.clear();
        try {
            entry.worker.terminate();
        }
        catch { /* ignore */ }
        if (entry.url)
            URL.revokeObjectURL(entry.url);
        if (entry.resolveListen) {
            const fn = entry.resolveListen;
            entry.resolveListen = null;
            fn(null);
        }
        if (entry.exitWait) {
            const fn = entry.exitWait;
            entry.exitWait = null;
            fn();
        }
        if (pod.status === "Terminating")
            return;
        pushLog(pod, stamp() + "  [pod] process exited with code " + exitCode);
        pod.status = "CrashLoopBackOff";
        pod.ready = false;
        pod.url = null;
        pod.cpu = 0;
        pod.mem = 0;
        pod.restarts = (pod.restarts || 0) + 1;
        this.emit();
        this.onPodExit(pod);
    }
    failPod(pod, exitCode) {
        const timer = this.timers.get(pod.id);
        if (timer) {
            clearInterval(timer);
            clearTimeout(timer);
            this.timers.delete(pod.id);
        }
        if (pod.status === "Terminating")
            return;
        pod.status = "CrashLoopBackOff";
        pod.ready = false;
        pod.url = null;
        pod.cpu = 0;
        pod.mem = 0;
        pod.restarts = (pod.restarts || 0) + 1;
        this.emit();
        this.onPodExit(pod);
    }
    async stopPod(pod) {
        pod.status = "Terminating";
        pod.ready = false;
        this.emit();
        const timer = this.timers.get(pod.id);
        if (timer) {
            clearInterval(timer);
            clearTimeout(timer);
            this.timers.delete(pod.id);
        }
        const entry = this.pods.get(pod.id);
        if (entry) {
            this.pods.delete(pod.id);
            try {
                entry.worker.postMessage({ type: "terminate" });
            }
            catch { /* ignore */ }
            try {
                entry.worker.terminate();
            }
            catch { /* ignore */ }
            if (entry.url)
                URL.revokeObjectURL(entry.url);
            for (const [, p] of entry.pending) {
                clearTimeout(p.timer);
                p.reject(new Error("pod stopped"));
            }
            entry.pending.clear();
            if (entry.resolveListen) {
                const fn = entry.resolveListen;
                entry.resolveListen = null;
                fn(null);
            }
            if (entry.exitWait) {
                const fn = entry.exitWait;
                entry.exitWait = null;
                fn();
            }
        }
        this.releasePort(pod.port);
        await sleep(40);
    }
    async syncRoutes(routes) {
        this.routes = routes || { services: {} };
    }
    /* ---------- built-in image HTTP handlers ---------- */
    volServe(dep, reqNorm) {
        for (const m of dep.mounts || []) {
            const claim = m.claim || m.name;
            if (!claim)
                continue;
            const mp = safeRel(m.mountPath || "/" + claim);
            let rel = null;
            if (mp === "/")
                rel = reqNorm;
            else if (reqNorm === mp)
                rel = "/";
            else if (reqNorm.startsWith(mp + "/"))
                rel = reqNorm.slice(mp.length);
            const candidates = [{ claim, rel: rel != null ? rel : reqNorm }];
            if (rel != null)
                candidates.push({ claim, rel });
            candidates.push({ claim, rel: reqNorm });
            for (const c of candidates) {
                let r = c.rel;
                if (!r || r === "/")
                    r = "/index.html";
                let data = volGet(dep.ns, c.claim, r);
                if (data == null && !extname(r))
                    data = volGet(dep.ns, c.claim, r + "/index.html");
                if (data != null)
                    return { data, file: r, claim: c.claim };
            }
        }
        return null;
    }
    async builtinResponse(pod, dep, req) {
        const img = imageOf(dep);
        const reqPath = String(req.path || "/");
        const url = new URL(reqPath, "http://pod.local");
        const p = url.pathname;
        const up = Math.max(1, Math.round((now() - (pod.startedAt || now())) / 1000));
        const uptime = up < 60 ? up + "s" : Math.floor(up / 60) + "m " + (up % 60) + "s";
        if (p === "/__stats") {
            return jsonResult(200, {
                pod: pod.name, ns: dep.ns, image: dep.image, uptime,
                rss: pod.mem || 36 * 1048576, heap: pod.cpu || 0, mounts: pod.mounts || dep.mounts || [],
            });
        }
        if (p === "/health" || p === "/healthz") {
            return jsonResult(200, { ok: true, pod: pod.name, namespace: dep.ns, deployment: dep.name, image: dep.image, uptime });
        }
        if (p === "/api/info") {
            return jsonResult(200, {
                service: dep.name, pod: pod.name, namespace: dep.ns, image: dep.image, uptime,
                endpoints: ["/", "/health", "/items", "/call?svc=<ns>/<service>&path=/health"],
            });
        }
        if (p === "/call") {
            const svc = url.searchParams.get("svc") || (dep.ns + "/hello-node");
            const targetPath = url.searchParams.get("path") || "/health";
            const target = this.meshInternal.replace(/\/$/, "") + "/__svc/" + svc + targetPath;
            const started = Date.now();
            try {
                const upRes = await this.fetchInternalUrl(target, { method: "GET", headers: {} });
                const body = decoder.decode(upRes.bytes || new Uint8Array()).slice(0, 4000);
                return jsonResult(200, {
                    from: pod.name, target: svc, url: target, status: upRes.status,
                    latency: (Date.now() - started) + "ms", body,
                });
            }
            catch (e) {
                return jsonResult(502, { from: pod.name, target: svc, error: e && e.message ? e.message : String(e) });
            }
        }
        if (img.id === "echo-server") {
            const body = req.bytes && req.bytes.length ? decoder.decode(req.bytes) : undefined;
            return jsonResult(200, {
                method: String(req.method || "GET").toUpperCase(), path: p,
                query: Object.fromEntries(url.searchParams), headers: req.headers || {},
                body, pod: pod.name, namespace: dep.ns,
            });
        }
        if (img.id === "api-node") {
            if (p === "/items") {
                return jsonResult(200, {
                    items: [
                        { id: 1, name: "web", replicas: 2, status: "Running" },
                        { id: 2, name: "worker", replicas: 1, status: "Running" },
                    ], servedBy: pod.name,
                });
            }
            if (p === "/" || p === "/index.html") {
                const doc = mockDoc(dep, pod, p);
                return htmlResult(doc.status, doc.body);
            }
            return jsonResult(404, { error: "not found", path: p, pod: pod.name });
        }
        if (img.id === "static-site") {
            if (p !== "/health" && p !== "/healthz") {
                const vf = this.volServe(dep, safeRel(decodeURIComponent(p)));
                if (vf) {
                    const type = MIME[extname(vf.file)] || "application/octet-stream";
                    return {
                        status: 200,
                        headers: {
                            "content-type": type, "cache-control": "no-store",
                            "x-served-from": "pvc/" + dep.ns + "/" + vf.claim + vf.file,
                        },
                        bytes: textBytes(vf.data),
                    };
                }
                if (extname(p) && !/\.html?$/i.test(p)) {
                    return jsonResult(404, { error: "not found", path: p, pod: pod.name });
                }
            }
            const doc = mockDoc(dep, pod, p);
            return htmlResult(doc.status, doc.body);
        }
        const doc = mockDoc(dep, pod, p);
        const type = doc.type === "application/json" ? "application/json; charset=utf-8" : doc.type + "; charset=utf-8";
        const bytes = textBytes(doc.body);
        return {
            status: doc.status,
            headers: { "content-type": type, "cache-control": "no-store" },
            bytes: String(req.method || "GET").toUpperCase() === "HEAD" ? new Uint8Array() : bytes,
        };
    }
    /* ---------- in-browser service mesh ---------- */
    async dispatchPod(pod, req) {
        const dep = deploymentById(pod.depId);
        if (!dep)
            return jsonResult(500, { error: "deployment not found", pod: pod.name });
        const img = imageOf(dep);
        if (img.custom) {
            const entry = this.pods.get(pod.id);
            if (!entry || !entry.worker)
                return jsonResult(503, { error: "pod worker is not running", pod: pod.name });
            const id = "q" + (++this.reqSeq);
            const bodyB64 = req.bytes && req.bytes.length ? enc64(req.bytes) : "";
            return await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    entry.pending.delete(id);
                    resolve(jsonResult(504, { error: "container request timed out", pod: pod.name }));
                }, 12000);
                entry.pending.set(id, { resolve, reject: () => resolve(jsonResult(502, { error: "container stopped", pod: pod.name })), timer });
                try {
                    entry.worker.postMessage({
                        type: "request", id,
                        method: String(req.method || "GET").toUpperCase(),
                        path: String(req.path || "/"),
                        headers: req.headers || {},
                        body: bodyB64,
                    });
                }
                catch (e) {
                    clearTimeout(timer);
                    entry.pending.delete(id);
                    resolve(jsonResult(502, { error: e && e.message ? e.message : String(e) }));
                }
            });
        }
        return await this.builtinResponse(pod, dep, req);
    }
    logAccess(svcKey, req, pod, port, status, started) {
        const line = clock() + "  " + String(req.method || "GET").toUpperCase() + " " + svcKey + String(req.path || "/") +
            "  ->  " + pod.name + ":" + port + "  " + status + "  " + (Date.now() - started) + "ms";
        this.access.push(line);
        if (this.access.length > 2000)
            this.access.splice(0, this.access.length - 2000);
        S.access = this.access.slice();
    }
    async routeService(svcKey, path, req) {
        const started = Date.now();
        const parts = String(svcKey || "").split("/");
        const ns = parts[0], name = parts[1];
        const svc = S.services.find((s) => s.ns === ns && s.name === name) ||
            S.services.find((s) => s.ns + "/" + s.name === svcKey);
        if (!svc) {
            return jsonResult(404, { error: "service not found", service: svcKey, known: Object.keys(this.routes.services || {}) });
        }
        const endpoints = endpointsFor(svc);
        if (!endpoints.length) {
            return jsonResult(503, { error: "no ready endpoints", service: svc.ns + "/" + svc.name });
        }
        const key = svc.ns + "/" + svc.name;
        const idx = (this.rr[key] = ((this.rr[key] || 0) + 1) % endpoints.length);
        const target = endpoints[idx];
        const res = await this.dispatchPod(target.pod, { ...req, path });
        this.logAccess(key, { ...req, path }, target.pod, target.port, res.status, started);
        return res;
    }
    parseServicePath(pathname) {
        const m = /^\/__svc\/([^/]+)\/([^/]+)(\/.*)?$/.exec(pathname);
        if (!m)
            return null;
        return { svcKey: decodeURIComponent(m[1]) + "/" + decodeURIComponent(m[2]), rest: m[3] || "/" };
    }
    async fetchInternalUrl(rawUrl, opts = {}) {
        const base = opts.base || this.meshInternal;
        let url;
        try {
            url = new URL(String(rawUrl || "/"), base);
        }
        catch (e) {
            return jsonResult(400, { error: "invalid url", detail: e && e.message ? e.message : String(e) });
        }
        const method = String(opts.method || "GET").toUpperCase();
        const headers = normHeaders(opts.headers || {});
        const bytes = opts.body != null ? textBytes(opts.body) : new Uint8Array();
        const req = { method, path: url.pathname + url.search, headers, bytes };
        if (url.pathname === "/__mesh/health" || url.pathname === "/healthz") {
            return jsonResult(200, { ok: true, services: S.services.length, uptime: Math.round(performance.now() / 1000) });
        }
        if (url.pathname === "/__mesh/routes") {
            return jsonResult(200, this.routes);
        }
        if (url.pathname === "/__dns/dns-query" || url.pathname === "/__dns/resolve") {
            return await handleMeshDnsRequest({
                method,
                path: url.pathname + url.search,
                headers,
                bytes,
            });
        }
        const sp = this.parseServicePath(url.pathname);
        if (sp)
            return await this.routeService(sp.svcKey, sp.rest + url.search, req);
        const host = url.hostname.toLowerCase();
        /* Cluster DNS and synthetic mesh names resolve before Gateway host
           matching (a listener without a hostname must not swallow cluster
           service/pod DNS traffic). */
        const hostParts = host.split(".");
        if (host.endsWith(".mesh.lenslite.local") && hostParts.length >= 4) {
            const podName = hostParts[0];
            const podNs = hostParts[1];
            const pod = S.pods.find((p) => p.name === podName && p.ns === podNs);
            if (!pod)
                return jsonResult(404, { error: "pod not found", pod: podName, namespace: podNs });
            if (pod.status !== "Running")
                return jsonResult(503, { error: "pod is not ready", pod: podName, status: pod.status });
            return await this.dispatchPod(pod, req);
        }
        const runtimeHost = parseRuntimeHost(host);
        if (runtimeHost) {
            const fullPath = url.pathname + url.search;
            if (runtimeHost.kind === "service") {
                const svc = S.services.find((s) => s.ns === runtimeHost.ns && s.name === runtimeHost.name);
                if (!svc)
                    return jsonResult(404, { error: "service not found", service: runtimeHost.ns + "/" + runtimeHost.name });
                return await this.routeService(svc.ns + "/" + svc.name, fullPath, req);
            }
            const pod = S.pods.find((p) => p.name === runtimeHost.name && p.ns === runtimeHost.ns);
            if (!pod)
                return jsonResult(404, { error: "pod not found", pod: runtimeHost.name, namespace: runtimeHost.ns });
            if (pod.status !== "Running")
                return jsonResult(503, { error: "pod is not ready", pod: runtimeHost.name, status: pod.status });
            return await this.dispatchPod(pod, req);
        }
        if (opts.namespace && !host.includes(".")) {
            const svc = S.services.find((s) => s.ns === opts.namespace && s.name === host);
            if (svc)
                return await this.routeService(svc.ns + "/" + svc.name, url.pathname + url.search, req);
        }
        if (host === "mesh.lenslite.local" || host === "mesh" || host === "localhost" || host === "127.0.0.1") {
            if (url.pathname === "/") {
                return htmlResult(200, '<!doctype html><html><head><meta charset="utf-8"><title>Vision mesh</title></head><body style="font:14px system-ui;background:#14171c;color:#d4d8df;padding:40px"><h1>Vision service mesh</h1><p>In-browser service mesh. Try <code>/__svc/&lt;ns&gt;/&lt;service&gt;/</code>.</p></body></html>');
            }
            return jsonResult(404, { error: "not found", path: url.pathname });
        }
        const gwReq = resolveGatewayRequest({
            host,
            path: url.pathname + url.search,
            method,
            headers,
            query: Object.fromEntries(url.searchParams.entries()),
            scheme: url.protocol === "https:" ? "https" : "http",
        });
        if (gwReq.matched) {
            if (gwReq.kind === "redirect") {
                const r = gwReq.redirect;
                const port = r.port && r.port !== (r.scheme === "https" ? 443 : 80) ? ":" + r.port : "";
                return { status: r.statusCode || 302, headers: { location: r.scheme + "://" + r.hostname + port + r.path }, bytes: new Uint8Array() };
            }
            if (gwReq.kind === "error" || gwReq.kind === "denied") {
                return jsonResult(gwReq.status || 502, {
                    error: gwReq.reason || "gateway error", gateway: gwReq.gateway ? gwReq.gateway.ns + "/" + gwReq.gateway.name : null,
                    route: gwReq.route ? gwReq.route.ns + "/" + gwReq.route.name : null, policy: gwReq.policy || null,
                });
            }
            const svcNs = gwReq.service.ns, svcName = gwReq.service.name;
            return await this.routeService(svcNs + "/" + svcName, gwReq.path || (url.pathname + url.search), { ...req, method: gwReq.kind === "grpc" ? "POST" : req.method, headers: gwReq.headers || headers });
        }
        return jsonResult(404, { error: "unknown host", host });
    }
    async fetchUrl(url, opts = {}) {
        try {
            const res = await this.fetchInternalUrl(url, opts);
            return makeResp(res.status, res.headers, res.bytes || new Uint8Array());
        }
        catch (e) {
            return makeResp(502, { "content-type": "application/json" }, encoder.encode(JSON.stringify({ error: e && e.message ? e.message : String(e) })));
        }
    }
    async runCheck(svcKey, path) {
        const target = this.meshInternal.replace(/\/$/, "") + "/__svc/" + svcKey + (path || "/");
        const started = Date.now();
        try {
            const res = await this.fetchInternalUrl(target, { method: "GET", headers: {} });
            const body = decoder.decode(res.bytes || new Uint8Array());
            const headers = res.headers || {};
            let out = "> GET " + target + "\n";
            out += "< HTTP " + res.status + " " + (Date.now() - started) + "ms\n";
            Object.keys(headers).forEach((k) => { out += "< " + k + ": " + headers[k] + "\n"; });
            out += "\n" + body.slice(0, 1800);
            return { output: out, code: 0 };
        }
        catch (e) {
            return { output: "probe failed: " + (e && e.message ? e.message : String(e)), code: 1 };
        }
    }
    /** Serve one inbound HTTP request from the console mesh. `path` includes any query string. */
    async proxyServiceRequest(svcKey, req) {
        try {
            const bodyBytes = typeof req.body === "string" && req.body ? dec64(req.body) : new Uint8Array();
            const res = await this.routeService(svcKey, String(req.path || "/"), {
                method: String(req.method || "GET").toUpperCase(),
                headers: normHeaders(req.headers || {}),
                bytes: bodyBytes,
            });
            return {
                ok: true,
                status: Number(res.status) || 502,
                headers: res.headers || {},
                body: enc64(res.bytes || new Uint8Array()),
            };
        }
        catch (e) {
            return { ok: false, status: 502, error: e && e.message ? e.message : String(e), headers: {}, body: "" };
        }
    }
    readAccess() {
        return this.access;
    }
    async readAccessAsync() {
        return this.access;
    }
    getServiceUrl(svc) {
        return this.meshUrl ? this.meshUrl.replace(/\/$/, "") + "/__svc/" + svc.ns + "/" + svc.name + "/" : null;
    }
    getPodUrl(pod) {
        if (!this.meshUrl)
            return null;
        if (pod.url)
            return pod.url;
        const svc = S.services.find((s) => s.ns === pod.ns && s.depId === pod.depId);
        if (svc)
            return this.getServiceUrl(svc);
        return null;
    }
    previewDoc(kind, target) {
        return ('<!doctype html><body style="margin:0;display:grid;place-items:center;height:100vh;background:#0f1216;color:#7c8492;font:13px ui-sans-serif,system-ui">' +
            "No live URL yet for this " + kind + " — wait for the container to finish starting." +
            "</body>");
    }
}
/** Fetch helper for the browser shell: local cluster URLs use the runtime proxy. */
export async function browserFetch(input, init = {}) {
    const raw = typeof input === "string" ? input : (input && input.url) || String(input);
    let parsed = null;
    try {
        parsed = new URL(raw, typeof location !== "undefined" && location.href ? location.href : "http://mesh.lenslite.local/");
    }
    catch { /* leave to native fetch */ }
    const rt = getRuntime();
    if (rt && parsed && (isInternalRuntimeHost(parsed.hostname) || /^\/(__svc|__mesh|__dns)\//.test(parsed.pathname))) {
        try {
            return await rt.fetchUrl(parsed.href, init);
        }
        catch (e) {
            return makeResp(502, { "content-type": "application/json" }, encoder.encode(JSON.stringify({ error: e && e.message ? e.message : String(e) })));
        }
    }
    return fetch(input, init);
}
let runtimeInstance = null;
export function getRuntime() {
    return runtimeInstance;
}
export function setRuntime(rt) {
    runtimeInstance = rt;
}
