/* Core helpers, constants and image catalog shared by the browser runtime. */

export const uid = (p = "id") => p + "-" + Math.random().toString(36).slice(2, 9);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));
export const rand = (a: number, b: number) => a + Math.random() * (b - a);
export const randInt = (a: number, b: number) => Math.floor(rand(a, b + 1));
export const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
export const now = () => Date.now();
export const debounce = (fn: (...a: any[]) => void, ms = 200) => {
  let t: any;
  return (...a: any[]) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};

export function ago(ts?: number | null) {
  if (!ts) return "—";
  const s = Math.max(0, Math.floor((now() - ts) / 1000));
  if (s < 1) return "just now";
  if (s < 60) return s + "s ago";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " min ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const d = Math.floor(h / 24);
  return d + "d ago";
}

export function stamp(ts = now()) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

export function fullStamp(ts = now()) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " +
    p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds())
  );
}

export function bytes(n: number) {
  if (!n) return "0 B";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + " " + u[i];
}

export function pct(n: number) {
  return clamp(Math.round(n), 0, 100) + "%";
}

export async function copyText(text: string, label = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      /* noop */
    }
    ta.remove();
  }
  // Avoid a hard import cycle: toast is resolved lazily by the caller through events.
  window.dispatchEvent(new CustomEvent("lenslite:toast", { detail: { message: label, kind: "ok" } }));
}

export function downloadFile(name: string, text: string, type = "application/json") {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function validName(name: string) {
  return /^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/.test(name);
}

export function parseEnv(text: string) {
  const env: Record<string, string> = {};
  String(text || "")
    .split("\n")
    .forEach((line) => {
      const t = line.trim();
      if (!t || t.startsWith("#")) return;
      const i = t.indexOf("=");
      if (i < 1) return;
      env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    });
  return env;
}

export function cpuMillis(v: any): number {
  if (typeof v === "number") return Math.round(v * 1000);
  const s = String(v == null ? "" : v).trim();
  const m = /^([0-9.]+)m$/.exec(s);
  if (m) return Math.round(parseFloat(m[1]));
  return Math.round(parseFloat(s) * 1000) || 0;
}

export function memBytes(v: any): number {
  if (typeof v === "number") return v;
  const m = /^([0-9.]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(v == null ? "" : v).trim());
  if (!m) return 0;
  const mult: Record<string, number> = {
    Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776,
    K: 1000, M: 1e6, G: 1e9, T: 1e12,
  };
  return Math.round(parseFloat(m[1]) * (mult[m[2] || ""] || 1));
}

export function fmtCpu(m: number) {
  if (m >= 1000) return (m % 1000 === 0 ? m / 1000 : (m / 1000).toFixed(2)) + " cores";
  return m + "m";
}

export function fmtMem(b: number) {
  if (b >= 1073741824) return (b / 1073741824).toFixed(b % 1073741824 === 0 ? 0 : 1) + " GiB";
  if (b >= 1048576) return Math.round(b / 1048576) + " MiB";
  return Math.round(b / 1024) + " KiB";
}

export function parseCpuRequest(raw: any): string | null {
  const s = String(raw == null ? "" : raw).trim() || "100m";
  if (!/^([0-9]+(\.[0-9]+)?)(m)?$/.test(s)) return null;
  return cpuMillis(s) > 0 ? s : null;
}

export function parseMemRequest(raw: any): string | null {
  const s = String(raw == null ? "" : raw).trim() || "128Mi";
  if (!/^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti|K|M|G|T)?$/.test(s)) return null;
  return memBytes(s) > 0 ? s : null;
}

export const IMAGES: Record<string, { id: string; label: string; desc: string; port: number; crashAfter?: number; custom?: boolean; wasi?: boolean }> = {
  "hello-node": { id: "hello-node", label: "hello-node", desc: "HTML welcome page with /health", port: 3000 },
  "api-node": { id: "api-node", label: "api-node", desc: "JSON API: /items, /health, /call", port: 3000 },
  "static-site": { id: "static-site", label: "static-site", desc: "Static marketing page, serves mounted volumes", port: 3000 },
  "echo-server": { id: "echo-server", label: "echo-server", desc: "Echoes method, path and headers", port: 3000 },
  worker: { id: "worker", label: "worker", desc: "Background loop, no listening port", port: 0 },
  "crashloop-demo": { id: "crashloop-demo", label: "crashloop-demo", desc: "Exits after 18s to demo restarts", port: 3000, crashAfter: 18000 },
  "fingerprint-daemon": { id: "fingerprint-daemon", label: "fingerprint-daemon", desc: "Goodix MOC fingerprint daemon · signed WASI Preview 1 module (WebUSB bridge)", port: 0, wasi: true },
  custom: { id: "custom", label: "custom", desc: "Your own server.js source", port: 3000, custom: true },
};

export const imageOf = (dep: any) => IMAGES[dep.image] || IMAGES["hello-node"];
export const imageRef = (dep: any) => "lens/" + dep.image + ":latest";

export const envOf = (dep: any) =>
  Object.assign(
    {
      POD_NAME: dep.name,
      NAMESPACE: dep.ns,
      DEPLOYMENT: dep.name,
      IMAGE: dep.image,
      PORT: String(dep.port),
      MESH_URL: "http://mesh:7070",
    },
    dep.env || {},
  );

export const STATUS_META: Record<string, { dot: string; text: string; bg: string; ring: string }> = {
  Running: { dot: "bg-emerald-400", text: "text-emerald-300", bg: "bg-emerald-500/10", ring: "ring-emerald-500/25" },
  Pending: { dot: "bg-amber-400", text: "text-amber-300", bg: "bg-amber-500/10", ring: "ring-amber-500/25" },
  Terminating: { dot: "bg-zinc-400", text: "text-zinc-300", bg: "bg-zinc-500/10", ring: "ring-zinc-500/25" },
  CrashLoopBackOff: { dot: "bg-red-400", text: "text-red-300", bg: "bg-red-500/10", ring: "ring-red-500/25" },
  Succeeded: { dot: "bg-sky-400", text: "text-sky-300", bg: "bg-sky-500/10", ring: "ring-sky-500/25" },
};

export const SAMPLE_CODE =
  "const http = require('http');\nconst port = Number(process.env.PORT || 3000);\n\nhttp.createServer((req, res) => {\n  res.writeHead(200, { 'content-type': 'text/plain' });\n  res.end('hello from ' + process.env.POD_NAME + '\\n');\n}).listen(port, () => console.log('listening on ' + port));\n";
