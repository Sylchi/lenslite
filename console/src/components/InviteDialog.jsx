import { For, Show, createSignal, createEffect, onMount, onCleanup } from "solid-js";
import { S } from "@/lib/store";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { QrCode } from "@/components/QrCode";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { inputCls, textareaCls, CopyChip, labelCls } from "@/components/common";
import { inviteDialog, closeInvite } from "@/lib/ui";
import { createInvite, joinWithInvite, submitManualJoin, submitManualAccept, thisDevicePushCapability } from "@/lib/devices";
import { nfcWrite, nfcSupported } from "@/lib/nfc";
import { bluetoothSupported, bluetoothScanNearby, bluetoothCancel, hostInviteOverBluetooth, joinInviteOverBluetooth } from "@/lib/bluetooth";
import { copyText, shareContent } from "@/lib/core";
import { toast } from "@/lib/toast";
import { QrCode as QrIcon, Fingerprint, Share2, Nfc, Link2, LoaderCircle, ShieldCheck, UserPlus, LogIn, Smartphone, CheckCircle2, CircleAlert, Bluetooth } from "lucide-solid";

function InviteContent(props) {
    const req = () => props.request || {};
    const [tab, setTab] = createSignal(req().tab === "join" ? "join" : "invite");
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal("");
    const [invite, setInvite] = createSignal(null);
    const [joinCode, setJoinCode] = createSignal("");
    const [joinBusy, setJoinBusy] = createSignal(false);
    const [joinResult, setJoinResult] = createSignal(null);
    const [acceptCode, setAcceptCode] = createSignal("");
    const [manualJoin, setManualJoin] = createSignal("");
    const [manualAccept, setManualAccept] = createSignal("");
    const [nfcBusy, setNfcBusy] = createSignal(false);
    const [btBusy, setBtBusy] = createSignal("");
    const [btScope, setBtScope] = createSignal("");
    const [btStatus, setBtStatus] = createSignal("");
    const [btError, setBtError] = createSignal("");
    const [btDevices, setBtDevices] = createSignal([]);
    const [btResult, setBtResult] = createSignal(null);
    const btReady = () => bluetoothSupported();
    let disposed = false;
    let btSeq = 0;
    onCleanup(() => {
        disposed = true;
        btSeq += 1;
        if (btBusy())
            void bluetoothCancel();
    });

    onMount(() => {
        if (req().code) {
            setTab("join");
            setJoinCode(String(req().code));
        }
        // Reuse a still-waiting invite from this session, if any.
        if (tab() === "invite") {
            const waiting = (S.invites || []).find((i) => i.direction === "invite" && i.status === "waiting" && i.link);
            if (waiting)
                setInvite({ link: waiting.link, code: waiting.code, id: waiting.id, pushWarning: waiting.pushReady ? "" : "Push doorbell unavailable — share the link/code directly." });
        }
    });
    createEffect(() => {
        if (req().tab === "join" && req().code && !joinCode())
            setJoinCode(String(req().code));
    });

    async function makeInvite() {
        if (busy())
            return;
        setBusy(true);
        setError("");
        try {
            const res = await createInvite();
            if (!res?.ok) {
                setError(res?.error || "Could not create the invite");
                return;
            }
            setInvite({ link: res.link, code: res.code, id: res.id || "", pushWarning: res.pushWarning || "" });
            toast("Invite ready — share the QR, link or NFC tag", "ok");
        }
        catch (e) {
            setError(e && e.message ? e.message : String(e));
        }
        finally {
            setBusy(false);
        }
    }
    async function shareInvite() {
        const link = invite()?.link || "";
        if (!link)
            return;
        try {
            const res = await shareContent({
                title: "Join my Vision mesh",
                text: "Scan to join my Vision mesh device cluster",
                url: link,
                copiedLabel: "Invite link copied",
            });
            if (res.cancelled)
                return;
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    async function writeNfc() {
        const link = invite()?.link || joinLink();
        if (!link)
            return;
        setNfcBusy(true);
        try {
            const res = await nfcWrite({ url: link, text: link, title: "Vision invite" });
            if (res.ok)
                toast("Tap an NFC tag to write the invite link", "ok");
            else
                toast(res.error || "NFC is unavailable", "warn");
        }
        finally {
            setNfcBusy(false);
        }
    }
    function joinLink() {
        return location.origin + location.pathname + "#join=" + encodeURIComponent(joinCode().trim());
    }
    async function doJoin() {
        const code = joinCode().trim();
        if (!code) {
            toast("Paste an invite link or code first", "warn");
            return;
        }
        if (joinBusy())
            return;
        setJoinBusy(true);
        setError("");
        try {
            const res = await joinWithInvite(code);
            if (!res?.ok) {
                setError(res?.error || "Could not join");
                return;
            }
            setJoinResult(res);
            if (res.manualCode)
                setManualJoin(res.manualCode);
            toast(res.sent ? "Join request sent — waiting for the inviter to approve" : "Join code ready — send it back to the inviter", "ok");
        }
        catch (e) {
            setError(e && e.message ? e.message : String(e));
        }
        finally {
            setJoinBusy(false);
        }
    }
    const acceptRecord = () => {
        const id = invite()?.id;
        if (id) {
            const rec = (S.invites || []).find((i) => i.id === id && i.direction === "invite");
            if (rec)
                return rec;
        }
        return (S.invites || []).find((i) => i.direction === "invite" && i.acceptCode) || null;
    };
    async function doManualAccept() {
        if (!manualAccept().trim())
            return;
        const res = await submitManualAccept(manualAccept().trim());
        if (res.ok) {
            toast("Device connected", "ok");
            setManualAccept("");
        }
        else {
            toast(res.error || "Could not accept code", "err");
        }
    }
    async function doManualJoin() {
        const existing = invite()?.id ? (S.invites || []).find((i) => i.id === invite().id && i.direction === "invite") : null;
        const waiting = existing && existing.status === "waiting"
            ? existing
            : (S.invites || []).find((i) => i.direction === "invite" && i.status === "waiting");
        if (!waiting) {
            toast("Create an invite first", "warn");
            return;
        }
        const code = manualJoin().trim();
        if (!code)
            return;
        const res = await submitManualJoin(waiting.id, code);
        if (res.ok) {
            setManualJoin("");
            setInvite((prev) => prev ? { ...prev, id: waiting.id, peerName: waiting.peerName || prev.peerName } : prev);
            toast("Challenge verified — send the accept code back to the joining device", "ok");
        }
        else {
            toast(res.error || "Join response failed", "err");
        }
    }
    async function createBluetoothInvite() {
        if (busy() || btBusy())
            return;
        setBusy(true);
        setError("");
        let created = null;
        try {
            const res = await createInvite();
            if (!res?.ok) {
                setError(res?.error || "Could not create the invite");
                return;
            }
            created = res;
            setInvite({ link: res.link, code: res.code, id: res.id || "", pushWarning: res.pushWarning || "" });
        }
        catch (e) {
            setError(e && e.message ? e.message : String(e));
        }
        finally {
            setBusy(false);
        }
        if (created && !disposed)
            await hostBluetoothInvite();
    }
    async function hostBluetoothInvite() {
        const inv = invite();
        if (!inv?.id || !inv?.code) {
            setBtError("Create an invite before starting Bluetooth pairing");
            return;
        }
        if (btBusy())
            return;
        const run = ++btSeq;
        setBtBusy("host");
        setBtScope("host");
        setBtError("");
        setBtResult(null);
        setBtStatus("Waiting for the other device to join over Bluetooth. Keep both phones nearby and Bluetooth on.");
        try {
            const res = await hostInviteOverBluetooth({ inviteId: inv.id, code: inv.code });
            if (disposed || run !== btSeq)
                return;
            if (!res?.ok) {
                setBtError(res?.error || "Bluetooth pairing failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth pairing failed", "err");
                return;
            }
            setBtResult({ direction: "host", peerName: res.peerName, acceptCode: res.acceptCode });
            setBtStatus("Paired over Bluetooth with " + res.peerName + ". The signed accept was returned on the same link.");
            setInvite((prev) => prev ? { ...prev, id: inv.id, peerName: res.peerName } : prev);
            toast("Device paired over Bluetooth: " + res.peerName, "ok");
        }
        catch (e) {
            if (disposed || run !== btSeq)
                return;
            setBtError(e && e.message ? e.message : String(e));
        }
        finally {
            if (!disposed && run === btSeq)
                setBtBusy("");
        }
    }
    async function scanBluetooth() {
        if (btBusy())
            return;
        const run = ++btSeq;
        setBtBusy("scan");
        setBtScope("scan");
        setBtError("");
        setBtResult(null);
        setBtDevices([]);
        setBtStatus("Scanning for nearby Bluetooth devices…");
        try {
            const res = await bluetoothScanNearby({ durationMs: 8000 });
            if (disposed || run !== btSeq)
                return;
            if (!res?.ok) {
                setBtStatus("");
                setBtError(res?.error || "Bluetooth scan failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth scan failed", "err");
                return;
            }
            const devices = res.devices || [];
            setBtDevices(devices);
            setBtStatus(devices.length
                ? "Choose the other device below."
                : "No nearby devices found. Make sure Bluetooth is on and the other phone started Bluetooth pairing.");
        }
        catch (e) {
            if (disposed || run !== btSeq)
                return;
            setBtStatus("");
            setBtError(e && e.message ? e.message : String(e));
        }
        finally {
            if (!disposed && run === btSeq)
                setBtBusy("");
        }
    }
    async function pairBluetooth(device) {
        if (!device || btBusy())
            return;
        const run = ++btSeq;
        setBtBusy("join");
        setBtScope("join");
        setBtError("");
        setBtResult(null);
        setBtStatus("Connecting to " + device.name + " over Bluetooth…");
        try {
            const res = await joinInviteOverBluetooth({ address: device.address });
            if (disposed || run !== btSeq)
                return;
            if (!res?.ok) {
                setBtError(res?.error || "Bluetooth pairing failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth pairing failed", "err");
                return;
            }
            const inviter = res.inviter || device.name;
            setBtResult({ direction: "join", peerName: inviter });
            setBtStatus("Paired with " + inviter + " over Bluetooth. The inviter's signature over your nonce verified.");
            setBtDevices([]);
            setJoinResult(null);
            toast("Device joined over Bluetooth: " + inviter, "ok");
        }
        catch (e) {
            if (disposed || run !== btSeq)
                return;
            setBtError(e && e.message ? e.message : String(e));
        }
        finally {
            if (!disposed && run === btSeq)
                setBtBusy("");
        }
    }
    async function stopBluetooth() {
        btSeq += 1;
        setBtBusy("");
        setBtScope("");
        setBtStatus("");
        setBtError("");
        await bluetoothCancel();
    }

    const shareValue = () => invite()?.link || joinLink();
    const canShareQr = () => !!invite()?.link;

    return (
        <DialogContent showCloseButton={true} class="gap-0 overflow-hidden p-0 sm:max-w-[560px]">
            <div class="border-b border-border px-5 py-4">
                <div class="flex items-start gap-3">
                    <span class="grid size-10 shrink-0 place-items-center rounded-xl border border-blue-500/30 bg-blue-500/10 text-blue-300">
                        <QrIcon class="size-5" />
                    </span>
                    <div class="min-w-0">
                        <DialogTitle class="text-[15px] font-semibold text-foreground">Invite a device</DialogTitle>
                        <DialogDescription class="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">
                            Pair another device you own over Bluetooth in the Android app, direct WebRTC,
                            or the encrypted mesh relay fallback. Both sides verify a signed challenge;
                            your fingerprint, device biometrics/screen lock or explicit device approval
                            unlocks the action.
                        </DialogDescription>
                    </div>
                </div>
                <div class="mt-3 inline-flex rounded-lg border border-border bg-background/40 p-0.5">
                    <button type="button" onClick={() => setTab("invite")} class={"rounded-md px-3 py-1.5 text-[11.5px] transition " + (tab() === "invite" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")}>
                        Invite
                    </button>
                    <button type="button" onClick={() => setTab("join")} class={"rounded-md px-3 py-1.5 text-[11.5px] transition " + (tab() === "join" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")}>
                        Join device
                    </button>
                </div>
            </div>

            <div class="thin-scroll max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
                <Show when={error()}>
                    <div class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11.5px] text-red-200">
                        <CircleAlert class="mt-0.5 size-3.5 shrink-0" />
                        <span class="break-words">{error()}</span>
                    </div>
                </Show>

                <Show when={tab() === "invite"}>
                    <div class="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2.5 text-[11px] leading-relaxed text-amber-100/90">
                        <Fingerprint class="mt-0.5 size-3.5 shrink-0 text-amber-300" />
                        <span>
                            Device identity <span class="font-mono">{S.device?.id ? S.device.id.slice(0, 14) + "…" : "not ready"}</span> is
                            bound to this device and signs peer challenges. Creating or joining an invite requires a fresh identity check.
                        </span>
                    </div>

                    <Show
                        when={invite()}
                        fallback={
                            <div class="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-background/30 px-4 py-8 text-center">
                                <PrivilegedButton action="creating an invite" class="h-9 bg-blue-500/10 text-blue-100" onClick={makeInvite}>
                                    <Show when={busy()} fallback={<UserPlus class="size-3.5" />}>
                                        <LoaderCircle class="size-3.5 animate-spin" />
                                    </Show>
                                    {busy() ? "Preparing invite…" : "Create invite"}
                                </PrivilegedButton>
                                <Show when={btReady()}>
                                    <Button variant="outline" size="sm" class="h-9" disabled={busy() || !!btBusy()} onClick={() => void createBluetoothInvite()}>
                                        <Show when={btBusy() === "host"} fallback={<Bluetooth class="size-3.5" />}>
                                            <LoaderCircle class="size-3.5 animate-spin" />
                                        </Show>
                                        {btBusy() === "host" ? "Starting Bluetooth…" : "Create & pair over Bluetooth"}
                                    </Button>
                                </Show>
                                <div class="max-w-[380px] text-[11px] text-muted-foreground">
                                    Generates a signed invite with a QR code, link, NFC tag, copy/paste LL1 code and
                                    {btReady() ? " direct Bluetooth handoff in the Android app." : " copy/paste or relay fallback."}
                                    {" "}Direct WebRTC is used when available; the encrypted mesh relay is the fallback.
                                </div>
                            </div>
                        }
                    >
                        {(inv) => (
                            <div class="space-y-3">
                                <div class="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                                    <QrCode value={inv().link} size={196} label="Invite QR code" />
                                    <div class="min-w-0 flex-1 space-y-2">
                                        <div class="text-[12px] font-medium text-foreground">Scan or tap to join</div>
                                        <div class="text-[11px] leading-relaxed text-muted-foreground">
                                            Open Vision on the other device, scan this QR with its camera, or tap the NFC tag. You can also
                                            copy the link. The other device must verify your challenge with its own device key.
                                        </div>
                                        <div class="flex flex-wrap gap-1.5">
                                            <Button variant="outline" size="sm" onClick={() => void copyText(inv().link, "Invite link copied")}>
                                                <Link2 class="size-3.5" /> Copy link
                                            </Button>
                                            <Button variant="outline" size="sm" onClick={() => void shareInvite()}>
                                                <Share2 class="size-3.5" /> Share
                                            </Button>
                                            <Show when={nfcSupported()}>
                                                <Button variant="outline" size="sm" disabled={nfcBusy()} onClick={() => void writeNfc()}>
                                                    <Nfc class="size-3.5" /> {nfcBusy() ? "Writing…" : "Write NFC"}
                                                </Button>
                                            </Show>
                                        </div>
                                        <Show when={inv().pushWarning}>
                                            <div class="rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1.5 text-[10.5px] text-amber-200">
                                                {inv().pushWarning}
                                            </div>
                                        </Show>
                                        <div class="text-[10.5px] text-muted-foreground">
                                            Invite id <span class="font-mono text-foreground/75">{inv().id}</span> · waiting for another device
                                        </div>
                                    </div>
                                </div>
                                <Show when={btReady()}>
                                    <div class="space-y-2 rounded-lg border border-border bg-background/40 p-3">
                                        <div class="flex items-center justify-between gap-2">
                                            <div class="flex items-center gap-2 text-[11.5px] font-medium text-foreground">
                                                <Bluetooth class="size-3.5 text-blue-400" /> Bluetooth handoff
                                            </div>
                                            <Show when={btBusy() === "host"}>
                                                <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => void stopBluetooth()}>
                                                    Cancel
                                                </Button>
                                            </Show>
                                        </div>
                                        <p class="text-[10.5px] leading-relaxed text-muted-foreground">
                                            On the other phone open Vision → Invite → Join device → Scan Bluetooth. The signed invite,
                                            join and accept are exchanged directly over Bluetooth; no typing or camera needed.
                                        </p>
                                        <Show
                                            when={btResult()?.direction === "host"}
                                            fallback={
                                                <Button variant="outline" size="sm" disabled={!!btBusy()} onClick={() => void hostBluetoothInvite()}>
                                                    <Show when={btBusy() === "host"} fallback={<Bluetooth class="size-3.5" />}>
                                                        <LoaderCircle class="size-3.5 animate-spin" />
                                                    </Show>
                                                    {btBusy() === "host" ? "Waiting for nearby device…" : "Send invite over Bluetooth"}
                                                </Button>
                                            }
                                        >
                                            <div class="flex items-start gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-1.5 text-[10.5px] text-emerald-200">
                                                <CheckCircle2 class="mt-0.5 size-3.5 shrink-0" />
                                                <span>Paired over Bluetooth with {btResult()?.peerName}. The signed accept was returned on the Bluetooth link.</span>
                                            </div>
                                        </Show>
                                        <Show when={btScope() === "host" && btStatus() && !btError() && (btBusy() === "host" || !btResult())}>
                                            <div class="text-[10.5px] leading-relaxed text-muted-foreground">{btStatus()}</div>
                                        </Show>
                                        <Show when={btScope() === "host" && btError()}>
                                            <div class="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10.5px] text-red-200">
                                                <CircleAlert class="mt-0.5 size-3.5 shrink-0" />
                                                <span class="break-words">{btError()}</span>
                                            </div>
                                        </Show>
                                    </div>
                                </Show>
                                <div class="space-y-1.5 rounded-lg border border-border bg-background/40 p-3">
                                    <div class={labelCls}>Copy/paste fallback</div>
                                    <div class="flex gap-1.5">
                                        <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={inv().code} aria-label="Invite code to share with the other device" readonly />
                                        <Button variant="outline" size="sm" class="h-8 shrink-0" onClick={() => void copyText(inv().code, "Invite code copied")}>
                                            Copy code
                                        </Button>
                                    </div>
                                    <div class="mt-2 flex gap-1.5">
                                        <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={manualJoin()} onInput={(e) => setManualJoin(e.currentTarget.value)} aria-label="Paste join response code from the other device" placeholder="Paste LL1 join response code if the other device could not use the link" />
                                        <Button variant="outline" size="sm" class="h-8 shrink-0" onClick={() => void doManualJoin()}>
                                            Accept code
                                        </Button>
                                    </div>
                                    <Show when={acceptRecord()?.acceptCode}>
                                        {(code) => (<div class="rounded-md border border-emerald-500/25 bg-emerald-500/10 p-2">
                                            <div class="mb-1 text-[10.5px] font-medium text-emerald-200">
                                                Accept code — send this back to {acceptRecord()?.peerName || "the joining device"}
                                            </div>
                                            <div class="flex gap-1.5">
                                                <input class={inputCls + " h-8 min-w-0 flex-1 font-mono text-[10px]"} value={code()} readonly aria-label="Accept code to send back to the joining device" />
                                                <Button variant="outline" size="sm" class="h-8 shrink-0" onClick={() => void copyText(code(), "Accept code copied")}>
                                                    Copy
                                                </Button>
                                            </div>
                                        </div>)}
                                    </Show>
                                </div>
                                <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                                    <Smartphone class="size-3.5" /> Share via Bluetooth, QR, NFC, deeplink or copy/paste.
                                </div>
                            </div>
                        )}
                    </Show>
                </Show>

                <Show when={tab() === "join"}>
                    <Show when={btReady()}>
                        <div class="space-y-2 rounded-lg border border-border bg-background/40 p-3">
                            <div class="flex items-center justify-between gap-2">
                                <div class="flex items-center gap-2 text-[11.5px] font-medium text-foreground">
                                    <Bluetooth class="size-3.5 text-blue-400" /> Bluetooth nearby
                                </div>
                                <Show when={btBusy()}>
                                    <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => void stopBluetooth()}>
                                        Cancel
                                    </Button>
                                </Show>
                            </div>
                            <p class="text-[10.5px] leading-relaxed text-muted-foreground">
                                Turn on Bluetooth on both phones. On the other phone open Invite and start Bluetooth handoff,
                                then scan here and choose it. The signed challenge and accept still verify both device keys.
                            </p>
                            <div class="flex flex-wrap items-center gap-1.5">
                                <Button variant="outline" size="sm" disabled={!!btBusy()} onClick={() => void scanBluetooth()}>
                                    <Show when={btBusy() === "scan"} fallback={<Bluetooth class="size-3.5" />}>
                                        <LoaderCircle class="size-3.5 animate-spin" />
                                    </Show>
                                    {btBusy() === "scan" ? "Scanning nearby…" : "Scan Bluetooth"}
                                </Button>
                                <Show when={btBusy() === "join"}>
                                    <span class="text-[10.5px] text-muted-foreground">Confirm the Android pairing prompt if it appears.</span>
                                </Show>
                            </div>
                            <Show when={btScope() !== "host" && btStatus() && !btError() && (btBusy() || !btResult())}>
                                <div class="text-[10.5px] leading-relaxed text-muted-foreground">{btStatus()}</div>
                            </Show>
                            <Show when={btDevices().length}>
                                <div class="space-y-1">
                                    <For each={btDevices()}>
                                        {(dev) => (
                                            <div class="flex items-center gap-2 rounded-md border border-border/70 bg-background/30 px-2.5 py-1.5">
                                                <div class="min-w-0 flex-1">
                                                    <div class="truncate text-[11.5px] text-foreground/90">{dev.name}</div>
                                                    <div class="truncate font-mono text-[10px] text-muted-foreground">
                                                        {dev.address}{dev.bonded ? " · paired" : ""}
                                                    </div>
                                                </div>
                                                <Button variant="outline" size="sm" class="h-7 shrink-0 text-[11px]" disabled={!!btBusy()} onClick={() => void pairBluetooth(dev)}>
                                                    {btBusy() === "join" ? "Joining…" : "Join"}
                                                </Button>
                                            </div>
                                        )}
                                    </For>
                                </div>
                            </Show>
                            <Show when={btScope() !== "host" && btError()}>
                                <div class="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10.5px] text-red-200">
                                    <CircleAlert class="mt-0.5 size-3.5 shrink-0" />
                                    <span class="break-words">{btError()}</span>
                                </div>
                            </Show>
                            <Show when={btResult()?.direction === "join"}>
                                <div class="flex items-start gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-1.5 text-[10.5px] text-emerald-200">
                                    <CheckCircle2 class="mt-0.5 size-3.5 shrink-0" />
                                    <span>Paired with {btResult()?.peerName} over Bluetooth. Both device signatures verified.</span>
                                </div>
                            </Show>
                        </div>
                    </Show>
                    <div class="mt-3 space-y-2">
                        <label class={labelCls} for="invite-join-code">Invite link or code</label>
                        <textarea id="invite-join-code" class={textareaCls + " h-24 resize-none font-mono text-[11px]"} value={joinCode()} onInput={(e) => setJoinCode(e.currentTarget.value)} placeholder="https://…/#join=LL1.… or paste the invite code" spellcheck={false} />
                        <div class="flex flex-wrap items-center gap-2">
                            <PrivilegedButton action="joining a cluster" variant="default" class="h-8" onClick={doJoin}>
                                <Show when={joinBusy()} fallback={<LogIn class="size-3.5" />}>
                                    <LoaderCircle class="size-3.5 animate-spin" />
                                </Show>
                                {joinBusy() ? "Joining…" : "Join this device"}
                            </PrivilegedButton>
                            <Show when={joinCode().trim()}>
                                <QrCode value={joinLink()} size={80} label="Join link QR" />
                                <span class="text-[10.5px] text-muted-foreground">Invite deeplink ready</span>
                            </Show>
                        </div>
                        <div class="text-[11px] leading-relaxed text-muted-foreground">
                            The inviter signs your nonce and you verify their signature with their fixed device key. If Web Push is
                            unavailable (for example in the Android app), use the Android share sheet, copy/paste codes, or the
                            encrypted mesh relay to finish pairing.
                        </div>
                    </div>

                    <Show when={joinResult()?.sent}>
                        <div class="flex items-start gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2.5 text-[11.5px] text-emerald-200">
                            <CheckCircle2 class="mt-0.5 size-3.5 shrink-0" />
                            <span>Join request sent to the inviter. Keep this tab open while the inviter approves the challenge.</span>
                        </div>
                    </Show>
                    <Show when={manualJoin()}>
                        <div class="space-y-1.5 rounded-lg border border-border bg-background/40 p-3">
                            <div class={labelCls}>Send this join code back to the inviter</div>
                            <div class="flex gap-1.5">
                                <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={manualJoin()} aria-label="Join code to send back to the inviter" readonly />
                                <Button variant="outline" size="sm" class="h-8 shrink-0" onClick={() => void copyText(manualJoin(), "Join code copied")}>
                                    Copy
                                </Button>
                            </div>
                        </div>
                    </Show>
                    <div class="space-y-1.5 rounded-lg border border-border bg-background/40 p-3">
                        <div class={labelCls}>Received an accept code?</div>
                        <div class="flex gap-1.5">
                            <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={manualAccept()} onInput={(e) => setManualAccept(e.currentTarget.value)} aria-label="Paste accept code from the inviter" placeholder="Paste LL1 accept code" />
                            <Button variant="outline" size="sm" class="h-8 shrink-0" onClick={() => void doManualAccept()}>
                                Finish pairing
                            </Button>
                        </div>
                    </div>
                    <div class="space-y-1.5 border-t border-border pt-3">
                        <div class="flex items-center justify-between">
                            <span class="text-[11.5px] font-medium text-foreground">Paired devices</span>
                            <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => { closeInvite(); void import("@/lib/ui").then((m) => m.go("devices")); }}>
                                Open Devices
                            </Button>
                        </div>
                        <Show when={(S.devices || []).filter((d) => d.kind !== "agent").length} fallback={<div class="text-[11px] text-muted-foreground">No trusted devices yet.</div>}>
                            <div class="space-y-1">
                                <For each={(S.devices || []).filter((d) => d.kind !== "agent")}>
                                    {(d) => (
                                        <div class="flex items-center gap-2 rounded-md border border-border/70 bg-background/30 px-2.5 py-1.5 text-[11.5px]">
                                            <span class={"h-1.5 w-1.5 rounded-full " + (d.state === "Online" ? "bg-emerald-400" : "bg-zinc-500")} />
                                            <span class="min-w-0 flex-1 truncate text-foreground/85">{d.name || d.id}</span>
                                            <span class="font-mono text-[10px] text-muted-foreground">{d.transport || ""}</span>
                                            <CopyChip text={d.id} display={d.id.slice(0, 12) + "…"} />
                                        </div>
                                    )}
                                </For>
                            </div>
                        </Show>
                    </div>
                </Show>

                <div class="flex items-start gap-2 rounded-lg border border-border bg-background/40 px-3 py-2 text-[10.5px] leading-relaxed text-muted-foreground">
                    <ShieldCheck class="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
                    <span>
                        Invites are one-to-one. Recent invites keep a valid challenge across reloads and can be
                        approved manually or through the encrypted mesh relay when WebRTC or Web Push is unavailable.
                        Chat stays wrapped in end-to-end encrypted envelopes; the mesh gateway only forwards ciphertext.
                    </span>
                </div>
            </div>
        </DialogContent>
    );
}

export function InviteDialog() {
    const req = () => inviteDialog();
    return (
        <Show when={req()} keyed>
            {(request) => (
                <Dialog open={true} onOpenChange={(open) => { if (!open) closeInvite(); }}>
                    <InviteContent request={request} />
                </Dialog>
            )}
        </Show>
    );
}
