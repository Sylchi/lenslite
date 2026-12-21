import { WebContainer } from "@webcontainer/api";
import {
  now, stamp, rand, randInt, pick, sleep, envOf, imageOf, imageRef, SAMPLE_CODE,
} from "./core";
import {
  S, deploymentById, endpointsFor, normalizeVolPath, volGet,
  volFilesSnapshot, vfsSnapshot, setFsMirror, syncDiskVolumes, syncDiskVfs,
} from "./store";
import { stateSnapshot, executeCtl } from "./mutations";
import meshSrc from "./wc/mesh.js?raw";
import taskSrc from "./wc/task.js?raw";
import shellSrc from "./wc/shell.js?raw";
import serverSrc from "./wc/server.js?raw";
import kubeCoreSrc from "./kube-core.js?raw";

/* ============================================================
   Mock service responses (static-site reads mounted volumes)
   ============================================================ */
const MOCK_CSS =
  "body{margin:0;font:14px/1.6 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;color:#1f2430;background:#f6f7f9}" +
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

function escHtml(v: any) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function mockShell(title: string, body: string, pod: any) {
  return (
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escHtml(title) + "</title><style>" + MOCK_CSS + "</style></head><body><div class=\"wrap\">" + body + "</div>" +
    '<div class="pod">' + escHtml(pod.name) + " · " + escHtml(pod.ns) + "</div></body></html>"
  );
}

function mockEnvTable(dep: any, pod: any) {
  const env = envOf(dep);
  return (
    "<table>" +
    Object.keys(env)
      .map((k) => "<tr><td><code>" + escHtml(k) + "</code></td><td><code>" + escHtml(env[k]) + "</code></td></tr>")
      .join("") +
    "</table>"
  );
}

function volumeFileForRequest(dep: any, reqPath: string) {
  const p = normalizeVolPath(reqPath);
  for (const m of dep.mounts || []) {
    const claim = m.claim || m.name;
    const mp = normalizeVolPath(m.mountPath || "/" + claim);
    if (p === mp || p.startsWith(mp + "/")) {
      const rel = p === mp ? "/index.html" : p.slice(mp.length);
      const data = volGet(dep.ns, claim, rel);
      if (data != null) return { data, file: rel };
    }
    if (p === "/" && mp === "/data") {
      const index = volGet(dep.ns, claim, "/index.html");
      if (index != null) return { data: index, file: "/index.html" };
    }
  }
  return null;
}

export function mockDoc(dep: any, pod: any, path = "/") {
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
      body: JSON.stringify(
        { method: "GET", path, headers: { host: "mesh", "user-agent": "lenslite-probe" }, pod: pod.name, namespace: dep.ns },
        null, 2,
      ),
    };
  }
  if (img.id === "api-node") {
    if (path === "/items") {
      return {
        status: 200, type: "application/json",
        body: JSON.stringify(
          { items: [{ id: 1, name: "web", replicas: 2 }, { id: 2, name: "worker", replicas: 1 }], servedBy: pod.name },
          null, 2,
        ),
      };
    }
    return {
      status: 200, type: "text/html",
      body: mockShell(
        dep.name,
        '<div class="eyebrow">JSON API</div><h1>' + escHtml(dep.name) + "</h1>" +
          "<p>Responding from <code>" + escHtml(pod.name) + "</code>.</p>" +
          '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">GET /</h2>' +
          "<pre>" + escHtml(JSON.stringify({ service: dep.name, pod: pod.name, namespace: dep.ns, endpoints: ["/health", "/items"] }, null, 2)) + "</pre></div>" +
          '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Environment</h2>' + mockEnvTable(dep, pod) + "</div>",
        pod,
      ),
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
      body: mockShell(
        "Northwind",
        '<div class="hero"><div class="eyebrow" style="color:#93c5fd">Northwind labs</div>' +
          "<h1>Ship faster on the edge.</h1><p>A tiny static site, served from a container you just deployed.</p></div>" +
          '<div class="grid"><div class="tile"><b>Zero config</b><span>Every pod gets a port and a mesh identity.</span></div>' +
          '<div class="tile"><b>Observable</b><span>Logs and restarts stream into the console.</span></div>' +
          '<div class="tile"><b>Composable</b><span>Point a service here and scale it up.</span></div></div>' +
          '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Served by</h2>' + mockEnvTable(dep, pod) + "</div>",
        pod,
      ),
    };
  }
  if (img.id === "worker") {
    return {
      status: 200, type: "text/html",
      body: mockShell(
        "worker",
        '<div class="eyebrow">Background worker</div><h1>' + escHtml(dep.name) + "</h1>" +
          "<p>This workload does not listen on a port. It is running on <code>" + escHtml(pod.name) + "</code>.</p>" +
          '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Container environment</h2>' + mockEnvTable(dep, pod) + "</div>",
        pod,
      ),
    };
  }
  return {
    status: 200, type: "text/html",
    body: mockShell(
      "Hello from " + dep.name,
      '<div class="eyebrow">LensLite deployment</div>' +
        "<h1>Hello from the mesh 👋</h1><p>This page is served by <code>" + escHtml(pod.name) + "</code>, one replica of <code>" +
        escHtml(dep.name) + "</code>. Traffic reached it through the service mesh on port " + dep.port + ".</p>" +
        '<p><span class="pill"><span class="dot"></span>Running · up ' + up + "s</span></p>" +
        '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">Container environment</h2>' + mockEnvTable(dep, pod) + "</div>" +
        '<div class="card"><h2 style="font-size:14px;margin:0 0 8px">From another container</h2>' +
        "<pre>curl $MESH_URL/__svc/" + escHtml(dep.ns) + "/" + escHtml(dep.name) + "/health</pre></div>",
      pod,
    ),
  };
}

export function mockServiceDoc(svc: any, endpoints: any[]) {
  const responses = endpoints.map((e) => {
    const dep = deploymentById(svc.depId);
    const r = dep ? mockDoc(dep, e.pod) : { status: 200, type: "text/html", body: "<p>no deployment</p>" };
    return { pod: e.pod.name, port: e.port, status: r.status, doc: r.body };
  });
  const data = JSON.stringify(responses).replace(/</g, "\\u003c");
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>' + MOCK_CSS +
    ".bar{position:sticky;top:0;z-index:2;background:#0f1319;color:#cbd5e1;padding:10px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-bottom:1px solid #232a34;font:12px ui-sans-serif,system-ui}" +
    ".bar b{font-size:12.5px;color:#e5e7eb}.ep{background:#1b212a;border:1px solid #2c3440;color:#c3cbd6;border-radius:5px;padding:3px 8px;cursor:pointer;font:11px ui-monospace,monospace}" +
    ".ep.on{background:#1d4ed8;border-color:#3b82f6;color:#fff}.meta{color:#7d8797;font-size:11px;margin-left:auto}iframe{width:100%;height:calc(100vh - 41px);border:0;display:block;background:#f6f7f9}</style></head><body>" +
    '<div class="bar"><b>' + escHtml(svc.ns) + "/" + escHtml(svc.name) + "</b><span class=\"meta\">" + endpoints.length +
    " endpoints · round robin</span></div>" +
    '<div class="bar" id="tabs" style="padding-top:6px;padding-bottom:6px"></div><iframe id="view"></iframe>' +
    '<script>(function(){var R=' + data + ';var f=document.getElementById("view"),t=document.getElementById("tabs");' +
    'function show(i){f.srcdoc=R[i].doc;Array.prototype.forEach.call(t.children,function(b,j){b.className="ep"+(j===i?" on":"")})}' +
    'R.forEach(function(r,i){var b=document.createElement("button");b.className="ep";b.textContent=r.pod+" :"+r.port;b.onclick=function(){show(i)};t.appendChild(b)});' +
    "if(R.length)show(0);})();<\/script></body></html>"
  );
}

export function simLogLine(dep: any, pod: any) {
  const img = imageOf(dep);
  const t = stamp();
  if (img.id === "worker") return t + "  [worker] tick · queue=" + randInt(0, 3) + " · heap=" + rand(24, 48).toFixed(1) + "MiB";
  if (img.id === "api-node") return t + "  GET /items 200 " + randInt(1, 9) + "ms · " + pick(["200", "304"]) + " cached";
  if (img.id === "echo-server") return t + "  GET /echo 200 " + randInt(1, 5) + "ms";
  if (img.id === "crashloop-demo") return t + "  [warn] health probe slow (" + randInt(400, 1200) + "ms)";
  return t + "  GET " + pick(["/", "/health", "/favicon.ico"]) + " 200 " + randInt(1, 12) + "ms";
}

export function seedLogs(dep: any, pod: any) {
  const img = imageOf(dep);
  const lines = [
    stamp() + "  [pod] " + pod.name + " starting (image=" + imageRef(dep) + ")",
    stamp() + "  [pod] namespace=" + dep.ns + " port=" + dep.port + " mesh=http://mesh:7070",
  ];
  if (img.port === 0) lines.push(stamp() + "  [pod] worker started, no listening port");
  else lines.push(stamp() + "  [pod] listening on :" + pod.port);
  if (dep.env && Object.keys(dep.env).length) lines.push(stamp() + "  [pod] env " + Object.keys(dep.env).join(", "));
  return lines;
}

export function pushLog(pod: any, line: string) {
  if (!pod.logs) pod.logs = [];
  pod.logs.push(line.replace(/\r/g, "").replace(/\x1b\[[0-9;]*m/g, ""));
}

export function updateStats() {
  const running = S.pods.filter((p) => p.status === "Running");
  S.stats.cpu = running.reduce((a, p) => a + (p.cpu || 0), 0);
  S.stats.mem = running.reduce((a, p) => a + (p.mem || 0), 0);
}

/* ============================================================
   WebContainer runtime — real Node.js containers in the browser
   ============================================================ */
function dirnameOf(p: string) {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export class WebContainerRuntime {
  kind = "webcontainer";
  wc: WebContainer;
  meshUrl = "";
  meshInternal = "http://localhost:7070";
  routes: any = { services: {} };
  access: string[] = [];
  procs = new Map<string, any>();
  urls = new Map<number, string>();
  waiters = new Map<number, (url: string) => void>();
  onPodExit: (pod: any) => void = () => {};
  onChange: () => void = () => {};
  log: (line: string) => void = () => {};
  nextPort = 3100;
  usedPorts = new Set<number>();
  ticker: any = null;
  ctlTimer: any = null;
  ctlBusy = false;
  lastStateJson = "";
  lastAccessRaw = "";
  tickCount = 0;
  fsQueue: Promise<any> = Promise.resolve();
  pendingFs = new Map<string, { content: string | null; at: number }>();
  scanBusy = false;
  closed = false;

  constructor(wc: WebContainer) {
    this.wc = wc;
  }

  static async create(log: (line: string) => void = () => {}) {
    if (window.self !== window.top) {
      throw new Error("LensLite is embedded in an iframe without the permissions WebContainers needs. Open it directly.");
    }
    if (!window.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
      throw new Error(
        "This page is not cross-origin isolated. WebContainers require COOP: same-origin and COEP: require-corp response headers — serve index.html with the provided _headers file (Cloudflare Workers/Pages read it automatically), then reload.",
      );
    }
    log("Requesting a WebContainer VM (real Node.js runtime)…");
    const wc = await WebContainer.boot({ coep: "require-corp", workdirName: "lenslite" });
    const rt = new WebContainerRuntime(wc);
    rt.log = log;
    await rt.init();
    return rt;
  }

  emit() {
    try {
      this.onChange();
    } catch {
      /* reactive updates are non-fatal */
    }
  }
  allocPort() {
    while (this.usedPorts.has(this.nextPort)) this.nextPort++;
    const p = this.nextPort++;
    this.usedPorts.add(p);
    return p;
  }
  releasePort(p: number) {
    if (p) this.usedPorts.delete(p);
  }
  pipe(proc: any, fn: (chunk: string) => void) {
    try {
      proc.output.pipeTo(new WritableStream({ write: (chunk: any) => fn(String(chunk)) })).catch(() => {});
    } catch {
      /* stream already closed */
    }
  }

  async put(path: string, content: string) {
    const dir = dirnameOf(path);
    if (dir && dir !== "/") await this.wc.fs.mkdir(dir, { recursive: true }).catch(() => {});
    await this.wc.fs.writeFile(path, content);
  }
  queueFs(fn: () => Promise<any>) {
    this.fsQueue = this.fsQueue.then(fn).catch(() => {});
    return this.fsQueue;
  }

  async init() {
    this.wc.on("server-ready", (port: number, url: string) => {
      this.urls.set(port, url);
      const w = this.waiters.get(port);
      if (w) {
        this.waiters.delete(port);
        w(url);
      }
    });
    for (const d of ["/mesh", "/mesh/ctl", "/mesh/stats", "/runtime", "/work", "/work/manifests", "/volumes"]) {
      await this.wc.fs.mkdir(d, { recursive: true });
    }
    await this.wc.fs.writeFile("/mesh/mesh.js", meshSrc);
    await this.wc.fs.writeFile("/mesh/task.js", taskSrc);
    await this.wc.fs.writeFile("/mesh/kube-core.js", kubeCoreSrc);
    await this.wc.fs.writeFile("/mesh/shell.js", shellSrc);
    await this.wc.fs.writeFile("/runtime/server.js", serverSrc);
    await this.wc.fs.writeFile("/mesh/routes.json", JSON.stringify({ services: {} }));

    /* Restore persisted volume files and terminal workspace into the VM. */
    for (const f of volFilesSnapshot()) {
      await this.put("/volumes/" + f.ns + "/" + f.name + (f.path === "/" ? "" : f.path), f.content);
    }
    for (const f of vfsSnapshot()) {
      await this.put(f.path, f.content);
    }
    if (!vfsSnapshot().length) {
      await this.put("/work/hello.js", 'console.log("hello from Node " + process.version + " inside WebContainer");\n');
    }
    await this.wc.fs.writeFile("/mesh/state.json", JSON.stringify(stateSnapshot()));
    this.log("Filesystem ready · spawning service mesh (node /mesh/mesh.js)…");
    const meshProc = await this.wc.spawn("node", ["mesh.js"], { cwd: "/mesh", env: { MESH_PORT: "7070" } });
    this.pipe(meshProc, (chunk) => {
      chunk.split("\n").filter(Boolean).forEach((l) => this.log(l.trim()));
    });
    meshProc.exit.then((code: number) => {
      if (!this.closed) this.log("mesh process exited with code " + code);
    });
    this.meshUrl = await this.waitPort(7070, 45000);
    this.log("Service mesh ready · " + this.meshUrl.replace(/^https?:\/\//, ""));

    setFsMirror({
      writeVol: (ns, name, p, content) => {
        const full = "/volumes/" + ns + "/" + name + p;
        this.pendingFs.set(full, { content, at: now() });
        void this.queueFs(() => this.put(full, content));
      },
      removeVol: (ns, name, p) => {
        const base = "/volumes/" + ns + "/" + name + (p === "/" ? "" : p);
        this.pendingFs.set(base, { content: null, at: now() });
        void this.queueFs(async () => {
          try { await this.wc.fs.rm(base, { recursive: true }); } catch { /* already gone */ }
        });
      },
      writeVfs: (p, content) => {
        this.pendingFs.set(p, { content, at: now() });
        void this.queueFs(() => this.put(p, content));
      },
      removeVfs: (p) => {
        this.pendingFs.set(p, { content: null, at: now() });
        void this.queueFs(async () => {
          try { await this.wc.fs.rm(p, { recursive: true }); } catch { /* already gone */ }
        });
      },
    });
    this.startTicker();
  }

  waitPort(port: number, timeout = 30000): Promise<string> {
    if (this.urls.has(port)) return Promise.resolve(this.urls.get(port)!);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(port);
        reject(new Error("timed out waiting for port " + port));
      }, timeout);
      this.waiters.set(port, (url) => {
        clearTimeout(t);
        resolve(url);
      });
    });
  }

  startTicker() {
    clearInterval(this.ticker);
    this.ticker = setInterval(() => { void this.tick(); }, 650);
    clearInterval(this.ctlTimer);
    this.ctlTimer = setInterval(() => { void this.ctlPump(); }, 110);
    void this.tick();
  }

  async tick() {
    if (this.closed) return;
    this.tickCount++;
    try { await this.syncStateNow(); } catch { /* retry next tick */ }
    await this.refreshPods();
    if (this.tickCount % 2 === 0) {
      await this.refreshAccess();
      await this.scanDisk();
    }
  }

  /* ---------- real process metrics from /mesh/stats ---------- */
  async refreshPods() {
    let changed = false;
    for (const pod of S.pods) {
      if (pod.status !== "Running") continue;
      try {
        const raw = await this.wc.fs.readFile("/mesh/stats/" + pod.ns + "__" + pod.name + ".json", "utf8");
        const st = JSON.parse(raw);
        const cpu = Math.max(0, Number(st.cpuMilli) || 0);
        const mem = Math.max(0, Number(st.rss) || 0);
        if (Math.abs((pod.cpu || 0) - cpu) > 0.5 || Math.abs((pod.mem || 0) - mem) > 65536) {
          pod.cpu = cpu;
          pod.mem = mem;
          changed = true;
        }
      } catch {
        /* process may still be starting or exiting */
      }
    }
    updateStats();
    if (changed) this.emit();
  }

  async refreshAccess() {
    try {
      const raw = await this.wc.fs.readFile("/mesh/access.log", "utf8").catch(() => "");
      if (raw === this.lastAccessRaw) return;
      this.lastAccessRaw = raw;
      const lines = raw.split("\n").filter(Boolean);
      this.access = lines;
      S.access = lines.slice();
    } catch {
      /* mesh access log is best-effort */
    }
  }

  /* ---------- filesystem → console state (captures terminal writes) ---------- */
  async scanDisk() {
    if (this.scanBusy) return;
    this.scanBusy = true;
    try {
      const t = now();
      for (const [k, v] of Array.from(this.pendingFs)) if (t - v.at > 6000) this.pendingFs.delete(k);
      const disk: Record<string, string> = {};
      const podDirs = new Set(S.pods.map((p) => "/work/" + p.ns + "/" + p.name));
      await this.walk("/volumes", disk, podDirs);
      await this.walk("/work", disk, podDirs);
      const keepVol = new Set<string>();
      const keepVfs = new Set<string>();
      for (const k of this.pendingFs.keys()) {
        if (k.startsWith("/volumes/")) keepVol.add(k.slice("/volumes/".length));
        else if (k.startsWith("/work/")) keepVfs.add(k);
      }
      const vols: { ns: string; name: string; path: string; content: string }[] = [];
      const vfs: { path: string; content: string }[] = [];
      for (const [full, content] of Object.entries(disk)) {
        if (this.pendingFs.has(full)) continue;
        if (full.startsWith("/volumes/")) {
          const rest = full.slice("/volumes/".length).split("/");
          if (rest.length >= 3) {
            const ns = rest[0], name = rest[1];
            vols.push({ ns, name, path: "/" + rest.slice(2).join("/"), content });
          }
        } else if (full.startsWith("/work/")) {
          vfs.push({ path: full, content });
        }
      }
      syncDiskVolumes(vols, keepVol);
      syncDiskVfs(vfs, keepVfs);
    } catch {
      /* retry next scan */
    } finally {
      this.scanBusy = false;
    }
  }
  async walk(dir: string, out: Record<string, string>, skipDirs?: Set<string>) {
    let ents: any[] = [];
    try {
      ents = await this.wc.fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const name = typeof e === "string" ? e : e.name;
      const p = dir === "/" ? "/" + name : dir + "/" + name;
      const isDir = typeof e === "string" ? false : e.isDirectory();
      if (isDir) {
        if (skipDirs && skipDirs.has(p)) continue;
        await this.walk(p, out, skipDirs);
      } else {
        try {
          out[p] = await this.wc.fs.readFile(p, "utf8");
        } catch {
          /* binary or vanished file */
        }
      }
    }
  }

  /* ---------- state file + control bridge for the kube-core shell ---------- */
  async syncStateNow() {
    if (!this.wc) return;
    try {
      const json = JSON.stringify(stateSnapshot());
      if (json === this.lastStateJson) return;
      this.lastStateJson = json;
      await this.wc.fs.writeFile("/mesh/state.json", json);
    } catch {
      /* bridge keeps last good copy */
    }
  }
  async ctlPump() {
    if (this.ctlBusy || this.closed) return;
    this.ctlBusy = true;
    try {
      let names: string[] = [];
      try {
        names = await this.wc.fs.readdir("/mesh/ctl");
      } catch {
        names = [];
      }
      for (const n of names) {
        if (!/^req-.*\.json$/.test(n)) continue;
        let req: any = null;
        try {
          req = JSON.parse(await this.wc.fs.readFile("/mesh/ctl/" + n, "utf8"));
        } catch {
          continue;
        }
        if (!req || !req.id) continue;
        try { await this.wc.fs.rm("/mesh/ctl/" + n); } catch { /* raced */ }
        let res: any;
        try {
          res = await executeCtl(req.op, req.payload || {});
        } catch (e: any) {
          res = { ok: false, message: e && e.message ? e.message : String(e) };
        }
        try { await this.syncStateNow(); } catch { /* best effort */ }
        try {
          await this.wc.fs.writeFile("/mesh/ctl/res-" + req.id + ".json", JSON.stringify(res));
        } catch {
          /* shell timed out */
        }
      }
    } finally {
      this.ctlBusy = false;
    }
  }

  /* ---------- pod lifecycle: every pod is a real Node process ---------- */
  async startPod(pod: any, dep: any) {
    const img = imageOf(dep);
    pod.status = "Pending";
    pod.ready = false;
    pod.url = null;
    pod.startedAt = now();
    pod.cpu = 0;
    pod.mem = 0;
    this.emit();
    const dir = "/work/" + pod.ns + "/" + pod.name;
    await this.wc.fs.mkdir(dir, { recursive: true });
    const code = img.custom ? dep.code || 'console.log("empty custom image");' : serverSrc;
    await this.wc.fs.writeFile(dir + "/server.js", code);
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
    let proc: any;
    try {
      proc = await this.wc.spawn("node", ["server.js"], { cwd: dir, env });
    } catch (e: any) {
      pushLog(pod, stamp() + "  [pod] spawn failed: " + (e && e.message ? e.message : String(e)));
      pod.status = "CrashLoopBackOff";
      pod.ready = false;
      this.emit();
      this.onPodExit(pod);
      return;
    }
    this.procs.set(pod.id, proc);
    this.pipe(proc, (chunk) => {
      chunk.split("\n").forEach((raw) => {
        const l = raw.replace(/\r$/, "");
        if (l) pushLog(pod, l);
      });
      this.emit();
    });
    proc.exit.then((exitCode: number) => {
      if (this.procs.get(pod.id) !== proc) return;
      this.procs.delete(pod.id);
      if (pod.status === "Terminating") return;
      try { void this.wc.fs.rm("/mesh/stats/" + pod.ns + "__" + pod.name + ".json"); } catch { /* ignore */ }
      pushLog(pod, stamp() + "  [pod] process exited with code " + exitCode);
      pod.status = "CrashLoopBackOff";
      pod.ready = false;
      pod.url = null;
      pod.cpu = 0;
      pod.mem = 0;
      pod.restarts = (pod.restarts || 0) + 1;
      this.emit();
      this.onPodExit(pod);
    });
    if (img.port) {
      const url = await Promise.race([
        this.waitPort(pod.port, 30000).catch(() => null),
        proc.exit.then(() => null),
      ]);
      if (pod.status === "Terminating") return;
      if (url) {
        pod.url = url;
        pod.status = "Running";
        pod.ready = true;
        pushLog(pod, stamp() + "  [pod] " + pod.name + " is live on :" + pod.port + " (" + dep.name + ", " + dep.image + ")");
      } else if (pod.status !== "CrashLoopBackOff") {
        pushLog(pod, stamp() + "  [pod] process never bound port " + pod.port);
        pod.status = "CrashLoopBackOff";
        pod.ready = false;
        try { proc.kill(); } catch { /* already gone */ }
        this.emit();
        this.onPodExit(pod);
        return;
      }
    } else {
      await sleep(120);
      if (pod.status === "Terminating") return;
      if (pod.status !== "CrashLoopBackOff") {
        pod.status = "Running";
        pod.ready = true;
        pushLog(pod, stamp() + "  [pod] " + pod.name + " started as worker on " + (pod.nodeName || "node"));
      }
    }
    this.emit();
  }

  async stopPod(pod: any) {
    pod.status = "Terminating";
    pod.ready = false;
    this.emit();
    const proc = this.procs.get(pod.id);
    if (proc) {
      this.procs.delete(pod.id);
      try { proc.kill(); } catch { /* ignore */ }
      const res = await Promise.race([proc.exit.catch(() => "killerr"), sleep(1200).then(() => "timeout")]);
    }
    try { await this.wc.fs.rm("/mesh/stats/" + pod.ns + "__" + pod.name + ".json"); } catch { /* ignore */ }
    this.releasePort(pod.port);
    await sleep(100);
  }

  async syncRoutes(routes: any) {
    this.routes = routes || { services: {} };
    await this.wc.fs.writeFile("/mesh/routes.json", JSON.stringify(this.routes)).catch(() => {});
  }

  async runCheck(svcKey: string, path: string) {
    const url = this.meshInternal.replace(/\/$/, "") + "/__svc/" + svcKey + (path || "/");
    let out = "";
    try {
      const proc = await this.wc.spawn("node", ["task.js", url], { cwd: "/mesh" });
      this.pipe(proc, (chunk) => { out += chunk; });
      const code = await Promise.race([
        proc.exit,
        sleep(9000).then(() => {
          try { proc.kill(); } catch { /* ignore */ }
          return 124;
        }),
      ]);
      await sleep(80);
      return { output: out || "(no output — the probe was killed)", code };
    } catch (e: any) {
      return { output: "probe failed: " + (e && e.message ? e.message : String(e)), code: 1 };
    }
  }

  readAccess() {
    return this.access;
  }

  getServiceUrl(svc: any) {
    return this.meshUrl ? this.meshUrl.replace(/\/$/, "") + "/__svc/" + svc.ns + "/" + svc.name + "/" : null;
  }

  getPodUrl(pod: any) {
    if (!this.meshUrl) return null;
    if (pod.url) return pod.url;
    /* A pod without its own direct URL still answers through a service pointing at it. */
    const svc = S.services.find((s) => s.ns === pod.ns && s.depId === pod.depId);
    if (svc) return this.getServiceUrl(svc);
    return null;
  }

  previewDoc(kind: string, target: any) {
    return (
      '<!doctype html><body style="margin:0;display:grid;place-items:center;height:100vh;background:#0f1216;color:#7c8492;font:13px ui-sans-serif,system-ui">' +
      "No live URL yet for this " + kind + " — wait for the container to finish starting." +
      "</body>"
    );
  }

  async readAccessAsync() {
    await this.refreshAccess();
    return this.access;
  }
}

export type Runtime = WebContainerRuntime;

let runtimeInstance: WebContainerRuntime | null = null;
export function getRuntime() {
  return runtimeInstance;
}
export function setRuntime(rt: WebContainerRuntime | null) {
  runtimeInstance = rt;
}
