import { For, Show } from "solid-js";
import { S, visibleServices, endpointsFor } from "@/lib/store";
import { deleteService } from "@/lib/mutations";
import { confirmAction, openModal, openPreview } from "@/lib/ui";
import { ago } from "@/lib/core";
import { PageHeader, CardBox, EmptyState, Chip, IconBadge, TimeAgo, HelpPopover } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { Network, Plus, Eye, Trash2 } from "lucide-solid";
export function ServicesView() {
    const svcs = () => visibleServices();
    const epsText = (s) => endpointsFor(s).map((e) => e.pod.name + ":" + e.port).join(" ");
    const table = createTableController({
        rows: () => svcs(),
        columns: [
            { key: "name", text: (s) => s.name + " " + s.ns + " " + (s.depName || ""), sortBy: (s) => s.name },
            { key: "type", text: (s) => s.type, sortBy: (s) => s.type },
            { key: "ip", text: (s) => s.clusterIP, sortBy: (s) => s.clusterIP },
            { key: "port", text: (s) => s.port + " -> " + s.targetPort, sortBy: (s) => s.port },
            { key: "endpoints", text: epsText, sortBy: (s) => endpointsFor(s).length },
            { key: "age", text: (s) => ago(s.createdAt), sortBy: (s) => s.createdAt || 0 },
        ],
        pageSize: 10,
    });
    function askDelete(id) {
        const s = S.services.find((x) => x.id === id);
        if (!s)
            return;
        confirmAction({
            title: "Delete service", sub: s.ns + "/" + s.name,
            body: <>The deployment keeps running. Anything calling <span class="font-mono text-foreground">{s.ns}/{s.name}</span> will start getting 404s.</>,
            confirmLabel: "Delete service",
            onConfirm: () => deleteService(id),
        });
    }
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Services" sub={<>{svcs().length} service{svcs().length === 1 ? "" : "s"} in <span class="font-mono text-foreground/70">{S.ns}</span></>} actions={<>
            <HelpPopover title="Services" label="About services">
              <p>Endpoints are derived from running pods — scale a deployment and routing follows automatically.</p>
            </HelpPopover>
            <Button size="sm" onClick={() => openModal("service")}><Plus class="size-3.5"/>Create service</Button>
          </>}/>
      <Show when={svcs().length} fallback={<EmptyState icon={Network} title={"No services in " + S.ns} body="A service gives a deployment a stable name, a cluster IP and round-robin endpoints. Other containers call it through the mesh.">
            <Button size="sm" onClick={() => openModal("service")}><Plus class="size-3.5"/>Create service</Button>
          </EmptyState>}>
        <CardBox>
          <TableToolbar table={table} placeholder="Filter services…"/>
          <div class="overflow-x-auto">
            <table class="w-full min-w-[980px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="name" class="px-4 py-2.5 font-medium">Name</SortTh>
                  <SortTh table={table} col="type" class="px-3 py-2.5 font-medium">Type</SortTh>
                  <SortTh table={table} col="ip" class="px-3 py-2.5 font-medium">Cluster IP</SortTh>
                  <SortTh table={table} col="port" class="px-3 py-2.5 font-medium">Port</SortTh>
                  <SortTh table={table} col="endpoints" class="px-3 py-2.5 font-medium">Endpoints</SortTh>
                  <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                  <th scope="col" class="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={7} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No services match “{table.query()}”.</td></tr>}>
                <For each={table.pageRows()}>
                  {(s) => {
            const eps = () => endpointsFor(s);
            return (<tr tabindex="0" class="cursor-pointer border-b border-border/60 last:border-0 hover:bg-secondary/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 focus-visible:outline-none" onClick={() => openPreview("service", s.id)} onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPreview("service", s.id); } }}>
                        <td class="px-4 py-3">
                          <div class="flex items-center gap-2.5">
                            <IconBadge tone="border-violet-500/25 bg-violet-500/10 text-violet-300"><Network class="size-3.5"/></IconBadge>
                            <div>
                              <div class="font-medium text-foreground">{s.name}</div>
                              <div class="font-mono text-[10.5px] text-muted-foreground">{s.ns} → {s.depName}</div>
                            </div>
                          </div>
                        </td>
                        <td class="px-3 py-3"><Chip>{s.type}</Chip></td>
                        <td class="px-3 py-3 font-mono text-[11.5px] text-foreground/70">{s.clusterIP}</td>
                        <td class="px-3 py-3 font-mono text-[11.5px]">{s.port} <span class="text-muted-foreground/60">→</span> {s.targetPort}</td>
                        <td class="px-3 py-3">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <Show when={eps().length} fallback={<><span class="h-1.5 w-1.5 rounded-full bg-zinc-600"/><span class="text-[11px] text-muted-foreground">0</span></>}>
                              <For each={eps()}>
                                {(e) => (<Chip title={e.pod.name + ":" + e.port}>
                                    <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"/>
                                    <span class="font-mono text-[10px]">{e.pod.name}:{e.port}</span>
                                  </Chip>)}
                              </For>
                            </Show>
                          </div>
                        </td>
                        <td class="px-3 py-3 text-[11.5px] text-muted-foreground"><TimeAgo ts={s.createdAt}/></td>
                        <td class="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                          <div class="flex justify-end gap-1">
                            <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => openPreview("service", s.id)}><Eye class="size-3"/>Open</Button>
                            <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" title="Delete service" aria-label={"Delete service " + s.name} onClick={() => askDelete(s.id)}><Trash2 class="size-3"/></Button>
                          </div>
                        </td>
                      </tr>);
        }}
                </For>
                </Show>
              </tbody>
            </table>
          </div>
          <TableFooter table={table} noun="services"/>
        </CardBox>
      </Show>
    </div>);
}
