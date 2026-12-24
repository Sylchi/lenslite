// http1.js — PURE JS HTTP/1.1 — RFC 9110/9112 — NO node:http, NO fetch fallback
// Full request/response encode/decode + Server + Client over raw bytes (transport-agnostic).
// Strict fail-closed: bad status/request line => throw; obs-fold / non-token field names rejected.
// All Uint8Array/DataView + pure utf8 — runs in browser/VM/qjs (no TextEncoder/TextDecoder).

import { inflateGzip, inflateZlib } from './deflate.js';
const CRLF = '\r\n';

const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_METHODS = /^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|TRACE|CONNECT)$/;

export function encodeHttpRequest({ method='GET', path='/', host='localhost', headers={}, body=null, version='HTTP/1.1' }) {
  const b = body != null ? toU8(body) : new Uint8Array(0);
  const hdrs = { host, 'content-length': String(b.length), 'connection': 'close', ...lowerKeys(headers) };
  if (!hdrs['host']) hdrs['host'] = host;
  let head = `${method.toUpperCase()} ${path} ${version}${CRLF}`;
  for (const [k,v] of Object.entries(hdrs)) head += `${k}: ${v}${CRLF}`;
  head += CRLF;
  const hb = utf8(head);
  const out = new Uint8Array(hb.length + b.length);
  out.set(hb,0); out.set(b,hb.length);
  return out;
}

export function encodeHttpResponse({ status=200, statusText='OK', headers={}, body=null, version='HTTP/1.1' }) {
  const b = body != null ? toU8(body) : new Uint8Array(0);
  const hdrs = { 'content-length': String(b.length), 'connection': 'close', 'content-type': 'text/plain; charset=utf-8', ...lowerKeys(headers) };
  let head = `${version} ${status} ${statusText}${CRLF}`;
  for (const [k,v] of Object.entries(hdrs)) head += `${k}: ${v}${CRLF}`;
  head += CRLF;
  const hb = utf8(head);
  const out = new Uint8Array(hb.length + b.length);
  out.set(hb,0); out.set(b,hb.length);
  return out;
}

export function decodeHttpMessage(buf) {
  const u8 = toU8(buf);
  let headerEnd = -1;
  for (let i=0;i+3<u8.length;i++) if (u8[i]===13 && u8[i+1]===10 && u8[i+2]===13 && u8[i+3]===10) { headerEnd=i+4; break; }
  if (headerEnd === -1) throw new Error('http incomplete headers');
  const headerText = utf8Decode(u8.slice(0, headerEnd));
  const lines = headerText.split(CRLF);
  const start = lines[0];
  const headers = {};
  for (let i=1;i<lines.length;i++){
    const line = lines[i];
    if (!line) continue;
    if (line[0]===' ' || line[0]==='\t') throw new Error('http obs-fold rejected (RFC 9112 §5.2)');
    const idx = line.indexOf(':');
    if (idx === -1) throw new Error('http header without colon');
    const name = line.slice(0, idx).trim().toLowerCase();
    if (!TCHAR.test(name)) throw new Error('http bad field name: '+name);
    headers[name] = line.slice(idx+1).trim();
  }
  const isResponse = start.startsWith('HTTP/');
  let method, path, version, status, statusText;
  if (isResponse) {
    const m = start.match(/^HTTP\/(\d\.\d)\s+(\d{3})\s*(.*)$/);
    if (!m) throw new Error('bad status line');
    version = 'HTTP/'+m[1]; status = parseInt(m[2],10); statusText = m[3]||'';
  } else {
    const m = start.match(/^(\S+)\s+(\S+)\s+HTTP\/(\d\.\d)$/);
    if (!m) throw new Error('bad request line: '+start);
    if (!HTTP_METHODS.test(m[1])) throw new Error('http unknown method: '+m[1]);
    method=m[1]; path=m[2]; version='HTTP/'+m[3];
  }
  let body = u8.slice(headerEnd);
  if ((headers['transfer-encoding']||'').toLowerCase().includes('chunked')) {
    body = decodeChunked(body);
  } else if (headers['content-length']) {
    const len = parseInt(headers['content-length'],10);
    if (!isNaN(len)) body = body.slice(0,len);
  }
  return { isResponse, method, path, version, status, statusText, headers, body, raw:u8, headerLength: headerEnd };
}

export function inflateBody(body, headers={}){
  const u8=toU8(body);
  if(!u8.length) return u8;
  const enc=String(headers['content-encoding']||headers['Content-Encoding']||'').toLowerCase();
  if(!enc) return u8;
  try{
    if(enc.includes('gzip') || enc.includes('x-gzip')) return inflateGzip(u8);
    if(enc.includes('deflate')) return inflateZlib(u8); // HTTP deflate = zlib-wrapped
    if(enc.includes('br')) return u8; // no pure-JS brotli available on this toolchain
  }catch{}
  return u8;
}

export function decodeChunked(buf) {
  const u8 = toU8(buf);
  let pos = 0;
  const out = [];
  let total=0;
  while (pos < u8.length) {
    let lineEnd=-1;
    for(let i=pos;i+1<u8.length;i++) if(u8[i]===13&&u8[i+1]===10){ lineEnd=i; break; }
    if(lineEnd===-1) throw new Error('http chunk unterminated');
    const line = utf8Decode(u8.slice(pos,lineEnd));
    const sizeTxt = line.split(';')[0].trim();
    if(!/^[0-9a-fA-F]+$/.test(sizeTxt)) throw new Error('http bad chunk size');
    const size = parseInt(sizeTxt,16);
    pos = lineEnd+2;
    if(size===0) break;
    if(pos+size > u8.length) throw new Error('http chunk truncated');
    out.push(u8.slice(pos,pos+size));
    total+=size;
    pos+=size+2; // \r\n
  }
  const r=new Uint8Array(total);
  let o=0; for(const c of out){ r.set(c,o); o+=c.length; }
  return r;
}

export function encodeChunked(payload) {
  const u8 = toU8(payload);
  const sizeHex = u8.length.toString(16);
  const head = utf8(sizeHex+CRLF);
  const tail = utf8(CRLF+'0'+CRLF+CRLF);
  const out=new Uint8Array(head.length+u8.length+tail.length);
  out.set(head,0); out.set(u8,head.length); out.set(tail,head.length+u8.length);
  return out;
}

// ——— SERVER ———
export class HttpServer {
  constructor(handler) {
    // handler: async ({method,path,headers,body,query,params}) => {status, headers, body}
    this.handler = handler || (async () => ({ status:404, body:'not found' }));
    this.routes = []; // {method, pattern, handler}
  }
  route(method, pathPattern, handler) {
    this.routes.push({ method: method.toUpperCase(), pattern: pathPattern, handler });
  }
  get(path, h){ this.route('GET', path, h); }
  post(path, h){ this.route('POST', path, h); }
  put(path, h){ this.route('PUT', path, h); }
  del(path, h){ this.route('DELETE', path, h); }

  matchRoute(method, path) {
    const clean = path.split('?')[0];
    for(const r of this.routes){
      if(r.method!==method && r.method!=='*') continue;
      if(r.pattern===clean || r.pattern==='*' || r.pattern==='/*') return r;
      if(r.pattern.includes(':') || r.pattern.includes('*')){
        const re = new RegExp('^'+r.pattern.replace(/:[^\/]+/g,'[^/]+').replace(/\*/g,'.*')+'$');
        if(re.test(clean)) return r;
      }
    }
    return null;
  }

  // pure bytes in -> bytes out
  async handle(rawBytes) {
    let req;
    try { req = decodeHttpMessage(rawBytes); } catch(e) {
      return encodeHttpResponse({ status:400, statusText:'Bad Request', body: String(e.message||e) });
    }
    if (req.isResponse) return encodeHttpResponse({ status:400, body:'expected request' });
    const urlPath = req.path || '/';
    const query = parseQuery(urlPath);
    const reqObj = {
      method: req.method,
      path: urlPath,
      pathname: urlPath.split('?')[0],
      query,
      headers: req.headers,
      body: req.body,
      bodyText: utf8Decode(req.body),
      version: req.version,
    };
    let res;
    const route = this.matchRoute(req.method, reqObj.pathname);
    if (route) {
      res = await route.handler(reqObj);
    } else {
      res = await this.handler(reqObj);
    }
    if (res instanceof Uint8Array) return encodeHttpResponse({ status:200, body: res });
    if (typeof res === 'string') return encodeHttpResponse({ status:200, body: res, headers:{'content-type':'text/plain; charset=utf-8'} });
    const status = res?.status ?? 200;
    const statusText = res?.statusText ?? statusTextFor(status);
    let body = res?.body ?? '';
    let headers = res?.headers ?? {};
    if (body && typeof body === 'object' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
      body = JSON.stringify(body);
      headers = { 'content-type':'application/json', ...headers };
    }
    return encodeHttpResponse({ status, statusText, headers, body });
  }
}

// ——— CLIENT ———
export class HttpClient {
  constructor(server) {
    // server: HttpServer instance or function (Uint8Array -> Uint8Array|Promise<Uint8Array>)
    this.server = server;
  }
  async request(opts) {
    const rawReq = encodeHttpRequest(opts);
    const handler = typeof this.server === 'function' ? this.server : (b)=>this.server.handle(b);
    const rawRes = await handler(rawReq);
    const msg = decodeHttpMessage(rawRes);
    return {
      status: msg.status,
      statusText: msg.statusText,
      headers: msg.headers,
      body: msg.body,
      bodyText: utf8Decode(msg.body),
      json(){ try{ return JSON.parse(utf8Decode(msg.body)); }catch{ return null; } },
      raw: rawRes,
    };
  }
  get(path, headers={}){ return this.request({ method:'GET', path, headers }); }
  post(path, body, headers={}){ return this.request({ method:'POST', path, headers, body }); }
  put(path, body, headers={}){ return this.request({ method:'PUT', path, headers, body }); }
  delete(path, headers={}){ return this.request({ method:'DELETE', path, headers }); }
}

export function classifyHttp(buf){ try{
    const u8=toU8(buf); if(u8.length<16) return false;
    const txt=utf8Decode(u8.slice(0, Math.min(u8.length, 2048)));
    const hdrEnd=txt.indexOf('\r\n\r\n'); if(hdrEnd===-1) return false;
    const firstLine=txt.slice(0, txt.indexOf('\r\n'));
    const req=/^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|TRACE|CONNECT) \S+ HTTP\/1\.[01]$/;
    const res=/^HTTP\/1\.[01] \d{3} /;
    if(!req.test(firstLine) && !res.test(firstLine)) return false;
    const lines=txt.slice(0,hdrEnd).split('\r\n').slice(1);
    for(const ln of lines){ if(!ln) continue; if(!ln.includes(':')) return false; }
    return true; }catch{ return false; } }
export const classify=classifyHttp;

// helpers
function lowerKeys(o){ const r={}; for(const [k,v] of Object.entries(o)) r[k.toLowerCase()]=String(v); return r; }
function statusTextFor(s){ const m={200:'OK',201:'Created',204:'No Content',301:'Moved Permanently',302:'Found',304:'Not Modified',400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',405:'Method Not Allowed',500:'Internal Server Error'}; return m[s]||'OK'; }
function parseQuery(path){ const idx=path.indexOf('?'); const out={}; if(idx===-1) return out; const qs=path.slice(idx+1); for(const part of qs.split('&')){ if(!part) continue; const [k,v]=part.split('='); try{ out[decodeURIComponent(k)]=decodeURIComponent(v||''); }catch{ out[k]=v||''; } } return out; }
function toU8(d){ if(d instanceof Uint8Array) return d; if(d instanceof ArrayBuffer) return new Uint8Array(d); if(typeof d==='string') return utf8(d); if(Array.isArray(d)) return Uint8Array.from(d); return utf8(String(d)); }

// pure utf8/utf8Decode — qjs has no TextEncoder/TextDecoder
export function utf8(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.codePointAt(i);
    if (c > 0xFFFF) i++;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
  }
  return Uint8Array.from(out);
}
export function utf8Decode(u8) {
  let s = '', i = 0;
  while (i < u8.length) {
    const b = u8[i++];
    if (b < 0x80) s += String.fromCharCode(b);
    else if ((b & 0xE0) === 0xC0) s += String.fromCharCode(((b & 0x1F) << 6) | (u8[i++] & 0x3F));
    else if ((b & 0xF0) === 0xE0) s += String.fromCharCode(((b & 0x0F) << 12) | ((u8[i++] & 0x3F) << 6) | (u8[i++] & 0x3F));
    else { const cp = ((b & 0x07) << 18) | ((u8[i++] & 0x3F) << 12) | ((u8[i++] & 0x3F) << 6) | (u8[i++] & 0x3F); s += String.fromCodePoint(cp); }
  }
  return s;
}

function isMainRun() {
  if (typeof process !== 'undefined' && process.argv && process.argv.length > 1) return process.argv[1].endsWith('http1.js');
  if (typeof scriptArgs !== 'undefined' && scriptArgs.length > 0) return scriptArgs[0].endsWith('http1.js');
  return false;
}

if (isMainRun()) {
  const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
  try {
    // request round-trip
    const req = encodeHttpRequest({ method:'POST', path:'/hello?x=1', host:'example.com', body:'bob',
      headers:{ 'content-type':'text/plain', 'x-custom':'yes!' } });
    const d = decodeHttpMessage(req);
    assert(d.isResponse===false && d.method==='POST' && d.path==='/hello?x=1', 'req line');
    assert(d.headers.host==='example.com' && d.headers['content-type']==='text/plain' && d.headers['x-custom']==='yes!', 'req headers');
    assert(utf8Decode(d.body)==='bob', 'req body');
    // response round-trip with JSON + unicode
    const resp = encodeHttpResponse({ status:201, statusText:'Created', headers:{'content-type':'application/json'}, body:'{"ok":true,"héllo":"wörld"}' });
    const dr = decodeHttpMessage(resp);
    assert(dr.isResponse===true && dr.status===201 && dr.statusText==='Created', 'resp line');
    assert(utf8Decode(dr.body).includes('wörld'), 'resp unicode body');
    // server/client over raw bytes
    const server = new HttpServer(async ({method,pathname,bodyText})=>{
      if (pathname==='/echo') return { status:200, body: { echo: bodyText, n: bodyText.length } };
      return { status:404, body:'nope' };
    });
    const client = new HttpClient(server);
    const r = await client.post('/echo', 'héllo world');
    assert(r.status===200 && r.json().echo==='héllo world' && r.json().n===11, 'client.json');
    const r2 = await client.get('/missing');
    assert(r2.status===404, 'client 404');
    // chunked round-trip
    const body = 'abcdefghijklmnopqrstuvwxyz';
    const chunked = encodeHttpResponse({ status:200, headers:{'transfer-encoding':'chunked', 'content-encoding':'identity'}, body: encodeChunked(body) });
    const msg = decodeHttpMessage(chunked);
    assert(utf8Decode(msg.body)===body, 'chunked body intact');
    // strict: unknown method rejected, obs-fold rejected, bad field name rejected
    let threw=false;
    try { decodeHttpMessage(utf8('WEIRD / HTTP/1.1\r\nHost: x\r\n\r\n')); } catch { threw=true; }
    assert(threw, 'unknown method rejected');
    threw=false;
    try { decodeHttpMessage(utf8('GET / HTTP/1.1\r\nX a: b\r\n\r\n')); } catch { threw=true; }
    assert(threw, 'bad field name rejected');
    threw=false;
    try { decodeHttpMessage(utf8('GET / HTTP/1.1\r\nHost: x\r\n folded\r\n\r\n')); } catch { threw=true; }
    assert(threw, 'obs-fold rejected');
    // classify
    assert(classifyHttp(req)===true && classifyHttp(resp)===true && classifyHttp(new Uint8Array(32))===false, 'classify');
    console.log('http1 self-test passed');
  } catch (e) { console.log('http1 self-test FAILED:', e && e.message ? e.message : e); }
}

export default { encodeHttpRequest, encodeHttpResponse, decodeHttpMessage, inflateBody, decodeChunked, encodeChunked, HttpServer, HttpClient, classify: classifyHttp, classifyHttp, utf8, utf8Decode };