import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  S, visibleDeployments, runningPodsOf, servicesFor, endpointsFor, endpointsFor as epsFor, shortMesh, deploymentById, podById, volumeById, storageClassById,
} from "@/lib/store";
import { scaleDeployment, deleteDeployment, restartDeployment, applyYaml, toYaml, deploymentManifest, buildRoutesExport } from "@/lib/mutations";
import { openDeployment, openModal, openPreview, go, openTab, logPod, confirmAction, openVolumeByName } from "@/lib/ui";
import { removePod, restartPod } from "@/lib/controller";
import { getRuntime } from "@/lib/runtime";
import { ago, bytes, fullStamp, copyText, imageRef, pct, IMAGES } from "@/lib/core";
import { toast } from "@/lib/toast";
import {
  PageHeader, CardBox, EmptyState, StatusPill, ReadyBars, Chip, CopyButton, CopyChip, Kv, IconBadge, inputCls, AlertLine, TimeAgo, HelpPopover,
} from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import {
  Layers, Plus, Zap, Minus, RotateCw, Trash2, ArrowLeft, Eye, Terminal, Copy, Box, Network, Info, Check, AlertTriangle, ChevronRight, ExternalLink, Activity, Play,
} from "lucide-solid";

/* ---------------- shared logs pane ---------------- */
export function LogsPane(props: { pod: any; class?: string }) {
  let pre: HTMLPreElement | undefined;
  createEffect(() => {
    const n = (props.pod?.logs || []).length;
    void n;
    if (pre && S.ui.followLogs !== false) pre.scrollTop = pre.scrollHeight;
  });
  return (
    <div class={"overflow-hidden rounded-lg border border-border bg-[#0b0e13] " + (props.class || "")}>
      <div class="flex items-center gap-2 border-b border-border bg-[#11151b] px-3 py-1.5">
        <span class="flex gap-1">
          <span class="size-2 rounded-full bg-red-500/70" />
          <span class="size-2 rounded-full bg-amber-500/70" />
          <span class="size-2 rounded-full bg-emerald-500/70" />
        </span>
        <span class="truncate font-mono text-[11px] text-muted-foreground">{props.pod?.name} · stdout</span>
        <span class="ml-auto flex items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            class={"h-6 px-2 text-[10.5px] " + (S.ui.followLogs === false ? "" : "border-emerald-500/30 text-emerald-300")}
            onClick={() => (S.ui.followLogs = S.ui.followLogs === false)}
          >
            <span class={"h-1.5 w-1.5 rounded-full " + (S.ui.followLogs === false ? "bg-zinc-500" : "bg-emerald-400 pulse-dot")} />
            {S.ui.followLogs === false ? "Paused" : "Following"}
          </Button>
          <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => copyText((props.pod?.logs || []).join("\n"), "Logs copied")}>
            <Copy class="size-3" />Copy
          </Button>
        </span>
      </div>
      <pre ref={pre} class="log-pane m-0 max-h-[460px] min-h-[240px] overflow-auto p-3 text-zinc-300">
        {(props.pod?.logs || []).join("\n") || "Waiting for output…"}
      </pre>
    </div>
  );
}

/* ---------------- Deployments list ---------------- */
export function DeploymentsView() {
  const deps = () => visibleDeployments();
  const podsOfDep = (d: any) => S.pods.filter((p) => p.depId === d.id && p.status !== "Terminating");
  const readyOf = (d: any) => podsOfDep(d).filter((p) => p.status === "Running").length;
  const statusOf = (d: any) => (readyOf(d) === d.replicas && d.replicas > 0 ? "Running" : readyOf(d) ? "Pending" : "Terminating");
  const restartsOf = (d: any) => podsOfDep(d).reduce((a, p) => a + (p.restarts || 0), 0);
  const table = createTableController({
    rows: () => deps(),
    columns: [
      { key: "name", text: (d: any) => d.name + " " + imageRef(d), sortBy: (d: any) => d.name },
      { key: "ready", text: (d: any) => readyOf(d) + "/" + d.replicas, sortBy: (d: any) => (d.replicas ? readyOf(d) / d.replicas : 0) },
      { key: "status", text: (d: any) => statusOf(d), sortBy: (d: any) => statusOf(d) },
      { key: "resources", text: (d: any) => (d.resources?.cpu || "100m") + " " + (d.resources?.memory || "128Mi") + " " + (parseInt(d.resources?.gpu, 10) || 0), sortBy: (d: any) => d.resources?.cpu || "100m" },
      { key: "restarts", text: (d: any) => String(restartsOf(d)), sortBy: (d: any) => restartsOf(d) },
      { key: "services", text: (d: any) => servicesFor(d).map((s: any) => s.name).join(" "), sortBy: (d: any) => servicesFor(d).length },
      { key: "age", text: (d: any) => ago(d.createdAt), sortBy: (d: any) => d.createdAt || 0 },
    ],
    initialSort: "age",
    initialDir: "desc",
    pageSize: 10,
  });
  function scaleBy(id: string, delta: number) {
    const d = deploymentById(id);
    if (d) scaleDeployment(id, d.replicas + delta);
  }
  function askDelete(id: string) {
    const d = deploymentById(id);
    if (!d) return;
    confirmAction({
      title: "Delete deployment", sub: d.ns + "/" + d.name,
      body: <>This removes the deployment and terminates its <span class="font-mono text-foreground">{S.pods.filter((p) => p.depId === d.id).length}</span> pod(s). Services that selected it will keep existing with zero endpoints.</>,
      confirmLabel: "Delete deployment",
      onConfirm: () => deleteDeployment(id),
    });
  }
  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Deployments"
        sub={<>{deps().length} workload{deps().length === 1 ? "" : "s"} in <span class="font-mono text-foreground/70">{S.ns}</span></>}
        actions={
          <>
            <HelpPopover title="Deployments" label="About deployments">
              <p>The controller reconciles every 1.5s — crashed pods are restarted, scaled-down pods are drained, unschedulable pods wait for capacity.</p>
            </HelpPopover>
            <Button variant="outline" size="sm" onClick={() => import("@/lib/mutations").then((m) => m.deploySample())}><Zap class="size-3.5 text-amber-400" />Sample stack</Button>
            <Button size="sm" onClick={() => openModal("deploy")}><Plus class="size-3.5" />Create deployment</Button>
          </>
        }
      />
      <Show
        when={deps().length}
        fallback={
          <EmptyState icon={Layers} title={"No deployments in " + S.ns} body="A deployment owns a set of identical pods. Pick an image, set replicas, and the controller keeps them running.">
            <Button size="sm" onClick={() => openModal("deploy")}><Plus class="size-3.5" />Create deployment</Button>
            <Button size="sm" variant="outline" onClick={() => import("@/lib/mutations").then((m) => m.deploySample())}>Deploy sample stack</Button>
          </EmptyState>
        }
      >
        <CardBox>
          <TableToolbar table={table} placeholder="Filter deployments…" />
          <div class="overflow-x-auto">
            <table class="w-full min-w-[900px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="name" class="px-4 py-2.5 font-medium">Name</SortTh>
                  <SortTh table={table} col="ready" class="px-3 py-2.5 font-medium">Ready</SortTh>
                  <SortTh table={table} col="status" class="px-3 py-2.5 font-medium">Status</SortTh>
                  <SortTh table={table} col="resources" class="px-3 py-2.5 font-medium">CPU / Mem / GPU</SortTh>
                  <SortTh table={table} col="restarts" class="px-3 py-2.5 font-medium">Restarts</SortTh>
                  <SortTh table={table} col="services" class="px-3 py-2.5 font-medium">Services</SortTh>
                  <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                  <th class="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={8} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No deployments match “{table.query()}”.</td></tr>}>
                <For each={table.pageRows()}>
                  {(d) => {
                    const pods = () => S.pods.filter((p) => p.depId === d.id && p.status !== "Terminating");
                    const ready = () => pods().filter((p) => p.status === "Running").length;
                    const restarts = () => pods().reduce((a, p) => a + (p.restarts || 0), 0);
                    const svcs = () => servicesFor(d);
                    return (
                      <tr class="cursor-pointer border-b border-border/60 transition last:border-0 hover:bg-secondary/40" onClick={() => openDeployment(d.id)}>
                        <td class="px-4 py-3">
                          <div class="flex items-center gap-2.5">
                            <IconBadge><Layers class="size-3.5" /></IconBadge>
                            <div class="min-w-0">
                              <div class="truncate font-medium text-foreground">{d.name}</div>
                              <div class="truncate font-mono text-[10.5px] text-muted-foreground">{imageRef(d)}</div>
                            </div>
                          </div>
                        </td>
                        <td class="px-3 py-3"><ReadyBars ready={ready()} total={d.replicas} /></td>
                        <td class="px-3 py-3"><StatusPill status={ready() === d.replicas && d.replicas > 0 ? "Running" : ready() ? "Pending" : "Terminating"} /></td>
                        <td class="px-3 py-3 font-mono text-[11px] text-muted-foreground">
                          {d.resources?.cpu || "100m"} / {d.resources?.memory || "128Mi"}{parseInt(d.resources?.gpu, 10) ? " / " + d.resources.gpu + "×GPU" : ""}
                        </td>
                        <td class="px-3 py-3"><span class={"font-mono text-[11.5px] " + (restarts() ? "text-amber-400" : "text-muted-foreground")}>{restarts()}</span></td>
                        <td class="px-3 py-3 text-[11.5px] text-muted-foreground">{svcs().length ? svcs().map((s: any) => s.name).join(", ") : "—"}</td>
                        <td class="px-3 py-3 text-[11.5px] text-muted-foreground"><TimeAgo ts={d.createdAt} /></td>
                        <td class="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                          <div class="flex items-center justify-end gap-0.5">
                            <Button variant="ghost" size="icon-sm" class="size-7" title="Scale down" onClick={() => scaleBy(d.id, -1)}><Minus class="size-3.5" /></Button>
                            <Button variant="ghost" size="icon-sm" class="size-7" title="Scale up" onClick={() => scaleBy(d.id, 1)}><Plus class="size-3.5" /></Button>
                            <Button variant="ghost" size="icon-sm" class="size-7" title="Restart" onClick={() => restartDeployment(d.id)}><RotateCw class="size-3.5" /></Button>
                            <Button variant="ghost" size="icon-sm" class="size-7 text-muted-foreground hover:text-red-400" title="Delete" onClick={() => askDelete(d.id)}><Trash2 class="size-3.5" /></Button>
                          </div>
                        </td>
                      </tr>
                    );
                  }}
                </For>
                </Show>
              </tbody>
            </table>
          </div>
          <TableFooter table={table} noun="deployments" />
        </CardBox>
      </Show>
    </div>
  );
}

/* ---------------- Deployment detail ---------------- */
export function DeploymentDetailView() {
  const dep = () => deploymentById(S.detailId);
  return (
    <Show
      when={dep()}
      fallback={
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5">
          <EmptyState icon={AlertTriangle} title="Deployment not found" body="It may have been deleted. Head back to the workload list.">
            <Button size="sm" variant="outline" onClick={() => go("deployments")}>Back to deployments</Button>
          </EmptyState>
        </div>
      }
    >
      {(d) => {
        const pods = () => S.pods.filter((p) => p.depId === d().id && p.status !== "Terminating");
        const running = () => pods().filter((p) => p.status === "Running").length;
        const svcs = () => servicesFor(d());
        const restarts = () => pods().reduce((a, p) => a + (p.restarts || 0), 0);
        const tabs = () => [
          { id: "overview", label: "Overview" },
          { id: "pods", label: "Pods", count: pods().length },
          { id: "logs", label: "Logs" },
          { id: "network", label: "Network", count: svcs().length },
          { id: "yaml", label: "YAML" },
        ];
        function askDelete() {
          confirmAction({
            title: "Delete deployment", sub: d().ns + "/" + d().name,
            body: <>This removes the deployment and terminates its <span class="font-mono text-foreground">{pods().length}</span> pod(s). Services that selected it will keep existing with zero endpoints.</>,
            confirmLabel: "Delete deployment",
            onConfirm: () => deleteDeployment(d().id),
          });
        }
        return (
          <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <div class="mb-4">
              <button class="mb-3 flex items-center gap-1 text-[11.5px] text-muted-foreground transition hover:text-foreground" onClick={() => go("deployments")}>
                <ArrowLeft class="size-3.5" />Deployments
              </button>
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="flex min-w-0 items-center gap-3">
                  <IconBadge class="size-10 rounded-lg"><Layers class="size-5" /></IconBadge>
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <h1 class="truncate text-[19px] font-semibold tracking-tight text-foreground">{d().name}</h1>
                      <StatusPill status={running() === d().replicas && d().replicas > 0 ? "Running" : running() ? "Pending" : "Terminating"} />
                    </div>
                    <div class="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                      <Chip>{d().ns}</Chip>
                      <span class="font-mono text-[11px]">{imageRef(d())}</span>
                      <span>·</span>
                      <span>{running()}/{d().replicas} ready</span>
                      <Show when={restarts()}>
                        <span>·</span>
                        <span class="text-amber-400">{restarts()} restarts</span>
                      </Show>
                      <span>·</span>
                      <span class="font-mono text-[10.5px]">{d().resources?.cpu || "100m"} CPU · {d().resources?.memory || "128Mi"} RAM{parseInt(d().resources?.gpu, 10) ? " · " + d().resources.gpu + " GPU" : ""}</span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <Show when={svcs().length}>
                    <Button variant="outline" size="sm" onClick={() => openPreview("service", svcs()[0].id)}><Eye class="size-3.5" />Preview</Button>
                  </Show>
                  <div class="flex h-8 items-center rounded-md border border-border bg-background/40">
                    <button class="px-2.5 py-1.5 text-muted-foreground transition hover:text-foreground" title="Scale down" onClick={() => scaleDeployment(d().id, d().replicas - 1)}>−</button>
                    <span class="border-x border-border px-2.5 py-1 font-mono text-[11.5px] text-foreground">{d().replicas}</span>
                    <button class="px-2.5 py-1.5 text-muted-foreground transition hover:text-foreground" title="Scale up" onClick={() => scaleDeployment(d().id, d().replicas + 1)}>+</button>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => restartDeployment(d().id)}><RotateCw class="size-3.5" />Restart</Button>
                  <Button variant="destructive" size="icon-sm" class="size-8" title="Delete deployment" onClick={askDelete}><Trash2 class="size-3.5" /></Button>
                </div>
              </div>
            </div>

            <div class="mb-4 flex items-center gap-1 overflow-x-auto border-b border-border">
              <For each={tabs()}>
                {(t: any) => (
                  <button
                    class={"relative px-3 py-2 text-[12.5px] font-medium whitespace-nowrap transition " + (S.tab === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground/80")}
                    onClick={() => openTab(t.id)}
                  >
                    {t.label}
                    <Show when={t.count != null}>
                      <span class="ml-1.5 rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{t.count}</span>
                    </Show>
                    <Show when={S.tab === t.id}>
                      <span class="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-primary" />
                    </Show>
                  </button>
                )}
              </For>
            </div>

            <Show when={S.tab === "overview"}><OverviewTab dep={d()} pods={pods()} running={running()} svcs={svcs()} /></Show>
            <Show when={S.tab === "pods"}><PodsTab dep={d()} pods={pods()} /></Show>
            <Show when={S.tab === "logs"}><LogsTab dep={d()} pods={pods()} /></Show>
            <Show when={S.tab === "network"}><NetworkTab dep={d()} svcs={svcs()} /></Show>
            <Show when={S.tab === "yaml"}><YamlTab dep={d()} /></Show>
          </div>
        );
      }}
    </Show>
  );
}

/* ---------------- Overview tab ---------------- */
function OverviewTab(props: { dep: any; pods: any[]; running: number; svcs: any[] }) {
  const dep = () => props.dep;
  const details = () => [
    ["Image", <span class="font-mono">{imageRef(dep())}</span>],
    ["Container port", <span class="font-mono">{dep().port}/TCP</span>],
    ["Strategy", "RollingUpdate · 25%"],
    ["Selector", <span class="font-mono">app={dep().name}</span>],
    ["Created", fullStamp(dep().createdAt)],
    ["Namespace", <span class="font-mono">{dep().ns}</span>],
    ["Resources", <span class="font-mono">{dep().resources?.cpu || "100m"} · {dep().resources?.memory || "128Mi"} · {parseInt(dep().resources?.gpu, 10) || 0} GPU</span>],
    ["Runtime", "WebContainer · Node.js process"],
  ] as [string, any][];
  const cond = () => [
    ["Available", props.running > 0, props.running > 0 ? "Minimum availability met" : "No ready replicas"],
    ["Progressing", props.running === dep().replicas, props.running === dep().replicas ? "All replicas updated" : dep().replicas - props.running + " replica(s) pending"],
    ["ReplicaFailure", !props.pods.some((p) => p.status === "CrashLoopBackOff"), props.pods.some((p) => p.status === "CrashLoopBackOff") ? "One or more pods are crash looping" : "No failures"],
  ] as [string, boolean, string][];
  const envKeys = () => Object.keys(dep().env || {});

  return (
    <div class="grid gap-4 xl:grid-cols-3">
      <div class="min-w-0 space-y-4 xl:col-span-2">
        <CardBox title="Replicas" right={<span class="font-mono text-[11px] text-muted-foreground">{props.running} ready / {dep().replicas} desired</span>}>
          <Show
            when={props.pods.length}
            fallback={<div class="px-4 py-8 text-center text-[12px] text-muted-foreground">No pods — scale the deployment up to schedule one.</div>}
          >
            <div class="overflow-x-auto">
              <table class="w-full min-w-[620px]">
                <thead>
                  <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <th class="px-4 py-2 font-medium">Pod</th>
                    <th class="px-3 py-2 font-medium">Node</th>
                    <th class="px-3 py-2 font-medium">Pod IP</th>
                    <th class="px-3 py-2 font-medium">Status</th>
                    <th class="px-3 py-2 font-medium">Restarts</th>
                    <th class="px-3 py-2 font-medium">Age</th>
                    <th class="px-4 py-2 text-right font-medium"></th>
                  </tr>
                </thead>
                <tbody>
                  <For each={props.pods}>
                    {(p) => (
                      <tr class="border-b border-border/60 last:border-0">
                        <td class="px-4 py-2.5 font-mono text-[11.5px] text-foreground/90">{p.name}</td>
                        <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.nodeName || "—"}</td>
                        <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.ip || "—"}</td>
                        <td class="px-3 py-2.5"><StatusPill status={p.status} /></td>
                        <td class="px-3 py-2.5 font-mono text-[11.5px]">{p.restarts || 0}</td>
                        <td class="px-3 py-2.5 text-[11.5px] text-muted-foreground"><TimeAgo ts={p.createdAt} /></td>
                        <td class="px-4 py-2.5 text-right">
                          <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => logPod(p.id)}>Logs</Button>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </CardBox>

        <CardBox title="Environment" right={<span class="font-mono text-[11px] text-muted-foreground">{envKeys().length} vars</span>}>
          <Show when={envKeys().length} fallback={<div class="px-4 py-5 text-[12px] text-muted-foreground">No environment variables.</div>}>
            <div class="overflow-x-auto">
              <table class="w-full min-w-[320px]">
                <tbody>
                  <For each={envKeys()}>
                    {(k) => (
                      <tr class="group border-b border-border/60 last:border-0">
                        <td class="w-1/3 px-4 py-2 font-mono text-[11.5px] text-muted-foreground">{k}</td>
                        <td class="px-4 py-2">
                          <div class="flex items-center justify-between gap-1">
                            <span class="min-w-0 truncate font-mono text-[11.5px] text-foreground/90">{dep().env[k]}</span>
                            <CopyButton text={String(dep().env[k] ?? "")} label="Copy value" class="size-5 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" />
                          </div>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </CardBox>

        <Show when={(dep().mounts || []).length}>
          <CardBox title="Mounted volumes" right={<span class="font-mono text-[11px] text-muted-foreground">{dep().mounts.length} mount(s)</span>}>
            <div class="divide-y divide-border/60">
              <For each={dep().mounts}>
                {(m: any) => (
                  <div class="flex items-center gap-3 px-4 py-2.5 text-[11.5px]">
                    <Box class="size-3.5 text-muted-foreground" />
                    <span class="font-mono text-foreground/90">{m.claim || m.name}</span>
                    <span class="text-muted-foreground">→</span>
                    <span class="font-mono text-muted-foreground">{m.mountPath}</span>
                    <Button variant="link" size="sm" class="ml-auto h-auto p-0 text-[11px]" onClick={() => openVolumeByName(dep().ns, m.claim || m.name)}>
                      Open volume <ChevronRight class="size-3" />
                    </Button>
                  </div>
                )}
              </For>
            </div>
          </CardBox>
        </Show>
      </div>

      <div class="min-w-0 space-y-4">
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-3 text-[12.5px] font-medium text-foreground">Details</div>
          <dl class="space-y-2">
            <For each={details()}>{([k, v]) => <Kv k={k}>{v}</Kv>}</For>
          </dl>
        </div>
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-3 text-[12.5px] font-medium text-foreground">Conditions</div>
          <div class="space-y-2.5">
            <For each={cond()}>
              {([name, ok, msg]) => (
                <div class="flex items-start gap-2">
                  <span class={"mt-0.5 " + (ok ? "text-emerald-400" : "text-amber-400")}>
                    {ok ? <Check class="size-3.5" /> : <AlertTriangle class="size-3.5" />}
                  </span>
                  <div class="min-w-0">
                    <div class="text-[11.5px] text-foreground/85">{name}</div>
                    <div class="text-[10.5px] text-muted-foreground">{msg}</div>
                  </div>
                </div>
              )}
            </For>
          </div>
        </div>
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-2 flex items-center justify-between">
            <span class="text-[12.5px] font-medium text-foreground">Services</span>
            <button class="text-[11px] text-primary hover:underline" onClick={() => openModal("service", { depId: dep().id })}>Add</button>
          </div>
          <Show when={props.svcs.length} fallback={<div class="text-[11px] text-muted-foreground">No service exposes this workload yet.</div>}>
            <For each={props.svcs}>
              {(s) => (
                <button class="mt-1 flex w-full items-center gap-2 rounded-md border border-border bg-background/40 px-2 py-1.5 text-left transition hover:border-primary/40" onClick={() => openPreview("service", s.id)}>
                  <Network class="size-3.5 text-violet-400" />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[11.5px] text-foreground">{s.name}</span>
                    <span class="block font-mono text-[10px] text-muted-foreground">{s.clusterIP} · {s.port}→{s.targetPort}</span>
                  </span>
                  <ExternalLink class="size-3 text-muted-foreground" />
                </button>
              )}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Pods tab ---------------- */
function PodsTab(props: { dep: any; pods: any[] }) {
  const dep = () => props.dep;
  const table = createTableController({
    rows: () => props.pods,
    columns: [
      { key: "pod", text: (p: any) => p.name, sortBy: (p: any) => p.name },
      { key: "node", text: (p: any) => p.nodeName || "", sortBy: (p: any) => p.nodeName || "" },
      { key: "ip", text: (p: any) => p.ip || "", sortBy: (p: any) => p.ip || "" },
      { key: "usage", text: (p: any) => (p.status === "Running" ? Math.round(p.cpu || 0) + "m " + bytes(p.mem || 0) : ""), sortBy: (p: any) => p.cpu || 0 },
      { key: "status", text: (p: any) => p.status, sortBy: (p: any) => p.status },
      { key: "ready", text: (p: any) => (p.ready ? "1/1" : "0/1"), sortBy: (p: any) => (p.ready ? 1 : 0) },
      { key: "restarts", text: (p: any) => String(p.restarts || 0), sortBy: (p: any) => p.restarts || 0 },
      { key: "port", text: (p: any) => String(p.port || ""), sortBy: (p: any) => p.port || 0 },
      { key: "age", text: (p: any) => ago(p.createdAt), sortBy: (p: any) => p.createdAt || 0 },
    ],
    pageSize: 10,
  });
  function askDelete(id: string) {
    const p = podById(id);
    if (!p) return;
    confirmAction({
      title: "Delete pod", sub: p.name,
      body: "The controller will notice the replica count is short and create a replacement immediately.",
      confirmLabel: "Delete pod",
      onConfirm: () => { const pod = podById(id); if (pod) void removePod(pod, "Pod deleted"); },
    });
  }
  return (
    <Show
      when={props.pods.length}
      fallback={
        <EmptyState icon={Box} title="No pods scheduled" body={<>Scale <span class="font-mono text-foreground/80">{dep().name}</span> up to create a replica.</>}>
          <Button size="sm" onClick={() => scaleDeployment(dep().id, dep().replicas + 1)}>Scale up</Button>
        </EmptyState>
      }
    >
      <CardBox>
        <TableToolbar table={table} placeholder="Filter pods…" />
        <div class="overflow-x-auto">
          <table class="w-full min-w-[980px]">
            <thead>
              <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                <SortTh table={table} col="pod" class="px-4 py-2.5 font-medium">Pod</SortTh>
                <SortTh table={table} col="node" class="px-3 py-2.5 font-medium">Node</SortTh>
                <SortTh table={table} col="ip" class="px-3 py-2.5 font-medium">Pod IP</SortTh>
                <SortTh table={table} col="usage" class="px-3 py-2.5 font-medium">CPU / Mem</SortTh>
                <SortTh table={table} col="status" class="px-3 py-2.5 font-medium">Status</SortTh>
                <SortTh table={table} col="ready" class="px-3 py-2.5 font-medium">Ready</SortTh>
                <SortTh table={table} col="restarts" class="px-3 py-2.5 font-medium">Restarts</SortTh>
                <SortTh table={table} col="port" class="px-3 py-2.5 font-medium">Host port</SortTh>
                <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                <th class="px-4 py-2.5 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              <Show when={table.pageRows().length} fallback={<tr><td colspan={10} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No pods match “{table.query()}”.</td></tr>}>
              <For each={table.pageRows()}>
                {(p) => (
                  <tr class="border-b border-border/60 last:border-0 hover:bg-secondary/30">
                    <td class="px-4 py-2.5">
                      <button class="font-mono text-[11.5px] text-foreground hover:text-primary hover:underline" onClick={() => openPreview("pod", p.id)}>{p.name}</button>
                    </td>
                    <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.nodeName || "—"}</td>
                    <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.ip || "—"}</td>
                    <td class="px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground">{p.status === "Running" ? Math.round(p.cpu || 0) + "m · " + bytes(p.mem || 0) : "—"}</td>
                    <td class="px-3 py-2.5"><StatusPill status={p.status} /></td>
                    <td class="px-3 py-2.5">{p.ready ? <span class="text-emerald-400">1/1</span> : <span class="text-muted-foreground">0/1</span>}</td>
                    <td class="px-3 py-2.5 font-mono text-[11.5px]">{p.restarts || 0}</td>
                    <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.port || "—"}</td>
                    <td class="px-3 py-2.5 text-[11.5px] text-muted-foreground"><TimeAgo ts={p.createdAt} /></td>
                    <td class="px-4 py-2.5">
                      <div class="flex justify-end gap-1">
                        <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => logPod(p.id)}>Logs</Button>
                        <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => { restartPod(p, dep()); toast("Restarting " + p.name, "info"); }}>Restart</Button>
                        <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => askDelete(p.id)}>Delete</Button>
                      </div>
                    </td>
                  </tr>
                )}
              </For>
              </Show>
            </tbody>
          </table>
        </div>
        <TableFooter table={table} noun="pods" />
      </CardBox>
    </Show>
  );
}

/* ---------------- Logs tab ---------------- */
function LogsTab(props: { dep: any; pods: any[] }) {
  const selected = () => props.pods.find((p) => p.id === S.ui.logPod) || props.pods[0];
  return (
    <Show when={props.pods.length} fallback={<EmptyState icon={Terminal} title="No logs yet" body="Logs stream from the pod process once a replica is running." />}>
      <Show when={props.pods.length > 1}>
        <div class="mb-3 flex flex-wrap gap-1.5">
          <For each={props.pods}>
            {(p) => (
              <Chip active={p.id === selected()?.id} onClick={() => logPod(p.id)}>
                <span class={"h-1.5 w-1.5 rounded-full " + (({ Running: "bg-emerald-400", Pending: "bg-amber-400", CrashLoopBackOff: "bg-red-400" } as any)[p.status] || "bg-zinc-400")} />
                <span class="font-mono text-[10.5px]">{p.name}</span>
              </Chip>
            )}
          </For>
        </div>
      </Show>
      <Show when={selected()}>{(p) => <LogsPane pod={p()} />}</Show>
    </Show>
  );
}

/* ---------------- Network tab ---------------- */
function NetworkTab(props: { dep: any; svcs: any[] }) {
  const dep = () => props.dep;
  const [svcKey, setSvcKey] = createSignal(props.svcs[0] ? props.svcs[0].ns + "/" + props.svcs[0].name : "");
  const [path, setPath] = createSignal("/health");
  const [busy, setBusy] = createSignal(false);
  createEffect(() => {
    const first = props.svcs[0];
    if (first && !props.svcs.some((s: any) => s.ns + "/" + s.name === svcKey())) setSvcKey(first.ns + "/" + first.name);
  });
  async function runCheck(e: Event) {
    e.preventDefault();
    const rt = getRuntime();
    if (!rt || !svcKey()) return;
    setBusy(true);
    S.ui.check = { output: "> probing " + svcKey() + (path() || "/") + " through the mesh…" };
    try {
      const r = await rt.runCheck(svcKey(), path() || "/");
      S.ui.check = { output: r.output || "(no output)" };
    } catch (err: any) {
      S.ui.check = { output: "probe failed: " + (err?.message || String(err)) };
    } finally {
      setBusy(false);
    }
  }
  const routes = () => buildRoutesExport().services;
  return (
    <div class="grid gap-4 xl:grid-cols-3">
      <div class="min-w-0 space-y-4 xl:col-span-2">
        <CardBox
          title="Service endpoints"
          right={<Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => openModal("service", { depId: dep().id })}><Plus class="size-3" />New service</Button>}
        >
          <Show when={props.svcs.length} fallback={<div class="px-4 py-8 text-center text-[12px] text-muted-foreground">No services select this deployment.</div>}>
            <For each={props.svcs}>
              {(s) => {
                const eps = () => endpointsFor(s);
                const key = s.ns + "/" + s.name;
                return (
                  <div class="border-b border-border/70 px-4 py-3 last:border-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-[12.5px] font-medium text-foreground">{s.name}</span>
                      <Chip>{s.type}</Chip>
                      <span class="font-mono text-[11px] text-muted-foreground">{s.clusterIP}:{s.port}</span>
                      <Button variant="outline" size="sm" class="ml-auto h-6 px-2 text-[10.5px]" onClick={() => openPreview("service", s.id)}><Eye class="size-3" />Preview</Button>
                    </div>
                    <div class="mt-2 flex flex-wrap items-center gap-1.5">
                      <Show when={eps().length} fallback={<span class="text-[11px] text-amber-400">No ready endpoints</span>}>
                        <For each={eps()}>
                          {(e: any) => (
                            <Chip>
                              <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                              <span class="font-mono text-[10.5px]">{e.pod.name}:{e.port}</span>
                            </Chip>
                          )}
                        </For>
                      </Show>
                    </div>
                    <div class="mt-2 flex items-center gap-2">
                      <code class="min-w-0 flex-1 truncate rounded border border-border bg-background/60 px-2 py-1 font-mono text-[10.5px] text-muted-foreground">$MESH_URL/__svc/{key}/</code>
                      <CopyButton text={"$MESH_URL/__svc/" + key + "/"} />
                    </div>
                  </div>
                );
              }}
            </For>
          </Show>
        </CardBox>

        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            <Terminal class="size-3.5 text-blue-400" />Connectivity check
            <HelpPopover title="Connectivity check" label="About connectivity checks" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
              <p>Runs a probe through the mesh route to a ready endpoint.</p>
            </HelpPopover>
          </div>
          <Show when={props.svcs.length} fallback={<div class="text-[11px] text-muted-foreground">Create a service first.</div>}>
            <form class="flex flex-wrap items-center gap-2" onSubmit={runCheck}>
              <select class={inputCls + " h-8 min-w-[130px] flex-1"} value={svcKey()} onChange={(e) => setSvcKey(e.currentTarget.value)}>
                <For each={props.svcs}>{(s) => <option value={s.ns + "/" + s.name}>{s.ns}/{s.name}</option>}</For>
              </select>
              <input class={inputCls + " h-8 w-28"} value={path()} onInput={(e) => setPath(e.currentTarget.value)} />
              <Button type="submit" size="sm" disabled={busy()}><Play class="size-3" />Send</Button>
            </form>
            <div class="relative mt-3">
              <pre class="m-0 max-h-56 overflow-auto rounded-md border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] text-muted-foreground">{S.ui.check?.output || "No probe sent yet."}</pre>
              <CopyButton text={S.ui.check?.output || ""} label="Copy output" class="absolute top-1 right-1" />
            </div>
          </Show>
        </div>
      </div>
      <div class="min-w-0 space-y-4">
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            Routing
            <HelpPopover title="Routing" label="About routing" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
              <p>Pods can call <span class="font-mono text-foreground/80">{dep().name}</span> without knowing a host port. The proxy resolves the service on every request, so scaling is instant.</p>
            </HelpPopover>
          </div>
          <div class="space-y-2">
            <Kv k="Mesh"><span class="font-mono text-[10.5px]">{shortMesh()}</span></Kv>
            <Kv k="Algorithm">round-robin</Kv>
            <Kv k="Endpoints"><span class="font-mono">{Object.values(routes()).reduce((a: number, r: any) => a + r.targets.length, 0)}</span></Kv>
            <Kv k="Namespace"><span class="font-mono">{dep().ns}</span></Kv>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- YAML tab ---------------- */
function YamlTab(props: { dep: any }) {
  const dep = () => props.dep;
  createEffect(() => {
    const d = dep();
    if (S.ui.yamlTarget !== d.id) {
      S.ui.yamlDraft = toYaml(deploymentManifest(d));
      S.ui.yamlTarget = d.id;
    }
  });
  function apply() {
    if (applyYaml(S.ui.yamlDraft || "")) {
      S.ui.yamlTarget = null;
      toast("Manifest applied", "ok");
    }
  }
  return (
    <div class="grid gap-4 xl:grid-cols-3">
      <div class="min-w-0 xl:col-span-2">
        <div class="overflow-hidden rounded-lg border border-border bg-[#0b0e13]">
          <div class="flex items-center gap-2 border-b border-border bg-[#11151b] px-3 py-2">
            <span class="truncate font-mono text-[11px] text-muted-foreground">deployment/{dep().name}.yaml</span>
            <span class="ml-auto flex items-center gap-1.5">
              <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => (S.ui.yamlTarget = null)}>Revert</Button>
              <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => copyText(S.ui.yamlDraft || "", "Manifest copied")}><Copy class="size-3" />Copy</Button>
              <Button size="sm" class="h-6 px-2 text-[10.5px]" onClick={apply}>Apply</Button>
            </span>
          </div>
          <textarea
            spellcheck={false}
            class="yaml-pane h-[460px] w-full resize-y bg-transparent p-3 text-zinc-300 outline-none"
            value={S.ui.yamlDraft || ""}
            onInput={(e) => (S.ui.yamlDraft = e.currentTarget.value)}
          />
        </div>
      </div>
      <div class="min-w-0 space-y-4">
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            Apply semantics
            <HelpPopover title="Apply semantics" label="About apply semantics" class="ml-auto" width="w-[min(310px,calc(100vw-24px))]">
              <p>Editing this manifest patches the deployment: replicas, image, port, env, resources, probes and mounted claims are reconciled. Unknown image names map to <span class="font-mono text-foreground/80">hello-node</span>.</p>
            </HelpPopover>
          </div>
        </div>
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            Equivalent kubectl
            <HelpPopover title="Equivalent kubectl" label="About kubectl apply" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
              <p>The terminal's kubectl applies the same shape locally.</p>
            </HelpPopover>
          </div>
          <div class="relative">
            <pre class="m-0 overflow-x-auto rounded border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] text-muted-foreground">kubectl apply -f - &lt;&lt;'EOF'
{toYaml(deploymentManifest(dep())).split("\n").slice(0, 2).join("\n")}
...
EOF</pre>
            <CopyButton text={"kubectl apply -f - <<'EOF'\n" + toYaml(deploymentManifest(dep()))} label="Copy kubectl command" class="absolute top-1 right-1" />
          </div>
        </div>
      </div>
    </div>
  );
}
