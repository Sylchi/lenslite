/* Fetch-based egress with Cilium FQDN policy + egress gateway policies.
 *
 * Outbound fetches go directly from the browser by default; external origins
 * must allow CORS for the static console origin. If an origin lacks CORS, the
 * user may explicitly configure a CORS-capable HTTP relay URL in network
 * settings; there is no built-in backend or Worker dependency. Before any
 * fetch, CiliumNetworkPolicy egress rules (toFQDNs and toPorts/DNS
 * matchPattern) are evaluated; CiliumEgressGatewayPolicy selects a
 * deterministic egress IP for matching destinations. Requests to loopback,
 * link-local, RFC1918 or cloud metadata endpoints are rejected on the client
 * (and by any configured relay). This is a browser-native policy/fetch
 * dataplane.
 */
import { uid, now } from "./core";
import { S, save } from "./store";
import { evaluateCiliumPolicy } from "./gateway";

/* No built-in relay: direct browser fetches are the default static-host path. */
export const DEFAULT_EGRESS_RELAY = "";
export const EGRESS_METHODS = Object.freeze(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const iso = (ts) => new Date(ts || now()).toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x == null ? {} : x));

export function egressPolicyResource(p) {
    return {
        apiVersion: "cilium.io/v2", kind: "CiliumEgressGatewayPolicy",
        metadata: { name: p.name, namespace: p.ns || undefined, uid: p.id, creationTimestamp: iso(p.createdAt), generation: p.generation || 1, ...(p.labels && Object.keys(p.labels).length ? { labels: p.labels } : {}), ...(p.annotations && Object.keys(p.annotations).length ? { annotations: p.annotations } : {}) },
        spec: clone(p.spec || {}), status: clone(p.status || {}),
    };
}

function isIPv4(s) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(String(s)) && String(s).split(".").every((x) => Number(x) >= 0 && Number(x) <= 255);
}
export function parseCidr(s) {
    const [ip, bitsRaw] = String(s || "").trim().split("/");
    const bits = bitsRaw == null ? 32 : Number(bitsRaw);
    if (!isIPv4(ip) || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const n = ip.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { ip, base: (n & mask) >>> 0, bits, mask };
}
export function ipInCidrs(ip, cidrs) {
    const parsed = parseCidr(ip);
    if (!parsed) return false;
    for (const raw of cidrs || []) {
        const c = parseCidr(typeof raw === "string" ? raw : raw.cidr);
        if (!c) continue;
        const mask = c.bits === 0 ? 0 : (0xffffffff << (32 - c.bits)) >>> 0;
        if ((parsed.base & mask) >>> 0 === (c.base & mask) >>> 0) return true;
    }
    return false;
}
export function isDisallowedEgressHost(host) {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    if (!h) return true;
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localdomain")) return true;
    if (h.includes(":")) return true;
    const ip = parseCidr(h + "/32");
    if (ip) {
        const a = (ip.base >>> 24) & 255, b = (ip.base >>> 16) & 255;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 198 && (b === 18 || b === 19)) return true;
        if (a >= 224) return true;
    }
    if (h === "metadata.google.internal" || h === "metadata") return true;
    return false;
}

export function normalizeEgressGatewayPolicy(input = {}) {
    const meta = input.metadata || {};
    const spec = clone(input.spec || {});
    const parseSel = (s) => ({
        podSelector: { matchLabels: clone(s?.podSelector?.matchLabels || {}) },
        namespaceSelector: s?.namespaceSelector ? { matchLabels: clone(s.namespaceSelector.matchLabels || {}) } : undefined,
    });
    const rawSelectors = spec.selectors || (spec.podSelector ? [{ podSelector: spec.podSelector, namespaceSelector: spec.namespaceSelector }] : []);
    const selectors = rawSelectors.map(parseSel);
    const dest = (spec.destinationCIDRs || []).map((c) => String(c)).filter((c) => parseCidr(c));
    const excl = (spec.excludedCIDRs || []).map((c) => String(c)).filter((c) => parseCidr(c));
    const gateway = spec.egressGateway ? { egressIP: String(spec.egressGateway.egressIP || ""), interface: spec.egressGateway.interface || undefined, nodeSelector: clone(spec.egressGateway.nodeSelector || {}) } : null;
    return {
        id: input.id || uid("egp"),
        name: String(meta.name || input.name || "").trim().toLowerCase(),
        spec: { selectors, destinationCIDRs: dest, excludedCIDRs: excl, egressGateway: gateway },
        labels: clone(input.labels || meta.labels || {}), annotations: clone(input.annotations || meta.annotations || {}),
        generation: Number(input.generation) || 1, createdAt: input.createdAt || now(), status: clone(input.status || {}),
    };
}

function selectorsMatch(selectors, podLabels, ns, nsLabels) {
    const sel = (selectors || []).find((s) => {
        const podOk = Object.entries(s.podSelector?.matchLabels || {}).every(([k, v]) => String((podLabels || {})[k]) === String(v));
        if (!podOk) return false;
        if (!s.namespaceSelector) return true;
        return Object.entries(s.namespaceSelector.matchLabels || {}).every(([k, v]) => String((nsLabels || {})[k]) === String(v));
    });
    return sel || null;
}

/** Evaluate all Cilium egress rules for a destination. Returns whether the
 * fetch is allowed and which egress gateway IP would be used. */
export function evaluateEgress({ podLabels = { app: "browser" }, ns = "default", nsLabels = {}, host = "", port = 443, destIP = "" } = {}) {
    const fqdn = String(host || "").toLowerCase().replace(/\.$/, "");
    const policy = evaluateCiliumPolicy({ podLabels, ns, direction: "egress", fqdn, port, peerLabels: {}, peerIP: destIP });
    if (!policy.allowed)
        return { allowed: false, policy: policy.policy, reason: "cilium-fqdn-policy-denied", egressIP: null, matchedPolicy: null };
    let egressIP = null;
    let matchedPolicy = null;
    for (const ep of S.ciliumEgressGatewayPolicies || []) {
        if (!ep.spec || !selectorsMatch(ep.spec.selectors, podLabels, ns, nsLabels)) continue;
        if (ep.spec.excludedCIDRs?.length && destIP && ipInCidrs(destIP, ep.spec.excludedCIDRs)) continue;
        if (ep.spec.destinationCIDRs?.length && !(destIP && ipInCidrs(destIP, ep.spec.destinationCIDRs))) continue;
        if (!ep.spec.egressGateway?.egressIP) continue;
        egressIP = ep.spec.egressGateway.egressIP;
        matchedPolicy = ep.name;
        break;
    }
    return { allowed: true, policy: policy.policy, reason: "allowed", egressIP, matchedPolicy };
}

function configuredRelay(opts = {}) {
    const raw = String(opts.relayUrl !== undefined ? opts.relayUrl : ((S.network && S.network.egressRelay) || "")).trim();
    // Legacy "/api/egress" pointed at the removed Worker; never require it.
    return !raw || raw === "/api/egress" ? "" : raw;
}

/** Build and send a fetch-based egress request (direct by default, or through
 * an explicitly configured CORS-capable relay URL). */
export async function fetchEgress(input, opts = {}) {
    const method = String(opts.method || "GET").toUpperCase();
    if (!EGRESS_METHODS.includes(method))
        throw new Error("unsupported egress method " + method);
    let url;
    try {
        url = new URL(String(input), opts.base || "https://example.invalid/");
    }
    catch {
        return { ok: false, status: 0, error: "invalid_url", message: "egress URL is invalid" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
        return { ok: false, status: 0, error: "unsupported_scheme", message: "egress only supports http(s)" };
    if (url.username || url.password)
        return { ok: false, status: 0, error: "credentials_in_url", message: "credentials in egress URLs are not allowed" };
    if (isDisallowedEgressHost(url.hostname))
        return { ok: false, status: 0, error: "blocked_host", message: "egress to local/private/metadata hosts is blocked" };
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    if (!ALLOWED_PORTS.has(port))
        return { ok: false, status: 0, error: "blocked_port", message: "egress port " + port + " is not allowed" };
    const policy = evaluateEgress({
        podLabels: opts.podLabels || { app: "browser" }, ns: opts.ns || S.ns || "default",
        nsLabels: opts.nsLabels || (S.namespaceMeta?.[opts.ns || S.ns || "default"] || {}).labels || {},
        host: url.hostname, port, destIP: opts.destIP || "",
    });
    if (!policy.allowed) {
        return { ok: false, status: 403, error: "egress_denied", reason: policy.reason, policy: policy.policy, message: "Cilium egress policy denied " + url.hostname };
    }
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        return { ok: false, status: 0, error: "network_unavailable", message: "fetch is unavailable" };
    const relay = configuredRelay(opts);
    const headers = { ...(opts.headers || {}) };
    for (const [k, v] of Object.entries(headers)) {
        if (/^(host|connection|content-length|transfer-encoding|upgrade|proxy-|cookie|authorization)$/i.test(k) && !opts.allowSensitiveHeaders)
            delete headers[k];
    }
    if (opts.body != null && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
        headers["content-type"] = typeof opts.body === "string" ? "text/plain;charset=utf-8" : "application/octet-stream";
    if (policy.egressIP)
        headers["x-lenslite-egress-ip"] = policy.egressIP;
    if (url.hostname)
        headers["x-lenslite-egress-host"] = url.hostname;
    const useRelay = opts.direct !== true && !!relay;
    let target;
    if (useRelay)
        target = relay + (relay.includes("?") ? "&" : "?") + "url=" + encodeURIComponent(url.href);
    else
        target = url.href;
    let res;
    try {
        res = await fetchImpl(target, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : opts.body, cache: "no-store", redirect: "follow", signal: opts.signal });
    }
    catch (e) {
        const detail = e && e.message ? e.message : String(e);
        const hint = useRelay
            ? "relay fetch failed: " + detail
            : "direct browser fetch failed (network or missing CORS on " + url.origin + "): " + detail + ". Configure a CORS-capable egress relay if this origin cannot allow cross-origin requests.";
        return { ok: false, status: 0, error: "network_error", message: hint };
    }
    const out = { ok: res.ok, status: res.status, statusText: res.statusText || "", headers: res.headers, url: url.href, routedVia: useRelay ? "relay" : "direct", policy: policy.policy || null, egressIP: policy.egressIP || null, egressPolicy: policy.matchedPolicy || null, response: res };
    return out;
}

export function egressSummary() {
    const relay = configuredRelay();
    return {
        relay,
        fqdnPolicies: (S.ciliumNetworkPolicies || []).filter((p) => (p.spec?.egress || []).some((r) => r.toFQDNs?.length)).map((p) => p.name),
        egressPolicies: (S.ciliumEgressGatewayPolicies || []).map((p) => ({ name: p.name, egressIP: p.spec?.egressGateway?.egressIP || null, cidrs: p.spec?.destinationCIDRs || [] })),
    };
}
