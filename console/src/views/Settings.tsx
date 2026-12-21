import { For, Show, createSignal } from "solid-js";
import { S, serialize, volFilesSnapshot, vfsSnapshot } from "@/lib/store";
import { exportBundle, importBundle, resetAllData } from "@/lib/mutations";
import { getRuntime } from "@/lib/runtime";
import { confirmAction, go } from "@/lib/ui";
import { downloadFile, bytes, ago } from "@/lib/core";
import { toast } from "@/lib/toast";
import { PageHeader, Kbd, SectionTitle, TimeAgo, HelpPopover, CopyButton } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Cpu, MemoryStick, HardDrive, Zap, Globe, Download, Upload, Trash2, Info, Terminal as TerminalIcon, Database,
  RotateCw, Server, ShieldCheck, Layers, Activity, Box, Gauge, RefreshCw,
} from "lucide-solid";

const STORE_ROW = "flex items-start justify-between gap-3 border-t border-border/60 py-2 text-[11.5px] first:border-0";

export function SettingsView() {
  const [importing, setImporting] = createSignal(false);
  let fileInput: HTMLInputElement | undefined;

  const host = () => S.host || {};
  const rt = () => getRuntime();
  const snapshotBytes = () => new Blob([JSON.stringify(serialize())]).size;
  const volCount = () => volFilesSnapshot().length;
  const volBytesTotal = () => volFilesSnapshot().reduce((a: number, f: any) => a + new Blob([f.content || ""]).size, 0);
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

  async function onImportFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await importBundle(parsed);
      toast("Cluster imported — reloading", "ok");
      setTimeout(() => location.reload(), 450);
    } catch (err: any) {
      toast("Import failed: " + (err && err.message ? err.message : String(err)), "err");
    } finally {
      setImporting(false);
    }
  }

  function askReset() {
    confirmAction({
      title: "Reset cluster",
      sub: "This cannot be undone",
      body: (
        <>
          Deletes every deployment, service, pod, volume, node, StorageClass, event and terminal file stored in this
          browser (IndexedDB <span class="font-mono text-foreground">lenslite</span>), then reloads with a fresh
          cluster seeded from your host hardware.
        </>
      ),
      confirmLabel: "Reset everything",
      onConfirm: async () => {
        try {
          await resetAllData();
        } catch {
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

  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Settings"
        sub="Runtime, host hardware and local cluster state."
        actions={
          <Button variant="outline" size="sm" onClick={() => { void doExport(); }}>
            <Download class="size-3.5" />Export JSON
          </Button>
        }
      />

      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          {/* Runtime */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Cpu class="size-3.5 text-blue-400" />
              Runtime
              <Badge variant="outline" class="h-5 gap-1.5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                WebContainer VM
              </Badge>
              <HelpPopover title="Runtime" label="About the runtime" class="ml-auto" width="w-[min(380px,calc(100vw-24px))]">
                <p>Every pod, the service mesh, the <span class="font-mono text-foreground/80">kube-core</span> kubectl + shell and custom images are <span class="text-foreground/85">real Node.js processes</span> running inside a WebContainer VM in this tab. The console talks to them over the mesh and the VM filesystem. Only the static HTML is hosted — no worker or server code runs your cluster.</p>
              </HelpPopover>
            </div>
            <div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Mode</span>
                <span class="font-mono text-[11px] text-emerald-300">webcontainer · real Node.js processes</span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Cross-origin isolation</span>
                <span class="font-mono text-[11px] text-foreground/85">
                  {typeof window !== "undefined" && window.crossOriginIsolated ? "COOP + COEP active · SharedArrayBuffer ready" : "missing headers — WebContainer cannot boot"}
                </span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Terminal renderer</span>
                <span class="font-mono text-[11px] text-foreground/85">xterm.js · WebGL canvas · node /mesh/shell.js</span>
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
                  <Show when={S.reconcile.last}> · <TimeAgo ts={S.reconcile.last} /></Show>
                </span>
              </div>
              <div class={STORE_ROW}>
                <span class="text-muted-foreground">Cluster state</span>
                <span class="font-mono text-[11px] text-foreground/85">Desired state in IndexedDB · live files in the WebContainer FS</span>
              </div>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => go("terminal")}>
                <TerminalIcon class="size-3.5" />Open terminal
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("network")}>
                <Activity class="size-3.5" />Service mesh
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("events")}>
                <Layers class="size-3.5" />Event stream
              </Button>
            </div>
          </div>

          {/* Host hardware */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Gauge class="size-3.5 text-emerald-400" />
              Host hardware
              <span class="font-mono text-[10.5px] font-normal text-muted-foreground">detected from this browser</span>
              <HelpPopover title="Host hardware" label="About host hardware" class="ml-auto" width="w-[min(340px,calc(100vw-24px))]">
                <p>The default node <span class="font-mono text-foreground/80">lens-control-1</span> is sized from these capabilities and the scheduler places pods against CPU, memory, GPU and pod capacity.</p>
              </HelpPopover>
            </div>
            <div class="grid gap-x-6 sm:grid-cols-2">
              <div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Cpu class="size-3 text-blue-400" />CPU threads</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().cores ?? "—"} vCPU</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><MemoryStick class="size-3 text-emerald-400" />Device memory</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().memGb ?? "—"} GiB</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><HardDrive class="size-3 text-amber-400" />Storage quota</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().storageGb ?? "—"} GiB</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Database class="size-3 text-violet-400" />Storage used</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {bytes(host().usage || 0)} / {bytes(host().quota || 0)}
                  </span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><ShieldCheck class="size-3 text-sky-400" />Platform</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {host().os || "linux"} / {host().arch || "amd64"} · {host().platform || "—"}
                  </span>
                </div>
              </div>
              <div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Zap class="size-3 text-violet-400" />GPU / WebGL renderer</span>
                  <span class="max-w-[240px] truncate font-mono text-[11px] text-foreground/85" title={host().gpu || ""}>{host().gpu || "—"}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Globe class="size-3 text-blue-400" />Languages</span>
                  <span class="max-w-[240px] truncate font-mono text-[11px] text-foreground/85" title={host().languages || ""}>{host().languages || "—"}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Box class="size-3 text-muted-foreground" />Touch points</span>
                  <span class="font-mono text-[11px] text-foreground/85">{host().touch ?? 0}</span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><Server class="size-3 text-muted-foreground" />Cluster capacity</span>
                  <span class="font-mono text-[11px] text-foreground/85">
                    {S.nodes.length} nodes · {S.nodes.reduce((a: number, n: any) => a + (n.capacity?.cpu || 0) * 1000, 0) / 1000} CPU
                  </span>
                </div>
                <div class={STORE_ROW}>
                  <span class="flex items-center gap-1.5 text-muted-foreground"><RotateCw class="size-3 text-muted-foreground" />Resizable</span>
                  <span class="font-mono text-[11px] text-foreground/85">add / remove nodes any time</span>
                </div>
              </div>
            </div>
            <div class="relative mt-3 rounded-md border border-border bg-background/50 py-2 pr-9 pl-2.5 font-mono text-[10px] leading-relaxed break-all text-muted-foreground">
              {host().ua || navigator.userAgent}
              <CopyButton text={host().ua || navigator.userAgent} label="Copy user agent" class="absolute top-1 right-1" />
            </div>
          </div>

          {/* Cluster state */}
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Download class="size-3.5 text-emerald-400" />
              Cluster state
              <HelpPopover title="Cluster state" label="About cluster state" class="ml-auto" width="w-[min(380px,calc(100vw-24px))]">
                <p>Desired state, terminal layout, volume file snapshots and the terminal filesystem live in IndexedDB (<span class="font-mono text-foreground/80">lenslite</span>); live files are written into the WebContainer VM on boot. Export bundles everything into one JSON file; import replaces the local cluster and reloads.</p>
              </HelpPopover>
            </div>
            <div class="grid grid-cols-2 gap-x-6 sm:grid-cols-3">
              <For
                each={[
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
                ] as [string, any][]}
              >
                {([k, v]) => (
                  <div class={STORE_ROW}>
                    <span class="text-muted-foreground">{k}</span>
                    <span class="font-mono text-[11px] text-foreground/85">{v}</span>
                  </div>
                )}
              </For>
            </div>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => { void doExport(); }}>
                <Download class="size-3.5" />Export JSON
              </Button>
              <Button variant="outline" size="sm" disabled={importing()} onClick={pickImport}>
                <Upload class="size-3.5" />{importing() ? "Importing…" : "Import"}
              </Button>
              <Button variant="destructive" size="sm" onClick={askReset}>
                <Trash2 class="size-3.5" />Reset cluster
              </Button>
              <input ref={fileInput} type="file" accept=".json,application/json" class="hidden" onChange={onImportFile} />
            </div>
          </div>
        </div>

        <div class="min-w-0 space-y-4">
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Info class="size-3.5 text-muted-foreground" />
              About
              <HelpPopover title="About LensLite" label="About LensLite" class="ml-auto" width="w-[min(340px,calc(100vw-24px))]">
                <p>LensLite is a single static HTML file served over HTTPS with COOP + COEP headers (the included <span class="font-mono text-foreground/80">_headers</span> file covers Cloudflare Workers/Pages and any host that reads it). All cluster compute runs in the browser — the host only serves this file.</p>
              </HelpPopover>
            </div>
            <div class="mt-3 space-y-1 font-mono text-[10.5px] text-muted-foreground/80">
              <div>lenslite 2.1.0</div>
              <div>solid-js 1.9 · kobalte · shadcn-solid</div>
              <div>tailwind css v4 · inlined</div>
              <div>xterm.js 5.5 · webgl renderer</div>
              <div>@webcontainer/api 1.6 · real Node.js pods</div>
              <div>kube-core (kubectl + shell node process)</div>
              <div>indexedDB persistence</div>
            </div>
          </div>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <Zap class="size-3.5 text-amber-400" />
              Starter stack
              <HelpPopover title="Starter stack" label="About the starter stack" class="ml-auto" width="w-[min(330px,calc(100vw-24px))]">
                <p>Adds the sample workloads (<span class="font-mono text-foreground/80">web</span>, <span class="font-mono text-foreground/80">api</span>, <span class="font-mono text-foreground/80">web-content</span> volume and a Service) to the current cluster.</p>
              </HelpPopover>
            </div>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={askSeedAgain}>
                <RefreshCw class="size-3.5" />Deploy sample stack
              </Button>
              <Button variant="outline" size="sm" onClick={() => go("nodes")}>
                <Server class="size-3.5" />Nodes
              </Button>
            </div>
          </div>

          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              <TerminalIcon class="size-3.5 text-muted-foreground" />
              Shortcuts
            </div>
            <div class="space-y-1.5 text-[11.5px] text-muted-foreground">
              <div class="flex items-center justify-between"><span>Focus search</span><Kbd>/</Kbd></div>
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
              <Database class="size-3.5 text-blue-400" />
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
                  <CopyButton text={"/work                     scratch scripts (seeded manifests) + pod runtime dirs\n/volumes/<ns>/<claim>      mounted PersistentVolumeClaims\n/volumes/default/web-content/index.html"} label="Copy filesystem map" class="absolute top-1.5 right-1" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
