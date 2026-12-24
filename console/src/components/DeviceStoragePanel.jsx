import { For, Show, createSignal, onMount } from "solid-js";
import {
    deviceStorageInfo,
    activeDeviceStorageRoot,
    refreshDeviceStorage,
    chooseDeviceStorageRoot,
    forgetDeviceStorageRoot,
    setActiveDeviceStorageRoot,
    requestPersistentBrowserStorage,
    selfTestDeviceStorage,
} from "@/lib/device-storage";
import { confirmAction } from "@/lib/ui";
import { toast } from "@/lib/toast";
import { HelpPopover, Chip } from "@/components/common";
import { Button } from "@/components/ui/button";
import { HardDrive, FolderOpen, Smartphone, Database, RefreshCw, Plus, Trash2, Check, AlertTriangle, Activity } from "lucide-solid";

function formatBytes(n) {
    const value = Math.max(0, Number(n) || 0);
    if (value < 1024)
        return Math.floor(value) + " B";
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index++;
    }
    return (size >= 10 ? size.toFixed(0) : size.toFixed(1)) + " " + units[index];
}

function kindLabel(kind) {
    switch (kind) {
        case "android-app": return "App vault";
        case "android-saf": return "SAF folder";
        case "browser-opfs": return "OPFS";
        case "browser-idb": return "IndexedDB";
        default: return kind || "Storage";
    }
}

function RootGlyph(props) {
    return (<Show when={props.kind === "android-app"} fallback={<Show when={props.kind === "android-saf"} fallback={<Database class={props.class}/>}><FolderOpen class={props.class}/></Show>}>
      <Smartphone class={props.class}/>
    </Show>);
}

export function DeviceStoragePanel(props = {}) {
    const info = () => deviceStorageInfo();
    const activeRoot = () => activeDeviceStorageRoot();
    const [action, setAction] = createSignal("");
    const busy = () => !!action() || info().loading;

    async function run(name, fn) {
        if (busy())
            return;
        setAction(name);
        try {
            await fn();
        }
        finally {
            setAction("");
        }
    }

    async function refresh(showToast = false) {
        return await run("refresh", async () => {
            const res = await refreshDeviceStorage();
            if (res.error) {
                toast(res.error, "err");
                return;
            }
            if (props.onChanged)
                props.onChanged();
            if (showToast)
                toast("Storage status refreshed", "ok");
        });
    }

    onMount(() => { void refresh(false); });

    async function chooseFolder() {
        return await run("choose", async () => {
            const res = await chooseDeviceStorageRoot();
            if (res.ok) {
                toast("Storage folder ready: " + (res.root?.label || res.rootId), "ok");
                if (props.onChanged)
                    props.onChanged();
            }
            else if (!res.cancelled) {
                toast(res.error || "Folder selection failed", "err");
            }
        });
    }

    function activate(root) {
        if (!root.available) {
            toast(root.error || "Re-authorize this folder before using it", "warn");
            return;
        }
        const selected = setActiveDeviceStorageRoot(root.id);
        if (selected) {
            toast("Active storage: " + selected.label, "ok");
            if (props.onChanged)
                props.onChanged();
        }
    }

    function askForget(root) {
        confirmAction({
            title: "Forget storage folder",
            sub: root.label || root.id,
            body: (<>
          Releases Vision's persisted access to this Android folder. Files already inside
          <span class="font-mono text-foreground"> {info().vaultDirName}</span> stay on the device, but Vision can no longer read or write them until the folder is chosen again.
        </>),
            confirmLabel: "Forget folder",
            onConfirm: async () => {
                const res = await forgetDeviceStorageRoot(root.id);
                if (res.ok) {
                    toast("Folder access released", "ok");
                    if (props.onChanged)
                        props.onChanged();
                }
                else {
                    toast(res.error || "Could not forget storage folder", "err");
                }
            },
        });
    }

    async function testStorage() {
        return await run("test", async () => {
            const res = await selfTestDeviceStorage();
            if (res.ok) {
                toast("Storage self-test passed (" + formatBytes(res.bytes) + " round-trip in " + res.durationMs + " ms)", "ok");
                await refreshDeviceStorage();
                if (props.onChanged)
                    props.onChanged();
            }
            else {
                toast(res.error || "Storage self-test failed", "err");
            }
        });
    }

    async function makePersistent() {
        return await run("persist", async () => {
            const res = await requestPersistentBrowserStorage();
            if (!res.ok) {
                toast(res.error || "Could not request persistent storage", "err");
                return;
            }
            toast(res.persisted ? "Persistent browser storage granted" : "Browser did not grant persistent storage yet", res.persisted ? "ok" : "warn");
            if (props.onChanged)
                props.onChanged();
        });
    }

    return (<div class="rounded-xl border border-border bg-card p-3.5">
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex items-center gap-2 text-[12px] font-medium text-foreground">
          <HardDrive class="size-3.5 text-blue-400"/>
          Device storage backends
        </div>
        <Chip class={info().native ? "border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-300" : "text-[10px]"}>
          {info().native ? "Android bridge" : info().backend === "opfs" ? "OPFS" : "IndexedDB fallback"}
        </Chip>
        <Show when={info().native && info().roots.length}>
          <Chip class="text-[10px]">{info().roots.length} root{info().roots.length === 1 ? "" : "s"}</Chip>
        </Show>
        <HelpPopover title="Device storage backends" label="About device storage" class="ml-auto" width="w-[min(380px,calc(100vw-24px))]">
          <p>On Android, Vision can use its private app vault or a folder you grant through the system file picker. Only the app-owned <span class="font-mono text-foreground/80">{info().vaultDirName || "vision-vault"}</span> subfolder is exposed, and reads/writes travel through the native bridge in chunks. Browsers use origin-private OPFS when available, falling back to IndexedDB. This storage layer is ready for encrypted shared-storage shards; sharing itself is not enabled yet.</p>
        </HelpPopover>
        <span class="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" disabled={busy()} onClick={() => { void refresh(true); }}>
            <RefreshCw class={"size-3 " + (action() === "refresh" || info().loading ? "animate-spin" : "")}/> Refresh
          </Button>
          <Show when={info().native}>
            <Button size="sm" class="h-7 px-2 text-[10.5px]" disabled={busy()} onClick={() => { void chooseFolder(); }}>
              <Plus class="size-3"/> Choose folder
            </Button>
          </Show>
        </span>
      </div>

      <Show when={info().error}>
        <div class="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[10.5px] text-amber-200" role="alert">
          <AlertTriangle class="mt-0.5 size-3.5 shrink-0"/>
          <span class="min-w-0 break-words">{info().error}</span>
        </div>
      </Show>

      <Show when={!info().loaded && info().loading}>
        <div class="mt-3 text-[11px] text-muted-foreground">Reading storage backends…</div>
      </Show>

      <Show when={info().loaded && !info().roots.length}>
        <div class="mt-3 rounded-lg border border-border/70 bg-background/40 px-3 py-2.5 text-[11px] text-muted-foreground">
          No storage roots reported. Refresh to try again.
        </div>
      </Show>

      <Show when={info().roots.length}>
        <div class="mt-3 grid gap-2 sm:grid-cols-2">
          <For each={info().roots}>
            {(root) => {
            const active = () => info().activeRootId === root.id;
            return (<div class={"rounded-lg border p-2.5 transition " + (active() ? "border-blue-500/40 bg-blue-500/5" : "border-border/70 bg-background/40")}>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class={"grid size-6 shrink-0 place-items-center rounded-md border " + (active() ? "border-blue-500/30 bg-blue-500/10 text-blue-300" : "border-border bg-background text-muted-foreground")}>
                    <RootGlyph kind={root.kind} class="size-3.5"/>
                  </span>
                  <span class="min-w-0 flex-1 truncate text-[11.5px] font-medium text-foreground" title={root.label}>{root.label}</span>
                  <Chip class="text-[9.5px]">{kindLabel(root.kind)}</Chip>
                  <Show when={active()}>
                    <Chip class="border-emerald-500/25 bg-emerald-500/10 text-[9.5px] text-emerald-300"><Check class="mr-0.5 inline size-2.5"/>Active</Chip>
                  </Show>
                </div>
                <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                  <span>{formatBytes(root.vaultBytes ?? root.usedBytes)} in vault</span>
                  <span>{root.totalBytes > 0 ? formatBytes(root.freeBytes) + " free of " + formatBytes(root.totalBytes) : "quota unavailable"}</span>
                  <Show when={root.backend === "browser"}>
                    <span>{root.persisted ? "persistent" : "best effort"}</span>
                  </Show>
                </div>
                <Show when={root.revoked || !root.available}>
                  <div class="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-200">
                    <AlertTriangle class="mt-0.5 size-3 shrink-0"/>
                    <span class="min-w-0 break-words">{root.error || "Folder access is unavailable — choose the folder again"}</span>
                  </div>
                </Show>
                <div class="mt-2 flex flex-wrap items-center gap-1.5">
                  <Show when={!active() && root.available}>
                    <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" disabled={busy()} onClick={() => activate(root)}>Use this root</Button>
                  </Show>
                  <Show when={root.revoked && info().native}>
                    <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" disabled={busy()} onClick={() => { void chooseFolder(); }}>
                      <FolderOpen class="size-3"/> Choose again
                    </Button>
                  </Show>
                  <Show when={root.kind === "android-saf"}>
                    <Button variant="ghost" size="sm" class="h-6 px-2 text-[10.5px] text-muted-foreground hover:text-red-300" disabled={busy()} title="Forget folder" aria-label={"Forget storage folder " + root.label} onClick={() => askForget(root)}>
                      <Trash2 class="size-3"/> Forget
                    </Button>
                  </Show>
                </div>
              </div>);
        }}
          </For>
        </div>
      </Show>

      <div class="mt-2.5 flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" disabled={busy() || !activeRoot()?.available} onClick={() => { void testStorage(); }}>
          <Activity class={"size-3 " + (action() === "test" ? "animate-pulse" : "")}/> Test storage
        </Button>
        <Show when={!info().native && !info().persisted}>
          <Button variant="outline" size="sm" class="h-7 px-2 text-[10.5px]" disabled={busy()} onClick={() => { void makePersistent(); }}>
            Make persistent
          </Button>
        </Show>
        <span class="min-w-0 flex-1 text-[10px] text-muted-foreground">
          Vault folder: <span class="font-mono text-foreground/75">{info().vaultDirName || "vision-vault"}/</span>
          <Show when={info().native}> · SAF access persists across app restarts</Show>
          <Show when={info().native && activeRoot()?.totalBytes > 0}> · {formatBytes(activeRoot()?.freeBytes || 0)} free on device</Show>
        </span>
      </div>
    </div>);
}
