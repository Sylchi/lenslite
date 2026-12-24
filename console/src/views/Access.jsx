import { For, Show, createMemo, createSignal } from "solid-js";
import { S } from "@/lib/store";
import { kubeApi, primaryAdminToken, rotatePrimaryToken, createServiceAccount, createSecret, createConfigMap, createRole, createClusterRole, createRoleBinding, createClusterRoleBinding, createWebhookConfig, deleteAccessResource, serviceAccountTokens, } from "@/lib/kubeapi";
import { toast } from "@/lib/toast";
import { connectRealCluster, disconnectRealCluster, reloadRealCluster, setRealClusterContext, } from "@/lib/real-cluster";
import { PageHeader, CardBox, HelpPopover, TimeAgo, CopyButton, inputCls, selectCls, textareaCls, labelCls } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { ShieldCheck, KeyRound, Lock, FileCog, Users, UserCheck, Webhook, Terminal, RefreshCw, Trash2, Plus, Send, Eye, EyeOff, Database, ScrollText, Braces, Layers, Info, Server, } from "lucide-solid";
function linesToMap(text) {
    const out = {};
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line)
            continue;
        const eq = line.indexOf("=");
        if (eq < 1)
            continue;
        out[line.slice(0, eq).trim()] = line.slice(eq + 1);
    }
    return out;
}
export function AccessView() {
    const [tab, setTab] = createSignal("api");
    const [showToken, setShowToken] = createSignal(false);
    const [tokenTick, setTokenTick] = createSignal(0);
    const [realUrl, setRealUrl] = createSignal(S.realCluster.url || "");
    const [realToken, setRealToken] = createSignal(S.realCluster.token || "");
    const [realBusy, setRealBusy] = createSignal(false);
    async function connectReal() {
        if (realBusy())
            return;
        setRealBusy(true);
        try {
            await connectRealCluster({ url: realUrl(), token: realToken() });
        }
        finally {
            setRealBusy(false);
        }
    }
    async function refreshReal() {
        if (realBusy())
            return;
        setRealBusy(true);
        try {
            await reloadRealCluster();
        }
        finally {
            setRealBusy(false);
        }
    }
    // API explorer
    const [method, setMethod] = createSignal("GET");
    const [path, setPath] = createSignal("/api/v1/namespaces/default/pods");
    const [body, setBody] = createSignal("");
    const [useToken, setUseToken] = createSignal(true);
    const [resp, setResp] = createSignal(null);
    const [sending, setSending] = createSignal(false);
    // forms
    const [saName, setSaName] = createSignal("");
    const [saNs, setSaNs] = createSignal("");
    const [secName, setSecName] = createSignal("");
    const [secNs, setSecNs] = createSignal("");
    const [secType, setSecType] = createSignal("Opaque");
    const [secData, setSecData] = createSignal("");
    const [cmName, setCmName] = createSignal("");
    const [cmNs, setCmNs] = createSignal("");
    const [cmData, setCmData] = createSignal("");
    const [roleName, setRoleName] = createSignal("");
    const [roleNs, setRoleNs] = createSignal("");
    const [roleKind, setRoleKind] = createSignal("ClusterRole");
    const [roleRules, setRoleRules] = createSignal('apiGroups: [""]\nresources: ["pods", "services"]\nverbs: ["get", "list", "watch"]');
    const [rbName, setRbName] = createSignal("");
    const [rbNs, setRbNs] = createSignal("");
    const [rbRole, setRbRole] = createSignal("view");
    const [rbRoleKind, setRbRoleKind] = createSignal("ClusterRole");
    const [rbCluster, setRbCluster] = createSignal(false);
    const [rbSubjectKind, setRbSubjectKind] = createSignal("ServiceAccount");
    const [rbSubjectName, setRbSubjectName] = createSignal("");
    const [rbSubjectNs, setRbSubjectNs] = createSignal("");
    const [whKind, setWhKind] = createSignal("validating");
    const [whName, setWhName] = createSignal("");
    const [whUrl, setWhUrl] = createSignal("https://example.com/admission");
    const [whResources, setWhResources] = createSignal("deployments, pods, configmaps, secrets");
    const nsChoices = () => S.namespaces || ["default"];
    const adminToken = createMemo(() => { tokenTick(); return primaryAdminToken(); });
    const audit = createMemo(() => (S.apiAudit || []).slice(0, 120));
    const webhooks = createMemo(() => [
        ...(S.validatingWebhooks || []).map((w) => ({ ...w, mode: "validating" })),
        ...(S.mutatingWebhooks || []).map((w) => ({ ...w, mode: "mutating" })),
    ]);
    async function sendApi() {
        if (sending())
            return;
        setSending(true);
        const t0 = performance.now();
        try {
            let parsed = undefined;
            if (body().trim()) {
                try {
                    parsed = JSON.parse(body());
                }
                catch {
                    toast("Request body is not valid JSON", "err");
                    setSending(false);
                    return;
                }
            }
            const r = await kubeApi({
                method: method(), path: path(), body: parsed,
                token: useToken() ? adminToken() : undefined,
            });
            setResp({ status: r.status, body: r.body, ms: Math.round(performance.now() - t0), webhooks: r.webhooks });
        }
        catch (err) {
            toast("API call failed: " + (err && err.message ? err.message : String(err)), "err");
        }
        finally {
            setSending(false);
        }
    }
    function loadExample(kind) {
        setUseToken(true);
        if (kind === "pods") {
            setMethod("GET");
            setPath("/api/v1/namespaces/default/pods");
            setBody("");
            setResp(null);
        }
        else if (kind === "deploy") {
            setMethod("POST");
            setPath("/apis/apps/v1/namespaces/default/deployments");
            setBody(JSON.stringify({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "api-demo", namespace: "default" }, spec: { replicas: 1, selector: { matchLabels: { app: "api-demo" } }, template: { metadata: { labels: { app: "api-demo" } }, spec: { containers: [{ name: "web", image: "lens/hello-node:latest", ports: [{ containerPort: 80 }] }] } } } }, null, 2));
            setResp(null);
        }
        else if (kind === "cm") {
            setMethod("POST");
            setPath("/api/v1/namespaces/default/configmaps");
            setBody(JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "api-cm", namespace: "default" }, data: { hello: "world" } }, null, 2));
            setResp(null);
        }
        else if (kind === "selfreview") {
            setMethod("POST");
            setPath("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews");
            setBody(JSON.stringify({ apiVersion: "authorization.k8s.io/v1", kind: "SelfSubjectAccessReview", spec: { resourceAttributes: { namespace: "default", verb: "create", group: "", resource: "pods" } } }, null, 2));
            setResp(null);
        }
    }
    function submitSA() {
        const sa = createServiceAccount({ name: saName(), ns: saNs() || S.ns });
        if (sa) {
            toast("ServiceAccount " + sa.name + " created", "ok");
            setSaName("");
        }
    }
    function submitSecret() {
        const sec = createSecret({ name: secName(), ns: secNs() || S.ns, type: secType(), stringData: linesToMap(secData()) });
        if (sec) {
            toast("Secret " + sec.name + " created", "ok");
            setSecName("");
            setSecData("");
        }
    }
    function submitCM() {
        const cm = createConfigMap({ name: cmName(), ns: cmNs() || S.ns, data: linesToMap(cmData()) });
        if (cm) {
            toast("ConfigMap " + cm.name + " created", "ok");
            setCmName("");
            setCmData("");
        }
    }
    function submitRole() {
        // Rules are entered as simple `key: [a, b]` lines.
        const rules = [{}];
        for (const raw of roleRules().split(/\r?\n/)) {
            const m = raw.match(/^\s*([A-Za-z]+)\s*:\s*\[(.*)\]\s*$/);
            if (m)
                rules[0][m[1]] = m[2].split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        }
        const rec = roleKind() === "ClusterRole"
            ? createClusterRole({ name: roleName(), rules })
            : createRole({ name: roleName(), ns: roleNs() || S.ns, rules });
        if (rec) {
            toast(roleKind() + " " + rec.name + " created", "ok");
            setRoleName("");
        }
    }
    function submitBinding() {
        const subject = { kind: rbSubjectKind(), name: rbSubjectName() };
        if (rbSubjectKind() === "ServiceAccount")
            subject.namespace = rbSubjectNs() || rbNs() || S.ns;
        if (rbSubjectKind() === "User")
            subject.apiGroup = "rbac.authorization.k8s.io";
        if (rbSubjectKind() === "Group")
            subject.apiGroup = "rbac.authorization.k8s.io";
        const roleRef = { apiGroup: "rbac.authorization.k8s.io", kind: rbRoleKind(), name: rbRole() };
        const rec = rbCluster()
            ? createClusterRoleBinding({ name: rbName(), roleRef, subjects: [subject] })
            : createRoleBinding({ name: rbName(), ns: rbNs() || S.ns, roleRef, subjects: [subject] });
        if (rec) {
            toast((rbCluster() ? "ClusterRoleBinding" : "RoleBinding") + " " + rec.name + " created", "ok");
            setRbName("");
            setRbSubjectName("");
        }
    }
    function submitWebhook() {
        const resources = whResources().split(",").map((x) => x.trim()).filter(Boolean);
        const rec = createWebhookConfig(whKind(), {
            name: whName(),
            webhooks: [{
                    name: whName() + ".lenslite.io", url: whUrl(),
                    rules: [{ apiGroups: ["", "apps"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: resources.length ? resources : ["*"], scope: "Namespaced" }],
                }],
        });
        if (rec) {
            toast("Webhook configuration " + rec.name + " installed", "ok");
            setWhName("");
        }
    }
    function removeAccess(kind, ns, name) {
        if (deleteAccessResource(kind, ns, name))
            toast(kind + " " + name + " deleted", "ok");
        else
            toast("Could not delete " + name, "err");
    }
    const tabs = [
        { id: "real", label: "Real cluster", icon: Server },
        { id: "api", label: "API server", icon: Terminal },
        { id: "identities", label: "Identities & config", icon: Users },
        { id: "rbac", label: "RBAC", icon: ShieldCheck },
        { id: "admission", label: "Admission & audit", icon: Webhook },
    ];
    return (<div class="mx-auto w-full max-w-[1500px] px-4 py-5 lg:px-6">
      <PageHeader title="Access" sub={<>Kubernetes-style authentication and authorization — bearer tokens for ServiceAccounts, RBAC, Secrets, ConfigMaps and admission webhooks enforced by the cluster API server.</>} actions={<Button variant="outline" size="sm" onClick={() => setTokenTick((t) => t + 1)}>
            <RefreshCw class="size-3.5"/>Refresh
          </Button>}/>

      <Tabs value={tab()} onChange={(v) => { if (v === "real" || v === "api" || v === "identities" || v === "rbac" || v === "admission")
        setTab(v); }} class="mb-0 gap-4">
        <TabsList class="h-auto w-full flex-wrap items-center justify-start gap-1.5 rounded-none border-b border-border bg-transparent p-0 pb-2 ring-0">
          <For each={tabs}>
            {(t) => (<TabsTrigger value={t.id} class="h-auto flex-none gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary/50 hover:text-foreground data-[selected]:bg-blue-500/15 data-[selected]:text-blue-200">
                <t.icon class="size-3.5"/>{t.label}
              </TabsTrigger>)}
          </For>
        </TabsList>

      {/* ================= REAL CLUSTER ================= */}
        <TabsContent value="real">
        <div class="grid gap-4 xl:grid-cols-3">
          <div class="min-w-0 space-y-4 xl:col-span-2">
            <CardBox title={<span class="flex items-center gap-2"><Server class="size-3.5 text-emerald-400"/>Real Kubernetes cluster</span>} right={<Badge variant="outline" class={"h-5 px-1.5 text-[10px] " + (S.realCluster.status === "connected" ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : S.realCluster.status === "connecting" ? "border-amber-500/25 bg-amber-500/10 text-amber-300" : S.realCluster.status === "error" ? "border-red-500/25 bg-red-500/10 text-red-300" : "border-border text-muted-foreground")}>
                  {S.realCluster.status === "connected" ? "Connected" : S.realCluster.status === "connecting" ? "Connecting…" : S.realCluster.status === "error" ? "Error" : "Disconnected"}
                </Badge>}>
              <div class="space-y-3 p-4">
                <p class="text-[11.5px] leading-relaxed text-muted-foreground">
                  Attach this tab to a real Kubernetes cluster by calling its API server directly from the browser with a bearer token. Reads live nodes, workloads, pods, services, volumes and RBAC, and pauses the browser-native local controller while connected. Local cluster state is backed up and restored on disconnect.
                </p>
                <div class="rounded-lg border border-border bg-background/40 p-2.5">
                  <div class="mb-1 text-[10px] tracking-wide text-muted-foreground uppercase">1 · API server access</div>
                  <p class="text-[10.5px] leading-relaxed text-muted-foreground">
                    The browser sends requests straight to your Kubernetes API server. The server must allow CORS from this page's origin (or be served same-origin through a proxy), and the token needs read access to the resources you want to view. The token is kept in <span class="font-mono text-foreground/75">sessionStorage</span> for this tab only.
                  </p>
                </div>
                <div>
                  <label class={labelCls} for="real-api-url">API server URL</label>
                  <input id="real-api-url" class={inputCls + " font-mono text-[11px]"} value={realUrl()} aria-label="Kubernetes API server URL" onInput={(e) => setRealUrl(e.currentTarget.value)} spellcheck={false} placeholder="https://kubernetes.example.com:6443"/>
                </div>
                <div>
                  <label class={labelCls} for="real-api-token">Bearer token</label>
                  <input id="real-api-token" type="password" class={inputCls + " font-mono text-[11px]"} value={realToken()} aria-label="Kubernetes API bearer token" onInput={(e) => setRealToken(e.currentTarget.value)} spellcheck={false} autocomplete="off" placeholder="eyJhbGciOiJSUzI1NiIs…"/>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <Show when={S.realCluster.status === "connected"} fallback={<Button size="sm" disabled={realBusy() || S.realCluster.status === "connecting"} onClick={connectReal}>
                      <Server class="size-3.5"/>{realBusy() ? "Connecting…" : "Connect"}
                    </Button>}>
                    <Button variant="outline" size="sm" disabled={realBusy()} onClick={refreshReal}><RefreshCw class="size-3.5"/>Refresh</Button>
                    <Button variant="outline" size="sm" onClick={() => disconnectRealCluster()}><Info class="size-3.5"/>Disconnect</Button>
                  </Show>
                  <span class="text-[10.5px] text-muted-foreground">
                    {S.realCluster.status === "connected" ? "Live sync every 2.5s · " + S.realCluster.syncCount + " snapshots" : "Direct API · bearer token"}
                  </span>
                </div>
                <Show when={S.realCluster.contexts && S.realCluster.contexts.length > 0}>
                  <div class="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                    <div>
                      <label class={labelCls} for="real-context">Kubeconfig context</label>
                      <select id="real-context" class={selectCls} value={S.realCluster.context || S.realCluster.contexts[0]} disabled={S.realCluster.switching} onChange={(e) => { void setRealClusterContext(e.currentTarget.value); }}>
                        <For each={S.realCluster.contexts}>{(c) => <option value={c}>{c}</option>}</For>
                      </select>
                    </div>
                    <Show when={S.realCluster.switching}>
                      <span class="pb-2 text-[10.5px] text-amber-300">Switching…</span>
                    </Show>
                  </div>
                </Show>
                <Show when={S.realCluster.error}>
                  <div class="rounded-lg border border-red-500/25 bg-red-500/10 p-2.5 text-[11px] text-red-300">{S.realCluster.error}</div>
                </Show>
                <Show when={S.realCluster.warnings && S.realCluster.warnings.length > 0}>
                  <div class="rounded-lg border border-amber-500/25 bg-amber-500/10 p-2.5 text-[10.5px] leading-relaxed text-amber-200">
                    <div class="mb-1 font-medium text-amber-100">Partial access warnings ({S.realCluster.warnings.length})</div>
                    <For each={S.realCluster.warnings.slice(0, 6)}>{(w) => <div class="font-mono break-all">{w}</div>}</For>
                  </div>
                </Show>
                <Show when={S.clusterSource === "real"}>
                  <div class="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.07] p-2.5 text-[10.5px] leading-relaxed text-emerald-200">
                    This console is showing live state from the real cluster. Scale, restart, delete, cordon/drain, pod logs and Apply YAML are sent directly to the Kubernetes API server with your bearer token. Creating Workloads/Services/Volumes via the local dialogs is disabled — use Apply YAML.
                  </div>
                </Show>
              </div>
            </CardBox>
          </div>
          <div class="min-w-0 space-y-4">
            <CardBox title={<span class="flex items-center gap-2"><Info class="size-3.5 text-blue-400"/>Connection</span>}>
              <div class="space-y-2 p-4 text-[11px]">
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Source</span><span class={S.clusterSource === "real" ? "font-medium text-emerald-300" : "font-medium text-foreground"}>{S.clusterSource === "real" ? "real cluster" : "local browser cluster"}</span></div>
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Context</span><span class="min-w-0 truncate font-mono text-foreground/85">{S.realCluster.context || "—"}</span></div>
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Cluster</span><span class="min-w-0 truncate font-mono text-foreground/85">{S.realCluster.cluster || "—"}</span></div>
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Server</span><span class="min-w-0 truncate font-mono text-foreground/85">{S.realCluster.server || "—"}</span></div>
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Version</span><span class="min-w-0 truncate font-mono text-foreground/85">{S.realCluster.version || "—"}</span></div>
                <div class="flex justify-between gap-3"><span class="text-muted-foreground">Last sync</span><span class="font-mono text-foreground/85"><Show when={S.realCluster.lastSyncAt} fallback="—"><TimeAgo ts={S.realCluster.lastSyncAt}/></Show></span></div>
              </div>
            </CardBox>
            <CardBox title={<span class="flex items-center gap-2"><Layers class="size-3.5 text-blue-400"/>Live objects</span>}>
              <div class="grid grid-cols-2 gap-2 p-4">
                <For each={[
            { label: "Nodes", value: (S.nodes || []).length },
            { label: "Namespaces", value: (S.namespaces || []).length },
            { label: "Deployments", value: (S.deployments || []).length },
            { label: "Pods", value: (S.pods || []).length },
            { label: "Services", value: (S.services || []).length },
            { label: "PVCs", value: (S.volumes || []).length },
            { label: "StorageClasses", value: (S.storageClasses || []).length },
            { label: "Events", value: (S.events || []).length },
        ]}>
                  {(c) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                      <div class="text-[10px] tracking-wide text-muted-foreground uppercase">{c.label}</div>
                      <div class="mt-1 text-[16px] font-semibold text-foreground">{c.value}</div>
                    </div>)}
                </For>
              </div>
            </CardBox>
          </div>
        </div>
        </TabsContent>

      {/* ================= API SERVER ================= */}
        <TabsContent value="api">
        <div class="grid gap-4 xl:grid-cols-3">
          <div class="min-w-0 space-y-4 xl:col-span-2">
            <CardBox title={<span class="flex items-center gap-2"><Terminal class="size-3.5 text-blue-400"/>API Explorer</span>} right={<HelpPopover title="Kubernetes API" label="About the API layer">
                  <p>The cluster API server speaks the Kubernetes REST surface: <span class="font-mono text-foreground/80">/api/v1</span>, <span class="font-mono text-foreground/80">/apis/apps/v1</span>, <span class="font-mono text-foreground/80">/apis/rbac.authorization.k8s.io/v1</span>, <span class="font-mono text-foreground/80">/apis/admissionregistration.k8s.io/v1</span> and <span class="font-mono text-foreground/80">/apis/authorization.k8s.io/v1</span>.</p>
                  <p class="mt-2">Every request is authenticated by bearer token, authorized by RBAC, passed through mutating and validating admission webhooks, then audited.</p>
                </HelpPopover>}>
              <div class="space-y-3 p-4">
                <div class="flex flex-wrap gap-1.5">
                  <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => loadExample("pods")}>GET pods</Button>
                  <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => loadExample("deploy")}>POST deployment</Button>
                  <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => loadExample("cm")}>POST configmap</Button>
                  <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => loadExample("selfreview")}>SelfSubjectAccessReview</Button>
                </div>
                <div class="grid gap-2 sm:grid-cols-[100px_1fr]">
                  <div>
                    <label class={labelCls}>Method</label>
                    <select class={selectCls} aria-label="HTTP method" value={method()} onChange={(e) => setMethod(e.currentTarget.value)}>
                      <For each={["GET", "POST", "PUT", "PATCH", "DELETE"]}>{(m) => <option value={m}>{m}</option>}</For>
                    </select>
                  </div>
                  <div>
                    <label class={labelCls}>Path</label>
                    <input class={inputCls + " font-mono text-[11.5px]"} aria-label="API request path" value={path()} onInput={(e) => setPath(e.currentTarget.value)} spellcheck={false}/>
                  </div>
                </div>
                <div>
                  <label class={labelCls}>Body (JSON)</label>
                  <textarea class={textareaCls + " thin-scroll min-h-[120px] font-mono text-[11px]"} aria-label="Request body JSON" value={body()} onInput={(e) => setBody(e.currentTarget.value)} spellcheck={false} placeholder="{ }"/>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <Button size="sm" disabled={sending()} onClick={() => void sendApi()}>
                    <Send class="size-3.5"/>{sending() ? "Sending…" : "Send request"}
                  </Button>
                  <label class="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    <input type="checkbox" aria-label="Send admin bearer token" checked={useToken()} onChange={(e) => setUseToken(e.currentTarget.checked)}/>
                    Send admin bearer token
                  </label>
                </div>
                <Show when={resp()}>
                  {(r) => (<div class="overflow-hidden rounded-lg border border-border">
                      <div class="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/30 px-3 py-1.5 text-[11px]">
                        <Badge variant="outline" class={"h-5 px-1.5 text-[10px] " + (r().status < 300 ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : r().status < 500 ? "border-amber-500/25 bg-amber-500/10 text-amber-300" : "border-red-500/25 bg-red-500/10 text-red-300")}>{r().status}</Badge>
                        <span class="font-mono text-muted-foreground">{method()} {path()}</span>
                        <span class="ml-auto text-muted-foreground">{r().ms} ms</span>
                        <CopyButton text={JSON.stringify(r().body, null, 2)} label="Copy response"/>
                      </div>
                      <pre class="thin-scroll max-h-[380px] overflow-auto bg-background/60 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground/85">{JSON.stringify(r().body, null, 2)}</pre>
                    </div>)}
                </Show>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><ScrollText class="size-3.5 text-violet-400"/>API audit</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{audit().length} recent</span>}>
              <Show when={audit().length} fallback={<div class="px-4 py-8 text-center text-[11.5px] text-muted-foreground">No API requests audited yet. Send a request above or run a kubectl command in the terminal.</div>}>
                <div class="thin-scroll max-h-[340px] overflow-x-auto">
                  <table class="w-full text-left text-[11.5px]">
                    <thead class="sticky top-0 bg-secondary/40 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                      <tr>
                        <th scope="col" class="px-3 py-2 font-medium">Time</th>
                        <th scope="col" class="px-3 py-2 font-medium">User</th>
                        <th scope="col" class="px-3 py-2 font-medium">Verb</th>
                        <th scope="col" class="px-3 py-2 font-medium">Resource</th>
                        <th scope="col" class="px-3 py-2 font-medium">Status</th>
                        <th scope="col" class="px-3 py-2 font-medium">Detail</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-border/50">
                      <For each={audit()}>
                        {(a) => (<tr class="hover:bg-secondary/20">
                            <td class="px-3 py-1.5 whitespace-nowrap text-muted-foreground"><TimeAgo ts={a.ts}/></td>
                            <td class="px-3 py-1.5 font-mono text-[10.5px] text-foreground/85">{a.user}</td>
                            <td class="px-3 py-1.5 font-mono text-[10.5px]">{a.verb}</td>
                            <td class="px-3 py-1.5 font-mono text-[10.5px] text-foreground/85">{a.resource}{a.namespace ? " · " + a.namespace : ""}{a.name ? "/" + a.name : ""}</td>
                            <td class="px-3 py-1.5"><span class={a.status < 300 ? "text-emerald-300" : "text-red-300"}>{a.status}</span></td>
                            <td class="max-w-[360px] truncate px-3 py-1.5 text-muted-foreground" title={a.detail || ((a.method || "") + " " + (a.path || ""))}>{a.detail || ((a.method || "") + " " + (a.path || "")) || "—"}</td>
                          </tr>)}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </CardBox>
          </div>

          <div class="min-w-0 space-y-4">
            <CardBox title={<span class="flex items-center gap-2"><Terminal class="size-3.5 text-emerald-400"/>kubectl in the browser</span>} right={<Badge variant="outline" class="h-5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                In-browser
              </Badge>}>
              <div class="space-y-2.5 p-4">
                <p class="text-[11.5px] leading-relaxed text-muted-foreground">
                  <span class="font-mono text-foreground/80">kubectl</span> runs entirely inside this page in the Terminal dock — no host process, loopback socket or kubeconfig file is involved. It drives the browser-native local cluster; actions on an attached real cluster go straight to its API server from this tab.
                </p>
                <div class="rounded-lg border border-border bg-background/40 p-2.5">
                  <div class="mb-1 flex items-center justify-between text-[10px] tracking-wide text-muted-foreground uppercase">
                    <span>Terminal · kubectl commands</span>
                    <CopyButton text={"kubectl get nodes\nkubectl get pods -A\nkubectl get deployments -A\nkubectl logs <pod>"} label="Copy kubectl commands"/>
                  </div>
                  <pre class="thin-scroll overflow-x-auto font-mono text-[10.5px] leading-relaxed text-foreground/85">{"kubectl get nodes\nkubectl get pods -A\nkubectl get deployments -A\nkubectl logs <pod>"}</pre>
                </div>
                <p class="text-[10.5px] leading-relaxed text-muted-foreground">
                  Open the docked Terminal from the status bar or press <span class="font-mono text-foreground/75">~</span> to run the same commands without leaving the console.
                </p>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><KeyRound class="size-3.5 text-amber-400"/>Cluster admin token</span>} right={<HelpPopover title="Admin token" label="About the admin token"><p>The <span class="font-mono text-foreground/80">lenslite-admin</span> ServiceAccount in <span class="font-mono text-foreground/80">kube-system</span> is bound to <span class="font-mono text-foreground/80">cluster-admin</span>. Its token is stored in the Secret <span class="font-mono text-foreground/80">lenslite-admin-token</span> and accepted as a Kubernetes bearer token by the API server.</p></HelpPopover>}>
              <div class="space-y-2.5 p-4">
                <div class="flex items-start gap-2 rounded-lg border border-border bg-background/40 p-2.5">
                  <pre class="thin-scroll max-h-24 min-w-0 flex-1 overflow-auto font-mono text-[10.5px] break-all whitespace-pre-wrap text-foreground/85">{showToken() ? (adminToken() || "—") : adminToken() ? "•".repeat(Math.min(adminToken().length, 48)) : "—"}</pre>
                  <div class="flex shrink-0 flex-col gap-1">
                    <Button variant="ghost" size="icon-sm" title={showToken() ? "Hide token" : "Reveal token"} aria-label={showToken() ? "Hide token" : "Reveal token"} onClick={() => setShowToken((v) => !v)}>
                      <Show when={showToken()} fallback={<Eye class="size-3.5"/>}><EyeOff class="size-3.5"/></Show>
                    </Button>
                    <CopyButton text={adminToken()} label="Copy admin token"/>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => { rotatePrimaryToken(); setTokenTick((t) => t + 1); toast("Admin bearer token rotated", "ok"); }}>
                  <RefreshCw class="size-3.5"/>Rotate token
                </Button>
                <div class="rounded-lg border border-border bg-background/30 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
                  <Info class="mr-1 inline size-3.5 text-blue-400"/>
                  Use this token with <span class="font-mono text-foreground/80">Authorization: Bearer …</span> against the cluster API server from the API Explorer or the terminal.
                </div>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><Layers class="size-3.5 text-blue-400"/>Resource summary</span>}>
              <div class="grid grid-cols-2 gap-2 p-4">
                <For each={[
            { label: "ServiceAccounts", value: (S.serviceAccounts || []).length, icon: UserCheck },
            { label: "Secrets", value: (S.secrets || []).length, icon: Lock },
            { label: "ConfigMaps", value: (S.configMaps || []).length, icon: FileCog },
            { label: "ClusterRoles", value: (S.clusterRoles || []).length, icon: ShieldCheck },
            { label: "Roles", value: (S.roles || []).length, icon: Users },
            { label: "Bindings", value: (S.roleBindings || []).length + (S.clusterRoleBindings || []).length, icon: Database },
            { label: "Webhooks", value: (S.validatingWebhooks || []).length + (S.mutatingWebhooks || []).length, icon: Webhook },
            { label: "Audit entries", value: (S.apiAudit || []).length, icon: ScrollText },
        ]}>
                  {(c) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                      <div class="flex items-center justify-between text-[10px] tracking-wide text-muted-foreground uppercase"><span>{c.label}</span><c.icon class="size-3.5"/></div>
                      <div class="mt-1 text-[16px] font-semibold text-foreground">{c.value}</div>
                    </div>)}
                </For>
              </div>
            </CardBox>
          </div>
        </div>
        </TabsContent>

      {/* ================= IDENTITIES & CONFIG ================= */}
        <TabsContent value="identities">
        <div class="space-y-4">
          <div class="grid gap-4 xl:grid-cols-2">
            <CardBox title={<span class="flex items-center gap-2"><UserCheck class="size-3.5 text-blue-400"/>ServiceAccounts</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{(S.serviceAccounts || []).length}</span>}>
              <div class="space-y-3 p-4">
                <div class="grid gap-2 sm:grid-cols-[1fr_160px_auto]">
                  <input class={inputCls} placeholder="serviceaccount name" aria-label="ServiceAccount name" value={saName()} onInput={(e) => setSaName(e.currentTarget.value)}/>
                  <select class={selectCls} aria-label="ServiceAccount namespace" value={saNs() || S.ns} onChange={(e) => setSaNs(e.currentTarget.value)}>
                    <For each={nsChoices()}>{(n) => <option value={n}>{n}</option>}</For>
                  </select>
                  <Button size="sm" onClick={submitSA}><Plus class="size-3.5"/>Create</Button>
                </div>
                <div class="thin-scroll max-h-[320px] overflow-auto rounded-lg border border-border">
                  <table class="w-full text-left text-[11.5px]">
                    <thead class="sticky top-0 bg-secondary/40 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                      <tr><th scope="col" class="px-3 py-2 font-medium">Namespace</th><th scope="col" class="px-3 py-2 font-medium">Name</th><th scope="col" class="px-3 py-2 font-medium">Token</th><th scope="col" class="px-3 py-2 font-medium">Age</th><th scope="col" class="px-3 py-2 text-right font-medium">Actions</th></tr>
                    </thead>
                    <tbody class="divide-y divide-border/50">
                      <For each={S.serviceAccounts || []}>
                        {(sa) => {
            const toks = serviceAccountTokens(sa.name, sa.ns);
            return (<tr class="hover:bg-secondary/20">
                              <td class="px-3 py-1.5 font-mono text-[10.5px] text-muted-foreground">{sa.ns}</td>
                              <td class="px-3 py-1.5 font-mono text-[11px] text-foreground/90">{sa.name}{sa.builtin ? <span class="ml-1 text-[9.5px] text-muted-foreground">builtin</span> : null}</td>
                              <td class="px-3 py-1.5">
                                <Show when={toks.length} fallback={<span class="text-muted-foreground">—</span>}>
                                  <div class="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                                    <span class="truncate" title={toks[0].token}>{toks[0].token.slice(0, 12)}…</span>
                                    <CopyButton text={toks[0].token} label="Copy ServiceAccount token"/>
                                  </div>
                                </Show>
                              </td>
                              <td class="px-3 py-1.5 text-muted-foreground"><TimeAgo ts={sa.createdAt}/></td>
                              <td class="px-3 py-1.5 text-right">
                                <Button variant="ghost" size="icon-sm" title="Delete ServiceAccount" aria-label="Delete ServiceAccount" onClick={() => removeAccess("serviceaccount", sa.ns, sa.name)}><Trash2 class="size-3.5"/></Button>
                              </td>
                            </tr>);
        }}
                      </For>
                    </tbody>
                  </table>
                </div>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><Lock class="size-3.5 text-amber-400"/>Secrets</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{(S.secrets || []).length}</span>}>
              <div class="space-y-3 p-4">
                <div class="grid gap-2 sm:grid-cols-[1fr_140px_150px]">
                  <input class={inputCls} placeholder="secret name" aria-label="Secret name" value={secName()} onInput={(e) => setSecName(e.currentTarget.value)}/>
                  <select class={selectCls} aria-label="Secret namespace" value={secNs() || S.ns} onChange={(e) => setSecNs(e.currentTarget.value)}>
                    <For each={nsChoices()}>{(n) => <option value={n}>{n}</option>}</For>
                  </select>
                  <select class={selectCls} aria-label="Secret type" value={secType()} onChange={(e) => setSecType(e.currentTarget.value)}>
                    <For each={["Opaque", "kubernetes.io/basic-auth", "kubernetes.io/tls", "kubernetes.io/dockerconfigjson"]}>{(t) => <option value={t}>{t}</option>}</For>
                  </select>
                </div>
                <textarea class={textareaCls + " thin-scroll min-h-[62px] font-mono text-[11px]"} placeholder="key=value (one per line, stored base64)" aria-label="Secret key-value data" value={secData()} onInput={(e) => setSecData(e.currentTarget.value)} spellcheck={false}/>
                <Button size="sm" onClick={submitSecret}><Plus class="size-3.5"/>Create secret</Button>
                <div class="thin-scroll max-h-[300px] overflow-auto rounded-lg border border-border">
                  <table class="w-full text-left text-[11.5px]">
                    <thead class="sticky top-0 bg-secondary/40 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                      <tr><th scope="col" class="px-3 py-2 font-medium">Namespace</th><th scope="col" class="px-3 py-2 font-medium">Name</th><th scope="col" class="px-3 py-2 font-medium">Type</th><th scope="col" class="px-3 py-2 font-medium">Keys</th><th scope="col" class="px-3 py-2 font-medium">Age</th><th scope="col" class="px-3 py-2 text-right font-medium">Actions</th></tr>
                    </thead>
                    <tbody class="divide-y divide-border/50">
                      <For each={S.secrets || []}>
                        {(sec) => (<tr class="hover:bg-secondary/20">
                            <td class="px-3 py-1.5 font-mono text-[10.5px] text-muted-foreground">{sec.ns}</td>
                            <td class="px-3 py-1.5 font-mono text-[11px] text-foreground/90">{sec.name}</td>
                            <td class="px-3 py-1.5 text-[10.5px] text-muted-foreground">{sec.type}</td>
                            <td class="px-3 py-1.5">
                              <div class="flex flex-wrap gap-1">
                                <For each={Object.keys(sec.data || {})}>
                                  {(k) => (<span class="inline-flex items-center gap-0.5 rounded bg-secondary px-1 py-0.5 font-mono text-[9.5px] text-muted-foreground">
                                      {k}<CopyButton text={sec.data[k] || ""} label="Copy base64 value"/>
                                    </span>)}
                                </For>
                              </div>
                            </td>
                            <td class="px-3 py-1.5 text-muted-foreground"><TimeAgo ts={sec.createdAt}/></td>
                            <td class="px-3 py-1.5 text-right">
                              <Button variant="ghost" size="icon-sm" title="Delete secret" aria-label="Delete secret" onClick={() => removeAccess("secret", sec.ns, sec.name)}><Trash2 class="size-3.5"/></Button>
                            </td>
                          </tr>)}
                      </For>
                    </tbody>
                  </table>
                </div>
              </div>
            </CardBox>
          </div>

          <CardBox title={<span class="flex items-center gap-2"><FileCog class="size-3.5 text-emerald-400"/>ConfigMaps</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{(S.configMaps || []).length}</span>}>
            <div class="space-y-3 p-4">
              <div class="grid gap-2 sm:grid-cols-[1fr_180px_auto]">
                <input class={inputCls} placeholder="configmap name" aria-label="ConfigMap name" value={cmName()} onInput={(e) => setCmName(e.currentTarget.value)}/>
                <select class={selectCls} aria-label="ConfigMap namespace" value={cmNs() || S.ns} onChange={(e) => setCmNs(e.currentTarget.value)}>
                  <For each={nsChoices()}>{(n) => <option value={n}>{n}</option>}</For>
                </select>
                <Button size="sm" onClick={submitCM}><Plus class="size-3.5"/>Create</Button>
              </div>
              <textarea class={textareaCls + " thin-scroll min-h-[52px] font-mono text-[11px]"} placeholder="key=value (one per line)" aria-label="ConfigMap key-value data" value={cmData()} onInput={(e) => setCmData(e.currentTarget.value)} spellcheck={false}/>
              <div class="thin-scroll overflow-x-auto rounded-lg border border-border">
                <table class="w-full text-left text-[11.5px]">
                  <thead class="bg-secondary/40 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <tr><th scope="col" class="px-3 py-2 font-medium">Namespace</th><th scope="col" class="px-3 py-2 font-medium">Name</th><th scope="col" class="px-3 py-2 font-medium">Data</th><th scope="col" class="px-3 py-2 font-medium">Age</th><th scope="col" class="px-3 py-2 text-right font-medium">Actions</th></tr>
                  </thead>
                  <tbody class="divide-y divide-border/50">
                    <For each={S.configMaps || []}>
                      {(cm) => (<tr class="hover:bg-secondary/20">
                          <td class="px-3 py-1.5 font-mono text-[10.5px] text-muted-foreground">{cm.ns}</td>
                          <td class="px-3 py-1.5 font-mono text-[11px] text-foreground/90">{cm.name}</td>
                          <td class="px-3 py-1.5">
                            <div class="flex flex-wrap gap-1">
                              <For each={Object.entries(cm.data || {})}>
                                {([k, v]) => (<span class="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground" title={String(v)}>
                                    {k}={String(v).slice(0, 32)}{String(v).length > 32 ? "…" : ""}
                                    <CopyButton text={String(v)} label="Copy value"/>
                                  </span>)}
                              </For>
                            </div>
                          </td>
                          <td class="px-3 py-1.5 text-muted-foreground"><TimeAgo ts={cm.createdAt}/></td>
                          <td class="px-3 py-1.5 text-right">
                            <Button variant="ghost" size="icon-sm" title="Delete ConfigMap" aria-label="Delete ConfigMap" onClick={() => removeAccess("configmap", cm.ns, cm.name)}><Trash2 class="size-3.5"/></Button>
                          </td>
                        </tr>)}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          </CardBox>
        </div>
        </TabsContent>

      {/* ================= RBAC ================= */}
        <TabsContent value="rbac">
        <div class="grid gap-4 xl:grid-cols-2">
          <CardBox title={<span class="flex items-center gap-2"><ShieldCheck class="size-3.5 text-emerald-400"/>Roles & ClusterRoles</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{(S.clusterRoles || []).length + (S.roles || []).length}</span>}>
            <div class="space-y-3 p-4">
              <div class="grid gap-2 sm:grid-cols-[1fr_130px_auto]">
                <input class={inputCls} placeholder="role name" aria-label="Role name" value={roleName()} onInput={(e) => setRoleName(e.currentTarget.value)}/>
                <select class={selectCls} aria-label="Role kind" value={roleKind()} onChange={(e) => setRoleKind(e.currentTarget.value)}>
                  <option value="ClusterRole">ClusterRole</option>
                  <option value="Role">Role</option>
                </select>
                <Show when={roleKind() === "Role"}>
                  <select class={selectCls} aria-label="Role namespace" value={roleNs() || S.ns} onChange={(e) => setRoleNs(e.currentTarget.value)}>
                    <For each={nsChoices()}>{(n) => <option value={n}>{n}</option>}</For>
                  </select>
                </Show>
                <Button size="sm" onClick={submitRole}><Plus class="size-3.5"/>Create</Button>
              </div>
              <textarea class={textareaCls + " thin-scroll min-h-[68px] font-mono text-[10.5px]"} aria-label="Role rules" value={roleRules()} onInput={(e) => setRoleRules(e.currentTarget.value)} spellcheck={false}/>
              <div class="thin-scroll max-h-[360px] space-y-2 overflow-auto">
                <For each={S.clusterRoles || []}>
                  {(cr) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                      <div class="flex items-center gap-2">
                        <Badge variant="outline" class="h-5 px-1.5 text-[9.5px]">ClusterRole</Badge>
                        <span class="font-mono text-[11.5px] text-foreground/90">{cr.name}</span>
                        <Show when={cr.builtin}><span class="text-[10px] text-muted-foreground">builtin</span></Show>
                        <Button variant="ghost" size="icon-sm" class="ml-auto" title="Delete ClusterRole" aria-label="Delete ClusterRole" onClick={() => removeAccess("clusterrole", null, cr.name)}><Trash2 class="size-3.5"/></Button>
                      </div>
                      <For each={cr.rules || []}>
                        {(r) => (<div class="mt-1 font-mono text-[10px] text-muted-foreground">
                            {JSON.stringify(r.verbs || [])} on {JSON.stringify(r.resources || [])} {r.apiGroups ? JSON.stringify(r.apiGroups) : ""}
                          </div>)}
                      </For>
                    </div>)}
                </For>
                <For each={S.roles || []}>
                  {(role) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                      <div class="flex items-center gap-2">
                        <Badge variant="outline" class="h-5 px-1.5 text-[9.5px]">Role</Badge>
                        <span class="font-mono text-[11.5px] text-foreground/90">{role.ns}/{role.name}</span>
                        <Button variant="ghost" size="icon-sm" class="ml-auto" title="Delete Role" aria-label="Delete Role" onClick={() => removeAccess("role", role.ns, role.name)}><Trash2 class="size-3.5"/></Button>
                      </div>
                      <For each={role.rules || []}>
                        {(r) => (<div class="mt-1 font-mono text-[10px] text-muted-foreground">
                            {JSON.stringify(r.verbs || [])} on {JSON.stringify(r.resources || [])}
                          </div>)}
                      </For>
                    </div>)}
                </For>
              </div>
            </div>
          </CardBox>

          <CardBox title={<span class="flex items-center gap-2"><Users class="size-3.5 text-blue-400"/>RoleBindings</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{(S.clusterRoleBindings || []).length + (S.roleBindings || []).length}</span>}>
            <div class="space-y-3 p-4">
              <div class="grid gap-2 sm:grid-cols-2">
                <input class={inputCls} placeholder="binding name" aria-label="RoleBinding name" value={rbName()} onInput={(e) => setRbName(e.currentTarget.value)}/>
                <input class={inputCls} placeholder="role name (e.g. view, edit, admin)" aria-label="Referenced role name" value={rbRole()} onInput={(e) => setRbRole(e.currentTarget.value)}/>
                <select class={selectCls} aria-label="Referenced role kind" value={rbRoleKind()} onChange={(e) => setRbRoleKind(e.currentTarget.value)}>
                  <option value="ClusterRole">ref: ClusterRole</option>
                  <option value="Role">ref: Role</option>
                </select>
                <select class={selectCls} aria-label="Binding subject kind" value={rbSubjectKind()} onChange={(e) => setRbSubjectKind(e.currentTarget.value)}>
                  <For each={["ServiceAccount", "User", "Group"]}>{(k) => <option value={k}>{k}</option>}</For>
                </select>
                <input class={inputCls} placeholder="subject name" aria-label="Binding subject name" value={rbSubjectName()} onInput={(e) => setRbSubjectName(e.currentTarget.value)}/>
                <select class={selectCls} aria-label="RoleBinding namespace" value={rbNs() || S.ns} onChange={(e) => setRbNs(e.currentTarget.value)}>
                  <For each={nsChoices()}>{(n) => <option value={n}>ns: {n}</option>}</For>
                </select>
                <Show when={rbSubjectKind() === "ServiceAccount"}>
                  <select class={selectCls} aria-label="ServiceAccount subject namespace" value={rbSubjectNs() || rbNs() || S.ns} onChange={(e) => setRbSubjectNs(e.currentTarget.value)}>
                    <For each={nsChoices()}>{(n) => <option value={n}>sa ns: {n}</option>}</For>
                  </select>
                </Show>
                <label class="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                  <input type="checkbox" aria-label="Cluster-wide ClusterRoleBinding" checked={rbCluster()} onChange={(e) => setRbCluster(e.currentTarget.checked)}/>
                  cluster-wide (ClusterRoleBinding)
                </label>
              </div>
              <Button size="sm" onClick={submitBinding}><Plus class="size-3.5"/>Create binding</Button>
              <div class="thin-scroll max-h-[360px] overflow-auto rounded-lg border border-border">
                <table class="w-full text-left text-[11.5px]">
                  <thead class="sticky top-0 bg-secondary/40 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <tr><th scope="col" class="px-3 py-2 font-medium">Name</th><th scope="col" class="px-3 py-2 font-medium">Scope</th><th scope="col" class="px-3 py-2 font-medium">Role</th><th scope="col" class="px-3 py-2 font-medium">Subjects</th><th scope="col" class="px-3 py-2 text-right font-medium">Actions</th></tr>
                  </thead>
                  <tbody class="divide-y divide-border/50">
                    <For each={[...(S.clusterRoleBindings || []).map((b) => ({ ...b, scope: "cluster" })), ...(S.roleBindings || []).map((b) => ({ ...b, scope: b.ns }))]}>
                      {(b) => (<tr class="hover:bg-secondary/20">
                          <td class="px-3 py-1.5 font-mono text-[11px] text-foreground/90">{b.name}</td>
                          <td class="px-3 py-1.5 font-mono text-[10.5px] text-muted-foreground">{b.scope}</td>
                          <td class="px-3 py-1.5 font-mono text-[10.5px]">{b.roleRef?.kind}/{b.roleRef?.name}</td>
                          <td class="px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
                            <For each={b.subjects || []}>{(su) => <div>{su.kind}/{su.namespace ? su.namespace + "/" : ""}{su.name}</div>}</For>
                          </td>
                          <td class="px-3 py-1.5 text-right">
                            <Button variant="ghost" size="icon-sm" title="Delete binding" aria-label="Delete binding" onClick={() => removeAccess(b.scope === "cluster" ? "clusterrolebinding" : "rolebinding", b.scope === "cluster" ? null : b.ns, b.name)}><Trash2 class="size-3.5"/></Button>
                          </td>
                        </tr>)}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          </CardBox>
        </div>
        </TabsContent>

      {/* ================= ADMISSION ================= */}
        <TabsContent value="admission">
        <div class="grid gap-4 xl:grid-cols-2">
          <CardBox title={<span class="flex items-center gap-2"><Webhook class="size-3.5 text-violet-400"/>Admission webhooks</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{webhooks().length}</span>}>
            <div class="space-y-3 p-4">
              <p class="text-[11.5px] leading-relaxed text-muted-foreground">
                Mutating webhooks run first and may return JSON patches; validating webhooks then accept or deny the request. Both receive a standard{" "}
                <span class="font-mono text-foreground/80">AdmissionReview v1</span> POST and can be a URL or an in-cluster Service; local service DNS and synthetic mesh URLs are dispatched through the browser runtime internal proxy.
              </p>
              <div class="grid gap-2 sm:grid-cols-[130px_1fr]">
                <select class={selectCls} aria-label="Webhook type" value={whKind()} onChange={(e) => setWhKind(e.currentTarget.value)}>
                  <option value="validating">validating</option>
                  <option value="mutating">mutating</option>
                </select>
                <input class={inputCls} placeholder="webhook configuration name" aria-label="Webhook configuration name" value={whName()} onInput={(e) => setWhName(e.currentTarget.value)}/>
                <input class={inputCls + " sm:col-span-2 font-mono text-[11px]"} placeholder="https://host/path or service URL" aria-label="Webhook URL" value={whUrl()} onInput={(e) => setWhUrl(e.currentTarget.value)}/>
                <input class={inputCls + " sm:col-span-2 font-mono text-[11px]"} placeholder="resources: deployments, pods, configmaps, secrets" aria-label="Webhook matching resources" value={whResources()} onInput={(e) => setWhResources(e.currentTarget.value)}/>
              </div>
              <Button size="sm" onClick={submitWebhook}><Plus class="size-3.5"/>Install webhook</Button>
              <div class="thin-scroll max-h-[380px] space-y-2 overflow-auto">
                <Show when={webhooks().length} fallback={<div class="rounded-lg border border-dashed border-border px-3 py-8 text-center text-[11.5px] text-muted-foreground">No webhook configurations installed.</div>}>
                  <For each={webhooks()}>
                    {(w) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                        <div class="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" class={"h-5 px-1.5 text-[9.5px] " + (w.mode === "validating" ? "border-blue-500/25 bg-blue-500/10 text-blue-300" : "border-violet-500/25 bg-violet-500/10 text-violet-300")}>{w.mode}</Badge>
                          <span class="font-mono text-[11.5px] text-foreground/90">{w.name}</span>
                          <Button variant="ghost" size="icon-sm" class="ml-auto" title="Remove webhook" aria-label="Remove webhook" onClick={() => removeAccess(w.mode === "validating" ? "validatingwebhookconfiguration" : "mutatingwebhookconfiguration", null, w.name)}><Trash2 class="size-3.5"/></Button>
                        </div>
                        <For each={w.webhooks || []}>
                          {(wh) => (<div class="mt-1.5 space-y-0.5 text-[10.5px] text-muted-foreground">
                              <div class="font-mono text-foreground/80">{wh.name}</div>
                              <div class="truncate font-mono">{wh.clientConfig?.url || (wh.clientConfig?.service ? "service/" + wh.clientConfig.service.namespace + "/" + wh.clientConfig.service.name + (wh.clientConfig.service.path || "") : "—")}</div>
                              <div class="font-mono">failurePolicy={wh.failurePolicy || "Fail"} · timeout={wh.timeoutSeconds || 5}s · resources={(wh.rules || []).flatMap((r) => r.resources || []).join(",")}</div>
                            </div>)}
                        </For>
                      </div>)}
                  </For>
                </Show>
              </div>
            </div>
          </CardBox>

          <CardBox title={<span class="flex items-center gap-2"><Braces class="size-3.5 text-emerald-400"/>How admission is enforced</span>}>
            <div class="space-y-3 p-4 text-[11.5px] leading-relaxed text-muted-foreground">
              <div class="rounded-lg border border-border bg-background/40 p-3">
                <div class="mb-1 font-medium text-foreground/90">1 · Authenticate</div>
                Parse <span class="font-mono text-foreground/80">Authorization: Bearer &lt;token&gt;</span>, look up the ServiceAccount token Secret, and build the user with groups <span class="font-mono text-foreground/80">system:serviceaccounts</span>, <span class="font-mono text-foreground/80">system:serviceaccounts:&lt;ns&gt;</span> and <span class="font-mono text-foreground/80">system:authenticated</span>.
              </div>
              <div class="rounded-lg border border-border bg-background/40 p-3">
                <div class="mb-1 font-medium text-foreground/90">2 · Authorize (RBAC)</div>
                Find matching ClusterRoleBindings and RoleBindings, evaluate rules for the verb/resource/namespace, and deny with <span class="font-mono text-foreground/80">403 Forbidden</span> when nothing allows it.
              </div>
              <div class="rounded-lg border border-border bg-background/40 p-3">
                <div class="mb-1 font-medium text-foreground/90">3 · Mutate, then validate</div>
                Send an AdmissionReview to each matching mutating webhook (apply JSON patches), then each validating webhook (honor <span class="font-mono text-foreground/80">allowed: false</span> and deny the request with the webhook's message).
              </div>
              <div class="rounded-lg border border-border bg-background/40 p-3">
                <div class="mb-1 font-medium text-foreground/90">4 · Audit</div>
                Append an entry to the API audit log with the user, verb, resource, namespace, status and webhook outcomes. Inspect it in the API server tab.
              </div>
              <div class="rounded-lg border border-blue-500/20 bg-blue-500/5 p-3 text-[11px]">
                <Info class="mr-1 inline size-3.5 text-blue-400"/>
                Try it: install a validating webhook pointing at an endpoint that denies creation of <span class="font-mono">configmaps</span>, then POST one from the API Explorer.
              </div>
            </div>
          </CardBox>
        </div>
        </TabsContent>
      </Tabs>
    </div>);
}
