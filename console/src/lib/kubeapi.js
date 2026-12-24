/* Kubernetes-style access, configuration and admission layer.
 *
 * Adds ServiceAccounts, Secrets, ConfigMaps, Role / ClusterRole and bindings,
 * validating/mutating admission webhook configurations, plus the cluster
 * API server handler (`kubeApi`) that authenticates bearer tokens, enforces
 * RBAC, calls admission webhooks and records an audit trail.
 */
import { S, save, logEvent, volRemoveAll } from "./store";
import { now, uid, validName, imageOf, imageRef, clamp, IMAGES } from "./core";
import { hostRandomBytes } from "./host-entropy";
import { getRuntime } from "./runtime";
import { Controller, removePod, startStandalonePod } from "./controller";
import { toast } from "./toast";
import { reconcileCertManager, normalizeCertificateSpec } from "./cert-manager";
import { CILIUM_GATEWAY_CLASS, ensureGatewayDefaults, normalizeGatewayClass, normalizeGateway, normalizeHttpRoute, normalizeGrpcRoute, normalizeCiliumNetworkPolicy, reconcileGateways, gatewayClassResource, gatewayResource, httpRouteResource, grpcRouteResource, ciliumNetworkPolicyResource } from "./gateway";
import { normalizeCephCluster, normalizeCephBlockPool, normalizeCephFilesystem, reconcileRook, cephClusterResource, cephBlockPoolResource, cephFilesystemResource } from "./rook";
import { normalizeEgressGatewayPolicy, egressPolicyResource } from "./egress";
import { normalizeFcmIngress, reconcileFcmIngresses, fcmIngressResource } from "./fcm";
import { normalizeGitRepository, normalizeOciRepository, normalizeHelmRepository, normalizeHelmChart, normalizeKustomization, normalizeHelmRelease, gitRepositoryResource, ociRepositoryResource, helmRepositoryResource, helmChartResource, kustomizationResource, helmReleaseResource } from "./flux";
export const b64 = (text) => {
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
};
export const unb64 = (text) => {
    try {
        const bin = atob(String(text || ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++)
            bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }
    catch {
        return "";
    }
};
function randomToken() {
    const bytes = hostRandomBytes(24);
    return "llsat_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function secretTokenValue(secret) {
    if (!secret || !secret.data)
        return "";
    return unb64(secret.data.token || "");
}
/* ============================================================
   Defaults / seeding
   ============================================================ */
const BUILTIN_CLUSTER_ROLES = [
    { name: "cluster-admin", rules: [{ apiGroups: ["*"], resources: ["*"], verbs: ["*"] }], labels: { "kubernetes.io/bootstrapping": "rbac-defaults" } },
    {
        name: "admin",
        rules: [
            { apiGroups: ["*"], resources: ["*"], verbs: ["get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"] },
            { nonResourceURLs: ["*"], verbs: ["*"] },
        ],
        labels: { "kubernetes.io/bootstrapping": "rbac-defaults" },
    },
    {
        name: "edit",
        rules: [
            { apiGroups: ["", "apps", "storage.k8s.io", "admissionregistration.k8s.io", "cert-manager.io", "gateway.networking.k8s.io", "cilium.io", "ceph.rook.io", "fcm.lenslite.io", "source.toolkit.fluxcd.io", "kustomize.toolkit.fluxcd.io", "helm.toolkit.fluxcd.io"], resources: ["pods", "services", "deployments", "persistentvolumeclaims", "configmaps", "secrets", "storageclasses", "nodes", "events", "validatingwebhookconfigurations", "mutatingwebhookconfigurations", "certificates", "certificaterequests", "issuers", "clusterissuers", "gatewayclasses", "gateways", "httproutes", "grpcroutes", "ciliumnetworkpolicies", "ciliumegressgatewaypolicies", "cephclusters", "cephblockpools", "cephfilesystems", "fcmingresses", "gitrepositories", "ocirepositories", "helmrepositories", "helmcharts", "kustomizations", "helmreleases"], verbs: ["get", "list", "watch", "create", "update", "patch", "delete"] },
            { apiGroups: [""], resources: ["pods/log", "pods/exec"], verbs: ["get", "create"] },
        ],
        labels: { "kubernetes.io/bootstrapping": "rbac-defaults" },
    },
    {
        name: "view",
        rules: [
            { apiGroups: ["", "apps", "storage.k8s.io", "admissionregistration.k8s.io", "cert-manager.io", "source.toolkit.fluxcd.io", "kustomize.toolkit.fluxcd.io", "helm.toolkit.fluxcd.io"], resources: ["pods", "services", "deployments", "persistentvolumeclaims", "configmaps", "storageclasses", "nodes", "events", "validatingwebhookconfigurations", "mutatingwebhookconfigurations", "certificates", "certificaterequests", "issuers", "clusterissuers", "gitrepositories", "ocirepositories", "helmrepositories", "helmcharts", "kustomizations", "helmreleases"], verbs: ["get", "list", "watch"] },
            { apiGroups: ["", "apps"], resources: ["pods/log"], verbs: ["get"] },
        ],
        labels: { "kubernetes.io/bootstrapping": "rbac-defaults" },
    },
    {
        name: "system:service-account-token-reader",
        rules: [{ apiGroups: [""], resources: ["serviceaccounts", "secrets"], verbs: ["get", "list", "watch"] }],
    },
];
function ensureSaToken(sa) {
    const existing = S.secrets.find((sec) => sec.ns === sa.ns && sec.type === "kubernetes.io/service-account-token" && (sec.annotations || {})["kubernetes.io/service-account.name"] === sa.name && sec.data && sec.data.token);
    if (existing) {
        if (!sa.secrets.includes(existing.name))
            sa.secrets.push(existing.name);
        return existing;
    }
    const suffix = Math.random().toString(36).slice(2, 7);
    const name = sa.name + "-token-" + suffix;
    const sec = {
        id: uid("sec"), name, ns: sa.ns, type: "kubernetes.io/service-account-token",
        data: { token: b64(randomToken()), "ca.crt": b64("-----BEGIN CERTIFICATE-----\nLENSLITE-LOCAL-CA\n-----END CERTIFICATE-----\n") },
        annotations: { "kubernetes.io/service-account.name": sa.name, "kubernetes.io/service-account.uid": sa.id },
        createdAt: now(),
    };
    S.secrets.push(sec);
    sa.secrets.push(name);
    return sec;
}
export function ensureServiceAccount(name, ns) {
    let sa = S.serviceAccounts.find((x) => x.ns === ns && x.name === name);
    if (!sa) {
        S.serviceAccounts.push({ id: uid("sa"), name, ns, secrets: [], createdAt: now() });
        sa = S.serviceAccounts[S.serviceAccounts.length - 1];
    }
    ensureSaToken(sa);
    return sa;
}
export function ensureAccessDefaults() {
    if (!S.namespaces.includes("kube-system"))
        S.namespaces.push("kube-system");
    if (!S.namespaceMeta["kube-system"])
        S.namespaceMeta = { ...(S.namespaceMeta || {}), ["kube-system"]: { createdAt: now() } };
    for (const cr of BUILTIN_CLUSTER_ROLES) {
        if (!S.clusterRoles.some((x) => x.name === cr.name)) {
            S.clusterRoles.push({ id: uid("cr"), name: cr.name, rules: JSON.parse(JSON.stringify(cr.rules)), labels: cr.labels || {}, builtin: true, createdAt: now() });
        }
    }
    for (const ns of S.namespaces) {
        ensureServiceAccount("default", ns);
    }
    if (!S.serviceAccounts.some((x) => x.ns === "kube-system" && x.name === "lenslite-admin")) {
        const admin = ensureServiceAccount("lenslite-admin", "kube-system");
        S.clusterRoleBindings.push({
            id: uid("crb"), name: "lenslite-admin", roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "cluster-admin" },
            subjects: [{ kind: "ServiceAccount", name: "lenslite-admin", namespace: "kube-system" }], createdAt: now(), builtin: true,
        });
        S.secrets.push({
            id: uid("sec"), name: "lenslite-admin-token", ns: "kube-system", type: "Opaque",
            data: { token: b64(randomToken()), username: b64("admin"), note: b64("Vision cluster admin bearer token") },
            annotations: { "lenslite.io/primary-token": "true" }, createdAt: now(),
        });
        void admin;
    }
    // fingerprint daemon service account + RBAC
    if (!S.serviceAccounts.some((x) => x.ns === "kube-system" && x.name === "fingerprint-daemon")) {
        ensureServiceAccount("fingerprint-daemon", "kube-system");
        S.roleBindings.push({
            id: uid("rb"), name: "fingerprint-daemon:viewer", ns: "kube-system",
            roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
            subjects: [{ kind: "ServiceAccount", name: "fingerprint-daemon", namespace: "kube-system" }], createdAt: now(), builtin: true,
        });
    }
    if (!S.configMaps.some((x) => x.ns === "kube-system" && x.name === "lenslite-config")) {
        S.configMaps.push({
            id: uid("cm"), name: "lenslite-config", ns: "kube-system",
            data: {
                cluster: "lenslite-local",
                runtime: "browser runtime (Node + WASI Preview 1 signed wasm)",
                doorbell: "direct-web-push (browser)",
                fingerprintDaemon: "kube-system/fingerprint-daemon",
                deviceKey: "non-extractable ECDSA P-256 (WebCrypto)",
            },
            createdAt: now(),
        });
    }
    if (!S.validatingWebhooks.length && !S.mutatingWebhooks.length) {
        // no webhooks installed by default; the Access view can install some
    }
    ensureGatewayDefaults();
    reconcileGateways();
    reconcileRook();
    reconcileFcmIngresses();
    save();
}
/* ============================================================
   Mutations for access/config resources
   ============================================================ */
export function createServiceAccount(input) {
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("ServiceAccount name must be DNS-1123.", "err");
        return null;
    }
    if (S.serviceAccounts.some((x) => x.ns === ns && x.name === name)) {
        toast("ServiceAccount " + name + " already exists in " + ns, "err");
        return null;
    }
    S.serviceAccounts.push({ id: uid("sa"), name, ns, secrets: [], createdAt: now() });
    const sa = S.serviceAccounts[S.serviceAccounts.length - 1];
    ensureSaToken(sa);
    logEvent("Normal", "Created", "serviceaccount/" + name, "ServiceAccount " + ns + "/" + name + " created with a token Secret", ns);
    save();
    return sa;
}
export function createSecret(input) {
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("Secret name must be DNS-1123.", "err");
        return null;
    }
    if (S.secrets.some((x) => x.ns === ns && x.name === name)) {
        toast("Secret " + name + " already exists in " + ns, "err");
        return null;
    }
    const data = {};
    for (const [k, v] of Object.entries(input.data || {}))
        data[k] = String(v); // already base64
    for (const [k, v] of Object.entries(input.stringData || {}))
        data[k] = b64(String(v));
    S.secrets.push({ id: uid("sec"), name, ns, type: input.type || "Opaque", data, annotations: input.annotations || {}, createdAt: now() });
    const sec = S.secrets[S.secrets.length - 1];
    logEvent("Normal", "Created", "secret/" + name, "Secret " + ns + "/" + name + " (" + sec.type + ") created", ns);
    save();
    return sec;
}
export function createConfigMap(input) {
    const name = String(input.name || "").trim().toLowerCase();
    const ns = input.ns || S.ns;
    if (!validName(name)) {
        toast("ConfigMap name must be DNS-1123.", "err");
        return null;
    }
    if (S.configMaps.some((x) => x.ns === ns && x.name === name)) {
        toast("ConfigMap " + name + " already exists in " + ns, "err");
        return null;
    }
    const data = {};
    for (const [k, v] of Object.entries(input.data || {}))
        data[k] = String(v);
    S.configMaps.push({ id: uid("cm"), name, ns, data, createdAt: now() });
    const cm = S.configMaps[S.configMaps.length - 1];
    logEvent("Normal", "Created", "configmap/" + name, "ConfigMap " + ns + "/" + name + " created", ns);
    save();
    return cm;
}
function normalizeRules(rules) {
    if (!Array.isArray(rules))
        return [];
    return rules.map((r) => {
        const out = {};
        for (const key of ["apiGroups", "resources", "resourceNames", "verbs", "nonResourceURLs"]) {
            if (Array.isArray(r[key]))
                out[key] = r[key].map(String);
        }
        return out;
    });
}
function normalizeSubjects(subjects) {
    if (!Array.isArray(subjects))
        return [];
    return subjects.map((s) => {
        const out = { kind: String(s.kind || "ServiceAccount"), name: String(s.name || "") };
        if (s.namespace)
            out.namespace = String(s.namespace);
        if (s.apiGroup)
            out.apiGroup = String(s.apiGroup);
        return out;
    });
}
export function createClusterRole(input) {
    const name = String(input.name || "").trim();
    if (!name) {
        toast("ClusterRole name is required.", "err");
        return null;
    }
    if (S.clusterRoles.some((x) => x.name === name)) {
        toast("ClusterRole " + name + " already exists", "err");
        return null;
    }
    S.clusterRoles.push({ id: uid("cr"), name, rules: normalizeRules(input.rules), labels: input.labels || {}, createdAt: now() });
    const cr = S.clusterRoles[S.clusterRoles.length - 1];
    logEvent("Normal", "Created", "clusterrole/" + name, "ClusterRole " + name + " created");
    save();
    return cr;
}
export function createRole(input) {
    const name = String(input.name || "").trim();
    const ns = input.ns || S.ns;
    if (!name) {
        toast("Role name is required.", "err");
        return null;
    }
    if (S.roles.some((x) => x.ns === ns && x.name === name)) {
        toast("Role " + name + " already exists in " + ns, "err");
        return null;
    }
    S.roles.push({ id: uid("role"), name, ns, rules: normalizeRules(input.rules), createdAt: now() });
    const role = S.roles[S.roles.length - 1];
    logEvent("Normal", "Created", "role/" + name, "Role " + ns + "/" + name + " created", ns);
    save();
    return role;
}
export function createClusterRoleBinding(input) {
    const name = String(input.name || "").trim();
    if (!name) {
        toast("ClusterRoleBinding name is required.", "err");
        return null;
    }
    if (S.clusterRoleBindings.some((x) => x.name === name)) {
        toast("ClusterRoleBinding " + name + " already exists", "err");
        return null;
    }
    const roleRef = input.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: input.role || "view" };
    S.clusterRoleBindings.push({ id: uid("crb"), name, roleRef, subjects: normalizeSubjects(input.subjects), createdAt: now() });
    const crb = S.clusterRoleBindings[S.clusterRoleBindings.length - 1];
    logEvent("Normal", "Created", "clusterrolebinding/" + name, "ClusterRoleBinding " + name + " → " + roleRef.kind + "/" + roleRef.name);
    save();
    return crb;
}
export function createRoleBinding(input) {
    const name = String(input.name || "").trim();
    const ns = input.ns || S.ns;
    if (!name) {
        toast("RoleBinding name is required.", "err");
        return null;
    }
    if (S.roleBindings.some((x) => x.ns === ns && x.name === name)) {
        toast("RoleBinding " + name + " already exists in " + ns, "err");
        return null;
    }
    const roleRef = input.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: input.roleKind || "ClusterRole", name: input.role || "view" };
    S.roleBindings.push({ id: uid("rb"), name, ns, roleRef, subjects: normalizeSubjects(input.subjects), createdAt: now() });
    const rb = S.roleBindings[S.roleBindings.length - 1];
    logEvent("Normal", "Created", "rolebinding/" + name, "RoleBinding " + ns + "/" + name + " → " + roleRef.kind + "/" + roleRef.name, ns);
    save();
    return rb;
}
export function createWebhookConfig(kind, input) {
    const name = String(input.name || "").trim();
    if (!name) {
        toast("Webhook configuration name is required.", "err");
        return null;
    }
    const list = kind === "validating" ? S.validatingWebhooks : S.mutatingWebhooks;
    if (list.some((x) => x.name === name)) {
        toast("WebhookConfiguration " + name + " already exists", "err");
        return null;
    }
    const webhooks = (input.webhooks || []).map((w) => ({
        name: String(w.name || name + ".lenslite.io"),
        clientConfig: w.clientConfig || { url: w.url || "" },
        rules: w.rules || [{ apiGroups: ["", "apps"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["deployments", "pods", "configmaps", "secrets"], scope: "Namespaced" }],
        admissionReviewVersions: w.admissionReviewVersions || ["v1"],
        sideEffects: w.sideEffects || "None",
        failurePolicy: w.failurePolicy || "Fail",
        timeoutSeconds: clamp(parseInt(w.timeoutSeconds, 10) || 5, 1, 30),
    }));
    list.push({ id: uid(kind === "validating" ? "vwc" : "mwc"), name, webhooks, kind, createdAt: now() });
    const rec = list[list.length - 1];
    logEvent("Normal", "Created", (kind === "validating" ? "validatingwebhookconfiguration/" : "mutatingwebhookconfiguration/") + name, "Admission webhook configuration installed with " + webhooks.length + " webhook(s)");
    save();
    return rec;
}
export function deleteAccessResource(kind, ns, name) {
    const k = String(kind || "").toLowerCase();
    if (k === "serviceaccount") {
        const n = S.serviceAccounts.length;
        S.serviceAccounts = S.serviceAccounts.filter((x) => !(x.name === name && x.ns === ns));
        if (S.serviceAccounts.length !== n) {
            logEvent("Warning", "Deleted", "serviceaccount/" + name, "ServiceAccount removed", ns || undefined);
            save();
            return true;
        }
    }
    if (k === "secret") {
        const n = S.secrets.length;
        S.secrets = S.secrets.filter((x) => !(x.name === name && x.ns === ns));
        if (S.secrets.length !== n) {
            logEvent("Warning", "Deleted", "secret/" + name, "Secret removed", ns || undefined);
            save();
            return true;
        }
    }
    if (k === "configmap") {
        const n = S.configMaps.length;
        S.configMaps = S.configMaps.filter((x) => !(x.name === name && x.ns === ns));
        if (S.configMaps.length !== n) {
            logEvent("Warning", "Deleted", "configmap/" + name, "ConfigMap removed", ns || undefined);
            save();
            return true;
        }
    }
    if (k === "clusterrole") {
        S.clusterRoles = S.clusterRoles.filter((x) => x.name !== name);
        save();
        return true;
    }
    if (k === "role") {
        S.roles = S.roles.filter((x) => !(x.name === name && x.ns === ns));
        save();
        return true;
    }
    if (k === "clusterrolebinding") {
        S.clusterRoleBindings = S.clusterRoleBindings.filter((x) => x.name !== name);
        save();
        return true;
    }
    if (k === "rolebinding") {
        S.roleBindings = S.roleBindings.filter((x) => !(x.name === name && x.ns === ns));
        save();
        return true;
    }
    if (k === "validatingwebhookconfiguration") {
        S.validatingWebhooks = S.validatingWebhooks.filter((x) => x.name !== name);
        save();
        return true;
    }
    if (k === "mutatingwebhookconfiguration") {
        S.mutatingWebhooks = S.mutatingWebhooks.filter((x) => x.name !== name);
        save();
        return true;
    }
    const dropNs = (list) => {
        const before = list.length;
        list = list.filter((x) => !(x.name === name && (x.ns === ns || !ns)));
        return list;
    };
    if (k === "gatewayclass") {
        const n = (S.gatewayClasses || []).length;
        S.gatewayClasses = (S.gatewayClasses || []).filter((x) => x.name !== name);
        if (S.gatewayClasses.length !== n) { reconcileGateways(); reconcileFcmIngresses(); save(); return true; }
    }
    if (k === "gateway") {
        const n = (S.gateways || []).length;
        S.gateways = dropNs(S.gateways || []);
        if (S.gateways.length !== n) { reconcileGateways(); reconcileFcmIngresses(); save(); return true; }
    }
    if (k === "httproute" || k === "grpcroute") {
        const key = k === "httproute" ? "httpRoutes" : "grpcRoutes";
        const n = (S[key] || []).length;
        S[key] = dropNs(S[key] || []);
        if (S[key].length !== n) { reconcileGateways(); reconcileFcmIngresses(); save(); return true; }
    }
    if (k === "ciliumnetworkpolicy") {
        const n = (S.ciliumNetworkPolicies || []).length;
        S.ciliumNetworkPolicies = dropNs(S.ciliumNetworkPolicies || []);
        if (S.ciliumNetworkPolicies.length !== n) { save(); return true; }
    }
    if (k === "ciliumegressgatewaypolicy") {
        const n = (S.ciliumEgressGatewayPolicies || []).length;
        S.ciliumEgressGatewayPolicies = (S.ciliumEgressGatewayPolicies || []).filter((x) => x.name !== name);
        if (S.ciliumEgressGatewayPolicies.length !== n) { save(); return true; }
    }
    if (k === "cephcluster" || k === "cephblockpool" || k === "cephfilesystem") {
        const key = k === "cephcluster" ? "cephClusters" : k === "cephblockpool" ? "cephBlockPools" : "cephFilesystems";
        const n = (S[key] || []).length;
        S[key] = dropNs(S[key] || []);
        if (S[key].length !== n) { reconcileRook(); save(); return true; }
    }
    if (k === "fcmingress") {
        const n = (S.fcmIngresses || []).length;
        S.fcmIngresses = dropNs(S.fcmIngresses || []);
        if (S.fcmIngresses.length !== n) { reconcileFcmIngresses(); save(); return true; }
    }
    const fluxKeys = { gitrepository: "gitRepositories", ocirepository: "ociRepositories", helmrepository: "helmRepositories", helmchart: "helmCharts", kustomization: "kustomizations", helmrelease: "helmReleases" };
    if (fluxKeys[k]) {
        const key = fluxKeys[k];
        const n = (S[key] || []).length;
        S[key] = (S[key] || []).filter((x) => !(x.name === name && x.ns === ns));
        if (S[key].length !== n) { save(); return true; }
    }
    return false;
}
/** Called from mutations.applyYaml for non-workload kinds. */
export function applyAccessDoc(doc, defaultNs) {
    const kind = String(doc.kind || "").toLowerCase();
    const meta = doc.metadata || {};
    const name = String(meta.name || "").trim();
    const ns = meta.namespace || defaultNs || S.ns;
    if (!name)
        return { handled: false };
    const upsert = (list, match, build) => {
        const ex = list.find(match);
        if (ex) {
            Object.assign(ex, build(), { id: ex.id, createdAt: ex.createdAt });
            return "configured";
        }
        list.push({ id: uid(kind.slice(0, 3)), createdAt: now(), ...build() });
        return "created";
    };
    try {
        if (kind === "namespace") {
            const lname = name.toLowerCase();
            if (!validName(lname)) return { handled: true, kind, name: lname, error: "invalid namespace name" };
            if (S.namespaces.includes(lname)) return { handled: true, kind, name: lname, action: "unchanged" };
            S.namespaces.push(lname);
            S.namespaceMeta = { ...(S.namespaceMeta || {}), [lname]: { createdAt: now() } };
            ensureServiceAccount("default", lname);
            save();
            return { handled: true, kind, name: lname, action: "created" };
        }
        if (kind === "serviceaccount") {
            let sa = S.serviceAccounts.find((x) => x.ns === ns && x.name === name);
            const action = sa ? "unchanged" : "created";
            if (!sa) {
                sa = { id: uid("sa"), name, ns, secrets: [], createdAt: now() };
                S.serviceAccounts.push(sa);
            }
            ensureSaToken(sa);
            save();
            return { handled: true, kind: "serviceaccount", name, action };
        }
        if (kind === "secret") {
            if (S.secrets.some((x) => x.ns === ns && x.name === name)) {
                const ex = S.secrets.find((x) => x.ns === ns && x.name === name);
                ex.type = doc.type || ex.type;
                if (doc.data)
                    ex.data = JSON.parse(JSON.stringify(doc.data));
                if (doc.stringData)
                    for (const [k, v] of Object.entries(doc.stringData))
                        ex.data[k] = b64(String(v));
                save();
                return { handled: true, kind: "secret", name, action: "configured" };
            }
            const data = {};
            for (const [k, v] of Object.entries(doc.data || {}))
                data[k] = String(v);
            for (const [k, v] of Object.entries(doc.stringData || {}))
                data[k] = b64(String(v));
            S.secrets.push({ id: uid("sec"), name, ns, type: doc.type || "Opaque", data, annotations: meta.annotations || {}, createdAt: now() });
            save();
            return { handled: true, kind: "secret", name, action: "created" };
        }
        if (kind === "configmap") {
            const action = upsert(S.configMaps, (x) => x.ns === ns && x.name === name, () => ({ name, ns, data: Object.fromEntries(Object.entries(doc.data || {}).map(([k, v]) => [k, String(v)])) }));
            save();
            return { handled: true, kind: "configmap", name, action };
        }
        if (kind === "clusterrole") {
            const action = upsert(S.clusterRoles, (x) => x.name === name, () => ({ name, rules: normalizeRules(doc.rules), labels: meta.labels || {} }));
            save();
            return { handled: true, kind: "clusterrole", name, action };
        }
        if (kind === "role") {
            const action = upsert(S.roles, (x) => x.ns === ns && x.name === name, () => ({ name, ns, rules: normalizeRules(doc.rules) }));
            save();
            return { handled: true, kind: "role", name, action };
        }
        if (kind === "clusterrolebinding") {
            const roleRef = doc.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" };
            const action = upsert(S.clusterRoleBindings, (x) => x.name === name, () => ({ name, roleRef, subjects: normalizeSubjects(doc.subjects) }));
            save();
            return { handled: true, kind: "clusterrolebinding", name, action };
        }
        if (kind === "rolebinding") {
            const roleRef = doc.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" };
            const action = upsert(S.roleBindings, (x) => x.ns === ns && x.name === name, () => ({ name, ns, roleRef, subjects: normalizeSubjects(doc.subjects) }));
            save();
            return { handled: true, kind: "rolebinding", name, action };
        }
        if (kind === "validatingwebhookconfiguration" || kind === "mutatingwebhookconfiguration") {
            const list = kind === "validatingwebhookconfiguration" ? S.validatingWebhooks : S.mutatingWebhooks;
            const webhooks = (doc.webhooks || []).map((w) => ({
                name: w.name || name, clientConfig: w.clientConfig || {}, rules: w.rules || [], admissionReviewVersions: w.admissionReviewVersions || ["v1"],
                sideEffects: w.sideEffects || "None", failurePolicy: w.failurePolicy || "Fail", timeoutSeconds: w.timeoutSeconds || 5,
            }));
            const action = upsert(list, (x) => x.name === name, () => ({ name, webhooks, kind: kind === "validatingwebhookconfiguration" ? "validating" : "mutating" }));
            save();
            return { handled: true, kind, name, action };
        }
        if (kind === "issuer" || kind === "clusterissuer") {
            const cluster = kind === "clusterissuer";
            const list = cluster ? S.clusterIssuers : S.issuers;
            const match = cluster ? (x) => x.name === name : (x) => x.ns === ns && x.name === name;
            const spec = JSON.parse(JSON.stringify(doc.spec || {}));
            const labels = JSON.parse(JSON.stringify(meta.labels || {}));
            const annotations = JSON.parse(JSON.stringify(meta.annotations || {}));
            const ex = list.find(match);
            let action = "created";
            if (ex) {
                const changed = JSON.stringify(ex.spec || {}) !== JSON.stringify(spec);
                ex.spec = spec;
                ex.labels = labels;
                ex.annotations = annotations;
                action = changed ? "configured" : "unchanged";
            }
            else {
                list.push({ id: uid(cluster ? "ciss" : "iss"), name, ...(cluster ? {} : { ns }), spec, status: {}, labels, annotations, createdAt: now() });
            }
            reconcileCertManager();
            save();
            return { handled: true, kind, name, action };
        }
        if (kind === "certificate") {
            const spec = JSON.parse(JSON.stringify(doc.spec || {}));
            normalizeCertificateSpec(spec, name, ns);
            const labels = JSON.parse(JSON.stringify(meta.labels || {}));
            const annotations = JSON.parse(JSON.stringify(meta.annotations || {}));
            const ex = S.certificates.find((x) => x.ns === ns && x.name === name);
            let action = "created";
            if (ex) {
                const changed = JSON.stringify(ex.spec || {}) !== JSON.stringify(spec);
                ex.spec = spec;
                ex.labels = labels;
                ex.annotations = annotations;
                if (changed)
                    ex.generation = (ex.generation || 1) + 1;
                action = changed ? "configured" : "unchanged";
            }
            else {
                S.certificates.push({ id: uid("cert"), name, ns, spec, status: {}, labels, annotations, generation: 1, createdAt: now() });
            }
            reconcileCertManager();
            save();
            return { handled: true, kind, name, action };
        }
        if (kind === "certificaterequest") {
            const spec = JSON.parse(JSON.stringify(doc.spec || {}));
            const labels = JSON.parse(JSON.stringify(meta.labels || {}));
            const annotations = JSON.parse(JSON.stringify(meta.annotations || {}));
            const ex = S.certificateRequests.find((x) => x.ns === ns && x.name === name);
            let action = "created";
            if (ex) {
                const changed = JSON.stringify(ex.spec || {}) !== JSON.stringify(spec);
                ex.spec = spec;
                ex.labels = labels;
                ex.annotations = annotations;
                if (changed)
                    ex.generation = (ex.generation || 1) + 1;
                action = changed ? "configured" : "unchanged";
            }
            else {
                S.certificateRequests.push({ id: uid("cr"), name, ns, spec, status: {}, labels, annotations, generation: 1, createdAt: now() });
            }
            reconcileCertManager();
            save();
            return { handled: true, kind, name, action };
        }
        if (kind === "gatewayclass") {
            const normalized = normalizeGatewayClass({ ...doc, name });
            const ex = S.gatewayClasses.find((c) => c.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.gatewayClasses.push(normalized);
            reconcileGateways();
            save();
            return { handled: true, kind: "gatewayclass", name, action };
        }
        if (kind === "gateway") {
            const normalized = normalizeGateway({ ...doc, name, ns });
            const ex = S.gateways.find((g) => g.ns === ns && g.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt, status: ex.status || {} });
            else S.gateways.push(normalized);
            reconcileGateways();
            save();
            return { handled: true, kind: "gateway", name, action };
        }
        if (kind === "httproute" || kind === "grpcroute") {
            const cluster = false;
            const list = kind === "httproute" ? S.httpRoutes : S.grpcRoutes;
            const normalized = kind === "httproute" ? normalizeHttpRoute({ ...doc, name, ns }) : normalizeGrpcRoute({ ...doc, name, ns });
            const ex = list.find((r) => r.ns === ns && r.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else list.push(normalized);
            reconcileGateways();
            reconcileFcmIngresses();
            save();
            return { handled: true, kind, name, action };
        }
        if (kind === "ciliumnetworkpolicy") {
            const normalized = normalizeCiliumNetworkPolicy({ ...doc, name, ns });
            const ex = S.ciliumNetworkPolicies.find((p) => p.ns === ns && p.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.ciliumNetworkPolicies.push(normalized);
            save();
            return { handled: true, kind: "ciliumnetworkpolicy", name, action };
        }
        if (kind === "ciliumegressgatewaypolicy") {
            const normalized = normalizeEgressGatewayPolicy({ ...doc, name });
            const ex = S.ciliumEgressGatewayPolicies.find((p) => p.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.ciliumEgressGatewayPolicies.push(normalized);
            save();
            return { handled: true, kind: "ciliumegressgatewaypolicy", name, action };
        }
        if (kind === "cephcluster") {
            const normalized = normalizeCephCluster({ ...doc, name, ns });
            const ex = S.cephClusters.find((c) => c.ns === ns && c.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.cephClusters.push(normalized);
            reconcileRook();
            save();
            return { handled: true, kind: "cephcluster", name, action };
        }
        if (kind === "cephblockpool") {
            const normalized = normalizeCephBlockPool({ ...doc, name, ns });
            const ex = S.cephBlockPools.find((p) => p.ns === ns && p.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.cephBlockPools.push(normalized);
            reconcileRook();
            save();
            return { handled: true, kind: "cephblockpool", name, action };
        }
        if (kind === "cephfilesystem") {
            const normalized = normalizeCephFilesystem({ ...doc, name, ns });
            const ex = S.cephFilesystems.find((f) => f.ns === ns && f.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt });
            else S.cephFilesystems.push(normalized);
            reconcileRook();
            save();
            return { handled: true, kind: "cephfilesystem", name, action };
        }
        if (kind === "fcmingress") {
            const normalized = normalizeFcmIngress({ ...doc, name, ns });
            const ex = S.fcmIngresses.find((i) => i.ns === ns && i.name === name);
            const action = ex ? "configured" : "created";
            if (ex) Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt, status: ex.status || {} });
            else S.fcmIngresses.push(normalized);
            reconcileFcmIngresses();
            save();
            return { handled: true, kind: "fcmingress", name, action };
        }
        const fluxApply = {
            gitrepository: [S.gitRepositories, normalizeGitRepository],
            ocirepository: [S.ociRepositories, normalizeOciRepository],
            helmrepository: [S.helmRepositories, normalizeHelmRepository],
            helmchart: [S.helmCharts, normalizeHelmChart],
            kustomization: [S.kustomizations, normalizeKustomization],
            helmrelease: [S.helmReleases, normalizeHelmRelease],
        }[kind];
        if (fluxApply) {
            const [list, normalize] = fluxApply;
            if (!Array.isArray(list)) { save(); return { handled: false }; }
            const normalized = normalize({ ...doc, name, ns });
            const ex = list.find((x) => x.ns === ns && x.name === name);
            let action = "created";
            if (ex) {
                const before = JSON.stringify(ex.spec || {});
                const after = JSON.stringify(normalized.spec || {});
                Object.assign(ex, normalized, { id: ex.id, createdAt: ex.createdAt, status: ex.status || {}, generation: ex.generation || 1 });
                if (before !== after) { ex.generation = (ex.generation || 1) + 1; action = "configured"; }
                else {
                    // metadata-only changes still count as a successful apply
                    action = "unchanged";
                }
            }
            else list.push(normalized);
            save();
            return { handled: true, kind, name, action };
        }
    }
    catch (e) {
        return { handled: true, error: e && e.message ? e.message : String(e) };
    }
    return { handled: false };
}
/* ============================================================
   Kubernetes-shaped serializers
   ============================================================ */
const iso = (ts) => new Date(ts || now()).toISOString();
function meta(obj, ns) {
    const m = { name: obj.name, uid: obj.id || obj.name, creationTimestamp: iso(obj.createdAt), resourceVersion: String(obj.createdAt || 1) };
    if (ns || obj.ns)
        m.namespace = ns || obj.ns;
    if (obj.labels && Object.keys(obj.labels).length)
        m.labels = obj.labels;
    if (obj.annotations && Object.keys(obj.annotations).length)
        m.annotations = obj.annotations;
    return m;
}
export function k8sDeployment(dep) {
    const img = imageOf(dep);
    return {
        apiVersion: "apps/v1", kind: "Deployment",
        metadata: { ...meta(dep), generation: dep.generation || 1 },
        spec: {
            replicas: dep.replicas,
            selector: { matchLabels: { app: dep.name } },
            template: {
                metadata: { labels: { app: dep.name }, ...(dep.templateAnnotations && Object.keys(dep.templateAnnotations).length ? { annotations: dep.templateAnnotations } : {}) },
                spec: {
                    containers: [{
                            name: dep.name, image: "lens/" + dep.image + ":latest",
                            ports: dep.port ? [{ containerPort: dep.port }] : [],
                            env: Object.entries(dep.env || {}).map(([name, value]) => ({ name, value: String(value) })),
                            resources: { requests: { cpu: dep.resources?.cpu || "100m", memory: dep.resources?.memory || "128Mi" } },
                        }],
                },
            },
        },
        status: (() => {
            const desired = Math.max(0, Number(dep.replicas) || 0);
            const current = S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating");
            const updated = current.filter((p) => (p.image || dep.image) === dep.image);
            const ready = updated.filter((p) => p.status === "Running").length;
            return {
                observedGeneration: dep.generation || 1,
                replicas: current.length,
                updatedReplicas: updated.length,
                readyReplicas: ready,
                availableReplicas: ready,
                unavailableReplicas: Math.max(0, desired - ready),
                conditions: [
                    { type: "Available", status: ready >= desired ? "True" : "False", reason: ready >= desired ? "MinimumReplicasAvailable" : "MinimumReplicasUnavailable", message: ready >= desired ? "Deployment has minimum availability." : "Deployment does not have minimum availability." },
                    { type: "Progressing", status: "True", reason: ready >= desired ? "NewReplicaSetAvailable" : "ReplicaSetUpdated", message: ready >= desired ? 'ReplicaSet "' + dep.name + '" has successfully progressed.' : 'ReplicaSet "' + dep.name + '" is progressing.' },
                ],
                image: imageRef(dep),
                ...(img.wasi ? { wasi: true } : {}),
            };
        })(),
    };
}
export function k8sService(svc) {
    return {
        apiVersion: "v1", kind: "Service", metadata: meta(svc),
        spec: { type: svc.type || "ClusterIP", clusterIP: svc.clusterIP, selector: { app: svc.depName }, ports: [{ port: svc.port, targetPort: svc.targetPort, protocol: "TCP" }] },
        status: { loadBalancer: {} },
    };
}
export function k8sEndpoints(svc) {
    const dep = S.deployments.find((d) => d.id === svc.depId) || S.deployments.find((d) => d.ns === svc.ns && d.name === svc.depName);
    const pods = S.pods.filter((p) => p.ns === svc.ns && p.status === "Running" && (dep ? p.depId === dep.id : (p.labels && p.labels.app === svc.depName)));
    return {
        apiVersion: "v1", kind: "Endpoints", metadata: meta(svc),
        subsets: pods.length ? [{
                addresses: pods.map((p) => ({ ip: p.ip || "10.42.0.1", targetRef: { kind: "Pod", name: p.name, namespace: p.ns } })),
                ports: [{ port: svc.targetPort || svc.port, protocol: "TCP" }],
            }] : [],
    };
}
export function k8sPVC(vol) {
    return {
        apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: meta(vol),
        spec: { accessModes: vol.accessModes || ["ReadWriteOnce"], storageClassName: vol.storageClass, resources: { requests: { storage: vol.capacity } } },
        status: { phase: vol.status || "Bound", capacity: { storage: vol.capacity }, accessModes: vol.accessModes || ["ReadWriteOnce"] },
    };
}
export function k8sNode(n) {
    return {
        apiVersion: "v1", kind: "Node",
        metadata: { name: n.name, uid: n.id, creationTimestamp: iso(n.createdAt), labels: { ...(n.labels || {}), ...Object.fromEntries((n.roles || []).map((r) => ["node-role.kubernetes.io/" + r, ""])) } },
        spec: { podCIDR: "10.42." + (n.podNet || 0) + ".0/24", taints: n.taints || [], unschedulable: !!n.unschedulable },
        status: { capacity: n.capacity, allocatable: n.allocatable, conditions: n.conditions, addresses: n.addresses, nodeInfo: n.nodeInfo },
    };
}
export function k8sPod(p) {
    const dep = S.deployments.find((d) => d.id === p.depId);
    const image = dep ? dep.image : p.image;
    const containerName = dep ? dep.name : (p.containerName || p.name);
    const labels = p.labels && Object.keys(p.labels).length ? { ...p.labels } : { app: dep ? dep.name : p.name };
    const envObj = p.env && Object.keys(p.env).length ? p.env : (dep && dep.env ? dep.env : {});
    const env = Object.keys(envObj).length ? Object.entries(envObj).map(([name, value]) => ({ name, value: String(value) })) : undefined;
    const containerPort = p.containerPort || (dep && dep.port) || p.port || 0;
    return {
        apiVersion: "v1", kind: "Pod",
        metadata: { name: p.name, namespace: p.ns, uid: p.id, creationTimestamp: iso(p.createdAt), labels, ...(p.annotations && Object.keys(p.annotations).length ? { annotations: { ...p.annotations } } : {}) },
        spec: {
            nodeName: p.nodeName || undefined,
            restartPolicy: "Always",
            containers: [{ name: containerName, image: "lens/" + image + ":latest", ...(env ? { env } : {}), ...(containerPort ? { ports: [{ containerPort }] } : {}) }],
        },
        status: {
            phase: p.status === "Running" ? "Running" : p.status === "Succeeded" ? "Succeeded" : p.status === "Pending" ? "Pending" : p.status === "CrashLoopBackOff" ? "Running" : "Failed",
            podIP: p.ip || undefined, hostIP: p.hostIP || undefined,
            conditions: [{ type: "Ready", status: p.ready ? "True" : "False", reason: p.status }],
            containerStatuses: [{ name: containerName, ready: !!p.ready, restartCount: p.restarts || 0, image: "lens/" + image + ":latest", state: p.status === "Running" ? { running: { startedAt: iso(p.startedAt) } } : { waiting: { reason: p.status } } }],
        },
    };
}
export function k8sServiceAccount(sa) {
    return { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(sa), secrets: (sa.secrets || []).map((n) => ({ name: n })) };
}
export function k8sSecret(sec) {
    return { apiVersion: "v1", kind: "Secret", metadata: meta(sec), type: sec.type || "Opaque", data: { ...(sec.data || {}) } };
}
export function k8sConfigMap(cm) {
    return { apiVersion: "v1", kind: "ConfigMap", metadata: meta(cm), data: { ...(cm.data || {}) } };
}
export function k8sClusterRole(cr) {
    return { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: cr.name, uid: cr.id, creationTimestamp: iso(cr.createdAt), labels: cr.labels || {} }, rules: cr.rules || [] };
}
export function k8sRole(role) {
    return { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: meta(role), rules: role.rules || [] };
}
export function k8sBinding(b, cluster) {
    return {
        apiVersion: "rbac.authorization.k8s.io/v1", kind: cluster ? "ClusterRoleBinding" : "RoleBinding",
        metadata: cluster ? { name: b.name, uid: b.id, creationTimestamp: iso(b.createdAt) } : meta(b),
        roleRef: b.roleRef, subjects: b.subjects || [],
    };
}
export function k8sWebhook(w) {
    return {
        apiVersion: "admissionregistration.k8s.io/v1",
        kind: w.kind === "mutating" ? "MutatingWebhookConfiguration" : "ValidatingWebhookConfiguration",
        metadata: { name: w.name, uid: w.id, creationTimestamp: iso(w.createdAt) },
        webhooks: w.webhooks || [],
    };
}
export function k8sNamespace(name) {
    return {
        apiVersion: "v1", kind: "Namespace",
        metadata: { name, uid: "ns-" + name, creationTimestamp: iso(S.namespaceMeta?.[name]?.createdAt || now()), labels: { "kubernetes.io/metadata.name": name } },
        spec: { finalizers: ["kubernetes"] }, status: { phase: "Active" },
    };
}
export function k8sEvent(e) {
    return {
        apiVersion: "v1", kind: "Event",
        metadata: { name: e.id, namespace: e.ns || "default", creationTimestamp: iso(e.ts) },
        involvedObject: { name: String(e.obj || "").split("/").pop(), kind: String(e.obj || "").split("/")[0] },
        reason: e.reason, message: e.msg, type: e.kind, lastTimestamp: iso(e.ts), count: 1,
    };
}
export function k8sStorageClass(sc) {
    const m = { name: sc.name, uid: sc.id, creationTimestamp: iso(sc.createdAt) };
    if (sc.isDefault)
        m.annotations = { "storageclass.kubernetes.io/is-default-class": "true" };
    return { apiVersion: "storage.k8s.io/v1", kind: "StorageClass", metadata: m, provisioner: sc.provisioner, reclaimPolicy: sc.reclaimPolicy, volumeBindingMode: sc.volumeBindingMode, allowVolumeExpansion: !!sc.allowVolumeExpansion };
}
export function k8sCertificate(cert) {
    return {
        apiVersion: "cert-manager.io/v1", kind: "Certificate",
        metadata: { ...meta(cert), generation: cert.generation || 1 },
        spec: JSON.parse(JSON.stringify(cert.spec || {})),
        status: JSON.parse(JSON.stringify(cert.status || {})),
    };
}
export function k8sCertificateRequest(req) {
    return {
        apiVersion: "cert-manager.io/v1", kind: "CertificateRequest",
        metadata: { ...meta(req), generation: req.generation || 1 },
        spec: JSON.parse(JSON.stringify(req.spec || {})),
        status: JSON.parse(JSON.stringify(req.status || {})),
    };
}
export function k8sIssuer(issuer) {
    return {
        apiVersion: "cert-manager.io/v1", kind: issuer.ns ? "Issuer" : "ClusterIssuer",
        metadata: meta(issuer),
        spec: JSON.parse(JSON.stringify(issuer.spec || {})),
        status: JSON.parse(JSON.stringify(issuer.status || {})),
    };
}
export function k8sClusterIssuer(issuer) {
    return {
        apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer",
        metadata: meta(issuer),
        spec: JSON.parse(JSON.stringify(issuer.spec || {})),
        status: JSON.parse(JSON.stringify(issuer.status || {})),
    };
}
const RESOURCES = [
    { group: "", version: "v1", plural: "pods", kind: "Pod", namespaced: true, shortNames: ["po"], categories: ["all"], subresources: [{ name: "log", kind: "Pod", group: "", version: "v1" }, { name: "status", kind: "Pod", group: "", version: "v1" }] },
    { group: "", version: "v1", plural: "services", kind: "Service", namespaced: true, shortNames: ["svc"], categories: ["all"] },
    { group: "", version: "v1", plural: "endpoints", kind: "Endpoints", namespaced: true, shortNames: ["ep"] },
    { group: "", version: "v1", plural: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true, shortNames: ["pvc"] },
    { group: "", version: "v1", plural: "configmaps", kind: "ConfigMap", namespaced: true, shortNames: ["cm"] },
    { group: "", version: "v1", plural: "secrets", kind: "Secret", namespaced: true, shortNames: ["secret"] },
    { group: "", version: "v1", plural: "serviceaccounts", kind: "ServiceAccount", namespaced: true, shortNames: ["sa"] },
    { group: "", version: "v1", plural: "namespaces", kind: "Namespace", namespaced: false, shortNames: ["ns"] },
    { group: "", version: "v1", plural: "nodes", kind: "Node", namespaced: false, shortNames: ["no"] },
    { group: "", version: "v1", plural: "events", kind: "Event", namespaced: true, shortNames: ["ev"] },
    { group: "apps", version: "v1", plural: "deployments", kind: "Deployment", namespaced: true, shortNames: ["deploy"], categories: ["all"], subresources: [{ name: "scale", kind: "Scale", group: "autoscaling", version: "v1" }] },
    { group: "apps", version: "v1", plural: "replicasets", kind: "ReplicaSet", namespaced: true, shortNames: ["rs"], categories: ["all"] },
    { group: "rbac.authorization.k8s.io", version: "v1", plural: "roles", kind: "Role", namespaced: true },
    { group: "rbac.authorization.k8s.io", version: "v1", plural: "clusterroles", kind: "ClusterRole", namespaced: false },
    { group: "rbac.authorization.k8s.io", version: "v1", plural: "rolebindings", kind: "RoleBinding", namespaced: true },
    { group: "rbac.authorization.k8s.io", version: "v1", plural: "clusterrolebindings", kind: "ClusterRoleBinding", namespaced: false },
    { group: "storage.k8s.io", version: "v1", plural: "storageclasses", kind: "StorageClass", namespaced: false, shortNames: ["sc"] },
    { group: "admissionregistration.k8s.io", version: "v1", plural: "validatingwebhookconfigurations", kind: "ValidatingWebhookConfiguration", namespaced: false },
    { group: "admissionregistration.k8s.io", version: "v1", plural: "mutatingwebhookconfigurations", kind: "MutatingWebhookConfiguration", namespaced: false },
    { group: "cert-manager.io", version: "v1", plural: "certificates", kind: "Certificate", namespaced: true, shortNames: ["cert", "certs"] },
    { group: "cert-manager.io", version: "v1", plural: "certificaterequests", kind: "CertificateRequest", namespaced: true, shortNames: ["cr", "crs"] },
    { group: "cert-manager.io", version: "v1", plural: "issuers", kind: "Issuer", namespaced: true, shortNames: ["iss"] },
    { group: "cert-manager.io", version: "v1", plural: "clusterissuers", kind: "ClusterIssuer", namespaced: false, shortNames: ["ciss"] },
    { group: "gateway.networking.k8s.io", version: "v1", plural: "gatewayclasses", kind: "GatewayClass", namespaced: false, shortNames: ["gc", "gwc"] },
    { group: "gateway.networking.k8s.io", version: "v1", plural: "gateways", kind: "Gateway", namespaced: true, shortNames: ["gtw", "gw"] },
    { group: "gateway.networking.k8s.io", version: "v1", plural: "httproutes", kind: "HTTPRoute", namespaced: true, shortNames: ["httproute", "hr"] },
    { group: "gateway.networking.k8s.io", version: "v1", plural: "grpcroutes", kind: "GRPCRoute", namespaced: true, shortNames: ["grpcroute", "gr"] },
    { group: "cilium.io", version: "v2", plural: "ciliumnetworkpolicies", kind: "CiliumNetworkPolicy", namespaced: true, shortNames: ["cnp"] },
    { group: "cilium.io", version: "v2", plural: "ciliumegressgatewaypolicies", kind: "CiliumEgressGatewayPolicy", namespaced: false, shortNames: ["cegp"] },
    { group: "ceph.rook.io", version: "v1", plural: "cephclusters", kind: "CephCluster", namespaced: true, shortNames: ["cephcluster", "cc"] },
    { group: "ceph.rook.io", version: "v1", plural: "cephblockpools", kind: "CephBlockPool", namespaced: true, shortNames: ["cephblockpool", "cbp"] },
    { group: "ceph.rook.io", version: "v1", plural: "cephfilesystems", kind: "CephFilesystem", namespaced: true, shortNames: ["cephfilesystem", "cfs"] },
    { group: "fcm.lenslite.io", version: "v1", plural: "fcmingresses", kind: "FcmIngress", namespaced: true, shortNames: ["fcmi"] },
    { group: "source.toolkit.fluxcd.io", version: "v1", plural: "gitrepositories", kind: "GitRepository", namespaced: true, shortNames: ["gitrepo"] },
    { group: "source.toolkit.fluxcd.io", version: "v1", plural: "ocirepositories", kind: "OCIRepository", namespaced: true, shortNames: ["ocirepo"] },
    { group: "source.toolkit.fluxcd.io", version: "v1", plural: "helmrepositories", kind: "HelmRepository", namespaced: true, shortNames: ["helmrepo"] },
    { group: "source.toolkit.fluxcd.io", version: "v1", plural: "helmcharts", kind: "HelmChart", namespaced: true, shortNames: ["hc"] },
    { group: "kustomize.toolkit.fluxcd.io", version: "v1", plural: "kustomizations", kind: "Kustomization", namespaced: true, shortNames: ["ks"] },
    { group: "helm.toolkit.fluxcd.io", version: "v2", plural: "helmreleases", kind: "HelmRelease", namespaced: true, shortNames: ["hr"] },
];
const PLURAL_ALIASES = {
    po: "pods", pod: "pods", svc: "services", service: "services", ep: "endpoints", endpoint: "endpoints", endpoints: "endpoints", deploy: "deployments", deployment: "deployments",
    pvc: "persistentvolumeclaims", pv: "persistentvolumeclaims", cm: "configmaps", configmap: "configmaps",
    secret: "secrets", sa: "serviceaccounts", serviceaccount: "serviceaccounts", ns: "namespaces", namespace: "namespaces",
    no: "nodes", node: "nodes", ev: "events", event: "events",
    role: "roles", clusterrole: "clusterroles", rolebinding: "rolebindings", clusterrolebinding: "clusterrolebindings",
    sc: "storageclasses", storageclass: "storageclasses",
    validatingwebhookconfiguration: "validatingwebhookconfigurations", mutatingwebhookconfiguration: "mutatingwebhookconfigurations",
    certificate: "certificates", certificates: "certificates", cert: "certificates", certs: "certificates",
    certificaterequest: "certificaterequests", certificaterequests: "certificaterequests", cr: "certificaterequests", crs: "certificaterequests",
    issuer: "issuers", issuers: "issuers", iss: "issuers",
    clusterissuer: "clusterissuers", clusterissuers: "clusterissuers", ciss: "clusterissuers",
    gatewayclass: "gatewayclasses", gatewayclasses: "gatewayclasses", gc: "gatewayclasses", gwc: "gatewayclasses",
    gateway: "gateways", gateways: "gateways", gtw: "gateways", gw: "gateways",
    httproute: "httproutes", httproutes: "httproutes", hr: "httproutes",
    grpcroute: "grpcroutes", grpcroutes: "grpcroutes", gr: "grpcroutes",
    ciliumnetworkpolicy: "ciliumnetworkpolicies", ciliumnetworkpolicies: "ciliumnetworkpolicies", cnp: "ciliumnetworkpolicies",
    ciliumegressgatewaypolicy: "ciliumegressgatewaypolicies", ciliumegressgatewaypolicies: "ciliumegressgatewaypolicies", cegp: "ciliumegressgatewaypolicies",
    cephcluster: "cephclusters", cephclusters: "cephclusters", cc: "cephclusters",
    cephblockpool: "cephblockpools", cephblockpools: "cephblockpools", cbp: "cephblockpools",
    cephfilesystem: "cephfilesystems", cephfilesystems: "cephfilesystems", cfs: "cephfilesystems",
    fcmIngress: "fcmingresses", fcmingress: "fcmingresses", fcmingresses: "fcmingresses", fcmi: "fcmingresses",
    gitrepository: "gitrepositories", gitrepositories: "gitrepositories", gitrepo: "gitrepositories", gitrepos: "gitrepositories",
    ocirepository: "ocirepositories", ocirepositories: "ocirepositories", ocirepo: "ocirepositories", ocirepos: "ocirepositories",
    helmrepository: "helmrepositories", helmrepositories: "helmrepositories", helmrepo: "helmrepositories", helmrepos: "helmrepositories",
    helmchart: "helmcharts", helmcharts: "helmcharts", hc: "helmcharts",
    kustomization: "kustomizations", kustomizations: "kustomizations", ks: "kustomizations",
    helmrelease: "helmreleases", helmreleases: "helmreleases", hr: "helmreleases",
};
function statusBody(code, reason, message, details) {
    let outDetails = details;
    if (details && typeof details === "object" && Array.isArray(details.causes)) {
        /* metav1.StatusDetails.causes is a list of StatusCause objects; plain
         * strings make client-go fail to decode the Status error. */
        outDetails = {
            ...details,
            causes: details.causes.map((c) => typeof c === "string" ? { reason: "AdmissionWebhook", message: c, field: "" } : c),
        };
    }
    return { kind: "Status", apiVersion: "v1", metadata: {}, status: code < 400 ? "Success" : "Failure", message, reason, code, ...(outDetails ? { details: outDetails } : {}) };
}
export function userForToken(token) {
    if (!token)
        return null;
    const clean = String(token).replace(/^Bearer\s+/i, "").trim();
    // Primary admin token secret (not a SA token secret, has username in data)
    for (const sec of S.secrets) {
        if (sec.type === "kubernetes.io/service-account-token" && sec.data && secretTokenValue(sec) === clean) {
            const saName = (sec.annotations || {})["kubernetes.io/service-account.name"] || "";
            const sa = S.serviceAccounts.find((x) => x.ns === sec.ns && x.name === saName);
            if (!sa)
                return null;
            return {
                username: "system:serviceaccount:" + sec.ns + ":" + saName,
                uid: sa.id,
                groups: ["system:serviceaccounts", "system:serviceaccounts:" + sec.ns, "system:authenticated"],
                serviceAccount: { name: saName, ns: sec.ns },
            };
        }
        if ((sec.annotations || {})["lenslite.io/primary-token"] === "true" && sec.data && secretTokenValue(sec) === clean) {
            const username = unb64(sec.data.username || "") || "lenslite-admin";
            return { username, uid: sec.id, groups: ["system:masters", "system:authenticated"] };
        }
    }
    return null;
}
function subjectMatches(subject, user) {
    if (!subject || !subject.kind)
        return false;
    if (subject.kind === "ServiceAccount") {
        return !!user.serviceAccount && user.serviceAccount.name === subject.name && user.serviceAccount.ns === (subject.namespace || "default");
    }
    if (subject.kind === "User")
        return subject.name === user.username;
    if (subject.kind === "Group")
        return user.groups.includes(subject.name);
    return false;
}
function rulesAllow(rules, verb, group, plural, name) {
    for (const r of rules || []) {
        const verbs = r.verbs || [];
        if (!(verbs.includes("*") || verbs.includes(verb) || (verb === "watch" && (verbs.includes("get") || verbs.includes("list")))))
            continue;
        const groups = r.apiGroups || [];
        if (r.nonResourceURLs && r.nonResourceURLs.length)
            continue;
        if (!(groups.includes("*") || groups.includes(group)))
            continue;
        const resources = r.resources || [];
        const okResource = resources.some((res) => res === "*" || res === plural || res.startsWith(plural + "/"));
        if (!okResource)
            continue;
        const names = r.resourceNames || [];
        if (names.length && !(name && names.includes(name)))
            continue;
        return true;
    }
    return false;
}
export function rbacAllows(user, verb, group, plural, ns, name) {
    if (user.groups.includes("system:masters"))
        return { allowed: true, via: "system:masters" };
    const roleRules = (roleRef, bindingNs) => {
        if (!roleRef)
            return null;
        if (roleRef.kind === "ClusterRole") {
            const cr = S.clusterRoles.find((x) => x.name === roleRef.name);
            return cr ? cr.rules : null;
        }
        if (roleRef.kind === "Role" && bindingNs) {
            const r = S.roles.find((x) => x.ns === bindingNs && x.name === roleRef.name);
            return r ? r.rules : null;
        }
        return null;
    };
    for (const crb of S.clusterRoleBindings) {
        if (!(crb.subjects || []).some((s) => subjectMatches(s, user)))
            continue;
        const rules = roleRules(crb.roleRef, null);
        if (rules && rulesAllow(rules, verb, group, plural, name))
            return { allowed: true, via: "ClusterRoleBinding/" + crb.name };
    }
    if (ns) {
        for (const rb of S.roleBindings) {
            if (rb.ns !== ns)
                continue;
            if (!(rb.subjects || []).some((s) => subjectMatches(s, user)))
                continue;
            const rules = roleRules(rb.roleRef, rb.ns);
            if (rules && rulesAllow(rules, verb, group, plural, name))
                return { allowed: true, via: "RoleBinding/" + rb.ns + "/" + rb.name };
        }
    }
    return { allowed: false };
}
/* ============================================================
   Admission webhooks
   ============================================================ */
function webhookMatches(w, group, plural, operation, namespace) {
    const ops = ["*", operation];
    for (const rule of w.rules || []) {
        const opsOk = !rule.operations || rule.operations.some((o) => ops.includes(o));
        if (!opsOk)
            continue;
        const groups = rule.apiGroups || ["*"];
        if (!(groups.includes("*") || groups.includes(group)))
            continue;
        const resources = rule.resources || ["*"];
        const resOk = resources.some((r) => r === "*" || r === plural || r.startsWith(plural + "/"));
        if (!resOk)
            continue;
        const scope = rule.scope || "*";
        if (scope === "Namespaced" && !namespace)
            continue;
        if (scope === "Cluster" && namespace)
            continue;
        return true;
    }
    return false;
}
async function resolveWebhookUrl(clientConfig) {
    if (clientConfig && clientConfig.url)
        return String(clientConfig.url);
    const svc = clientConfig && clientConfig.service;
    if (!svc || !svc.name)
        return null;
    const rt = getRuntime();
    const svcRec = S.services.find((s) => s.ns === (svc.namespace || "default") && s.name === svc.name);
    if (!rt || !svcRec)
        return null;
    try {
        const base = rt.getServiceUrl(svcRec);
        if (!base)
            return null;
        const url = new URL((svc.path || "/").replace(/^\//, ""), base.endsWith("/") ? base : base + "/");
        if (svc.port)
            url.port = String(svc.port);
        return url.toString();
    }
    catch {
        return null;
    }
}
function applyJsonPatch(obj, patch) {
    let doc = JSON.parse(JSON.stringify(obj));
    for (const op of patch || []) {
        const path = String(op.path || "").split("/").slice(1).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
        if (!path.length) {
            if (op.op === "replace" || op.op === "add")
                doc = JSON.parse(JSON.stringify(op.value));
            continue;
        }
        let parent = doc;
        for (let i = 0; i < path.length - 1; i++) {
            if (parent == null)
                break;
            parent = parent[path[i]];
        }
        if (parent == null)
            continue;
        const key = path[path.length - 1];
        if (op.op === "add" || op.op === "replace")
            parent[key] = JSON.parse(JSON.stringify(op.value));
        else if (op.op === "remove") {
            if (Array.isArray(parent))
                parent.splice(Number(key), 1);
            else
                delete parent[key];
        }
    }
    return doc;
}
async function callAdmission(kind, obj, group, version, plural, resourceKind, operation, namespace, name, user, uid) {
    let current = obj;
    const called = [];
    const lists = kind === "mutating" ? S.mutatingWebhooks : S.validatingWebhooks;
    for (const cfg of lists) {
        for (const w of cfg.webhooks || []) {
            if (!webhookMatches(w, group, plural, operation, namespace))
                continue;
            const url = await resolveWebhookUrl(w.clientConfig);
            const hookName = cfg.name + "/" + (w.name || "webhook");
            if (!url) {
                if ((w.failurePolicy || "Fail") === "Ignore") {
                    called.push(hookName + " (no endpoint, ignored)");
                    continue;
                }
                return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" has no reachable clientConfig' };
            }
            const review = {
                apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview",
                request: {
                    uid, kind: { group, version, kind: resourceKind },
                    resource: { group, version, resource: plural },
                    requestResource: { group, version, resource: plural },
                    name, namespace: namespace || "", operation,
                    userInfo: { username: user.username, uid: user.uid, groups: user.groups },
                    object: current,
                    oldObject: null,
                    dryRun: false,
                    options: operation === "DELETE" ? { kind: "DeleteOptions", apiVersion: "v1" } : undefined,
                },
            };
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), Math.max(1, Number(w.timeoutSeconds) || 5) * 1000);
            let res;
            try {
                const rt = getRuntime();
                const bodyText = JSON.stringify(review);
                let meshUrl = null;
                try {
                    const parsed = new URL(url, "http://mesh.lenslite.local");
                    const host = parsed.hostname.toLowerCase();
                    const sameMeshOrigin = !!(rt && rt.meshUrl && (() => {
                        try { return parsed.origin === new URL(rt.meshUrl).origin; }
                        catch { return false; }
                    })());
                    const syntheticHost = host === "mesh.lenslite.local" || host === "mesh" || host === "localhost" || host === "127.0.0.1" || host.endsWith(".mesh.lenslite.local");
                    if (rt && (/^https?:$/.test(parsed.protocol)) && (sameMeshOrigin || syntheticHost))
                        meshUrl = parsed.toString();
                }
                catch { /* fall back to browser fetch */ }
                if (meshUrl) {
                    const aborted = new Promise((_, reject) => {
                        const fail = () => reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
                        if (ctl.signal.aborted)
                            fail();
                        else
                            ctl.signal.addEventListener("abort", fail, { once: true });
                    });
                    const out = await Promise.race([
                        rt.fetchInternalUrl(meshUrl, { method: "POST", headers: { "content-type": "application/json" }, body: bodyText }),
                        aborted,
                    ]);
                    const payload = new TextDecoder().decode(out.bytes || new Uint8Array());
                    res = {
                        ok: out.status >= 200 && out.status < 300,
                        status: out.status,
                        json: async () => JSON.parse(payload),
                    };
                }
                else {
                    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: bodyText, signal: ctl.signal });
                }
            }
            catch (e) {
                clearTimeout(timer);
                if ((w.failurePolicy || "Fail") === "Ignore") {
                    called.push(hookName + " (unreachable, ignored)");
                    continue;
                }
                return { allowed: false, object: current, called, error: 'failed calling webhook "' + hookName + '": ' + (e && e.message ? e.message : String(e)) };
            }
            clearTimeout(timer);
            if (!res.ok) {
                if ((w.failurePolicy || "Fail") === "Ignore") {
                    called.push(hookName + " (HTTP " + res.status + ", ignored)");
                    continue;
                }
                return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned HTTP ' + res.status };
            }
            let body;
            try {
                body = await res.json();
            }
            catch {
                if ((w.failurePolicy || "Fail") === "Ignore") {
                    called.push(hookName + " (bad JSON, ignored)");
                    continue;
                }
                return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned invalid JSON' };
            }
            const resp = body && body.response;
            if (!resp) {
                if ((w.failurePolicy || "Fail") === "Ignore") {
                    called.push(hookName + " (empty review, ignored)");
                    continue;
                }
                return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned an AdmissionReview without response' };
            }
            called.push(hookName + " → " + (resp.allowed ? "allowed" : "denied"));
            if (!resp.allowed) {
                const msg = resp.status && resp.status.message ? resp.status.message : "denied by webhook";
                return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" denied the request: ' + msg };
            }
            if (kind === "mutating" && resp.patch) {
                try {
                    const patch = resp.patchType === "JSONPatch" || !resp.patchType ? JSON.parse(unb64(resp.patch)) : [];
                    if (Array.isArray(patch))
                        current = applyJsonPatch(current, patch);
                }
                catch (e) {
                    if ((w.failurePolicy || "Fail") === "Fail")
                        return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned an invalid patch: ' + (e && e.message ? e.message : String(e)) };
                }
            }
            if (Array.isArray(resp.warnings)) {
                for (const warn of resp.warnings)
                    logEvent("Warning", "AdmissionWarning", plural + "/" + name, String(warn));
            }
        }
    }
    return { allowed: true, object: current, called };
}
/* ============================================================
   Resource getters / mutations behind the API
   ============================================================ */
function listObjects(res, ns) {
    const inNs = (x) => !res.namespaced ? true : !ns ? true : x.ns === ns;
    switch (res.plural) {
        case "pods": return S.pods.filter(inNs).map(k8sPod);
        case "services": return S.services.filter(inNs).map(k8sService);
        case "endpoints": return S.services.filter(inNs).map(k8sEndpoints);
        case "deployments": return S.deployments.filter(inNs).map(k8sDeployment);
        case "replicasets": return [];
        case "persistentvolumeclaims": return S.volumes.filter(inNs).map(k8sPVC);
        case "configmaps": return S.configMaps.filter(inNs).map(k8sConfigMap);
        case "secrets": return S.secrets.filter(inNs).map(k8sSecret);
        case "serviceaccounts": return S.serviceAccounts.filter(inNs).map(k8sServiceAccount);
        case "namespaces": return S.namespaces.map(k8sNamespace);
        case "nodes": return S.nodes.map(k8sNode);
        case "events": return S.events.filter(inNs).map(k8sEvent);
        case "roles": return S.roles.filter(inNs).map(k8sRole);
        case "clusterroles": return S.clusterRoles.map(k8sClusterRole);
        case "rolebindings": return S.roleBindings.filter(inNs).map((b) => k8sBinding(b, false));
        case "clusterrolebindings": return S.clusterRoleBindings.map((b) => k8sBinding(b, true));
        case "storageclasses": return S.storageClasses.map(k8sStorageClass);
        case "validatingwebhookconfigurations": return S.validatingWebhooks.map(k8sWebhook);
        case "mutatingwebhookconfigurations": return S.mutatingWebhooks.map(k8sWebhook);
        case "certificates": return S.certificates.filter(inNs).map(k8sCertificate);
        case "certificaterequests": return S.certificateRequests.filter(inNs).map(k8sCertificateRequest);
        case "issuers": return S.issuers.filter(inNs).map(k8sIssuer);
        case "clusterissuers": return S.clusterIssuers.map(k8sClusterIssuer);
        case "gatewayclasses": return (S.gatewayClasses || []).map(gatewayClassResource);
        case "gateways": return (S.gateways || []).filter(inNs).map(gatewayResource);
        case "httproutes": return (S.httpRoutes || []).filter(inNs).map(httpRouteResource);
        case "grpcroutes": return (S.grpcRoutes || []).filter(inNs).map(grpcRouteResource);
        case "ciliumnetworkpolicies": return (S.ciliumNetworkPolicies || []).filter(inNs).map(ciliumNetworkPolicyResource);
        case "ciliumegressgatewaypolicies": return (S.ciliumEgressGatewayPolicies || []).map(egressPolicyResource);
        case "cephclusters": return (S.cephClusters || []).filter(inNs).map(cephClusterResource);
        case "cephblockpools": return (S.cephBlockPools || []).filter(inNs).map(cephBlockPoolResource);
        case "cephfilesystems": return (S.cephFilesystems || []).filter(inNs).map(cephFilesystemResource);
        case "fcmingresses": return (S.fcmIngresses || []).filter(inNs).map(fcmIngressResource);
        case "gitrepositories": return (S.gitRepositories || []).filter(inNs).map(gitRepositoryResource);
        case "ocirepositories": return (S.ociRepositories || []).filter(inNs).map(ociRepositoryResource);
        case "helmrepositories": return (S.helmRepositories || []).filter(inNs).map(helmRepositoryResource);
        case "helmcharts": return (S.helmCharts || []).filter(inNs).map(helmChartResource);
        case "kustomizations": return (S.kustomizations || []).filter(inNs).map(kustomizationResource);
        case "helmreleases": return (S.helmReleases || []).filter(inNs).map(helmReleaseResource);
        default: return [];
    }
}
function listKind(res) {
    if (res.plural === "replicasets")
        return "ReplicaSetList";
    if (res.plural === "validatingwebhookconfigurations")
        return "ValidatingWebhookConfigurationList";
    if (res.plural === "mutatingwebhookconfigurations")
        return "MutatingWebhookConfigurationList";
    return res.kind + "List";
}
function createFromObject(res, obj, ns, name) {
    const metaObj = obj.metadata || {};
    obj.metadata = { ...metaObj, name, ...(res.namespaced ? { namespace: ns } : {}) };
    if (res.plural === "deployments") {
        if (S.deployments.some((d) => d.ns === ns && d.name === name))
            return { ok: false, status: 409, error: "deployments.apps \"" + name + "\" already exists" };
        const spec = obj.spec || {};
        const container = ((spec.template || {}).spec?.containers || [])[0] || {};
        const rawImage = String(container.image || "lens/hello-node:latest");
        const imageName = rawImage.split("/").pop().split(":")[0];
        if (!imageIds().includes(imageName)) {
            return { ok: false, status: 422, error: 'unsupported container image "' + rawImage + '" — Vision image catalog: ' + imageIds().join(", ") };
        }
        const image = imageName;
        const env = {};
        (container.env || []).forEach((e) => { if (e && e.name)
            env[e.name] = String(e.value ?? ""); });
        const req = (container.resources && (container.resources.requests || container.resources.limits)) || {};
        const dep = {
            id: uid("dep"), name, ns, image, replicas: Math.max(0, parseInt(spec.replicas ?? 1, 10) || 0),
            port: clamp(parseInt(container.ports?.[0]?.containerPort, 10) || imageOf({ image }).port || 0, 0, 65535),
            env, code: "", createdAt: now(), generation: 1,
            templateAnnotations: (spec.template && spec.template.metadata && spec.template.metadata.annotations) || {},
            resources: { cpu: String(req.cpu || "100m"), memory: String(req.memory || "128Mi"), gpu: parseInt(req["nvidia.com/gpu"] || 0, 10) || 0 },
            mounts: [],
        };
        S.deployments.push(dep);
        logEvent("Normal", "Created", "deployment/" + name, "Deployment created through the API server", ns || undefined);
        save();
        void Controller.reconcile();
        return { ok: true };
    }
    if (res.plural === "services") {
        if (S.services.some((s) => s.ns === ns && s.name === name))
            return { ok: false, status: 409, error: "services \"" + name + "\" already exists" };
        const spec = obj.spec || {};
        const selector = spec.selector || {};
        const dep = S.deployments.find((d) => d.ns === ns && d.name === (selector.app || selector.deployment));
        if (!dep)
            return { ok: false, status: 422, error: "Service " + name + " has no matching deployment in " + ns };
        const p0 = (spec.ports || [])[0] || {};
        S.services.push({
            id: uid("svc"), name, ns, depId: dep.id, depName: dep.name, type: spec.type || "ClusterIP",
            port: clamp(parseInt(p0.port, 10) || 80, 1, 65535), targetPort: clamp(parseInt(p0.targetPort, 10) || dep.port, 1, 65535),
            clusterIP: spec.clusterIP || "10.43." + Math.floor(Math.random() * 250) + "." + Math.floor(Math.random() * 250 + 1), createdAt: now(),
        });
        logEvent("Normal", "Created", "service/" + name, "Service created through the API server", ns || undefined);
        save();
        return { ok: true };
    }
    if (res.plural === "configmaps") {
        if (S.configMaps.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "configmaps \"" + name + "\" already exists" };
        S.configMaps.push({ id: uid("cm"), name, ns, data: Object.fromEntries(Object.entries(obj.data || {}).map(([k, v]) => [k, String(v)])), createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "secrets") {
        if (S.secrets.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "secrets \"" + name + "\" already exists" };
        const data = {};
        for (const [k, v] of Object.entries(obj.data || {}))
            data[k] = String(v);
        for (const [k, v] of Object.entries(obj.stringData || {}))
            data[k] = b64(String(v));
        S.secrets.push({ id: uid("sec"), name, ns, type: obj.type || "Opaque", data, annotations: obj.metadata?.annotations || {}, createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "serviceaccounts") {
        if (S.serviceAccounts.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "serviceaccounts \"" + name + "\" already exists" };
        ensureServiceAccount(name, ns || "default");
        save();
        return { ok: true };
    }
    if (res.plural === "namespaces") {
        if (S.namespaces.includes(name))
            return { ok: false, status: 409, error: "namespaces \"" + name + "\" already exists" };
        if (!validName(name))
            return { ok: false, status: 422, error: "invalid namespace name" };
        S.namespaces.push(name);
        S.namespaceMeta = { ...(S.namespaceMeta || {}), [name]: { createdAt: now() } };
        ensureServiceAccount("default", name);
        save();
        return { ok: true };
    }
    if (res.plural === "clusterroles") {
        if (S.clusterRoles.some((c) => c.name === name))
            return { ok: false, status: 409, error: "clusterroles.rbac.authorization.k8s.io \"" + name + "\" already exists" };
        S.clusterRoles.push({ id: uid("cr"), name, rules: normalizeRules(obj.rules), labels: {}, createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "roles") {
        if (S.roles.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "roles.rbac.authorization.k8s.io \"" + name + "\" already exists" };
        S.roles.push({ id: uid("role"), name, ns, rules: normalizeRules(obj.rules), createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "clusterrolebindings") {
        if (S.clusterRoleBindings.some((c) => c.name === name))
            return { ok: false, status: 409, error: "clusterrolebindings.rbac.authorization.k8s.io \"" + name + "\" already exists" };
        S.clusterRoleBindings.push({ id: uid("crb"), name, roleRef: obj.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" }, subjects: normalizeSubjects(obj.subjects), createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "rolebindings") {
        if (S.roleBindings.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "rolebindings.rbac.authorization.k8s.io \"" + name + "\" already exists" };
        S.roleBindings.push({ id: uid("rb"), name, ns, roleRef: obj.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" }, subjects: normalizeSubjects(obj.subjects), createdAt: now() });
        save();
        return { ok: true };
    }
    if (res.plural === "validatingwebhookconfigurations" || res.plural === "mutatingwebhookconfigurations") {
        const kind = res.plural === "validatingwebhookconfigurations" ? "validating" : "mutating";
        const rec = createWebhookConfig(kind, { name, webhooks: (obj.webhooks || []).map((w) => ({ ...w, clientConfig: w.clientConfig || {} })) });
        return rec ? { ok: true } : { ok: false, status: 500, error: "could not create webhook configuration" };
    }
    if (res.plural === "pods") {
        if (S.pods.some((p) => p.ns === ns && p.name === name && p.status !== "Terminating"))
            return { ok: false, status: 409, error: "pods \"" + name + "\" already exists" };
        const spec = obj.spec || {};
        const containers = Array.isArray(spec.containers) ? spec.containers : [];
        if (!containers.length)
            return { ok: false, status: 422, error: "spec.containers is required" };
        const container = containers[0] || {};
        const rawImage = String(container.image || "lens/hello-node:latest");
        const imageName = rawImage.split("/").pop().split(":")[0];
        if (!imageIds().includes(imageName)) {
            return { ok: false, status: 422, error: 'unsupported container image "' + rawImage + '" — Vision image catalog: ' + imageIds().join(", ") };
        }
        const env = {};
        (container.env || []).forEach((e) => { if (e && e.name)
            env[e.name] = String(e.value ?? ""); });
        const reqRes = (container.resources && (container.resources.requests || container.resources.limits)) || {};
        const dep = {
            id: uid("sdep"), name: container.name || name, ns: ns || "default", image: imageName,
            replicas: 1, port: imageOf({ image: imageName }).port || 0, env, code: "", createdAt: now(),
            resources: { cpu: String(reqRes.cpu || "100m"), memory: String(reqRes.memory || "128Mi"), gpu: parseInt(reqRes["nvidia.com/gpu"] || 0, 10) || 0 },
            mounts: [],
        };
        const runtime = getRuntime();
        S.pods.push({
            id: uid("pod"), name, ns: ns || "default", depId: dep.id, image: imageName,
            containerName: container.name || name, env,
            labels: obj.metadata?.labels || {}, annotations: obj.metadata?.annotations || {},
            standalone: true,
            status: "Pending", ready: false, restarts: 0, createdAt: now(), startedAt: now(),
            port: dep.port && runtime ? runtime.allocPort() : 0, containerPort: dep.port, url: null, logs: [], cpu: 0, mem: 0,
            nodeName: null, ip: null, hostIP: null, mounts: [],
        });
        const livePod = S.pods[S.pods.length - 1];
        logEvent("Normal", "Created", "pod/" + name, "Pod created through the API server", ns || undefined);
        save();
        void startStandalonePod(livePod, dep);
        return { ok: true };
    }
    if (res.plural === "certificates") {
        if (S.certificates.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "certificates.cert-manager.io \"" + name + "\" already exists" };
        const spec = JSON.parse(JSON.stringify(obj.spec || {}));
        try {
            normalizeCertificateSpec(spec, name, ns);
        }
        catch (e) {
            return { ok: false, status: 422, error: e && e.message ? e.message : String(e) };
        }
        S.certificates.push({
            id: uid("cert"), name, ns, spec, status: {}, labels: obj.metadata?.labels || {}, annotations: obj.metadata?.annotations || {},
            generation: 1, createdAt: now(),
        });
        reconcileCertManager();
        save();
        return { ok: true };
    }
    if (res.plural === "certificaterequests") {
        if (S.certificateRequests.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "certificaterequests.cert-manager.io \"" + name + "\" already exists" };
        S.certificateRequests.push({
            id: uid("cr"), name, ns, spec: JSON.parse(JSON.stringify(obj.spec || {})), status: {},
            labels: obj.metadata?.labels || {}, annotations: obj.metadata?.annotations || {}, generation: 1, createdAt: now(),
        });
        reconcileCertManager();
        save();
        return { ok: true };
    }
    if (res.plural === "issuers") {
        if (S.issuers.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "issuers.cert-manager.io \"" + name + "\" already exists" };
        S.issuers.push({
            id: uid("iss"), name, ns, spec: JSON.parse(JSON.stringify(obj.spec || {})), status: {},
            labels: obj.metadata?.labels || {}, annotations: obj.metadata?.annotations || {}, createdAt: now(),
        });
        reconcileCertManager();
        save();
        return { ok: true };
    }
    if (res.plural === "clusterissuers") {
        if (S.clusterIssuers.some((c) => c.name === name))
            return { ok: false, status: 409, error: "clusterissuers.cert-manager.io \"" + name + "\" already exists" };
        S.clusterIssuers.push({
            id: uid("ciss"), name, spec: JSON.parse(JSON.stringify(obj.spec || {})), status: {},
            labels: obj.metadata?.labels || {}, annotations: obj.metadata?.annotations || {}, createdAt: now(),
        });
        reconcileCertManager();
        save();
        return { ok: true };
    }
    if (res.plural === "persistentvolumeclaims") {
        if (S.volumes.some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "persistentvolumeclaims \"" + name + "\" already exists" };
        const capacity = obj.spec?.resources?.requests?.storage || "1Gi";
        const id = uid("vol");
        const scName = obj.spec?.storageClassName || S.storageClasses.find((s) => s.isDefault)?.name || "local-path";
        const sc = (S.storageClasses || []).find((s) => s.name === scName);
        S.volumes.push({
            id, name, ns, capacity: String(capacity), storageClass: scName,
            accessModes: obj.spec?.accessModes || ["ReadWriteOnce"], status: "Bound", volumeName: "pvc-" + id, createdAt: now(),
            provisioner: sc ? sc.provisioner : "rancher.io/local-path", reclaimPolicy: sc ? sc.reclaimPolicy : "Delete",
        });
        reconcileRook();
        save();
        return { ok: true };
    }
    if (res.plural === "gatewayclasses") {
        if ((S.gatewayClasses || []).some((c) => c.name === name))
            return { ok: false, status: 409, error: "gatewayclasses.gateway.networking.k8s.io \"" + name + "\" already exists" };
        S.gatewayClasses.push(normalizeGatewayClass({ ...obj, name, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileGateways(); save();
        return { ok: true };
    }
    if (res.plural === "gateways") {
        if ((S.gateways || []).some((g) => g.ns === ns && g.name === name))
            return { ok: false, status: 409, error: "gateways.gateway.networking.k8s.io \"" + name + "\" already exists" };
        if (!S.services && !Array.isArray(S.services)) return { ok: false, status: 500, error: "cluster state unavailable" };
        if (!obj.spec?.listeners?.length)
            return { ok: false, status: 422, error: "Gateway requires spec.listeners" };
        S.gateways.push(normalizeGateway({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileGateways(); save();
        return { ok: true };
    }
    if (res.plural === "httproutes" || res.plural === "grpcroutes") {
        const list = res.plural === "httproutes" ? S.httpRoutes : S.grpcRoutes;
        if ((list || []).some((r) => r.ns === ns && r.name === name))
            return { ok: false, status: 409, error: res.plural + ".gateway.networking.k8s.io \"" + name + "\" already exists" };
        const normalized = res.plural === "httproutes" ? normalizeHttpRoute({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }) : normalizeGrpcRoute({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations });
        if (!normalized.parentRefs.length)
            return { ok: false, status: 422, error: res.kind + " requires spec.parentRefs" };
        list.push(normalized);
        reconcileGateways(); reconcileFcmIngresses(); save();
        return { ok: true };
    }
    if (res.plural === "ciliumnetworkpolicies") {
        if ((S.ciliumNetworkPolicies || []).some((p) => p.ns === ns && p.name === name))
            return { ok: false, status: 409, error: "ciliumnetworkpolicies.cilium.io \"" + name + "\" already exists" };
        S.ciliumNetworkPolicies.push(normalizeCiliumNetworkPolicy({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        save();
        return { ok: true };
    }
    if (res.plural === "ciliumegressgatewaypolicies") {
        if ((S.ciliumEgressGatewayPolicies || []).some((p) => p.name === name))
            return { ok: false, status: 409, error: "ciliumegressgatewaypolicies.cilium.io \"" + name + "\" already exists" };
        S.ciliumEgressGatewayPolicies.push(normalizeEgressGatewayPolicy({ ...obj, name, labels: metaObj.labels, annotations: metaObj.annotations }));
        save();
        return { ok: true };
    }
    if (res.plural === "cephclusters") {
        if ((S.cephClusters || []).some((c) => c.ns === ns && c.name === name))
            return { ok: false, status: 409, error: "cephclusters.ceph.rook.io \"" + name + "\" already exists" };
        S.cephClusters.push(normalizeCephCluster({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileRook(); save();
        return { ok: true };
    }
    if (res.plural === "cephblockpools") {
        if ((S.cephBlockPools || []).some((p) => p.ns === ns && p.name === name))
            return { ok: false, status: 409, error: "cephblockpools.ceph.rook.io \"" + name + "\" already exists" };
        S.cephBlockPools.push(normalizeCephBlockPool({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileRook(); save();
        return { ok: true };
    }
    if (res.plural === "cephfilesystems") {
        if ((S.cephFilesystems || []).some((f) => f.ns === ns && f.name === name))
            return { ok: false, status: 409, error: "cephfilesystems.ceph.rook.io \"" + name + "\" already exists" };
        S.cephFilesystems.push(normalizeCephFilesystem({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileRook(); save();
        return { ok: true };
    }
    if (res.plural === "fcmingresses") {
        if ((S.fcmIngresses || []).some((i) => i.ns === ns && i.name === name))
            return { ok: false, status: 409, error: "fcmingresses.fcm.lenslite.io \"" + name + "\" already exists" };
        if (!obj.spec?.gatewayRef?.name || !obj.spec?.projectId)
            return { ok: false, status: 422, error: "FcmIngress requires spec.gatewayRef.name and spec.projectId" };
        S.fcmIngresses.push(normalizeFcmIngress({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        reconcileFcmIngresses(); save();
        return { ok: true };
    }
    const fluxCreate = {
        gitrepositories: [S.gitRepositories, normalizeGitRepository],
        ocirepositories: [S.ociRepositories, normalizeOciRepository],
        helmrepositories: [S.helmRepositories, normalizeHelmRepository],
        helmcharts: [S.helmCharts, normalizeHelmChart],
        kustomizations: [S.kustomizations, normalizeKustomization],
        helmreleases: [S.helmReleases, normalizeHelmRelease],
    }[res.plural];
    if (fluxCreate) {
        const [list, normalize] = fluxCreate;
        if ((list || []).some((x) => x.ns === ns && x.name === name))
            return { ok: false, status: 409, error: res.plural + "." + res.group + " \"" + name + "\" already exists" };
        if (!obj.spec || typeof obj.spec !== "object")
            return { ok: false, status: 422, error: res.kind + " requires spec" };
        list.push(normalize({ ...obj, name, ns, labels: metaObj.labels, annotations: metaObj.annotations }));
        save();
        return { ok: true };
    }
    return { ok: false, status: 405, error: "creating " + res.plural + " through the API is not supported" };
}
function imageIds() { return Object.keys(IMAGES); }
function deleteObject(res, ns, name, obj) {
    if (res.plural === "deployments") {
        const dep = S.deployments.find((d) => d.ns === ns && d.name === name);
        if (!dep)
            return { ok: false, status: 404, error: "deployments.apps \"" + name + "\" not found" };
        S.deployments = S.deployments.filter((d) => d !== dep);
        S.pods.filter((p) => p.depId === dep.id).forEach((p) => void removePod(p, "Deployment deleted through API"));
        /* Services are independent objects in Kubernetes: their selector simply
         * stops matching when the deployment's pods disappear, so keep them. */
        save();
        return { ok: true };
    }
    if (res.plural === "pods") {
        const pod = S.pods.find((p) => p.ns === ns && p.name === name);
        if (!pod)
            return { ok: false, status: 404, error: "pods \"" + name + "\" not found" };
        void removePod(pod, "Pod deleted through API");
        return { ok: true };
    }
    if (res.plural === "services") {
        const svc = S.services.find((s) => s.ns === ns && s.name === name);
        if (!svc)
            return { ok: false, status: 404, error: "services \"" + name + "\" not found" };
        S.services = S.services.filter((s) => s !== svc);
        save();
        return { ok: true };
    }
    if (res.plural === "namespaces") {
        if (!S.namespaces.includes(name))
            return { ok: false, status: 404, error: "namespaces \"" + name + "\" not found" };
        S.namespaces = S.namespaces.filter((n) => n !== name);
        save();
        return { ok: true };
    }
    if (res.plural === "storageclasses") {
        const sc = S.storageClasses.find((s) => s.name === name);
        if (!sc)
            return { ok: false, status: 404, error: "storageclasses.storage.k8s.io \"" + name + "\" not found" };
        if (S.volumes.some((v) => v.storageClass === name))
            return { ok: false, status: 403, error: "StorageClass " + name + " is in use" };
        S.storageClasses = S.storageClasses.filter((s) => s !== sc);
        save();
        return { ok: true };
    }
    if (res.plural === "gatewayclasses") {
        const c = (S.gatewayClasses || []).find((x) => x.name === name);
        if (!c) return { ok: false, status: 404, error: "gatewayclasses.gateway.networking.k8s.io \"" + name + "\" not found" };
        S.gatewayClasses = S.gatewayClasses.filter((x) => x !== c);
        reconcileGateways(); save();
        return { ok: true };
    }
    if (res.plural === "gateways") {
        const g = (S.gateways || []).find((x) => x.ns === ns && x.name === name);
        if (!g) return { ok: false, status: 404, error: "gateways.gateway.networking.k8s.io \"" + name + "\" not found" };
        S.gateways = S.gateways.filter((x) => x !== g);
        reconcileGateways(); reconcileFcmIngresses(); save();
        return { ok: true };
    }
    if (res.plural === "httproutes" || res.plural === "grpcroutes") {
        const list = res.plural === "httproutes" ? S.httpRoutes : S.grpcRoutes;
        const r = (list || []).find((x) => x.ns === ns && x.name === name);
        if (!r) return { ok: false, status: 404, error: res.plural + ".gateway.networking.k8s.io \"" + name + "\" not found" };
        if (res.plural === "httproutes") S.httpRoutes = S.httpRoutes.filter((x) => x !== r); else S.grpcRoutes = S.grpcRoutes.filter((x) => x !== r);
        reconcileGateways(); reconcileFcmIngresses(); save();
        return { ok: true };
    }
    if (res.plural === "ciliumnetworkpolicies") {
        const p = (S.ciliumNetworkPolicies || []).find((x) => x.ns === ns && x.name === name);
        if (!p) return { ok: false, status: 404, error: "ciliumnetworkpolicies.cilium.io \"" + name + "\" not found" };
        S.ciliumNetworkPolicies = S.ciliumNetworkPolicies.filter((x) => x !== p);
        save(); return { ok: true };
    }
    if (res.plural === "ciliumegressgatewaypolicies") {
        const p = (S.ciliumEgressGatewayPolicies || []).find((x) => x.name === name);
        if (!p) return { ok: false, status: 404, error: "ciliumegressgatewaypolicies.cilium.io \"" + name + "\" not found" };
        S.ciliumEgressGatewayPolicies = S.ciliumEgressGatewayPolicies.filter((x) => x !== p);
        save(); return { ok: true };
    }
    if (res.plural === "cephclusters" || res.plural === "cephblockpools" || res.plural === "cephfilesystems") {
        const listKey = res.plural === "cephclusters" ? "cephClusters" : res.plural === "cephblockpools" ? "cephBlockPools" : "cephFilesystems";
        const item = (S[listKey] || []).find((x) => x.ns === ns && x.name === name);
        if (!item) return { ok: false, status: 404, error: res.plural + ".ceph.rook.io \"" + name + "\" not found" };
        S[listKey] = S[listKey].filter((x) => x !== item);
        reconcileRook(); save();
        return { ok: true };
    }
    if (res.plural === "fcmingresses") {
        const ing = (S.fcmIngresses || []).find((x) => x.ns === ns && x.name === name);
        if (!ing) return { ok: false, status: 404, error: "fcmingresses.fcm.lenslite.io \"" + name + "\" not found" };
        S.fcmIngresses = S.fcmIngresses.filter((x) => x !== ing);
        reconcileFcmIngresses(); save();
        return { ok: true };
    }
    const fluxDeleteKeys = {
        gitrepositories: "gitRepositories", ocirepositories: "ociRepositories", helmrepositories: "helmRepositories",
        helmcharts: "helmCharts", kustomizations: "kustomizations", helmreleases: "helmReleases",
    };
    if (fluxDeleteKeys[res.plural]) {
        const key = fluxDeleteKeys[res.plural];
        const item = (S[key] || []).find((x) => x.ns === ns && x.name === name);
        if (!item) return { ok: false, status: 404, error: res.plural + "." + res.group + " \"" + name + "\" not found" };
        S[key] = S[key].filter((x) => x !== item);
        save();
        return { ok: true };
    }
    const kindMap = {
        configmaps: "configmap", secrets: "secret", serviceaccounts: "serviceaccount", clusterroles: "clusterrole", roles: "role",
        clusterrolebindings: "clusterrolebinding", rolebindings: "rolebinding", validatingwebhookconfigurations: "validatingwebhookconfiguration",
        mutatingwebhookconfigurations: "mutatingwebhookconfiguration", persistentvolumeclaims: "pvc",
    };
    if (res.plural === "certificates") {
        const cert = S.certificates.find((c) => c.ns === ns && c.name === name);
        if (!cert)
            return { ok: false, status: 404, error: "certificates.cert-manager.io \"" + name + "\" not found" };
        S.certificates = S.certificates.filter((c) => c !== cert);
        S.certificateRequests = S.certificateRequests.filter((r) => !(r.ns === ns && r.ownerName === cert.name));
        S.secrets = S.secrets.filter((sec) => !(sec.ns === ns && (sec.annotations || {})["cert-manager.io/certificate-name"] === cert.name && (sec.ownerReferences || []).some((o) => o.kind === "Certificate" && o.name === cert.name)));
        save();
        return { ok: true };
    }
    if (res.plural === "certificaterequests") {
        const req = S.certificateRequests.find((c) => c.ns === ns && c.name === name);
        if (!req)
            return { ok: false, status: 404, error: "certificaterequests.cert-manager.io \"" + name + "\" not found" };
        S.certificateRequests = S.certificateRequests.filter((c) => c !== req);
        save();
        return { ok: true };
    }
    if (res.plural === "issuers") {
        const issuer = S.issuers.find((c) => c.ns === ns && c.name === name);
        if (!issuer)
            return { ok: false, status: 404, error: "issuers.cert-manager.io \"" + name + "\" not found" };
        S.issuers = S.issuers.filter((c) => c !== issuer);
        save();
        return { ok: true };
    }
    if (res.plural === "clusterissuers") {
        const issuer = S.clusterIssuers.find((c) => c.name === name);
        if (!issuer)
            return { ok: false, status: 404, error: "clusterissuers.cert-manager.io \"" + name + "\" not found" };
        S.clusterIssuers = S.clusterIssuers.filter((c) => c !== issuer);
        save();
        return { ok: true };
    }
    if (res.plural === "persistentvolumeclaims") {
        const vol = S.volumes.find((v) => v.ns === ns && v.name === name);
        if (!vol)
            return { ok: false, status: 404, error: "persistentvolumeclaims \"" + name + "\" not found" };
        const sc = (S.storageClasses || []).find((x) => x.name === vol.storageClass);
        const retainRook = !!(sc && sc.rookManaged && sc.reclaimPolicy === "Retain");
        if (!retainRook)
            volRemoveAll(vol.ns, vol.name);
        S.volumes = S.volumes.filter((v) => v !== vol);
        logEvent("Warning", "Deleted", "persistentvolumeclaim/" + vol.name, retainRook
            ? "PVC removed; Rook CSI reclaimPolicy Retain kept the backing volume data in " + vol.ns
            : "Volume and its IndexedDB data were removed from " + vol.ns, vol.ns);
        save();
        return { ok: true };
    }
    const k = kindMap[res.plural];
    if (k && deleteAccessResource(k, ns, name))
        return { ok: true };
    return { ok: false, status: 404, error: res.plural + " \"" + name + "\" not found" };
}
/* ------------------------------------------------------------
   Server-side Table responses (meta.k8s.io/v1) for native kubectl
   ------------------------------------------------------------ */
function compactAge(isoStr) {
    const t = Date.parse(isoStr || "");
    if (!Number.isFinite(t))
        return "<unknown>";
    const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (sec < 60)
        return sec + "s";
    const min = Math.floor(sec / 60);
    if (min < 60)
        return min + "m";
    const hr = Math.floor(min / 60);
    if (hr < 24)
        return hr + "h";
    const d = Math.floor(hr / 24);
    return d + "d";
}
function wantsTable(accept) {
    if (!accept)
        return false;
    return /as=Table/i.test(accept) && /meta\.k8s\.io/i.test(accept);
}
function col(name, type = "string", priority = 0, format = "") {
    return { name, type, format, description: "", priority };
}
function tableRow(cells, object) {
    return object ? { cells, object } : { cells };
}
function buildTable(res, items, single, query, showNamespace = false) {
    const rows = [];
    let columns = [];
    const ageCell = (o) => compactAge(o?.metadata?.creationTimestamp);
    const metaName = (o) => o?.metadata?.name || "";
    if (res.plural === "pods") {
        columns = [col("Name"), col("Ready"), col("Status"), col("Restarts", "integer"), col("Age"), col("IP", "string", 1), col("Node", "string", 1), col("Nominated Node", "string", 1), col("Readiness Gates", "string", 1)];
        for (const p of items) {
            const cs = p.status?.containerStatuses || [];
            const total = Math.max(1, (p.spec?.containers || []).length || cs.length || 1);
            const ready = cs.filter((c) => c.ready).length;
            const waiting = cs.find((c) => c.state?.waiting)?.state?.waiting?.reason;
            const phase = p.status?.phase || "Unknown";
            const status = waiting && phase === "Pending" ? waiting : phase;
            const restarts = cs.reduce((a, c) => a + (c.restartCount || 0), 0);
            rows.push(tableRow([metaName(p), ready + "/" + total, status, String(restarts), ageCell(p), p.status?.podIP || "<none>", p.spec?.nodeName || "<none>", "<none>", "<none>"]));
        }
    }
    else if (res.plural === "deployments") {
        columns = [col("Name"), col("Ready"), col("Up-to-date", "integer"), col("Available", "integer"), col("Age"), col("Containers", "string", 1), col("Images", "string", 1), col("Selector", "string", 1)];
        for (const d of items) {
            const spec = d.spec || {};
            const st = d.status || {};
            const replicas = spec.replicas ?? 0;
            const ready = st.readyReplicas ?? 0;
            rows.push(tableRow([metaName(d), ready + "/" + replicas, String(st.replicas ?? 0), String(st.availableReplicas ?? 0), ageCell(d), (spec.template?.spec?.containers || []).map((c) => c.name).join(","), (spec.template?.spec?.containers || []).map((c) => c.image).join(","), Object.entries(spec.selector?.matchLabels || {}).map(([k, v]) => k + "=" + v).join(",")]));
        }
    }
    else if (res.plural === "replicasets") {
        columns = [col("Name"), col("Desired", "integer"), col("Current", "integer"), col("Ready", "integer"), col("Age")];
    }
    else if (res.plural === "services") {
        columns = [col("Name"), col("Type"), col("Cluster-IP"), col("External-IP"), col("Port(s)"), col("Age"), col("Selector", "string", 1)];
        for (const svc of items) {
            const sp = svc.spec || {};
            const ports = (sp.ports || []).map((p) => p.port + (p.targetPort && p.targetPort !== p.port ? ":" + p.targetPort : "") + "/" + (p.protocol || "TCP")).join(",");
            rows.push(tableRow([metaName(svc), sp.type || "ClusterIP", sp.clusterIP || "<none>", sp.externalIPs?.join(",") || "<none>", ports || "<none>", ageCell(svc), Object.entries(sp.selector || {}).map(([k, v]) => k + "=" + v).join(",")]));
        }
    }
    else if (res.plural === "endpoints") {
        columns = [col("Name"), col("Endpoints"), col("Age")];
        for (const ep of items) {
            const addrs = [];
            let ports = "";
            for (const sub of ep.subsets || []) {
                const portStr = (sub.ports || []).map((p) => p.port).join(",");
                if (portStr)
                    ports = portStr;
                for (const a of sub.addresses || [])
                    addrs.push(a.ip + (portStr ? ":" + portStr : ""));
            }
            rows.push(tableRow([metaName(ep), addrs.length ? addrs.join(",") : "<none>", ageCell(ep)]));
        }
    }
    else if (res.plural === "namespaces") {
        columns = [col("Name"), col("Status"), col("Age")];
        for (const n of items)
            rows.push(tableRow([metaName(n), n.status?.phase || "Active", ageCell(n)]));
    }
    else if (res.plural === "nodes") {
        columns = [col("Name"), col("Status"), col("Roles"), col("Age"), col("Version"), col("Internal-IP", "string", 1), col("External-IP", "string", 1), col("OS-Image", "string", 1), col("Kernel-Version", "string", 1), col("Container-Runtime", "string", 1)];
        for (const n of items) {
            const labels = n.metadata?.labels || {};
            const roles = Object.keys(labels).filter((k) => k.startsWith("node-role.kubernetes.io/")).map((k) => k.slice("node-role.kubernetes.io/".length)).filter(Boolean).join(",") || "<none>";
            const conds = n.status?.conditions || [];
            const ready = conds.find((c) => c.type === "Ready")?.status === "True";
            const addrs = n.status?.addresses || [];
            const internal = addrs.find((a) => a.type === "InternalIP")?.address || "<none>";
            const external = addrs.find((a) => a.type === "ExternalIP")?.address || "<none>";
            const ni = n.status?.nodeInfo || {};
            rows.push(tableRow([metaName(n), (n.spec?.unschedulable ? "Ready,SchedulingDisabled" : ready ? "Ready" : "NotReady"), roles, ageCell(n), ni.kubeletVersion || "v1.31.0-lenslite", internal, external, ni.osImage || "Vision", ni.kernelVersion || "wasi-preview1", ni.containerRuntimeVersion || "lenslite"]));
        }
    }
    else if (res.plural === "events") {
        columns = [col("Last Seen"), col("Type"), col("Reason"), col("Object"), col("Message")];
        for (const e of items) {
            rows.push(tableRow([ageCell({ metadata: { creationTimestamp: e.lastTimestamp || e.metadata?.creationTimestamp } }), e.type || "Normal", e.reason || "", (e.involvedObject?.kind?.toLowerCase() || "") + "/" + (e.involvedObject?.name || ""), e.message || ""]));
        }
    }
    else if (res.plural === "persistentvolumeclaims") {
        columns = [col("Name"), col("Status"), col("Volume"), col("Capacity"), col("Access Modes"), col("StorageClass"), col("Age")];
        for (const v of items)
            rows.push(tableRow([metaName(v), v.status?.phase || "Bound", metaName(v), v.status?.capacity?.storage || v.spec?.resources?.requests?.storage || "", (v.status?.accessModes || v.spec?.accessModes || []).join(","), v.spec?.storageClassName || "", ageCell(v)]));
    }
    else if (res.plural === "storageclasses") {
        columns = [col("Name"), col("Provisioner"), col("Reclaim Policy"), col("Volume Binding Mode"), col("Allow Volume Expansion"), col("Age")];
        for (const sc of items)
            rows.push(tableRow([metaName(sc), sc.provisioner || "", sc.reclaimPolicy || "", sc.volumeBindingMode || "", sc.allowVolumeExpansion ? "true" : "false", ageCell(sc)]));
    }
    else if (res.plural === "serviceaccounts") {
        columns = [col("Name"), col("Secrets", "integer"), col("Age")];
        for (const sa of items)
            rows.push(tableRow([metaName(sa), String((sa.secrets || []).length), ageCell(sa)]));
    }
    else if (res.plural === "secrets") {
        columns = [col("Name"), col("Type"), col("Data", "integer"), col("Age")];
        for (const sec of items)
            rows.push(tableRow([metaName(sec), sec.type || "Opaque", String(Object.keys(sec.data || {}).length), ageCell(sec)]));
    }
    else if (res.plural === "configmaps") {
        columns = [col("Name"), col("Data", "integer"), col("Age")];
        for (const cm of items)
            rows.push(tableRow([metaName(cm), String(Object.keys(cm.data || {}).length), ageCell(cm)]));
    }
    else if (res.plural === "roles" || res.plural === "clusterroles") {
        columns = [col("Name"), col("Created At"), col("Age")];
        for (const r of items)
            rows.push(tableRow([metaName(r), r.metadata?.creationTimestamp || "", ageCell(r)]));
    }
    else if (res.plural === "rolebindings" || res.plural === "clusterrolebindings") {
        columns = res.plural === "rolebindings" ? [col("Namespace"), col("Name"), col("Role"), col("Age"), col("Users"), col("Groups"), col("ServiceAccounts")] : [col("Name"), col("Role"), col("Age"), col("Users"), col("Groups"), col("ServiceAccounts")];
        for (const b of items) {
            const subs = b.subjects || [];
            const roleStr = (b.roleRef?.kind || "") + "/" + (b.roleRef?.name || "");
            const users = subs.filter((x) => x.kind === "User").map((x) => x.name).join(",") || "<none>";
            const groups = subs.filter((x) => x.kind === "Group").map((x) => x.name).join(",") || "<none>";
            const sas = subs.filter((x) => x.kind === "ServiceAccount").map((x) => (x.namespace || "default") + "/" + x.name).join(",") || "<none>";
            const base = [metaName(b), roleStr, ageCell(b), users, groups, sas];
            rows.push(tableRow(res.plural === "rolebindings" ? [b.metadata?.namespace || "", ...base] : base));
        }
    }
    else if (res.plural === "validatingwebhookconfigurations" || res.plural === "mutatingwebhookconfigurations") {
        columns = [col("Name"), col("Webhooks", "integer"), col("Age")];
        for (const w of items)
            rows.push(tableRow([metaName(w), String((w.webhooks || []).length), ageCell(w)]));
    }
    else if (res.plural === "certificates") {
        columns = [col("Name"), col("Ready"), col("Secret"), col("Issuer"), col("Kind"), col("Age")];
        for (const cert of items) {
            const conds = cert.status?.conditions || [];
            const ready = conds.find((c) => c.type === "Ready");
            const ref = cert.spec?.issuerRef || {};
            rows.push(tableRow([metaName(cert), ready ? ready.status : "Unknown", cert.spec?.secretName || "", ref.name || "", ref.kind || "Issuer", ageCell(cert)]));
        }
    }
    else if (res.plural === "certificaterequests") {
        columns = [col("Name"), col("Approved"), col("Denied"), col("Ready"), col("Age")];
        for (const req of items) {
            const conds = req.status?.conditions || [];
            const statusOf = (type) => {
                const c = conds.find((x) => x.type === type);
                return c ? c.status : (type === "Approved" || type === "Ready" ? "False" : "False");
            };
            rows.push(tableRow([metaName(req), statusOf("Approved"), statusOf("Denied"), statusOf("Ready"), ageCell(req)]));
        }
    }
    else if (res.plural === "issuers" || res.plural === "clusterissuers") {
        columns = [col("Name"), col("Ready"), col("Age")];
        for (const issuer of items) {
            const conds = issuer.status?.conditions || [];
            const ready = conds.find((c) => c.type === "Ready");
            rows.push(tableRow([metaName(issuer), ready ? ready.status : "Unknown", ageCell(issuer)]));
        }
    }
    else if (res.plural === "gatewayclasses") {
        columns = [col("Name"), col("Controller"), col("Accepted"), col("Age")];
        for (const c of items) {
            const accepted = (c.status?.conditions || []).find((x) => x.type === "Accepted");
            rows.push(tableRow([metaName(c), c.spec?.controllerName || "", accepted ? accepted.status : "Unknown", ageCell(c)]));
        }
    }
    else if (res.plural === "gateways") {
        columns = [col("Name"), col("Class"), col("Address"), col("Programmed"), col("Age")];
        for (const g of items) {
            const prog = (g.status?.conditions || []).find((x) => x.type === "Programmed");
            rows.push(tableRow([metaName(g), g.spec?.gatewayClassName || "", (g.status?.addresses || []).map((a) => a.value).join(","), prog ? prog.status : "Unknown", ageCell(g)]));
        }
    }
    else if (res.plural === "httproutes" || res.plural === "grpcroutes") {
        columns = [col("Name"), col("Hostnames"), col("Gateways"), col("Age")];
        for (const r of items) {
            const parents = (r.spec?.parentRefs || []).map((p) => (p.namespace ? p.namespace + "/" : "") + p.name).join(",");
            rows.push(tableRow([metaName(r), (r.spec?.hostnames || []).join(",") || "*", parents, ageCell(r)]));
        }
    }
    else if (res.plural === "ciliumnetworkpolicies") {
        columns = [col("Name"), col("Endpoint Selector"), col("Ingress"), col("Egress"), col("Age")];
        for (const p of items)
            rows.push(tableRow([metaName(p), Object.entries(p.spec?.endpointSelector?.matchLabels || {}).map(([k, v]) => k + "=" + v).join(",") || "*", String((p.spec?.ingress || []).length), String((p.spec?.egress || []).length), ageCell(p)]));
    }
    else if (res.plural === "ciliumegressgatewaypolicies") {
        columns = [col("Name"), col("Egress IP"), col("Destination CIDRs"), col("Age")];
        for (const p of items)
            rows.push(tableRow([metaName(p), p.spec?.egressGateway?.egressIP || "", (p.spec?.destinationCIDRs || []).join(","), ageCell(p)]));
    }
    else if (res.plural === "cephclusters") {
        columns = [col("Name"), col("Phase"), col("Health"), col("Mons"), col("Age")];
        for (const c of items)
            rows.push(tableRow([metaName(c), c.status?.phase || "Unknown", c.status?.ceph?.health || "UNKNOWN", String(c.status?.ceph?.details?.mon?.count ?? 0) + "/" + String(c.spec?.mon?.count ?? 0), ageCell(c)]));
    }
    else if (res.plural === "cephblockpools" || res.plural === "cephfilesystems") {
        columns = [col("Name"), col("Phase"), col("Age")];
        for (const p of items)
            rows.push(tableRow([metaName(p), p.status?.phase || "Unknown", ageCell(p)]));
    }
    else if (res.plural === "fcmingresses") {
        columns = [col("Name"), col("Project"), col("Gateway"), col("Ready"), col("Ingested"), col("Age")];
        for (const i of items) {
            const ready = (i.status?.conditions || []).find((c) => c.type === "Programmed");
            rows.push(tableRow([metaName(i), i.spec?.projectId || "", (i.spec?.gatewayRef?.namespace || i.ns) + "/" + (i.spec?.gatewayRef?.name || ""), ready ? ready.status : "Unknown", String(i.status?.ingested || 0), ageCell(i)]));
        }
    }
    else if (["gitrepositories", "ocirepositories", "helmrepositories", "helmcharts"].includes(res.plural)) {
        columns = [col("Name"), col("Revision"), col("Ready"), col("Age")];
        for (const i of items) {
            const c = (i.status?.conditions || []).find((x) => x.type === "Ready");
            rows.push(tableRow([metaName(i), i.status?.artifact?.revision || "", c ? c.status : "Unknown", ageCell(i)]));
        }
    }
    else if (res.plural === "kustomizations") {
        columns = [col("Name"), col("Path"), col("Revision"), col("Ready"), col("Age")];
        for (const i of items) {
            const c = (i.status?.conditions || []).find((x) => x.type === "Ready");
            rows.push(tableRow([metaName(i), i.spec?.path || "./", i.status?.lastAppliedRevision || "", c ? c.status : "Unknown", ageCell(i)]));
        }
    }
    else if (res.plural === "helmreleases") {
        columns = [col("Name"), col("Release"), col("Chart"), col("Ready"), col("Age")];
        for (const i of items) {
            const c = (i.status?.conditions || []).find((x) => x.type === "Ready");
            rows.push(tableRow([metaName(i), i.status?.releaseName || i.spec?.releaseName || i.metadata?.name || "", i.status?.lastRelease?.chart || i.spec?.chart?.spec?.chart || i.spec?.chartRef?.name || "", c ? c.status : "Unknown", ageCell(i)]));
        }
    }
    else {
        columns = [col("Name"), col("Age")];
        for (const o of items)
            rows.push(tableRow([metaName(o), ageCell(o)]));
    }
    if (showNamespace && res.namespaced) {
        /* kubectl's client-side Table decorator prepends the NAMESPACE column
         * itself for --all-namespaces and reads it from row.object.metadata.
         * Supplying Namespace both as a column and a cell produces duplicate
         * NAMESPACE columns, so attach a minimal object reference to each row. */
        rows.forEach((r, i) => {
            const meta = items[i]?.metadata || {};
            r.object = {
                apiVersion: res.group ? res.group + "/" + (res.group === "apps" || res.group === "rbac.authorization.k8s.io" || res.group === "storage.k8s.io" || res.group === "admissionregistration.k8s.io" || res.group === "cert-manager.io" ? "v1" : "v1") : "v1",
                kind: res.kind,
                metadata: { name: meta.name || "", namespace: meta.namespace || "", creationTimestamp: meta.creationTimestamp || "" },
            };
        });
    }
    return {
        kind: "Table",
        apiVersion: "meta.k8s.io/v1",
        metadata: { resourceVersion: String(now()) },
        columnDefinitions: columns,
        rows,
    };
}
function deepMerge(base, patch) {
    if (patch === null)
        return null;
    if (Array.isArray(patch)) {
        /* Strategic-merge style: lists of named objects (containers, env, ports,
         * subjects, webhooks…) merge by name instead of replacing each other. */
        const named = patch.length > 0 && patch.every((x) => x && typeof x === "object" && !Array.isArray(x) && typeof x.name === "string");
        if (named && Array.isArray(base)) {
            const out = base.map((x) => JSON.parse(JSON.stringify(x)));
            for (const item of patch) {
                const full = item;
                if (full.$patch === "delete") {
                    const idx = out.findIndex((x) => x && x.name === full.name);
                    if (idx >= 0)
                        out.splice(idx, 1);
                    continue;
                }
                const idx = out.findIndex((x) => x && typeof x === "object" && x.name === full.name);
                const clean = { ...full };
                delete clean.$patch;
                if (idx >= 0)
                    out[idx] = deepMerge(out[idx], clean);
                else
                    out.push(clean);
            }
            return out;
        }
        return JSON.parse(JSON.stringify(patch));
    }
    if (typeof patch !== "object")
        return patch;
    const out = base && typeof base === "object" && !Array.isArray(base) ? JSON.parse(JSON.stringify(base)) : {};
    for (const [k, v] of Object.entries(patch)) {
        if (v === null) {
            delete out[k];
            continue;
        }
        if (v && typeof v === "object" && !Array.isArray(v)) {
            if (k === "data" && out.data && typeof out.data === "object") {
                // Data maps in patches merge key-by-key; null deletes a key.
                const merged = { ...out.data };
                for (const [dk, dv] of Object.entries(v)) {
                    if (dv === null)
                        delete merged[dk];
                    else
                        merged[dk] = dv;
                }
                out.data = merged;
            }
            else
                out[k] = deepMerge(out[k], v);
        }
        else
            out[k] = v;
    }
    return out;
}
export async function kubeApi(req) {
    const method = String(req.method || "GET").toUpperCase();
    const rawUrl = String(req.path || "/");
    const [pathname, queryStr] = rawUrl.split("?");
    const query = new URLSearchParams(queryStr || "");
    const token = req.token || (req.authorization ? String(req.authorization).replace(/^Bearer\s+/i, "") : "");
    let seg = [];
    try {
        seg = pathname.split("/").filter(Boolean).map((x) => decodeURIComponent(x));
    }
    catch {
        seg = pathname.split("/").filter(Boolean);
    }
    if (pathname === "/version" || pathname === "/healthz" || pathname === "/livez" || pathname === "/readyz") {
        if (pathname === "/healthz" || pathname === "/livez" || pathname === "/readyz")
            return { status: 200, body: "ok", contentType: "text/plain; charset=utf-8" };
        return { status: 200, body: { major: "1", minor: "31", gitVersion: "v1.31.0-lenslite", gitCommit: "wasi-preview1", goVersion: "go1.23-lenslite", compiler: "browser-wasi", platform: "lenslite/local" } };
    }
    const verbsFor = (r) => ["get", "list", "watch", "create", "update", "patch", "delete"];
    const discoveryResources = (group, version) => {
        const out = [];
        for (const r of RESOURCES.filter((x) => x.group === group && x.version === version)) {
            out.push({
                name: r.plural,
                singularName: r.kind.toLowerCase(),
                namespaced: r.namespaced,
                kind: r.kind,
                verbs: verbsFor(r),
                ...(r.shortNames ? { shortNames: r.shortNames } : {}),
                ...(r.categories ? { categories: r.categories } : {}),
            });
            for (const sub of r.subresources || []) {
                out.push({ name: r.plural + "/" + sub.name, singularName: "", namespaced: r.namespaced, kind: sub.kind, verbs: sub.name === "log" ? ["get"] : ["get", "update", "patch"] });
            }
        }
        return out;
    };
    if (pathname === "/api") {
        return { status: 200, body: { kind: "APIVersions", versions: ["v1"], serverAddressByClientCIDRs: [] } };
    }
    if (pathname === "/api/v1") {
        return { status: 200, body: { kind: "APIResourceList", apiVersion: "v1", groupVersion: "v1", resources: discoveryResources("", "v1") } };
    }
    if (pathname === "/apis") {
        const groupVersions = new Map();
        for (const r of RESOURCES.filter((x) => x.group)) {
            if (!groupVersions.has(r.group)) groupVersions.set(r.group, []);
            if (!groupVersions.get(r.group).includes(r.version)) groupVersions.get(r.group).push(r.version);
        }
        groupVersions.set("authorization.k8s.io", ["v1"]);
        return {
            status: 200,
            body: {
                kind: "APIGroupList", apiVersion: "v1",
                groups: Array.from(groupVersions.entries()).map(([g, versions]) => ({
                    name: g,
                    versions: versions.map((v) => ({ groupVersion: g + "/" + v, version: v })),
                    preferredVersion: { groupVersion: g + "/" + versions[0], version: versions[0] },
                })),
            },
        };
    }
    if (seg[0] === "apis" && seg.length === 2) {
        const g = seg[1];
        const gvList = Array.from(new Set(RESOURCES.filter((r) => r.group === g).map((r) => r.version)));
        if (g === "authorization.k8s.io" && !gvList.length) gvList.push("v1");
        if (!gvList.length)
            return { status: 404, body: statusBody(404, "NotFound", "the server could not find the requested resource") };
        return { status: 200, body: { kind: "APIGroup", apiVersion: "v1", name: g, versions: gvList.map((v) => ({ groupVersion: g + "/" + v, version: v })), preferredVersion: { groupVersion: g + "/" + gvList[0], version: gvList[0] } } };
    }
    if (seg[0] === "apis" && seg.length === 3) {
        const g = seg[1];
        const v = seg[2];
        if (g === "authorization.k8s.io" && v === "v1") {
            return {
                status: 200,
                body: {
                    kind: "APIResourceList", apiVersion: "v1", groupVersion: "authorization.k8s.io/v1",
                    resources: [
                        { name: "selfsubjectaccessreviews", singularName: "selfsubjectaccessreview", namespaced: false, kind: "SelfSubjectAccessReview", verbs: ["create"] },
                        { name: "subjectaccessreviews", singularName: "subjectaccessreview", namespaced: false, kind: "SubjectAccessReview", verbs: ["create"] },
                    ],
                },
            };
        }
        if (RESOURCES.some((r) => r.group === g && r.version === v)) {
            return { status: 200, body: { kind: "APIResourceList", apiVersion: "v1", groupVersion: g + "/" + v, resources: discoveryResources(g, v) } };
        }
        return { status: 404, body: statusBody(404, "NotFound", "the server could not find the requested resource") };
    }
    if (pathname === "/openapi/v3" || pathname.startsWith("/openapi/v3/")) {
        const openUser = userForToken(token);
        if (!openUser)
            return { status: 401, body: statusBody(401, "Unauthorized", "Unauthorized — provide a valid ServiceAccount bearer token") };
        const gvs = Array.from(new Set(RESOURCES.map((r) => (r.group ? "apis/" + r.group + "/" + r.version : "api/" + r.version))));
        if (!gvs.includes("apis/authorization.k8s.io/v1"))
            gvs.push("apis/authorization.k8s.io/v1");
        gvs.push("apis/autoscaling/v1");
        if (pathname === "/openapi/v3") {
            const paths = {};
            for (const gv of gvs)
                paths[gv] = { serverRelativeURL: "/openapi/v3/" + gv };
            return { status: 200, body: { paths } };
        }
        const gv = seg.slice(2).join("/");
        if (!gvs.includes(gv))
            return { status: 404, body: statusBody(404, "NotFound", "the server could not find the requested resource") };
        const group = seg[2] === "apis" ? seg[3] : "";
        const version = seg[2] === "apis" ? seg[4] : seg[3];
        const schemas = {};
        const add = (pkg, kind, g, v, extra = {}) => {
            const name = pkg + "." + kind;
            if (schemas[name])
                return;
            schemas[name] = {
                type: "object",
                "x-kubernetes-preserve-unknown-fields": true,
                "x-kubernetes-group-version-kind": [{ group: g, kind, version: v }],
                ...extra,
            };
        };
        const pkgFor = (g) => g === "" ? "io.k8s.api.core.v1" : g === "apps" ? "io.k8s.api.apps.v1" : g === "rbac.authorization.k8s.io" ? "io.k8s.api.rbac.v1" : g === "storage.k8s.io" ? "io.k8s.api.storage.v1" : g === "admissionregistration.k8s.io" ? "io.k8s.api.admissionregistration.v1" : g === "authorization.k8s.io" ? "io.k8s.api.authorization.v1" : g === "cert-manager.io" ? "io.cert-manager.v1" : g === "gateway.networking.k8s.io" ? "io.k8s.sigs.gateway-api.v1" : g === "cilium.io" ? "io.cilium.v2" : g === "ceph.rook.io" ? "io.rook.ceph.v1" : g === "fcm.lenslite.io" ? "io.lenslite.fcm.v1" : g === "source.toolkit.fluxcd.io" ? "io.fluxcd.toolkit.source.v1" : g === "kustomize.toolkit.fluxcd.io" ? "io.fluxcd.toolkit.kustomize.v1" : g === "helm.toolkit.fluxcd.io" ? "io.fluxcd.toolkit.helm.v2" : "io.k8s.api.autoscaling.v1";
        for (const r of RESOURCES) {
            if (r.group === group && r.version === version)
                add(pkgFor(r.group), r.kind, r.group, r.version);
        }
        if (gv === "apis/authorization.k8s.io/v1") {
            add("io.k8s.api.authorization.v1", "SelfSubjectAccessReview", "authorization.k8s.io", "v1");
            add("io.k8s.api.authorization.v1", "SubjectAccessReview", "authorization.k8s.io", "v1");
        }
        if (gv === "apis/autoscaling/v1")
            add("io.k8s.api.autoscaling.v1", "Scale", "autoscaling", "v1");
        return { status: 200, body: { openapi: "3.0.0", info: { title: "Kubernetes", version: "v1.31.0-lenslite" }, paths: {}, components: { schemas } } };
    }
    // Parse resource path.
    let group = "";
    let version = "v1";
    let rest = [];
    if (seg[0] === "api" && seg[1] === "v1") {
        group = "";
        version = "v1";
        rest = seg.slice(2);
    }
    else if (seg[0] === "apis" && seg.length >= 4) {
        group = seg[1];
        version = seg[2];
        rest = seg.slice(3);
    }
    else {
        return { status: 404, body: statusBody(404, "NotFound", "the server could not find the requested resource") };
    }
    let ns = null;
    if (rest[0] === "namespaces" && rest.length >= 3) {
        ns = rest[1];
        rest = rest.slice(2);
    }
    else if (rest[0] === "namespaces" && rest.length === 2) {
        // /api/v1/namespaces/{name}
        ns = null;
    }
    let pluralRaw = rest[0] || "";
    let name = rest[1];
    let subresource = rest[2];
    const resourceKey = query.get("resource") || "";
    if (pluralRaw === "" && resourceKey)
        pluralRaw = resourceKey;
    const plural = PLURAL_ALIASES[pluralRaw] || pluralRaw;
    const res = RESOURCES.find((r) => r.group === group && r.plural === plural);
    const uidReq = "api-" + uid("req");
    const opMap = { GET: name ? "get" : "list", HEAD: name ? "get" : "list", POST: "create", PUT: "update", PATCH: "patch", DELETE: "delete" };
    let verb = opMap[method] || "get";
    if (query.get("watch") === "true" || query.get("watch") === "1")
        verb = "watch";
    const operation = method === "POST" ? "CREATE" : method === "PUT" || method === "PATCH" ? "UPDATE" : "DELETE";
    const user = userForToken(token);
    const audit = (status, extra = {}) => {
        if (req._watchPoll)
            return;
        const entry = {
            id: uidReq, ts: now(), method, path: pathname + (queryStr ? "?" + queryStr : ""), verb,
            resource: plural || "?", group, namespace: ns || "", name: name || "",
            user: user ? user.username : "anonymous", status, ...extra,
        };
        S.apiAudit = JSON.parse(JSON.stringify([entry, ...(S.apiAudit || [])].slice(0, 100)));
        save();
    };
    if (!user) {
        audit(401, { allowed: false, reason: "Unauthorized" });
        return { status: 401, body: statusBody(401, "Unauthorized", "Unauthorized — provide a valid ServiceAccount bearer token") };
    }
    const authzKind = pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" ? "self"
        : pathname === "/apis/authorization.k8s.io/v1/subjectaccessreviews" ? "subject" : null;
    if (authzKind) {
        if (method !== "POST" || !req.body || typeof req.body !== "object") {
            audit(405, { allowed: false, reason: "MethodNotAllowed" });
            return { status: 405, body: statusBody(405, "MethodNotAllowed", "create a " + (authzKind === "self" ? "SelfSubjectAccessReview" : "SubjectAccessReview") + " via POST") };
        }
        const spec = req.body.spec || {};
        let target = user;
        if (authzKind === "subject" && spec.user) {
            const uname = String(spec.user);
            if (uname.startsWith("system:serviceaccount:")) {
                const parts = uname.split(":");
                const saNs = parts[2] || "default";
                const saName = parts[3] || "";
                const sa = S.serviceAccounts.find((x) => x.ns === saNs && x.name === saName);
                target = { username: uname, uid: sa ? sa.id : "unknown", groups: ["system:serviceaccounts", "system:serviceaccounts:" + saNs, "system:authenticated"], serviceAccount: { name: saName, ns: saNs } };
            }
            else {
                target = { username: uname, uid: "subject", groups: Array.isArray(spec.groups) ? spec.groups.map(String) : ["system:authenticated"] };
            }
        }
        let allowed = false;
        let reason = "RBAC: denied";
        let verbStr = "get";
        let resourceStr = "nonResource";
        let groupStr = "";
        let nsStr = "";
        let nameStr = "";
        if (spec.resourceAttributes) {
            const ra = spec.resourceAttributes;
            verbStr = String(ra.verb || "get");
            resourceStr = String(ra.resource || "") + (ra.subresource ? "/" + ra.subresource : "");
            groupStr = String(ra.group || "");
            nsStr = String(ra.namespace || "");
            nameStr = String(ra.name || "");
            const pluralName = PLURAL_ALIASES[resourceStr] || resourceStr;
            const r = rbacAllows(target, verbStr, groupStr, pluralName, nsStr || null, nameStr || undefined);
            allowed = r.allowed;
            if (r.via)
                reason = r.via;
        }
        else if (spec.nonResourceAttributes) {
            const nra = spec.nonResourceAttributes;
            verbStr = String(nra.verb || "get");
            const npath = String(nra.path || "/");
            resourceStr = npath;
            const check = (rules) => {
                for (const r of rules || []) {
                    if (!(r.verbs || []).some((v) => v === "*" || v === verbStr))
                        continue;
                    for (const u of r.nonResourceURLs || []) {
                        if (u === "*" || u === npath || (String(u).endsWith("*") && npath.startsWith(String(u).slice(0, -1))))
                            return "rule";
                    }
                }
                return null;
            };
            if (target.groups.includes("system:masters")) {
                allowed = true;
                reason = "system:masters";
            }
            else {
                const roleRulesFor = (ref, bns) => {
                    if (!ref)
                        return null;
                    if (ref.kind === "ClusterRole") {
                        const cr = S.clusterRoles.find((x) => x.name === ref.name);
                        return cr ? cr.rules : null;
                    }
                    if (ref.kind === "Role" && bns) {
                        const rr = S.roles.find((x) => x.ns === bns && x.name === ref.name);
                        return rr ? rr.rules : null;
                    }
                    return null;
                };
                for (const crb of S.clusterRoleBindings) {
                    if (!(crb.subjects || []).some((s) => subjectMatches(s, target)))
                        continue;
                    if (check(roleRulesFor(crb.roleRef, null))) {
                        allowed = true;
                        reason = "ClusterRoleBinding/" + crb.name;
                        break;
                    }
                }
                if (!allowed && nsStr) {
                    for (const rb of S.roleBindings) {
                        if (rb.ns !== nsStr)
                            continue;
                        if (!(rb.subjects || []).some((s) => subjectMatches(s, target)))
                            continue;
                        if (check(roleRulesFor(rb.roleRef, rb.ns))) {
                            allowed = true;
                            reason = "RoleBinding/" + rb.ns + "/" + rb.name;
                            break;
                        }
                    }
                }
            }
        }
        const reviewStatus = allowed ? { allowed: true, reason } : { allowed: false, reason };
        S.apiAudit = JSON.parse(JSON.stringify([{
                id: uidReq, ts: now(), method, path: pathname, verb: verbStr, resource: resourceStr, group: groupStr,
                namespace: nsStr, name: nameStr, user: user.username, status: 201, allowed, detail: (allowed ? "allowed by " + reason : "denied by RBAC") + " · subject " + target.username,
            }, ...(S.apiAudit || [])].slice(0, 100)));
        save();
        return { status: 201, body: { apiVersion: "authorization.k8s.io/v1", kind: req.body.kind || (authzKind === "self" ? "SelfSubjectAccessReview" : "SubjectAccessReview"), metadata: { creationTimestamp: new Date().toISOString() }, spec, status: reviewStatus } };
    }
    if (!res) {
        audit(404, { allowed: false, reason: "NotFound" });
        return { status: 404, body: statusBody(404, "NotFound", 'the server could not find the requested resource "' + pluralRaw + '"') };
    }
    if (res.namespaced && !ns && name === undefined && method !== "POST") {
        // /api/v1/pods (all namespaces) is allowed for list; item without namespace is invalid
    }
    if (res.namespaced && method === "POST" && !ns) {
        const bodyNs = req.body && req.body.metadata && req.body.metadata.namespace;
        if (bodyNs && S.namespaces.includes(bodyNs))
            ns = bodyNs;
        else
            ns = "default";
    }
    if (subresource === "status" && name) {
        // treat status update as get/update of the object
    }
    const rbac = rbacAllows(user, verb, group, plural, res.namespaced ? ns || null : null, name);
    if (!rbac.allowed) {
        audit(403, { allowed: false, reason: "Forbidden" });
        return { status: 403, body: statusBody(403, "Forbidden", plural + "." + group + ' "' + (name || "") + '" is forbidden: User "' + user.username + '" cannot ' + verb + " resource \"" + plural + '" in API group "' + group + '"' + (ns ? ' in the namespace "' + ns + '"' : "")) };
    }
    for (const op of ["mutating", "validating"]) {
        // no-op placeholder to keep operation logic readable
        void op;
    }
    const done = (status, body, extra = {}) => {
        audit(status, { allowed: true, via: rbac.via, ...extra });
        return { status, body };
    };
    if (res.plural === "deployments" && name && subresource === "scale") {
        const dep = S.deployments.find((d) => d.ns === (ns || "default") && d.name === name);
        if (!dep)
            return done(404, statusBody(404, "NotFound", 'deployments.apps "' + name + '" not found'));
        const running = S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating").length;
        const scaleObj = {
            kind: "Scale", apiVersion: "autoscaling/v1",
            metadata: { name: dep.name, namespace: dep.ns, uid: dep.id, resourceVersion: String(dep.createdAt || 1), creationTimestamp: iso(dep.createdAt) },
            spec: { replicas: dep.replicas }, status: { replicas: running, selector: "app=" + dep.name },
        };
        if (method === "GET" || method === "HEAD")
            return done(200, scaleObj);
        if (method === "PUT" || method === "PATCH") {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const reps = body.spec && body.spec.replicas != null ? parseInt(body.spec.replicas, 10) : NaN;
            if (!Number.isFinite(reps) || reps < 0)
                return done(400, statusBody(400, "BadRequest", "spec.replicas must be a non-negative integer"));
            dep.replicas = reps;
            logEvent("Normal", "ScalingReplicaSet", "deployment/" + dep.name, "Scaled deployment " + dep.name + " to " + reps, dep.ns);
            save();
            void Controller.reconcile();
            scaleObj.spec.replicas = reps;
            return done(200, scaleObj);
        }
        return done(405, statusBody(405, "MethodNotAllowed", "method not allowed on deployments/scale"));
    }
    if (res.plural === "pods" && name && subresource === "log") {
        if (method !== "GET" && method !== "HEAD")
            return done(405, statusBody(405, "MethodNotAllowed", "method not allowed on pods/log"));
        const pod = S.pods.find((p) => p.ns === (ns || "default") && p.name === name);
        if (!pod)
            return done(404, statusBody(404, "NotFound", 'pods "' + name + '" not found'));
        let lines = Array.isArray(pod.logs) ? pod.logs.slice() : [];
        const tailRaw = query.get("tailLines");
        if (tailRaw && /^\d+$/.test(tailRaw))
            lines = lines.slice(-parseInt(tailRaw, 10));
        const text = lines.length ? lines.join("\n") + "\n" : "";
        audit(200, { allowed: true, via: rbac.via });
        return { status: 200, body: text, contentType: "text/plain; charset=utf-8" };
    }
    const tableMode = wantsTable(req.accept);
    if (verb === "get" || verb === "list" || verb === "watch") {
        if (name && verb !== "watch") {
            const items = listObjects(res, res.namespaced ? ns || "default" : null);
            const item = items.find((o) => o.metadata.name === name);
            if (!item)
                return done(404, statusBody(404, "NotFound", plural + '.' + group + ' "' + name + '" not found'));
            if (tableMode)
                return done(200, buildTable(res, [item], true, query, false));
            return done(200, item);
        }
        let items = listObjects(res, res.namespaced ? ns || "default" : null);
        const labelSel = query.get("labelSelector");
        if (labelSel) {
            const parts = labelSel.split(",").map((s) => s.split("="));
            items = items.filter((o) => parts.every(([k, v]) => o.metadata.labels && o.metadata.labels[k] === v));
        }
        const fieldSel = query.get("fieldSelector");
        if (fieldSel) {
            const checks = fieldSel.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
                const i = x.indexOf("=");
                if (i < 0)
                    return null;
                const k = x.slice(0, i).replace(/^=+/, "");
                const op = x.slice(0, i).endsWith("!=") ? "!=" : "=";
                return { key: op === "!=" ? x.slice(0, i - 1) : k, val: x.slice(i + 1), op };
            }).filter(Boolean);
            if (checks.length) {
                items = items.filter((o) => checks.every((c) => {
                    let actual;
                    if (c.key === "metadata.name")
                        actual = o.metadata?.name;
                    else if (c.key === "metadata.namespace")
                        actual = o.metadata?.namespace;
                    else if (c.key === "spec.nodeName")
                        actual = o.spec?.nodeName;
                    else if (c.key === "involvedObject.name")
                        actual = o.involvedObject?.name;
                    else if (c.key === "involvedObject.kind")
                        actual = o.involvedObject?.kind;
                    else if (c.key === "involvedObject.namespace")
                        actual = o.metadata?.namespace;
                    else if (c.key === "type")
                        actual = o.type;
                    else if (c.key === "reason")
                        actual = o.reason;
                    else if (c.key === "status.phase")
                        actual = o.status?.phase;
                    return c.op === "!=" ? String(actual ?? "") !== c.val : String(actual ?? "") === c.val;
                }));
            }
        }
        if (name)
            items = items.filter((o) => o.metadata?.name === name);
        if (verb === "watch") {
            /* Minimal watch stream: newline-delimited metav1.WatchEvent JSON. For
             * watchlist requests (sendInitialEvents=true) emit current objects as
             * ADDED followed by the initial-events-end BOOKMARK; for subsequent
             * watch requests emit the current state as MODIFIED so kubectl rollout
             * status / get -w observe progress while keeping the bridge stateless. */
            const apiVersion = group ? group + "/" + version : version;
            const rv = String(now());
            const sendInitial = query.get("sendInitialEvents") === "true";
            const events = [];
            for (const o of items)
                events.push(JSON.stringify({ type: sendInitial ? "ADDED" : "MODIFIED", object: o }));
            events.push(JSON.stringify({
                type: "BOOKMARK",
                object: { kind: res.kind, apiVersion, metadata: { resourceVersion: rv, ...(sendInitial ? { annotations: { "k8s.io/initial-events-end": "true" } } : {}) } },
            }));
            audit(200, { allowed: true, via: rbac.via });
            return { status: 200, body: events.join("\n") + "\n", contentType: "application/json" };
        }
        if (tableMode)
            return done(200, buildTable(res, items, false, query, res.namespaced && !ns));
        return done(200, { apiVersion: group ? group + "/" + version : version, kind: listKind(res), metadata: { resourceVersion: String(now()) }, items });
    }
    if (method === "DELETE") {
        const target = name || (req.body && req.body.metadata && req.body.metadata.name);
        if (!target)
            return done(400, statusBody(400, "BadRequest", "resource name is required for delete"));
        let bodyObj = null;
        if (req.body && typeof req.body === "object") {
            if (req.body.object)
                bodyObj = req.body.object;
            else if (req.body.kind && !["DeleteOptions", "Status"].includes(req.body.kind))
                bodyObj = req.body;
        }
        if (!bodyObj)
            bodyObj = listObjects(res, res.namespaced ? ns || "default" : null).find((o) => o.metadata.name === target) || {};
        if (res.plural !== "pods" && res.plural !== "events") {
            const adm = await callAdmission("validating", bodyObj, group, version, plural, res.kind, "DELETE", res.namespaced ? ns || "default" : null, target, user, uidReq);
            if (!adm.allowed)
                return done(400, statusBody(400, "Forbidden", adm.error || "admission denied", { causes: adm.called }), { webhooks: adm.called });
        }
        const r = deleteObject(res, res.namespaced ? ns || "default" : null, target);
        if (!r.ok)
            return done(r.status || 404, statusBody(r.status || 404, r.status === 404 ? "NotFound" : "BadRequest", r.error || "delete failed"));
        return done(200, { kind: "Status", apiVersion: "v1", metadata: {}, status: "Success", details: { name: target, group, kind: res.kind, uid: "" } });
    }
    // POST / PUT / PATCH (create or upsert)
    let rawBody = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? JSON.parse(JSON.stringify(req.body)) : null;
    if (!rawBody)
        return done(400, statusBody(400, "BadRequest", "request body is required"));
    const existedForNs = rawBody.metadata && rawBody.metadata.namespace;
    let rawObjNs = res.namespaced ? (method === "POST" ? ns || existedForNs || "default" : ns || existedForNs || "default") : null;
    let rawObjName = name || (rawBody.metadata && rawBody.metadata.name);
    if (!rawObjName)
        return done(400, statusBody(400, "Invalid", "metadata.name is required"));
    if (res.namespaced && rawObjNs && !S.namespaces.includes(rawObjNs))
        return done(404, statusBody(404, "NotFound", 'namespaces "' + rawObjNs + '" not found'));
    const existsNow = (res.namespaced ? rawObjNs : null) !== undefined && listObjects(res, res.namespaced ? rawObjNs || "default" : null).some((o) => o.metadata.name === rawObjName);
    if (existsNow && method === "PATCH") {
        const current = listObjects(res, res.namespaced ? rawObjNs || "default" : null).find((o) => o.metadata.name === rawObjName);
        if (current)
            rawBody = deepMerge(current, rawBody);
        if (!rawBody.metadata)
            rawBody.metadata = {};
        if (!rawBody.metadata.name)
            rawBody.metadata.name = rawObjName;
        if (res.namespaced && !rawBody.metadata.namespace)
            rawBody.metadata.namespace = rawObjNs || "default";
    }
    const objNs = res.namespaced ? ns || (rawBody.metadata && rawBody.metadata.namespace) || "default" : null;
    const objName = name || (rawBody.metadata && rawBody.metadata.name);
    if (!objName)
        return done(400, statusBody(400, "Invalid", "metadata.name is required"));
    if (res.namespaced && objNs && !S.namespaces.includes(objNs))
        return done(404, statusBody(404, "NotFound", 'namespaces "' + objNs + '" not found'));
    if (res.namespaced && !ns)
        ns = objNs;
    // Run mutating then validating admission webhooks.
    const mut = await callAdmission("mutating", rawBody, group, version, plural, res.kind, operation, objNs, objName, user, uidReq);
    if (!mut.allowed)
        return done(400, statusBody(400, "Forbidden", mut.error || "mutating admission denied", { causes: mut.called }), { webhooks: mut.called, allowed: false });
    const val = await callAdmission("validating", mut.object, group, version, plural, res.kind, operation, objNs, objName, user, uidReq);
    if (!val.allowed)
        return done(400, statusBody(400, "Forbidden", val.error || "validating admission denied", { causes: val.called }), { webhooks: [...mut.called, ...val.called], allowed: false });
    const object = val.object;
    const exists = listObjects(res, res.namespaced ? ns || "default" : null).some((o) => o.metadata.name === objName);
    if (exists && method === "POST") {
        return done(409, statusBody(409, "AlreadyExists", plural + "." + group + ' "' + objName + '" already exists'), { webhooks: [...mut.called, ...val.called] });
    }
    if (exists) {
        // update in place for mutable kinds
        const update = (list, match, fn) => {
            const x = list.find(match);
            if (x) {
                fn(x);
                save();
            }
        };
        const mergeMeta = (x) => {
            const om = object.metadata || {};
            if (om.labels && typeof om.labels === "object")
                x.labels = { ...(x.labels || {}), ...om.labels };
            if (om.annotations && typeof om.annotations === "object")
                x.annotations = { ...(x.annotations || {}), ...om.annotations };
            if (x.labels && Object.keys(x.labels).length === 0)
                delete x.labels;
        };
        if (res.plural === "configmaps")
            update(S.configMaps, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); x.data = Object.fromEntries(Object.entries(object.data || {}).map(([k, v]) => [k, String(v)])); });
        else if (res.plural === "deployments") {
            const spec = object.spec || {};
            const existingDep = S.deployments.find((x) => x.ns === ns && x.name === objName);
            const prevTemplate = existingDep ? JSON.stringify(k8sDeployment(existingDep).spec.template) : "";
            const prevReplicas = existingDep ? existingDep.replicas : null;
            let nextTemplate = "";
            const patchedContainer = ((spec.template || {}).spec?.containers || [])[0] || {};
            let nextImage = null;
            if (existingDep && patchedContainer && patchedContainer.image != null) {
                const rawImage = String(patchedContainer.image);
                const imageName = rawImage.split("/").pop().split(":")[0];
                if (!imageIds().includes(imageName)) {
                    return done(422, statusBody(422, "Invalid", 'unsupported container image "' + rawImage + '" — Vision image catalog: ' + imageIds().join(", ")), { webhooks: [...mut.called, ...val.called] });
                }
                nextImage = imageName;
            }
            update(S.deployments, (x) => x.ns === ns && x.name === objName, (x) => {
                mergeMeta(x);
                if (spec.replicas != null)
                    x.replicas = Math.max(0, parseInt(spec.replicas, 10) || 0);
                if (nextImage)
                    x.image = nextImage;
                const container = ((spec.template || {}).spec?.containers || [])[0];
                if (container) {
                    if (container.env) {
                        const env = {};
                        (container.env || []).forEach((e) => { if (e && e.name)
                            env[e.name] = String(e.value ?? ""); });
                        x.env = env;
                    }
                    if (container.ports && container.ports[0] && container.ports[0].containerPort)
                        x.port = clamp(parseInt(container.ports[0].containerPort, 10) || x.port, 0, 65535);
                }
                if (spec.template && spec.template.metadata && spec.template.metadata.annotations) {
                    x.templateAnnotations = { ...spec.template.metadata.annotations };
                }
                nextTemplate = JSON.stringify(k8sDeployment(x).spec.template);
                const templateChanged = nextTemplate !== prevTemplate;
                const replicasChanged = prevReplicas != null && x.replicas !== prevReplicas;
                if (templateChanged || replicasChanged)
                    x.generation = (x.generation || 1) + 1;
            });
            const depRef = S.deployments.find((x) => x.ns === ns && x.name === objName);
            if (depRef) {
                /* A changed pod template (image, env, ports or the kubectl rollout
                 * restart annotation) rolls the deployment's pods. */
                const templateChanged = nextTemplate !== prevTemplate;
                if (templateChanged)
                    S.pods.filter((p) => p.depId === depRef.id && p.status !== "Terminating").forEach((p) => void restartPod(p, depRef));
                void Controller.reconcile();
            }
        }
        else if (res.plural === "secrets")
            update(S.secrets, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); if (object.data)
                x.data = { ...object.data }; x.type = object.type || x.type; });
        else if (res.plural === "serviceaccounts")
            update(S.serviceAccounts, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); });
        else if (res.plural === "services")
            update(S.services, (x) => x.ns === ns && x.name === objName, (x) => {
                mergeMeta(x);
                const spec = object.spec || {};
                const p0 = (spec.ports || [])[0];
                if (p0 && p0.port)
                    x.port = clamp(parseInt(p0.port, 10) || x.port, 1, 65535);
                if (p0 && p0.targetPort)
                    x.targetPort = clamp(parseInt(p0.targetPort, 10) || x.targetPort, 1, 65535);
                if (spec.type)
                    x.type = spec.type;
            });
        else if (res.plural === "roles")
            update(S.roles, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); if (Array.isArray(object.rules))
                x.rules = normalizeRules(object.rules); });
        else if (res.plural === "clusterroles")
            update(S.clusterRoles, (x) => x.name === objName, (x) => { mergeMeta(x); if (Array.isArray(object.rules))
                x.rules = normalizeRules(object.rules); });
        else if (res.plural === "rolebindings")
            update(S.roleBindings, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); if (object.roleRef)
                x.roleRef = object.roleRef; if (Array.isArray(object.subjects))
                x.subjects = normalizeSubjects(object.subjects); });
        else if (res.plural === "clusterrolebindings")
            update(S.clusterRoleBindings, (x) => x.name === objName, (x) => { if (object.roleRef)
                x.roleRef = object.roleRef; if (Array.isArray(object.subjects))
                x.subjects = normalizeSubjects(object.subjects); });
        else if (res.plural === "validatingwebhookconfigurations" || res.plural === "mutatingwebhookconfigurations")
            update(res.plural === "validatingwebhookconfigurations" ? S.validatingWebhooks : S.mutatingWebhooks, (x) => x.name === objName, (x) => { if (Array.isArray(object.webhooks))
                x.webhooks = object.webhooks; });
        else if (res.plural === "certificates") {
            const nextSpec = JSON.parse(JSON.stringify(object.spec || {}));
            try {
                normalizeCertificateSpec(nextSpec, objName, ns);
            }
            catch (e) {
                return done(422, statusBody(422, "Invalid", e && e.message ? e.message : String(e)), { webhooks: [...mut.called, ...val.called] });
            }
            update(S.certificates, (x) => x.ns === ns && x.name === objName, (x) => {
                mergeMeta(x);
                if (JSON.stringify(x.spec || {}) !== JSON.stringify(nextSpec)) {
                    x.spec = nextSpec;
                    x.generation = (x.generation || 1) + 1;
                }
            });
        }
        else if (res.plural === "certificaterequests")
            update(S.certificateRequests, (x) => x.ns === ns && x.name === objName, (x) => {
                mergeMeta(x);
                const spec = JSON.parse(JSON.stringify(object.spec || {}));
                if (JSON.stringify(x.spec || {}) !== JSON.stringify(spec)) {
                    x.spec = spec;
                    x.generation = (x.generation || 1) + 1;
                }
            });
        else if (res.plural === "issuers")
            update(S.issuers, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); x.spec = JSON.parse(JSON.stringify(object.spec || {})); });
        else if (res.plural === "clusterissuers")
            update(S.clusterIssuers, (x) => x.name === objName, (x) => { mergeMeta(x); x.spec = JSON.parse(JSON.stringify(object.spec || {})); });
        else if (res.plural === "persistentvolumeclaims")
            update(S.volumes, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const cap = object.spec?.resources?.requests?.storage; if (cap)
                x.capacity = String(cap); });
        else if (res.plural === "gatewayclasses")
            update(S.gatewayClasses, (x) => x.name === objName, (x) => { mergeMeta(x); const n = normalizeGatewayClass({ ...object, name: objName }); x.controllerName = n.controllerName; x.parametersRef = n.parametersRef; x.description = n.description; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "gateways")
            update(S.gateways, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeGateway({ ...object, name: objName, ns }); x.spec = { gatewayClassName: n.gatewayClassName, listeners: n.listeners }; x.gatewayClassName = n.gatewayClassName; x.listeners = n.listeners; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "httproutes" || res.plural === "grpcroutes") {
            const list = res.plural === "httproutes" ? S.httpRoutes : S.grpcRoutes;
            update(list, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = res.plural === "httproutes" ? normalizeHttpRoute({ ...object, name: objName, ns }) : normalizeGrpcRoute({ ...object, name: objName, ns }); x.parentRefs = n.parentRefs; x.hostnames = n.hostnames; x.rules = n.rules; x.generation = (x.generation || 1) + 1; });
        }
        else if (res.plural === "ciliumnetworkpolicies")
            update(S.ciliumNetworkPolicies, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeCiliumNetworkPolicy({ ...object, name: objName, ns }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "ciliumegressgatewaypolicies")
            update(S.ciliumEgressGatewayPolicies, (x) => x.name === objName, (x) => { mergeMeta(x); const n = normalizeEgressGatewayPolicy({ ...object, name: objName }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "cephclusters")
            update(S.cephClusters, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeCephCluster({ ...object, name: objName, ns }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "cephblockpools")
            update(S.cephBlockPools, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeCephBlockPool({ ...object, name: objName, ns }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "cephfilesystems")
            update(S.cephFilesystems, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeCephFilesystem({ ...object, name: objName, ns }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "fcmingresses")
            update(S.fcmIngresses, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeFcmIngress({ ...object, name: objName, ns }); x.spec = n.spec; x.generation = (x.generation || 1) + 1; });
        else if (res.plural === "gitrepositories")
            update(S.gitRepositories, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeGitRepository({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "ocirepositories")
            update(S.ociRepositories, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeOciRepository({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "helmrepositories")
            update(S.helmRepositories, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeHelmRepository({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "helmcharts")
            update(S.helmCharts, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeHelmChart({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "kustomizations")
            update(S.kustomizations, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeKustomization({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "helmreleases")
            update(S.helmReleases, (x) => x.ns === ns && x.name === objName, (x) => { mergeMeta(x); const n = normalizeHelmRelease({ ...object, name: objName, ns }); if (JSON.stringify(x.spec || {}) !== JSON.stringify(n.spec || {})) { x.spec = n.spec; x.generation = (x.generation || 1) + 1; } });
        else if (res.plural === "namespaces") { /* metadata-only update */
            save();
        }
        else
            return done(422, statusBody(422, "Invalid", "updating " + plural + " through the API is not supported"));
        if (res.plural === "certificates" || res.plural === "certificaterequests" || res.plural === "issuers" || res.plural === "clusterissuers") {
            reconcileCertManager();
            save();
        }
        if (["gatewayclasses", "gateways", "httproutes", "grpcroutes", "fcmingresses"].includes(res.plural)) reconcileGateways();
        if (["gateways", "httproutes", "grpcroutes", "fcmingresses"].includes(res.plural)) reconcileFcmIngresses();
        if (["cephclusters", "cephblockpools", "cephfilesystems"].includes(res.plural)) reconcileRook();
        if (["gatewayclasses", "gateways", "httproutes", "grpcroutes", "fcmingresses", "cephclusters", "cephblockpools", "cephfilesystems", "ciliumnetworkpolicies", "ciliumegressgatewaypolicies", "gitrepositories", "ocirepositories", "helmrepositories", "helmcharts", "kustomizations", "helmreleases"].includes(res.plural)) save();
        const fresh = listObjects(res, res.namespaced ? ns || "default" : null).find((o) => o.metadata.name === objName);
        return done(200, fresh, { webhooks: [...mut.called, ...val.called] });
    }
    const created = createFromObject(res, object, res.namespaced ? ns || "default" : null, objName);
    if (!created.ok)
        return done(created.status || 400, statusBody(created.status || 400, created.status === 409 ? "AlreadyExists" : "Invalid", created.error || "create failed"), { webhooks: [...mut.called, ...val.called] });
    const fresh = listObjects(res, res.namespaced ? ns || "default" : null).find((o) => o.metadata.name === objName) || object;
    return done(201, fresh, { webhooks: [...mut.called, ...val.called] });
}
/** Convenience helpers for the UI's API Explorer. */
export function primaryAdminToken() {
    const sec = S.secrets.find((s) => (s.annotations || {})["lenslite.io/primary-token"] === "true");
    if (sec && sec.data && sec.data.token)
        return unb64(sec.data.token);
    return "";
}
export function rotatePrimaryToken() {
    let sec = S.secrets.find((s) => (s.annotations || {})["lenslite.io/primary-token"] === "true");
    if (!sec) {
        sec = { id: uid("sec"), name: "lenslite-admin-token", ns: "kube-system", type: "Opaque", data: {}, annotations: { "lenslite.io/primary-token": "true" }, createdAt: now() };
        S.secrets.push(sec);
    }
    sec.data = { ...(sec.data || {}), token: b64(randomToken()), username: b64("admin"), note: b64("Vision cluster admin bearer token") };
    save();
    logEvent("Normal", "TokenRotated", "secret/lenslite-admin-token", "Cluster admin bearer token rotated", "kube-system");
    return unb64(sec.data.token);
}
export function allApiResources() {
    return RESOURCES.slice();
}
export function serviceAccountTokens(saName, ns) {
    return S.secrets
        .filter((s) => s.ns === ns && s.type === "kubernetes.io/service-account-token" && (s.annotations || {})["kubernetes.io/service-account.name"] === saName && s.data && s.data.token)
        .map((s) => ({ name: s.name, token: unb64(s.data.token) }));
}
