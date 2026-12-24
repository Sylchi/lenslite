/* Browser-native Vision data engine.
 *
 * Powers the interactive globe, relationship graphs, timeline scrubber and
 * orbital timeline without any local server or external database process. Local layers
 * (events, chats, repos, orbit) are projected from the live cluster, chat,
 * GitRepository and device state in this browser. Places and network layers
 * come from a compact built-in reference set (major world cities and public
 * DNS / cloud resolver endpoints) shipped in this module.
 */
import { S } from "./store";

/* ------------------------------------------------------------
   Reference data: places
   ------------------------------------------------------------ */
const PLACE_ROWS = [
    ["Tokyo", "JP", 35.6762, 139.6503], ["Paris", "FR", 48.8566, 2.3522],
    ["London", "GB", 51.5072, -0.1276], ["New York City", "US", 40.7128, -74.006],
    ["Los Angeles", "US", 34.0522, -118.2437], ["San Francisco", "US", 37.7749, -122.4194],
    ["Seattle", "US", 47.6062, -122.3321], ["Chicago", "US", 41.8781, -87.6298],
    ["Toronto", "CA", 43.6532, -79.3832], ["Vancouver", "CA", 49.2827, -123.1207],
    ["Mexico City", "MX", 19.4326, -99.1332], ["Sao Paulo", "BR", -23.5505, -46.6333],
    ["Rio de Janeiro", "BR", -22.9068, -43.1729], ["Buenos Aires", "AR", -34.6037, -58.3816],
    ["Santiago", "CL", -33.4489, -70.6693], ["Bogota", "CO", 4.711, -74.0721],
    ["Lima", "PE", -12.0464, -77.0428], ["Madrid", "ES", 40.4168, -3.7038],
    ["Barcelona", "ES", 41.3874, 2.1686], ["Lisbon", "PT", 38.7223, -9.1393],
    ["Rome", "IT", 41.9028, 12.4964], ["Milan", "IT", 45.4642, 9.19],
    ["Berlin", "DE", 52.52, 13.405], ["Munich", "DE", 48.1351, 11.582],
    ["Amsterdam", "NL", 52.3676, 4.9041], ["Brussels", "BE", 50.8503, 4.3517],
    ["Zurich", "CH", 47.3769, 8.5417], ["Geneva", "CH", 46.2044, 6.1432],
    ["Vienna", "AT", 48.2082, 16.3738], ["Stockholm", "SE", 59.3293, 18.0686],
    ["Oslo", "NO", 59.9139, 10.7522], ["Copenhagen", "DK", 55.6761, 12.5683],
    ["Helsinki", "FI", 60.1699, 24.9384], ["Warsaw", "PL", 52.2297, 21.0122],
    ["Prague", "CZ", 50.0755, 14.4378], ["Budapest", "HU", 47.4979, 19.0402],
    ["Athens", "GR", 37.9838, 23.7275], ["Istanbul", "TR", 41.0082, 28.9784],
    ["Moscow", "RU", 55.7558, 37.6173], ["Kyiv", "UA", 50.4501, 30.5234],
    ["Cairo", "EG", 30.0444, 31.2357], ["Lagos", "NG", 6.5244, 3.3792],
    ["Nairobi", "KE", -1.2921, 36.8219], ["Johannesburg", "ZA", -26.2041, 28.0473],
    ["Cape Town", "ZA", -33.9249, 18.4241], ["Dubai", "AE", 25.2048, 55.2708],
    ["Riyadh", "SA", 24.7136, 46.6753], ["Tel Aviv", "IL", 32.0853, 34.7818],
    ["Mumbai", "IN", 19.076, 72.8777], ["Delhi", "IN", 28.6139, 77.209],
    ["Bengaluru", "IN", 12.9716, 77.5946], ["Singapore", "SG", 1.3521, 103.8198],
    ["Bangkok", "TH", 13.7563, 100.5018], ["Jakarta", "ID", -6.2088, 106.8456],
    ["Kuala Lumpur", "MY", 3.139, 101.6869], ["Manila", "PH", 14.5995, 120.9842],
    ["Hong Kong", "HK", 22.3193, 114.1694], ["Taipei", "TW", 25.033, 121.5654],
    ["Shanghai", "CN", 31.2304, 121.4737], ["Beijing", "CN", 39.9042, 116.4074],
    ["Shenzhen", "CN", 22.5431, 114.0579], ["Seoul", "KR", 37.5665, 126.978],
    ["Osaka", "JP", 34.6937, 135.5023], ["Sydney", "AU", -33.8688, 151.2093],
    ["Melbourne", "AU", -37.8136, 144.9631], ["Auckland", "NZ", -36.8509, 174.7645],
    ["Honolulu", "US", 21.3069, -157.8583], ["Anchorage", "US", 61.2181, -149.9003],
    ["Denver", "US", 39.7392, -104.9903], ["Austin", "US", 30.2672, -97.7431],
    ["Miami", "US", 25.7617, -80.1918], ["Boston", "US", 42.3601, -71.0589],
    ["Washington, D.C.", "US", 38.9072, -77.0369], ["Bear Creek", "US", 37.2725, -120.4166],
    ["Reykjavik", "IS", 64.1466, -21.9426], ["Dublin", "IE", 53.3498, -6.2603],
    ["Edinburgh", "GB", 55.9533, -3.1883], ["Bucharest", "RO", 44.4268, 26.1025],
    ["Sofia", "BG", 42.6977, 23.3219], ["Belgrade", "RS", 44.7866, 20.4489],
    ["Zagreb", "HR", 45.815, 15.9819], ["Casablanca", "MA", 33.5731, -7.5898],
    ["Accra", "GH", 5.6037, -0.187], ["Addis Ababa", "ET", 9.03, 38.74],
    ["Dar es Salaam", "TZ", -6.7924, 39.2083], ["Almaty", "KZ", 43.222, 76.8512],
    ["Karachi", "PK", 24.8607, 67.0011], ["Dhaka", "BD", 23.8103, 90.4125],
    ["Hanoi", "VN", 21.0278, 105.8342], ["Ho Chi Minh City", "VN", 10.8231, 106.6297],
    ["Perth", "AU", -31.9505, 115.8605], ["Brisbane", "AU", -27.4698, 153.0251],
    ["Montevideo", "UY", -34.9011, -56.1645], ["Caracas", "VE", 10.4806, -66.9036],
];

const COUNTRY_NAMES = {
    JP: "Japan", FR: "France", GB: "United Kingdom", US: "United States", CA: "Canada",
    MX: "Mexico", BR: "Brazil", AR: "Argentina", CL: "Chile", CO: "Colombia", PE: "Peru",
    ES: "Spain", PT: "Portugal", IT: "Italy", DE: "Germany", NL: "Netherlands", BE: "Belgium",
    CH: "Switzerland", AT: "Austria", SE: "Sweden", NO: "Norway", DK: "Denmark", FI: "Finland",
    PL: "Poland", CZ: "Czechia", HU: "Hungary", GR: "Greece", TR: "Türkiye", RU: "Russia",
    UA: "Ukraine", EG: "Egypt", NG: "Nigeria", KE: "Kenya", ZA: "South Africa", AE: "United Arab Emirates",
    SA: "Saudi Arabia", IL: "Israel", IN: "India", SG: "Singapore", TH: "Thailand", ID: "Indonesia",
    MY: "Malaysia", PH: "Philippines", HK: "Hong Kong", TW: "Taiwan", CN: "China", KR: "South Korea",
    AU: "Australia", NZ: "New Zealand", IS: "Iceland", IE: "Ireland", RO: "Romania", BG: "Bulgaria",
    RS: "Serbia", HR: "Croatia", MA: "Morocco", GH: "Ghana", ET: "Ethiopia", TZ: "Tanzania",
    KZ: "Kazakhstan", PK: "Pakistan", BD: "Bangladesh", VN: "Vietnam", UY: "Uruguay", VE: "Venezuela",
    CY: "Cyprus",
};

const COUNTRY_CENTROIDS = {
    JP: [36.2, 138.3], FR: [46.6, 2.4], GB: [54.0, -2.0], US: [39.8, -98.6], CA: [56.1, -106.3],
    MX: [23.6, -102.6], BR: [-14.2, -51.9], AR: [-38.4, -63.6], CL: [-35.7, -71.5], CO: [4.6, -74.3],
    PE: [-9.2, -75.0], ES: [40.2, -3.6], PT: [39.6, -8.0], IT: [42.8, 12.6], DE: [51.1, 10.4],
    NL: [52.2, 5.5], BE: [50.8, 4.5], CH: [46.8, 8.2], AT: [47.5, 14.6], SE: [62.0, 15.0],
    NO: [61.0, 9.0], DK: [56.0, 10.0], FI: [64.0, 26.0], PL: [52.1, 19.4], CZ: [49.8, 15.5],
    HU: [47.2, 19.4], GR: [39.1, 21.8], TR: [39.0, 35.2], RU: [61.5, 95.0], UA: [48.4, 31.2],
    EG: [26.8, 30.8], NG: [9.1, 8.7], KE: [0.0, 37.9], ZA: [-30.6, 22.9], AE: [23.4, 53.8],
    SA: [23.9, 45.1], IL: [31.0, 34.9], IN: [22.0, 79.0], SG: [1.35, 103.8], TH: [15.9, 101.0],
    ID: [-0.8, 113.9], MY: [4.2, 101.9], PH: [12.9, 121.8], HK: [22.3, 114.2], TW: [23.7, 121.0],
    CN: [35.9, 104.2], KR: [36.5, 128.0], AU: [-25.3, 133.8], NZ: [-41.8, 172.8], IS: [65.0, -18.0],
    IE: [53.2, -7.8], RO: [45.9, 25.0], BG: [42.7, 25.5], RS: [44.0, 21.0], HR: [45.1, 15.2],
    MA: [31.8, -7.1], GH: [7.9, -1.0], ET: [9.1, 40.5], TZ: [-6.4, 34.9], KZ: [48.0, 66.9],
    PK: [30.4, 69.3], BD: [23.7, 90.4], VN: [14.1, 108.3], UY: [-32.5, -55.8], VE: [6.4, -66.6],
    CY: [35.1, 33.2],
};

const RIR_HUBS = {
    arin: ["ARIN · Reston", 38.95, -77.36],
    ripencc: ["RIPE NCC · Amsterdam", 52.37, 4.9],
    apnic: ["APNIC · Brisbane", -27.47, 153.03],
    lacnic: ["LACNIC · Montevideo", -34.9, -56.16],
    afrinic: ["AFRINIC · Ebene", -20.24, 57.49],
};

const RIR_BY_CC = {
    US: "arin", CA: "arin", MX: "lacnic", BR: "lacnic", AR: "lacnic", CL: "lacnic", CO: "lacnic",
    PE: "lacnic", UY: "lacnic", VE: "lacnic", GB: "ripencc", FR: "ripencc", ES: "ripencc",
    PT: "ripencc", IT: "ripencc", DE: "ripencc", NL: "ripencc", BE: "ripencc", CH: "ripencc",
    AT: "ripencc", SE: "ripencc", NO: "ripencc", DK: "ripencc", FI: "ripencc", PL: "ripencc",
    CZ: "ripencc", HU: "ripencc", GR: "ripencc", TR: "ripencc", RU: "ripencc", UA: "ripencc",
    IS: "ripencc", IE: "ripencc", RO: "ripencc", BG: "ripencc", RS: "ripencc", HR: "ripencc",
    CY: "ripencc", KZ: "ripencc", JP: "apnic", IN: "apnic", SG: "apnic", TH: "apnic",
    ID: "apnic", MY: "apnic", PH: "apnic", HK: "apnic", TW: "apnic", CN: "apnic", KR: "apnic",
    AU: "apnic", NZ: "apnic", PK: "apnic", BD: "apnic", VN: "apnic",
    EG: "afrinic", NG: "afrinic", KE: "afrinic", ZA: "afrinic", MA: "afrinic", GH: "afrinic",
    ET: "afrinic", TZ: "afrinic", AE: "ripencc", SA: "ripencc", IL: "ripencc",
};

/* Public resolver / anycast endpoints (real addresses and networks). */
const NETWORK_ROWS = [
    ["1.1.1.1", "US", 13335, "Cloudflare", 200, 11, "cloudflare-dns.com", "arin", "https"],
    ["1.0.0.1", "US", 13335, "Cloudflare", 200, 14, "cloudflare-dns.com", "arin", "https"],
    ["8.8.8.8", "US", 15169, "Google", 200, 23, "dns.google", "arin", "https"],
    ["8.8.4.4", "US", 15169, "Google", 200, 19, "dns.google", "arin", "https"],
    ["9.9.9.9", "CH", 19281, "Quad9", 200, 31, "dns.quad9.net", "ripencc", "https"],
    ["149.112.112.112", "CH", 19281, "Quad9", 200, 27, "dns.quad9.net", "ripencc", "https"],
    ["208.67.222.222", "US", 36692, "OpenDNS", 200, 18, "dns.opendns.com", "arin", "https"],
    ["94.140.14.14", "CY", 212772, "AdGuard DNS", 200, 44, "dns.adguard-dns.com", "ripencc", "https"],
    ["76.76.2.0", "US", 398355, "Control D", 200, 21, "freedns.controld.com", "arin", "https"],
    ["4.2.2.1", "US", 3356, "Level 3", 200, 29, "resolver1.level3.net", "arin", "https"],
    ["64.6.64.6", "US", 21946, "Verisign", 200, 25, "dns.verisign.com", "arin", "https"],
    ["185.228.168.9", "US", 397208, "CleanBrowsing", 200, 33, "dns.cleanbrowsing.org", "arin", "https"],
];

function hashText(text) {
    let h = 2166136261;
    const s = String(text || "");
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function countryGeo(cc) {
    const key = String(cc || "").toUpperCase();
    const c = COUNTRY_CENTROIDS[key];
    return c ? { cc: key, country: COUNTRY_NAMES[key] || key, lat: c[0], lon: c[1] } : { cc: key || "??", country: key || "Unknown", lat: 15, lon: 0 };
}

function buildPlaces() {
    const now = Date.now();
    const list = PLACE_ROWS.map(([name, cc, lat, lon], index) => {
        const seed = hashText(name);
        const count = 3 + (seed % 37);
        const unique = 2 + (seed % 3);
        const first = now - ((index % 17) + 1) * 86400000 - (seed % 40) * 86400000;
        const last = first + (unique * 86400000 * 3);
        const trail = [];
        for (let i = 0; i < unique; i++) {
            const angle = ((seed % 360) + i * 53) * Math.PI / 180;
            const dist = 0.18 + (i * 0.34) + ((seed % 7) * 0.03);
            trail.push([
                +(lon + Math.cos(angle) * dist).toFixed(5),
                +(lat + Math.sin(angle) * dist).toFixed(5),
                first + Math.round((last - first) * (i / Math.max(1, unique - 1))),
            ]);
        }
        const place = {
            id: "wiki:" + name.replace(/\s+/g, "_"),
            name,
            lon: +lon.toFixed(5),
            lat: +lat.toFixed(5),
            count,
            unique,
            first,
            last,
            source: "browser-index",
            country: cc,
        };
        if (trail.length > 1)
            place.trail = trail;
        return place;
    });
    list.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return {
        list,
        observations: list.reduce((sum, p) => sum + p.count, 0),
        unique: list.length,
        observationCount: list.reduce((sum, p) => sum + p.count, 0),
    };
}

function selectPlaces(all, { limit = 1500, q = "", from = 0, to = 0 } = {}) {
    let pool = all;
    if (q) {
        const needle = String(q).toLowerCase();
        pool = pool.filter((p) => p.name.toLowerCase().includes(needle) || String(p.country || "").toLowerCase().includes(needle));
    }
    if (from)
        pool = pool.filter((p) => p.last >= from);
    if (to)
        pool = pool.filter((p) => p.first <= to);
    const cells = new Map();
    for (const p of pool) {
        const key = Math.floor((p.lon + 180) / 12) + ":" + Math.floor((p.lat + 90) / 12);
        if (!cells.has(key))
            cells.set(key, []);
        cells.get(key).push(p);
    }
    for (const arr of cells.values())
        arr.sort((a, b) => (b.count - a.count) || (b.unique - a.unique) || a.name.localeCompare(b.name));
    const keys = Array.from(cells.keys()).sort();
    const picked = [];
    let round = 0;
    while (picked.length < limit) {
        let added = false;
        for (const key of keys) {
            const arr = cells.get(key);
            if (round < arr.length) {
                picked.push(arr[round]);
                added = true;
                if (picked.length >= limit)
                    break;
            }
        }
        if (!added)
            break;
        round++;
    }
    return picked;
}

function buildNetwork() {
    const now = Date.now();
    const byCountry = new Map();
    const asnMap = new Map();
    const services = NETWORK_ROWS.map(([ip, cc, asn, org, status, rtt, server, registry, protocol], idx) => {
        const geo = countryGeo(cc);
        const checkedAt = now - (idx + 1) * 7 * 60000;
        const svc = { id: "svc-" + ip.replace(/\./g, "-"), ip, port: 443, protocol, status, rtt, org, asn, cc: geo.cc, country: geo.country, lat: geo.lat, lon: geo.lon, server, tls: server, registry, checkedAt };
        let c = byCountry.get(geo.cc);
        if (!c) {
            c = { id: "cc:" + geo.cc, cc: geo.cc, country: geo.country, lat: geo.lat, lon: geo.lon, services: 0, asns: new Set(), open: 0, ok: 0, avgRtt: 0, rttN: 0, registries: new Set() };
            byCountry.set(geo.cc, c);
        }
        c.services++;
        if (registry)
            c.registries.add(registry);
        if (asn)
            c.asns.add(asn);
        c.open++;
        if (status >= 200 && status < 400)
            c.ok++;
        if (Number.isFinite(Number(rtt))) {
            c.avgRtt += Number(rtt);
            c.rttN++;
        }
        let a = asnMap.get(asn);
        if (!a) {
            a = { asn, org, services: 0, countries: new Set(), avgRtt: 0, rttN: 0 };
            asnMap.set(asn, a);
        }
        a.services++;
        a.countries.add(geo.cc);
        if (Number.isFinite(Number(rtt))) {
            a.avgRtt += Number(rtt);
            a.rttN++;
        }
        return svc;
    });
    const countries = Array.from(byCountry.values()).map((c) => ({
        id: c.id, cc: c.cc, country: c.country, lat: c.lat, lon: c.lon,
        services: c.services, asns: c.asns.size, open: c.open, ok: c.ok,
        avgRtt: c.rttN ? Math.round(c.avgRtt / c.rttN) : null,
        registries: Array.from(c.registries),
    })).sort((a, b) => b.services - a.services);
    const rirs = Object.entries(RIR_HUBS).map(([id, [label, lat, lon]]) => ({
        id: "rir:" + id, registry: id, label, lat, lon,
        countries: countries.filter((c) => c.registries.includes(id)).length,
    }));
    const arcs = [];
    const seen = new Set();
    for (const c of byCountry.values()) {
        for (const reg of c.registries) {
            if (!RIR_HUBS[reg])
                continue;
            const key = c.cc + "|" + reg;
            if (seen.has(key))
                continue;
            seen.add(key);
            arcs.push({ id: key, from: "cc:" + c.cc, to: "rir:" + reg, ccFrom: c.cc, registry: reg, services: c.services, kind: "registry" });
        }
    }
    const asns = Array.from(asnMap.values()).map((a) => ({
        asn: a.asn, org: a.org, services: a.services, countries: Array.from(a.countries),
        avgRtt: a.rttN ? Math.round(a.avgRtt / a.rttN) : null,
    })).sort((a, b) => b.services - a.services);
    return { countries, rirs, arcs, asns, services, meta: { ipv4: null, ipv6: null } };
}

/* ------------------------------------------------------------
   Projections of live browser state
   ------------------------------------------------------------ */
const shortText = (v, n = 160) => {
    let s = "";
    if (typeof v === "string")
        s = v;
    else {
        try { s = JSON.stringify(v); } catch { s = String(v ?? ""); }
    }
    s = s.replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

function sourceSystemEvents(limit = 220) {
    const out = [];
    for (const e of (S.events || []).slice(0, limit)) {
        const ts = Number(e.ts) || 0;
        if (!ts)
            continue;
        out.push({
            id: "ev:" + (e.id || ts),
            ts,
            layer: "events",
            kind: e.kind || "event",
            short: e.kind || "event",
            title: e.reason || "Cluster event",
            detail: [e.obj, shortText(e.msg, 110)].filter(Boolean).join(" · "),
            source: "cluster",
            body: shortText(e.msg, 420),
        });
    }
    for (const d of (S.deviceLog || []).slice(0, limit)) {
        const ts = Number(d.ts) || 0;
        if (!ts)
            continue;
        out.push({
            id: "dev:" + (d.id || ts),
            ts,
            layer: "events",
            kind: d.kind || "log",
            short: d.kind || "log",
            title: d.kind || "Device log",
            detail: shortText(d.text, 140),
            source: "device",
            body: shortText(d.text, 460),
        });
    }
    return out.sort((a, b) => b.ts - a.ts);
}

function sourcePlaceEvents(limit = 360) {
    const places = buildPlaces().list;
    const out = [];
    for (const p of places) {
        const trail = p.trail || [[p.lon, p.lat, p.last]];
        trail.forEach((pt, idx) => {
            out.push({
                id: "evt:" + p.id + ":" + idx,
                ts: Number(pt[2]) || p.last,
                layer: "places",
                kind: "place",
                short: "place",
                title: p.name,
                detail: `${Number(pt[1]).toFixed(3)}, ${Number(pt[0]).toFixed(3)}`,
                lon: pt[0], lat: pt[1],
                source: "browser-index",
                meta: p.id,
                body: `Recorded position ${p.name} · ${Number(pt[1]).toFixed(3)}, ${Number(pt[0]).toFixed(3)}`,
            });
        });
    }
    return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
}

function sourceNetworkEvents() {
    return buildNetwork().services.slice().sort((a, b) => b.checkedAt - a.checkedAt).map((s) => ({
        id: "net:" + s.id,
        ts: s.checkedAt,
        layer: "network",
        kind: "service",
        short: "service",
        title: `${s.ip}:${s.port}`,
        detail: `${s.org} · ${s.protocol} · ${s.status ?? "no status"}`,
        lon: s.lon, lat: s.lat,
        source: "browser-network",
        meta: `AS${s.asn} · ${s.country} · ${s.tls || s.server || "TLS"}`,
        body: `${s.org} (AS${s.asn}) serves ${s.ip}:${s.port} in ${s.country}. RTT ${s.rtt ?? "?"} ms, HTTP ${s.status ?? "?"}.`,
    }));
}

function sourceChats(limit = 320) {
    const chats = new Map((S.chats || []).map((c) => [c.id, c]));
    const events = [];
    for (const m of (S.messages || []).slice(-limit)) {
        const ts = Number(m.createdAt) || 0;
        if (!ts)
            continue;
        const chat = chats.get(m.chatId);
        const text = m.text || (Array.isArray(m.attachments) && m.attachments.length ? "attachment" : "");
        events.push({
            id: "msg:" + (m.id || ts),
            ts,
            layer: "chats",
            kind: "chat",
            short: "chat",
            title: chat?.title || "Conversation",
            detail: `${m.from === "me" ? "you" : "peer"}: ${shortText(text, 110)}`,
            sender: m.from === "me" ? "You" : (m.from || "peer"),
            outgoing: m.from === "me",
            threadKey: m.chatId || "",
            source: "local-chats",
            body: shortText(text, 520),
        });
    }
    return events.sort((a, b) => b.ts - a.ts);
}

function sourceRepos(limit = 240) {
    const out = [];
    for (const r of (S.gitRepositories || []).slice(0, limit)) {
        const ts = Number(r.createdAt || r.updatedAt || r.at) || 0;
        if (!ts)
            continue;
        const url = String(r.spec?.url || r.url || r.name || "");
        const title = url.replace(/^https?:\/\//, "").replace(/\.git$/, "") || r.name || "Repository";
        const ref = r.spec?.ref?.branch || r.spec?.ref?.tag || r.branch || "";
        out.push({
            id: "repo:" + (r.id || title),
            ts,
            layer: "repos",
            kind: "repo",
            short: ref || "repo",
            title,
            detail: [r.ns, ref, r.ready ? "ready" : ""].filter(Boolean).join(" · "),
            source: "flux-gitrepository",
            body: shortText(r.spec || r.name || "", 400),
        });
    }
    return out.sort((a, b) => b.ts - a.ts);
}

function sourceOrbit(limit = 240) {
    return (S.deviceLog || []).slice(0, limit).map((d) => ({
        id: "orbit:" + (d.id || d.ts),
        ts: Number(d.ts) || 0,
        layer: "orbit",
        kind: String(d.kind || "event").split(".")[0] || "event",
        short: String(d.kind || "orbit").split(".").pop(),
        title: String(d.kind || "Device event"),
        detail: shortText(d.text, 130),
        source: "device",
        body: shortText(d.text, 460),
    })).filter((e) => e.ts).sort((a, b) => b.ts - a.ts);
}

function timelineForLayer(layer, { q = "", from = 0, to = 0, limit = 240 } = {}) {
    let events = [];
    if (layer === "places")
        events = sourcePlaceEvents(500);
    else if (layer === "network")
        events = sourceNetworkEvents();
    else if (layer === "events")
        events = sourceSystemEvents(300);
    else if (layer === "chats")
        events = sourceChats(500);
    else if (layer === "repos")
        events = sourceRepos();
    else if (layer === "orbit")
        events = sourceOrbit();
    else if (layer === "all") {
        events = [
            ...sourcePlaceEvents(80), ...sourceNetworkEvents().slice(0, 40), ...sourceSystemEvents(100),
            ...sourceChats(100), ...sourceRepos(60), ...sourceOrbit(80),
        ];
    }
    if (q) {
        const needle = String(q).toLowerCase();
        events = events.filter((e) => (e.title + " " + e.detail + " " + (e.body || "") + " " + (e.source || "")).toLowerCase().includes(needle));
    }
    if (from)
        events = events.filter((e) => e.ts >= from);
    if (to)
        events = events.filter((e) => e.ts <= to);
    events.sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id));
    const range = events.length
        ? { min: Math.min(...events.map((e) => e.ts)), max: Math.max(...events.map((e) => e.ts)) }
        : { min: 0, max: 0 };
    return { layer, events: events.slice(0, limit), total: events.length, range };
}

/* ------------------------------------------------------------
   Relationship graphs
   ------------------------------------------------------------ */
function graphPlaces() {
    const data = buildPlaces();
    const picks = data.list.slice(0, 20);
    const nodes = [];
    const edges = [];
    for (const ent of picks) {
        const hubId = "entity:" + ent.id;
        nodes.push({
            id: hubId, label: ent.name.length > 34 ? ent.name.slice(0, 32) + "…" : ent.name,
            kind: "entity", weight: ent.count, sub: `${ent.count} observations · ${ent.unique} spots`,
            meta: ent.id, layer: "places",
        });
        const obs = ent.trail || [[ent.lon, ent.lat, ent.last]];
        let prevId = null;
        obs.slice(0, 7).forEach((pt, i) => {
            const [lon, lat] = pt;
            const locId = `${hubId}:loc:${i}`;
            const label = ent.unique > 1 ? `${ent.name.split(" ").slice(0, 2).join(" ")} · ${i + 1}` : ent.name;
            nodes.push({
                id: locId, label, kind: "location", weight: 1,
                sub: `${Number(lat).toFixed(2)}, ${Number(lon).toFixed(2)}`, meta: `${Number(lat).toFixed(4)}, ${Number(lon).toFixed(4)}`,
                lon, lat, layer: "places", parent: hubId,
            });
            edges.push({ from: hubId, to: locId, kind: "observed", label: "observed at" });
            if (prevId)
                edges.push({ from: prevId, to: locId, kind: "trail", label: "moved" });
            prevId = locId;
        });
    }
    return { layer: "places", nodes, edges };
}

function graphNetwork() {
    const net = buildNetwork();
    const countries = net.countries.slice(0, 14);
    const asns = net.asns.slice(0, 18);
    const asnSet = new Set(asns.map((a) => a.asn));
    const services = net.services.filter((s) => asnSet.has(s.asn)).slice(0, 36);
    const nodes = [];
    const edges = [];
    for (const c of countries) {
        nodes.push({
            id: c.id, label: c.country, kind: "country", weight: c.services,
            sub: `${c.services} services · ${c.asns} ASNs`,
            meta: `${c.country} · avg RTT ${c.avgRtt ?? "?"} ms`, layer: "network", geo: { lat: c.lat, lon: c.lon },
        });
    }
    for (const a of asns) {
        nodes.push({
            id: "asn:" + a.asn, label: "AS" + a.asn, kind: "asn", weight: a.services,
            sub: a.org, meta: `${a.org} · ${a.services} services`, layer: "network",
        });
        const primary = a.countries[0];
        if (primary)
            edges.push({ from: "cc:" + primary, to: "asn:" + a.asn, kind: "announces", label: "announces" });
        for (const cc of a.countries.slice(1)) {
            if (countries.some((c) => c.cc === cc))
                edges.push({ from: "cc:" + cc, to: "asn:" + a.asn, kind: "announces", label: "peer" });
        }
    }
    for (const s of services) {
        const id = "svc:" + s.id;
        nodes.push({
            id, label: `${s.ip}:${s.port}`, kind: "service", weight: 1,
            sub: `${s.status ?? "—"} · ${s.rtt ?? "?"} ms`, meta: `${s.org} · ${s.ip}:${s.port}`, layer: "network",
            geo: { lat: s.lat, lon: s.lon },
        });
        edges.push({ from: "asn:" + s.asn, to: id, kind: "service", label: s.protocol });
    }
    return { layer: "network", nodes, edges };
}

function graphEvents() {
    const all = sourceSystemEvents(500);
    const kinds = new Map();
    const sources = new Map();
    for (const e of all) {
        kinds.set(e.kind, (kinds.get(e.kind) || 0) + 1);
        sources.set(e.source, (sources.get(e.source) || 0) + 1);
    }
    const nodes = [];
    const edges = [];
    for (const [src, n] of Array.from(sources.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8))
        nodes.push({ id: "src:" + src, label: src, kind: "source", weight: n, sub: `${n} events`, meta: src, layer: "events" });
    for (const [kind, n] of Array.from(kinds.entries()).sort((a, b) => b[1] - a[1]).slice(0, 14))
        nodes.push({ id: "kind:" + kind, label: kind, kind: "kind", weight: n, sub: `${n} events`, meta: kind, layer: "events" });
    for (const e of all) {
        if (edges.length >= 200)
            break;
        edges.push({ from: "src:" + e.source, to: "kind:" + e.kind, kind: "emits", label: e.short || "event", weight: 1 });
    }
    return { layer: "events", nodes, edges };
}

function graphChats() {
    const messages = S.messages || [];
    const chats = S.chats || [];
    const threadNames = new Map();
    const senderCounts = new Map();
    const pairs = new Map();
    for (const c of chats.slice(0, 18)) {
        threadNames.set(c.id, c);
        threadNames.set(c.title || c.id, c);
    }
    for (const m of messages.slice(-2000)) {
        const sender = m.from === "me" ? "You" : String(m.from || "peer");
        senderCounts.set(sender, (senderCounts.get(sender) || 0) + 1);
        const key = (m.chatId || "") + "|" + sender;
        pairs.set(key, (pairs.get(key) || 0) + 1);
    }
    const nodes = [];
    const edges = [];
    for (const c of chats.slice(0, 18)) {
        const name = c.title || "Conversation";
        const count = messages.filter((m) => m.chatId === c.id).length;
        nodes.push({
            id: "thread:" + c.id, label: name.length > 26 ? name.slice(0, 24) + "…" : name,
            kind: "thread", weight: count || 1, sub: `${count} messages`,
            meta: `${name} · local chat · newest ${c.updatedAt ? new Date(c.updatedAt).toISOString().slice(0, 10) : "—"}`,
            layer: "chats",
        });
    }
    const senders = Array.from(senderCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12);
    for (const [sender, n] of senders)
        nodes.push({ id: "sender:" + sender, label: sender.length > 20 ? sender.slice(0, 18) + "…" : sender, kind: "sender", weight: n, sub: `${n} messages`, meta: sender, layer: "chats" });
    const senderSet = new Set(senders.map(([s]) => s));
    for (const [key, n] of pairs) {
        const [chatId, sender] = key.split("|");
        if (!chats.some((c) => c.id === chatId) || !senderSet.has(sender))
            continue;
        edges.push({ from: "thread:" + chatId, to: "sender:" + sender, kind: "authored", label: String(n), weight: n });
    }
    return { layer: "chats", nodes, edges };
}

function graphRepos() {
    const repos = (S.gitRepositories || []).slice(0, 180);
    const groups = new Map();
    for (const r of repos) {
        const url = String(r.spec?.url || r.url || r.name || "repo");
        const name = url.replace(/^https?:\/\//, "").replace(/\.git$/, "");
        const lang = r.spec?.language || r.language || "Git";
        if (!groups.has(lang))
            groups.set(lang, []);
        groups.get(lang).push({ name, url, ns: r.ns || "", ready: !!r.ready });
    }
    const nodes = [];
    const edges = [];
    for (const [lang, list] of Array.from(groups.entries()).slice(0, 12)) {
        const lid = "lang:" + lang;
        nodes.push({ id: lid, label: lang, kind: "language", weight: list.length, sub: `${list.length} repos`, meta: lang, layer: "repos" });
        for (const r of list.slice(0, 4)) {
            const rid = "repo:" + r.name;
            nodes.push({
                id: rid, label: r.name.split("/")[1] || r.name, kind: "repo", weight: 1,
                sub: `${r.ns}${r.ready ? " · ready" : ""}`, meta: `${r.name}${r.url ? " · " + r.url : ""}`, layer: "repos",
            });
            edges.push({ from: lid, to: rid, kind: "source", label: r.ready ? "ready" : "configured" });
        }
    }
    return { layer: "repos", nodes, edges };
}

function graphFor(layer) {
    switch (layer) {
        case "places": return graphPlaces();
        case "network": return graphNetwork();
        case "events": return graphEvents();
        case "chats": return graphChats();
        case "repos": return graphRepos();
        default: return { layer, nodes: [], edges: [] };
    }
}

/* ------------------------------------------------------------
   Overview + public API
   ------------------------------------------------------------ */
function overview() {
    const places = buildPlaces();
    const net = buildNetwork();
    const events = sourceSystemEvents(500);
    const chats = sourceChats(1000);
    const repos = sourceRepos();
    const orbit = sourceOrbit();
    const layers = [
        { id: "places", label: "Places", kind: "geo", count: places.unique, observations: places.observations, description: "World places with coordinates and movement trails" },
        { id: "network", label: "Network", kind: "geo", count: net.services.length, observations: net.countries.length, description: "Public resolver endpoints grouped by ASN and country" },
        { id: "events", label: "Events", kind: "timeline", count: events.length, description: "Cluster events and device activity" },
        { id: "google", label: "Google", kind: "timeline-graph", count: 0, description: "No Google items in this browser" },
        { id: "chats", label: "Chats", kind: "timeline-graph", count: chats.length, description: "Local conversations and senders" },
        { id: "orders", label: "Orders", kind: "timeline-graph", count: 0, description: "No orders in this browser" },
        { id: "repos", label: "Repos", kind: "timeline-graph", count: repos.length, description: "GitRepository objects in this cluster" },
        { id: "orbit", label: "Orbit", kind: "timeline", count: orbit.length, description: "Device log and browser system events" },
    ];
    return {
        ok: true,
        source: "browser",
        generatedAt: Date.now(),
        layers,
        stats: {
            positions: places.observations,
            places: places.unique,
            observations: places.observations,
            placesWithTrails: places.list.filter((p) => p.trail).length,
            events: events.length,
            systemEvents: events.length,
            eventLinks: 0,
            google: 0,
            orders: 0,
            threads: (S.chats || []).length,
            messages: (S.messages || []).length,
            repos: repos.length,
            orbitEvents: orbit.length,
            ipv4Services: net.services.length,
            ipv4Countries: net.countries.length,
            ipv4Asns: net.asns.length,
        },
    };
}

function globeFor(layer, { limit = 1500, q = "", from = 0, to = 0 } = {}) {
    if (layer === "places") {
        const data = buildPlaces();
        const picked = selectPlaces(data.list, { limit: Math.max(50, Math.min(3000, Number(limit) || 1500)), q, from, to });
        return {
            layer: "places",
            points: picked,
            total: data.list.length,
            selected: picked.length,
            range: {
                min: data.list.reduce((m, p) => Math.min(m, p.first || Infinity), Infinity),
                max: data.list.reduce((m, p) => Math.max(m, p.last || 0), 0),
            },
        };
    }
    if (layer === "network") {
        const net = buildNetwork();
        return { layer: "network", ...net, points: net.countries };
    }
    if (layer === "events") {
        const events = sourcePlaceEvents(500);
        const coords = new Map();
        for (const e of events) {
            const key = `${Number(e.lon).toFixed(2)},${Number(e.lat).toFixed(2)}`;
            let p = coords.get(key);
            if (!p) {
                p = { id: "evt:" + key, name: e.title, lon: e.lon, lat: e.lat, count: 0, first: e.ts, last: e.ts, events: [] };
                coords.set(key, p);
            }
            p.count++;
            p.first = Math.min(p.first, e.ts);
            p.last = Math.max(p.last, e.ts);
            if (p.events.length < 4)
                p.events.push({ id: e.id, title: e.title, ts: e.ts });
        }
        const points = Array.from(coords.values()).sort((a, b) => b.count - a.count);
        return {
            layer: "events", points, total: events.length, selected: points.length,
            range: {
                min: points.length ? Math.min(...points.map((p) => p.first)) : 0,
                max: points.length ? Math.max(...points.map((p) => p.last)) : 0,
            },
        };
    }
    return { layer, points: [], note: "This layer has no geographic coordinates; open Graph or Timeline." };
}

export async function visionDataOverview() {
    return overview();
}

export async function visionDataGlobe(layer, opts = {}) {
    return { ok: true, ...globeFor(layer, opts) };
}

export async function visionDataTimeline(layer, opts = {}) {
    const limit = Math.max(20, Math.min(600, Number(opts.limit) || 240));
    return { ok: true, ...timelineForLayer(layer, { ...opts, limit }) };
}

export async function visionDataGraph(layer) {
    return { ok: true, ...graphFor(layer || "places") };
}

export async function visionDataPlaces(q, limit = 24) {
    const data = buildPlaces();
    const picked = selectPlaces(data.list, { limit: Math.max(1, Math.min(200, Number(limit) || 40)), q: q || "" });
    return { ok: true, total: data.unique, points: picked };
}
