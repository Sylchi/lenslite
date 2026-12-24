/* LensLite WebAssembly Text (WAT) compiler worker.
 *
 * Runs wabt off the main thread so the embedded WABT module is only fetched
 * when a WAT template is compiled. Returns the assembled wasm bytes.
 */
import wabtFactory from "wabt";

let wabtPromise = null;

function errText(e) {
  if (!e) return "WAT compilation failed";
  return e.message ? String(e.message) : String(e);
}

function getWabt() {
  if (!wabtPromise) {
    wabtPromise = Promise.resolve().then(() => wabtFactory());
    wabtPromise.catch(() => {
      wabtPromise = null;
    });
  }
  return wabtPromise;
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type !== "compile") return;
  const id = msg.id;
  const started = performance.now();
  try {
    const wabt = await getWabt();
    const mod = wabt.parseWat(String(msg.filename || "module.wat"), String(msg.source || ""));
    let binary;
    try {
      binary = mod.toBinary({ canonicalize_lebs: true }).buffer;
    } finally {
      try { mod.destroy(); } catch { /* ignore */ }
    }
    const out = binary instanceof Uint8Array ? binary.slice() : new Uint8Array(binary);
    if (!out.length) throw new Error("wabt produced no wasm binary");
    self.postMessage({
      type: "result",
      id,
      ok: true,
      binary: out,
      diagnostics: "",
      compiler: "wabt",
      durationMs: Math.round(performance.now() - started),
    }, [out.buffer]);
  } catch (e) {
    self.postMessage({
      type: "result",
      id,
      ok: false,
      error: errText(e),
      diagnostics: "",
      compiler: "wabt",
      durationMs: Math.round(performance.now() - started),
    });
  }
};

self.postMessage({ type: "ready", compiler: "wabt" });
