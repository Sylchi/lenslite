import { For, Show } from "solid-js";
import { S, visibleNodes, nodeById, nodeCapacity, nodeUsageInfo, nodeRoleLabel, nodeInternalIP } from "@/lib/store";
import { deleteNode, setNodeSchedulable, drainNode, nodeManifestFor, toYaml } from "@/lib/mutations";
import { Controller } from "@/lib/controller";
import { confirmAction, go, openNode, openPreview } from "@/lib/ui";
import { ago, bytes, fmtCpu, fmtMem, copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import { PageHeader, CardBox, UsageBar, StatusPill, Chip, EmptyState, IconBadge, Kv, CopyButton, TimeAgo, HelpPopover, } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { ClusterAgentPanel } from "@/components/ClusterPanel";
import { Server, Plus, Cpu, MemoryStick, HardDrive, Zap, MapPin, Tag, ArrowLeft, RotateCw, Trash2, ShieldOff, ShieldCheck, Box, Check, AlertTriangle, Gauge, Layers, Activity, } from "lucide-solid";
export function gpuModelOf(n) {
    const l = n?.labels || {};
    const count = parseInt(l["lenslite.io/gpu-count"] || l["nvidia.com/gpu.count"] || n?.capacity?.["nvidia.com/gpu"] || "0", 10) || 0;
    if (!count)
        return "";
    return l["nvidia.com/gpu.product"] || l["lenslite.io/gpu-model"] || "GPU";
}
export function gpuCountOf(n) {
    const l = n?.labels || {};
    return parseInt(l["nvidia.com/gpu.count"] || n?.capacity?.["nvidia.com/gpu"] || "0", 10) || 0;
}
export function memTotalGiB(n) {
    return Math.round(nodeCapacity(n).mem / 1073741824);
}
export function storageTotalGiB(n) {
    return Math.round(nodeCapacity(n).storage / 1073741824);
}
export function NodeHwChips(props) {
    const n = () => props.node;
    return (<div class="flex max-w-[260px] flex-wrap items-center gap-1 2xl:max-w-[320px]" title={"CPU " + (n().capacity?.cpu ?? "?") + " · RAM " + (n().capacity?.memory ?? "?")}>
      <Show when={gpuCountOf(n()) > 0}>
        <Chip title={"GPU: " + gpuModelOf(n())} class="shrink-0 border-violet-500/30 bg-violet-500/10 text-[10px] whitespace-nowrap text-violet-200"><Zap class="size-3 text-violet-300"/>{gpuCountOf(n())}× {gpuModelOf(n())}</Chip>
      </Show>
      <Chip title="Ephemeral storage" class="shrink-0 whitespace-nowrap text-[10px]"><HardDrive class="size-3 text-amber-400"/>{n().capacity?.["ephemeral-storage"] ?? "?"} {n().labels?.["lenslite.io/storage-type"] || ""}</Chip>
      <Chip title="OS / architecture" class="shrink-0 whitespace-nowrap text-[10px]">{n().labels?.["kubernetes.io/os"] || "linux"}/{n().labels?.["kubernetes.io/arch"] || "amd64"}</Chip>
      <span class="hidden 2xl:inline-flex">
        <Chip title="Zone" class="shrink-0 font-mono text-[10px] whitespace-nowrap"><MapPin class="size-3 text-sky-400"/>{n().labels?.["topology.kubernetes.io/zone"] || "—"}</Chip>
      </span>
    </div>);
}
/* ---------------- Nodes list ---------------- */
export function NodesView() {
    const nodes = () => visibleNodes();
    const table = createTableController({
        rows: () => nodes(),
        columns: [
            { key: "name", text: (n) => n.name + " " + nodeInternalIP(n) + " " + (n.nodeInfo?.osImage || ""), sortBy: (n) => n.name },
            { key: "status", text: (n) => (n.unschedulable ? "SchedulingDisabled" : n.status), sortBy: (n) => (n.unschedulable ? "SchedulingDisabled" : n.status) },
            { key: "roles", text: (n) => nodeRoleLabel(n), sortBy: (n) => nodeRoleLabel(n) },
            { key: "cpu", text: (n) => String(nodeUsageInfo(n).cpuPct.toFixed(1)), sortBy: (n) => nodeUsageInfo(n).cpuPct },
            { key: "mem", text: (n) => String(nodeUsageInfo(n).memPct.toFixed(1)), sortBy: (n) => nodeUsageInfo(n).memPct },
            { key: "gpu", text: (n) => String(nodeUsageInfo(n).cap.gpu), sortBy: (n) => nodeUsageInfo(n).cap.gpu },
            { key: "storage", text: (n) => n.capacity?.["ephemeral-storage"] || "", sortBy: (n) => n.capacity?.["ephemeral-storage"] || "" },
            { key: "pods", text: (n) => nodeUsageInfo(n).used.pods + "/" + nodeUsageInfo(n).cap.pods, sortBy: (n) => nodeUsageInfo(n).used.pods },
            { key: "hw", text: (n) => [n.capacity?.cpu, n.capacity?.memory, gpuCountOf(n) ? gpuCountOf(n) + "x " + gpuModelOf(n) : "", n.labels?.["topology.kubernetes.io/zone"] || ""].join(" "), sortBy: (n) => gpuCountOf(n) },
            { key: "age", text: (n) => ago(n.createdAt), sortBy: (n) => n.createdAt || 0 },
        ],
        pageSize: 10,
    });
    function askDelete(id) {
        const n = nodeById(id);
        if (!n)
            return;
        const pods = S.pods.filter((p) => p.nodeName === n.name && p.status !== "Terminating").length;
        confirmAction({
            title: "Delete node", sub: n.name,
            body: <>Removing <span class="font-mono text-foreground">{n.name}</span> evicts its <span class="font-mono text-foreground">{pods}</span> pod(s); the controller will reschedule them onto remaining capacity.</>,
            confirmLabel: "Delete node",
            onConfirm: () => deleteNode(id),
        });
    }
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Nodes" sub={<>{S.nodes.length} node{S.nodes.length === 1 ? "" : "s"} · {fmtCpu(S.nodes.reduce((a, n) => a + nodeCapacity(n).cpu, 0))} CPU · {fmtMem(S.nodes.reduce((a, n) => a + nodeCapacity(n).mem, 0))} RAM · {S.nodes.reduce((a, n) => a + nodeCapacity(n).gpu, 0)} GPU</>} actions={<>
            <HelpPopover title="Scheduling" label="About the scheduler" width="w-[min(380px,calc(100vw-24px))]">
              <p>The scheduler places pods by CPU request, memory request, GPU count and pod capacity, preferring the least-utilised fitting node. Control-plane nodes carry a NoSchedule taint.</p>
            </HelpPopover>
            <Button variant="outline" size="sm" onClick={() => { void Controller.reconcile(); toast("Reconciling cluster…", "info"); }}><RotateCw class="size-3.5"/>Reconcile</Button>
            <Button size="sm" onClick={() => import("@/lib/ui").then((m) => m.openModal("node"))}><Plus class="size-3.5"/>Add node</Button>
          </>}/>
      <div class="mb-4"><ClusterAgentPanel /></div>
      <Show when={nodes().length} fallback={<EmptyState icon={Server} title="No nodes match" body="Add a node to give the scheduler somewhere to place pods."/>}>
        <CardBox>
          <TableToolbar table={table} placeholder="Filter nodes…"/>
          <div class="overflow-x-auto">
            <table class="w-full min-w-[820px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="name" class="px-4 py-2.5 font-medium">Node</SortTh>
                  <SortTh table={table} col="status" class="px-3 py-2.5 font-medium">Status</SortTh>
                  <SortTh table={table} col="roles" class="hidden px-3 py-2.5 font-medium 2xl:table-cell">Roles</SortTh>
                  <SortTh table={table} col="cpu" class="px-3 py-2.5 font-medium">CPU</SortTh>
                  <SortTh table={table} col="mem" class="px-3 py-2.5 font-medium">Memory</SortTh>
                  <SortTh table={table} col="gpu" class="hidden px-3 py-2.5 font-medium 2xl:table-cell">GPU</SortTh>
                  <SortTh table={table} col="storage" class="hidden px-3 py-2.5 font-medium 2xl:table-cell">Storage</SortTh>
                  <SortTh table={table} col="pods" class="px-3 py-2.5 font-medium">Pods</SortTh>
                  <SortTh table={table} col="hw" class="hidden px-3 py-2.5 font-medium xl:table-cell">Hardware capabilities</SortTh>
                  <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                  <th scope="col" class="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={11} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No nodes match “{table.query()}”.</td></tr>}>
                <For each={table.pageRows()}>
                  {(n) => {
            const u = () => nodeUsageInfo(n);
            return (<tr tabindex="0" class="cursor-pointer border-b border-border/60 last:border-0 hover:bg-secondary/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 focus-visible:outline-none" onClick={() => openNode(n.id)} onKeyDown={(e) => {
              if (e.target !== e.currentTarget)
                  return;
              if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openNode(n.id);
              }
          }}>
                        <td class="px-4 py-3">
                          <div class="flex items-center gap-2.5">
                            <IconBadge class="size-8"><Server class="size-4"/></IconBadge>
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5">
                                <span class="truncate font-mono text-[12px] font-medium text-foreground">{n.name}</span>
                                <Show when={n.managedBy === "cluster-agent"}><Chip title="Node record lives in etcd under /lenslite/nodes/ and is attached to a liveness lease" class="shrink-0 px-1.5 py-0 text-[9px]">etcd</Chip></Show>
                              </div>
                              <div class="truncate font-mono text-[10.5px] text-muted-foreground" title={(n.nodeInfo?.osImage || "Linux") + " · " + nodeRoleLabel(n)}>{nodeInternalIP(n)} · {nodeRoleLabel(n)}</div>
                            </div>
                          </div>
                        </td>
                        <td class="px-3 py-3">
                          <StatusPill status={n.unschedulable ? "Pending" : n.status} label={n.unschedulable ? "SchedulingDisabled" : n.status}/>
                        </td>
                        <td class="hidden px-3 py-3 text-[11.5px] text-muted-foreground 2xl:table-cell">{nodeRoleLabel(n)}</td>
                        <td class="px-3 py-3" style={{ "min-width": "148px" }}>
                          <UsageBar label="cpu" value={u().cpuPct} text={u().used.cpu + "m / " + fmtCpu(u().cap.cpu)}/>
                        </td>
                        <td class="px-3 py-3" style={{ "min-width": "148px" }}>
                          <UsageBar label="mem" value={u().memPct} text={(u().used.mem >= 1073741824 ? (u().used.mem / 1073741824).toFixed(1) + " GiB" : Math.round(u().used.mem / 1048576) + " MiB") + " / " + (u().cap.mem >= 1073741824 ? Math.round(u().cap.mem / 1073741824) + " GiB" : Math.round(u().cap.mem / 1048576) + " MiB")}/>
                        </td>
                        <td class="hidden px-3 py-3 font-mono text-[11px] 2xl:table-cell">
                          <Show when={u().cap.gpu} fallback={<span class="text-muted-foreground">—</span>}>
                            <span class="text-violet-300">{u().used.gpu}/{u().cap.gpu}</span>
                            <div class="text-[10px] text-muted-foreground">{gpuModelOf(n)}</div>
                          </Show>
                        </td>
                        <td class="hidden px-3 py-3 font-mono text-[11px] text-muted-foreground 2xl:table-cell">
                          {n.capacity?.["ephemeral-storage"] || "—"}
                          <div class="text-[10px]">{n.labels?.["lenslite.io/storage-type"] || ""}</div>
                        </td>
                        <td class="px-3 py-3 font-mono text-[11px] text-muted-foreground">
                          {u().used.pods}/{u().cap.pods}
                        </td>
                        <td class="hidden px-3 py-3 xl:table-cell"><NodeHwChips node={n}/></td>
                        <td class="px-3 py-3 text-[11.5px] whitespace-nowrap text-muted-foreground"><TimeAgo ts={n.createdAt}/></td>
                        <td class="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                          <div class="flex justify-end gap-1">
                            <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" title={n.unschedulable ? "Uncordon node" : "Cordon node"} aria-label={(n.unschedulable ? "Uncordon node " : "Cordon node ") + n.name} onClick={() => { setNodeSchedulable(n.id, !!n.unschedulable); toast(n.unschedulable ? "Uncordoned " + n.name : "Cordoned " + n.name, "ok"); }}>
                              {n.unschedulable ? <ShieldCheck class="size-3"/> : <ShieldOff class="size-3"/>}
                              {n.unschedulable ? "Uncordon" : "Cordon"}
                            </Button>
                            <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" title="Delete node" aria-label={"Delete node " + n.name} onClick={() => askDelete(n.id)}><Trash2 class="size-3"/></Button>
                          </div>
                        </td>
                      </tr>);
        }}
                </For>
                </Show>
              </tbody>
            </table>
          </div>
          <TableFooter table={table} noun="nodes"/>
        </CardBox>
      </Show>
    </div>);
}
/* ---------------- Node detail ---------------- */
export function NodeDetailView() {
    const node = () => nodeById(S.detailId);
    return (<Show when={node()} fallback={<div class="mx-auto w-full max-w-[1400px] px-4 py-5">
          <EmptyState icon={AlertTriangle} title="Node not found" body="It may have been removed. Head back to the node list.">
            <Button size="sm" variant="outline" onClick={() => go("nodes")}>Back to nodes</Button>
          </EmptyState>
        </div>}>
      {(n) => {
            const u = () => nodeUsageInfo(n());
            const pods = () => S.pods.filter((p) => p.nodeName === n().name && p.status !== "Terminating");
            const podTable = createTableController({
                rows: () => pods(),
                columns: [
                    { key: "pod", text: (p) => p.name, sortBy: (p) => p.name },
                    { key: "ns", text: (p) => p.ns, sortBy: (p) => p.ns },
                    { key: "status", text: (p) => p.status, sortBy: (p) => p.status },
                    { key: "ip", text: (p) => p.ip || "", sortBy: (p) => p.ip || "" },
                    { key: "usage", text: (p) => (p.status === "Running" ? Math.round(p.cpu || 0) + "m " + bytes(p.mem || 0) : ""), sortBy: (p) => p.cpu || 0 },
                    { key: "requests", text: (p) => { const d = S.deployments.find((x) => x.id === p.depId); return (d?.resources?.cpu || "100m") + " " + (d?.resources?.memory || "128Mi"); }, sortBy: (p) => p.name },
                ],
                pageSize: 10,
            });
            const labels = () => Object.entries(n().labels || {});
            const tabs = () => [
                { id: "overview", label: "Overview" },
                { id: "pods", label: "Pods", count: pods().length },
                { id: "labels", label: "Labels & Taints", count: labels().length },
                { id: "yaml", label: "YAML" },
            ];
            function askDelete() {
                confirmAction({
                    title: "Delete node", sub: n().name,
                    body: <>Removing <span class="font-mono text-foreground">{n().name}</span> evicts its <span class="font-mono text-foreground">{pods().length}</span> pod(s); the controller will reschedule them onto remaining capacity.</>,
                    confirmLabel: "Delete node",
                    onConfirm: () => deleteNode(n().id),
                });
            }
            function askDrain() {
                confirmAction({
                    title: "Drain node", sub: n().name,
                    body: <>Marks the node unschedulable and evicts its <span class="font-mono text-foreground">{pods().length}</span> pod(s). The controller recreates them on other nodes.</>,
                    confirmLabel: "Drain node",
                    danger: true,
                    onConfirm: () => void drainNode(n().id),
                });
            }
            return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <div class="mb-4">
              <button class="mb-3 flex items-center gap-1 text-[11.5px] text-muted-foreground transition hover:text-foreground" onClick={() => go("nodes")}>
                <ArrowLeft class="size-3.5"/>Nodes
              </button>
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="flex min-w-0 items-center gap-3">
                  <IconBadge class="size-10 rounded-lg"><Server class="size-5"/></IconBadge>
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <h1 class="truncate font-mono text-[19px] font-semibold tracking-tight text-foreground">{n().name}</h1>
                      <StatusPill status={n().unschedulable ? "Pending" : n().status} label={n().unschedulable ? "SchedulingDisabled" : n().status}/>
                      <For each={n().roles || []}>{(r) => <Chip>{r}</Chip>}</For>
                    </div>
                    <div class="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                      <span class="font-mono">{nodeInternalIP(n())}</span>
                      <span>·</span>
                      <span>kubelet {n().nodeInfo?.kubeletVersion || "v1.31.0"}</span>
                      <span>·</span>
                      <span>{n().nodeInfo?.osImage || "Linux"} · {n().nodeInfo?.architecture || "amd64"}</span>
                      <span>·</span>
                      <span>joined <TimeAgo ts={n().createdAt}/></span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <Button variant="outline" size="sm" onClick={() => { setNodeSchedulable(n().id, !!n().unschedulable); toast(n().unschedulable ? "Uncordoned " + n().name : "Cordoned " + n().name, "ok"); }}>
                    {n().unschedulable ? <ShieldCheck class="size-3.5"/> : <ShieldOff class="size-3.5"/>}
                    {n().unschedulable ? "Uncordon" : "Cordon"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={askDrain}><Layers class="size-3.5"/>Drain</Button>
                  <Button variant="destructive" size="icon-sm" class="size-8" title="Delete node" onClick={askDelete} aria-label="Delete node"><Trash2 class="size-3.5"/></Button>
                </div>
              </div>
            </div>

            <div class="mb-4 flex items-center gap-1 overflow-x-auto border-b border-border">
              <For each={tabs()}>
                {(t) => (<button class={"relative px-3 py-2 text-[12.5px] font-medium whitespace-nowrap transition " + (S.tab === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground/80")} onClick={() => (S.tab = t.id)}>
                    {t.label}
                    <Show when={t.count != null}><span class="ml-1.5 rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{t.count}</span></Show>
                    <Show when={S.tab === t.id}><span class="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-primary"/></Show>
                  </button>)}
              </For>
            </div>

            <Show when={S.tab === "overview"}>
              <div class="grid gap-4 xl:grid-cols-3">
                <div class="min-w-0 space-y-4 xl:col-span-2">
                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Gauge class="size-3.5 text-blue-400"/>Resource usage &amp; allocation</div>
                    <div class="grid grid-cols-2 gap-x-5 gap-y-4">
                      <UsageBar label="CPU requests" value={u().cpuPct} text={fmtCpu(u().used.cpu) + " / " + fmtCpu(u().cap.cpu)}/>
                      <UsageBar label="Memory requests" value={u().memPct} text={fmtMem(u().used.mem) + " / " + fmtMem(u().cap.mem)}/>
                      <UsageBar label="GPU" value={u().gpuPct} text={u().used.gpu + " / " + u().cap.gpu + (u().cap.gpu ? " allocated" : " (none)")} tone={u().cap.gpu ? "bg-violet-500/80" : "bg-secondary"}/>
                      <UsageBar label="Pods" value={u().podPct} text={u().used.pods + " / " + u().cap.pods}/>
                    </div>
                  </div>

                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Cpu class="size-3.5 text-emerald-400"/>Hardware capabilities</div>
                    <div class="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
                      <Kv k="CPU cores" mono>{n().capacity?.cpu} cores ({fmtCpu(u().cap.cpu)})</Kv>
                      <Kv k="Memory (RAM)" mono>{n().capacity?.memory} ({fmtMem(u().cap.mem)})</Kv>
                      <Kv k="GPU" mono>{gpuCountOf(n()) ? gpuCountOf(n()) + "× " + gpuModelOf(n()) : "none"}</Kv>
                      <Kv k="GPU allocatable" mono>{n().allocatable?.["nvidia.com/gpu"] || "0"}</Kv>
                      <Kv k="Ephemeral storage" mono>{n().capacity?.["ephemeral-storage"]} ({n().labels?.["lenslite.io/storage-type"] || "disk"})</Kv>
                      <Kv k="Operating system" mono>{n().labels?.["kubernetes.io/os"] || "linux"} · {n().nodeInfo?.osImage || "Linux"}</Kv>
                      <Kv k="Architecture" mono>{n().labels?.["kubernetes.io/arch"] || "amd64"}</Kv>
                      <Kv k="Zone / Region" mono>{n().labels?.["topology.kubernetes.io/zone"] || "—"} / {n().labels?.["topology.kubernetes.io/region"] || "—"}</Kv>
                      <Kv k="Instance type" mono>{n().labels?.["node.kubernetes.io/instance-type"] || "—"}</Kv>
                      <Kv k="Internal IP" mono>{nodeInternalIP(n())}</Kv>
                      <Kv k="Pod CIDR" mono>10.42.{n().podNet ?? 0}.0/24</Kv>
                      <Kv k="Container runtime" mono>{n().nodeInfo?.containerRuntimeVersion || "containerd://1.7.13"}</Kv>
                      <Kv k="Kernel" mono>{n().nodeInfo?.kernelVersion || "6.8.0-lenslite"}</Kv>
                      <Kv k="Max pods" mono>{n().capacity?.pods || "110"}</Kv>
                    </div>
                  </div>

                  <CardBox title="Capacity & allocatable">
                    <div class="overflow-x-auto">
                      <table class="w-full min-w-[420px]">
                        <thead>
                          <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                            <th scope="col" class="px-4 py-2 font-medium">Resource</th>
                            <th scope="col" class="px-3 py-2 font-medium">Capacity</th>
                            <th scope="col" class="px-3 py-2 font-medium">Allocatable</th>
                            <th scope="col" class="px-4 py-2 font-medium">Requested by pods</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={[
                    ["cpu", n().capacity?.cpu + " cores", (n().allocatable?.cpu || n().capacity?.cpu) + " cores", fmtCpu(u().used.cpu)],
                    ["memory", n().capacity?.memory, n().allocatable?.memory || n().capacity?.memory, fmtMem(u().used.mem)],
                    ["ephemeral-storage", n().capacity?.["ephemeral-storage"] || "—", n().allocatable?.["ephemeral-storage"] || n().capacity?.["ephemeral-storage"] || "—", "—"],
                    ["pods", String(n().capacity?.pods || 110), String(n().allocatable?.pods || 110), String(u().used.pods)],
                    ...(u().cap.gpu ? [["nvidia.com/gpu", String(n().capacity?.["nvidia.com/gpu"]), String(n().allocatable?.["nvidia.com/gpu"] || n().capacity?.["nvidia.com/gpu"]), String(u().used.gpu)]] : []),
                ]}>
                            {(row) => (<tr class="border-b border-border/60 last:border-0">
                                <td class="px-4 py-2 font-mono text-[11.5px] text-foreground/90">{row[0]}</td>
                                <td class="px-3 py-2 font-mono text-[11.5px] text-muted-foreground">{row[1]}</td>
                                <td class="px-3 py-2 font-mono text-[11.5px] text-muted-foreground">{row[2]}</td>
                                <td class="px-4 py-2 font-mono text-[11.5px] text-foreground/80">{row[3]}</td>
                              </tr>)}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </CardBox>
                </div>

                <div class="min-w-0 space-y-4">
                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Activity class="size-3.5 text-emerald-400"/>Conditions</div>
                    <div class="space-y-2">
                      <For each={n().conditions || []}>
                        {(c) => (<div class="flex items-start gap-2">
                            <span class={"mt-0.5 " + (c.status === "True" && c.type === "Ready" || c.status === "False" && c.type !== "Ready" ? "text-emerald-400" : "text-amber-400")}>
                              {c.status === "True" && c.type === "Ready" || c.status === "False" && c.type !== "Ready" ? <Check class="size-3.5"/> : <AlertTriangle class="size-3.5"/>}
                            </span>
                            <div class="min-w-0 flex-1">
                              <div class="flex justify-between text-[11.5px]"><span class="text-foreground/85">{c.type}</span><span class="font-mono text-[10.5px] text-muted-foreground">{c.status}</span></div>
                              <div class="font-mono text-[10px] text-muted-foreground">{c.reason}{c.message ? " · " + c.message : ""}</div>
                            </div>
                          </div>)}
                      </For>
                    </div>
                  </div>

                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><MapPin class="size-3.5 text-sky-400"/>Addresses</div>
                    <dl class="space-y-2">
                      <For each={n().addresses || []}>{(a) => <Kv k={a.type} mono>{a.address}</Kv>}</For>
                    </dl>
                  </div>

                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Box class="size-3.5 text-violet-400"/>Pods on this node</div>
                    <Show when={pods().length} fallback={<div class="text-[11.5px] text-muted-foreground">No pods scheduled here.</div>}>
                      <div class="space-y-1.5">
                        <For each={pods()}>
                          {(p) => (<button class="flex w-full items-center gap-2 rounded-md border border-border bg-background/40 px-2 py-1.5 text-left transition hover:border-primary/40" onClick={() => openPreview("pod", p.id)}>
                              <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (p.status === "Running" ? "bg-emerald-400" : p.status === "Pending" ? "bg-amber-400" : "bg-red-400")}/>
                              <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/85">{p.name}</span>
                              <span class="font-mono text-[10px] text-muted-foreground">{p.ip || ""}</span>
                            </button>)}
                        </For>
                      </div>
                    </Show>
                  </div>
                </div>
              </div>
            </Show>

            <Show when={S.tab === "pods"}>
              <Show when={pods().length} fallback={<EmptyState icon={Box} title="No pods on this node" body="Scale a deployment up and the scheduler will place pods on nodes with free capacity."/>}>
                <CardBox title="Pods" right={<span class="font-mono text-[11px] text-muted-foreground">{u().used.pods} / {u().cap.pods} slots used</span>}>
                  <TableToolbar table={podTable} placeholder="Filter pods…"/>
                  <div class="overflow-x-auto">
                    <table class="w-full min-w-[760px]">
                      <thead>
                        <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                          <SortTh table={podTable} col="pod" class="px-4 py-2 font-medium">Pod</SortTh>
                          <SortTh table={podTable} col="ns" class="px-3 py-2 font-medium">Namespace</SortTh>
                          <SortTh table={podTable} col="status" class="px-3 py-2 font-medium">Status</SortTh>
                          <SortTh table={podTable} col="ip" class="px-3 py-2 font-medium">Pod IP</SortTh>
                          <SortTh table={podTable} col="usage" class="px-3 py-2 font-medium">CPU / Mem</SortTh>
                          <SortTh table={podTable} col="requests" class="px-3 py-2 font-medium">Requests</SortTh>
                          <th scope="col" class="px-4 py-2 text-right font-medium"><span class="sr-only">Actions</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        <Show when={podTable.pageRows().length} fallback={<tr><td colspan={7} class="px-4 py-8 text-center text-[12px] text-muted-foreground">No pods match “{podTable.query()}”.</td></tr>}>
                        <For each={podTable.pageRows()}>
                          {(p) => (<tr class="border-b border-border/60 last:border-0">
                              <td class="px-4 py-2.5 font-mono text-[11.5px] text-foreground/90">{p.name}</td>
                              <td class="px-3 py-2.5 text-[11.5px] text-muted-foreground">{p.ns}</td>
                              <td class="px-3 py-2.5"><StatusPill status={p.status}/></td>
                              <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.ip || "—"}</td>
                              <td class="px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground">{p.status === "Running" ? Math.round(p.cpu || 0) + "m · " + bytes(p.mem || 0) : "—"}</td>
                              <td class="px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground">{S.deployments.find((d) => d.id === p.depId)?.resources?.cpu || "100m"} · {S.deployments.find((d) => d.id === p.depId)?.resources?.memory || "128Mi"}</td>
                              <td class="px-4 py-2.5 text-right">
                                <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => openPreview("pod", p.id)}>Inspect</Button>
                              </td>
                            </tr>)}
                        </For>
                        </Show>
                      </tbody>
                    </table>
                  </div>
                  <TableFooter table={podTable} noun="pods"/>
                </CardBox>
              </Show>
            </Show>

            <Show when={S.tab === "labels"}>
              <div class="grid gap-4 xl:grid-cols-3">
                <div class="min-w-0 xl:col-span-2">
                  <CardBox title="Labels" right={<span class="font-mono text-[11px] text-muted-foreground">{labels().length} labels</span>}>
                    <div class="overflow-x-auto">
                      <table class="w-full">
                        <tbody>
                          <For each={labels()}>
                            {([k, v]) => (<tr class="border-b border-border/60 last:border-0">
                                <td class="w-1/2 px-4 py-2 font-mono text-[11.5px] break-all text-muted-foreground">{k}</td>
                                <td class="px-4 py-2 font-mono text-[11.5px] break-all text-foreground/90">{v === "" ? <span class="text-muted-foreground/60">(empty)</span> : v}</td>
                              </tr>)}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </CardBox>
                </div>
                <div class="min-w-0 space-y-4">
                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Tag class="size-3.5 text-blue-400"/>Taints</div>
                    <Show when={(n().taints || []).length} fallback={<div class="text-[11.5px] text-muted-foreground">No taints — any fitting pod can schedule here.</div>}>
                      <For each={n().taints}>
                        {(t) => (<div class="mb-1.5 rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-2 font-mono text-[11px]">
                            <span class="text-amber-300">{t.key}</span>
                            {t.value ? <span class="text-muted-foreground">={t.value}</span> : null}
                            <span class="text-muted-foreground">:{t.effect}</span>
                          </div>)}
                      </For>
                    </Show>
                  </div>
                  <div class="rounded-xl border border-border bg-card p-4">
                    <div class="mb-2 text-[12.5px] font-medium text-foreground">Scheduling</div>
                    <p class="text-[11.5px] leading-relaxed text-muted-foreground">
                      {n().unschedulable
                    ? "This node is cordoned: existing pods keep running, but new pods will not be scheduled here."
                    : (n().taints || []).some((t) => t.effect === "NoSchedule")
                        ? "Tainted NoSchedule: pods without a matching toleration are not scheduled here."
                        : "Schedulable: the scheduler may place pods here when CPU, memory, GPU and pod slots fit."}
                    </p>
                  </div>
                </div>
              </div>
            </Show>

            <Show when={S.tab === "yaml"}>
              <NodeYamlTab node={n()}/>
            </Show>
          </div>);
        }}
    </Show>);
}
function NodeYamlTab(props) {
    const n = () => props.node;
    return (<div class="grid gap-4 xl:grid-cols-3">
      <div class="min-w-0 xl:col-span-2">
        <div class="overflow-hidden rounded-lg border border-border bg-[#0b0e13]">
          <div class="flex items-center gap-2 border-b border-border bg-[#11151b] px-3 py-2">
            <span class="font-mono text-[11px] text-muted-foreground">node/{n().name}.yaml</span>
            <span class="ml-auto flex items-center gap-1.5">
              <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => copyText(toYaml(nodeManifestFor(n())), "Node manifest copied")}>Copy</Button>
            </span>
          </div>
          <pre class="yaml-pane m-0 h-[480px] overflow-auto p-3 text-zinc-300">{toYaml(nodeManifestFor(n()))}</pre>
        </div>
      </div>
      <div class="min-w-0 space-y-4">
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            Node object
            <HelpPopover title="Node object" label="About the node manifest" class="ml-auto" width="w-[min(310px,calc(100vw-24px))]">
              <p>This is the live manifest returned by <span class="font-mono text-foreground/80">kubectl get node {n().name} -o yaml</span>, including hardware labels, capacity, allocatable, conditions and taints.</p>
            </HelpPopover>
          </div>
        </div>
        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
            Equivalent kubectl
            <CopyButton text={"kubectl describe node " + n().name + "\nkubectl top node " + n().name + "\nkubectl cordon " + n().name + "\nkubectl drain " + n().name} label="Copy commands" class="ml-auto"/>
          </div>
          <pre class="overflow-x-auto rounded border border-border bg-background/60 p-2 font-mono text-[10.5px] text-muted-foreground">kubectl describe node {n().name}
kubectl top node {n().name}
kubectl cordon {n().name}
kubectl drain {n().name}</pre>
        </div>
      </div>
    </div>);
}
