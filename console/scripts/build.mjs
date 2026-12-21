import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const repoRoot = resolve(root, "..");
const out = process.argv[2] || join(repoRoot, "index.html");

console.log("[build] regenerating WASI image module from fingerprint-daemon …");
{
  const wasmCandidates = [
    join(repoRoot, "fingerprint-daemon/target/wasm32-wasip1/release/fingerprint-daemon.wasm"),
    join(repoRoot, "images/fingerprint-daemon/0.1.0/fingerprint-daemon.wasm"),
  ];
  const wasmPath = wasmCandidates.find((p) => existsSync(p));
  if (wasmPath) {
    const wasm = readFileSync(wasmPath);
    const gen =
      "/* Generated from fingerprint-daemon — wasm32-wasip1 release build. */\n" +
      'export const FP_DAEMON_WASM_B64 = "' + wasm.toString("base64") + '";\n' +
      'export const FP_DAEMON_VERSION = "0.1.0";\n' +
      'export const FP_DAEMON_SHA256_EXPECTED = "";\n';
    writeFileSync(join(root, "src/lib/fp-daemon.generated.ts"), gen);
    console.log("[build] embedded fingerprint-daemon.wasm (" + wasm.length + " bytes)");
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
const assetDir = join(dist, "assets");
const assetFiles = existsSync(assetDir) ? readdirSync(assetDir) : [];
console.log("[build] dist files:", files.join(", "), assetFiles.length ? "| assets: " + assetFiles.join(", ") : "| no assets dir");

let html = readFileSync(join(dist, "index.html"), "utf8");

/* Inline favicon (data URI) so the single file has no external references. */
if (!/rel="icon"/.test(html)) {
  const favicon =
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#4f46e5"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#g)"/><path d="M9 10.5 16 7l7 3.5v0L16 14l-7-3.5Zm0 5.5 7 3.5 7-3.5M9 21.5l7 3.5 7-3.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    );
  html = html.replace("</title>", '</title>\n    <link rel="icon" href="' + favicon + '" />');
}

/* Single-file checks */
const problems = [];
if (/<script[^>]+\bsrc\s*=\s*["'](?!data:)/i.test(html)) problems.push("external <script src> found");
if (/<link[^>]+rel=["']stylesheet["'][^>]*href=["'](?!data:)/i.test(html)) problems.push("external stylesheet found");
if (/<link[^>]+rel=["']modulepreload["']/i.test(html)) problems.push("modulepreload link found");
if (assetFiles.length) problems.push("dist/assets is not empty: " + assetFiles.join(", "));
if (problems.length) {
  console.error("[build] single-file check FAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}

writeFileSync(join(dist, "index.html"), html);
const outDir = dirname(out);
const headers = "/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: cross-origin\n  Cache-Control: no-cache\n";
copyFileSync(join(dist, "index.html"), out);
writeFileSync(join(outDir, "_headers"), headers);
/* Cloudflare Worker static assets folder (served by worker.js with COOP/COEP). */
const pub = join(repoRoot, "public");
mkdirSync(pub, { recursive: true });
copyFileSync(join(dist, "index.html"), join(pub, "index.html"));
writeFileSync(join(pub, "_headers"), headers);
if (existsSync(join(root, "public/sw.js"))) {
  copyFileSync(join(root, "public/sw.js"), join(pub, "sw.js"));
}
const kb = (statSync(out).size / 1024).toFixed(1);
console.log(`[build] wrote ${out} (${kb} KB) + _headers + public/index.html — 0 asset files, [OK] single-file check passed`);
