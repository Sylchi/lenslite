'use strict';
/* LensLite service mesh — runs inside the WebContainer.
   Routes requests by service name to the backing pod ports. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.MESH_PORT || 7070);
/* The fs API is rooted at the WebContainer workdir, but Node processes see the
   real filesystem — so resolve files relative to this script. */
const ROUTES_FILE = path.join(__dirname, 'routes.json');
const LOG_FILE = path.join(__dirname, 'access.log');

let routes = { services: {} };
function readRoutes() {
  try {
    const next = JSON.parse(fs.readFileSync(ROUTES_FILE, 'utf8'));
    if (next && next.services) routes = next;
  } catch (e) { /* file may be mid-write */ }
}
readRoutes();
setInterval(readRoutes, 400);

const rr = Object.create(null);
let logWrites = 0;
function log(line) {
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
    logWrites++;
    if (logWrites % 200 === 0 && fs.statSync(LOG_FILE).size > 200000) fs.writeFileSync(LOG_FILE, '');
  } catch (e) {}
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function ts() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function home(res) {
  const list = Object.values(routes.services || {});
  const rows = list.length
    ? list.map((s) => {
        const n = (s.targets || []).length;
        return '<tr><td><a href="/__svc/' + esc(s.ns) + '/' + esc(s.name) + '/">' + esc(s.ns) + ' / ' + esc(s.name) + '</a></td>' +
          '<td class="n">' + n + '</td><td><code>' + esc(s.clusterIP || '') + '</code></td>' +
          '<td>' + (s.targets || []).map((t) => '<span class="chip">' + esc(t.pod) + ':' + t.port + '</span>').join(' ') + '</td></tr>';
      }).join('')
    : '<tr><td colspan="4" class="empty">No services yet. Create one from the console.</td></tr>';
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><meta charset="utf-8"><title>LensLite mesh</title><style>' +
    'body{font:13px/1.5 ui-sans-serif,system-ui;background:#14171c;color:#d4d8df;padding:40px;margin:0}' +
    'h1{font-size:18px;margin:0 0 4px}p{color:#8b93a1;margin:0 0 22px;font-size:12.5px}' +
    'table{border-collapse:collapse;width:100%;max-width:900px}th{text-align:left;font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:#7c8492;padding:0 12px 8px}' +
    'td{padding:9px 12px;border-top:1px solid #272c35;vertical-align:top}td.n{width:60px;color:#8b93a1}' +
    'a{color:#60a5fa;text-decoration:none}a:hover{text-decoration:underline}code{font-family:ui-monospace,monospace;color:#9aa4b2;font-size:11.5px}' +
    '.chip{display:inline-block;border:1px solid #2f3641;background:#1d222a;border-radius:4px;padding:1px 5px;margin:1px 0;font-family:ui-monospace,monospace;font-size:11px;color:#b9c1cd}' +
    '.empty{color:#7c8492;padding:24px 12px}</style></head><body><h1>LensLite service mesh</h1>' +
    '<p>Stable in-cluster DNS-ish names for your containers. Requests are round-robin load balanced.</p>' +
    '<table><thead><tr><th>Service</th><th>Endpoints</th><th>Cluster IP</th><th>Backends</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<p style="margin-top:22px">Try <code>/__svc/&lt;namespace&gt;/&lt;service&gt;/</code> or call <code>/call?svc=&lt;ns&gt;/&lt;service&gt;&amp;path=/health</code> from inside a container.</p>' +
    '</body></html>');
}

function proxy(req, res, svc, rest, search) {
  const targets = (svc.targets || []).filter((t) => t && t.port);
  if (!targets.length) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'no ready endpoints', service: svc.ns + '/' + svc.name }));
    return;
  }
  const key = svc.ns + '/' + svc.name;
  const i = (rr[key] = ((rr[key] || 0) + 1) % targets.length);
  const target = targets[i];
  const started = Date.now();
  const path = (rest || '/') + (search || '');
  const upstream = http.request({
    host: '127.0.0.1',
    port: target.port,
    path: path,
    method: req.method,
    headers: Object.assign({}, req.headers, { host: '127.0.0.1:' + target.port }),
  }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
    up.on('end', () => log(ts() + '  ' + req.method + ' ' + svc.ns + '/' + svc.name + path + '  ->  ' + target.pod + ':' + target.port + '  ' + up.statusCode + '  ' + (Date.now() - started) + 'ms'));
  });
  upstream.on('error', (err) => {
    log(ts() + '  ' + req.method + ' ' + svc.ns + '/' + svc.name + path + '  ->  ' + target.pod + ':' + target.port + '  502  ' + err.message);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'upstream unreachable', target: target.pod, port: target.port, detail: err.message }));
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mesh.local');

  if (url.pathname === '/healthz' || url.pathname === '/__mesh/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, services: Object.keys(routes.services || {}).length, uptime: Math.round(process.uptime()) }));
    return;
  }
  if (url.pathname === '/__mesh/routes') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(routes, null, 2));
    return;
  }

  const m = url.pathname.match(/^\/__svc\/([^/]+)\/([^/]+)(\/.*)?$/);
  if (m) {
    const svc = (routes.services || {})[m[1] + '/' + m[2]];
    if (!svc) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'service not found', service: m[1] + '/' + m[2], known: Object.keys(routes.services || {}) }));
      return;
    }
    proxy(req, res, svc, m[3] || '/', url.search);
    return;
  }

  if (url.pathname === '/') { home(res); return; }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found', path: url.pathname }));
});

server.listen(PORT, () => console.log('[mesh] listening on :' + PORT));
process.on('uncaughtException', (e) => console.log('[mesh] uncaught: ' + e.message));