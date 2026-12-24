import { For, Show, createSignal, createMemo } from "solid-js";
import { S, save, visiblePods, visibleDeployments, clusterCapacity, runningCount, shortMesh, nodeUsageInfo, detectHostProfile, hostResourceReport, volFilesSnapshot } from "@/lib/store";
import { bytes, fmtCpu, fmtMem, ago, downloadFile } from "@/lib/core";
import { syncStorageWithPeers } from "@/lib/storage-sync";
import { go, openChat, openInvite, openPodsForNamespace, openDeployment, openPreview, revealNode } from "@/lib/ui";
import { formatMesh } from "@/lib/wallet";
import { chatTitle, lastMessageFor, messagePreview, unreadChatCount, startChatWithPeer } from "@/lib/chat";
import { toast } from "@/lib/toast";
import { updaterStatus, checkAndDownloadUpdate } from "@/lib/updater";
import { privilegedFresh, fingerprintVerified } from "@/lib/devices";
import { PageHeader, CardBox, StatCard, UsageBar, EmptyState, TimeAgo, EventDot, Chip, CopyChip, SubTabs } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { QrCode } from "@/components/QrCode";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import {
    Home as HomeIcon, MessageSquare, Users, AppWindow, Smartphone, Hammer, Wallet, Server,
    Plus, QrCode as QrIcon, ShieldCheck, Fingerprint, Activity, Cpu, MemoryStick, HeartPulse,
    Bot, Wifi, WifiOff, ChevronRight, Settings2, Pin, PinOff, Box, Layers, Network, Database,
    HardDrive, Route, GitBranch, Terminal as TerminalIcon, Settings, Globe, CheckCircle2, CircleAlert,
    Radio, Zap, Download, RefreshCw,
} from "lucide-solid";

const DEFAULT_WIDGETS = { health: true, resources: true, devices: true, chats: true, apps: true, activity: true };
const PIN_OPTIONS = [
    { id: "chats", label: "Chats", icon: MessageSquare, view: "chats" },
    { id: "contacts", label: "Contacts", icon: Users, view: "contacts" },
    { id: "apps", label: "Apps", icon: AppWindow, view: "apps" },
    { id: "studio", label: "Studio", icon: Hammer, view: "studio" },
    { id: "wallet", label: "Wallet", icon: Wallet, view: "wallet" },
    { id: "devices", label: "Devices", icon: Smartphone, view: "devices" },
];
const PIN_ICONS = Object.fromEntries(PIN_OPTIONS.map((p) => [p.id, p.icon]));

function dash() {
    if (!S.ui.dashboard)
        S.ui.dashboard = { pinned: PIN_OPTIONS.map((p) => p.id), widgets: { ...DEFAULT_WIDGETS }, appOrder: [], appPrefs: {} };
    if (!S.ui.dashboard.widgets)
        S.ui.dashboard.widgets = { ...DEFAULT_WIDGETS };
    if (!Array.isArray(S.ui.dashboard.pinned))
        S.ui.dashboard.pinned = PIN_OPTIONS.map((p) => p.id);
    if (!Array.isArray(S.ui.dashboard.appOrder))
        S.ui.dashboard.appOrder = [];
    if (!S.ui.dashboard.appPrefs)
        S.ui.dashboard.appPrefs = {};
    return S.ui.dashboard;
}
function toggleWidget(key) {
    const d = dash();
    d.widgets[key] = !d.widgets[key];
    S.ui.dashboard = { ...d, widgets: { ...d.widgets } };
    save();
}
function togglePin(id) {
    const d = dash();
    const set = new Set(d.pinned || []);
    if (set.has(id))
        set.delete(id);
    else
        set.add(id);
    d.pinned = [...set];
    S.ui.dashboard = { ...d, pinned: [...set] };
    save();
}
function unpinApp(name) {
    const d = dash();
    d.appOrder = (d.appOrder || []).filter((x) => x !== name);
    S.ui.dashboard = { ...d, appOrder: [...d.appOrder] };
    save();
}
function fingerprintLabel() {
    if (S.privilege?.verifiedAt && Date.now() - S.privilege.verifiedAt < 10 * 60 * 1000)
        return "privileged session active";
    if (S.device?.fpVerifiedAt || S.fingerprint?.sessionVerified)
        return "fingerprint verified";
    return "device key ready";
}
function meshLabel() {
    if (S.mesh.status === "connected")
        return "connected";
    if (S.mesh.status === "connecting")
        return "connecting…";
    return "not connected";
}

export function HomeView() {
    const [customize, setCustomize] = createSignal(false);
    const [homeTab, setHomeTab] = createSignal("overview");
    const d = () => dash();
    const cap = () => clusterCapacity();
    const pods = () => visiblePods();
    const deps = () => visibleDeployments();
    const totalPods = () => S.pods.filter((p) => p.status !== "Terminating").length;
    const readyNodes = () => S.nodes.filter((n) => n.status === "Ready" && !n.unschedulable).length;
    const warnings = () => S.events.filter((e) => e.kind === "Warning").length;
    const onlineDevices = () => (S.devices || []).filter((d) => d.state === "Online").length;
    const unread = () => unreadChatCount();
    const wallet = () => S.wallet || {};
    const signedApps = () => (S.wasiImages || []).slice().sort((a, b) => (b.signedAt || 0) - (a.signedAt || 0));
    const recentChats = () => (S.chats || []).slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 5);
    const pinnedApps = () => (d().appOrder || []).map((name) => signedApps().find((i) => i.name === name) || { name, version: "", sha256: "" }).slice(0, 6);
    const widget = (key) => d().widgets[key] !== false;
    const host = () => S.host || {};
    const quota = () => Number(host().quota) || 0;
    const usage = () => Number(host().usage) || 0;
    const localFiles = () => volFilesSnapshot();
    const localBytes = () => localFiles().reduce((sum, f) => sum + String(f.content ?? "").length, 0);
    const syncState = () => S.storageSync || {};
    const storagePct = () => (quota() > 0 ? (usage() / quota()) * 100 : 0);
    const [refreshingHost, setRefreshingHost] = createSignal(false);
    const [downloadBusy, setDownloadBusy] = createSignal(false);
    const upStatus = () => updaterStatus();
    const identityVerified = () => fingerprintVerified() || privilegedFresh();
    async function downloadUpdate() {
        if (downloadBusy())
            return;
        setDownloadBusy(true);
        try {
            const res = await checkAndDownloadUpdate();
            if (!res.ok) {
                toast(res.error || "Update download failed", "err");
                if (/manifest|url|configured/i.test(String(res.error || "")))
                    go("settings");
            }
            else if (res.current || res.available === false) {
                toast(res.message || "Vision is up to date — no APK download URL is published", "info");
                go("settings");
            }
            else if (res.browser)
                toast("APK download started", "ok");
            else if (res.started)
                toast("Android installer opened", "ok");
            else
                toast("Update downloaded", "ok");
        }
        catch (e) {
            toast("Update download failed: " + (e && e.message ? e.message : String(e)), "err");
        }
        finally {
            setDownloadBusy(false);
        }
    }
    async function refreshHost() {
        setRefreshingHost(true);
        try {
            S.host = await detectHostProfile();
            save();
            toast("System resources refreshed", "ok");
        }
        catch (e) {
            toast("Could not refresh resources: " + (e && e.message ? e.message : String(e)), "err");
        }
        finally {
            setRefreshingHost(false);
        }
    }
    function downloadResources() {
        const report = {
            ...hostResourceReport(),
            host: host(),
        };
        report.storage.volumeFiles = localFiles().length;
        report.storage.volumeBytes = localBytes();
        const d = new Date();
        const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0") + "-" + String(d.getHours()).padStart(2, "0") + String(d.getMinutes()).padStart(2, "0");
        downloadFile("lenslite-resources-" + stamp + ".json", JSON.stringify(report, null, 2), "application/json");
    }
    async function syncStorageNow() {
        const res = await syncStorageWithPeers({ all: false });
        if (res.ok && res.skipped)
            toast("No online trusted devices to sync storage with", "warn");
        else if (res.ok)
            toast("Storage sync advertised to " + (res.peers?.length || 0) + " device(s)", "ok");
        else
            toast(res.error || "Storage sync failed", "err");
    }
    async function openDeviceChat(d) {
        try {
            const existing = (S.chats || []).find((c) => c.deviceId === d.id);
            if (existing) {
                openChat(existing.id);
                return;
            }
            const chat = await startChatWithPeer({ id: d.id, name: d.name, kind: d.kind, e2ePub: d.e2ePub });
            openChat(chat?.id || null);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    const healthItems = () => [
        { label: "Cluster", value: readyNodes() + "/" + S.nodes.length + " nodes ready", ok: readyNodes() === S.nodes.length && S.nodes.length > 0, view: "nodes" },
        { label: "Pods", value: runningCount() + "/" + totalPods() + " pods running", ok: totalPods() === 0 || runningCount() === totalPods(), view: "pods" },
        { label: "Mesh gateway", value: meshLabel(), ok: S.mesh.status === "connected", view: "network" },
        ...(S.fingerprint?.status === "connected" || S.fingerprint?.status === "verified" || S.fingerprint?.sessionVerified
            ? [{ label: "Fingerprint reader", value: S.fingerprint?.sessionVerified ? "verified" : "connected", ok: true, view: "devices" }]
            : []),
        { label: "Wallet", value: wallet().error ? String(wallet().error).slice(0, 48) : (wallet().loaded ? formatMesh(wallet().balanceMicros || 0) + " MESH" : "not synced"), ok: wallet().loaded && !wallet().error, view: "wallet" },
        { label: "Warnings", value: warnings() + " event" + (warnings() === 1 ? "" : "s"), ok: warnings() === 0, view: "events" },
    ];

    return (
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <PageHeader
                title="Home"
                sub="Your contacts, chats, apps and cluster at a glance."
                actions={
                    <>
                        <Button variant="outline" size="sm" onClick={() => setCustomize((v) => !v)}>
                            <Settings2 class="size-3.5" /> Customize
                        </Button>
                        <Show when={upStatus().available}>
                            <Button variant="outline" size="sm" class="border-emerald-500/40 bg-emerald-500/10 text-emerald-100 hover:border-emerald-400/60 hover:bg-emerald-500/15" disabled={downloadBusy()} onClick={() => void downloadUpdate()} title="Download the available Vision update">
                                <Download class="size-3.5" /> {downloadBusy() ? "Checking…" : "Download update"}
                            </Button>
                        </Show>
                        <Button variant="outline" size="sm" onClick={() => openInvite("invite")}>
                            <QrIcon class="size-3.5" /> Invite
                        </Button>
                        <Button size="sm" onClick={() => go("chats")}>
                            <MessageSquare class="size-3.5" /> Open chats
                        </Button>
                    </>
                }
            />

            <div class="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-[11px] text-muted-foreground">
                <span class="grid size-7 place-items-center rounded-full bg-blue-500/15 text-blue-300"><Fingerprint class="size-3.5" /></span>
                <span class="text-foreground/85">{S.device?.name || "This device"}</span>
                <Badge variant="outline" class={"gap-1 text-[9.5px] " + (identityVerified() ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200" : "text-muted-foreground")}>
                    <ShieldCheck class="size-2.5" /> {fingerprintLabel()}
                </Badge>
                <span class="hidden sm:inline">·</span>
                <span class="font-mono text-[10px]">{S.device?.id ? S.device.id.slice(0, 22) + "…" : "identity initializing"}</span>
                <span class="ml-auto flex items-center gap-1.5">
                    <span class={"size-1.5 rounded-full " + (S.mesh.status === "connected" ? "bg-emerald-400" : S.mesh.status === "connecting" ? "bg-amber-400" : "bg-zinc-500")} />
                    mesh {meshLabel()}
                </span>
            </div>

            <Show when={customize()}>
                <CardBox title="Customize dashboard" class="mb-4" bodyClass="p-4 space-y-4">
                    <div>
                        <div class="mb-2 text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">Widgets</div>
                        <div class="flex flex-wrap gap-1.5">
                            <For each={[
                                ["health", "Health"], ["resources", "Resources"], ["devices", "Devices"], ["chats", "Chats"], ["apps", "Apps"], ["activity", "Activity"],
                            ]}>
                                {([key, label]) => (
                                    <Chip active={widget(key)} onClick={() => toggleWidget(key)}>
                                        <Show when={widget(key)}><CheckCircle2 class="size-3" /></Show>
                                        {label}
                                    </Chip>
                                )}
                            </For>
                        </div>
                    </div>
                    <div>
                        <div class="mb-2 text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">Pinned quick links</div>
                        <div class="flex flex-wrap gap-1.5">
                            <For each={PIN_OPTIONS}>
                                {(p) => (
                                    <Chip active={(d().pinned || []).includes(p.id)} onClick={() => togglePin(p.id)}>
                                        <p.icon class="size-3" />
                                        {p.label}
                                    </Chip>
                                )}
                            </For>
                        </div>
                    </div>
                    <div class="text-[10.5px] leading-relaxed text-muted-foreground">
                        Pinned apps are managed from the Apps page. Dashboard layout is stored locally in this browser with the rest of your cluster state.
                    </div>
                </CardBox>
            </Show>

            <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <StatCard label="Devices online" value={onlineDevices()} sub={(S.devices || []).length + " trusted total"} icon={Smartphone} tone="text-emerald-400" />
                <StatCard label="Unread chats" value={unread()} sub={(S.chats || []).length + " conversations"} icon={MessageSquare} tone="text-blue-400" />
                <StatCard label="MESH balance" value={wallet().loaded ? formatMesh(wallet().balanceMicros || 0) : "—"} sub="non-refundable credits" icon={Wallet} tone="text-violet-400" />
                <StatCard label="Pods running" value={runningCount()} sub={"of " + totalPods() + " pods"} icon={Box} tone="text-emerald-400" />
            </div>

            <Show when={(d().pinned || []).length || (d().appOrder || []).length}>
                <div class="mt-4">
                    <div class="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                        <Pin class="size-3.5" /> Pinned
                    </div>
                    <div class="flex flex-wrap gap-2">
                        <For each={d().pinned || []}>
                            {(id) => {
                                const opt = PIN_OPTIONS.find((p) => p.id === id);
                                if (!opt)
                                    return null;
                                const Icon = opt.icon;
                                return (
                                    <button type="button" class="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-[12px] text-foreground/85 transition hover:border-blue-500/40 hover:bg-secondary/50" onClick={() => go(opt.view)}>
                                        <Icon class="size-4 text-blue-300" />
                                        {opt.label}
                                        <ChevronRight class="size-3.5 text-muted-foreground/60" />
                                    </button>
                                );
                            }}
                        </For>
                        <For each={pinnedApps()}>
                            {(app) => (
                                <span class="flex items-center gap-1 rounded-xl border border-violet-500/25 bg-violet-500/[0.06] px-3 py-2 text-[12px] text-violet-100">
                                    <button type="button" class="flex items-center gap-2 hover:underline" onClick={() => go("apps")}>
                                        <AppWindow class="size-4 text-violet-300" />
                                        {app.name}
                                    </button>
                                    <button type="button" class="ml-1 rounded p-0.5 text-violet-300/70 hover:bg-violet-500/20 hover:text-violet-100" title="Unpin app" onClick={() => unpinApp(app.name)}>
                                        <PinOff class="size-3" />
                                    </button>
                                </span>
                            )}
                        </For>
                    </div>
                </div>
            </Show>

            <div class="mt-4">
                <SubTabs
                    label="Home sections"
                    value={homeTab()}
                    onChange={setHomeTab}
                    tabs={[
                        { id: "overview", label: "Overview", icon: HomeIcon },
                        { id: "infrastructure", label: "Infrastructure", icon: Server },
                    ]}
                />
                <Show when={homeTab() === "overview"}>
                <div class="grid items-start gap-4 xl:grid-cols-2">
                    <Show when={widget("health")}>
                        <CardBox title={<span class="flex items-center gap-2"><HeartPulse class="size-3.5 text-emerald-400" /> Health</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => go("cluster")}>Cluster tools</button>} bodyClass="grid gap-1.5 p-3 sm:grid-cols-2">
                            <For each={healthItems()}>
                                {(item) => (
                                    <button type="button" class="flex items-center gap-2.5 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2 text-left transition hover:bg-secondary/40" onClick={() => go(item.view)}>
                                        <span class={"size-2 shrink-0 rounded-full " + (item.ok ? "bg-emerald-400" : "bg-amber-400")} />
                                        <span class="min-w-0 flex-1">
                                            <span class="block text-[11.5px] text-foreground/90">{item.label}</span>
                                            <span class="block truncate text-[10.5px] text-muted-foreground">{item.value}</span>
                                        </span>
                                        <ChevronRight class="size-3.5 shrink-0 text-muted-foreground/50" />
                                    </button>
                                )}
                            </For>
                        </CardBox>
                    </Show>

                    <Show when={widget("chats")}>
                        <CardBox title={<span class="flex items-center gap-2"><MessageSquare class="size-3.5 text-blue-400" /> Chats</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => go("chats")}>All chats</button>}>
                            <Show when={recentChats().length} fallback={<div class="p-5 text-center text-[11.5px] text-muted-foreground">No conversations yet.</div>}>
                                <div class="divide-y divide-border/60">
                                    <For each={recentChats()}>
                                        {(chat) => {
                                            const last = () => lastMessageFor(chat.id);
                                            return (
                                                <button type="button" class="flex w-full items-center gap-2.5 px-4 py-2.5 text-left transition hover:bg-secondary/35" onClick={() => openChat(chat.id)}>
                                                    <span class="grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white" style={{ background: chat.color || "#3b82f6" }}>
                                                        {chatTitle(chat).slice(0, 1).toUpperCase()}
                                                    </span>
                                                    <span class="min-w-0 flex-1">
                                                        <span class="flex items-center gap-1.5">
                                                            <span class="truncate text-[12px] font-medium text-foreground">{chatTitle(chat)}</span>
                                                            <Show when={chat.unread > 0}>
                                                                <span class="grid h-4 min-w-4 place-items-center rounded-full bg-blue-500 px-1 text-[9px] font-semibold text-white">{chat.unread}</span>
                                                            </Show>
                                                            <Show when={last()}><span class="ml-auto shrink-0 text-[9.5px] text-muted-foreground"><TimeAgo ts={last().createdAt} /></span></Show>
                                                        </span>
                                                        <span class="block truncate text-[11px] text-muted-foreground">{messagePreview(last())}</span>
                                                    </span>
                                                </button>
                                            );
                                        }}
                                    </For>
                                </div>
                            </Show>
                        </CardBox>
                    </Show>

                    <Show when={widget("activity")}>
                        <CardBox class="xl:col-span-2" title={<span class="flex items-center gap-2"><Activity class="size-3.5 text-violet-400" /> Recent activity</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => go("events")}>All events</button>}>
                            <Show when={S.events.length} fallback={<div class="p-5 text-center text-[11.5px] text-muted-foreground">No cluster events yet.</div>}>
                                <div class="divide-y divide-border/60">
                                    <For each={S.events.slice(0, 6)}>
                                        {(e) => (
                                            <div class="flex items-start gap-2.5 px-4 py-2">
                                                <EventDot kind={e.kind} />
                                                <div class="min-w-0 flex-1">
                                                    <div class="flex items-baseline gap-2">
                                                        <span class="text-[11.5px] text-foreground/85">{e.reason}</span>
                                                        <span class="truncate font-mono text-[10px] text-muted-foreground">{e.obj}</span>
                                                        <span class="ml-auto shrink-0 text-[9.5px] text-muted-foreground/70"><TimeAgo ts={e.ts} /></span>
                                                    </div>
                                                    <div class="truncate text-[10.5px] text-muted-foreground">{e.msg}</div>
                                                </div>
                                            </div>
                                        )}
                                    </For>
                                </div>
                            </Show>
                        </CardBox>
                    </Show>
                </div>
                </Show>

                <Show when={homeTab() === "infrastructure"}>
                <div class="grid items-start gap-4 xl:grid-cols-2">
                    <Show when={widget("devices")}>
                        <CardBox title={<span class="flex items-center gap-2"><Smartphone class="size-3.5 text-emerald-400" /> Devices</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => openInvite("invite")}>Invite</button>}>
                            <Show when={(S.devices || []).length} fallback={<div class="p-4 text-[11.5px] text-muted-foreground">No trusted devices yet.</div>}>
                                <div class="divide-y divide-border/60">
                                    <For each={S.devices || []}>
                                        {(d) => (
                                            <button type="button" class="flex w-full items-center gap-2 px-3.5 py-2 text-left transition hover:bg-secondary/35" onClick={() => (d.kind === "agent" ? void openDeviceChat(d) : go("devices"))} aria-label={d.kind === "agent" ? "Open encrypted chat with " + (d.name || "Assistant") : "View device " + (d.name || d.id)}>
                                                <span class={"size-2 shrink-0 rounded-full " + (d.state === "Online" ? "bg-emerald-400" : "bg-zinc-500")} />
                                                <span class="grid size-7 shrink-0 place-items-center rounded-full bg-secondary/70 text-[10px] font-semibold text-foreground/80">
                                                    {d.kind === "agent" ? <Bot class="size-3.5" /> : String(d.name || "D").slice(0, 1).toUpperCase()}
                                                </span>
                                                <span class="min-w-0 flex-1">
                                                    <span class="flex items-center gap-1.5">
                                                        <span class="truncate text-[11.5px] text-foreground/90">{d.name || d.id}</span>
                                                        <Show when={d.kind === "agent"}><Badge variant="outline" class="border-indigo-500/30 bg-indigo-500/10 text-[8.5px] text-indigo-200">Assistant</Badge></Show>
                                                    </span>
                                                    <span class="block truncate text-[10px] text-muted-foreground">{d.state === "Online" ? (d.transport === "local" || d.source === "assistant" ? "online · in this browser" : d.transport === "mesh-relay" ? "online · encrypted relay" : "online · direct") : "offline"}</span>
                                                </span>
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </Show>
                        </CardBox>
                    </Show>

                    <Show when={widget("resources")}>
                        <CardBox title={<span class="flex items-center gap-2"><Cpu class="size-3.5 text-blue-400" /> Cluster resources</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{S.nodes.length} nodes</span>} bodyClass="space-y-3 p-4">
                            <UsageBar label="CPU" value={cap().cpu ? (cap().ucpu / cap().cpu) * 100 : 0} text={fmtCpu(cap().ucpu) + " / " + fmtCpu(cap().cpu)} />
                            <UsageBar label="Memory" value={cap().mem ? (cap().umem / cap().mem) * 100 : 0} text={fmtMem(cap().umem) + " / " + fmtMem(cap().mem)} />
                            <UsageBar label="GPU" value={cap().gpu ? (cap().ugpu / cap().gpu) * 100 : 0} text={cap().gpu ? cap().ugpu + " / " + cap().gpu : "none"} tone={cap().gpu ? undefined : "bg-secondary"} />
                            <UsageBar label="Pods" value={cap().pods ? (cap().upods / cap().pods) * 100 : 0} text={cap().upods + " / " + cap().pods} />
                            <div class="space-y-1 border-t border-border pt-2.5">
                                <For each={S.nodes}>
                                    {(n) => {
                                        const u = () => nodeUsageInfo(n);
                                        return (
                                            <button type="button" class="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition hover:bg-secondary/40" onClick={() => revealNode(n.id)}>
                                                <span class={"size-1.5 shrink-0 rounded-full " + (n.status === "Ready" && !n.unschedulable ? "bg-emerald-400" : "bg-amber-400")} />
                                                <span class="min-w-0 flex-1 truncate text-[11.5px] text-foreground/85">{n.name}</span>
                                                <span class="font-mono text-[10px] text-muted-foreground">{u().used.pods}p</span>
                                                <ChevronRight class="size-3 text-muted-foreground/50" />
                                            </button>
                                        );
                                    }}
                                </For>
                            </div>
                        </CardBox>
                    </Show>

                    <div class="rounded-xl border border-border bg-card p-4">
                        <div class="mb-3 flex flex-wrap items-center gap-2">
                            <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                                <Cpu class="size-3.5 text-sky-400" /> System resources
                            </div>
                            <div class="ml-auto flex items-center gap-1.5">
                                <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" disabled={refreshingHost()} onClick={() => { void refreshHost(); }}>
                                    <RefreshCw class={"size-3 " + (refreshingHost() ? "animate-spin" : "")} /> Refresh
                                </Button>
                                <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" onClick={downloadResources}>
                                    <Download class="size-3" /> Download
                                </Button>
                            </div>
                        </div>
                        <div class="space-y-3">
                            <UsageBar
                                label="Device storage"
                                value={storagePct()}
                                text={quota() > 0 ? bytes(Math.max(0, quota() - usage())) + " available / " + bytes(quota()) : "quota unavailable"}
                            />
                            <div class="grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
                                <div class="min-w-0">
                                    <div class="text-[9.5px] tracking-wide text-muted-foreground uppercase">CPU / RAM</div>
                                    <div class="truncate font-mono text-foreground/90">{host().cores ?? "—"} threads · {host().memGb ?? "—"} GiB</div>
                                </div>
                                <div class="min-w-0">
                                    <div class="text-[9.5px] tracking-wide text-muted-foreground uppercase">OS / arch</div>
                                    <div class="truncate font-mono text-foreground/90">{host().os || "—"} / {host().arch || "—"}</div>
                                </div>
                                <div class="min-w-0">
                                    <div class="text-[9.5px] tracking-wide text-muted-foreground uppercase">GPU</div>
                                    <div class="truncate font-mono text-foreground/90" title={host().gpu || ""}>{host().gpu || "Unavailable"}</div>
                                </div>
                                <div class="min-w-0">
                                    <div class="text-[9.5px] tracking-wide text-muted-foreground uppercase">Persistence</div>
                                    <div class="truncate font-mono text-foreground/90">{host().nativeStorage ? "native vault" : host().storagePersisted || syncState().persisted ? "persisted" : "best effort"}</div>
                                </div>
                            </div>
                            <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
                                <div class="flex items-center gap-2 text-[11px] text-foreground/85">
                                    <HardDrive class="size-3.5 shrink-0 text-blue-400" />
                                    <span class="min-w-0 flex-1 truncate">Local volume storage: {localFiles().length} files · {bytes(localBytes())}</span>
                                </div>
                                <div class="mt-1 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                    <span class={"size-1.5 shrink-0 rounded-full " + (syncState().enabled !== false && syncState().autoSync !== false ? "bg-emerald-400" : "bg-zinc-500")} />
                                    <span class="min-w-0 flex-1 truncate" title={syncState().lastResult || ""}>
                                        {syncState().enabled === false ? "sync disabled" : (syncState().lastResult || (syncState().enabled !== false ? "waiting for trusted devices" : "disabled"))}
                                    </span>
                                </div>
                                <div class="mt-2 flex gap-1.5">
                                    <Button variant="outline" size="sm" class="h-6 flex-1 px-2 text-[10px]" onClick={() => { void syncStorageNow(); }}>Sync storage</Button>
                                    <Button variant="outline" size="sm" class="h-6 flex-1 px-2 text-[10px]" onClick={() => go("volumes")}>Volumes</Button>
                                    <Button variant="outline" size="sm" class="h-6 flex-1 px-2 text-[10px]" onClick={() => go("settings")}>Settings</Button>
                                </div>
                            </div>
                        </div>
                    </div>

                    <Show when={widget("apps")}>
                        <CardBox title={<span class="flex items-center gap-2"><AppWindow class="size-3.5 text-violet-400" /> Apps</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => go("apps")}>Apps hub</button>}>
                            <Show when={signedApps().length} fallback={<div class="p-4 text-[11.5px] text-muted-foreground">No signed apps yet. Build one in Studio.</div>}>
                                <div class="divide-y divide-border/60">
                                    <For each={signedApps().slice(0, 4)}>
                                        {(img) => (
                                            <button type="button" class="flex w-full items-center gap-2 px-3.5 py-2 text-left transition hover:bg-secondary/35" onClick={() => go("apps")}>
                                                <span class="grid size-7 shrink-0 place-items-center rounded-md border border-violet-500/25 bg-violet-500/10 text-violet-300"><AppWindow class="size-3.5" /></span>
                                                <span class="min-w-0 flex-1">
                                                    <span class="block truncate text-[11.5px] text-foreground/90">{img.name}</span>
                                                    <span class="block truncate font-mono text-[9.5px] text-muted-foreground">{img.version || "—"} · {String(img.sha256 || "").slice(0, 12)}</span>
                                                </span>
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </Show>
                        </CardBox>
                    </Show>

                    <div class="rounded-xl border border-border bg-card p-4 xl:col-span-2">
                        <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                            <Route class="size-3.5 text-blue-400" /> Service mesh
                        </div>
                        <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                            <Show when={S.mesh.status === "connected"} fallback={<WifiOff class="size-3.5 text-amber-400" />}>
                                <Wifi class="size-3.5 text-emerald-400" />
                            </Show>
                            <span class="truncate font-mono">{shortMesh() || S.mesh.url}</span>
                        </div>
                        <div class="mt-3 flex gap-1.5">
                            <Button variant="outline" size="sm" class="h-8 flex-1" onClick={() => go("network")}>Mesh view</Button>
                            <Button variant="outline" size="sm" class="h-8 flex-1" onClick={() => go("cluster")}>Cluster tools</Button>
                        </div>
                    </div>
                </div>
                </Show>
            </div>
        </div>
    );
}
