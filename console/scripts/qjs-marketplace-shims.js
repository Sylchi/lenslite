/* Minimal browser globals for running marketplace ESM tests under QuickJS.
 * No node:* modules: qjs provides neither TextEncoder nor WebCrypto/IndexedDB. */

if (typeof globalThis.TextEncoder === "undefined") {
    globalThis.TextEncoder = class TextEncoder {
        constructor() { this.encoding = "utf-8"; }
        encode(input = "") {
            const str = String(input);
            const out = [];
            for (let i = 0; i < str.length; i++) {
                let code = str.charCodeAt(i);
                if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
                    const next = str.charCodeAt(i + 1);
                    if (next >= 0xDC00 && next <= 0xDFFF) {
                        code = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
                        i++;
                    }
                }
                if (code < 0x80) out.push(code);
                else if (code < 0x800) out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
                else if (code < 0x10000) out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
                else out.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 0x3F), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
            }
            return Uint8Array.from(out);
        }
    };
}
if (typeof globalThis.TextDecoder === "undefined") {
    globalThis.TextDecoder = class TextDecoder {
        constructor() { this.encoding = "utf-8"; }
        decode(input = new Uint8Array()) {
            const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
            let out = "";
            for (let i = 0; i < bytes.length;) {
                const b = bytes[i++];
                if (b < 0x80) out += String.fromCharCode(b);
                else if (b < 0xE0) out += String.fromCharCode(((b & 0x1F) << 6) | (bytes[i++] & 0x3F));
                else if (b < 0xF0) out += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F));
                else {
                    const cp = ((b & 0x07) << 18) | ((bytes[i++] & 0x3F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F);
                    const off = cp - 0x10000;
                    out += String.fromCharCode(0xD800 + (off >> 10), 0xDC00 + (off & 0x3FF));
                }
            }
            return out;
        }
    };
}
if (typeof globalThis.atob === "undefined") {
    globalThis.atob = function (value) {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        const s = String(value).replace(/[^A-Za-z0-9+/]/g, "");
        let out = "";
        for (let i = 0; i < s.length; i += 4) {
            const a = alphabet.indexOf(s[i]), b = alphabet.indexOf(s[i + 1]);
            const c = s[i + 2] ? alphabet.indexOf(s[i + 2]) : 0, d = s[i + 3] ? alphabet.indexOf(s[i + 3]) : 0;
            out += String.fromCharCode((a << 2) | (b >> 4));
            if (s[i + 2]) out += String.fromCharCode(((b & 15) << 4) | (c >> 2));
            if (s[i + 3]) out += String.fromCharCode(((c & 3) << 6) | d);
        }
        return out;
    };
}
if (typeof globalThis.btoa === "undefined") {
    globalThis.btoa = function (value) {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        const s = String(value);
        let out = "";
        for (let i = 0; i < s.length; i += 3) {
            const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
            out += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)];
            out += i + 1 < s.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=";
            out += i + 2 < s.length ? alphabet[c & 63] : "=";
        }
        return out;
    };
}
if (typeof globalThis.queueMicrotask === "undefined") {
    globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn);
}
if (typeof globalThis.setTimeout === "undefined") {
    let timerId = 0;
    const timers = new Map();
    const makeTimer = (fn, ms) => {
        const id = ++timerId;
        timers.set(id, { fn, ms });
        return { id, unref() { return this; }, ref() { return this; } };
    };
    globalThis.setTimeout = (fn, ms) => makeTimer(fn, ms);
    globalThis.clearTimeout = (t) => { const id = t && typeof t === "object" ? t.id : t; timers.delete(id); };
    globalThis.setInterval = (fn, ms) => makeTimer(fn, ms);
    globalThis.clearInterval = (t) => { const id = t && typeof t === "object" ? t.id : t; timers.delete(id); };
}

/* SHA-256 */
function sha256Bytes(input) {
    const msg = input instanceof Uint8Array ? input : new Uint8Array(input);
    const K = new Uint32Array([
        0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
        0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
        0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
        0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
        0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
        0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
    ]);
    const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    const total = Math.ceil((msg.length + 9) / 64) * 64;
    const padded = new Uint8Array(total);
    padded.set(msg);
    padded[msg.length] = 0x80;
    const bits = msg.length * 8;
    const view = new DataView(padded.buffer);
    view.setUint32(total - 8, Math.floor(bits / 0x100000000), false);
    view.setUint32(total - 4, bits >>> 0, false);
    const W = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
            const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
            W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
        }
        let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    const out = new Uint8Array(32);
    const ov = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i], false);
    return out;
}

/* P-256 (secp256r1) ECDSA + ECDH key material for the WebCrypto subset used by
 * the browser marketplace modules under QuickJS. */
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const A = P - 3n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;
const G = { x: GX, y: GY };
const mod = (a, m = P) => { const r = a % m; return r >= 0n ? r : r + m; };
function modPow(base, exp, m = P) {
    let result = 1n, b = mod(base, m), e = exp;
    while (e > 0n) {
        if (e & 1n) result = mod(result * b, m);
        b = mod(b * b, m);
        e >>= 1n;
    }
    return result;
}
const modInv = (a, m = P) => modPow(a, m - 2n, m);
function pointAdd(p1, p2) {
    if (!p1) return p2;
    if (!p2) return p1;
    if (p1.x === p2.x) {
        if (mod(p1.y + p2.y) === 0n) return null;
        const lambda = mod((3n * p1.x * p1.x + A) * modInv(2n * p1.y));
        const x3 = mod(lambda * lambda - 2n * p1.x);
        return { x: x3, y: mod(lambda * (p1.x - x3) - p1.y) };
    }
    const lambda = mod((p2.y - p1.y) * modInv(p2.x - p1.x));
    const x3 = mod(lambda * lambda - p1.x - p2.x);
    return { x: x3, y: mod(lambda * (p1.x - x3) - p1.y) };
}
function pointMul(p, scalar) {
    let result = null, addend = p, k = mod(scalar, N);
    while (k > 0n) {
        if (k & 1n) result = pointAdd(result, addend);
        addend = pointAdd(addend, addend);
        k >>= 1n;
    }
    return result;
}
function bytesToBigInt(bytes) {
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    return n;
}
function bigIntToBytes(n, length = 32) {
    const out = new Uint8Array(length);
    let v = n;
    for (let i = length - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
    return out;
}
function b64urlEncode(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(text) {
    const s = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
function randomBytes(length) {
    const out = new Uint8Array(length);
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
        cryptoObj.getRandomValues(out);
    }
    else {
        for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
    }
    return out;
}
function randomScalar() {
    for (let tries = 0; tries < 64; tries++) {
        const d = mod(bytesToBigInt(randomBytes(32)), N - 1n) + 1n;
        if (d > 0n && d < N) return d;
    }
    return 1n;
}
function pointFromPrivate(d) {
    const pub = pointMul(G, d);
    if (!pub) throw new Error("invalid EC private key");
    return pub;
}
function rawPublicFromPoint(p) {
    const out = new Uint8Array(65);
    out[0] = 4;
    out.set(bigIntToBytes(p.x, 32), 1);
    out.set(bigIntToBytes(p.y, 32), 33);
    return out;
}
function pointFromRaw(bytes) {
    if (bytes.length !== 65 || bytes[0] !== 4) throw new Error("invalid EC public key");
    const x = bytesToBigInt(bytes.subarray(1, 33));
    const y = bytesToBigInt(bytes.subarray(33, 65));
    if (mod(y * y - (x * x * x + A * x + B)) !== 0n) throw new Error("EC point is not on P-256");
    return { x, y };
}
const subtle = {
    async digest(alg, data) {
        const name = typeof alg === "string" ? alg : alg && alg.name;
        if (String(name).toUpperCase() !== "SHA-256") throw new Error("unsupported digest: " + name);
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        return sha256Bytes(bytes).buffer;
    },
    async generateKey(alg, extractable, usages) {
        const d = randomScalar();
        const pub = pointFromPrivate(d);
        const name = String(alg && alg.name || "");
        const crv = String(alg && alg.namedCurve || "P-256").toUpperCase();
        if (crv !== "P-256" && crv !== "P-256") throw new Error("unsupported curve: " + crv);
        const privateKey = { type: "private", alg: name, crv: "P-256", d, x: pub.x, y: pub.y, extractable: !!extractable, usages: Array.from(usages || []) };
        const publicKey = { type: "public", alg: name, crv: "P-256", x: pub.x, y: pub.y, extractable: true, usages: ["verify"] };
        return { privateKey, publicKey };
    },
    async exportKey(format, key) {
        if (!key || typeof key !== "object") throw new Error("invalid key");
        if (format === "raw") {
            if (key.type !== "public") throw new Error("raw export requires a public key");
            return rawPublicFromPoint({ x: key.x, y: key.y }).buffer;
        }
        if (format === "jwk") {
            const jwk = { kty: "EC", crv: "P-256", x: b64urlEncode(bigIntToBytes(key.x, 32)), y: b64urlEncode(bigIntToBytes(key.y, 32)), key_ops: key.usages || [], ext: true };
            if (key.type === "private") jwk.d = b64urlEncode(bigIntToBytes(key.d, 32));
            return jwk;
        }
        throw new Error("unsupported export format: " + format);
    },
    async importKey(format, keyData, alg, extractable, usages) {
        const name = String(alg && alg.name || "");
        if (format === "raw") {
            const bytes = keyData instanceof Uint8Array ? keyData : new Uint8Array(keyData);
            const p = pointFromRaw(bytes);
            return { type: "public", alg: name, crv: "P-256", x: p.x, y: p.y, extractable: !!extractable, usages: Array.from(usages || []) };
        }
        if (format === "jwk") {
            if (!keyData || typeof keyData !== "object") throw new Error("invalid JWK");
            let x = keyData.x ? bytesToBigInt(b64urlDecode(keyData.x)) : null;
            let y = keyData.y ? bytesToBigInt(b64urlDecode(keyData.y)) : null;
            if (keyData.d) {
                const d = bytesToBigInt(b64urlDecode(keyData.d));
                const p = pointFromPrivate(d);
                return { type: "private", alg: name, crv: "P-256", d, x: p.x, y: p.y, extractable: !!extractable, usages: Array.from(usages || []) };
            }
            if (x == null || y == null) throw new Error("invalid JWK public key");
            return { type: "public", alg: name, crv: "P-256", x, y, extractable: !!extractable, usages: Array.from(usages || []) };
        }
        throw new Error("unsupported import format: " + format);
    },
    async sign(alg, key, data) {
        if (!key || key.type !== "private" || key.d == null) throw new Error("signing requires a private key");
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const e = bytesToBigInt(sha256Bytes(bytes));
        while (true) {
            const k = randomScalar();
            const R = pointMul(G, k);
            if (!R) continue;
            const r = mod(R.x, N);
            if (r === 0n) continue;
            const s = mod(modInv(k, N) * (e + key.d * r), N);
            if (s === 0n) continue;
            const out = new Uint8Array(64);
            out.set(bigIntToBytes(r, 32), 0);
            out.set(bigIntToBytes(s, 32), 32);
            return out.buffer;
        }
    },
    async verify(alg, key, sig, data) {
        try {
            if (!key || key.type !== "public") return false;
            const sigBytes = sig instanceof Uint8Array ? sig : new Uint8Array(sig);
            if (sigBytes.length !== 64) return false;
            const r = bytesToBigInt(sigBytes.subarray(0, 32));
            const s = bytesToBigInt(sigBytes.subarray(32, 64));
            if (r <= 0n || r >= N || s <= 0n || s >= N) return false;
            const msg = data instanceof Uint8Array ? data : new Uint8Array(data);
            const e = bytesToBigInt(sha256Bytes(msg));
            const w = modInv(s, N);
            const u1 = mod(e * w, N);
            const u2 = mod(r * w, N);
            const point = pointAdd(pointMul(G, u1), pointMul({ x: key.x, y: key.y }, u2));
            if (!point) return false;
            return mod(point.x, N) === r;
        }
        catch {
            return false;
        }
    },
    async deriveBits(alg, key, length) {
        throw new Error("ECDH deriveBits is not used by the marketplace tests");
    },
};
if (typeof globalThis.crypto === "undefined") {
    globalThis.crypto = {
        subtle,
        getRandomValues(view) {
            if (!(view instanceof Uint8Array)) view = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
            for (let i = 0; i < view.length; i++) view[i] = Math.floor(Math.random() * 256);
            return view;
        },
    };
}
else if (!globalThis.crypto.subtle) {
    globalThis.crypto.subtle = subtle;
}

/* Minimal in-memory IndexedDB + localStorage + DOM-ish globals. */
const dbStores = new Map();
const fakeDb = {
    objectStoreNames: { contains: (name) => dbStores.has(String(name)) },
    createObjectStore(name) { if (!dbStores.has(String(name))) dbStores.set(String(name), new Map()); return {}; },
    transaction(name) {
        let map = dbStores.get(String(name));
        if (!map) { map = new Map(); dbStores.set(String(name), map); }
        const tx = {};
        const settle = (req, result) => {
            req.result = result;
            queueMicrotask(() => {
                try { if (req.onsuccess) req.onsuccess({ target: req }); }
                finally { if (tx.oncomplete) tx.oncomplete({ target: tx }); }
            });
        };
        tx.objectStore = () => ({
            get(key) { const req = {}; settle(req, map.get(key)); return req; },
            put(value, key) { const k = key == null ? value && value.id : key; map.set(k, value); const req = {}; settle(req, k); return req; },
            delete(key) { map.delete(key); const req = {}; settle(req, undefined); return req; },
            clear() { map.clear(); const req = {}; settle(req, undefined); return req; },
            getAll() { const req = {}; settle(req, Array.from(map.values())); return req; },
        });
        return tx;
    },
};
if (typeof globalThis.indexedDB === "undefined") {
    globalThis.indexedDB = {
        open() {
            const req = {};
            queueMicrotask(() => {
                req.result = fakeDb;
                try { if (req.onupgradeneeded) req.onupgradeneeded({ target: req }); }
                finally { if (req.onsuccess) req.onsuccess({ target: req }); }
            });
            return req;
        },
    };
}
if (typeof globalThis.localStorage === "undefined") {
    const store = new Map();
    globalThis.localStorage = {
        getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
        setItem: (k, v) => { store.set(String(k), String(v)); },
        removeItem: (k) => { store.delete(String(k)); },
    };
}
if (typeof globalThis.window === "undefined") {
    globalThis.window = {
        addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
        isSecureContext: true,
    };
}
if (typeof globalThis.location === "undefined") {
    globalThis.location = {
        origin: "https://lenslite.test", pathname: "/", search: "", hash: "",
        href: "https://lenslite.test/", toString: () => "https://lenslite.test/",
    };
}
if (typeof globalThis.navigator === "undefined") {
    globalThis.navigator = {
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
        platform: "Linux x86_64",
        hardwareConcurrency: 8,
        deviceMemory: 8,
        maxTouchPoints: 0,
        language: "en",
        languages: ["en"],
        userAgentData: {
            platform: "Linux",
            async getHighEntropyValues() { return { architecture: "x86_64", bitness: "64", platformVersion: "6.0", model: "" }; },
        },
        storage: {
            async estimate() { return { quota: 64 * 1024 * 1024 * 1024, usage: 0 }; },
            async persisted() { return false; },
        },
    };
}
if (typeof globalThis.document === "undefined") {
    globalThis.document = {
        visibilityState: "visible",
        addEventListener() {}, removeEventListener() {},
        createElement() { return { getContext() { return null; } }; },
    };
}
if (typeof globalThis.URLSearchParams === "undefined") {
    globalThis.URLSearchParams = class URLSearchParams {
        constructor(init = "") {
            this._entries = [];
            const text = String(init || "").replace(/^\?/, "");
            if (!text) return;
            for (const pair of text.split("&")) {
                if (!pair) continue;
                const eq = pair.indexOf("=");
                const rawKey = eq < 0 ? pair : pair.slice(0, eq);
                const rawValue = eq < 0 ? "" : pair.slice(eq + 1);
                const decode = (s) => {
                    try { return decodeURIComponent(s.replace(/\+/g, " ")); }
                    catch { return s; }
                };
                this._entries.push([decode(rawKey), decode(rawValue)]);
            }
        }
        get(name) {
            const key = String(name);
            const found = this._entries.find(([k]) => k === key);
            return found ? found[1] : null;
        }
        getAll(name) {
            const key = String(name);
            return this._entries.filter(([k]) => k === key).map(([, v]) => v);
        }
        has(name) { return this.get(name) != null; }
        set(name, value) {
            const key = String(name);
            const next = this._entries.filter(([k]) => k !== key);
            next.push([key, String(value)]);
            this._entries = next;
        }
        append(name, value) { this._entries.push([String(name), String(value)]); }
        delete(name) {
            const key = String(name);
            this._entries = this._entries.filter(([k]) => k !== key);
        }
        entries() { return this._entries[Symbol.iterator](); }
        keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
        values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
        [Symbol.iterator]() { return this.entries(); }
        toString() {
            const encode = (s) => encodeURIComponent(s).replace(/%20/g, "+");
            return this._entries.map(([k, v]) => encode(k) + "=" + encode(v)).join("&");
        }
    };
}
if (typeof globalThis.structuredClone === "undefined") {
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}
