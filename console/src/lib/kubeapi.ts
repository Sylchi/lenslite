/* Kubernetes-style access, configuration and admission layer.
 *
 * Adds ServiceAccounts, Secrets, ConfigMaps, Role / ClusterRole and bindings,
 * validating/mutating admission webhook configurations, plus an in-browser
 * API server handler (`kubeApi`) that authenticates bearer tokens, enforces
 * RBAC, calls admission webhooks and records an audit trail.
 */
import { S, save, logEvent } from "./store";
import { now, uid, validName, imageOf, imageRef, clamp } from "./core";
import { getRuntime } from "./runtime";
import { Controller, removePod } from "./controller";
import { toast } from "./toast";

export const b64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};
export const unb64 = (text: string): string => {
  try {
    const bin = atob(String(text || ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
};
function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return "llsat_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function secretTokenValue(secret: any): string {
  if (!secret || !secret.data) return "";
  return unb64(secret.data.token || "");
}

/* ============================================================
   Defaults / seeding
   ============================================================ */
const BUILTIN_CLUSTER_ROLES: any[] = [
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
      { apiGroups: ["", "apps", "storage.k8s.io", "admissionregistration.k8s.io"], resources: ["pods", "services", "deployments", "persistentvolumeclaims", "configmaps", "secrets", "storageclasses", "nodes", "events", "validatingwebhookconfigurations", "mutatingwebhookconfigurations"], verbs: ["get", "list", "watch", "create", "update", "patch", "delete"] },
      { apiGroups: [""], resources: ["pods/log", "pods/exec"], verbs: ["get", "create"] },
    ],
    labels: { "kubernetes.io/bootstrapping": "rbac-defaults" },
  },
  {
    name: "view",
    rules: [
      { apiGroups: ["", "apps", "storage.k8s.io", "admissionregistration.k8s.io"], resources: ["pods", "services", "deployments", "persistentvolumeclaims", "configmaps", "storageclasses", "nodes", "events", "validatingwebhookconfigurations", "mutatingwebhookconfigurations"], verbs: ["get", "list", "watch"] },
      { apiGroups: ["", "apps"], resources: ["pods/log"], verbs: ["get"] },
    ],
    labels: { "kubernetes.io/bootstrapping": "rbac-defaults" },
  },
  {
    name: "system:service-account-token-reader",
    rules: [{ apiGroups: [""], resources: ["serviceaccounts", "secrets"], verbs: ["get", "list", "watch"] }],
  },
];

function ensureSaToken(sa: any): any {
  const existing = S.secrets.find((sec: any) => sec.ns === sa.ns && sec.type === "kubernetes.io/service-account-token" && (sec.annotations || {})["kubernetes.io/service-account.name"] === sa.name && sec.data && sec.data.token);
  if (existing) {
    if (!sa.secrets.includes(existing.name)) sa.secrets.push(existing.name);
    return existing;
  }
  const suffix = Math.random().toString(36).slice(2, 7);
  const name = sa.name + "-token-" + suffix;
  const sec: any = {
    id: uid("sec"), name, ns: sa.ns, type: "kubernetes.io/service-account-token",
    data: { token: b64(randomToken()), "ca.crt": b64("-----BEGIN CERTIFICATE-----\nLENSLITE-LOCAL-CA\n-----END CERTIFICATE-----\n") },
    annotations: { "kubernetes.io/service-account.name": sa.name, "kubernetes.io/service-account.uid": sa.id },
    createdAt: now(),
  };
  S.secrets.push(sec);
  sa.secrets.push(name);
  return sec;
}

export function ensureServiceAccount(name: string, ns: string): any {
  let sa = S.serviceAccounts.find((x: any) => x.ns === ns && x.name === name);
  if (!sa) {
    sa = { id: uid("sa"), name, ns, secrets: [], createdAt: now() };
    S.serviceAccounts.push(sa);
  }
  ensureSaToken(sa);
  return sa;
}

export function ensureAccessDefaults() {
  if (!S.namespaces.includes("kube-system")) S.namespaces.push("kube-system");
  if (!S.namespaceMeta["kube-system"]) S.namespaceMeta = { ...(S.namespaceMeta || {}), ["kube-system"]: { createdAt: now() } };
  for (const cr of BUILTIN_CLUSTER_ROLES) {
    if (!S.clusterRoles.some((x: any) => x.name === cr.name)) {
      S.clusterRoles.push({ id: uid("cr"), name: cr.name, rules: JSON.parse(JSON.stringify(cr.rules)), labels: cr.labels || {}, builtin: true, createdAt: now() });
    }
  }
  for (const ns of S.namespaces) {
    ensureServiceAccount("default", ns);
  }
  if (!S.serviceAccounts.some((x: any) => x.ns === "kube-system" && x.name === "lenslite-admin")) {
    const admin = ensureServiceAccount("lenslite-admin", "kube-system");
    S.clusterRoleBindings.push({
      id: uid("crb"), name: "lenslite-admin", roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "cluster-admin" },
      subjects: [{ kind: "ServiceAccount", name: "lenslite-admin", namespace: "kube-system" }], createdAt: now(), builtin: true,
    });
    S.secrets.push({
      id: uid("sec"), name: "lenslite-admin-token", ns: "kube-system", type: "Opaque",
      data: { token: b64(randomToken()), username: b64("admin"), note: b64("LensLite cluster admin bearer token") },
      annotations: { "lenslite.io/primary-token": "true" }, createdAt: now(),
    });
    void admin;
  }
  // fingerprint daemon service account + RBAC
  if (!S.serviceAccounts.some((x: any) => x.ns === "kube-system" && x.name === "fingerprint-daemon")) {
    ensureServiceAccount("fingerprint-daemon", "kube-system");
    S.roleBindings.push({
      id: uid("rb"), name: "fingerprint-daemon:viewer", ns: "kube-system",
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
      subjects: [{ kind: "ServiceAccount", name: "fingerprint-daemon", namespace: "kube-system" }], createdAt: now(), builtin: true,
    });
  }
  if (!S.configMaps.some((x: any) => x.ns === "kube-system" && x.name === "lenslite-config")) {
    S.configMaps.push({
      id: uid("cm"), name: "lenslite-config", ns: "kube-system",
      data: {
        cluster: "lenslite-local",
        runtime: "WebContainer (Node) + WASI Preview 1 (signed wasm)",
        doorbell: "/api/push/doorbell",
        fingerprintDaemon: "kube-system/fingerprint-daemon",
        deviceKey: "non-extractable ECDSA P-256 (WebCrypto)",
      },
      createdAt: now(),
    });
  }
  if (!S.validatingWebhooks.length && !S.mutatingWebhooks.length) {
    // no webhooks installed by default; the Access view can install some
  }
  save();
}

/* ============================================================
   Mutations for access/config resources
   ============================================================ */
export function createServiceAccount(input: any): any {
  const name = String(input.name || "").trim().toLowerCase();
  const ns = input.ns || S.ns;
  if (!validName(name)) { toast("ServiceAccount name must be DNS-1123.", "err"); return null; }
  if (S.serviceAccounts.some((x: any) => x.ns === ns && x.name === name)) { toast("ServiceAccount " + name + " already exists in " + ns, "err"); return null; }
  const sa: any = { id: uid("sa"), name, ns, secrets: [], createdAt: now() };
  S.serviceAccounts.push(sa);
  ensureSaToken(sa);
  logEvent("Normal", "Created", "serviceaccount/" + name, "ServiceAccount " + ns + "/" + name + " created with a token Secret", ns);
  save();
  return sa;
}

export function createSecret(input: any): any {
  const name = String(input.name || "").trim().toLowerCase();
  const ns = input.ns || S.ns;
  if (!validName(name)) { toast("Secret name must be DNS-1123.", "err"); return null; }
  if (S.secrets.some((x: any) => x.ns === ns && x.name === name)) { toast("Secret " + name + " already exists in " + ns, "err"); return null; }
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.data || {})) data[k] = String(v); // already base64
  for (const [k, v] of Object.entries(input.stringData || {})) data[k] = b64(String(v));
  const sec: any = { id: uid("sec"), name, ns, type: input.type || "Opaque", data, annotations: input.annotations || {}, createdAt: now() };
  S.secrets.push(sec);
  logEvent("Normal", "Created", "secret/" + name, "Secret " + ns + "/" + name + " (" + sec.type + ") created", ns);
  save();
  return sec;
}

export function createConfigMap(input: any): any {
  const name = String(input.name || "").trim().toLowerCase();
  const ns = input.ns || S.ns;
  if (!validName(name)) { toast("ConfigMap name must be DNS-1123.", "err"); return null; }
  if (S.configMaps.some((x: any) => x.ns === ns && x.name === name)) { toast("ConfigMap " + name + " already exists in " + ns, "err"); return null; }
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.data || {})) data[k] = String(v);
  const cm: any = { id: uid("cm"), name, ns, data, createdAt: now() };
  S.configMaps.push(cm);
  logEvent("Normal", "Created", "configmap/" + name, "ConfigMap " + ns + "/" + name + " created", ns);
  save();
  return cm;
}

function normalizeRules(rules: any): any[] {
  if (!Array.isArray(rules)) return [];
  return rules.map((r: any) => {
    const out: any = {};
    for (const key of ["apiGroups", "resources", "resourceNames", "verbs", "nonResourceURLs"]) {
      if (Array.isArray(r[key])) out[key] = r[key].map(String);
    }
    return out;
  });
}
function normalizeSubjects(subjects: any): any[] {
  if (!Array.isArray(subjects)) return [];
  return subjects.map((s: any) => {
    const out: any = { kind: String(s.kind || "ServiceAccount"), name: String(s.name || "") };
    if (s.namespace) out.namespace = String(s.namespace);
    if (s.apiGroup) out.apiGroup = String(s.apiGroup);
    return out;
  });
}

export function createClusterRole(input: any): any {
  const name = String(input.name || "").trim();
  if (!name) { toast("ClusterRole name is required.", "err"); return null; }
  if (S.clusterRoles.some((x: any) => x.name === name)) { toast("ClusterRole " + name + " already exists", "err"); return null; }
  const cr: any = { id: uid("cr"), name, rules: normalizeRules(input.rules), labels: input.labels || {}, createdAt: now() };
  S.clusterRoles.push(cr);
  logEvent("Normal", "Created", "clusterrole/" + name, "ClusterRole " + name + " created");
  save();
  return cr;
}

export function createRole(input: any): any {
  const name = String(input.name || "").trim();
  const ns = input.ns || S.ns;
  if (!name) { toast("Role name is required.", "err"); return null; }
  if (S.roles.some((x: any) => x.ns === ns && x.name === name)) { toast("Role " + name + " already exists in " + ns, "err"); return null; }
  const role: any = { id: uid("role"), name, ns, rules: normalizeRules(input.rules), createdAt: now() };
  S.roles.push(role);
  logEvent("Normal", "Created", "role/" + name, "Role " + ns + "/" + name + " created", ns);
  save();
  return role;
}

export function createClusterRoleBinding(input: any): any {
  const name = String(input.name || "").trim();
  if (!name) { toast("ClusterRoleBinding name is required.", "err"); return null; }
  if (S.clusterRoleBindings.some((x: any) => x.name === name)) { toast("ClusterRoleBinding " + name + " already exists", "err"); return null; }
  const roleRef = input.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: input.role || "view" };
  const crb: any = { id: uid("crb"), name, roleRef, subjects: normalizeSubjects(input.subjects), createdAt: now() };
  S.clusterRoleBindings.push(crb);
  logEvent("Normal", "Created", "clusterrolebinding/" + name, "ClusterRoleBinding " + name + " → " + roleRef.kind + "/" + roleRef.name);
  save();
  return crb;
}

export function createRoleBinding(input: any): any {
  const name = String(input.name || "").trim();
  const ns = input.ns || S.ns;
  if (!name) { toast("RoleBinding name is required.", "err"); return null; }
  if (S.roleBindings.some((x: any) => x.ns === ns && x.name === name)) { toast("RoleBinding " + name + " already exists in " + ns, "err"); return null; }
  const roleRef = input.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: input.roleKind || "ClusterRole", name: input.role || "view" };
  const rb: any = { id: uid("rb"), name, ns, roleRef, subjects: normalizeSubjects(input.subjects), createdAt: now() };
  S.roleBindings.push(rb);
  logEvent("Normal", "Created", "rolebinding/" + name, "RoleBinding " + ns + "/" + name + " → " + roleRef.kind + "/" + roleRef.name, ns);
  save();
  return rb;
}

export function createWebhookConfig(kind: "validating" | "mutating", input: any): any {
  const name = String(input.name || "").trim();
  if (!name) { toast("Webhook configuration name is required.", "err"); return null; }
  const list = kind === "validating" ? S.validatingWebhooks : S.mutatingWebhooks;
  if (list.some((x: any) => x.name === name)) { toast("WebhookConfiguration " + name + " already exists", "err"); return null; }
  const webhooks = (input.webhooks || []).map((w: any) => ({
    name: String(w.name || name + ".lenslite.io"),
    clientConfig: w.clientConfig || { url: w.url || "" },
    rules: w.rules || [{ apiGroups: ["", "apps"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["deployments", "pods", "configmaps", "secrets"], scope: "Namespaced" }],
    admissionReviewVersions: w.admissionReviewVersions || ["v1"],
    sideEffects: w.sideEffects || "None",
    failurePolicy: w.failurePolicy || "Fail",
    timeoutSeconds: clamp(parseInt(w.timeoutSeconds, 10) || 5, 1, 30),
  }));
  const rec: any = { id: uid(kind === "validating" ? "vwc" : "mwc"), name, webhooks, kind, createdAt: now() };
  list.push(rec);
  logEvent("Normal", "Created", (kind === "validating" ? "validatingwebhookconfiguration/" : "mutatingwebhookconfiguration/") + name, "Admission webhook configuration installed with " + webhooks.length + " webhook(s)");
  save();
  return rec;
}

export function deleteAccessResource(kind: string, ns: string | null, name: string): boolean {
  const k = String(kind || "").toLowerCase();
  if (k === "serviceaccount") { const n = S.serviceAccounts.length; S.serviceAccounts = S.serviceAccounts.filter((x: any) => !(x.name === name && x.ns === ns)); if (S.serviceAccounts.length !== n) { logEvent("Warning", "Deleted", "serviceaccount/" + name, "ServiceAccount removed", ns || undefined); save(); return true; } }
  if (k === "secret") { const n = S.secrets.length; S.secrets = S.secrets.filter((x: any) => !(x.name === name && x.ns === ns)); if (S.secrets.length !== n) { logEvent("Warning", "Deleted", "secret/" + name, "Secret removed", ns || undefined); save(); return true; } }
  if (k === "configmap") { const n = S.configMaps.length; S.configMaps = S.configMaps.filter((x: any) => !(x.name === name && x.ns === ns)); if (S.configMaps.length !== n) { logEvent("Warning", "Deleted", "configmap/" + name, "ConfigMap removed", ns || undefined); save(); return true; } }
  if (k === "clusterrole") { S.clusterRoles = S.clusterRoles.filter((x: any) => x.name !== name); save(); return true; }
  if (k === "role") { S.roles = S.roles.filter((x: any) => !(x.name === name && x.ns === ns)); save(); return true; }
  if (k === "clusterrolebinding") { S.clusterRoleBindings = S.clusterRoleBindings.filter((x: any) => x.name !== name); save(); return true; }
  if (k === "rolebinding") { S.roleBindings = S.roleBindings.filter((x: any) => !(x.name === name && x.ns === ns)); save(); return true; }
  if (k === "validatingwebhookconfiguration") { S.validatingWebhooks = S.validatingWebhooks.filter((x: any) => x.name !== name); save(); return true; }
  if (k === "mutatingwebhookconfiguration") { S.mutatingWebhooks = S.mutatingWebhooks.filter((x: any) => x.name !== name); save(); return true; }
  return false;
}

/** Called from mutations.applyYaml for non-workload kinds. */
export function applyAccessDoc(doc: any, defaultNs: string): { handled: boolean; kind?: string; name?: string; action?: string; error?: string } {
  const kind = String(doc.kind || "").toLowerCase();
  const meta = doc.metadata || {};
  const name = String(meta.name || "").trim();
  const ns = meta.namespace || defaultNs || S.ns;
  if (!name) return { handled: false };
  const upsert = (list: any[], match: (x: any) => boolean, build: () => any): string => {
    const ex = list.find(match);
    if (ex) {
      Object.assign(ex, build(), { id: ex.id, createdAt: ex.createdAt });
      return "configured";
    }
    list.push({ id: uid(kind.slice(0, 3)), createdAt: now(), ...build() });
    return "created";
  };
  try {
    if (kind === "serviceaccount") {
      let sa = S.serviceAccounts.find((x: any) => x.ns === ns && x.name === name);
      const action = sa ? "unchanged" : "created";
      if (!sa) { sa = { id: uid("sa"), name, ns, secrets: [], createdAt: now() }; S.serviceAccounts.push(sa); }
      ensureSaToken(sa);
      save();
      return { handled: true, kind: "serviceaccount", name, action };
    }
    if (kind === "secret") {
      if (S.secrets.some((x: any) => x.ns === ns && x.name === name)) {
        const ex = S.secrets.find((x: any) => x.ns === ns && x.name === name)!;
        ex.type = doc.type || ex.type;
        if (doc.data) ex.data = JSON.parse(JSON.stringify(doc.data));
        if (doc.stringData) for (const [k, v] of Object.entries(doc.stringData)) ex.data[k] = b64(String(v));
        save();
        return { handled: true, kind: "secret", name, action: "configured" };
      }
      const data: Record<string, string> = {};
      for (const [k, v] of Object.entries(doc.data || {})) data[k] = String(v);
      for (const [k, v] of Object.entries(doc.stringData || {})) data[k] = b64(String(v));
      S.secrets.push({ id: uid("sec"), name, ns, type: doc.type || "Opaque", data, annotations: meta.annotations || {}, createdAt: now() });
      save();
      return { handled: true, kind: "secret", name, action: "created" };
    }
    if (kind === "configmap") {
      const action = upsert(S.configMaps, (x: any) => x.ns === ns && x.name === name, () => ({ name, ns, data: Object.fromEntries(Object.entries(doc.data || {}).map(([k, v]) => [k, String(v)])) }));
      save();
      return { handled: true, kind: "configmap", name, action };
    }
    if (kind === "clusterrole") {
      const action = upsert(S.clusterRoles, (x: any) => x.name === name, () => ({ name, rules: normalizeRules(doc.rules), labels: meta.labels || {} }));
      save();
      return { handled: true, kind: "clusterrole", name, action };
    }
    if (kind === "role") {
      const action = upsert(S.roles, (x: any) => x.ns === ns && x.name === name, () => ({ name, ns, rules: normalizeRules(doc.rules) }));
      save();
      return { handled: true, kind: "role", name, action };
    }
    if (kind === "clusterrolebinding") {
      const roleRef = doc.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" };
      const action = upsert(S.clusterRoleBindings, (x: any) => x.name === name, () => ({ name, roleRef, subjects: normalizeSubjects(doc.subjects) }));
      save();
      return { handled: true, kind: "clusterrolebinding", name, action };
    }
    if (kind === "rolebinding") {
      const roleRef = doc.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" };
      const action = upsert(S.roleBindings, (x: any) => x.ns === ns && x.name === name, () => ({ name, ns, roleRef, subjects: normalizeSubjects(doc.subjects) }));
      save();
      return { handled: true, kind: "rolebinding", name, action };
    }
    if (kind === "validatingwebhookconfiguration" || kind === "mutatingwebhookconfiguration") {
      const list = kind === "validatingwebhookconfiguration" ? S.validatingWebhooks : S.mutatingWebhooks;
      const webhooks = (doc.webhooks || []).map((w: any) => ({
        name: w.name || name, clientConfig: w.clientConfig || {}, rules: w.rules || [], admissionReviewVersions: w.admissionReviewVersions || ["v1"],
        sideEffects: w.sideEffects || "None", failurePolicy: w.failurePolicy || "Fail", timeoutSeconds: w.timeoutSeconds || 5,
      }));
      const action = upsert(list, (x: any) => x.name === name, () => ({ name, webhooks, kind: kind === "validatingwebhookconfiguration" ? "validating" : "mutating" }));
      save();
      return { handled: true, kind, name, action };
    }
  } catch (e: any) {
    return { handled: true, error: e && e.message ? e.message : String(e) };
  }
  return { handled: false };
}

/* ============================================================
   Kubernetes-shaped serializers
   ============================================================ */
const iso = (ts: number) => new Date(ts || now()).toISOString();
function meta(obj: any, ns?: string): any {
  const m: any = { name: obj.name, uid: obj.id || obj.name, creationTimestamp: iso(obj.createdAt), resourceVersion: String(obj.createdAt || 1) };
  if (ns || obj.ns) m.namespace = ns || obj.ns;
  if (obj.labels && Object.keys(obj.labels).length) m.labels = obj.labels;
  if (obj.annotations && Object.keys(obj.annotations).length) m.annotations = obj.annotations;
  return m;
}

export function k8sDeployment(dep: any): any {
  const img = imageOf(dep);
  return {
    apiVersion: "apps/v1", kind: "Deployment",
    metadata: meta(dep),
    spec: {
      replicas: dep.replicas,
      selector: { matchLabels: { app: dep.name } },
      template: {
        metadata: { labels: { app: dep.name } },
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
    status: {
      replicas: S.pods.filter((p: any) => p.depId === dep.id && p.status !== "Terminating").length,
      readyReplicas: S.pods.filter((p: any) => p.depId === dep.id && p.status === "Running").length,
      availableReplicas: S.pods.filter((p: any) => p.depId === dep.id && p.status === "Running").length,
      image: imageRef(dep),
      ...(img.wasi ? { wasi: true } : {}),
    },
  };
}
export function k8sService(svc: any): any {
  return {
    apiVersion: "v1", kind: "Service", metadata: meta(svc),
    spec: { type: svc.type || "ClusterIP", clusterIP: svc.clusterIP, selector: { app: svc.depName }, ports: [{ port: svc.port, targetPort: svc.targetPort, protocol: "TCP" }] },
    status: { loadBalancer: {} },
  };
}
export function k8sPVC(vol: any): any {
  return {
    apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: meta(vol),
    spec: { accessModes: vol.accessModes || ["ReadWriteOnce"], storageClassName: vol.storageClass, resources: { requests: { storage: vol.capacity } } },
    status: { phase: vol.status || "Bound", capacity: { storage: vol.capacity }, accessModes: vol.accessModes || ["ReadWriteOnce"] },
  };
}
export function k8sNode(n: any): any {
  return {
    apiVersion: "v1", kind: "Node",
    metadata: { name: n.name, uid: n.id, creationTimestamp: iso(n.createdAt), labels: n.labels || {} },
    spec: { podCIDR: "10.42." + (n.podNet || 0) + ".0/24", taints: n.taints || [], unschedulable: !!n.unschedulable },
    status: { capacity: n.capacity, allocatable: n.allocatable, conditions: n.conditions, addresses: n.addresses, nodeInfo: n.nodeInfo },
  };
}
export function k8sPod(p: any): any {
  const dep = S.deployments.find((d: any) => d.id === p.depId);
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: p.name, namespace: p.ns, uid: p.id, creationTimestamp: iso(p.createdAt), labels: { app: dep ? dep.name : p.name } },
    spec: {
      nodeName: p.nodeName || undefined,
      containers: [{ name: dep ? dep.name : "main", image: "lens/" + p.image + ":latest", ...(p.port ? { ports: [{ containerPort: p.port }] } : {}) }],
    },
    status: {
      phase: p.status === "Running" ? "Running" : p.status === "Succeeded" ? "Succeeded" : p.status === "Pending" ? "Pending" : p.status === "CrashLoopBackOff" ? "Running" : "Failed",
      podIP: p.ip || undefined, hostIP: p.hostIP || undefined,
      conditions: [{ type: "Ready", status: p.ready ? "True" : "False", reason: p.status }],
      containerStatuses: [{ name: dep ? dep.name : "main", ready: !!p.ready, restartCount: p.restarts || 0, image: "lens/" + p.image + ":latest", state: p.status === "Running" ? { running: { startedAt: iso(p.startedAt) } } : { waiting: { reason: p.status } } }],
    },
  };
}
export function k8sServiceAccount(sa: any): any {
  return { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(sa), secrets: (sa.secrets || []).map((n: string) => ({ name: n })) };
}
export function k8sSecret(sec: any): any {
  return { apiVersion: "v1", kind: "Secret", metadata: meta(sec), type: sec.type || "Opaque", data: { ...(sec.data || {}) } };
}
export function k8sConfigMap(cm: any): any {
  return { apiVersion: "v1", kind: "ConfigMap", metadata: meta(cm), data: { ...(cm.data || {}) } };
}
export function k8sClusterRole(cr: any): any {
  return { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: cr.name, uid: cr.id, creationTimestamp: iso(cr.createdAt), labels: cr.labels || {} }, rules: cr.rules || [] };
}
export function k8sRole(role: any): any {
  return { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: meta(role), rules: role.rules || [] };
}
export function k8sBinding(b: any, cluster: boolean): any {
  return {
    apiVersion: "rbac.authorization.k8s.io/v1", kind: cluster ? "ClusterRoleBinding" : "RoleBinding",
    metadata: cluster ? { name: b.name, uid: b.id, creationTimestamp: iso(b.createdAt) } : meta(b),
    roleRef: b.roleRef, subjects: b.subjects || [],
  };
}
export function k8sWebhook(w: any): any {
  return {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: w.kind === "mutating" ? "MutatingWebhookConfiguration" : "ValidatingWebhookConfiguration",
    metadata: { name: w.name, uid: w.id, creationTimestamp: iso(w.createdAt) },
    webhooks: w.webhooks || [],
  };
}
export function k8sNamespace(name: string): any {
  return {
    apiVersion: "v1", kind: "Namespace",
    metadata: { name, uid: "ns-" + name, creationTimestamp: iso(S.namespaceMeta?.[name]?.createdAt || now()), labels: { "kubernetes.io/metadata.name": name } },
    spec: { finalizers: ["kubernetes"] }, status: { phase: "Active" },
  };
}
export function k8sEvent(e: any): any {
  return {
    apiVersion: "v1", kind: "Event",
    metadata: { name: e.id, namespace: e.ns || "default", creationTimestamp: iso(e.ts) },
    involvedObject: { name: String(e.obj || "").split("/").pop(), kind: String(e.obj || "").split("/")[0] },
    reason: e.reason, message: e.msg, type: e.kind, lastTimestamp: iso(e.ts), count: 1,
  };
}
export function k8sStorageClass(sc: any): any {
  const m: any = { name: sc.name, uid: sc.id, creationTimestamp: iso(sc.createdAt) };
  if (sc.isDefault) m.annotations = { "storageclass.kubernetes.io/is-default-class": "true" };
  return { apiVersion: "storage.k8s.io/v1", kind: "StorageClass", metadata: m, provisioner: sc.provisioner, reclaimPolicy: sc.reclaimPolicy, volumeBindingMode: sc.volumeBindingMode, allowVolumeExpansion: !!sc.allowVolumeExpansion };
}

/* ============================================================
   API discovery
   ============================================================ */
type ResDef = { group: string; version: string; plural: string; kind: string; namespaced: boolean };
const RESOURCES: ResDef[] = [
  { group: "", version: "v1", plural: "pods", kind: "Pod", namespaced: true },
  { group: "", version: "v1", plural: "services", kind: "Service", namespaced: true },
  { group: "", version: "v1", plural: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true },
  { group: "", version: "v1", plural: "configmaps", kind: "ConfigMap", namespaced: true },
  { group: "", version: "v1", plural: "secrets", kind: "Secret", namespaced: true },
  { group: "", version: "v1", plural: "serviceaccounts", kind: "ServiceAccount", namespaced: true },
  { group: "", version: "v1", plural: "namespaces", kind: "Namespace", namespaced: false },
  { group: "", version: "v1", plural: "nodes", kind: "Node", namespaced: false },
  { group: "", version: "v1", plural: "events", kind: "Event", namespaced: true },
  { group: "apps", version: "v1", plural: "deployments", kind: "Deployment", namespaced: true },
  { group: "apps", version: "v1", plural: "replicasets", kind: "ReplicaSet", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", plural: "roles", kind: "Role", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", plural: "clusterroles", kind: "ClusterRole", namespaced: false },
  { group: "rbac.authorization.k8s.io", version: "v1", plural: "rolebindings", kind: "RoleBinding", namespaced: true },
  { group: "rbac.authorization.k8s.io", version: "v1", plural: "clusterrolebindings", kind: "ClusterRoleBinding", namespaced: false },
  { group: "storage.k8s.io", version: "v1", plural: "storageclasses", kind: "StorageClass", namespaced: false },
  { group: "admissionregistration.k8s.io", version: "v1", plural: "validatingwebhookconfigurations", kind: "ValidatingWebhookConfiguration", namespaced: false },
  { group: "admissionregistration.k8s.io", version: "v1", plural: "mutatingwebhookconfigurations", kind: "MutatingWebhookConfiguration", namespaced: false },
];
const PLURAL_ALIASES: Record<string, string> = {
  po: "pods", pod: "pods", svc: "services", service: "services", deploy: "deployments", deployment: "deployments",
  pvc: "persistentvolumeclaims", pv: "persistentvolumeclaims", cm: "configmaps", configmap: "configmaps",
  secret: "secrets", sa: "serviceaccounts", serviceaccount: "serviceaccounts", ns: "namespaces", namespace: "namespaces",
  no: "nodes", node: "nodes", ev: "events", event: "events",
  role: "roles", clusterrole: "clusterroles", rolebinding: "rolebindings", clusterrolebinding: "clusterrolebindings",
  sc: "storageclasses", storageclass: "storageclasses",
  validatingwebhookconfiguration: "validatingwebhookconfigurations", mutatingwebhookconfiguration: "mutatingwebhookconfigurations",
};

function statusBody(code: number, reason: string, message: string, details?: any): any {
  return { kind: "Status", apiVersion: "v1", metadata: {}, status: code < 400 ? "Success" : "Failure", message, reason, code, ...(details ? { details } : {}) };
}

/* ============================================================
   Auth + RBAC evaluation
   ============================================================ */
export type ApiUser = { username: string; uid: string; groups: string[]; serviceAccount?: { name: string; ns: string } };

export function userForToken(token: string): ApiUser | null {
  if (!token) return null;
  const clean = String(token).replace(/^Bearer\s+/i, "").trim();
  // Primary admin token secret (not a SA token secret, has username in data)
  for (const sec of S.secrets) {
    if (sec.type === "kubernetes.io/service-account-token" && sec.data && secretTokenValue(sec) === clean) {
      const saName = (sec.annotations || {})["kubernetes.io/service-account.name"] || "";
      const sa = S.serviceAccounts.find((x: any) => x.ns === sec.ns && x.name === saName);
      if (!sa) return null;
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

function subjectMatches(subject: any, user: ApiUser): boolean {
  if (!subject || !subject.kind) return false;
  if (subject.kind === "ServiceAccount") {
    return !!user.serviceAccount && user.serviceAccount.name === subject.name && user.serviceAccount.ns === (subject.namespace || "default");
  }
  if (subject.kind === "User") return subject.name === user.username;
  if (subject.kind === "Group") return user.groups.includes(subject.name);
  return false;
}

function rulesAllow(rules: any[], verb: string, group: string, plural: string, name: string | undefined): boolean {
  for (const r of rules || []) {
    const verbs = r.verbs || [];
    if (!(verbs.includes("*") || verbs.includes(verb) || (verb === "watch" && (verbs.includes("get") || verbs.includes("list"))))) continue;
    const groups = r.apiGroups || [];
    if (r.nonResourceURLs && r.nonResourceURLs.length) continue;
    if (!(groups.includes("*") || groups.includes(group))) continue;
    const resources = r.resources || [];
    const okResource = resources.some((res: string) => res === "*" || res === plural || res.startsWith(plural + "/"));
    if (!okResource) continue;
    const names = r.resourceNames || [];
    if (names.length && !(name && names.includes(name))) continue;
    return true;
  }
  return false;
}

export function rbacAllows(user: ApiUser, verb: string, group: string, plural: string, ns: string | null, name?: string): { allowed: boolean; via?: string } {
  if (user.groups.includes("system:masters")) return { allowed: true, via: "system:masters" };
  const roleRules = (roleRef: any, bindingNs: string | null): any[] | null => {
    if (!roleRef) return null;
    if (roleRef.kind === "ClusterRole") {
      const cr = S.clusterRoles.find((x: any) => x.name === roleRef.name);
      return cr ? cr.rules : null;
    }
    if (roleRef.kind === "Role" && bindingNs) {
      const r = S.roles.find((x: any) => x.ns === bindingNs && x.name === roleRef.name);
      return r ? r.rules : null;
    }
    return null;
  };
  for (const crb of S.clusterRoleBindings) {
    if (!(crb.subjects || []).some((s: any) => subjectMatches(s, user))) continue;
    const rules = roleRules(crb.roleRef, null);
    if (rules && rulesAllow(rules, verb, group, plural, name)) return { allowed: true, via: "ClusterRoleBinding/" + crb.name };
  }
  if (ns) {
    for (const rb of S.roleBindings) {
      if (rb.ns !== ns) continue;
      if (!(rb.subjects || []).some((s: any) => subjectMatches(s, user))) continue;
      const rules = roleRules(rb.roleRef, rb.ns);
      if (rules && rulesAllow(rules, verb, group, plural, name)) return { allowed: true, via: "RoleBinding/" + rb.ns + "/" + rb.name };
    }
  }
  return { allowed: false };
}

/* ============================================================
   Admission webhooks
   ============================================================ */
function webhookMatches(w: any, group: string, plural: string, operation: string, namespace: string | null): boolean {
  const ops = ["*", operation];
  for (const rule of w.rules || []) {
    const opsOk = !rule.operations || rule.operations.some((o: string) => ops.includes(o));
    if (!opsOk) continue;
    const groups = rule.apiGroups || ["*"];
    if (!(groups.includes("*") || groups.includes(group))) continue;
    const resources = rule.resources || ["*"];
    const resOk = resources.some((r: string) => r === "*" || r === plural || r.startsWith(plural + "/"));
    if (!resOk) continue;
    const scope = rule.scope || "*";
    if (scope === "Namespaced" && !namespace) continue;
    if (scope === "Cluster" && namespace) continue;
    return true;
  }
  return false;
}

async function resolveWebhookUrl(clientConfig: any): Promise<string | null> {
  if (clientConfig && clientConfig.url) return String(clientConfig.url);
  const svc = clientConfig && clientConfig.service;
  if (!svc || !svc.name) return null;
  const rt: any = getRuntime();
  const svcRec = S.services.find((s: any) => s.ns === (svc.namespace || "default") && s.name === svc.name);
  if (!rt || !svcRec) return null;
  try {
    const base: string | null = rt.getServiceUrl(svcRec);
    if (!base) return null;
    const url = new URL((svc.path || "/") .replace(/^\//, ""), base.endsWith("/") ? base : base + "/");
    if (svc.port) url.port = String(svc.port);
    return url.toString();
  } catch {
    return null;
  }
}

function applyJsonPatch(obj: any, patch: any[]): any {
  let doc = JSON.parse(JSON.stringify(obj));
  for (const op of patch || []) {
    const path = String(op.path || "").split("/").slice(1).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (!path.length) {
      if (op.op === "replace" || op.op === "add") doc = JSON.parse(JSON.stringify(op.value));
      continue;
    }
    let parent = doc;
    for (let i = 0; i < path.length - 1; i++) {
      if (parent == null) break;
      parent = parent[path[i]];
    }
    if (parent == null) continue;
    const key = path[path.length - 1];
    if (op.op === "add" || op.op === "replace") parent[key] = JSON.parse(JSON.stringify(op.value));
    else if (op.op === "remove") {
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    }
  }
  return doc;
}

async function callAdmission(kind: "validating" | "mutating", obj: any, group: string, version: string, plural: string, resourceKind: string, operation: string, namespace: string | null, name: string, user: ApiUser, uid: string): Promise<{ allowed: boolean; object: any; called: string[]; error?: string }> {
  let current = obj;
  const called: string[] = [];
  const lists = kind === "mutating" ? S.mutatingWebhooks : S.validatingWebhooks;
  for (const cfg of lists) {
    for (const w of cfg.webhooks || []) {
      if (!webhookMatches(w, group, plural, operation, namespace)) continue;
      const url = await resolveWebhookUrl(w.clientConfig);
      const hookName = cfg.name + "/" + (w.name || "webhook");
      if (!url) {
        if ((w.failurePolicy || "Fail") === "Ignore") { called.push(hookName + " (no endpoint, ignored)"); continue; }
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
      let res: Response;
      try {
        res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(review), signal: ctl.signal });
      } catch (e: any) {
        clearTimeout(timer);
        if ((w.failurePolicy || "Fail") === "Ignore") { called.push(hookName + " (unreachable, ignored)"); continue; }
        return { allowed: false, object: current, called, error: 'failed calling webhook "' + hookName + '": ' + (e && e.message ? e.message : String(e)) };
      }
      clearTimeout(timer);
      if (!res.ok) {
        if ((w.failurePolicy || "Fail") === "Ignore") { called.push(hookName + " (HTTP " + res.status + ", ignored)"); continue; }
        return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned HTTP ' + res.status };
      }
      let body: any;
      try {
        body = await res.json();
      } catch {
        if ((w.failurePolicy || "Fail") === "Ignore") { called.push(hookName + " (bad JSON, ignored)"); continue; }
        return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned invalid JSON' };
      }
      const resp = body && body.response;
      if (!resp) {
        if ((w.failurePolicy || "Fail") === "Ignore") { called.push(hookName + " (empty review, ignored)"); continue; }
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
          if (Array.isArray(patch)) current = applyJsonPatch(current, patch);
        } catch (e: any) {
          if ((w.failurePolicy || "Fail") === "Fail") return { allowed: false, object: current, called, error: 'admission webhook "' + hookName + '" returned an invalid patch: ' + (e && e.message ? e.message : String(e)) };
        }
      }
      if (Array.isArray(resp.warnings)) {
        for (const warn of resp.warnings) logEvent("Warning", "AdmissionWarning", plural + "/" + name, String(warn));
      }
    }
  }
  return { allowed: true, object: current, called };
}

/* ============================================================
   Resource getters / mutations behind the API
   ============================================================ */
function listObjects(res: ResDef, ns: string | null): any[] {
  const inNs = (x: any) => res.namespaced && !ns ? true : x.ns === ns;
  switch (res.plural) {
    case "pods": return S.pods.filter(inNs).map(k8sPod);
    case "services": return S.services.filter(inNs).map(k8sService);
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
    case "rolebindings": return S.roleBindings.filter(inNs).map((b: any) => k8sBinding(b, false));
    case "clusterrolebindings": return S.clusterRoleBindings.map((b: any) => k8sBinding(b, true));
    case "storageclasses": return S.storageClasses.map(k8sStorageClass);
    case "validatingwebhookconfigurations": return S.validatingWebhooks.map(k8sWebhook);
    case "mutatingwebhookconfigurations": return S.mutatingWebhooks.map(k8sWebhook);
    default: return [];
  }
}

function listKind(res: ResDef): string {
  if (res.plural === "replicasets") return "ReplicaSetList";
  if (res.plural === "validatingwebhookconfigurations") return "ValidatingWebhookConfigurationList";
  if (res.plural === "mutatingwebhookconfigurations") return "MutatingWebhookConfigurationList";
  return res.kind + "List";
}

function createFromObject(res: ResDef, obj: any, ns: string | null, name: string): { ok: boolean; error?: string; status?: number } {
  const metaObj = obj.metadata || {};
  (obj as any).metadata = { ...metaObj, name, ...(res.namespaced ? { namespace: ns } : {}) };
  if (res.plural === "deployments") {
    if (S.deployments.some((d: any) => d.ns === ns && d.name === name)) return { ok: false, status: 409, error: "deployments.apps \"" + name + "\" already exists" };
    const spec = obj.spec || {};
    const container = ((spec.template || {}).spec?.containers || [])[0] || {};
    const rawImage = String(container.image || "lens/hello-node:latest");
    const imageName = rawImage.split("/").pop().split(":")[0];
    const image = (IMAGE_IDS as any).includes(imageName) ? imageName : "hello-node";
    const env: Record<string, string> = {};
    (container.env || []).forEach((e: any) => { if (e && e.name) env[e.name] = String(e.value ?? ""); });
    const req = (container.resources && (container.resources.requests || container.resources.limits)) || {};
    const dep: any = {
      id: uid("dep"), name, ns, image, replicas: Math.max(0, parseInt(spec.replicas ?? 1, 10) || 0),
      port: clamp(parseInt(container.ports?.[0]?.containerPort, 10) || imageOf({ image }).port || 0, 0, 65535),
      env, code: "", createdAt: now(),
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
    if (S.services.some((s: any) => s.ns === ns && s.name === name)) return { ok: false, status: 409, error: "services \"" + name + "\" already exists" };
    const spec = obj.spec || {};
    const selector = spec.selector || {};
    const dep = S.deployments.find((d: any) => d.ns === ns && d.name === (selector.app || selector.deployment));
    if (!dep) return { ok: false, status: 422, error: "Service " + name + " has no matching deployment in " + ns };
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
    if (S.configMaps.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "configmaps \"" + name + "\" already exists" };
    S.configMaps.push({ id: uid("cm"), name, ns, data: Object.fromEntries(Object.entries(obj.data || {}).map(([k, v]) => [k, String(v)])), createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "secrets") {
    if (S.secrets.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "secrets \"" + name + "\" already exists" };
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.data || {})) data[k] = String(v);
    for (const [k, v] of Object.entries(obj.stringData || {})) data[k] = b64(String(v));
    S.secrets.push({ id: uid("sec"), name, ns, type: obj.type || "Opaque", data, annotations: obj.metadata?.annotations || {}, createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "serviceaccounts") {
    if (S.serviceAccounts.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "serviceaccounts \"" + name + "\" already exists" };
    ensureServiceAccount(name, ns || "default");
    save();
    return { ok: true };
  }
  if (res.plural === "namespaces") {
    if (S.namespaces.includes(name)) return { ok: false, status: 409, error: "namespaces \"" + name + "\" already exists" };
    if (!validName(name)) return { ok: false, status: 422, error: "invalid namespace name" };
    S.namespaces.push(name);
    S.namespaceMeta = { ...(S.namespaceMeta || {}), [name]: { createdAt: now() } };
    ensureServiceAccount("default", name);
    save();
    return { ok: true };
  }
  if (res.plural === "clusterroles") {
    if (S.clusterRoles.some((c: any) => c.name === name)) return { ok: false, status: 409, error: "clusterroles.rbac.authorization.k8s.io \"" + name + "\" already exists" };
    S.clusterRoles.push({ id: uid("cr"), name, rules: normalizeRules(obj.rules), labels: {}, createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "roles") {
    if (S.roles.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "roles.rbac.authorization.k8s.io \"" + name + "\" already exists" };
    S.roles.push({ id: uid("role"), name, ns, rules: normalizeRules(obj.rules), createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "clusterrolebindings") {
    if (S.clusterRoleBindings.some((c: any) => c.name === name)) return { ok: false, status: 409, error: "clusterrolebindings.rbac.authorization.k8s.io \"" + name + "\" already exists" };
    S.clusterRoleBindings.push({ id: uid("crb"), name, roleRef: obj.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" }, subjects: normalizeSubjects(obj.subjects), createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "rolebindings") {
    if (S.roleBindings.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "rolebindings.rbac.authorization.k8s.io \"" + name + "\" already exists" };
    S.roleBindings.push({ id: uid("rb"), name, ns, roleRef: obj.roleRef || { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" }, subjects: normalizeSubjects(obj.subjects), createdAt: now() });
    save();
    return { ok: true };
  }
  if (res.plural === "validatingwebhookconfigurations" || res.plural === "mutatingwebhookconfigurations") {
    const kind = res.plural === "validatingwebhookconfigurations" ? "validating" : "mutating";
    const rec = createWebhookConfig(kind, { name, webhooks: (obj.webhooks || []).map((w: any) => ({ ...w, clientConfig: w.clientConfig || {} })) });
    return rec ? { ok: true } : { ok: false, status: 500, error: "could not create webhook configuration" };
  }
  if (res.plural === "persistentvolumeclaims") {
    if (S.volumes.some((c: any) => c.ns === ns && c.name === name)) return { ok: false, status: 409, error: "persistentvolumeclaims \"" + name + "\" already exists" };
    const capacity = obj.spec?.resources?.requests?.storage || "1Gi";
    const id = uid("vol");
    S.volumes.push({
      id, name, ns, capacity: String(capacity), storageClass: obj.spec?.storageClassName || S.storageClasses.find((s: any) => s.isDefault)?.name || "local-path",
      accessModes: obj.spec?.accessModes || ["ReadWriteOnce"], status: "Bound", volumeName: "pvc-" + id, createdAt: now(),
      provisioner: "rancher.io/local-path", reclaimPolicy: "Delete",
    });
    save();
    return { ok: true };
  }
  return { ok: false, status: 405, error: "creating " + res.plural + " through the API is not supported" };
}

const IMAGE_IDS = Object.keys(await import("./core").then((m) => m.IMAGES));
function imageIds(): string[] { return IMAGE_IDS; }

function deleteObject(res: ResDef, ns: string | null, name: string, obj?: any): { ok: boolean; status?: number; error?: string } {
  if (res.plural === "deployments") {
    const dep = S.deployments.find((d: any) => d.ns === ns && d.name === name);
    if (!dep) return { ok: false, status: 404, error: "deployments.apps \"" + name + "\" not found" };
    S.deployments = S.deployments.filter((d: any) => d !== dep);
    S.pods.filter((p: any) => p.depId === dep.id).forEach((p: any) => void removePod(p, "Deployment deleted through API"));
    S.services = S.services.filter((s: any) => s.depId !== dep.id);
    save();
    return { ok: true };
  }
  if (res.plural === "pods") {
    const pod = S.pods.find((p: any) => p.ns === ns && p.name === name);
    if (!pod) return { ok: false, status: 404, error: "pods \"" + name + "\" not found" };
    void removePod(pod, "Pod deleted through API");
    return { ok: true };
  }
  if (res.plural === "services") {
    const svc = S.services.find((s: any) => s.ns === ns && s.name === name);
    if (!svc) return { ok: false, status: 404, error: "services \"" + name + "\" not found" };
    S.services = S.services.filter((s: any) => s !== svc);
    save();
    return { ok: true };
  }
  if (res.plural === "namespaces") {
    if (!S.namespaces.includes(name)) return { ok: false, status: 404, error: "namespaces \"" + name + "\" not found" };
    S.namespaces = S.namespaces.filter((n: string) => n !== name);
    save();
    return { ok: true };
  }
  if (res.plural === "storageclasses") {
    const sc = S.storageClasses.find((s: any) => s.name === name);
    if (!sc) return { ok: false, status: 404, error: "storageclasses.storage.k8s.io \"" + name + "\" not found" };
    if (S.volumes.some((v: any) => v.storageClass === name)) return { ok: false, status: 403, error: "StorageClass " + name + " is in use" };
    S.storageClasses = S.storageClasses.filter((s: any) => s !== sc);
    save();
    return { ok: true };
  }
  const kindMap: Record<string, string> = {
    configmaps: "configmap", secrets: "secret", serviceaccounts: "serviceaccount", clusterroles: "clusterrole", roles: "role",
    clusterrolebindings: "clusterrolebinding", rolebindings: "rolebinding", validatingwebhookconfigurations: "validatingwebhookconfiguration",
    mutatingwebhookconfigurations: "mutatingwebhookconfiguration", persistentvolumeclaims: "pvc",
  };
  if (res.plural === "persistentvolumeclaims") {
    const vol = S.volumes.find((v: any) => v.ns === ns && v.name === name);
    if (!vol) return { ok: false, status: 404, error: "persistentvolumeclaims \"" + name + "\" not found" };
    S.volumes = S.volumes.filter((v: any) => v !== vol);
    save();
    return { ok: true };
  }
  const k = kindMap[res.plural];
  if (k && deleteAccessResource(k, ns, name)) return { ok: true };
  return { ok: false, status: 404, error: res.plural + " \"" + name + "\" not found" };
}

/* ============================================================
   API server entrypoint
   ============================================================ */
export type KubeApiResponse = { status: number; body: any };

export async function kubeApi(req: { method: string; path: string; token?: string; body?: any; authorization?: string }): Promise<KubeApiResponse> {
  const method = String(req.method || "GET").toUpperCase();
  const rawUrl = String(req.path || "/");
  const [pathname, queryStr] = rawUrl.split("?");
  const query = new URLSearchParams(queryStr || "");
  const token = req.token || (req.authorization ? String(req.authorization).replace(/^Bearer\s+/i, "") : "");
  const seg = pathname.split("/").filter(Boolean);
  if (pathname === "/version" || pathname === "/healthz" || pathname === "/livez" || pathname === "/readyz") {
    if (pathname === "/healthz" || pathname === "/livez" || pathname === "/readyz") return { status: 200, body: "ok" };
    return { status: 200, body: { major: "1", minor: "31", gitVersion: "v1.31.0-lenslite", gitCommit: "wasi-preview1", goVersion: "go1.23-lenslite", compiler: "browser-wasi", platform: "lenslite/local" } };
  }
  if (pathname === "/api" || pathname === "/api/v1") {
    return { status: 200, body: { kind: "APIResourceList", apiVersion: "v1", groupVersion: "v1", resources: RESOURCES.filter((r) => r.group === "").map((r) => ({ name: r.plural, singularName: r.kind.toLowerCase(), namespaced: r.namespaced, kind: r.kind, verbs: ["get", "list", "watch", "create", "update", "patch", "delete"] })) } };
  }
  if (pathname === "/apis") {
    const groups = Array.from(new Set(RESOURCES.filter((r) => r.group).map((r) => r.group)));
    return { status: 200, body: { kind: "APIGroupList", apiVersion: "v1", groups: groups.map((g) => ({ name: g, versions: [{ groupVersion: g + "/v1", version: "v1" }], preferredVersion: { groupVersion: g + "/v1", version: "v1" } })) } };
  }
  if (pathname === "/apis/admissionregistration.k8s.io/v1") {
    return { status: 200, body: { kind: "APIResourceList", apiVersion: "v1", groupVersion: "admissionregistration.k8s.io/v1", resources: RESOURCES.filter((r) => r.group === "admissionregistration.k8s.io").map((r) => ({ name: r.plural, namespaced: r.namespaced, kind: r.kind, verbs: ["get", "list", "watch", "create", "update", "patch", "delete"] })) } };
  }

  // Parse resource path.
  let group = "";
  let version = "v1";
  let rest: string[] = [];
  if (seg[0] === "api" && seg[1] === "v1") {
    group = ""; version = "v1"; rest = seg.slice(2);
  } else if (seg[0] === "apis" && seg.length >= 4) {
    group = seg[1]; version = seg[2]; rest = seg.slice(3);
  } else {
    return { status: 404, body: statusBody(404, "NotFound", "the server could not find the requested resource") };
  }
  let ns: string | null = null;
  if (rest[0] === "namespaces" && rest.length >= 3) {
    ns = rest[1]; rest = rest.slice(2);
  } else if (rest[0] === "namespaces" && rest.length === 2) {
    // /api/v1/namespaces/{name}
    ns = null;
  }
  let pluralRaw = rest[0] || "";
  let name: string | undefined = rest[1];
  let subresource: string | undefined = rest[2];
  const resourceKey = query.get("resource") || "";
  if (pluralRaw === "" && resourceKey) pluralRaw = resourceKey;
  const plural = PLURAL_ALIASES[pluralRaw] || pluralRaw;
  const res = RESOURCES.find((r) => r.group === group && r.plural === plural);
  const uidReq = "api-" + uid("req");
  const opMap: Record<string, string> = { GET: name ? "get" : "list", HEAD: name ? "get" : "list", POST: "create", PUT: "update", PATCH: "patch", DELETE: "delete" };
  let verb = opMap[method] || "get";
  if (query.get("watch") === "true" || query.get("watch") === "1") verb = "watch";
  const operation = method === "POST" ? "CREATE" : method === "PUT" || method === "PATCH" ? "UPDATE" : "DELETE";

  const user = userForToken(token);
  const audit = (status: number, extra: any = {}) => {
    const entry = {
      id: uidReq, ts: now(), method, path: pathname + (queryStr ? "?" + queryStr : ""), verb,
      resource: plural || "?", group, namespace: ns || "", name: name || "",
      user: user ? user.username : "anonymous", status, ...extra,
    };
    S.apiAudit = [entry, ...(S.apiAudit || [])].slice(0, 100);
    save();
  };
  if (!user) {
    audit(401, { allowed: false, reason: "Unauthorized" });
    return { status: 401, body: statusBody(401, "Unauthorized", "Unauthorized — provide a valid ServiceAccount bearer token") };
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
    if (bodyNs && S.namespaces.includes(bodyNs)) ns = bodyNs;
    else ns = "default";
  }
  if (subresource === "status" && name) {
    // treat status update as get/update of the object
  }
  const rbac = rbacAllows(user, verb, group, plural, res.namespaced ? ns || null : null, name);
  if (!rbac.allowed) {
    audit(403, { allowed: false, reason: "Forbidden" });
    return { status: 403, body: statusBody(403, "Forbidden", plural + "." + group + ' "' + (name || "") + '" is forbidden: User "' + user.username + '" cannot ' + verb + " resource \"" + plural + '" in API group "' + group + '"' + (ns ? ' in the namespace "' + ns + '"' : "")) };
  }

  for (const op of ["mutating", "validating"] as const) {
    // no-op placeholder to keep operation logic readable
    void op;
  }

  const done = (status: number, body: any, extra: any = {}): KubeApiResponse => {
    audit(status, { allowed: true, via: rbac.via, ...extra });
    return { status, body };
  };

  if (verb === "get" || verb === "list") {
    if (name) {
      const items = listObjects(res, res.namespaced ? ns || "default" : null);
      const item = items.find((o: any) => o.metadata.name === name);
      if (!item) return done(404, statusBody(404, "NotFound", plural + '.' + group + ' "' + name + '" not found'));
      return done(200, item);
    }
    let items = listObjects(res, res.namespaced ? ns || "default" : null);
    const labelSel = query.get("labelSelector");
    if (labelSel) {
      const parts = labelSel.split(",").map((s) => s.split("="));
      items = items.filter((o: any) => parts.every(([k, v]) => o.metadata.labels && o.metadata.labels[k] === v));
    }
    const fieldSel = query.get("fieldSelector");
    if (fieldSel && fieldSel.startsWith("metadata.name=")) items = items.filter((o: any) => o.metadata.name === fieldSel.slice("metadata.name=".length));
    return done(200, { apiVersion: group ? group + "/" + version : version, kind: listKind(res), metadata: { resourceVersion: String(now()) }, items });
  }

  if (method === "DELETE") {
    const target = name || (req.body && req.body.metadata && req.body.metadata.name);
    if (!target) return done(400, statusBody(400, "BadRequest", "resource name is required for delete"));
    let bodyObj = (req.body && (req.body.kind ? req.body : req.body.object)) || {};
    if (res.plural !== "pods" && res.plural !== "events") {
      const adm = await callAdmission("validating", bodyObj, group, version, plural, res.kind, "DELETE", res.namespaced ? ns || "default" : null, target, user, uidReq);
      if (!adm.allowed) return done(400, statusBody(400, "Forbidden", adm.error || "admission denied", { causes: adm.called }), { webhooks: adm.called });
    }
    const r = deleteObject(res, res.namespaced ? ns || "default" : null, target);
    if (!r.ok) return done(r.status || 404, statusBody(r.status || 404, r.status === 404 ? "NotFound" : "BadRequest", r.error || "delete failed"));
    return done(200, { kind: "Status", apiVersion: "v1", metadata: {}, status: "Success", details: { name: target, group, kind: res.kind, uid: "" } });
  }

  // POST / PUT / PATCH (create or upsert)
  const rawBody = req.body && typeof req.body === "object" ? JSON.parse(JSON.stringify(req.body)) : null;
  if (!rawBody) return done(400, statusBody(400, "BadRequest", "request body is required"));
  const objNs = res.namespaced ? ns || (rawBody.metadata && rawBody.metadata.namespace) || "default" : null;
  const objName = name || (rawBody.metadata && rawBody.metadata.name);
  if (!objName) return done(400, statusBody(400, "Invalid", "metadata.name is required"));
  if (res.namespaced && objNs && !S.namespaces.includes(objNs)) return done(404, statusBody(404, "NotFound", 'namespaces "' + objNs + '" not found'));
  if (res.namespaced && !ns) ns = objNs;
  // Run mutating then validating admission webhooks.
  const mut = await callAdmission("mutating", rawBody, group, version, plural, res.kind, operation, objNs, objName, user, uidReq);
  if (!mut.allowed) return done(400, statusBody(400, "Forbidden", mut.error || "mutating admission denied", { causes: mut.called }), { webhooks: mut.called, allowed: false });
  const val = await callAdmission("validating", mut.object, group, version, plural, res.kind, operation, objNs, objName, user, uidReq);
  if (!val.allowed) return done(400, statusBody(400, "Forbidden", val.error || "validating admission denied", { causes: val.called }), { webhooks: [...mut.called, ...val.called], allowed: false });
  const object = val.object;
  const exists = listObjects(res, res.namespaced ? ns || "default" : null).some((o: any) => o.metadata.name === objName);
  if (exists && method === "POST") {
    return done(409, statusBody(409, "AlreadyExists", plural + "." + group + ' "' + objName + '" already exists'), { webhooks: [...mut.called, ...val.called] });
  }
  if (exists) {
    // update in place for mutable kinds
    const update = (list: any[], match: (x: any) => boolean, fn: (x: any) => void) => {
      const x = list.find(match);
      if (x) { fn(x); save(); }
    };
    if (res.plural === "configmaps") update(S.configMaps, (x: any) => x.ns === ns && x.name === objName, (x: any) => { x.data = Object.fromEntries(Object.entries(object.data || {}).map(([k, v]) => [k, String(v)])); });
    else if (res.plural === "deployments") {
      update(S.deployments, (x: any) => x.ns === ns && x.name === objName, (x: any) => {
        const spec = object.spec || {};
        if (spec.replicas != null) x.replicas = Math.max(0, parseInt(spec.replicas, 10) || 0);
        const container = ((spec.template || {}).spec?.containers || [])[0];
        if (container) {
          const env: Record<string, string> = {};
          (container.env || []).forEach((e: any) => { if (e && e.name) env[e.name] = String(e.value ?? ""); });
          x.env = env;
        }
        void Controller.reconcile();
      });
    } else if (res.plural === "secrets") update(S.secrets, (x: any) => x.ns === ns && x.name === objName, (x: any) => { if (object.data) x.data = { ...object.data }; x.type = object.type || x.type; });
    else if (res.plural === "serviceaccounts") { /* no-op */ }
    else return done(422, statusBody(422, "Invalid", "updating " + plural + " through the API is not supported"));
    const fresh = listObjects(res, res.namespaced ? ns || "default" : null).find((o: any) => o.metadata.name === objName);
    return done(200, fresh, { webhooks: [...mut.called, ...val.called] });
  }
  const created = createFromObject(res, object, res.namespaced ? ns || "default" : null, objName);
  if (!created.ok) return done(created.status || 400, statusBody(created.status || 400, created.status === 409 ? "AlreadyExists" : "Invalid", created.error || "create failed"), { webhooks: [...mut.called, ...val.called] });
  const fresh = listObjects(res, res.namespaced ? ns || "default" : null).find((o: any) => o.metadata.name === objName) || object;
  return done(201, fresh, { webhooks: [...mut.called, ...val.called] });
}

/** Convenience helpers for the UI's API Explorer. */
export function primaryAdminToken(): string {
  const sec = S.secrets.find((s: any) => (s.annotations || {})["lenslite.io/primary-token"] === "true");
  if (sec && sec.data && sec.data.token) return unb64(sec.data.token);
  return "";
}

export function rotatePrimaryToken(): string {
  let sec = S.secrets.find((s: any) => (s.annotations || {})["lenslite.io/primary-token"] === "true");
  if (!sec) {
    sec = { id: uid("sec"), name: "lenslite-admin-token", ns: "kube-system", type: "Opaque", data: {}, annotations: { "lenslite.io/primary-token": "true" }, createdAt: now() };
    S.secrets.push(sec);
  }
  sec.data = { ...(sec.data || {}), token: b64(randomToken()), username: b64("admin"), note: b64("LensLite cluster admin bearer token") };
  save();
  logEvent("Normal", "TokenRotated", "secret/lenslite-admin-token", "Cluster admin bearer token rotated", "kube-system");
  return unb64(sec.data.token);
}

export function allApiResources(): ResDef[] {
  return RESOURCES.slice();
}

export function serviceAccountTokens(saName: string, ns: string): { name: string; token: string }[] {
  return S.secrets
    .filter((s: any) => s.ns === ns && s.type === "kubernetes.io/service-account-token" && (s.annotations || {})["kubernetes.io/service-account.name"] === saName && s.data && s.data.token)
    .map((s: any) => ({ name: s.name, token: unb64(s.data.token) }));
}
