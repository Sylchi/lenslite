import { For } from "solid-js";
import { toasts, dismissToast } from "@/lib/toast";
import { CheckCircle2, Info, AlertTriangle, XCircle, X } from "lucide-solid";
export function Toasts() {
    return (<div role="status" aria-live="polite" aria-relevant="additions text" class="pointer-events-none fixed right-4 bottom-[calc(env(safe-area-inset-bottom,0px)+148px)] z-[100] flex w-[340px] max-w-[calc(100vw-2rem)] flex-col gap-2 md:bottom-[104px]">
      <For each={toasts()}>
        {(t) => {
            const tone = t.kind === "ok"
                ? "border-emerald-500/30 text-emerald-200"
                : t.kind === "err"
                    ? "border-red-500/35 text-red-200"
                    : t.kind === "warn"
                        ? "border-amber-500/35 text-amber-200"
                        : "border-blue-500/30 text-blue-100";
            const Icon = t.kind === "ok" ? CheckCircle2 : t.kind === "err" ? XCircle : t.kind === "warn" ? AlertTriangle : Info;
            return (<div class={"toast-in pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-popover/95 px-3 py-2.5 shadow-lg backdrop-blur " + tone}>
              <Icon class="mt-0.5 size-4 shrink-0"/>
              <div class="min-w-0 flex-1 text-[12.5px] leading-snug break-words">{t.message}</div>
              <button class="shrink-0 text-muted-foreground hover:text-foreground" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
                <X class="size-3.5"/>
              </button>
            </div>);
        }}
      </For>
    </div>);
}
