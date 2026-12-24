/* Browser-side mesh DNS resolver.
 *
 * Pure naming, signed-record and wire logic lives in mesh-dns-core.js. This
 * module wires it to Vision's local contacts, in-browser runtime services and
 * the optional mesh signed-record directory. Network lookup is registered by
 * tor-mesh.js so the resolver does not create an import cycle with runtime.js.
 */
import { S } from "./store";
import { verifyDeviceSignature } from "./push";
import {
    MeshDnsResolver,
    MeshDnsCache,
    answerDnsQuery,
    handleDohRequest,
} from "./mesh-dns-core";

let recordLookup = null;
let resolver = null;

export function setMeshDnsRecordLookup(fn) {
    recordLookup = typeof fn === "function" ? fn : null;
    if (resolver)
        resolver.lookupRecords = lookupRecords;
}

function aliasKey(value) {
    return String(value || "").toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function contactCandidates() {
    const out = [];
    for (const c of S.contacts || [])
        out.push({ ...c, contactId: c.id, source: "personal" });
    for (const c of S.mesh.contacts || [])
        out.push({ ...c, contactId: c.id, source: "mesh" });
    for (const d of S.devices || [])
        out.push({ ...d, contactId: d.id, nodeId: d.nodeId || d.id, source: "device" });
    return out;
}

function contactAliasRoute(contact, alias) {
    if (contact.onion) {
        return {
            kind: "onion",
            host: contact.onion,
            transport: "tor",
            contactId: contact.contactId,
            contactName: contact.name || "",
            services: Array.isArray(contact.services) ? contact.services.map((s) => ({ ...s })) : [],
        };
    }
    if (contact.nodeId || contact.id) {
        return {
            kind: "mesh",
            host: alias + ".mesh",
            nodeId: contact.nodeId || contact.id,
            owner: contact.pub || "",
            contactId: contact.contactId,
            contactName: contact.name || "",
            services: Array.isArray(contact.services) ? contact.services.map((s) => ({ ...s })) : [],
        };
    }
    return null;
}

async function lookupAlias(alias) {
    const wanted = aliasKey(alias);
    if (!wanted)
        return null;
    const match = contactCandidates().find((c) => {
        return aliasKey(c.id) === wanted ||
            aliasKey(c.nodeId) === wanted ||
            aliasKey(c.contactId) === wanted ||
            aliasKey(c.name) === wanted;
    });
    return match ? contactAliasRoute(match, alias) : null;
}

async function lookupTrusted(host, parsed) {
    if (!parsed || (parsed.kind !== "node" && parsed.kind !== "service"))
        return null;
    const wanted = aliasKey(parsed.kind === "node" ? parsed.node : parsed.node);
    if (!wanted)
        return null;
    const match = contactCandidates().find((c) => {
        return aliasKey(c.id) === wanted ||
            aliasKey(c.nodeId) === wanted ||
            aliasKey(c.contactId) === wanted ||
            aliasKey(c.name) === wanted;
    });
    if (!match)
        return null;
    if (parsed.kind === "service") {
        const services = Array.isArray(match.services) ? match.services : [];
        if (services.length && !services.some((s) => s && String(s.ns) === parsed.namespace && String(s.name) === parsed.service))
            return null;
        if (!match.onion)
            return null;
        return {
            kind: "onion",
            host: match.onion,
            transport: "tor",
            contactId: match.contactId,
            contactName: match.name || "",
            nodeId: match.nodeId || match.contactId || "",
            namespace: parsed.namespace,
            service: parsed.service,
            path: "/",
        };
    }
    return contactAliasRoute(match, parsed.node);
}

async function resolveRuntime(parsed) {
    if (!parsed)
        return null;
    if (parsed.kind === "runtime-root") {
        return { kind: "runtime", host: parsed.host, root: true, url: "http://" + parsed.host + "/" };
    }
    if (parsed.kind === "runtime-service") {
        const svc = (S.services || []).find((s) => s.ns === parsed.namespace && s.name === parsed.service);
        if (!svc)
            return null;
        return {
            kind: "runtime",
            host: parsed.host,
            svcKey: parsed.namespace + "/" + parsed.service,
            namespace: parsed.namespace,
            service: parsed.service,
            url: "http://" + parsed.host + "/",
        };
    }
    if (parsed.kind === "runtime-pod") {
        const pod = (S.pods || []).find((p) => p.name === parsed.pod && p.ns === parsed.namespace);
        if (!pod)
            return null;
        return {
            kind: "runtime",
            host: parsed.host,
            pod: pod.name,
            namespace: pod.ns,
            podId: pod.id,
            status: pod.status,
            url: "http://" + parsed.host + "/",
        };
    }
    return null;
}

async function lookupRecords(host, opts) {
    if (!recordLookup)
        return [];
    const result = await recordLookup(host, opts);
    if (Array.isArray(result))
        return result;
    if (result && Array.isArray(result.records))
        return result.records;
    return [];
}

export function createMeshResolver(opts = {}) {
    return new MeshDnsResolver({
        verifySignature: verifyDeviceSignature,
        lookupRecords: opts.lookupRecords || lookupRecords,
        lookupAlias: opts.lookupAlias || lookupAlias,
        lookupTrusted: opts.lookupTrusted || lookupTrusted,
        lookupParent: opts.lookupParent || null,
        resolveRuntime: opts.resolveRuntime || resolveRuntime,
        resolveOnion: opts.resolveOnion || ((host) => ({ kind: "onion", host, transport: "tor", port: 80 })),
        resolveClearnet: opts.resolveClearnet || ((host) => ({ kind: "clearnet", host, transport: "exit-fetch", optIn: true })),
        cache: opts.cache || new MeshDnsCache(),
        pinnedKeys: opts.pinnedKeys || {},
        allowClearnet: opts.allowClearnet === true,
        clock: opts.clock,
    });
}

export function getMeshResolver() {
    if (!resolver)
        resolver = createMeshResolver();
    return resolver;
}

export function resetMeshResolver() {
    resolver = null;
}

export async function resolveMeshName(input, opts = {}) {
    return await getMeshResolver().resolve(input, opts);
}

export async function answerMeshDnsQuery(queryBytes, opts = {}) {
    return await answerDnsQuery(queryBytes, getMeshResolver(), opts);
}

export async function handleMeshDnsRequest(req, opts = {}) {
    return await handleDohRequest(req, getMeshResolver(), opts);
}

export function clearMeshDnsCache() {
    if (resolver)
        resolver.cache.clear();
}
