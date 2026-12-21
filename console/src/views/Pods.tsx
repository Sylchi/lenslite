import { For, Show } from "solid-js";
import { S, visiblePods, deploymentById, nodeByName } from "@/lib/store";
import { removePod, restartPod, Controller } from "@/lib/controller";
import { confirmAction, go, logPod, openNodeByName, openPreview } from "@/lib/ui";
import { toast } from "@/lib/toast";
import { ago, bytes } from "@/lib/core";
import { PageHeader, CardBox, EmptyState, StatusPill, Chip, TimeAgo, HelpPopover } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { Box, RefreshCw, Terminal, RotateCw, Trash2, Server, Cpu, HardDrive } from "lucide-solid";

export function PodsView() {
  const pods = () => visiblePods();
  const ownerOf = (p: any) => deploymentById(p.depId)?.name || "";
  const mountsOf = (p: any) => ((p.mounts || deploymentById(p.depId)?.mounts || []) as any[]).map((m: any) => (m.claim || m.name) + ":" + m.mountPath).join(" ");
  const table = createTableController({
    rows: () => pods(),
    columns: [
      { key: "pod", text: (p: any) => p.name, sortBy: (p: any) => p.name },
      { key: "owner", text: ownerOf, sortBy: ownerOf },
      { key: "node", text: (p: any) => p.nodeName || "", sortBy: (p: any) => p.nodeName || "" },
      { key: "ip", text: (p: any) => p.ip || "", sortBy: (p: any) => p.ip || "" },
      { key: "usage", text: (p: any) => (p.status === "Running" ? Math.round(p.cpu || 0) + "m " + bytes(p.mem || 0) : ""), sortBy: (p: any) => p.cpu || 0 },
      { key: "status", text: (p: any) => p.status, sortBy: (p: any) => p.status },
      { key: "ready", text: (p: any) => (p.ready ? "1/1" : "0/1"), sortBy: (p: any) => (p.ready ? 1 : 0) },
      { key: "restarts", text: (p: any) => String(p.restarts || 0), sortBy: (p: any) => p.restarts || 0 },
      { key: "mounts", text: mountsOf, sortBy: (p: any) => mountsOf(p) },
      { key: "age", text: (p: any) => ago(p.createdAt), sortBy: (p: any) => p.createdAt || 0 },
    ],
    initialSort: "age",
    initialDir: "desc",
    pageSize: 10,
  });
  function askDelete(id: string) {
    const p = S.pods.find((x) => x.id === id);
    if (!p) return;
    confirmAction({
      title: "Delete pod", sub: p.name,
      body: "The controller will notice the replica count is short and create a replacement immediately.",
      confirmLabel: "Delete pod",
      onConfirm: () => { const pod = S.pods.find((x) => x.id === id); if (pod) void removePod(pod, "Pod deleted"); },
    });
  }
  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Pods"
        sub={<>{pods().length} pod{pods().length === 1 ? "" : "s"} in <span class="font-mono text-foreground/70">{S.ns}</span></>}
        actions={
          <>
            <HelpPopover title="Pods" label="About pods">
              <p>Each pod is a real Node.js process running in the WebContainer VM. The controller restarts crashed pods, drains terminating ones and keeps the desired replica count.</p>
            </HelpPopover>
            <Button variant="outline" size="sm" onClick={() => { void Controller.reconcile(); toast("Reconciling cluster…", "info"); }}><RefreshCw class="size-3.5" />Reconcile</Button>
          </>
        }
      />
      <Show
        when={pods().length}
        fallback={
          <EmptyState icon={Box} title={"No pods in " + S.ns} body="Pods appear when a deployment is scaled above zero. They are created, restarted and drained by the controller.">
            <Button size="sm" onClick={() => go("deployments")}>Go to deployments</Button>
          </EmptyState>
        }
      >
        <CardBox>
          <TableToolbar table={table} placeholder="Filter pods…" />
          <div class="overflow-x-auto">
            <table class="w-full min-w-[1120px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="pod" class="px-4 py-2.5 font-medium">Pod</SortTh>
                  <SortTh table={table} col="owner" class="px-3 py-2.5 font-medium">Owner</SortTh>
                  <SortTh table={table} col="node" class="px-3 py-2.5 font-medium">Node</SortTh>
                  <SortTh table={table} col="ip" class="px-3 py-2.5 font-medium">Pod IP</SortTh>
                  <SortTh table={table} col="usage" class="px-3 py-2.5 font-medium">CPU / Mem</SortTh>
                  <SortTh table={table} col="status" class="px-3 py-2.5 font-medium">Status</SortTh>
                  <SortTh table={table} col="ready" class="px-3 py-2.5 font-medium">Ready</SortTh>
                  <SortTh table={table} col="restarts" class="px-3 py-2.5 font-medium">Restarts</SortTh>
                  <SortTh table={table} col="mounts" class="px-3 py-2.5 font-medium">Mounts</SortTh>
                  <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                  <th class="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={11} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No pods match “{table.query()}”.</td></tr>}>
                <For each={table.pageRows()}>
                  {(p) => {
                    const dep = () => deploymentById(p.depId);
                    const node = () => nodeByName(p.nodeName);
                    return (
                      <tr class="border-b border-border/60 last:border-0 hover:bg-secondary/30">
                        <td class="px-4 py-2.5">
                          <div class="flex items-center gap-2">
                            <Box class="size-3.5 text-muted-foreground" />
                            <button class="font-mono text-[11.5px] text-foreground hover:text-primary hover:underline" onClick={() => openPreview("pod", p.id)}>{p.name}</button>
                          </div>
                        </td>
                        <td class="px-3 py-2.5 text-[11.5px]">
                          {dep() ? <button class="text-foreground/80 hover:text-primary hover:underline" onClick={() => { S.view = "deployment"; S.detailId = dep()!.id; S.tab = "overview"; }}>{dep()!.name}</button> : <span class="text-muted-foreground">—</span>}
                        </td>
                        <td class="px-3 py-2.5 text-[11.5px]">
                          <Show when={p.nodeName} fallback={<span class="text-amber-400">unscheduled</span>}>
                            <button class="inline-flex items-center gap-1 font-mono text-[11px] text-foreground/80 hover:text-primary hover:underline" onClick={() => openNodeByName(p.nodeName)}>
                              <Server class="size-3 text-muted-foreground" />{p.nodeName}
                            </button>
                          </Show>
                        </td>
                        <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{p.ip || "—"}</td>
                        <td class="px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground">{p.status === "Running" ? Math.round(p.cpu || 0) + "m · " + bytes(p.mem || 0) : "—"}</td>
                        <td class="px-3 py-2.5"><StatusPill status={p.status} /></td>
                        <td class="px-3 py-2.5 text-[11.5px]">{p.ready ? <span class="text-emerald-400">1/1</span> : <span class="text-muted-foreground">0/1</span>}</td>
                        <td class="px-3 py-2.5 font-mono text-[11.5px]"><span class={p.restarts ? "text-amber-400" : "text-muted-foreground"}>{p.restarts || 0}</span></td>
                        <td class="px-3 py-2.5">
                          <div class="flex flex-wrap gap-1">
                            <For each={p.mounts || dep()?.mounts || []}>
                              {(m: any) => <Chip title={m.mountPath} class="font-mono text-[10px]">{m.claim || m.name}:{m.mountPath}</Chip>}
                            </For>
                            <Show when={!(p.mounts || dep()?.mounts || []).length}><span class="text-[11px] text-muted-foreground">—</span></Show>
                          </div>
                        </td>
                        <td class="px-3 py-2.5 text-[11.5px] text-muted-foreground"><TimeAgo ts={p.createdAt} /></td>
                        <td class="px-4 py-2.5">
                          <div class="flex justify-end gap-1">
                            <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => logPod(p.id)}><Terminal class="size-3" />Logs</Button>
                            <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" title="Restart" onClick={() => { if (dep()) { restartPod(p, dep()); toast("Restarting " + p.name, "info"); } }}><RotateCw class="size-3" /></Button>
                            <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" title="Delete" onClick={() => askDelete(p.id)}><Trash2 class="size-3" /></Button>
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
          <TableFooter table={table} noun="pods" />
        </CardBox>
      </Show>
    </div>
  );
}
