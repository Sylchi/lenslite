/* LensLite Zig (zjc) compiler worker.
 *
 * Runs the vendored pure-JavaScript Zig-subset -> WebAssembly compiler off the
 * main thread. zjc emits a small self-contained wasm blob (i32 core, exported
 * functions, no linear memory) from a single pass over the source string.
 */
import { compile } from "./zjc/zjc.js";

function errText(e) {
  if (!e) return "Zig compilation failed";
  return e.message ? String(e.message) : String(e);
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type !== "compile") return;
  const id = msg.id;
  const started = performance.now();
  try {
    const out = compile(String(msg.source || ""), {
      exportAll: true,
      names: true,
      moduleName: String(msg.moduleName || "main"),
    });
    const binary = Uint8Array.from(out.bytes || []);
    if (!binary.length) throw new Error("zjc produced no wasm binary");
    const names = Array.isArray(out.provides)
      ? out.provides.map((p) => p && p.name).filter(Boolean)
      : [];
    self.postMessage({
      type: "result",
      id,
      ok: true,
      binary,
      diagnostics: names.length ? "exports: " + names.join(", ") : "",
      compiler: "zjc",
      durationMs: Math.round(performance.now() - started),
    }, [binary.buffer]);
  } catch (e) {
    self.postMessage({
      type: "result",
      id,
      ok: false,
      error: errText(e),
      diagnostics: "",
      compiler: "zjc",
      durationMs: Math.round(performance.now() - started),
    });
  }
};

self.postMessage({ type: "ready", compiler: "zjc" });
