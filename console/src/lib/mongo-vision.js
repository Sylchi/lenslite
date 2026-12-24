/* Browser-native Vision data client.
 *
 * The interactive globe, graph scene, timeline scrubber and orbital timeline
 * are powered entirely in the browser by `vision-data.js`: local layers are
 * projected from the live cluster, chat and device state, while places and
 * network layers come from a compact built-in reference set. No local server
 * or external database process is required, and no synthetic points are created here.
 */
import {
    visionDataOverview,
    visionDataGlobe,
    visionDataTimeline,
    visionDataGraph,
    visionDataPlaces,
} from "./vision-data";

export const VISION_LAYERS = [
    { id: "system", label: "System", hint: "Mesh, devices and cluster graph", color: "#7dd3fc", kind: "system" },
    { id: "places", label: "Places", hint: "World places with coordinates & trails", color: "#67e8f9", kind: "geo" },
    { id: "network", label: "Network", hint: "IPv4 services by region, registry & country", color: "#fcd34d", kind: "geo" },
    { id: "events", label: "Events", hint: "Coordinate events and shell event log", color: "#86efac", kind: "timeline" },
    { id: "google", label: "Google", hint: "Mail, Photos, Drive, Calendar and Contacts", color: "#93c5fd", kind: "timeline" },
    { id: "chats", label: "Chats", hint: "Conversations and senders", color: "#c4b5fd", kind: "timeline" },
    { id: "orders", label: "Orders", hint: "Orders and shops", color: "#f9a8d4", kind: "timeline" },
    { id: "repos", label: "Repos", hint: "Git repositories by language and stars", color: "#fdba74", kind: "timeline" },
    { id: "orbit", label: "Orbit", hint: "Device notifications and commands", color: "#5eead4", kind: "timeline" },
];
export const LAYER_BY_ID = new Map(VISION_LAYERS.map((l) => [l.id, l]));

export function layerColor(id) {
    return LAYER_BY_ID.get(id)?.color || "#94a3b8";
}
export function layerLabel(id) {
    return LAYER_BY_ID.get(id)?.label || id;
}

export function fetchVisionOverview() {
    return visionDataOverview();
}
export function fetchVisionGlobe(layer, opts = {}) {
    return visionDataGlobe(layer, opts);
}
export function fetchVisionTimeline(layer, opts = {}) {
    return visionDataTimeline(layer, opts);
}
export function fetchVisionGraph(layer) {
    return visionDataGraph(layer);
}
export function fetchVisionPlaces(q, limit = 24) {
    return visionDataPlaces(q, limit);
}

/* ------------------------------------------------------------
   Orthographic globe projection + great-circle sampling
   ------------------------------------------------------------ */
export const DEG = Math.PI / 180;

export function projectGeo(lon, lat, view, cx, cy, r) {
    const lam = (lon - view.lon0) * DEG;
    const phi = lat * DEG;
    const lat0 = view.lat0 * DEG;
    const cosLat = Math.cos(phi);
    const cosc = Math.sin(lat0) * Math.sin(phi) + Math.cos(lat0) * cosLat * Math.cos(lam);
    if (cosc <= 0.015)
        return null;
    return {
        x: cx + r * cosLat * Math.sin(lam),
        y: cy - r * (Math.cos(lat0) * Math.sin(phi) - Math.sin(lat0) * cosLat * Math.cos(lam)),
        z: cosc,
    };
}

/* Rotate the unit-sphere vector of a layout cluster node with the globe. */
export function projectUnit(u, v, z, view, baseLon, baseLat, cx, cy, r) {
    const dLon = (view.lon0 - baseLon) * DEG;
    const dLat = (view.lat0 - baseLat) * DEG;
    let x = u * Math.cos(dLon) - z * Math.sin(dLon);
    let z1 = u * Math.sin(dLon) + z * Math.cos(dLon);
    let y = v * Math.cos(dLat) + z1 * Math.sin(dLat);
    let z2 = -v * Math.sin(dLat) + z1 * Math.cos(dLat);
    if (z2 <= 0.015)
        return null;
    return { x: cx + x * r, y: cy + y * r, z: z2 };
}

function toVec(lon, lat) {
    const a = lon * DEG;
    const b = lat * DEG;
    const cb = Math.cos(b);
    return [cb * Math.cos(a), cb * Math.sin(a), Math.sin(b)];
}
function fromVec(v) {
    const lon = Math.atan2(v[1], v[0]) / DEG;
    const lat = Math.asin(Math.max(-1, Math.min(1, v[2]))) / DEG;
    return [lon, lat];
}

/* Great-circle samples between two lon/lat points. */
export function greatCircle(lon1, lat1, lon2, lat2, n = 26) {
    const a = toVec(lon1, lat1);
    const b = toVec(lon2, lat2);
    let dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    const omega = Math.acos(dot);
    if (omega < 0.0001)
        return [[lon1, lat1], [lon2, lat2]];
    const sinO = Math.sin(omega);
    if (sinO < 1e-5) {
        // Near-antipodal: lift through a deterministic intermediate point.
        const mid = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const ml = Math.hypot(mid[0], mid[1], mid[2]) || 1;
        const m = fromVec([mid[0] / ml, mid[1] / ml, mid[2] / ml]);
        return [...greatCircle(lon1, lat1, m[0], m[1], Math.ceil(n / 2)), ...greatCircle(m[0], m[1], lon2, lat2, Math.floor(n / 2))];
    }
    const out = [];
    for (let i = 0; i <= n; i++) {
        const t = i / n;
        const w1 = Math.sin((1 - t) * omega) / sinO;
        const w2 = Math.sin(t * omega) / sinO;
        out.push(fromVec([a[0] * w1 + b[0] * w2, a[1] * w1 + b[1] * w2, a[2] * w1 + b[2] * w2]));
    }
    return out;
}

export function shortLonDelta(from, to) {
    let d = ((to - from + 540) % 360) - 180;
    return d;
}

/* ------------------------------------------------------------
   Formatting
   ------------------------------------------------------------ */
export function formatClock(ts) {
    if (!ts)
        return "—";
    try {
        return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    }
    catch {
        return "—";
    }
}
export function formatDay(ts) {
    if (!ts)
        return "—";
    try {
        return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
    }
    catch {
        return "—";
    }
}
export function timelineLabel(ts, now = Date.now()) {
    if (!ts)
        return "—";
    const d = new Date(ts);
    const n = new Date(now);
    if (Math.abs(now - ts) < 20 * 60 * 60 * 1000)
        return formatClock(ts);
    if (d.getFullYear() === n.getFullYear())
        return formatDay(ts);
    return String(d.getFullYear());
}
export function formatFull(ts) {
    if (!ts)
        return "—";
    try {
        return new Date(ts).toLocaleString([], {
            year: "numeric", month: "short", day: "numeric",
            hour: "2-digit", minute: "2-digit", hour12: false,
        });
    }
    catch {
        return "—";
    }
}
export function formatNumber(n) {
    const v = Number(n) || 0;
    if (v >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (v >= 1e4) return Math.round(v / 1e3) + "k";
    return v.toLocaleString();
}

/* ------------------------------------------------------------
   Force-free deterministic radial layout for Vision graphs
   ------------------------------------------------------------ */
export function layoutMongoGraph(data, width = 1000, height = 600) {
    const w = Math.max(320, Math.round(width));
    const h = Math.max(380, Math.round(height));
    const mobile = w < 720;
    const rawNodes = Array.isArray(data?.nodes) ? data.nodes : [];
    const rawEdges = Array.isArray(data?.edges) ? data.edges : [];
    if (!rawNodes.length)
        return { width: w, height: h, mobile, nodes: [], edges: [] };
    const ids = new Set(rawNodes.map((n) => n.id));
    const edges = rawEdges.filter((e) => e && ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
    const nodes = rawNodes.map((n, i) => {
        const weight = Math.max(0, Number(n.weight) || 0);
        const base = 4.2 + Math.min(mobile ? 6.5 : 10.5, Math.sqrt(weight || 1) * (mobile ? 1.25 : 1.6));
        const r = Math.round(base * 10) / 10;
        // Deterministic golden-angle spiral seed.
        const angle = i * 2.399963 + (i % 3) * 0.4;
        const dist = 14 * Math.sqrt(i + 0.5) * (mobile ? 0.85 : 1);
        return {
            ...n,
            weight,
            r,
            x: Math.cos(angle) * dist,
            y: Math.sin(angle) * dist,
            vx: 0,
            vy: 0,
        };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const degree = new Map(nodes.map((n) => [n.id, 0]));
    for (const e of edges) {
        degree.set(e.from, (degree.get(e.from) || 0) + 1);
        degree.set(e.to, (degree.get(e.to) || 0) + 1);
    }
    const iter = mobile ? 130 : 190;
    const kRep = 4600;
    const kAttr = 0.035;
    const spring = mobile ? 48 : 62;
    const gravity = 0.012;
    for (let it = 0; it < iter; it++) {
        const cool = 1 - (it / iter) * 0.72;
        for (let i = 0; i < nodes.length; i++) {
            const a = nodes[i];
            for (let j = i + 1; j < nodes.length; j++) {
                const b = nodes[j];
                let dx = b.x - a.x;
                let dy = b.y - a.y;
                let d2 = dx * dx + dy * dy;
                if (d2 < 1) {
                    dx = (i - j) || 0.5;
                    dy = (j + 1) * 0.37;
                    d2 = dx * dx + dy * dy;
                }
                const dist = Math.sqrt(d2);
                const f = (kRep / Math.max(80, d2)) * cool;
                const fx = (dx / dist) * f;
                const fy = (dy / dist) * f;
                a.vx -= fx;
                a.vy -= fy;
                b.vx += fx;
                b.vy += fy;
            }
        }
        for (const e of edges) {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b)
                continue;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const d = Math.hypot(dx, dy) || 1;
            const f = (d - spring) * kAttr * cool;
            const fx = (dx / d) * f;
            const fy = (dy / d) * f;
            a.vx += fx;
            a.vy += fy;
            b.vx -= fx;
            b.vy -= fy;
        }
        for (const n of nodes) {
            n.vx += -n.x * gravity * cool;
            n.vy += -n.y * gravity * cool;
            n.vx *= 0.82;
            n.vy *= 0.82;
            n.x += n.vx;
            n.y += n.vy;
        }
    }
    /* Fit positions into the stage with breathing room for labels. */
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of nodes) {
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
    }
    const padX = mobile ? 40 : 96;
    const padTop = mobile ? 96 : 96;
    const padBottom = mobile ? 190 : 172;
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const scale = Math.min((w - padX * 2) / spanX, (h - padTop - padBottom) / spanY, mobile ? 2.2 : 3.2);
    const offX = w / 2 - ((minX + maxX) / 2) * scale;
    const offY = padTop + (h - padTop - padBottom) / 2 - ((minY + maxY) / 2) * scale;
    for (const n of nodes) {
        n.x = Math.round((n.x * scale + offX) * 10) / 10;
        n.y = Math.round((n.y * scale + offY) * 10) / 10;
        delete n.vx;
        delete n.vy;
    }
    const positioned = new Map(nodes.map((n) => [n.id, n]));
    const outEdges = edges.map((e, idx) => {
        const a = positioned.get(e.from);
        const b = positioned.get(e.to);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const bend = Math.min(26, d * 0.11);
        const nx = -dy / d;
        const ny = dx / d;
        return {
            ...e,
            id: e.id || `ge${idx}`,
            x1: a.x, y1: a.y, x2: b.x, y2: b.y,
            cx: Math.round((mx + nx * bend) * 10) / 10,
            cy: Math.round((my + ny * bend) * 10) / 10,
        };
    });
    return { width: w, height: h, mobile, nodes, edges: outEdges };
}
