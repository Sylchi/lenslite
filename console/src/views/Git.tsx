import { For, Show, createMemo, createSignal, onMount } from "solid-js";
import {
  gitInfo, gitBusy, refreshGitSession, startGitOAuth, gitLogout, gitRepo, gitTree, gitCommits,
  gitReadFileBytes, gitCommit,
  type GitTree, type GitTreeEntry, type GitCommitSummary, type GitRepoInfo, type GitCommitResult,
} from "@/lib/git";
import { toast } from "@/lib/toast";
import { bytes, copyText } from "@/lib/core";
import { PageHeader, CardBox, HelpPopover, TimeAgo, CopyButton, inputCls, textareaCls, labelCls } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Github, GitBranch, GitCommitVertical, RefreshCw, LogIn, LogOut, FileText, Folder, Upload, ShieldCheck,
  ExternalLink, CloudDownload, Package, History, Info, Lock, KeyRound, FileCode2, Download,
} from "lucide-solid";

type Preview = {
  path: string;
  bytes: Uint8Array;
  text: string | null;
  binary: boolean;
  commit: string;
  contentType: string;
};

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 600);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

function downloadBytes(name: string, data: Uint8Array, type = "application/octet-stream") {
  const blob = new Blob([data as unknown as BlobPart], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name.split("/").pop() || "download.bin";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function GitView() {
  const [repoInfo, setRepoInfo] = createSignal<GitRepoInfo | null>(null);
  const [tree, setTree] = createSignal<GitTree | null>(null);
  const [commits, setCommits] = createSignal<GitCommitSummary[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [fileQuery, setFileQuery] = createSignal("");
  const [preview, setPreview] = createSignal<Preview | null>(null);
  const [opening, setOpening] = createSignal<string | null>(null);
  const [commitMessage, setCommitMessage] = createSignal("Update cluster state from LensLite");
  const [commitPath, setCommitPath] = createSignal("cluster/state.yaml");
  const [commitContent, setCommitContent] = createSignal(
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cluster-state\n  namespace: default\ndata:\n  managedBy: lenslite\n  note: edit and commit from the Git view\n",
  );
  const [committing, setCommitting] = createSignal(false);
  const [lastCommit, setLastCommit] = createSignal<GitCommitResult | null>(null);

  const info = gitInfo;
  const connected = () => Boolean(info()?.connected);
  const configured = () => Boolean(info()?.configured);

  const files = createMemo<GitTreeEntry[]>(() => {
    const q = fileQuery().trim().toLowerCase();
    const all = (tree()?.entries || []).filter((e) => e.type === "blob");
    return q ? all.filter((e) => e.path.toLowerCase().includes(q)) : all;
  });
  const dirs = createMemo<GitTreeEntry[]>(() => {
    const q = fileQuery().trim().toLowerCase();
    const all = (tree()?.entries || []).filter((e) => e.type === "tree");
    const list = q ? all.filter((e) => e.path.toLowerCase().includes(q)) : all;
    return list.slice(0, 120);
  });
  const imageEntries = createMemo(() => (tree()?.entries || []).filter((e) => e.type === "blob" && e.path.startsWith("images/")));
  const visibleFiles = createMemo(() => files().slice(0, 250));

  async function loadAll(showToast = false) {
    setLoading(true);
    try {
      const s = await refreshGitSession();
      if (!s || !s.connected) {
        setRepoInfo(null);
        setTree(null);
        setCommits([]);
        return;
      }
      const [r, t, c] = await Promise.all([
        gitRepo().catch((err: any) => {
          toast("Could not load repository: " + err.message, "err");
          return null;
        }),
        gitTree().catch((err: any) => {
          toast("Could not load tree: " + err.message, "err");
          return null;
        }),
        gitCommits(undefined, undefined, 20).catch(() => null),
      ]);
      setRepoInfo(r);
      setTree(t);
      setCommits(c?.commits || []);
      if (showToast) toast("Git state refreshed", "ok");
    } finally {
      setLoading(false);
    }
  }

  onMount(() => {
    void loadAll();
  });

  async function openFile(entry: GitTreeEntry) {
    if (opening()) return;
    setOpening(entry.path);
    try {
      const file = await gitReadFileBytes(entry.path);
      const binary = looksBinary(file.bytes);
      const text = binary ? null : new TextDecoder().decode(file.bytes);
      setPreview({ path: entry.path, bytes: file.bytes, text, binary, commit: file.commit, contentType: file.contentType });
    } catch (err: any) {
      toast("Could not read " + entry.path + ": " + err.message, "err");
    } finally {
      setOpening(null);
    }
  }

  async function disconnect() {
    try {
      await gitLogout();
      setRepoInfo(null);
      setTree(null);
      setCommits([]);
      setPreview(null);
      toast("GitHub disconnected", "ok");
    } catch (err: any) {
      toast("Disconnect failed: " + err.message, "err");
    }
  }

  async function doCommit() {
    if (committing()) return;
    const message = commitMessage().trim();
    const path = commitPath().trim().replace(/^\/+/, "");
    if (!message) {
      toast("Enter a commit message", "err");
      return;
    }
    if (!path) {
      toast("Enter a file path", "err");
      return;
    }
    setCommitting(true);
    try {
      const result = await gitCommit({
        message,
        changes: [{ path, content: commitContent(), encoding: "utf8" }],
      });
      setLastCommit(result);
      toast("Committed " + result.sha.slice(0, 7) + " to " + result.repo + "@" + result.branch, "ok");
      await loadAll(false);
    } catch (err: any) {
      toast("Commit failed: " + err.message, "err");
    } finally {
      setCommitting(false);
    }
  }

  return (
    <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Git"
        sub={<>GitHub OAuth and repository-backed cluster state — WASI images, manifests and snapshots live in Git and are loaded on demand.</>}
        actions={
          <>
            <Button variant="outline" size="sm" disabled={loading()} onClick={() => void loadAll(true)}>
              <RefreshCw class={"size-3.5 " + (loading() ? "animate-spin" : "")} />Refresh
            </Button>
            <Show when={!connected()}>
              <Button size="sm" disabled={!configured() || gitBusy()} onClick={() => startGitOAuth()}>
                <Github class="size-3.5" />Connect GitHub
              </Button>
            </Show>
            <Show when={connected()}>
              <Button variant="outline" size="sm" onClick={() => void disconnect()}>
                <LogOut class="size-3.5" />Disconnect
              </Button>
            </Show>
          </>
        }
      />

      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          {/* Connection */}
          <CardBox
            title={
              <span class="flex items-center gap-2">
                <Github class="size-3.5 text-foreground" />
                GitHub OAuth
                <Show when={connected()} fallback={<Badge variant="outline" class="h-5 px-1.5 text-[10px] text-muted-foreground">Not connected</Badge>}>
                  <Badge variant="outline" class="h-5 gap-1.5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                    <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />Connected
                  </Badge>
                </Show>
              </span>
            }
            right={
              <HelpPopover title="Worker OAuth + sealed cookie" label="How Git auth works">
                <p>
                  The LensLite Worker completes GitHub's authorization code flow (PKCE + state) with the OAuth app
                  credentials. The access token is returned to your browser inside an AES-GCM sealed, HttpOnly cookie
                  scoped to <span class="font-mono text-foreground/80">/api/git</span> — JavaScript never reads it and the
                  Worker stores no session state.
                </p>
                <p class="mt-2">
                  The Git view calls the Worker's Git Data API endpoints to read trees, fetch WASI images on demand, and
                  commit manifests or state snapshots directly to the repository.
                </p>
              </HelpPopover>
            }
          >
            <div class="space-y-3 p-4">
              <Show when={!configured()}>
                <div class="flex items-start gap-2.5 rounded-lg border border-amber-500/25 bg-amber-500/10 p-3 text-[11.5px] leading-relaxed text-amber-200">
                  <Info class="mt-0.5 size-4 shrink-0" />
                  <div>
                    <div class="font-medium text-amber-100">GitHub OAuth is not configured on this Worker</div>
                    <div class="mt-0.5">
                      {info()?.message || "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET as Worker secrets, then reload."}
                    </div>
                  </div>
                </div>
              </Show>

              <Show when={configured() && !connected()}>
                <div class="flex flex-col gap-3 rounded-lg border border-border bg-background/40 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div class="min-w-0 text-[11.5px] leading-relaxed text-muted-foreground">
                    <div class="text-[12.5px] font-medium text-foreground">Connect your GitHub account</div>
                    <div class="mt-0.5">
                      Authorize the app once to grant repository access to{" "}
                      <span class="font-mono text-foreground/80">{info()?.repo || "Sylchi/lenslite"}</span>. The token stays in the
                      sealed HttpOnly cookie and renews through the Worker when needed.
                    </div>
                    <Show when={info()?.expired}>
                      <div class="mt-1 text-amber-300">Your previous Git session expired — reconnect to continue.</div>
                    </Show>
                  </div>
                  <Button size="sm" class="shrink-0" onClick={() => startGitOAuth()}>
                    <LogIn class="size-3.5" />Sign in with GitHub
                  </Button>
                </div>
              </Show>

              <Show when={connected()}>
                <div class="grid gap-3 sm:grid-cols-2">
                  <div class="flex items-center gap-3 rounded-lg border border-border bg-background/40 p-3">
                    <Show
                      when={info()?.avatarUrl}
                      fallback={
                        <span class="grid size-9 shrink-0 place-items-center rounded-full border border-border bg-secondary text-muted-foreground">
                          <Github class="size-4.5" />
                        </span>
                      }
                    >
                      <img src={info()?.avatarUrl} alt="" class="size-9 shrink-0 rounded-full border border-border" />
                    </Show>
                    <div class="min-w-0">
                      <div class="truncate text-[12.5px] font-medium text-foreground">{info()?.name || info()?.login}</div>
                      <div class="truncate font-mono text-[11px] text-muted-foreground">@{info()?.login}</div>
                    </div>
                    <Badge variant="outline" class="ml-auto h-5 max-w-[130px] truncate px-1.5 text-[10px] text-muted-foreground">
                      {info()?.scope || "repo"}
                    </Badge>
                  </div>
                  <div class="rounded-lg border border-border bg-background/40 p-3">
                    <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground">
                      <GitBranch class="size-3.5 text-blue-400" />
                      <span class="truncate font-mono">{repoInfo()?.full_name || info()?.repo}</span>
                      <Show when={repoInfo()?.private}>
                        <Lock class="size-3 text-muted-foreground" />
                      </Show>
                      <Show when={repoInfo()?.html_url}>
                        <a
                          href={repoInfo()!.html_url}
                          target="_blank"
                          rel="noreferrer"
                          class="ml-auto text-muted-foreground transition hover:text-foreground"
                          title="Open on GitHub"
                        >
                          <ExternalLink class="size-3.5" />
                        </a>
                      </Show>
                    </div>
                    <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      <span>branch <span class="font-mono text-foreground/85">{tree()?.ref || info()?.branch}</span></span>
                      <Show when={tree()?.sha}>
                        <span>· head <span class="font-mono text-foreground/85">{tree()!.sha!.slice(0, 7)}</span></span>
                      </Show>
                      <Show when={info()?.connectedAt}>
                        <span>· connected <TimeAgo ts={info()!.connectedAt} /></span>
                      </Show>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground">
                  <span class="inline-flex items-center gap-1.5">
                    <ShieldCheck class="size-3.5 text-emerald-400" />
                    Token sealed in HttpOnly cookie (<span class="font-mono">/api/git</span>)
                  </span>
                  <span class="inline-flex items-center gap-1.5">
                    <KeyRound class="size-3.5 text-blue-400" />
                    Worker stores no session state
                  </span>
                  <Show when={info()?.canRefresh}>
                    <span class="inline-flex items-center gap-1.5">
                      <RefreshCw class="size-3.5 text-violet-400" />
                      Refresh token available
                    </span>
                  </Show>
                </div>
              </Show>
            </div>
          </CardBox>

          {/* Repository files */}
          <CardBox
            title={
              <span class="flex items-center gap-2">
                <FileCode2 class="size-3.5 text-blue-400" />
                Repository files
                <Show when={tree()}>
                  <span class="font-mono text-[11px] font-normal text-muted-foreground">{files().length} files</span>
                </Show>
              </span>
            }
            right={
              <div class="w-48">
                <input
                  value={fileQuery()}
                  onInput={(e) => setFileQuery(e.currentTarget.value)}
                  placeholder="Filter paths…"
                  class="h-7 w-full rounded-md border border-input bg-background/60 px-2 text-[11.5px] text-foreground outline-none placeholder:text-muted-foreground/60"
                />
              </div>
            }
            bodyClass=""
          >
            <Show
              when={connected()}
              fallback={<div class="px-4 py-8 text-center text-[12px] text-muted-foreground">Connect GitHub to browse the repository tree.</div>}
            >
              <div class="grid gap-0 md:grid-cols-[minmax(0,300px)_minmax(0,1fr)]">
                <div class="thin-scroll max-h-[420px] overflow-auto border-b border-border md:border-r md:border-b-0">
                  <Show when={!tree()?.empty} fallback={<div class="p-4 text-[11.5px] text-muted-foreground">The repository is empty. Commit a file below or push from a clone.</div>}>
                    <Show when={dirs().length}>
                      <div class="border-b border-border/60 px-3 py-2 font-mono text-[10.5px] text-muted-foreground">
                        <For each={dirs()}>
                          {(d) => (
                            <div class="flex items-center gap-1.5 py-0.5">
                              <Folder class="size-3 text-muted-foreground/70" />
                              <span class="truncate">{d.path}/</span>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={visibleFiles().length} fallback={<div class="p-4 text-[11.5px] text-muted-foreground">No files match this filter.</div>}>
                      <For each={visibleFiles()}>
                        {(f) => (
                          <button
                            type="button"
                            class={
                              "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] transition hover:bg-secondary/40 " +
                              (preview()?.path === f.path ? "bg-blue-500/10 text-blue-200" : "text-foreground/85")
                            }
                            onClick={() => void openFile(f)}
                          >
                            <FileText class="size-3.5 shrink-0 text-muted-foreground/70" />
                            <span class="min-w-0 flex-1 truncate font-mono text-[11px]">{f.path}</span>
                            <span class="shrink-0 font-mono text-[10px] text-muted-foreground">{bytes(f.size)}</span>
                          </button>
                        )}
                      </For>
                    </Show>
                    <Show when={files().length > visibleFiles().length}>
                      <div class="px-3 py-2 text-[10.5px] text-muted-foreground">
                        Showing {visibleFiles().length} of {files().length} files — refine the filter to see more.
                      </div>
                    </Show>
                  </Show>
                </div>
                <div class="min-w-0">
                  <Show
                    when={preview()}
                    fallback={
                      <div class="flex h-full min-h-[160px] flex-col items-center justify-center gap-1.5 p-6 text-center text-[11.5px] text-muted-foreground">
                        <FileText class="size-5 opacity-50" />
                        <span>Select a file to preview its committed content.</span>
                        <span class="text-[10.5px] text-muted-foreground/70">Fetched through /api/git/file — nothing is preloaded until you open it.</span>
                      </div>
                    }
                  >
                    {(p) => (
                      <div class="min-w-0">
                        <div class="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
                          <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">{p().path}</span>
                          <span class="font-mono text-[10px] text-muted-foreground">{bytes(p().bytes.length)}</span>
                          <Show when={p().text !== null}>
                            <CopyButton text={p().text!} label="Copy file content" />
                          </Show>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            title="Download file"
                            onClick={() => downloadBytes(p().path, p().bytes, p().contentType)}
                          >
                            <Download class="size-3.5" />
                          </Button>
                        </div>
                        <Show
                          when={p().text !== null}
                          fallback={
                            <div class="flex flex-col items-center justify-center gap-2 p-8 text-center text-[11.5px] text-muted-foreground">
                              <Package class="size-5 opacity-60" />
                              <div>Binary file ({p().contentType})</div>
                              <Button variant="outline" size="sm" onClick={() => downloadBytes(p().path, p().bytes, p().contentType)}>
                                <CloudDownload class="size-3.5" />Download {p().path.split("/").pop()}
                              </Button>
                            </div>
                          }
                        >
                          <pre class="thin-scroll max-h-[360px] overflow-auto p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground/85">{p().text}</pre>
                        </Show>
                        <Show when={p().commit}>
                          <div class="border-t border-border/60 px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
                            blob @ {p().commit.slice(0, 12)}
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>
              </div>
            </Show>
          </CardBox>

          {/* Commit form */}
          <CardBox
            title={
              <span class="flex items-center gap-2">
                <Upload class="size-3.5 text-emerald-400" />
                Commit to Git
              </span>
            }
            right={
              <span class="font-mono text-[10.5px] text-muted-foreground">
                {info()?.repo || "Sylchi/lenslite"}@{info()?.branch || "main"}
              </span>
            }
          >
            <div class="space-y-3 p-4">
              <div class="grid gap-3 sm:grid-cols-2">
                <div>
                  <label class={labelCls}>Commit message</label>
                  <input
                    class={inputCls}
                    value={commitMessage()}
                    onInput={(e) => setCommitMessage(e.currentTarget.value)}
                    placeholder="Describe the change"
                    disabled={!connected()}
                  />
                </div>
                <div>
                  <label class={labelCls}>File path</label>
                  <input
                    class={inputCls + " font-mono text-[11.5px]"}
                    value={commitPath()}
                    onInput={(e) => setCommitPath(e.currentTarget.value)}
                    placeholder="cluster/state.yaml"
                    disabled={!connected()}
                  />
                </div>
              </div>
              <div>
                <label class={labelCls}>File content (text)</label>
                <textarea
                  class={textareaCls + " thin-scroll min-h-[120px] font-mono text-[11px] leading-relaxed"}
                  value={commitContent()}
                  onInput={(e) => setCommitContent(e.currentTarget.value)}
                  spellcheck={false}
                  disabled={!connected()}
                />
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="text-[11px] text-muted-foreground">
                  Commits create blobs, a tree and a commit on GitHub through the Worker using your sealed session cookie.
                </div>
                <Button size="sm" disabled={!connected() || committing()} onClick={() => void doCommit()}>
                  <GitCommitVertical class="size-3.5" />
                  {committing() ? "Committing…" : "Commit changes"}
                </Button>
              </div>
              <Show when={lastCommit()}>
                {(c) => (
                  <div class="flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[11.5px] text-emerald-200">
                    <GitCommitVertical class="size-3.5" />
                    <span>Committed</span>
                    <span class="font-mono">{c().sha.slice(0, 7)}</span>
                    <span>to</span>
                    <span class="font-mono">{c().repo}@{c().branch}</span>
                    <span class="text-emerald-300/70">({c().files} file{c().files === 1 ? "" : "s"})</span>
                    <span class="ml-auto flex items-center gap-1">
                      <CopyButton text={c().sha} label="Copy commit SHA" />
                      <a href={c().html_url} target="_blank" rel="noreferrer" class="text-emerald-200 hover:text-emerald-100" title="Open commit on GitHub">
                        <ExternalLink class="size-3.5" />
                      </a>
                    </span>
                  </div>
                )}
              </Show>
            </div>
          </CardBox>
        </div>

        {/* Sidebar column */}
        <div class="min-w-0 space-y-4">
          <CardBox
            title={
              <span class="flex items-center gap-2">
                <History class="size-3.5 text-violet-400" />
                Recent commits
              </span>
            }
          >
            <Show
              when={commits().length}
              fallback={<div class="px-4 py-6 text-center text-[11.5px] text-muted-foreground">No commits loaded.</div>}
            >
              <div class="divide-y divide-border/60">
                <For each={commits()}>
                  {(c) => (
                    <div class="flex items-start gap-2 px-4 py-2.5">
                      <GitCommitVertical class="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70" />
                      <div class="min-w-0 flex-1">
                        <div class="truncate text-[12px] text-foreground" title={c.title}>{c.title || "(no message)"}</div>
                        <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground">
                          <span class="font-mono text-foreground/70">{c.sha.slice(0, 7)}</span>
                          <Show when={c.author}><span>· {c.author}</span></Show>
                          <Show when={c.date}><span>· <TimeAgo ts={new Date(c.date!).getTime()} /></span></Show>
                        </div>
                      </div>
                      <div class="flex shrink-0 items-center">
                        <CopyButton text={c.sha} label="Copy commit SHA" />
                        <Show when={c.html_url}>
                          <a href={c.html_url} target="_blank" rel="noreferrer" class="grid size-6 place-items-center rounded-md text-muted-foreground transition hover:bg-secondary hover:text-foreground" title="Open on GitHub">
                            <ExternalLink class="size-3" />
                          </a>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </CardBox>

          <CardBox
            title={
              <span class="flex items-center gap-2">
                <Package class="size-3.5 text-blue-400" />
                WASI images in Git
              </span>
            }
            right={
              <HelpPopover title="On-demand WASI images" label="About WASI images in Git">
                <p>
                  WASI workloads are stored as binary modules under <span class="font-mono text-foreground/80">images/&lt;name&gt;/&lt;version&gt;/&lt;name&gt;.wasm</span>{" "}
                  in the repository instead of being embedded in the console bundle. Pods fetch the module through{" "}
                  <span class="font-mono text-foreground/80">/api/git/file</span> and verify its signature before instantiation.
                </p>
              </HelpPopover>
            }
          >
            <div class="p-4">
              <Show
                when={imageEntries().length}
                fallback={<div class="text-[11.5px] leading-relaxed text-muted-foreground">No images under <span class="font-mono">images/</span> yet. Built WASI modules are committed there so the console can pull them on demand.</div>}
              >
                <div class="space-y-1.5">
                  <For each={imageEntries()}>
                    {(e) => (
                      <button
                        type="button"
                        class="flex w-full items-center gap-2 rounded-md border border-border bg-background/40 px-2.5 py-1.5 text-left transition hover:bg-secondary/30"
                        onClick={() => void openFile(e)}
                      >
                        <Package class="size-3.5 shrink-0 text-blue-400" />
                        <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/85">{e.path}</span>
                        <span class="shrink-0 font-mono text-[10px] text-muted-foreground">{bytes(e.size)}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
              <div class="mt-3 flex items-start gap-2 rounded-lg border border-border/70 bg-background/30 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
                <CloudDownload class="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70" />
                <span>Modules are pulled lazily per pod start, so adding a WASI workload no longer grows the single-file console bundle.</span>
              </div>
            </div>
          </CardBox>

          <CardBox
            title={
              <span class="flex items-center gap-2">
                <FileText class="size-3.5 text-muted-foreground" />
                Repository details
              </span>
            }
          >
            <div class="space-y-2 p-4 text-[11.5px]">
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">Repository</span>
                <span class="font-mono text-foreground/85">{repoInfo()?.full_name || info()?.repo || "—"}</span>
              </div>
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">Visibility</span>
                <span class="text-foreground/85">{repoInfo() ? (repoInfo()!.private ? "Private" : "Public") : "—"}</span>
              </div>
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">Default branch</span>
                <span class="font-mono text-foreground/85">{repoInfo()?.default_branch || info()?.branch || "—"}</span>
              </div>
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">Last push</span>
                <span class="text-foreground/85"><TimeAgo ts={repoInfo()?.pushed_at ? new Date(repoInfo()!.pushed_at!).getTime() : null} /></span>
              </div>
              <Show when={repoInfo()?.description}>
                <div class="border-t border-border/60 pt-2 text-[11px] leading-relaxed text-muted-foreground">{repoInfo()!.description}</div>
              </Show>
              <Show when={info()?.login}>
                <div class="flex items-center justify-between gap-3 border-t border-border/60 pt-2">
                  <span class="text-muted-foreground">Signed in as</span>
                  <span class="font-mono text-foreground/85">{info()!.login}</span>
                </div>
              </Show>
            </div>
          </CardBox>
        </div>
      </div>
    </div>
  );
}
