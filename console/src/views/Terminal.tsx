import { createEffect, createMemo, createSignal, on, For, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { S, shortMesh } from "@/lib/store";
import {
  initTerminal, clearTerminalScreen, focusTerm, restartShell, fitAndFocusTerm, fitTerm,
  TERM, terminalRun, termFontSize, setTermFontSize, adjustTermFontSize, termReady, terminalTranscript,
} from "@/lib/terminal";
import {
  terminalHeightPct, setTerminalHeightPct, terminalMinimized, setTerminalMinimized,
  terminalTab, setTerminalTab, terminalLogPod, setTerminalLogPod,
} from "@/lib/ui";
import { copyText } from "@/lib/core";
import { Button } from "@/components/ui/button";
import { CopyButton, HelpPopover } from "@/components/common";
import { Popover, PopoverTrigger, PopoverContent, PopoverPortal } from "@/components/ui/popover";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  Terminal as TerminalIcon, Trash2, RotateCw, Maximize2, Minimize2, Minus, Plus, ChevronDown,
  Play, Type, MoreVertical, ScrollText, Search, Copy, ArrowDownToLine, Pause, CircleAlert,
} from "lucide-solid";

const QUICK = [
  { cmd: "kubectl get all", label: "Everything" },
  { cmd: "kubectl get pods -A -o wide", label: "Pods" },
  { cmd: "kubectl top nodes", label: "Top nodes" },
  { cmd: "kubectl describe node lens-gpu-1", label: "GPU node" },
  { cmd: "kubectl apply -f manifests/greeter.yaml", label: "Apply YAML" },
  { cmd: "ls /volumes/default/web-content", label: "Volume files" },
  { cmd: "node -e \"console.log(process.version)\"", label: "Node.js" },
];

const H_MIN = 22;
const H_MAX = 100;
const iconBtn =
  "inline-flex h-7 items-center justify-center gap-1 rounded-md border border-border bg-background/40 px-1.5 text-muted-foreground transition hover:border-border hover:bg-secondary hover:text-foreground";

/* ============================================================
   Terminal Logs view — real pod stdout captured from the runtime
   ============================================================ */
function TerminalLogs() {
  const pods = createMemo(() =>
    S.pods
      .filter((p) => p.status !== "Terminating")
      .slice()
      .sort((a, b) => (a.ns + "/" + a.name).localeCompare(b.ns + "/" + b.name)),
  );
  const selected = () => pods().find((p) => p.id === terminalLogPod()) || pods()[0];
  const [filter, setFilter] = createSignal("");
  let pre: HTMLPreElement | undefined;

  const raw = () => (selected()?.logs || []) as string[];
  const lines = () => {
    const q = filter().trim().toLowerCase();
    const arr = raw();
    return q ? arr.filter((l) => String(l).toLowerCase().includes(q)) : arr;
  };
  const text = () => lines().join("\n");
  const statusDot = (status: string) =>
    status === "Running" ? "bg-emerald-400" : status === "Pending" ? "bg-amber-400" : status === "CrashLoopBackOff" ? "bg-red-400" : "bg-zinc-500";

  createEffect(() => {
    const n = raw().length;
    const id = selected()?.id;
    const follow = S.ui.followLogs !== false;
    const f = filter();
    void n; void id; void f;
    if (!pre || !follow) return;
    requestAnimationFrame(() => {
      if (pre) pre.scrollTop = pre.scrollHeight;
    });
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col bg-[#0b0e13]">
      <div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/70 bg-[#11151b] px-3 py-1.5">
        <span class="flex items-center gap-1.5 text-[10px] font-semibold tracking-wider text-muted-foreground/80 uppercase">
          <ScrollText class="size-3.5 text-blue-400" />Pod logs
        </span>
        <div class="flex min-w-0 items-center gap-1.5">
          <Show when={selected()}>
            <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + statusDot(selected()?.status || "")} />
          </Show>
          <select
            aria-label="Pod logs source"
            class="h-7 max-w-[270px] min-w-0 rounded-md border border-input bg-background/60 px-2 font-mono text-[10.5px] text-foreground outline-none focus-visible:border-ring"
            value={selected()?.id || ""}
            onChange={(e) => setTerminalLogPod(e.currentTarget.value || null)}
          >
            <Show when={!pods().length}>
              <option value="">No pods available</option>
            </Show>
            <For each={pods()}>
              {(p) => (
                <option value={p.id}>
                  {p.ns}/{p.name} · {p.status}
                </option>
              )}
            </For>
          </select>
        </div>
        <div class="relative min-w-[120px] flex-1 sm:max-w-[220px]">
          <span class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground/60">
            <Search class="size-3" />
          </span>
          <input
            value={filter()}
            onInput={(e) => setFilter(e.currentTarget.value)}
            placeholder="Filter log lines…"
            aria-label="Filter log lines"
            autocomplete="off"
            class="h-7 w-full rounded-md border border-input bg-background/60 pr-2 pl-7 font-mono text-[10.5px] text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:border-ring"
          />
        </div>
        <div class="ml-auto flex items-center gap-1">
          <button
            type="button"
            class={
              "inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[10.5px] transition " +
              (S.ui.followLogs === false
                ? "border-border bg-background/40 text-muted-foreground hover:text-foreground"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/15")
            }
            title={S.ui.followLogs === false ? "Resume auto-scroll" : "Pause auto-scroll"}
            onClick={() => (S.ui.followLogs = S.ui.followLogs === false)}
          >
            <Show when={S.ui.followLogs === false} fallback={<><ArrowDownToLine class="size-3" />Follow</>}>
              <Pause class="size-3" />Paused
            </Show>
          </button>
          <CopyButton text={text()} label="Copy logs" class="size-7 border border-border bg-background/40" />
          <span class="ml-1 hidden font-mono text-[10px] text-muted-foreground/70 md:inline">
            {lines().length}{filter().trim() ? " / " + raw().length : ""} lines
          </span>
        </div>
      </div>
      <div class="relative min-h-0 flex-1 overflow-hidden">
        <Show
          when={selected()}
          fallback={
            <div class="grid h-full place-items-center px-4 text-center text-[11.5px] text-muted-foreground">
              No pods running in this cluster yet — deploy a workload and its stdout will stream here.
            </div>
          }
        >
          <pre ref={pre} class="log-pane m-0 h-full overflow-auto p-3 text-zinc-300">
            {text() || (raw().length ? "No log lines match the filter." : "Waiting for pod output…")}
          </pre>
        </Show>
      </div>
    </div>
  );
}

export function TerminalView(props: { active: boolean }) {
  let host: HTMLDivElement | undefined;
  let panel: HTMLDivElement | undefined;
  let drag: { startY: number; startPct: number; hostH: number } | null = null;
  let restorePct = 56;

  const full = () => terminalHeightPct() >= 99.5;
  const ready = () => termReady();
  const tab = () => terminalTab();

  function toggleFull() {
    if (full()) {
      setTerminalHeightPct(restorePct, true);
    } else {
      restorePct = terminalHeightPct();
      setTerminalHeightPct(100, true);
    }
    requestAnimationFrame(() => fitTerm());
  }

  function onDragStart(ev: PointerEvent & { currentTarget: HTMLDivElement }) {
    if (ev.button !== 0) return;
    const parent = panel?.parentElement;
    if (!parent) return;
    const h = parent.getBoundingClientRect().height;
    if (h < 1) return;
    drag = { startY: ev.clientY, startPct: terminalHeightPct(), hostH: h };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* noop */
    }
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  }

  function onDragMove(ev: PointerEvent) {
    if (!drag) return;
    const next = drag.startPct + ((drag.startY - ev.clientY) / drag.hostH) * 100;
    setTerminalHeightPct(Math.max(H_MIN, Math.min(H_MAX, next)));
  }

  function onDragEnd(ev: PointerEvent) {
    if (!drag) return;
    drag = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      /* noop */
    }
    setTerminalHeightPct(terminalHeightPct(), true);
    requestAnimationFrame(() => fitTerm());
  }

  function onHandleKey(e: KeyboardEvent) {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setTerminalHeightPct(Math.min(H_MAX, terminalHeightPct() + 5), true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setTerminalHeightPct(Math.max(H_MIN, terminalHeightPct() - 5), true);
    } else if (e.key === "Home") {
      e.preventDefault();
      setTerminalHeightPct(H_MAX, true);
    } else if (e.key === "End") {
      e.preventDefault();
      if (!full()) restorePct = terminalHeightPct();
      setTerminalHeightPct(56, true);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleFull();
    }
    requestAnimationFrame(() => fitTerm());
  }

  function showShell() {
    setTerminalTab("shell");
    requestAnimationFrame(() => fitAndFocusTerm());
  }

  function showLogs() {
    setTerminalTab("logs");
    if (TERM.term) {
      try {
        TERM.term.blur();
      } catch {
        /* noop */
      }
    }
  }

  createEffect(
    on(terminalMinimized, (min) => {
      if (min) {
        if (TERM.term) {
          try {
            TERM.term.blur();
          } catch {
            /* noop */
          }
        }
        return;
      }
      if (props.active) {
        if (tab() === "shell") fitAndFocusTerm();
      }
    }),
  );

  createEffect(
    on(
      () => props.active,
      (active) => {
        if (!active) {
          if (TERM.term) {
            try {
              TERM.term.blur();
            } catch {
              /* noop */
            }
          }
          return;
        }
        if (!TERM.term && host) initTerminal(host);
        if (tab() === "shell") fitAndFocusTerm();
      },
    ),
  );

  createEffect(on(tab, (t) => {
    if (!props.active || terminalMinimized()) return;
    if (t === "shell") fitAndFocusTerm();
    else if (TERM.term) {
      try {
        TERM.term.blur();
      } catch {
        /* noop */
      }
    }
  }));

  return (
    <div
      ref={panel}
      class="absolute inset-x-0 bottom-0 z-20 flex min-h-0 flex-col border-t border-border/80 bg-background shadow-[0_-12px_34px_rgba(0,0,0,0.45)]"
      style={{
        display: props.active ? "flex" : "none",
        height: terminalMinimized() ? "32px" : terminalHeightPct() + "%",
        "min-height": terminalMinimized() ? "32px" : "160px",
      }}
    >
      <Show
        when={!terminalMinimized()}
        fallback={
          <button
            title="Restore terminal (Ctrl+J)"
            onClick={() => setTerminalMinimized(false)}
            class="flex h-full w-full items-center justify-center gap-2 bg-[#0e1218] font-mono text-[10.5px] text-muted-foreground transition hover:bg-secondary/70 hover:text-foreground"
          >
            <span class="h-[3px] w-10 rounded-full bg-white/15" />
            <TerminalIcon class="size-3 text-emerald-400" />
            Terminal minimized · Ctrl+J to restore
          </button>
        }
      >
      {/* Drag handle: resize the terminal panel, double-click toggles full height */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal panel"
        aria-valuemin={H_MIN}
        aria-valuemax={H_MAX}
        aria-valuenow={Math.round(terminalHeightPct())}
        tabIndex={0}
        title="Drag to resize · double-click to toggle full height"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        onDblClick={toggleFull}
        onKeyDown={onHandleKey}
        class="group relative flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center bg-[#0e1218] outline-none select-none hover:bg-secondary/70 focus-visible:bg-secondary/70"
      >
        <span class="h-[3px] w-16 rounded-full bg-white/15 transition group-hover:bg-primary/80 group-active:bg-primary" />
        <span class="pointer-events-none absolute right-3 font-mono text-[9px] text-muted-foreground/70 opacity-0 transition group-hover:opacity-100">
          {Math.round(terminalHeightPct())}% · drag to resize · double-click full height
        </span>
      </div>

      {/* Compact single-row header */}
      <div class="flex h-10 shrink-0 items-center gap-2 overflow-hidden border-b border-border/80 bg-[#12161c] px-3">
        <span class="grid size-6 shrink-0 place-items-center rounded-md border border-emerald-500/25 bg-emerald-500/10 text-emerald-400">
          <TerminalIcon class="size-3.5" />
        </span>
        <span class="shrink-0 text-[12.5px] font-medium whitespace-nowrap text-foreground">Terminal</span>
        <Show when={!ready()}>
          <span title="starting shell…" class="flex shrink-0 items-center gap-1 text-[10px] whitespace-nowrap text-amber-300">
            <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
            <span class="hidden sm:inline">starting…</span>
          </span>
        </Show>
        <div class="ml-1 flex h-7 shrink-0 items-center rounded-md border border-border bg-background/40 p-0.5" role="tablist" aria-label="Terminal view">
          <button
            type="button"
            role="tab"
            aria-selected={tab() === "shell"}
            class={"inline-flex h-6 items-center gap-1.5 rounded px-2 text-[11px] font-medium transition " + (tab() === "shell" ? "bg-secondary text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
            onClick={showShell}
          >
            <TerminalIcon class="size-3" />Shell
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab() === "logs"}
            class={"inline-flex h-6 items-center gap-1.5 rounded px-2 text-[11px] font-medium transition " + (tab() === "logs" ? "bg-secondary text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
            onClick={showLogs}
          >
            <ScrollText class="size-3" />Logs
          </button>
        </div>
        <span class="hidden min-w-0 flex-1 truncate pl-1 font-mono text-[10px] text-muted-foreground/70 lg:inline">
          ns {S.ns} · mesh {shortMesh() || "starting…"}
        </span>
        <div class="ml-auto flex shrink-0 items-center gap-1">
          <Show when={tab() === "shell"}>
            <Popover placement="bottom-end" gutter={6}>
              <PopoverTrigger
                type="button"
                title="Quick commands"
                aria-label="Quick commands"
                class={iconBtn + " px-2 text-[11px]"}
              >
                <Play class="size-3 text-emerald-400" />
                <span class="hidden md:inline">Quick run</span>
                <ChevronDown class="size-3 opacity-60" />
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent class="w-[min(430px,calc(100vw-24px))] p-1.5">
                  <div class="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground/70 uppercase">Quick commands</div>
                  <For each={QUICK}>
                    {(q) => (
                      <div class="group flex items-center gap-1 rounded-md px-1 transition hover:bg-secondary/60">
                        <button
                          type="button"
                          title={"Run: " + q.cmd}
                          class="flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5 text-left"
                          onClick={() => {
                            setTerminalTab("shell");
                            terminalRun(q.cmd);
                          }}
                        >
                          <Play class="size-3 shrink-0 text-muted-foreground/60 group-hover:text-emerald-400" />
                          <span class="min-w-0 flex-1">
                            <span class="block truncate font-mono text-[10.5px] text-foreground/85">{q.cmd}</span>
                            <span class="block truncate text-[10px] text-muted-foreground/70">{q.label}</span>
                          </span>
                        </button>
                        <CopyButton text={q.cmd} label="Copy command" />
                      </div>
                    )}
                  </For>
                </PopoverContent>
              </PopoverPortal>
            </Popover>
          </Show>

          <HelpPopover title="Terminal & pod logs" label="Terminal help" placement="bottom" width="w-[min(390px,calc(100vw-24px))]">
            <div class="space-y-2">
              <p>
                kubectl and a real Node.js shell run inside the WebContainer VM. Scripts live under{" "}
                <span class="font-mono text-foreground/80">/work</span>; mounted claims under{" "}
                <span class="font-mono text-foreground/80">/volumes/&lt;ns&gt;/&lt;claim&gt;</span>.
                Namespace <span class="font-mono text-foreground/80">{S.ns}</span> · mesh{" "}
                <span class="font-mono text-foreground/80">{shortMesh() || "starting…"}</span>.
              </p>
              <p>
                The <span class="text-foreground/85">Logs</span> tab streams real stdout from a pod's Node.js process, with filtering, follow and copy.
              </p>
              <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border pt-2 font-mono text-[10.5px]">
                <span class="text-foreground/80">Drag top edge</span><span>resize · double-click = full height</span>
                <span class="text-foreground/80">Ctrl+J</span><span>minimize / restore terminal</span>
                <span class="text-foreground/80">Tab / ↑ ↓</span><span>complete · history</span>
                <span class="text-foreground/80">Ctrl+Shift+C V</span><span>copy / paste selection</span>
                <span class="text-foreground/80">Ctrl + wheel</span><span>zoom · Ctrl+L clears screen</span>
              </div>
            </div>
          </HelpPopover>

          <Popover placement="bottom-end" gutter={6}>
            <PopoverTrigger type="button" class={iconBtn} title="Terminal font size" aria-label="Terminal font size">
              <Type class="size-3.5" />
            </PopoverTrigger>
            <PopoverPortal>
              <PopoverContent class="w-auto p-2">
                <div class="flex items-center gap-1">
                  <button
                    type="button"
                    title="Smaller text (Ctrl+-)"
                    aria-label="Smaller text"
                    class="grid size-7 place-items-center rounded-md border border-border bg-background/40 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                    onClick={() => adjustTermFontSize(-1)}
                  >
                    <Minus class="size-3" />
                  </button>
                  <button
                    type="button"
                    class="h-7 min-w-11 rounded-md border border-border px-1.5 font-mono text-[10.5px] text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                    title="Reset font size (Ctrl+0)"
                    onClick={() => setTermFontSize(13)}
                  >
                    {termFontSize()}px
                  </button>
                  <button
                    type="button"
                    title="Larger text (Ctrl+=)"
                    aria-label="Larger text"
                    class="grid size-7 place-items-center rounded-md border border-border bg-background/40 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                    onClick={() => adjustTermFontSize(1)}
                  >
                    <Plus class="size-3" />
                  </button>
                </div>
                <div class="mt-1.5 text-center text-[10px] text-muted-foreground">Ctrl + mouse wheel also zooms</div>
              </PopoverContent>
            </PopoverPortal>
          </Popover>

          <button
            type="button"
            class={iconBtn}
            title={full() ? "Restore panel height" : "Full height"}
            aria-label={full() ? "Restore panel height" : "Full height"}
            onClick={toggleFull}
          >
            <Show when={full()} fallback={<Maximize2 class="size-3.5" />}>
              <Minimize2 class="size-3.5" />
            </Show>
          </button>
          <button
            type="button"
            class={iconBtn}
            title="Minimize terminal (Ctrl+J)"
            aria-label="Minimize terminal"
            onClick={() => setTerminalMinimized(true)}
          >
            <ChevronDown class="size-4" />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              as={(p: any) => (
                <button {...p} type="button" class={iconBtn} title="Terminal actions" aria-label="Terminal actions">
                  <MoreVertical class="size-4" />
                </button>
              )}
            />
            <Portal>
              <DropdownMenuContent class="w-52">
                <DropdownMenuItem class="gap-2" onSelect={() => { clearTerminalScreen(); focusTerm(); }}>
                  <Trash2 class="size-3.5" />
                  <span class="text-[12px]">Clear screen</span>
                </DropdownMenuItem>
                <DropdownMenuItem class="gap-2" onSelect={() => void restartShell()}>
                  <RotateCw class="size-3.5" />
                  <span class="text-[12px]">Restart shell</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  class="gap-2"
                  onSelect={() => {
                    const text = terminalTranscript();
                    if (text.trim()) void copyText(text, "Terminal output copied");
                  }}
                >
                  <Copy class="size-3.5" />
                  <span class="text-[12px]">Copy output</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </Portal>
          </DropdownMenu>
        </div>
      </div>

      <div id="term-slot" class={"relative min-h-0 flex-1 overflow-hidden bg-[#0b0e13] px-3 py-2 " + (tab() === "shell" ? "" : "hidden")}>
        <div id="term-host" ref={host} />
      </div>
      <Show when={tab() === "logs"}>
        <TerminalLogs />
      </Show>
      </Show>
    </div>
  );
}
