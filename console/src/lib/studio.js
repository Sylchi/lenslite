/* Studio compiler runtime: browser-native compilers (local msr, embedded
 * AssemblyScript, embedded wabt), language templates, signed-image
 * registration and Git publication. */
import workerSrc from "./asc-worker.js?raw";
import { ASC_BUNDLE_GZIP_B64, ASC_BUNDLE_VERSION } from "./asc-bundle.generated";
import { VERSION as MSR_VERSION } from "./msr/version";
import { validName, now } from "./core";
import { S, idbPut } from "./store";
import { getOrCreateIdentity } from "./identity";
import { sha256Hex, signWithDeviceKey } from "./push";
import { blake3Hex } from "./blake3";
import { imageSignMessage, registerSignedWasiImage, verifyWasiImage, wasiImageRef } from "./wasi";
import { manifestBlake3, parseWasiManifest, studioWasiManifest, writeWasiManifest } from "./wasi-manifest";
export const CONTAINER_TEMPLATE = `// Vision container template — AssemblyScript targeting WASI Preview 1.
// Edit this module, compile it, preview its output, then sign & host it in
// this device's IndexedDB image store (and optional mesh CAS).
//
// The module reads container metadata from the environment, writes a
// structured startup line to stdout, then stays running like a service
// container with periodic heartbeats. Studio previews set LENS_PREVIEW=1 so
// the same binary exits cleanly right after printing its output.

@external("wasi_snapshot_preview1", "fd_write")
declare function fd_write(fd: i32, iovs: i32, iovsLen: i32, nwritten: i32): i32;

@external("wasi_snapshot_preview1", "proc_exit")
declare function proc_exit(code: i32): void;

@external("wasi_snapshot_preview1", "poll_oneoff")
declare function poll_oneoff(inPtr: i32, outPtr: i32, nsubscriptions: i32, neventsPtr: i32): i32;

@external("wasi_snapshot_preview1", "environ_sizes_get")
declare function environ_sizes_get(countPtr: i32, bufSizePtr: i32): i32;

@external("wasi_snapshot_preview1", "environ_get")
declare function environ_get(environPtr: i32, bufPtr: i32): i32;

function writeLine(text: string): void {
  const bytes = Uint8Array.wrap(String.UTF8.encode(text + "\\n"));
  const buf = memory.data(4096);
  memory.copy(buf, changetype<usize>(bytes.dataStart), bytes.length);
  const iov = memory.data(8);
  store<u32>(iov, <u32>buf, 0);
  store<u32>(iov + 4, <u32>bytes.length, 0);
  const nwritten = memory.data(4);
  fd_write(1, <i32>iov, 1, <i32>nwritten);
}

function envValue(key: string): string {
  const countPtr = memory.data(4);
  const sizePtr = memory.data(4);
  if (environ_sizes_get(<i32>countPtr, <i32>sizePtr) != 0) return "";
  const count = load<i32>(countPtr);
  const size = load<i32>(sizePtr);
  if (count <= 0 || size <= 0) return "";
  if (count > 128 || size > 8192) return "";
  const environ = memory.data(512);
  const buf = memory.data(8192);
  if (environ_get(<i32>environ, <i32>buf) != 0) return "";
  for (let i = 0; i < count; i++) {
    const ptr = <usize>load<u32>(environ + <usize>i * 4);
    let len = 0;
    while (load<u8>(ptr + <usize>len) != 0) len++;
    const entry = String.UTF8.decodeUnsafe(ptr, len);
    const eq = entry.indexOf("=");
    if (eq > 0 && entry.slice(0, eq) == key) return entry.slice(eq + 1);
  }
  return "";
}

function esc(value: string): string {
  return value.replace("\\\\", "\\\\\\\\").replace("\\"", "\\\\\\"");
}

function sleepMs(ms: u64): void {
  const sub = memory.data(48);
  const ev = memory.data(32);
  const nevents = memory.data(4);
  memory.fill(sub, 0, 48);
  store<u8>(sub, 0, 8);               // subscription tag: clock
  store<u32>(sub, 1, 16);             // clock id: monotonic
  store<u64>(sub, ms * 1000000, 24);  // relative timeout in nanoseconds
  store<u16>(sub, 0, 40);             // flags: relative
  poll_oneoff(<i32>sub, <i32>ev, 1, <i32>nevents);
}

export function _start(): void {
  const name = envValue("APP_NAME") || "assemblyscript-container";
  const ns = envValue("NAMESPACE") || "default";
  const port = envValue("PORT") || "0";
  writeLine("{\\"event\\":\\"started\\",\\"runtime\\":\\"wasi-preview1\\",\\"name\\":\\"" + esc(name) + "\\",\\"namespace\\":\\"" + esc(ns) + "\\",\\"port\\":\\"" + esc(port) + "\\"}");
  writeLine("hello from " + name + " in " + ns);
  if (envValue("LENS_PREVIEW") == "1") {
    proc_exit(0);
  }
  let tick: i32 = 0;
  while (true) {
    sleepMs(30000);
    tick++;
    writeLine("{\\"event\\":\\"heartbeat\\",\\"name\\":\\"" + esc(name) + "\\",\\"tick\\":" + tick.toString() + "}");
  }
}
`;
export const MINIMAL_TEMPLATE = `// Minimal WASI Preview 1 module — writes one line to stdout and exits 0.

@external("wasi_snapshot_preview1", "fd_write")
declare function fd_write(fd: i32, iovs: i32, iovsLen: i32, nwritten: i32): i32;

export function _start(): void {
  const bytes = Uint8Array.wrap(String.UTF8.encode("hello from AssemblyScript WASI\\n"));
  const buf = memory.data(256);
  memory.copy(buf, changetype<usize>(bytes.dataStart), bytes.length);
  const iov = memory.data(8);
  store<u32>(iov, <u32>buf, 0);
  store<u32>(iov + 4, <u32>bytes.length, 0);
  fd_write(1, <i32>iov, 1, memory.data(4));
}
`;
export const C_TEMPLATE = `// C WASI Preview 1 module — compiled to wasm32-wasi entirely in your browser.
// msr is a small pure-JavaScript compiler running in a Web Worker.

#include <stdio.h>

int main(void) {
    printf("hello from C WASI\\n");
    return 0;
}
`;
export const CPP_TEMPLATE = `// C++ WASI Preview 1 module — compiled to wasm32-wasi entirely in your browser.
// msr is a small pure-JavaScript compiler running in a Web Worker.

#include <iostream>

int main() {
    std::cout << "hello from C++ WASI" << std::endl;
    return 0;
}
`;
export const RUST_TEMPLATE = `// Rust WASI Preview 1 module — compiled to wasm32-wasi entirely in your browser.
// msr is a small pure-JavaScript compiler running in a Web Worker.

fn main() {
    println!("hello from Rust WASI");
}
`;
export const JS_TEMPLATE = `// JavaScript / Metalscript WASI Preview 1 module — compiled to wasm32-wasi
// by the in-browser msr compiler.

console.log("hello from JavaScript WASI");
`;
export const JAVA_TEMPLATE = `// Java WASI Preview 1 module — compiled to wasm32-wasi by msr in your browser.

public class Main {
    public static void main(String[] args) {
        System.out.println("hello from Java WASI");
    }
}
`;
export const KOTLIN_TEMPLATE = `// Kotlin WASI Preview 1 module — compiled to wasm32-wasi by msr in your browser.

fun main() {
    println("hello from Kotlin WASI")
}
`;
export const WAT_TEMPLATE = `;; Minimal WASI Preview 1 module — assembled in the browser with wabt.
;; Writes "hello from WAT WASI\\n" to stdout (fd 1) and exits 0.

(module
  (import "wasi_snapshot_preview1" "fd_write"
    (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; 16 + 20 bytes of static data
  (data (i32.const 16) "hello from WAT WASI\\n")
  (func (export "_start")
    ;; iovec @ 0: ptr=16, len=20; nwritten @ 8
    (i32.store (i32.const 0) (i32.const 16))
    (i32.store (i32.const 4) (i32.const 20))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))
`;
export const ZIG_TEMPLATE = `// Zig integer-core subset — compiled to WebAssembly in your browser by zjc.
// zjc emits a self-contained wasm blob with exported functions. Preview
// invokes the exported \`main\` function and prints its i32 result.

fn fib(n: i32) i32 {
    if (n <= 1) {
        return n;
    }
    return fib(n - 1) + fib(n - 2);
}

export fn main() i32 {
    return fib(10);
}
`;
export const STUDIO_TEMPLATES = [
    {
        id: "container",
        label: "AssemblyScript container",
        desc: "Reads APP_NAME, NAMESPACE and PORT from the environment, emits a startup event and stays running with heartbeats (previews exit after startup).",
        source: CONTAINER_TEMPLATE,
        language: "assemblyscript",
        languageLabel: "AssemblyScript",
        compiler: "assemblyscript",
        filename: "index.ts",
    },
    {
        id: "minimal",
        label: "Minimal WASI module",
        desc: "Smallest runnable module: writes a single stdout line and exits cleanly.",
        source: MINIMAL_TEMPLATE,
        language: "assemblyscript",
        languageLabel: "AssemblyScript",
        compiler: "assemblyscript",
        filename: "index.ts",
    },
    {
        id: "c",
        label: "C · WASI hello",
        desc: "C program compiled to wasm32-wasi by the local pure-JavaScript msr compiler.",
        source: C_TEMPLATE,
        language: "c",
        languageLabel: "C",
        compiler: "msr",
        filename: "main.c",
        msrPath: "src/main.c",
    },
    {
        id: "cpp",
        label: "C++ · WASI hello",
        desc: "C++ program compiled to wasm32-wasi by the local pure-JavaScript msr compiler.",
        source: CPP_TEMPLATE,
        language: "cpp",
        languageLabel: "C++",
        compiler: "msr",
        filename: "main.cpp",
        msrPath: "src/main.cpp",
    },
    {
        id: "rust",
        label: "Rust · WASI hello",
        desc: "Rust program compiled to wasm32-wasi by the local pure-JavaScript msr compiler.",
        source: RUST_TEMPLATE,
        language: "rust",
        languageLabel: "Rust",
        compiler: "msr",
        filename: "main.rs",
        msrPath: "src/main.rs",
    },
    {
        id: "javascript",
        label: "JavaScript / Metalscript",
        desc: "JavaScript/Metalscript WASI program compiled to wasm32-wasi by msr.",
        source: JS_TEMPLATE,
        language: "javascript",
        languageLabel: "JavaScript",
        compiler: "msr",
        filename: "main.js",
        msrPath: "src/main.js",
    },
    {
        id: "java",
        label: "Java · WASI hello",
        desc: "Java program compiled to wasm32-wasi by the local pure-JavaScript msr compiler.",
        source: JAVA_TEMPLATE,
        language: "java",
        languageLabel: "Java",
        compiler: "msr",
        filename: "Main.java",
        msrPath: "src/Main.java",
    },
    {
        id: "kotlin",
        label: "Kotlin · WASI hello",
        desc: "Kotlin program compiled to wasm32-wasi by the local pure-JavaScript msr compiler.",
        source: KOTLIN_TEMPLATE,
        language: "kotlin",
        languageLabel: "Kotlin",
        compiler: "msr",
        filename: "Main.kt",
        msrPath: "src/Main.kt",
    },
    {
        id: "zig",
        label: "Zig · wasm exports",
        desc: "Zig integer-core subset compiled to a self-contained WebAssembly module in the browser by zjc.",
        source: ZIG_TEMPLATE,
        language: "zig",
        languageLabel: "Zig",
        compiler: "zjc",
        filename: "main.zig",
    },
    {
        id: "wat",
        label: "WebAssembly · WAT",
        desc: "Hand-written WASI Preview 1 WebAssembly text module assembled by the embedded wabt toolkit.",
        source: WAT_TEMPLATE,
        language: "wat",
        languageLabel: "WAT",
        compiler: "wabt",
        filename: "module.wat",
    },
];
/* ---------------- AssemblyScript compiler worker ---------------- */
let compilerWorker = null;
let compilerUrl = "";
let compilerReady = null;
let compilerDetectedVersion = "";
let compileSeq = 1;
const compilePending = new Map();
function stopCompiler(error) {
    try {
        compilerWorker?.terminate();
    }
    catch { /* ignore */ }
    if (compilerUrl)
        URL.revokeObjectURL(compilerUrl);
    compilerWorker = null;
    compilerUrl = "";
    compilerReady = null;
    for (const [, pending] of compilePending) {
        clearTimeout(pending.timer);
        pending.reject(error || new Error("AssemblyScript compiler worker stopped"));
    }
    compilePending.clear();
}
function ensureCompilerWorker() {
    if (compilerReady)
        return compilerReady;
    compilerReady = new Promise((resolve, reject) => {
        try {
            compilerUrl = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
            compilerWorker = new Worker(compilerUrl, { type: "module" });
        }
        catch (e) {
            compilerReady = null;
            reject(new Error("could not start AssemblyScript compiler worker: " + (e && e.message ? e.message : String(e))));
            return;
        }
        const worker = compilerWorker;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                stopCompiler(err);
                reject(err);
            }
        };
        worker.onerror = (ev) => {
            const err = new Error((ev && ev.message) || "AssemblyScript compiler worker error");
            fail(err);
            if (settled)
                stopCompiler(err);
        };
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "ready") {
                compilerDetectedVersion = String(msg.version || ASC_BUNDLE_VERSION);
                if (!settled) {
                    settled = true;
                    resolve();
                }
                return;
            }
            if (msg.type === "init-error") {
                fail(new Error(String(msg.error || "AssemblyScript compiler failed to initialize")));
                return;
            }
            if (msg.type === "result") {
                const pending = compilePending.get(msg.id);
                if (!pending)
                    return;
                compilePending.delete(msg.id);
                clearTimeout(pending.timer);
                if (msg.ok) {
                    pending.resolve({
                        ok: true,
                        binary: new Uint8Array(msg.binary),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: 0,
                        compiler: "assemblyscript",
                    });
                }
                else {
                    pending.resolve({
                        ok: false,
                        error: String(msg.error || "AssemblyScript compilation failed"),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: 0,
                        compiler: "assemblyscript",
                    });
                }
            }
        };
        worker.postMessage({ type: "init", bundle: ASC_BUNDLE_GZIP_B64 });
    });
    return compilerReady;
}
export function assemblyScriptVersion() {
    return compilerDetectedVersion || ASC_BUNDLE_VERSION;
}
/** Compile AssemblyScript source into a wasm32-wasip1 module off the main thread. */
export async function compileAssemblyScript(source) {
    const startedAt = performance.now();
    try {
        await ensureCompilerWorker();
        const id = compileSeq++;
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                compilePending.delete(id);
                reject(new Error("AssemblyScript compilation timed out after 60s"));
            }, 60000);
            compilePending.set(id, { resolve, reject, timer });
            compilerWorker.postMessage({ type: "compile", id, source });
        });
        return { ...result, compiler: "assemblyscript", durationMs: Math.round(performance.now() - startedAt) };
    }
    catch (e) {
        return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            diagnostics: "",
            durationMs: Math.round(performance.now() - startedAt),
            compiler: "assemblyscript",
        };
    }
}
/* ---------------- msr (Metalscript Runtime) compiler worker ---------------- */
let msrWorker = null;
let msrReady = null;
let msrSeq = 1;
const msrPending = new Map();
function stopMsr(error) {
    try {
        msrWorker?.terminate();
    }
    catch { /* ignore */ }
    msrWorker = null;
    msrReady = null;
    for (const [, pending] of msrPending) {
        clearTimeout(pending.timer);
        pending.reject(error || new Error("msr compiler worker stopped"));
    }
    msrPending.clear();
}
function ensureMsrWorker() {
    if (msrReady)
        return msrReady;
    msrReady = new Promise((resolve, reject) => {
        let worker;
        try {
            worker = new Worker(new URL("./msr-worker.js", import.meta.url), { type: "module" });
        }
        catch (e) {
            msrReady = null;
            reject(new Error("could not start msr compiler worker: " + (e && e.message ? e.message : String(e))));
            return;
        }
        msrWorker = worker;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                stopMsr(err);
                reject(err);
            }
            else {
                stopMsr(err);
            }
        };
        worker.onerror = (ev) => {
            fail(new Error((ev && ev.message) || "msr compiler worker error"));
        };
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "ready") {
                if (!settled) {
                    settled = true;
                    resolve();
                }
                return;
            }
            if (msg.type === "result") {
                const pending = msrPending.get(msg.id);
                if (!pending)
                    return;
                msrPending.delete(msg.id);
                clearTimeout(pending.timer);
                if (msg.ok) {
                    pending.resolve({
                        ok: true,
                        binary: new Uint8Array(msg.binary),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "msr",
                    });
                }
                else {
                    pending.resolve({
                        ok: false,
                        error: String(msg.error || "msr compilation failed"),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "msr",
                    });
                }
            }
        };
    });
    return msrReady;
}
export function msrVersion() {
    return MSR_VERSION;
}
/** Compile a C/C++/Rust/JS/Java/Kotlin source file to wasm32-wasi with msr. */
export async function compileWithMsr(source, options = {}) {
    const startedAt = performance.now();
    try {
        await ensureMsrWorker();
        const id = msrSeq++;
        const filename = String(options.filename || "src/main.c");
        const files = [{ name: filename, text: String(source || "") }];
        if (options.extraFiles) {
            for (const f of options.extraFiles)
                files.push({ name: String(f.name), text: String(f.text || "") });
        }
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                msrPending.delete(id);
                reject(new Error("msr compilation timed out after 120s"));
            }, 120000);
            msrPending.set(id, { resolve, reject, timer });
            try {
                msrWorker.postMessage({
                    type: "compile",
                    id,
                    files,
                    options: Object.assign({ target: "wasm32-wasi", wasi: true }, options.msrOptions || {}),
                });
            }
            catch (e) {
                clearTimeout(timer);
                msrPending.delete(id);
                reject(e);
            }
        });
        return { ...result, durationMs: result.durationMs || Math.round(performance.now() - startedAt) };
    }
    catch (e) {
        return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            diagnostics: "",
            durationMs: Math.round(performance.now() - startedAt),
            compiler: "msr",
        };
    }
}
/* ---------------- wabt WAT compiler worker ---------------- */
let watWorker = null;
let watReady = null;
let watSeq = 1;
const watPending = new Map();
function stopWat(error) {
    try {
        watWorker?.terminate();
    }
    catch { /* ignore */ }
    watWorker = null;
    watReady = null;
    for (const [, pending] of watPending) {
        clearTimeout(pending.timer);
        pending.reject(error || new Error("WAT compiler worker stopped"));
    }
    watPending.clear();
}
function ensureWatWorker() {
    if (watReady)
        return watReady;
    watReady = new Promise((resolve, reject) => {
        let worker;
        try {
            worker = new Worker(new URL("./wat-worker.js", import.meta.url), { type: "module" });
        }
        catch (e) {
            watReady = null;
            reject(new Error("could not start WAT compiler worker: " + (e && e.message ? e.message : String(e))));
            return;
        }
        watWorker = worker;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                stopWat(err);
                reject(err);
            }
            else {
                stopWat(err);
            }
        };
        worker.onerror = (ev) => {
            fail(new Error((ev && ev.message) || "WAT compiler worker error"));
        };
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "ready") {
                if (!settled) {
                    settled = true;
                    resolve();
                }
                return;
            }
            if (msg.type === "result") {
                const pending = watPending.get(msg.id);
                if (!pending)
                    return;
                watPending.delete(msg.id);
                clearTimeout(pending.timer);
                if (msg.ok) {
                    pending.resolve({
                        ok: true,
                        binary: new Uint8Array(msg.binary),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "wabt",
                    });
                }
                else {
                    pending.resolve({
                        ok: false,
                        error: String(msg.error || "WAT compilation failed"),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "wabt",
                    });
                }
            }
        };
    });
    return watReady;
}
/** Assemble WebAssembly text (WAT) to wasm with the embedded wabt worker. */
export async function compileWat(source, filename = "module.wat") {
    const startedAt = performance.now();
    try {
        await ensureWatWorker();
        const id = watSeq++;
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                watPending.delete(id);
                reject(new Error("WAT compilation timed out after 30s"));
            }, 30000);
            watPending.set(id, { resolve, reject, timer });
            try {
                watWorker.postMessage({ type: "compile", id, source: String(source || ""), filename });
            }
            catch (e) {
                clearTimeout(timer);
                watPending.delete(id);
                reject(e);
            }
        });
        return { ...result, durationMs: result.durationMs || Math.round(performance.now() - startedAt) };
    }
    catch (e) {
        return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            diagnostics: "",
            durationMs: Math.round(performance.now() - startedAt),
            compiler: "wabt",
        };
    }
}
/* ---------------- zjc (Zig subset) compiler worker ---------------- */
let zjcWorker = null;
let zjcReady = null;
let zjcSeq = 1;
const zjcPending = new Map();
function stopZjc(error) {
    try {
        zjcWorker?.terminate();
    }
    catch { /* ignore */ }
    zjcWorker = null;
    zjcReady = null;
    for (const [, pending] of zjcPending) {
        clearTimeout(pending.timer);
        pending.reject(error || new Error("Zig compiler worker stopped"));
    }
    zjcPending.clear();
}
function ensureZjcWorker() {
    if (zjcReady)
        return zjcReady;
    zjcReady = new Promise((resolve, reject) => {
        let worker;
        try {
            worker = new Worker(new URL("./zjc-worker.js", import.meta.url), { type: "module" });
        }
        catch (e) {
            zjcReady = null;
            reject(new Error("could not start Zig compiler worker: " + (e && e.message ? e.message : String(e))));
            return;
        }
        zjcWorker = worker;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                stopZjc(err);
                reject(err);
            }
            else {
                stopZjc(err);
            }
        };
        worker.onerror = (ev) => {
            fail(new Error((ev && ev.message) || "Zig compiler worker error"));
        };
        worker.onmessage = (ev) => {
            const msg = ev.data || {};
            if (msg.type === "ready") {
                if (!settled) {
                    settled = true;
                    resolve();
                }
                return;
            }
            if (msg.type === "result") {
                const pending = zjcPending.get(msg.id);
                if (!pending)
                    return;
                zjcPending.delete(msg.id);
                clearTimeout(pending.timer);
                if (msg.ok) {
                    pending.resolve({
                        ok: true,
                        binary: new Uint8Array(msg.binary),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "zjc",
                    });
                }
                else {
                    pending.resolve({
                        ok: false,
                        error: String(msg.error || "Zig compilation failed"),
                        diagnostics: String(msg.diagnostics || ""),
                        durationMs: Number(msg.durationMs) || 0,
                        compiler: "zjc",
                    });
                }
            }
        };
    });
    return zjcReady;
}
export function zjcVersion() {
    return "zjc";
}
/** Compile a Zig integer-core source file to a wasm blob with zjc. */
export async function compileWithZjc(source, options = {}) {
    const startedAt = performance.now();
    try {
        await ensureZjcWorker();
        const id = zjcSeq++;
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                zjcPending.delete(id);
                reject(new Error("Zig compilation timed out after 30s"));
            }, 30000);
            zjcPending.set(id, { resolve, reject, timer });
            try {
                zjcWorker.postMessage({
                    type: "compile",
                    id,
                    source: String(source || ""),
                    moduleName: String(options.moduleName || "main"),
                });
            }
            catch (e) {
                clearTimeout(timer);
                zjcPending.delete(id);
                reject(e);
            }
        });
        return { ...result, durationMs: result.durationMs || Math.round(performance.now() - startedAt) };
    }
    catch (e) {
        return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            diagnostics: "",
            durationMs: Math.round(performance.now() - startedAt),
            compiler: "zjc",
        };
    }
}
/** Instantiate a zjc-built wasm blob and invoke its exported `main` function.
 * Used by Studio preview because zjc emits a pure i32 compute module rather
 * than a WASI command with linear memory. */
export async function runZigPreview(bytes, opts = {}) {
    const startedAt = performance.now();
    try {
        const mod = await WebAssembly.instantiate(bytes, {});
        const exports = mod.instance.exports || {};
        const names = Object.keys(exports).filter((k) => typeof exports[k] === "function");
        if (!names.length)
            throw new Error("module exports no callable functions");
        const entry = typeof exports.main === "function" ? "main"
            : typeof exports._start === "function" ? "_start"
                : names[0];
        const value = exports[entry]();
        const stdout = entry + "() = " + (value === undefined ? "void" : String(value));
        return {
            ok: true,
            code: 0,
            stdout: stdout + "\n",
            logs: ["exports: " + names.join(", ")],
            durationMs: Math.round(performance.now() - startedAt),
        };
    }
    catch (e) {
        return {
            ok: false,
            code: null,
            stdout: "",
            logs: [],
            error: e && e.message ? e.message : String(e),
            durationMs: Math.round(performance.now() - startedAt),
        };
    }
}
/** Unified Studio compiler selector used by the editor toolbar and pipeline. */
export async function compileStudioSource(source, template) {
    if (!source || !String(source).trim()) {
        return { ok: false, error: "source is empty", diagnostics: "", durationMs: 0, compiler: template?.compiler || "msr" };
    }
    if (template.compiler === "assemblyscript")
        return await compileAssemblyScript(source);
    if (template.compiler === "wabt")
        return await compileWat(source, template.filename || "module.wat");
    if (template.compiler === "zjc")
        return await compileWithZjc(source, { moduleName: "main" });
    return await compileWithMsr(source, { filename: template.msrPath || ("src/" + (template.filename || "main.c")) });
}
/** Human-readable compiler label for the active template. */
export function compilerLabel(template) {
    if (template?.compiler === "assemblyscript")
        return "asc " + assemblyScriptVersion();
    if (template?.compiler === "wabt")
        return "wabt 1.0.39";
    if (template?.compiler === "zjc")
        return "zjc (Zig)";
    return "msr " + msrVersion();
}
export function validStudioImageName(name) {
    return validName(name);
}
export function validStudioVersion(version) {
    return /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(version);
}
/** Compile the capability manifest into the module as a custom section, then
 * sign the complete bytes with this device's non-exportable ECDSA P-256 key. */
export async function signStudioImage(name, version, bytes, meta = {}) {
    const identity = await getOrCreateIdentity();
    let signedBytes = bytes;
    let manifest = null;
    let blake3 = "";
    const existing = parseWasiManifest(bytes);
    if (existing.ok && existing.manifest) {
        manifest = existing.manifest;
        blake3 = existing.blake3;
    }
    else {
        const generated = studioWasiManifest({ ...meta, id: name, name: meta.name || name, version });
        signedBytes = writeWasiManifest(bytes, generated);
        const parsed = parseWasiManifest(signedBytes);
        if (!parsed.ok)
            throw new Error("failed to compile WASI manifest: " + parsed.error);
        manifest = parsed.manifest;
        blake3 = parsed.blake3 || manifestBlake3(parsed.manifest);
    }
    const sourceSha = await sha256Hex(bytes);
    const sha = await sha256Hex(signedBytes);
    const message = imageSignMessage(name, version, sha);
    const signature = await signWithDeviceKey(identity.key, message);
    let imports = [];
    try {
        const mod = new WebAssembly.Module(signedBytes);
        imports = Array.from(new Set(WebAssembly.Module.imports(mod).map((i) => i.module)));
    }
    catch {
        imports = [];
    }
    const record = {
        name,
        ref: wasiImageRef(name, version),
        version,
        runtime: "wasi-preview1",
        mediaType: "application/wasm",
        size: signedBytes.length,
        sha256: sha,
        blake3: blake3Hex(signedBytes),
        sourceSha256: sourceSha,
        signature,
        sigAlg: "ES256",
        signedBy: identity.id,
        signedByPub: identity.pub,
        signedAt: now(),
        source: "studio",
        imports,
        manifest,
        manifestBlake3: blake3,
    };
    registerSignedWasiImage(signedBytes, record);
    return { record, message };
}
export function signedStudioRecord(name) {
    return (S.wasiImages || []).find((i) => i.name === name) || null;
}
export function studioImagePath(name, version) {
    return "images/" + name + "/" + version + "/" + name + ".wasm";
}
/** Verify the signature record and host the signed wasm bytes in this
 * device's IndexedDB store. When the Tor mesh gateway is connected the same
 * bytes are also replicated to the self-hosted BLAKE3 CAS; GitHub is never
 * required for publishing. */
export async function publishStudioImage(name, version, bytes) {
    const check = await verifyWasiImage(name, bytes, version);
    if (!check.ok)
        throw new Error("Refusing to publish unsigned or mismatched image: " + check.error);
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const rec = check.record;
    const digest = blake3Hex(u8);
    rec.blake3 = digest;
    try {
        await idbPut("cas", u8, digest);
    }
    catch (e) {
        throw new Error("Could not store the signed image in IndexedDB: " + (e && e.message ? e.message : String(e)));
    }
    let hosted = false;
    let feeMicros = 0;
    let casError = "";
    if (S.mesh?.status === "connected") {
        try {
            const { casPut } = await import("./tor-mesh");
            const put = await casPut(u8, { digest, timeoutMs: 60000 });
            hosted = true;
            feeMicros = put.feeMicros || 0;
            rec.casDigest = put.digest;
            rec.hostedAt = now();
        }
        catch (e) {
            casError = e && e.message ? String(e.message) : String(e);
        }
    }
    else {
        casError = "Tor mesh is offline — image is stored locally in IndexedDB";
    }
    if (!hosted)
        rec.casDigest = digest;
    S.wasiImages = (S.wasiImages || []).map((i) => (i.name === rec.name ? rec : i));
    save();
    return { local: true, hosted, digest, casDigest: rec.casDigest, feeMicros, error: casError };
}
/** Optional explicit Git export for users who still want a repository mirror.
 * Day-to-day publishing uses IndexedDB + self-hosted CAS instead. */
export async function exportStudioImageToGit(name, version, bytes) {
    const check = await verifyWasiImage(name, bytes, version);
    if (!check.ok)
        throw new Error("Refusing to export unsigned or mismatched image: " + check.error);
    const { gitCommit } = await import("./git");
    return gitCommit({
        message: "Export signed WASI image " + name + ":" + version,
        changes: [{ path: studioImagePath(name, version), content: bytes, encoding: "base64" }],
    });
}
