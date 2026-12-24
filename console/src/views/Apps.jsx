import { For, Show, createSignal, createMemo } from "solid-js";
import { S, save, visibleDeployments } from "@/lib/store";
import { bytes } from "@/lib/core";
import { go, openDeployment } from "@/lib/ui";
import { refreshCasStats, refreshPackages, refreshEntitlements } from "@/lib/tor-mesh";
import { toast } from "@/lib/toast";
import { PageHeader, CardBox, EmptyState, TimeAgo, CopyChip, HelpPopover, SubTabs, inputCls } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
    AppWindow, Pin, PinOff, Play, Hammer, Package, Box, Layers, RefreshCw, LoaderCircle,
    ShieldCheck, Sparkles, HardDrive, CircleAlert, Search, CircleCheck, Info,
} from "lucide-solid";

function dash() {
    if (!S.ui.dashboard)
        S.ui.dashboard = { pinned: [], widgets: {}, appOrder: [], appPrefs: {} };
    if (!Array.isArray(S.ui.dashboard.appOrder))
        S.ui.dashboard.appOrder = [];
    return S.ui.dashboard;
}
function toggleAppPin(name) {
    const d = dash();
    const set = new Set(d.appOrder || []);
    if (set.has(name))
        set.delete(name);
    else
        set.add(name);
    d.appOrder = [...set];
    S.ui.dashboard = { ...d, appOrder: [...set] };
    save();
}
function isPinned(name) {
    return (dash().appOrder || []).includes(name);
}

export function AppsView() {
    const [refreshing, setRefreshing] = createSignal(false);
    const [appTab, setAppTab] = createSignal("apps");
    const [query, setQuery] = createSignal("");
    const images = () => (S.wasiImages || []).slice().sort((a, b) => (b.signedAt || 0) - (a.signedAt || 0));
    const filteredImages = () => {
        const q = query().trim().toLowerCase();
        if (!q)
            return images();
        return images().filter((img) => [
            img.name,
            img.version,
            img.sha256,
            img.manifest?.category,
            img.manifest?.runtime,
            ...(img.manifest?.provides || []),
            ...(img.imports || []),
        ].some((value) => String(value || "").toLowerCase().includes(q)));
    };
    const installed = () => (S.cas.installed || []).slice();
    const hasWasiImage = (dep) => dep.wasi || images().some((i) => i.name === dep.image);
    const surfaces = createMemo(() => visibleDeployments().filter(hasWasiImage));
    const imageUsage = (name) => (S.deployments || []).filter((d) => d.image === name);
    async function refresh() {
        if (refreshing())
            return;
        setRefreshing(true);
        try {
            if (S.mesh.status === "connected") {
                await refreshCasStats().catch(() => { });
                await refreshPackages().catch(() => { });
                await refreshEntitlements().catch(() => { });
                toast("CAS catalogue refreshed", "ok");
            }
            else {
                toast("Mesh offline — showing local apps and installed packages", "info");
            }
        }
        finally {
            setRefreshing(false);
        }
    }

    return (
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <PageHeader
                title="Apps"
                sub="Signed WASI apps, running surfaces and installed CAS packages. Pin your favourites to Home."
                actions={
                    <>
                        <Button variant="outline" size="sm" disabled={refreshing()} onClick={() => void refresh()}>
                            <Show when={refreshing()} fallback={<RefreshCw class="size-3.5" />}>
                                <LoaderCircle class="size-3.5 animate-spin" />
                            </Show>
                            Refresh packages
                        </Button>
                        <Button size="sm" onClick={() => go("studio")}><Hammer class="size-3.5" /> Build in Studio</Button>
                    </>
                }
            />

            <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <button type="button" onClick={() => setAppTab("apps")} class={"rounded-xl border bg-card p-3.5 text-left transition hover:border-violet-500/40 " + (appTab() === "apps" ? "border-violet-500/40" : "border-border")}>
                    <div class="text-[10.5px] tracking-wide text-muted-foreground uppercase">Signed apps</div>
                    <div class="mt-1.5 text-[22px] leading-none font-semibold text-foreground">{images().length}</div>
                    <div class="mt-1 text-[10.5px] text-muted-foreground">local IndexedDB CAS · mesh optional</div>
                </button>
                <button type="button" onClick={() => setAppTab("workloads")} class={"rounded-xl border bg-card p-3.5 text-left transition hover:border-blue-500/40 " + (appTab() === "workloads" ? "border-blue-500/40" : "border-border")}>
                    <div class="text-[10.5px] tracking-wide text-muted-foreground uppercase">WASI workloads</div>
                    <div class="mt-1.5 text-[22px] leading-none font-semibold text-foreground">{surfaces().length}</div>
                    <div class="mt-1 text-[10.5px] text-muted-foreground">deployments using signed apps</div>
                </button>
                <button type="button" onClick={() => setAppTab("packages")} class={"rounded-xl border bg-card p-3.5 text-left transition hover:border-emerald-500/40 " + (appTab() === "packages" ? "border-emerald-500/40" : "border-border")}>
                    <div class="text-[10.5px] tracking-wide text-muted-foreground uppercase">Installed packages</div>
                    <div class="mt-1.5 text-[22px] leading-none font-semibold text-foreground">{installed().length}</div>
                    <div class="mt-1 text-[10.5px] text-muted-foreground">from paid CAS / package market</div>
                </button>
                <div class="rounded-xl border border-border bg-card p-3.5">
                    <div class="text-[10.5px] tracking-wide text-muted-foreground uppercase">Pinned</div>
                    <div class="mt-1.5 text-[22px] leading-none font-semibold text-foreground">{(dash().appOrder || []).length}</div>
                    <div class="mt-1 text-[10.5px] text-muted-foreground">shown on your Home dashboard</div>
                </div>
            </div>

            <div class="mt-4">
                <SubTabs
                    label="Apps sections"
                    value={appTab()}
                    onChange={setAppTab}
                    tabs={[
                        { id: "apps", label: "Signed apps", icon: AppWindow, count: images().length },
                        { id: "workloads", label: "Workloads", icon: Layers, count: surfaces().length },
                        { id: "packages", label: "Packages", icon: Package, count: installed().length },
                        { id: "guide", label: "Storage & guide", icon: HardDrive },
                    ]}
                />
            </div>

            <Show when={appTab() === "apps"}>
                <CardBox
                    title={<span class="flex items-center gap-2"><AppWindow class="size-3.5 text-violet-400" /> Signed WASI apps</span>}
                    right={<HelpPopover title="Where apps live" label="About app storage"><p>App binaries are content-addressed by BLAKE3/SHA-256 and stored in this browser's IndexedDB CAS. When the mesh is connected they replicate to your self-hosted mesh CAS; GitHub export is an explicit opt-in from Studio.</p></HelpPopover>}
                >
                    <Show when={images().length} fallback={
                        <div class="p-5">
                            <EmptyState icon={AppWindow} title="No signed apps yet" body="Open Studio to write a WASI app in JS, WAT, Zig or AssemblyScript, compile it in a Web Worker, sign it with your device key and store it in your local CAS.">
                                <Button size="sm" onClick={() => go("studio")}><Hammer class="size-3.5" /> Open Studio</Button>
                            </EmptyState>
                        </div>
                    }>
                        <div class="flex flex-wrap items-center gap-2 border-b border-border/60 bg-background/30 px-4 py-2.5">
                            <div class="relative min-w-[200px] max-w-sm flex-1">
                                <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                                <input
                                    class={inputCls + " h-8 pl-8 text-[11.5px]"}
                                    value={query()}
                                    onInput={(e) => setQuery(e.currentTarget.value)}
                                    placeholder="Search apps, versions, capabilities or imports"
                                    aria-label="Search signed apps"
                                    spellcheck={false}
                                />
                            </div>
                            <span class="font-mono text-[10px] text-muted-foreground">
                                {filteredImages().length} of {images().length}
                            </span>
                        </div>
                        <Show when={filteredImages().length} fallback={<div class="px-4 py-8 text-center text-[11.5px] text-muted-foreground">No signed apps match “{query().trim()}”.</div>}>
                            <div class="divide-y divide-border/60">
                                <For each={filteredImages()}>
                                    {(img) => {
                                        const deps = () => imageUsage(img.name);
                                        const capabilities = () => [
                                            ...(Array.isArray(img.manifest?.provides) ? img.manifest.provides : []),
                                        ].slice(0, 3);
                                        return (
                                            <div class="px-4 py-3">
                                                <div class="flex items-start gap-2.5">
                                                    <span class="grid size-10 shrink-0 place-items-center rounded-xl border border-violet-500/25 bg-violet-500/10 text-violet-300">
                                                        <Sparkles class="size-4.5" />
                                                    </span>
                                                    <div class="min-w-0 flex-1">
                                                        <div class="flex flex-wrap items-center gap-1.5">
                                                            <span class="text-[13px] font-medium text-foreground">{img.name || "app"}</span>
                                                            <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">v{img.version || "0.0.0"}</Badge>
                                                            <Badge variant="outline" class="gap-1 border-emerald-500/30 bg-emerald-500/10 text-[9.5px] text-emerald-200">
                                                                <ShieldCheck class="size-2.5" /> signed
                                                            </Badge>
                                                            <Show when={img.manifest?.category}>
                                                                <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">{img.manifest.category}</Badge>
                                                            </Show>
                                                            <Show when={isPinned(img.name)}>
                                                                <Badge variant="outline" class="border-amber-500/30 bg-amber-500/10 text-[9.5px] text-amber-200">pinned</Badge>
                                                            </Show>
                                                        </div>
                                                        <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] text-muted-foreground">
                                                            <span title={img.sha256 || ""}>{String(img.sha256 || "").slice(0, 20)}…</span>
                                                            <Show when={img.size}><span>· {bytes(img.size)}</span></Show>
                                                            <Show when={(img.imports || []).length}><span>· {img.imports.length} WASI imports</span></Show>
                                                            <span>· signed <TimeAgo ts={img.signedAt} /></span>
                                                        </div>
                                                        <Show when={capabilities().length}>
                                                            <div class="mt-1.5 flex flex-wrap gap-1">
                                                                <For each={capabilities()}>
                                                                    {(cap) => (
                                                                        <span class="rounded-md border border-border/70 bg-background/40 px-1.5 py-0.5 font-mono text-[9.5px] text-muted-foreground">{cap}</span>
                                                                    )}
                                                                </For>
                                                            </div>
                                                        </Show>
                                                        <Show when={deps().length}>
                                                            <div class="mt-1.5 flex flex-wrap gap-1">
                                                                <For each={deps()}>
                                                                    {(dep) => (
                                                                        <button type="button" class="rounded-md border border-border bg-background/40 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground" onClick={() => openDeployment(dep.id)}>
                                                                            {dep.ns}/{dep.name} · {dep.replicas} replica{dep.replicas === 1 ? "" : "s"}
                                                                        </button>
                                                                    )}
                                                                </For>
                                                            </div>
                                                        </Show>
                                                        <div class="mt-2 flex flex-wrap gap-1.5">
                                                            <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => toggleAppPin(img.name)}>
                                                                <Show when={isPinned(img.name)} fallback={<Pin class="size-3" />}>
                                                                    <PinOff class="size-3" />
                                                                </Show>
                                                                {isPinned(img.name) ? "Unpin" : "Pin to Home"}
                                                            </Button>
                                                            <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => go("studio")}>
                                                                <Hammer class="size-3" /> Open in Studio
                                                            </Button>
                                                            <Show when={deps().length > 0}>
                                                                <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => openDeployment(deps()[0].id)}>
                                                                    <Play class="size-3" /> Open workload
                                                                </Button>
                                                            </Show>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    }}
                                </For>
                            </div>
                        </Show>
                    </Show>
                </CardBox>
            </Show>

            <Show when={appTab() === "workloads"}>
                <CardBox
                    title={<span class="flex items-center gap-2"><Layers class="size-3.5 text-blue-400" /> Running WASI surfaces</span>}
                    right={<span class="font-mono text-[10px] text-muted-foreground">{surfaces().length} workload{surfaces().length === 1 ? "" : "s"}</span>}
                >
                    <Show when={surfaces().length} fallback={
                        <div class="p-5">
                            <EmptyState icon={Layers} title="No WASI workloads running" body="Signed apps run as WASI workloads once deployed. Open Studio to compile, sign and deploy a surface or the fingerprint-daemon.">
                                <Button size="sm" onClick={() => go("studio")}><Hammer class="size-3.5" /> Open Studio</Button>
                            </EmptyState>
                        </div>
                    }>
                        <div class="divide-y divide-border/60">
                            <For each={surfaces()}>
                                {(dep) => (
                                    <button type="button" class="flex w-full items-center gap-2.5 px-4 py-3 text-left transition hover:bg-secondary/35" onClick={() => openDeployment(dep.id)}>
                                        <span class="grid size-9 shrink-0 place-items-center rounded-xl border border-blue-500/25 bg-blue-500/10 text-blue-300"><Box class="size-4" /></span>
                                        <span class="min-w-0 flex-1">
                                            <span class="flex flex-wrap items-center gap-1.5">
                                                <span class="truncate text-[12.5px] font-medium text-foreground/95">{dep.ns}/{dep.name}</span>
                                                <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">{dep.replicas > 0 ? "running" : "scaled to 0"}</Badge>
                                            </span>
                                            <span class="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">{dep.image} · {dep.replicas} replica{dep.replicas === 1 ? "" : "s"}</span>
                                        </span>
                                        <span class="shrink-0 text-[10.5px] text-primary">Inspect</span>
                                    </button>
                                )}
                            </For>
                        </div>
                    </Show>
                </CardBox>
            </Show>

            <Show when={appTab() === "packages"}>
                <CardBox
                    title={<span class="flex items-center gap-2"><Package class="size-3.5 text-emerald-400" /> Installed CAS packages</span>}
                    right={<span class="font-mono text-[10px] text-muted-foreground">{installed().length} package{installed().length === 1 ? "" : "s"}</span>}
                >
                    <Show when={installed().length} fallback={
                        <div class="p-5">
                            <EmptyState icon={Package} title="No packages installed" body="Package licences, CAS blobs and the MESH wallet live on the mesh gateway. Connect the mesh and refresh to see your entitlements.">
                                <Button variant="outline" size="sm" onClick={() => go("network")}>Open Mesh store</Button>
                            </EmptyState>
                        </div>
                    }>
                        <div class="divide-y divide-border/60">
                            <For each={installed()}>
                                {(p) => (
                                    <div class="flex items-start gap-2.5 px-4 py-3">
                                        <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 text-emerald-300"><Package class="size-3.5" /></span>
                                        <div class="min-w-0 flex-1">
                                            <div class="flex flex-wrap items-center gap-1.5">
                                                <span class="truncate text-[12px] font-medium text-foreground/90">{p.name || p.packageName || "package"}</span>
                                                <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">v{p.version || "—"}</Badge>
                                                <Show when={p.kind}><Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">{p.kind}</Badge></Show>
                                            </div>
                                            <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                                                <Show when={p.digest}><CopyChip text={p.digest} display={String(p.digest).slice(0, 18) + "…"} /></Show>
                                                <Show when={p.size}><span>{bytes(p.size)}</span></Show>
                                                <Show when={p.installedAt}><span>· installed <TimeAgo ts={p.installedAt} /></span></Show>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </For>
                        </div>
                    </Show>
                </CardBox>
            </Show>

            <Show when={appTab() === "guide"}>
                <div class="grid gap-4 xl:grid-cols-2">
                    <div class="rounded-xl border border-border bg-card p-4">
                        <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                            <HardDrive class="size-3.5 text-emerald-400" /> Local-first app storage
                        </div>
                        <p class="mt-2 text-[11.5px] leading-relaxed text-muted-foreground">
                            Signed app bytes live in this browser's IndexedDB <span class="font-mono text-foreground/80">cas</span> store keyed by BLAKE3/SHA-256.
                            The mesh gateway's self-hosted CAS is an optional replica; GitHub is only an explicit opt-in export from Studio, never a
                            lazy download path. Users can publish and share apps with their own UI and install or uninstall them per device.
                        </p>
                        <div class="mt-3 flex flex-wrap gap-1.5">
                            <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">IndexedDB CAS</Badge>
                            <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">mesh CAS optional</Badge>
                            <Badge variant="outline" class="border-border text-[9.5px] text-muted-foreground">device-signed</Badge>
                        </div>
                    </div>
                    <div class="rounded-xl border border-border bg-card p-4">
                        <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                            <CircleCheck class="size-3.5 text-emerald-400" /> WASI app lifecycle
                        </div>
                        <ol class="mt-2 space-y-2 text-[11.5px] leading-relaxed text-muted-foreground">
                            <li class="flex gap-2"><span class="font-mono text-violet-300">1</span><span><span class="text-foreground/85">Compile &amp; sign</span> in Studio using JS, WAT, Zig or AssemblyScript; the wasm manifest is embedded, then signed with this device key.</span></li>
                            <li class="flex gap-2"><span class="font-mono text-violet-300">2</span><span><span class="text-foreground/85">Pin to Home</span> so your favourite apps stay one click away on the dashboard.</span></li>
                            <li class="flex gap-2"><span class="font-mono text-violet-300">3</span><span><span class="text-foreground/85">Deploy &amp; inspect</span> workloads from the Workloads tab. Apps with a declarative UI surface render their own controls on the device page.</span></li>
                            <li class="flex gap-2"><span class="font-mono text-violet-300">4</span><span><span class="text-foreground/85">Share optional</span> via mesh CAS or paid package licences from the Mesh store.</span></li>
                        </ol>
                        <div class="mt-3 flex gap-1.5">
                            <Button size="sm" onClick={() => go("studio")}><Hammer class="size-3.5" /> Open Studio</Button>
                            <Button variant="outline" size="sm" onClick={() => go("network")}>Mesh store</Button>
                        </div>
                    </div>
                </div>
                <div class="mt-4 rounded-xl border border-border/70 bg-background/40 p-3 text-[10.5px] leading-relaxed text-muted-foreground">
                    <span class="inline-flex items-center gap-1.5 text-foreground/80"><Info class="size-3.5 text-blue-400" /> WASI preview 1</span> — runtimes use declared host capabilities only. A missing or unverified capability blocks launch rather than granting ambient access.
                </div>
            </Show>
        </div>
    );
}
