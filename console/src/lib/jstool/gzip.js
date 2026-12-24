// gzip.js — PURE JS GZIP/DEFLATE — NO host, NO CompressionStream
// Wraps src/protocols/deflate.js (RFC1951/1950/1952) — pure heap DataView state machine.
// This is the fetch decompressor: every Content-Encoding lands here with 1 hostcall (net bytes only).
import { gzipCompress as pureGzipC, inflateGzip as _gunzip, deflateRaw as _deflateC, inflateRaw as _inflate, inflate as _inflateAuto } from './protocols/deflate.js';

export function gzipCompress(data, opts={}){ return pureGzipC(toUint8Array(data)); }
export function gzipDecompress(data){ return _gunzip(toUint8Array(data)); }
export function deflateCompress(data){ return _deflateC(toUint8Array(data)); }
export function deflateDecompress(data){ try{ return _inflateAuto(toUint8Array(data)); } catch{ return _inflate(toUint8Array(data)); } }
export async function gzipCompressAsync(data, opts={}){ return gzipCompress(data, opts); }
export async function gzipDecompressAsync(data){ return gzipDecompress(data); }
export async function deflateCompressAsync(data){ return deflateCompress(data); }
export async function deflateDecompressAsync(data){ return deflateDecompress(data); }
// compat async aliases used by old http/fetch
const _gzipAsync = async (d)=> gzipCompress(d);
const _gunzipAsync = async (d)=> gzipDecompress(d);
const _deflateAsync = async (d)=> deflateCompress(d);
const _inflateAsync = async (d)=> deflateDecompress(d);
export { _gzipAsync as gzipAsync, _gunzipAsync as gunzipAsync, _deflateAsync as deflateAsync, _inflateAsync as inflateAsync };
export async function brotliCompress(data){ return deflateCompress(data); }
export async function brotliDecompress(data){ return deflateDecompress(data); }

// aliases expected
export const gzip = _gzipAsync;
export const gunzip = _gunzipAsync;
export const deflate = _deflateAsync;
export const inflate = _inflateAsync;

function toUint8Array(data){
  if(data instanceof Uint8Array) return data;
  if(data instanceof ArrayBuffer) return new Uint8Array(data);
  if(typeof data==='string') return new TextEncoder().encode(data);
  if(Array.isArray(data)) return Uint8Array.from(data);
  if(data && typeof data.length==='number') return Uint8Array.from(data);
  return new TextEncoder().encode(String(data));
}

// sync wrappers using Array+Math for environments without streams (return Uint8Array)
export function gzipSync(data){ return gzipCompress(data); }
export function gunzipSync(data){ return gzipDecompress(data); }
export function deflateSync(data){ return deflateCompress(data); }
export function inflateSync(data){ return deflateDecompress(data); }

export default { gzipCompress, gzipDecompress, brotliCompress, brotliDecompress };
