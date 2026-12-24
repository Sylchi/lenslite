import { For, Show, Switch, Match } from "solid-js";
import { resolveUiPath, resolveUiValue, testUiCondition, uiBool, uiText } from "@/lib/wasi-ui";
import { CardBox, HelpPopover, TimeAgo } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Fingerprint, Usb, RefreshCw, ScanLine, Trash2, ShieldCheck, CircleCheck, CircleX, PlugZap, Activity, KeyRound, Bell, Wifi, LogIn, QrCode, Send, Smartphone, Link2, Plus, LoaderCircle, CircleAlert, Info, Hash, Package, } from "lucide-solid";
const ICONS = {
    fingerprint: Fingerprint,
    usb: Usb,
    refresh: RefreshCw,
    scan: ScanLine,
    trash: Trash2,
    shield: ShieldCheck,
    check: CircleCheck,
    x: CircleX,
    plug: PlugZap,
    activity: Activity,
    key: KeyRound,
    bell: Bell,
    wifi: Wifi,
    login: LogIn,
    qr: QrCode,
    send: Send,
    smartphone: Smartphone,
    link: Link2,
    plus: Plus,
    alert: CircleAlert,
    info: Info,
    hash: Hash,
    package: Package,
};
const TONE_TEXT = {
    emerald: "text-emerald-400",
    blue: "text-blue-400",
    amber: "text-amber-400",
    violet: "text-violet-400",
    sky: "text-sky-400",
    red: "text-red-400",
    muted: "text-muted-foreground",
};
const CALLOUT_TONE = {
    error: "border-red-500/25 bg-red-500/10 text-red-200",
    warning: "border-amber-500/25 bg-amber-500/10 text-amber-200",
    success: "border-emerald-500/25 bg-emerald-500/10 text-emerald-200",
    info: "border-blue-500/25 bg-blue-500/10 text-blue-200",
};
const BADGE_TONE = {
    success: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
    error: "border-red-500/25 bg-red-500/10 text-red-300",
    warning: "border-amber-500/25 bg-amber-500/10 text-amber-300",
    info: "border-blue-500/25 bg-blue-500/10 text-blue-200",
    muted: "border-border bg-secondary/50 text-muted-foreground",
};
const GAP_CLASS = {
    0: "gap-0",
    1: "gap-1",
    1.5: "gap-1.5",
    2: "gap-2",
    2.5: "gap-2.5",
    3: "gap-3",
    4: "gap-4",
};
const SPACE_CLASS = {
    0: "space-y-0",
    1: "space-y-1",
    1.5: "space-y-1.5",
    2: "space-y-2",
    2.5: "space-y-2.5",
    3: "space-y-3",
    4: "space-y-4",
};
function UiIcon(props) {
    return (<Show when={props.name && ICONS[props.name]}>
      {(icon) => {
            const Icon = ICONS[props.name];
            return <Icon class={props.class || "size-3.5"}/>;
        }}
    </Show>);
}
function UiNode(props) {
    const c = () => props.context();
    const n = () => props.node || {};
    const visible = () => n().when === undefined || testUiCondition(n().when, c());
    const toneText = (tone) => TONE_TEXT[tone || ""] || "text-muted-foreground";
    const iconTone = () => toneText(n().iconTone || "muted");
    return (<Show when={visible()}>
      <Switch>
        <Match when={n().type === "stack"}>
          <div class={SPACE_CLASS[Number(n().gap ?? 3)] || "space-y-3"}>
            <For each={n().children || []}>
              {(child) => <UiNode node={child} context={props.context} onAction={props.onAction}/>}
            </For>
          </div>
        </Match>

        <Match when={n().type === "row"}>
          <div class={"flex items-center " + (GAP_CLASS[Number(n().gap ?? 2)] || "gap-2") + (n().wrap === false ? "" : " flex-wrap")}>
            <For each={n().children || []}>
              {(child) => <UiNode node={child} context={props.context} onAction={props.onAction}/>}
            </For>
          </div>
        </Match>

        <Match when={n().type === "grid"}>
          <div class={"grid " + (GAP_CLASS[Number(n().gap ?? 2)] || "gap-2") + " " + (Number(n().cols) === 3 ? "sm:grid-cols-3" : Number(n().cols) === 4 ? "sm:grid-cols-4" : "sm:grid-cols-2")}>
            <For each={n().children || []}>
              {(child) => <UiNode node={child} context={props.context} onAction={props.onAction}/>}
            </For>
          </div>
        </Match>

        <Match when={n().type === "panel"}>
          <div class="min-w-0 rounded-xl border border-border bg-background/50 p-3">
            <div class="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">{uiText(n().label, c())}</div>
            <div class="mt-1.5 flex items-center gap-2 text-[12.5px] font-medium">
              <Show when={n().statusDot !== undefined}>
                <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (uiBool(n().statusDot, c()) ? "bg-emerald-400" : "bg-zinc-500")}/>
              </Show>
              <span class="min-w-0 truncate font-mono font-medium text-foreground/90">{uiText(n().value, c())}</span>
            </div>
            <Show when={n().detail !== undefined}>
              <div class="mt-1 truncate text-[10.5px] leading-relaxed text-muted-foreground">{uiText(n().detail, c())}</div>
            </Show>
          </div>
        </Match>

        <Match when={n().type === "callout"}>
          <div class={"flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[11.5px] leading-relaxed " + (CALLOUT_TONE[n().tone || "info"] || CALLOUT_TONE.info)}>
            <Switch>
              <Match when={(n().tone || "info") === "error"}><CircleX class="mt-0.5 size-3.5 shrink-0"/></Match>
              <Match when={(n().tone || "info") === "warning"}><CircleAlert class="mt-0.5 size-3.5 shrink-0"/></Match>
              <Match when={(n().tone || "info") === "success"}><CircleCheck class="mt-0.5 size-3.5 shrink-0"/></Match>
              <Match when={(n().tone || "info") === "info"}><Info class="mt-0.5 size-3.5 shrink-0"/></Match>
            </Switch>
            <span class="min-w-0 flex-1">{uiText(n().text, c())}</span>
          </div>
        </Match>

        <Match when={n().type === "button"}>
          <Button variant={(n().variant || "outline")} size={(n().size || "sm")} disabled={uiBool(n().disabled, c()) || uiBool(n().pending, c())} title={n().title ? uiText(n().title, c()) : undefined} onClick={() => {
            if (n().action)
                void props.onAction(n().action, n());
        }}>
            <Show when={uiBool(n().pending, c())} fallback={<UiIcon name={n().icon} class="size-3.5"/>}>
              <LoaderCircle class="size-3.5 animate-spin"/>
            </Show>
            {uiText(n().label, c())}
          </Button>
        </Match>

        <Match when={n().type === "stats"}>
          <div class="grid gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
            <For each={n().items || []}>
              {(item) => (<div class="min-w-0 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
                  <div class="truncate text-[9.5px] tracking-wide text-muted-foreground uppercase">{uiText(item.label, c())}</div>
                  <div class={(item.mono ? "mt-0.5 truncate font-mono " : "mt-0.5 truncate ") + "text-[11.5px] text-foreground/90"}>
                    <Show when={item.format === "timeAgo"} fallback={<>{uiText(item.value, c())}</>}>
                      <TimeAgo ts={Number(resolveUiValue(item.value, c())) || null}/>
                    </Show>
                  </div>
                </div>)}
            </For>
          </div>
        </Match>

        <Match when={n().type === "table"}>
          <Show when={(() => {
            const rows = n().rows ? resolveUiValue(n().rows, c()) : resolveUiPath(c(), String(n().path || ""));
            return Array.isArray(rows) && rows.length > 0;
        })()}>
            <div class="thin-scroll overflow-x-auto rounded-xl border border-border">
              <table class="w-full min-w-[360px] text-left text-[11.5px]">
                <thead class="bg-secondary/35 text-[10px] tracking-wide text-muted-foreground uppercase">
                  <tr>
                    <For each={n().columns || []}>
                      {(column) => <th scope="col" class="px-3 py-1.5 font-medium">{uiText(column, c())}</th>}
                    </For>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border/60">
                  <For each={(n().rows ? resolveUiValue(n().rows, c()) : resolveUiPath(c(), String(n().path || ""))) || []}>
                    {(row) => (<tr>
                        <For each={n().row || []}>
                          {(cell) => (<td class="px-3 py-1.5">
                              <UiNode node={cell} context={() => ({ ...c(), row })} onAction={props.onAction}/>
                            </td>)}
                        </For>
                      </tr>)}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </Match>

        <Match when={n().type === "text"}>
          <span class={(n().mono ? "font-mono text-[11px] " : "text-[11.5px] ") +
            (n().tone === "strong" ? "text-foreground/85" : n().tone === "muted" ? "text-muted-foreground" : "text-foreground/80")}>
            {uiText(n().text, c())}
          </span>
        </Match>

        <Match when={n().type === "badge"}>
          <Show when={n().when === undefined || testUiCondition(n().when, c())} fallback={<Show when={n().fallback}>
                {(fallback) => (<UiNode node={fallback()} context={props.context} onAction={props.onAction}/>)}
              </Show>}>
            <Badge variant="outline" class={"h-5 gap-1 px-1.5 text-[10px] " + (BADGE_TONE[n().tone || "success"] || BADGE_TONE.success)}>
              <Show when={n().icon}>
                <UiIcon name={n().icon} class="size-3"/>
              </Show>
              {uiText(n().label, c())}
            </Badge>
          </Show>
        </Match>

        <Match when={n().type === "empty"}>
          <div class="rounded-xl border border-dashed border-border/80 bg-background/30 px-3 py-4 text-center text-[11.5px] leading-relaxed text-muted-foreground">{uiText(n().text, c())}</div>
        </Match>
      </Switch>
    </Show>);
}
export function WasiUiSurface(props) {
    const ui = () => props.ui;
    const c = () => props.context();
    const badgeVisible = () => {
        const badge = ui()?.badge;
        return !!badge && (badge.when === undefined || testUiCondition(badge.when, c()));
    };
    return (<Show when={ui()}>
      <CardBox title={<span class="flex items-center gap-2">
            <Show when={ui().icon}>
              <UiIcon name={ui().icon} class={"size-3.5 " + (TONE_TEXT[ui().iconTone || "emerald"] || TONE_TEXT.emerald)}/>
            </Show>
            {uiText(ui().title, c())}
            <Show when={badgeVisible()}>
              <Badge variant="outline" class={"h-5 gap-1 px-1.5 text-[10px] " + (BADGE_TONE[ui().badge.tone || "success"] || BADGE_TONE.success)}>
                <Show when={ui().badge.icon}>
                  <UiIcon name={ui().badge.icon} class="size-3"/>
                </Show>
                {uiText(ui().badge.label, c())}
              </Badge>
            </Show>
          </span>} right={<Show when={ui().help}>
            {(help) => (<HelpPopover title={help().title} label={help().label || "Help"}>
                <For each={help().paragraphs}>
                  {(paragraph, index) => <p class={index() ? "mt-2" : ""}>{paragraph}</p>}
                </For>
              </HelpPopover>)}
          </Show>}>
        <div class="space-y-3 p-4 sm:p-5">
          <UiNode node={ui().body} context={props.context} onAction={props.onAction}/>
        </div>
      </CardBox>
    </Show>);
}
