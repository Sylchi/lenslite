/* LensLite msr (Metalscript Runtime) compiler worker.
 *
 * Runs the vendored pure-JavaScript msr front ends and wasm32-wasi backend
 * off the main thread. msr installs its own Buffer/require shims at module
 * evaluation time, so keeping it in a dedicated worker isolates those globals
 * from the console page and from the WASI runtime worker.
 */
import { buildInMemory } from "./msr/browser.js";

function errText(e) {
  if (!e) return "compiler failed";
  const message = e.message ? String(e.message) : String(e);
  return message;
}

function splitDiagnostics(e) {
  const message = errText(e);
  const lines = message.split("\n");
  const head = lines[0] || message;
  return { error: head, diagnostics: lines.length > 1 ? lines.slice(1).join("\n") : "" };
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type !== "compile") return;
  const id = msg.id;
  const started = performance.now();
  try {
    const files = Array.isArray(msg.files) ? msg.files : [];
    const sources = new Map(files.map((f) => [String(f.name), String(f.text)]));
    const opts = Object.assign({ target: "wasm32-wasi", wasi: true }, msg.options || {});
    const res = await buildInMemory(sources, opts);
    const raw = res && res.bytes ? res.bytes : null;
    if (!raw || !raw.length) {
      throw new Error("msr produced no wasm binary");
    }
    const binary = raw instanceof Uint8Array ? raw.slice() : new Uint8Array(raw);
    const warnings = [];
    if (res && res.program && Array.isArray(res.program.warnings)) {
      for (const w of res.program.warnings) warnings.push(String(w));
    }
    self.postMessage({
      type: "result",
      id,
      ok: true,
      binary,
      diagnostics: warnings.join("\n"),
      compiler: "msr",
      durationMs: Math.round(performance.now() - started),
    }, [binary.buffer]);
  } catch (e) {
    const d = splitDiagnostics(e);
    self.postMessage({
      type: "result",
      id,
      ok: false,
      error: d.error,
      diagnostics: d.diagnostics,
      compiler: "msr",
      durationMs: Math.round(performance.now() - started),
    });
  }
};

self.postMessage({ type: "ready", compiler: "msr" });
