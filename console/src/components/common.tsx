import { For, Show, JSX, ParentProps, createSignal, onCleanup } from "solid-js";
import { Dynamic } from "solid-js/web";
import { STATUS_META, bytes, pct, ago, fullStamp, copyText } from "@/lib/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipPortal } from "@/components/ui/tooltip";
import { Popover, PopoverTrigger, PopoverContent, PopoverPortal } from "@/components/ui/popover";
import { Copy, Check, AlertTriangle, Inbox, CircleHelp } from "lucide-solid";

/* Shared 1s ticker so every relative timestamp stays fresh. */
const [timeTick, setTimeTick] = createSignal(Date.now());
if (typeof window !== "undefined") {
  setInterval(() => setTimeTick(Date.now()), 1000);
}

export function TimeAgo(props: { ts?: number | null; class?: string }) {
  const abs = () => (props.ts ? fullStamp(props.ts) : "—");
  const rel = () => {
    timeTick();
    return ago(props.ts);
  };
  return (
    <Show when={props.ts} fallback={<span class={props.class}>—</span>}>
      <Tooltip openDelay={120} closeDelay={0} placement="top">
        <TooltipTrigger
          as="span"
          title={abs()}
          class={"cursor-help underline decoration-muted-foreground/35 decoration-dotted underline-offset-2 " + (props.class || "")}
        >
          {rel()}
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent class="font-mono text-[10.5px]">
            {abs()}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </Show>
  );
}

export function HelpPopover(props: { title?: string; children: JSX.Element; class?: string; label?: string; placement?: "top" | "right" | "bottom" | "left"; width?: string }) {
  return (
    <Popover placement={props.placement || "bottom"} gutter={6}>
      <PopoverTrigger
        type="button"
        aria-label={props.label || "Help"}
        title={props.label || "Help"}
        class={"grid size-6 shrink-0 place-items-center rounded-full border border-border/70 bg-secondary/40 text-muted-foreground transition hover:border-primary/40 hover:bg-secondary hover:text-foreground " + (props.class || "")}
      >
        <CircleHelp class="size-3.5" />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent class={"p-3 text-[11.5px] leading-relaxed text-muted-foreground " + (props.width || "w-[min(340px,calc(100vw-24px))]")}>
          <Show when={props.title}>
            <div class="mb-1.5 text-[12px] font-medium text-foreground">{props.title}</div>
          </Show>
          {props.children}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}

export const inputCls =
  "flex h-9 w-full min-w-0 rounded-md border border-input bg-background/60 px-2.5 py-1 text-[12.5px] text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground/60 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50";
export const selectCls =
  "flex h-9 w-full rounded-md border border-input bg-background/60 px-2.5 py-1 text-[12.5px] text-foreground shadow-xs outline-none transition focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40";
export const textareaCls =
  "flex w-full rounded-md border border-input bg-background/60 px-2.5 py-2 text-[12.5px] text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground/60 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40";
export const labelCls = "mb-1 block text-[11px] font-medium uppercase tracking-wide text-muted-foreground";

export function StatusPill(props: { status: string; label?: string }) {
  const meta = () => STATUS_META[props.status] || STATUS_META.Pending;
  return (
    <span class={"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 " + meta().bg + " " + meta().text + " " + meta().ring}>
      <span class={"h-1.5 w-1.5 rounded-full " + meta().dot} />
      {props.label || props.status}
    </span>
  );
}

export function Chip(props: ParentProps<{ class?: string; title?: string; onClick?: (e: MouseEvent) => void; active?: boolean }>) {
  return (
    <span
      title={props.title}
      onClick={(e) => props.onClick?.(e)}
      class={
        "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition " +
        (props.active
          ? "border-primary/50 bg-primary/15 text-primary "
          : "border-border bg-secondary/50 text-muted-foreground ") +
        (props.onClick ? "cursor-pointer hover:border-border hover:text-foreground " : "") +
        (props.class || "")
      }
    >
      {props.children}
    </span>
  );
}

export function Kbd(props: ParentProps) {
  return (
    <kbd class="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
      {props.children}
    </kbd>
  );
}

export function PageHeader(props: { title: JSX.Element; sub?: JSX.Element; actions?: JSX.Element }) {
  return (
    <div class="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-[19px] font-semibold tracking-tight text-foreground">{props.title}</h1>
        <Show when={props.sub}>
          <p class="mt-0.5 text-[12px] text-muted-foreground">{props.sub}</p>
        </Show>
      </div>
      <Show when={props.actions}>
        <div class="flex flex-wrap items-center gap-2">{props.actions}</div>
      </Show>
    </div>
  );
}

export function StatCard(props: { label: string; value: JSX.Element; sub?: JSX.Element; icon: any; tone?: string }) {
  return (
    <div class="rounded-xl border border-border bg-card p-3.5 transition hover:border-border/80 hover:bg-card/80">
      <div class="flex items-start justify-between">
        <span class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{props.label}</span>
        <span class={props.tone || "text-muted-foreground"}>
          <Dynamic component={props.icon} class="size-4" />
        </span>
      </div>
      <div class="mt-2 flex items-baseline gap-1.5">
        <span class="text-[22px] leading-none font-semibold tracking-tight text-foreground">{props.value}</span>
        <Show when={props.sub}>
          <span class="text-[11px] text-muted-foreground">{props.sub}</span>
        </Show>
      </div>
    </div>
  );
}

export function UsageBar(props: { label: string; value: number; text: string; tone?: string }) {
  const width = () => pct(props.value);
  const color = () =>
    props.tone ||
    (props.value >= 90 ? "bg-red-500/80" : props.value >= 70 ? "bg-amber-500/80" : "bg-blue-500/80");
  return (
    <div>
      <div class="mb-1 flex justify-between text-[10px] tracking-wide text-muted-foreground uppercase">
        <span>{props.label}</span>
        <span class="font-mono tracking-normal text-muted-foreground/80 normal-case">{props.text}</span>
      </div>
      <div class="h-1.5 overflow-hidden rounded-full bg-secondary">
        <div class={"h-full rounded-full transition-all " + color()} style={{ width: width() }} />
      </div>
    </div>
  );
}

export function EmptyState(props: { icon: any; title: string; body: JSX.Element; children?: JSX.Element }) {
  return (
    <div class="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
      <div class="mb-3 grid size-11 place-items-center rounded-xl border border-border bg-secondary/60 text-muted-foreground">
        <Dynamic component={props.icon} class="size-5" />
      </div>
      <div class="text-[14px] font-medium text-foreground">{props.title}</div>
      <div class="mt-1 max-w-md text-[12px] leading-relaxed text-muted-foreground">{props.body}</div>
      <Show when={props.children}>
        <div class="mt-4 flex flex-wrap items-center justify-center gap-2">{props.children}</div>
      </Show>
    </div>
  );
}

export function CardBox(props: ParentProps<{ class?: string; title?: JSX.Element; right?: JSX.Element; bodyClass?: string }>) {
  return (
    <div class={"overflow-hidden rounded-xl border border-border bg-card " + (props.class || "")}>
      <Show when={props.title || props.right}>
        <div class="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <span class="text-[12.5px] font-medium text-foreground">{props.title}</span>
          <Show when={props.right}>{props.right}</Show>
        </div>
      </Show>
      <div class={props.bodyClass}>{props.children}</div>
    </div>
  );
}

export function Kv(props: { k: string; children: JSX.Element; mono?: boolean }) {
  return (
    <div class="flex items-start justify-between gap-3 text-[11.5px]">
      <dt class="shrink-0 text-muted-foreground">{props.k}</dt>
      <dd class={"min-w-0 truncate text-right text-foreground/85 " + (props.mono ? "font-mono text-[11px]" : "")}>{props.children}</dd>
    </div>
  );
}

export function CopyButton(props: { text: string; label?: string; class?: string; size?: "icon" | "xs" }) {
  const [copied, setCopied] = createSignal(false);
  let timer: any;
  onCleanup(() => clearTimeout(timer));
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      title={copied() ? "Copied" : props.label || "Copy"}
      aria-label={props.label || "Copy"}
      class={"size-6 text-muted-foreground hover:text-foreground " + (copied() ? "text-emerald-400 hover:text-emerald-300 " : "") + (props.class || "")}
      onClick={(e: MouseEvent) => {
        e.stopPropagation();
        void copyText(props.text, props.label || "Copied to clipboard");
        setCopied(true);
        clearTimeout(timer);
        timer = setTimeout(() => setCopied(false), 1300);
      }}
    >
      <Show when={copied()} fallback={<Copy class="size-3" />}>
        <Check class="size-3" />
      </Show>
    </Button>
  );
}

export function CopyChip(props: { text: string; display?: string; copyLabel?: string; mono?: boolean }) {
  return (
    <span class="inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-border bg-background/60 pr-1 font-mono text-[10.5px] text-muted-foreground">
      <span class="truncate px-2 py-1">{props.display || props.text}</span>
      <button
        type="button"
        class="shrink-0 rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
        title="Copy"
        onClick={(e) => {
          e.stopPropagation();
          void copyText(props.text, props.copyLabel || "Copied to clipboard");
        }}
      >
        <Copy class="size-3" />
      </button>
    </span>
  );
}

export function EventDot(props: { kind: string; class?: string }) {
  return <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (props.class || "mt-1.5 ") + (props.kind === "Warning" ? "bg-amber-400" : "bg-emerald-400")} />;
}

export function ReadyBars(props: { ready: number; total: number }) {
  const count = () => Math.max(props.total, 1);
  return (
    <div class="flex items-center gap-2">
      <span class="flex gap-[3px]">
        <For each={Array.from({ length: count() })}>
          {(_, i) => <span class={"h-3 w-[5px] rounded-[2px] " + (i() < props.ready ? "bg-emerald-400" : "bg-secondary")} />}
        </For>
      </span>
      <span class={"font-mono text-[11.5px] " + (props.ready === props.total && props.total > 0 ? "text-muted-foreground" : "text-amber-400")}>
        {props.ready}/{props.total}
      </span>
    </div>
  );
}

export function IconBadge(props: ParentProps<{ tone?: string; class?: string }>) {
  return (
    <span class={"grid size-7 shrink-0 place-items-center rounded-md border " + (props.tone || "border-border bg-secondary/60 text-muted-foreground") + " " + (props.class || "")}>
      {props.children}
    </span>
  );
}

export function SectionTitle(props: ParentProps<{ class?: string }>) {
  return <div class={"text-[10px] font-semibold tracking-wider text-muted-foreground uppercase " + (props.class || "")}>{props.children}</div>;
}

export function AlertLine(props: { tone?: "warn" | "err" | "ok"; children: JSX.Element }) {
  const tone = () => (props.tone === "err" ? "text-red-300" : props.tone === "ok" ? "text-emerald-300" : "text-amber-300");
  return (
    <div class="flex items-start gap-2 text-[11.5px] text-muted-foreground">
      <AlertTriangle class={"mt-0.5 size-3.5 shrink-0 " + tone()} />
      <span>{props.children}</span>
    </div>
  );
}

export { bytes, pct, ago };
