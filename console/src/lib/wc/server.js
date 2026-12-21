'use strict';
/* LensLite container runtime shim — one real Node process per pod inside the
   WebContainer. IMAGE selects the app; custom images ship their own server.js. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const IMAGE = process.env.IMAGE || 'hello-node';
const POD = process.env.POD_NAME || 'pod';
const NS = process.env.NAMESPACE || 'default';
const DEP = process.env.DEPLOYMENT || 'app';
const PORT = Number(process.env.PORT || 3000);
const MESH = process.env.MESH_URL || '';
const STARTED = Date.now();
let EXTRA = {};
try { EXTRA = JSON.parse(process.env.ENV_JSON || '{}'); } catch (e) {}
let MOUNTS = [];
try { MOUNTS = JSON.parse(process.env.MOUNTS_JSON || '[]'); } catch (e) {}

/* WebContainer's fs API is rooted at the workdir; Node processes see it at a
   real mount point. This process runs in <root>/work/<ns>/<pod>. */
const ROOT = path.resolve(process.cwd(), '../../..');
const VOL_ROOT = path.join(ROOT, 'volumes', NS);
const STATS_FILE = path.join(ROOT, 'mesh', 'stats', NS + '__' + POD + '.json');

const clock = () => new Date().toISOString().slice(11, 19);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const CSS = 'body{margin:0;font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2430;background:#f6f7f9}' +
  '.wrap{max-width:760px;margin:0 auto;padding:56px 24px 80px}' +
  '.eyebrow{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#6b7280;font-weight:600}' +
  'h1{font-size:34px;line-height:1.15;letter-spacing:-.02em;margin:10px 0 12px;font-weight:700}' +
  'h2{font-size:17px;margin:0 0 10px}p{color:#4b5563;margin:0 0 14px}' +
  '.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px;margin-top:18px;box-shadow:0 1px 2px rgba(16,24,40,.04)}' +
  'table{width:100%;border-collapse:collapse;font-size:12.5px}td{padding:5px 0;border-top:1px solid #f0f1f4;vertical-align:top}' +
  'td:first-child{color:#6b7280;width:42%}code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}' +
  '.pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;background:#ecfdf5;color:#047857;padding:3px 9px;font-size:11.5px;font-weight:600}' +
  '.dot{width:6px;height:6px;border-radius:99px;background:#10b981}' +
  '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-top:18px}' +
  '.tile{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px}.tile b{display:block;font-size:13px;margin-bottom:4px}.tile span{font-size:12px;color:#6b7280}' +
  '.hero{background:linear-gradient(135deg,#1e293b,#0f172a);color:#fff;border-radius:16px;padding:34px;margin-bottom:18px}' +
  '.hero p{color:#cbd5e1;margin:0}.hero h1{color:#fff;margin-top:6px}' +
  '.pod{position:fixed;right:14px;bottom:12px;background:#111827;color:#9ca3af;font:11px ui-monospace,monospace;padding:5px 9px;border-radius:6px;opacity:.85}' +
  'a{color:#2563eb}.btn{display:inline-block;background:#111827;color:#fff;text-decoration:none;padding:8px 14px;border-radius:8px;font-size:12.5px;font-weight:600}' +
  'pre{background:#0f172a;color:#e2e8f0;padding:14px;border-radius:10px;overflow:auto;font-size:12px}';

function shell(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(title) + '</title><style>' + CSS + '</style></head><body><div class="wrap">' + body + '</div>' +
    '<div class="pod">' + esc(POD) + ' · ' + esc(NS) + '</div></body></html>';
}
function sendHtml(res, code, body) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj, null, 2));
}
function envRows() {
  const base = { POD_NAME: POD, NAMESPACE: NS, DEPLOYMENT: DEP, IMAGE: IMAGE, PORT: String(PORT), MESH_URL: MESH };
  const all = Object.assign(base, EXTRA);
  return Object.keys(all).map((k) => '<tr><td><code>' + esc(k) + '</code></td><td><code>' + esc(all[k]) + '</code></td></tr>').join('');
}
function uptime() {
  const s = Math.round((Date.now() - STARTED) / 1000);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
}
function mountRows() {
  if (!MOUNTS.length) return '<tr><td colspan="3" style="color:#6b7280">No volumes mounted</td></tr>';
  return MOUNTS.map((m) => '<tr><td><code>/volumes/' + esc(NS) + '/' + esc(m.claim) + '</code></td><td><code>' + esc(m.mountPath || '/' + m.claim) + '</code></td><td><code>' + esc(m.claim) + '</code></td></tr>').join('');
}

function helloPage() {
  return shell('Hello from ' + DEP, '<div class="eyebrow">LensLite deployment</div>' +
    '<h1>Hello from the mesh 👋</h1>' +
    '<p>This page is served by <code>' + esc(POD) + '</code>, one replica of the <code>' + esc(DEP) + '</code> deployment. ' +
    'Traffic reaches it through the service mesh on port ' + PORT + '.</p>' +
    '<p><span class="pill"><span class="dot"></span>Running · up ' + uptime() + '</span></p>' +
    '<div class="card"><h2>Container environment</h2><table>' + envRows() + '</table></div>' +
    '<div class="card"><h2>From another container</h2>' +
    '<p>Containers can reach this workload without knowing pod names or ports:</p>' +
    '<pre>curl $MESH_URL/__svc/' + esc(NS) + '/' + esc(DEP) + '/health</pre>' +
    '<p style="margin-top:12px"><a class="btn" href="/health">Health check</a></p></div>');
}
function staticPage() {
  return shell('Northwind · static site', '<div class="hero"><div class="eyebrow" style="color:#93c5fd">Northwind labs</div>' +
    '<h1>Ship faster on the edge.</h1><p>A tiny static site, served from a container you just deployed.</p></div>' +
    '<div class="grid"><div class="tile"><b>Zero config</b><span>Every pod gets a port and a mesh identity automatically.</span></div>' +
    '<div class="tile"><b>Observable</b><span>Logs, restarts and endpoints are streamed to the console.</span></div>' +
    '<div class="tile"><b>Composable</b><span>Point a service at this deployment and scale it up.</span></div></div>' +
    '<div class="card"><h2>Served by</h2><table>' + envRows() + '</table></div>' +
    '<div class="card"><h2>Mounted volumes</h2><table>' + mountRows() + '</table></div>');
}
function apiInfo() {
  return {
    service: DEP, pod: POD, namespace: NS, image: IMAGE, uptime: uptime(),
    endpoints: ['/', '/health', '/items', '/call?svc=<ns>/<service>&path=/health'],
  };
}
function apiPage() {
  return shell('API · ' + DEP, '<div class="eyebrow">JSON API</div><h1>' + esc(DEP) + '</h1>' +
    '<p>Responding on <code>:' + PORT + '</code> from <code>' + esc(POD) + '</code>.</p>' +
    '<div class="card"><h2>GET /</h2><pre>' + esc(JSON.stringify(apiInfo(), null, 2)) + '</pre></div>' +
    '<div class="card"><h2>Call another service</h2><p>This pod can resolve other services through the mesh:</p>' +
    '<pre>curl "$MESH_URL/__svc/' + esc(NS) + '/hello-node/health"</pre></div>');
}

/* ---------- mounted volume serving ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.xml': 'application/xml',
};
function safeRel(p) {
  const norm = path.posix.normalize('/' + String(p || '/')).replace(/^(\.\.\/)+/, '');
  return norm;
}
function readVolumeFile(claim, rel) {
  const base = path.join(VOL_ROOT, claim);
  const abs = path.join(base, safeRel(rel));
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  try { if (!fs.statSync(abs).isFile()) return null; return fs.readFileSync(abs); } catch (e) { return null; }
}
function tryServeVolume(reqPath, res) {
  if (!MOUNTS.length) return false;
  const reqNorm = safeRel(decodeURIComponent(reqPath));
  const candidates = [];
  for (const m of MOUNTS) {
    const claim = m.claim || m.name;
    if (!claim) continue;
    if (!fs.existsSync(path.join(VOL_ROOT, claim))) continue;
    const mp = safeRel(m.mountPath || '/' + claim);
    let rel = null;
    if (mp === '/') rel = reqNorm;
    else if (reqNorm === mp) rel = '/';
    else if (reqNorm.startsWith(mp + '/')) rel = reqNorm.slice(mp.length);
    /* also expose the claim root directly for static sites mounted elsewhere */
    candidates.push({ claim, rel: rel != null ? rel : reqNorm });
    if (rel != null) candidates.push({ claim, rel });
    candidates.push({ claim, rel: reqNorm });
  }
  for (const c of candidates) {
    let rel = c.rel;
    if (!rel || rel === '/') rel = '/index.html';
    let data = readVolumeFile(c.claim, rel);
    if (data == null && !path.extname(rel)) data = readVolumeFile(c.claim, rel + '/index.html');
    if (data != null) {
      const type = MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-served-from': 'pvc/' + NS + '/' + c.claim + rel });
      res.end(req.method === 'HEAD' ? undefined : data);
      return true;
    }
  }
  return false;
}

function callUpstream(svc, p, res) {
  if (!MESH) { sendJson(res, 500, { error: 'MESH_URL is not set' }); return; }
  const target = MESH + '/__svc/' + svc + (p || '/');
  const started = Date.now();
  const req = http.get(target, (up) => {
    let body = '';
    up.on('data', (c) => { body += c; if (body.length > 8000) up.destroy(); });
    up.on('end', () => sendJson(res, 200, {
      from: POD, target: svc, url: target, status: up.statusCode,
      latency: (Date.now() - started) + 'ms', body: body.slice(0, 4000),
    }));
  });
  req.on('error', (e) => sendJson(res, 502, { from: POD, target: svc, error: e.message }));
}

function handler(req, res) {
  const t0 = Date.now();
  const url = new URL(req.url, 'http://pod.local');
  const done = () => console.log(clock() + '  ' + req.method + ' ' + url.pathname + url.search + '  ' + res.statusCode + '  ' + (Date.now() - t0) + 'ms');

  if (url.pathname === '/__stats') {
    sendJson(res, 200, { pod: POD, ns: NS, image: IMAGE, uptime: process.uptime(), rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed, mounts: MOUNTS });
    return done();
  }
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    sendJson(res, 200, { ok: true, pod: POD, namespace: NS, deployment: DEP, image: IMAGE, uptime: uptime() });
    return done();
  }
  if (url.pathname === '/api/info') { sendJson(res, 200, apiInfo()); return done(); }
  if (url.pathname === '/call') {
    const svc = url.searchParams.get('svc') || (NS + '/hello-node');
    const p = url.searchParams.get('path') || '/health';
    callUpstream(svc, p, res);
    return setTimeout(done, 50);
  }
  if (IMAGE === 'api-node') {
    if (url.pathname === '/items') {
      sendJson(res, 200, {
        items: [
          { id: 1, name: 'web', replicas: 2, status: 'Running' },
          { id: 2, name: 'worker', replicas: 1, status: 'Running' },
        ], servedBy: POD,
      });
      return done();
    }
    if (url.pathname === '/' || url.pathname === '/index.html') { sendHtml(res, 200, apiPage()); return done(); }
    sendJson(res, 404, { error: 'not found', path: url.pathname, pod: POD });
    return done();
  }
  if (IMAGE === 'echo-server') {
    sendJson(res, 200, { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, pod: POD, namespace: NS });
    return done();
  }
  if (IMAGE === 'static-site') {
    if (url.pathname !== '/health' && url.pathname !== '/healthz' && tryServeVolume(url.pathname, res)) return done();
    sendHtml(res, 200, staticPage());
    return done();
  }
  sendHtml(res, 200, helloPage());
  return done();
}

/* ---------- real process metrics for kubectl top ---------- */
function writeStats() {
  try {
    const el = process.hrtime.bigint();
    if (writeStats.prevNs != null && writeStats.prevCpu) {
      const cur = process.cpuUsage();
      const dCpuUs = (cur.user - writeStats.prevCpu.user) + (cur.system - writeStats.prevCpu.system);
      const dNs = Number(el - writeStats.prevNs);
      const pct = dNs > 0 ? (dCpuUs * 1000 / dNs) * 100 : 0; /* percent of one core */
      writeStats.cpuPct = Math.max(0, Math.round(pct * 10) / 10);
      writeStats.prevCpu = cur;
    } else {
      writeStats.prevCpu = process.cpuUsage();
    }
    writeStats.prevNs = el;
    const mem = process.memoryUsage();
    const body = JSON.stringify({
      pod: POD, ns: NS, pid: process.pid, cpuMilli: Math.round((writeStats.cpuPct || 0) * 10),
      rss: mem.rss, heapUsed: mem.heapUsed, uptime: Math.round(process.uptime()), ts: Date.now(),
    });
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    fs.writeFileSync(STATS_FILE, body);
  } catch (e) { /* stats are best effort */ }
}
setInterval(writeStats, 1000).unref();
writeStats();

if (PORT > 0) {
  http.createServer(handler).listen(PORT, () => console.log(clock() + '  [pod] ' + POD + ' listening on :' + PORT + ' image=' + IMAGE));
} else {
  console.log(clock() + '  [pod] ' + POD + ' started as worker (no port)');
  let n = 0;
  setInterval(() => {
    n++;
    const mb = (process.memoryUsage().rss / 1048576).toFixed(1);
    console.log(clock() + '  [worker] tick ' + n + ' · queue=0 · heap=' + mb + 'MiB');
  }, 4500);
}

if (IMAGE === 'crashloop-demo') {
  setTimeout(() => {
    console.error(clock() + '  [pod] fatal: health probe failed, exiting with code 1');
    process.exit(1);
  }, 18000);
}
process.on('uncaughtException', (e) => {
  console.error(clock() + '  [pod] uncaught: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
