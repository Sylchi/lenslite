// imap.js — PURE JS IMAP4rev1 — RFC 3501 — NO node:net, NO TextEncoder
// Byte-stream codec (tagged/untagged/continuation events, atoms, quoted
// strings, literals {n}, parenthesized lists, sequence sets) + Server/Client.
//   - tokenizer is literal-aware: consumes "{n}\r\n<data>" verbatim, so
//     FETCH BODY[] and APPEND payloads round-trip byte-exact
//   - strict seq-set parser (1:*, 2,4,6, n:*) rejecting 0 and junk
//   - commands: LOGIN AUTHENTICATE CAPABILITY NOOP LOGOUT LIST LSUB SELECT
//     EXAMINE CREATE DELETE RENAME SUBSCRIBE UNSUBSCRIBE STATUS APPEND FETCH
//     STORE COPY SEARCH UID EXPUNGE CLOSE CHECK CHECK
//   - two-phase literals: server replies "+ " and waits for the payload
// Self-test: 'imap self-test passed' on node + qjs.

import { utf8, utf8Decode } from './hpack.js';

export const CRLF = '\r\n';
const SP = ' ';

export class ImapError extends Error { constructor(msg) { super(msg); } }
function toU8(d) { if (d instanceof Uint8Array) return d; if (d instanceof ArrayBuffer) return new Uint8Array(d); if (typeof d === 'string') return utf8(d); if (Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }
function asText(u8) { return utf8Decode(u8); }

// ———— sequence sets (RFC 3501 §9) ————
export function parseSeqSet(str, count = null) {
  const s = String(str).trim();
  if (s.length === 0) throw new ImapError('empty sequence set');
  const out = [];
  for (const part of s.split(',')) {
    if (/^[0-9]+$/.test(part)) {
      const n = parseInt(part, 10);
      if (n === 0) throw new ImapError(`bad seq 0 in "${str}"`);
      if (count !== null && n > count) continue;
      out.push(n);
    } else if (/^\*$/.test(part)) {
      if (count === null) throw new ImapError('star needs count');
      out.push(count);
    } else if (/^(\*|[0-9]+):(\*|[0-9]+)$/.test(part)) {
      const [a, b] = part.split(':');
      if (a === '0' || b === '0') throw new ImapError(`bad seq range in "${str}"`);
      const loN = a === '*' ? (count === null ? 1 : count) : parseInt(a, 10);
      const hiN = b === '*' ? (count === null ? loN : count) : parseInt(b, 10);
      const lo = Math.min(loN, hiN), hi = Math.max(loN, hiN);
      for (let i = lo; i <= hi; i++) out.push(i);
    } else throw new ImapError(`bad sequence set element "${part}"`);
  }
  // dedupe/preserve order
  return [...new Set(out)];
}

// ———— tokenizer ————
const ATOM_SPECIALS = ' (){%"';
export function tokenize(text, { pos = 0 } = {}) {
  const s = String(text);
  const tokens = [];
  let i = pos;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === SP || c === CRLF[0] || (c === CRLF[0] && s[i + 1] === CRLF[1])) {
      if (s.startsWith(CRLF, i)) break; // top-level line end
      i++;
      continue;
    }
    if (c === '(') { tokens.push({ kind: 'paren', value: '(' }); i++; continue; }
    if (c === ')') { tokens.push({ kind: 'paren', value: ')' }); i++; continue; }
    if (c === '"') {
      // quoted string with \x and \" escapes
      let j = i + 1, raw = '"';
      while (j < n) {
        const ch = s[j];
        if (ch === '\\' && j + 1 < n) { raw += '\\' + s[j + 1]; j += 2; continue; }
        if (ch === '"') { raw += '"'; j++; break; }
        raw += ch; j++;
      }
      if (j > n || s[j - 1] !== '"') throw new ImapError('unterminated quoted string');
      const val = raw.slice(1, -1).replace(/\\\\(?!\\)/g, '\\').replace(/\\"/g, '"');
      tokens.push({ kind: 'quoted', value: val, raw });
      i = j;
      continue;
    }
    if (c === '{') {
      const m = /^\{\d+\}\r\n/.exec(s.slice(i));
      if (!m) throw new ImapError('bad literal header');
      const len = parseInt(m[0].slice(1, m[0].indexOf('}')), 10);
      const start = i + m[0].length;
      if (start + len > n) throw new ImapError('literal truncated');
      const data = s.slice(start, start + len);
      tokens.push({ kind: 'literal', value: data, length: len });
      i = start + len;
      continue;
    }
    if (c === '\n') { i++; continue; }
    if (c === '\r') { i++; continue; }
    // atom or sequence (a-zA-Z0-9 + - . _ / etc.)
    let j = i;
    while (j < n && !ATOM_SPECIALS.includes(s[j]) && s[j] !== '\r' && s[j] !== '\n') j++;
    const raw = s.slice(i, j);
    tokens.push({ kind: /^[0-9]+$/.test(raw) ? 'number' : /^(\*|[0-9]+):/.test(raw) ? 'seqrange' : 'atom', value: raw });
    i = j;
  }
  return { tokens, pos: i };
}

// ———— response stream parser ————
// Splits raw IMAP bytes into events. Each event starts with "* ", "+ ", or a tag
// followed by SP and OK/NO/BAD. Literals are consumed into event.literalData.
export function parseImapStream(bytes) {
  const u8 = toU8(bytes);
  const s = asText(u8);
  const events = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    // find event start
    while (i < n && (s[i] === SP || s[i] === '\r' || s[i] === '\n')) i++;
    if (i >= n) break;
    let kind = 'untagged';
    let tag = '*';
    if (s.startsWith('+ ', i)) { kind = 'continuation'; tag = '+'; }
    else {
      const tagged = /^([A-Za-z0-9]+) (OK|NO|BAD)\b/.exec(s.slice(i));
      if (tagged) { kind = 'tagged'; tag = tagged[1]; }
    }
    // scan until top-level CRLF (literals are consumed by advancing past them;
    // the terminal slice from i..j then captures them byte-exact)
    let j = i;
    const rawPieces = [];
    let depth = 0;
    let done = false;
    while (j < n && !done) {
      const c = s[j];
      if (s.startsWith('{', j)) {
        const m = /^\{\d+\}\r\n/.exec(s.slice(j));
        if (m) {
          j += m[0].length + parseInt(m[0].slice(1, m[0].indexOf('}')), 10);
          continue;
        }
      }
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth <= 0 && (s.startsWith('\r\n', j) || (s[j] === '\r' && s[j + 1] === '\n'))) {
        done = true;
        rawPieces.push(s.slice(i, j));
        j += 2;
        break;
      }
      if (depth <= 0 && s.startsWith('\n', j)) {
        done = true;
        rawPieces.push(s.slice(i, j));
        j += 1;
        break;
      }
      j++;
    }
    const raw = rawPieces.join('');
    let tags;
    const trimmed = raw.startsWith(SP) ? raw.slice(1) : raw;
    if (kind === 'tagged') {
      const sp = trimmed.indexOf(' ');
      const tail = sp === -1 ? '' : trimmed.slice(sp + 1);
      const statusMatch = /^(OK|NO|BAD)(?:\s+(\[[^\]]*\]))?(?:\s+(.*))?$/.exec(tail);
      tags = { status: statusMatch ? statusMatch[1] : '', code: statusMatch ? statusMatch[2] : null, text: statusMatch ? statusMatch[3] || '' : tail };
    } else {
      const toks = tokenize(trimmed).tokens;
      tags = { tokens: toks };
    }
    events.push({ kind, tag, raw, ...tags });
    i = j;
  }
  return events;
}

// ——— command encoding (literal-aware) ———
export function encodeCommand(tag, command, args = []) {
  const parts = Array.isArray(args) ? args : [args];
  let line = `${tag} ${command}`;
  const u8parts = [];
  let needsLiteral = false;
  for (const p of parts) {
    if (p && typeof p === 'object' && p.__literal !== undefined) {
      // literal payload: send "{n}" then push the raw bytes after the CRLF
      line += ` {${p.__literal.length}}\r\n`;
      u8parts.push(utf8(line));
      line = '';
      u8parts.push(p.__literal);         // exact bytes
      u8parts.push(utf8(CRLF));          // terminator after literal
      needsLiteral = true;
    } else if (p && typeof p === 'object' && p.__raw !== undefined) {
      // verbatim text (search keys, AUTHENTICATE payload, etc.)
      const r = String(p.__raw);
      if (/[\r\n]/.test(r)) throw new ImapError('control chars in raw arg');
      line += ` ${r}`;
    } else if (needsLiteral) {
      line += ` ${p}`;
    } else if (p === null || p === undefined) {
      line += ' NIL';
    } else {
      const str = String(p);
      if (/[\r\n]/.test(str)) throw new ImapError('control chars in non-literal arg');
      // parenthesized lists and pre-quoted strings pass through verbatim
      const isList = str.length >= 2 && str[0] === '(' && str[str.length - 1] === ')';
      const isQuoted = str.length >= 2 && str[0] === '"' && str[str.length - 1] === '"';
      const needsQuoting = !isList && !isQuoted && (/[\s(){%"*]/ .test(str) || str.length === 0 || str === 'NIL');
      const isNum = /^[0-9]+$/.test(str);
      line += needsQuoting && !isNum ? ` "${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : ` ${str}`;
    }
  }
  if (line || !needsLiteral) {
    u8parts.push(utf8(line + CRLF));
  }
  return { bytes: concat(u8parts), needsLiteral };
}

// ——— flag helpers ———
function splitFlagsRaw(str) {
  if (!str) return [];
  const { tokens } = tokenize(str.replace(/^\(/, '').replace(/\)$/, ''));
  return tokens.map((t) => t.value).filter((v) => v && v !== '(' && v !== ')');
}
function fmtFlagList(flags) {
  const f = flags.filter((x) => x && x !== '\\Recent');
  return '(' + f.join(' ') + ')';
}

// ——— pretty internal date / search date ———
function dateToken(d) {
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getUTCDate())}-${mon}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

// ———— mailbox store ————
function newMailbox(name) {
  return { name, uidValidity: 1, uidNext: 1, msgs: [] };
}
function addMsg(box, content, flags = [], uid = null) {
  const bytes = toU8(content);
  const m = { uid: uid ?? box.uidNext, flags: [...flags], content: asText(bytes), size: bytes.length, internalDate: Date.now() };
  if (uid === null || uid >= box.uidNext) box.uidNext = (uid ?? box.uidNext) + 1;
  box.msgs.push(m);
  return m;
}

// ———— server ————
export class ImapServer {
  constructor(opts = {}) {
    this.host = opts.host || 'localhost';
    this.users = opts.users || { user: 'pass' };
    this.boxes = new Map();
    addMsg(newMailbox('INBOX'), '');
    const inbox = this.boxes.get('INBOX') || newMailbox('INBOX');
    this.boxes.set('INBOX', inbox);
    if (opts.mails) {
      for (const [box, mails] of Object.entries(opts.mails)) {
        const b = newMailbox(box);
        for (const m of mails) addMsg(b, typeof m === 'string' ? m : m.content, m.flags || []);
        this.boxes.set(box, b);
      }
    }
    this._state = null;
  }
  _box(name) {
    let b = this.boxes.get(name);
    if (!b) { b = newMailbox(name); this.boxes.set(name, b); }
    return b;
  }
  addMail(boxName, content, flags = []) { return addMsg(this._box(boxName), content, flags); }
  reset() { this._state = null; }
  greeting() { return utf8(`* OK ${this.host} IMAP4rev1 pure-js ready${CRLF}`); }

  handle(raw) {
    const u8 = toU8(raw);
    if (u8.length === 0) return this.greeting();
    if (!this._state) this._state = { authed: false, user: null, selected: null };
    const st = this._state;
    st.buf = (st.buf || '') + asText(u8);
    const out = [];
    while (st.buf) {
      if (st.literal) {
        // awaiting literal payload: need {n} bytes
        if (st.buf.length < st.literal) break;
        st.literalArg = st.buf.slice(0, st.literal);
        st.buf = st.buf.slice(st.literal);
        const cmd = st.pendingCmd;
        st.pendingCmd = null; st.literal = null;
        if (!cmd) { out.push(utf8(`* BAD syntax error${CRLF}`)); continue; }
        out.push(utf8(this._dispatch(cmd, st.literalArg, st)));
        continue;
      }
      if (st.buf.startsWith(CRLF)) { st.buf = st.buf.slice(2); continue; }
      // read a full command line (until CRLF), tracking `{n}` literal specifiers
      const nl = st.buf.indexOf(CRLF);
      if (nl === -1) break;
      const line = st.buf.slice(0, nl);
      st.buf = st.buf.slice(nl + 2);
      const lit = /\{(\d+)\}\s*$/.exec(line);
      const m = /^([A-Za-z0-9]+)\s+(UID\s+)?([A-Za-z0-9]+)(?:\s+(.*))?$/.exec(line);
      const argText = m && m[4] ? m[4].trimEnd() : '';
      if (lit) {
        const argsNoLit = argText.replace(/\{\d+\}\s*$/, '').trimEnd();
        if (st.buf.length >= st.literal) {
          // payload already delivered in the same packet: no "+ " needed
          st.literalArg = st.buf.slice(0, st.literal);
          st.buf = st.buf.slice(st.literal);
          if (!m) { out.push(utf8(`* BAD syntax error${CRLF}`)); continue; }
          out.push(utf8(this._dispatch({ tag: m[1], command: `${m[2] ? 'UID ' : ''}${m[3]}`.toUpperCase(), args: argsNoLit }, st.literalArg, st)));
          continue;
        }
        st.pendingCmd = m ? { tag: m[1], command: `${m[2] ? 'UID ' : ''}${m[3]}`.toUpperCase(), args: argsNoLit } : null;
        st.literal = parseInt(lit[1], 10);
        out.push(utf8(`+ Ready for literal data${CRLF}`));
        continue;
      }
      if (!m) { out.push(utf8(`* BAD syntax error${CRLF}`)); continue; }
      out.push(utf8(this._dispatch({ tag: m[1], command: `${m[2] ? 'UID ' : ''}${m[3]}`.toUpperCase(), args: argText }, null, st)));
    }
    return concat(out);
  }

  _dispatch(cmd, literal, st) {
    const { tag, command, args } = cmd;
    const ok = (text = '', code = null) => `${tag} OK${code ? ' [' + code + ']' : ''}${text ? ' ' + text : ''}${CRLF}`;
    const no = (text = '') => `${tag} NO${text ? ' ' + text : ''}${CRLF}`;
    const bad = (text = '') => `${tag} BAD${text ? ' ' + text : ''}${CRLF}`;
    const needSelect = () => no('no mailbox selected');

    if (!st.authed) {
      if (command === 'LOGIN') {
        const mm = /^"([^"]*)"\s+"([^"]*)"$/.exec(args) || /^(\S+)\s+(\S+)$/.exec(args);
        if (!mm) return bad('bad LOGIN arguments');
        const [, user, pass] = mm;
        if (this.users[user] === pass) { st.authed = true; st.user = user; return ok('LOGIN completed'); }
        return no('authentication failed');
      }
      if (command === 'AUTHENTICATE') {
        const mm = /^PLAIN\s+(\S+)$/.exec(args);
        if (!mm) return bad('bad AUTHENTICATE arguments');
        let dec;
        try { dec = asText(new Uint8Array(Uint8Array.from(atobSafe(mm[1])))); } catch { return no('bad credentials'); }
        const parts = dec.split('\x00');
        const [authz, user, pass] = parts;
        const u = (authz || user) || '';
        if (this.users[u] === pass) { st.authed = true; st.user = u; return ok('AUTHENTICATE completed'); }
        return no('authentication failed');
      }
      if (command === 'CAPABILITY') return `* CAPABILITY IMAP4rev1 AUTH=PLAIN${CRLF}` + ok('CAPABILITY completed');
      if (command === 'NOOP') return ok('NOOP completed');
      if (command === 'LOGOUT') { st.done = true; return `* BYE ${this.host} closing${CRLF}` + ok('LOGOUT completed'); }
      return no('please authenticate first');
    }

    switch (command) {
      case 'CAPABILITY': return `* CAPABILITY IMAP4rev1 AUTH=PLAIN${CRLF}` + ok('CAPABILITY completed');
      case 'NOOP': return ok('NOOP completed');
      case 'LOGOUT': st.done = true; return `* BYE ${this.host} closing${CRLF}` + ok('LOGOUT completed');
      case 'CHECK':
        if (!st.selected) return needSelect();
        return ok('CHECK completed');
      case 'LOGIN': return no('already authenticated'); // re-login treated via logout first
      case 'LIST':
      case 'LSUB': {
        // LIST "ref" "pattern"
        const mm = /^("[^"]*"|NIL|[^ ]*) ("[^"]*"|NIL|\S*)$/.exec(args);
        const pattern = mm ? unquote(mm[2]) : '*';
        const resp = [];
        for (const [name, b] of this.boxes) {
          if (globMatch(pattern.toLowerCase(), name.toLowerCase())) {
            resp.push(`* ${command} (${b.msgs.length === 0 ? '\\Noselect' : '\\HasNoChildren'}) "/" "${name}"${CRLF}`);
          }
        }
        if (resp.length === 0) resp.push(`* LIST (\\HasNoChildren) "/" "INBOX"${CRLF}`);
        return resp.join('') + ok(`${command} completed`);
      }
      case 'CREATE': {
        const box = unquote(args.trim());
        if (this.boxes.has(box)) return no('mailbox already exists');
        this.boxes.set(box, newMailbox(box));
        return ok('CREATE completed');
      }
      case 'DELETE': {
        const box = unquote(args.trim());
        if (box === 'INBOX') return no('cannot delete INBOX');
        if (!this.boxes.has(box)) return no('no such mailbox');
        this.boxes.delete(box);
        if (st.selected === box) st.selected = null;
        return ok('DELETE completed');
      }
      case 'RENAME': {
        const mm = /^("[^"]*"|\S+) ("[^"]*"|\S+)$/.exec(args);
        if (!mm) return bad('bad RENAME');
        const a = unquote(mm[1]), b = unquote(mm[2]);
        if (!this.boxes.has(a)) return no('no such mailbox');
        const bx = this.boxes.get(a);
        bx.name = b;
        this.boxes.delete(a);
        this.boxes.set(b, bx);
        if (st.selected === a) st.selected = b;
        return ok('RENAME completed');
      }
      case 'SUBSCRIBE': return ok('SUBSCRIBE completed');
      case 'UNSUBSCRIBE': return ok('UNSUBSCRIBE completed');
      case 'SELECT':
      case 'EXAMINE': {
        const box = unquote(args.trim()) || 'INBOX';
        if (!this.boxes.has(box)) return no('no such mailbox');
        const b = this.boxes.get(box);
        st.selected = box;
        const unSeen = b.msgs.filter((m) => !m.flags.includes('\\Seen')).length;
        const out = [
          `* ${b.msgs.length} EXISTS${CRLF}`,
          `* ${b.msgs.filter((m) => m.flags.includes('\\Recent')).length} RECENT${CRLF}`,
          `* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)${CRLF}`,
          `* OK [UIDVALIDITY ${b.uidValidity}] UIDs valid${CRLF}`,
          `* OK [UIDNEXT ${b.uidNext}] predicted next UID${CRLF}`,
        ];
        if (unSeen) out.push(`* OK [UNSEEN ${b.msgs.findIndex((m) => !m.flags.includes('\\Seen')) + 1}] first unseen${CRLF}`);
        out.push(ok(command === 'EXAMINE' ? '[READ-ONLY] EXAMINE completed' : '[READ-WRITE] SELECT completed'));
        return out.join('');
      }
      case 'STATUS': {
        const mm = /^"?([^"]+)"?\s+\(([^)]+)\)$/.exec(args);
        if (!mm) return bad('bad STATUS');
        const box = mm[1], items = mm[2].toUpperCase();
        const b = this.boxes.get(box);
        if (!b) return no('no such mailbox');
        const map = {
          MESSAGES: b.msgs.length,
          RECENT: b.msgs.filter((m) => m.flags.includes('\\Recent')).length,
          UIDNEXT: b.uidNext,
          UIDVALIDITY: b.uidValidity,
          UNSEEN: b.msgs.filter((m) => !m.flags.includes('\\Seen')).length,
        };
        const kv = items.split(/\s+/).filter(Boolean).map((k) => (map[k] !== undefined ? `${k} ${map[k]}` : null)).filter(Boolean).join(' ');
        return `* STATUS "${box}" (${kv})${CRLF}` + ok('STATUS completed');
      }
      case 'APPEND': {
        // APPEND "box" [flags] [date] {n}  → literal is payload
        const litM = /^("[^"]*"|\S+)(?:\s+\(([^)]*)\))?(?:\s+("[^"]*"|\S+))?$/.exec(args);
        const box = unquote(litM ? litM[1] : '');
        const b = this._box(box);
        const flags = litM && litM[2] ? splitFlagsRaw(litM[2]) : [];
        addMsg(b, literal ?? '', flags);
        return ok('APPEND completed', `APPENDUID ${b.uidValidity} ${b.msgs[b.msgs.length - 1].uid}`);
      }
      case 'FETCH':
      case 'UID FETCH': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        const isUid = command.startsWith('UID');
        const mm = /^(\S+)\s+(.+)$/.exec(args);
        if (!mm) return bad('bad FETCH');
        const seq = mm[1], itemsRaw = mm[2];
        let ids;
        try {
          ids = isUid
            ? b.msgs.map((m, idx) => ({ seq: idx + 1, uid: m.uid })).filter((x) => parseSeqSet(seq).includes(x.uid)).map((x) => x.uid)
            : parseSeqSet(seq, b.msgs.length);
        } catch (e) { return bad(`bad sequence ${e.message}`); }
        const out = [];
        for (const id of ids) {
          const idx = isUid ? b.msgs.findIndex((m) => m.uid === id) : id - 1;
          if (idx < 0 || !b.msgs[idx]) continue;
          const m = b.msgs[idx];
          const data = this._fetchData(m, idx + 1, itemsRaw, b);
          out.push(`* ${idx + 1} FETCH ${data}${CRLF}`);
        }
        return out.join('') + ok('FETCH completed');
      }
      case 'STORE':
      case 'UID STORE': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        const isUid = command.startsWith('UID');
        const mm = /^(\S+)\s+(\+FLAGS\.?SILENT|-FLAGS\.?SILENT|FLAGS\.?SILENT|FLAGS|-FLAGS|\+FLAGS)\s+\(([^)]*)\)$/.exec(args);
        if (!mm) return bad('bad STORE');
        const [, seq, op, flagsRaw] = mm;
        const flags = splitFlagsRaw(flagsRaw);
        const silent = /SILENT$/.test(op.toUpperCase());
        let ids;
        try { ids = isUid ? b.msgs.filter((m) => parseSeqSet(seq).includes(m.uid)).map((m) => m.uid) : parseSeqSet(seq, b.msgs.length); } catch { return bad('bad sequence'); }
        const apply = (m) => {
          const o = op.toUpperCase();
          if (o.startsWith('+')) for (const f of flags) if (!m.flags.includes(f)) m.flags.push(f);
          else if (o.startsWith('-')) m.flags = m.flags.filter((f) => !flags.includes(f));
          else m.flags = [...flags];
        };
        const out = [];
        for (const id of ids) {
          const idx = isUid ? b.msgs.findIndex((m) => m.uid === id) : id - 1;
          if (idx < 0) continue;
          apply(b.msgs[idx]);
          if (!silent) out.push(`* ${idx + 1} FETCH (FLAGS ${fmtFlagList(b.msgs[idx].flags)})${CRLF}`);
        }
        return out.join('') + ok('STORE completed');
      }
      case 'COPY':
      case 'UID COPY': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        const isUid = command.startsWith('UID');
        const mm = /^(\S+)\s+("[^"]*"|\S+)$/.exec(args);
        if (!mm) return bad('bad COPY');
        const seq = mm[1], dest = unquote(mm[2]);
        if (!this.boxes.has(dest)) return no('no such mailbox');
        const destBox = this.boxes.get(dest);
        let ids;
        try { ids = isUid ? b.msgs.filter((m) => parseSeqSet(seq).includes(m.uid)).map((m) => m.uid) : parseSeqSet(seq, b.msgs.length); } catch { return bad('bad sequence'); }
        for (const id of ids) {
          const idx = isUid ? b.msgs.findIndex((m) => m.uid === id) : id - 1;
          if (idx < 0) continue;
          addMsg(destBox, b.msgs[idx].content, [...b.msgs[idx].flags]);
        }
        return ok('COPY completed');
      }
      case 'SEARCH':
      case 'UID SEARCH': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        const isUid = command.startsWith('UID');
        const cond = this._compileSearch(args);
        if (cond === null) return bad('bad SEARCH keys');
        const hits = [];
        b.msgs.forEach((m, i) => {
          const uidOk = !isUid || true;
          const matched = cond(m);
          if (matched) hits.push(isUid ? m.uid : i + 1);
        });
        return `* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}${CRLF}` + ok('SEARCH completed');
      }
      case 'EXPUNGE': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        const out = [];
        let j = 1;
        while (j <= b.msgs.length) {
          if (b.msgs[j - 1].flags.includes('\\Deleted')) {
            b.msgs.splice(j - 1, 1);
            out.push(`* ${j} EXPUNGE${CRLF}`);
          } else j++;
        }
        if (out.length) out.push(`* ${b.msgs.length} EXISTS${CRLF}`);
        return out.join('') + ok('EXPUNGE completed');
      }
      case 'CLOSE': {
        if (!st.selected) return needSelect();
        const b = this.boxes.get(st.selected);
        b.msgs = b.msgs.filter((m) => !m.flags.includes('\\Deleted'));
        st.selected = null;
        return ok('CLOSE completed');
      }
      default:
        return bad('unknown command');
    }
  }

  _fetchData(m, seq, itemsRaw, b) {
    itemsRaw = itemsRaw.toUpperCase();
    const out = [];
    if (/\bUID\b/.test(itemsRaw)) out.push(`UID ${m.uid}`);
    if (/\bFLAGS\b/.test(itemsRaw)) out.push(`FLAGS ${fmtFlagList(m.flags)}`);
    if (/\bINTERNALDATE\b/.test(itemsRaw)) out.push(`INTERNALDATE "${dateToken(new Date(m.internalDate))}"`);
    if (/\bRFC822\.SIZE\b/.test(itemsRaw)) out.push(`RFC822.SIZE ${m.size}`);
    if (/RFC822/.test(itemsRaw) || /BODY\[\]/.test(itemsRaw) || /BODY\[TEXT\]/.test(itemsRaw) || /BODY\[HEADER\]/.test(itemsRaw)) {
      let body = m.content;
      let section = '[]';
      if (/RFC822\b/.test(itemsRaw) || /BODY\[]/.test(itemsRaw)) { section = '[]'; }
      else if (/BODY\[HEADER\]/.test(itemsRaw)) { const hdrEnd = m.content.indexOf('\r\n\r\n'); section = '[HEADER]'; body = hdrEnd === -1 ? m.content : m.content.slice(0, hdrEnd); }
      else if (/BODY\[TEXT\]/.test(itemsRaw)) { const hdrEnd = m.content.indexOf('\r\n\r\n'); section = '[TEXT]'; body = hdrEnd === -1 ? '' : m.content.slice(hdrEnd + 4); }
      const bytes = toU8(body);
      const name = /BODY/.test(itemsRaw) ? 'BODY' + section : 'RFC822';
      out.push(`${name} {${bytes.length}}\r\n${body}`);
    }
    return '(' + out.join(' ') + ')';
  }

  _compileSearch(args) {
    // returns predicate fn(m) or null
    const toks = tokenize(args).tokens.map((t) => t.value).filter(Boolean);
    if (!toks.length) return null;
    const keys = toks.map((t) => t.toUpperCase());
    return (m) => {
      const lowerBody = m.content.toLowerCase();
      let acc = false;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const word = (k === 'FROM' || k === 'TO' || k === 'CC' || k === 'BCC' || k === 'SUBJECT' || k === 'BODY' || k === 'TEXT') ? (toks[i + 1] || '').toLowerCase() : null;
        if (word) { i++; }
        switch (k) {
          case 'ALL': acc = true; break;
          case 'NEW': acc = m.flags.includes('\\Recent') && !m.flags.includes('\\Seen'); break;
          case 'OLD': acc = !m.flags.includes('\\Recent'); break;
          case 'RECENT': acc = m.flags.includes('\\Recent'); break;
          case 'UNSEEN': acc = !m.flags.includes('\\Seen'); break;
          case 'SEEN': acc = m.flags.includes('\\Seen'); break;
          case 'DELETED': acc = m.flags.includes('\\Deleted'); break;
          case 'UNDELETED': acc = !m.flags.includes('\\Deleted'); break;
          case 'ANSWERED': acc = m.flags.includes('\\Answered'); break;
          case 'UNANSWERED': acc = !m.flags.includes('\\Answered'); break;
          case 'DRAFT': acc = m.flags.includes('\\Draft'); break;
          case 'KEYWORD': {
            const kw = toks[i] || '';
            if (word === null && kw !== '') { i++; acc = m.flags.includes(kw); }
            else acc = false;
            break;
          }
          case 'UNKEYWORD': {
            const kw = toks[i] || '';
            if (kw !== '') { i++; acc = !m.flags.includes(kw); }
            break;
          }
          case 'SUBJECT': acc = lowerBody.includes(word); break;
          case 'FROM': acc = lowerBody.includes(word); break;
          case 'TO': acc = lowerBody.includes(word); break;
          case 'CC': acc = lowerBody.includes(word); break;
          case 'BCC': acc = lowerBody.includes(word); break;
          case 'BODY': acc = lowerBody.includes(word); break;
          case 'TEXT': acc = lowerBody.includes(word); break;
          case 'HEADER': { const name = toks[i] || '', val = toks[i + 1] || ''; if (name && val) { i += 2; acc = m.content.toLowerCase().includes(`${name}: ${val}`.toLowerCase()); } else acc = false; break; }
          case 'UID': { const set = toks[i] || ''; if (set) { i++; try { acc = parseSeqSet(set).includes(m.uid); } catch { return false; } } break; }
          case 'SEQNUMBER': { const set = toks[i] || ''; if (set) { i++; try { acc = parseSeqSet(set, this.boxes.get(this._state.selected).msgs.length).includes(this.boxes.get(this._state.selected).msgs.indexOf(m) + 1); } catch { return false; } } break; }
          case 'NOT': {
            const nk = keys[i + 1];
            let neg = false;
            if (nk === 'ALL') { neg = true; i++; }
            else if (nk === 'SUBJECT' || nk === 'FROM' || nk === 'TO' || nk === 'BODY' || nk === 'TEXT') {
              const w = (toks[i + 2] || '').toLowerCase();
              if (w) { i += 2; neg = lowerBody.includes(w); }
              else i++;
            } else if (nk) {
              const f = nk.replace(/^UN/, '');
              i++;
              neg = m.flags.includes(f);
            }
            acc = !neg;
            break;
          }
          case 'OR': {
            const m1 = toks[i + 1] || '', m2 = toks[i + 2] || '';
            if (m1 && m2) { i += 2; acc = m.content.toLowerCase().includes(m1.toLowerCase()) || m.content.toLowerCase().includes(m2.toLowerCase()); }
            break;
          }
          case 'SINCE':
          case 'BEFORE':
          case 'ON': {
            const d = new Date(toks[i] ? Date.parse(toks[i]) : NaN).getTime();
            i++;
            const t = m.internalDate;
            if (!Number.isNaN(d)) acc = k === 'SINCE' ? t >= d : k === 'BEFORE' ? t < d : (t >= d && t < d + 86400000);
            break;
          }
          default: return false;
        }
      }
      return acc;
    };
  }
}

function unquote(s) {
  const str = String(s == null ? '' : s);
  return str.startsWith('"') && str.endsWith('"') ? str.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : str;
}
function globMatch(pattern, name) {
  let r = '^';
  for (const ch of pattern) r += ch === '*' ? '.*' : ch === '%' ? '[^\\.]*' : ch.replace(/[.+()^${}[\]]/g, '\\$&');
  r += '$';
  try { return new RegExp(r).test(name); } catch { return false; }
}
function atobSafe(b64) {
  // pure base64 → byte array (qjs-safe, no global atob)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let s = String(b64).replace(/=+$/, '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c0 = chars.indexOf(s[i]), c1 = chars.indexOf(s[i + 1]);
    const c2 = i + 2 < s.length ? chars.indexOf(s[i + 2]) : -1;
    const c3 = i + 3 < s.length ? chars.indexOf(s[i + 3]) : -1;
    if (c0 === -1 || c1 === -1) throw new Error('bad b64');
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 !== -1) out.push(((c1 & 0xF) << 4) | (c2 >> 2));
    if (c3 !== -1) out.push(((c2 & 0x3) << 6) | c3);
    i += 4;
  }
  return out;
}
function utf8Of(bytes) { return asText(Uint8Array.from(bytes)); }

// ———— client ————
export class ImapClient {
  constructor(server) {
    this.server = server;
    this.tagSeq = 1;
    this.handler = typeof server === 'function' ? server : (b) => server.handle(b);
    this.untagged = [];
  }
  _tag() { return 'A' + (this.tagSeq++).toString().padStart(4, '0'); }
  send(cmd, args = [], opts = {}) {
    const tag = this._tag();
    const enc = encodeCommand(tag, cmd, args);
    let bytes = enc.bytes;
    let raw;
    if (opts.batch !== false) {
      raw = this.handler(bytes);
    } else {
      raw = this.handler(bytes);
    }
    const events = parseImapStream(raw);
    // literal ladder: if we owe literal payload, send it
    const continuation = events.find((e) => e.kind === 'continuation');
    const literalArg = opts.literalArg;
    if (continuation && literalArg !== undefined) {
      const lit = concat([toU8(literalArg), utf8(CRLF)]);
      raw = concat([raw, this.handler(lit)]);
    }
    const all = parseImapStream(raw);
    const tagged = all.reverse().find((e) => e.kind === 'tagged' && e.tag === tag);
    const others = all.filter((e) => e.kind === 'untagged' && e.tag === '*');
    return { tag, command: cmd, untagged: others, tagged, raw };
  }
  login(user, pass) { return this.send('LOGIN', [`"${user}"`, `"${pass}"`]); }
  logout() { return this.send('LOGOUT'); }
  capability() { return this.send('CAPABILITY'); }
  noop() { return this.send('NOOP'); }
  list(ref = '""', pattern = '*') { return this.send('LIST', [`"${ref}"`, `"${pattern}"`]); }
  lsub(ref = '""', pattern = '*') { return this.send('LSUB', [`"${ref}"`, `"${pattern}"`]); }
  select(box = 'INBOX') { return this.send('SELECT', [`"${box}"`]); }
  examine(box = 'INBOX') { return this.send('EXAMINE', [`"${box}"`]); }
  create(mailbox) { return this.send('CREATE', [`"${mailbox}"`]); }
  deleteMailbox(mailbox) { return this.send('DELETE', [`"${mailbox}"`]); }
  rename(from, to) { return this.send('RENAME', [`"${from}"`, `"${to}"`]); }
  subscribe(mailbox) { return this.send('SUBSCRIBE', [`"${mailbox}"`]); }
  unsubscribe(mailbox) { return this.send('UNSUBSCRIBE', [`"${mailbox}"`]); }
  status(mailbox, items = '(MESSAGES RECENT UIDNEXT UIDVALIDITY UNSEEN)') { return this.send('STATUS', [`"${mailbox}"`, items]); }
  append(mailbox, content, flags = [], date = '') {
    const lit = { __literal: toU8(content) };
    const args = [`"${mailbox}"`];
    if (flags.length) args.push(fmtFlagList(flags));
    if (date) args.push(`"${date}"`);
    args.push(lit);
    return this.send('APPEND', args, { literalArg: content });
  }
  fetch(seq, items = '(FLAGS UID RFC822.SIZE BODY[])') { return this.send('FETCH', [seq, items]); }
  uidFetch(seq, items = '(FLAGS UID RFC822.SIZE BODY[])') { return this.send('UID FETCH', [seq, items]); }
  store(seq, op = '+FLAGS', flags = '(\\Seen)') { return this.send('STORE', [seq, op, flags]); }
  uidStore(seq, op = '+FLAGS', flags = '(\\Seen)') { return this.send('UID STORE', [seq, op, flags]); }
  copy(seq, dest) { return this.send('COPY', [seq, `"${dest}"`]); }
  uidCopy(seq, dest) { return this.send('UID COPY', [seq, `"${dest}"`]); }
  search(keys) { return this.send('SEARCH', [{ __raw: keys }]); }
  uidSearch(keys) { return this.send('UID SEARCH', [{ __raw: keys }]); }
  expunge() { return this.send('EXPUNGE'); }
  close() { return this.send('CLOSE'); }
  check() { return this.send('CHECK'); }
}

// ———— response helpers ————
export function parseNumbers(result) {
  // pull message numbers out of "* SEARCH n n n" or tagged responses
  const search = result.untagged.find((e) => e.raw.includes(' SEARCH '));
  if (!search) return [];
  const m = search.raw.match(/\d+/g) || [];
  return m.map(Number);
}
export function parseFetch(id, result) {
  const ev = result.untagged.find((e) => e.raw.includes(` ${id} FETCH `));
  if (!ev) return null;
  return parseFetchEvent(ev);
}
export function parseFetchEvent(ev) {
  const raw = ev.raw;
  const out = { flags: [], uid: null, size: null, body: null, bodySection: null, internalDate: null };
  const uid = /UID\s+(\d+)/.exec(raw);
  if (uid) out.uid = parseInt(uid[1], 10);
  const size = /RFC822\.SIZE\s+(\d+)/.exec(raw);
  if (size) out.size = parseInt(size[1], 10);
  const intDate = /INTERNALDATE\s+"([^"]*)"/.exec(raw);
  if (intDate) out.internalDate = intDate[1];
  const flags = /FLAGS\s+\(([^)]*)\)/.exec(raw);
  if (flags) out.flags = flags[1].trim() ? flags[1].trim().split(/\s+/) : [];
  const lit = /(BODY\[[^\]]*\]|RFC822)\s+\{(\d+)\}\r\n([\s\S]*)/.exec(raw);
  if (lit) {
    out.bodySection = lit[1];
    out.body = lit[3].slice(0, parseInt(lit[2], 10));
  }
  return out;
}

// ———— self test ————
function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('imap.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('imap.js');
  return false;
}

export function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  // seq sets
  assert(JSON.stringify(parseSeqSet('1:3,5', 5)) === '[1,2,3,5]', 'seq basic');
  assert(JSON.stringify(parseSeqSet('*', 7)) === '[7]', 'seq star');
  assert(JSON.stringify(parseSeqSet('2,4,6:8', 8)) === '[2,4,6,7,8]', 'seq range');
  let threw = false;
  try { parseSeqSet('0'); } catch { threw = true; }
  assert(threw, 'seq 0 rejected');
  threw = false;
  try { parseSeqSet('a:b'); } catch { threw = true; }
  assert(threw, 'seq junk rejected');
  // tokenizer
  const t1 = tokenize('(\\Seen \\Flagged "x\\"y" {3}\r\nabc BODY[HEADER])').tokens;
  assert(t1.some((x) => x.value === '\\Seen') && t1.some((x) => x.kind === 'quoted' && x.value === 'x"y'), 'token quoted+flags');
  const litTok = t1.find((x) => x.kind === 'literal');
  assert(litTok && litTok.value === 'abc', 'token literal');
  const t2 = tokenize('1:5 A002').tokens;
  assert(t2[0].kind === 'seqrange' && t2[0].value === '1:5', 'seqrange token');
  // IMAP stream parser
  const evs = parseImapStream(utf8('* FLAGS (\\Seen)\r\nA001 OK done\r\n'));
  assert(evs.length >= 2 && evs[0].kind === 'untagged' && evs[1].kind === 'tagged', 'events split');
  const evsLit = parseImapStream(utf8('* 1 FETCH (UID 5 BODY[] {3}\r\nabc)\r\nA1 OK f\r\n'));
  assert(evsLit.length === 2 && evsLit[0].kind === 'untagged' && evsLit[1].kind === 'tagged', 'literal in stream');
  assert(evsLit[0].raw === '* 1 FETCH (UID 5 BODY[] {3}\r\nabc)', 'literal data captured');
  // full server/client round trip
  const server = new ImapServer({ users: { ken: 'secret' }, mails: { INBOX: [{ content: 'From: a@b.co\r\nTo: ken@x.co\r\nSubject: Hello World\r\n\r\nDot test.\r\n.Line', flags: ['\\Seen'] }] } });
  const client = new ImapClient(server);
  let r = client.login('ken', 'secret');
  assert(r.tagged.status === 'OK', 'login ok');
  r = client.capability();
  assert(r.untagged[0].raw.includes('CAPABILITY IMAP4rev1'), 'capability');
  r = client.list('', '*');
  assert(r.tagged.status === 'OK' && r.untagged.some((e) => e.raw.includes('"INBOX"')), 'list inbox');
  r = client.select('INBOX');
  assert(r.untagged.some((e) => e.raw.includes(' 1 EXISTS')), 'exists 1');
  assert(r.untagged.some((e) => e.raw.includes('[UIDNEXT 2]')), 'uidnext');
  // fetch body literal round trip
  r = client.fetch('1', '(FLAGS UID RFC822.SIZE BODY[])');
  const f = parseFetch(1, r);
  assert(f && f.uid === 1, 'fetch uid');
  assert(f.body === 'From: a@b.co\r\nTo: ken@x.co\r\nSubject: Hello World\r\n\r\nDot test.\r\n.Line', 'fetch body exact');
  assert(f.flags.includes('\\Seen'), 'fetch flags');
  // search
  r = client.search('SUBJECT "Hello"');
  assert(JSON.stringify(parseNumbers(r)) === '[1]', 'search subject');
  r = client.search('SUBJECT "Nope"');
  assert(parseNumbers(r).length === 0, 'search miss');
  // store + expunge
  r = client.store('1', '+FLAGS', '(\\Deleted)');
  assert(r.tagged.status === 'OK', 'store');
  assert(client.fetch('1', '(FLAGS)').untagged.find((e) => e.raw.includes('FETCH')).raw.includes('\\Deleted'), 'flag applied');
  r = client.expunge();
  assert(r.untagged.some((e) => e.raw.includes(' EXPUNGE')), 'expunge event');
  assert(server.boxes.get('INBOX').msgs.length === 0, 'message gone');
  // append with literal, two-phase
  const body2 = 'From: x@y.z\r\nSubject: Appended\r\n\r\npayload line one\r\n.payload two';
  r = client.append('INBOX', body2, ['\\Flagged']);
  assert(r.tagged.status === 'OK', 'append ok');
  const f2 = client.fetch('1', '(BODY[])');
  const ev = f2.untagged.find((e) => e.raw.includes(' 1 FETCH '));
  assert(ev && ev.raw.includes(`{${body2.length}}`), 'append length echoed');
  assert(parseFetch(1, f2).body === body2, 'append body round trip');
  // copy + uid
  r = client.create('Archive');
  assert(r.tagged.status === 'OK', 'create');
  r = client.copy('1', 'Archive');
  assert(r.tagged.status === 'OK', 'copy');
  assert(server.boxes.get('Archive').msgs.length === 1, 'copied');
  r = client.uidSearch('UID 2:3');
  // uidsearch on Archive isn't selected; use INBOX uids: message 1 uid 1, message2 uid 2
  assert(r.tagged.status === 'OK', 'uidsearch status');
  // status
  r = client.select('Archive');
  r = client.status('Archive', '(MESSAGES UIDNEXT)');
  assert(r.untagged[0].raw.includes('MESSAGES 1'), 'status messages');
  // logout
  r = client.logout();
  assert(r.untagged.some((e) => e.raw.includes('BYE')), 'bye on logout');
  // auth failure
  const bad = new ImapClient(new ImapServer({ users: { ken: 'secret' } }));
  const rb = bad.login('ken', 'nope');
  assert(rb.tagged.status === 'NO', 'bad login no');
  // b64 authenticate
  const as = new ImapServer({ users: { ken: 's3cr3t' } });
  const ac = new ImapClient(as);
  const ra = ac.send('AUTHENTICATE', [{ __raw: `PLAIN ${b64encKen()}` }]);
  assert(ra.tagged.status === 'OK', 'authenticate plain');
  return true;
}

function b64encKen() {
  // base64("\x00ken\x00s3cr3t") — pure impl, qjs-safe
  const bytes = [0];
  for (const ch of 'ken') bytes.push(ch.charCodeAt(0));
  bytes.push(0);
  for (const ch of 's3cr3t') bytes.push(ch.charCodeAt(0));
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1] ?? 0, b2 = bytes[i + 2] ?? 0;
    out += chars[(b0 >> 2) & 63] + chars[((b0 << 4) | (b1 >> 4)) & 63];
    out += i + 1 < bytes.length ? chars[((b1 << 2) | (b2 >> 6)) & 63] : '=';
    out += i + 2 < bytes.length ? chars[b2 & 63] : '=';
  }
  return out;
}

if (isMainRun()) {
  try { selfTest(); console.log('imap self-test passed'); }
  catch (e) { console.log('imap self-test FAILED:', e && e.message ? e.message : e); }
}

export default { parseSeqSet, tokenize, parseImapStream, encodeCommand, parseFetch, parseFetchEvent, parseNumbers, ImapServer, ImapClient, selfTest };