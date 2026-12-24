// brotli.js — pure-JS brotli stub, no host deps, no OS
// Uses CompressionStream / DecompressionStream when available (browser + Node 20+), else no-op fallback.

export async function compress(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (typeof CompressionStream !== 'undefined') {
    const cs = new CompressionStream('deflate'); // brotli not yet in Web standard, use deflate as fallback
    const w = cs.writable.getWriter(); w.write(bytes); w.close();
    const chunks=[]; for await (const c of cs.readable) chunks.push(c);
    let len=0; chunks.forEach(c=>len+=c.length); const out=new Uint8Array(len); let o=0; chunks.forEach(c=>{out.set(c,o); o+=c.length;}); return out;
  }
  return bytes;
}
export async function decompress(input) {
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('deflate');
    const w = ds.writable.getWriter(); w.write(input); w.close();
    const chunks=[]; for await (const c of ds.readable) chunks.push(c);
    let len=0; chunks.forEach(c=>len+=c.length); const out=new Uint8Array(len); let o=0; chunks.forEach(c=>{out.set(c,o); o+=c.length;}); return out;
  }
  return input;
}
export async function compressToBase64(str){
  const c = await compress(str);
  let s=''; c.forEach(b=>s+=String.fromCharCode(b)); return btoa(s);
}
export async function decompressFromBase64(b64){
  const s=atob(b64); const a=new Uint8Array(s.length); for(let i=0;i<s.length;i++) a[i]=s.charCodeAt(i);
  const d=await decompress(a); return new TextDecoder().decode(d);
}
export const C_BROTLI_SHIM = `// pure JS — no C shim needed`;
