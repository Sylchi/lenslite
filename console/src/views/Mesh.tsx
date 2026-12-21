import { For, Show, createSignal, createMemo } from "solid-js";
import { S, visibleServices, endpointsFor, shortMesh } from "@/lib/store";
import { buildRoutesExport } from "@/lib/mutations";
import { getRuntime } from "@/lib/runtime";
import { openModal, openPreview, openDeployment, go } from "@/lib/ui";
import { CardBox, PageHeader, EmptyState, Chip, CopyButton, inputCls, HelpPopover } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { Network, Plus, RefreshCw, Route, Terminal, Info, Eye, Play, Activity, ArrowRight } from "lucide-solid";

const LINE_COLORS = ["#60a5fa", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#22d3ee"];

export function MeshView() {
  const svcs = () => visibleServices();
  const routes = () => {
    const all = buildRoutesExport().services;
    const out: Record<string, any> = {};
    Object.keys(all).forEach((k) => { if (k.startsWith(S.ns + "/")) out[k] = all[k]; });
    return out;
  };
  const keys = () => Object.keys(routes());
  const totalTargets = () => keys().reduce((a, k) => a + routes()[k].targets.length, 0);
  const access = () => (S.access || []).slice().reverse();
  const table = createTableController({
    rows: () => keys().map((k) => ({ key: k, ...routes()[k] })),
    columns: [
      { key: "key", text: (r: any) => r.key, sortBy: (r: any) => r.key },
      { key: "ip", text: (r: any) => r.clusterIP || "", sortBy: (r: any) => r.clusterIP || "" },
      { key: "endpoints", text: (r: any) => r.targets.map((t: any) => t.pod + ":" + t.port).join(" "), sortBy: (r: any) => r.targets.length },
    ],
    pageSize: 10,
  });

  const [svcKey, setSvcKey] = createSignal("");
  const [path, setPath] = createSignal("/health");
  const [busy, setBusy] = createSignal(false);
  const effectiveSvc = () => (svcs().some((s: any) => s.ns + "/" + s.name === svcKey()) ? svcKey() : svcs()[0] ? svcs()[0].ns + "/" + svcs()[0].name : "");
  async function runCheck(e: Event) {
    e.preventDefault();
    const rt = getRuntime();
    if (!rt || !effectiveSvc()) return;
    setBusy(true);
    S.ui.check = { output: "> probing " + effectiveSvc() + (path() || "/") + " through the mesh…" };
    try {
      const r = await rt.runCheck(effectiveSvc(), path() || "/");
      S.ui.check = { output: r.output || "(no output)" };
    } catch (err: any) {
      S.ui.check = { output: "probe failed: " + (err?.message || String(err)) };
    } finally {
      setBusy(false);
    }
  }
  function refreshAccess() {
    const rt = getRuntime();
    if (rt) void rt.readAccessAsync().then((lines) => { S.access = lines.slice(); });
  }

  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Service mesh"
        sub={<>Round-robin routing between containers · <span class="font-mono text-foreground/70">{shortMesh() || "starting…"}</span></>}
        actions={
          <>
            <HelpPopover title="How the mesh works" label="How the mesh works" width="w-[min(370px,calc(100vw-24px))]">
              <p>The console writes a route table whenever pods change; requests to <span class="font-mono text-foreground/80">/__svc/&lt;ns&gt;/&lt;name&gt;/</span> are load balanced round-robin across ready endpoints. The access log records every probe and preview.</p>
            </HelpPopover>
            <Button variant="outline" size="sm" onClick={() => openModal("service")}><Plus class="size-3.5" />New service</Button>
            <Button variant="outline" size="sm" onClick={refreshAccess}><RefreshCw class="size-3.5" />Refresh log</Button>
          </>
        }
      />
      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          <CardBox
            title="Topology"
            right={<div class="flex items-center gap-3 font-mono text-[10.5px] text-muted-foreground"><span>{svcs().length} services</span><span>{totalTargets()} endpoints</span></div>}
            bodyClass="p-2"
          >
            <Topology />
          </CardBox>

          <CardBox title="Routes" right={<span class="font-mono text-[10.5px] text-muted-foreground">{keys().length}</span>}>
            <TableToolbar table={table} placeholder="Filter routes…" />
            <div class="overflow-x-auto">
              <table class="w-full min-w-[560px]">
                <thead>
                  <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <SortTh table={table} col="key" class="px-4 py-2 font-medium">Service</SortTh>
                    <SortTh table={table} col="ip" class="px-3 py-2 font-medium">Cluster IP</SortTh>
                    <SortTh table={table} col="endpoints" class="px-3 py-2 font-medium">Endpoints</SortTh>
                    <th class="px-4 py-2 font-medium"></th>
                  </tr>
                </thead>
                <tbody>
                  <Show when={table.pageRows().length} fallback={<tr><td colspan={4} class="px-4 py-8 text-center text-[12px] text-muted-foreground">{keys().length ? "No routes match “" + table.query() + "”." : "No routes — create a service to publish a deployment."}</td></tr>}>
                    <For each={table.pageRows()}>
                      {(row) => {
                        const k = row.key;
                        const r = () => routes()[k];
                        const svc = () => S.services.find((s: any) => s.ns + "/" + s.name === k);
                        return (
                          <tr class="border-b border-border/60 last:border-0">
                            <td class="px-4 py-2.5 font-mono text-[11.5px] text-foreground/90">{k}</td>
                            <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{r().clusterIP || "—"}</td>
                            <td class="px-3 py-2.5">
                              <div class="flex flex-wrap gap-1">
                                <Show when={r().targets.length} fallback={<span class="text-[11px] text-amber-400">no ready endpoints</span>}>
                                  <For each={r().targets}>
                                    {(t: any) => (
                                      <Chip>
                                        <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                                        <span class="font-mono text-[10px]">{t.pod}:{t.port}</span>
                                      </Chip>
                                    )}
                                  </For>
                                </Show>
                              </div>
                            </td>
                            <td class="px-4 py-2.5 text-right">
                              <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => { const s = svc(); if (s) openPreview("service", s.id); }}><Eye class="size-3" />Open</Button>
                            </td>
                          </tr>
                        );
                      }}
                    </For>
                  </Show>
                </tbody>
              </table>
            </div>
            <TableFooter table={table} noun="routes" />
          </CardBox>
        </div>

        <div class="min-w-0 space-y-4">
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Terminal class="size-3.5 text-blue-400" />Connectivity tester
              <HelpPopover title="Connectivity tester" label="About the connectivity tester" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
                <p>Runs a probe from inside the cluster, through the mesh, to a real endpoint.</p>
              </HelpPopover>
            </div>
            <Show when={svcs().length} fallback={<div class="text-[11px] text-muted-foreground">Create a service first.</div>}>
              <form class="space-y-2" onSubmit={runCheck}>
                <select class={inputCls} value={effectiveSvc()} onChange={(e) => setSvcKey(e.currentTarget.value)}>
                  <For each={svcs()}>{(s: any) => <option value={s.ns + "/" + s.name}>{s.ns}/{s.name}</option>}</For>
                </select>
                <div class="flex gap-2">
                  <input class={inputCls + " min-w-0 flex-1 font-mono"} value={path()} onInput={(e) => setPath(e.currentTarget.value)} />
                  <Button type="submit" size="sm" disabled={busy()}><Play class="size-3" />Send</Button>
                </div>
              </form>
              <div class="relative mt-3">
                <pre class="m-0 max-h-56 overflow-auto rounded-md border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] break-words whitespace-pre-wrap text-muted-foreground">{S.ui.check?.output || "No probe sent yet."}</pre>
                <CopyButton text={S.ui.check?.output || ""} label="Copy output" class="absolute top-1 right-1" />
              </div>
            </Show>
          </div>

          <CardBox
            title="Mesh access log"
            right={<div class="flex items-center gap-1.5"><span class="font-mono text-[10px] text-muted-foreground">{access().length} lines</span><CopyButton text={access().join("\n")} label="Copy access log" /></div>}
          >
            <pre class="log-pane m-0 max-h-[340px] min-h-[120px] overflow-auto p-3 text-muted-foreground">{access().length ? access().join("\n") : "No requests yet — open a preview or run a probe."}</pre>
          </CardBox>
        </div>
      </div>
    </div>
  );
}

function Topology() {
  const svcs = () => visibleServices();
  const layout = createMemo(() => {
    const svcRows: { svc: any; y: number; color: string }[] = [];
    const podRows: { pod: any; y: number }[] = [];
    svcs().forEach((s: any, i: number) => {
      svcRows.push({ svc: s, y: 44 + i * 72, color: LINE_COLORS[i % LINE_COLORS.length] });
      endpointsFor(s).forEach((e: any) => {
        if (!podRows.find((r) => r.pod.id === e.pod.id)) podRows.push({ pod: e.pod, y: 44 + podRows.length * 72 });
      });
    });
    const W = 780, boxW = 252, leftX = 16, rightX = W - 16 - boxW, boxH = 52;
    const H = Math.max(svcRows.length, podRows.length, 1) * 72 + 40;
    return { svcRows, podRows, W, boxW, leftX, rightX, boxH, H };
  });
  const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const dotFor = (status: string) => ({ Running: "#34d399", Pending: "#fbbf24", CrashLoopBackOff: "#f87171", Terminating: "#9ca3af" } as any)[status] || "#9ca3af";

  return (
    <Show
      when={svcs().length}
      fallback={
        <EmptyState icon={Route} title="Nothing to draw yet" body="Create a service and the topology will map it to the pods that back it.">
          <Button size="sm" onClick={() => openModal("service")}><Plus class="size-3.5" />Create service</Button>
        </EmptyState>
      }
    >
      <div class="overflow-x-auto">
        <svg viewBox={`0 0 ${layout().W} ${layout().H}`} class="w-full" style={{ "min-width": "700px" }} role="img" aria-label="Service to pod topology">
          <text x={layout().leftX} y="22" fill="#6b7280" font-size="10" font-weight="600" letter-spacing="1.2">SERVICES</text>
          <text x={layout().rightX} y="22" fill="#6b7280" font-size="10" font-weight="600" letter-spacing="1.2">PODS</text>
          <For each={layout().svcRows}>
            {(row) => (
              <For each={endpointsFor(row.svc)}>
                {(e: any) => {
                  const pr = () => layout().podRows.find((r) => r.pod.id === e.pod.id);
                  const d = () => {
                    const p = pr();
                    if (!p) return "";
                    const x1 = layout().leftX + layout().boxW, y1 = row.y + layout().boxH / 2;
                    const x2 = layout().rightX, y2 = p.y + layout().boxH / 2;
                    const mx = (x1 + x2) / 2;
                    return `M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
                  };
                  return <path d={d()} fill="none" stroke={row.color} stroke-opacity="0.5" stroke-width="1.5" />;
                }}
              </For>
            )}
          </For>
          <For each={layout().svcRows}>
            {(row) => {
              const eps = () => endpointsFor(row.svc).length;
              return (
                <g class="cursor-pointer" onClick={() => openPreview("service", row.svc.id)}>
                  <rect x={layout().leftX} y={row.y} width={layout().boxW} height={layout().boxH} rx="9" fill="#1b2027" stroke="#2f3641" />
                  <rect x={layout().leftX} y={row.y} width="3" height={layout().boxH} rx="2" fill={row.color} />
                  <text x={layout().leftX + 14} y={row.y + 21} fill="#e5e7eb" font-size="12.5" font-weight="600">{trunc(row.svc.name, 26)}</text>
                  <text x={layout().leftX + 14} y={row.y + 38} fill="#8b93a1" font-size="10" font-family="ui-monospace,monospace">{row.svc.clusterIP}:{row.svc.port} · {eps()} ep</text>
                  <circle cx={layout().leftX + layout().boxW - 14} cy={row.y + 16} r="3.5" fill={eps() ? "#34d399" : "#6b7280"} />
                </g>
              );
            }}
          </For>
          <For each={layout().podRows}>
            {(row) => (
              <g class="cursor-pointer" onClick={() => openPreview("pod", row.pod.id)}>
                <rect x={layout().rightX} y={row.y} width={layout().boxW} height={layout().boxH} rx="9" fill="#1b2027" stroke="#2f3641" />
                <text x={layout().rightX + 14} y={row.y + 21} fill="#e5e7eb" font-size="11.5" font-family="ui-monospace,monospace">{trunc(row.pod.name, 27)}</text>
                <text x={layout().rightX + 14} y={row.y + 38} fill="#8b93a1" font-size="10">{row.pod.status} · {row.pod.nodeName || "—"} · :{row.pod.port || "—"}</text>
                <circle cx={layout().rightX + layout().boxW - 14} cy={row.y + 16} r="3.5" fill={dotFor(row.pod.status)} />
              </g>
            )}
          </For>
        </svg>
      </div>
    </Show>
  );
}
