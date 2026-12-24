import { createEffect, createMemo, createSignal, on, For, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { S, shortMesh, visiblePods, visibleDeployments, visibleServices, visibleVolumes, nodeUsageInfo, nodeCapacity, deploymentById, podById, volumeById, endpointsFor, volEntries, volBytes, } from "@/lib/store";
import { storageSyncSummary } from "@/lib/storage-sync";
import { initTerminal, clearTerminalScreen, focusTerm, restartShell, fitAndFocusTerm, fitTerm, TERM, terminalRun, termFontSize, setTermFontSize, adjustTermFontSize, termReady, terminalTranscript, } from "@/lib/terminal";
import { terminalHeightPct, setTerminalHeightPct, terminalMinimized, setTerminalMinimized, terminalTab, setTerminalTab, terminalLogPod, setTerminalLogPod, terminalLogSource, setTerminalLogSource, terminalDataView, setTerminalDataView, } from "@/lib/ui";
import { copyText, ago, bytes } from "@/lib/core";
import { CopyButton, HelpPopover } from "@/components/common";
import { Popover, PopoverTrigger, PopoverContent, PopoverPortal } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, } from "@/components/ui/dropdown-menu";
import { Terminal as TerminalIcon, Trash2, RotateCw, Maximize2, Minimize2, Minus, Plus, ChevronDown, Play, Type, MoreVertical, ScrollText, Search, Copy, ArrowDownToLine, Pause, Activity, Database, Table2, Smartphone, Wifi, Power, Boxes, Layers, Network, HardDrive, Server, } from "lucide-solid";
const QUICK = [
    { cmd: "kubectl get all", label: "Everything" },
    { cmd: "kubectl get pods -A -o wide", label: "Pods" },
    { cmd: "kubectl top nodes", label: "Top nodes" },
    { cmd: "kubectl describe node lens-gpu-1", label: "GPU node" },
    { cmd: "kubectl apply -f manifests/greeter.yaml", label: "Apply YAML" },
    { cmd: "ls /volumes/default/web-content", label: "Volume files" },
    { cmd: "node -e \"console.log(process.version)\"", label: "Node.js" },
];
const H_MIN = 22;
const H_MAX = 100;
const iconBtn = "inline-flex h-7 items-center justify-center gap-1 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground";
const tabBtn = "inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition-colors ";
const toolbarBtn = "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[10.5px] transition-colors ";
/* ============================================================
   Terminal Logs view — pod stdout and device/signal/boot logs
   ============================================================ */
const LOG_SOURCES = [
    { id: "pod", label: "Pod", icon: ScrollText },
    { id: "device", label: "Device", icon: Smartphone },
    { id: "signal", label: "Signal", icon: Wifi },
    { id: "boot", label: "Boot", icon: Power },
];
function clockTime(ts) {
    if (!ts)
        return "—";
    try {
        return new Date(ts).toLocaleTimeString([], { hour12: false });
    }
    catch {
        return String(ts);
    }
}
function logStatusDot(status) {
    return status === "Running" ? "bg-emerald-400" : status === "Pending" ? "bg-amber-400" : status === "CrashLoopBackOff" ? "bg-red-400" : "bg-zinc-500";
}
function TerminalLogs() {
    const source = () => terminalLogSource();
    const pods = createMemo(() => S.pods
        .filter((p) => p.status !== "Terminating")
        .slice()
        .sort((a, b) => (a.ns + "/" + a.name).localeCompare(b.ns + "/" + b.name)));
    const selected = () => pods().find((p) => p.id === terminalLogPod()) || pods()[0];
    const [filter, setFilter] = createSignal("");
    let pre;
    const raw = () => {
        if (source() === "pod")
            return selected()?.logs || [];
        if (source() === "device")
            return (S.deviceLog || []).map((l) => `${clockTime(l.ts)}  [${l.kind || "device"}]  ${l.text || ""}`);
        if (source() === "signal")
            return (S.signalLog || []).map((l) => `${clockTime(l.ts)}  [${l.kind || "signal"}]  ${l.from ? "from " + l.from + " · " : ""}${l.summary || ""}`);
        return (S.bootLog || []).map((l, i) => `${String(i + 1).padStart(3, "0")}  ${l}`);
    };
    const lines = () => {
        const q = filter().trim().toLowerCase();
        const arr = raw();
        return q ? arr.filter((l) => String(l).toLowerCase().includes(q)) : arr;
    };
    const text = () => lines().join("\n");
    const emptyText = () => {
        switch (source()) {
            case "device": return "No device activity logged yet.";
            case "signal": return "No wake signals received yet.";
            case "boot": return "No boot output captured yet.";
            default: return "No pods running in this cluster yet — deploy a workload and its stdout will stream here.";
        }
    };
    createEffect(() => {
        const n = raw().length;
        const id = selected()?.id;
        const f = filter();
        const src = source();
        const follow = S.ui.followLogs !== false;
        void n;
        void id;
        void f;
        void src;
        if (!pre || !follow || src !== "pod")
            return;
        requestAnimationFrame(() => {
            if (pre)
                pre.scrollTop = pre.scrollHeight;
        });
    });
    return (<div class="flex min-h-0 flex-1 flex-col bg-[#0b0e13]">
      <div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/55 bg-[#11151b] px-3 py-1.5">
        <div class="flex shrink-0 items-center gap-0.5 rounded-lg bg-background/40 p-0.5" role="tablist" aria-label="Log source">
          <For each={LOG_SOURCES}>
            {(src) => (<button type="button" role="tab" aria-selected={source() === src.id} title={"Show " + src.label + " logs"} class={tabBtn + (source() === src.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={() => { setTerminalLogSource(src.id); setFilter(""); }}>
                <src.icon class="size-3"/>{src.label}
              </button>)}
          </For>
        </div>
        <Show when={source() === "pod"}>
          <div class="flex min-w-0 items-center gap-1.5">
            <Show when={selected()}>
              <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + logStatusDot(selected()?.status || "")}/>
            </Show>
            <select aria-label="Pod logs source" class="h-7 max-w-[270px] min-w-0 rounded-md bg-background/55 px-2 font-mono text-[10.5px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/35" value={selected()?.id || ""} onChange={(e) => setTerminalLogPod(e.currentTarget.value || null)}>
              <Show when={!pods().length}>
                <option value="">No pods available</option>
              </Show>
              <For each={pods()}>
                {(p) => (<option value={p.id}>
                    {p.ns}/{p.name} · {p.status}
                  </option>)}
              </For>
            </select>
          </div>
        </Show>
        <div class="relative min-w-[120px] flex-1 sm:max-w-[240px]">
          <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/60">
            <Search class="size-3"/>
          </span>
          <input value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} placeholder="Filter log lines…" aria-label="Filter log lines" autocomplete="off" class="h-7 w-full rounded-md bg-background/50 pr-2 pl-7 font-mono text-[10.5px] text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/35"/>
        </div>
        <div class="ml-auto flex items-center gap-1">
          <Show when={source() === "pod"}>
            <button type="button" class={toolbarBtn + (S.ui.followLogs === false ? "text-muted-foreground hover:bg-secondary/70 hover:text-foreground" : "bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/15")} title={S.ui.followLogs === false ? "Resume auto-scroll" : "Pause auto-scroll"} onClick={() => (S.ui.followLogs = S.ui.followLogs === false)}>
              <Show when={S.ui.followLogs === false} fallback={<><ArrowDownToLine class="size-3"/>Follow</>}>
                <Pause class="size-3"/>Paused
              </Show>
            </button>
          </Show>
          <CopyButton text={text()} label="Copy logs" class="size-7"/>
          <span class="ml-1 hidden font-mono text-[10px] text-muted-foreground/70 md:inline">
            {lines().length}{filter().trim() ? " / " + raw().length : ""} lines
          </span>
        </div>
      </div>
      <div class="relative min-h-0 flex-1 overflow-hidden">
        <Show when={source() !== "pod" || selected()} fallback={<div class="grid h-full place-items-center px-4 text-center text-[11.5px] text-muted-foreground">
              {emptyText()}
            </div>}>
          <Show when={raw().length} fallback={<div class="grid h-full place-items-center px-4 text-center text-[11.5px] text-muted-foreground">{raw().length ? emptyText() : "Waiting for output…"}</div>}>
            <pre ref={pre} class="log-pane m-0 h-full overflow-auto p-3 text-zinc-300">
              {text() || "No log lines match the filter."}
            </pre>
          </Show>
        </Show>
      </div>
    </div>);
}
/* ============================================================
   Events tab — dense event stream table
   ============================================================ */
function TerminalEvents() {
    const [kind, setKind] = createSignal("all");
    const [filter, setFilter] = createSignal("");
    const rows = createMemo(() => {
        const q = filter().trim().toLowerCase();
        return S.events.filter((e) => (kind() === "all" || e.kind === kind())
            && (!q || (e.reason + " " + e.obj + " " + e.msg + " " + (e.ns || "") + " " + e.kind).toLowerCase().includes(q)));
    });
    const count = (k) => S.events.filter((e) => e.kind === k).length;
    const filters = () => [
        { id: "all", label: "All", n: S.events.length },
        { id: "Warning", label: "Warnings", n: count("Warning") },
        { id: "Normal", label: "Normal", n: count("Normal") },
    ];
    return (<div class="flex min-h-0 flex-1 flex-col bg-[#0b0e13]">
      <div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/55 bg-[#11151b] px-3 py-1.5">
        <div class="flex shrink-0 items-center gap-0.5 rounded-lg bg-background/40 p-0.5">
          <For each={filters()}>
            {(f) => (<button type="button" class={tabBtn + (kind() === f.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={() => setKind(f.id)}>
                {f.label}<span class="font-mono text-[10px] text-muted-foreground">{f.n}</span>
              </button>)}
          </For>
        </div>
        <div class="relative min-w-[120px] flex-1 sm:max-w-[240px]">
          <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/60"><Search class="size-3"/></span>
          <input value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} placeholder="Filter events…" aria-label="Filter events" autocomplete="off" class="h-7 w-full rounded-md bg-background/50 pr-2 pl-7 font-mono text-[10.5px] text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/35"/>
        </div>
        <span class="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/70">{rows().length} rows</span>
        <CopyButton text={JSON.stringify(rows(), null, 2)} label="Copy events" class="size-7"/>
      </div>
      <div class="min-h-0 flex-1 overflow-auto">
        <Show when={rows().length} fallback={<div class="grid h-full place-items-center px-4 py-8 text-center text-[11.5px] text-muted-foreground">No events match the current filters.</div>}>
          <table class="w-full min-w-[760px] border-collapse text-left">
            <thead class="sticky top-0 z-10 bg-[#0f1319]">
              <tr class="border-b border-border/55 text-[10px] tracking-wide text-muted-foreground/80 uppercase">
                <th class="px-3 py-2 font-medium">Time</th>
                <th class="px-2 py-2 font-medium">Type</th>
                <th class="px-2 py-2 font-medium">Namespace</th>
                <th class="px-2 py-2 font-medium">Reason</th>
                <th class="px-2 py-2 font-medium">Object</th>
                <th class="px-3 py-2 font-medium">Message</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(e) => (<tr class="border-b border-border/40 last:border-0 hover:bg-secondary/20">
                    <td class="px-3 py-1.5 font-mono text-[10.5px] whitespace-nowrap text-muted-foreground" title={new Date(e.ts).toLocaleString()}>{clockTime(e.ts)}</td>
                    <td class="px-2 py-1.5 whitespace-nowrap">
                      <span class={"inline-flex items-center gap-1 text-[10.5px] font-medium " + (e.kind === "Warning" ? "text-amber-300" : "text-emerald-300")}>
                        <span class={"size-1.5 rounded-full " + (e.kind === "Warning" ? "bg-amber-400" : "bg-emerald-400")}/>{e.kind}
                      </span>
                    </td>
                    <td class="px-2 py-1.5 font-mono text-[10.5px] text-muted-foreground">{e.ns || "—"}</td>
                    <td class="px-2 py-1.5 text-[11px] text-foreground/90">{e.reason}</td>
                    <td class="px-2 py-1.5 font-mono text-[10.5px] text-foreground/70">{e.obj}</td>
                    <td class="px-3 py-1.5 text-[11px] text-muted-foreground">{e.msg}</td>
                  </tr>)}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </div>);
}
/* ============================================================
   Data tab — dense cluster tables
   ============================================================ */
const DATA_VIEWS = [
    { id: "pods", label: "Pods", icon: Boxes },
    { id: "deployments", label: "Deployments", icon: Layers },
    { id: "services", label: "Services", icon: Network },
    { id: "nodes", label: "Nodes", icon: Server },
    { id: "volumes", label: "Volumes", icon: Database },
    { id: "devices", label: "Devices", icon: Smartphone },
    { id: "storage", label: "Storage sync", icon: HardDrive },
];
function dataTable(view) {
    switch (view) {
        case "pods":
            return {
                columns: ["Namespace", "Pod", "Status", "Node", "Restarts", "Image"],
                rows: visiblePods().map((p) => [p.ns, p.name, p.status, p.nodeName || "—", String(p.restarts || 0), p.image || "—"]),
            };
        case "deployments":
            return {
                columns: ["Namespace", "Deployment", "Ready", "Image", "Port", "Replicas"],
                rows: visibleDeployments().map((d) => [d.ns, d.name, String(S.pods.filter((p) => p.depId === d.id && p.status === "Running").length) + "/" + d.replicas, d.image || "—", String(d.port || "—"), String(d.replicas)]),
            };
        case "services":
            return {
                columns: ["Namespace", "Service", "ClusterIP", "Port", "Endpoints", "Selector"],
                rows: visibleServices().map((s) => [s.ns, s.name, s.clusterIP || "—", String(s.port || "—"), String(endpointsFor(s).length), s.selector || "—"]),
            };
        case "nodes":
            return {
                columns: ["Node", "Status", "Role", "CPU", "Memory", "GPU", "Internal IP"],
                rows: S.nodes.map((n) => {
                    const u = nodeUsageInfo(n);
                    const cap = u.cap;
                    return [n.name, n.status || "Ready", (n.roles || ["node"]).join(","), Math.round(u.used.cpu) + "m / " + Math.round(cap.cpu) + "m", bytes(u.used.mem) + " / " + bytes(cap.mem), String(cap.gpu || 0), (n.addresses || []).find((a) => a.type === "InternalIP")?.address || "—"];
                }),
            };
        case "volumes":
            return {
                columns: ["Namespace", "Claim", "StorageClass", "Capacity", "Files", "Bytes", "Bound pods"],
                rows: visibleVolumes().map((v) => [v.ns, v.name, v.storageClass || "—", v.capacity || "—", String(volEntries(v.ns, v.name).length), String(volBytes(v.ns, v.name)), String(S.pods.filter((p) => (p.mounts || []).some((m) => m.claim === v.name)).length)]),
            };
        case "devices":
            return {
                columns: ["Name", "State", "Kind", "Identity", "Last seen", "E2E key"],
                rows: (S.devices || []).map((d) => [d.name || "device", d.state || "Unknown", d.kind || "browser", (d.id || "").slice(0, 18), d.lastSeen ? clockTime(d.lastSeen) : "—", d.e2ePub ? d.e2ePub.slice(0, 16) + "…" : "—"]),
            };
        case "storage": {
            const sum = storageSyncSummary();
            return {
                columns: ["Peer", "Files", "Last sync", "Result", "Direction"],
                rows: [
                    ...sum.peerDetails.map((p) => [p.id.slice(0, 18), String(Object.keys(p.files || {}).length || "—"), p.lastSyncAt ? ago(p.lastSyncAt) : "—", p.lastResult || "—", p.direction || "bidirectional"]),
                    ...(sum.peerDetails.length ? [] : [[
                            "local store",
                            String(sum.files),
                            sum.lastSyncAt ? ago(sum.lastSyncAt) : "—",
                            sum.lastResult || (sum.enabled ? "ready" : "disabled"),
                            sum.bytes + " bytes · " + sum.tombstones + " tombstones",
                        ]]),
                ],
            };
        }
        default:
            return { columns: [], rows: [] };
    }
}
function TerminalData() {
    const view = () => terminalDataView();
    const [filter, setFilter] = createSignal("");
    const table = createMemo(() => dataTable(view()));
    const rows = createMemo(() => {
        const q = filter().trim().toLowerCase();
        const r = table().rows;
        return q ? r.filter((row) => row.some((cell) => String(cell).toLowerCase().includes(q))) : r;
    });
    const viewLabel = () => DATA_VIEWS.find((v) => v.id === view())?.label || "Data";
    return (<div class="flex min-h-0 flex-1 flex-col bg-[#0b0e13]">
      <div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/55 bg-[#11151b] px-3 py-1.5">
        <div class="flex min-w-0 flex-wrap items-center gap-0.5 rounded-lg bg-background/40 p-0.5" role="tablist" aria-label="Data table">
          <For each={DATA_VIEWS}>
            {(v) => (<button type="button" role="tab" aria-selected={view() === v.id} class={tabBtn + (view() === v.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={() => { setTerminalDataView(v.id); setFilter(""); }}>
                <v.icon class="size-3"/>{v.label}
              </button>)}
          </For>
        </div>
        <div class="relative min-w-[120px] flex-1 sm:max-w-[220px]">
          <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/60"><Search class="size-3"/></span>
          <input value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} placeholder={"Filter " + viewLabel().toLowerCase() + "…"} aria-label="Filter data rows" autocomplete="off" class="h-7 w-full rounded-md bg-background/50 pr-2 pl-7 font-mono text-[10.5px] text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:ring-2 focus-visible:ring-ring/35"/>
        </div>
        <span class="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/70">{rows().length} rows</span>
        <CopyButton text={JSON.stringify({ view: view(), columns: table().columns, rows: rows() }, null, 2)} label={"Copy " + viewLabel()} class="size-7"/>
      </div>
      <div class="min-h-0 flex-1 overflow-auto">
        <Show when={rows().length} fallback={<div class="grid h-full place-items-center px-4 py-8 text-center text-[11.5px] text-muted-foreground">No rows in {viewLabel().toLowerCase()} for this filter.</div>}>
          <table class="w-full border-collapse text-left">
            <thead class="sticky top-0 z-10 bg-[#0f1319]">
              <tr class="border-b border-border/55 text-[10px] tracking-wide text-muted-foreground/80 uppercase">
                <For each={table().columns}>{(c) => <th class="px-3 py-2 font-medium whitespace-nowrap">{c}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(row) => (<tr class="border-b border-border/40 last:border-0 hover:bg-secondary/20">
                    <For each={row}>
                      {(cell, i) => (<td class={"px-3 py-1.5 font-mono text-[10.5px] whitespace-nowrap " + (i() === 0 ? "text-muted-foreground" : "text-foreground/80")}>{cell}</td>)}
                    </For>
                  </tr>)}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </div>);
}
export function TerminalView(props) {
    let host;
    let panel;
    let drag = null;
    let restorePct = 56;
    const full = () => terminalHeightPct() >= 99.5;
    const ready = () => termReady();
    const tab = () => terminalTab();
    function toggleFull() {
        if (full()) {
            setTerminalHeightPct(restorePct, true);
        }
        else {
            restorePct = terminalHeightPct();
            setTerminalHeightPct(100, true);
        }
        requestAnimationFrame(() => fitTerm());
    }
    function onDragStart(ev) {
        if (ev.button !== 0)
            return;
        const parent = panel?.parentElement;
        if (!parent)
            return;
        const h = parent.getBoundingClientRect().height;
        if (h < 1)
            return;
        drag = { startY: ev.clientY, startPct: terminalHeightPct(), hostH: h };
        try {
            ev.currentTarget.setPointerCapture(ev.pointerId);
        }
        catch {
            /* noop */
        }
        document.body.style.cursor = "row-resize";
        document.body.style.userSelect = "none";
    }
    function onDragMove(ev) {
        if (!drag)
            return;
        const next = drag.startPct + ((drag.startY - ev.clientY) / drag.hostH) * 100;
        setTerminalHeightPct(Math.max(H_MIN, Math.min(H_MAX, next)));
    }
    function onDragEnd(ev) {
        if (!drag)
            return;
        drag = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        try {
            ev.currentTarget.releasePointerCapture(ev.pointerId);
        }
        catch {
            /* noop */
        }
        setTerminalHeightPct(terminalHeightPct(), true);
        requestAnimationFrame(() => fitTerm());
    }
    function onHandleKey(e) {
        if (e.key === "ArrowUp") {
            e.preventDefault();
            setTerminalHeightPct(Math.min(H_MAX, terminalHeightPct() + 5), true);
        }
        else if (e.key === "ArrowDown") {
            e.preventDefault();
            setTerminalHeightPct(Math.max(H_MIN, terminalHeightPct() - 5), true);
        }
        else if (e.key === "Home") {
            e.preventDefault();
            setTerminalHeightPct(H_MAX, true);
        }
        else if (e.key === "End") {
            e.preventDefault();
            if (!full())
                restorePct = terminalHeightPct();
            setTerminalHeightPct(56, true);
        }
        else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleFull();
        }
        requestAnimationFrame(() => fitTerm());
    }
    function showShell() {
        setTerminalTab("shell");
        requestAnimationFrame(() => fitAndFocusTerm());
    }
    function blurTerm() {
        if (TERM.term) {
            try {
                TERM.term.blur();
            }
            catch {
                /* noop */
            }
        }
    }
    function showLogs() {
        setTerminalTab("logs");
        blurTerm();
    }
    function showTab(next) {
        setTerminalTab(next);
        blurTerm();
    }
    createEffect(on(terminalMinimized, (min) => {
        if (min) {
            if (TERM.term) {
                try {
                    TERM.term.blur();
                }
                catch {
                    /* noop */
                }
            }
            return;
        }
        if (props.active) {
            if (tab() === "shell")
                fitAndFocusTerm();
        }
    }));
    createEffect(on(() => props.active, (active) => {
        if (!active) {
            if (TERM.term) {
                try {
                    TERM.term.blur();
                }
                catch {
                    /* noop */
                }
            }
            return;
        }
        if (!TERM.term && host)
            initTerminal(host);
        if (tab() === "shell")
            fitAndFocusTerm();
    }));
    createEffect(on(tab, (t) => {
        if (!props.active || terminalMinimized())
            return;
        if (t === "shell")
            fitAndFocusTerm();
        else if (TERM.term) {
            try {
                TERM.term.blur();
            }
            catch {
                /* noop */
            }
        }
    }));
    return (<div ref={panel} data-minimized={terminalMinimized() ? "true" : "false"} class="terminal-panel absolute inset-x-0 bottom-0 z-20 flex min-h-0 flex-col overflow-hidden border-t border-border/45 bg-background" style={{
            display: props.active ? "flex" : "none",
            height: terminalMinimized() ? "32px" : terminalHeightPct() + "%",
            "min-height": terminalMinimized() ? "32px" : "160px",
        }}>
      <Show when={!terminalMinimized()} fallback={<button title="Restore terminal (Ctrl+J)" onClick={() => setTerminalMinimized(false)} class="flex h-full w-full items-center justify-center gap-2 bg-[#0e1218] font-mono text-[10.5px] text-muted-foreground transition hover:bg-secondary/70 hover:text-foreground">
            <span class="h-[3px] w-10 rounded-full bg-white/15"/>
            <TerminalIcon class="size-3 text-emerald-400"/>
            Terminal minimized · Ctrl+J to restore
          </button>}>
      {/* Drag handle: resize the terminal panel, double-click toggles full height */}
      <div role="separator" aria-orientation="horizontal" aria-label="Resize terminal panel" aria-valuemin={H_MIN} aria-valuemax={H_MAX} aria-valuenow={Math.round(terminalHeightPct())} tabIndex={0} title="Drag to resize · double-click to toggle full height" onPointerDown={onDragStart} onPointerMove={onDragMove} onPointerUp={onDragEnd} onPointerCancel={onDragEnd} onDblClick={toggleFull} onKeyDown={onHandleKey} class="group relative flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center bg-[#0e1218] outline-none select-none hover:bg-secondary/70 focus-visible:bg-secondary/70">
        <span class="h-[3px] w-16 rounded-full bg-white/15 transition group-hover:bg-primary/80 group-active:bg-primary"/>
        <span class="pointer-events-none absolute right-3 font-mono text-[9px] text-muted-foreground/70 opacity-0 transition group-hover:opacity-100">
          {Math.round(terminalHeightPct())}% · drag to resize · double-click full height
        </span>
      </div>

      {/* Compact single-row header */}
      <div class="flex h-10 shrink-0 items-center gap-1.5 overflow-hidden border-b border-border/55 bg-[#12161c] px-2 sm:gap-2 sm:px-3">
        <span class="hidden size-6 shrink-0 place-items-center rounded-md bg-emerald-500/12 text-emerald-400 sm:grid">
          <TerminalIcon class="size-3.5"/>
        </span>
        <span class="hidden shrink-0 text-[12.5px] font-medium whitespace-nowrap text-foreground md:inline">Terminal</span>
        <Show when={!ready()}>
          <span title="starting shell…" class="flex shrink-0 items-center gap-1 text-[10px] whitespace-nowrap text-amber-300">
            <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400"/>
            <span class="hidden sm:inline">starting…</span>
          </span>
        </Show>
        <div class="ml-1 flex h-7 shrink-0 items-center gap-0.5 rounded-lg bg-background/40 p-0.5" role="tablist" aria-label="Terminal view">
          <button type="button" role="tab" aria-selected={tab() === "shell"} aria-label="Shell" title="Interactive shell" class={tabBtn + (tab() === "shell" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={showShell}>
            <TerminalIcon class="size-3"/><span class="hidden sm:inline">Shell</span>
          </button>
          <button type="button" role="tab" aria-selected={tab() === "logs"} aria-label="Logs" title="Pod, device, signal and boot logs" class={tabBtn + (tab() === "logs" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={showLogs}>
            <ScrollText class="size-3"/><span class="hidden sm:inline">Logs</span>
          </button>
          <button type="button" role="tab" aria-selected={tab() === "events"} aria-label="Events" title="Cluster event stream" class={tabBtn + (tab() === "events" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={() => showTab("events")}>
            <Activity class="size-3"/><span class="hidden sm:inline">Events</span>
          </button>
          <button type="button" role="tab" aria-selected={tab() === "data"} aria-label="Data" title="Dense cluster data tables" class={tabBtn + (tab() === "data" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")} onClick={() => showTab("data")}>
            <Table2 class="size-3"/><span class="hidden sm:inline">Data</span>
          </button>
        </div>
        <span class="hidden min-w-0 flex-1 truncate pl-1 font-mono text-[10px] text-muted-foreground/70 lg:inline">
          ns {S.ns} · mesh {shortMesh() || "starting…"}
        </span>
        <div class="ml-auto flex shrink-0 items-center gap-1">
          <Show when={tab() === "shell"}>
            <Popover placement="bottom-end" gutter={6}>
              <PopoverTrigger type="button" title="Quick commands" aria-label="Quick commands" class={iconBtn + " px-2 text-[11px]"}>
                <Play class="size-3 text-emerald-400"/>
                <span class="hidden md:inline">Quick run</span>
                <ChevronDown class="size-3 opacity-60"/>
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent class="w-[min(430px,calc(100vw-24px))] p-1.5">
                  <div class="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground/70 uppercase">Quick commands</div>
                  <For each={QUICK}>
                    {(q) => (<div class="group flex items-center gap-1 rounded-md px-1 transition hover:bg-secondary/60">
                        <button type="button" title={"Run: " + q.cmd} class="flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5 text-left" onClick={() => {
                setTerminalTab("shell");
                terminalRun(q.cmd);
            }}>
                          <Play class="size-3 shrink-0 text-muted-foreground/60 group-hover:text-emerald-400"/>
                          <span class="min-w-0 flex-1">
                            <span class="block truncate font-mono text-[10.5px] text-foreground/85">{q.cmd}</span>
                            <span class="block truncate text-[10px] text-muted-foreground/70">{q.label}</span>
                          </span>
                        </button>
                        <CopyButton text={q.cmd} label="Copy command"/>
                      </div>)}
                  </For>
                </PopoverContent>
              </PopoverPortal>
            </Popover>
          </Show>

          <div class="hidden sm:contents"><HelpPopover title="Terminal & pod logs" label="Terminal help" placement="bottom" width="w-[min(390px,calc(100vw-24px))]">
            <div class="space-y-2">
              <p>
                kubectl and the shell run on the cluster runtime. Scripts live under{" "}
                <span class="font-mono text-foreground/80">/work</span>; mounted claims under{" "}
                <span class="font-mono text-foreground/80">/volumes/&lt;ns&gt;/&lt;claim&gt;</span>.
                Namespace <span class="font-mono text-foreground/80">{S.ns}</span> · mesh{" "}
                <span class="font-mono text-foreground/80">{shortMesh() || "starting…"}</span>.
              </p>
              <p>
                <span class="text-foreground/85">Logs</span> streams pod stdout plus device, wake-signal and boot logs.
                <span class="text-foreground/85">Events</span> is the cluster event stream and
                <span class="text-foreground/85">Data</span> holds dense tables for pods, deployments, services, nodes, volumes, devices and storage sync.
              </p>
              <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border pt-2 font-mono text-[10.5px]">
                <span class="text-foreground/80">Drag top edge</span><span>resize · double-click = full height</span>
                <span class="text-foreground/80">Ctrl+J</span><span>minimize / restore terminal</span>
                <span class="text-foreground/80">Tab / ↑ ↓</span><span>complete · history</span>
                <span class="text-foreground/80">Ctrl+Shift+C V</span><span>copy / paste selection</span>
                <span class="text-foreground/80">Ctrl + wheel</span><span>zoom · Ctrl+L clears screen</span>
              </div>
            </div>
          </HelpPopover></div>

          <div class="hidden sm:contents"><Popover placement="bottom-end" gutter={6}>
            <PopoverTrigger type="button" class={iconBtn} title="Terminal font size" aria-label="Terminal font size">
              <Type class="size-3.5"/>
            </PopoverTrigger>
            <PopoverPortal>
              <PopoverContent class="w-auto p-2">
                <div class="flex items-center gap-1">
                  <button type="button" title="Smaller text (Ctrl+-)" aria-label="Smaller text" class="grid size-7 place-items-center rounded-md border border-border bg-background/40 text-muted-foreground transition hover:bg-secondary hover:text-foreground" onClick={() => adjustTermFontSize(-1)}>
                    <Minus class="size-3"/>
                  </button>
                  <button type="button" class="h-7 min-w-11 rounded-md border border-border px-1.5 font-mono text-[10.5px] text-muted-foreground transition hover:bg-secondary hover:text-foreground" title="Reset font size (Ctrl+0)" onClick={() => setTermFontSize(13)}>
                    {termFontSize()}px
                  </button>
                  <button type="button" title="Larger text (Ctrl+=)" aria-label="Larger text" class="grid size-7 place-items-center rounded-md border border-border bg-background/40 text-muted-foreground transition hover:bg-secondary hover:text-foreground" onClick={() => adjustTermFontSize(1)}>
                    <Plus class="size-3"/>
                  </button>
                </div>
                <div class="mt-1.5 text-center text-[10px] text-muted-foreground">Ctrl + mouse wheel also zooms</div>
              </PopoverContent>
            </PopoverPortal>
          </Popover></div>

          <button type="button" class={iconBtn} title={full() ? "Restore panel height" : "Full height"} aria-label={full() ? "Restore panel height" : "Full height"} onClick={toggleFull}>
            <Show when={full()} fallback={<Maximize2 class="size-3.5"/>}>
              <Minimize2 class="size-3.5"/>
            </Show>
          </button>
          <button type="button" class={iconBtn} title="Minimize terminal (Ctrl+J)" aria-label="Minimize terminal" onClick={() => setTerminalMinimized(true)}>
            <ChevronDown class="size-4"/>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger as={(p) => (<button {...p} type="button" class={iconBtn} title="Terminal actions" aria-label="Terminal actions">
                  <MoreVertical class="size-4"/>
                </button>)}/>
            <Portal>
              <DropdownMenuContent class="w-52">
                <DropdownMenuItem class="gap-2" onSelect={() => { clearTerminalScreen(); focusTerm(); }}>
                  <Trash2 class="size-3.5"/>
                  <span class="text-[12px]">Clear screen</span>
                </DropdownMenuItem>
                <DropdownMenuItem class="gap-2" onSelect={() => void restartShell()}>
                  <RotateCw class="size-3.5"/>
                  <span class="text-[12px]">Restart shell</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem class="gap-2" onSelect={() => {
            const text = terminalTranscript();
            if (text.trim())
                void copyText(text, "Terminal output copied");
        }}>
                  <Copy class="size-3.5"/>
                  <span class="text-[12px]">Copy output</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </Portal>
          </DropdownMenu>
        </div>
      </div>

      <div id="term-slot" class={"relative min-h-0 flex-1 overflow-hidden bg-[#0b0e13] px-3 py-2 " + (tab() === "shell" ? "" : "hidden")}>
        <div id="term-host" ref={host}/>
      </div>
      <Show when={tab() === "logs"}>
        <TerminalLogs />
      </Show>
      <Show when={tab() === "events"}>
        <TerminalEvents />
      </Show>
      <Show when={tab() === "data"}>
        <TerminalData />
      </Show>
      </Show>
    </div>);
}
