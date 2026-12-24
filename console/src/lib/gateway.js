/* Cilium + Gateway API control plane and data-plane matcher.
 *
 * This is a browser-native implementation of the Gateway API resources
 * (GatewayClass, Gateway, HTTPRoute, GRPCRoute) with Cilium's default
 * GatewayClass and CiliumNetworkPolicy semantics. It reconciles status the
 * way the Cilium gateway controller does (Accepted/Programmed/ResolvedRefs
 * conditions) and resolves inbound requests to real Service endpoints that
 * the in-browser runtime serves. TLS listeners validate cert-manager
 * Certificate/Secret material; certificate issuance itself is real ECDSA
 * P-256 X.509 done by cert-manager.js. No upstream Cilium binary is run.
 */
import { uid, now } from "./core";
import { S, save, endpointsFor } from "./store";

export const CILIUM_GATEWAY_CLASS = "cilium";
export const CILIUM_CONTROLLER_NAME = "io.cilium/gateway-controller";
const DNS_SUB = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const iso = (ts) => new Date(ts || now()).toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x == null ? {} : x));

function validDnsName(name, max = 253) {
    if (!name || typeof name !== "string" || name.length > max) return false;
    return String(name).toLowerCase().split(".").every((p) => p.length > 0 && p.length <= 63 && DNS_SUB.test(p));
}
function mapping(list) {
    if (!list) return {};
    if (typeof list === "string") return { "": list };
    return list;
}
function ipv4ToInt(ip) {
    const parts = String(ip || "").split(".");
    if (parts.length !== 4) return null;
    let n = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const v = Number(part);
        if (v < 0 || v > 255) return null;
        n = ((n << 8) | v) >>> 0;
    }
    return n;
}
function cidrContains(cidr, ip) {
    const [baseRaw, bitsRaw] = String(cidr || "").trim().split("/");
    const base = ipv4ToInt(baseRaw);
    const addr = ipv4ToInt(ip);
    if (base == null || addr == null) return false;
    const bits = bitsRaw == null ? 32 : Number(bitsRaw);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((base & mask) >>> 0) === ((addr & mask) >>> 0);
}
function fqdnPatternMatch(pattern, fqdn) {
    const pat = String(pattern || "").trim().toLowerCase().replace(/\.$/, "");
    const name = String(fqdn || "").trim().toLowerCase().replace(/\.$/, "");
    if (!pat || !name) return false;
    if (pat.startsWith(".")) return name.endsWith(pat);
    if (pat.includes("*")) {
        try {
            return new RegExp("^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(name);
        }
        catch {
            return false;
        }
    }
    return pat === name;
}
function cond(type, status, reason, message, since) {
    return { type, status, reason, message, lastTransitionTime: iso(since) };
}
function setCond(conditions, type, status, reason, message, nowMs) {
    const list = Array.isArray(conditions) ? conditions.slice() : [];
    const i = list.findIndex((c) => c && c.type === type);
    if (i >= 0) {
        if (list[i].status !== status || list[i].reason !== reason || list[i].message !== message) {
            list[i] = cond(type, status, reason, message, nowMs);
            return { list, changed: true };
        }
        return { list, changed: false };
    }
    list.push(cond(type, status, reason, message, nowMs));
    return { list, changed: true };
}

export function gatewayClassResource(c) {
    const out = {
        apiVersion: "gateway.networking.k8s.io/v1", kind: "GatewayClass",
        metadata: { name: c.name, uid: c.id || c.name, creationTimestamp: iso(c.createdAt), resourceVersion: String(c.generation || 1), ...(c.labels && Object.keys(c.labels).length ? { labels: c.labels } : {}), ...(c.annotations && Object.keys(c.annotations).length ? { annotations: c.annotations } : {}) },
        spec: { controllerName: c.controllerName || CILIUM_CONTROLLER_NAME, ...(c.parametersRef ? { parametersRef: c.parametersRef } : {}), ...(c.description ? { description: c.description } : {}) },
        status: clone(c.status || {}),
    };
    return out;
}
export function gatewayResource(g) {
    return {
        apiVersion: "gateway.networking.k8s.io/v1", kind: "Gateway",
        metadata: { name: g.name, namespace: g.ns, uid: g.id || g.name, creationTimestamp: iso(g.createdAt), resourceVersion: String(g.generation || 1), ...(g.labels && Object.keys(g.labels).length ? { labels: g.labels } : {}), ...(g.annotations && Object.keys(g.annotations).length ? { annotations: g.annotations } : {}) },
        spec: { gatewayClassName: g.gatewayClassName || CILIUM_GATEWAY_CLASS, listeners: clone(g.listeners || []), ...(g.addresses ? { addresses: clone(g.addresses) } : {}) },
        status: clone(g.status || {}),
    };
}
export function httpRouteResource(r) {
    return {
        apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute",
        metadata: { name: r.name, namespace: r.ns, uid: r.id || r.name, creationTimestamp: iso(r.createdAt), resourceVersion: String(r.generation || 1), ...(r.labels && Object.keys(r.labels).length ? { labels: r.labels } : {}), ...(r.annotations && Object.keys(r.annotations).length ? { annotations: r.annotations } : {}) },
        spec: { parentRefs: clone(r.parentRefs || []), hostnames: clone(r.hostnames || []), rules: clone(r.rules || []) },
        status: clone(r.status || {}),
    };
}
export function grpcRouteResource(r) {
    return {
        apiVersion: "gateway.networking.k8s.io/v1", kind: "GRPCRoute",
        metadata: { name: r.name, namespace: r.ns, uid: r.id || r.name, creationTimestamp: iso(r.createdAt), resourceVersion: String(r.generation || 1), ...(r.labels && Object.keys(r.labels).length ? { labels: r.labels } : {}), ...(r.annotations && Object.keys(r.annotations).length ? { annotations: r.annotations } : {}) },
        spec: { parentRefs: clone(r.parentRefs || []), hostnames: clone(r.hostnames || []), rules: clone(r.rules || []) },
        status: clone(r.status || {}),
    };
}
export function ciliumNetworkPolicyResource(p) {
    return {
        apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy",
        metadata: { name: p.name, namespace: p.ns, uid: p.id || p.name, creationTimestamp: iso(p.createdAt), resourceVersion: String(p.generation || 1), ...(p.labels && Object.keys(p.labels).length ? { labels: p.labels } : {}), ...(p.annotations && Object.keys(p.annotations).length ? { annotations: p.annotations } : {}) },
        spec: clone(p.spec || {}), status: clone(p.status || {}),
    };
}

export function normalizeGatewayClass(input = {}) {
    const meta = input.metadata || {};
    const name = String(input.name || meta.name || "").trim().toLowerCase();
    return {
        id: input.id || uid("gwc"), name,
        controllerName: String(input.controllerName || input.spec?.controllerName || CILIUM_CONTROLLER_NAME),
        parametersRef: input.parametersRef || input.spec?.parametersRef || null,
        description: String(input.description || input.spec?.description || ""),
        labels: clone(input.labels || meta.labels || {}),
        annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(),
        status: clone(input.status || {}),
    };
}
export function normalizeGateway(input = {}) {
    const meta = input.metadata || {};
    const spec = input.spec || input;
    return {
        id: input.id || uid("gw"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        gatewayClassName: String(spec.gatewayClassName || input.gatewayClassName || CILIUM_GATEWAY_CLASS),
        listeners: clone(spec.listeners || input.listeners || []).map((l, i) => ({
            name: String(l.name || "http-" + i),
            hostname: l.hostname ? String(l.hostname).toLowerCase() : undefined,
            port: Number(l.port) || (l.protocol === "HTTPS" ? 443 : 80),
            protocol: String(l.protocol || "HTTP").toUpperCase(),
            tls: l.tls ? clone(l.tls) : undefined,
            allowedRoutes: l.allowedRoutes ? clone(l.allowedRoutes) : undefined,
        })),
        addresses: clone(input.addresses || []),
        labels: clone(input.labels || meta.labels || {}),
        annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(),
        status: clone(input.status || {}),
    };
}
export function normalizeHttpRoute(input = {}) {
    const meta = input.metadata || {};
    const spec = input.spec || input;
    return {
        id: input.id || uid("httproute"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        parentRefs: clone(spec.parentRefs || input.parentRefs || []).map((p) => ({
            group: p.group || "gateway.networking.k8s.io", kind: p.kind || "Gateway",
            name: String(p.name || "").toLowerCase(), namespace: p.namespace ? String(p.namespace).toLowerCase() : undefined,
            sectionName: p.sectionName || undefined, port: p.port != null ? Number(p.port) : undefined,
        })),
        hostnames: (spec.hostnames || input.hostnames || []).map((h) => String(h).toLowerCase()),
        rules: clone(spec.rules || input.rules || []).map((r) => ({
            matches: clone(r.matches || [{}]),
            filters: clone(r.filters || []),
            backendRefs: clone(r.backendRefs || []).map((b) => ({
                group: b.group || "", kind: b.kind || "Service", name: String(b.name || "").toLowerCase(),
                namespace: b.namespace ? String(b.namespace).toLowerCase() : undefined,
                port: b.port != null ? Number(b.port) : undefined, weight: b.weight == null ? 1 : Number(b.weight),
            })),
        })),
        labels: clone(input.labels || meta.labels || {}),
        annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(),
        status: clone(input.status || {}),
    };
}
export function normalizeGrpcRoute(input = {}) {
    const r = normalizeHttpRoute(input);
    r.id = input.id || uid("grpcroute");
    r.rules = (input.spec?.rules || input.rules || []).map((rule) => ({
        matches: clone(rule.matches || [{}]),
        filters: clone(rule.filters || []),
        backendRefs: clone(rule.backendRefs || []).map((b) => ({
            group: b.group || "", kind: b.kind || "Service", name: String(b.name || "").toLowerCase(),
            namespace: b.namespace ? String(b.namespace).toLowerCase() : undefined,
            port: b.port != null ? Number(b.port) : undefined, weight: b.weight == null ? 1 : Number(b.weight),
        })),
    }));
    return r;
}
export function normalizeCiliumNetworkPolicy(input = {}) {
    const meta = input.metadata || {};
    const spec = clone(input.spec || {});
    const normDir = (rules) => clone(rules || []).map((rule) => {
        const out = { ...rule };
        if (rule.toPorts) out.toPorts = rule.toPorts.map((tp) => ({
            ...tp,
            ports: (tp.ports || []).map((p) => ({ ...p, port: String(p.port) })),
            ...(tp.rules ? { rules: clone(tp.rules) } : {}),
        }));
        return out;
    });
    if (spec.ingress) spec.ingress = normDir(spec.ingress);
    if (spec.egress) spec.egress = normDir(spec.egress);
    return {
        id: input.id || uid("cnp"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        ns: input.ns || meta.namespace || S.ns || "default",
        spec, labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(), status: clone(input.status || {}),
    };
}

/** Create the default Cilium GatewayClass once if no GatewayClass exists. */
export function ensureGatewayDefaults() {
    if (!Array.isArray(S.gatewayClasses)) S.gatewayClasses = [];
    if (!S.gatewayClasses.some((c) => c.name === CILIUM_GATEWAY_CLASS)) {
        S.gatewayClasses.unshift({
            id: "gwc-cilium", name: CILIUM_GATEWAY_CLASS, controllerName: CILIUM_CONTROLLER_NAME,
            description: "Cilium Gateway API controller (browser-native dataplane)",
            labels: {}, annotations: {}, generation: 1, createdAt: now(), status: {},
        });
        return true;
    }
    return false;
}

function parseCidrList(list) {
    return (list || []).map((s) => String(s).trim()).filter(Boolean);
}
function endpointSelectorMatches(selector, labels) {
    if (!selector) return true;
    const wanted = selector.matchLabels || selector;
    const keys = Object.keys(wanted).filter((k) => k !== "matchExpressions");
    const lab = labels || {};
    if (!keys.every((k) => String(lab[k]) === String(wanted[k]))) return false;
    for (const expr of selector.matchExpressions || []) {
        const key = expr.key;
        const vals = expr.values || [];
        const val = lab[key];
        const has = val != null;
        if (expr.operator === "In" && !(has && vals.map(String).includes(String(val)))) return false;
        if (expr.operator === "NotIn" && has && vals.map(String).includes(String(val))) return false;
        if (expr.operator === "Exists" && !has) return false;
        if (expr.operator === "DoesNotExist" && has) return false;
    }
    return true;
}
function entityMatches(entity, who) {
    return String(entity || "").toLowerCase() === String(who || "").toLowerCase();
}
function l4PortMatches(portRule, port, protocol) {
    if (portRule.protocol && protocol && String(portRule.protocol).toUpperCase() !== String(protocol).toUpperCase()) return false;
    const p = String(portRule.port);
    const ranges = p.split("-");
    if (ranges.length === 2) return Number(port) >= parseInt(ranges[0], 10) && Number(port) <= parseInt(ranges[1], 10);
    if (p.endsWith("-")) return Number(port) >= parseInt(p.slice(0, -1), 10);
    return Number(port) === Number(p) || p === String(port);
}
function selectorsAllow(list, labels) {
    if (!list || !list.length) return true;
    return list.some((s) => endpointSelectorMatches(s, labels));
}
/** Evaluate CiliumNetworkPolicy for a connection. Mirrors Cilium's model:
 * selecting policies isolate a pod in the given direction; traffic must then
 * match at least one rule in a selecting policy. L7 DNS/FQDN rules are
 * evaluated against the resolved FQDN. */
export function evaluateCiliumPolicy({ podLabels = {}, ns = "default", direction = "ingress", peerLabels = {}, peerIP = "", port = 0, protocol = "TCP", fqdn = "", entities = [] } = {}) {
    const policies = (S.ciliumNetworkPolicies || []).filter((p) => p.ns === ns || p.ns === "" || p.ns == null);
    const key = direction === "egress" ? "egress" : "ingress";
    const selecting = policies.filter((p) => endpointSelectorMatches(p.spec?.endpointSelector || {}, podLabels) && Array.isArray(p.spec?.[key]));
    if (!selecting.length) return { allowed: true, isolated: false, policy: null };
    for (const p of selecting) {
        for (const rule of p.spec[key]) {
            const endpointSel = direction === "egress" ? rule.toEndpoints : rule.fromEndpoints;
            const cidrs = direction === "egress" ? rule.toCIDRSet : rule.fromCIDRSet;
            const ents = direction === "egress" ? rule.toEntities : rule.fromEntities;
            const fqdns = direction === "egress" ? rule.toFQDNs : null;
            const hasPeer = !!(endpointSel?.length || cidrs?.length || ents?.length || fqdns?.length);
            if (hasPeer) {
                let peerOk = false;
                if (endpointSel?.length && selectorsAllow(endpointSel, peerLabels)) peerOk = true;
                if (!peerOk && cidrs?.length && peerIP && cidrs.some((c) => cidrContains(typeof c === "string" ? c : c.cidr, peerIP))) peerOk = true;
                if (!peerOk && ents?.length && ents.some((e) => entities.some((w) => entityMatches(e, w)))) peerOk = true;
                if (!peerOk && fqdns?.length && fqdns.some((f) => fqdnPatternMatch(f.matchName || "", fqdn))) peerOk = true;
                if (!peerOk) continue;
            }
            const toPorts = rule.toPorts || [];
            if (toPorts.length) {
                const portOk = toPorts.some((tp) => {
                    if (!tp.ports || !tp.ports.length) return true;
                    return tp.ports.some((pr) => l4PortMatches(pr, port || (String(pr.protocol || "").toUpperCase() === "UDP" ? 53 : 80), protocol));
                });
                if (!portOk) continue;
                if (direction === "egress" && fqdn) {
                    const dnsRules = toPorts.flatMap((tp) => tp.rules?.dns || []);
                    if (dnsRules.length) {
                        const match = dnsRules.some((d) => (d.matchPattern || "").split(",").some((pat) => fqdnPatternMatch(pat.trim(), fqdn)));
                        if (!match) continue;
                    }
                }
            }
            return { allowed: true, isolated: true, policy: p.name };
        }
    }
    return { allowed: false, isolated: true, policy: selecting[0].name };
}

export function matchHostname(pattern, host) {
    const h = String(host || "").toLowerCase().replace(/:\d+$/, "");
    const p = String(pattern || "").toLowerCase().replace(/:\d+$/, "");
    if (!p) return true;
    if (p.startsWith("*.")) {
        const suffix = p.slice(1);
        if (!h.endsWith(suffix)) return false;
        const rest = h.slice(0, h.length - suffix.length);
        return rest.length > 0 && !rest.includes(".");
    }
    return h === p || h === p + ".lenslite.local";
}

function listenerTls(gw, listener) {
    if (listener.protocol !== "HTTPS" && !listener.tls) return { enabled: false, ready: true };
    const refs = listener.tls?.certificateRefs || [];
    if (!refs.length) return { enabled: true, ready: false, reason: "Invalid", message: "TLS listener has no certificateRefs" };
    for (const ref of refs) {
        const ns = ref.namespace || gw.ns;
        const secret = (S.secrets || []).find((s) => s.ns === ns && s.name === ref.name);
        if (!secret || !secret.data || !secret.data["tls.crt"] || !secret.data["tls.key"])
            return { enabled: true, ready: false, reason: "RefNotPermitted", message: "TLS secret " + ns + "/" + ref.name + " is missing or not a kubernetes.io/tls Secret" };
        const cert = (S.certificates || []).find((c) => c.ns === ns && c.spec?.secretName === ref.name);
        if (cert) {
            const ready = (cert.status?.conditions || []).find((c) => c.type === "Ready");
            if (!ready || ready.status !== "True")
                return { enabled: true, ready: false, reason: "CertificateNotReady", message: "cert-manager Certificate " + ns + "/" + cert.name + " is not Ready" };
        }
    }
    return { enabled: true, ready: true, secretRef: refs[0] };
}

function backendReady(ref) {
    if (ref.kind && ref.kind !== "Service") return { ok: false, reason: "InvalidKind", message: "Unsupported backend kind " + ref.kind };
    const ns = ref.namespace || null;
    const svc = S.services.find((s) => s.name === ref.name && (ns ? s.ns === ns : true));
    if (!svc) return { ok: false, reason: "BackendNotFound", message: "Service " + (ns ? ns + "/" : "") + ref.name + " not found" };
    if (ref.port != null && Number(ref.port) !== Number(svc.port)) return { ok: false, reason: "PortNotFound", message: "Service " + svc.ns + "/" + svc.name + " has no port " + ref.port };
    const eps = endpointsFor(svc);
    return { ok: true, service: svc, endpoints: eps, severity: eps.length ? "ready" : "no-endpoints" };
}

function routeParentMatches(route, gw) {
    const refs = route.parentRefs || [];
    if (!refs.length) return false;
    return refs.some((p) => {
        if ((p.kind || "Gateway") !== "Gateway") return false;
        if (p.group && p.group !== "gateway.networking.k8s.io" && p.group !== "gateway.networking.k8s.io/v1") return false;
        if ((p.name || "") !== gw.name) return false;
        const pns = p.namespace || route.ns;
        if (pns !== gw.ns) return false;
        if (p.port != null && !(gw.listeners || []).some((l) => Number(l.port) === Number(p.port))) return false;
        if (p.sectionName && !(gw.listeners || []).some((l) => l.name === p.sectionName)) return false;
        return true;
    });
}
function routeAllowedByListener(route, gw, listener, kind) {
    const ar = listener.allowedRoutes || {};
    const kinds = ar.kinds;
    if (Array.isArray(kinds) && kinds.length) {
        const routeKind = kind || "HTTPRoute";
        const ok = kinds.some((k) => (k.kind || "HTTPRoute") === routeKind);
        if (!ok) return false;
    }
    const nsMode = (ar.namespaces || {}).from || "Same";
    if (nsMode === "Same" && route.ns !== gw.ns) return false;
    if (nsMode === "Selector") {
        const labels = (ar.namespaces || {}).selector?.matchLabels || {};
        const nsMeta = (S.namespaceMeta || {})[route.ns] || {};
        if (!endpointSelectorMatches(labels, nsMeta.labels || {})) return false;
    }
    return true;
}

/** Reconcile Gateway API + Cilium CRD status in one pass. */
export function reconcileGateways(opts = {}) {
    const nowMs = Number(opts.nowMs) || Date.now();
    let changed = ensureGatewayDefaults();
    const classes = S.gatewayClasses || [];
    for (const c of classes) {
        const valid = c.controllerName === CILIUM_CONTROLLER_NAME;
        const accepted = setCond(c.status?.conditions, "Accepted", valid ? "True" : "False", valid ? "Accepted" : "InvalidParameters", valid ? "GatewayClass accepted by " + CILIUM_CONTROLLER_NAME : "controllerName is not " + CILIUM_CONTROLLER_NAME, nowMs);
        c.status = { ...(c.status || {}), conditions: accepted.list };
        if (accepted.changed) changed = true;
    }
    const gateways = S.gateways || [];
    for (const gw of gateways) {
        const klass = classes.find((c) => c.name === gw.gatewayClassName);
        const classOk = !!klass && klass.controllerName === CILIUM_CONTROLLER_NAME && (klass.status?.conditions || []).some((c) => c.type === "Accepted" && c.status === "True");
        const listenersStatus = [];
        let listenersOk = (gw.listeners || []).length > 0;
        for (const l of gw.listeners || []) {
            const nameOk = validDnsName(l.name, 253);
            const hostOk = !l.hostname || validDnsName(String(l.hostname).replace(/^\*\./, ""), 253);
            const tls = listenerTls(gw, l);
            const attachedFor = (route, kind) => {
                if (!routeParentMatches(route, gw)) return false;
                if (!routeAllowedByListener(route, gw, l, kind)) return false;
                const sections = (route.parentRefs || []).filter((p) => (p.name || "") === gw.name && (!p.namespace || p.namespace === gw.ns));
                return !sections.some((p) => p.sectionName) || sections.some((p) => p.sectionName === l.name);
            };
            const attached = (S.httpRoutes || []).filter((r) => attachedFor(r, "HTTPRoute")).length + (S.grpcRoutes || []).filter((r) => attachedFor(r, "GRPCRoute")).length;
            const lc = [];
            const c1 = setCond(lc, "Accepted", nameOk && hostOk && tls.ready ? "True" : "False", nameOk && hostOk && tls.ready ? "Accepted" : (!tls.ready ? tls.reason : "Invalid"), !nameOk ? "invalid listener name" : (!hostOk ? "invalid hostname" : (!tls.ready ? tls.message : "Listener accepted")), nowMs);
            const c2 = setCond(c1.list, "Programmed", nameOk && hostOk && tls.ready && classOk ? "True" : "False", nameOk && hostOk && tls.ready && classOk ? "Programmed" : "Pending", "listener dataplane status", nowMs);
            const c3 = setCond(c2.list, "ResolvedRefs", tls.ready ? "True" : "False", tls.ready ? "ResolvedRefs" : tls.reason, tls.ready ? "certificate refs resolved" : tls.message, nowMs);
            if (!(nameOk && hostOk && tls.ready && classOk)) listenersOk = false;
            listenersStatus.push({ name: l.name, attachedRoutes: attached, supportedKinds: l.protocol === "HTTPS" || l.protocol === "TLS" || l.protocol === "HTTP" ? [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute" }, { group: "gateway.networking.k8s.io", kind: "GRPCRoute" }] : [], conditions: c3.list });
        }
        if (!gw.addresses || !gw.addresses.length) {
            const hash = Array.from(gw.id + gw.ns + gw.name).reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
            gw.addresses = [{ type: "IPAddress", value: "10.44." + (hash % 250 + 1) + "." + ((hash >> 8) % 250 + 2) }];
            changed = true;
        }
        const gc = [];
        const a = setCond(gc, "Accepted", classOk ? "True" : "False", classOk ? "Accepted" : "NoSuchGatewayClass", classOk ? "Gateway accepted by " + CILIUM_CONTROLLER_NAME : "GatewayClass " + gw.gatewayClassName + " is not accepted", nowMs);
        const p = setCond(a.list, "Programmed", classOk && listenersOk ? "True" : "False", classOk && listenersOk ? "Programmed" : "Pending", classOk && listenersOk ? "Gateway dataplane ready" : "waiting for listeners", nowMs);
        const r = setCond(p.list, "Ready", classOk && listenersOk ? "True" : "False", classOk && listenersOk ? "Ready" : "Pending", classOk && listenersOk ? "Gateway ready" : "not ready", nowMs);
        const nextStatus = { conditions: r.list, listeners: listenersStatus, addresses: gw.addresses };
        if (JSON.stringify(nextStatus) !== JSON.stringify(gw.status || {})) { gw.status = nextStatus; changed = true; }
    }
    for (const [list, routeKind] of [[S.httpRoutes || [], "HTTPRoute"], [S.grpcRoutes || [], "GRPCRoute"]]) {
        for (const route of list) {
            const parents = [];
            const parentRefs = route.parentRefs || [];
            for (const p of parentRefs) {
                const gwNs = p.namespace || route.ns;
                const gw = gateways.find((g) => g.ns === gwNs && g.name === p.name);
                const pc = [];
                if (!gw) {
                    const c = setCond(pc, "Accepted", "False", "InvalidParentRef", "Gateway " + gwNs + "/" + p.name + " not found", nowMs);
                    const rc = setCond(c.list, "ResolvedRefs", "False", "InvalidParentRef", "parent gateway not found", nowMs);
                    parents.push({ parentRef: clone(p), controllerName: CILIUM_CONTROLLER_NAME, conditions: rc.list });
                    continue;
                }
                const sectionOk = !p.sectionName || (gw.listeners || []).some((l) => l.name === p.sectionName) ? true : false;
                const selectedListener = (gw.listeners || []).find((l) => !p.sectionName || l.name === p.sectionName) || (gw.listeners || [])[0] || {};
                const tlsOk = listenerTls(gw, selectedListener).ready;
                const allowed = routeAllowedByListener(route, gw, selectedListener, routeKind);
                const backendIssues = [];
                for (const rule of route.rules || []) {
                    for (const ref of rule.backendRefs || []) {
                        const br = backendReady({ ...ref, namespace: ref.namespace || route.ns });
                        if (!br.ok) backendIssues.push(br);
                    }
                }
                const hostsOk = (route.hostnames || []).every((h) => validDnsName(String(h).replace(/^\*\./, "")));
                const accepted = sectionOk && allowed && hostsOk;
                const c1 = setCond(pc, "Accepted", accepted ? "True" : "False", accepted ? "Accepted" : (!sectionOk ? "NoMatchingSection" : (!allowed ? "NotAllowedByListeners" : "InvalidHostname")), accepted ? "Route accepted by Gateway " + gw.ns + "/" + gw.name : "Route cannot attach to gateway", nowMs);
                const refsOk = backendIssues.length === 0;
                const c2 = setCond(c1.list, "ResolvedRefs", refsOk ? "True" : "False", refsOk ? "ResolvedRefs" : backendIssues[0].reason, refsOk ? "All backendRefs resolved" : backendIssues[0].message, nowMs);
                const c3 = setCond(c2.list, "Programmed", accepted && refsOk && tlsOk ? "True" : "False", accepted && refsOk && tlsOk ? "Programmed" : "Pending", "route dataplane status", nowMs);
                parents.push({ parentRef: clone(p), controllerName: CILIUM_CONTROLLER_NAME, conditions: c3.list });
            }
            const nextStatus = { parents, ...(route.status?.fcm ? { fcm: route.status.fcm } : {}) };
            if (JSON.stringify(nextStatus) !== JSON.stringify(route.status || {})) { route.status = nextStatus; changed = true; }
        }
    }
    if (changed) save();
    return changed;
}

function normPath(p) {
    let out = String(p || "/");
    if (!out.startsWith("/")) out = "/" + out;
    return out;
}
function matchPath(match, path) {
    if (!match) return true;
    const type = match.type || "PathPrefix";
    const value = normPath(match.value == null ? "/" : match.value);
    const p = normPath(path);
    if (type === "Exact") return p === value;
    if (type === "RegularExpression") {
        try { return new RegExp("^" + value + "$").test(p); } catch { return false; }
    }
    if (value === "/") return true;
    return p === value || p.startsWith(value.endsWith("/") ? value : value + "/");
}
function headerMatch(matches, headers) {
    const hs = headers || {};
    const lower = {};
    for (const [k, v] of Object.entries(hs)) lower[k.toLowerCase()] = String(Array.isArray(v) ? v[0] : v);
    return (matches || []).every((m) => {
        const name = String(m.name || "").toLowerCase();
        const val = lower[name];
        if (val == null) return false;
        const want = String(m.value == null ? "" : m.value);
        switch (m.type || "Exact") {
            case "RegularExpression": try { return new RegExp(want).test(val); } catch { return false; }
            case "Present": return true;
            default: return val === want;
        }
    });
}
function queryMatch(matches, query) {
    const q = query || {};
    return (matches || []).every((m) => {
        const val = q[m.name];
        if (val == null) return false;
        const want = String(m.value == null ? "" : m.value);
        if ((m.type || "Exact") === "RegularExpression") { try { return new RegExp(want).test(String(val)); } catch { return false; } }
        return String(val) === want;
    });
}
function methodMatch(m, method) {
    return !m.method || String(m.method).toUpperCase() === String(method || "GET").toUpperCase();
}
function headerKey(headers, name) {
    const want = String(name || "").toLowerCase();
    return Object.keys(headers || {}).find((k) => k.toLowerCase() === want);
}
function applyFilter(filter, ctx) {
    const t = filter.type || "";
    if (t === "RequestHeaderModifier" && filter.requestHeaderModifier) {
        const mod = filter.requestHeaderModifier;
        for (const h of mod.set || []) { const k = headerKey(ctx.headers, h.name) || h.name; ctx.headers[k] = h.value; }
        for (const h of mod.add || []) { const k = headerKey(ctx.headers, h.name) || h.name; ctx.headers[k] = ctx.headers[k] ? ctx.headers[k] + "," + h.value : h.value; }
        for (const name of mod.remove || []) { const k = headerKey(ctx.headers, name); if (k) delete ctx.headers[k]; }
    }
    if (t === "RequestRedirect" && filter.requestRedirect) {
        const r = filter.requestRedirect;
        ctx.redirect = {
            scheme: r.scheme || ctx.scheme || "http",
            hostname: r.hostname || ctx.host,
            port: r.port != null ? Number(r.port) : null,
            statusCode: Number(r.statusCode) || 302,
            path: r.path?.type === "ReplaceFullPath" ? r.path.replaceFullPath : (r.path?.type === "ReplacePrefixMatch" ? normPath(r.path.replacePrefixMatch) : ctx.path),
        };
    }
    if (t === "URLRewrite" && filter.urlRewrite) {
        const r = filter.urlRewrite;
        if (r.hostname) ctx.rewriteHost = r.hostname;
        if (r.path?.type === "ReplaceFullPath") ctx.path = normPath(r.path.replaceFullPath);
        else if (r.path?.type === "ReplacePrefixMatch") ctx.path = normPath(r.path.replacePrefixMatch) + (ctx.path === "/" ? "" : ctx.path);
    }
    if (t === "ExtensionRef" && filter.extensionRef) {
        ctx.extensionRefs = (ctx.extensionRefs || []).concat([filter.extensionRef]);
    }
}

const rrCounters = new Map();
let gatewayInternalHandler = null;
/** Register an internal backend hook (for browser-native services such as the
 * marketplace website host) that can answer `/__svc/...` requests before they
 * are handed to the Web Worker runtime. The hook returns a response or null. */
export function setGatewayInternalHandler(fn) {
    gatewayInternalHandler = typeof fn === "function" ? fn : null;
}
function chooseBackend(refs, route, ns, service) {
    const resolved = [];
    for (const ref of refs || []) {
        const br = backendReady({ ...ref, namespace: ref.namespace || ns });
        if (br.ok && br.service && (!service || br.service.name === service)) {
            const ep = br.endpoints[0] || null;
            resolved.push({ ref, svc: br.service, ready: br.endpoints.length > 0, endpoints: br.endpoints, port: ref.port || br.service.port, weight: ref.weight == null ? 1 : Number(ref.weight), ep });
        }
    }
    const ready = resolved.filter((r) => r.ready && r.weight > 0);
    if (!ready.length) return { error: resolved.length ? "no-ready-endpoints" : "backend-not-found", resolved };
    const total = ready.reduce((n, r) => n + r.weight, 0);
    const rrKey = (route.ns || "") + "/" + (route.name || route.id || "") + "|" + ready.map((r) => r.svc.ns + "/" + r.svc.name).join(",");
    let pick = rrCounters.get(rrKey) || 0;
    rrCounters.set(rrKey, (pick + 1) % total);
    pick %= total;
    let chosen = ready[0];
    for (const r of ready) { if (pick < r.weight) { chosen = r; break; } pick -= r.weight; }
    return { backend: chosen, resolved };
}

/** Resolve an inbound HTTP/gRPC request to a Gateway route + backend.
 * Returns a pure decision object; `dispatchGatewayRequest` executes it. */
export function resolveGatewayRequest(req = {}) {
    const host = String(req.host || "").toLowerCase().replace(/:\d+$/, "");
    const method = String(req.method || "GET").toUpperCase();
    const path = normPath((req.path || "/").split("?")[0]);
    const query = req.query || Object.fromEntries(new URLSearchParams(String(req.path || "").split("?")[1] || ""));
    const headers = { ...(req.headers || {}) };
    const scheme = req.scheme || (req.tls ? "https" : "http");
    if (!S.gateways || !S.gateways.length) return { matched: false, status: 404, reason: "no-gateway", message: "no Gateway resources" };
    for (const gw of S.gateways) {
        if (req.gatewayName && (gw.name !== String(req.gatewayName).toLowerCase() || (req.gatewayNs && gw.ns !== String(req.gatewayNs).toLowerCase()))) continue;
        if ((gw.status?.conditions || []).find((c) => c.type === "Programmed")?.status !== "True") continue;
        const listeners = (gw.listeners || []).filter((l) => {
            if (l.protocol === "HTTPS" || l.protocol === "TLS") return scheme === "https";
            return l.protocol === "HTTP";
        });
        for (const listener of listeners) {
            if (listener.hostname && !matchHostname(listener.hostname, host)) continue;
            const tls = listenerTls(gw, listener);
            if (!tls.ready) continue;
            const routeLists = [[S.httpRoutes || [], "HTTPRoute"], [S.grpcRoutes || [], "GRPCRoute"]];
            for (const [list, kind] of routeLists) {
                for (const route of list) {
                    if (!routeParentMatches(route, gw)) continue;
                    if (!routeAllowedByListener(route, gw, listener, kind)) continue;
                    if ((route.hostnames || []).length && !route.hostnames.some((h) => matchHostname(h, host))) continue;
                    if (kind === "GRPCRoute" && req.grpcMethod) {
                        const gm = String(req.grpcMethod);
                        const matchedRule = (route.rules || []).find((r) => (r.matches || [{}]).some((m) => {
                            const mm = m.method || {};
                            const svc = gm.split("/")[0].replace(/^\/+/, "");
                            const meth = gm.split("/")[1] || "";
                            return (!mm.service || mm.service === svc) && (!mm.method || mm.method === meth) && headerMatch(m.headerMatches, headers);
                        }));
                        if (!matchedRule) continue;
                        const ctx = { host, path, scheme, headers: { ...headers }, query, method, grpcMethod: gm };
                        for (const f of matchedRule.filters || []) applyFilter(f, ctx);
                        if (ctx.redirect) return { matched: true, kind: "redirect", gateway: gw, listener, route, kindName: kind, redirect: ctx.redirect, headers: ctx.headers, status: ctx.redirect.statusCode };
                        const chosen = chooseBackend(matchedRule.backendRefs, route, route.ns, req.service);
                        if (chosen.error) return { matched: true, kind: "error", gateway: gw, listener, route, kindName: kind, status: chosen.error === "no-ready-endpoints" ? 503 : 500, reason: chosen.error, headers: ctx.headers };
                        const policy = evaluateCiliumPolicy({ podLabels: { app: chosen.backend.svc.depName || chosen.backend.svc.name }, ns: chosen.backend.svc.ns, direction: "ingress", peerLabels: req.peerLabels || {}, peerIP: req.peerIP || "", port: chosen.backend.port, protocol: "TCP", entities: req.peerEntities || [] });
                        if (!policy.allowed) return { matched: true, kind: "denied", gateway: gw, listener, route, kindName: kind, status: 403, reason: "cilium-policy-denied", policy: policy.policy, headers: ctx.headers, tls: tls.enabled };
                        return { matched: true, kind: "grpc", gateway: gw, listener, route, kindName: kind, service: { ns: chosen.backend.svc.ns, name: chosen.backend.svc.name, port: chosen.backend.port }, backend: chosen.backend, path, headers: ctx.headers, query, grpcMethod: gm, tls: tls.enabled, tlsSecret: tls.secretRef || null, policy: policy.policy || null };
                    }
                    if (kind !== "HTTPRoute") continue;
                    for (const rule of route.rules || []) {
                        const matches = rule.matches || [{}];
                        for (const m of matches) {
                            if (!methodMatch(m, method)) continue;
                            if (!matchPath(m.path, path)) continue;
                            if (!headerMatch(m.headers, headers)) continue;
                            if (!queryMatch(m.queryParams, query)) continue;
                            const ctx = { host, path, scheme, headers: { ...headers }, query, method };
                            for (const f of rule.filters || []) applyFilter(f, ctx);
                            if (ctx.redirect) {
                                return { matched: true, kind: "redirect", gateway: gw, listener, route, kindName: kind, redirect: ctx.redirect, headers: ctx.headers, status: ctx.redirect.statusCode, tls: tls.enabled, tlsSecret: tls.secretRef || null };
                            }
                            const chosen = chooseBackend(rule.backendRefs, route, route.ns, req.service);
                            if (chosen.error) return { matched: true, kind: "error", gateway: gw, listener, route, kindName: kind, status: chosen.error === "no-ready-endpoints" ? 503 : 500, reason: chosen.error, headers: ctx.headers, tls: tls.enabled, tlsSecret: tls.secretRef || null };
                            const policy = evaluateCiliumPolicy({ podLabels: { app: chosen.backend.svc.depName || chosen.backend.svc.name }, ns: chosen.backend.svc.ns, direction: "ingress", peerLabels: req.peerLabels || {}, peerIP: req.peerIP || "", port: chosen.backend.port, protocol: "TCP", entities: req.peerEntities || [] });
                            if (!policy.allowed) return { matched: true, kind: "denied", gateway: gw, listener, route, kindName: kind, status: 403, reason: "cilium-policy-denied", policy: policy.policy, headers: ctx.headers, tls: tls.enabled };
                            return {
                                matched: true, kind: "http", gateway: gw, listener, route, kindName: kind,
                                service: { ns: ctx.serviceNs || chosen.backend.svc.ns, name: chosen.backend.svc.name, port: chosen.backend.port },
                                backend: chosen.backend, path: ctx.path + (String(req.path || "").includes("?") ? "?" + String(req.path).split("?")[1] : ""),
                                headers: ctx.headers, query, tls: tls.enabled, tlsSecret: tls.secretRef || null,
                                policy: policy.policy || null,
                            };
                        }
                    }
                }
            }
        }
    }
    return { matched: false, status: 404, reason: "no-matching-route", message: "no HTTPRoute/GRPCRoute matched host " + host + " path " + path };
}

/** Execute a resolved Gateway request against the in-browser runtime. */
export async function dispatchGatewayRequest(req = {}, opts = {}) {
    const decision = resolveGatewayRequest(req);
    if (!decision.matched)
        return { ...decision, status: decision.status || 404 };
    if (decision.kind === "redirect") {
        const r = decision.redirect;
        const port = r.port && r.port !== (r.scheme === "https" ? 443 : 80) ? ":" + r.port : "";
        return { ...decision, status: r.statusCode || 302, location: r.scheme + "://" + r.hostname + port + r.path };
    }
    if (decision.kind === "error" || decision.kind === "denied")
        return decision;
    const svcPath = "/__svc/" + encodeURIComponent(decision.service.ns) + "/" + encodeURIComponent(decision.service.name) + (decision.path || "/");
    const internalOpts = { method: decision.kind === "grpc" ? "POST" : (req.method || "GET"), headers: decision.headers || {}, body: req.body };
    if (gatewayInternalHandler) {
        try {
            const handled = await gatewayInternalHandler(svcPath, internalOpts, decision);
            if (handled)
                return { ...decision, ...handled, headers: { ...(decision.headers || {}), ...(handled.headers || {}) } };
        }
        catch {
            /* fall through to the runtime; a handler bug must not hide the route */
        }
    }
    const fetchInternal = opts.fetchInternal || (async (u, o) => {
        const rt = opts.runtime || S.runtime || (typeof globalThis !== "undefined" ? globalThis.__lensliteRuntime : null);
        if (!rt || typeof rt.fetchInternalUrl !== "function") throw new Error("cluster runtime is not running");
        return rt.fetchInternalUrl(u, o);
    });
    const res = await fetchInternal(svcPath, internalOpts);
    return { ...decision, status: res.status, headers: { ...(decision.headers || {}), ...(res.headers || {}) }, body: res.body, bytes: res.bytes };
}

/** Snapshot used by UI and diagnostics. */
export function gatewaySummary() {
    const classes = (S.gatewayClasses || []).map((c) => ({ name: c.name, controllerName: c.controllerName, accepted: (c.status?.conditions || []).some((x) => x.type === "Accepted" && x.status === "True") }));
    const gateways = (S.gateways || []).map((g) => ({
        name: g.name, ns: g.ns, className: g.gatewayClassName, addresses: (g.addresses || []).map((a) => a.value),
        listeners: (g.listeners || []).length, routes: ((S.httpRoutes || []).concat(S.grpcRoutes || [])).filter((r) => routeParentMatches(r, g)).length,
        programmed: (g.status?.conditions || []).some((c) => c.type === "Programmed" && c.status === "True"),
    }));
    return { classes, gateways, httpRoutes: (S.httpRoutes || []).length, grpcRoutes: (S.grpcRoutes || []).length, policies: (S.ciliumNetworkPolicies || []).length };
}
