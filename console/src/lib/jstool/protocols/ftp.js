// ftp.js — PURE JS FTP — RFC 959 — NO node:net, NO TextEncoder
// Codec + Server/Client over pure bytes.
//   - control connection: NVT-ASCII lines "CMD <arg><CRLF>"; every command
//     gets ≥1 reply (§4.2).  Replies are "ccc text<CRLF>" or multi-line
//     "ccc-first\n...\nccc last" with the same code bracketing (§4.2).
//   - data connection: the RFC's separate DTP channel has no TCP here, so it
//     is modeled as a shared in-memory MemoryChannel (full-duplex byte store).
//     PASV → server "listens" on an allocated port; PORT → client registers a
//     channel the server connects out to; the transfer runs over that channel
//     (§3.2, §5.2).  Stream mode: close of the data connection = EOF (§3.4.1).
//   - transfer commands are two-phase: RETR/LIST/NLST send 150 in handle(),
//     push bytes onto the data channel, then 226.  STOR/APPE accept the 150,
//     the client pushes bytes + closes, then finishTransfer() yields 226.
//   - commands per RFC 959 §4.1: USER PASS ACCT CWD CDUP SMNT QUIT REIN PORT
//     PASV TYPE STRU MODE RETR STOR STOU APPE ALLO REST RNFR RNTO ABOR DELE
//     RMD MKD PWD LIST NLST SITE SYST STAT HELP NOOP.  Non-959 (FEAT SIZE
//     MDTM EPSV EPRT) and unimplemented params (MODE B/C, STRU P) are refused
//     with 502/504.
//   - defaults per §5.1: TYPE ASCII non-print, MODE Stream, STRU File.
// Self-test: 'ftp self-test passed' on node + qjs.

import { utf8, utf8Decode } from './hpack.js';

export const CRLF = '\r\n';
const SP = ' ';
const MAX_LINE = 512; // Telnet/control line length cap (§4.2 "some maximum line length")

export class FtpError extends Error { constructor(msg) { super(msg); } }

function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }
function asText(u8) { return utf8Decode(u8); }

// ———— reply codec (§4.2) ————
export function reply(code, text) { return String(code) + SP + text + CRLF; }
// Multi-line: first line "<code>-<first>", middle lines, last line "<code> <last>"
export function multiReply(code, lines) {
  const c = String(code);
  if (!lines || lines.length === 0) return c + SP + c + CRLF;
  let s = c + '-' + lines[0] + CRLF;
  for (let i = 1; i < lines.length - 1; i++) s += lines[i] + CRLF;
  s += c + SP + lines[lines.length - 1] + CRLF;
  return s;
}
// Split a reply byte-stream/string into structural parts.
export function parseFtpReply(text) {
  const t = String(text);
  const out = [];
  let i = 0;
  while (i < t.length) {
    const nl = t.indexOf(CRLF, i);
    if (nl === -1) { out.push(t.slice(i)); break; }
    out.push(t.slice(i, nl));
    i = nl + 2;
  }
  if (out.length === 0) return { code: 0, lines: [] };
  const m = /^(\d{3})-?/.exec(out[0]);
  return { code: m ? parseInt(m[1], 10) : 0, lines: out };
}
export function firstReply(text) {
  const p = parseFtpReply(text);
  return { code: p.code, raw: p.lines[0] || '' };
}

// ———— in-memory data connection (the DTP channel) ————
// One shared object, full-duplex.  Server writes via sSend (RETR/LIST) and
// reads via sRecv (STOR/APPE); the client does the mirror.  close() from the
// sender is EOF in stream mode (§3.4.1).  Both ends see the same buffers, so
// "establishing" a connection (PASV/PORT) is just getting the same instance.
export class MemoryChannel {
  constructor() { this.s2u = new Uint8Array(0); this.u2s = new Uint8Array(0); this.closed = false; }
  sSend(u8) { this.s2u = concat([this.s2u, toU8(u8)]); }
  uSend(u8) { this.u2s = concat([this.u2s, toU8(u8)]); }
  sRecv() { const b = this.u2s; this.u2s = new Uint8Array(0); return b; }
  uRecv() { const b = this.s2u; this.s2u = new Uint8Array(0); return b; }
  close() { this.closed = true; }
}

// ———— virtual file system ————
function normalizePath(p) {
  if (!p) return '/';
  let s = String(p);
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}
function parentDir(p) {
  const clean = normalizePath(p);
  if (clean === '/') return '/';
  const idx = clean.lastIndexOf('/');
  if (idx === 0) return '/';
  return clean.slice(0, idx);
}
function resolvePath(cwd, arg) {
  if (!arg) return cwd;
  if (arg.startsWith('/')) return normalizePath(arg);
  return normalizePath(cwd === '/' ? '/' + arg : cwd + '/' + arg);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function lsTime(d) {
  return MONTHS[d.getMonth()] + ' ' + String(d.getDate()).padStart(2, '0') + ' ' +
    String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// ———— server ————
export class FtpServer {
  constructor(opts = {}) {
    this.host = opts.host || 'localhost';
    this.users = opts.users || { anonymous: '', user: 'pass' }; // user -> password ('' = no PASS)
    this.fs = new Map(); // path -> { isDir, content(Uint8Array), mtime }
    this._dataSeq = (opts.dataPortBase || 20000) - 1; // PASV port allocator
    this._dataChans = new Map(); // port -> MemoryChannel  (the "listening" table)
    this.onAuthHandler = opts.onAuth || null;
    if (!this.fs.has('/')) this.fs.set('/', { isDir: true, mtime: new Date() });
    if (opts.files) for (const [p, c] of Object.entries(opts.files)) this.writeFile(p, c);
  }
  writeFile(path, content) {
    const u8 = toU8(content);
    const clean = normalizePath(path);
    this.fs.set(clean, { isDir: false, content: u8, mtime: new Date() });
    const dir = parentDir(clean);
    if (!this.fs.has(dir)) this.fs.set(dir, { isDir: true, mtime: new Date() });
  }
  readFile(path) {
    const e = this.fs.get(normalizePath(path));
    if (!e || e.isDir) return null;
    return e.content;
  }
  nameList(path = '/') {
    const clean = normalizePath(path);
    const out = [];
    for (const [p, ent] of this.fs) {
      if (p === clean || parentDir(p) !== clean) continue;
      if (ent.isDir) out.push(p.split('/').pop() + '/');
      else out.push(p.split('/').pop());
    }
    return out.sort();
  }
  lsLine(path) {
    const e = this.fs.get(normalizePath(path));
    if (!e) return null;
    const name = normalizePath(path).split('/').pop();
    const type = e.isDir ? 'd' : '-';
    const size = e.isDir ? 4096 : e.content.length;
    return `${type}rwxr-xr-x 1 owner group ${String(size).padStart(8)} ${lsTime(e.mtime)} ${name}`;
  }
  listDir(path = '/') {
    const clean = normalizePath(path);
    const out = [];
    for (const [p, ent] of this.fs) {
      if (p === clean || parentDir(p) !== clean) continue;
      const e = ent.isDir ? { isDir: true, mtime: ent.mtime } : { isDir: false, content: ent.content, mtime: ent.mtime };
      const name = p.split('/').pop();
      const size = e.isDir ? 4096 : e.content.length;
      out.push(`${e.isDir ? 'd' : '-'}rwxr-xr-x 1 owner group ${String(size).padStart(8)} ${lsTime(e.mtime)} ${name}`);
    }
    return out.sort();
  }
  sizeFile(path) {
    const e = this.fs.get(normalizePath(path));
    return e && !e.isDir ? e.content.length : null;
  }
  greeting() { return utf8(reply(220, this.host + ' FTP server (pure-js) ready')); }

  // internal DTP wiring: PORT/active (client registers), PASV/passive (client connects)
  _registerData(port, dc) { this._dataChans.set(port, dc); }
  _openData(port) { return this._dataChans.get(port) || null; }

  createSession() {
    const st = {
      authed: false, user: null,
      cwd: '/',
      type: 'A', stru: 'F', mode: 'S',
      dataMode: null, dataPort: null, dataConn: null,
      restOffset: 0, renameFrom: null,
      pendingStor: null, buf: '',
    };
    const self = this;
    return {
      state: st,
      handle(raw) {
        const u8 = toU8(raw);
        if (u8.length === 0) return utf8('');
        st.buf += asText(u8);
        const out = [];
        while (st.buf) {
          const nl = st.buf.indexOf(CRLF);
          if (nl === -1) {
            if (st.buf.length > MAX_LINE) { out.push(utf8(reply(500, 'command line too long'))); st.buf = ''; }
            break;
          }
          const line = st.buf.slice(0, nl);
          st.buf = st.buf.slice(nl + 2);
          if (line.length === 0) continue;
          out.push(utf8(self._dispatch(st, line)));
        }
        return concat(out);
      },
      // drain data the server pushed for RETR/LIST/NLST (client side)
      readData() { return st.dataConn ? st.dataConn.uRecv() : new Uint8Array(0); },
      // push + eof for STOR/APPE (client side), completes with the 226 reply
      sendData(u8) { if (st.dataConn) { st.dataConn.uSend(u8); st.dataConn.close(); } },
      finishTransfer() { return utf8(self._finishTransfer(st)); },
    };
  }

  _finishTransfer(st) {
    const dc = st.dataConn;
    if (!dc) return reply(425, "Can't open data connection");
    const data = dc.sRecv();
    dc.close();
    if (!st.pendingStor) return reply(226, 'Transfer complete');
    const { path, mode } = st.pendingStor;
    st.pendingStor = null;
    const existing = this.fs.get(path);
    if (mode === 'APPE' && !st.restOffset && existing && !existing.isDir) {
      const cat = new Uint8Array(existing.content.length + data.length);
      cat.set(existing.content, 0);
      cat.set(data, existing.content.length);
      this.fs.set(path, { isDir: false, content: cat, mtime: new Date() });
    } else {
      this.writeFile(path, data);
    }
    st.restOffset = 0;
    return reply(226, 'Transfer complete');
  }

  _dispatch(st, line) {
    const sp = line.indexOf(SP);
    let cmd = (sp === -1 ? line : line.slice(0, sp)).toUpperCase();
    let args = sp === -1 ? '' : line.slice(sp + 1);
    if (!/^[A-Z!$%*+;@_{}0-9-]{1,8}$/.test(cmd)) return reply(500, 'syntax error, command unrecognized');

    const ensureDataConn = () => {
      if (st.dataMode === 'pasv') return st.dataConn;
      if (st.dataMode === 'port') {
        const dc = this._openData(st.dataPort);
        if (!dc) return null;
        st.dataConn = dc;
        return dc;
      }
      return null; // no PORT/PASV → cannot open a data connection (§3.2)
    };

    // ——— pre-login ———
    if (!st.authed) {
      if (cmd === 'USER') {
        if (!args) return reply(501, 'syntax error in parameters');
        st.user = args;
        const expected = this.users[st.user];
        if (expected == null) { st.user = null; return reply(530, 'not logged in'); }
        if (expected === '') { st.authed = true; return reply(230, 'user logged in, proceed'); }
        return reply(331, 'user name okay, need password');
      }
      if (cmd === 'PASS') {
        if (st.user === null) return reply(503, 'bad sequence of commands');
        const expected = this.users[st.user];
        let authz = expected != null && expected === args;
        if (this.onAuthHandler) { try { authz = !!this.onAuthHandler(st.user, args); } catch { authz = false; } }
        if (!authz || expected == null) { st.user = null; return reply(530, 'not logged in'); }
        st.authed = true;
        return reply(230, 'user logged in, proceed');
      }
      if (cmd === 'ACCT') return reply(202, 'account not required');
      if (cmd === 'QUIT') return reply(221, 'service closing control connection');
      if (cmd === 'REIN') return this._rein(st);
      if (cmd === 'NOOP') return reply(200, 'command okay');
      if (cmd === 'SYST') return reply(215, 'UNIX Type: L8');
      if (cmd === 'HELP') return multiReply(214, ['The following commands are recognized:', ' USER PASS QUIT REIN PORT PASV TYPE STRU MODE RETR STOR STOU APPE ALLO REST RNFR RNTO ABOR DELE RMD MKD PWD CWD CDUP LIST NLST SYST STAT HELP NOOP SITE SMNT ACCT', 'Help OK']);
      return reply(530, 'not logged in');
    }

    // ——— transfer parameters ———
    if (cmd === 'TYPE') {
      if (!args) return reply(501, 'syntax error in parameters');
      const m = /^(A|E|I)($|\s+[NCOT$])$/.exec(args) || (/^L\s+\d+$/.exec(args));
      if (!m) return reply(504, 'command not implemented for that parameter');
      st.type = args;
      return reply(200, `Type set to ${args.toUpperCase()}`);
    }
    if (cmd === 'STRU') {
      if (!args) return reply(501, 'syntax error in parameters');
      if (args === 'F' || args === 'R') { st.stru = args; return reply(200, `Structure set to ${args}`); }
      return reply(504, 'command not implemented for that parameter');
    }
    if (cmd === 'MODE') {
      if (!args) return reply(501, 'syntax error in parameters');
      if (args === 'S') { st.mode = 'S'; return reply(200, 'Mode set to stream'); }
      return reply(504, 'command not implemented for that parameter');
    }
    if (cmd === 'PORT') {
      const m = /^(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})$/.exec(args);
      if (!m) return reply(501, 'syntax error in parameters');
      const parts = m.slice(1).map((s) => parseInt(s, 10));
      if (parts.some((v) => v < 0 || v > 255)) return reply(501, 'syntax error in parameters');
      st.dataMode = 'port';
      st.dataPort = parts[4] * 256 + parts[5];
      st.dataConn = null;
      return reply(200, 'PORT command successful');
    }
    if (cmd === 'PASV') {
      const port = ++this._dataSeq;
      const dc = new MemoryChannel();
      this._dataChans.set(port, dc);
      st.dataMode = 'pasv';
      st.dataPort = port;
      st.dataConn = dc;
      const p1 = Math.floor(port / 256), p2 = port % 256;
      return reply(227, `Entering Passive Mode (127,0,0,1,${p1},${p2})`);
    }
    if (cmd === 'ALLO') {
      if (!/^\d+$/.test(args)) return reply(501, 'syntax error in parameters');
      return reply(200, 'no storage allocation necessary');
    }
    if (cmd === 'REST') {
      if (!/^\d+$/.test(args)) return reply(501, 'syntax error in parameters');
      st.restOffset = parseInt(args, 10);
      return reply(350, `Restart position accepted (${st.restOffset})`);
    }
    // ——— access control ———
    if (cmd === 'CWD') {
      const np = resolvePath(st.cwd, args);
      const ent = this.fs.get(np);
      if (!ent || !ent.isDir) return reply(550, 'no such directory');
      st.cwd = np;
      return reply(250, 'directory changed to ' + np);
    }
    if (cmd === 'CDUP') {
      st.cwd = parentDir(st.cwd);
      return reply(200, 'directory changed');
    }
    if (cmd === 'REIN') return this._rein(st);
    if (cmd === 'QUIT') return reply(221, 'service closing control connection');
    // ——— file system ———
    if (cmd === 'PWD') return reply(257, `"${st.cwd}" is the current directory`);
    if (cmd === 'MKD') {
      if (!args) return reply(501, 'syntax error in parameters');
      const np = resolvePath(st.cwd, args);
      this.fs.set(np, { isDir: true, mtime: new Date() });
      return reply(257, `"${np}" created`);
    }
    if (cmd === 'RMD') {
      if (!args) return reply(501, 'syntax error in parameters');
      const np = resolvePath(st.cwd, args);
      const ent = this.fs.get(np);
      if (!ent || !ent.isDir) return reply(550, 'no such directory');
      this.fs.delete(np);
      return reply(250, 'directory removed');
    }
    if (cmd === 'DELE') {
      if (!args) return reply(501, 'syntax error in parameters');
      const np = resolvePath(st.cwd, args);
      if (!/^[ -~]+$/.test(args)) return reply(553, 'file name not allowed');
      if (!this.fs.has(np) || this.fs.get(np).isDir) return reply(550, 'no such file');
      this.fs.delete(np);
      return reply(250, 'file deleted');
    }
    if (cmd === 'RNFR') {
      if (!args) return reply(501, 'syntax error in parameters');
      st.renameFrom = resolvePath(st.cwd, args);
      if (!this.fs.has(st.renameFrom)) return reply(550, 'no such file');
      return reply(350, 'ready for RNTO');
    }
    if (cmd === 'RNTO') {
      if (!args) return reply(501, 'syntax error in parameters');
      const dst = resolvePath(st.cwd, args);
      if (!st.renameFrom) return reply(503, 'bad sequence of commands');
      const ent = this.fs.get(st.renameFrom);
      if (!ent) { st.renameFrom = null; return reply(550, 'no such file'); }
      this.fs.delete(st.renameFrom);
      st.renameFrom = null;
      this.fs.set(dst, ent);
      return reply(250, 'renamed');
    }
    if (cmd === 'ABOR') {
      if (st.dataConn) st.dataConn.close();
      return reply(226, 'Abort successful (no transfer in progress)');
    }
    // ——— transfer service commands ———
    if (cmd === 'RETR' || cmd === 'LIST' || cmd === 'NLST') {
      if (!args && cmd === 'RETR') return reply(501, 'syntax error in parameters');
      const dc = ensureDataConn();
      if (!dc) return reply(425, "Can't open data connection");
      let data;
      if (cmd === 'RETR') {
        const np = resolvePath(st.cwd, args);
        const ent = this.fs.get(np);
        if (!ent || ent.isDir) return reply(550, 'no such file');
        const full = ent.content;
        const off = st.restOffset;
        st.restOffset = 0;
        if (off > full.length) return reply(550, 'restart offset beyond end of file');
        data = full.subarray(off);
      } else {
        const np = args ? resolvePath(st.cwd, args) : st.cwd;
        const ent = this.fs.get(np);
        let rows;
        if (cmd === 'NLST') rows = ent ? this.nameList(ent.isDir ? np : resolvePath(st.cwd, args)) : [];
        else if (ent && ent.isDir) rows = this.listDir(np);
        else if (ent) { const l = this.lsLine(np); rows = l ? [l] : []; }
        else rows = [];
        const text = rows.join(CRLF) + (rows.length ? CRLF : '');
        data = utf8(text);
      }
      dc.sSend(data);
      dc.close();
      const name = args || (cmd === 'RETR' ? '' : st.cwd);
      return reply(150, `opening ${st.type === 'A' ? 'ASCII' : 'BINARY'} data connection for ${name}`) +
        reply(226, st.restOffset === 0 ? 'Transfer complete' : 'Transfer complete');
    }
    if (cmd === 'STOR' || cmd === 'APPE' || cmd === 'STOU') {
      const dc = ensureDataConn();
      if (!dc) return reply(425, "Can't open data connection");
      if (!args && cmd !== 'STOU') return reply(501, 'syntax error in parameters');
      if (cmd === 'STOU') {
        args = '/stou.' + Date.now().toString().slice(-6);
        const m = /^\/stou\.\d+$/.exec(args);
        while (this.fs.has(args)) args = '/stou.' + Date.now().toString().slice(-6) + '.' + (m ? m[0].length : 1);
      }
      if (!/^[ -~]+$/.test(args)) return reply(553, 'file name not allowed');
      st.pendingStor = { path: resolvePath(st.cwd, args), mode: cmd };
      return reply(150, 'ready for data connection');
    }
    // ——— informational ———
    if (cmd === 'SYST') return reply(215, 'UNIX Type: L8');
    if (cmd === 'STAT') {
      if (args) {
        const np = resolvePath(st.cwd, args);
        const ent = this.fs.get(np);
        if (ent && ent.isDir) return multiReply(213, this.listDir(np).concat([`${np}`]));
        const l = this.lsLine(np);
        if (!l) return reply(450, 'no such file');
        return multiReply(213, [l, 'End of file status']);
      }
      const tkind = st.type === 'I' ? 'IMAGE' : 'ASCII';
      return multiReply(211, [
        this.host + ' FTP server status:',
        ` Connected from 127.0.0.1 -- cwd ${st.cwd}`,
        ` TYPE: ${tkind}; STRUcture: ${st.stru === 'F' ? 'File' : 'Record'}; Mode: ${st.mode === 'S' ? 'Stream' : st.mode} data connection${st.dataMode ? ' via ' + st.dataMode.toUpperCase() : ''}`,
        ' End of status',
      ]);
    }
    if (cmd === 'HELP') return multiReply(214, ['The following commands are recognized:', ' USER PASS ACCT CWD CDUP SMNT QUIT REIN PORT PASV TYPE STRU MODE RETR STOR STOU APPE ALLO REST RNFR RNTO ABOR DELE RMD MKD PWD LIST NLST SITE SYST STAT HELP NOOP', 'Help OK']);
    if (cmd === 'SITE' || cmd === 'SMNT') return reply(202, 'command not implemented, superfluous at this site');
    if (cmd === 'NOOP') return reply(200, 'command okay');
    if (cmd === 'FEAT' || cmd === 'SIZE' || cmd === 'MDTM' || cmd === 'EPSV' || cmd === 'EPRT' || cmd === 'OPTS' || cmd === 'UTF8') return reply(502, 'command not implemented');
    return reply(500, 'syntax error, command unrecognized');
  }

  _rein(st) {
    st.authed = false;
    st.user = null;
    st.cwd = '/';
    st.restOffset = 0;
    st.renameFrom = null;
    st.pendingStor = null;
    return reply(220, 'service ready for new user');
  }

  handle(raw) {
    if (!this._sess) this._sess = this.createSession();
    return this._sess.handle(raw);
  }
}

// ———— client ————
export class FtpClient {
  constructor(server) {
    this.server = server;
    this.handler = typeof server === 'function'
      ? server
      : (server.createSession ? (b) => { if (!this._sess) this._sess = server.createSession(); return this._sess.handle(b); } : (b) => server.handle(b));
    this._sess = null;
    this.dc = null; // negotiated data connection (MemoryChannel)
  }
  greeting() {
    if (this.server && typeof this.server.greeting === 'function') return asText(this.server.greeting());
    return '';
  }
  _call(cmd) { return asText(this.handler(utf8(cmd + CRLF))); }
  _ensureData() {
    if (this.dc) return true;
    const r = this._call('PASV');
    const m = /^227 .*\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(r);
    if (!m) return false;
    const port = parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
    const dc = this.server && this.server._openData ? this.server._openData(port) : null;
    if (!dc) return false;
    this.dc = dc;
    return true;
  }
  _activeData(host, port) {
    const dc = new MemoryChannel();
    if (this.server && this.server._registerData) this.server._registerData(port, dc);
    const h = String(host || '127.0.0.1').split('.').map((n) => parseInt(n, 10) | 0);
    while (h.length < 4) h.push(0);
    const p1 = Math.floor(port / 256), p2 = port % 256;
    const r = this._call(`PORT ${h[0]},${h[1]},${h[2]},${h[3]},${p1},${p2}`);
    if (!/^200/.test(r)) return false;
    this.dc = dc;
    return true;
  }
  login(user = 'anonymous', pass = 'guest@') {
    const r1 = this._call(`USER ${user}`);
    if (/^331/.test(r1)) {
      const r2 = this._call(`PASS ${pass}`);
      return { ok: /^230/.test(r2), response: r2 };
    }
    return { ok: /^230/.test(r1), response: r1 };
  }
  pwd() { return this._call('PWD'); }
  cwd(path) { return this._call(`CWD ${path}`); }
  cdup() { return this._call('CDUP'); }
  type(t) { return this._call(`TYPE ${t}`); }
  pasv() { return this._call('PASV'); }
  port(host, port) { return this._activeData(host, port); }
  list(path = '') {
    if (!this._ensureData()) return { ok: false, response: this.dc ? '' : '425', data: new Uint8Array(0), entries: [] };
    const r = this._call(`LIST${path ? ' ' + path : ''}`);
    const data = this.dc.uRecv();
    const text = asText(data);
    const entries = text.split(CRLF).filter((l) => l.length > 0);
    return { ok: /^150/.test(r), response: r, data, entries, text };
  }
  nlst(path = '') {
    if (!this._ensureData()) return { ok: false, response: '425', data: new Uint8Array(0), entries: [] };
    const r = this._call(`NLST${path ? ' ' + path : ''}`);
    const text = asText(this.dc.uRecv());
    return { ok: /^150/.test(r), response: r, entries: text.split(CRLF).filter((l) => l.length > 0) };
  }
  retr(path) {
    if (!this._ensureData()) return { ok: false, response: '425', data: new Uint8Array(0), text: '' };
    const r = this._call(`RETR ${path}`);
    const data = this.dc.uRecv();
    return { ok: /^150/.test(r), response: r, data, text: asText(data) };
  }
  stor(path, content) {
    if (!this._ensureData()) return { ok: false, response: '425' };
    const pre = this._call(`STOR ${path}`);
    if (!/^(150|125)/.test(pre)) return { ok: false, response: pre };
    this.dc.uSend(toU8(content));
    this.dc.close();
    const post = this._sess ? asText(this._sess.finishTransfer()) : '';
    return { ok: /^226/.test(post), response: pre + post };
  }
  appe(path, content) {
    if (!this._ensureData()) return { ok: false, response: '425' };
    const pre = this._call(`APPE ${path}`);
    if (!/^(150|125)/.test(pre)) return { ok: false, response: pre };
    this.dc.uSend(toU8(content));
    this.dc.close();
    const post = this._sess ? asText(this._sess.finishTransfer()) : '';
    return { ok: /^226/.test(post), response: pre + post };
  }
  abor() { return this._call('ABOR'); }
  dele(path) { return this._call(`DELE ${path}`); }
  mkd(path) { return this._call(`MKD ${path}`); }
  rmd(path) { return this._call(`RMD ${path}`); }
  renfr(path) { return this._call(`RNFR ${path}`); }
  rento(path) { return this._call(`RNTO ${path}`); }
  rest(n) { return this._call(`REST ${n}`); }
  syst() { return this._call('SYST'); }
  stat(...a) { return this._call(a.length ? `STAT ${a[0]}` : 'STAT'); }
  help() { return this._call('HELP'); }
  noop() { return this._call('NOOP'); }
  quit() { return this._call('QUIT'); }
}

// ———— self test ————
function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('ftp.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('ftp.js');
  return false;
}

export function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  // reply codec
  assert(reply(200, 'ok') === '200 ok\r\n', 'single reply');
  const ml = multiReply(211, ['status:', 'mid line', 'End']);
  assert(ml === '211-status:\r\nmid line\r\n211 End\r\n', 'multiline reply');
  const pf = parseFtpReply('150 opening\r\n226 complete\r\n');
  assert(pf.code === 150 && pf.lines.length === 2, 'parseFtpReply');
  assert(firstReply('331 need password\r\n').code === 331, 'firstReply code');
  // server/client round trip
  const server = new FtpServer({
    users: { ken: 'secret', anon: '' },
    files: { '/pub/readme.txt': 'hello ftp\r\nsecond line', '/pub/bin.dat': Uint8Array.from([0, 1, 2, 255, 128, 65]) },
  });
  server.writeFile('/pub/dot line\\.txt', '.hidden');
  const c = new FtpClient(server);
  assert(c.greeting().startsWith('220'), 'greeting');
  let r = c.login('ken', 'secret');
  assert(r.ok && /^230/.test(r.response), 'login');
  r = c.pwd();
  assert(/^257 "\/"/.test(r), 'pwd root');
  r = c.mkd('/docs');
  assert(/^257/.test(r), 'mkd');
  r = c.cwd('/docs');
  assert(/^250/.test(r), 'cwd');
  r = c.cdup();
  assert(/^200/.test(r), 'cdup uses 200 per RFC');
  r = c.pwd();
  assert(/^257 "\/"/.test(r), 'cdup back to root');
  r = c.syst();
  assert(/^215/.test(r), 'syst');
  r = c.type('I');
  assert(/^200/.test(r), 'type image');
  r = c.type('A N');
  assert(/^200/.test(r), 'type ascii non-print');
  r = c.type('L 8');
  assert(/^200/.test(r), 'type local');
  r = c.type('Q');
  assert(/^504/.test(r), 'type param 504');
  r = c.pasv();
  // binary STOR → RETR round trip (bytes preserved exactly)
  const blob = Uint8Array.from({ length: 64 }, (_, i) => i);
  r = c.stor('/bin.dat', blob);
  assert(r.ok, 'binary stor');
  const got = c.retr('/bin.dat');
  assert(got.ok, 'binary retr');
  const equal = got.data.length === blob.length && got.data.every((v, i) => v === blob[i]);
  assert(equal, 'binary round trip byte-identical');
  // text STOR → RETR via client writeData flow
  r = c.stor('/docs/note.txt', 'line 1\r\n.line-two\r\nlast');
  assert(r.ok, 'text stor');
  r = c.retr('/docs/note.txt');
  assert(r.ok && r.text === 'line 1\r\n.line-two\r\nlast', 'text round trip keeps dot-line verbatim');
  // APPE appends
  r = c.appe('/docs/note.txt', '\r\nappended');
  assert(r.ok, 'appende');
  r = c.retr('/docs/note.txt');
  assert(r.text.endsWith('appended') && r.text.startsWith('line 1'), 'append concatenated');
  // LIST / NLST
  const lst = c.list();
  assert(lst.ok && lst.entries.some((e) => e.includes('docs')) && lst.entries.some((e) => e.includes('pub')), 'list has dirs');
  const lstDoc = c.list('/docs');
  assert(lstDoc.ok && lstDoc.entries.some((e) => e.includes('note.txt')), 'list /docs has note.txt');
  const nlst = c.nlst('/docs');
  assert(nlst.ok && nlst.entries.includes('note.txt'), 'nlst names only');
  // RNFR → RNTO
  r = c.renfr('/docs/note.txt');
  assert(/^350/.test(r), 'rnfr 350');
  r = c.rento('/docs/renamed.txt');
  assert(/^250/.test(r), 'rnto 250');
  r = c.retr('/docs/note.txt');
  assert(!r.ok && /^550/.test(r.response), 'original gone after rename');
  r = c.retr('/docs/renamed.txt');
  assert(r.ok, 'renamed present');
  // REST pause/restart
  r = c.rest(11);
  assert(/^350/.test(r), 'rest 350');
  r = c.retr('/pub/readme.txt');
  assert(r.ok && r.text === 'second line', 'rest offset resumes at marker');
  r = c.rest(0);
  assert(/^350/.test(r), 'rest 350 again');
  r = c.retr('/pub/readme.txt');
  assert(r.text === 'hello ftp\r\nsecond line', 'rest 0 = full file');
  // DELE
  r = c.dele('/docs/renamed.txt');
  assert(/^250/.test(r), 'dele 250');
  r = c.dele('/docs/renamed.txt');
  assert(/^550/.test(r), 'dele missing 550');
  // RMD + guard
  r = c.rmd('/docs');
  assert(/^250/.test(r), 'rmd');
  r = c.stat();
  assert(/^211/.test(r), 'stat multiline 211');
  const stl = parseFtpReply(r);
  assert(stl.code === 211 && stl.lines[0].startsWith('211-'), 'stat bracketed by 211');
  // ABOR/NOOP/HELP
  r = c.abor();
  assert(/^226/.test(r), 'abor');
  r = c.noop();
  assert(/^200/.test(r), 'noop');
  r = c.help();
  assert(/^214/.test(r), 'help');
  // strict refusals: non-959 + unimplemented params
  const sc = server.createSession();
  let tr = asText(sc.handle(utf8('USER ken\r\nPASS secret\r\n')));
  assert(/230/.test(tr), 'strict session login');
  tr = asText(sc.handle(utf8('FEAT\r\n')));
  assert(/^502/.test(tr), 'FEAT 502');
  tr = asText(sc.handle(utf8('SIZE /pub/readme.txt\r\n')));
  assert(/^502/.test(tr), 'SIZE 502');
  tr = asText(sc.handle(utf8('MODE B\r\n')));
  assert(/^504/.test(tr), 'MODE B 504');
  tr = asText(sc.handle(utf8('STRU P\r\n')));
  assert(/^504/.test(tr), 'STRU P 504');
  tr = asText(sc.handle(utf8('BOGUS\r\n')));
  assert(/^500/.test(tr), 'unknown command 500');
  // state gating
  const sPre = server.createSession();
  tr = asText(sPre.handle(utf8('STOR /x.txt\r\n')));
  assert(/^530/.test(tr), 'pre-auth stor 530');
  tr = asText(sPre.handle(utf8('PASS secret\r\n')));
  assert(/^503/.test(tr), 'PASS before USER 503');
  // anonymous (empty password)
  const cAnon = new FtpClient(server);
  r = cAnon.login('anon');
  assert(r.ok, 'anonymous login straight to 230');
  // wrong password
  const cBad = new FtpClient(server);
  r = cBad.login('ken', 'nope');
  assert(!r.ok && /^530/.test(r.response), 'bad password 530');
  // active (PORT) transfer — client registers the channel, server connects out
  const cAct = new FtpClient(server);
  r = cAct.login('ken', 'secret');
  let okAct = false;
  try {
    r = cAct.type('I');
    okAct = cAct.port('127.0.0.1', 18042);
    const st = cAct.stor('/pub/active.bin', Uint8Array.from([9, 8, 7]));
    const rd = cAct.retr('/pub/active.bin');
    okAct = st.ok && rd.ok && rd.data.length === 3 && rd.data[2] === 7;
  } catch { okAct = false; }
  assert(okAct, 'active PORT mode transfer');
  // data-connection sequencing: 425 when no PORT/PASV was negotiated
  const sNo = server.createSession();
  const nfr = sNo.handle(utf8('USER ken\r\n'));
  tr = asText(nfr) + asText(sNo.handle(utf8('PASS secret\r\n')));
  tr += asText(sNo.handle(utf8('RETR /pub/readme.txt\r\n')));
  assert(/^425/.test(tr.split(CRLF).pop()) || /425/.test(tr), 'transfer without data conn 425');
  // stateless handle() convenience + greeting bytes are pure utf8
  const sh = server.handle(utf8('NOOP\r\n'));
  assert(asText(sh).startsWith('200'), 'stateless handle');
  assert(server.greeting() instanceof Uint8Array, 'greeting is bytes');
  // multi-line reply bracket auto-detection on the control wire
  const sSt = server.createSession();
  const full = asText(sSt.handle(utf8('USER ken\r\nPASS secret\r\nSTAT\r\n')));
  const part = parseFtpReply(full);
  assert(part.code === 331 && part.lines.some((l) => l.startsWith('211-')), 'merged control stream parses');
  // QUIT
  r = c.quit();
  assert(/^221/.test(r), 'quit');
  return true;
}

if (isMainRun()) {
  try { selfTest(); console.log('ftp self-test passed'); }
  catch (e) { console.log('ftp self-test FAILED:', e && e.message ? e.message : e); }
}

export default { FtpServer, FtpClient, MemoryChannel, reply, multiReply, parseFtpReply, firstReply, selfTest };