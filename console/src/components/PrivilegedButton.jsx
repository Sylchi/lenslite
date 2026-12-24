import { Show, createSignal } from "solid-js";
import { Button } from "@/components/ui/button";
import { Fingerprint, ShieldCheck, LoaderCircle } from "lucide-solid";
import { requireIdentity } from "@/lib/devices";
import { toast } from "@/lib/toast";

/** Button for privileged/identity actions.
 *
 * Runs a shell-owned fingerprint or platform-biometric verification before the
 * action fires, unlocks a 10 minute privileged session on success, and carries
 * a visible fingerprint badge so identity-sensitive controls are distinct from
 * ordinary UI. */
export function PrivilegedButton(props) {
    const [busy, setBusy] = createSignal(false);
    async function onClick(ev) {
        ev?.preventDefault?.();
        if (busy() || props.disabled)
            return;
        setBusy(true);
        try {
            const ok = await requireIdentity(props.action || props.reason || "performing this action");
            if (!ok) {
                toast("Identity verification is required for this action", "warn");
                return;
            }
            await props.onClick?.(ev);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setBusy(false);
        }
    }
    return (
        <Button
            type={props.type || "button"}
            variant={props.variant || "outline"}
            size={props.size || "sm"}
            class={
                "relative gap-1.5 border-amber-500/35 bg-amber-500/[0.06] text-amber-100 hover:border-amber-400/60 hover:bg-amber-500/10 " +
                (props.class || "")
            }
            title={props.title || props.action || "Requires identity verification"}
            disabled={props.disabled || busy()}
            onClick={(ev) => void onClick(ev)}
        >
            <Show when={busy()} fallback={<Fingerprint class="size-3.5 shrink-0 text-amber-300" />}>
                <LoaderCircle class="size-3.5 shrink-0 animate-spin text-amber-300" />
            </Show>
            {props.children}
            <ShieldCheck class="size-3 shrink-0 text-amber-300/70" aria-hidden="true" />
        </Button>
    );
}
