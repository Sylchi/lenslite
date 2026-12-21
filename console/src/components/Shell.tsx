import { For, Show, Switch, Match, JSX } from "solid-js";
import { Portal } from "solid-js/web";
import {
  S, visibleDeployments, visiblePods, visibleServices, visibleVolumes, runningPodsOf, endpointsFor,
  clusterCapacity, shortMesh, runningCount, nodeCapacity,
} from "@/lib/store";
import { STATUS_META, bytes, fmtCpu, fmtMem } from "@/lib/core";
import { deploySample } from "@/lib/mutations";
import { Controller } from "@/lib/controller";
import { terminalRun, TERM } from "@/lib/terminal";
import {
  go, openDeployment, openPreview, openVolume, revealNode, setNamespace, openModal,
  sidebarOpen, setSidebarOpen,
} from "@/lib/ui";
import { reconcileNow as reconcileAndToast } from "@/lib/controller";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { UsageBar, Kbd, selectCls, TimeAgo, CopyButton, HelpPopover } from "@/components/common";
import {
  LayoutGrid, Layers, Box, Network, Route, Database, HardDrive, Server, Activity, Terminal, Settings,
  Search, RefreshCw, Plus, ChevronDown, Zap, FileCode2, Play, GitBranch,
} from "lucide-solid";

export const NAV = [
  { view: "overview", icon: LayoutGrid, label: "Cluster" },
  { view: "deployments", icon: Layers, label: "Workloads" },
  { view: "pods", icon: Box, label: "Pods" },
  { view: "services", icon: Network, label: "Services" },
  { view: "network", icon: Route, label: "Mesh" },
  { view: "volumes", icon: Database, label: "Volumes" },
  { view: "storageclasses", icon: HardDrive, label: "StorageClasses" },
  { view: "nodes", icon: Server, label: "Nodes" },
  { view: "events", icon: Activity, label: "Events" },
  { view: "git", icon: GitBranch, label: "Git" },
  { view: "terminal", icon: Terminal, label: "Terminal" },
];

export function sectionOf(view: string) {
  if (view === "deployment") return "deployments";
  if (view === "node") return "nodes";
  if (view === "volume") return "volumes";
  return view;
}

const SECTION_LABEL: Record<string, string> = {
  overview: "cluster",
  deployments: "workloads",
  pods: "pods",
  services: "services",
  network: "mesh",
  volumes: "volumes",
  storageclasses: "storage-classes",
  nodes: "nodes",
  events: "events",
  git: "git",
  terminal: "terminal",
  settings: "settings",
};

const SECTION_VIEW: Record<string, string> = {
  overview: "overview",
  deployments: "deployments",
  pods: "pods",
  services: "services",
  network: "network",
  volumes: "volumes",
  storageclasses: "storageclasses",
  nodes: "nodes",
  events: "events",
  git: "git",
  terminal: "terminal",
  settings: "settings",
};

export function navigate(view: string) {
  if (S.view === "terminal" && view !== "terminal" && TERM.term) {
    try {
      TERM.term.blur();
    } catch {
      /* noop */
    }
  }
  go(view);
}

/* ============================================================
   Boot screen
   ============================================================ */
export function BootScreen(props: { error?: string | null }) {
  return (
    <div class="relative flex h-dvh items-center justify-center overflow-hidden px-5">
      <div class="app-grid-bg pointer-events-none absolute inset-0 opacity-70" />
      <div class="pointer-events-none absolute top-1/4 left-1/2 h-[420px] w-[640px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-blue-600/10 blur-[120px]" />
      <div class="relative w-full max-w-[560px]">
        <div class="mb-6 flex items-center gap-3">
          <span class="grid h-11 w-11 place-items-center rounded-xl border border-blue-500/30 bg-blue-500/10 text-blue-400">
            <Layers class="size-5" />
          </span>
          <div>
            <div class="text-[17px] font-semibold tracking-tight text-foreground">LensLite</div>
            <div class="text-[12px] text-muted-foreground">A Lens-style Kubernetes console that runs entirely in your browser</div>
          </div>
        </div>
        <div class="rounded-xl border border-border bg-card p-5 shadow-2xl">
          <div class="flex items-center gap-3">
            <span class="size-4 shrink-0 animate-spin rounded-full border-2 border-blue-500/30 border-t-blue-400" />
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium text-foreground">Starting your cluster</div>
              <div class="truncate text-[11.5px] text-muted-foreground">Loading state from IndexedDB and starting the controller…</div>
            </div>
          </div>
          <div class="thin-scroll mt-4 max-h-56 space-y-1.5 overflow-auto rounded-md border border-border bg-background/50 p-3">
            <For each={S.bootLog.length ? S.bootLog : ["Booting WebContainer VM…"]}>
              {(line) => (
                <div class="flex gap-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  <span class="shrink-0 text-muted-foreground/50">›</span>
                  <span class="min-w-0 break-words whitespace-pre-wrap">{String(line).replace(/\x1b\[[0-9;]*m/g, "")}</span>
                </div>
              )}
            </For>
          </div>
        </div>
        <Show when={props.error}>
          <div class="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-red-200">
            <div class="mb-1 font-medium text-red-100">The cluster could not start</div>
            <div class="font-mono text-[11px] break-words">{props.error}</div>
            <button class="mt-2 rounded-md border border-red-400/30 bg-red-500/10 px-2.5 py-1 text-[11.5px] text-red-100 hover:bg-red-500/20" onClick={() => location.reload()}>
              Retry
            </button>
          </div>
        </Show>
        <p class="mt-4 text-center text-[11px] leading-relaxed text-muted-foreground/70">
          The host only serves this one HTML file. WebContainer boots a real Node.js VM in this tab: pods, service mesh, kubectl and shell are real processes — nothing runs on your host or a backend.
        </p>
      </div>
    </div>
  );
}

/* ============================================================
   Left icon rail
   ============================================================ */
export function Rail() {
  const active = () => sectionOf(S.view);
  return (
    <aside class="flex w-[52px] shrink-0 flex-col items-center border-r border-border/80 bg-[#101318] py-3">
      <button
        class="mb-4 grid size-8 place-items-center rounded-lg bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-lg shadow-blue-900/40"
        title="LensLite — cluster overview"
        onClick={() => navigate("overview")}
      >
        <Layers class="size-[18px]" />
      </button>
      <nav class="flex flex-1 flex-col items-center gap-1">
        <For each={NAV}>
          {(n) => (
            <button
              title={n.label}
              aria-label={n.label}
              onClick={() => navigate(n.view)}
              class={
                "relative grid size-9 place-items-center rounded-lg transition " +
                (active() === n.view
                  ? "bg-primary/15 text-blue-300 ring-1 ring-primary/30"
                  : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground")
              }
            >
              {active() === n.view ? <span class="absolute top-1/2 -left-[9px] h-5 w-[2px] -translate-y-1/2 rounded-full bg-blue-400" /> : null}
              <n.icon class="size-[18px]" />
            </button>
          )}
        </For>
      </nav>
      <button
        title="Settings"
        aria-label="Settings"
        onClick={() => navigate("settings")}
        class={
          "grid size-9 place-items-center rounded-lg transition " +
          (active() === "settings"
            ? "bg-primary/15 text-blue-300 ring-1 ring-primary/30"
            : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground")
        }
      >
        <Settings class="size-[18px]" />
      </button>
      <div class="mt-3 flex flex-col items-center gap-1.5" title="WebContainer VM — real Node.js processes">
        <span class="pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-400" />
        <span class="text-[9px] font-medium tracking-wider text-muted-foreground/70 uppercase">wc</span>
      </div>
    </aside>
  );
}

/* ============================================================
   Sidebar content
   ============================================================ */
function GroupTitle(props: { children: JSX.Element }) {
  return (
    <div class="mt-3 flex items-center justify-between px-2 pb-1">
      <span class="text-[10px] font-semibold tracking-wider text-muted-foreground/70 uppercase">{props.children}</span>
    </div>
  );
}

function SideRow(props: {
  dot: string;
  label: JSX.Element;
  right?: JSX.Element;
  title?: string;
  mono?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      title={props.title}
      onClick={() => props.onClick()}
      class={
        "group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-secondary/60 " +
        (props.active ? "bg-secondary/60" : "")
      }
    >
      <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + props.dot} />
      <span class={"min-w-0 flex-1 truncate text-[12px] text-foreground/80 group-hover:text-foreground " + (props.mono ? "font-mono text-[11px]" : "")}>
        {props.label}
      </span>
      <Show when={props.right != null}>
        <span class="shrink-0 font-mono text-[10px] text-muted-foreground/80">{props.right}</span>
      </Show>
    </button>
  );
}

const QUICK_COMMANDS: [string, string][] = [
  ["kubectl get pods -A -o wide", "Pods in every namespace"],
  ["kubectl get all", "Pods, services, deployments"],
  ["kubectl get nodes -o wide", "Nodes with hardware labels"],
  ["kubectl get namespaces", "Namespaces and their status"],
  ["kubectl apply -f manifests/greeter.yaml", "Apply greeter.yaml (Deployment + Service)"],
  ["kubectl logs deploy/web --tail=20", "Recent logs from the web deployment"],
  ["kubectl scale deploy/web --replicas=3", "Scale web to three replicas"],
  ["kubectl describe deployment web", "Inspect the web deployment"],
  ["kubectl describe node lens-gpu-1", "Node labels, capacity, taints"],
  ["kubectl top nodes", "Node CPU / memory usage"],
  ["kubectl cluster-info", "Control plane, mesh URL, nodes"],
  ["node -e \"console.log(process.version)\"", "Evaluate JavaScript with Node.js"],
  ["help", "What the shell understands"],
];

function QuickTerminal() {
  return (
    <>
      <GroupTitle>Terminal · quick commands</GroupTitle>
      <For each={QUICK_COMMANDS}>
        {([cmd, title]) => (
          <div class="group flex items-center gap-0.5 rounded-md border border-border/80 bg-background/40 pr-1 transition hover:border-border hover:bg-secondary/60">
            <button
              title={cmd}
              onClick={() => {
                navigate("terminal");
                terminalRun(cmd);
              }}
              class="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5 text-left"
            >
              <Play class="mt-0.5 size-3 shrink-0 text-muted-foreground/60 group-hover:text-blue-400" />
              <span class="min-w-0 flex-1">
                <span class="block truncate font-mono text-[10.5px] text-foreground/80 group-hover:text-foreground">{cmd}</span>
                <span class="mt-0.5 block truncate text-[10px] text-muted-foreground/70">{title}</span>
              </span>
            </button>
            <CopyButton text={cmd} label="Copy command" class="size-6 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" />
          </div>
        )}
      </For>
      <GroupTitle>Current context</GroupTitle>
      <div class="flex items-center gap-2 px-2 pb-1 text-[11px] text-muted-foreground">
        <span class="min-w-0 flex-1 truncate">
          Namespace <span class="font-mono text-foreground/85">{S.ns}</span>
        </span>
        <HelpPopover
          title="Shell context & keys"
          label="Shell context and keys"
          placement="right"
          width="w-[min(340px,calc(100vw-24px))]"
        >
          <div class="space-y-2">
            <div>
              Namespace <span class="font-mono text-foreground/85">{S.ns}</span> · switch with <span class="font-mono text-foreground/80">-n</span> or{" "}
              <span class="font-mono text-foreground/80">kubectl config set-context --current --namespace=dev</span>.
            </div>
            <div>
              Real Node.js shell in this tab: scripts under <span class="font-mono text-foreground/80">/work</span>, mounted volumes under{" "}
              <span class="font-mono text-foreground/80">/volumes/&lt;ns&gt;/&lt;claim&gt;</span>.
            </div>
            <div class="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 border-t border-border pt-2">
              {([
                ["complete", "Tab"],
                ["history", "↑ ↓"],
                ["cancel / reset line", "Ctrl+C"],
                ["clear screen", "Ctrl+L"],
                ["edit line", "Ctrl+U K W"],
                ["minimize / restore", "Ctrl+J"],
                ["copy / paste", "Ctrl+Shift+C V"],
              ] as [string, string][]).map(([what, keys]) => (
                <>
                  <span>{what}</span>
                  <Kbd>{keys}</Kbd>
                </>
              ))}
            </div>
          </div>
        </HelpPopover>
      </div>
    </>
  );
}

function ContextualList() {
  const section = () => sectionOf(S.view);
  return (
    <Switch>
      <Match when={section() === "deployments"}>
        <GroupTitle>Deployments · {visibleDeployments().length}</GroupTitle>
        <Show when={visibleDeployments().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No deployments</div>}>
          <For each={visibleDeployments()}>
            {(d) => {
              const ready = () => runningPodsOf(d).length;
              return (
                <SideRow
                  dot={ready() === d.replicas && d.replicas > 0 ? "bg-emerald-400" : ready() ? "bg-amber-400" : "bg-zinc-500"}
                  label={d.name}
                  right={ready() + "/" + d.replicas}
                  active={S.view === "deployment" && S.detailId === d.id}
                  onClick={() => openDeployment(d.id)}
                />
              );
            }}
          </For>
        </Show>
      </Match>

      <Match when={section() === "pods"}>
        <GroupTitle>Pods · {visiblePods().length}</GroupTitle>
        <Show when={visiblePods().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No pods</div>}>
          <For each={visiblePods()}>
            {(p) => (
              <SideRow
                dot={(STATUS_META[p.status] || STATUS_META.Pending).dot}
                label={p.name}
                title={p.name + " · " + (p.nodeName || "unscheduled")}
                mono
                right={(p.restarts || 0) + "×"}
                onClick={() => openPreview("pod", p.id)}
              />
            )}
          </For>
        </Show>
      </Match>

      <Match when={section() === "services"}>
        <GroupTitle>Services · {visibleServices().length}</GroupTitle>
        <Show when={visibleServices().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No services</div>}>
          <For each={visibleServices()}>
            {(s) => (
              <SideRow
                dot={endpointsFor(s).length ? "bg-emerald-400" : "bg-zinc-500"}
                label={s.name}
                right={s.port}
                onClick={() => openPreview("service", s.id)}
              />
            )}
          </For>
        </Show>
      </Match>

      <Match when={section() === "network"}>
        <GroupTitle>Mesh routes</GroupTitle>
        <Show when={visibleServices().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No routes</div>}>
          <For each={visibleServices()}>
            {(s) => (
              <SideRow
                dot={endpointsFor(s).length ? "bg-blue-400" : "bg-zinc-500"}
                label={s.ns + "/" + s.name}
                right={endpointsFor(s).length}
                onClick={() => openPreview("service", s.id)}
              />
            )}
          </For>
        </Show>
      </Match>

      <Match when={section() === "volumes"}>
        <GroupTitle>Volumes · {visibleVolumes().length}</GroupTitle>
        <Show when={visibleVolumes().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No claims</div>}>
          <For each={visibleVolumes()}>
            {(v) => (
              <SideRow
                dot="bg-emerald-400"
                label={v.name}
                title={v.ns + "/" + v.name + " · " + v.capacity}
                right={v.capacity}
                active={S.view === "volume" && S.detailId === v.id}
                onClick={() => openVolume(v.id)}
              />
            )}
          </For>
        </Show>
        <GroupTitle>StorageClasses · {S.storageClasses.length}</GroupTitle>
        <For each={S.storageClasses}>
          {(sc: any) => (
            <SideRow
              dot={sc.isDefault ? "bg-blue-400" : "bg-zinc-500"}
              label={sc.name}
              title={sc.provisioner}
              right={S.volumes.filter((v) => v.storageClass === sc.name).length}
              onClick={() => navigate("storageclasses")}
            />
          )}
        </For>
      </Match>

      <Match when={section() === "storageclasses"}>
        <GroupTitle>StorageClasses · {S.storageClasses.length}</GroupTitle>
        <For each={S.storageClasses}>
          {(sc: any) => (
            <SideRow
              dot={sc.isDefault ? "bg-blue-400" : "bg-zinc-500"}
              label={sc.name}
              title={sc.provisioner}
              right={S.volumes.filter((v) => v.storageClass === sc.name).length}
              onClick={() => navigate("storageclasses")}
            />
          )}
        </For>
        <GroupTitle>Claims · {visibleVolumes().length}</GroupTitle>
        <For each={visibleVolumes()}>
          {(v) => <SideRow dot="bg-emerald-400" label={v.name} right={v.capacity} onClick={() => openVolume(v.id)} />}
        </For>
      </Match>

      <Match when={section() === "nodes"}>
        <GroupTitle>Nodes · {S.nodes.length}</GroupTitle>
        <For each={S.nodes}>
          {(n: any) => (
            <SideRow
              dot={n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400"}
              label={n.name}
              title={n.name + " · " + nodeCapacity(n).cpu / 1000 + " CPU · " + bytes(nodeCapacity(n).mem) + " RAM"}
              mono
              right={(n.capacity?.cpu || "?") + "c" + (nodeCapacity(n).gpu ? " · " + nodeCapacity(n).gpu + "g" : "")}
              active={S.view === "node" && S.detailId === n.id}
              onClick={() => revealNode(n.id)}
            />
          )}
        </For>
      </Match>

      <Match when={section() === "events"}>
        <GroupTitle>Event stream</GroupTitle>
        <SideRow
          dot="bg-blue-400"
          label="All events"
          right={S.events.length}
          active={S.view === "events" && (S.ui.eventFilter || "all") === "all"}
          onClick={() => {
            S.ui.eventFilter = "all";
            navigate("events");
          }}
        />
        <SideRow
          dot="bg-amber-400"
          label="Warnings"
          right={S.events.filter((e) => e.kind === "Warning").length}
          active={S.view === "events" && S.ui.eventFilter === "Warning"}
          onClick={() => {
            S.ui.eventFilter = "Warning";
            navigate("events");
          }}
        />
        <SideRow
          dot="bg-emerald-400"
          label="Normal"
          right={S.events.filter((e) => e.kind === "Normal").length}
          active={S.view === "events" && S.ui.eventFilter === "Normal"}
          onClick={() => {
            S.ui.eventFilter = "Normal";
            navigate("events");
          }}
        />
        <GroupTitle>Recent</GroupTitle>
        <div class="space-y-1 px-1">
          <For each={S.events.slice(0, 8)}>
            {(e: any) => (
              <button
                class="block w-full rounded-md px-1.5 py-1 text-left transition hover:bg-secondary/50"
                onClick={() => navigate("events")}
              >
                <div class="flex items-center gap-1.5">
                  <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (e.kind === "Warning" ? "bg-amber-400" : "bg-emerald-400")} />
                  <span class="truncate text-[11.5px] text-foreground/80">{e.reason}</span>
                  <span class="ml-auto shrink-0 font-mono text-[9.5px] text-muted-foreground/70"><TimeAgo ts={e.ts} /></span>
                </div>
                <div class="truncate pl-3 text-[10.5px] text-muted-foreground">{e.msg}</div>
              </button>
            )}
          </For>
        </div>
      </Match>

      <Match when={section() === "terminal"}>
        <QuickTerminal />
      </Match>

      <Match when={section() === "settings"}>
        <GroupTitle>Console</GroupTitle>
        <SideRow dot="bg-emerald-400" label="Runtime: WebContainer VM" onClick={() => navigate("settings")} />
        <SideRow dot="bg-blue-400" label="Service mesh" onClick={() => navigate("network")} />
        <SideRow dot="bg-violet-400" label="Nodes & hardware" onClick={() => navigate("nodes")} />
        <SideRow dot="bg-zinc-400" label="Event stream" onClick={() => navigate("events")} />
      </Match>

      <Match when={section() === "overview" || section() === "settings"}>
        <GroupTitle>Namespaces</GroupTitle>
        <For each={S.namespaces}>
          {(ns) => {
            const deps = () => S.deployments.filter((d) => d.ns === ns).length;
            const pods = () => S.pods.filter((p) => p.ns === ns && p.status !== "Terminating").length;
            return (
              <button
                onClick={() => setNamespace(ns)}
                class={
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-secondary/60 " +
                  (S.ns === ns ? "bg-secondary/60" : "")
                }
              >
                <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (S.ns === ns ? "bg-blue-400" : "bg-zinc-600")} />
                <span class={"min-w-0 flex-1 truncate text-[12px] " + (S.ns === ns ? "text-foreground" : "text-foreground/75")}>{ns}</span>
                <span class="shrink-0 font-mono text-[10px] text-muted-foreground/80">{deps()}d/{pods()}p</span>
              </button>
            );
          }}
        </For>
        <GroupTitle>Nodes · {S.nodes.length}</GroupTitle>
        <For each={S.nodes}>
          {(n: any) => (
            <SideRow
              dot={n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400"}
              label={n.name}
              title={n.name + (n.unschedulable ? " · scheduling disabled" : " · Ready")}
              mono
              right={(n.capacity?.cpu || "?") + "c" + (nodeCapacity(n).gpu ? " · " + nodeCapacity(n).gpu + "g" : "")}
              onClick={() => revealNode(n.id)}
            />
          )}
        </For>
      </Match>
    </Switch>
  );
}

export function SidebarInner() {
  const cap = () => clusterCapacity();
  const readyNodes = () => S.nodes.filter((n: any) => n.status === "Ready" && !n.unschedulable).length;
  return (
    <div class="flex h-full min-h-0 w-full flex-col bg-sidebar">
      <div class="px-2.5 pt-3 pb-2">
        <button
          onClick={() => navigate("overview")}
          class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-secondary/60"
        >
          <span class="grid size-7 shrink-0 place-items-center rounded-md border border-blue-500/25 bg-blue-500/10 text-blue-400">
            <Box class="size-4" />
          </span>
          <span class="min-w-0 flex-1 text-left">
            <span class="block truncate text-[12.5px] font-semibold text-foreground">lenslite-local</span>
            <span class="flex items-center gap-1 text-[10.5px] text-muted-foreground">
              <span class="h-1 w-1 rounded-full bg-emerald-400" />
              WebContainer VM
            </span>
          </span>
          <ChevronDown class="size-3.5 shrink-0 text-muted-foreground/70" />
        </button>
      </div>

      <div class="px-2.5 pb-2">
        <label class="mb-1 block text-[10px] font-semibold tracking-wider text-muted-foreground/70 uppercase" for="ns-select">
          Namespace
        </label>
        <select
          id="ns-select"
          class={selectCls + " h-8 text-[12px]"}
          value={S.ns}
          onChange={(e) => setNamespace(e.currentTarget.value)}
        >
          <For each={S.namespaces}>{(ns) => <option value={ns}>{ns}</option>}</For>
        </select>
      </div>

      <div class="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <ContextualList />
      </div>

      <div class="border-t border-border/80 p-2.5">
        <div class="rounded-lg border border-border bg-background/40 p-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="flex min-w-0 items-center gap-1.5 text-[11px] text-foreground/80">
              <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (readyNodes() === S.nodes.length && S.nodes.length ? "bg-emerald-400" : "bg-amber-400")} />
              <span class="truncate">{readyNodes()}/{S.nodes.length} nodes ready</span>
            </span>
            <button class="shrink-0 text-[10.5px] text-primary hover:underline" onClick={() => navigate("nodes")}>
              View
            </button>
          </div>
          <div class="mt-2.5 space-y-2">
            <UsageBar label="CPU" value={cap().cpu ? (cap().ucpu / cap().cpu) * 100 : 0} text={fmtCpu(cap().ucpu) + " / " + fmtCpu(cap().cpu)} />
            <UsageBar label="Memory" value={cap().mem ? (cap().umem / cap().mem) * 100 : 0} text={fmtMem(cap().umem) + " / " + fmtMem(cap().mem)} />
            <UsageBar
              label="GPU"
              value={cap().gpu ? (cap().ugpu / cap().gpu) * 100 : 0}
              text={cap().ugpu + " / " + cap().gpu}
              tone={cap().gpu ? "bg-violet-500/80" : "bg-secondary"}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   Top bar
   ============================================================ */
export function Topbar() {
  const section = () => sectionOf(S.view);
  const detailName = () => {
    if (S.view === "deployment") return S.deployments.find((d) => d.id === S.detailId)?.name || "deployment";
    if (S.view === "node") return S.nodes.find((n: any) => n.id === S.detailId)?.name || "node";
    if (S.view === "volume") return S.volumes.find((v) => v.id === S.detailId)?.name || "volume";
    return null;
  };
  return (
    <header class="flex h-12 shrink-0 items-center gap-2 border-b border-border/80 bg-[#171b21]/70 px-3 backdrop-blur">
      <button
        class="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-secondary/60 hover:text-foreground md:hidden"
        title="Toggle sidebar"
        onClick={() => setSidebarOpen(!sidebarOpen())}
      >
        <svg viewBox="0 0 24 24" class="size-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      <div class="hidden min-w-0 items-center gap-1.5 md:flex">
        <button class="truncate text-[12px] text-muted-foreground transition hover:text-foreground" onClick={() => navigate("overview")}>
          lenslite-local
        </button>
        <span class="text-muted-foreground/40">/</span>
        <button
          class="truncate text-[12px] text-muted-foreground transition hover:text-foreground"
          onClick={() => navigate(SECTION_VIEW[section()] || "overview")}
        >
          {SECTION_LABEL[section()] || "cluster"}
        </button>
        <Show when={detailName()}>
          {(name) => (
            <>
              <span class="text-muted-foreground/40">/</span>
              <span class="truncate font-mono text-[12px] text-foreground">{name()}</span>
            </>
          )}
        </Show>
      </div>

      <div class="ml-auto flex items-center gap-1.5">
        <div class="relative hidden sm:block">
          <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/70">
            <Search class="size-3.5" />
          </span>
          <input
            id="search"
            value={S.query}
            placeholder="Search…"
            autocomplete="off"
            onInput={(e) => (S.query = e.currentTarget.value)}
            class="h-8 w-40 rounded-md border border-input bg-background/50 pr-7 pl-7 text-[12px] text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground/60 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 lg:w-60"
          />
          <span class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2">
            <Kbd>/</Kbd>
          </span>
        </div>

        <Button variant="ghost" size="icon-sm" title="Reconcile now (R)" onClick={reconcileAndToast}>
          <RefreshCw class="size-4" />
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger as={(p: any) => <Button size="sm" class="h-8" {...p} />}>
            <Plus class="size-4" />
            <span class="hidden sm:inline">Create</span>
            <ChevronDown class="size-3 opacity-70" />
          </DropdownMenuTrigger>
          <Portal>
            <DropdownMenuContent class="w-60">
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("deploy")}>
                <Layers class="mt-0.5 size-3.5" />
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Deployment</span>
                  <span class="block text-[10.5px] text-muted-foreground">Run a workload</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("service")}>
                <Network class="mt-0.5 size-3.5" />
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Service</span>
                  <span class="block text-[10.5px] text-muted-foreground">Expose a deployment</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("yaml")}>
                <FileCode2 class="mt-0.5 size-3.5" />
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Apply YAML</span>
                  <span class="block text-[10.5px] text-muted-foreground">Paste a manifest</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("volume")}>
                <Database class="size-3.5 text-blue-400" />
                <span class="text-[12.5px] text-foreground">PersistentVolumeClaim</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("storageclass")}>
                <HardDrive class="size-3.5 text-violet-400" />
                <span class="text-[12.5px] text-foreground">StorageClass</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("node")}>
                <Server class="size-3.5 text-emerald-400" />
                <span class="text-[12.5px] text-foreground">Node</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => deploySample()}>
                <Zap class="size-3.5 text-amber-400" />
                <span class="text-[12.5px] text-foreground">Deploy sample stack</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </Portal>
        </DropdownMenu>
      </div>
    </header>
  );
}

/* ============================================================
   Status bar
   ============================================================ */
export function StatusBar() {
  const totalPods = () => S.pods.filter((p) => p.status !== "Terminating").length;
  return (
    <footer class="flex h-7 shrink-0 items-center gap-3 overflow-hidden border-t border-border/80 bg-[#101318] px-3 font-mono text-[10.5px] text-muted-foreground">
      <span class="flex shrink-0 items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        WebContainer VM
      </span>
      <span class="hidden shrink-0 sm:inline">{S.nodes.length} nodes</span>
      <span class="hidden truncate md:inline">mesh {shortMesh() || "starting…"}</span>
      <span class="ml-auto hidden shrink-0 sm:inline">cpu {Math.round(S.stats.cpu)}m</span>
      <span class="hidden shrink-0 sm:inline">mem {bytes(S.stats.mem)}</span>
      <span class="shrink-0">pods {runningCount()}/{totalPods()}</span>
    </footer>
  );
}

