/* Trusted shell overlays rendered above every view.
 *
 * Only host modules import the overlay API (`@/lib/overlays`); WASI apps cannot
 * emit, open or close these surfaces. Gating overlays use an alert dialog role
 * and cannot be dismissed by clicking outside. General overlays use the regular
 * dialog primitive with standard Escape and button dismissal. */
import { For, Show, Switch, Match, createSignal } from "solid-js";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AlertDialogContent, AlertDialogTitle, AlertDialogDescription } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { inputCls, textareaCls } from "@/components/common";
import { activeOverlay, dismissOverlay, finishOverlay, } from "@/lib/overlays";
import { ShieldCheck, Fingerprint, ScanLine, KeyRound, LoaderCircle, AlertTriangle, FileSignature, Phone, PhoneOff, Video, CheckCircle2, Info, XCircle, Send, MessageSquareReply, LockKeyhole, } from "lucide-solid";
function errorMessage(e) {
    return e && typeof e === "object" && "message" in e ? String(e.message) : String(e || "");
}
function ErrorBanner(props) {
    return (<div role="alert" class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11.5px] leading-relaxed text-red-200">
      <AlertTriangle class="mt-0.5 size-3.5 shrink-0"/>
      <span class="min-w-0 break-words">{props.message}</span>
    </div>);
}
function IdentityOverlay(props) {
    const req = () => props.overlay.request;
    const [busy, setBusy] = createSignal("");
    const [error, setError] = createSignal("");
    const [otpCode, setOtpCode] = createSignal("");
    async function run(method) {
        if (busy())
            return;
        const overlay = props.overlay;
        const request = req();
        if (method === "fingerprint") {
            if (!request.fingerprint)
                return;
            setBusy(method);
            setError("");
            try {
                const ok = await request.fingerprint();
                if (ok)
                    finishOverlay(overlay.id, { ok: true, method });
                else
                    setError("Fingerprint was not recognised. Touch the reader again or use another method.");
            }
            catch (e) {
                setError(errorMessage(e) || "Fingerprint verification failed.");
            }
            finally {
                setBusy("");
            }
            return;
        }
        if (method === "platform") {
            const platform = request.platform;
            if (!platform)
                return;
            setBusy(method);
            setError("");
            try {
                const ok = await platform.verify();
                if (ok)
                    finishOverlay(overlay.id, { ok: true, method });
                else
                    setError("Device biometric verification was not completed.");
            }
            catch (e) {
                const msg = errorMessage(e) || "Device biometric verification failed.";
                setError(/not allowed|cancelled|canceled/i.test(msg) ? "Biometric prompt was cancelled or timed out." : msg);
            }
            finally {
                setBusy("");
            }
            return;
        }
        if (method === "device") {
            const device = request.device;
            if (!device)
                return;
            setBusy(method);
            setError("");
            try {
                const ok = await device.verify();
                if (ok)
                    finishOverlay(overlay.id, { ok: true, method });
                else
                    setError("Device approval was not completed.");
            }
            catch (e) {
                setError(errorMessage(e) || "Device approval failed.");
            }
            finally {
                setBusy("");
            }
            return;
        }
        if (method === "otp") {
            const otp = request.otp;
            if (!otp)
                return;
            const code = otpCode().trim();
            if (code.length !== otp.length) {
                setError("Enter the " + otp.length + "-character code.");
                return;
            }
            setBusy(method);
            setError("");
            try {
                const ok = await otp.verify(code);
                if (ok)
                    finishOverlay(overlay.id, { ok: true, method });
                else
                    setError("That one-time code was not accepted. Check it and try again.");
            }
            catch (e) {
                setError(errorMessage(e) || "The one-time code could not be verified.");
            }
            finally {
                setBusy("");
            }
            return;
        }
        const key = request.securityKey;
        if (!key)
            return;
        setBusy(method);
        setError("");
        try {
            const ok = await key.verify();
            if (ok)
                finishOverlay(overlay.id, { ok: true, method });
            else
                setError("Security key verification was not completed.");
        }
        catch (e) {
            setError(errorMessage(e) || "Security key verification failed.");
        }
        finally {
            setBusy("");
        }
    }
    return (<AlertDialogContent layer="top" class="gap-0 overflow-hidden p-0 sm:max-w-[440px]" onPointerDownOutside={(e) => e.preventDefault()} onEscapeKeyDown={(e) => e.preventDefault()}>
      <div class="flex items-start gap-3 border-b border-border px-5 py-4">
        <span class="grid size-9 shrink-0 place-items-center rounded-lg border border-blue-500/25 bg-blue-500/10 text-blue-300">
          <ShieldCheck class="size-[18px]"/>
        </span>
        <div class="min-w-0 flex-1">
          <AlertDialogTitle class="text-[14px] leading-snug font-semibold text-foreground">
            This app wants to verify your identity
          </AlertDialogTitle>
          <AlertDialogDescription class="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
            <span class="font-medium text-foreground/85">{req().appName}</span>
            <Show when={req().action}>{" · "}{req().action}</Show>
            <Show when={req().reason}>
              <span class="mt-1 block">{req().reason}</span>
            </Show>
          </AlertDialogDescription>
        </div>
      </div>

      <div class="thin-scroll max-h-[62vh] space-y-2.5 overflow-y-auto px-5 py-4">
        <Show when={req().methods.length > 1}>
          <div class="text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">Choose a verification method</div>
        </Show>

        <Show when={req().methods.includes("platform") && req().platform}>
          <div class="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] p-3">
            <span class="grid size-8 shrink-0 place-items-center rounded-md border border-amber-500/25 bg-amber-500/10 text-amber-300">
              <Fingerprint class="size-4"/>
            </span>
            <div class="min-w-0 flex-1">
              <div class="text-[12px] font-medium text-foreground">{req().platform.label || "Device biometrics"}</div>
              <div class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {req().platform.hint || "Use Touch ID, Windows Hello or your device's screen lock."}
              </div>
            </div>
            <Button size="sm" disabled={!!busy()} onClick={() => void run("platform")}>
              <Show when={busy() === "platform"} fallback={<Fingerprint class="size-3.5"/>}>
                <LoaderCircle class="size-3.5 animate-spin"/>
              </Show>
              {busy() === "platform" ? "Waiting for biometrics…" : "Use device biometrics"}
            </Button>
          </div>
        </Show>

        <Show when={req().methods.includes("fingerprint")}>
          <div class="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/40 p-3">
            <span class="grid size-8 shrink-0 place-items-center rounded-md border border-emerald-500/25 bg-emerald-500/10 text-emerald-300">
              <Fingerprint class="size-4"/>
            </span>
            <div class="min-w-0 flex-1">
              <div class="text-[12px] font-medium text-foreground">Fingerprint reader</div>
              <div class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                Touch your enrolled finger on the connected Goodix reader.
              </div>
            </div>
            <Button size="sm" disabled={!!busy()} onClick={() => void run("fingerprint")}>
              <Show when={busy() === "fingerprint"} fallback={<ScanLine class="size-3.5"/>}>
                <LoaderCircle class="size-3.5 animate-spin"/>
              </Show>
              {busy() === "fingerprint" ? "Waiting for finger…" : "Verify fingerprint"}
            </Button>
          </div>
        </Show>

        <Show when={req().methods.includes("device") && req().device}>
          <div class="flex flex-wrap items-center gap-3 rounded-lg border border-blue-500/25 bg-blue-500/[0.06] p-3">
            <span class="grid size-8 shrink-0 place-items-center rounded-md border border-blue-500/25 bg-blue-500/10 text-blue-300">
              <ShieldCheck class="size-4"/>
            </span>
            <div class="min-w-0 flex-1">
              <div class="text-[12px] font-medium text-foreground">{req().device.label || "Approve on this device"}</div>
              <div class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {req().device.hint || "Confirm with this device's fixed identity key. No fingerprint reader is required."}
              </div>
            </div>
            <Button size="sm" variant="outline" disabled={!!busy()} onClick={() => void run("device")}>
              <Show when={busy() === "device"} fallback={<ShieldCheck class="size-3.5"/>}>
                <LoaderCircle class="size-3.5 animate-spin"/>
              </Show>
              {busy() === "device" ? "Approving…" : "Approve on this device"}
            </Button>
          </div>
        </Show>

        <Show when={req().methods.includes("otp") && req().otp}>
          {(otp) => (<div class="rounded-lg border border-border bg-background/40 p-3">
              <div class="flex items-center gap-2">
                <span class="grid size-8 shrink-0 place-items-center rounded-md border border-violet-500/25 bg-violet-500/10 text-violet-300">
                  <LockKeyhole class="size-4"/>
                </span>
                <div class="min-w-0 flex-1">
                  <div class="text-[12px] font-medium text-foreground">{otp().label || "One-time code"}</div>
                  <div class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                    {otp().hint || "Enter the " + otp().length + "-character code from your authenticator."}
                  </div>
                </div>
              </div>
              <div class="mt-2.5 flex items-center gap-2">
                <input class={inputCls + " h-8 min-w-0 flex-1 font-mono text-[12px] tracking-[0.18em]"} value={otpCode()} placeholder={otp().placeholder || "Code"} autocomplete="one-time-code" inputmode="numeric" maxlength={otp().length} aria-label={otp().label || "One-time code"} onInput={(e) => setOtpCode(e.currentTarget.value.replace(/\s+/g, ""))} onKeyDown={(e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    void run("otp");
                }
            }}/>
                <Button size="sm" disabled={!!busy() || otpCode().trim().length !== otp().length} onClick={() => void run("otp")}>
                  <Show when={busy() === "otp"} fallback={<ShieldCheck class="size-3.5"/>}>
                    <LoaderCircle class="size-3.5 animate-spin"/>
                  </Show>
                  {busy() === "otp" ? "Checking…" : "Verify code"}
                </Button>
              </div>
            </div>)}
        </Show>

        <Show when={req().methods.includes("security-key") && req().securityKey}>
          {(key) => (<div class="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/40 p-3">
              <span class="grid size-8 shrink-0 place-items-center rounded-md border border-amber-500/25 bg-amber-500/10 text-amber-300">
                <KeyRound class="size-4"/>
              </span>
              <div class="min-w-0 flex-1">
                <div class="text-[12px] font-medium text-foreground">{key().label || "Security key"}</div>
                <div class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {key().hint || "Insert or tap your security key, then approve the browser prompt."}
                </div>
              </div>
              <Button size="sm" variant="outline" disabled={!!busy()} onClick={() => void run("security-key")}>
                <Show when={busy() === "security-key"} fallback={<KeyRound class="size-3.5"/>}>
                  <LoaderCircle class="size-3.5 animate-spin"/>
                </Show>
                {busy() === "security-key" ? "Waiting for key…" : "Use security key"}
              </Button>
            </div>)}
        </Show>

        <Show when={error()}>
          <ErrorBanner message={error()}/>
        </Show>
      </div>

      <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
        <span class="text-[10.5px] leading-snug text-muted-foreground">Verification stays on this device.</span>
        <Button variant="outline" size="sm" onClick={() => dismissOverlay(props.overlay.id)}>Cancel</Button>
      </div>
    </AlertDialogContent>);
}
function TransactionOverlay(props) {
    const req = () => props.overlay.request;
    const irreversible = () => req().irreversible !== false;
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal("");
    async function hostIdentityCheck() {
        const devices = await import("@/lib/devices");
        return await devices.requireIdentity(req().title || req().action || "signing this transaction");
    }
    async function confirm() {
        if (busy())
            return;
        setBusy(true);
        setError("");
        const overlay = props.overlay;
        const request = req();
        try {
            const verify = request.verifyIdentity || (request.requireIdentity ? hostIdentityCheck : null);
            if (verify) {
                const ok = await verify();
                if (!ok) {
                    setError("Identity verification was not completed. This transaction was not signed.");
                    return;
                }
            }
            finishOverlay(overlay.id, { ok: true, confirmedAt: Date.now() });
        }
        catch (e) {
            setError(errorMessage(e) || "Identity verification failed. This transaction was not signed.");
        }
        finally {
            setBusy(false);
        }
    }
    const fieldTone = (tone) => tone === "danger" ? "text-red-300" : tone === "warn" ? "text-amber-300" : tone === "muted" ? "text-muted-foreground" : "text-foreground/90";
    return (<AlertDialogContent layer="raised" class="gap-0 overflow-hidden p-0 sm:max-w-[460px]" onPointerDownOutside={(e) => e.preventDefault()} onEscapeKeyDown={(e) => e.preventDefault()}>
      <div class="flex items-start gap-3 border-b border-border px-5 py-4">
        <span class={"grid size-9 shrink-0 place-items-center rounded-lg border " + (irreversible() ? "border-red-500/30 bg-red-500/10 text-red-300" : "border-blue-500/25 bg-blue-500/10 text-blue-300")}>
          <FileSignature class="size-[18px]"/>
        </span>
        <div class="min-w-0 flex-1">
          <AlertDialogTitle class="text-[14px] leading-snug font-semibold text-foreground">
            {req().title || "Sign this transaction?"}
          </AlertDialogTitle>
          <AlertDialogDescription class="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
            <Show when={req().appName} fallback="Review the details before approving.">
              <span class="font-medium text-foreground/85">{req().appName}</span> is requesting a signature.
            </Show>
          </AlertDialogDescription>
        </div>
      </div>

      <div class="thin-scroll max-h-[62vh] space-y-3 overflow-y-auto px-5 py-4">
        <div class="rounded-lg border border-border bg-background/40 p-3">
          <div class="text-[12.5px] leading-snug font-medium text-foreground">{req().action}</div>
          <Show when={req().description}>
            <p class="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">{req().description}</p>
          </Show>
        </div>

        <Show when={req().fields && req().fields.length}>
          <div class="overflow-hidden rounded-lg border border-border">
            <For each={req().fields}>
              {(field) => (<div class="flex items-start justify-between gap-3 border-b border-border/60 px-3 py-2 text-[11.5px] last:border-0">
                  <span class="shrink-0 text-muted-foreground">{field.label}</span>
                  <span class={"min-w-0 text-right break-all " + (field.mono ? "font-mono " : "") + fieldTone(field.tone)}>
                    {field.value}
                  </span>
                </div>)}
            </For>
          </div>
        </Show>

        <Show when={irreversible()}>
          <div class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-red-200">
            <AlertTriangle class="mt-0.5 size-3.5 shrink-0"/>
            <span>
              <span class="font-medium text-red-100">This is irreversible.</span>{" "}
              Once signed, this transaction cannot be cancelled or reversed.
            </span>
          </div>
        </Show>

        <Show when={req().requireIdentity || req().verifyIdentity}>
          <div class="flex items-start gap-2 rounded-lg border border-border bg-background/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            <ShieldCheck class="mt-0.5 size-3.5 shrink-0 text-emerald-400"/>
            <span>Identity verification runs before the signature is released.</span>
          </div>
        </Show>

        <Show when={error()}>
          <ErrorBanner message={error()}/>
        </Show>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button variant="outline" size="sm" disabled={busy()} onClick={() => dismissOverlay(props.overlay.id)}>
          {req().cancelLabel || "Cancel"}
        </Button>
        <Button size="sm" variant={irreversible() ? "destructive" : "default"} disabled={busy()} onClick={() => void confirm()}>
          <Show when={busy()} fallback={<FileSignature class="size-3.5"/>}>
            <LoaderCircle class="size-3.5 animate-spin"/>
          </Show>
          {busy() ? "Verifying…" : req().confirmLabel || (irreversible() ? "Sign transaction" : "Confirm")}
        </Button>
      </div>
    </AlertDialogContent>);
}
function IncomingCallOverlay(props) {
    const req = () => props.overlay.request;
    const [busy, setBusy] = createSignal("");
    const [error, setError] = createSignal("");
    const video = () => req().kind === "video";
    async function accept() {
        if (busy())
            return;
        setBusy("accept");
        setError("");
        const overlay = props.overlay;
        try {
            await req().onAccept?.();
            finishOverlay(overlay.id, { accepted: true, declined: false });
        }
        catch (e) {
            setError(errorMessage(e) || "Could not accept the call.");
            setBusy("");
        }
    }
    return (<DialogContent layer="overlay" showCloseButton={false} class="gap-0 overflow-hidden p-0 sm:max-w-[400px]" onPointerDownOutside={(e) => e.preventDefault()} onEscapeKeyDown={(e) => {
            if (busy())
                e.preventDefault();
        }}>
      <div class="relative overflow-hidden px-5 pt-6 pb-5 text-center">
        <div class="pointer-events-none absolute top-0 left-1/2 h-32 w-56 -translate-x-1/2 -translate-y-1/2 rounded-full bg-emerald-500/10 blur-3xl"/>
        <div class="relative mx-auto grid size-16 place-items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 ring-8 ring-emerald-500/5">
          <Show when={video()} fallback={<Phone class="size-7 animate-pulse"/>}>
            <Video class="size-7 animate-pulse"/>
          </Show>
        </div>
        <div class="mt-3 text-[10.5px] font-medium tracking-wider text-emerald-300 uppercase">
          Incoming {video() ? "video" : "audio"} call
        </div>
        <DialogTitle class="mt-1 text-[17px] leading-snug font-semibold text-foreground">
          {req().callerName}
        </DialogTitle>
        <DialogDescription class="mt-1 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-[11.5px] text-muted-foreground">
          <Show when={req().callerDetail}>
            <span>{req().callerDetail}</span>
          </Show>
          <Show when={req().appName}>
            <Badge variant="outline" class="h-5 border-border bg-secondary/50 px-1.5 text-[10px] font-normal text-muted-foreground">
              {req().appName}
            </Badge>
          </Show>
        </DialogDescription>
      </div>

      <Show when={error()}>
        <div class="px-5 pb-3"><ErrorBanner message={error()}/></div>
      </Show>

      <div class="grid grid-cols-2 gap-2 border-t border-border px-5 py-4">
        <Button variant="outline" disabled={!!busy()} class="border-red-500/30 text-red-200 hover:bg-red-500/10 hover:text-red-100" onClick={() => dismissOverlay(props.overlay.id)}>
          <PhoneOff class="size-4"/>Decline
        </Button>
        <Button disabled={!!busy()} class="bg-emerald-600 text-white hover:bg-emerald-500" onClick={() => void accept()}>
          <Show when={busy() === "accept"} fallback={<Phone class="size-4"/>}>
            <LoaderCircle class="size-4 animate-spin"/>
          </Show>
          {busy() === "accept" ? "Connecting…" : "Accept"}
        </Button>
      </div>
    </DialogContent>);
}
const NOTIFICATION_TONE = {
    info: { tile: "border-blue-500/25 bg-blue-500/10 text-blue-300", icon: Info },
    ok: { tile: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300", icon: CheckCircle2 },
    warn: { tile: "border-amber-500/25 bg-amber-500/10 text-amber-300", icon: AlertTriangle },
    err: { tile: "border-red-500/25 bg-red-500/10 text-red-300", icon: XCircle },
};
function NotificationOverlay(props) {
    const req = () => props.overlay.request;
    const tone = () => NOTIFICATION_TONE[req().tone || "info"] || NOTIFICATION_TONE.info;
    const actions = () => req().actions || [];
    return (<DialogContent layer="overlay" showCloseButton={false} class="gap-0 overflow-hidden p-0 sm:max-w-[440px]">
      <div class="flex items-start gap-3 px-5 pt-5 pb-4">
        <span class={"grid size-9 shrink-0 place-items-center rounded-lg border " + tone().tile}>
          {(() => {
            const Icon = tone().icon;
            return <Icon class="size-[18px]"/>;
        })()}
        </span>
        <div class="min-w-0 flex-1">
          <Show when={req().appName}>
            <div class="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">{req().appName}</div>
          </Show>
          <DialogTitle class="mt-0.5 text-[14px] leading-snug font-semibold text-foreground">{req().title}</DialogTitle>
          <Show when={req().body}>
            <DialogDescription class="mt-1 text-[11.5px] leading-relaxed break-words text-muted-foreground">
              {req().body}
            </DialogDescription>
          </Show>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Show when={actions().length > 0}>
          <Button variant="outline" size="sm" onClick={() => dismissOverlay(props.overlay.id)}>
            {req().dismissLabel || "Dismiss"}
          </Button>
          <For each={actions()}>
            {(action) => (<Button size="sm" variant={action.variant || (action.primary ? "default" : "outline")} onClick={() => finishOverlay(props.overlay.id, { action: action.id, dismissed: false })}>
                {action.label}
              </Button>)}
          </For>
        </Show>
        <Show when={actions().length === 0}>
          <Button size="sm" onClick={() => dismissOverlay(props.overlay.id)}>
            {req().dismissLabel || "OK"}
          </Button>
        </Show>
      </div>
    </DialogContent>);
}
function ReplyOverlay(props) {
    const req = () => props.overlay.request;
    const maxLength = () => Math.max(1, Math.round(req().maxLength || 2000));
    const [text, setText] = createSignal("");
    function submit() {
        const value = text().trim();
        if (!value)
            return;
        finishOverlay(props.overlay.id, { ok: true, text: value });
    }
    return (<DialogContent layer="overlay" showCloseButton={false} class="gap-0 overflow-hidden p-0 sm:max-w-[500px]">
      <div class="flex items-start gap-3 border-b border-border px-5 py-4">
        <span class="grid size-9 shrink-0 place-items-center rounded-lg border border-blue-500/25 bg-blue-500/10 text-blue-300">
          <MessageSquareReply class="size-[18px]"/>
        </span>
        <div class="min-w-0 flex-1">
          <DialogTitle class="text-[14px] leading-snug font-semibold text-foreground">
            {req().title || "Reply to " + req().to}
          </DialogTitle>
          <DialogDescription class="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
            <Show when={req().appName}>
              <span class="font-medium text-foreground/85">{req().appName}</span>
              {" · "}
            </Show>
            Replying to {req().to}
          </DialogDescription>
        </div>
      </div>

      <div class="thin-scroll max-h-[68vh] space-y-3 overflow-y-auto px-5 py-4">
        <div class="rounded-lg border border-border bg-secondary/30 px-3 py-2">
          <div class="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Original message</div>
          <div class="mt-1 max-h-32 overflow-y-auto text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-foreground/80">
            {req().message}
          </div>
        </div>
        <div>
          <textarea class={textareaCls + " thin-scroll min-h-[104px] resize-y text-[12px] leading-relaxed"} value={text()} maxlength={maxLength()} placeholder={req().placeholder || "Write a reply…"} aria-label="Reply text" autofocus onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                submit();
            }
        }}/>
          <div class="mt-1 flex items-center justify-between text-[10px] text-muted-foreground">
            <span>Ctrl/⌘ + Enter to send</span>
            <span class="font-mono">{text().length}/{maxLength()}</span>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button variant="outline" size="sm" onClick={() => dismissOverlay(props.overlay.id)}>
          {req().cancelLabel || "Cancel"}
        </Button>
        <Button size="sm" disabled={!text().trim()} onClick={submit}>
          <Send class="size-3.5"/>{req().submitLabel || "Send reply"}
        </Button>
      </div>
    </DialogContent>);
}
export function ShellOverlays() {
    const current = () => activeOverlay();
    return (<Show when={current()} keyed>
      {(overlay) => (<Dialog open={true} onOpenChange={(open) => {
                if (!open)
                    dismissOverlay(overlay.id);
            }}>
          <Switch fallback={null}>
            <Match when={overlay.kind === "identity"}>
              <IdentityOverlay overlay={overlay}/>
            </Match>
            <Match when={overlay.kind === "transaction"}>
              <TransactionOverlay overlay={overlay}/>
            </Match>
            <Match when={overlay.kind === "incoming-call"}>
              <IncomingCallOverlay overlay={overlay}/>
            </Match>
            <Match when={overlay.kind === "notification"}>
              <NotificationOverlay overlay={overlay}/>
            </Match>
            <Match when={overlay.kind === "reply"}>
              <ReplyOverlay overlay={overlay}/>
            </Match>
          </Switch>
        </Dialog>)}
    </Show>);
}
