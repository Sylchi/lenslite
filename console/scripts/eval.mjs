import puppeteer from "/tmp/opencode/lens-build/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js";
const browser = await puppeteer.connect({ browserURL: "http://127.0.0.1:9333", defaultViewport: null });
const page = (await browser.pages()).find((p) => p.url().includes("8099"));
const r = await page.evaluate(async () => {
  const out = {};
  const t = (p, ms=3000) => Promise.race([p.then(v => "ok:" + JSON.stringify(v)).catch(e => "err:" + e.message), new Promise(r => setTimeout(() => r("TIMEOUT"), ms))]);
  out.state = JSON.stringify({ booted: window.__lensState?.booted, log: window.__lensState?.bootLog });
  out.est = await t(navigator.storage.estimate());
  out.high = await t(navigator.userAgentData.getHighEntropyValues(["architecture","bitness","platformVersion","model"]));
  out.persisted = await t(navigator.storage.persisted());
  return out;
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);
