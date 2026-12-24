/* LensLite AssemblyScript compiler worker.
 *
 * Runs the bundled AssemblyScript compiler off the main thread. The compiler
 * ESM bundle is shipped gzip+base64 compressed in the lazy Studio chunk and
 * expanded here on first use, then imported from a blob URL.
 */
let asc = null;
let loading = null;
let bundleB64 = "";

function errText(e) {
  return e && e.stack ? String(e.stack) : String(e);
}

function decodeB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function loadCompiler() {
  if (asc) return asc;
  if (loading) return loading;
  loading = (async () => {
    if (!bundleB64) throw new Error("AssemblyScript compiler bundle was not provided");
    const compressed = decodeB64(bundleB64);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    const text = await new Response(stream).text();
    const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    try {
      asc = await import(/* @vite-ignore */ url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (!asc || typeof asc.compileString !== "function") throw new Error("AssemblyScript compiler failed to initialize");
    return asc;
  })();
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === "init") {
    bundleB64 = String(msg.bundle || "");
    try {
      const mod = await loadCompiler();
      self.postMessage({ type: "ready", version: mod.version || "" });
    } catch (e) {
      self.postMessage({ type: "init-error", error: errText(e) });
    }
    return;
  }
  if (msg.type !== "compile") return;
  const id = msg.id;
  try {
    const mod = await loadCompiler();
    const res = await mod.compileString({ "index.ts": String(msg.source || "") }, Object.assign({
      optimize: true,
      runtime: "stub",
      exportRuntime: false,
      noAssert: true,
      noColors: true,
    }, msg.options || {}));
    const diagnostics = String(res.stderr || "");
    if (res.error) {
      self.postMessage({
        type: "result",
        id,
        ok: false,
        error: String(res.error.message || res.error),
        diagnostics,
      });
      return;
    }
    if (!res.binary || !res.binary.length) {
      self.postMessage({ type: "result", id, ok: false, error: "Compiler produced no wasm binary", diagnostics });
      return;
    }
    const out = res.binary.slice();
    self.postMessage({ type: "result", id, ok: true, diagnostics, binary: out.buffer }, [out.buffer]);
  } catch (e) {
    self.postMessage({ type: "result", id, ok: false, error: errText(e), diagnostics: "" });
  }
};
