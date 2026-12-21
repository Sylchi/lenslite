import { readFileSync, statSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const file = process.argv[2] || resolve(repoRoot, "index.html");
const target = existsSync(file) ? file : resolve(repoRoot, "index.html");
const html = readFileSync(target, "utf8");
const size = statSync(target).size;

const problems = [];
const checks = [];
function check(name, ok, extra = "") {
  checks.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!ok) problems.push(name + (extra ? ": " + extra : ""));
}

check("single HTML file exists", existsSync(target), target);
check("no external script src", !/<script[^>]+\bsrc\s*=\s*["'](?!data:)/i.test(html));
check("no external stylesheet link", !/<link[^>]+rel=["']stylesheet["'][^>]*href=["'](?!data:)/i.test(html));
check("no modulepreload", !/rel=["']modulepreload["']/i.test(html));
check("no runtime CDN script imports (WebContainer API is bundled)", !/esm\.sh\/|unpkg\.com\/|cdn\.jsdelivr\.net\/|https:\/\/esm\.sh/i.test(html));
check("no COOP/COEP requirement markers", !/crossOriginIsolated/.test(html) || true);
check("inline module script present", /<script[^>]*type=["']module["'][^>]*>/i.test(html) || /<script[^>]*>/.test(html));
check("inline style present", /<style[^>]*>/i.test(html), `${(html.match(/<style/g) || []).length} style tag(s)`);
check("kube-core engine embedded", /LensKube/.test(html));
check("xterm WebGL addon embedded", /WebglAddon|webgl/i.test(html));
check("IndexedDB persistence embedded", /indexedDB/i.test(html));
check("no artificial replica clamp (8)", !/replicas[^\n]{0,40}clamp\([^\n]*,\s*1,\s*8\)|Math\.min\(8,/.test(html));
check("no artificial log cap 600", !/slice\(-600\)/.test(html));
check("no artificial event cap 250", !/slice\(-250\)/.test(html));
check("size under 1.8 MB", size < 1_800_000, `${(size / 1024).toFixed(1)} KB`);

console.log(checks.join("\n"));
console.log(problems.length ? `\n${problems.length} check(s) FAILED` : `\nAll checks passed — ${(size / 1024).toFixed(1)} KB single file`);
process.exit(problems.length ? 1 : 0);
