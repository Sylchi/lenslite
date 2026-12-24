/* FCM ingress: Firebase Cloud Messaging HTTP v1 messages -> Gateway routes.
 *
 * FcmIngress (fcm.lenslite.io/v1) binds a Firebase project / topic to a
 * Gateway API Gateway (and the HTTPRoutes attached to it). Messages are
 * validated as FCM HTTP v1 payloads, optionally authenticated by verifying
 * the RS256 Google OIDC JWT against Google's JWK set with WebCrypto, then
 * turned into an HTTP request that is resolved by the Cilium Gateway data
 * plane (HTTPRoute/GRPCRoute matching, TLS, CiliumNetworkPolicy) and
 * dispatched to the backend Service. Browser Web Push delivery already lands
 * in public/sw.js; a payload marked `fcm` (or an FCM HTTP v1 body) can be
 * handed to ingestFcmMessage from the push inbox. No Firebase server SDK or
 * FCM service binary runs in the browser; FCM's message format, JWT signing
 * checks and Gateway path are real.
 */
import { uid, now } from "./core";
import { S, save } from "./store";
import { dispatchGatewayRequest, resolveGatewayRequest } from "./gateway";

export const FCM_API_VERSION = "v1";
const iso = (ts) => new Date(ts || now()).toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x == null ? {} : x));
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlBytes(s) {
    const raw = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = raw.length % 4 ? "=".repeat(4 - (raw.length % 4)) : "";
    const bin = atob(raw + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
function b64urlJson(s) {
    try { return JSON.parse(dec.decode(b64urlBytes(s))); }
    catch { return null; }
}

export function normalizeFcmIngress(input = {}) {
    const meta = input.metadata || {};
    const spec = input.spec || input;
    const gw = spec.gatewayRef || spec.gateway || {};
    return {
        id: input.id || uid("fcming"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        spec: {
            projectId: String(spec.projectId || "").trim(),
            topic: spec.topic ? String(spec.topic) : undefined,
            tokenPrefix: spec.tokenPrefix ? String(spec.tokenPrefix) : undefined,
            gatewayRef: { group: gw.group || "gateway.networking.k8s.io", kind: gw.kind || "Gateway", name: String(gw.name || "").toLowerCase(), namespace: gw.namespace ? String(gw.namespace).toLowerCase() : undefined },
            host: spec.host ? String(spec.host).toLowerCase() : undefined,
            path: spec.path ? String(spec.path).startsWith("/") ? String(spec.path) : "/" + String(spec.path) : "/",
            method: String(spec.method || "POST").toUpperCase(),
            routeRef: spec.routeRef ? { name: String(spec.routeRef.name || "").toLowerCase(), namespace: spec.routeRef.namespace ? String(spec.routeRef.namespace).toLowerCase() : undefined } : undefined,
        },
        labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(),
        status: clone(input.status || {}),
    };
}

export function fcmIngressResource(ing) {
    return {
        apiVersion: "fcm.lenslite.io/v1", kind: "FcmIngress",
        metadata: { name: ing.name, namespace: ing.ns, uid: ing.id, creationTimestamp: iso(ing.createdAt), generation: ing.generation || 1, ...(Object.keys(ing.labels || {}).length ? { labels: ing.labels } : {}), ...(Object.keys(ing.annotations || {}).length ? { annotations: ing.annotations } : {}) },
        spec: clone(ing.spec || {}), status: clone(ing.status || {}),
    };
}

function cond(type, status, reason, message, since) {
    return { type, status, reason, message, lastTransitionTime: iso(since) };
}

/** Reconcile FcmIngress bindings against existing Gateways. */
export function reconcileFcmIngresses(opts = {}) {
    const nowMs = Number(opts.nowMs) || Date.now();
    let changed = false;
    if (!Array.isArray(S.fcmIngresses)) S.fcmIngresses = [];
    const routeBindings = new Map();
    for (const ing of S.fcmIngresses) {
        const ref = ing.spec?.gatewayRef || {};
        const gwNs = ref.namespace || ing.ns;
        const gw = (S.gateways || []).find((g) => g.ns === gwNs && g.name === ref.name);
        const programmed = !!gw && (gw.status?.conditions || []).some((c) => c.type === "Programmed" && c.status === "True");
        const projectOk = !!ing.spec?.projectId;
        const ready = !!gw && programmed && projectOk;
        const conditions = [
            cond("Accepted", ready ? "True" : "False", ready ? "Accepted" : (!projectOk ? "InvalidSpec" : (!gw ? "GatewayNotFound" : "GatewayNotProgrammed")), ready ? "FcmIngress bound to Gateway " + gw.ns + "/" + gw.name : (!projectOk ? "spec.projectId is required" : (!gw ? "Gateway " + gwNs + "/" + ref.name + " not found" : "Gateway is not Programmed")), nowMs),
            cond("Programmed", ready ? "True" : "False", ready ? "Programmed" : "Pending", ready ? "FCM ingress ready" : "FCM ingress pending", nowMs),
        ];
        const next = {
            conditions,
            observedGeneration: ing.generation || 1,
            ingested: Number(ing.status?.ingested) || 0,
            lastMessageAt: Number(ing.status?.lastMessageAt) || 0,
            lastResult: ing.status?.lastResult || "",
            ...(ing.status?.fcm ? { fcm: ing.status.fcm } : {}),
        };
        if (JSON.stringify(next) !== JSON.stringify(ing.status || {})) { ing.status = next; changed = true; }
        if (ing.spec?.routeRef && ready) {
            const rrNs = ing.spec.routeRef.namespace || ing.ns;
            routeBindings.set(rrNs + "/" + ing.spec.routeRef.name, { ingress: ing.ns + "/" + ing.name, projectId: ing.spec.projectId, topic: ing.spec.topic || null });
        }
    }
    /* Reflect ready FcmIngress bindings on HTTPRoute status, clearing stale markers. */
    for (const route of S.httpRoutes || []) {
        const fcm = routeBindings.get(route.ns + "/" + route.name) || null;
        if (fcm) {
            if (JSON.stringify(route.status?.fcm || null) !== JSON.stringify(fcm)) {
                route.status = { ...(route.status || {}), fcm };
                changed = true;
            }
        }
        else if (route.status && route.status.fcm) {
            const { fcm: _drop, ...rest } = route.status;
            route.status = rest;
            changed = true;
        }
    }
    if (changed) save();
    return changed;
}

/** Normalize and validate an FCM HTTP v1 message. */
export function parseFcmMessage(input) {
    if (!input || typeof input !== "object") return { ok: false, error: "invalid_message", message: "FCM body must be a JSON object" };
    const body = input.message && typeof input.message === "object" ? input.message : input;
    const dataRaw = body.data;
    if (dataRaw != null && (typeof dataRaw !== "object" || Array.isArray(dataRaw)))
        return { ok: false, error: "invalid_data", message: "message.data must be a string map" };
    const data = {};
    for (const [k, v] of Object.entries(dataRaw || {})) {
        if (typeof v !== "string") return { ok: false, error: "invalid_data", message: "message.data[" + k + "] must be a string" };
        data[k] = v;
    }
    const target = body.token ? { kind: "token", value: String(body.token) } : body.topic ? { kind: "topic", value: String(body.topic) } : body.condition ? { kind: "condition", value: String(body.condition) } : null;
    if (!target) return { ok: false, error: "invalid_target", message: "message must include token, topic or condition" };
    if (body.topic != null && !/^[a-zA-Z0-9-_.~%]+$/.test(String(body.topic)))
        return { ok: false, error: "invalid_target", message: "message.topic has invalid characters" };
    return {
        ok: true,
        message: {
            data,
            notification: body.notification && typeof body.notification === "object" ? clone(body.notification) : undefined,
            android: body.android ? clone(body.android) : undefined,
            apns: body.apns ? clone(body.apns) : undefined,
            webpush: body.webpush ? clone(body.webpush) : undefined,
            fcmOptions: body.fcmOptions ? clone(body.fcmOptions) : undefined,
            target,
        },
    };
}

/** Verify a Google OIDC / Firebase ID JWT (RS256) using WebCrypto.
 * `certs` is Google's JWK set (array or {keys:[...]} or kid->JWK map). */
export async function verifyFcmJwt(token, opts = {}) {
    const nowSec = Math.floor((Number(opts.nowMs) || Date.now()) / 1000);
    const leeway = Number(opts.leewaySec) || 60;
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return { valid: false, reason: "malformed_jwt", message: "JWT must have three segments" };
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (!header || !claims) return { valid: false, reason: "malformed_jwt", message: "JWT header/payload is not JSON" };
    if (header.alg !== "RS256") return { valid: false, reason: "unsupported_alg", message: "only RS256 FCM OIDC tokens are accepted" };
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) return { valid: false, reason: "host_crypto_missing", message: "WebCrypto is unavailable" };
    let keys = opts.certs;
    if (keys && !Array.isArray(keys) && Array.isArray(keys.keys)) keys = keys.keys;
    if (keys && !Array.isArray(keys) && typeof keys === "object" && !keys.kty) {
        const map = keys;
        keys = Object.values(map);
    }
    if (!Array.isArray(keys) || !keys.length)
        return { valid: false, reason: "certs_missing", message: "Google JWK set is required to verify FCM OIDC tokens" };
    const jwk = keys.find((k) => k && k.kty === "RSA" && (!header.kid || k.kid === header.kid));
    if (!jwk) return { valid: false, reason: "key_not_found", message: "no Google signing key for kid " + (header.kid || "(none)") };
    let sig;
    try { sig = b64urlBytes(parts[2]); }
    catch { return { valid: false, reason: "malformed_jwt", message: "JWT signature is not base64url" }; }
    let ok = false;
    try {
        const key = await subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
        ok = await subtle.verify("RSASSA-PKCS1-v1_5", key, sig, enc.encode(parts[0] + "." + parts[1]));
    }
    catch (e) {
        return { valid: false, reason: "verify_failed", message: "JWT verification failed: " + (e && e.message ? e.message : String(e)) };
    }
    if (!ok) return { valid: false, reason: "bad_signature", message: "JWT signature did not verify" };
    if (typeof claims.exp !== "number" || claims.exp + leeway < nowSec)
        return { valid: false, reason: "expired", message: "JWT is expired or has no exp", claims };
    if (typeof claims.iat === "number" && claims.iat - leeway > nowSec)
        return { valid: false, reason: "not_yet_valid", message: "JWT iat is in the future", claims };
    const projectId = String(opts.projectId || "");
    const iss = String(claims.iss || "");
    const aud = claims.aud;
    const audList = Array.isArray(aud) ? aud.map(String) : (aud != null ? [String(aud)] : []);
    const allowedIss = [
        "https://securetoken.google.com/" + projectId,
        "https://accounts.google.com",
        "accounts.google.com",
        ...(opts.extraIssuers || []),
    ].filter((x) => x && !x.endsWith("/"));
    const firebaseIss = !!projectId && iss === "https://securetoken.google.com/" + projectId;
    if (!firebaseIss && !allowedIss.includes(iss))
        return { valid: false, reason: "bad_issuer", message: "unexpected issuer " + iss, claims };
    if (projectId && !audList.includes(projectId) && !(opts.audience && audList.includes(String(opts.audience))))
        return { valid: false, reason: "bad_audience", message: "audience does not include " + projectId, claims };
    if (firebaseIss) {
        if (!claims.sub || String(claims.sub).length > 128) return { valid: false, reason: "bad_subject", message: "Firebase token sub is invalid", claims };
        if (typeof claims.auth_time !== "number") return { valid: false, reason: "bad_auth_time", message: "Firebase token auth_time is required", claims };
    }
    return { valid: true, claims, header };
}

function ingressMatches(ing, parsed) {
    if (!ing.spec || !ing.spec.gatewayRef || !ing.spec.gatewayRef.name) return false;
    const target = parsed?.target || parsed?.message?.target;
    if (!target) return false;
    if (ing.spec.topic != null && ing.spec.topic !== "") {
        if (target.kind !== "topic" || target.value !== ing.spec.topic) return false;
    }
    if (ing.spec.tokenPrefix) {
        if (target.kind !== "token" || !target.value.startsWith(ing.spec.tokenPrefix)) return false;
    }
    return true;
}

/** Ingest one FCM message through an FcmIngress and the Gateway dataplane. */
export async function ingestFcmMessage(input, opts = {}) {
    const nowMs = Number(opts.nowMs) || Date.now();
    const parsed = parseFcmMessage(input);
    if (!parsed.ok) return { accepted: false, status: 400, error: parsed.error, message: parsed.message };
    const msg = parsed.message;
    if (!Array.isArray(S.fcmIngresses)) S.fcmIngresses = [];
    const candidates = S.fcmIngresses.filter((ing) => {
        if (opts.ns && ing.ns !== opts.ns) return false;
        if (opts.ingressName && ing.name !== opts.ingressName) return false;
        const ready = (ing.status?.conditions || []).some((c) => c.type === "Programmed" && c.status === "True");
        return ready && ingressMatches(ing, msg);
    });
    if (!candidates.length)
        return { accepted: false, status: 404, error: "no_ingress", message: "no ready FcmIngress matches this message" };
    const projectId = opts.projectId || (opts.ingress && opts.ingress.spec && opts.ingress.spec.projectId) || candidates[0].spec?.projectId || "";
    const matching = projectId ? candidates.filter((ing) => !ing.spec.projectId || ing.spec.projectId === projectId) : candidates;
    if (!matching.length)
        return { accepted: false, status: 404, error: "no_ingress", message: "no ready FcmIngress matches project " + projectId };
    let auth = { verified: false, reason: opts.source === "push" ? "push-origin" : "unsigned" };
    if (opts.token) {
        const verified = await verifyFcmJwt(opts.token, { certs: opts.certs, projectId, nowMs, leewaySec: opts.leewaySec, audience: opts.audience, extraIssuers: opts.extraIssuers });
        if (!verified.valid) return { accepted: false, status: 401, error: "unauthorized", reason: verified.reason, message: verified.message };
        auth = { ...verified, verified: true };
    }
    else if (opts.requireAuth === true) {
        return { accepted: false, status: 401, error: "unauthorized", reason: "token_required", message: "FCM ingress requires an OIDC token" };
    }
    const ing = matching[0];
    const data = msg.data || {};
    let headers = {};
    if (data.headers) {
        try {
            const h = JSON.parse(data.headers);
            if (h && typeof h === "object") for (const [k, v] of Object.entries(h)) headers[k] = String(v);
        }
        catch { /* ignore malformed headers */ }
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
        headers["content-type"] = "application/json; charset=utf-8";
    if (auth.claims?.sub) headers["x-fcm-subject"] = String(auth.claims.sub);
    headers["x-fcm-project"] = ing.spec.projectId || projectId || "";
    if (msg.target.kind === "topic") headers["x-fcm-topic"] = msg.target.value;
    const host = ing.spec.host || data.host || "fcm.lenslite.local";
    let path = (ing.spec.path && ing.spec.path !== "/") ? ing.spec.path : (data.path || ing.spec.path || "/");
    if (!path.startsWith("/")) path = "/" + path;
    const method = String(ing.spec.method || data.method || "POST").toUpperCase();
    const body = data.body != null ? data.body : JSON.stringify({ data, ...(msg.notification ? { notification: msg.notification } : {}), ...(msg.fcmOptions ? { fcmOptions: msg.fcmOptions } : {}) });
    /* Ensure the request only matches routes under this ingress' Gateway. */
    const gwNs = ing.spec.gatewayRef.namespace || ing.ns;
    const req = { host, path, method, headers, body, peerIP: opts.peerIP || "", scheme: opts.scheme || "http", gatewayNs: gwNs, gatewayName: ing.spec.gatewayRef.name };
    const decision = resolveGatewayRequest(req);
    let result;
    if (decision.matched && decision.gateway && decision.gateway.ns === gwNs && decision.gateway.name === ing.spec.gatewayRef.name) {
        if (ing.spec.routeRef) {
            const rrNs = ing.spec.routeRef.namespace || ing.ns;
            if (!decision.route || decision.route.ns !== rrNs || decision.route.name !== ing.spec.routeRef.name)
                result = { ...decision, matched: false, status: 404, reason: "ingress-route-mismatch" };
            else
                result = await dispatchGatewayRequest(req, opts);
        }
        else {
            result = await dispatchGatewayRequest(req, opts);
        }
    }
    else {
        result = { ...decision, status: decision.matched ? 404 : (decision.status || 404), reason: decision.matched ? "ingress-gateway-mismatch" : decision.reason };
    }
    const accepted = result.matched && result.status >= 200 && result.status < 400;
    ing.status = {
        ...(ing.status || {}),
        ingested: (Number(ing.status?.ingested) || 0) + 1,
        lastMessageAt: nowMs,
        lastResult: String(result.status || 0) + " " + (result.kind || result.reason || ""),
        fcm: {
            messageId: String(data.messageId || data["google.message_id"] || ("fcm-" + nowMs)),
            targetKind: msg.target.kind,
            target: msg.target.kind === "token" ? "(token)" : msg.target.value,
            authVerified: !!auth.verified,
        },
    };
    save();
    return {
        accepted,
        status: result.status || (accepted ? 200 : 502),
        ingress: { name: ing.name, ns: ing.ns },
        gateway: decision.gateway ? { name: decision.gateway.name, ns: decision.gateway.ns } : null,
        route: decision.route ? { name: decision.route.name, ns: decision.route.ns, kind: decision.kindName } : null,
        service: decision.service || null,
        auth: { verified: !!auth.verified, reason: auth.reason || "verified", subject: auth.claims?.sub || null },
        decision: result,
    };
}

/* Hook called by push.js when the service worker delivers a push payload. */
export async function handleFcmPushPayload(payload, opts = {}) {
    if (!payload || typeof payload !== "object") return null;
    const isFcm = payload.fcm === true || (payload.message && typeof payload.message === "object" && !payload.signal) || (payload.data && typeof payload.data === "object" && payload.from && !payload.signal);
    if (!isFcm) return null;
    let body;
    if (payload.message && typeof payload.message === "object") {
        body = { message: payload.message };
    }
    else if (Array.isArray(payload.data) || payload.data == null || !Object.values(payload.data || {}).every((v) => typeof v === "string")) {
        /* Raw FCM data pushes encode data values as strings */
        const data = {};
        for (const [k, v] of Object.entries(payload.data || {})) data[k] = typeof v === "string" ? v : JSON.stringify(v);
        body = { message: { data, ...(typeof payload.from === "string" && payload.from.startsWith("/topics/") ? { topic: payload.from.slice(8) } : { token: String(payload.token || payload.fcmToken || "browser-push") }) } };
    }
    else {
        body = { message: { data: payload.data, ...(typeof payload.from === "string" && payload.from.startsWith("/topics/") ? { topic: payload.from.slice(8) } : { token: String(payload.token || payload.fcmToken || "browser-push") }) } };
    }
    return await ingestFcmMessage(body, { source: "push", ...opts });
}

export function fcmSummary() {
    return (S.fcmIngresses || []).map((i) => ({
        name: i.name, ns: i.ns, projectId: i.spec?.projectId || "", topic: i.spec?.topic || "",
        gateway: (i.spec?.gatewayRef?.namespace || i.ns) + "/" + (i.spec?.gatewayRef?.name || ""),
        ready: (i.status?.conditions || []).some((c) => c.type === "Programmed" && c.status === "True"),
        ingested: Number(i.status?.ingested) || 0, lastMessageAt: Number(i.status?.lastMessageAt) || 0,
    }));
}
