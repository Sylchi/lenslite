import { For, Show, Switch, Match, createSignal, onCleanup, onMount } from "solid-js";
import { Portal, Dynamic } from "solid-js/web";
import { S, visibleDeployments, visiblePods, visibleServices, visibleVolumes, runningPodsOf, endpointsFor, clusterCapacity, shortMesh, runningCount, nodeCapacity, } from "@/lib/store";
import { STATUS_META, bytes, fmtCpu, fmtMem } from "@/lib/core";
import { go, openDeployment, openPreview, openVolume, revealNode, setNamespace, openModal, sidebarOpen, setSidebarOpen, openInvite, openPalette, } from "@/lib/ui";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, } from "@/components/ui/dropdown-menu";
import { UsageBar, Kbd, selectCls, TimeAgo, CopyButton, HelpPopover } from "@/components/common";
import { LayoutGrid, LayoutDashboard, Layers, Box, Network, Route, Database, HardDrive, Server, Activity, Terminal, Settings, Search, RefreshCw, Plus, ChevronDown, Zap, FileCode2, Play, GitBranch, Smartphone, ShieldCheck, Hammer, Clock, Wallet, Eye, MessageSquare, Users, AppWindow, QrCode, MoreVertical, Menu, X, Sparkles, ArrowLeftRight, } from "lucide-solid";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
const PALETTE_HINT = IS_MAC ? "⌘K" : "Ctrl K";
export const NAV = [
    { view: "dashboard", icon: LayoutDashboard, label: "Home" },
    { view: "vision", icon: Eye, label: "Vision" },
    { view: "chats", icon: MessageSquare, label: "Chats" },
    { view: "contacts", icon: Users, label: "Contacts" },
    { view: "apps", icon: AppWindow, label: "Apps" },
    { view: "devices", icon: Smartphone, label: "Devices" },
    { view: "studio", icon: Hammer, label: "Studio" },
    { view: "wallet", icon: Wallet, label: "Wallet" },
    { view: "exchange", icon: ArrowLeftRight, label: "Exchange" },
    { view: "cluster", icon: LayoutGrid, label: "Cluster" },
];
/* Legacy cluster views are grouped under the Cluster tool surface. */
const CLUSTER_SECTIONS = new Set([
    "overview", "deployments", "pods", "services", "network", "volumes", "storageclasses",
    "nodes", "events", "access", "git", "terminal",
]);
export function sectionOf(view) {
    if (view === "home" || view === "overview-home")
        return "vision";
    if (view === "deployment")
        return "deployments";
    if (view === "node")
        return "nodes";
    if (view === "volume")
        return "volumes";
    if (CLUSTER_SECTIONS.has(view))
        return "cluster";
    return view;
}
const SECTION_LABEL = {
    dashboard: "home",
    vision: "vision",
    home: "vision",
    chats: "chats",
    contacts: "contacts",
    apps: "apps",
    cluster: "cluster",
    devices: "devices",
    studio: "studio",
    wallet: "wallet",
    exchange: "exchange",
    settings: "settings",
    deployments: "deployments",
    deployment: "deployments",
    pods: "pods",
    services: "services",
    network: "mesh",
    volumes: "volumes",
    volume: "volumes",
    storageclasses: "storage classes",
    nodes: "nodes",
    node: "nodes",
    events: "events",
    access: "access",
    git: "git",
    terminal: "terminal",
};
const SECTION_VIEW = {
    dashboard: "dashboard",
    vision: "vision",
    home: "vision",
    chats: "chats",
    contacts: "contacts",
    apps: "apps",
    cluster: "cluster",
    devices: "devices",
    studio: "studio",
    wallet: "wallet",
    exchange: "exchange",
    settings: "settings",
    deployments: "deployments",
    pods: "pods",
    services: "services",
    network: "network",
    volumes: "volumes",
    storageclasses: "storageclasses",
    nodes: "nodes",
    events: "events",
    access: "access",
    git: "git",
    terminal: "terminal",
};
export function navigate(view) {
    if (S.view === "terminal" && view !== "terminal") {
        void import("@/lib/terminal")
            .then((m) => {
            try {
                m.TERM.term?.blur();
            }
            catch {
                /* noop */
            }
        })
            .catch(() => { });
    }
    go(view);
}
function runTerminalCommand(cmd) {
    void import("@/lib/terminal")
        .then((m) => m.terminalRun(cmd))
        .catch(() => { });
}
function reconcileNow() {
    void import("@/lib/controller").then((m) => m.reconcileNow());
}
function deploySample() {
    void import("@/lib/mutations").then((m) => m.deploySample());
}
/* ============================================================
   Boot screen
   ============================================================ */
export function BootScreen(props) {
    return (<div class="os-boot relative flex h-dvh items-center justify-center overflow-hidden px-5">
      <div class="app-grid-bg pointer-events-none absolute inset-0 opacity-40"/>
      <div class="pointer-events-none absolute top-1/4 left-1/2 h-[520px] w-[760px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-500/10 blur-[130px]"/>
      <div class="relative w-full max-w-[560px]">
        <div class="mb-6 flex items-center gap-3">
          <span class="vision-mark grid h-12 w-12 place-items-center rounded-[18px] text-cyan-100">
            <Eye class="size-[22px]"/>
          </span>
          <div>
            <div class="text-[18px] font-semibold tracking-[0.24em] text-foreground">VISION</div>
            <div class="text-[12px] text-muted-foreground">The graph-native operating surface for cluster, mesh and devices</div>
          </div>
        </div>
        <div class="vision-glass rounded-[26px] p-5">
          <div class="flex items-center gap-3">
            <span class="relative grid size-8 shrink-0 place-items-center">
              <span class="absolute inset-0 rounded-full border border-cyan-400/20"/>
              <span class="size-4 animate-spin rounded-full border-2 border-cyan-500/25 border-t-cyan-300"/>
            </span>
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium text-foreground">Opening your field of view</div>
              <div class="truncate text-[11.5px] text-muted-foreground">Loading state from IndexedDB and starting the controller…</div>
            </div>
          </div>
          <div class="thin-scroll mt-4 max-h-56 space-y-1.5 overflow-auto rounded-2xl border border-border/60 bg-background/45 p-3">
            <For each={S.bootLog.length ? S.bootLog : ["Booting cluster runtime…"]}>
              {(line) => (<div class="flex gap-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  <span class="shrink-0 text-cyan-300/55">›</span>
                  <span class="min-w-0 break-words whitespace-pre-wrap">{String(line).replace(/\x1b\[[0-9;]*m/g, "")}</span>
                </div>)}
            </For>
          </div>
        </div>
        <Show when={props.error}>
          <div class="mt-4 rounded-2xl border border-red-500/30 bg-red-500/10 px-3.5 py-3 text-[11.5px] leading-relaxed text-red-200">
            <div class="mb-1 font-medium text-red-100">The cluster could not start</div>
            <div class="font-mono text-[11px] break-words">{props.error}</div>
            <button class="mt-2 rounded-full border border-red-400/30 bg-red-500/10 px-3 py-1 text-[11.5px] text-red-100 hover:bg-red-500/20" onClick={() => location.reload()}>
              Retry
            </button>
          </div>
        </Show>
        <p class="mt-4 text-center text-[11px] leading-relaxed text-muted-foreground/65">
          Initializing the API server, devices, mesh graph, pods, WASI workloads and shell.
        </p>
      </div>
    </div>);
}
/* ============================================================
   Floating app dock (left on desktop)
   ============================================================ */
export function Rail() {
    const active = () => sectionOf(S.view);
    const unread = () => (S.chats || []).reduce((sum, c) => sum + Math.max(0, Number(c.unread || 0)), 0);
    return (<aside class="os-dock relative z-30 hidden w-[68px] shrink-0 flex-col items-center py-3 md:flex">
      <button class="vision-mark os-dock-logo mb-3 grid size-11 shrink-0 place-items-center rounded-[17px] text-cyan-100 transition-transform hover:scale-105 active:scale-95" title="Vision — home" aria-label="Vision home" onClick={() => navigate("dashboard")}>
        <Eye class="size-[20px]"/>
      </button>
      <nav class="os-dock-group flex flex-col items-center gap-1 rounded-[26px] p-1.5" aria-label="Primary navigation">
        <For each={NAV}>
          {(n) => (<button title={n.label} aria-label={n.label} aria-current={active() === n.view ? "page" : undefined} onClick={() => navigate(n.view)} class={"os-dock-item relative grid size-10 place-items-center rounded-[15px] transition-all " +
                (active() === n.view
                    ? "is-active text-cyan-200"
                    : "text-muted-foreground hover:text-foreground")}>
              <n.icon class="size-[18px]"/>
              <Show when={active() === n.view}>
                <span class="os-dock-indicator"/>
              </Show>
              <Show when={n.view === "chats" && unread() > 0}>
                <span class="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-cyan-300 px-1 text-[8.5px] font-bold text-slate-950 shadow-[0_4px_10px_rgba(34,211,238,0.5)]">{unread() > 99 ? "99+" : unread()}</span>
              </Show>
            </button>)}
        </For>
      </nav>
      <div class="os-dock-group mt-auto flex flex-col items-center gap-1 rounded-[24px] p-1.5">
        <button title="Invite a device" aria-label="Invite a device" onClick={() => openInvite("invite")} class="os-dock-item grid size-10 place-items-center rounded-[15px] text-cyan-300/90 transition-colors hover:text-cyan-100">
          <QrCode class="size-[18px]"/>
        </button>
        <button title="Settings" aria-label="Settings" onClick={() => navigate("settings")} class={"os-dock-item grid size-10 place-items-center rounded-[15px] transition-colors " +
            (active() === "settings"
                ? "is-active text-cyan-200"
                : "text-muted-foreground hover:text-foreground")}>
          <Settings class="size-[18px]"/>
        </button>
        <div class="flex flex-col items-center gap-1 py-1" title="Vision runtime live">
          <span class="pulse-dot h-1.5 w-1.5 rounded-full bg-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.8)]"/>
          <span class="text-[8px] font-semibold tracking-[0.2em] text-muted-foreground/55 uppercase">os</span>
        </div>
      </div>
    </aside>);
}
/* Mobile navigation: a floating glass dock; overflow + contextual lists live
 * in the bottom slide-out library sheet. */
const MOBILE_NAV = [
    { view: "dashboard", icon: LayoutDashboard, label: "Home" },
    { view: "vision", icon: Eye, label: "Vision" },
    { view: "chats", icon: MessageSquare, label: "Chats" },
    { view: "cluster", icon: LayoutGrid, label: "Cluster" },
];
export function MobileTabBar() {
    const active = () => sectionOf(S.view);
    const unread = () => (S.chats || []).reduce((sum, c) => sum + Math.max(0, Number(c.unread || 0)), 0);
    const overflowActive = () => !MOBILE_NAV.some((n) => n.view === active());
    return (<div class="mobile-tabbar os-mobile-dock-wrap pointer-events-none shrink-0 px-3 pt-1 md:hidden">
      <nav class="os-mobile-dock pointer-events-auto flex items-stretch justify-around gap-0.5 rounded-[24px] px-1.5 py-1.5" aria-label="Mobile navigation">
        <For each={MOBILE_NAV}>
          {(n) => (<button type="button" title={n.label} aria-label={n.label} aria-current={active() === n.view ? "page" : undefined} onClick={() => navigate(n.view)} class={"relative flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[17px] px-1 py-1.5 text-[11px] transition-all " +
                (active() === n.view ? "is-active bg-cyan-400/12 text-cyan-200" : "text-muted-foreground")}>
              <span class="relative">
                <n.icon class="size-[19px]"/>
                <Show when={n.view === "chats" && unread() > 0}>
                  <span class="absolute -top-1 -right-1.5 size-1.5 rounded-full bg-cyan-300"/>
                </Show>
              </span>
              <span class="max-w-full truncate">{n.label}</span>
            </button>)}
        </For>
        <button type="button" title="All navigation and options" aria-label="All navigation and options" aria-expanded={sidebarOpen()} onClick={() => setSidebarOpen(true)} class={"relative flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[17px] px-1 py-1.5 text-[11px] transition-all " +
            (overflowActive() || sidebarOpen() ? "is-active bg-cyan-400/12 text-cyan-200" : "text-muted-foreground")}>
          <Menu class="size-[19px]"/>
          <span class="max-w-full truncate">Library</span>
        </button>
      </nav>
    </div>);
}
/* ============================================================
   Sidebar content
   ============================================================ */
function GroupTitle(props) {
    return (<div class="mt-3 flex items-center justify-between px-2 pb-1">
      <span class="text-[11px] font-semibold tracking-wider text-muted-foreground/85 uppercase">{props.children}</span>
    </div>);
}
function SideRow(props) {
    return (<button title={props.title} onClick={() => props.onClick()} aria-current={props.active ? "page" : undefined} class={"group flex w-full items-center gap-2 rounded-md px-2 py-2 text-left transition hover:bg-secondary/60 " +
            (props.active ? "bg-secondary/60" : "")}>
      <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + props.dot}/>
      <span class={"min-w-0 flex-1 truncate text-[12.5px] text-foreground/80 group-hover:text-foreground " + (props.mono ? "font-mono text-[12px]" : "")}>
        {props.label}
      </span>
      <Show when={props.right != null}>
        <span class="shrink-0 font-mono text-[10px] text-muted-foreground/80">{props.right}</span>
      </Show>
    </button>);
}
const QUICK_COMMANDS = [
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
    return (<>
      <GroupTitle>Terminal · quick commands</GroupTitle>
      <For each={QUICK_COMMANDS}>
        {([cmd, title]) => (<div class="group flex items-center gap-0.5 rounded-lg bg-background/35 pr-1 transition-colors hover:bg-secondary/60">
            <button title={cmd} onClick={() => {
                navigate("terminal");
                runTerminalCommand(cmd);
            }} class="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5 text-left">
              <Play class="mt-0.5 size-3 shrink-0 text-muted-foreground/60 group-hover:text-blue-400"/>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-mono text-[10.5px] text-foreground/80 group-hover:text-foreground">{cmd}</span>
                <span class="mt-0.5 block truncate text-[10px] text-muted-foreground/70">{title}</span>
              </span>
            </button>
            <CopyButton text={cmd} label="Copy command" class="size-6 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"/>
          </div>)}
      </For>
      <GroupTitle>Current context</GroupTitle>
      <div class="flex items-center gap-2 px-2 pb-1 text-[11px] text-muted-foreground">
        <span class="min-w-0 flex-1 truncate">
          Namespace <span class="font-mono text-foreground/85">{S.ns}</span>
        </span>
        <HelpPopover title="Shell context & keys" label="Shell context and keys" placement="right" width="w-[min(340px,calc(100vw-24px))]">
          <div class="space-y-2">
            <div>
              Namespace <span class="font-mono text-foreground/85">{S.ns}</span> · switch with <span class="font-mono text-foreground/80">-n</span> or{" "}
              <span class="font-mono text-foreground/80">kubectl config set-context --current --namespace=dev</span>.
            </div>
            <div>
              Node.js shell: scripts under <span class="font-mono text-foreground/80">/work</span>, mounted volumes under{" "}
              <span class="font-mono text-foreground/80">/volumes/&lt;ns&gt;/&lt;claim&gt;</span>.
            </div>
            <div class="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 border-t border-border pt-2">
              {[
            ["complete", "Tab"],
            ["history", "↑ ↓"],
            ["cancel / reset line", "Ctrl+C"],
            ["clear screen", "Ctrl+L"],
            ["edit line", "Ctrl+U K W"],
            ["minimize / restore", "Ctrl+J"],
            ["copy / paste", "Ctrl+Shift+C V"],
        ].map(([what, keys]) => (<>
                  <span>{what}</span>
                  <Kbd>{keys}</Kbd>
                </>))}
            </div>
          </div>
        </HelpPopover>
      </div>
    </>);
}
function ContextualList() {
    const section = () => sectionOf(S.view);
    return (<Switch>
      <Match when={section() === "dashboard" || section() === "vision"}>
        <GroupTitle>{section() === "dashboard" ? "Quick links" : "Canvas"}</GroupTitle>
        <Show when={section() === "vision"}>
          <SideRow dot="bg-cyan-400" label="Home dashboard" onClick={() => navigate("dashboard")}/>
        </Show>
        <For each={NAV.filter((n) => n.view !== "dashboard" && n.view !== "vision")}>
          {(n) => (<SideRow dot="bg-blue-400" label={n.label} active={S.view === n.view} onClick={() => navigate(n.view)}/>) }
        </For>
        <GroupTitle>Status</GroupTitle>
        <SideRow dot={S.mesh.status === "connected" ? "bg-emerald-400" : "bg-amber-400"} label={"Mesh " + (S.mesh.status || "idle")} onClick={() => navigate("network")}/>
        <SideRow dot={(S.devices || []).some((d) => d.state === "Online") ? "bg-emerald-400" : "bg-zinc-500"} label="Devices online" right={(S.devices || []).filter((d) => d.state === "Online").length} onClick={() => navigate("devices")}/>
        <GroupTitle>Debug</GroupTitle>
        <SideRow dot="bg-zinc-500" label="Terminal · logs & data" onClick={() => navigate("terminal")}/>
      </Match>
      <Match when={section() === "chats"}>
        <GroupTitle>Conversations</GroupTitle>
        <Show when={(S.chats || []).length} fallback={<div class="px-2 py-2 text-[12px] text-muted-foreground">No conversations yet</div>}>
          <For each={(S.chats || []).slice().sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 16)}>
            {(c) => (<SideRow dot={c.unread > 0 ? "bg-blue-400" : "bg-zinc-500"} label={c.title || "Conversation"} right={c.unread > 0 ? c.unread : undefined} active={S.ui.activeChatId === c.id} onClick={() => { S.ui.activeChatId = c.id; navigate("chats"); }}/>) }
          </For>
        </Show>
        <GroupTitle>People</GroupTitle>
        <SideRow dot="bg-emerald-400" label="Contacts" onClick={() => navigate("contacts")}/>
      </Match>
      <Match when={section() === "contacts"}>
        <GroupTitle>Address book</GroupTitle>
        <Show when={(S.contacts || []).length} fallback={<div class="px-2 py-2 text-[12px] text-muted-foreground">No contacts yet</div>}>
          <For each={(S.contacts || []).slice(0, 16)}>
            {(c) => (<SideRow dot="bg-emerald-400" label={c.name || "Contact"} active={S.ui.activeContactId === c.id} onClick={() => { S.ui.activeContactId = c.id; navigate("contacts"); }}/>) }
          </For>
        </Show>
      </Match>
      <Match when={section() === "apps" || section() === "devices" || section() === "studio" || section() === "wallet" || section() === "exchange"}>
        <GroupTitle>{section() === "apps" ? "Apps" : section() === "devices" ? "Devices" : section() === "studio" ? "Studio" : section() === "wallet" ? "Wallet" : "Exchange"}</GroupTitle>
        <For each={NAV.filter((n) => ["apps", "devices", "studio", "wallet", "exchange"].includes(n.view))}>
          {(n) => (<SideRow dot="bg-blue-400" label={n.label} active={S.view === n.view} onClick={() => navigate(n.view)}/>) }
        </For>
        <Show when={section() === "apps"}>
          <GroupTitle>Recent apps</GroupTitle>
          <For each={(S.wasiImages || []).slice().sort((a, b) => (b.signedAt || 0) - (a.signedAt || 0)).slice(0, 8)}>
            {(img) => (<SideRow dot="bg-violet-400" label={img.name || "app"} right={img.version} onClick={() => navigate("apps")}/>) }
          </For>
        </Show>
      </Match>
      <Match when={section() === "cluster" && CLUSTER_SECTIONS.has(S.view)}>
        <GroupTitle>Cluster tools</GroupTitle>
        <For each={[
            ["cluster", "Cluster overview", "LayoutGrid"],
            ["deployments", "Deployments", "Layers"],
            ["pods", "Pods", "Box"],
            ["services", "Services", "Network"],
            ["network", "Mesh & Tor", "Route"],
            ["nodes", "Nodes", "Server"],
            ["volumes", "Volumes", "Database"],
            ["events", "Events", "Activity"],
            ["access", "Access & RBAC", "ShieldCheck"],
            ["terminal", "Terminal", "Terminal"],
            ["git", "Git state", "GitBranch"],
            ["settings", "Settings", "Settings"],
          ]}>
          {(t) => (<SideRow dot={S.view === t[0] ? "bg-blue-400" : "bg-zinc-500"} label={t[1]} active={S.view === t[0]} onClick={() => navigate(t[0])}/>) }
        </For>
      </Match>
      <Match when={section() === "cluster"}>
        <GroupTitle>Cluster tools</GroupTitle>
        <For each={[
            ["overview", "Cluster overview"],
            ["deployments", "Deployments"],
            ["pods", "Pods"],
            ["services", "Services"],
            ["network", "Mesh & Tor"],
            ["nodes", "Nodes"],
            ["volumes", "Volumes"],
            ["events", "Events"],
            ["access", "Access & RBAC"],
            ["devices", "Devices & fingerprint"],
            ["git", "Git state"],
            ["terminal", "Terminal"],
            ["settings", "Settings"],
          ]}>
          {(t) => (<SideRow dot="bg-zinc-500" label={t[1]} onClick={() => navigate(t[0])}/>) }
        </For>
      </Match>
      <Match when={section() === "deployments"}>
        <GroupTitle>Deployments · {visibleDeployments().length}</GroupTitle>
        <Show when={visibleDeployments().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No deployments</div>}>
          <For each={visibleDeployments()}>
            {(d) => {
            const ready = () => runningPodsOf(d).length;
            return (<SideRow dot={ready() === d.replicas && d.replicas > 0 ? "bg-emerald-400" : ready() ? "bg-amber-400" : "bg-zinc-500"} label={d.name} right={ready() + "/" + d.replicas} active={S.view === "deployment" && S.detailId === d.id} onClick={() => openDeployment(d.id)}/>);
        }}
          </For>
        </Show>
      </Match>

      <Match when={section() === "pods"}>
        <GroupTitle>Pods · {visiblePods().length}</GroupTitle>
        <Show when={visiblePods().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No pods</div>}>
          <For each={visiblePods()}>
            {(p) => (<SideRow dot={(STATUS_META[p.status] || STATUS_META.Pending).dot} label={p.name} title={p.name + " · " + (p.nodeName || "unscheduled")} mono right={(p.restarts || 0) + "×"} onClick={() => openPreview("pod", p.id)}/>)}
          </For>
        </Show>
      </Match>

      <Match when={section() === "services"}>
        <GroupTitle>Services · {visibleServices().length}</GroupTitle>
        <Show when={visibleServices().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No services</div>}>
          <For each={visibleServices()}>
            {(s) => (<SideRow dot={endpointsFor(s).length ? "bg-emerald-400" : "bg-zinc-500"} label={s.name} right={s.port} onClick={() => openPreview("service", s.id)}/>)}
          </For>
        </Show>
      </Match>

      <Match when={section() === "network"}>
        <GroupTitle>Mesh routes</GroupTitle>
        <Show when={visibleServices().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No routes</div>}>
          <For each={visibleServices()}>
            {(s) => (<SideRow dot={endpointsFor(s).length ? "bg-blue-400" : "bg-zinc-500"} label={s.ns + "/" + s.name} right={endpointsFor(s).length} onClick={() => openPreview("service", s.id)}/>)}
          </For>
        </Show>
      </Match>

      <Match when={section() === "volumes"}>
        <GroupTitle>Volumes · {visibleVolumes().length}</GroupTitle>
        <Show when={visibleVolumes().length} fallback={<div class="px-2 py-2 text-[11.5px] text-muted-foreground">No claims</div>}>
          <For each={visibleVolumes()}>
            {(v) => (<SideRow dot="bg-emerald-400" label={v.name} title={v.ns + "/" + v.name + " · " + v.capacity} right={v.capacity} active={S.view === "volume" && S.detailId === v.id} onClick={() => openVolume(v.id)}/>)}
          </For>
        </Show>
        <GroupTitle>StorageClasses · {S.storageClasses.length}</GroupTitle>
        <For each={S.storageClasses}>
          {(sc) => (<SideRow dot={sc.isDefault ? "bg-blue-400" : "bg-zinc-500"} label={sc.name} title={sc.provisioner} right={S.volumes.filter((v) => v.storageClass === sc.name).length} onClick={() => navigate("storageclasses")}/>)}
        </For>
      </Match>

      <Match when={section() === "storageclasses"}>
        <GroupTitle>StorageClasses · {S.storageClasses.length}</GroupTitle>
        <For each={S.storageClasses}>
          {(sc) => (<SideRow dot={sc.isDefault ? "bg-blue-400" : "bg-zinc-500"} label={sc.name} title={sc.provisioner} right={S.volumes.filter((v) => v.storageClass === sc.name).length} onClick={() => navigate("storageclasses")}/>)}
        </For>
        <GroupTitle>Claims · {visibleVolumes().length}</GroupTitle>
        <For each={visibleVolumes()}>
          {(v) => <SideRow dot="bg-emerald-400" label={v.name} right={v.capacity} onClick={() => openVolume(v.id)}/>}
        </For>
      </Match>

      <Match when={section() === "nodes"}>
        <GroupTitle>Nodes · {S.nodes.length}</GroupTitle>
        <For each={S.nodes}>
          {(n) => (<SideRow dot={n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400"} label={n.name} title={n.name + " · " + nodeCapacity(n).cpu / 1000 + " CPU · " + bytes(nodeCapacity(n).mem) + " RAM"} mono right={(n.capacity?.cpu || "?") + "c" + (nodeCapacity(n).gpu ? " · " + nodeCapacity(n).gpu + "g" : "")} active={S.view === "node" && S.detailId === n.id} onClick={() => revealNode(n.id)}/>)}
        </For>
      </Match>

      <Match when={section() === "events"}>
        <GroupTitle>Event stream</GroupTitle>
        <SideRow dot="bg-blue-400" label="All events" right={S.events.length} active={S.view === "events" && (S.ui.eventFilter || "all") === "all"} onClick={() => {
            S.ui.eventFilter = "all";
            navigate("events");
        }}/>
        <SideRow dot="bg-amber-400" label="Warnings" right={S.events.filter((e) => e.kind === "Warning").length} active={S.view === "events" && S.ui.eventFilter === "Warning"} onClick={() => {
            S.ui.eventFilter = "Warning";
            navigate("events");
        }}/>
        <SideRow dot="bg-emerald-400" label="Normal" right={S.events.filter((e) => e.kind === "Normal").length} active={S.view === "events" && S.ui.eventFilter === "Normal"} onClick={() => {
            S.ui.eventFilter = "Normal";
            navigate("events");
        }}/>
        <GroupTitle>Recent</GroupTitle>
        <div class="space-y-1 px-1">
          <For each={S.events.slice(0, 8)}>
            {(e) => (<button class="block w-full rounded-md px-1.5 py-1 text-left transition hover:bg-secondary/50" onClick={() => navigate("events")}>
                <div class="flex items-center gap-1.5">
                  <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (e.kind === "Warning" ? "bg-amber-400" : "bg-emerald-400")}/>
                  <span class="truncate text-[11.5px] text-foreground/80">{e.reason}</span>
                  <span class="ml-auto shrink-0 font-mono text-[9.5px] text-muted-foreground/70"><TimeAgo ts={e.ts}/></span>
                </div>
                <div class="truncate pl-3 text-[10.5px] text-muted-foreground">{e.msg}</div>
              </button>)}
          </For>
        </div>
      </Match>

      <Match when={section() === "terminal"}>
        <QuickTerminal />
      </Match>

      <Match when={section() === "settings"}>
        <GroupTitle>Console</GroupTitle>
        <SideRow dot="bg-emerald-400" label="Runtime: cluster" onClick={() => navigate("settings")}/>
        <SideRow dot="bg-blue-400" label="Service mesh" onClick={() => navigate("network")}/>
        <SideRow dot="bg-violet-400" label="Nodes & hardware" onClick={() => navigate("nodes")}/>
        <SideRow dot="bg-zinc-400" label="Event stream" onClick={() => navigate("events")}/>
      </Match>

      <Match when={section() === "overview" || section() === "settings"}>
        <GroupTitle>Namespaces</GroupTitle>
        <button onClick={() => setNamespace("*")} class={"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-secondary/60 " + (S.ui.nsAll ? "bg-secondary/60" : "")}>
          <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (S.ui.nsAll ? "bg-blue-400" : "bg-zinc-600")}/>
          <span class={"min-w-0 flex-1 truncate text-[12px] " + (S.ui.nsAll ? "text-foreground" : "text-foreground/75")}>All namespaces</span>
          <span class="shrink-0 font-mono text-[10px] text-muted-foreground/80">{S.deployments.length}d/{S.pods.filter((p) => p.status !== "Terminating").length}p</span>
        </button>
        <For each={S.namespaces}>
          {(ns) => {
            const deps = () => S.deployments.filter((d) => d.ns === ns).length;
            const pods = () => S.pods.filter((p) => p.ns === ns && p.status !== "Terminating").length;
            return (<button onClick={() => setNamespace(ns)} class={"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-secondary/60 " +
                    (S.ns === ns ? "bg-secondary/60" : "")}>
                <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (S.ns === ns ? "bg-blue-400" : "bg-zinc-600")}/>
                <span class={"min-w-0 flex-1 truncate text-[12px] " + (S.ns === ns ? "text-foreground" : "text-foreground/75")}>{ns}</span>
                <span class="shrink-0 font-mono text-[10px] text-muted-foreground/80">{deps()}d/{pods()}p</span>
              </button>);
        }}
        </For>
        <GroupTitle>Nodes · {S.nodes.length}</GroupTitle>
        <For each={S.nodes}>
          {(n) => (<SideRow dot={n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400"} label={n.name} title={n.name + (n.unschedulable ? " · scheduling disabled" : " · Ready")} mono right={(n.capacity?.cpu || "?") + "c" + (nodeCapacity(n).gpu ? " · " + nodeCapacity(n).gpu + "g" : "")} onClick={() => revealNode(n.id)}/>)}
        </For>
      </Match>
    </Switch>);
}
export function SidebarInner(props) {
    const cap = () => clusterCapacity();
    const readyNodes = () => S.nodes.filter((n) => n.status === "Ready" && !n.unschedulable).length;
    const showNamespace = () => ["dashboard", "cluster", "overview", "deployments", "deployment", "pods", "services", "network", "volumes", "volume", "storageclasses", "nodes", "node", "events", "access", "git", "terminal"].includes(sectionOf(S.view));
    return (<div class="flex h-full min-h-0 w-full flex-col">
      <div class="flex items-center gap-1 px-3 pt-4 pb-2">
        <button onClick={() => navigate("dashboard")} class="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-secondary/60">
          <span class="vision-mark grid size-7 shrink-0 place-items-center rounded-lg text-cyan-100">
            <Eye class="size-4"/>
          </span>
          <span class="min-w-0 flex-1 text-left">
            <span class="block truncate text-[12.5px] font-semibold tracking-wide text-foreground">vision-local</span>
            <span class="flex items-center gap-1 text-[10.5px] text-muted-foreground">
              <span class={"h-1 w-1 rounded-full " + (S.clusterSource === "real" ? "bg-emerald-400" : "bg-emerald-400")}/>
              {S.clusterSource === "real" ? "real cluster · " + (S.realCluster.context || S.realCluster.cluster || "connected") : "live field"}
            </span>
          </span>
          <ChevronDown class="size-3.5 shrink-0 text-muted-foreground/60"/>
        </button>
        <Show when={props.onClose}>
          <button type="button" title="Close navigation" aria-label="Close navigation" onClick={() => props.onClose?.()} class="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground">
            <X class="size-4"/>
          </button>
        </Show>
      </div>

      <Show when={showNamespace()}>
        <div class="px-2.5 pb-2">
          <label class="mb-1 block text-[11px] font-semibold tracking-wider text-muted-foreground/85 uppercase" for="ns-select">
            Namespace
          </label>
          <select id="ns-select" class={selectCls + " h-8 text-[12px]"} value={S.ui.nsAll ? "*" : S.ns} onChange={(e) => setNamespace(e.currentTarget.value)}>
            <option value="*">All namespaces</option>
            <For each={S.namespaces}>{(ns) => <option value={ns}>{ns}</option>}</For>
          </select>
        </div>
      </Show>

      <div class="thin-scroll min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
        <ContextualList />
      </div>

      <div class="p-3 pt-1">
        <div class="rounded-[20px] border border-white/[0.06] bg-white/[0.035] p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <div class="flex items-center justify-between gap-2">
            <span class="flex min-w-0 items-center gap-1.5 text-[11px] text-foreground/80">
              <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (readyNodes() === S.nodes.length && S.nodes.length ? "bg-emerald-400" : "bg-amber-400")}/>
              <span class="truncate">{readyNodes()}/{S.nodes.length} nodes ready</span>
            </span>
            <button class="shrink-0 text-[10.5px] text-primary transition-colors hover:text-primary/80" onClick={() => navigate("nodes")}>
              View
            </button>
          </div>
          <div class="mt-2.5 space-y-2">
            <UsageBar label="CPU" value={cap().cpu ? (cap().ucpu / cap().cpu) * 100 : 0} text={fmtCpu(cap().ucpu) + " / " + fmtCpu(cap().cpu)}/>
            <UsageBar label="Memory" value={cap().mem ? (cap().umem / cap().mem) * 100 : 0} text={fmtMem(cap().umem) + " / " + fmtMem(cap().mem)}/>
            <UsageBar label="GPU" value={cap().gpu ? (cap().ugpu / cap().gpu) * 100 : 0} text={cap().ugpu + " / " + cap().gpu} tone={cap().gpu ? "bg-violet-500/80" : "bg-secondary"}/>
          </div>
        </div>
      </div>
    </div>);
}
/* ============================================================
   Top bar
   ============================================================ */
function LiveClock() {
    const [now, setNow] = createSignal(new Date());
    onMount(() => {
        const timer = setInterval(() => setNow(new Date()), 1000);
        onCleanup(() => clearInterval(timer));
    });
    const time = () => now().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const date = () => now().toLocaleDateString([], { month: "short", day: "numeric" });
    return (<div class="vision-glass os-chrome-extra hidden h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-muted-foreground lg:flex" title={now().toLocaleString()} aria-label={"Current time " + time()} aria-live="off">
      <Clock class="size-3.5 text-cyan-300/80"/>
      <span class="font-mono text-[11px] tabular-nums text-foreground/85">{time()}</span>
      <span class="hidden text-[10px] text-muted-foreground/65 xl:inline">{date()}</span>
    </div>);
}
export function Topbar() {
    const section = () => sectionOf(S.view);
    const crumbLabel = () => SECTION_LABEL[S.view] || SECTION_LABEL[section()] || "cluster";
    const activeNav = () => NAV.find((n) => n.view === section());
    const ActiveIcon = () => activeNav()?.icon || LayoutGrid;
    const detailName = () => {
        if (S.view === "deployment")
            return S.deployments.find((d) => d.id === S.detailId)?.name || "deployment";
        if (S.view === "node")
            return S.nodes.find((n) => n.id === S.detailId)?.name || "node";
        if (S.view === "volume")
            return S.volumes.find((v) => v.id === S.detailId)?.name || "volume";
        return null;
    };
    const minimalChrome = () => S.view === "home" || S.view === "overview-home" || S.view === "vision";
    return (<div class={"os-overlay-chrome pointer-events-none absolute inset-x-0 top-0 z-40 flex items-start justify-between gap-2 p-3 sm:p-4" + (minimalChrome() ? " is-vision-chrome" : "")}>
      <div class="pointer-events-auto flex min-w-0 items-center gap-2">
        <button type="button" class="vision-glass os-orb grid size-10 shrink-0 place-items-center rounded-full text-foreground/80 transition-all hover:border-cyan-300/30 hover:text-foreground active:scale-95" title="Navigation and options" aria-label="Navigation and options" aria-expanded={sidebarOpen()} onClick={() => setSidebarOpen(!sidebarOpen())}>
          <Menu class="size-[17px]"/>
        </button>
        <button type="button" onClick={() => navigate("dashboard")} class="vision-glass flex h-10 min-w-0 shrink-0 items-center gap-2 rounded-full pr-3.5 pl-1.5 transition-all hover:border-cyan-300/25" title="Vision home">
          <span class="vision-mark grid size-7 place-items-center rounded-full text-cyan-100">
            <Eye class="size-3.5"/>
          </span>
          <span class="text-[11px] font-semibold tracking-[0.22em] text-foreground">VISION</span>
          <Show when={section() !== "dashboard" && section() !== "vision" && section() !== "home"}>
            <span class="hidden h-3 w-px bg-white/10 sm:block"/>
            <span class="hidden min-w-0 items-center gap-1 text-[10.5px] text-muted-foreground sm:flex">
              <Dynamic component={ActiveIcon()} class="size-3.5 text-cyan-300/85"/>
              <span class="truncate">{crumbLabel()}</span>
              <Show when={detailName()}>
                <span class="text-muted-foreground/40">/</span>
                <span class="max-w-[120px] truncate font-mono text-[10px]">{detailName()}</span>
              </Show>
            </span>
          </Show>
        </button>
      </div>

      <div class="pointer-events-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
        <Show when={S.clusterSource === "real"}>
          <span class="vision-glass hidden h-10 items-center gap-1.5 rounded-full px-3 text-[10px] text-emerald-200 sm:flex" title={"Real cluster " + (S.realCluster.server || "")}>
            <span class="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]"/>
            <span class="max-w-[150px] truncate font-mono">{S.realCluster.context || "real"}</span>
            <span class="text-emerald-200/60">real</span>
          </span>
        </Show>
        <span class="vision-glass os-chrome-extra hidden h-10 items-center gap-1.5 rounded-full px-3 text-[10px] text-muted-foreground xl:flex" title={"Mesh " + (S.mesh.status || "idle")}>
          <span class={"size-1.5 rounded-full " + (S.mesh.status === "connected" ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]" : S.mesh.status === "connecting" ? "bg-amber-400" : "bg-zinc-500")}/>
          mesh {S.mesh.status === "connected" ? "live" : (S.mesh.status || "idle")}
        </span>

        <button type="button" onClick={openPalette} class="vision-glass os-chrome-extra hidden h-10 items-center gap-2 rounded-full pr-2 pl-3 text-muted-foreground transition-all hover:border-cyan-300/25 hover:text-foreground md:flex" aria-label="Search pages, resources and actions" title={"Open command palette (" + PALETTE_HINT + ")"}>
          <Search class="size-3.5 shrink-0"/>
          <span class="w-28 text-left text-[11.5px] xl:w-36">Search or run…</span>
          <Kbd>{PALETTE_HINT}</Kbd>
        </button>
        <button type="button" onClick={openPalette} class="vision-glass grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground transition-all hover:border-cyan-300/25 hover:text-foreground md:hidden" aria-label="Search pages, resources and actions" title={"Open command palette (" + PALETTE_HINT + ")"}>
          <Search class="size-4"/>
        </button>

        <LiveClock />

        <button type="button" class="vision-glass os-chrome-extra hidden size-10 shrink-0 place-items-center rounded-full text-muted-foreground transition-all hover:border-cyan-300/25 hover:text-foreground active:scale-95 sm:grid" title="Invite a device with QR, NFC or link" aria-label="Invite a device" onClick={() => openInvite("invite")}>
          <QrCode class="size-4"/>
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger as={(p) => <button type="button" class="vision-glass os-chrome-extra hidden size-10 shrink-0 place-items-center rounded-full text-muted-foreground transition-all hover:border-cyan-300/25 hover:text-foreground active:scale-95 lg:grid" aria-label="Create" title="Create" {...p}>
              <Plus class="size-4"/>
            </button>}/>
          <Portal>
            <DropdownMenuContent class="w-60">
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("deploy")}>
                <Layers class="mt-0.5 size-3.5"/>
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Deployment</span>
                  <span class="block text-[10.5px] text-muted-foreground">Run a workload</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("service")}>
                <Network class="mt-0.5 size-3.5"/>
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Service</span>
                  <span class="block text-[10.5px] text-muted-foreground">Expose a deployment</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => openModal("yaml")}>
                <FileCode2 class="mt-0.5 size-3.5"/>
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Apply YAML</span>
                  <span class="block text-[10.5px] text-muted-foreground">Paste a manifest</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem class="items-start gap-2 py-2" onSelect={() => navigate("studio")}>
                <Hammer class="mt-0.5 size-3.5"/>
                <span class="min-w-0">
                  <span class="block text-[12.5px] text-foreground">Assemble workspace image</span>
                  <span class="block text-[10.5px] text-muted-foreground">Write, sign &amp; publish WASI</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator/>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("volume")}>
                <Database class="size-3.5 text-cyan-300"/>
                <span class="text-[12.5px] text-foreground">PersistentVolumeClaim</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("storageclass")}>
                <HardDrive class="size-3.5 text-violet-300"/>
                <span class="text-[12.5px] text-foreground">StorageClass</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openModal("node")}>
                <Server class="size-3.5 text-emerald-300"/>
                <span class="text-[12.5px] text-foreground">Node</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator/>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => deploySample()}>
                <Zap class="size-3.5 text-amber-300"/>
                <span class="text-[12.5px] text-foreground">Deploy sample stack</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </Portal>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger as={(p) => <button type="button" class="vision-glass os-chrome-extra grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground transition-all hover:border-cyan-300/25 hover:text-foreground active:scale-95" aria-label="More actions" title="More actions" {...p}>
              <MoreVertical class="size-4"/>
            </button>}/>
          <Portal>
            <DropdownMenuContent class="w-56">
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => openInvite("invite")}>
                <QrCode class="size-3.5"/>
                <span class="text-[12px]">Invite a device</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => reconcileNow()}>
                <RefreshCw class="size-3.5"/>
                <span class="text-[12px]">Reconcile now</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => navigate("settings")}>
                <Settings class="size-3.5"/>
                <span class="text-[12px]">Settings</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator/>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => navigate("terminal")}>
                <Terminal class="size-3.5"/>
                <span class="text-[12px]">Terminal</span>
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => navigate("studio")}>
                <Hammer class="size-3.5"/>
                <span class="text-[12px]">Open Studio</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator/>
              <DropdownMenuItem class="gap-2 py-2" onSelect={() => deploySample()}>
                <Zap class="size-3.5 text-amber-300"/>
                <span class="text-[12px]">Deploy sample stack</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </Portal>
        </DropdownMenu>
      </div>
    </div>);
}
/* ============================================================
   Status bar
   ============================================================ */
export function StatusBar() {
    const totalPods = () => S.pods.filter((p) => p.status !== "Terminating").length;
    return (<footer class="os-statusbar hidden h-7 shrink-0 items-center gap-3 px-3 font-mono text-[9.5px] text-muted-foreground/70 md:flex">
      <span class="flex shrink-0 items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.8)]"/>
        {S.clusterSource === "real" ? "real cluster" : "vision os"}
      </span>
      <Show when={S.clusterSource === "real"}>
        <span class="hidden shrink-0 truncate sm:inline" title={S.realCluster.server || ""}>{S.realCluster.context || S.realCluster.cluster || "connected"}{S.realCluster.version ? " · " + S.realCluster.version : ""}</span>
      </Show>
      <span class="hidden shrink-0 sm:inline">{S.nodes.length} nodes</span>
      <span class="hidden truncate md:inline">mesh {shortMesh() || "starting…"}</span>
      <span class="ml-auto hidden shrink-0 sm:inline">cpu {Math.round(S.stats.cpu)}m</span>
      <span class="hidden shrink-0 sm:inline">mem {bytes(S.stats.mem)}</span>
      <span class="shrink-0">pods {runningCount()}/{totalPods()}</span>
    </footer>);
}
