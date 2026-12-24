import { For, Show } from "solid-js";
import { S, save, clusterCapacity, runningCount, shortMesh } from "@/lib/store";
import { fmtCpu, fmtMem, bytes } from "@/lib/core";
import { go, setNamespace } from "@/lib/ui";
import { PageHeader, CardBox, StatCard, UsageBar, selectCls, Chip } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
    LayoutGrid, Layers, Box, Network, Route, Database, HardDrive, Server, Activity,
    ShieldCheck, GitBranch, Terminal as TerminalIcon, Settings, Smartphone, ChevronRight,
    HeartPulse, Cpu, Wifi, WifiOff, Fingerprint, CheckCircle2, CircleAlert, Users,
} from "lucide-solid";

const TOOLS = [
    { view: "overview", label: "Cluster overview", desc: "Workloads, events, capacity and mesh health", icon: LayoutGrid, group: "core" },
    { view: "deployments", label: "Deployments", desc: "Manage workloads, replicas and YAML", icon: Layers, group: "core" },
    { view: "pods", label: "Pods", desc: "Inspect pods, logs and terminals", icon: Box, group: "core" },
    { view: "services", label: "Services", desc: "ClusterIP routing and endpoints", icon: Network, group: "core" },
    { view: "network", label: "Mesh & Tor", desc: "Gateway connection, contacts and service mesh", icon: Route, group: "core" },
    { view: "nodes", label: "Nodes", desc: "Host capacity, labels and scheduling", icon: Server, group: "infrastructure" },
    { view: "volumes", label: "Volumes", desc: "PersistentVolumeClaims backed by IndexedDB", icon: Database, group: "infrastructure" },
    { view: "storageclasses", label: "StorageClasses", desc: "Volume provisioners and policies", icon: HardDrive, group: "infrastructure" },
    { view: "events", label: "Events", desc: "Recent cluster activity and warnings", icon: Activity, group: "operations" },
    { view: "access", label: "Access & RBAC", desc: "ServiceAccounts, roles, webhooks and secrets", icon: ShieldCheck, group: "operations" },
    { view: "devices", label: "Devices & fingerprint", desc: "Trusted devices, fingerprint daemon, push", icon: Smartphone, group: "operations" },
    { view: "git", label: "Git state", desc: "Explicit snapshot export and repository mirror", icon: GitBranch, group: "operations" },
    { view: "terminal", label: "Terminal", desc: "Browser-native kubectl and node shell", icon: TerminalIcon, group: "operations" },
    { view: "settings", label: "Settings", desc: "Export, import, reset and runtime diagnostics", icon: Settings, group: "operations" },
];

export function ClusterView() {
    const cap = () => clusterCapacity();
    const readyNodes = () => S.nodes.filter((n) => n.status === "Ready" && !n.unschedulable).length;
    const warnings = () => S.events.filter((e) => e.kind === "Warning").length;
    return (
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <PageHeader
                title="Cluster & tools"
                sub="Namespace selector, health and every debugging surface in Vision."
                actions={
                    <>
                        <div class="flex items-center gap-1.5">
                            <label class="text-[10.5px] tracking-wide text-muted-foreground uppercase" for="cluster-ns">Namespace</label>
                            <select
                                id="cluster-ns"
                                class={selectCls + " h-8 w-auto min-w-[150px] text-[12px]"}
                                value={S.ui.nsAll ? "*" : S.ns}
                                onChange={(e) => setNamespace(e.currentTarget.value)}
                            >
                                <option value="*">All namespaces</option>
                                <For each={S.namespaces}>{(ns) => <option value={ns}>{ns}</option>}</For>
                            </select>
                        </div>
                        <Button size="sm" onClick={() => go("pods")}>
                            <Box class="size-3.5" /> Pods
                        </Button>
                    </>
                }
            />

            <div class="mb-4 flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2.5">
                <span class="flex items-center gap-1.5 text-[11.5px] text-foreground/85">
                    <span class={"size-1.5 rounded-full " + (readyNodes() === S.nodes.length && S.nodes.length ? "bg-emerald-400" : "bg-amber-400")} />
                    {readyNodes()}/{S.nodes.length} nodes ready
                </span>
                <span class="text-muted-foreground/50">·</span>
                <span class="text-[11.5px] text-foreground/85">{runningCount()} pods running</span>
                <span class="text-muted-foreground/50">·</span>
                <span class="flex items-center gap-1.5 text-[11.5px] text-foreground/85">
                    <Show when={S.mesh.status === "connected"} fallback={<WifiOff class="size-3.5 text-amber-400" />}>
                        <Wifi class="size-3.5 text-emerald-400" />
                    </Show>
                    mesh {S.mesh.status === "connected" ? "connected" : S.mesh.status}
                </span>
                <span class="text-muted-foreground/50">·</span>
                <span class="flex items-center gap-1.5 text-[11.5px] text-foreground/85">
                    <Fingerprint class="size-3.5 text-amber-300" />
                    fingerprint {S.fingerprint?.status === "ready" || S.device?.fpVerifiedAt ? "ready" : (S.fingerprint?.status || "idle")}
                </span>
                <Show when={warnings() > 0}>
                    <Badge variant="outline" class="ml-auto border-amber-500/30 bg-amber-500/10 text-[9.5px] text-amber-200">{warnings()} warning{warnings() === 1 ? "" : "s"}</Badge>
                </Show>
                <Chip class="ml-auto" active={!!S.ui.nsAll} onClick={() => setNamespace("*")}>All namespaces</Chip>
                <Chip active={!S.ui.nsAll} onClick={() => setNamespace(S.ns)}>{S.ns}</Chip>
            </div>

            <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <StatCard label="Nodes" value={readyNodes() + "/" + S.nodes.length} sub="ready" icon={Server} tone="text-emerald-400" />
                <StatCard label="Pods" value={runningCount()} sub={"of " + S.pods.filter((p) => p.status !== "Terminating").length} icon={Box} tone="text-blue-400" />
                <StatCard label="Deployments" value={S.deployments.length} sub={S.ui.nsAll ? "all namespaces" : "in " + S.ns} icon={Layers} tone="text-violet-400" />
                <StatCard label="Connected devices" value={(S.devices || []).filter((d) => d.state === "Online").length} sub={"of " + (S.devices || []).length} icon={Smartphone} tone="text-emerald-400" />
            </div>

            <div class="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
                <div class="min-w-0 space-y-4">
                    <Show when={["core", "infrastructure", "operations"].map((group) => ({ group, items: TOOLS.filter((t) => t.group === group) }))}>
                        <For each={["core", "infrastructure", "operations"]}>
                            {(group) => (
                                <CardBox title={group === "core" ? "Cluster core" : group === "infrastructure" ? "Infrastructure" : "Operations & debugging"}>
                                    <div class="grid gap-2 p-3 sm:grid-cols-2 lg:grid-cols-3">
                                        <For each={TOOLS.filter((t) => t.group === group)}>
                                            {(t) => (
                                                <button type="button" class="group flex items-start gap-2.5 rounded-lg border border-border/70 bg-background/40 p-3 text-left transition hover:border-blue-500/40 hover:bg-secondary/40" onClick={() => go(t.view)}>
                                                    <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-secondary/60 text-muted-foreground group-hover:text-blue-300">
                                                        <t.icon class="size-4" />
                                                    </span>
                                                    <span class="min-w-0 flex-1">
                                                        <span class="flex items-center gap-1.5">
                                                            <span class="truncate text-[12px] font-medium text-foreground/90">{t.label}</span>
                                                            <ChevronRight class="ml-auto size-3 shrink-0 text-muted-foreground/50" />
                                                        </span>
                                                        <span class="mt-0.5 block text-[10.5px] leading-relaxed text-muted-foreground">{t.desc}</span>
                                                    </span>
                                                </button>
                                            )}
                                        </For>
                                    </div>
                                </CardBox>
                            )}
                        </For>
                    </Show>
                </div>

                <div class="min-w-0 space-y-4">
                    <CardBox title={<span class="flex items-center gap-2"><HeartPulse class="size-3.5 text-emerald-400" /> Health</span>} bodyClass="space-y-2 p-4">
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class={"size-1.5 rounded-full " + (readyNodes() === S.nodes.length && S.nodes.length ? "bg-emerald-400" : "bg-amber-400")} />
                            <span class="flex-1 text-foreground/85">Nodes ready</span>
                            <span class="font-mono text-[10.5px] text-muted-foreground">{readyNodes()}/{S.nodes.length}</span>
                        </div>
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class={"size-1.5 rounded-full " + (S.clusterAgent?.controlPlane ? (S.clusterAgent?.etcd?.isLeader ? "bg-emerald-400" : "bg-sky-400") : (S.clusterAgent?.worker?.healthy ? "bg-sky-400" : "bg-amber-400"))} />
                            <span class="flex-1 text-foreground/85">Cluster node · {S.clusterAgent?.state || "starting"}</span>
                            <span class="truncate font-mono text-[10px] text-muted-foreground">{(S.clusterAgent?.controlPlane ? "etcd " + (S.clusterAgent?.etcd?.isLeader ? "leader" : "follower") : "worker") + " · " + (S.clusterAgent?.members?.length || 0) + " member(s)"}</span>
                        </div>
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class={"size-1.5 rounded-full " + (S.mesh.status === "connected" ? "bg-emerald-400" : "bg-amber-400")} />
                            <span class="flex-1 text-foreground/85">Mesh gateway</span>
                            <span class="truncate font-mono text-[10px] text-muted-foreground">{shortMesh() || S.mesh.status}</span>
                        </div>
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class={"size-1.5 rounded-full " + (S.fingerprint?.status === "ready" || S.device?.fpVerifiedAt ? "bg-emerald-400" : "bg-zinc-500")} />
                            <span class="flex-1 text-foreground/85">Fingerprint daemon</span>
                            <span class="font-mono text-[10.5px] text-muted-foreground">{S.fingerprint?.status || "idle"}</span>
                        </div>
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class={"size-1.5 rounded-full " + (warnings() === 0 ? "bg-emerald-400" : "bg-amber-400")} />
                            <span class="flex-1 text-foreground/85">Warnings</span>
                            <span class="font-mono text-[10.5px] text-muted-foreground">{warnings()}</span>
                        </div>
                        <Show when={S.mesh.error}>
                            <div class="rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[10.5px] text-amber-200">{S.mesh.error}</div>
                        </Show>
                        <Show when={S.wallet?.error}>
                            <div class="rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[10.5px] text-amber-200">Wallet: {S.wallet.error}</div>
                        </Show>
                    </CardBox>
                    <CardBox title={<span class="flex items-center gap-2"><Cpu class="size-3.5 text-blue-400" /> Capacity</span>} bodyClass="space-y-3 p-4">
                        <UsageBar label="CPU" value={cap().cpu ? (cap().ucpu / cap().cpu) * 100 : 0} text={fmtCpu(cap().ucpu) + " / " + fmtCpu(cap().cpu)} />
                        <UsageBar label="Memory" value={cap().mem ? (cap().umem / cap().mem) * 100 : 0} text={fmtMem(cap().umem) + " / " + fmtMem(cap().mem)} />
                        <UsageBar label="GPU" value={cap().gpu ? (cap().ugpu / cap().gpu) * 100 : 100} text={cap().ugpu + " / " + cap().gpu} tone={cap().gpu ? undefined : "bg-secondary"} />
                        <UsageBar label="Pods" value={cap().pods ? (cap().upods / cap().pods) * 100 : 0} text={cap().upods + " / " + cap().pods} />
                        <div class="border-t border-border pt-3 text-[10.5px] leading-relaxed text-muted-foreground">
                            Host: {S.host?.cores || "?"} vCPU · {S.host?.memGb || "?"} GiB RAM · {S.host?.os || "browser"}/{S.host?.arch || "wasm"}
                            <div class="mt-1 font-mono break-all">cluster: {S.clusterAgent?.clusterId || "—"} · node: {S.clusterAgent?.nodeId || "—"} · leader: {S.clusterAgent?.leaderId || "—"}</div>
                        </div>
                    </CardBox>
                    <CardBox title="Debug shortcuts" bodyClass="space-y-1.5 p-3">
                        <Button variant="outline" size="sm" class="w-full justify-start" onClick={() => go("events")}><Activity class="size-3.5" /> Event stream &amp; warnings</Button>
                        <Button variant="outline" size="sm" class="w-full justify-start" onClick={() => go("terminal")}><TerminalIcon class="size-3.5" /> Terminal &amp; kubectl</Button>
                        <Button variant="outline" size="sm" class="w-full justify-start" onClick={() => go("devices")}><Smartphone class="size-3.5" /> Devices &amp; device log</Button>
                        <Button variant="outline" size="sm" class="w-full justify-start" onClick={() => go("settings")}><Settings class="size-3.5" /> Export, import &amp; reset</Button>
                    </CardBox>
                </div>
            </div>
        </div>
    );
}
