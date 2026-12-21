import { For, Show, createSignal, createEffect, createMemo, on } from "solid-js";
import {
  S, visibleVolumes, volumeById, volList, volGet, volWrite, volRemove, volBytes, volEntries, volRev, usedByDeployment, storageClassById, nodeCapacity, normalizeVolPath,
} from "@/lib/store";
import { deleteVolume, createVolume, deleteStorageClass, volumeManifest, storageClassManifest, toYaml, applyYaml } from "@/lib/mutations";
import { confirmAction, go, openModal, openVolume, openDeployment, openPreview, openTab } from "@/lib/ui";
import { ago, bytes, fullStamp, copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import {
  PageHeader, CardBox, EmptyState, Chip, IconBadge, Kv, CopyChip, CopyButton, StatusPill, inputCls, SectionTitle, TimeAgo, HelpPopover,
} from "@/components/common";
import { createTableController, TableToolbar, TableFooter, SortTh } from "@/components/table-tools";
import { Button } from "@/components/ui/button";
import {
  Database, HardDrive, Plus, Trash2, ArrowLeft, Folder, FolderOpen, FileText, Save, X, Upload, Download, RotateCw, ChevronRight, Eye, Pencil, FilePlus2, Info, Layers, Clock, Lock, Box, Server, Check, AlertTriangle, Copy,
} from "lucide-solid";

function humanSize(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KiB";
  return (n / 1048576).toFixed(1) + " MiB";
}

/* ---------------- Volumes list ---------------- */
export function VolumesView() {
  void volRev();
  const vols = () => visibleVolumes();
  const totalBytes = () => S.volumes.reduce((a, v) => a + volBytes(v.ns, v.name), 0);
  const table = createTableController({
    rows: () => vols(),
    columns: [
      { key: "name", text: (v: any) => v.name + " " + v.ns + " " + v.volumeName, sortBy: (v: any) => v.name },
      { key: "status", text: (v: any) => v.status || "Bound", sortBy: (v: any) => v.status || "Bound" },
      { key: "capacity", text: (v: any) => v.capacity, sortBy: (v: any) => parseCapacity(v.capacity) },
      { key: "storageClass", text: (v: any) => v.storageClass, sortBy: (v: any) => v.storageClass },
      { key: "modes", text: (v: any) => (v.accessModes || ["ReadWriteOnce"]).join(" "), sortBy: (v: any) => (v.accessModes || ["ReadWriteOnce"]).join(" ") },
      { key: "usedBy", text: (v: any) => usedByDeployment(v).map((d: any) => d.name).join(" "), sortBy: (v: any) => usedByDeployment(v).length },
      { key: "files", text: (v: any) => String(volEntries(v.ns, v.name).length), sortBy: (v: any) => volEntries(v.ns, v.name).length },
      { key: "age", text: (v: any) => ago(v.createdAt), sortBy: (v: any) => v.createdAt || 0 },
    ],
    pageSize: 10,
  });
  function askDelete(id: string) {
    const v = volumeById(id);
    if (!v) return;
    const users = usedByDeployment(v);
    confirmAction({
      title: "Delete PersistentVolumeClaim", sub: v.ns + "/" + v.name,
      body: (
        <>
          Deletes the claim, releases its PersistentVolume <span class="font-mono text-foreground">{v.volumeName}</span>, and removes every file stored in IndexedDB ({volEntries(v.ns, v.name).length} files, {humanSize(volBytes(v.ns, v.name))}).
          <Show when={users.length}> <span class="text-amber-300">Mounted by {users.map((d: any) => d.name).join(", ")} — pods keep running but lose the mount.</span></Show>
        </>
      ),
      confirmLabel: "Delete claim",
      onConfirm: () => deleteVolume(id),
    });
  }
  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Volumes"
        sub={<>PersistentVolumeClaims bound to IndexedDB-backed PersistentVolumes · {S.volumes.length} claim{S.volumes.length === 1 ? "" : "s"} · {humanSize(totalBytes())} stored</>}
        actions={
          <>
            <HelpPopover title="Volumes" label="About volumes" width="w-[min(380px,calc(100vw-24px))]">
              <p>Volume files live in IndexedDB (<span class="font-mono text-foreground/80">volumeFiles</span>) and survive reloads. Pods mount them by claim name; the terminal sees them at <span class="font-mono text-foreground/80">/volumes/&lt;namespace&gt;/&lt;claim&gt;/</span>.</p>
            </HelpPopover>
            <Button size="sm" onClick={() => openModal("volume")}><Plus class="size-3.5" />New claim</Button>
          </>
        }
      />
      <Show
        when={vols().length}
        fallback={
          <EmptyState icon={Database} title={"No volumes in " + S.ns} body="Create a PersistentVolumeClaim, mount it in a deployment, and its files become visible to pods and the terminal under /volumes/<ns>/<claim>/.">
            <Button size="sm" onClick={() => openModal("volume")}><Plus class="size-3.5" />Create claim</Button>
          </EmptyState>
        }
      >
        <CardBox>
          <TableToolbar table={table} placeholder="Filter volumes…" />
          <div class="overflow-x-auto">
            <table class="w-full min-w-[1060px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <SortTh table={table} col="name" class="px-4 py-2.5 font-medium">Name</SortTh>
                  <SortTh table={table} col="status" class="px-3 py-2.5 font-medium">Status</SortTh>
                  <SortTh table={table} col="capacity" class="px-3 py-2.5 font-medium">Capacity</SortTh>
                  <SortTh table={table} col="storageClass" class="px-3 py-2.5 font-medium">StorageClass</SortTh>
                  <SortTh table={table} col="modes" class="px-3 py-2.5 font-medium">Access modes</SortTh>
                  <SortTh table={table} col="usedBy" class="px-3 py-2.5 font-medium">Used by</SortTh>
                  <SortTh table={table} col="files" class="px-3 py-2.5 font-medium">Files</SortTh>
                  <SortTh table={table} col="age" class="px-3 py-2.5 font-medium">Age</SortTh>
                  <th class="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <Show when={table.pageRows().length} fallback={<tr><td colspan={9} class="px-4 py-10 text-center text-[12px] text-muted-foreground">No volumes match “{table.query()}”.</td></tr>}>
                <For each={table.pageRows()}>
                  {(v) => {
                    const users = () => usedByDeployment(v);
                    return (
                      <tr class="cursor-pointer border-b border-border/60 last:border-0 hover:bg-secondary/30" onClick={() => openVolume(v.id)}>
                        <td class="px-4 py-3">
                          <div class="flex items-center gap-2.5">
                            <IconBadge class="size-8 border-blue-500/25 bg-blue-500/10 text-blue-300"><Database class="size-4" /></IconBadge>
                            <div class="min-w-0">
                              <div class="truncate font-medium text-foreground">{v.name}</div>
                              <div class="truncate font-mono text-[10.5px] text-muted-foreground">{v.ns} · {v.volumeName}</div>
                            </div>
                          </div>
                        </td>
                        <td class="px-3 py-3"><StatusPill status="Running" label={v.status || "Bound"} /></td>
                        <td class="px-3 py-3 font-mono text-[11.5px] text-foreground/90">{v.capacity}</td>
                        <td class="px-3 py-3">
                          <button class="text-[11.5px] text-primary hover:underline" onClick={(e) => { e.stopPropagation(); go("storageclasses"); }}>{v.storageClass}</button>
                        </td>
                        <td class="px-3 py-3"><div class="flex flex-wrap gap-1"><For each={v.accessModes || ["ReadWriteOnce"]}>{(m: string) => <Chip class="font-mono text-[10px]">{m}</Chip>}</For></div></td>
                        <td class="px-3 py-3">
                          <div class="flex flex-wrap gap-1">
                            <For each={users()}>
                              {(d) => <button class="text-[11.5px] text-foreground/80 hover:text-primary hover:underline" onClick={(e) => { e.stopPropagation(); openDeployment(d.id); }}>{d.name}</button>}
                            </For>
                            <Show when={!users().length}><span class="text-[11px] text-muted-foreground">—</span></Show>
                          </div>
                        </td>
                        <td class="px-3 py-3 font-mono text-[11px] text-muted-foreground">{volEntries(v.ns, v.name).length} · {humanSize(volBytes(v.ns, v.name))}</td>
                        <td class="px-3 py-3 text-[11.5px] text-muted-foreground"><TimeAgo ts={v.createdAt} /></td>
                        <td class="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                          <div class="flex justify-end gap-1">
                            <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => openVolume(v.id)}><FolderOpen class="size-3" />Browse</Button>
                            <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => askDelete(v.id)}><Trash2 class="size-3" /></Button>
                          </div>
                        </td>
                      </tr>
                    );
                  }}
                </For>
                </Show>
              </tbody>
            </table>
          </div>
          <TableFooter table={table} noun="volumes" />
        </CardBox>
      </Show>
    </div>
  );
}

/* ---------------- Volume detail ---------------- */
export function VolumeDetailView() {
  void volRev();
  const vol = () => volumeById(S.detailId);
  const table = createTableController({
    rows: () => {
      const vv = vol();
      return vv ? volList(vv.ns, vv.name, S.ui.volumeDir || "/") : [];
    },
    columns: [
      { key: "name", text: (e: any) => e.name, sortBy: (e: any) => e.name },
      { key: "type", text: (e: any) => (e.dir ? "directory" : e.name.endsWith(".json") ? "application/json" : e.name.endsWith(".html") ? "text/html" : "text/plain"), sortBy: (e: any) => (e.dir ? 0 : 1) },
      { key: "size", text: (e: any) => (e.dir ? "" : String(e.size || 0)), sortBy: (e: any) => e.size || 0 },
      { key: "modified", text: (e: any) => (e.updatedAt ? ago(e.updatedAt) : ""), sortBy: (e: any) => e.updatedAt || 0 },
    ],
    pageSize: 10,
  });
  createEffect(on(() => S.ui.volumeDir, () => table.setPage(1), { defer: true }));
  return (
    <Show
      when={vol()}
      fallback={
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5">
          <EmptyState icon={AlertTriangle} title="Volume not found" body="It may have been deleted. Head back to the volume list.">
            <Button size="sm" variant="outline" onClick={() => go("volumes")}>Back to volumes</Button>
          </EmptyState>
        </div>
      }
    >
      {(v) => {
        const entries = () => volList(v().ns, v().name, S.ui.volumeDir || "/");
        const users = () => usedByDeployment(v());
        const dir = () => normalizeVolPath(S.ui.volumeDir || "/");
        const crumbs = () => {
          const parts = dir().split("/").filter(Boolean);
          const out: { label: string; path: string }[] = [{ label: v().name, path: "/" }];
          parts.forEach((p, i) => out.push({ label: p, path: "/" + parts.slice(0, i + 1).join("/") }));
          return out;
        };
        const filePath = () => S.ui.volumeFile;
        const draft = () => S.ui.volumeDraft;
        const dirty = () => S.ui.volumeDraft != null && filePath() != null && S.ui.volumeDraft !== (volGet(v().ns, v().name, filePath()!) ?? "");

        createEffect(() => {
          const f = S.ui.volumeFile;
          // When a different file is selected, reset the editor to its stored content.
          // (Tracked via a local marker so typing in the draft does not refetch.)
          if (f !== lastLoaded) {
            lastLoaded = f;
            S.ui.volumeDraft = f ? volGet(v().ns, v().name, f) ?? "" : null;
          }
        });

        function openFile(path: string) {
          S.ui.volumeFile = path;
        }
        function saveFile() {
          const f = filePath();
          if (!f) return;
          volWrite(v().ns, v().name, f, draft() ?? "");
          toast("Saved " + f + " to " + v().name, "ok");
        }
        function deleteFile(path: string, e: MouseEvent) {
          e.stopPropagation();
          volRemove(v().ns, v().name, path);
          if (S.ui.volumeFile === path) { S.ui.volumeFile = null; S.ui.volumeDraft = null; }
          toast("Deleted " + path, "ok");
        }
        function newFile() {
          const base = dir() === "/" ? "" : dir();
          openModal("file", { ns: v().ns, name: v().name, path: base + "/untitled.txt", content: "", isNew: true });
        }
        function upload(files: FileList | null) {
          if (!files) return;
          const base = dir() === "/" ? "" : dir();
          Array.from(files).forEach((file) => {
            file.text().then((text) => {
              volWrite(v().ns, v().name, base + "/" + file.name, text);
              toast("Uploaded " + file.name + " → " + base + "/" + file.name, "ok");
            });
          });
        }
        function askDelete() {
          confirmAction({
            title: "Delete PersistentVolumeClaim", sub: v().ns + "/" + v().name,
            body: <>Deletes the claim and removes all {volEntries(v().ns, v().name).length} stored files ({humanSize(volBytes(v().ns, v().name))}) from IndexedDB.</>,
            confirmLabel: "Delete claim",
            onConfirm: () => deleteVolume(v().id),
          });
        }
        return (
          <div class="mx-auto w-full max-w-[1500px] px-4 py-5 lg:px-6">
            <div class="mb-4">
              <button class="mb-3 flex items-center gap-1 text-[11.5px] text-muted-foreground transition hover:text-foreground" onClick={() => go("volumes")}>
                <ArrowLeft class="size-3.5" />Volumes
              </button>
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="flex min-w-0 items-center gap-3">
                  <IconBadge class="size-10 rounded-lg border-blue-500/25 bg-blue-500/10 text-blue-300"><Database class="size-5" /></IconBadge>
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <h1 class="truncate text-[19px] font-semibold tracking-tight text-foreground">{v().name}</h1>
                      <StatusPill status="Running" label={v().status || "Bound"} />
                      <Chip>{v().ns}</Chip>
                      <Chip>{v().capacity}</Chip>
                      <Chip>{v().storageClass}</Chip>
                    </div>
                    <div class="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                      <span>pv/{v().volumeName}</span>
                      <span>·</span>
                      <span>{volEntries(v().ns, v().name).length} files · {humanSize(volBytes(v().ns, v().name))}</span>
                      <span>·</span>
                      <span>/volumes/{v().ns}/{v().name}/</span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <CopyButton text={"/volumes/" + v().ns + "/" + v().name + "/"} label="Path copied" />
                  <Button variant="outline" size="sm" onClick={newFile}><FilePlus2 class="size-3.5" />New file</Button>
                  <label class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background/30 px-3 text-[12.5px] font-medium shadow-xs transition hover:bg-accent">
                    <Upload class="size-3.5" />Upload
                    <input type="file" class="hidden" multiple onChange={(e) => { upload(e.currentTarget.files); e.currentTarget.value = ""; }} />
                  </label>
                  <Button variant="destructive" size="icon-sm" class="size-8" title="Delete claim" onClick={askDelete}><Trash2 class="size-3.5" /></Button>
                </div>
              </div>
            </div>

            <div class="grid gap-4 xl:grid-cols-4">
              <div class="min-w-0 space-y-4 xl:col-span-3">
                <div class="overflow-hidden rounded-xl border border-border bg-card">
                  <div class="flex flex-wrap items-center gap-1.5 border-b border-border bg-background/40 px-3 py-2">
                    <FolderOpen class="size-3.5 text-blue-400" />
                    <For each={crumbs()}>
                      {(c, i) => (
                        <>
                          <Show when={i() > 0}><ChevronRight class="size-3 text-muted-foreground/60" /></Show>
                          <button
                            class={"rounded px-1.5 py-0.5 font-mono text-[11px] transition hover:bg-secondary " + (i() === crumbs().length - 1 ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
                            onClick={() => { S.ui.volumeDir = c.path; S.ui.volumeFile = null; S.ui.volumeDraft = null; }}
                          >
                            {c.label}
                          </button>
                        </>
                      )}
                    </For>
                  </div>
                  <Show
                    when={entries().length}
                    fallback={
                      <div class="flex flex-col items-center justify-center px-4 py-12 text-center">
                        <Folder class="size-8 text-muted-foreground/50" />
                        <div class="mt-2 text-[12.5px] text-foreground/85">This directory is empty</div>
                        <div class="mt-0.5 text-[11.5px] text-muted-foreground">Create a file here, upload one, or write from the terminal: <span class="font-mono text-foreground/80">echo hi &gt; /volumes/{v().ns}/{v().name}/hello.txt</span></div>
                        <Button variant="outline" size="sm" class="mt-3" onClick={newFile}><FilePlus2 class="size-3.5" />New file</Button>
                      </div>
                    }
                  >
                    <TableToolbar table={table} placeholder="Filter files and folders…" class="border-b-0" />
                    <div class="overflow-x-auto">
                      <table class="w-full min-w-[560px]">
                        <thead>
                          <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                            <SortTh table={table} col="name" class="px-4 py-2 font-medium">Name</SortTh>
                            <SortTh table={table} col="type" class="px-3 py-2 font-medium">Type</SortTh>
                            <SortTh table={table} col="size" class="px-3 py-2 font-medium">Size</SortTh>
                            <SortTh table={table} col="modified" class="px-3 py-2 font-medium">Modified</SortTh>
                            <th class="px-4 py-2 text-right font-medium">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          <Show when={table.pageRows().length} fallback={<tr><td colspan={5} class="px-4 py-8 text-center text-[12px] text-muted-foreground">No files match “{table.query()}”.</td></tr>}>
                          <For each={table.pageRows()}>
                            {(e) => (
                              <tr
                                class={"cursor-pointer border-b border-border/60 last:border-0 hover:bg-secondary/30 " + (filePath() === e.path ? "bg-primary/10" : "")}
                                onClick={() => (e.dir ? (S.ui.volumeDir = e.path, S.ui.volumeFile = null, S.ui.volumeDraft = null) : openFile(e.path))}
                              >
                                <td class="px-4 py-2.5">
                                  <div class="flex items-center gap-2">
                                    {e.dir ? <Folder class="size-4 text-blue-400" /> : <FileText class="size-4 text-muted-foreground" />}
                                    <span class="font-mono text-[11.5px] text-foreground/90">{e.name}</span>
                                  </div>
                                </td>
                                <td class="px-3 py-2.5 text-[11px] text-muted-foreground">{e.dir ? "directory" : (e.name.endsWith(".json") ? "application/json" : e.name.endsWith(".html") ? "text/html" : "text/plain")}</td>
                                <td class="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">{e.dir ? "—" : humanSize(e.size || 0)}</td>
                                <td class="px-3 py-2.5 text-[11px] text-muted-foreground"><Show when={e.updatedAt} fallback="—"><TimeAgo ts={e.updatedAt} /></Show></td>
                                <td class="px-4 py-2.5" onClick={(ev) => ev.stopPropagation()}>
                                  <div class="flex justify-end gap-1">
                                    <Show when={e.dir}>
                                      <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => (S.ui.volumeDir = e.path, S.ui.volumeFile = null, S.ui.volumeDraft = null)}>Open</Button>
                                    </Show>
                                    <Show when={!e.dir}>
                                      <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => openFile(e.path)}><Pencil class="size-3" />Edit</Button>
                                      <Button variant="destructive" size="sm" class="h-6 w-6 px-0 text-[10.5px]" title="Delete file" onClick={(ev) => deleteFile(e.path, ev)}><Trash2 class="size-3" /></Button>
                                    </Show>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </For>
                          </Show>
                        </tbody>
                      </table>
                    </div>
                    <TableFooter table={table} noun="files" />
                  </Show>
                </div>

                <Show when={filePath()}>
                  <div class="overflow-hidden rounded-xl border border-border bg-card">
                    <div class="flex flex-wrap items-center gap-2 border-b border-border bg-background/40 px-3 py-2">
                      <FileText class="size-3.5 text-amber-400" />
                      <span class="font-mono text-[11px] text-foreground/85">{filePath()}</span>
                      <Show when={dirty()}><Chip class="border-amber-500/30 bg-amber-500/10 text-amber-300">unsaved changes</Chip></Show>
                      <span class="ml-auto flex items-center gap-1.5">
                        <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => copyText(draft() ?? "", "File copied")}><Copy class="size-3" />Copy</Button>
                        <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" onClick={(ev) => deleteFile(filePath()!, ev)}><Trash2 class="size-3" />Delete</Button>
                        <Show when={dirty()}>
                          <Button variant="outline" size="sm" class="h-6 px-2 text-[10.5px]" onClick={() => (S.ui.volumeDraft = volGet(v().ns, v().name, filePath()!) ?? "")}><RotateCw class="size-3" />Revert</Button>
                        </Show>
                        <Button size="sm" class="h-6 px-2 text-[10.5px]" disabled={!dirty()} onClick={saveFile}><Save class="size-3" />Save</Button>
                      </span>
                    </div>
                    <textarea
                      spellcheck={false}
                      class="yaml-pane h-[380px] w-full resize-y bg-[#0b0e13] p-3 text-zinc-300 outline-none"
                      value={draft() ?? ""}
                      onInput={(e) => (S.ui.volumeDraft = e.currentTarget.value)}
                    />
                    <div class="flex items-center justify-between border-t border-border px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
                      <span>{(draft() ?? "").length} bytes · {(draft() ?? "").split("\n").length} lines</span>
                      <span>{v().ns}/{v().name}{filePath()}</span>
                    </div>
                  </div>
                </Show>
              </div>

              <div class="min-w-0 space-y-4">
                <div class="rounded-xl border border-border bg-card p-4">
                  <div class="mb-3 flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Database class="size-3.5 text-blue-400" />PersistentVolumeClaim</div>
                  <dl class="space-y-2">
                    <Kv k="Name" mono>{v().name}</Kv>
                    <Kv k="Namespace" mono>{v().ns}</Kv>
                    <Kv k="Status" mono>{v().status || "Bound"}</Kv>
                    <Kv k="Capacity" mono>{v().capacity}</Kv>
                    <Kv k="StorageClass" mono>{v().storageClass}</Kv>
                    <Kv k="Volume" mono>{v().volumeName}</Kv>
                    <Kv k="Access modes" mono>{(v().accessModes || []).join(", ")}</Kv>
                    <Kv k="Reclaim policy" mono>{v().reclaimPolicy || "Delete"}</Kv>
                    <Kv k="Provisioner" mono>{v().provisioner || "rancher.io/local-path"}</Kv>
                    <Kv k="Created">{fullStamp(v().createdAt)}</Kv>
                    <Kv k="IndexedDB usage" mono>{humanSize(volBytes(v().ns, v().name))}</Kv>
                  </dl>
                </div>
                <div class="rounded-xl border border-border bg-card p-4">
                  <div class="mb-3 text-[12.5px] font-medium text-foreground">Mounted by</div>
                  <Show when={users().length} fallback={<div class="text-[11.5px] leading-relaxed text-muted-foreground">No deployment mounts this claim yet. Attach it when creating or editing a deployment (mount path e.g. <span class="font-mono text-foreground/80">/data</span>).</div>}>
                    <For each={users()}>
                      {(d) => (
                        <button class="mb-1.5 flex w-full items-center gap-2 rounded-md border border-border bg-background/40 px-2 py-1.5 text-left transition hover:border-primary/40" onClick={() => openDeployment(d.id)}>
                          <Layers class="size-3.5 text-muted-foreground" />
                          <span class="min-w-0 flex-1">
                            <span class="block truncate text-[11.5px] text-foreground">{d.name}</span>
                            <span class="block font-mono text-[10px] text-muted-foreground">{(d.mounts || []).filter((m: any) => (m.claim || m.name) === v().name).map((m: any) => m.mountPath).join(", ")}</span>
                          </span>
                          <ChevronRight class="size-3 text-muted-foreground" />
                        </button>
                      )}
                    </For>
                  </Show>
                </div>
                <div class="rounded-xl border border-border bg-card p-4">
                  <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                    Terminal access
                    <CopyButton
                      text={"ls /volumes/" + v().ns + "/" + v().name + "\ncat /volumes/" + v().ns + "/" + v().name + (entries().find((e) => !e.dir)?.path || "/index.html") + "\necho hi > /volumes/" + v().ns + "/" + v().name + "/hello.txt"}
                      label="Copy commands"
                      class="ml-auto"
                    />
                  </div>
                  <pre class="overflow-x-auto rounded border border-border bg-background/60 p-2 font-mono text-[10.5px] leading-relaxed text-muted-foreground">ls /volumes/{v().ns}/{v().name}
cat /volumes/{v().ns}/{v().name}{entries().find((e) => !e.dir)?.path || "/index.html"}
echo hi &gt; /volumes/{v().ns}/{v().name}/hello.txt</pre>
                </div>
              </div>
            </div>
          </div>
        );
      }}
    </Show>
  );
}

let lastLoaded: string | null = null;

/* ---------------- StorageClasses ---------------- */
export function StorageClassesView() {
  function askDelete(id: string) {
    const sc = storageClassById(id);
    if (!sc) return;
    const inUse = S.volumes.filter((v) => v.storageClass === sc.name).length;
    confirmAction({
      title: "Delete StorageClass", sub: sc.name,
      body: inUse
        ? <>This StorageClass is in use by {inUse} PersistentVolumeClaim(s). Delete or re-class those claims first — deletion will be refused.</>
        : <>Removes the StorageClass <span class="font-mono text-foreground">{sc.name}</span>. Existing volumes are unaffected.</>,
      confirmLabel: "Delete StorageClass",
      onConfirm: () => deleteStorageClass(id),
    });
  }
  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="StorageClasses"
        sub={<>Dynamic volume provisioning · {S.storageClasses.length} class{S.storageClasses.length === 1 ? "" : "es"} · {S.volumes.length} bound claim{S.volumes.length === 1 ? "" : "s"}</>}
        actions={
          <>
            <HelpPopover title="How provisioning works" label="About StorageClasses" width="w-[min(360px,calc(100vw-24px))]">
              <p>A PersistentVolumeClaim that names a StorageClass (or omits it and picks up the default) gets a dynamically provisioned PersistentVolume. The provisioner runs in the browser: each PV is a namespace in IndexedDB, so files persist across reloads and are shared with pods and the terminal.</p>
            </HelpPopover>
            <Button size="sm" onClick={() => openModal("storageclass")}><Plus class="size-3.5" />New StorageClass</Button>
          </>
        }
      />
      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-3 xl:col-span-2">
          <For each={S.storageClasses}>
            {(sc: any) => {
              const claims = () => S.volumes.filter((v) => v.storageClass === sc.name);
              const usedGi = () => claims().reduce((a, v) => a + (parseCapacity(v.capacity) / 1073741824), 0);
              return (
                <div class="rounded-xl border border-border bg-card p-4 transition hover:border-border/80">
                  <div class="flex flex-wrap items-start justify-between gap-2">
                    <div class="flex min-w-0 items-center gap-2.5">
                      <IconBadge class="size-9 border-violet-500/25 bg-violet-500/10 text-violet-300"><HardDrive class="size-4" /></IconBadge>
                      <div class="min-w-0">
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="font-mono text-[13px] font-medium text-foreground">{sc.name}</span>
                          <Show when={sc.isDefault}><Chip class="border-blue-500/40 bg-blue-500/10 text-blue-300">default</Chip></Show>
                          <Chip>{sc.reclaimPolicy}</Chip>
                          <Chip>{sc.volumeBindingMode}</Chip>
                        </div>
                        <div class="mt-0.5 font-mono text-[10.5px] text-muted-foreground">{sc.provisioner}</div>
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5">
                      <Button variant="outline" size="sm" class="h-7 px-2 text-[11px]" onClick={() => openModal("volume")}><Plus class="size-3" />Claim</Button>
                      <Button variant="ghost" size="icon-sm" class="size-7 text-muted-foreground hover:text-red-400" title="Delete StorageClass" onClick={() => askDelete(sc.id)}><Trash2 class="size-3.5" /></Button>
                    </div>
                  </div>
                  <div class="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-border pt-3 sm:grid-cols-4">
                    <div><SectionTitle>Claims</SectionTitle><div class="mt-1 font-mono text-[12px] text-foreground/90">{claims().length}</div></div>
                    <div><SectionTitle>Provisioned</SectionTitle><div class="mt-1 font-mono text-[12px] text-foreground/90">{usedGi() >= 1 ? usedGi().toFixed(1) + " Gi" : Math.round(usedGi() * 1024) + " Mi"}</div></div>
                    <div><SectionTitle>Volume expansion</SectionTitle><div class="mt-1 text-[12px] text-foreground/90">{sc.allowVolumeExpansion ? "Allowed" : "Disabled"}</div></div>
                    <div><SectionTitle>Created</SectionTitle><div class="mt-1 text-[12px] text-foreground/90"><TimeAgo ts={sc.createdAt} /></div></div>
                  </div>
                  <Show when={claims().length}>
                    <div class="mt-3 flex flex-wrap gap-1.5">
                      <For each={claims()}>
                        {(v: any) => (
                          <Chip class="cursor-pointer" onClick={() => openVolume(v.id)}>
                            <Database class="size-3 text-blue-400" />
                            <span class="font-mono text-[10.5px]">{v.ns}/{v.name}</span>
                            <span class="text-muted-foreground/70">{v.capacity}</span>
                          </Chip>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
        <div class="min-w-0 space-y-4">
          <div class="rounded-xl border border-border bg-card p-4">
            <div class="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-foreground">
              Equivalent kubectl
              <CopyButton text={"kubectl get storageclass\nkubectl get sc -o wide\nkubectl describe sc fast-ssd\nkubectl get pvc -A\nkubectl get pv"} label="Copy commands" class="ml-auto" />
            </div>
            <pre class="overflow-x-auto rounded border border-border bg-background/60 p-2 font-mono text-[10.5px] leading-relaxed text-muted-foreground">kubectl get storageclass
kubectl get sc -o wide
kubectl describe sc fast-ssd
kubectl get pvc -A
kubectl get pv</pre>
          </div>
        </div>
      </div>
    </div>
  );
}

function parseCapacity(c: string) {
  const m = /^([0-9.]+)(Ki|Mi|Gi|Ti)?$/.exec(String(c || "").trim());
  if (!m) return 0;
  const mult: Record<string, number> = { Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776 };
  return parseFloat(m[1]) * (mult[m[2] || ""] || 1);
}
