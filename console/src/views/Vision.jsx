import { For, Show, createMemo, createSignal, createEffect, onMount, onCleanup } from "solid-js";
import { Portal, Dynamic } from "solid-js/web";
import { S, volRev } from "@/lib/store";
import {
    visionGraph,
    buildVisionTimeline,
    runVisionPrompt,
    visionHeads,
    pushVisionHead,
    toggleVisionHead,
    dismissVisionHead,
    closeVisionHeads,
} from "@/lib/vision";
import {
    fetchVisionOverview,
    fetchVisionGlobe,
    fetchVisionTimeline,
    fetchVisionGraph,
    fetchVisionPlaces,
    layoutMongoGraph,
    projectGeo,
    projectUnit,
    greatCircle,
    shortLonDelta,
    layerColor,
    layerLabel,
    timelineLabel,
    formatFull,
    formatNumber,
    VISION_LAYERS,
} from "@/lib/mongo-vision";
import { chatTitle, lastMessageFor, messagePreview, openChatWithDevice } from "@/lib/chat";
import { openChat, openDeployment, openVolume, openPreview, openTerminal, openInvite, revealNode, go } from "@/lib/ui";
import { copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import {
    Activity, ArrowUpRight, Bot, Box, CircleAlert, Copy, Crosshair, Database, Eye, GitBranch, HardDrive,
    Layers, MessageSquare, Network, Package, QrCode, Route, Send, Server, Smartphone, Sparkles, Terminal,
    Wallet, X, Coins, Radio, Droplets, Orbit, Globe, Play, Pause, LocateFixed, MapPin, MessageCircle, ChevronUp,
    Palette, SlidersHorizontal, CornerDownLeft, Check, ChevronDown, History, Command, RefreshCw,
} from "lucide-solid";

const KIND_ICON = {
    mesh: Network,
    self: Smartphone,
    device: Smartphone,
    agent: Bot,
    wallet: Wallet,
    storage: Database,
    node: Server,
    deployment: Layers,
    pod: Box,
    service: Route,
    volume: HardDrive,
    git: GitBranch,
    package: Package,
};
const KIND_COLOR = {
    mesh: "#7dd3fc",
    self: "#86efac",
    device: "#5eead4",
    agent: "#c4b5fd",
    wallet: "#fcd34d",
    storage: "#93c5fd",
    node: "#7dd3fc",
    deployment: "#a5b4fc",
    pod: "#6ee7b7",
    service: "#67e8f9",
    volume: "#f9a8d4",
    git: "#fdba74",
    package: "#d8b4fe",
};
const TONE_COLOR = {
    cyan: "#22d3ee",
    blue: "#60a5fa",
    emerald: "#34d399",
    amber: "#fbbf24",
    rose: "#fb7185",
    violet: "#a78bfa",
    sky: "#38bdf8",
    zinc: "#94a3b8",
};
const EDGE_COLOR = {
    traffic: "#7dd3fc",
    token: "#fcd34d",
    control: "#93c5fd",
    schedule: "#c4b5fd",
    mount: "#f9a8d4",
};
const TL_META = {
    event: { icon: Activity, color: "#34d399", label: "Event" },
    "event-warn": { icon: CircleAlert, color: "#fbbf24", label: "Warning" },
    token: { icon: Coins, color: "#fbbf24", label: "Token" },
    packet: { icon: Radio, color: "#22d3ee", label: "Packet" },
    sync: { icon: Database, color: "#60a5fa", label: "Sync" },
    chat: { icon: MessageSquare, color: "#a78bfa", label: "Chat" },
};
const TL_FILTERS = [
    { id: "all", label: "All" },
    { id: "packet", label: "Packets" },
    { id: "token", label: "Tokens" },
    { id: "event", label: "Events" },
];
const safeId = (id) => String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_");

const AMBIENT_WAVES = [
    { a: "M-80 316 C 120 236 258 420 434 348 C 612 274 788 398 1080 302", b: "M-80 346 C 150 444 306 270 498 360 C 692 450 850 294 1080 350", c: "M-80 326 C 132 286 280 452 470 334 C 650 222 810 380 1080 318", dur: "19s", width: 1.0, opacity: 0.34 },
    { a: "M-80 374 C 160 306 310 464 512 384 C 720 300 884 430 1080 356", b: "M-80 398 C 176 468 330 332 520 396 C 716 464 902 332 1080 402", c: "M-80 360 C 146 398 292 292 486 378 C 676 466 846 346 1080 380", dur: "24s", width: 0.85, opacity: 0.24 },
    { a: "M-80 208 C 188 150 360 264 580 214 C 782 168 920 236 1080 194", b: "M-80 224 C 196 278 380 170 566 232 C 758 296 900 178 1080 228", c: "M-80 214 C 172 190 354 244 566 200 C 764 158 928 264 1080 214", dur: "27s", width: 0.75, opacity: 0.2 },
    { a: "M-80 500 C 160 454 332 548 520 500 C 720 450 892 530 1080 482", b: "M-80 514 C 180 554 350 468 534 512 C 728 560 904 492 1080 508", c: "M-80 506 C 166 486 342 532 526 494 C 714 456 896 548 1080 500", dur: "22s", width: 0.8, opacity: 0.2 },
];
const GLOBE_WAVE_BANDS = [
    { y: -0.44, amp: 0.09, tilt: 0.04, dur: "13s", opacity: 0.11 },
    { y: -0.12, amp: 0.11, tilt: -0.05, dur: "17s", opacity: 0.09 },
    { y: 0.22, amp: 0.1, tilt: 0.05, dur: "15s", opacity: 0.1 },
    { y: 0.48, amp: 0.075, tilt: -0.03, dur: "21s", opacity: 0.08 },
];
const COMMAND_HINTS = [
    { cmd: "show places", label: "Places layer · world places & coordinates", hint: "data", icon: MapPin },
    { cmd: "show network", label: "Network layer · IPv4 services by region", hint: "data", icon: Network },
    { cmd: "show google", label: "Google timeline · mail, photos, drive", hint: "data", icon: Activity },
    { cmd: "graph view", label: "Real relationship graph of active layer", hint: "view", icon: GitBranch },
    { cmd: "orbital timeline", label: "Radial orbital event timeline", hint: "view", icon: Orbit },
    { cmd: "fluid on", label: "Toggle interactive fluid background", hint: "canvas", icon: Droplets },
    { cmd: "fly to Tokyo", label: "Fly globe to a real place", hint: "search", icon: LocateFixed },
    { cmd: "new deployment", label: "Create deployment", hint: "create", icon: Layers },
    { cmd: "new service", label: "Expose a service", hint: "create", icon: Network },
    { cmd: "apply yaml", label: "Apply YAML manifest", hint: "create", icon: Layers },
    { cmd: "kubectl get pods -A", label: "Run kubectl get pods -A", hint: "terminal", icon: Terminal },
    { cmd: "show packets", label: "Focus packet + sync layer", hint: "layer", icon: Radio },
    { cmd: "show tokens", label: "Focus token movement layer", hint: "layer", icon: Coins },
    { cmd: "pause traffic", label: "Pause canvas motion", hint: "canvas", icon: Activity },
    { cmd: "recenter globe", label: "Recenter viewport", hint: "canvas", icon: Crosshair },
    { cmd: "assistant wall", label: "Open the assistant wall", hint: "view", icon: MessageCircle },
    { cmd: "invite device", label: "Invite or join a device", hint: "mesh", icon: QrCode },
    { cmd: "open wallet", label: "Open Wallet", hint: "navigate", icon: Wallet },
    { cmd: "open git", label: "Open Git state", hint: "navigate", icon: GitBranch },
    { cmd: "open settings", label: "Open Settings", hint: "navigate", icon: Sparkles },
];
const GEO_LAYERS = [
    { id: "places", label: "Places", color: "#67e8f9", hint: "World places with coordinates and trails" },
    { id: "network", label: "Network", color: "#fcd34d", hint: "IPv4 services by region · registry · country" },
    { id: "events", label: "Events", color: "#86efac", hint: "Coordinate events and shell event log" },
];
const TIMELINE_LAYERS = [
    { id: "places", label: "Places" },
    { id: "network", label: "Network" },
    { id: "events", label: "Events" },
    { id: "google", label: "Google" },
    { id: "chats", label: "Chats" },
    { id: "orders", label: "Orders" },
    { id: "repos", label: "Repos" },
    { id: "orbit", label: "Orbit" },
];
const MODE_TABS = [
    { id: "globe", label: "Globe", icon: Globe, symbol: "◉" },
    { id: "graph", label: "Graph", icon: GitBranch, symbol: "⌘" },
    { id: "orbit", label: "Orbit", icon: Orbit, symbol: "◎" },
];
const MODE_META = {
    globe: { label: "Globe", symbol: "◉", icon: Globe, hint: "drag to rotate · scroll to zoom · click a point" },
    graph: { label: "Graph", symbol: "⌘", icon: GitBranch, hint: "real relationships · drag to pan · scroll to zoom" },
    orbit: { label: "Orbit", symbol: "◎", icon: Orbit, hint: "radial timeline · drag the ring · open a node" },
    wall: { label: "Wall", symbol: "▦", icon: MessageCircle, hint: "assistant wall · focus hand-off" },
};
const HINT_SYMBOLS = {
    data: "◈", view: "◇", canvas: "≈", search: "⌖", create: "+", terminal: ">_", layer: "▤", mesh: "⌁", navigate: "↗", place: "◉", send: "↵",
};
const ACCENTS = [
    { id: "cyan", label: "Cyan", color: "#22d3ee", soft: "#a5f3fc" },
    { id: "violet", label: "Violet", color: "#8b5cf6", soft: "#ddd6fe" },
    { id: "pink", label: "Pink", color: "#ec4899", soft: "#fbcfe8" },
    { id: "amber", label: "Amber", color: "#f59e0b", soft: "#fde68a" },
    { id: "emerald", label: "Emerald", color: "#10b981", soft: "#a7f3d0" },
];
const ACCENT_BY_ID = new Map(ACCENTS.map((a) => [a.id, a]));
function readUiPref(key, fallback) {
    try {
        if (typeof localStorage === "undefined")
            return fallback;
        const val = localStorage.getItem(key);
        return val == null ? fallback : val;
    }
    catch {
        return fallback;
    }
}
function storeUiPref(key, value) {
    try {
        if (typeof localStorage !== "undefined")
            localStorage.setItem(key, String(value));
    }
    catch { /* storage unavailable */ }
}
const clampNum = (n, a, b) => Math.max(a, Math.min(b, n));
const wrapLon = (lon) => ((lon + 540) % 360) - 180;
function readFluidPref() {
    try {
        return typeof localStorage !== "undefined" && localStorage.getItem("vision.fluid") === "1";
    }
    catch {
        return false;
    }
}
function storeFluidPref(on) {
    try {
        if (typeof localStorage !== "undefined")
            localStorage.setItem("vision.fluid", on ? "1" : "0");
    }
    catch { /* storage unavailable */ }
}
const PARTICLE_WAVE_BANDS = [
    { y: 0.25, amp: 0.08, freq: 1.15, speed: 0.027, bend: 0.24, phase: 0.7, color: [148, 163, 184], count: 70, alpha: 0.26, size: 0.78 },
    { y: 0.37, amp: 0.105, freq: 0.92, speed: -0.022, bend: -0.2, phase: 2.1, color: [125, 211, 252], count: 110, alpha: 0.46, size: 0.98 },
    { y: 0.46, amp: 0.13, freq: 0.78, speed: 0.018, bend: 0.17, phase: 4.2, color: [167, 139, 250], count: 96, alpha: 0.36, size: 0.9 },
    { y: 0.56, amp: 0.1, freq: 1.28, speed: -0.025, bend: -0.22, phase: 1.3, color: [103, 232, 249], count: 92, alpha: 0.34, size: 0.86 },
    { y: 0.66, amp: 0.08, freq: 1.02, speed: 0.021, bend: 0.2, phase: 3.4, color: [125, 211, 252], count: 76, alpha: 0.28, size: 0.82 },
    { y: 0.77, amp: 0.065, freq: 1.35, speed: -0.017, bend: -0.15, phase: 5.1, color: [148, 163, 184], count: 60, alpha: 0.22, size: 0.74 },
];
const frac = (n) => n - Math.floor(n);
const prng = (a, b) => frac(Math.sin(a * 12.9898 + b * 78.233) * 43758.5453);
function ParticleWaves(props) {
    let canvas;
    onMount(() => {
        if (!canvas)
            return;
        const ctx = canvas.getContext("2d");
        if (!ctx)
            return;
        const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        let w = 1;
        let h = 1;
        let dpr = 1;
        const bands = PARTICLE_WAVE_BANDS.map((b, bi) => ({
            ...b,
            particles: Array.from({ length: b.count }, (_, i) => ({
                u: (i + prng(i + 1, bi + 1) * 0.8) / b.count,
                jitter: (prng(i + 41, bi + 7) - 0.5) * b.amp * 0.85,
                size: b.size * (0.65 + prng(i + 71, bi + 3) * 0.75),
                phase: prng(i + 101, bi + 5) * Math.PI * 2,
                bright: prng(i + 131, bi + 2) > 0.84,
            })),
        }));
        function resize() {
            const rect = canvas.getBoundingClientRect();
            w = Math.max(320, Math.round(rect.width || window.innerWidth));
            h = Math.max(360, Math.round(rect.height || window.innerHeight));
            dpr = Math.min(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
        function render(t) {
            ctx.clearRect(0, 0, w, h);
            ctx.globalCompositeOperation = "lighter";
            const span = w + 140;
            for (const b of bands) {
                const [r, g, bl] = b.color;
                for (const p of b.particles) {
                    let u = (p.u + t * b.speed) % 1;
                    if (u < 0)
                        u += 1;
                    const env = Math.sin(Math.PI * u);
                    if (env < 0.025)
                        continue;
                    const x = u * span - 70;
                    const wave = Math.sin(u * Math.PI * 2 * b.freq + b.phase + t * b.bend) * b.amp
                        + Math.sin(u * Math.PI * 2 * b.freq * 0.52 - t * b.bend * 0.62 + b.phase * 1.4) * b.amp * 0.34;
                    const y = (b.y + wave + p.jitter) * h;
                    const twinkle = 0.72 + 0.28 * Math.sin(t * 1.35 + p.phase);
                    const alpha = b.alpha * env * twinkle * (p.bright ? 1.55 : 1);
                    const size = p.size * (p.bright ? 1.45 : 1) * (w < 640 ? 0.82 : 1);
                    ctx.fillStyle = `rgba(${r},${g},${bl},${alpha * 0.14})`;
                    ctx.beginPath();
                    ctx.arc(x, y, size * 3.2, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.fillStyle = `rgba(${r},${g},${bl},${Math.min(0.85, alpha)})`;
                    ctx.beginPath();
                    ctx.arc(x, y, size, 0, Math.PI * 2);
                    ctx.fill();
                }
            }
            ctx.globalCompositeOperation = "source-over";
        }
        resize();
        render(0);
        let raf = 0;
        let time = 0;
        let last = performance.now();
        const tick = (now) => {
            const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
            last = now;
            const active = typeof props.active === "function" ? props.active() !== false : props.active !== false;
            if (!reduced && active)
                time += dt;
            render(time);
            raf = requestAnimationFrame(tick);
        };
        if (!reduced)
            raf = requestAnimationFrame(tick);
        const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { resize(); render(time); }) : null;
        ro?.observe(canvas);
        window.addEventListener("resize", resize);
        onCleanup(() => {
            cancelAnimationFrame(raf);
            ro?.disconnect();
            window.removeEventListener("resize", resize);
        });
    });
    return <canvas ref={canvas} class="vision-particle-waves pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />;
}

/* Toggleable WebGL fluid background. Rendered only while the user has it on. */
function FluidBackground(props) {
    let canvas;
    onMount(() => {
        if (!canvas)
            return;
        const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false });
        if (!gl || !gl.getExtension("EXT_color_buffer_float"))
            return;
        const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosition;
out vec2 vUv; out vec2 vL; out vec2 vR; out vec2 vT; out vec2 vB;
uniform vec2 texelSize;
void main() {
    vUv = aPosition * 0.5 + 0.5;
    vL = vUv - vec2(texelSize.x, 0.0);
    vR = vUv + vec2(texelSize.x, 0.0);
    vT = vUv + vec2(0.0, texelSize.y);
    vB = vUv - vec2(0.0, texelSize.y);
    gl_Position = vec4(aPosition, 0.0, 1.0);
}`;
        const frag = (body) => `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
out vec4 fragColor;
${body}`;
        function compile(type, source) {
            const sh = gl.createShader(type);
            gl.shaderSource(sh, source);
            gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
                console.warn("[vision-fluid]", gl.getShaderInfoLog(sh));
                return null;
            }
            return sh;
        }
        function program(body) {
            const vs = compile(gl.VERTEX_SHADER, VERT);
            const fs = compile(gl.FRAGMENT_SHADER, frag(body));
            if (!vs || !fs)
                return null;
            const prog = gl.createProgram();
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                console.warn("[vision-fluid]", gl.getProgramInfoLog(prog));
                return null;
            }
            const u = {};
            const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
            for (let i = 0; i < count; i++) {
                const info = gl.getActiveUniform(prog, i);
                u[info.name] = gl.getUniformLocation(prog, info.name);
            }
            return { p: prog, u };
        }
        const copyP = program(`uniform sampler2D uTexture; uniform float uScale;
void main() { fragColor = uScale * texture(uTexture, vUv); }`);
        const splatP = program(`uniform sampler2D uTarget; uniform float uAspect; uniform vec3 uColor; uniform vec2 uPoint; uniform float uRadius;
void main() {
    vec2 p = vUv - uPoint;
    p.x *= uAspect;
    vec3 base = texture(uTarget, vUv).xyz;
    fragColor = vec4(base + exp(-dot(p, p) / uRadius) * uColor, 1.0);
}`);
        const advP = program(`uniform sampler2D uVelocity; uniform sampler2D uSource; uniform float uDt; uniform float uDissipation;
void main() {
    vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy;
    vec4 result = texture(uSource, coord);
    fragColor = result / (1.0 + uDissipation * uDt);
}`);
        const divP = program(`uniform sampler2D uVelocity;
void main() {
    float L = texture(uVelocity, vL).x;
    float R = texture(uVelocity, vR).x;
    float T = texture(uVelocity, vT).y;
    float B = texture(uVelocity, vB).y;
    float div = 0.5 * (R - L + T - B);
    fragColor = vec4(div, 0.0, 0.0, 1.0);
}`);
        const curlP = program(`uniform sampler2D uVelocity;
void main() {
    float L = texture(uVelocity, vL).y;
    float R = texture(uVelocity, vR).y;
    float T = texture(uVelocity, vT).x;
    float B = texture(uVelocity, vB).x;
    fragColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
}`);
        const vortP = program(`uniform sampler2D uVelocity; uniform sampler2D uCurl; uniform float uCurlStrength; uniform float uDt;
void main() {
    float L = texture(uCurl, vL).x;
    float R = texture(uCurl, vR).x;
    float T = texture(uCurl, vT).x;
    float B = texture(uCurl, vB).x;
    float C = texture(uCurl, vUv).x;
    vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
    force /= length(force) + 0.0001;
    force *= uCurlStrength * C;
    force.y *= -1.0;
    vec2 vel = texture(uVelocity, vUv).xy + force * uDt;
    fragColor = vec4(clamp(vel, -4.0, 4.0), 0.0, 1.0);
}`);
        const pressP = program(`uniform sampler2D uPressure; uniform sampler2D uDivergence;
void main() {
    float L = texture(uPressure, vL).x;
    float R = texture(uPressure, vR).x;
    float T = texture(uPressure, vT).x;
    float B = texture(uPressure, vB).x;
    float divergence = texture(uDivergence, vUv).x;
    float pressure = (L + R + B + T - divergence) * 0.25;
    fragColor = vec4(pressure, 0.0, 0.0, 1.0);
}`);
        const gradP = program(`uniform sampler2D uPressure; uniform sampler2D uVelocity;
void main() {
    float L = texture(uPressure, vL).x;
    float R = texture(uPressure, vR).x;
    float T = texture(uPressure, vT).x;
    float B = texture(uPressure, vB).x;
    vec2 vel = texture(uVelocity, vUv).xy - 0.5 * vec2(R - L, T - B);
    fragColor = vec4(vel, 0.0, 1.0);
}`);
        const displayP = program(`uniform sampler2D uTexture;
void main() {
    vec3 c = texture(uTexture, vUv).rgb;
    c = c / (1.0 + c * 0.32);
    fragColor = vec4(c, 1.0);
}`);
        if (!copyP || !splatP || !advP || !divP || !curlP || !vortP || !pressP || !gradP || !displayP)
            return;
        const quad = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        function makeFBO(w, h) {
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            gl.viewport(0, 0, w, h);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            return { tex, fbo, w, h, texel: [1 / w, 1 / h] };
        }
        function makeDouble(w, h) {
            const a = makeFBO(w, h);
            const b = makeFBO(w, h);
            return {
                read: a, write: b, texel: [1 / w, 1 / h],
                swap() { const t = this.read; this.read = this.write; this.write = t; },
            };
        }
        function setUniforms(prog, values) {
            for (const k in values) {
                const loc = prog.u[k];
                if (loc == null)
                    continue;
                const v = values[k];
                if (typeof v === "number")
                    gl.uniform1f(loc, v);
                else if (v.length === 2)
                    gl.uniform2f(loc, v[0], v[1]);
                else if (v.length === 3)
                    gl.uniform3f(loc, v[0], v[1], v[2]);
            }
        }
        function draw(prog, target, textures, values) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
            gl.viewport(0, 0, target ? target.w : canvas.width, target ? target.h : canvas.height);
            gl.useProgram(prog.p);
            let unit = 0;
            for (const k in textures) {
                const loc = prog.u[k];
                if (loc == null)
                    continue;
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, textures[k]);
                gl.uniform1i(loc, unit);
                unit++;
            }
            setUniforms(prog, values);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        let vel, dye, pressure, divFbo, curlFbo;
        function initSim() {
            const rect = canvas.getBoundingClientRect();
            const w = Math.max(320, Math.round(rect.width || window.innerWidth));
            const h = Math.max(360, Math.round(rect.height || window.innerHeight));
            const dpr = Math.min(1.5, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            const vw = Math.max(64, Math.min(168, Math.round(w / 9)));
            const vh = Math.max(48, Math.round(vw * h / w));
            const dw = Math.max(160, Math.min(680, Math.round(w * 0.52)));
            const dh = Math.max(140, Math.round(dw * h / w));
            vel = makeDouble(vw, vh);
            dye = makeDouble(dw, dh);
            pressure = makeDouble(vw, vh);
            divFbo = makeFBO(vw, vh);
            curlFbo = makeFBO(vw, vh);
            pending.length = 0;
        }
        const pending = [];
        const palettes = [[0.26, 0.72, 0.96], [0.56, 0.4, 0.98], [0.95, 0.48, 0.74]];
        let paletteIdx = 0;
        function queueSplat(x, y, dx, dy, strength, palette = 0) {
            pending.push({ x, y, dx, dy, strength, palette });
            if (pending.length > 28)
                pending.shift();
        }
        function applySplat(s) {
            const aspect = canvas.width / Math.max(1, canvas.height);
            draw(splatP, vel.write, { uTarget: vel.read.tex }, {
                uPoint: [s.x, s.y], uAspect: aspect, uColor: [s.dx, s.dy, 0], uRadius: 0.0016, texelSize: vel.texel,
            });
            vel.swap();
            const col = palettes[s.palette % palettes.length];
            const k = s.strength;
            draw(splatP, dye.write, { uTarget: dye.read.tex }, {
                uPoint: [s.x, s.y], uAspect: aspect, uColor: [col[0] * k, col[1] * k, col[2] * k], uRadius: 0.0024, texelSize: dye.texel,
            });
            dye.swap();
        }
        let lastPointer = null;
        function pointerMove(e) {
            const rect = canvas.getBoundingClientRect();
            if (lastPointer == null || lastPointer.id !== e.pointerId) {
                lastPointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
                return;
            }
            const mx = e.clientX - lastPointer.x;
            const my = e.clientY - lastPointer.y;
            lastPointer.x = e.clientX;
            lastPointer.y = e.clientY;
            if (Math.abs(mx) + Math.abs(my) < 1.4)
                return;
            const u = (e.clientX - rect.left) / Math.max(1, rect.width);
            const v = 1 - (e.clientY - rect.top) / Math.max(1, rect.height);
            const speed = Math.min(1.4, Math.hypot(mx, my) / 34);
            queueSplat(u, v, (mx / Math.max(1, rect.width)) * 22, -(my / Math.max(1, rect.height)) * 22, 0.35 + speed * 0.55, paletteIdx);
        }
        function pointerDown(e) {
            const rect = canvas.getBoundingClientRect();
            const u = (e.clientX - rect.left) / Math.max(1, rect.width);
            const v = 1 - (e.clientY - rect.top) / Math.max(1, rect.height);
            const t = performance.now() * 0.001;
            queueSplat(u, v, Math.cos(t * 2.1) * 0.7, Math.sin(t * 1.7) * 0.6, 1.25, paletteIdx);
        }
        initSim();
        window.addEventListener("pointermove", pointerMove, { passive: true });
        window.addEventListener("pointerdown", pointerDown, { passive: true });
        window.addEventListener("resize", initSim);
        let raf = 0;
        let last = performance.now();
        let lastAuto = last;
        function frame(now) {
            const dt = Math.min(0.016, Math.max(0.001, (now - last) / 1000));
            last = now;
            const paused = props.active?.() === false;
            if (!paused) {
                if (!reduced && now - lastAuto > 2100) {
                    lastAuto = now;
                    paletteIdx = (paletteIdx + 1) % palettes.length;
                    const t = now * 0.001;
                    queueSplat(0.5 + Math.sin(t * 0.43) * 0.33, 0.52 + Math.cos(t * 0.31) * 0.26, Math.cos(t * 0.7) * 0.55, Math.sin(t * 0.9) * 0.45, 0.9, paletteIdx);
                }
                while (pending.length)
                    applySplat(pending.shift());
                draw(curlP, curlFbo, { uVelocity: vel.read.tex }, { texelSize: vel.texel });
                draw(vortP, vel.write, { uVelocity: vel.read.tex, uCurl: curlFbo.tex }, { texelSize: vel.texel, uCurlStrength: 26, uDt: dt });
                vel.swap();
                draw(divP, divFbo, { uVelocity: vel.read.tex }, { texelSize: vel.texel });
                draw(copyP, pressure.write, { uTexture: pressure.read.tex }, { uScale: 0.8, texelSize: pressure.texel });
                pressure.swap();
                for (let i = 0; i < 12; i++) {
                    draw(pressP, pressure.write, { uPressure: pressure.read.tex, uDivergence: divFbo.tex }, { texelSize: pressure.texel });
                    pressure.swap();
                }
                draw(gradP, vel.write, { uPressure: pressure.read.tex, uVelocity: vel.read.tex }, { texelSize: vel.texel });
                vel.swap();
                draw(advP, vel.write, { uVelocity: vel.read.tex, uSource: vel.read.tex }, { uDt: dt, uDissipation: 0.75, texelSize: vel.texel });
                vel.swap();
                draw(advP, dye.write, { uVelocity: vel.read.tex, uSource: dye.read.tex }, { uDt: dt, uDissipation: 0.55, texelSize: dye.texel });
                dye.swap();
            }
            draw(displayP, null, { uTexture: dye.read.tex }, {});
            raf = requestAnimationFrame(frame);
        }
        raf = requestAnimationFrame(frame);
        onCleanup(() => {
            cancelAnimationFrame(raf);
            window.removeEventListener("pointermove", pointerMove);
            window.removeEventListener("pointerdown", pointerDown);
            window.removeEventListener("resize", initSim);
        });
    });
    return <canvas ref={canvas} class="vision-fluid-canvas pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />;
}

/* Radial orbital timeline — adapted from the orbital timeline interaction. */
function OrbitalTimeline(props) {
    const [angle, setAngle] = createSignal(0);
    const [auto, setAuto] = createSignal(true);
    const [expandedId, setExpandedId] = createSignal(null);
    const [dims, setDims] = createSignal({ w: 900, h: 640 });
    let box;
    let raf = 0;
    let ro;
    let last = 0;
    const items = () => (props.items?.() || []).slice(-16);
    const activeItem = () => items().find((x) => x.id === expandedId()) || null;
    const radius = () => {
        const { w, h } = dims();
        return Math.max(104, Math.min(216, Math.min(w * 0.3, h * 0.3)));
    };
    onMount(() => {
        const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (reduced)
            setAuto(false);
        const measure = () => {
            if (!box)
                return;
            const r = box.getBoundingClientRect();
            setDims({ w: Math.max(320, r.width), h: Math.max(360, r.height) });
        };
        measure();
        ro = new ResizeObserver(measure);
        if (box)
            ro.observe(box);
        if (!reduced) {
            const tick = (now) => {
                const dt = Math.min(0.05, (now - last) / 1000);
                last = now;
                if (auto() && !expandedId())
                    setAngle((a) => (a + dt * 8.5) % 360);
                raf = requestAnimationFrame(tick);
            };
            raf = requestAnimationFrame(tick);
        }
        onCleanup(() => {
            cancelAnimationFrame(raf);
            ro?.disconnect();
        });
    });
    function rotateTo(id) {
        const list = items();
        const n = list.length;
        const i = list.findIndex((x) => x.id === id);
        if (i < 0 || !n)
            return;
        setAngle(-90 - (i / n) * 360);
    }
    function openItem(item) {
        if (expandedId() === item.id) {
            setExpandedId(null);
            setAuto(true);
            return;
        }
        setExpandedId(item.id);
        setAuto(false);
        rotateTo(item.id);
    }
    function relatedTo(item) {
        const list = items().filter((x) => x.id !== item.id);
        const same = list.filter((x) => x.layer === item.layer && x.kind === item.kind);
        const pool = same.length ? same : list.filter((x) => x.layer === item.layer);
        return pool.slice(0, 4);
    }
    function energyOf(item) {
        if (Number.isFinite(Number(item?.energy)))
            return clampNum(Math.round(Number(item.energy)), 0, 100);
        const list = items();
        const i = list.findIndex((x) => x.id === item.id);
        const n = Math.max(1, list.length);
        return Math.round(96 - (i / Math.max(1, n - 1)) * 54);
    }
    let drag = null;
    function orbitDown(e) {
        if (e.target.closest?.(".vision-orbital-card, .vision-orbital-node, button, a"))
            return;
        setAuto(false);
        drag = { x: e.clientX, moved: false };
    }
    function orbitMove(e) {
        if (!drag)
            return;
        const dx = e.clientX - drag.x;
        if (Math.abs(dx) > 1) {
            drag.moved = true;
            drag.x = e.clientX;
            setAngle((a) => (a + dx * 0.32) % 360);
        }
    }
    function orbitUp() {
        if (!drag)
            return;
        const moved = drag.moved;
        drag = null;
        if (!moved && !expandedId())
            setAuto(true);
    }
    return (
        <div ref={box} class="vision-orbital absolute inset-0 z-10 select-none" onPointerDown={orbitDown} onPointerMove={orbitMove} onPointerUp={orbitUp} onPointerCancel={orbitUp}>
            <div class="vision-orbital-top pointer-events-auto">
                <span class="vision-orbital-title"><Orbit class="size-3" /> Orbital timeline <span class="text-muted-foreground/60">· {items().length} events</span></span>
                <button type="button" class="vision-filter-chip" aria-label={auto() ? "Pause orbital rotation" : "Resume orbital rotation"} aria-pressed={auto()} onClick={() => setAuto((v) => !v)}>
                    {auto() ? "Rotating" : "Paused"}
                </button>
            </div>
            <div class="vision-orbital-stage" style={{ top: dims().h < 520 ? "42%" : "45%" }}>
                <div class="vision-orbital-core" aria-hidden="true"><Sparkles class="size-4" /></div>
                <div class="vision-orbital-ring" style={{ width: radius() * 2 + "px", height: radius() * 1.64 + "px" }} aria-hidden="true" />
                <div class="vision-orbital-ring is-inner" style={{ width: radius() * 0.62 + "px", height: radius() * 0.52 + "px" }} aria-hidden="true" />
                <For each={items()}>
                    {(item, i) => {
                        const pos = () => {
                            const list = items();
                            const n = Math.max(1, list.length);
                            const rad = (((i() / n) * 360 + angle() - 90) * Math.PI) / 180;
                            const R = radius();
                            const depth = Math.sin(rad);
                            return {
                                x: Math.cos(rad) * R,
                                y: Math.sin(rad) * R * 0.82,
                                z: Math.round(18 + (depth + 1) * 16),
                                opacity: clampNum(0.44 + (depth + 1) * 0.28, 0.4, 1),
                                scale: 0.8 + (depth + 1) * 0.13,
                            };
                        };
                        const isOpen = () => expandedId() === item.id;
                        return (
                            <button
                                type="button"
                                class={"vision-orbital-node" + (isOpen() ? " is-open" : "")}
                                data-orbital-id={item.id}
                                style={{
                                    transform: `translate(-50%, -50%) translate(${pos().x}px, ${pos().y}px) scale(${pos().scale})`,
                                    opacity: pos().opacity,
                                    "z-index": pos().z,
                                    "--orb-layer": item.color || "#67e8f9",
                                }}
                                title={item.title}
                                aria-label={"Orbital event: " + item.title}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    openItem(item);
                                }}
                            >
                                <span class="vision-orbital-orb"><span class="vision-orbital-dot" /></span>
                                <span class="vision-orbital-label">{String(item.title || "Event").slice(0, 22)}</span>
                            </button>
                        );
                    }}
                </For>
            </div>
            <Show when={activeItem()}>
                {(item) => (
                    <div class="vision-orbital-card vision-glass">
                        <div class="flex items-center justify-between gap-2">
                            <span class="flex items-center gap-1.5 font-mono text-[9px] tracking-[0.15em] uppercase" style={{ color: item().color || "#67e8f9" }}>
                                <span class="size-1.5 rounded-full" style={{ background: item().color || "#67e8f9" }} />
                                {layerLabel(item().layer)} · {item().kind}
                            </span>
                            <button type="button" class="vision-icon-btn" aria-label="Close orbital details" onClick={() => { setExpandedId(null); setAuto(true); }}><X class="size-3" /></button>
                        </div>
                        <h3 class="mt-1.5 text-[13px] leading-snug font-medium text-foreground">{item().title}</h3>
                        <p class="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">{item().detail}</p>
                        <div class="mt-2 flex items-center justify-between font-mono text-[9px] text-muted-foreground/70">
                            <span>{item().time || timelineLabel(item().ts)}</span>
                            <span>{formatFull(item().ts)}</span>
                        </div>
                        <div class="mt-2.5">
                            <div class="mb-1 flex items-center justify-between font-mono text-[8.5px] tracking-[0.12em] text-muted-foreground/70 uppercase">
                                <span class="flex items-center gap-1"><Sparkles class="size-2.5" /> Signal energy</span>
                                <span>{energyOf(item())}%</span>
                            </div>
                            <div class="h-1 overflow-hidden rounded-full bg-white/10">
                                <div class="h-full rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-violet-400" style={{ width: energyOf(item()) + "%" }} />
                            </div>
                        </div>
                        <Show when={relatedTo(item()).length}>
                            <div class="mt-2.5 border-t border-white/10 pt-2">
                                <div class="mb-1.5 flex items-center gap-1 font-mono text-[8.5px] tracking-[0.12em] text-muted-foreground/70 uppercase">
                                    <Network class="size-2.5" /> Connected in layer
                                </div>
                                <div class="flex flex-wrap gap-1">
                                    <For each={relatedTo(item())}>
                                        {(rel) => (
                                            <button type="button" class="vision-orbital-related" onClick={(e) => { e.stopPropagation(); openItem(rel); }}>
                                                <span>{String(rel.title || "Event").slice(0, 18)}</span>
                                                <ArrowUpRight class="size-2.5" />
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </div>
                        </Show>
                        <div class="mt-2.5 flex items-center gap-1.5">
                            <button type="button" class="vision-filter-chip is-active flex-1 justify-center" onClick={() => props.onSelect?.(item(), true)}>
                                <Show when={Number.isFinite(Number(item().lon)) && Number.isFinite(Number(item().lat))} fallback="Focus in timeline">Fly to place</Show>
                            </button>
                            <button type="button" class="vision-filter-chip" onClick={() => { setExpandedId(null); setAuto(true); props.onClose?.(); }}>All layers</button>
                        </div>
                    </div>
                )}
            </Show>
        </div>
    );
}

/* Frosted-glass Assistant Wall — based on the Assistant Wall concept. */
function AssistantWall(props) {
    const cards = () => props.cards?.() || [];
    const [focus, setFocus] = createSignal(0);
    const [paused, setPaused] = createSignal(false);
    let raf = 0;
    let last = 0;
    let acc = 0;
    onMount(() => {
        const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const onKey = (e) => {
            if (e.key === "Escape")
                props.onClose?.();
        };
        window.addEventListener("keydown", onKey);
        if (!reduced) {
            const tick = (now) => {
                const dt = Math.min(0.05, (now - last) / 1000);
                last = now;
                if (!paused() && cards().length > 1) {
                    acc += dt;
                    if (acc > 3.1) {
                        acc = 0;
                        setFocus((f) => (f + 1) % cards().length);
                    }
                }
                raf = requestAnimationFrame(tick);
            };
            raf = requestAnimationFrame(tick);
        }
        onCleanup(() => {
            cancelAnimationFrame(raf);
            window.removeEventListener("keydown", onKey);
        });
    });
    const offsetOf = (i) => {
        const n = cards().length;
        if (!n)
            return 0;
        const half = Math.floor(n / 2);
        return ((i - focus() + n + half) % n) - half;
    };
    return (
        <Portal>
            <div class="vision-wall-layer" role="dialog" aria-modal="true" aria-label="Vision assistant wall" onPointerDown={(e) => {
                if (!e.target.closest?.(".vision-wall-card, button"))
                    props.onClose?.();
            }}>
                <div class="vision-wall-bloom" aria-hidden="true" />
                <div class="vision-wall-head">
                    <span class="vision-wall-kicker"><Sparkles class="size-3" /> Vision · assistant wall</span>
                    <span class="vision-wall-count">{cards().length} messages · click a card to bring it into focus</span>
                </div>
                <button type="button" class="vision-wall-close vision-icon-btn" aria-label="Close assistant wall" onClick={() => props.onClose?.()}><X class="size-4" /></button>
                <div class="vision-wall-stage" style={{ perspective: "1100px" }}>
                    <For each={cards()}>
                        {(card, i) => {
                            const off = () => offsetOf(i());
                            const active = () => off() === 0;
                            return (
                                <button
                                    type="button"
                                    class={"vision-wall-card" + (active() ? " is-active" : "")}
                                    aria-label={"Assistant message: " + card.title}
                                    style={{
                                        transform: `translate3d(0, ${off() * 114}px, ${-Math.abs(off()) * 96}px) rotateX(${Math.abs(off()) * 3.4}deg) scale(${1 - Math.min(0.28, Math.abs(off()) * 0.085)})`,
                                        opacity: 1 - Math.min(0.7, Math.abs(off()) * 0.2),
                                        filter: `blur(${Math.min(4, Math.abs(off()) * 0.95)}px)`,
                                        "z-index": 30 - Math.abs(off()),
                                        "--wall-accent": card.accent || (card.kind === "response" ? "#67e8f9" : "#f9a8d4"),
                                    }}
                                    onClick={() => {
                                        setFocus(i());
                                        setPaused(true);
                                    }}
                                >
                                    <span class="vision-wall-avatar" aria-hidden="true"><span /></span>
                                    <span class="vision-wall-body">
                                        <span class="vision-wall-meta">
                                            <span class="vision-wall-name">{card.title}</span>
                                            <span class="vision-wall-time">{card.time || timelineLabel(card.ts)}</span>
                                        </span>
                                        <span class="vision-wall-text">{card.text}</span>
                                        <Show when={card.detail}><span class="vision-wall-detail">{card.detail}</span></Show>
                                    </span>
                                    <Show when={active()}>
                                        <span class="vision-wall-chevron" aria-hidden="true"><ChevronUp class="size-3" /></span>
                                    </Show>
                                </button>
                            );
                        }}
                    </For>
                </div>
            </div>
        </Portal>
    );
}

function waveLine(g, y, amp, tilt, phase = 1) {
    const x0 = g.cx - g.r * 1.16;
    const x1 = g.cx + g.r * 1.16;
    const y0 = g.cy + y;
    const c1x = g.cx - g.r * 0.58;
    const c2x = g.cx - g.r * 0.12;
    const midX = g.cx + g.r * 0.24;
    const midY = y0 + tilt;
    const c3x = g.cx + g.r * 0.76;
    const f = (n) => n.toFixed(1);
    return `M ${f(x0)} ${f(y0)} C ${f(c1x)} ${f(y0 - amp * phase)}, ${f(c2x)} ${f(y0 + amp * phase)}, ${f(midX)} ${f(midY)} S ${f(c3x)} ${f(y0 - amp * phase)}, ${f(x1)} ${f(y0)}`;
}

function openVisionNode(node) {
    if (!node)
        return;
    if (node.deviceId) {
        const existing = (S.chats || []).find((c) => c.deviceId === node.deviceId);
        if (existing) {
            openChat(existing.id);
            return;
        }
        try {
            const chat = openChatWithDevice(node.deviceId);
            if (chat?.id)
                openChat(chat.id);
        }
        catch {
            go("devices");
        }
        return;
    }
    if (node.resourceKind && node.resourceId) {
        if (node.resourceKind === "deployment") {
            openDeployment(node.resourceId);
            return;
        }
        if (node.resourceKind === "node") {
            revealNode(node.resourceId);
            return;
        }
        if (node.resourceKind === "volume") {
            openVolume(node.resourceId);
            return;
        }
        openPreview(node.resourceKind, node.resourceId);
        return;
    }
    if (node.id === "hub:mesh")
        go("network");
    else if (node.id === "wallet")
        go("wallet");
    else if (node.id === "storage")
        go("volumes");
    else if (node.id === "git")
        go("git");
    else if (node.id === "cas")
        go("network");
    else if (node.id === "self")
        go("devices");
}

function chatForNode(node) {
    if (!node?.deviceId)
        return;
    const existing = (S.chats || []).find((c) => c.deviceId === node.deviceId);
    if (existing) {
        openChat(existing.id);
        return;
    }
    const chat = openChatWithDevice(node.deviceId);
    if (chat?.id)
        openChat(chat.id);
}

function RadialMenu(props) {
    const items = () => props.menu()?.items || [];
    const radius = () => (items().length <= 4 ? 68 : 78);
    return (
        <Portal>
            <div class="vision-menu-layer fixed inset-0 z-[95]" style={{ "--menu-x": props.menu().x + "px", "--menu-y": props.menu().y + "px" }} onPointerDown={(e) => {
                if (e.target === e.currentTarget)
                    props.onClose();
            }} onContextMenu={(e) => {
                e.preventDefault();
                props.onClose();
            }}>
                <div class="vision-radial" role="menu" aria-label={props.menu()?.label || "Context actions"} style={{ left: props.menu().x + "px", top: props.menu().y + "px" }}>
                    <div class="vision-radial-center" aria-hidden="true">
                        <span>{String(props.menu()?.center || "Vision").slice(0, 9)}</span>
                    </div>
                    <For each={items()}>
                        {(item, i) => {
                            const count = Math.max(1, items().length);
                            const angle = (-90 + (i() * 360) / count) * Math.PI / 180;
                            const R = radius();
                            return (
                                <button
                                    type="button"
                                    role="menuitem"
                                    class="vision-radial-item"
                                    title={item.label}
                                    aria-label={item.label}
                                    autofocus={i() === 0}
                                    style={{ left: Math.cos(angle) * R + "px", top: Math.sin(angle) * R + "px", "--radial-delay": i() * 24 + "ms" }}
                                    onClick={() => {
                                        props.onClose();
                                        item.run?.();
                                    }}
                                >
                                    <span class="vision-radial-circle">
                                        <Dynamic component={item.icon} class="size-4" />
                                    </span>
                                    <span class="vision-radial-label">{item.label}</span>
                                </button>
                            );
                        }}
                    </For>
                </div>
            </div>
        </Portal>
    );
}

export function VisionView() {
    const [size, setSize] = createSignal({ w: 1000, h: 600 });
    const [selectedNodeId, setSelectedNodeId] = createSignal(null);
    const [selectedEntryId, setSelectedEntryId] = createSignal(null);
    const [prompt, setPrompt] = createSignal("");
    const [promptFocused, setPromptFocused] = createSignal(false);
    const [showFlow, setShowFlow] = createSignal(true);
    const [kindFilter, setKindFilter] = createSignal("all");
    const [traceNodeId, setTraceNodeId] = createSignal(null);
    const [menu, setMenu] = createSignal(null);
    const [viewMode, setViewMode] = createSignal("globe");
    const [geoLayer, setGeoLayer] = createSignal("places");
    const [tlLayer, setTlLayer] = createSignal("places");
    const [graphLayer, setGraphLayer] = createSignal("places");
    const [mongo, setMongo] = createSignal({ status: "idle", overview: null, places: null, network: null, events: null, error: "" });
    const [mongoTimeline, setMongoTimeline] = createSignal({ loading: false, layer: "places", events: [], range: { min: 0, max: 0 }, total: 0, error: "" });
    const [mongoGraph, setMongoGraph] = createSignal({ loading: false, layer: "", nodes: [], edges: [], error: "" });
    const [selectedGeoId, setSelectedGeoId] = createSignal(null);
    const [focusedGeo, setFocusedGeo] = createSignal(null);
    const [selectedGraphNodeId, setSelectedGraphNodeId] = createSignal(null);
    const [globeView, setGlobeView] = createSignal({ lon0: 8, lat0: 14, zoom: 1 });
    const [graphView, setGraphView] = createSignal({ x: 0, y: 0, k: 1 });
    const [timelinePlaying, setTimelinePlaying] = createSignal(false);
    const [fluidOn, setFluidOn] = createSignal(readFluidPref());
    const [wallOpen, setWallOpen] = createSignal(false);
    const [hoverGeo, setHoverGeo] = createSignal(null);
    const [accent, setAccent] = createSignal(readUiPref("vision.accent", "cyan"));
    const [surfaceAlpha, setSurfaceAlpha] = createSignal(clampNum(Number(readUiPref("vision.opacity", readUiPref("vision.overlayOpacity", "0.72"))) || 0.72, 0.35, 1));
    const [appearanceOpen, setAppearanceOpen] = createSignal(false);
    const [suggestIndex, setSuggestIndex] = createSignal(0);
    const [suggestTouched, setSuggestTouched] = createSignal(false);
    const [suggestDismissed, setSuggestDismissed] = createSignal(false);
    const [placeSuggest, setPlaceSuggest] = createSignal([]);
    let rootEl;
    let composerRef;
    let placeTimer = 0;
    let graphWrap;
    let scrollEl;
    let promptEl;
    let timelineEl;
    let ro;
    let flyRaf = 0;
    let inertiaRaf = 0;
    let globeDrag = { active: false, pointerId: null, startX: 0, startY: 0, lon0: 0, lat0: 0, lastX: 0, lastY: 0, lastT: 0, vLon: 0, vLat: 0, moved: false };
    let graphPan = { active: false, pointerId: null, startX: 0, startY: 0, gx: 0, gy: 0, moved: false };
    let tlDrag = { active: false, startX: 0, startLeft: 0, moved: false };
    const requestedGeo = new Set();
    const graphCache = new Map();

    const graph = createMemo(() => {
        const s = size();
        volRev();
        return visionGraph(Math.max(320, s.w), Math.max(420, s.h));
    });
    const nodeMap = createMemo(() => new Map(graph().nodes.map((n) => [n.id, n])));
    const timeline = createMemo(() => buildVisionTimeline(90));
    const filteredTimeline = createMemo(() => {
        let list = timeline();
        const k = kindFilter();
        if (k === "packet")
            list = list.filter((e) => e.kind === "packet" || e.kind === "sync");
        else if (k === "token")
            list = list.filter((e) => e.kind === "token");
        else if (k === "event")
            list = list.filter((e) => e.kind === "event" || e.kind === "event-warn");
        const trace = traceNodeId();
        if (trace)
            list = list.filter((e) => e.nodeId === trace);
        return list;
    });
    const selectedEntry = createMemo(() => timeline().find((e) => e.id === selectedEntryId()) || null);
    const selectedNode = createMemo(() => {
        const id = selectedNodeId();
        return id ? nodeMap().get(id) || null : null;
    });
    const highlightedNodeId = () => selectedNodeId() || selectedEntry()?.nodeId || null;

    /* ------------------------------------------------------------
       Vision data layers, projections and derived views
       ------------------------------------------------------------ */
    const timelineMarks = createMemo(() => {
        if (tlLayer() === "system") {
            return filteredTimeline().map((e) => {
                const meta = TL_META[e.kind] || TL_META.event;
                return { ...e, time: e.time || timelineLabel(e.ts), color: meta.color, layer: "system" };
            });
        }
        const mt = mongoTimeline();
        if (mt.layer !== tlLayer())
            return [];
        return mt.events.slice().sort((a, b) => a.ts - b.ts).map((e) => ({
            ...e,
            time: timelineLabel(e.ts),
            color: e.color || layerColor(e.layer || tlLayer()),
            layer: e.layer || tlLayer(),
        }));
    });
    const selectedMongoEvent = createMemo(() => {
        const id = selectedEntryId();
        if (!id)
            return null;
        return timelineMarks().find((e) => e.id === id && e.layer !== "system") || null;
    });
    const geoPoints = createMemo(() => {
        const layer = geoLayer();
        const m = mongo();
        if (layer === "places" && m.places) {
            const pts = (m.places.points || []).map((p) => ({ ...p, kind: "place", layer: "places", color: layerColor("places"), label: p.name }));
            const extra = focusedGeo();
            if (extra && !pts.some((p) => p.id === extra.id))
                pts.push(extra);
            return pts;
        }
        if (layer === "network" && m.network) {
            const countries = (m.network.points || m.network.countries || []).map((p) => ({
                ...p,
                id: p.id || "cc:" + p.cc,
                name: p.country || p.name || p.cc,
                kind: "country",
                layer: "network",
                color: layerColor("network"),
                count: p.services || 1,
                services: p.services || 0,
                asns: p.asns || 0,
                avgRtt: p.avgRtt,
            }));
            const rirs = (m.network.rirs || []).map((r) => ({
                ...r,
                id: r.id,
                name: r.label || r.registry,
                kind: "rir",
                layer: "network",
                color: "#fbbf24",
                count: r.countries || 1,
                services: r.countries || 0,
                country: "RIR hub",
            }));
            return [...countries, ...rirs];
        }
        if (layer === "events" && m.events) {
            return (m.events.points || []).map((p) => ({ ...p, kind: "event-point", layer: "events", color: layerColor("events"), label: p.name, count: p.count || 1 }));
        }
        return [];
    });
    const geoArcs = createMemo(() => {
        if (geoLayer() !== "network")
            return [];
        const net = mongo().network;
        if (!net?.arcs?.length)
            return [];
        const byId = new Map();
        for (const c of net.countries || []) byId.set(c.id, { lon: c.lon, lat: c.lat });
        for (const r of net.rirs || []) byId.set(r.id, { lon: r.lon, lat: r.lat });
        return net.arcs.map((a) => ({ ...a, from: byId.get(a.from), to: byId.get(a.to) })).filter((a) => a.from && a.to);
    });
    const selectedGeo = createMemo(() => {
        const id = selectedGeoId();
        if (!id)
            return null;
        return geoPoints().find((p) => p.id === id) || (focusedGeo()?.id === id ? focusedGeo() : null);
    });
    const selectedGraphNode = createMemo(() => {
        const id = selectedGraphNodeId();
        if (!id)
            return null;
        return (mongoGraph().nodes || []).find((n) => n.id === id) || null;
    });

    /* Rotating, zoomable projection of the system graph onto the globe. */
    const projected = createMemo(() => {
        const g = graph();
        const view = globeView();
        const { cx, cy, r } = g.globe;
        const R = r * view.zoom;
        const nodes = g.nodes.map((n) => {
            const p = projectUnit(n.ux, n.uy, n.z, view, g.globe.lon0, g.globe.lat0, cx, cy, R);
            if (!p)
                return { ...n, hidden: true };
            return {
                ...n,
                x: p.x,
                y: p.y,
                z: p.z,
                hidden: false,
                opacity: clampNum((n.opacity ?? 1) * (0.5 + p.z * 0.6), 0.05, 1),
                zIndex: Math.round(10 + p.z * 20),
            };
        });
        const map = new Map(nodes.map((n) => [n.id, n]));
        const edges = g.edges.map((e, idx) => {
            const a = map.get(e.from);
            const b = map.get(e.to);
            if (!a || !b || a.hidden || b.hidden)
                return null;
            const mx = (a.x + b.x) / 2;
            const my = (a.y + b.y) / 2;
            let nx = mx - cx;
            let ny = my - cy;
            let nl = Math.hypot(nx, ny);
            if (nl < R * 0.16) {
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const cl = Math.hypot(dx, dy) || 1;
                nx = -dy / cl;
                ny = dx / cl;
                if (idx % 2) {
                    nx = -nx;
                    ny = -ny;
                }
                nl = 1;
            }
            else {
                nx /= nl;
                ny /= nl;
            }
            const chord = Math.hypot(b.x - a.x, b.y - a.y);
            const bulge = Math.min(R * 0.2, chord * 0.16 + R * 0.035);
            const qx = mx + nx * bulge;
            const qy = my + ny * bulge;
            return {
                ...e,
                x1: a.x, y1: a.y, x2: b.x, y2: b.y,
                path: `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
            };
        }).filter(Boolean);
        const land = [];
        for (const dot of g.globe.land || []) {
            const p = projectGeo(dot.lon, dot.lat, view, cx, cy, R);
            if (p)
                land.push({ ...dot, sx: p.x, sy: p.y });
        }
        const cities = [];
        for (const dot of g.globe.cities || []) {
            const p = projectGeo(dot.lon, dot.lat, view, cx, cy, R);
            if (p)
                cities.push({ ...dot, sx: p.x, sy: p.y });
        }
        const dots = [];
        for (const dot of g.globe.dots || []) {
            const u = (dot.x - cx) / r;
            const v = (dot.y - cy) / r;
            const z = Math.sqrt(Math.max(0.01, 1 - u * u - v * v));
            const p = projectUnit(u, v, z, view, g.globe.lon0, g.globe.lat0, cx, cy, R);
            if (p)
                dots.push({ ...dot, sx: p.x, sy: p.y, opacity: Math.min(dot.o, 0.03 + p.z * dot.o) });
        }
        return { ...g, cx, cy, R, nodes, edges, land, cities, dots };
    });
    const projectedGeo = createMemo(() => {
        const view = globeView();
        const layer = geoLayer();
        const g = graph();
        const { cx, cy, r } = g.globe;
        const R = r * view.zoom;
        const out = [];
        for (const p of geoPoints()) {
            if (!Number.isFinite(Number(p.lon)) || !Number.isFinite(Number(p.lat)))
                continue;
            const pr = projectGeo(Number(p.lon), Number(p.lat), view, cx, cy, R);
            if (!pr)
                continue;
            let radius = 2.1;
            if (layer === "places")
                radius = 1.45 + Math.min(3.4, Math.log2(1 + (p.count || 1)) * 0.72);
            else if (layer === "network")
                radius = p.kind === "rir" ? 4.4 : 2.6 + Math.min(5.2, Math.sqrt(p.services || 1) * 0.42);
            else
                radius = 1.8 + Math.min(3.8, Math.log2(1 + (p.count || 1)) * 0.85);
            const selected = selectedGeoId() === p.id;
            out.push({
                ...p,
                sx: pr.x,
                sy: pr.y,
                z: pr.z,
                radius: radius * Math.min(1.3, 0.84 + view.zoom * 0.16) + (selected ? 2.2 : 0),
                opacity: 0.3 + pr.z * 0.7,
            });
        }
        return out;
    });
    const projectedArcs = createMemo(() => {
        const view = globeView();
        const layer = geoLayer();
        const g = graph();
        const { cx, cy, r } = g.globe;
        const R = r * view.zoom;
        const paths = [];
        const pushSegments = (pts, color, width, opacity, idPrefix) => {
            let cur = [];
            const segs = [];
            for (const [lon, lat] of pts) {
                const pr = projectGeo(lon, lat, view, cx, cy, R);
                if (pr && pr.z > 0.035)
                    cur.push([pr.x, pr.y]);
                else if (cur.length) {
                    segs.push(cur);
                    cur = [];
                }
            }
            if (cur.length)
                segs.push(cur);
            for (const seg of segs) {
                if (seg.length < 2)
                    continue;
                paths.push({
                    id: idPrefix + ":" + paths.length,
                    d: "M " + seg.map((q) => q[0].toFixed(1) + " " + q[1].toFixed(1)).join(" L "),
                    color, width, opacity,
                });
            }
        };
        if (layer === "network") {
            for (const arc of geoArcs()) {
                if (!arc.from || !arc.to)
                    continue;
                pushSegments(greatCircle(arc.from.lon, arc.from.lat, arc.to.lon, arc.to.lat, 28), "#fbbf24", 0.9, 0.32, "arc:" + arc.id);
            }
        }
        if (layer === "places") {
            const trails = geoPoints().filter((p) => p.trail && p.trail.length > 1).sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 44);
            for (const p of trails) {
                const stride = Math.max(1, Math.ceil(p.trail.length / 18));
                const pts = [];
                for (let i = 0; i < p.trail.length; i += stride)
                    pts.push([p.trail[i][0], p.trail[i][1]]);
                const tail = p.trail[p.trail.length - 1];
                const lastPt = pts[pts.length - 1];
                if (!lastPt || Math.abs(lastPt[0] - tail[0]) > 1e-4 || Math.abs(lastPt[1] - tail[1]) > 1e-4)
                    pts.push([tail[0], tail[1]]);
                pushSegments(pts, "#67e8f9", 0.75, 0.24, "trail:" + p.id);
            }
        }
        return paths;
    });
    const mongoGraphLayout = createMemo(() => layoutMongoGraph(mongoGraph(), Math.max(320, size().w), Math.max(420, size().h)));
    const assistantCards = createMemo(() => {
        const m = mongo();
        const ov = m.overview;
        const heads = visionHeads().map((h) => ({
            id: h.id,
            title: h.title,
            text: h.text,
            detail: h.detail,
            ts: h.ts,
            kind: "response",
            accent: "#67e8f9",
        }));
        const cards = [];
        if (m.status === "ready" && ov) {
            cards.push({
                id: "wall:mongo",
                title: "Vision data live",
                text: `${formatNumber(ov.stats?.places || 0)} geotagged places, ${formatNumber(ov.stats?.positions || 0)} observations and ${formatNumber(ov.stats?.ipv4Services || 0)} IPv4 services are surfacing across the globe, graphs and timelines from the browser data engine.`,
                detail: `${(ov.layers || []).length} layers · ${formatNumber(ov.stats?.repos || 0)} repos · ${formatNumber(ov.stats?.messages || 0)} messages`,
                ts: Date.now(),
                kind: "system",
                accent: "#67e8f9",
            });
        }
        else if (m.status === "offline") {
            cards.push({
                id: "wall:mongo",
                title: "Vision data unavailable",
                text: "Retry loading the browser-native Vision data engine to light up the globe, graph and timelines.",
                detail: "Browser data engine",
                ts: Date.now(),
                kind: "system",
                accent: "#fcd34d",
            });
        }
        cards.push({
            id: "wall:prompt",
            title: "One prompt, everything",
            text: "Drag the globe to rotate, scroll to zoom, click any point to inspect it. Ask Vision to fly to a place, switch layers, open the graph, or bring up the orbital timeline.",
            detail: "try: fly to Tokyo · graph view · orbital timeline",
            ts: Date.now(),
            kind: "hint",
            accent: "#f9a8d4",
        });
        cards.push({
            id: "wall:fluid",
            title: "Interactive fluid layer",
            text: "The WebGL fluid background stays calm by default. Toggle it when you want to stir it with your pointer — your preference is remembered locally.",
            detail: fluidOn() ? "fluid is on · move your pointer to stir it" : "fluid is off · say fluid on to start stirring",
            ts: Date.now(),
            kind: "hint",
            accent: "#c4b5fd",
        });
        cards.push({
            id: "wall:views",
            title: "Globe · Graph · Orbit",
            text: "Every layer can be read three ways: spatial points on the globe, a real relationship graph of the same records, and a radial orbital timeline of the live stream.",
            detail: `active layer: ${tlLayer()} · ${timelineMarks().length} marks in the timeline`,
            ts: Date.now(),
            kind: "hint",
            accent: "#a5b4fc",
        });
        return [...heads, ...cards].slice(0, 14);
    });

    const responseHeads = () => visionHeads();
    const accentMeta = () => ACCENT_BY_ID.get(accent()) || ACCENTS[0];
    const composerMode = () => {
        if (wallOpen())
            return { id: "wall", ...MODE_META.wall };
        const mode = MODE_TABS.find((m) => m.id === viewMode()) || MODE_TABS[0];
        return { id: mode.id, ...MODE_META[mode.id] };
    };
    const promptHints = () => {
        const q = prompt().trim().toLowerCase();
        const base = COMMAND_HINTS.map((h) => ({ ...h, symbol: HINT_SYMBOLS[h.hint] || "◇", kind: "command" }));
        if (!q)
            return base.slice(0, 7);
        const hits = base.filter((h) => (h.cmd + " " + h.label + " " + h.hint).toLowerCase().includes(q));
        const places = (placeSuggest() || []).map((p) => ({
            cmd: "fly to " + p.name,
            label: "Fly to " + p.name,
            hint: "place",
            icon: MapPin,
            symbol: HINT_SYMBOLS.place,
            kind: "place",
            detail: Number(p.lat).toFixed(2) + ", " + Number(p.lon).toFixed(2),
        }));
        const merged = [...hits, ...places].slice(0, 8);
        if (merged.length)
            return merged;
        return [{ cmd: prompt().trim(), label: "Ask Vision · " + prompt().trim(), hint: "send", icon: Sparkles, symbol: HINT_SYMBOLS.send, kind: "ask" }];
    };
    const suggestionsOpen = () => promptFocused() && !suggestDismissed();
    const chatHeads = createMemo(() => {
        const unread = (S.chats || [])
            .filter((c) => Number(c.unread || 0) > 0 && !c.muted)
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 4)
            .map((c) => {
                const last = lastMessageFor(c.id);
                return {
                    id: "chat:" + c.id,
                    chatId: c.id,
                    kind: "chat",
                    title: chatTitle(c),
                    text: messagePreview(last),
                    unread: c.unread,
                    open: false,
                    ts: c.updatedAt || 0,
                };
            });
        return [...responseHeads(), ...unread];
    });

    const composerAvatars = createMemo(() => {
        const out = [];
        const heads = visionHeads();
        out.push({ id: "vision", label: "Vision assistant", initial: "", accent: true, title: heads.length ? `${heads.length} response(s)` : "Vision assistant" });
        for (const d of (S.devices || []).slice(0, 4)) {
            const name = d.name || d.id || "device";
            out.push({ id: "device:" + (d.id || name), label: "Device " + name, initial: String(name).slice(0, 1).toUpperCase(), online: d.state === "Online", title: name + " · " + (d.state || "offline") });
        }
        for (const h of chatHeads().filter((h) => h.kind === "chat").slice(0, 2)) {
            out.push({ id: h.id, chatId: h.chatId, label: h.title, initial: String(h.title || "?").slice(0, 1).toUpperCase(), unread: Number(h.unread || 0), title: h.title + (h.unread ? " · " + h.unread + " unread" : "") });
        }
        return out.slice(0, 6);
    });

    function measure() {
        if (!graphWrap)
            return;
        const r = graphWrap.getBoundingClientRect();
        const w = Math.max(320, Math.round(r.width));
        const h = Math.max(420, Math.round(r.height));
        const cur = size();
        if (cur.w !== w || cur.h !== h)
            setSize({ w, h });
    }
    /* ------------------------------------------------------------
       Vision data loaders
       ------------------------------------------------------------ */
    function loadOverview() {
        fetchVisionOverview().then((ov) => {
            if (ov && ov.ok !== false)
                setMongo((m) => ({ ...m, status: "ready", overview: ov, error: "" }));
        }).catch((err) => {
            setMongo((m) => ({ ...m, status: m.places || m.network ? "ready" : "offline", error: String(err?.message || err) }));
        });
    }
    function loadGeo(layer) {
        const opts = layer === "places" ? { limit: 1100 } : {};
        fetchVisionGlobe(layer, opts).then((data) => {
            if (!data || data.ok === false)
                throw new Error(data?.error || "Vision data error");
            setMongo((m) => ({ ...m, status: "ready", [layer]: { ...data, loadedAt: Date.now() }, error: "" }));
        }).catch((err) => {
            requestedGeo.delete(layer);
            setMongo((m) => ({ ...m, status: m.overview || m.places || m.network ? "ready" : "offline", error: String(err?.message || err) }));
        });
    }
    function loadTimeline(layer) {
        if (layer === "system")
            return;
        setMongoTimeline((t) => ({ ...t, loading: true, layer, error: "" }));
        fetchVisionTimeline(layer, { limit: 280 }).then((data) => {
            if (!data || data.ok === false)
                throw new Error(data?.error || "Vision data error");
            setMongoTimeline({ loading: false, layer, events: data.events || [], range: data.range || { min: 0, max: 0 }, total: data.total || 0, error: "" });
        }).catch((err) => {
            setMongoTimeline({ loading: false, layer, events: [], range: { min: 0, max: 0 }, total: 0, error: String(err?.message || err) });
        });
    }
    function fetchGraph(layer) {
        if (!layer)
            return;
        const cached = graphCache.get(layer);
        if (cached) {
            setMongoGraph({ loading: false, layer, nodes: cached.nodes, edges: cached.edges, error: "" });
            return;
        }
        setMongoGraph({ loading: true, layer, nodes: [], edges: [], error: "" });
        fetchVisionGraph(layer).then((data) => {
            if (!data || data.ok === false)
                throw new Error(data?.error || "Vision data error");
            const payload = { nodes: data.nodes || [], edges: data.edges || [] };
            graphCache.set(layer, payload);
            setMongoGraph({ loading: false, layer, ...payload, error: "" });
            setSelectedGraphNodeId(null);
        }).catch((err) => {
            setMongoGraph({ loading: false, layer, nodes: [], edges: [], error: String(err?.message || err) });
        });
    }
    function chooseGeoLayer(layer) {
        setGeoLayer(layer);
        setSelectedGeoId(null);
        setHoverGeo(null);
        if (!requestedGeo.has(layer)) {
            requestedGeo.add(layer);
            loadGeo(layer);
        }
    }
    function chooseTimelineLayer(layer) {
        setTlLayer(layer);
        setTimelinePlaying(false);
        setTraceNodeId(null);
        setSelectedEntryId(null);
        if (layer !== "system") {
            setGraphLayer(layer);
            if (layer === "places" || layer === "network" || layer === "events")
                chooseGeoLayer(layer);
        }
    }
    function setTimelineSource(layer) {
        if (layer === "system") {
            setTlLayer("system");
            setTimelinePlaying(false);
            setTraceNodeId(null);
            setSelectedEntryId(null);
            return;
        }
        chooseTimelineLayer(layer);
    }
    function stopInertia() {
        cancelAnimationFrame(inertiaRaf);
        inertiaRaf = 0;
    }
    function stopFly() {
        cancelAnimationFrame(flyRaf);
        flyRaf = 0;
    }
    function flyTo(lon, lat, zoom = 1.8) {
        if (!Number.isFinite(lon) || !Number.isFinite(lat))
            return;
        stopInertia();
        stopFly();
        const from = globeView();
        const dLon = shortLonDelta(from.lon0, lon);
        const toLat = clampNum(lat, -72, 72);
        const toZoom = clampNum(zoom, 0.78, 2.8);
        const t0 = performance.now();
        const dur = 640;
        const step = (now) => {
            const t = clampNum((now - t0) / dur, 0, 1);
            const ease = 1 - Math.pow(1 - t, 3);
            setGlobeView({
                lon0: from.lon0 + dLon * ease,
                lat0: from.lat0 + (toLat - from.lat0) * ease,
                zoom: from.zoom + (toZoom - from.zoom) * ease,
            });
            if (t < 1) {
                flyRaf = requestAnimationFrame(step);
            }
            else {
                flyRaf = 0;
                setGlobeView((v) => ({ ...v, lon0: wrapLon(v.lon0) }));
            }
        };
        flyRaf = requestAnimationFrame(step);
    }
    function selectGeo(point) {
        if (!point)
            return;
        setSelectedGeoId(point.id);
        setSelectedNodeId(null);
        setSelectedEntryId(null);
        setSelectedGraphNodeId(null);
    }
    function focusGeo(point, zoom = 1.95) {
        if (!point || !Number.isFinite(Number(point.lon)) || !Number.isFinite(Number(point.lat)))
            return;
        setViewMode("globe");
        selectGeo(point);
        flyTo(Number(point.lon), Number(point.lat), zoom);
    }
    async function flyToPlace(query) {
        const needle = String(query || "").trim();
        if (!needle)
            return false;
        const lower = needle.toLowerCase();
        const local = [...(mongo().places?.points || [])];
        if (focusedGeo())
            local.push(focusedGeo());
        local.sort((a, b) => (a.name || "").length - (b.name || "").length);
        let hit = local.find((p) => (p.name || "").toLowerCase().includes(lower));
        if (!hit) {
            try {
                const res = await fetchVisionPlaces(needle, 12);
                const pts = Array.isArray(res?.points) ? res.points : [];
                hit = pts.find((p) => (p.name || "").toLowerCase() === lower) || pts[0];
            }
            catch { /* data unavailable */ }
        }
        if (!hit || !Number.isFinite(Number(hit.lon)) || !Number.isFinite(Number(hit.lat))) {
            pushVisionHead({
                title: "Place not found",
                text: "No geotagged place matches “" + needle + "”.",
                detail: mongo().status === "offline" ? "The browser data engine did not respond — retry loading places." : "Try Tokyo, Paris, Bear Creek or another place name.",
                kind: "response", open: true,
            });
            return true;
        }
        const point = { ...hit, source: hit.source || "wikipedia", kind: "place", layer: "places", color: layerColor("places"), label: hit.name, name: hit.name };
        setFocusedGeo(point);
        setGeoLayer("places");
        if (!requestedGeo.has("places")) {
            requestedGeo.add("places");
            loadGeo("places");
        }
        focusGeo(point, 2.05);
        pushVisionHead({
            title: "Flying to " + point.name,
            text: (point.count ? point.count + " observation(s)" : "Geotagged place") + (point.trail ? " · movement trail available" : "") + ".",
            detail: Number(point.lat).toFixed(3) + ", " + Number(point.lon).toFixed(3) + " · " + (point.source || "wikipedia"),
            kind: "response", open: true,
        });
        return true;
    }
    function showOnGlobe(point) {
        if (!point || !Number.isFinite(Number(point.lon)) || !Number.isFinite(Number(point.lat)))
            return;
        const layer = point.layer && ["places", "network", "events"].includes(point.layer) ? point.layer : geoLayer();
        const normalized = {
            ...point,
            id: point.id,
            name: point.name || point.label || "place",
            layer,
            color: point.color || layerColor(layer),
            kind: point.kind || (layer === "network" ? "country" : layer === "events" ? "event-point" : "place"),
        };
        if (layer !== geoLayer())
            setGeoLayer(layer);
        if (!requestedGeo.has(layer)) {
            requestedGeo.add(layer);
            loadGeo(layer);
        }
        setFocusedGeo(normalized);
        focusGeo(normalized, 1.95);
    }
    function traceGeo(point) {
        if (!point)
            return;
        const layer = point.layer || geoLayer();
        if (["places", "network", "events"].includes(layer)) {
            chooseTimelineLayer(layer);
            const name = String(point.name || point.label || "").toLowerCase();
            const hit = timelineMarks().find((e) => String(e.title || "").toLowerCase().includes(name));
            if (hit) {
                requestAnimationFrame(() => onTimelineEntry(hit, true));
                return;
            }
            setTimelinePlaying(true);
        }
    }
    function toggleFluid(force) {
        const next = typeof force === "boolean" ? force : !fluidOn();
        setFluidOn(next);
        storeFluidPref(next);
        return next;
    }
    function setCanvasMode(mode) {
        if (mode !== "globe" && mode !== "graph" && mode !== "orbit")
            return;
        setViewMode(mode);
        if (mode === "graph")
            fetchGraph(graphLayer());
    }

    function focusNode(node) {
        if (!node)
            return;
        setSelectedNodeId(node.id);
        setSelectedEntryId(null);
        setSelectedGeoId(null);
        setSelectedGraphNodeId(null);
        const el = document.getElementById("vision-node-" + safeId(node.id));
        if (el?.scrollIntoView) {
            try {
                el.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
            }
            catch { /* older webviews */ }
        }
    }
    function traceNode(node) {
        if (!node)
            return;
        setTraceNodeId(node.id);
        setSelectedNodeId(node.id);
        setSelectedEntryId(null);
        requestAnimationFrame(() => {
            if (timelineEl)
                timelineEl.scrollLeft = timelineEl.scrollWidth;
        });
    }
    function recenter() {
        setSelectedNodeId(null);
        setSelectedEntryId(null);
        setSelectedGeoId(null);
        setSelectedGraphNodeId(null);
        setTraceNodeId(null);
        setHoverGeo(null);
        stopFly();
        stopInertia();
        setGlobeView({ lon0: 8, lat0: 14, zoom: 1 });
        setGraphView({ x: 0, y: 0, k: 1 });
        if (scrollEl)
            scrollEl.scrollTo({
                left: Math.max(0, (scrollEl.scrollWidth - scrollEl.clientWidth) / 2),
                top: Math.max(0, (scrollEl.scrollHeight - scrollEl.clientHeight) / 2),
                behavior: "smooth",
            });
    }
    function nodeMenuItems(node) {
        const device = !!node.deviceId;
        const items = [
            { label: "Open", icon: ArrowUpRight, run: () => openVisionNode(node) },
            device
                ? { label: "Chat", icon: MessageSquare, run: () => chatForNode(node) }
                : { label: "Inspect", icon: Eye, run: () => focusNode(node) },
            { label: "Focus", icon: Crosshair, run: () => focusNode(node) },
            { label: "Trace", icon: Activity, run: () => traceNode(node) },
            { label: "Copy ID", icon: Copy, run: () => void copyText(node.deviceId || node.resourceId || node.id, "Node ID copied") },
        ];
        if (!device && node.resourceKind && node.resourceId && node.resourceKind !== "node" && node.resourceKind !== "volume" && node.resourceKind !== "deployment") {
            items[1] = { label: "Inspect", icon: Eye, run: () => openPreview(node.resourceKind, node.resourceId) };
        }
        return items;
    }
    function openMenuAt(clientX, clientY, items, center, label) {
        const padX = 122;
        const padY = 112;
        const x = Math.max(padX, Math.min(window.innerWidth - padX, clientX));
        const y = Math.max(padY, Math.min(window.innerHeight - padY - 10, clientY));
        setMenu({ x, y, items, center, label });
    }
    function geoMenuItems(point) {
        return [
            { label: "Fly to", icon: LocateFixed, run: () => focusGeo(point) },
            { label: "Inspect", icon: Eye, run: () => selectGeo(point) },
            { label: "Timeline", icon: Activity, run: () => traceGeo(point) },
            { label: "Copy", icon: Copy, run: () => void copyText(Number(point.lat).toFixed(4) + ", " + Number(point.lon).toFixed(4), "Coordinates copied") },
        ];
    }
    function graphNodeMenuItems(node) {
        const geo = Number.isFinite(Number(node?.lon ?? node?.geo?.lon)) && Number.isFinite(Number(node?.lat ?? node?.geo?.lat));
        const items = [
            { label: "Inspect", icon: Eye, run: () => { setSelectedGraphNodeId(node.id); setSelectedNodeId(null); setSelectedGeoId(null); setSelectedEntryId(null); } },
            { label: "Copy", icon: Copy, run: () => void copyText(node.meta || node.label || node.id, "Graph node copied") },
        ];
        if (geo) {
            items.unshift({ label: "Globe", icon: Globe, run: () => showOnGlobe({ ...node, lon: node.lon ?? node.geo?.lon, lat: node.lat ?? node.geo?.lat, layer: graphLayer(), color: layerColor(graphLayer()) }) });
        }
        return items;
    }
    function openCanvasMenu(clientX, clientY) {
        openMenuAt(clientX, clientY, [
            { label: "Prompt", icon: Sparkles, run: () => promptEl?.focus() },
            { label: "Graph", icon: GitBranch, run: () => setCanvasMode("graph") },
            { label: "Orbit", icon: Orbit, run: () => setCanvasMode("orbit") },
            { label: fluidOn() ? "Fluid off" : "Fluid on", icon: Droplets, run: () => toggleFluid() },
            { label: "Wall", icon: MessageCircle, run: () => setWallOpen(true) },
            { label: "Recenter", icon: Crosshair, run: recenter },
        ], "Vision", "Vision canvas actions");
    }

    /* Long press / right click radial menus. */
    let lp = { timer: null, x: 0, y: 0, fired: false };
    function cancelLp() {
        if (lp.timer) {
            clearTimeout(lp.timer);
            lp.timer = null;
        }
    }
    function beginNodePress(e, node) {
        if (e.pointerType === "mouse" && e.button !== 0)
            return;
        e.stopPropagation();
        cancelLp();
        lp.fired = false;
        lp.x = e.clientX;
        lp.y = e.clientY;
        lp.timer = setTimeout(() => {
            lp.timer = null;
            lp.fired = true;
            openMenuAt(lp.x, lp.y, nodeMenuItems(node), node.label, node.label + " actions");
            try {
                navigator.vibrate?.(12);
            }
            catch { /* ignore */ }
        }, 500);
    }
    function beginGraphPress(e, node) {
        if (e.pointerType === "mouse" && e.button !== 0)
            return;
        e.stopPropagation();
        cancelLp();
        lp.fired = false;
        lp.x = e.clientX;
        lp.y = e.clientY;
        lp.timer = setTimeout(() => {
            lp.timer = null;
            lp.fired = true;
            openMenuAt(lp.x, lp.y, graphNodeMenuItems(node), node.label, node.label + " graph actions");
            try {
                navigator.vibrate?.(12);
            }
            catch { /* ignore */ }
        }, 500);
    }
    function beginGeoPress(e, point) {
        if (e.pointerType === "mouse" && e.button !== 0)
            return;
        e.stopPropagation();
        cancelLp();
        lp.fired = false;
        lp.x = e.clientX;
        lp.y = e.clientY;
        lp.timer = setTimeout(() => {
            lp.timer = null;
            lp.fired = true;
            openMenuAt(lp.x, lp.y, geoMenuItems(point), point.name || "Point", (point.name || "Point") + " actions");
            try {
                navigator.vibrate?.(12);
            }
            catch { /* ignore */ }
        }, 500);
    }
    function moveNodePress(e) {
        if (lp.timer && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10)
            cancelLp();
    }
    function endNodePress() {
        cancelLp();
    }
    function beginCanvasPress(e) {
        if (e.button !== 0 || e.target.closest?.(".vision-node, .vision-geo-point, .vision-gnode, .vision-orbital-node, .vision-orbital-card"))
            return;
        cancelLp();
        lp.fired = false;
        lp.x = e.clientX;
        lp.y = e.clientY;
        lp.timer = setTimeout(() => {
            lp.timer = null;
            lp.fired = true;
            openCanvasMenu(lp.x, lp.y);
        }, 520);
    }
    function beginDragPan(e) {
        if (e.button !== 0)
            return;
        if (e.target.closest?.(".vision-node, .vision-geo-point, .vision-gnode, .vision-orbital-card, button, a, input"))
            return;
        if (viewMode() === "orbit")
            return;
        cancelLp();
        if (viewMode() === "graph") {
            graphPan = { active: true, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, gx: graphView().x, gy: graphView().y, moved: false };
            e.currentTarget.setPointerCapture?.(e.pointerId);
            return;
        }
        stopInertia();
        stopFly();
        const v = globeView();
        globeDrag = {
            active: true, pointerId: e.pointerId,
            startX: e.clientX, startY: e.clientY,
            lon0: v.lon0, lat0: v.lat0,
            lastX: e.clientX, lastY: e.clientY, lastT: performance.now(),
            vLon: 0, vLat: 0, moved: false,
        };
        e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    function canvasDown(e) {
        beginCanvasPress(e);
        beginDragPan(e);
    }
    function canvasMove(e) {
        moveNodePress(e);
        if (lp.timer && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10)
            cancelLp();
        if (globeDrag.active && e.pointerId === globeDrag.pointerId && viewMode() === "globe") {
            const dx = e.clientX - globeDrag.startX;
            const dy = e.clientY - globeDrag.startY;
            if (Math.abs(dx) + Math.abs(dy) > 5)
                globeDrag.moved = true;
            if (!globeDrag.moved)
                return;
            const view = globeView();
            const k = 0.34 / Math.max(0.8, view.zoom);
            const lon = globeDrag.lon0 - dx * k;
            const lat = clampNum(globeDrag.lat0 + dy * k, -82, 82);
            const now = performance.now();
            const dt = Math.max(8, now - globeDrag.lastT);
            globeDrag.vLon = clampNum((-(e.clientX - globeDrag.lastX) * k * 1000) / dt, -320, 320);
            globeDrag.vLat = clampNum(((e.clientY - globeDrag.lastY) * k * 1000) / dt, -220, 220);
            globeDrag.lastX = e.clientX;
            globeDrag.lastY = e.clientY;
            globeDrag.lastT = now;
            setGlobeView((v) => ({ ...v, lon0: lon, lat0: lat }));
        }
        else if (graphPan.active && e.pointerId === graphPan.pointerId && viewMode() === "graph") {
            const dx = e.clientX - graphPan.startX;
            const dy = e.clientY - graphPan.startY;
            if (Math.abs(dx) + Math.abs(dy) > 4)
                graphPan.moved = true;
            setGraphView((g) => ({ ...g, x: graphPan.gx + dx, y: graphPan.gy + dy }));
        }
    }
    function canvasUp(e) {
        endNodePress();
        if (globeDrag.active && e.pointerId === globeDrag.pointerId) {
            try {
                e.currentTarget.releasePointerCapture?.(e.pointerId);
            }
            catch { /* ignore */ }
            const moved = globeDrag.moved;
            let vlon = globeDrag.vLon;
            let vlat = globeDrag.vLat;
            globeDrag.active = false;
            if (moved && Math.abs(vlon) + Math.abs(vlat) > 14) {
                stopInertia();
                let lastNow = performance.now();
                const tick = (now) => {
                    const dt = Math.min(0.04, Math.max(0.001, (now - lastNow) / 1000));
                    lastNow = now;
                    vlon *= Math.pow(0.06, dt);
                    vlat *= Math.pow(0.06, dt);
                    setGlobeView((v) => ({ ...v, lon0: v.lon0 + vlon * dt, lat0: clampNum(v.lat0 + vlat * dt, -82, 82) }));
                    if (Math.abs(vlon) + Math.abs(vlat) > 2)
                        inertiaRaf = requestAnimationFrame(tick);
                    else
                        inertiaRaf = 0;
                };
                inertiaRaf = requestAnimationFrame(tick);
            }
        }
        if (graphPan.active && e.pointerId === graphPan.pointerId) {
            try {
                e.currentTarget.releasePointerCapture?.(e.pointerId);
            }
            catch { /* ignore */ }
            graphPan.active = false;
        }
    }
    function onCanvasWheel(e) {
        if (!graphWrap)
            return;
        if (viewMode() === "globe") {
            e.preventDefault();
            const factor = Math.exp(-e.deltaY * 0.0012);
            setGlobeView((v) => ({ ...v, zoom: clampNum(v.zoom * factor, 0.78, 2.6) }));
        }
        else if (viewMode() === "graph") {
            e.preventDefault();
            const rect = graphWrap.getBoundingClientRect();
            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;
            const old = graphView();
            const k = clampNum(old.k * Math.exp(-e.deltaY * 0.0012), 0.45, 3.6);
            const ratio = k / old.k;
            setGraphView({ k, x: px - (px - old.x) * ratio, y: py - (py - old.y) * ratio });
        }
    }

    function sendPrompt(raw) {
        const text = String(raw || "").trim();
        if (!text)
            return;
        setPrompt("");
        setSuggestDismissed(true);
        setSuggestTouched(false);
        const lower = text.toLowerCase();

        /* Fly to a real Vision data place by name. */
        const flyMatch = text.match(/^(?:fly(?:\s+to)?|zoom\s+to|locate\s+place|find\s+place)\s+(.+)$/i);
        if (flyMatch) {
            void flyToPlace(flyMatch[1]);
            return;
        }

        /* Switch Vision data data layer from the prompt. */
        const layerCmd = lower.match(/^(?:show|layer|focus|switch\s+to|use)\s+(?:the\s+)?(?:mongo\s+)?(places?|network|events?\s+layer|event\s+layer|mongo\s+events?|google|chats?|orders?|repos?|orbit|system)(?:\s+layer)?\b/);
        if (layerCmd) {
            const word = layerCmd[1];
            const layer = /^place/.test(word) ? "places"
                : word === "network" ? "network"
                    : /event/.test(word) ? "events"
                        : /^google/.test(word) ? "google"
                            : /^chat/.test(word) ? "chats"
                                : /^order/.test(word) ? "orders"
                                    : /^repo/.test(word) ? "repos"
                                        : /^orbit/.test(word) ? "orbit"
                                            : "system";
            if (layer === "system")
                setTimelineSource("system");
            else
                chooseTimelineLayer(layer);
            const ov = mongo().overview;
            const info = (ov?.layers || []).find((l) => l.id === layer);
            const label = layer === "system" ? "System graph" : (info?.label || layerLabel(layer));
            pushVisionHead({
                title: "Layer · " + label,
                text: layer === "system"
                    ? "Timeline switched to live shell events while the system graph keeps flowing on the globe."
                    : label + " is now the active timeline and " + (["places", "network", "events"].includes(layer) ? "globe" : "relationship graph") + " source" + (info?.count != null ? " · " + formatNumber(info.count) + " records" : "") + ".",
                detail: info?.description || (layer === "system" ? "shell events, device logs, wallet and mesh" : ""),
                kind: "response",
                open: true,
            });
            return;
        }

        const res = runVisionPrompt(text);
        if (!res.ok) {
            toast(res.error || "Vision did not understand that", "info");
            return;
        }
        if (res.cleared)
            return;
        if (res.control) {
            if (typeof res.control.showFlow === "boolean")
                setShowFlow(res.control.showFlow);
            if (res.control.kindFilter) {
                setKindFilter(res.control.kindFilter);
                setTraceNodeId(null);
                setTlLayer("system");
                setTimelinePlaying(false);
                setSelectedEntryId(null);
            }
            if (res.control.clearTrace)
                setTraceNodeId(null);
            if (res.control.recenter)
                recenter();
            if (res.control.fluid !== undefined) {
                const next = res.control.fluid === "toggle" ? !fluidOn() : !!res.control.fluid;
                toggleFluid(next);
            }
            if (res.control.viewMode)
                setCanvasMode(res.control.viewMode);
            if (res.control.timelinePlay !== undefined)
                setTimelinePlaying(!!res.control.timelinePlay);
            if (res.control.assistantWall !== undefined)
                setWallOpen((v) => res.control.assistantWall === "toggle" ? !v : !!res.control.assistantWall);
            if (res.control.mongoLayer)
                chooseTimelineLayer(res.control.mongoLayer);
        }
        if (res.nodeId) {
            setSelectedNodeId(res.nodeId);
            setSelectedEntryId(null);
            setSelectedGeoId(null);
            setSelectedGraphNodeId(null);
        }
        if (res.edgeKind === "token" || res.edgeKind === "traffic") {
            setKindFilter(res.edgeKind === "token" ? "token" : "packet");
            setTlLayer("system");
        }
    }
    function submitPrompt(e) {
        e?.preventDefault?.();
        sendPrompt(prompt());
    }
    function onTimelineEntry(entry, reveal = false) {
        if (!entry)
            return;
        setSelectedEntryId(entry.id);
        setSelectedNodeId(null);
        setSelectedGeoId(null);
        setSelectedGraphNodeId(null);
        if (entry.layer && entry.layer !== "system") {
            const lon = Number(entry.lon);
            const lat = Number(entry.lat);
            const hasGeo = entry.lon !== null && entry.lon !== undefined && entry.lat !== null && entry.lat !== undefined && Number.isFinite(lon) && Number.isFinite(lat);
            if (hasGeo) {
                if (viewMode() !== "globe")
                    setViewMode("globe");
                if (["places", "network", "events"].includes(entry.layer) && geoLayer() !== entry.layer)
                    chooseGeoLayer(entry.layer);
                flyTo(lon, lat, 1.85);
                const name = String(entry.title || "").toLowerCase();
                const match = geoPoints().find((p) => String(p.name || "").toLowerCase() === name) || (entry.layer === "events" ? { id: "evt:" + Math.round(lon * 100) / 100 + "," + Math.round(lat * 100) / 100, name: entry.title, lon, lat, layer: "events", kind: "event-point", color: layerColor("events"), count: 1 } : null);
                if (match)
                    setSelectedGeoId(match.id);
            }
            if (reveal && timelineEl) {
                requestAnimationFrame(() => {
                    const el = document.getElementById("vision-tl-" + safeId(entry.id));
                    if (!el || !timelineEl)
                        return;
                    const tr = timelineEl.getBoundingClientRect();
                    const r = el.getBoundingClientRect();
                    timelineEl.scrollBy({ left: (r.left - tr.left) - (tr.width - r.width) / 2, behavior: "smooth" });
                });
            }
            return;
        }
        const node = entry.nodeId ? nodeMap().get(entry.nodeId) : null;
        if (node) {
            requestAnimationFrame(() => {
                const el = document.getElementById("vision-node-" + safeId(node.id));
                el?.scrollIntoView?.({ block: "center", inline: "center", behavior: "smooth" });
            });
        }
        if (reveal && timelineEl) {
            requestAnimationFrame(() => {
                const el = document.getElementById("vision-tl-" + safeId(entry.id));
                if (!el || !timelineEl)
                    return;
                const tr = timelineEl.getBoundingClientRect();
                const r = el.getBoundingClientRect();
                timelineEl.scrollBy({ left: (r.left - tr.left) - (tr.width - r.width) / 2, behavior: "smooth" });
            });
        }
    }
    function timelineKey(e) {
        const list = timelineMarks();
        if (!list.length)
            return;
        let idx = list.findIndex((x) => x.id === selectedEntryId());
        if (idx < 0)
            idx = list.length - 1;
        let next = idx;
        if (e.key === "ArrowRight")
            next = Math.min(list.length - 1, idx + 1);
        else if (e.key === "ArrowLeft")
            next = Math.max(0, idx - 1);
        else if (e.key === "Home")
            next = 0;
        else if (e.key === "End")
            next = list.length - 1;
        else
            return;
        e.preventDefault();
        onTimelineEntry(list[next], true);
    }
    function setAccentPref(id) {
        if (!ACCENT_BY_ID.has(id))
            return;
        setAccent(id);
        storeUiPref("vision.accent", id);
    }
    function setOpacityPref(value) {
        const next = clampNum(Number(value) || 0.72, 0.35, 1);
        setSurfaceAlpha(next);
        storeUiPref("vision.opacity", next.toFixed(2));
    }
    function promptKey(e) {
        const list = promptHints();
        if (e.key === "ArrowDown") {
            if (!suggestionsOpen())
                return;
            e.preventDefault();
            setSuggestTouched(true);
            setSuggestIndex((i) => (i + 1) % Math.max(1, list.length));
        }
        else if (e.key === "ArrowUp") {
            if (!suggestionsOpen())
                return;
            e.preventDefault();
            setSuggestTouched(true);
            setSuggestIndex((i) => (i - 1 + Math.max(1, list.length)) % Math.max(1, list.length));
        }
        else if (e.key === "Tab") {
            const hit = list[clampNum(suggestIndex(), 0, Math.max(0, list.length - 1))];
            if (suggestionsOpen() && hit) {
                e.preventDefault();
                setPrompt(hit.cmd);
                setSuggestTouched(false);
                setSuggestIndex(0);
                promptEl?.focus();
            }
        }
        else if (e.key === "Enter") {
            if (suggestTouched() && suggestionsOpen()) {
                const hit = list[clampNum(suggestIndex(), 0, Math.max(0, list.length - 1))];
                if (hit && prompt().trim() !== hit.cmd) {
                    e.preventDefault();
                    setSuggestTouched(false);
                    sendPrompt(hit.cmd);
                }
            }
        }
        else if (e.key === "Escape") {
            setSuggestDismissed(true);
            setAppearanceOpen(false);
            setSuggestTouched(false);
        }
        else if (e.key === "," && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            setSuggestDismissed(true);
            setAppearanceOpen((v) => !v);
        }
    }
    function closePanel(id) {
        if (id.startsWith("chat:")) {
            const chatId = id.slice(5);
            openChat(chatId);
            return;
        }
        toggleVisionHead(id);
    }

    /* Timeline horizontal drag + wheel-to-horizontal scrub. */
    function timelineDown(e) {
        if (e.pointerType !== "mouse" || e.button !== 0 || !timelineEl)
            return;
        tlDrag = { active: true, startX: e.clientX, startLeft: timelineEl.scrollLeft, moved: false };
        timelineEl.setPointerCapture?.(e.pointerId);
    }
    function timelineMove(e) {
        if (!tlDrag.active || !timelineEl)
            return;
        const dx = e.clientX - tlDrag.startX;
        if (Math.abs(dx) > 5)
            tlDrag.moved = true;
        timelineEl.scrollLeft = tlDrag.startLeft - dx;
    }
    function timelineUp(e) {
        if (!tlDrag.active)
            return;
        tlDrag.active = false;
        try {
            timelineEl?.releasePointerCapture?.(e.pointerId);
        }
        catch { /* ignore */ }
        setTimeout(() => { tlDrag.moved = false; }, 0);
    }
    function timelineWheel(e) {
        if (!timelineEl || e.ctrlKey)
            return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            timelineEl.scrollLeft += e.deltaY;
        }
    }

    onMount(() => {
        measure();
        ro = new ResizeObserver(() => measure());
        if (graphWrap)
            ro.observe(graphWrap);
        window.addEventListener("resize", measure);
        graphWrap?.addEventListener("wheel", onCanvasWheel, { passive: false });
        requestedGeo.add("places");
        requestedGeo.add("network");
        loadOverview();
        loadGeo("places");
        loadGeo("network");
        const onKey = (e) => {
            const el = document.activeElement;
            const typing = !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
            if (e.key === "/" && !typing && !document.querySelector("[role='dialog']")) {
                e.preventDefault();
                promptEl?.focus();
            }
            if (e.key === "Escape" && menu())
                setMenu(null);
            if (e.key === "Escape" && appearanceOpen() && !typing)
                setAppearanceOpen(false);
        };
        const onDocDown = (e) => {
            if (appearanceOpen() && composerRef && !composerRef.contains(e.target))
                setAppearanceOpen(false);
        };
        window.addEventListener("keydown", onKey);
        window.addEventListener("pointerdown", onDocDown, true);
        onCleanup(() => {
            window.removeEventListener("keydown", onKey);
            window.removeEventListener("pointerdown", onDocDown, true);
            window.removeEventListener("resize", measure);
            graphWrap?.removeEventListener("wheel", onCanvasWheel);
            ro?.disconnect();
            cancelLp();
            cancelAnimationFrame(flyRaf);
            cancelAnimationFrame(inertiaRaf);
            clearTimeout(placeTimer);
        });
    });
    onCleanup(() => cancelLp());

    /* Prompt place autocomplete: real Vision data places, debounced. */
    createEffect(() => {
        const q = prompt().trim();
        clearTimeout(placeTimer);
        if (!promptFocused() || q.length < 2 || /^(new|create|apply|run|kubectl|open|show|pause|resume|fluid|graph|orbital|assistant|clear|help)\b/i.test(q)) {
            setPlaceSuggest([]);
            return;
        }
        placeTimer = setTimeout(() => {
            fetchVisionPlaces(q, 4).then((res) => {
                const points = Array.isArray(res?.points) ? res.points : [];
                setPlaceSuggest(points.filter((p) => p && p.name).slice(0, 4));
            }).catch(() => { /* data unavailable */ });
        }, 240);
    });
    createEffect(() => {
        const n = promptHints().length;
        if (suggestIndex() >= n)
            setSuggestIndex(0);
    });
    createEffect(() => {
        if (!rootEl)
            return;
        const a = accentMeta();
        rootEl.style.setProperty("--vision-accent", a.color);
        rootEl.style.setProperty("--vision-accent-soft", a.soft);
        rootEl.style.setProperty("--vision-surface-alpha", String(surfaceAlpha()));
    });

    createEffect(() => {
        const layer = geoLayer();
        if (!requestedGeo.has(layer)) {
            requestedGeo.add(layer);
            loadGeo(layer);
        }
    });
    createEffect(() => {
        const layer = tlLayer();
        if (layer !== "system")
            loadTimeline(layer);
    });
    createEffect(() => {
        const layer = tlLayer();
        if (layer !== "system")
            setGraphLayer(layer);
    });
    createEffect(() => {
        if (viewMode() === "graph")
            fetchGraph(graphLayer());
    });
    createEffect(() => {
        if (!timelinePlaying())
            return;
        const id = setInterval(() => {
            const list = timelineMarks();
            if (!list.length)
                return;
            let idx = list.findIndex((x) => x.id === selectedEntryId());
            const next = list[(idx + 1) % list.length];
            onTimelineEntry(next, true);
        }, 1700);
        onCleanup(() => clearInterval(id));
    });

    createEffect(() => {
        timeline();
        if (timelineEl) {
            requestAnimationFrame(() => {
                if (timelineEl && !traceNodeId())
                    timelineEl.scrollLeft = timelineEl.scrollWidth;
            });
        }
    });
    createEffect(() => {
        const n = timelineMarks().length;
        void n;
        if (timelineEl) {
            requestAnimationFrame(() => {
                if (timelineEl && !traceNodeId())
                    timelineEl.scrollLeft = timelineEl.scrollWidth;
            });
        }
    });

    return (
        <div ref={rootEl} class={"vision-root relative h-full min-h-0 overflow-hidden" + (fluidOn() ? " has-fluid" : "")}>
            <Show when={fluidOn()}>
                <FluidBackground active={showFlow} />
            </Show>
            <svg class="vision-ambient pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1000 700" preserveAspectRatio="none" aria-hidden="true">
                <defs>
                    <linearGradient id="vision-wave-grad" x1="0" y1="0" x2="1" y2="0">
                        <stop offset="0%" stop-color="#67e8f9" stop-opacity="0"/>
                        <stop offset="28%" stop-color="#67e8f9" stop-opacity="0.42"/>
                        <stop offset="62%" stop-color="#a78bfa" stop-opacity="0.34"/>
                        <stop offset="100%" stop-color="#a78bfa" stop-opacity="0"/>
                    </linearGradient>
                </defs>
                <For each={AMBIENT_WAVES}>
                    {(w) => (
                        <path d={w.a} fill="none" stroke="url(#vision-wave-grad)" stroke-width={w.width} opacity={w.opacity}>
                            <animate attributeName="d" values={`${w.a};${w.b};${w.c};${w.a}`} dur={w.dur} repeatCount="indefinite"/>
                        </path>
                    )}
                </For>
            </svg>
            <ParticleWaves active={showFlow() && !fluidOn()} />

            <div
                ref={graphWrap}
                class="vision-canvas absolute inset-0 overflow-hidden"
                onPointerDown={canvasDown}
                onPointerMove={canvasMove}
                onPointerUp={canvasUp}
                onPointerCancel={canvasUp}
                onContextMenu={(e) => {
                    if (e.target.closest?.(".vision-node, .vision-geo-point, .vision-gnode, .vision-orbital-node, .vision-orbital-card, button, a, input"))
                        return;
                    e.preventDefault();
                    openCanvasMenu(e.clientX, e.clientY);
                }}
                onClick={(e) => {
                    if (e.target.closest?.(".vision-node, .vision-geo-point, .vision-gnode, .vision-orbital-node, .vision-orbital-card, button, a, input, label, .vision-state-card"))
                        return;
                    if (lp.fired) {
                        lp.fired = false;
                        return;
                    }
                    setSelectedNodeId(null);
                    setSelectedEntryId(null);
                    setSelectedGeoId(null);
                    setSelectedGraphNodeId(null);
                }}
            >
                {/* ── Globe mode: rotatable, zoomable, real Vision data layers ── */}
                <Show when={viewMode() === "globe"}>
                    <div ref={scrollEl} class="vision-scroll thin-scroll vision-stage relative h-full w-full select-none overflow-hidden" data-focus-kind={selectedEntry()?.edgeKind || selectedEntry()?.kind || ""}>
                        <svg class="vision-globe-svg pointer-events-none absolute inset-0 h-full w-full" width={size().w} height={size().h} viewBox={`0 0 ${size().w} ${size().h}`} aria-hidden="true">
                            <defs>
                                <radialGradient id="vision-ocean" cx="36%" cy="30%" r="82%">
                                    <stop offset="0%" stop-color="#0c2b3e" />
                                    <stop offset="30%" stop-color="#071e2d" />
                                    <stop offset="66%" stop-color="#04121c" />
                                    <stop offset="100%" stop-color="#02070c" />
                                </radialGradient>
                                <radialGradient id="vision-shade" cx="34%" cy="26%" r="86%">
                                    <stop offset="0%" stop-color="#c8f8ff" stop-opacity="0.12" />
                                    <stop offset="28%" stop-color="#67e8f9" stop-opacity="0.035" />
                                    <stop offset="58%" stop-color="#000000" stop-opacity="0" />
                                    <stop offset="100%" stop-color="#01040a" stop-opacity="0.78" />
                                </radialGradient>
                                <radialGradient id="vision-atmo" cx="50%" cy="50%" r="50%">
                                    <stop offset="72%" stop-color="#38bdf8" stop-opacity="0" />
                                    <stop offset="88%" stop-color="#38bdf8" stop-opacity="0.035" />
                                    <stop offset="95%" stop-color="#60a5fa" stop-opacity="0.07" />
                                    <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
                                </radialGradient>
                                <radialGradient id="vision-specular" cx="50%" cy="50%" r="50%">
                                    <stop offset="0%" stop-color="#e0fbff" stop-opacity="0.24" />
                                    <stop offset="55%" stop-color="#67e8f9" stop-opacity="0.05" />
                                    <stop offset="100%" stop-color="#22d3ee" stop-opacity="0" />
                                </radialGradient>
                                <clipPath id="vision-globe-clip">
                                    <circle cx={projected().cx} cy={projected().cy} r={projected().R} />
                                </clipPath>
                                <filter id="vision-node-glow" x="-120%" y="-120%" width="340%" height="340%">
                                    <feGaussianBlur stdDeviation="3.2" result="blur" />
                                    <feMerge>
                                        <feMergeNode in="blur" />
                                        <feMergeNode in="SourceGraphic" />
                                    </feMerge>
                                </filter>
                                <filter id="vision-geo-glow" x="-160%" y="-160%" width="420%" height="420%">
                                    <feGaussianBlur stdDeviation="2.4" result="blur" />
                                    <feMerge>
                                        <feMergeNode in="blur" />
                                        <feMergeNode in="SourceGraphic" />
                                    </feMerge>
                                </filter>
                            </defs>

                            <For each={graph().globe.stars || []}>
                                {(star) => (
                                    <circle cx={star.x} cy={star.y} r={star.r} fill={star.tw ? "#a5f3fc" : "#cbd5e1"} opacity={star.o}>
                                        <Show when={star.tw}>
                                            <animate attributeName="opacity" values={`${star.o};${Math.min(1, star.o + 0.35)};${star.o}`} dur={(3 + (star.r * 3) % 4).toFixed(1) + "s"} repeatCount="indefinite" />
                                        </Show>
                                    </circle>
                                )}
                            </For>

                            <g class="vision-orbital-rings" fill="none" aria-hidden="true">
                                <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R * 1.24} ry={projected().R * 0.34} transform={`rotate(-17 ${projected().cx} ${projected().cy})`} stroke="rgba(125,211,252,0.16)" stroke-width="0.7" stroke-dasharray="1 11"/>
                                <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R * 1.18} ry={projected().R * 0.42} transform={`rotate(23 ${projected().cx} ${projected().cy})`} stroke="rgba(167,139,250,0.12)" stroke-width="0.65" stroke-dasharray="2 15"/>
                                <circle cx={projected().cx} cy={projected().cy} r={projected().R * 1.1} stroke="rgba(148,163,184,0.1)" stroke-width="0.6" stroke-dasharray="0.5 13"/>
                                <circle cx={projected().cx} cy={projected().cy} r={projected().R * 0.995} stroke="rgba(125,211,252,0.2)" stroke-width="0.65"/>
                            </g>
                            <circle class="vision-atmo" cx={projected().cx} cy={projected().cy} r={projected().R * 1.18} fill="url(#vision-atmo)" />
                            <circle cx={projected().cx} cy={projected().cy} r={projected().R} fill="#040b12" />

                            <g clip-path="url(#vision-globe-clip)">
                                <circle cx={projected().cx} cy={projected().cy} r={projected().R} fill="url(#vision-ocean)" />

                                <For each={GLOBE_WAVE_BANDS}>
                                    {(w) => {
                                        const gw = () => ({ cx: projected().cx, cy: projected().cy, r: projected().R });
                                        return (
                                            <path d={waveLine(gw(), w.y * projected().R, w.amp * projected().R, w.tilt * projected().R, 1)} fill="none" stroke="#67e8f9" stroke-opacity={w.opacity} stroke-width="0.8">
                                                <animate attributeName="d" values={`${waveLine(gw(), w.y * projected().R, w.amp * projected().R, w.tilt * projected().R, 1)};${waveLine(gw(), w.y * projected().R, w.amp * projected().R, w.tilt * projected().R, -1)};${waveLine(gw(), w.y * projected().R, w.amp * projected().R, w.tilt * projected().R, 1)}`} dur={w.dur} repeatCount="indefinite"/>
                                            </path>
                                        );
                                    }}
                                </For>

                                <g transform={`rotate(-13 ${projected().cx} ${projected().cy})`} fill="none" stroke="#7dd3fc" stroke-opacity="0.115" stroke-width="0.7">
                                    <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R * 0.22} ry={projected().R} />
                                    <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R * 0.48} ry={projected().R} />
                                    <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R * 0.74} ry={projected().R} />
                                    <ellipse cx={projected().cx} cy={projected().cy} rx={projected().R} ry={projected().R} stroke-opacity="0.2" />
                                    <For each={[-62, -38, -14, 12, 38, 62]}>
                                        {(lat) => {
                                            const rad = lat * Math.PI / 180;
                                            const y = () => projected().cy - Math.sin(rad) * projected().R;
                                            const half = () => Math.cos(rad) * projected().R;
                                            const sag = () => 4 + Math.cos(rad) * 14;
                                            return (
                                                <path d={`M ${(projected().cx - half()).toFixed(1)} ${y().toFixed(1)} Q ${projected().cx} ${(y() + sag()).toFixed(1)} ${(projected().cx + half()).toFixed(1)} ${y().toFixed(1)}`} />
                                            );
                                        }}
                                    </For>
                                </g>

                                <For each={projected().dots}>
                                    {(dot) => <circle cx={dot.sx} cy={dot.sy} r={dot.r} fill="#bae6fd" opacity={dot.opacity ?? dot.o} />}
                                </For>
                                <For each={projected().land || []}>
                                    {(dot) => <circle cx={dot.sx} cy={dot.sy} r={dot.r} fill="#7dd3fc" opacity={(dot.o ?? 1) * 0.82} />}
                                </For>
                                <For each={projected().cities || []}>
                                    {(dot) => <circle cx={dot.sx} cy={dot.sy} r={dot.r} fill="#fef3c7" opacity={dot.o} />}
                                </For>

                                <circle cx={projected().cx} cy={projected().cy} r={projected().R} fill="url(#vision-shade)" />
                                <ellipse cx={projected().cx - projected().R * 0.26} cy={projected().cy - projected().R * 0.38} rx={projected().R * 0.5} ry={projected().R * 0.26} fill="url(#vision-specular)" transform={`rotate(-28 ${projected().cx - projected().R * 0.26} ${projected().cy - projected().R * 0.38})`} />
                            </g>

                            <circle cx={projected().cx} cy={projected().cy} r={projected().R} fill="none" stroke="#7dd3fc" stroke-opacity="0.34" stroke-width="1.1" />
                            <circle cx={projected().cx} cy={projected().cy} r={projected().R + 2} fill="none" stroke="#38bdf8" stroke-opacity="0.045" stroke-width="4" />

                            {/* Real Vision data trails, great-circle network arcs and registry links. */}
                            <g class="vision-geo-paths" clip-path="url(#vision-globe-clip)" aria-hidden="true">
                                <For each={projectedArcs()}>
                                    {(arc) => <path d={arc.d} fill="none" stroke={arc.color} stroke-width={arc.width} stroke-opacity={arc.opacity + 0.18} stroke-linecap="round" />}
                                </For>
                            </g>
                            <g class="vision-network-arcs" clip-path="url(#vision-globe-clip)" aria-hidden="true">
                                <For each={geoLayer() === "network" ? geoArcs() : []}>
                                    {(arc) => (
                                        <Show when={arc.from && arc.to}>
                                            <circle r="2" fill="#fbbf24" filter="url(#vision-geo-glow)">
                                                <animateMotion dur="6.2s" repeatCount="indefinite" path={greatCircle(arc.from.lon, arc.from.lat, arc.to.lon, arc.to.lat, 28).filter((pt) => { const p = projectGeo(pt[0], pt[1], globeView(), projected().cx, projected().cy, projected().R); return p && p.z > 0.035; }).map((pt, i, arr) => { const p = projectGeo(pt[0], pt[1], globeView(), projected().cx, projected().cy, projected().R); return (i ? " L " : "M ") + p.x.toFixed(1) + " " + p.y.toFixed(1); }).join("")} />
                                            </circle>
                                        </Show>
                                    )}
                                </For>
                            </g>

                            {/* System graph edges projected onto the rotating globe. */}
                            <For each={projected().edges}>
                                {(edge, idx) => {
                                    const color = EDGE_COLOR[edge.kind] || "#64748b";
                                    const activeNode = () => highlightedNodeId();
                                    const touches = () => activeNode() && (edge.from === activeNode() || edge.to === activeNode());
                                    const pathId = "vision-path-" + safeId(edge.id);
                                    const isFlow = () => edge.kind !== "mount";
                                    const isToken = () => edge.kind === "token";
                                    const duration = () => (3 + (idx() % 4) * 0.65).toFixed(2) + "s";
                                    return (
                                        <g class={"vision-edge-group" + (touches() ? " is-touching" : "")} data-edge-kind={edge.kind}>
                                            <path id={pathId} d={edge.path} class={"vision-edge vision-edge-" + edge.kind} fill="none" stroke={color} stroke-width={touches() ? 1.8 : 1} stroke-opacity={touches() ? 0.8 : 0.3} stroke-linecap="round" filter="url(#vision-node-glow)" />
                                            <Show when={showFlow() && isFlow()}>
                                                <path d={edge.path} class={"vision-edge-flow vision-flow-" + edge.kind} fill="none" stroke={color} stroke-width={touches() ? 2 : 1.4} stroke-dasharray={isToken() ? "1 13" : "2 11"} stroke-linecap="round" style={{ "animation-duration": duration() }} />
                                                <circle r={graph().mobile ? 2.2 : 2.8} fill={color} class="vision-flow-dot">
                                                    <animateMotion dur={duration()} repeatCount="indefinite" begin={(-(idx() % 5) * 0.7).toFixed(1) + "s"}>
                                                        <mpath href={"#" + pathId} />
                                                    </animateMotion>
                                                </circle>
                                            </Show>
                                            <Show when={showFlow() && isToken()}>
                                                <circle r={graph().mobile ? 2.6 : 3.6} fill="#fde68a" class="vision-token-dot">
                                                    <animateMotion dur={(5 + (idx() % 3)).toFixed(1) + "s"} repeatCount="indefinite" begin="-1.4s">
                                                        <mpath href={"#" + pathId} />
                                                    </animateMotion>
                                                </circle>
                                            </Show>
                                        </g>
                                    );
                                }}
                            </For>

                            {/* Vision data geo points are rendered above the sphere so they stay hoverable. */}
                            <g class="vision-geo-layer">
                                <For each={projectedGeo()}>
                                    {(point) => {
                                        const selected = () => selectedGeoId() === point.id;
                                        return (
                                            <g class="vision-geo-mark">
                                                <Show when={selected()}>
                                                    <circle cx={point.sx} cy={point.sy} r={point.radius + 5} fill="none" stroke={point.color} stroke-opacity="0.55" stroke-width="0.8" stroke-dasharray="1.5 3">
                                                        <animate attributeName="r" values={`${point.radius + 3};${point.radius + 8};${point.radius + 3}`} dur="2.6s" repeatCount="indefinite" />
                                                    </circle>
                                                </Show>
                                                <circle
                                                    class={"vision-geo-point" + (selected() ? " is-selected" : "") + (hoverGeo()?.id === point.id ? " is-hover" : "")}
                                                    cx={point.sx}
                                                    cy={point.sy}
                                                    r={point.radius}
                                                    fill={point.color}
                                                    fill-opacity={point.opacity}
                                                    stroke={point.color}
                                                    stroke-width={selected() ? 1.2 : 0}
                                                    data-geo-id={point.id}
                                                    role="button"
                                                    aria-label={(point.name || "Point") + " · " + layerLabel(point.layer)}
                                                    onPointerEnter={() => setHoverGeo(point)}
                                                    onPointerLeave={() => { if (hoverGeo()?.id === point.id) setHoverGeo(null); }}
                                                    onPointerDown={(e) => { e.stopPropagation(); beginGeoPress(e, point); }}
                                                    onPointerUp={endNodePress}
                                                    onPointerCancel={endNodePress}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (lp.fired) { lp.fired = false; return; }
                                                        selectGeo(point);
                                                    }}
                                                    onDblClick={(e) => { e.stopPropagation(); focusGeo(point); }}
                                                    onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        selectGeo(point);
                                                        openMenuAt(e.clientX, e.clientY, geoMenuItems(point), point.name || "Point", (point.name || "Point") + " actions");
                                                    }}
                                                />
                                            </g>
                                        );
                                    }}
                                </For>
                            </g>

                            <Show when={hoverGeo()}>
                                {(hp) => {
                                    const pr = () => projectedGeo().find((p) => p.id === hp().id);
                                    return (
                                        <Show when={pr()}>
                                            {(p) => (
                                                <g class="vision-geo-tooltip" transform={`translate(${p().sx.toFixed(1)}, ${(p().sy - 14).toFixed(1)})`}>
                                                    <rect x="-58" y="-22" width="116" height="19" rx="9.5" fill="rgba(4,9,14,0.9)" stroke="rgba(255,255,255,0.12)" />
                                                    <text text-anchor="middle" y="-9" font-size="9" fill="#e2e8f0">{(hp().name || "Point").slice(0, 22)}</text>
                                                </g>
                                            )}
                                        </Show>
                                    );
                                }}
                            </Show>
                        </svg>

                        <For each={projected().nodes.filter((n) => !n.hidden)}>
                            {(node) => {
                                const Icon = KIND_ICON[node.kind] || Box;
                                const color = KIND_COLOR[node.kind] || "#94a3b8";
                                const active = () => highlightedNodeId() === node.id;
                                const selected = () => selectedNodeId() === node.id;
                                const dim = () => highlightedNodeId() && !active();
                                const orbSize = () => (node.r || 14) * 2;
                                const iconSize = () => (graph().mobile ? 13 : 16);
                                return (
                                    <button
                                        type="button"
                                        id={"vision-node-" + safeId(node.id)}
                                        data-vision-node={node.id}
                                        class={"vision-node vision-node-" + node.kind + (node.clusterId === "core" ? " is-anchor" : "") + (active() ? " is-active" : "") + (selected() ? " is-selected" : "") + (dim() ? " is-dim" : "") + (node.isolated ? " is-isolated" : "")}
                                        style={{ left: node.x + "px", top: node.y + "px", "--node-color": color, "--orb-size": orbSize() + "px", "z-index": 2 + (node.zIndex || 10), opacity: dim() ? 0.26 : (node.opacity ?? 1) }}
                                        aria-label={node.label + " · " + node.sub + ". Long press for actions."}
                                        title={node.meta || node.label}
                                        onPointerDown={(e) => beginNodePress(e, node)}
                                        onPointerMove={moveNodePress}
                                        onPointerUp={endNodePress}
                                        onPointerCancel={endNodePress}
                                        onPointerLeave={endNodePress}
                                        onClick={(e) => {
                                            if (lp.fired) {
                                                lp.fired = false;
                                                e.preventDefault();
                                                e.stopPropagation();
                                                return;
                                            }
                                            setSelectedNodeId(node.id);
                                            setSelectedEntryId(null);
                                            setSelectedGeoId(null);
                                            setSelectedGraphNodeId(null);
                                        }}
                                        onDblClick={() => openVisionNode(node)}
                                        onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            openMenuAt(e.clientX, e.clientY, nodeMenuItems(node), node.label, node.label + " actions");
                                        }}
                                    >
                                        <Show when={node.isolated}>
                                            <span class="vision-node-orbit" aria-hidden="true" />
                                        </Show>
                                        <span class="vision-node-orb">
                                            <Dynamic component={Icon} style={{ width: iconSize() + "px", height: iconSize() + "px" }} />
                                        </span>
                                        <span class="vision-node-label">{node.label}</span>
                                        <Show when={node.badge}>
                                            <span class="vision-node-badge">{node.badge}</span>
                                        </Show>
                                    </button>
                                );
                            }}
                        </For>
                    </div>
                </Show>

                {/* ── Graph mode: real relationship graph of the active Vision data layer ── */}
                <Show when={viewMode() === "graph"}>
                    <div class="vision-graph-stage absolute inset-0 z-10 overflow-hidden select-none">
                        <div
                            class="vision-graph-world absolute inset-0 origin-top-left"
                            style={{ transform: `translate(${graphView().x}px, ${graphView().y}px) scale(${graphView().k})` }}
                        >
                            <svg class="pointer-events-none absolute inset-0 overflow-visible" width={mongoGraphLayout().width} height={mongoGraphLayout().height} viewBox={`0 0 ${mongoGraphLayout().width} ${mongoGraphLayout().height}`} aria-hidden="true">
                                <For each={mongoGraphLayout().edges}>
                                    {(edge) => {
                                        const color = layerColor(graphLayer());
                                        const path = () => `M ${edge.x1} ${edge.y1} Q ${edge.cx} ${edge.cy} ${edge.x2} ${edge.y2}`;
                                        const touched = () => {
                                            const sel = selectedGraphNodeId();
                                            return !!sel && (edge.from === sel || edge.to === sel);
                                        };
                                        const other = () => {
                                            const sel = selectedGraphNodeId();
                                            return sel && (edge.from === sel ? edge.to : edge.from) || null;
                                        };
                                        return (
                                            <g class={"vision-gedge-group" + (touched() ? " is-touching" : "")}>
                                                <path d={path()} fill="none" stroke={color} stroke-width={touched() ? 1.5 : 0.9} stroke-opacity={touched() ? 0.72 : 0.2} stroke-linecap="round" />
                                                <Show when={touched() && showFlow()}>
                                                    <path d={path()} fill="none" stroke={color} stroke-width="1.6" stroke-opacity="0.86" stroke-dasharray="2 10" stroke-linecap="round" class="vision-gedge-flow" />
                                                    <circle r="2.2" fill={color} class="vision-flow-dot">
                                                        <animateMotion dur="3.6s" repeatCount="indefinite" path={path()} />
                                                    </circle>
                                                </Show>
                                                <Show when={other() && edge.label}>
                                                    <text class="vision-gedge-label" x={(edge.x1 + edge.x2) / 2} y={(edge.y1 + edge.y2) / 2 - 4} text-anchor="middle" font-size="8">{edge.label}</text>
                                                </Show>
                                            </g>
                                        );
                                    }}
                                </For>
                            </svg>
                            <For each={mongoGraphLayout().nodes}>
                                {(node) => {
                                    const color = layerColor(node.layer || graphLayer());
                                    const active = () => selectedGraphNodeId() === node.id;
                                    const dim = () => !!selectedGraphNodeId() && !active() && !(mongoGraphLayout().edges || []).some((e) => (e.from === selectedGraphNodeId() && e.to === node.id) || (e.to === selectedGraphNodeId() && e.from === node.id));
                                    const hub = () => ["country", "language", "service", "src", "kind", "shop", "sender"].includes(node.kind) || (node.weight || 0) >= 36;
                                    const hasGeo = () => Number.isFinite(Number(node.lon ?? node.geo?.lon)) && Number.isFinite(Number(node.lat ?? node.geo?.lat));
                                    return (
                                        <button
                                            type="button"
                                            class={"vision-gnode" + (active() ? " is-active" : "") + (dim() ? " is-dim" : "") + (hub() ? " is-hub" : "")}
                                            data-graph-node={node.id}
                                            style={{ left: node.x + "px", top: node.y + "px", "--node-color": color, "--orb-size": (node.r * 2 + (hub() ? 5 : 0)) + "px", "z-index": 5 + Math.round((node.weight || 1) * 2) }}
                                            aria-label={node.label + " · " + (node.sub || node.kind)}
                                            title={(node.meta || node.label) + "\n" + (node.sub || "")}
                                            onPointerDown={(e) => beginGraphPress(e, node)}
                                            onPointerMove={moveNodePress}
                                            onPointerUp={endNodePress}
                                            onPointerCancel={endNodePress}
                                            onPointerLeave={endNodePress}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                if (lp.fired) { lp.fired = false; e.preventDefault(); return; }
                                                setSelectedGraphNodeId(node.id);
                                                setSelectedNodeId(null);
                                                setSelectedGeoId(null);
                                                setSelectedEntryId(null);
                                            }}
                                            onDblClick={(e) => {
                                                e.stopPropagation();
                                                if (hasGeo())
                                                    showOnGlobe({ ...node, layer: graphLayer(), lon: node.lon ?? node.geo?.lon, lat: node.lat ?? node.geo?.lat, color });
                                            }}
                                            onContextMenu={(e) => {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                setSelectedGraphNodeId(node.id);
                                                openMenuAt(e.clientX, e.clientY, graphNodeMenuItems(node), node.label, node.label + " graph actions");
                                            }}
                                        >
                                            <span class="vision-gnode-orb" />
                                            <span class="vision-gnode-label">{node.label}</span>
                                            <Show when={node.weight != null}>
                                                <span class="vision-gnode-sub">{node.sub || formatNumber(Math.round(node.weight))}</span>
                                            </Show>
                                        </button>
                                    );
                                }}
                            </For>
                        </div>
                        <Show when={mongoGraph().loading || mongoGraph().error || (mongoGraph().layer === graphLayer() && !mongoGraph().loading && !mongoGraph().nodes.length)}>
                            <div class="vision-state-card vision-glass pointer-events-auto">
                                <Show when={mongoGraph().loading} fallback={
                                    <Show when={mongoGraph().error || mongo().status === "offline"} fallback={
                                        <>
                                            <Database class="size-4 text-cyan-300/80" />
                                            <span class="text-[11px] text-muted-foreground">No real relationships found in {layerLabel(graphLayer())} yet.</span>
                                        </>
                                    }>
                                        <>
                                            <CircleAlert class="size-4 text-amber-300/80" />
                                            <span class="text-[11px] text-muted-foreground">
                                                {mongo().status === "offline" ? "Vision data unavailable — retry to load relationships." : (mongoGraph().error || "Data unavailable")}
                                            </span>
                                            <button type="button" class="vision-filter-chip is-active" onClick={() => fetchGraph(graphLayer())}>Retry</button>
                                        </>
                                    </Show>
                                }>
                                    <RefreshCw class="size-4 animate-spin text-cyan-300/80" />
                                    <span class="text-[11px] text-muted-foreground">Loading {layerLabel(graphLayer())} relationships…</span>
                                </Show>
                            </div>
                        </Show>
                        <div class="vision-graph-legend pointer-events-none">
                            <span class="vision-mode-symbol">⌘</span>
                            <span>{layerLabel(graphLayer())} graph</span>
                            <span class="text-muted-foreground/60">· {mongoGraph().nodes.length} nodes · {mongoGraph().edges.length} real edges · drag to pan · scroll to zoom</span>
                        </div>
                    </div>
                </Show>

                {/* ── Orbital timeline mode ── */}
                <Show when={viewMode() === "orbit"}>
                    <OrbitalTimeline
                        items={timelineMarks}
                        onSelect={(item, fly) => {
                            if (fly && item && Number.isFinite(Number(item.lon)) && Number.isFinite(Number(item.lat)) && item.lon !== null && item.lat !== null) {
                                onTimelineEntry(item);
                                showOnGlobe({ ...item, name: item.title, kind: item.kind, layer: item.layer, color: item.color });
                            }
                            else {
                                onTimelineEntry(item, true);
                            }
                        }}
                        onClose={() => setCanvasMode("globe")}
                    />
                </Show>
            </div>

            {/* ── View modes + data layer control ── */}
            <div class="vision-modes absolute top-16 left-3 z-20 flex max-w-[calc(100%-5.25rem)] flex-wrap items-center gap-1.5">
                <div class="vision-segment vision-glass" role="tablist" aria-label="Vision view mode">
                    <For each={MODE_TABS}>
                        {(m) => (
                            <button
                                type="button"
                                role="tab"
                                class={"vision-segment-btn" + (viewMode() === m.id ? " is-active" : "")}
                                aria-selected={viewMode() === m.id}
                                title={MODE_META[m.id].hint}
                                onClick={() => setCanvasMode(m.id)}
                            >
                                <span class="vision-mode-symbol" aria-hidden="true">{m.symbol}</span>
                                <Dynamic component={m.icon} class="size-3.5" />
                                <span>{m.label}</span>
                            </button>
                        )}
                    </For>
                </div>
                <Show when={viewMode() === "globe"}>
                    <div class="vision-segment vision-glass" role="group" aria-label="Globe data layer">
                        <For each={GEO_LAYERS}>
                            {(l) => {
                                const count = () => {
                                    const m = mongo();
                                    if (l.id === "places")
                                        return m.places?.points?.length || (m.places?.total ? m.places.total : 0);
                                    if (l.id === "network")
                                        return m.network?.points?.length || m.network?.countries?.length || 0;
                                    return m.events?.points?.length || 0;
                                };
                                return (
                                    <button
                                        type="button"
                                        class={"vision-segment-btn vision-layer-btn" + (geoLayer() === l.id ? " is-active" : "")}
                                        style={{ "--layer-color": l.color }}
                                        aria-pressed={geoLayer() === l.id}
                                        title={l.hint}
                                        onClick={() => chooseGeoLayer(l.id)}
                                    >
                                        <span class="size-1.5 rounded-full" style={{ background: l.color }} />
                                        <span>{l.label}</span>
                                        <Show when={count() > 0}>
                                            <span class="vision-layer-count">{count() > 999 ? Math.round(count() / 1000) + "k" : count()}</span>
                                        </Show>
                                    </button>
                                );
                            }}
                        </For>
                    </div>
                </Show>
                <Show when={viewMode() === "graph"}>
                    <div class="vision-segment vision-glass vision-segment-scroll" role="group" aria-label="Graph layer">
                        <For each={TIMELINE_LAYERS}>
                            {(l) => (
                                <button
                                    type="button"
                                    class={"vision-segment-btn vision-layer-btn" + (graphLayer() === l.id ? " is-active" : "")}
                                    style={{ "--layer-color": layerColor(l.id) }}
                                    aria-pressed={graphLayer() === l.id}
                                    title={layerLabel(l.id) + " · " + (VISION_LAYERS.find((x) => x.id === l.id)?.hint || "")}
                                    onClick={() => chooseTimelineLayer(l.id)}
                                >
                                    <span class="size-1.5 rounded-full" style={{ background: layerColor(l.id) }} />
                                    <span>{l.label}</span>
                                </button>
                            )}
                        </For>
                    </div>
                </Show>
                <Show when={mongo().status === "offline"}>
                    <button
                        type="button"
                        class="vision-data-pill"
                        title="Vision data source unavailable — click to retry"
                        onClick={() => {
                            setMongo((m) => ({ ...m, status: "idle", error: "" }));
                            requestedGeo.clear();
                            loadOverview();
                            loadGeo(geoLayer());
                            if (tlLayer() !== "system")
                                loadTimeline(tlLayer());
                        }}
                    >
                        <Database class="size-3" /> data unavailable · retry
                    </button>
                </Show>
            </div>

            {/* HUD: telemetry and active source. */}
            <div class="vision-hud pointer-events-none absolute top-[108px] left-3 z-20 flex max-w-[calc(100%-5.5rem)] flex-col gap-1.5 font-mono text-[9px] leading-none text-muted-foreground/75">
                <div class="pointer-events-auto flex items-center gap-2">
                    <span class={"size-1.5 shrink-0 rounded-full " + (S.mesh.status === "connected" ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" : S.mesh.status === "connecting" ? "bg-amber-400" : "bg-zinc-500")} />
                    <span class="tracking-[0.16em] uppercase text-foreground/70">mesh {S.mesh.status === "connected" ? "live" : (S.mesh.status || "idle")}</span>
                    <span class="h-2.5 w-px bg-white/10"/>
                    <span>{(S.devices || []).filter((d) => d.state === "Online").length} peers</span>
                </div>
                <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span>{graph().clusters.length} clusters</span>
                    <span>{graph().nodes.length} nodes</span>
                    <span>{graph().edges.length} edges</span>
                    <span class="hidden sm:inline text-cyan-200/55">{Number(S.mesh?.stats?.inbound || 0) + Number(S.mesh?.stats?.outbound || 0)} pkts</span>
                    <span class="hidden sm:inline text-amber-200/55">{(S.wallet?.transactions || []).length} tok</span>
                </div>
                <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <Show when={viewMode() === "globe"}>
                        <span class="text-cyan-200/60">globe {Math.round(wrapLon(globeView().lon0))}° / {Math.round(globeView().lat0)}° · {globeView().zoom.toFixed(2)}×</span>
                    </Show>
                    <span class="text-sky-200/60">{layerLabel(tlLayer())} · {timelineMarks().length} marks</span>
                    <Show when={mongo().status === "ready"}>
                        <span class="text-emerald-300/65">data live</span>
                    </Show>
                    <Show when={mongo().status === "offline"}>
                        <span class="text-amber-300/70">data unavailable</span>
                    </Show>
                </div>
            </div>

            {/* Selected-node inspector: floating glass drawer. */}
            <Show when={selectedNode()}>
                {(node) => (
                    <div class="vision-inspector vision-glass pointer-events-auto absolute top-16 right-3 z-30 flex w-[min(310px,calc(100%-1.5rem))] items-start gap-2.5 rounded-[22px] p-3">
                        <span class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full" style={{ background: "color-mix(in srgb, " + (KIND_COLOR[node().kind] || "#94a3b8") + " 18%, transparent)", color: KIND_COLOR[node().kind] || "#94a3b8" }}>
                            <Dynamic component={KIND_ICON[node().kind] || Box} class="size-4" />
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block truncate text-[12px] font-medium text-foreground">{node().label}</span>
                            <span class="mt-0.5 block text-[10.5px] leading-relaxed text-muted-foreground">{node().meta || node().sub}</span>
                        </span>
                        <span class="flex shrink-0 items-center gap-0.5">
                            <button type="button" class="vision-icon-btn" title="Open" aria-label={"Open " + node().label} onClick={() => openVisionNode(node())}><ArrowUpRight class="size-3.5" /></button>
                            <button type="button" class="vision-icon-btn" title="Close inspector" aria-label="Close inspector" onClick={() => setSelectedNodeId(null)}><X class="size-3.5" /></button>
                        </span>
                    </div>
                )}
            </Show>

            {/* Selected Vision data geo point inspector. */}
            <Show when={selectedGeo()}>
                {(point) => (
                    <div class="vision-inspector vision-glass pointer-events-auto absolute top-16 right-3 z-30 flex w-[min(320px,calc(100%-1.5rem))] items-start gap-2.5 rounded-[22px] p-3" style={{ "--inspector-color": point().color || layerColor(point().layer) }}>
                        <span class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full" style={{ background: "color-mix(in srgb, " + (point().color || layerColor(point().layer)) + " 18%, transparent)", color: point().color || layerColor(point().layer) }}>
                            <Show when={point().kind === "country" || point().kind === "rir"} fallback={<MapPin class="size-4" />}>
                                <Network class="size-4" />
                            </Show>
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="flex items-center gap-1.5">
                                <span class="truncate text-[12px] font-medium text-foreground">{point().name}</span>
                                <span class="vision-kind-tag">{point().kind || "point"}</span>
                            </span>
                            <span class="mt-0.5 block font-mono text-[9.5px] text-muted-foreground">{Number(point().lat).toFixed(3)}, {Number(point().lon).toFixed(3)}</span>
                            <Show when={point().layer === "places"}>
                                <span class="mt-1 block text-[10.5px] leading-relaxed text-muted-foreground">{formatNumber(point().count || 1)} observation{(point().count || 1) === 1 ? "" : "s"}{point().unique ? " · " + formatNumber(point().unique) + " unique" : ""}{point().source ? " · " + point().source : ""}</span>
                            </Show>
                            <Show when={point().layer === "network"}>
                                <span class="mt-1 block text-[10.5px] leading-relaxed text-muted-foreground">
                                    {point().kind === "rir"
                                        ? (point().countries || point().count || 0) + " countries mapped to this registry"
                                        : formatNumber(point().services || 0) + " services · " + (point().asns || 0) + " ASNs" + (point().avgRtt ? " · avg RTT " + Math.round(point().avgRtt) + " ms" : "")}
                                </span>
                            </Show>
                            <Show when={point().layer === "events"}>
                                <span class="mt-1 block text-[10.5px] leading-relaxed text-muted-foreground">{formatNumber(point().count || 1)} coordinate event{(point().count || 1) === 1 ? "" : "s"} recorded</span>
                            </Show>
                            <Show when={point().first || point().last}>
                                <span class="mt-1 block font-mono text-[9px] text-muted-foreground/70">{point().first ? formatFull(point().first) : ""}{point().last && point().last !== point().first ? " → " + formatFull(point().last) : ""}</span>
                            </Show>
                            <span class="mt-2 flex flex-wrap items-center gap-1">
                                <button type="button" class="vision-inspector-action" title="Fly to point" onClick={() => focusGeo(point())}><LocateFixed class="size-3" /> Fly</button>
                                <button type="button" class="vision-inspector-action" title="Trace in timeline" onClick={() => traceGeo(point())}><Activity class="size-3" /> Timeline</button>
                                <button type="button" class="vision-inspector-action" title="Copy coordinates" onClick={() => void copyText(Number(point().lat).toFixed(4) + ", " + Number(point().lon).toFixed(4), "Coordinates copied")}><Copy class="size-3" /> Copy</button>
                            </span>
                        </span>
                        <button type="button" class="vision-icon-btn shrink-0" title="Close inspector" aria-label="Close geo inspector" onClick={() => setSelectedGeoId(null)}><X class="size-3.5" /></button>
                    </div>
                )}
            </Show>

            {/* Selected Vision data graph node inspector. */}
            <Show when={selectedGraphNode()}>
                {(node) => {
                    const color = () => layerColor(node().layer || graphLayer());
                    const hasGeo = () => Number.isFinite(Number(node().lon ?? node().geo?.lon)) && Number.isFinite(Number(node().lat ?? node().geo?.lat));
                    return (
                        <div class="vision-inspector vision-glass pointer-events-auto absolute top-16 right-3 z-30 flex w-[min(320px,calc(100%-1.5rem))] items-start gap-2.5 rounded-[22px] p-3" style={{ "--inspector-color": color() }}>
                            <span class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full" style={{ background: "color-mix(in srgb, " + color() + " 18%, transparent)", color: color() }}>
                                <GitBranch class="size-4" />
                            </span>
                            <span class="min-w-0 flex-1">
                                <span class="flex items-center gap-1.5">
                                    <span class="truncate text-[12px] font-medium text-foreground">{node().label}</span>
                                    <span class="vision-kind-tag">{node().kind}</span>
                                </span>
                                <span class="mt-0.5 block text-[10.5px] leading-relaxed text-muted-foreground">{node().sub || node().meta}</span>
                                <span class="mt-1 block font-mono text-[9px] break-all text-muted-foreground/70">{node().meta && node().sub ? node().meta : node().id}</span>
                                <Show when={node().weight != null}>
                                    <span class="mt-1 block font-mono text-[9px] text-muted-foreground/70">weight {formatNumber(Math.round(Number(node().weight)))} · layer {layerLabel(node().layer || graphLayer())}</span>
                                </Show>
                                <span class="mt-2 flex flex-wrap items-center gap-1">
                                    <Show when={hasGeo()}>
                                        <button type="button" class="vision-inspector-action" onClick={() => showOnGlobe({ ...node(), layer: graphLayer(), lon: node().lon ?? node().geo?.lon, lat: node().lat ?? node().geo?.lat, color: color() })}><Globe class="size-3" /> Globe</button>
                                    </Show>
                                    <button type="button" class="vision-inspector-action" onClick={() => void copyText(node().meta || node().label || node().id, "Graph node copied")}><Copy class="size-3" /> Copy</button>
                                </span>
                            </span>
                            <button type="button" class="vision-icon-btn shrink-0" title="Close inspector" aria-label="Close graph inspector" onClick={() => setSelectedGraphNodeId(null)}><X class="size-3.5" /></button>
                        </div>
                    );
                }}
            </Show>

            {/* Selected Vision data timeline event inspector. */}
            <Show when={selectedMongoEvent()}>
                {(ev) => {
                    const color = () => ev().color || layerColor(ev().layer);
                    const hasGeo = () => ev().lon != null && ev().lat != null && Number.isFinite(Number(ev().lon)) && Number.isFinite(Number(ev().lat));
                    return (
                        <div class="vision-inspector vision-glass pointer-events-auto absolute top-16 right-3 z-30 flex w-[min(320px,calc(100%-1.5rem))] items-start gap-2.5 rounded-[22px] p-3" style={{ "--inspector-color": color() }}>
                            <span class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full" style={{ background: "color-mix(in srgb, " + color() + " 18%, transparent)", color: color() }}>
                                <Activity class="size-4" />
                            </span>
                            <span class="min-w-0 flex-1">
                                <span class="flex items-center gap-1.5">
                                    <span class="truncate text-[12px] font-medium text-foreground">{ev().title}</span>
                                    <span class="vision-kind-tag">{layerLabel(ev().layer)}</span>
                                </span>
                                <span class="mt-0.5 block text-[10.5px] leading-relaxed text-muted-foreground">{ev().detail || ev().body || ev().kind}</span>
                                <span class="mt-1 block font-mono text-[9px] text-muted-foreground/70">{formatFull(ev().ts)}</span>
                                <Show when={ev().meta}>
                                    <span class="mt-1 block font-mono text-[9px] break-all text-muted-foreground/60">{ev().meta}</span>
                                </Show>
                                <span class="mt-2 flex flex-wrap items-center gap-1">
                                    <Show when={hasGeo()}>
                                        <button type="button" class="vision-inspector-action" onClick={() => onTimelineEntry(ev())}><Globe class="size-3" /> Globe</button>
                                    </Show>
                                    <button type="button" class="vision-inspector-action" onClick={() => void copyText(ev().title || ev().id, "Event copied")}><Copy class="size-3" /> Copy</button>
                                </span>
                            </span>
                            <button type="button" class="vision-icon-btn shrink-0" title="Close inspector" aria-label="Close event inspector" onClick={() => setSelectedEntryId(null)}><X class="size-3.5" /></button>
                        </div>
                    );
                }}
            </Show>

            <div class="vision-tools absolute top-1/2 right-3 z-20 flex -translate-y-1/2 flex-col items-center gap-1">
                <button type="button" class={"vision-tool" + (showFlow() ? " is-on" : "")} title={showFlow() ? "Pause packet and token movement" : "Show packet and token movement"} aria-label="Toggle traffic animation" aria-pressed={showFlow()} onClick={() => setShowFlow((v) => !v)}>
                    <Activity class="size-3.5" />
                </button>
                <button type="button" class={"vision-tool" + (fluidOn() ? " is-on" : "")} title={fluidOn() ? "Turn off fluid background" : "Turn on fluid background"} aria-label="Toggle fluid background" aria-pressed={fluidOn()} onClick={() => toggleFluid()}>
                    <Droplets class="size-3.5" />
                </button>
                <button type="button" class="vision-tool" title="Open assistant wall" aria-label="Open assistant wall" onClick={() => setWallOpen(true)}>
                    <MessageCircle class="size-3.5" />
                </button>
                <button type="button" class="vision-tool" title="Recenter view" aria-label="Recenter graph" onClick={recenter}>
                    <Crosshair class="size-3.5" />
                </button>
            </div>

            {/* Response chat heads + unread conversation heads. */}
            <div class="vision-heads pointer-events-none absolute right-3 bottom-[204px] z-30 flex max-w-[calc(100%-1.5rem)] flex-col items-end gap-2">
                <For each={chatHeads()}>
                    {(head) => {
                        const isResponse = () => head.kind === "response";
                        const meta = () => (isResponse() ? head : { title: head.title, text: head.text, unread: head.unread });
                        return (
                            <div class="vision-head-row flex items-center gap-2">
                                <Show when={isResponse() && head.open}>
                                    <div class="vision-head-panel pointer-events-auto">
                                        <div class="flex items-start gap-2">
                                            <div class="min-w-0 flex-1">
                                                <div class="flex items-center gap-1.5">
                                                    <Sparkles class="size-3 text-cyan-300" />
                                                    <span class="truncate text-[11px] font-medium text-foreground">{head.title}</span>
                                                </div>
                                                <p class="mt-1 max-h-[154px] overflow-y-auto text-[11px] leading-relaxed whitespace-pre-wrap text-foreground/80">{head.text}</p>
                                                <Show when={head.detail}>
                                                    <p class="mt-1 font-mono text-[9.5px] break-all text-muted-foreground/75">{head.detail}</p>
                                                </Show>
                                            </div>
                                            <button type="button" class="vision-icon-btn shrink-0" title="Dismiss" aria-label="Dismiss response" onClick={() => dismissVisionHead(head.id)}>
                                                <X class="size-3" />
                                            </button>
                                        </div>
                                    </div>
                                </Show>
                                <button
                                    type="button"
                                    class={"vision-chat-head pointer-events-auto" + (isResponse() ? " is-response" : " is-chat") + (isResponse() && head.open ? " is-open" : "")}
                                    title={isResponse() ? "Vision response · " + head.title : "Open chat with " + head.title}
                                    aria-label={isResponse() ? "Open Vision response: " + head.title : "Open chat with " + head.title}
                                    onClick={() => isResponse() ? closePanel(head.id) : closePanel(head.id)}
                                >
                                    <Show when={isResponse()} fallback={<span class="text-[11px] font-semibold text-white">{String(meta().title || "?").slice(0, 1).toUpperCase()}</span>}>
                                        <Sparkles class="size-4" />
                                    </Show>
                                    <Show when={!isResponse() && Number(head.unread) > 0}>
                                        <span class="vision-head-badge">{Number(head.unread) > 9 ? "9+" : head.unread}</span>
                                    </Show>
                                </button>
                            </div>
                        );
                    }}
                </For>
            </div>

            {/* Bottom data layer: floating glass timeline scrubber + prompt entry. */}
            <div class="vision-dock pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3 pb-3 sm:px-4">
                <div class={"vision-timeline-shell" + (suggestionsOpen() ? " is-tucked" : "")} aria-hidden={suggestionsOpen()}>
                <div class="vision-timeline-panel vision-glass pointer-events-auto mx-auto w-full max-w-[1080px] rounded-[26px] p-2.5">
                    <div class="mb-1.5 flex items-center gap-2 px-1">
                        <span class="flex shrink-0 items-center gap-1.5 text-[10px] font-semibold tracking-[0.13em] text-muted-foreground uppercase">
                            <Activity class="size-3" /> Timeline
                        </span>
                        <div class="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
                            <button
                                type="button"
                                class={"vision-filter-chip" + (tlLayer() === "system" ? " is-active" : "")}
                                aria-pressed={tlLayer() === "system"}
                                onClick={() => setTimelineSource("system")}
                            >System</button>
                            <For each={TIMELINE_LAYERS}>
                                {(l) => (
                                    <button
                                        type="button"
                                        class={"vision-filter-chip" + (tlLayer() === l.id ? " is-active" : "")}
                                        style={{ "--chip-color": layerColor(l.id) }}
                                        aria-pressed={tlLayer() === l.id}
                                        title={(VISION_LAYERS.find((x) => x.id === l.id)?.hint || "")}
                                        onClick={() => chooseTimelineLayer(l.id)}
                                    >{l.label}</button>
                                )}
                            </For>
                        </div>
                        <button
                            type="button"
                            class={"vision-tl-play" + (timelinePlaying() ? " is-on" : "")}
                            aria-label={timelinePlaying() ? "Pause timeline" : "Play timeline"}
                            aria-pressed={timelinePlaying()}
                            title={timelinePlaying() ? "Pause auto-play along the timeline" : "Auto-play along the timeline"}
                            onClick={() => setTimelinePlaying((v) => !v)}
                        >
                            <Dynamic component={timelinePlaying() ? Pause : Play} class="size-3" />
                        </button>
                        <span class="hidden shrink-0 font-mono text-[9.5px] text-muted-foreground/65 sm:inline">
                            {mongoTimeline().loading && tlLayer() !== "system" ? "streaming…" : timelineMarks().length + " marks · drag / scroll"}
                        </span>
                    </div>
                    <Show when={tlLayer() === "system"}>
                        <div class="mb-1 flex items-center gap-1.5 overflow-x-auto px-1">
                            <div class="flex min-w-0 items-center gap-0.5">
                                <For each={TL_FILTERS}>
                                    {(f) => (
                                        <button type="button" class={"vision-filter-chip" + (kindFilter() === f.id && !traceNodeId() ? " is-active" : "")} aria-pressed={kindFilter() === f.id} onClick={() => {
                                            setKindFilter(f.id);
                                            setTraceNodeId(null);
                                        }}>{f.label}</button>
                                    )}
                                </For>
                            </div>
                            <Show when={traceNodeId()}>
                                <button type="button" class="vision-trace-chip" title="Clear trace filter" onClick={() => setTraceNodeId(null)}>
                                    trace: {(nodeMap().get(traceNodeId())?.label || traceNodeId()).slice(0, 18)} <X class="size-2.5" />
                                </button>
                            </Show>
                        </div>
                    </Show>
                    <div ref={timelineEl} class="vision-timeline-track flex gap-1.5 overflow-x-auto pb-0.5" role="list" aria-label="Vision timeline" tabindex="0" onKeyDown={timelineKey} onPointerDown={timelineDown} onPointerMove={timelineMove} onPointerUp={timelineUp} onPointerCancel={timelineUp} onWheel={timelineWheel}>
                        <Show when={timelineMarks().length} fallback={<div class="flex h-[58px] w-full items-center justify-center px-3 text-[11px] text-muted-foreground">{(mongoTimeline().loading && tlLayer() !== "system") ? "Loading " + layerLabel(tlLayer()) + " timeline…" : tlLayer() !== "system" && mongo().status === "offline" ? "Vision data unavailable — timeline unavailable." : "No timeline marks for this layer yet."}</div>}>
                            <For each={timelineMarks()}>
                                {(entry) => {
                                    const meta = TL_META[entry.kind] || { label: layerLabel(entry.layer || tlLayer()), color: entry.color || layerColor(entry.layer || tlLayer()) };
                                    const active = () => selectedEntryId() === entry.id;
                                    return (
                                        <button type="button" role="listitem" id={"vision-tl-" + safeId(entry.id)} class={"vision-tl-mark shrink-0" + (active() ? " is-active" : "")} style={{ "--mark-color": entry.color || meta.color }} title={entry.title + " · " + (entry.detail || meta.label)} aria-label={(entry.time || timelineLabel(entry.ts)) + " " + meta.label + ": " + entry.title} aria-pressed={active()} onClick={() => {
                                            if (tlDrag.moved)
                                                return;
                                            onTimelineEntry(entry);
                                        }}>
                                            <span class="flex items-center gap-1.5">
                                                <span class="vision-tl-dot" />
                                                <span class="font-mono text-[9px] text-muted-foreground/75">{entry.time || timelineLabel(entry.ts)}</span>
                                                <span class="truncate text-[10px] font-medium text-foreground/85">{entry.title}</span>
                                            </span>
                                            <span class="mt-0.5 block truncate text-[9.5px] text-muted-foreground/75">{entry.detail || meta.label}</span>
                                        </button>
                                    );
                                }}
                            </For>
                        </Show>
                    </div>
                    </div>
                </div>

                <div ref={composerRef} class="vision-composer-wrap pointer-events-auto relative mx-auto mt-2 w-full max-w-[820px]">
                    <Show when={suggestionsOpen()}>
                        <div class="vision-command-deck pointer-events-auto">
                            <div class="flex items-center justify-between px-2 pb-1 font-mono text-[8.5px] tracking-[0.16em] text-muted-foreground/55 uppercase">
                                <span class="flex items-center gap-1.5">
                                    <span class="vision-deck-mode-symbol" aria-hidden="true">{composerMode().symbol}</span>
                                    <span>autocomplete · {composerMode().label}</span>
                                </span>
                                <span>↑↓ browse · tab complete · enter execute</span>
                            </div>
                            <div class="vision-command-list" role="listbox" aria-label="Vision prompt autocomplete">
                                <For each={promptHints()}>
                                    {(h, i) => (
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={i() === suggestIndex()}
                                            class={"vision-command-row" + (i() === suggestIndex() && (suggestTouched() || prompt().trim()) ? " is-selected" : "")}
                                            title={h.cmd}
                                            onMouseEnter={() => { setSuggestIndex(i()); setSuggestTouched(true); }}
                                            onMouseDown={(e) => {
                                                e.preventDefault();
                                                setSuggestTouched(false);
                                                sendPrompt(h.cmd);
                                            }}
                                        >
                                            <span class="vision-command-glyph" aria-hidden="true">{h.symbol}</span>
                                            <Dynamic component={h.icon} class="size-3.5 shrink-0 text-cyan-300/70"/>
                                            <span class="min-w-0 flex-1 truncate text-[11px] text-foreground/85">{h.label}</span>
                                            <span class="shrink-0 font-mono text-[8.5px] text-muted-foreground/50">{h.hint}</span>
                                            <span class="hidden shrink-0 font-mono text-[9px] text-muted-foreground/40 sm:inline">{h.cmd}</span>
                                            <Show when={i() === suggestIndex() && suggestTouched()}>
                                                <CornerDownLeft class="size-3 shrink-0 text-cyan-300/70" />
                                            </Show>
                                        </button>
                                    )}
                                </For>
                            </div>
                        </div>
                    </Show>
                    <Show when={appearanceOpen()}>
                        <div class="vision-appearance vision-glass" role="dialog" aria-label="Prompt appearance">
                            <div class="flex items-center justify-between gap-3">
                                <span class="vision-appearance-title"><Palette class="size-3" /> Accent &amp; opacity</span>
                                <button type="button" class="vision-icon-btn" aria-label="Close appearance picker" onClick={() => setAppearanceOpen(false)}><X class="size-3" /></button>
                            </div>
                            <div class="mt-2 flex items-center justify-between gap-2">
                                <span class="font-mono text-[9px] text-muted-foreground/70 uppercase tracking-[0.12em]">Accent</span>
                                <div class="vision-swatches" role="group" aria-label="Accent color">
                                    <For each={ACCENTS}>
                                        {(a) => (
                                            <button
                                                type="button"
                                                class={"vision-swatch" + (accent() === a.id ? " is-active" : "")}
                                                style={{ "--swatch": a.color }}
                                                aria-label={"Accent " + a.label}
                                                aria-pressed={accent() === a.id}
                                                title={a.label}
                                                onClick={() => setAccentPref(a.id)}
                                            >
                                                <Show when={accent() === a.id}><Check class="size-3" /></Show>
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </div>
                            <div class="mt-2.5">
                                <div class="flex items-center justify-between font-mono text-[9px] text-muted-foreground/70 uppercase tracking-[0.12em]">
                                    <span class="flex items-center gap-1"><SlidersHorizontal class="size-3" /> Overlay opacity</span>
                                    <span>{Math.round(surfaceAlpha() * 100)}%</span>
                                </div>
                                <input
                                    type="range"
                                    class="vision-opacity-slider mt-1.5 w-full"
                                    min="0.35"
                                    max="1"
                                    step="0.01"
                                    value={surfaceAlpha()}
                                    aria-label="Overlay opacity"
                                    onInput={(e) => setOpacityPref(e.currentTarget.value)}
                                />
                            </div>
                        </div>
                    </Show>
                    <form
                        class="vision-composer pointer-events-auto flex w-full flex-col gap-1.5"
                        style={{ "--prompt-accent": accentMeta().color, "--prompt-accent-soft": accentMeta().soft }}
                        onSubmit={submitPrompt}
                    >
                        <div class="flex items-center gap-2.5">
                            <button
                                type="button"
                                class="vision-prompt-mode"
                                title={"Prompt mode · " + composerMode().label + " · click to cycle"}
                                aria-label={"Prompt mode: " + composerMode().label + " (click to cycle)"}
                                onClick={() => setCanvasMode(viewMode() === "globe" ? "graph" : viewMode() === "graph" ? "orbit" : "globe")}
                            >
                                <span class="vision-prompt-mode-symbol" aria-hidden="true">{composerMode().symbol}</span>
                                <Dynamic component={composerMode().icon} class="size-3.5" />
                                <span class="hidden sm:inline text-[9px] font-mono tracking-[0.12em] uppercase">{composerMode().label}</span>
                            </button>
                            <input
                                ref={promptEl}
                                value={prompt()}
                                onInput={(e) => {
                                    setPrompt(e.currentTarget.value);
                                    setSuggestDismissed(false);
                                    setSuggestTouched(false);
                                    setSuggestIndex(0);
                                }}
                                onFocus={() => { setPromptFocused(true); setSuggestDismissed(false); setAppearanceOpen(false); }}
                                onBlur={() => { setPromptFocused(false); setSuggestTouched(false); }}
                                onKeyDown={promptKey}
                                placeholder={"Command Vision — " + composerMode().hint}
                                aria-label="Vision prompt"
                                autocomplete="off"
                                class="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground/55"
                            />
                            <Show when={prompt().length}>
                                <button type="button" class="vision-icon-btn shrink-0" aria-label="Clear prompt" title="Clear" onClick={() => { setPrompt(""); setSuggestTouched(false); promptEl?.focus(); }}>
                                    <X class="size-3.5" />
                                </button>
                            </Show>
                            <button type="submit" class="vision-send shrink-0" disabled={!prompt().trim()} title="Send to Vision (Enter)" aria-label="Send prompt">
                                <Send class="size-3.5" />
                            </button>
                        </div>
                        <div class="vision-prompt-meta flex items-center gap-1.5">
                            <div class="vision-prompt-shortcuts" role="group" aria-label="Prompt shortcuts">
                                <button type="button" class={"vision-prompt-shortcut" + (showFlow() ? " is-on" : "")} title="Traffic animation" aria-label="Shortcut: toggle traffic animation" aria-pressed={showFlow()} onClick={() => setShowFlow((v) => !v)}><Activity class="size-3" /></button>
                                <button type="button" class={"vision-prompt-shortcut" + (fluidOn() ? " is-on" : "")} title="Fluid background" aria-label="Shortcut: toggle fluid background" aria-pressed={fluidOn()} onClick={() => toggleFluid()}><Droplets class="size-3" /></button>
                                <button type="button" class={"vision-prompt-shortcut" + (wallOpen() ? " is-on" : "")} title="Assistant wall" aria-label="Shortcut: open assistant wall" onClick={() => setWallOpen(true)}><MessageCircle class="size-3" /></button>
                                <button type="button" class={"vision-prompt-shortcut" + (timelinePlaying() ? " is-on" : "")} title={timelinePlaying() ? "Pause timeline" : "Play timeline"} aria-label="Shortcut: toggle timeline playback" aria-pressed={timelinePlaying()} onClick={() => setTimelinePlaying((v) => !v)}>
                                    <Dynamic component={timelinePlaying() ? Pause : Play} class="size-3" />
                                </button>
                            </div>
                            <div class="vision-prompt-indicators">
                                <span class={"vision-indicator" + (mongo().status === "ready" ? " is-live" : mongo().status === "offline" ? " is-offline" : "")} title={mongo().status === "offline" ? "Vision data source unavailable" : "Browser data source"}>
                                    <Database class="size-2.5" />
                                    <span class="hidden sm:inline">{mongo().status === "ready" ? "data live" : mongo().status === "offline" ? "data unavailable" : "loading"}</span>
                                </span>
                                <span class="vision-indicator vision-indicator-layer" style={{ "--ind-color": layerColor(tlLayer()) }}>
                                    <span class="size-1.5 rounded-full" style={{ background: layerColor(tlLayer()) }} />
                                    <span class="hidden sm:inline">{layerLabel(tlLayer())}</span>
                                </span>
                                <span class="vision-indicator" title="Marks in active timeline">
                                    <History class="size-2.5" />
                                    <span>{timelineMarks().length}</span>
                                </span>
                            </div>
                            <div class="vision-prompt-avatars" aria-label="Assistants and devices">
                                <For each={composerAvatars()}>
                                    {(a, i) => (
                                        <button
                                            type="button"
                                            class={"vision-avatar" + (a.accent ? " is-vision" : "") + (a.online === false ? " is-offline" : "")}
                                            style={{ "z-index": 20 - i() }}
                                            title={a.title}
                                            aria-label={a.label}
                                            onClick={() => {
                                                if (a.accent)
                                                    setWallOpen(true);
                                                else if (a.chatId)
                                                    openChat(a.chatId);
                                                else
                                                    openInvite("invite");
                                            }}
                                        >
                                            <Show when={a.accent} fallback={<span>{a.initial}</span>}>
                                                <Sparkles class="size-3" />
                                            </Show>
                                            <Show when={Number(a.unread) > 0}>
                                                <span class="vision-avatar-badge">{Number(a.unread) > 9 ? "9+" : a.unread}</span>
                                            </Show>
                                        </button>
                                    )}
                                </For>
                            </div>
                            <button
                                type="button"
                                class={"vision-appearance-btn" + (appearanceOpen() ? " is-on" : "")}
                                aria-label="Prompt appearance: accent and opacity"
                                aria-expanded={appearanceOpen()}
                                title="Accent & overlay opacity"
                                onClick={() => { setSuggestDismissed(true); setAppearanceOpen((v) => !v); }}
                            >
                                <span class="vision-accent-dot" style={{ background: accentMeta().color }} />
                                <span class="font-mono text-[9px]">{Math.round(surfaceAlpha() * 100)}%</span>
                                <Palette class="size-3" />
                            </button>
                        </div>
                    </form>
                </div>
            </div>

            <Show when={menu()}>
                <RadialMenu menu={menu} onClose={() => setMenu(null)} />
            </Show>
            <Show when={wallOpen()}>
                <AssistantWall cards={assistantCards} onClose={() => setWallOpen(false)} />
            </Show>
        </div>
    );
}
