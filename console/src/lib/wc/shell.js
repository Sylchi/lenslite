'use strict';
/* LensLite live terminal shell — runs inside the WebContainer (node shell.js, cwd /mesh).
   Bridges the shared kubectl/shell engine (kube-core.js) to the console page:
     state    <- /mesh/state.json            (written by the page whenever the cluster changes)
     mutations-> /mesh/ctl/req-<id>.json     (page answers with /mesh/ctl/res-<id>.json)
   The page owns the line editor (xterm.js); this process receives whole command
   lines on stdin and answers with text + \x1e control frames on stdout. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const LensKube = require('./kube-core.js');

const MESH = __dirname;
/* WebContainer's fs API is rooted at the workdir (virtual "/"), while Node
   processes see it at a real mount point (/home/lenslite). Virtual paths used
   by the shell ("/work/manifests/greeter.yaml") map through ROOT. */
const ROOT = path.dirname(MESH);
const real = (p) => path.join(ROOT, path.posix.normalize(String(p == null ? '/' : p)).replace(/^\/+/, ''));
const CTL = path.join(MESH, 'ctl');
const STATE_FILE = path.join(MESH, 'state.json');
const io = { write: (s) => { try { process.stdout.write(s); } catch (e) { /* pipe closed */ } } };

try { fs.mkdirSync(CTL, { recursive: true }); } catch (e) {}
/* Drop requests/responses left over from a previous shell process. */
try {
  fs.readdirSync(CTL).forEach((n) => {
    if (/^(req|res)-.*\.json(\.tmp)?$/.test(n)) { try { fs.unlinkSync(path.join(CTL, n)); } catch (e) {} }
  });
} catch (e) {}

let seq = 0;
let lastState = null;

function readState() {
  try { lastState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { /* page may be writing */ }
  return lastState || { ns: 'default', namespaces: ['default', 'dev', 'prod'], deployments: [], pods: [], services: [], events: [], images: [], files: ['manifests/greeter.yaml', 'manifests/worker.yaml'], mode: 'live' };
}

function call(op, payload) {
  return new Promise((resolve) => {
    const id = process.pid + '-' + (++seq) + '-' + Date.now().toString(36);
    const reqPath = path.join(CTL, 'req-' + id + '.json');
    const resPath = path.join(CTL, 'res-' + id + '.json');
    const body = JSON.stringify({ id, op, payload: payload || {}, ts: Date.now() });
    try {
      /* tmp + rename where supported so the page never parses a half-written file */
      try { fs.writeFileSync(reqPath + '.tmp', body); fs.renameSync(reqPath + '.tmp', reqPath); }
      catch (e) { try { fs.writeFileSync(reqPath, body); } catch (e2) {} }
    } catch (e) { resolve({ ok: false, message: 'could not reach the console: ' + e.message }); return; }
    const started = Date.now();
    (function poll() {
      let raw = null;
      try { if (fs.existsSync(resPath)) raw = fs.readFileSync(resPath, 'utf8'); } catch (e) { raw = null; }
      if (raw != null) {
        try { fs.unlinkSync(resPath); } catch (e) {}
        try { resolve(JSON.parse(raw)); } catch (e) { resolve({ ok: false, message: 'the console sent an unreadable response' }); }
        return;
      }
      if (Date.now() - started > 20000) { resolve({ ok: false, message: 'the console did not answer within 20s — keep the LensLite tab open and in front, then try again' }); return; }
      setTimeout(poll, 30);
    })();
  });
}

const host = {
  state: async () => readState(),
  call: call,
  fs: {
    read(p) { try { return fs.readFileSync(real(p), 'utf8'); } catch (e) { return null; } },
    write(p, data) {
      try { const q = real(p); fs.mkdirSync(path.dirname(q), { recursive: true }); fs.writeFileSync(q, String(data)); return true; }
      catch (e) { return false; }
    },
    list(p) {
      try {
        const q = real(p);
        return fs.readdirSync(q, { withFileTypes: true }).map((d) => {
          let size = null;
          if (!d.isDirectory()) { try { size = fs.statSync(path.join(q, d.name)).size; } catch (e) {} }
          return { name: d.name, dir: d.isDirectory(), size };
        });
      } catch (e) { return null; }
    },
    isDir(p) { try { return fs.statSync(real(p)).isDirectory(); } catch (e) { return false; } },
  },
  node(args, cwd, out) {
    const a = args.slice();
    const realCwd = real(cwd || '/work');
    if (!a.length) {
      out.write('node: interactive REPL is not available in this shell — use "node -e \\"code\\"" or "node file.js"\n');
      return 1;
    }
    if (a[0] === '-v' || a[0] === '--version' || a[0] === '-V') { out.write('v' + process.versions.node + '\n'); return 0; }
    if (a[0] === '-e' || a[0] === '--eval' || a[0] === '-p' || a[0] === '--print') {
      const print = a[0] === '-p' || a[0] === '--print';
      const code = a[1] || '';
      try {
        const src = print ? 'return (' + code + '\n);' : code + '\n';
        const fn = vm.runInThisContext('(function (require, module, exports, __filename, __dirname) {' + src + '\n})', { filename: '[eval]' });
        const r = fn(require, module, exports, path.join(realCwd, '[eval]'), realCwd);
        if (print) out.write(String(r) + '\n');
        return 0;
      } catch (e) { out.write((e && e.stack ? e.stack : String(e)) + '\n'); return 1; }
    }
    const file = a.find((x) => x.indexOf('-') !== 0) || '';
    if (!file) { out.write('node: no script specified\n'); return 1; }
    const abs = path.resolve(realCwd, file);
    let ok = false;
    try { ok = fs.statSync(abs).isFile(); } catch (e) {}
    if (!ok) { out.write('node: could not find ' + abs + '\n'); return 1; }
    const oldArgv = process.argv;
    process.argv = ['node', abs].concat(a.slice(a.indexOf(file) + 1));
    try {
      try { delete require.cache[require.resolve(abs)]; } catch (e) {}
      require(abs);
      return 0;
    } catch (e) {
      out.write((e && e.stack ? e.stack : String(e)) + '\n');
      return 1;
    } finally { process.argv = oldArgv; }
  },
};

const shell = new LensKube.Shell(host, io, { cwd: '/work', mode: 'live' });

let buf = '';
let running = false;
let queue = [];

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const line = queue.shift();
    try { await shell.runLine(line); }
    catch (e) { io.write('\x1b[31minternal error: ' + (e && e.message ? e.message : e) + '\x1b[0m\n'); shell.showPrompt(); }
  }
  running = false;
}

/* WebContainer gives spawned processes a TTY: switch stdin to raw mode so the
   pty stops echoing what the page writes (the page already renders the input). */
try { if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true); } catch (e) {}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    let line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.slice(-1) === '\r') line = line.slice(0, -1);
    if (line === '\u0003') {
      /* Ctrl+C: cancel whatever is streaming. Only re-prompt here when the
         shell is idle (line editing was abandoned on the page), and never
         while waiting for heredoc input — the readline loop owns that. */
      const hadHere = !!shell.heredoc;
      shell.cancel();
      if (!running && !hadHere) shell.showPrompt();
      continue;
    }
    queue.push(line);
  }
  /* The page only sends whole lines; while a command is streaming the only
     thing it may send is a cancel line, handled above. */
  pump();
});

process.on('uncaughtException', (e) => {
  io.write('\n\x1b[31m' + String(e && e.message ? e.message : e) + '\x1b[0m\n');
  shell.cancelRequested = false;
  try { shell.showPrompt(); } catch (err) {}
});
process.on('unhandledRejection', (e) => {
  io.write('\n\x1b[31m' + String(e && e.message ? e.message : e) + '\x1b[0m\n');
  try { shell.showPrompt(); } catch (err) {}
});

shell.start();