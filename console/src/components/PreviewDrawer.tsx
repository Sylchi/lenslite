import { Show, createEffect, createSignal } from "solid-js";
import { preview, setPreview, closePreview, logPod } from "@/lib/ui";
import { S, serviceById, podById, endpointsFor } from "@/lib/store";
import { getRuntime } from "@/lib/runtime";
import { copyText } from "@/lib/core";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Network, Box, RefreshCw, X, Copy, Terminal as TerminalIcon, RotateCw, ExternalLink } from "lucide-solid";

export function PreviewDrawer() {
  const [rev, setRev] = createSignal(0);

  const p = () => preview();
  const target = () => {
    const cur = p();
    if (!cur) return null;
    return cur.kind === "service" ? serviceById(cur.id) : podById(cur.id);
  };
  const url = () => {
    const cur = p();
    const rt = getRuntime();
    if (!cur || !rt || !rt.meshUrl) return null;
    if (cur.kind === "service") {
      const svc = serviceById(cur.id);
      return svc ? rt.getServiceUrl(svc) : null;
    }
    const pod = podById(cur.id);
    return pod ? rt.getPodUrl(pod) : null;
  };
  const src = () => {
    const u = url();
    if (!u) return "";
    const r = rev();
    return r ? u + (u.includes("?") ? "&" : "?") + "__lens_rev=" + r : u;
  };

  /* Reset the reload counter whenever a different target is opened. */
  createEffect(() => {
    const cur = p();
    void cur;
    setRev(0);
  });

  const title = () => {
    const t = target();
    const cur = p();
    if (!t || !cur) return "";
    return cur.kind === "service" ? t.ns + " / " + t.name : t.name;
  };
  const sub = () => {
    const t = target();
    const cur = p();
    if (!t || !cur) return "";
    return cur.kind === "service"
      ? "service · " + t.clusterIP + ":" + t.port + " · " + endpointsFor(t).length + " endpoints"
      : "pod · " + (t.status || "") + " · host port " + (t.port || "—") + " · " + (t.nodeName || "unscheduled");
  };

  function reload() {
    setRev((r) => r + 1);
  }
  function external() {
    const u = url();
    if (u) window.open(u, "_blank", "noopener");
  }

  return (
    <Show when={p() && target()}>
      <div
        class="fixed inset-0 z-[60] flex justify-end bg-black/45 backdrop-blur-[1px]"
        onClick={(e) => {
          if (e.target === e.currentTarget) closePreview();
        }}
      >
        <aside class="fade-up flex h-full w-full max-w-[620px] flex-col border-l border-border bg-[#15191f] shadow-2xl">
          <div class="flex items-start gap-2 border-b border-border px-3 py-2.5">
            <span class="mt-0.5 text-violet-300">
              {p()!.kind === "service" ? <Network class="size-4" /> : <Box class="size-4" />}
            </span>
            <div class="min-w-0 flex-1">
              <div class="truncate text-[13px] font-medium text-foreground">{title()}</div>
              <div class="truncate font-mono text-[10.5px] text-muted-foreground">{sub()}</div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Button variant="ghost" size="icon-sm" class="size-7" title="Reload preview" onClick={reload}>
                <RefreshCw class="size-3.5" />
              </Button>
              <Button variant="ghost" size="icon-sm" class="size-7" title="Open in new tab" disabled={!url()} onClick={external}>
                <ExternalLink class="size-3.5" />
              </Button>
              {p()!.kind === "pod" && target()?.depId && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  class="size-7"
                  title="Open pod logs"
                  onClick={() => {
                    const t = target();
                    if (t) {
                      closePreview();
                      logPod(t.id);
                    }
                  }}
                >
                  <TerminalIcon class="size-3.5" />
                </Button>
              )}
              <Button variant="ghost" size="icon-sm" class="size-7" title="Close (Esc)" onClick={closePreview}>
                <X class="size-4" />
              </Button>
            </div>
          </div>

          <Show
            when={url()}
            fallback={
              <div class="flex items-center gap-2 border-b border-border bg-[#101318] px-3 py-1.5">
                <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                <span class="truncate font-mono text-[10.5px] text-muted-foreground">
                  {p()!.kind === "service"
                    ? "waiting for ready endpoints — the mesh returns 503 until a container is listening"
                    : target()?.status === "Running"
                      ? "container is running but has no published HTTP port"
                      : "container is " + (target()?.status || "starting") + " — waiting for its Node process to bind a port"}
                </span>
              </div>
            }
          >
            <div class="flex items-center gap-2 border-b border-border bg-[#101318] px-3 py-1.5">
              <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
              <span class="truncate font-mono text-[10.5px] text-muted-foreground">{url()}</span>
              <button
                class="ml-auto shrink-0 text-muted-foreground hover:text-foreground"
                title="Copy URL"
                onClick={() => void copyText(url() || "", "URL copied")}
              >
                <Copy class="size-3" />
              </button>
            </div>
          </Show>

          <div class="relative min-h-0 flex-1 bg-[#0f1216]">
            <Show
              when={url()}
              fallback={
                <div class="grid h-full place-items-center px-6 text-center text-[12px] leading-relaxed text-muted-foreground">
                  <div>
                    <div class="mb-1 font-medium text-foreground/80">No live URL yet</div>
                    The preview loads the real HTTP response from the container through the WebContainer mesh.
                    <br />
                    It appears as soon as the pod is Running and listening.
                  </div>
                </div>
              }
            >
              <iframe
                title="Workload preview"
                class="h-full w-full border-0 bg-white"
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                src={src()}
              />
            </Show>
          </div>

          <div class="flex items-center justify-between gap-2 border-t border-border px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
            <span>{p()!.kind === "service" ? "round-robin through the WebContainer mesh" : "direct container port"}</span>
            <span class="flex items-center gap-2">
              <Badge variant="outline" class="h-5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                <RotateCw class="size-2.5" />
                webcontainer node process
              </Badge>
            </span>
          </div>
        </aside>
      </div>
    </Show>
  );
}
