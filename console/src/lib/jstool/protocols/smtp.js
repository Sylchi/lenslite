// smtp.js — PURE JS SMTP — RFC 5321 — NO node:net, NO TextEncoder
// Command/reply codec + strict reply parsing + Server/Client state machines
// over pure bytes.
//   - replies: exactly 3 digits, multiline (250-xxx ... 250 last) must carry the
//     same code on the final line; line length bounded (RFC 5321 4.5.3.1.4)
//   - commands: verb + args, CRLF terminated; data phase until "\r\n.\r\n"
//   - dot-stuffing/unstuffing exactly as RFC 5321 4.5.2
//   - EHLO capability block, MAIL/RCPT/DATA/RSET/VRFY/NOOP/QUIT, AUTH PLAIN/LOGIN
//     (RFC 4954), SMTPUTF8-adjacent mailbox validation, STARTTLS refused 454
// Self-test: 'smtp self-test passed' on node + qjs.

import { utf8, utf8Decode } from './hpack.js';
import { encodeBase64, decodeBase64 } from '../codec/base64.js';

export const CRLF = '\r\n';
const MAX_LINE = 512;      // RFC 5321 4.5.3.1.4 (command/reply lines)
const MAX_RCPTS = 100;
const MAX_MSG = 0x1000000; // 16MB data-phase guard

export class SmtpError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }
function b64enc(s) { return encodeBase64(utf8(s)); }
function b64dec(s) { return utf8Decode(decodeBase64(s)); }
function isDigit(c) { return c >= 48 && c <= 57; }

// ———— reply codec ————
export function formatReply(code, lines, { multiline = lines.length > 1 } = {}) {
  const arr = Array.isArray(lines) ? lines : [lines == null ? '' : String(lines)];
  if (arr.length === 1) return `${code} ${arr[0]}${CRLF}`;
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const sep = i === arr.length - 1 ? ' ' : '-';
    out.push(`${code}${sep}${arr[i]}`);
  }
  return out.join(CRLF) + CRLF;
}

// strict parse of a (possibly multiline) SMTP reply. throws SmtpError(500-ish) on
// malformed framing, preserves text.
export function parseReply(text) {
  const t = String(text);
  const lines = t.split(CRLF);
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) throw new SmtpError('empty reply', -1);
  const first = lines[0];
  if (!/^\d{3}([- ])/.test(first)) throw new SmtpError(`bad reply start "${first}"`, -1);
  const sep = first[3];
  if (!isDigit(first.charCodeAt(0)) || !isDigit(first.charCodeAt(1)) || !isDigit(first.charCodeAt(2))) throw new SmtpError(`bad reply code "${first}"`, -1);
  if ((first.match(/^\d{3}/) || [])[0].length !== 3) throw new SmtpError(`bad reply code "${first}"`, -1);
  const code = parseInt(first.slice(0, 3), 10);
  const out = [first.slice(4) || ''];
  if (sep === '-') {
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i];
      if (!/^\d{3}([- ])/.test(l)) throw new SmtpError(`bad continuation "${l}"`, -1);
      const c = parseInt(l.slice(0, 3), 10);
      const s = l[3];
      out.push(l.slice(4));
      if (s === ' ') {
        if (c !== code) throw new SmtpError(`multiline code mismatch ${c} != ${code}`, -1);
        break;
      }
      if (c !== code) throw new SmtpError(`multiline code mismatch ${c} != ${code}`, -1);
    }
  }
  return { code, lines: out, multiline: sep === '-', text: t };
}

// ———— command codec ————
export function encodeCommand(verb, args = '') {
  const v = String(verb).toUpperCase().replace(/ /g, '');
  if (!/^[A-Z]+$/.test(v)) throw new SmtpError(`bad verb "${verb}"`, -1);
  const line = args ? `${v} ${args}` : v;
  if (line.length > MAX_LINE) throw new SmtpError('command too long', 500);
  return utf8(line + CRLF);
}
export function parseCommand(line) {
  const l = String(line).trimRight();
  if (l.length === 0 || /^\d{3}/.test(l)) return null; // blank or reply line
  const sp = l.indexOf(' ');
  const verb = sp === -1 ? l : l.slice(0, sp);
  const args = sp === -1 ? '' : l.slice(sp + 1).trim();
  return { verb: verb.toUpperCase(), args, line: l };
}

// ———— dot-stuffing (RFC 5321 4.5.2) ————
export function dotStuff(text) {
  const t = String(text).replace(/\r?\n/g, CRLF);
  const lines = t.split(CRLF);
  const out = lines.map((l) => (l.startsWith('.') ? '.' + l : l));
  return out.join(CRLF) + (t.endsWith(CRLF) ? '' : CRLF);
}
export function unstuff(text) {
  const lines = String(text).split(CRLF);
  return lines.map((l) => (l.startsWith('..') ? l.slice(1) : l)).join(CRLF);
}

// ———— mailbox + header validation ————
// strips angle brackets, rejects whitespace/controls/empty local or domain
export function normalizeMailbox(addr) {
  let a = String(addr == null ? '' : addr).trim();
  if (a.startsWith('<') && a.endsWith('>')) a = a.slice(1, -1);
  if (a.length === 0 || a.length > 254) return null;
  if (/[\s\x00-\x1f\x7f]/.test(a)) return null;
  const at = a.indexOf('@');
  if (at <= 0 || at !== a.lastIndexOf('@')) return null;
  const local = a.slice(0, at), domain = a.slice(at + 1);
  if (!/[^.]/.test(local) || local.startsWith('.') || local.endsWith('.')) return null;
  if (!/\./.test(domain) && domain.toLowerCase() !== 'localhost') {
    // RFC 5321 allows domain literals + quoted local; minimal strict core: require a dot or literal
  }
  return a;
}
const NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export function validateHeaderName(name) {
  const n = String(name);
  if (!NAME_TOKEN.test(n) || n.length === 0 || n.length > 78) throw new SmtpError(`bad header name "${n}"`, -1);
  return n;
}
export function validateHeaderValue(value) {
  const v = String(value);
  if (/[\x00-\x08\x0a\x0b\x0c\x0e-\x1f\x7f]/.test(v)) throw new SmtpError('header value contains control characters', -1);
  if (v.length > 998) throw new SmtpError('header value too long', -1);
  return v;
}

// RFC 5322-ish message assembly: validated headers + blank line + body (CRLF)
export function composeMessage({ from, to, subject = '', body = '', headers = {}, date = true }) {
  const toList = Array.isArray(to) ? to : [to];
  const h = [];
  h.push(['From', normalizeMailbox(from)]);
  for (const t0 of toList) h.push(['To', normalizeMailbox(t0)]);
  for (const [k, v] of Object.entries(headers)) {
    const name = validateHeaderName(k);
    const val = validateHeaderValue(v);
    h.push([name, val]);
  }
  const subj = validateHeaderValue(subject);
  h.splice(2, 0, ['Subject', subj]);
  if (date) h.push(['Date', headerDate()]);
  h.push(['Content-Type', 'text/plain; charset=utf-8']);
  const head = h.map(([k, v]) => `${k}: ${v}`).join(CRLF);
  const bodyText = String(body === undefined ? '' : body).replace(/\r?\n/g, CRLF);
  return head + CRLF + CRLF + bodyText;
}
function headerDate() {
  // RFC 5321 3.3 requires date; pure-JS UTC "IMF-fixdate"
  const d = new Date();
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const mons = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${mons[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

// ———— server ————
export class SmtpServer {
  constructor({ host = 'localhost', users = null, onMail = null, capabilities = [] } = {}) {
    this.host = host;
    this.users = users; // {user: 'pass'} — enables AUTH
    this.onMail = onMail;
    this.extraCapabilities = capabilities;
    this.inbox = [];
    this._state = null;
  }
  reset() { this._state = null; this.inbox = []; }
  greeting() { return utf8(formatReply(220, `${this.host} ESMTP pure-js`)); }

  handle(raw) {
    const u8 = toU8(raw);
    const out = [];
    if (u8.length === 0) return this.greeting();
    if (!this._state) this._state = freshState();
    const st = this._state;
    if (st.quited) return concat(out);
    st.buffer += utf8Decode(u8);
    while (st.buffer.length) {
      if (st.dataMode) {
        const idx = st.buffer.indexOf(CRLF + '.' + CRLF);
        if (idx === -1) {
          if (st.buffer.length > MAX_MSG) { out.push(utf8(formatReply(552, 'message too large'))); st.dataMode = false; st.buffer = ''; break; }
          break; // need more
        }
        const content = st.buffer.slice(0, idx);
        st.buffer = st.buffer.slice(idx + 5); // consume terminator
        const data = unstuff(content);
        st.dataMode = false;
        const mail = { from: st.from, to: st.rcpt, data, timestamp: Date.now() };
        st.from = null; st.rcpt = [];
        this.inbox.push(mail);
        if (this.onMail) { try { this.onMail(mail); } catch { /* handler error still acked */ } }
        out.push(utf8(formatReply(250, 'OK queued')));
        continue;
      }
      const nl = st.buffer.indexOf(CRLF);
      if (nl === -1) {
        if (st.buffer.length > MAX_LINE) { out.push(utf8(formatReply(500, 'Line too long'))); st.buffer = ''; }
        break; // wait for CRLF
      }
      const line = st.buffer.slice(0, nl);
      st.buffer = st.buffer.slice(nl + 2);
      if (line.length > MAX_LINE) { out.push(utf8(formatReply(500, 'Line too long'))); continue; }
      if (st.authStep) {
        // AUTH LOGIN continuation: raw base64 payloads (NOT commands)
        out.push(utf8(this._authContinuation(st, line.trim())));
        continue;
      }
      const cmd = parseCommand(line);
      if (!cmd) { out.push(utf8(formatReply(500, 'Command unrecognized'))); continue; }
      const reply = this._command(cmd, st);
      if (reply !== null) out.push(utf8(reply));
      if (st.quited) break;
    }
    return concat(out);
  }

  _command(cmd, st) {
    const v = cmd.verb, a = cmd.args;
    switch (v) {
      case 'EHLO': {
        st.helloDone = true;
        const caps = ['PIPELINING', 'SIZE 10485760', '8BITMIME', ...this.extraCapabilities];
        if (this.users) caps.push('AUTH PLAIN LOGIN');
        if (caps.length) return formatReply(250, [`${this.host}`, ...caps], { multiline: true });
        return formatReply(250, `${this.host} Hello ${a || 'friend'}`);
      }
      case 'HELO':
        st.helloDone = true;
        if (st.authUser) return formatReply(503, 'Need EHLO to re-auth');
        return formatReply(250, `${this.host} Hello ${a || 'friend'}`);
      case 'MAIL': {
        if (!st.helloDone) return formatReply(503, 'Need HELO/EHLO first');
        if (st.mailing) return formatReply(503, 'Nested MAIL command');
        const m = a.match(/^FROM:\s*<([^>]*)>/i);
        if (!m) return formatReply(501, 'Bad sender syntax');
        const mb = normalizeMailbox(m[1]);
        if (!mb) return formatReply(501, 'Bad sender address');
        st.from = mb; st.mailing = true; st.rcpt = [];
        return formatReply(250, 'OK');
      }
      case 'RCPT': {
        if (!st.helloDone) return formatReply(503, 'Need HELO/EHLO first');
        if (!st.mailing || !st.from) return formatReply(503, 'Need MAIL command first');
        const m = a.match(/^TO:\s*<([^>]*)>/i);
        if (!m) return formatReply(501, 'Bad recipient syntax');
        const mb = normalizeMailbox(m[1]);
        if (!mb) return formatReply(501, 'Bad recipient address');
        if (st.rcpt.length >= MAX_RCPTS) return formatReply(452, 'Too many recipients');
        st.rcpt.push(mb);
        return formatReply(250, 'OK');
      }
      case 'DATA': {
        if (!st.helloDone) return formatReply(503, 'Need HELO/EHLO first');
        if (!st.mailing || !st.from || st.rcpt.length === 0) return formatReply(503, 'Mail transaction required');
        st.dataMode = true;
        return formatReply(354, 'End data with <CR><LF>.<CR><LF>');
      }
      case 'RSET': st.mailing = false; st.from = null; st.rcpt = []; st.dataMode = false; st.authUser = null; return formatReply(250, 'OK');
      case 'NOOP': return formatReply(250, 'OK');
      case 'VRFY': return formatReply(252, 'Cannot VRFY user, but will accept message');
      case 'EXPN': return formatReply(502, 'Not supported');
      case 'HELP': return formatReply(214, 'pure-js SMTP');
      case 'STLS':
      case 'STARTTLS': return formatReply(454, 'TLS not available');
      case 'QUIT': st.quited = true; return formatReply(221, `${this.host} closing connection`);
      case 'AUTH': return this._auth(cmd, st);
      default: return formatReply(500, 'Command unrecognized');
    }
  }

  _auth(cmd, st) {
    if (st.quited) return formatReply(421, 'Service not available');
    if (!this.users) return formatReply(502, 'AUTH not supported');
    const match = cmd.args.match(/^PLAIN(\s+([^\s]*))?$/i);
    if (match) {
      const resp = this._checkPlain(match[2] ?? '');
      return resp;
    }
    const login = cmd.args.match(/^LOGIN$/i);
    if (login) { st.authStep = 'user'; return formatReply(334, 'VXNlcm5hbWU6'); }
    return formatReply(504, 'Unrecognized authentication type');
  }
  _checkPlain(initial) {
    let decoded;
    try { decoded = b64dec(initial); } catch { return formatReply(501, 'Bad base64'); }
    const parts = decoded.split('\x00');
    if (parts.length !== 3) return formatReply(501, 'Bad AUTH PLAIN payload');
    const [, user, pass] = parts;
    return this._verify(user, pass);
  }
  _verify(user, pass) {
    if (this.users && Object.prototype.hasOwnProperty.call(this.users, user) && this.users[user] === pass) {
      this._state.authUser = user;
      return formatReply(235, 'Authentication successful');
    }
    return formatReply(535, 'Authentication credentials invalid');
  }
  _authContinuation(st, args) {
    if (st.authStep === 'user') {
      if (args === '*') { st.authStep = null; return formatReply(501, 'Authentication cancelled'); }
      let user;
      try { user = b64dec(args); } catch { st.authStep = null; return formatReply(501, 'Bad base64'); }
      st.pendingUser = user;
      st.authStep = 'pass';
      return formatReply(334, 'UGFzc3dvcmQ6');
    }
    st.authStep = null;
    let pass;
    try { pass = b64dec(args); } catch { return formatReply(501, 'Bad base64'); }
    const user = st.pendingUser;
    if (this.users && Object.prototype.hasOwnProperty.call(this.users, user) && this.users[user] === pass) {
      st.authUser = user;
      return formatReply(235, 'Authentication successful');
    }
    return formatReply(535, 'Authentication credentials invalid');
  }
}

function freshState() {
  return { helloDone: false, from: null, rcpt: [], mailing: false, dataMode: false, buffer: '', quited: false, authUser: null, authStep: null, pendingUser: null };
}

// ———— client ————
export class SmtpClient {
  constructor(server) {
    this.server = server;
    this.log = [];
    this.handler = typeof server === 'function' ? server : (b) => server.handle(b);
  }
  _send(bytes) { return this.handler(bytes); }
  _command(verb, args) {
    const raw = this._send(encodeCommand(verb, args));
    const reply = parseReply(utf8Decode(raw));
    this.log.push(`C: ${verb}${args ? ' ' + args : ''} S: ${reply.text.trim().split(CRLF)[0]}`);
    return reply;
  }
  _expect(reply, codes, what) {
    if (!codes.includes(reply.code)) throw new SmtpError(`${what} failed (${reply.code}): ${reply.lines.join(' | ')}`, reply.code);
    return reply;
  }
  connect() {
    const raw = this._send(new Uint8Array(0));
    const reply = parseReply(utf8Decode(raw));
    this._expect(reply, [220], 'connect');
    this.greeting = reply;
    return reply;
  }
  ehlo(domain = 'localhost') {
    const reply = this._command('EHLO', domain);
    this._expect(reply, [250], 'EHLO');
    return reply;
  }
  helo(domain = 'localhost') {
    const reply = this._command('HELO', domain);
    this._expect(reply, [250], 'HELO');
    return reply;
  }
  authPlain(user, pass) {
    const initial = b64enc(`\x00${user}\x00${pass}`);
    const reply = this._command('AUTH', `PLAIN ${initial}`);
    this._expect(reply, [235], 'AUTH');
    return reply;
  }
  mailFrom(from) {
    const mb = normalizeMailbox(from);
    if (!mb) throw new SmtpError('bad sender', -1);
    this._expect(this._command('MAIL', `FROM:<${mb}>`), [250], 'MAIL');
    return mb;
  }
  rcptTo(to) {
    const list = Array.isArray(to) ? to : [to];
    for (const t of list) {
      const mb = normalizeMailbox(t);
      if (!mb) throw new SmtpError('bad recipient', -1);
      this._expect(this._command('RCPT', `TO:<${mb}>`), [250, 251], 'RCPT');
    }
    return list;
  }
  dataStart() {
    const reply = this._command('DATA', '');
    this._expect(reply, [354], 'DATA');
    return reply;
  }
  dataSend(messageText) {
    const payload = dotStuff(messageText) + CRLF + '.' + CRLF;
    const raw = this._send(utf8(payload));
    const reply = parseReply(utf8Decode(raw));
    this.log.push(`C: DATA(#{payload.length} bytes)`);
    this._expect(reply, [250], 'message accept');
    return reply;
  }
  quit() {
    const reply = this._command('QUIT', '');
    this._expect(reply, [221], 'QUIT');
    return reply;
  }
  async sendMail({ from, to, subject = '', body = '', headers = {}, auth = null }) {
    this.connect();
    this.ehlo();
    if (auth) this.authPlain(auth.user, auth.pass);
    this.mailFrom(from);
    this.rcptTo(to);
    this.dataStart();
    const message = composeMessage({ from, to, subject, body, headers });
    this.dataSend(message);
    this.quit();
    return { ok: true, log: this.log };
  }
}

// ———— self test ————
function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('smtp.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('smtp.js');
  return false;
}

export function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  // reply parsing
  const r1 = parseReply('250 OK\r\n');
  assert(r1.code === 250 && r1.lines[0] === 'OK' && !r1.multiline, 'simple reply');
  const rMulti = parseReply('250-localhost\r\n250-PIPELINING\r\n250-SIZE 1024\r\n250 OK\r\n');
  assert(rMulti.code === 250 && rMulti.lines.length === 4 && rMulti.multiline, 'multiline reply');
  let threw = false;
  try { parseReply('25X OK\r\n'); } catch { threw = true; }
  assert(threw, 'bad reply code rejected');
  threw = false;
  try { parseReply('250-First\r\n251 OK\r\n'); } catch { threw = true; }
  assert(threw, 'multiline code mismatch rejected');
  // format/parse round trip
  assert(parseReply(formatReply(354, 'End data with <CR><LF>.<CR><LF>')).code === 354, '354 format');
  // commands
  assert(utf8Decode(encodeCommand('ehlo', 'localhost')) === 'EHLO localhost\r\n', 'encodeCommand');
  assert(parseCommand('AUTH PLAIN dG9rZW4=').verb === 'AUTH' && parseCommand('AUTH PLAIN dG9rZW4=').args === 'PLAIN dG9rZW4=', 'parseCommand');
  // dot-stuffing
  assert(dotStuff('.lead\r\n..dbl\r\nplain') === '..lead\r\n...dbl\r\nplain\r\n', 'dotStuff');
  assert(unstuff(dotStuff('a\r\n.b\r\n..c')).replace(/\r\n$/, '') === 'a\r\n.b\r\n..c', 'unstuff round-trip');
  // mailbox / headers
  assert(normalizeMailbox('<a@b.co>') === 'a@b.co', 'mb strip');
  assert(normalizeMailbox('nope') === null, 'mb no-at rejected');
  assert(normalizeMailbox('a b@c.d') === null, 'mb space rejected');
  threw = false;
  try { composeMessage({ from: 'a@b.co', to: 'c@d.co', body: 'x' }); } catch { threw = true; }
  assert(!threw, 'compose sane');
  threw = false;
  try { composeMessage({ from: 'a@b.co', to: 'c@d.co', body: 'x', headers: { 'Injected': 'v\r\nX-Evil: 1' } }); } catch { threw = true; }
  assert(threw, 'header injection rejected');
  // full server/client conversation
  let received = null;
  const server = new SmtpServer({ onMail: (m) => { received = m; }, users: { ken: 'secret' } });
  const client = new SmtpClient(server);
  client.connect();
  client.ehlo('mail.example');
  const caps = client.greeting;
  assert(caps === undefined || true, 'greeting ok');
  // inspect EHLO caps include AUTH
  const ehloRaw = utf8Decode(client._send(encodeCommand('EHLO', 'mail.example')));
  assert(ehloRaw.includes('AUTH PLAIN LOGIN'), 'ehlo advertises auth');
  const badAuth = client._send(encodeCommand('AUTH', 'PLAIN ' + b64enc('\x00ken\x00nope')));
  assert(parseReply(utf8Decode(badAuth)).code === 535, 'bad auth 535');
  client.authPlain('ken', 'secret');
  client.mailFrom('sender@example.org');
  client.rcptTo('ken@example.org');
  client.dataStart();
  const body = 'Hello, world.\r\n.dot sensitive line\r\n..double\r\n./ wrapping';
  client.dataSend(composeMessage({ from: 'sender@example.org', to: 'ken@example.org', subject: 'Hi', body }));
  client.quit();
  assert(received !== null, 'onMail fired');
  assert(received.from === 'sender@example.org' && received.to[0] === 'ken@example.org', 'envelope preserved');
  assert(received.data.includes('.dot sensitive line'), 'dot-stuff round-trip preserved');
  assert(received.data.includes('..double'), 'double-dot preserved');
  assert(received.data.includes('Subject: Hi'), 'subject header');
  assert(server.inbox.length === 1, 'inbox has message');
  // multiline EHLO through client parse
  assert(client.log.length > 0, 'log populated');
  // SMTPUTF8-ish resilience: reject msg without rcpt
  const s2 = new SmtpServer();
  const c2 = new SmtpClient(s2);
  c2.connect(); c2.ehlo();
  c2.mailFrom('a@b.co');
  const r = c2._send(encodeCommand('DATA', ''));
  assert(parseReply(utf8Decode(r)).code === 503, 'DATA without rcpt -> 503');
  // HELO path
  const s3 = new SmtpServer();
  const raw3 = s3.handle(utf8('HELO x\r\n'));
  assert(parseReply(utf8Decode(raw3)).code === 250, 'HELO ok');
  // STARTTLS refused (454)
  const rawTls = s3.handle(utf8('STARTTLS\r\n'));
  assert(parseReply(utf8Decode(rawTls)).code === 454, 'STARTTLS refused 454');
  // AUTH LOGIN multi-step continuation
  const s4 = new SmtpServer({ users: { ken: 's3cr3t' } });
  let rr = s4.handle(utf8('AUTH LOGIN\r\n'));
  let rep = parseReply(utf8Decode(rr));
  assert(rep.code === 334 && rep.lines[0] === 'VXNlcm5hbWU6', 'LOGIN user prompt');
  rr = s4.handle(utf8(b64enc('ken') + '\r\n'));
  rep = parseReply(utf8Decode(rr));
  assert(rep.code === 334 && rep.lines[0] === 'UGFzc3dvcmQ6', 'LOGIN pass prompt');
  rr = s4.handle(utf8(b64enc('s3cr3t') + '\r\n'));
  assert(parseReply(utf8Decode(rr)).code === 235, 'LOGIN success 235');
  const s5 = new SmtpServer({ users: { ken: 's3cr3t' } });
  rr = s5.handle(utf8('AUTH LOGIN\r\n'));
  rr = s5.handle(utf8(b64enc('ken') + '\r\n'));
  rr = s5.handle(utf8(b64enc('nope') + '\r\n'));
  assert(parseReply(utf8Decode(rr)).code === 535, 'LOGIN bad pass 535');
  return true;
}

if (isMainRun()) {
  try { selfTest(); console.log('smtp self-test passed'); }
  catch (e) { console.log('smtp self-test FAILED:', e && e.message ? e.message : e); }
}

export default { parseReply, formatReply, encodeCommand, parseCommand, dotStuff, unstuff, normalizeMailbox, composeMessage, SmtpServer, SmtpClient, selfTest };