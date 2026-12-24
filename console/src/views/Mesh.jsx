import { For, Show, createSignal, createMemo, createEffect } from "solid-js";
import { S, visibleServices, endpointsFor, shortMesh } from "@/lib/store";
import { buildRoutesExport } from "@/lib/mutations";
import { getRuntime } from "@/lib/runtime";
import { openModal, openPreview, go } from "@/lib/ui";
import { toast } from "@/lib/toast";
import { copyText, bytes as fmtBytes } from "@/lib/core";
import { connectTorMesh, disconnectTorMesh, reconnectTorMesh, setMeshUrl, rotateMeshInvite, addMeshContact, removeMeshContact, refreshContactServices, probeMeshContact, probeSelfMesh, meshContactCard, refreshCasStats, refreshPackages, refreshEntitlements, publishPackage, unpublishPackage, buyPackage, rentPackage, installPackage, removeInstalledPackage, } from "@/lib/tor-mesh";
import { CardBox, PageHeader, EmptyState, Chip, CopyButton, inputCls, HelpPopover, TimeAgo } from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { Network, Plus, RefreshCw, Route, Terminal, Eye, Play, Activity, Trash2, Globe, ShieldCheck, PlugZap, Unplug, Copy, Users, KeyRound, Radio, Package, Upload, Download, ShoppingCart, Clock, Wallet as WalletIcon, } from "lucide-solid";
import { blake3Hex } from "@/lib/blake3";
import { formatMesh, estimateCasFeeMicros } from "@/lib/wallet";
const LINE_COLORS = ["#60a5fa", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#22d3ee"];
export function MeshView() {
    const svcs = () => visibleServices();
    const routes = () => {
        const all = buildRoutesExport().services;
        const out = {};
        Object.keys(all).forEach((k) => { if (k.startsWith(S.ns + "/"))
            out[k] = all[k]; });
        return out;
    };
    const keys = () => Object.keys(routes());
    const totalTargets = () => keys().reduce((a, k) => a + routes()[k].targets.length, 0);
    const access = () => (S.access || []).slice().reverse();
    const contacts = () => S.mesh.contacts || [];
    const table = createTableController({
        rows: () => keys().map((k) => ({ key: k, ...routes()[k] })),
        columns: [
            { key: "key", text: (r) => r.key, sortBy: (r) => r.key },
            { key: "ip", text: (r) => r.clusterIP || "", sortBy: (r) => r.clusterIP || "" },
            { key: "endpoints", text: (r) => r.targets.map((t) => t.pod + ":" + t.port).join(" "), sortBy: (r) => r.targets.length },
        ],
        pageSize: 10,
    });
    const [svcKey, setSvcKey] = createSignal("");
    const [path, setPath] = createSignal("/health");
    const [busy, setBusy] = createSignal(false);
    const [meshUrlDraft, setMeshUrlDraft] = createSignal(S.mesh.url || "");
    const [meshBusy, setMeshBusy] = createSignal(false);
    const [contactDraft, setContactDraft] = createSignal("");
    const [contactBusy, setContactBusy] = createSignal("");
    const [torProbeBusy, setTorProbeBusy] = createSignal(false);
    const [casStats, setCasStats] = createSignal(null);
    const [catalogLoading, setCatalogLoading] = createSignal(false);
    const [pkgAction, setPkgAction] = createSignal("");
    const [pkgQuery, setPkgQuery] = createSignal("");
    const [pkgLanguage, setPkgLanguage] = createSignal("all");
    const [rentDays, setRentDays] = createSignal("7");
    const [pubName, setPubName] = createSignal("");
    const [pubVersion, setPubVersion] = createSignal("1.0.0");
    const [pubLanguage, setPubLanguage] = createSignal("wasm");
    const [pubKind, setPubKind] = createSignal("compiler");
    const [pubDescription, setPubDescription] = createSignal("");
    const [pubEntry, setPubEntry] = createSignal("");
    const [pubLicense, setPubLicense] = createSignal("MIT");
    const [pubBuy, setPubBuy] = createSignal("0");
    const [pubRent, setPubRent] = createSignal("0");
    const [pubBytes, setPubBytes] = createSignal(null);
    const [pubFileName, setPubFileName] = createSignal("");
    const [pubDigest, setPubDigest] = createSignal("");
    const [publishingPkg, setPublishingPkg] = createSignal(false);
    let catalogLoadedFor = null;
    const catalog = () => S.cas.packages || [];
    const entitlements = () => S.cas.entitlements || [];
    const installed = () => S.cas.installed || [];
    const wallet = () => S.wallet || {};
    const pricing = () => wallet().config?.pricing || {};
    const isConnected = () => S.mesh.status === "connected";
    const entitlementFor = (pkg) => entitlements().find((e) => e.packageId === pkg.name + "@" + pkg.version && (e.license === "buy" || (e.expiresAt || 0) > Date.now()));
    const installedFor = (pkg) => installed().find((e) => e.name === pkg.name && e.version === pkg.version);
    const isOwner = (pkg) => !!S.mesh.nodeId && pkg.owner === S.mesh.nodeId;
    const languageFilter = () => (pkgLanguage() === "all" ? "" : pkgLanguage());
    const filteredCatalog = () => {
        const q = pkgQuery().trim().toLowerCase();
        const lang = languageFilter();
        if (!q && !lang)
            return catalog();
        return catalog().filter((p) => {
            if (lang && String(p.language || "").toLowerCase() !== lang)
                return false;
            if (!q)
                return true;
            return (p.name + " " + p.version + " " + (p.description || "") + " " + (p.language || "") + " " + (p.kind || "") + " " + (p.ownerName || "")).toLowerCase().includes(q);
        });
    };
    async function loadCatalog(explicit = false) {
        if (!isConnected()) {
            if (explicit)
                toast("Connect to the Tor mesh gateway first", "err");
            return;
        }
        setCatalogLoading(true);
        try {
            const [list, stats] = await Promise.all([
                refreshPackages({ query: "", language: "", kind: "" }),
                refreshCasStats(),
                refreshEntitlements(),
            ]);
            setCasStats(stats);
            if (explicit)
                toast("Registry refreshed · " + list.length + " package" + (list.length === 1 ? "" : "s"), "info");
        }
        catch (err) {
            if (explicit)
                toast(err?.message || String(err), "err");
        }
        finally {
            setCatalogLoading(false);
        }
    }
    createEffect(() => {
        const st = S.mesh.status;
        const at = S.mesh.connectedAt;
        if (st === "connected" && at && catalogLoadedFor !== at) {
            catalogLoadedFor = at;
            void loadCatalog(false);
        }
    });
    async function runPkgAction(key, fn) {
        if (pkgAction())
            return;
        setPkgAction(key);
        try {
            await fn();
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setPkgAction("");
        }
    }
    function buyPkg(pkg) {
        void runPkgAction("buy:" + pkg.name + "@" + pkg.version, async () => {
            const res = await buyPackage(pkg.name, pkg.version);
            toast(res.already
                ? "Already owned: " + pkg.name + "@" + pkg.version
                : "Purchased " + pkg.name + "@" + pkg.version + " for " + res.receipt.price + " MESH · fee " + formatMesh(res.receipt.feeMicros || 0) + " · seller " + formatMesh(res.receipt.netMicros || 0), "ok");
            await loadCatalog(false);
        });
    }
    function rentPkg(pkg) {
        const days = Math.max(1, Math.min(3650, Math.trunc(Number(rentDays()) || 7)));
        setRentDays(String(days));
        void runPkgAction("rent:" + pkg.name + "@" + pkg.version, async () => {
            const res = await rentPackage(pkg.name, pkg.version, days);
            toast(res.already
                ? "Already owned: " + pkg.name + "@" + pkg.version
                : "Rented " + pkg.name + "@" + pkg.version + " for " + days + " day" + (days === 1 ? "" : "s") + " · " + res.receipt.price + " MESH · fee " + formatMesh(res.receipt.feeMicros || 0), "ok");
            await loadCatalog(false);
        });
    }
    function installPkg(pkg) {
        void runPkgAction("install:" + pkg.name + "@" + pkg.version, async () => {
            const entry = await installPackage(pkg.name, pkg.version);
            toast("Installed " + entry.name + "@" + entry.version + " · BLAKE3 " + entry.digest.slice(0, 12) + "…" + ((entry.feeMicros || 0) > 0 ? " · fetch fee " + formatMesh(entry.feeMicros) + " MESH" : ""), "ok");
            await loadCatalog(false);
        });
    }
    function unpublishPkg(pkg) {
        void runPkgAction("unpublish:" + pkg.name + "@" + pkg.version, async () => {
            await unpublishPackage(pkg.name, pkg.version);
            toast("Unpublished " + pkg.name + "@" + pkg.version, "info");
            await loadCatalog(false);
        });
    }
    async function pickPackageFile(e) {
        const file = e.currentTarget.files && e.currentTarget.files[0];
        if (!file)
            return;
        try {
            const buf = new Uint8Array(await file.arrayBuffer());
            setPubBytes(buf);
            setPubFileName(file.name);
            setPubDigest(blake3Hex(buf));
            if (!pubName().trim()) {
                const base = file.name.replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
                if (base)
                    setPubName(base.slice(0, 64));
            }
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
    }
    async function publishFromForm() {
        if (!isConnected()) {
            toast("Connect to the Tor mesh gateway first", "err");
            return;
        }
        const data = pubBytes();
        if (!data || !data.length) {
            toast("Choose a .wasm or package payload file", "err");
            return;
        }
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(pubName().trim())) {
            toast("Package name must use lowercase letters, digits, dots, dashes or underscores", "err");
            return;
        }
        if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(pubVersion().trim())) {
            toast("Version must start with a letter or digit", "err");
            return;
        }
        setPublishingPkg(true);
        try {
            const pkg = await publishPackage({
                name: pubName().trim(),
                version: pubVersion().trim(),
                bytes: data,
                language: pubLanguage().trim() || "wasm",
                kind: pubKind().trim() || "wasm",
                description: pubDescription().trim(),
                entry: pubEntry().trim(),
                license: pubLicense().trim(),
                price: { buy: Number(pubBuy()) || 0, rentPerDay: Number(pubRent()) || 0 },
            });
            toast("Published " + pkg.name + "@" + pkg.version + " · BLAKE3 " + pkg.digest.slice(0, 12) + "…" + ((pkg.feeMicros || 0) > 0 ? " · store fee " + formatMesh(pkg.feeMicros) + " MESH" : ""), "ok");
            setPubDigest(pkg.digest);
            await loadCatalog(false);
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setPublishingPkg(false);
        }
    }
    const effectiveSvc = () => (svcs().some((s) => s.ns + "/" + s.name === svcKey()) ? svcKey() : svcs()[0] ? svcs()[0].ns + "/" + svcs()[0].name : "");
    const meshStatus = () => {
        const st = S.mesh.status;
        if (st === "connected")
            return { label: "Connected", dot: "bg-emerald-400", pill: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" };
        if (st === "connecting")
            return { label: "Connecting…", dot: "bg-amber-400 animate-pulse", pill: "border-amber-500/25 bg-amber-500/10 text-amber-300" };
        if (st === "error")
            return { label: "Connection error", dot: "bg-red-400", pill: "border-red-500/25 bg-red-500/10 text-red-300" };
        return { label: "Disconnected", dot: "bg-zinc-500", pill: "border-border bg-secondary/50 text-muted-foreground" };
    };
    async function runCheck(e) {
        e.preventDefault();
        const rt = getRuntime();
        if (!rt || !effectiveSvc())
            return;
        setBusy(true);
        S.ui.check = { output: "> probing " + effectiveSvc() + (path() || "/") + " through the mesh…" };
        try {
            const r = await rt.runCheck(effectiveSvc(), path() || "/");
            S.ui.check = { output: r.output || "(no output)" };
        }
        catch (err) {
            S.ui.check = { output: "probe failed: " + (err?.message || String(err)) };
        }
        finally {
            setBusy(false);
        }
    }
    function refreshAccess() {
        const rt = getRuntime();
        if (rt)
            void rt.readAccessAsync().then((lines) => { S.access = lines.slice(); });
    }
    async function connectMesh() {
        setMeshBusy(true);
        try {
            await connectTorMesh(meshUrlDraft());
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setMeshBusy(false);
        }
    }
    function reconnectMesh() {
        setMeshUrl(meshUrlDraft());
        reconnectTorMesh();
        toast("Reconnecting to the mesh gateway…", "info");
    }
    function disconnectMesh() {
        disconnectTorMesh();
        toast("Tor mesh disconnected", "info");
    }
    function copyContactCard() {
        if (!S.mesh.onion) {
            toast("Connect to the mesh gateway first", "err");
            return;
        }
        void copyText(JSON.stringify(meshContactCard()), "Contact card copied");
    }
    function addContact() {
        const raw = contactDraft().trim();
        if (!raw)
            return;
        try {
            addMeshContact(raw);
            setContactDraft("");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
    }
    async function refreshPeer(id) {
        setContactBusy(id);
        try {
            await refreshContactServices(id);
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setContactBusy("");
        }
    }
    async function probePeer(id, svc) {
        setContactBusy(id);
        try {
            await probeMeshContact(id, svc.ns, svc.name, path() || "/");
        }
        catch {
            /* failures are written to the connectivity tester output */
        }
        finally {
            setContactBusy("");
        }
    }
    async function probeSelf(ns, name) {
        if (torProbeBusy())
            return;
        setTorProbeBusy(true);
        try {
            await probeSelfMesh(ns, name, path() || "/");
        }
        catch {
            /* failures are written to the connectivity tester output */
        }
        finally {
            setTorProbeBusy(false);
        }
    }
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Service mesh" sub={<>Round-robin routing between containers · <span class="font-mono text-foreground/70">{shortMesh() || "starting…"}</span></>} actions={<>
            <HelpPopover title="How the mesh works" label="How the mesh works" width="w-[min(370px,calc(100vw-24px))]">
              <p>The console writes a route table whenever pods change; requests to <span class="font-mono text-foreground/80">/__svc/&lt;ns&gt;/&lt;name&gt;/</span>, Kubernetes service/pod DNS names and Gateway hostnames are routed in-page and load balanced round-robin across ready endpoints by the internal proxy. The access log records every probe and preview.</p>
            </HelpPopover>
            <Button variant="outline" size="sm" onClick={() => openModal("service")}><Plus class="size-3.5"/>New service</Button>
            <Button variant="outline" size="sm" onClick={refreshAccess}><RefreshCw class="size-3.5"/>Refresh log</Button>
          </>}/>

      <CardBox class="mb-4" title={<span class="flex items-center gap-2"><Network class="size-3.5 text-blue-400"/>Tor mesh<HelpPopover title="Tor mesh" label="About the Tor mesh" width="w-[min(380px,calc(100vw-24px))]"><p>Each node keeps one duplex WebSocket to the gateway. Inbound traffic reaches this node through its own Tor onion service; outbound probes to peers travel through Tor over the same socket. Contacts are exchanged out of band and stored locally — there is no directory and nothing is published unless you share a contact card.</p></HelpPopover></span>} right={<span class={"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium " + meshStatus().pill}><span class={"h-1.5 w-1.5 rounded-full " + meshStatus().dot}/>{meshStatus().label}</span>} bodyClass="p-4">
        <div class="grid gap-5 lg:grid-cols-2">
          <div class="min-w-0 space-y-3">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
              <span class="inline-flex items-center gap-1.5"><Activity class="size-3.5 text-blue-400"/><span class="font-mono text-foreground/85">{S.mesh.stats.inbound}</span> inbound requests</span>
              <span class="inline-flex items-center gap-1.5"><Radio class="size-3.5 text-emerald-400"/><span class="font-mono text-foreground/85">{S.mesh.stats.outbound}</span> Tor requests</span>
              <Show when={S.mesh.status === "connected" && S.mesh.connectedAt}>
                <span>connected <TimeAgo ts={S.mesh.connectedAt}/></span>
              </Show>
            </div>
            <div>
              <label class="mb-1 block text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">Gateway WebSocket</label>
              <input class={inputCls + " h-8 font-mono text-[11px]"} value={meshUrlDraft()} onInput={(e) => setMeshUrlDraft(e.currentTarget.value)} aria-label="Mesh gateway WebSocket URL" spellcheck={false} placeholder="wss://gateway/ws/mesh"/>
              <div class="mt-2 flex flex-wrap gap-2">
                <Show when={S.mesh.status === "connected" || S.mesh.status === "connecting"} fallback={<Button size="sm" class="h-8" disabled={meshBusy() || !meshUrlDraft().trim()} onClick={connectMesh}><PlugZap class="size-3.5"/>Connect</Button>}>
                  <Button variant="outline" size="sm" class="h-8" disabled={!meshUrlDraft().trim()} onClick={reconnectMesh} title="Reconnect with this gateway URL"><RefreshCw class="size-3.5"/>Reconnect</Button>
                  <Button variant="outline" size="sm" class="h-8" onClick={disconnectMesh}><Unplug class="size-3.5"/>Disconnect</Button>
                </Show>
              </div>
            </div>
            <Show when={S.mesh.error && S.mesh.status !== "connected"}>
              <div class="rounded-lg border border-red-500/25 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">{S.mesh.error}</div>
            </Show>
            <div class="rounded-lg border border-border bg-background/40 p-3">
              <div class="mb-2 flex items-center justify-between gap-2">
                <span class="flex items-center gap-1.5 text-[11px] font-medium text-foreground"><ShieldCheck class="size-3.5 text-emerald-400"/>This node</span>
                <span class="truncate font-mono text-[10px] text-muted-foreground" title={S.mesh.nodeId || S.device?.id || ""}>{S.mesh.nodeId || S.device?.id || "no identity yet"}</span>
              </div>
              <Show when={S.mesh.onion} fallback={<div class="rounded-md border border-dashed border-border px-2.5 py-2 text-[11px] text-muted-foreground">Waiting for the gateway to assign this node's onion service…</div>}>
                <div class="flex items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-1">
                  <Globe class="size-3.5 shrink-0 text-blue-400"/>
                  <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-foreground/85" title={S.mesh.onion}>{S.mesh.onion}</span>
                  <CopyButton text={S.mesh.onion} label="Copy onion address"/>
                </div>
              </Show>
              <div class="mt-2.5 flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" class="h-7 text-[11px]" disabled={!S.mesh.onion} onClick={copyContactCard}><Copy class="size-3"/>Copy contact card</Button>
                <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => rotateMeshInvite()} title="Invalidate previously shared cards and issue a fresh invite token"><KeyRound class="size-3"/>Rotate invite</Button>
                <Button variant="outline" size="sm" class="h-7 text-[11px]" disabled={torProbeBusy() || S.mesh.status !== "connected"} onClick={() => void probeSelf()} title="Fetch this node's service list through its own onion via Tor"><Globe class={"size-3 " + (torProbeBusy() ? "animate-spin" : "")}/>Test through Tor</Button>
              </div>
              <div class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">
                Share the contact card out of band. A peer pastes it locally to reach <span class="font-mono text-foreground/80">/m/&lt;invite&gt;/&lt;ns&gt;/&lt;service&gt;/</span> on this node. Rotating the invite invalidates previously shared cards; dropping a contact removes it from this node.
              </div>
            </div>
          </div>

          <div class="min-w-0">
            <div class="mb-2 flex items-center gap-2 text-[12px] font-medium text-foreground">
              <Users class="size-3.5 text-blue-400"/>Contacts
              <span class="font-mono text-[10px] text-muted-foreground">{contacts().length}</span>
              <HelpPopover title="Contacts" label="About contacts" class="ml-auto" width="w-[min(320px,calc(100vw-24px))]"><p>Paste a contact card another node shared with you. Refreshing a contact queries its service list through Tor; selecting a service probes it using the path from the connectivity tester below.</p></HelpPopover>
            </div>
            <div class="flex flex-wrap gap-2">
              <input class={inputCls + " h-8 min-w-0 flex-1 font-mono text-[11px]"} placeholder="Paste contact card JSON or “onion token”" aria-label="Contact card JSON or onion token" value={contactDraft()} onInput={(e) => setContactDraft(e.currentTarget.value)} onKeyDown={(e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                addContact();
            }
        }} spellcheck={false}/>
              <Button size="sm" class="h-8 shrink-0" disabled={!contactDraft().trim()} onClick={addContact}><Plus class="size-3.5"/>Add</Button>
            </div>
            <div class="thin-scroll mt-3 max-h-[292px] space-y-2 overflow-auto pr-1">
              <Show when={contacts().length} fallback={<div class="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[11.5px] leading-relaxed text-muted-foreground">No contacts yet. Exchange contact cards out of band to connect nodes directly over Tor.</div>}>
                <For each={contacts()}>
                  {(c) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                      <div class="flex items-start gap-2">
                        <span class={"mt-1 h-1.5 w-1.5 shrink-0 rounded-full " + (c.lastSeen ? "bg-emerald-400" : "bg-zinc-500")}/>
                        <div class="min-w-0 flex-1">
                          <div class="truncate text-[12px] font-medium text-foreground">{c.name}</div>
                          <div class="truncate font-mono text-[10px] text-muted-foreground" title={c.onion}>{c.onion}</div>
                          <div class="mt-0.5 text-[10px] text-muted-foreground">
                            <Show when={c.lastSeen} fallback="Not contacted yet">Last seen <TimeAgo ts={c.lastSeen}/></Show>
                          </div>
                        </div>
                        <div class="flex shrink-0 items-center gap-0.5">
                          <Button variant="ghost" size="icon-sm" class="size-7" title="Refresh services through Tor" disabled={contactBusy() === c.id || S.mesh.status !== "connected"} aria-label="Refresh services through Tor" onClick={() => void refreshPeer(c.id)}>
                            <RefreshCw class={"size-3.5 " + (contactBusy() === c.id ? "animate-spin" : "")}/>
                          </Button>
                          <Button variant="ghost" size="icon-sm" class="size-7 text-muted-foreground hover:text-red-300" title="Drop contact" aria-label="Drop contact" onClick={() => removeMeshContact(c.id)}>
                            <Trash2 class="size-3.5"/>
                          </Button>
                        </div>
                      </div>
                      <Show when={Array.isArray(c.services) && c.services.length} fallback={<div class="mt-2 text-[10.5px] text-muted-foreground">No services listed yet — refresh to query this peer.</div>}>
                        <div class="mt-2 flex flex-wrap gap-1.5">
                          <For each={c.services}>
                            {(svc) => (<Chip title={"Probe " + svc.ns + "/" + svc.name + " through Tor at " + (path() || "/")} onClick={() => void probePeer(c.id, svc)}>
                                <Globe class="size-3 text-blue-400"/>
                                <span class="font-mono text-[10px]">{svc.ns}/{svc.name}</span>
                                <span class="font-mono text-[9.5px] text-muted-foreground/70">:{svc.port}</span>
                              </Chip>)}
                          </For>
                        </div>
                      </Show>
                    </div>)}
                </For>
              </Show>
            </div>
          </div>
        </div>
      </CardBox>

      <CardBox class="mb-4" title={<span class="flex items-center gap-2"><Package class="size-3.5 text-violet-400"/>WASM package registry · CAS<HelpPopover title="CAS package registry" label="About the CAS registry" width="w-[min(380px,calc(100vw-24px))]"><p>Packages are content-addressed by BLAKE3 and transferred over the same device-key-authenticated Tor mesh WebSocket. Storing a new blob costs MESH, every network fetch costs MESH, and author prices settle to the seller minus the platform fee. Installed blobs are verified locally and cached in IndexedDB.</p></HelpPopover></span>} right={<div class="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground">
          <Show when={casStats()}>
            <span>{casStats().blobs} blobs · {fmtBytes(casStats().bytes)}</span>
            <span>{casStats().packages} packages</span>
            <span>{casStats().licenses} licenses</span>
          </Show>
          <Button variant="outline" size="sm" class="h-7 text-[11px]" disabled={!isConnected() || catalogLoading()} onClick={() => void loadCatalog(true)}>
            <RefreshCw class={"size-3 " + (catalogLoading() ? "animate-spin" : "")}/>Refresh
          </Button>
        </div>} bodyClass="p-4">
        <div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-2.5 py-2 text-[10.5px] text-muted-foreground">
          <span class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span class="flex items-center gap-1.5 text-amber-200"><WalletIcon class="size-3.5"/>Balance <span class="font-mono text-foreground">{formatMesh(wallet().balanceMicros || 0)} MESH</span></span>
            <span>Store <span class="font-mono text-foreground/80">{formatMesh(pricing().casStorePerMbMicros || 0)}</span> MESH/MB</span>
            <span>Fetch <span class="font-mono text-foreground/80">{formatMesh(pricing().casFetchPerMbMicros || 0)}</span> MESH/MB</span>
            <span>Author fee <span class="font-mono text-foreground/80">{((pricing().platformFeeBps || 0) / 100).toFixed(2)}%</span></span>
          </span>
          <button type="button" class="text-blue-300 hover:underline" onClick={() => go("wallet")}>Wallet · buy in / ledger</button>
        </div>
        <Show when={isConnected()} fallback={<div class="rounded-lg border border-dashed border-border px-3 py-5 text-center text-[11.5px] text-muted-foreground">Connect to the Tor mesh gateway to browse, buy, rent, install or publish CAS packages.</div>}>
          <div class="grid gap-5 lg:grid-cols-2">
            <div class="min-w-0 space-y-3">
              <div class="flex flex-wrap items-center gap-2">
                <input class={inputCls + " h-8 min-w-0 flex-1 text-[11px]"} placeholder="Search packages, languages, owners…" aria-label="Search packages" value={pkgQuery()} onInput={(e) => setPkgQuery(e.currentTarget.value)} spellcheck={false}/>
                <select class={inputCls + " h-8 w-auto text-[11px]"} aria-label="Filter packages by language" value={pkgLanguage()} onChange={(e) => setPkgLanguage(e.currentTarget.value)}>
                  <option value="all">All languages</option>
                  <option value="wasm">WebAssembly</option>
                  <option value="wat">WAT</option>
                  <option value="zig">Zig</option>
                  <option value="c">C</option>
                  <option value="cpp">C++</option>
                  <option value="rust">Rust</option>
                  <option value="java">Java</option>
                  <option value="kotlin">Kotlin</option>
                  <option value="javascript">JavaScript</option>
                  <option value="assemblyscript">AssemblyScript</option>
                </select>
                <label class="flex h-8 items-center gap-1 rounded-md border border-border bg-background/50 px-2 text-[10.5px] text-muted-foreground">
                  Rent days
                  <input class="w-12 bg-transparent text-center font-mono text-[11px] text-foreground outline-none" value={rentDays()} onInput={(e) => setRentDays(e.currentTarget.value)} aria-label="Rental days" inputmode="numeric"/>
                </label>
              </div>
              <div class="thin-scroll max-h-[430px] space-y-2 overflow-auto pr-1">
                <Show when={filteredCatalog().length} fallback={<div class="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[11.5px] text-muted-foreground">{catalog().length ? "No packages match the filter." : catalogLoading() ? "Loading registry…" : "No packages published yet — publish the first wasm compiler or library."}</div>}>
                  <For each={filteredCatalog()}>
                    {(pkg) => {
                      const key = () => pkg.name + "@" + pkg.version;
                      const ent = () => entitlementFor(pkg);
                      const inst = () => installedFor(pkg);
                      const free = () => !(pkg.price?.buy > 0) && !(pkg.price?.rentPerDay > 0);
                      const busy = () => pkgAction() === "buy:" + key() || pkgAction() === "rent:" + key() || pkgAction() === "install:" + key() || pkgAction() === "unpublish:" + key();
                      return (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                        <div class="flex items-start gap-2">
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span class="font-mono text-[11.5px] font-medium text-foreground">{pkg.name}</span>
                              <Chip><span class="font-mono text-[9.5px]">v{pkg.version}</span></Chip>
                              <Chip><span class="font-mono text-[9.5px]">{pkg.language || "wasm"}</span></Chip>
                              <Show when={pkg.kind}><span class="text-[10px] text-muted-foreground">{pkg.kind}</span></Show>
                              <Show when={isOwner(pkg)}><Chip class="border-blue-500/30 text-blue-300">yours</Chip></Show>
                              <Show when={ent()}><Chip class="border-emerald-500/30 text-emerald-300">{ent().license === "buy" ? "owned" : "rented · " + new Date(ent().expiresAt).toLocaleDateString()}</Chip></Show>
                              <Show when={inst()}><Chip class="border-violet-500/30 text-violet-300">installed</Chip></Show>
                            </div>
                            <Show when={pkg.description}><div class="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">{pkg.description}</div></Show>
                            <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[9.5px] text-muted-foreground/80">
                              <span title={pkg.digest}>BLAKE3 {String(pkg.digest || "").slice(0, 16)}…</span>
                              <span>{fmtBytes(pkg.size || 0)}</span>
                              <span>owner {pkg.ownerName || String(pkg.owner || "").slice(0, 10)}</span>
                              <span>{pkg.installs || 0} installs</span>
                              <span>buy {(pkg.price?.buy || 0) > 0 ? pkg.price.buy : "free"}</span>
                              <span>rent {(pkg.price?.rentPerDay || 0) > 0 ? pkg.price.rentPerDay + "/day" : "—"}</span>
                            </div>
                          </div>
                        </div>
                        <div class="mt-2 flex flex-wrap items-center gap-1.5">
                          <Show when={(pkg.price?.buy || 0) > 0 && ent()?.license !== "buy"}>
                            <PrivilegedButton variant="outline" size="sm" class="h-7 text-[10.5px]" action={"buying package " + pkg.name} disabled={busy()} onClick={() => buyPkg(pkg)}>
                              <ShoppingCart class="size-3"/>{pkgAction() === "buy:" + key() ? "Buying…" : "Buy " + pkg.price.buy + " MESH"}
                            </PrivilegedButton>
                          </Show>
                          <Show when={(pkg.price?.rentPerDay || 0) > 0 && !ent()}>
                            <PrivilegedButton variant="outline" size="sm" class="h-7 text-[10.5px]" action={"renting package " + pkg.name} disabled={busy()} onClick={() => rentPkg(pkg)}>
                              <Clock class="size-3"/>{pkgAction() === "rent:" + key() ? "Renting…" : "Rent " + rentDays() + "d · " + formatMesh(Math.round((pkg.price.rentPerDay || 0) * 1e6) * Math.max(1, Math.trunc(Number(rentDays()) || 0))) + " MESH"}
                            </PrivilegedButton>
                          </Show>
                          <PrivilegedButton size="sm" class="h-7 bg-violet-600/80 text-[10.5px] text-violet-50 hover:bg-violet-600" action={"installing package " + pkg.name} disabled={busy() || (!ent() && !free())} title={!ent() && !free() ? "Buy or rent this package first" : "Download the blob, verify BLAKE3 and install locally · fetch fee ~" + formatMesh(estimateCasFeeMicros(pkg.size || 0, pricing().casFetchPerMbMicros || 0)) + " MESH"} onClick={() => installPkg(pkg)}>
                            <Download class="size-3"/>{pkgAction() === "install:" + key() ? "Installing…" : inst() ? "Reinstall" : "Install"}
                          </PrivilegedButton>
                          <Show when={isOwner(pkg)}>
                            <PrivilegedButton size="sm" class="h-7 border-transparent bg-transparent text-[10.5px] text-muted-foreground hover:border-amber-400/40 hover:bg-amber-500/10 hover:text-amber-100" action={"unpublishing package " + pkg.name} disabled={busy()} onClick={() => unpublishPkg(pkg)}>
                              <Trash2 class="size-3"/>Unpublish
                            </PrivilegedButton>
                          </Show>
                        </div>
                      </div>);
                    }}
                  </For>
                </Show>
              </div>
              <div class="grid gap-3 sm:grid-cols-2">
                <div class="rounded-lg border border-border bg-background/40 p-2.5">
                  <div class="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-foreground"><Download class="size-3.5 text-violet-400"/>Installed packages<span class="font-mono text-[10px] text-muted-foreground">{installed().length}</span></div>
                  <div class="thin-scroll max-h-40 space-y-1.5 overflow-auto pr-1">
                    <Show when={installed().length} fallback={<div class="text-[10.5px] text-muted-foreground">No packages installed yet.</div>}>
                      <For each={installed()}>
                        {(it) => (<div class="rounded-md border border-border/70 bg-background/50 px-2 py-1.5">
                          <div class="flex items-center gap-1.5">
                            <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-foreground">{it.name}@{it.version}</span>
                            <span class="font-mono text-[9.5px] text-muted-foreground">{it.language || "wasm"}</span>
                            <button class="shrink-0 text-muted-foreground hover:text-red-300" title="Remove installed package" onClick={() => { removeInstalledPackage(it.name, it.version); toast("Removed " + it.name + "@" + it.version + " from installed list", "info"); }}>
                              <Trash2 class="size-3"/>
                            </button>
                          </div>
                          <div class="truncate font-mono text-[9px] text-muted-foreground/80" title={it.digest}>BLAKE3 {String(it.digest || "").slice(0, 20)}… · {fmtBytes(it.size || 0)}</div>
                        </div>)}
                      </For>
                    </Show>
                  </div>
                </div>
                <div class="rounded-lg border border-border bg-background/40 p-2.5">
                  <div class="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-foreground"><ShieldCheck class="size-3.5 text-emerald-400"/>Entitlements<span class="font-mono text-[10px] text-muted-foreground">{entitlements().length}</span></div>
                  <div class="thin-scroll max-h-40 space-y-1.5 overflow-auto pr-1">
                    <Show when={entitlements().length} fallback={<div class="text-[10.5px] text-muted-foreground">No purchases or rentals yet.</div>}>
                      <For each={entitlements()}>
                        {(ent) => (<div class="rounded-md border border-border/70 bg-background/50 px-2 py-1.5">
                          <div class="flex items-center gap-1.5">
                            <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-foreground">{ent.name}@{ent.version}</span>
                            <Chip class={ent.active ? "border-emerald-500/30 text-emerald-300" : "border-zinc-500/30 text-zinc-400"}>{ent.license === "buy" ? "perpetual" : ent.active ? "rent active" : "expired"}</Chip>
                          </div>
                          <div class="text-[9.5px] text-muted-foreground">
                            {ent.license === "buy" ? "owned" : "expires " + new Date(ent.expiresAt).toLocaleString()} · {ent.price} · {String(ent.id || "")}
                          </div>
                        </div>)}
                      </For>
                    </Show>
                  </div>
                </div>
              </div>
            </div>

            <div class="min-w-0">
              <form class="rounded-lg border border-border bg-background/40 p-3" onSubmit={(e) => { e.preventDefault(); }}>
                <div class="mb-2 flex items-center justify-between gap-2">
                  <span class="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground"><Upload class="size-3.5 text-violet-400"/>Publish a package to CAS</span>
                  <span class="font-mono text-[9.5px] text-muted-foreground">BLAKE3 · ≤ 4 MB</span>
                </div>
                <div class="grid gap-2 sm:grid-cols-2">
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Name</span>
                    <input class={inputCls + " h-8 font-mono text-[11px]"} value={pubName()} onInput={(e) => setPubName(e.currentTarget.value)} aria-label="Package name" placeholder="zig-compiler" spellcheck={false}/>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Version</span>
                    <input class={inputCls + " h-8 font-mono text-[11px]"} value={pubVersion()} onInput={(e) => setPubVersion(e.currentTarget.value)} aria-label="Package version" placeholder="1.0.0" spellcheck={false}/>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Language</span>
                    <select class={inputCls + " h-8 text-[11px]"} aria-label="Package language" value={pubLanguage()} onChange={(e) => setPubLanguage(e.currentTarget.value)}>
                      <option value="wasm">WebAssembly</option>
                      <option value="zig">Zig</option>
                      <option value="c">C</option>
                      <option value="cpp">C++</option>
                      <option value="rust">Rust</option>
                      <option value="java">Java</option>
                      <option value="kotlin">Kotlin</option>
                      <option value="javascript">JavaScript</option>
                      <option value="wat">WAT</option>
                      <option value="assemblyscript">AssemblyScript</option>
                    </select>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Kind</span>
                    <select class={inputCls + " h-8 text-[11px]"} aria-label="Package kind" value={pubKind()} onChange={(e) => setPubKind(e.currentTarget.value)}>
                      <option value="compiler">compiler</option>
                      <option value="library">library</option>
                      <option value="runtime">runtime</option>
                      <option value="wasm">wasm module</option>
                      <option value="package">package</option>
                    </select>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Buy price</span>
                    <input class={inputCls + " h-8 font-mono text-[11px]"} value={pubBuy()} onInput={(e) => setPubBuy(e.currentTarget.value)} aria-label="Buy price in MESH" inputmode="decimal" placeholder="0"/>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Rent per day</span>
                    <input class={inputCls + " h-8 font-mono text-[11px]"} value={pubRent()} onInput={(e) => setPubRent(e.currentTarget.value)} aria-label="Rent price in MESH" inputmode="decimal" placeholder="0"/>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">Entry</span>
                    <input class={inputCls + " h-8 font-mono text-[11px]"} value={pubEntry()} onInput={(e) => setPubEntry(e.currentTarget.value)} aria-label="Package entry point" placeholder="main.zig or _start" spellcheck={false}/>
                  </label>
                  <label class="block">
                    <span class="mb-0.5 block text-[10px] text-muted-foreground">License</span>
                    <input class={inputCls + " h-8 text-[11px]"} value={pubLicense()} onInput={(e) => setPubLicense(e.currentTarget.value)} aria-label="Package license" placeholder="MIT" spellcheck={false}/>
                  </label>
                </div>
                <label class="mt-2 block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Description</span>
                  <input class={inputCls + " h-8 text-[11px]"} value={pubDescription()} onInput={(e) => setPubDescription(e.currentTarget.value)} aria-label="Package description" placeholder="What this package provides" spellcheck={false}/>
                </label>
                <label class="mt-2 block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Payload file (.wasm, .wat, compiler bundle…)</span>
                  <input type="file" aria-label="Package archive file" class="block w-full cursor-pointer rounded-md border border-border bg-background/60 px-2 py-1.5 text-[10.5px] text-muted-foreground file:mr-2 file:rounded file:border-0 file:bg-secondary file:px-2 file:py-1 file:text-[10.5px] file:text-foreground" onChange={pickPackageFile}/>
                </label>
                <Show when={pubBytes()}>
                  <div class="mt-2 rounded-md border border-border/70 bg-background/60 px-2 py-1.5 font-mono text-[9.5px] text-muted-foreground">
                    <div class="truncate text-foreground/80">{pubFileName()} · {fmtBytes(pubBytes().length)}</div>
                    <div class="truncate" title={pubDigest()}>BLAKE3 {pubDigest()}</div>
                  </div>
                </Show>
                <div class="mt-2.5 flex items-center gap-2">
                  <PrivilegedButton size="sm" class="h-8" action="uploading and publishing a package to CAS" disabled={publishingPkg() || !pubBytes() || !pubName().trim() || !pubVersion().trim()} onClick={() => void publishFromForm()}>
                    <Upload class="size-3.5"/>{publishingPkg() ? "Uploading to CAS…" : "Upload & publish"}
                  </PrivilegedButton>
                  <span class="text-[10px] text-muted-foreground">Publishing uploads the blob to CAS{ pubBytes() ? " (~" + formatMesh(estimateCasFeeMicros(pubBytes().length, pricing().casStorePerMbMicros || 0)) + " MESH to store)" : "" }, then registers metadata and prices.</span>
                </div>
              </form>
            </div>
          </div>
        </Show>
      </CardBox>

      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          <CardBox title="Topology" right={<div class="flex items-center gap-3 font-mono text-[10.5px] text-muted-foreground"><span>{svcs().length} services</span><span>{totalTargets()} endpoints</span></div>} bodyClass="p-2">
            <Topology />
          </CardBox>

          <CardBox title="Routes" right={<span class="font-mono text-[10.5px] text-muted-foreground">{keys().length}</span>}>
            <TableToolbar table={table} placeholder="Filter routes…"/>
            <div class="overflow-x-auto">
              <table class="w-full min-w-[560px]">
                <thead>
                  <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <SortTh table={table} col="key" class="px-4 py-2 font-medium">Service</SortTh>
                    <SortTh table={table} col="ip" class="px-3 py-2 font-medium">Cluster IP</SortTh>
                    <SortTh table={table} col="endpoints" class="px-3 py-2 font-medium">Endpoints</SortTh>
                    <th scope="col" class="px-4 py-2 font-medium"></th>
                  </tr>
                </thead>
                <tbody>
                  <Show when={table.pageRows().length} fallback={<tr><td colspan={4} class="px-4 py-8 text-center text-[12px] text-muted-foreground">{keys().length ? "No routes match “" + table.query() + "”." : "No routes — create a service to publish a deployment."}</td></tr>}>
                    <For each={table.pageRows()}>
                      {(row) => {
            const k = row.key;
            const r = () => routes()[k];
            const svc = () => S.services.find((s) => s.ns + "/" + s.name === k);
            return (<tr class="border-b border-border/60 last:border-0">
                            <td class="px-4 py-2.5 font-mono text-[11.5px] text-foreground/90">{k}</td>
                            <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{r().clusterIP || "—"}</td>
                            <td class="px-3 py-2.5">
                              <div class="flex flex-wrap gap-1">
                                <Show when={r().targets.length} fallback={<span class="text-[11px] text-amber-400">no ready endpoints</span>}>
                                  <For each={r().targets}>
                                    {(t) => (<Chip>
                                        <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"/>
                                        <span class="font-mono text-[10px]">{t.pod}:{t.port}</span>
                                      </Chip>)}
                                  </For>
                                </Show>
                              </div>
                            </td>
                            <td class="px-4 py-2.5">
                              <div class="flex items-center justify-end gap-1">
                                <Show when={S.mesh.status === "connected" && svc()}>
                                  <Button variant="ghost" size="sm" class="h-6 px-2 text-[10.5px]" title="Fetch through this node's onion via Tor" disabled={torProbeBusy()} onClick={() => { const s = svc(); if (s)
                void probeSelf(s.ns, s.name); }}>
                                    <Globe class="size-3"/>Tor
                                  </Button>
                                </Show>
                                <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => { const s = svc(); if (s)
                openPreview("service", s.id); }}><Eye class="size-3"/>Open</Button>
                              </div>
                            </td>
                          </tr>);
        }}
                    </For>
                  </Show>
                </tbody>
              </table>
            </div>
            <TableFooter table={table} noun="routes"/>
          </CardBox>
        </div>

        <div class="min-w-0 space-y-4">
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Terminal class="size-3.5 text-blue-400"/>Connectivity tester
              <HelpPopover title="Connectivity tester" label="About the connectivity tester" class="ml-auto" width="w-[min(300px,calc(100vw-24px))]">
                <p>Runs a probe from inside the cluster, through the local mesh, to an endpoint. Contact service chips and Tor buttons send their fetch through Tor and print here.</p>
              </HelpPopover>
            </div>
            <Show when={svcs().length} fallback={<div class="text-[11px] text-muted-foreground">Create a service first.</div>}>
              <form class="space-y-2" onSubmit={runCheck}>
                <select class={inputCls} aria-label="Mesh request target service" value={effectiveSvc()} onChange={(e) => setSvcKey(e.currentTarget.value)}>
                  <For each={svcs()}>{(s) => <option value={s.ns + "/" + s.name}>{s.ns}/{s.name}</option>}</For>
                </select>
                <div class="flex gap-2">
                  <input class={inputCls + " min-w-0 flex-1 font-mono"} aria-label="Mesh request path" value={path()} onInput={(e) => setPath(e.currentTarget.value)}/>
                  <Button type="submit" size="sm" disabled={busy()}><Play class="size-3"/>Send</Button>
                </div>
              </form>
              <div class="relative mt-3">
                <pre class="m-0 max-h-56 overflow-auto rounded-md border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] break-words whitespace-pre-wrap text-muted-foreground">{S.ui.check?.output || "No probe sent yet."}</pre>
                <CopyButton text={S.ui.check?.output || ""} label="Copy output" class="absolute top-1 right-1"/>
              </div>
            </Show>
          </div>

          <CardBox title="Mesh access log" right={<div class="flex items-center gap-1.5"><span class="font-mono text-[10px] text-muted-foreground">{access().length} lines</span><CopyButton text={access().join("\n")} label="Copy access log"/></div>}>
            <pre class="log-pane m-0 max-h-[340px] min-h-[120px] overflow-auto p-3 text-muted-foreground">{access().length ? access().join("\n") : "No requests yet — open a preview or run a probe."}</pre>
          </CardBox>
        </div>
      </div>
    </div>);
}
function Topology() {
    const svcs = () => visibleServices();
    const layout = createMemo(() => {
        const svcRows = [];
        const podRows = [];
        svcs().forEach((s, i) => {
            svcRows.push({ svc: s, y: 44 + i * 72, color: LINE_COLORS[i % LINE_COLORS.length] });
            endpointsFor(s).forEach((e) => {
                if (!podRows.find((r) => r.pod.id === e.pod.id))
                    podRows.push({ pod: e.pod, y: 44 + podRows.length * 72 });
            });
        });
        const W = 780, boxW = 252, leftX = 16, rightX = W - 16 - boxW, boxH = 52;
        const H = Math.max(svcRows.length, podRows.length, 1) * 72 + 40;
        return { svcRows, podRows, W, boxW, leftX, rightX, boxH, H };
    });
    const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
    const dotFor = (status) => ({ Running: "#34d399", Pending: "#fbbf24", CrashLoopBackOff: "#f87171", Terminating: "#9ca3af" }[status] || "#9ca3af");
    return (<Show when={svcs().length} fallback={<EmptyState icon={Route} title="Nothing to draw yet" body="Create a service and the topology will map it to the pods that back it.">
          <Button size="sm" onClick={() => openModal("service")}><Plus class="size-3.5"/>Create service</Button>
        </EmptyState>}>
      <div class="overflow-x-auto">
        <svg viewBox={`0 0 ${layout().W} ${layout().H}`} class="w-full" style={{ "min-width": "700px" }} role="img" aria-label="Service to pod topology">
          <text x={layout().leftX} y="22" fill="#6b7280" font-size="10" font-weight="600" letter-spacing="1.2">SERVICES</text>
          <text x={layout().rightX} y="22" fill="#6b7280" font-size="10" font-weight="600" letter-spacing="1.2">PODS</text>
          <For each={layout().svcRows}>
            {(row) => (<For each={endpointsFor(row.svc)}>
                {(e) => {
                const pr = () => layout().podRows.find((r) => r.pod.id === e.pod.id);
                const d = () => {
                    const p = pr();
                    if (!p)
                        return "";
                    const x1 = layout().leftX + layout().boxW, y1 = row.y + layout().boxH / 2;
                    const x2 = layout().rightX, y2 = p.y + layout().boxH / 2;
                    const mx = (x1 + x2) / 2;
                    return `M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
                };
                return <path d={d()} fill="none" stroke={row.color} stroke-opacity="0.5" stroke-width="1.5"/>;
            }}
              </For>)}
          </For>
          <For each={layout().svcRows}>
            {(row) => {
            const eps = () => endpointsFor(row.svc).length;
            return (<g tabindex="0" role="button" aria-label={"Open preview for service " + row.svc.name} class="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400" onClick={() => openPreview("service", row.svc.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPreview("service", row.svc.id); } }}>
                  <rect x={layout().leftX} y={row.y} width={layout().boxW} height={layout().boxH} rx="9" fill="#1b2027" stroke="#2f3641"/>
                  <rect x={layout().leftX} y={row.y} width="3" height={layout().boxH} rx="2" fill={row.color}/>
                  <text x={layout().leftX + 14} y={row.y + 21} fill="#e5e7eb" font-size="12.5" font-weight="600">{trunc(row.svc.name, 26)}</text>
                  <text x={layout().leftX + 14} y={row.y + 38} fill="#8b93a1" font-size="10" font-family="ui-monospace,monospace">{row.svc.clusterIP}:{row.svc.port} · {eps()} ep</text>
                  <circle cx={layout().leftX + layout().boxW - 14} cy={row.y + 16} r="3.5" fill={eps() ? "#34d399" : "#6b7280"}/>
                </g>);
        }}
          </For>
          <For each={layout().podRows}>
            {(row) => (<g tabindex="0" role="button" aria-label={"Open preview for pod " + row.pod.name} class="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400" onClick={() => openPreview("pod", row.pod.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPreview("pod", row.pod.id); } }}>
                <rect x={layout().rightX} y={row.y} width={layout().boxW} height={layout().boxH} rx="9" fill="#1b2027" stroke="#2f3641"/>
                <text x={layout().rightX + 14} y={row.y + 21} fill="#e5e7eb" font-size="11.5" font-family="ui-monospace,monospace">{trunc(row.pod.name, 27)}</text>
                <text x={layout().rightX + 14} y={row.y + 38} fill="#8b93a1" font-size="10">{row.pod.status} · {row.pod.nodeName || "—"} · :{row.pod.port || "—"}</text>
                <circle cx={layout().rightX + layout().boxW - 14} cy={row.y + 16} r="3.5" fill={dotFor(row.pod.status)}/>
              </g>)}
          </For>
        </svg>
      </div>
    </Show>);
}
