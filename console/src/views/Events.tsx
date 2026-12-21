import { For, Show } from "solid-js";
import { S } from "@/lib/store";
import { Controller } from "@/lib/controller";
import { ago } from "@/lib/core";
import { toast } from "@/lib/toast";
import { PageHeader, CardBox, EmptyState, Chip, EventDot, TimeAgo } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { Activity, RefreshCw } from "lucide-solid";

export function EventsView() {
  const filter = () => S.ui.eventFilter || "all";
  const scoped = () => {
    const q = S.query.trim().toLowerCase();
    return S.events.filter((e) => (filter() === "all" || e.kind === filter()) && (!q || (e.reason + " " + e.obj + " " + e.msg + " " + (e.ns || "")).toLowerCase().includes(q)));
  };
  const table = createTableController({
    rows: () => scoped(),
    columns: [
      { key: "ts", text: (e: any) => ago(e.ts), sortBy: (e: any) => e.ts || 0 },
      { key: "kind", text: (e: any) => e.kind, sortBy: (e: any) => e.kind },
      { key: "ns", text: (e: any) => e.ns || "", sortBy: (e: any) => e.ns || "" },
      { key: "reason", text: (e: any) => e.reason, sortBy: (e: any) => e.reason },
      { key: "obj", text: (e: any) => e.obj, sortBy: (e: any) => e.obj },
      { key: "msg", text: (e: any) => e.msg, sortBy: (e: any) => e.msg },
    ],
    initialSort: "ts",
    initialDir: "desc",
    pageSize: 10,
  });
  const count = (k: string) => S.events.filter((e) => e.kind === k).length;
  const chips = () => [
    { id: "all", label: "All", n: S.events.length },
    { id: "Normal", label: "Normal", n: count("Normal") },
    { id: "Warning", label: "Warnings", n: count("Warning") },
  ];
  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Events"
        sub={<>
          Everything the controller, scheduler, runtime and mesh have reported.
          <Show when={S.events[0]}> · latest <TimeAgo ts={S.events[0].ts} /></Show>
        </>}
        actions={<Button variant="outline" size="sm" onClick={() => { void Controller.reconcile(); toast("Refreshed event stream", "info"); }}><RefreshCw class="size-3.5" />Refresh</Button>}
      />
      <Show
        when={S.events.length}
        fallback={<EmptyState icon={Activity} title="No events" body="Deploy something and the controller will start reporting here." />}
      >
        <CardBox>
          <TableToolbar table={table} placeholder="Filter events…">
            <For each={chips()}>
              {(c) => (
                <Chip active={filter() === c.id} onClick={() => { S.ui.eventFilter = c.id; table.setPage(1); }}>
                  {c.label}
                  <span class="text-muted-foreground">{c.n}</span>
                </Chip>
              )}
            </For>
          </TableToolbar>
          <div class="overflow-x-auto">
            <table class="w-full min-w-[860px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="ts" class="px-4 py-2.5 font-medium">Time</SortTh>
                  <SortTh table={table} col="kind" class="px-3 py-2.5 font-medium">Type</SortTh>
                  <SortTh table={table} col="ns" class="px-3 py-2.5 font-medium">Namespace</SortTh>
                  <SortTh table={table} col="reason" class="px-3 py-2.5 font-medium">Reason</SortTh>
                  <SortTh table={table} col="obj" class="px-3 py-2.5 font-medium">Object</SortTh>
                  <SortTh table={table} col="msg" class="px-4 py-2.5 font-medium">Message</SortTh>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={6} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No events match the current filters.</td></tr>}>
                <For each={table.pageRows()}>
                  {(e: any) => (
                    <tr class="border-b border-border/60 last:border-0 hover:bg-secondary/20">
                      <td class="px-4 py-2.5 font-mono text-[11px] whitespace-nowrap text-muted-foreground"><TimeAgo ts={e.ts} /></td>
                      <td class="px-3 py-2.5">
                        <span class={"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium " + (e.kind === "Warning" ? "bg-amber-500/10 text-amber-300" : "bg-emerald-500/10 text-emerald-300")}>
                          <EventDot kind={e.kind} class="!mt-0" />
                          {e.kind}
                        </span>
                      </td>
                      <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{e.ns || "—"}</td>
                      <td class="px-3 py-2.5 text-[12px] text-foreground/90">{e.reason}</td>
                      <td class="px-3 py-2.5 font-mono text-[11px] text-foreground/70">{e.obj}</td>
                      <td class="px-4 py-2.5 text-[12px] text-muted-foreground">{e.msg}</td>
                    </tr>
                  )}
                </For>
                </Show>
              </tbody>
            </table>
          </div>
          <TableFooter table={table} noun="events" />
        </CardBox>
      </Show>
    </div>
  );
}
