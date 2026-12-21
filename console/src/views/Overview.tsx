import { For, Show } from "solid-js";
import {
  S, visibleDeployments, visiblePods, visibleServices, runningPodsOf, endpointsFor, clusterCapacity, nodeUsageInfo, shortMesh,
} from "@/lib/store";
import { deploySample } from "@/lib/mutations";
import { openModal, openDeployment, go, openPreview } from "@/lib/ui";
import { bytes, ago, fmtCpu, fmtMem, imageRef } from "@/lib/core";
import {
  PageHeader, StatCard, CardBox, UsageBar, StatusPill, ReadyBars, EventDot, Chip, SectionTitle, EmptyState, TimeAgo, HelpPopover, CopyButton,
} from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import {
  Layers, Box, Network, RotateCw, Zap, Plus, Server, Wifi, Route, Activity, Cpu, HardDrive, CircleAlert, ChevronRight, Gauge,
} from "lucide-solid";
import { revealNode } from "@/lib/ui";

export function OverviewView() {
  const deps = () => visibleDeployments();
  const depStatus = (d: any) => { const r = runningPodsOf(d).length; return r === d.replicas && d.replicas > 0 ? "Running" : r ? "Pending" : "Terminating"; };
  const table = createTableController({
    rows: () => deps(),
    columns: [
      { key: "name", text: (d: any) => d.name + " " + imageRef(d), sortBy: (d: any) => d.name },
      { key: "ready", text: (d: any) => runningPodsOf(d).length + "/" + d.replicas, sortBy: (d: any) => (d.replicas ? runningPodsOf(d).length / d.replicas : 0) },
      { key: "status", text: depStatus, sortBy: depStatus },
      { key: "resources", text: (d: any) => (d.resources ? d.resources.cpu + " " + d.resources.memory : ""), sortBy: (d: any) => d.resources?.cpu || "" },
      { key: "age", text: (d: any) => ago(d.createdAt), sortBy: (d: any) => d.createdAt || 0 },
    ],
    initialSort: "age",
    initialDir: "desc",
    pageSize: 5,
    pageSizeOptions: [5, 10, 25],
  });
  const pods = () => visiblePods();
  const svcs = () => visibleServices();
  const desired = () => deps().reduce((a, d) => a + d.replicas, 0);
  const running = () => pods().filter((p) => p.status === "Running").length;
  const restarts = () => pods().reduce((a, p) => a + (p.restarts || 0), 0);
  const warn = () => S.events.filter((e) => e.kind === "Warning").length;
  const cap = () => clusterCapacity();

  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Cluster overview"
        sub={<>lenslite-local · WebContainer · real Node.js pods · namespace <span class="font-mono text-foreground/70">{S.ns}</span></>}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={deploySample}><Zap class="size-3.5 text-amber-400" />Deploy sample</Button>
            <Button size="sm" onClick={() => openModal("deploy")}><Plus class="size-3.5" />New deployment</Button>
          </>
        }
      />

      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Deployments" value={deps().length} sub={"in " + S.ns} icon={Layers} tone="text-blue-400" />
        <StatCard label="Pods" value={<>{running()}<span class="text-[15px] text-muted-foreground">/{desired()}</span></>} sub="ready" icon={Box} tone="text-emerald-400" />
        <StatCard label="Services" value={svcs().length} sub={(() => { const n = svcs().reduce((a, s) => a + endpointsFor(s).length, 0); return n + (n === 1 ? " endpoint" : " endpoints"); })()} icon={Network} tone="text-violet-400" />
        <StatCard label="Restarts" value={restarts()} sub={warn() + " warnings"} icon={RotateCw} tone={restarts() ? "text-amber-400" : "text-muted-foreground"} />
      </div>

      <div class="mt-4 grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          <CardBox
            title="Workloads"
            right={<button class="text-[11.5px] text-primary hover:underline" onClick={() => go("deployments")}>All deployments</button>}
          >
            <Show
              when={deps().length}
              fallback={
                <div class="px-4 py-8">
                  <EmptyState
                    icon={Layers}
                    title={"No workloads in " + S.ns}
                    body="Deploy your first container, or drop in the sample stack to see the whole console light up."
                  >
                    <Button size="sm" onClick={deploySample}>Deploy sample stack</Button>
                    <Button size="sm" variant="outline" onClick={() => openModal("deploy")}>New deployment</Button>
                  </EmptyState>
                </div>
              }
            >
              <TableToolbar table={table} placeholder="Filter workloads…" />
              <div class="overflow-x-auto">
                <table class="w-full min-w-[420px]">
                  <thead>
                    <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                      <SortTh table={table} col="name" class="px-4 py-2 font-medium">Name</SortTh>
                      <SortTh table={table} col="ready" class="px-3 py-2 font-medium">Ready</SortTh>
                      <SortTh table={table} col="status" class="px-3 py-2 font-medium">Status</SortTh>
                      <SortTh table={table} col="resources" class="px-3 py-2 font-medium">CPU / Memory</SortTh>
                      <SortTh table={table} col="age" class="px-3 py-2 font-medium">Age</SortTh>
                    </tr>
                  </thead>
                  <tbody>
                    <Show when={table.pageRows().length} fallback={<tr><td colspan={5} class="px-4 py-8 text-center text-[12px] text-muted-foreground">No workloads match “{table.query()}”.</td></tr>}>
                    <For each={table.pageRows()}>
                      {(d) => {
                        const ready = () => runningPodsOf(d).length;
                        return (
                          <tr class="cursor-pointer border-b border-border/60 transition last:border-0 hover:bg-secondary/40" onClick={() => openDeployment(d.id)}>
                            <td class="px-4 py-2.5">
                              <div class="flex items-center gap-2">
                                <Layers class="size-3.5 text-muted-foreground" />
                                <span class="font-medium text-foreground">{d.name}</span>
                              </div>
                              <div class="mt-0.5 ml-5.5 truncate font-mono text-[10.5px] text-muted-foreground">lens/{d.image}:latest</div>
                            </td>
                            <td class="px-3 py-2.5"><ReadyBars ready={ready()} total={d.replicas} /></td>
                            <td class="px-3 py-2.5">
                              <StatusPill status={ready() === d.replicas && d.replicas > 0 ? "Running" : ready() ? "Pending" : "Terminating"} />
                            </td>
                            <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
                              {d.resources ? d.resources.cpu + " / " + d.resources.memory : "—"}
                            </td>
                            <td class="px-3 py-2.5 text-[11.5px] text-muted-foreground"><TimeAgo ts={d.createdAt} /></td>
                          </tr>
                        );
                      }}
                    </For>
                    </Show>
                  </tbody>
                </table>
              </div>
              <TableFooter table={table} noun="workloads" />
            </Show>
          </CardBox>

          <CardBox
            title="Recent events"
            right={<button class="text-[11.5px] text-primary hover:underline" onClick={() => go("events")}>View all</button>}
          >
            <Show when={S.events.length} fallback={<div class="px-4 py-6 text-center text-[12px] text-muted-foreground">No events yet</div>}>
              <div class="divide-y divide-border/60">
                <For each={S.events.slice(0, 7)}>
                  {(e) => (
                    <div class="flex items-start gap-2.5 px-4 py-2">
                      <EventDot kind={e.kind} />
                      <div class="min-w-0 flex-1">
                        <div class="flex items-baseline gap-2">
                          <span class="text-[12px] text-foreground/85">{e.reason}</span>
                          <span class="truncate font-mono text-[10.5px] text-muted-foreground">{e.obj}</span>
                          <span class="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/70"><TimeAgo ts={e.ts} /></span>
                        </div>
                        <div class="truncate text-[11px] text-muted-foreground">{e.msg}</div>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </CardBox>
        </div>

        <div class="min-w-0 space-y-4">
          <CardBox
            title={<span class="flex items-center gap-2"><Gauge class="size-3.5 text-blue-400" />Cluster capacity</span>}
            right={<span class="font-mono text-[10.5px] text-muted-foreground">{S.nodes.length} nodes</span>}
            bodyClass="p-4 space-y-3"
          >
            <div class="grid grid-cols-2 gap-x-4 gap-y-3">
              <UsageBar label="CPU" value={cap().cpu ? (cap().ucpu / cap().cpu) * 100 : 0} text={fmtCpu(cap().ucpu) + " / " + fmtCpu(cap().cpu)} />
              <UsageBar label="Memory" value={cap().mem ? (cap().umem / cap().mem) * 100 : 0} text={fmtMem(cap().umem) + " / " + fmtMem(cap().mem)} />
              <UsageBar label="GPU" value={cap().gpu ? (cap().ugpu / cap().gpu) * 100 : 100} text={cap().ugpu + " / " + cap().gpu} tone={cap().gpu ? undefined : "bg-secondary"} />
              <UsageBar label="Pods" value={cap().pods ? (cap().upods / cap().pods) * 100 : 0} text={cap().upods + " / " + cap().pods} />
            </div>
            <div class="space-y-1.5 border-t border-border pt-3">
              <For each={S.nodes}>
                {(n) => {
                  const u = () => nodeUsageInfo(n);
                  return (
                    <button
                      class="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition hover:bg-secondary/50"
                      onClick={() => revealNode(n.id)}
                    >
                      <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400")} />
                      <span class="min-w-0 flex-1 truncate text-[12px] text-foreground/85">{n.name}</span>
                      <span class="font-mono text-[10px] text-muted-foreground">{u().cap.gpu ? u().cap.gpu + "×GPU · " : ""}{u().used.pods}p</span>
                      <ChevronRight class="size-3 text-muted-foreground/60" />
                    </button>
                  );
                }}
              </For>
            </div>
          </CardBox>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Route class="size-3.5 text-blue-400" />Service mesh
              <HelpPopover title="Service mesh" label="About the service mesh" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
                <p>Containers resolve each other by <span class="font-mono text-foreground/80">ns/service</span> through a round-robin proxy — no pod names, no host ports.</p>
              </HelpPopover>
            </div>
            <div class="relative">
              <pre class="m-0 overflow-x-auto rounded-md border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] text-muted-foreground">curl $MESH_URL/__svc/{S.ns}/web/health</pre>
              <CopyButton text={"curl $MESH_URL/__svc/" + S.ns + "/web/health"} label="Copy command" class="absolute top-0.5 right-0.5" />
            </div>
            <div class="mt-3 flex items-center gap-2 border-t border-border pt-3 text-[11px] text-muted-foreground">
              <Wifi class="size-3.5 text-emerald-400" />
              <span class="truncate font-mono">{shortMesh()}</span>
            </div>
            <Button variant="outline" size="sm" class="mt-3 w-full" onClick={() => go("network")}>Open network view</Button>
          </div>

          <CardBox title={<span class="flex items-center gap-2"><Server class="size-3.5 text-violet-400" />Nodes</span>} bodyClass="p-3">
            <div class="flex flex-wrap gap-1.5">
              <For each={S.nodes}>
                {(n) => (
                  <Chip onClick={() => revealNode(n.id)} title={n.roles.join(", ")}>
                    <span class={"h-1.5 w-1.5 rounded-full " + (n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400")} />
                    {n.name}
                    {n.capacity ? <span class="text-muted-foreground/70"> · {n.capacity.cpu}c/{n.capacity.memory}</span> : null}
                  </Chip>
                )}
              </For>
            </div>
          </CardBox>
        </div>
      </div>
    </div>
  );
}
