import { readFileSync, statSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const file = process.argv[2] || resolve(repoRoot, "index.html");
const target = existsSync(file) ? file : resolve(repoRoot, "index.html");
const targetDir = dirname(target);
const assetsDir = join(targetDir, "assets");
const html = readFileSync(target, "utf8");
const htmlSize = statSync(target).size;

const base = (process.env.VITE_BASE || "/").replace(/\/?$/, "/");
const assetPrefix = base + "assets/";
const resolveRef = (ref) => join(targetDir, ref.startsWith(assetPrefix) ? ref.slice(base.length) : ref.replace(/^\//, ""));
const problems = [];
const checks = [];
function check(name, ok, extra = "") {
  checks.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!ok) problems.push(name + (extra ? ": " + extra : ""));
}

const assetFiles = existsSync(assetsDir)
  ? readdirSync(assetsDir).filter((f) => !f.startsWith("."))
  : [];
const assetTexts = assetFiles.map((f) => ({ name: f, text: readFileSync(join(assetsDir, f), "utf8") }));
const allAssetText = assetTexts.map((a) => a.text).join("\n");
// Compiler workers bundle vendored third-party code (msr/zjc/wabt/asc) whose
// internal numeric clamps are unrelated to cluster replica limits.
const appAssetText = assetTexts
  .filter((a) => !/^(msr|zjc|wat|asc)-worker/.test(a.name))
  .map((a) => a.text)
  .join("\n");
const entryRefs = Array.from(html.matchAll(/<script[^>]+\bsrc\s*=\s*["']([^"']+)["']/gi)).map((m) => m[1]);
const styleRefs = Array.from(html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi)).map((m) => m[1]);
const referenced = [...new Set([...entryRefs, ...styleRefs])];
const entryFiles = entryRefs.map(resolveRef).filter((f) => existsSync(f));
const entryBytes = entryFiles.reduce((n, f) => n + statSync(f).size, 0);
const largestAsset = assetFiles.reduce((max, f) => Math.max(max, statSync(join(assetsDir, f)).size), 0);
const jsAssets = assetFiles.filter((f) => f.endsWith(".js"));
const cssAssets = assetFiles.filter((f) => f.endsWith(".css"));

check("HTML entry exists", existsSync(target), target);
check("HTML entry is a small shell", htmlSize < 128_000, `${(htmlSize / 1024).toFixed(1)} KB`);
const escapedPrefix = assetPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
check("entry references local module script", entryRefs.length > 0 && entryRefs.every((r) => r.startsWith(assetPrefix)), entryRefs.join(", "));
check("stylesheet references are local", styleRefs.every((r) => r.startsWith(assetPrefix)), styleRefs.join(", "));
check("no external script src", !new RegExp(`<script[^>]+\\bsrc\\s*=\\s*["'](?!${escapedPrefix}|data:)`, "i").test(html));
check("no external stylesheet link", !new RegExp(`<link[^>]+rel=["']stylesheet["'][^>]*href=["'](?!${escapedPrefix}|data:)`, "i").test(html));
check("all referenced assets exist", referenced.every((r) => existsSync(resolveRef(r))), referenced.join(", "));
check("code-split assets present", assetFiles.length > 1 && jsAssets.length > 1, `${jsAssets.length} JS, ${cssAssets.length} CSS`);
check("entry script stays lean", entryBytes > 0 && entryBytes < 1_500_000, `${(entryBytes / 1024).toFixed(1)} KB`);
check("lazy Studio compiler chunk emitted", largestAsset > 2_500_000, `${(largestAsset / 1024).toFixed(1)} KB largest`);
check("no runtime CDN script imports", !/esm\.sh\/|unpkg\.com\/|cdn\.jsdelivr\.net\/|https:\/\/esm\.sh/i.test(html + "\n" + allAssetText));
check("stylesheet present", cssAssets.length > 0 && cssAssets.some((f) => statSync(join(assetsDir, f)).size > 0), cssAssets.join(", "));
const notFoundPath = join(targetDir, "404.html");
const notFoundHtml = existsSync(notFoundPath) ? readFileSync(notFoundPath, "utf8") : "";
check("SPA 404 fallback uses local base assets", existsSync(notFoundPath) && entryRefs.length > 0 && entryRefs.every((r) => notFoundHtml.includes('src="' + r + '"')), existsSync(notFoundPath) ? notFoundPath : "missing");
check("kube-core engine embedded", /LensKube/.test(allAssetText));
check("xterm WebGL addon embedded", /WebglAddon|webgl/i.test(allAssetText));
check("IndexedDB persistence embedded", /indexedDB/i.test(allAssetText));
check("no artificial replica clamp (8)", !/replicas[^\n]{0,40}clamp\([^\n]*,\s*1,\s*8\)|Math\.min\(8,/.test(appAssetText));
check("no artificial log cap 600", !/slice\(-600\)/.test(allAssetText));
check("no artificial event cap 250", !/slice\(-250\)/.test(allAssetText));
const headersPath = join(repoRoot, "public/_headers");
check("cross-origin isolation headers emitted", existsSync(headersPath) && /Cross-Origin-Opener-Policy:\s*same-origin/i.test(readFileSync(headersPath, "utf8")) && /Cross-Origin-Embedder-Policy:\s*require-corp/i.test(readFileSync(headersPath, "utf8")));

console.log(checks.join("\n"));
console.log(problems.length ? `\n${problems.length} check(s) FAILED` : `\nAll checks passed — ${(htmlSize / 1024).toFixed(1)} KB entry, ${assetFiles.length} assets (${(assetFiles.reduce((n, f) => n + statSync(join(assetsDir, f)).size, 0) / 1024 / 1024).toFixed(2)} MB total)`);
process.exit(problems.length ? 1 : 0);
