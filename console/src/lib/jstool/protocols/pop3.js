// pop3.js — PURE JS POP3 — RFC 1939 — NO node:net, NO TextEncoder
// Codec + Server/Client over pure bytes.
//   - responses: "+OK"/"-ERR" in upper case, CRLF terminated (§4) — non-
//     compliant multi-line "byte-stuffing": any data line beginning with the
//     termination octet (".") is pre-pended a "."; dropped lines are not part
//     of the response (§3)
//   - states: AUTHORIZATION (USER/PASS) → TRANSACTION (STAT/LIST/RETR/DELE/
//     RSET/NOOP/UIDL/TOP) → UPDATE (QUIT expunges + releases the maildrop lock)
//   - maildrop lock: at most one TRANSACTION session per user (§4: "If the
//     lock is successfully acquired ... second session must not delete msgs")
//   - strict sizing: message size = octets before byte-stuffing; STAT excludes
//     dropped messages (§5), message-numbers start at 1 (§4)
//   - sizes are pure-JS utf8 byte lengths (qjs-safe)
// Self-test: 'pop3 self-test passed' on node + qjs.

import { utf8, utf8Decode } from './hpack.js';

export const CRLF = '\r\n';
const SP = ' ';
const MAX_LINE = 512; // RFC 1939 §4 (responses, incl. CRLF)

export class Pop3Error extends Error { constructor(msg) { super(msg); } }

function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }
function asText(u8) { return utf8Decode(u8); }

// ———— byte-stuffing (§3) ————
// Pre-pend a "." to every data line that begins with the termination octet.
export function stuffMultiline(s) {
  return String(s).split('\n').map((l) => (l.startsWith('.') ? '.' + l : l)).join('\n');
}
// Reverse: a line equal to "." terminates the response (not data); any other
// line starting with "." had the first octet stripped by the server.
export function parseMultiline(text) {
  const t = String(text);
  const nl = t.indexOf(CRLF);
  if (nl === -1) return { status: t, lines: [] };
  const statusLine = t.slice(0, nl);
  const rest = t.slice(nl + 2);
  if (rest === '') return { status: statusLine, lines: [] };
  const rawLines = rest.split(CRLF);
  const lines = [];
  for (const l of rawLines) {
    if (l === '.') break; // termination octet — not part of the data
    lines.push(l.startsWith('.') ? l.slice(1) : l);
  }
  return { status: statusLine, lines };
}
export function isOk(status) { return status.startsWith('+OK'); }

// ———— message store ————
// message-number (id) is assigned per maildrop starting at 1 (§4);
// uid is the server-determined persistent unique-id (§10 UIDL)
function newMsg(uid, content, id) {
  const bytes = toU8(content);
  return { id, uid, content: asText(bytes), size: bytes.length, deleted: false };
}

// ———— server ————
export class Pop3Server {
  constructor(opts = {}) {
    this.host = opts.host || 'localhost';
    this.users = opts.users || { user: 'pass' };         // user -> password
    this.mailboxes = new Map();                          // user -> [msg,…]
    this._locks = new Set();                             // users with an active TRANSACTION
    this._uidSeq = 1;
    this.onAuthHandler = opts.onAuth || null;
    if (opts.mails) {
      for (const [user, mails] of Object.entries(opts.mails)) this.setMailbox(user, mails);
    }
  }
  setMailbox(user, mails) {
    this.mailboxes.set(user, mails.map((mm, i) => newMsg('u' + (this._uidSeq++), typeof mm === 'string' ? mm : String(mm), i + 1)));
  }
  addMail(user, content) {
    if (!this.mailboxes.has(user)) this.mailboxes.set(user, []);
    const box = this.mailboxes.get(user);
    const msg = newMsg('u' + (this._uidSeq++), content, box.length + 1);
    box.push(msg);
    return msg;
  }
  mailbox(user) { return this.mailboxes.get(user) || []; }

  greeting() { return utf8(`+OK ${this.host} POP3 pure-js ready${CRLF}`); }

  // one authoritative session per user (RFC 1939 §4 maildrop lock)
  createSession() {
    const st = { state: 'AUTH', user: null, pass: null, authed: false };
    const self = this;
    return {
      state: st,
      handle(raw) {
        const u8 = toU8(raw);
        if (u8.length === 0) return utf8("");
        st.buf = (st.buf || '') + asText(u8);
        const out = [];
        while (st.buf) {
          const nl = st.buf.indexOf(CRLF);
          if (nl === -1) break;
          const line = st.buf.slice(0, nl);
          st.buf = st.buf.slice(nl + 2);
          if (line.length === 0) continue;
          out.push(utf8(self._dispatch(st, line)));
        }
        return concat(out);
      },
    };
  }

  _dispatch(st, line) {
    const sp = line.indexOf(SP);
    const cmd = (sp === -1 ? line : line.slice(0, sp)).toUpperCase();
    const args = sp === -1 ? '' : line.slice(sp + 1);
    if (!/^[A-Z]{2,8}$/.test(cmd)) return `-ERR unrecognized command${CRLF}`;

    if (st.state === 'AUTH') {
      if (cmd === 'USER') {
        if (st.user !== null) return `-ERR username already given${CRLF}`;
        st.user = args;
        return `+OK user name valid, send PASS${CRLF}`;
      }
      if (cmd === 'PASS') {
        if (st.user === null) return `-ERR first send USER${CRLF}`;
        const expected = this.users[st.user];
        let authz = expected != null && expected === args;
        if (this.onAuthHandler) {
          try { authz = !!this.onAuthHandler(st.user, args); } catch { authz = false; }
        }
        if (!authz) {
          st.user = null; // failed PASS → USER may be retried
          return `-ERR invalid credentials${CRLF}`;
        }
        if (!this.mailboxes.has(st.user)) this.mailboxes.set(st.user, []);
        if (this._locks.has(st.user)) return `-ERR maildrop locked by another session${CRLF}`;
        this._locks.add(st.user);
        st.state = 'TRANSACTION';
        st.authed = true;
        return `+OK maildrop unlocked and ready${CRLF}`;
      }
      if (cmd === 'QUIT') return `+OK ${this.host} POP3 server signing off${CRLF}`;
      if (cmd === 'APOP') return `-ERR APOP not supported (no shared secret)${CRLF}`;
      return `-ERR authenticate first${CRLF}`;
    }

    // TRANSACTION state
    const box = this.mailbox(st.user);
    const alive = box.filter((m) => !m.deleted);
    if (cmd === 'STAT') {
      const total = alive.reduce((s, m) => s + m.size, 0);
      return `+OK ${alive.length} ${total}${CRLF}`;
    }
    if (cmd === 'LIST') {
      const aliveById = (id) => alive.find((m) => m.id === id);
      if (args) {
        const id = parseInt(args, 10);
        const m = aliveById(id);
        if (!m) return `-ERR no such message, only ${alive.length} messages${CRLF}`;
        return `+OK ${m.id} ${m.size}${CRLF}`;
      }
      const rows = alive.map((m) => `${m.id} ${m.size}`);
      return `+OK ${alive.length} messages${CRLF}${rows.join(CRLF)}${rows.length ? CRLF : ''}.${CRLF}`;
    }
    if (cmd === 'RETR') {
      const id = parseInt(args, 10);
      const m = alive.find((m) => m.id === id);
      if (!m) return `-ERR no such message${CRLF}`;
      if (m.size > MAX_LINE * 1024) return `-ERR message too large${CRLF}`;
      return `+OK ${m.size} octets${CRLF}${stuffMultiline(m.content)}${CRLF}.${CRLF}`;
    }
    if (cmd === 'DELE') {
      const id = parseInt(args, 10);
      const m = box.find((m) => m.id === id);
      if (!m) return `-ERR no such message${CRLF}`;
      if (m.deleted) return `-ERR message already deleted${CRLF}`;
      m.deleted = true;
      return `+OK message ${id} deleted${CRLF}`;
    }
    if (cmd === 'RSET') {
      for (const m of box) m.deleted = false;
      return `+OK maildrop has ${alive.length} messages${CRLF}`;
    }
    if (cmd === 'NOOP') return `+OK${CRLF}`;
    if (cmd === 'UIDL') {
      const rows = alive.map((m) => `${m.id} ${m.uid}`);
      if (args) {
        const id = parseInt(args, 10);
        const m = alive.find((m) => m.id === id);
        if (!m) return `-ERR no such message${CRLF}`;
        return `+OK ${m.id} ${m.uid}${CRLF}`;
      }
      return `+OK unique-id listing follows${CRLF}${rows.join(CRLF)}${rows.length ? CRLF : ''}.${CRLF}`;
    }
    if (cmd === 'TOP') {
      const mm = /^(\d+)\s+(\d+)$/.exec(args);
      if (!mm) return `-ERR bad TOP arguments${CRLF}`;
      const id = parseInt(mm[1], 10);
      const n = parseInt(mm[2], 10);
      const m = alive.find((m) => m.id === id);
      if (!m) return `-ERR no such message${CRLF}`;
      const hdrEnd = m.content.indexOf(CRLF + CRLF);
      const head = hdrEnd === -1 ? m.content : m.content.slice(0, hdrEnd + 2);
      const bodyRaw = hdrEnd === -1 ? '' : m.content.slice(hdrEnd + 4);
      const bodyLines = n === 0 ? [] : bodyRaw.split(CRLF).slice(0, n);
      const body = bodyLines.length ? bodyLines.join(CRLF) + CRLF : '';
      const data = `${head}${CRLF}${body}`;
      return `+OK top of message follows${CRLF}${stuffMultiline(data)}.${CRLF}`;
    }
    if (cmd === 'QUIT') {
      // UPDATE state: expunge + release lock
      this.mailboxes.set(st.user, box.filter((m) => !m.deleted));
      this._locks.delete(st.user);
      st.state = 'UPDATE';
      return `+OK ${this.host} POP3 server signing off${CRLF}`;
    }
    return `-ERR unrecognized or not implemented in this state${CRLF}`;
  }

  // stateless convenience handle: one implicit session
  handle(raw) {
    if (!this._sess) this._sess = this.createSession();
    return this._sess.handle(raw);
  }
}

// ———— client ————
export class Pop3Client {
  constructor(server) {
    this.handler = typeof server === 'function'
      ? server
      : (server.createSession ? (b) => { if (!this._sess) this._sess = server.createSession(); return this._sess.handle(b); } : (b) => server.handle(b));
    this._sess = null;
  }
  _call(text) { return this.handler(utf8(text + CRLF)); }
  _text(raw) { return asText(raw); }
  _resp(raw) { const t = this._text(raw); return { raw: t, ok: t.startsWith('+OK'), status: parseMultiline(t).status }; }
  login(user, pass) {
    const r1 = this._resp(this._call(`USER ${user}`));
    if (!r1.ok) return { ok: false, response: r1.raw, step: 'USER' };
    const r2 = this._resp(this._call(`PASS ${pass}`));
    return { ok: r2.ok, response: r2.raw, step: 'PASS' };
  }
  stat() {
    const r = this._resp(this._call('STAT'));
    const m = /^\+OK\s+(\d+)\s+(\d+)/.exec(r.status);
    return { ok: r.ok, raw: r.raw, count: m ? parseInt(m[1], 10) : 0, size: m ? parseInt(m[2], 10) : 0 };
  }
  list(id) {
    const r = this._resp(this._call(id === undefined ? 'LIST' : `LIST ${id}`));
    const ml = parseMultiline(r.raw);
    let entries = ml.lines.map((l) => {
      const m = /^(\d+)\s+(\d+)/.exec(l);
      return m ? { id: parseInt(m[1], 10), size: parseInt(m[2], 10) } : null;
    }).filter(Boolean);
    if (entries.length === 0 && id !== undefined) {
      const m = /^\+OK\s+(\d+)\s+(\d+)/.exec(r.status);
      if (m) entries = [{ id: parseInt(m[1], 10), size: parseInt(m[2], 10) }];
    }
    return { ok: r.ok, raw: r.raw, messages: entries };
  }
  retr(id) {
    const r = this._resp(this._call(`RETR ${id}`));
    if (!r.ok) return { ok: false, raw: r.raw, data: '' };
    const ml = parseMultiline(r.raw);
    return { ok: true, raw: r.raw, data: ml.lines.join(CRLF) };
  }
  top(id, n) {
    const r = this._resp(this._call(`TOP ${id} ${n}`));
    if (!r.ok) return { ok: false, raw: r.raw, data: '' };
    const ml = parseMultiline(r.raw);
    return { ok: true, raw: r.raw, data: ml.lines.join(CRLF) };
  }
  uidl(id) {
    const r = this._resp(this._call(id === undefined ? 'UIDL' : `UIDL ${id}`));
    const ml = parseMultiline(r.raw);
    let entries = ml.lines.map((l) => {
      const m = /^(\d+)\s+(\S+)/.exec(l);
      return m ? { id: parseInt(m[1], 10), uid: m[2] } : null;
    }).filter(Boolean);
    if (entries.length === 0 && id !== undefined) {
      const m = /^\+OK\s+(\d+)\s+(\S+)/.exec(r.status);
      if (m) entries = [{ id: parseInt(m[1], 10), uid: m[2] }];
    }
    return { ok: r.ok, raw: r.raw, entries };
  }
  dele(id) { return this._resp(this._call(`DELE ${id}`)); }
  rset() { return this._resp(this._call('RSET')); }
  noop() { return this._resp(this._call('NOOP')); }
  capa() { return this._resp(this._call('CAPA')); }
  quit() { return this._resp(this._call('QUIT')); }
}

// ———— self test ————
function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('pop3.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('pop3.js');
  return false;
}

export function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  // byte-stuffing
  assert(stuffMultiline('a\r\n.b\r\n.c') === 'a\r\n..b\r\n..c', 'stuff dots');
  const ml = parseMultiline('+OK 1 msg\r\n1 10\r\n..b\r\n.\r\n');
  assert(ml.lines.length === 2 && ml.lines[1] === '.b', 'unstuff dots');
  assert(parseMultiline('+OK done\r\n').lines.length === 0, 'single line no dots');
  // server/client round trip
  const server = new Pop3Server({
    users: { ken: 'secret' },
    mails: { ken: ['From: a@b.co\r\nSubject: One\r\n\r\nfirst line', 'From: c@d.co\r\nSubject: Two\r\n\r\n.line two\r\nlast'] },
  });
  const client = new Pop3Client(server);
  let r = client.login('ken', 'secret');
  assert(r.ok, 'login ok');
  r = client.stat();
  assert(r.count === 2 && r.size === 85, `stat ${JSON.stringify({ c: r.count, s: r.size })}`);
  r = client.list();
  assert(r.ok && r.messages.length === 2 && r.messages[0].id === 1 && r.messages[1].id === 2, 'list multiline');
  r = client.list(1);
  assert(r.ok && r.messages.length === 1 && r.messages[0].size === 40, 'list single');
  r = client.retr(2);
  assert(r.ok, 'retr ok');
  assert(r.data === 'From: c@d.co\r\nSubject: Two\r\n\r\n.line two\r\nlast', 'retr unstuff round trip');
  r = client.top(1, 1);
  assert(r.ok && r.data === 'From: a@b.co\r\nSubject: One\r\n\r\nfirst line', 'top n line');
  r = client.uidl();
  assert(r.ok && r.entries.length === 2 && r.entries[0].uid === 'u1', 'uidl multiline');
  r = client.uidl(2);
  assert(r.ok && r.entries[0].uid === 'u2', 'uidl single');
  // delete semantics
  r = client.dele(2);
  assert(r.ok, 'dele 2');
  r = client.list();
  assert(r.messages.length === 1 && r.messages[0].id === 1, 'deleted excluded from list');
  r = client.retr(2);
  assert(!r.ok, 'retr deleted refused');
  r = client.stat();
  assert(r.count === 1, 'deleted excluded from stat');
  r = client.rset();
  assert(r.ok, 'rset');
  r = client.list();
  assert(r.messages.length === 2, 'rset restores');
  r = client.dele(1);
  assert(r.ok, 'dele 1');
  r = client.quit();
  assert(r.ok, 'quit ok');
  assert(server.mailbox('ken').length === 1 && !server.mailbox('ken')[0].deleted, 'quit expunges');
  // lock: a second session for the same user is blocked until QUIT releases
  const lockSrv = new Pop3Server({ users: { ken: 's3cr' }, mails: { ken: ['one', 'two'] } });
  const ls = lockSrv.createSession();
  let lt = asText(ls.handle(utf8(`USER ken\r\nPASS s3cr\r\n`)));
  assert(lt.startsWith('+OK') && lt.includes('unlocked'), 'lock session enters');
  const ls2 = lockSrv.createSession();
  lt = asText(ls2.handle(utf8(`USER ken\r\nPASS s3cr\r\n`)));
  assert(lt.includes('-ERR') && lt.includes('locked'), `lock blocks second session: ${lt.trim()}`);
  lt = asText(ls.handle(utf8(`QUIT\r\n`)));
  assert(lt.startsWith('+OK'), 'lock holding session quit ok');
  lt = asText(ls2.handle(utf8(`USER ken\r\nPASS s3cr\r\n`)));
  assert(lt.includes('+OK') && lt.includes('unlocked'), 'lock released after session quit');
  // bad auth + state rules
  const s4 = server.createSession();
  let r4 = asText(s4.handle(utf8(`PASS secret\r\n`)));
  assert(r4.startsWith('-ERR') && r4.toUpperCase().includes('USER'), 'PASS before USER rejected');
  r4 = asText(s4.handle(utf8(`USER ken\r\n`)));
  assert(r4.startsWith('+OK'), 'user accepted');
  r4 = asText(s4.handle(utf8(`STAT\r\n`)));
  assert(r4.startsWith('-ERR'), 'STAT pre-auth rejected');
  const s5 = server.createSession();
  let r5 = asText(s5.handle(utf8(`USER ken\r\nPASS wrong\r\n`)));
  assert(r5.includes('+OK user name') && r5.includes('-ERR invalid'), 'wrong pass rejected, user resettable');
  r5 = asText(s5.handle(utf8(`USER ken\r\nPASS secret\r\n`)));
  assert(r5.includes('+OK') && r5.includes('unlocked'), 'retry after failure works');
  const bad = new Pop3Client(new Pop3Server({ users: { ken: 'secret' } }));
  const rl = bad.login('ken', 'nope');
  assert(!rl.ok && rl.step === 'PASS', 'bad password rejected');
  // greeting + empty
  assert(asText(server.greeting()).startsWith('+OK'), 'greeting');
  return true;
}

if (isMainRun()) {
  try { selfTest(); console.log('pop3 self-test passed'); }
  catch (e) { console.log('pop3 self-test FAILED:', e && e.message ? e.message : e); }
}

export default { Pop3Server, Pop3Client, stuffMultiline, parseMultiline, selfTest };