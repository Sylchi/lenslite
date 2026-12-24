import { spawn } from "node:child_process";
import puppeteer from "/tmp/opencode/lens-build/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js";
import { openSync } from "node:fs";

const PORT = 9345;
const APP_URL = process.argv[2] || "http://127.0.0.1:8787/";
const profile = "/tmp/opencode/brave-lens-profile-" + Date.now();
const logFd = openSync("/tmp/opencode/brave-lens-window.log", "a");

const brave = spawn(
  "/opt/brave-bin/brave",
  [
    "--user-data-dir=" + profile,
    "--remote-debugging-port=" + PORT,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-search-engine-choice-screen",
    "--window-size=1500,950",
    "--window-position=40,40",
    "--ozone-platform=wayland",
    "--render-node-override=/dev/dri/renderD128",
    "--ignore-gpu-blocklist",
    APP_URL,
  ],
  { env: { ...process.env, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland" }, stdio: ["ignore", logFd, logFd], detached: true },
);
brave.unref();
console.log("launched brave pid", brave.pid, "profile", profile);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
for (let i = 0; i < 80 && !browser; i++) {
  try {
    browser = await puppeteer.connect({ browserURL: "http://127.0.0.1:" + PORT, defaultViewport: null });
  } catch {
    await sleep(250);
  }
}
if (!browser) {
  console.log("could not connect to brave");
  process.exit(1);
}
console.log("connected:", await browser.version());
let page;
for (let i = 0; i < 60 && !page; i++) {
  const pages = await browser.pages();
  page = pages.find((p) => p.url().includes("sylchi.github.io/lenslite") || p.url().includes("127.0.0.1:8099") || p.url().includes("localhost:8099"));
  if (!page) await sleep(200);
}
if (!page) {
  console.log("pages:", (await browser.pages()).map((p) => p.url()));
  process.exit(1);
}
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log("[console." + m.type() + "]", m.text()); });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("error", (e) => console.log("[page crash]", e.message));
page.on("framenavigated", (f) => console.log("[nav]", f.url()));
page.on("requestfailed", (r) => console.log("[reqfail]", r.url().slice(0,120), r.failure()?.errorText));
const t0 = Date.now();
let booted = false;
try {
  for (let i = 0; i < 240 && !booted; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const st = await page.evaluate(() => ({ t: document.body.innerText.slice(0, 200), done: document.body.innerText.includes("Cluster overview") }));
      if (st.done) { booted = true; break; }
      if (i % 10 === 0) console.log("[wait " + (Date.now() - t0) + "ms]", st.t.replace(/\n/g, " | "));
    } catch (e) { console.log("[poll]", e.message.slice(0, 120)); }
  }
  if (!booted) throw new Error("timed out waiting for console");
  console.log("BOOTED in", Date.now() - t0, "ms");
} catch (e) {
  console.log("boot wait failed:", e.message);
  console.log("body text:", (await page.evaluate(() => document.body.innerText)).slice(0, 2500));
  console.log("diag:", await page.evaluate(() => ({ coi: crossOriginIsolated, sab: typeof SharedArrayBuffer, url: location.href })));
}
const info = await page.evaluate(() => {
  const c = document.createElement("canvas");
  const gl = c.getContext("webgl2") || c.getContext("webgl");
  let renderer = "none";
  if (gl) {
    const d = gl.getExtension("WEBGL_debug_renderer_info");
    renderer = d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  }
  return { title: document.title, renderer, text: document.body.innerText.slice(0, 600), w: innerWidth, h: innerHeight };
});
console.log(JSON.stringify(info, null, 1));
await page.screenshot({ path: "/tmp/opencode/lens-solid-probe.png" });
console.log("screenshot saved; leaving browser open");
process.exit(0);
