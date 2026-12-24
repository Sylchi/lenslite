import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync, statSync, mkdirSync, rmSync, cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { build as esbuild } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const repoRoot = resolve(root, "..");
const out = process.argv[2] || join(repoRoot, "index.html");
const base = (process.env.VITE_BASE || "/").replace(/\/?$/, "/");

console.log("[build] regenerating WASI image module from fingerprint-daemon …");
{
  const wasmCandidates = [
    join(repoRoot, "fingerprint-daemon/target/wasm32-wasip1/release/fingerprint-daemon.wasm"),
    join(repoRoot, "images/fingerprint-daemon/0.1.0/fingerprint-daemon.wasm"),
  ];
  const wasmPath = wasmCandidates.find((p) => existsSync(p));
  if (wasmPath) {
    const wasm = readFileSync(wasmPath);
    const wasmSha = createHash("sha256").update(wasm).digest("hex");
    const gen =
      "/* Generated from fingerprint-daemon — wasm32-wasip1 release build. */\n" +
      'export const FP_DAEMON_WASM_B64 = "' + wasm.toString("base64") + '";\n' +
      'export const FP_DAEMON_VERSION = "0.1.0";\n' +
      'export const FP_DAEMON_SHA256_EXPECTED = "' + wasmSha + '";\n';
    writeFileSync(join(root, "src/lib/fp-daemon.generated.js"), gen);
    console.log("[build] embedded fingerprint-daemon.wasm (" + wasm.length + " bytes)");
  }
}

console.log("[build] bundling AssemblyScript compiler for the browser studio …");
{
  const ascPkg = JSON.parse(readFileSync(join(root, "node_modules/assemblyscript/package.json"), "utf8"));
  const genPath = join(root, "src/lib/asc-bundle.generated.js");
  const marker = "/* asc-browser-bundle " + ascPkg.version + " */";
  const existing = existsSync(genPath) ? readFileSync(genPath, "utf8") : "";
  if (!existing.startsWith(marker)) {
    const stub = (name) => ({
      name: "stub-" + name,
      setup(b) {
        b.onResolve({ filter: new RegExp("^(node:)?" + name + "$") }, () => ({ path: name, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const err = (m) => { throw new Error(${JSON.stringify(name)} + " is not available in the browser: " + m); };
            export default { promises: { readFile: async () => err("readFile"), writeFile: async () => err("writeFile") } };
            export const readFileSync = () => err("readFileSync");
            export const writeFileSync = () => err("writeFileSync");
            export const existsSync = () => false;
            export const mkdirSync = () => err("mkdirSync");
            export const statSync = () => err("statSync");
            export const readdirSync = () => err("readdirSync");
            export const join = (...a) => a.join("/");
            export const dirname = (p) => String(p).replace(/\\/[^/]*$/, "");
            export const resolve = (...a) => a.join("/");
            export const createRequire = () => () => err("require");
            export const fileURLToPath = (u) => String(u);
            export const pathToFileURL = (p) => "file://" + p;
            export const tmpdir = () => "/tmp";
            export const platform = () => "browser";
            export const cwd = () => "/";
          `,
        }));
      },
    });
    const result = await esbuild({
      stdin: {
        contents: 'export { compileString, version } from "assemblyscript/asc";',
        resolveDir: root,
        loader: "js",
      },
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      write: false,
      outfile: "asc-browser.js",
      sourcemap: false,
      legalComments: "none",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: ["fs", "module", "path", "url", "os", "crypto", "child_process", "worker_threads", "util"].flatMap((n) => [stub(n), stub("node:" + n)]),
      logLevel: "error",
    });
    const js = result.outputFiles[0].text;
    const gz = gzipSync(Buffer.from(js), { level: 9 });
    const gen =
      marker + "\n" +
      "/* Generated at build time from assemblyscript " + ascPkg.version + ". */\n" +
      'export const ASC_BUNDLE_VERSION = "' + ascPkg.version + '";\n' +
      'export const ASC_BUNDLE_GZIP_B64 =\n  "' + gz.toString("base64") + '";\n';
    writeFileSync(genPath, gen);
    console.log("[build] embedded gzip assemblyscript compiler (" + (js.length / 1024 / 1024).toFixed(1) + " MB → " + (gz.length / 1024 / 1024).toFixed(2) + " MB gzip)");
  }
}

console.log("[build] vite build …");
const r = spawnSync("npx", ["vite", "build"], { cwd: root, stdio: "inherit", env: process.env });
if (r.status !== 0) {
  console.error("[build] vite build failed");
  process.exit(r.status || 1);
}

const dist = join(root, "dist");
const files = readdirSync(dist);
const distAssets = join(dist, "assets");
const assetFiles = existsSync(distAssets) ? readdirSync(distAssets) : [];
console.log("[build] dist files:", files.join(", "), "| assets:", assetFiles.join(", ") || "(none)");

let html = readFileSync(join(dist, "index.html"), "utf8");
if (!/rel="icon"/.test(html)) {
  const favicon =
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#4f46e5"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#g)"/><path d="M9 10.5 16 7l7 3.5v0L16 14l-7-3.5Zm0 5.5 7 3.5 7-3.5M9 21.5l7 3.5 7-3.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    );
  html = html.replace("</title>", '</title>\n    <link rel="icon" href="' + favicon + '" />');
}

const problems = [];
const scriptRefs = Array.from(html.matchAll(/<script[^>]+\bsrc\s*=\s*["']([^"']+)["']/gi)).map((m) => m[1]);
const styleRefs = Array.from(html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi)).map((m) => m[1]);
for (const ref of [...scriptRefs, ...styleRefs]) {
  if (!ref.startsWith(base + "assets/")) problems.push("non-local asset reference in index.html: " + ref);
  else if (!existsSync(join(dist, ref.slice(base.length)))) problems.push("missing built asset: " + ref);
}
if (!scriptRefs.length) problems.push("index.html does not reference an entry script");
if (!assetFiles.length) problems.push("dist/assets is empty");
if (problems.length) {
  console.error("[build] asset check FAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}

writeFileSync(join(dist, "index.html"), html);

const outDir = dirname(out);
const headers =
  "/*\n" +
  "  Cross-Origin-Opener-Policy: same-origin\n" +
  "  Cross-Origin-Embedder-Policy: require-corp\n" +
  "  Cross-Origin-Resource-Policy: cross-origin\n" +
  "  Cache-Control: no-cache\n" +
  "\n" +
  "/assets/*\n" +
  "  Cache-Control: public, max-age=31536000, immutable\n" +
  "\n" +
  "/images/*\n" +
  "  Cache-Control: public, max-age=31536000, immutable\n";

function publishAssets(destAssets) {
  rmSync(destAssets, { recursive: true, force: true });
  mkdirSync(destAssets, { recursive: true });
  cpSync(distAssets, destAssets, { recursive: true });
}

/* Root entry for static hosts that serve the repository root. */
mkdirSync(outDir, { recursive: true });
copyFileSync(join(dist, "index.html"), out);
copyFileSync(join(dist, "index.html"), join(outDir, "404.html"));
publishAssets(join(outDir, "assets"));
writeFileSync(join(outDir, "_headers"), headers);

/* Static-host assets folder published alongside GitHub Pages/root entry. */
const pub = join(repoRoot, "public");
mkdirSync(pub, { recursive: true });
copyFileSync(join(dist, "index.html"), join(pub, "index.html"));
// GitHub Pages serves this shell for deep links under /lenslite/.
copyFileSync(join(dist, "index.html"), join(pub, "404.html"));
publishAssets(join(pub, "assets"));
// User-published WASI images are stored in browser IndexedDB and replicated to
// the self-hosted mesh CAS. Do not duplicate repo images into dist/public.
rmSync(join(pub, "images"), { recursive: true, force: true });
writeFileSync(join(pub, "_headers"), headers);
if (existsSync(join(root, "public/sw.js"))) {
  copyFileSync(join(root, "public/sw.js"), join(pub, "sw.js"));
  copyFileSync(join(root, "public/sw.js"), join(outDir, "sw.js"));
}

/* Full-system Linux VM runtime (unkernel WASM + JS SDK) served same-origin
 * so its Web Workers/WASM get COOP/COEP and can boot OCI arm64 rootfs images. */
const unkernelDist = join(dist, "unkernel");
if (existsSync(unkernelDist)) {
  for (const target of [join(outDir, "unkernel"), join(pub, "unkernel")]) {
    rmSync(target, { recursive: true, force: true });
    cpSync(unkernelDist, target, { recursive: true });
  }
  console.log("[build] published unkernel VM assets (same-origin /unkernel/)");
} else {
  console.warn("[build] warning: console/public/unkernel is missing; Docker Hub OCI VM images will not boot");
}

const kb = (statSync(out).size / 1024).toFixed(1);
console.log(`[build] wrote ${out} (${kb} KB entry) + ${assetFiles.length} assets + public/assets + _headers — asset check passed`);
