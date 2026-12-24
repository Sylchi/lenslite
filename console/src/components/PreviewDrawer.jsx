import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { preview, closePreview, logPod } from "@/lib/ui";
import { serviceById, podById, endpointsFor } from "@/lib/store";
import { getRuntime } from "@/lib/runtime";
import { copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Network, Box, RefreshCw, X, Copy, Terminal as TerminalIcon, RotateCw, ExternalLink } from "lucide-solid";
export function PreviewDrawer() {
    const [rev, setRev] = createSignal(0);
    const [frameUrl, setFrameUrl] = createSignal("");
    const [frameLoading, setFrameLoading] = createSignal(false);
    const [frameError, setFrameError] = createSignal("");
    const [frameStatus, setFrameStatus] = createSignal(0);
    let blobUrl = "";
    let fetchSeq = 0;
    let panelEl;
    let lastFocused = null;
    const p = () => preview();
    const target = () => {
        const cur = p();
        if (!cur)
            return null;
        return cur.kind === "service" ? serviceById(cur.id) : podById(cur.id);
    };
    const url = () => {
        const cur = p();
        const rt = getRuntime();
        if (!cur || !rt || !rt.meshUrl)
            return null;
        if (cur.kind === "service") {
            const svc = serviceById(cur.id);
            return svc ? rt.getServiceUrl(svc) : null;
        }
        const pod = podById(cur.id);
        return pod ? rt.getPodUrl(pod) : null;
    };
    const src = () => {
        const u = url();
        if (!u)
            return "";
        const r = rev();
        return r ? u + (u.includes("?") ? "&" : "?") + "__lens_rev=" + r : u;
    };
    /* Reset the reload counter whenever a different target is opened. */
    createEffect(() => {
        const cur = p();
        void cur;
        setRev(0);
    });
    /* Dialog focus management: move focus in on open, trap Tab inside, and
       restore focus to the trigger when the preview closes. */
    createEffect(() => {
        if (!p())
            return;
        lastFocused = document.activeElement;
        queueMicrotask(() => {
            if (!panelEl)
                return;
            const first = panelEl.querySelector("[data-autofocus]") ||
                panelEl.querySelector('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
            (first || panelEl).focus();
        });
        onCleanup(() => {
            if (lastFocused && typeof lastFocused.focus === "function")
                lastFocused.focus();
            lastFocused = null;
        });
    });
    function onPanelKey(e) {
        if (e.key === "Escape") {
            e.stopPropagation();
            closePreview();
            return;
        }
        if (e.key !== "Tab" || !panelEl)
            return;
        const items = Array.from(panelEl.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
            .filter((el) => el.offsetParent !== null);
        if (!items.length) {
            e.preventDefault();
            panelEl.focus();
            return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === panelEl)) {
            e.preventDefault();
            last.focus();
        }
        else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
        }
    }
    const title = () => {
        const t = target();
        const cur = p();
        if (!t || !cur)
            return "";
        return cur.kind === "service" ? t.ns + " / " + t.name : t.name;
    };
    const sub = () => {
        const t = target();
        const cur = p();
        if (!t || !cur)
            return "";
        return cur.kind === "service"
            ? "service · " + t.clusterIP + ":" + t.port + " · " + endpointsFor(t).length + " endpoints"
            : "pod · " + (t.status || "") + " · host port " + (t.port || "—") + " · " + (t.nodeName || "unscheduled");
    };
    function releaseFrame() {
        if (blobUrl) {
            try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
            blobUrl = "";
        }
    }
    function reload() {
        setRev((r) => r + 1);
    }
    /* Preview URLs are synthetic mesh addresses, so opening one directly would
       leave the static host. Open the already-fetched blob, or fetch through
       the internal runtime proxy before navigating the new tab. */
    async function external() {
        const u = url();
        if (!u)
            return;
        const existing = frameUrl();
        if (existing) {
            window.open(existing, "_blank", "noopener");
            return;
        }
        const rt = getRuntime();
        if (!rt)
            return;
        const popup = window.open("", "_blank");
        try {
            const res = await rt.fetchUrl(u);
            if (!res.ok) {
                if (popup)
                    popup.close();
                toast("Preview returned HTTP " + res.status, "err");
                return;
            }
            const type = (res.headers && res.headers["content-type"]) || "text/html; charset=utf-8";
            const blob = new Blob([res.body || new Uint8Array()], { type });
            const blobUrl = URL.createObjectURL(blob);
            if (popup)
                popup.location = blobUrl;
            else
                window.open(blobUrl, "_blank", "noopener");
            setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        }
        catch (e) {
            if (popup)
                popup.close();
            toast("Preview failed: " + (e && e.message ? e.message : String(e)), "err");
        }
    }
    /* Preview URLs are synthetic mesh addresses. Resolve them in-browser through
       the runtime and hand the fetched response to the iframe as a blob URL. */
    createEffect(() => {
        const u = src();
        const rt = getRuntime();
        const seq = ++fetchSeq;
        releaseFrame();
        setFrameUrl("");
        setFrameError("");
        setFrameStatus(0);
        if (!u || !rt) {
            setFrameLoading(false);
            return;
        }
        setFrameLoading(true);
        void (async () => {
            try {
                const res = await rt.fetchUrl(u);
                if (seq !== fetchSeq)
                    return;
                setFrameStatus(res.status);
                if (!res.ok) {
                    const text = await res.text().catch(() => "");
                    if (seq !== fetchSeq)
                        return;
                    setFrameError("HTTP " + res.status + (text ? "\n\n" + text.slice(0, 1600) : ""));
                    setFrameLoading(false);
                    return;
                }
                const type = (res.headers && res.headers["content-type"]) || "text/html; charset=utf-8";
                const blob = new Blob([res.body || new Uint8Array()], { type });
                blobUrl = URL.createObjectURL(blob);
                setFrameUrl(blobUrl);
                setFrameLoading(false);
            }
            catch (e) {
                if (seq !== fetchSeq)
                    return;
                setFrameError(e && e.message ? String(e.message) : String(e));
                setFrameLoading(false);
            }
        })();
    });
    onCleanup(() => {
        fetchSeq++;
        releaseFrame();
    });
    return (<Show when={p() && target()}>
      <div class="fixed inset-0 z-[60] flex justify-end bg-black/45 backdrop-blur-[1px]" onClick={(e) => {
            if (e.target === e.currentTarget)
                closePreview();
        }}>
        <aside ref={panelEl} role="dialog" aria-modal="true" aria-label="Workload preview" tabIndex={-1} onKeyDown={onPanelKey} class="fade-up flex h-full w-full max-w-[620px] flex-col border-l border-border bg-[#15191f] shadow-2xl focus:outline-none">
          <div class="flex items-start gap-2 border-b border-border px-3 py-2.5">
            <span class="mt-0.5 text-violet-300">
              {p().kind === "service" ? <Network class="size-4"/> : <Box class="size-4"/>}
            </span>
            <div class="min-w-0 flex-1">
              <div class="truncate text-[13px] font-medium text-foreground">{title()}</div>
              <div class="truncate font-mono text-[10.5px] text-muted-foreground">{sub()}</div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Button variant="ghost" size="icon-sm" class="size-7" title="Reload preview" aria-label="Reload preview" onClick={reload}>
                <RefreshCw class="size-3.5"/>
              </Button>
              <Button variant="ghost" size="icon-sm" class="size-7" title="Open in new tab" aria-label="Open preview in new tab" disabled={!url()} onClick={external}>
                <ExternalLink class="size-3.5"/>
              </Button>
              {p().kind === "pod" && target()?.depId && (<Button variant="ghost" size="icon-sm" class="size-7" title="Open pod logs" aria-label="Open pod logs" onClick={() => {
                const t = target();
                if (t) {
                    closePreview();
                    logPod(t.id);
                }
            }}>
                  <TerminalIcon class="size-3.5"/>
                </Button>)}
              <Button variant="ghost" size="icon-sm" class="size-7" title="Close (Esc)" aria-label="Close preview" data-autofocus onClick={closePreview}>
                <X class="size-4"/>
              </Button>
            </div>
          </div>

          <Show when={url()} fallback={<div class="flex items-center gap-2 border-b border-border bg-[#101318] px-3 py-1.5">
                <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"/>
                <span class="truncate font-mono text-[10.5px] text-muted-foreground">
                  {p().kind === "service"
                ? "waiting for ready endpoints — the mesh returns 503 until a container is listening"
                : target()?.status === "Running"
                    ? "container is running but has no published HTTP port"
                    : "container is " + (target()?.status || "starting") + " — waiting for it to bind a port"}
                </span>
              </div>}>
            <div class="flex items-center gap-2 border-b border-border bg-[#101318] px-3 py-1.5">
              <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400"/>
              <span class="truncate font-mono text-[10.5px] text-muted-foreground">{url()}</span>
              <button type="button" class="grid size-6 shrink-0 place-items-center rounded text-muted-foreground transition hover:bg-secondary/50 hover:text-foreground" title="Copy URL" aria-label="Copy preview URL" onClick={() => void copyText(url() || "", "URL copied")}>
                <Copy class="size-3"/>
              </button>
            </div>
          </Show>

          <div class="relative min-h-0 flex-1 bg-[#0f1216]">
            <Show when={url()} fallback={<div class="grid h-full place-items-center px-6 text-center text-[12px] leading-relaxed text-muted-foreground">
                  <div>
                    <div class="mb-1 font-medium text-foreground/80">No live URL yet</div>
                    The preview loads the HTTP response from the pod through the service mesh.
                    <br />
                    It appears as soon as the pod is Running and listening.
                  </div>
                </div>}>
              <Show when={frameError()} fallback={<Show when={frameUrl()} fallback={<div class="grid h-full place-items-center px-6 text-center text-[12px] leading-relaxed text-muted-foreground">
                    <div>
                      <div class="mb-1 font-medium text-foreground/80">{frameLoading() ? "Loading preview…" : "Resolving preview through the mesh…"}</div>
                      <span class="font-mono text-[10.5px]">{url()}</span>
                    </div>
                  </div>}>
                  <iframe title="Workload preview" class="h-full w-full border-0 bg-white" sandbox="allow-scripts allow-forms allow-popups allow-modals" src={frameUrl()}/>
                </Show>}>
                <div class="h-full overflow-auto p-4">
                  <div class="mb-2 font-mono text-[10.5px] text-amber-300">preview response · HTTP {frameStatus() || "error"}</div>
                  <pre class="m-0 rounded-md border border-border bg-background/60 p-3 font-mono text-[10.5px] break-words whitespace-pre-wrap text-muted-foreground">{frameError()}</pre>
                </div>
              </Show>
            </Show>
          </div>

          <div class="flex items-center justify-between gap-2 border-t border-border px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
            <span>{p().kind === "service" ? "round-robin through the service mesh" : "direct container port"}</span>
            <span class="flex items-center gap-2">
              <Badge variant="outline" class="h-5 border-emerald-500/25 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-300">
                <RotateCw class="size-2.5"/>
                container process
              </Badge>
            </span>
          </div>
        </aside>
      </div>
    </Show>);
}
