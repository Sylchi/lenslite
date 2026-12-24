import { For, Show, createSignal, onCleanup } from "solid-js";
import { Dynamic } from "solid-js/web";
import { STATUS_META, bytes, pct, ago, fullStamp, copyText } from "@/lib/core";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipPortal } from "@/components/ui/tooltip";
import { Popover, PopoverTrigger, PopoverContent, PopoverPortal } from "@/components/ui/popover";
import { Copy, Check, AlertTriangle, CircleHelp } from "lucide-solid";
/* Shared 1s ticker so every relative timestamp stays fresh. */
const [timeTick, setTimeTick] = createSignal(Date.now());
if (typeof window !== "undefined") {
    setInterval(() => setTimeTick(Date.now()), 1000);
}
export function TimeAgo(props) {
    const abs = () => (props.ts ? fullStamp(props.ts) : "—");
    const rel = () => {
        timeTick();
        return ago(props.ts);
    };
    return (<Show when={props.ts} fallback={<span class={props.class}>—</span>}>
      <Tooltip openDelay={120} closeDelay={0} placement="top">
        <TooltipTrigger as="span" title={abs()} class={"cursor-help underline decoration-muted-foreground/35 decoration-dotted underline-offset-2 " + (props.class || "")}>
          {rel()}
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent class="font-mono text-[10.5px]">
            {abs()}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </Show>);
}
export function HelpPopover(props) {
    return (<Popover placement={props.placement || "bottom"} gutter={6}>
      <PopoverTrigger type="button" aria-label={props.label || "Help"} title={props.label || "Help"} class={"grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground/65 transition-colors hover:bg-secondary/70 hover:text-foreground " + (props.class || "")}>
        <CircleHelp class="size-3.5"/>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent class={"p-3 text-[11.5px] leading-relaxed text-muted-foreground " + (props.width || "w-[min(340px,calc(100vw-24px))]")}>
          <Show when={props.title}>
            <div class="mb-1.5 text-[12px] font-medium text-foreground">{props.title}</div>
          </Show>
          {props.children}
        </PopoverContent>
      </PopoverPortal>
    </Popover>);
}
export const inputCls = "flex h-9 w-full min-w-0 rounded-lg border border-input/80 bg-background/45 px-2.5 py-1 text-[13px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/55 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-50";
export const selectCls = "flex h-9 w-full rounded-lg border border-input/80 bg-background/45 px-2.5 py-1 text-[13px] text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";
export const textareaCls = "flex w-full rounded-lg border border-input/80 bg-background/45 px-2.5 py-2 text-[13px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/55 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";
export const labelCls = "mb-1.5 block text-[11.5px] font-medium uppercase tracking-[0.1em] text-muted-foreground/85";
export function StatusPill(props) {
    const meta = () => STATUS_META[props.status] || STATUS_META.Pending;
    return (<span class="inline-flex items-center gap-1.5 text-[12px] font-medium text-foreground/80">
      <span class={"h-1.5 w-1.5 rounded-full " + meta().dot}/>
      {props.label || props.status}
    </span>);
}
export function Chip(props) {
    const interactive = () => typeof props.onClick === "function";
    return (<Dynamic component={interactive() ? "button" : "span"} type={interactive() ? "button" : undefined} title={props.title} aria-pressed={interactive() && props.active != null ? !!props.active : undefined} onClick={(e) => props.onClick?.(e)} class={"inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] transition-colors " +
            (props.active
                ? "bg-primary/15 text-primary "
                : "bg-secondary/35 text-muted-foreground ") +
            (interactive() ? "cursor-pointer hover:bg-secondary/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 " : "") +
            (props.class || "")}>
      {props.children}
    </Dynamic>);
}
export function SubTabs(props) {
    return (<div class="mb-4 flex w-fit max-w-full flex-wrap items-center gap-1 overflow-x-auto rounded-xl border border-border/70 bg-card/60 p-1" role="tablist" aria-label={props.label || "Sections"}>
      <For each={props.tabs || []}>
        {(tab) => (<button
            type="button"
            role="tab"
            aria-selected={props.value === tab.id}
            class={"inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 " +
                (props.value === tab.id ? "bg-secondary text-foreground shadow-sm" : "text-muted-foreground hover:bg-secondary/40 hover:text-foreground")}
            onClick={() => props.onChange?.(tab.id)}
        >
          <Show when={tab.icon}>{(Icon) => <Icon class="size-3.5" />}</Show>
          <span>{tab.label}</span>
          <Show when={tab.count != null}>
            <span class="rounded-full bg-background/70 px-1.5 py-px font-mono text-[9.5px] text-muted-foreground">{tab.count}</span>
          </Show>
        </button>)}
      </For>
    </div>);
}
export function Kbd(props) {
    return (<kbd class="rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
      {props.children}
    </kbd>);
}
export function PageHeader(props) {
    return (<div class="mb-5 flex flex-col gap-3 sm:mb-6 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
      <div class="min-w-0 flex-1">
        <h1 class="text-[22px] leading-tight font-semibold tracking-[-0.015em] text-foreground sm:text-[24px]">{props.title}</h1>
        <Show when={props.sub}>
          <p class="mt-1 max-w-3xl text-[12.5px] leading-relaxed text-muted-foreground">{props.sub}</p>
        </Show>
      </div>
      <Show when={props.actions}>
        <div class="flex flex-wrap items-center gap-1.5">{props.actions}</div>
      </Show>
    </div>);
}
export function StatCard(props) {
    return (<div class="rounded-2xl bg-card/75 px-4 py-3.5 transition-colors hover:bg-card">
      <div class="flex items-start justify-between gap-2">
        <span class="text-[11.5px] font-medium uppercase tracking-[0.12em] text-muted-foreground/85">{props.label}</span>
        <span class={props.tone || "text-muted-foreground"}>
          <Dynamic component={props.icon} class="size-4"/>
        </span>
      </div>
      <div class="mt-2.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span class="text-[25px] leading-none font-semibold tracking-[-0.02em] text-foreground">{props.value}</span>
        <Show when={props.sub}>
          <span class="text-[12px] text-muted-foreground">{props.sub}</span>
        </Show>
      </div>
    </div>);
}
export function UsageBar(props) {
    const width = () => pct(props.value);
    const color = () => props.tone ||
        (props.value >= 90 ? "bg-red-500/80" : props.value >= 70 ? "bg-amber-500/80" : "bg-blue-500/80");
    return (<div>
      <div class="mb-1.5 flex justify-between gap-2 text-[11.5px] text-muted-foreground/85">
        <span>{props.label}</span>
        <span class="truncate font-mono text-muted-foreground/80">{props.text}</span>
      </div>
      <div class="h-1.5 overflow-hidden rounded-full bg-secondary/70">
        <div class={"h-full rounded-full transition-all " + color()} style={{ width: width() }}/>
      </div>
    </div>);
}
export function EmptyState(props) {
    return (<div class="flex flex-col items-center justify-center rounded-2xl bg-card/45 px-6 py-14 text-center">
      <div class="mb-3 grid size-11 place-items-center rounded-xl bg-secondary/55 text-muted-foreground">
        <Dynamic component={props.icon} class="size-5"/>
      </div>
      <div class="text-[14px] font-medium text-foreground">{props.title}</div>
      <div class="mt-1 max-w-md text-[12.5px] leading-relaxed text-muted-foreground">{props.body}</div>
      <Show when={props.children}>
        <div class="mt-4 flex flex-wrap items-center justify-center gap-2">{props.children}</div>
      </Show>
    </div>);
}
export function CardBox(props) {
    return (<div class={"ui-surface overflow-hidden " + (props.class || "")}>
      <Show when={props.title || props.right}>
        <div class="flex items-center justify-between gap-3 px-4 pt-3.5 pb-2">
          <span class="min-w-0 text-[12.5px] font-medium text-foreground">{props.title}</span>
          <Show when={props.right}>{props.right}</Show>
        </div>
      </Show>
      <div class={props.bodyClass}>{props.children}</div>
    </div>);
}
export function Kv(props) {
    return (<div class="flex items-start justify-between gap-3 text-[11.5px]">
      <dt class="shrink-0 text-muted-foreground">{props.k}</dt>
      <dd class={"min-w-0 truncate text-right text-foreground/85 " + (props.mono ? "font-mono text-[11px]" : "")}>{props.children}</dd>
    </div>);
}
export function CopyButton(props) {
    const [copied, setCopied] = createSignal(false);
    let timer;
    onCleanup(() => clearTimeout(timer));
    return (<Button variant="ghost" size="icon-sm" title={copied() ? "Copied" : props.label || "Copy"} aria-label={props.label || "Copy"} class={"size-6 text-muted-foreground hover:text-foreground " + (copied() ? "text-emerald-400 hover:text-emerald-300 " : "") + (props.class || "")} onClick={(e) => {
            e.stopPropagation();
            void copyText(props.text, props.label || "Copied to clipboard");
            setCopied(true);
            clearTimeout(timer);
            timer = setTimeout(() => setCopied(false), 1300);
        }}>
      <Show when={copied()} fallback={<Copy class="size-3"/>}>
        <Check class="size-3"/>
      </Show>
    </Button>);
}
export function CopyChip(props) {
    return (<span class="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-background/50 pr-1 font-mono text-[10.5px] text-muted-foreground">
      <span class="truncate px-2 py-1">{props.display || props.text}</span>
      <button type="button" class="shrink-0 rounded-md p-1 text-muted-foreground/75 transition-colors hover:bg-secondary hover:text-foreground" title="Copy" onClick={(e) => {
            e.stopPropagation();
            void copyText(props.text, props.copyLabel || "Copied to clipboard");
        }}>
        <Copy class="size-3"/>
      </button>
    </span>);
}
export function EventDot(props) {
    return <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (props.class || "mt-1.5 ") + (props.kind === "Warning" ? "bg-amber-400" : "bg-emerald-400")}/>;
}
export function ReadyBars(props) {
    const count = () => Math.max(props.total, 1);
    return (<div class="flex items-center gap-2">
      <span class="flex gap-[3px]">
        <For each={Array.from({ length: count() })}>
          {(_, i) => <span class={"h-3 w-[5px] rounded-[2px] " + (i() < props.ready ? "bg-emerald-400" : "bg-secondary")}/>}
        </For>
      </span>
      <span class={"font-mono text-[11.5px] " + (props.ready === props.total && props.total > 0 ? "text-muted-foreground" : "text-amber-400")}>
        {props.ready}/{props.total}
      </span>
    </div>);
}
export function IconBadge(props) {
    return (<span class={"grid size-7 shrink-0 place-items-center rounded-lg " + (props.tone || "bg-secondary/60 text-muted-foreground") + " " + (props.class || "")}>
      {props.children}
    </span>);
}
export function SectionTitle(props) {
    return <div class={"text-[10px] font-semibold tracking-wider text-muted-foreground uppercase " + (props.class || "")}>{props.children}</div>;
}
export function AlertLine(props) {
    const tone = () => (props.tone === "err" ? "text-red-300" : props.tone === "ok" ? "text-emerald-300" : "text-amber-300");
    return (<div class="flex items-start gap-2 text-[11.5px] text-muted-foreground">
      <AlertTriangle class={"mt-0.5 size-3.5 shrink-0 " + tone()}/>
      <span>{props.children}</span>
    </div>);
}
export { bytes, pct, ago };
