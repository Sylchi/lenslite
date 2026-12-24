import { For, Show, createEffect, createSignal } from "solid-js";
import { S, serialize, volFilesSnapshot, vfsSnapshot, detectHostProfile, save } from "@/lib/store";
import { exportBundle, importBundle, resetAllData } from "@/lib/mutations";
import { getRuntime } from "@/lib/runtime";
import { confirmAction, go } from "@/lib/ui";
import { downloadFile, bytes } from "@/lib/core";
import { toast } from "@/lib/toast";
import { PageHeader, Kbd, SectionTitle, TimeAgo, HelpPopover, CopyButton } from "@/components/common";
import { DeviceStoragePanel } from "@/components/DeviceStoragePanel";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch, SwitchControl, SwitchThumb } from "@/components/ui/switch";
import { TextField, TextFieldInput, TextFieldLabel } from "@/components/ui/text-field";
import { updaterConfig, updaterInfo, updaterStatus, loadUpdaterConfig, saveUpdaterConfig, checkForUpdate, downloadAndInstallUpdate, APP_VERSION } from "@/lib/updater";
import { storageSyncSummary, syncStorageWithPeers, setStorageSyncOptions } from "@/lib/storage-sync";
import { Cpu, MemoryStick, HardDrive, Zap, Globe, Download, Upload, Trash2, Info, Terminal as TerminalIcon, Database, RotateCw, Server, ShieldCheck, Layers, Activity, Box, Gauge, RefreshCw, Smartphone, } from "lucide-solid";
const STORE_ROW = "flex items-start justify-between gap-3 border-t border-border/60 py-2 text-[11.5px] first:border-0";
export function SettingsView() {
    const [importing, setImporting] = createSignal(false);
    const [manifestDraft, setManifestDraft] = createSignal(updaterConfig().manifestUrl || "");
    const [syncBusy, setSyncBusy] = createSignal(false);
    const [hostBusy, setHostBusy] = createSignal(false);
    let fileInput;
    void loadUpdaterConfig();
    createEffect(() => {
        const url = updaterConfig().manifestUrl || "";
        if (url)
            setManifestDraft(url);
    });
    const host = () => S.host || {};
    const rt = () => getRuntime();
    const updater = () => updaterConfig();
    const upStatus = () => updaterStatus();
    const upInfo = () => updaterInfo();
    const sync = () => storageSyncSummary();
    async function saveUpdater() {
        try {
            const cfg = await saveUpdaterConfig({
                manifestUrl: manifestDraft().trim(),
                autoCheck: updater().autoCheck,
                checkIntervalHours: updater().checkIntervalHours,
            });
            setManifestDraft(cfg.manifestUrl);
            toast("Updater settings saved", "ok");
            return cfg;
        }
        catch (e) {
            toast("Could not save updater settings: " + (e && e.message ? e.message : String(e)), "err");
            return null;
        }
    }
    async function checkUpdatesNow() {
        const cfg = await saveUpdater();
        if (!cfg)
            return;
        const res = await checkForUpdate({ force: true });
        if (!res.ok) {
            toast("Update check failed: " + (res.error || "unknown error"), "err");
            return;
        }
        if (res.available) {
            const label = res.manifest?.versionName || ("code " + res.manifest?.versionCode);
            toast("Update available: v" + label, "info");
        }
        else {
            toast("Vision is up to date", "ok");
        }
    }
    async function installUpdate() {
        const res = await downloadAndInstallUpdate();
        if (!res.ok)
            toast(res.error || "Update download failed", "err");
        else if (res.browser)
            toast("APK download started", "ok");
        else if (res.started)
            toast("Android installer opened", "ok");
    }
    async function syncStorageNow(all) {
        if (syncBusy())
            return;
        setSyncBusy(true);
        try {
            const res = await syncStorageWithPeers({ all: !!all });
            if (res.ok && res.skipped)
                toast("No online trusted devices to sync with", "warn");
            else if (res.ok)
                toast("Storage sync sent to " + (res.peers?.length || 0) + " device(s)", "ok");
            else
                toast(res.error || "Storage sync failed", "err");
        }
        finally {
            setSyncBusy(false);
        }
    }
    async function refreshHost() {
        setHostBusy(true);
        try {
            S.host = await detectHostProfile();
            save();
            toast("Host resources refreshed", "ok");
        }
        catch (e) {
            toast("Could not refresh host resources", "err");
        }
        finally {
            setHostBusy(false);
        }
    }
    async function refreshHostQuiet() {
        try {
            S.host = await detectHostProfile();
            save();
        }
        catch {
            /* keep the previous host profile when detection fails */
        }
    }
    const snapshotBytes = () => new Blob([JSON.stringify(serialize())]).size;
    const volCount = () => volFilesSnapshot().length;
    const volBytesTotal = () => volFilesSnapshot().reduce((a, f) => a + new Blob([f.content || ""]).size, 0);
    const vfsCount = () => vfsSnapshot().length;
    async function doExport() {
        const bundle = await exportBundle();
        const d = new Date();
        const stampStr = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0") + "-" + String(d.getHours()).padStart(2, "0") + String(d.getMinutes()).padStart(2, "0");
        downloadFile("lenslite-cluster-" + stampStr + ".json", JSON.stringify(bundle, null, 2), "application/json");
        toast("Cluster exported (" + bytes(new Blob([JSON.stringify(bundle)]).size) + ")", "ok");
    }
    function pickImport() {
        fileInput?.click();
    }
    async function onImportFile(e) {
        const input = e.currentTarget;
        const file = input.files && input.files[0];
        input.value = "";
        if (!file)
            return;
        setImporting(true);
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            await importBundle(parsed);
            toast("Cluster imported — reloading", "ok");
            setTimeout(() => location.reload(), 450);
        }
        catch (err) {
            toast("Import failed: " + (err && err.message ? err.message : String(err)), "err");
        }
        finally {
            setImporting(false);
        }
    }
    function askReset() {
        confirmAction({
            title: "Reset cluster",
            sub: "This cannot be undone",
            body: (<>
          Deletes every deployment, service, pod, volume, node, StorageClass, event and terminal file stored in this
          client (IndexedDB <span class="font-mono text-foreground">lenslite</span>), then reloads with a fresh
          cluster seeded from your host hardware.
        </>),
            confirmLabel: "Reset everything",
            onConfirm: async () => {
                try {
                    await resetAllData();
                }
                catch {
                    /* ignore */
                }
                location.reload();
            },
        });
    }
    function askSeedAgain() {
        confirmAction({
            title: "Re-seed starter stack?",
            sub: "web + api + web-content volume",
            body: "Adds the sample stack to the current cluster without deleting anything. Existing resources with the same names are left untouched.",
            confirmLabel: "Deploy sample stack",
            danger: false,
            onConfirm: () => import("@/lib/mutations").then((m) => m.deploySample()),
        });
    }
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Settings" sub="Runtime, host hardware and local cluster state." actions={<Button variant="outline" size="sm" onClick={() => { void doExport(); }}>
            <Download class="size-3.5"/>Export JSON
          </Button>}/>

      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          {/* Runtime */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Cpu class="size-3.5 text-blue-400"/>
              Runtime
              <Badge variant="outline" class="h-5 gap-1.5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"/>
                cluster runtime
              </Badge>
              <HelpPopover title="Runtime" label="About the runtime" class="ml-auto" width="w-[min(380px,calc(100vw-24px))]">
                <p>Node-style and WASI pods, the service mesh, the API server/RBAC layer, the <span class="font-mono text-foreground/80">kube-core</span> kubectl + shell and custom images run entirely in the browser. Node-style workloads execute <span class="font-mono text-foreground/80">server.js</span> in Web Workers with browser shims; WASI workloads execute signed wasm32-wasip1 modules in Web Workers. Service, pod and preview traffic is routed in-page through the runtime internal proxy — no host process, external cluster or CORS relay is needed for the local cluster; the static host only serves the built files.</p>
              </HelpPopover>
            </div>
            <div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Mode</span>
                <span class="font-mono text-[11px] text-emerald-300">browser-native · Web Workers + WASI Preview 1</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Cross-origin isolation</span>
                <span class="font-mono text-[11px] text-foreground/85">
                  {typeof window !== "undefined" && window.crossOriginIsolated ? "COOP + COEP active · SharedArrayBuffer ready" : "missing headers — WASI runtime needs cross-origin isolation"}
                </span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Terminal renderer</span>
                <span class="font-mono text-[11px] text-foreground/85">xterm.js · WebGL canvas · LensKube shell host</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Service mesh</span>
                <span class="truncate font-mono text-[11px] text-foreground/85">{S.meshUrl || "—"}</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Mesh routes</span>
                <span class="font-mono text-[11px] text-foreground/85">{Object.keys(rt()?.routes?.services || {}).length}</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Controller</span>
                <span class="font-mono text-[11px] text-foreground/85">
                  {S.reconcile.busy ? "reconciling…" : "idle"} · {S.reconcile.count} reconciles
                  <Show when={S.reconcile.last}> · <TimeAgo ts={S.reconcile.last}/></Show>
                </span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Cluster state</span>
                <span class="font-mono text-[11px] text-foreground/85">Desired state in IndexedDB · live files in the runtime filesystem</span>
              </div>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => go("terminal")}>
                <TerminalIcon class="size-3.5"/>Open terminal
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("network")}>
                <Activity class="size-3.5"/>Service mesh
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("events")}>
                <Layers class="size-3.5"/>Event stream
              </Button>
            </div>
          </div>

          {/* Host hardware */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Gauge class="size-3.5 text-emerald-400"/>
              Host hardware
              <span class="font-mono text-[10.5px] font-normal text-muted-foreground">detected from this client</span>
              <span class="ml-auto flex items-center gap-1.5">
                <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" disabled={hostBusy()} onClick={() => { void refreshHost(); }}>
                  <RefreshCw class={"size-3 " + (hostBusy() ? "animate-spin" : "")}/> Refresh
                </Button>
                <HelpPopover title="Host hardware" label="About host hardware" width="w-[min(340px,calc(100vw-24px))]">
                  <p>The default node <span class="font-mono text-foreground/80">lens-control-1</span> is sized from these capabilities and the scheduler places pods against CPU, memory, GPU and pod capacity.</p>
                </HelpPopover>
              </span>
            </div>
            <div class="grid gap-x-6 sm:grid-cols-2">
              <div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Cpu class="size-3 text-blue-400"/>CPU threads</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().cores ?? "—"} vCPU</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><MemoryStick class="size-3 text-emerald-400"/>Device memory</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().memGb ?? "—"} GiB</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><HardDrive class="size-3 text-amber-400"/>Storage quota</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().storageGb ?? "—"} GiB</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Database class="size-3 text-violet-400"/>Storage used</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {bytes(host().usage || 0)} / {bytes(host().quota || 0)}
                  </span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><HardDrive class="size-3 text-emerald-400"/>Storage free</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {Number(host().quota) > 0 ? bytes(Math.max(0, (Number(host().quota) || 0) - (Number(host().usage) || 0))) : "quota unavailable"}
                  </span>
                </div>
                <Show when={host().nativeStorage}>
                  <div class={STORE_ROW}>
                    <span class="flex items-center gap-1.5 text-muted-foreground"><Smartphone class="size-3 text-blue-400"/>Native roots</span>
                    <span class="font-mono text-[11px] text-foreground/85">
                      {host().nativeStorage.roots.length} · {host().nativeStorage.vaultDirName}/
                    </span>
                  </div>
                </Show>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><ShieldCheck class="size-3 text-sky-400"/>Platform</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {host().os || "linux"} / {host().arch || "amd64"} · {host().platform || "—"}
                  </span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><HardDrive class="size-3 text-sky-400"/>Storage backend</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().storageBackend || "indexeddb"}</span>
                </div>
              </div>
              <div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Zap class="size-3 text-violet-400"/>GPU / WebGL renderer</span>
                  <span class="max-w-[240px] truncate font-mono text-[11px] text-foreground/85" title={host().gpu || ""}>{host().gpu || "—"}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Globe class="size-3 text-blue-400"/>Languages</span>
                  <span class="max-w-[240px] truncate font-mono text-[11px] text-foreground/85" title={host().languages || ""}>{host().languages || "—"}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Box class="size-3 text-muted-foreground"/>Touch points</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().touch ?? 0}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Server class="size-3 text-muted-foreground"/>Cluster capacity</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {S.nodes.length} nodes · {S.nodes.reduce((a, n) => a + (n.capacity?.cpu || 0) * 1000, 0) / 1000} CPU
                  </span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><RotateCw class="size-3 text-muted-foreground"/>Resizable</span>
                  <span class="font-mono text-[11px] text-foreground/85">add / remove nodes any time</span>
                </div>
              </div>
            </div>
            <div class="relative mt-3 rounded-md border border-border bg-background/50 py-2 pr-9 pl-2.5 font-mono text-[10px] leading-relaxed break-all text-muted-foreground">
              {host().ua || navigator.userAgent}
              <CopyButton text={host().ua || navigator.userAgent} label="Copy user agent" class="absolute top-1 right-1"/>
            </div>
          </div>

          {/* Device storage backends */}
          <DeviceStoragePanel onChanged={() => { void refreshHostQuiet(); }}/>

          {/* Device storage sync */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Database class="size-3.5 text-blue-400"/>
              Storage sync across devices
              <HelpPopover title="Storage sync" label="About storage sync" class="ml-auto" width="w-[min(360px,calc(100vw-24px))]">
                <p>Volume files persist in IndexedDB and sync automatically with online trusted devices over end-to-end-encrypted mesh relay frames. Conflicts resolve by newest timestamp (with deterministic hash tie-breaks); deletes propagate as tombstones.</p>
              </HelpPopover>
            </div>
            <div class="grid gap-x-6 sm:grid-cols-2">
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Local volume storage</span>
                <span class="font-mono text-[11px] text-foreground/85">{sync().files} files · {bytes(sync().bytes)}</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Delete markers</span>
                <span class="font-mono text-[11px] text-foreground/85">{sync().tombstones}</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Synced peers</span>
                <span class="font-mono text-[11px] text-foreground/85">{sync().syncedPeers}/{sync().peers}</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Last sync</span>
                <span class="font-mono text-[11px] text-foreground/85">
                  <Show when={sync().lastSyncAt} fallback="never"><TimeAgo ts={sync().lastSyncAt}/></Show>
                </span>
              </div>
            </div>
            <div class="mt-3 flex flex-wrap items-center gap-4">
              <label class="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                <Switch checked={sync().enabled} onChange={(checked) => setStorageSyncOptions({ enabled: !!checked })}>
                  <SwitchControl><SwitchThumb/></SwitchControl>
                </Switch>
                Enabled
              </label>
              <label class="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                <Switch checked={sync().autoSync} disabled={!sync().enabled} onChange={(checked) => setStorageSyncOptions({ autoSync: !!checked })}>
                  <SwitchControl><SwitchThumb/></SwitchControl>
                </Switch>
                Auto-sync on changes &amp; reconnect
              </label>
            </div>
            <div class="mt-2 truncate font-mono text-[10px] text-muted-foreground" title={sync().lastResult}>
              {sync().lastResult || "Waiting for a trusted peer to come online"}
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={syncBusy() || !sync().enabled} onClick={() => { void syncStorageNow(false); }}>
                <RefreshCw class={"size-3.5 " + (syncBusy() ? "animate-spin" : "")}/> Sync online peers
              </Button>
              <Button variant="outline" size="sm" disabled={syncBusy() || !sync().enabled} onClick={() => { void syncStorageNow(true); }}>
                Sync all trusted
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("volumes")}>
                <HardDrive class="size-3.5"/>Volumes
              </Button>
            </div>
          </div>

          {/* Android auto-updater */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Download class="size-3.5 text-emerald-400"/>
              Auto-updater
              <Badge variant="outline" class={upInfo().native ? "border-emerald-500/30 bg-emerald-500/10 text-[10px] text-emerald-300" : "text-[10px]"}>
                {upInfo().native ? ("Android " + upInfo().versionName + " · code " + upInfo().versionCode) : ("browser " + APP_VERSION)}
              </Badge>
              <HelpPopover title="Auto-updater" label="About the auto-updater" class="ml-auto" width="w-[min(370px,calc(100vw-24px))]">
                <p>Point this at a JSON manifest served over HTTPS, for example <span class="font-mono text-foreground/80">{'{ "versionCode": 2, "versionName": "2.1.1", "apkUrl": "https://…/lenslite.apk", "sha256": "…", "notes": "…" }'}</span>. On Android, Vision checks at launch (if enabled), downloads the APK, verifies SHA-256 and opens the system installer — no manual file copying.</p>
              </HelpPopover>
            </div>
            <div class="space-y-3">
              <TextField value={manifestDraft()} onChange={setManifestDraft} class="gap-1">
                <TextFieldLabel class="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">Update manifest URL</TextFieldLabel>
                <TextFieldInput class="h-8 bg-background/60 font-mono text-[11px]" placeholder="https://sylchi.github.io/lenslite/updates/android.json" aria-label="Update manifest URL"/>
              </TextField>
              <div class="flex flex-wrap items-center gap-4">
                <label class="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                  <Switch checked={updater().autoCheck} onChange={(checked) => { void saveUpdaterConfig({ autoCheck: !!checked }).catch((e) => toast(String(e?.message || e), "err")); }}>
                    <SwitchControl><SwitchThumb/></SwitchControl>
                  </Switch>
                  Check automatically at launch
                </label>
                <label class="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                  Interval
                  <input type="number" min="1" max="168" class="h-7 w-16 rounded-md border border-border bg-background/60 px-2 font-mono text-[11px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50" value={updater().checkIntervalHours} aria-label="Update check interval hours" onChange={(e) => { const n = Math.max(1, Math.min(168, parseInt(e.currentTarget.value, 10) || 12)); void saveUpdaterConfig({ checkIntervalHours: n }).catch((err) => toast(String(err?.message || err), "err")); }}/>
                  hours
                </label>
              </div>
              <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2 text-[10.5px] text-muted-foreground">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span class={"size-1.5 rounded-full " + (upStatus().phase === "error" ? "bg-red-400" : upStatus().available ? "bg-amber-400" : upStatus().phase === "current" ? "bg-emerald-400" : "bg-zinc-500")}/>
                  <span class="text-foreground/85">
                    {upStatus().message || upStatus().error || updater().lastResult || "Not checked yet"}
                  </span>
                  <Show when={upStatus().checkedAt || updater().lastCheckedAt}>
                    <span class="ml-auto">checked <TimeAgo ts={upStatus().checkedAt || updater().lastCheckedAt}/></span>
                  </Show>
                </div>
                <Show when={upStatus().update}>
                  {(up) => (
                    <div class="mt-2 space-y-1 border-t border-border/60 pt-2">
                      <div class="font-mono text-[10.5px] text-foreground/85">
                        v{up().versionName || up().versionCode}{up().versionCode ? " · code " + up().versionCode : ""}{up().size ? " · " + bytes(up().size) : ""}
                      </div>
                      <Show when={up().notes}><div class="max-h-24 overflow-y-auto whitespace-pre-wrap text-[10.5px] leading-relaxed">{up().notes}</div></Show>
                    </div>
                  )}
                </Show>
              </div>
              <div class="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" disabled={upStatus().checking} onClick={() => { void checkUpdatesNow(); }}>
                  <RefreshCw class={"size-3.5 " + (upStatus().checking ? "animate-spin" : "")}/>{upStatus().checking ? "Checking…" : "Save & check"}
                </Button>
                <Show when={upStatus().available && upStatus().update}>
                  <Button size="sm" disabled={upStatus().installing} onClick={() => { void installUpdate(); }}>
                    <Download class="size-3.5"/>{upStatus().installing ? "Downloading…" : (upInfo().native ? "Download & install" : "Download APK")}
                  </Button>
                </Show>
                <Show when={!upInfo().native}>
                  <span class="self-center text-[10px] text-muted-foreground">Install flow is native on Android; browsers download the APK link.</span>
                </Show>
              </div>
            </div>
          </div>

          {/* Cluster state */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Download class="size-3.5 text-emerald-400"/>
              Cluster state
              <HelpPopover title="Cluster state" label="About cluster state" class="ml-auto" width="w-[min(380px,calc(100vw-24px))]">
                <p>Desired state, terminal layout, volume file snapshots and the terminal filesystem live in IndexedDB (<span class="font-mono text-foreground/80">lenslite</span>); live files are written into the runtime on boot. Export bundles everything into one JSON file; import replaces the local cluster and reloads.</p>
              </HelpPopover>
            </div>
            <div class="grid grid-cols-2 gap-x-6 sm:grid-cols-3">
              <For each={[
            ["Deployments", S.deployments.length],
            ["Services", S.services.length],
            ["Pods", S.pods.length],
            ["Nodes", S.nodes.length],
            ["Volumes", S.volumes.length],
            ["StorageClasses", S.storageClasses.length],
            ["Events", S.events.length],
            ["Volume files", volCount() + " · " + bytes(volBytesTotal())],
            ["Terminal files", vfsCount()],
            ["State size", bytes(snapshotBytes())],
        ]}>
                {([k, v]) => (<div class={STORE_ROW}>
                    <span class="text-muted-foreground">{k}</span>
                    <span class="font-mono text-[11px] text-foreground/85">{v}</span>
                  </div>)}
              </For>
            </div>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => { void doExport(); }}>
                <Download class="size-3.5"/>Export JSON
              </Button>
              <Button variant="outline" size="sm" disabled={importing()} onClick={pickImport}>
                <Upload class="size-3.5"/>{importing() ? "Importing…" : "Import"}
              </Button>
              <Button variant="destructive" size="sm" onClick={askReset}>
                <Trash2 class="size-3.5"/>Reset cluster
              </Button>
              <input ref={fileInput} type="file" accept=".json,application/json" class="hidden" onChange={onImportFile}/>
            </div>
          </div>
        </div>

        <div class="min-w-0 space-y-4">
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Info class="size-3.5 text-muted-foreground"/>
              About
              <HelpPopover title="About Vision" label="About Vision" class="ml-auto" width="w-[min(340px,calc(100vw-24px))]">
                <p>Vision is served from a static host over HTTPS with COOP + COEP headers (the included <span class="font-mono text-foreground/80">_headers</span> file where supported, and the service worker on GitHub Pages). Cluster compute, API, Git, registry and push clients run in the browser; there is no Worker or backend bridge.</p>
              </HelpPopover>
            </div>
            <div class="mt-3 space-y-1 font-mono text-[10.5px] text-muted-foreground/80">
              <div>lenslite 2.1.0</div>
              <div>solid-js 1.9 · kobalte · shadcn-solid</div>
              <div>tailwind css v4</div>
              <div>xterm.js 5.5 · webgl renderer</div>
              <div>cluster runtime · browser Web Workers + WASI Preview 1 pods</div>
              <div>kube-core (browser kubectl + shell host)</div>
              <div>Studio compilers · msr · zjc · wabt · asc</div>
              <div>CAS packages · BLAKE3 over Tor mesh</div>
              <div>indexedDB persistence</div>
            </div>
          </div>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Zap class="size-3.5 text-amber-400"/>
              Starter stack
              <HelpPopover title="Starter stack" label="About the starter stack" class="ml-auto" width="w-[min(330px,calc(100vw-24px))]">
                <p>Adds the sample workloads (<span class="font-mono text-foreground/80">web</span>, <span class="font-mono text-foreground/80">api</span>, <span class="font-mono text-foreground/80">web-content</span> volume and a Service) to the current cluster.</p>
              </HelpPopover>
            </div>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={askSeedAgain}>
                <RefreshCw class="size-3.5"/>Deploy sample stack
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("nodes")}>
                <Server class="size-3.5"/>Nodes
              </Button>
            </div>
          </div>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <TerminalIcon class="size-3.5 text-muted-foreground"/>
              Shortcuts
            </div>
            <div class="space-y-1.5 text-[11.5px] text-muted-foreground">
              <div class="flex items-center justify-between"><span>Command palette</span><Kbd>Ctrl K</Kbd></div>
              <div class="flex items-center justify-between"><span>Quick search</span><Kbd>/</Kbd></div>
              <div class="flex items-center justify-between"><span>Reconcile now</span><Kbd>R</Kbd></div>
              <div class="flex items-center justify-between"><span>Close dialog / preview</span><Kbd>Esc</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal complete</span><Kbd>Tab</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal history</span><Kbd>↑ ↓</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal clear screen</span><Kbd>Ctrl+L</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal copy / paste</span><Kbd>Ctrl+Shift+C V</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal minimize / restore</span><Kbd>Ctrl+J</Kbd></div>
              <div class="flex items-center justify-between"><span>Terminal zoom</span><Kbd>Ctrl + wheel</Kbd></div>
            </div>
          </div>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Database class="size-3.5 text-blue-400"/>
              Where files live
              <HelpPopover title="Where files live" label="About the filesystem" class="ml-auto" width="w-[min(340px,calc(100vw-24px))]">
                <p>Writes from the volume browser, the editor, the terminal and Node.js scripts all hit the same IndexedDB store, so files survive reloads and are visible everywhere.</p>
              </HelpPopover>
            </div>
            <div class="space-y-2">
              <div>
                <SectionTitle>Terminal filesystem</SectionTitle>
                <div class="relative">
                  <pre class="mt-1 overflow-x-auto rounded border border-border bg-background/60 p-2 pr-9 font-mono text-[10.5px] text-muted-foreground">/work                     scratch scripts (seeded manifests) + pod runtime dirs
/volumes/&lt;ns&gt;/&lt;claim&gt;      mounted PersistentVolumeClaims
/volumes/default/web-content/index.html</pre>
                  <CopyButton text={"/work                     scratch scripts (seeded manifests) + pod runtime dirs\n/volumes/<ns>/<claim>      mounted PersistentVolumeClaims\n/volumes/default/web-content/index.html"} label="Copy filesystem map" class="absolute top-1.5 right-1"/>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>);
}
