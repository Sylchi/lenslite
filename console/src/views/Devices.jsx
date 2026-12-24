import { For, Show, createMemo, createSignal, onMount, onCleanup } from "solid-js";
import { S } from "@/lib/store";
import { fpConnectReader, fpRefreshInfo, fpVerify, fpEnroll, fpEnrollDeviceBiometrics, fpCancelEnroll, fpDeleteAllTemplates, fpDaemonPodInfo, fingerprintReaderAvailable, thisDevicePushCapability, createInvite, joinWithInvite, submitManualJoin, submitManualAccept, removeDevice, cancelInvite, closeInvite, peerRpc, devLog, clearDeviceLog, onlinePeerCount, fingerprintFresh, privilegedFresh, } from "@/lib/devices";
import { renameDevice, getOrCreateIdentity } from "@/lib/identity";
import { bluetoothSupported, bluetoothScanNearby, bluetoothCancel, hostInviteOverBluetooth, joinInviteOverBluetooth } from "@/lib/bluetooth";
import { wasiPods, listUsbDevices } from "@/lib/wasi";
import { nativeAvailable } from "@/lib/native";
import { platformBiometricAvailable } from "@/lib/webauthn";
import { WasiUiSurface } from "@/components/WasiUi";
import { toast } from "@/lib/toast";
import { PageHeader, CardBox, HelpPopover, TimeAgo, CopyButton, CopyChip, inputCls, textareaCls, labelCls } from "@/components/common";
import { Button } from "@/components/ui/button";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { isAssistantId } from "@/lib/assistant";
import { Badge } from "@/components/ui/badge";
import { Fingerprint, Usb, Send, Link2, KeyRound, Trash2, RefreshCw, Plus, ShieldCheck, Bell, Smartphone, UserCheck, PlugZap, Activity, X, Wifi, LogIn, QrCode, Bluetooth, LoaderCircle, } from "lucide-solid";
function shortId(id, n = 12) {
    if (!id)
        return "—";
    return id.length > n ? id.slice(0, n) + "…" : id;
}
function shortKey(pub) {
    if (!pub)
        return "—";
    return pub.length > 22 ? pub.slice(0, 14) + "…" + pub.slice(-8) : pub;
}
function when(ts) {
    return ts ? new Date(ts).toLocaleTimeString() : "";
}
export function DevicesView() {
    const [nameDraft, setNameDraft] = createSignal(S.device?.name || "");
    const [inviteBusy, setInviteBusy] = createSignal(false);
    const [joinCode, setJoinCode] = createSignal("");
    const [joinBusy, setJoinBusy] = createSignal(false);
    const [joinResult, setJoinResult] = createSignal(null);
    const [acceptCode, setAcceptCode] = createSignal("");
    const [acceptBusy, setAcceptBusy] = createSignal(false);
    const [manualJoinFor, setManualJoinFor] = createSignal(null);
    const [manualJoinCode, setManualJoinCode] = createSignal("");
    const [pushBusy, setPushBusy] = createSignal(false);
    const [usbDevices, setUsbDevices] = createSignal([]);
    const [platformReady, setPlatformReady] = createSignal(false);
    const [platformError, setPlatformError] = createSignal("");
    const [readerSetup, setReaderSetup] = createSignal(false);
    const [btBusy, setBtBusy] = createSignal("");
    const [btScope, setBtScope] = createSignal("");
    const [btHostId, setBtHostId] = createSignal("");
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
    const fp = () => S.fingerprint || {};
    const daemon = () => fpDaemonPodInfo();
    const fpPod = () => daemon().pod;
    const fpReady = () => fingerprintFresh();
    const identityReady = () => privilegedFresh();
    const usbSupported = () => typeof navigator !== "undefined" && !!navigator.usb;
    /* Only surface the fingerprint-daemon WASI/WebUSB reader UI once a reader
     * is actually connected/active, enrollment is running, or the user asked
     * to connect a reader. Otherwise keep the page free of idle hardware noise. */
    const showReaderCard = () => {
        const f = fp();
        if (fingerprintReaderAvailable())
            return true;
        if (f.enrolling || f.status === "enrolling" || f.status === "reading" || !!f.enrollStage)
            return true;
        if (f.status === "connected" && !!f.readerName)
            return true;
        return readerSetup() && (!!fingerprintUi() || daemon().running || f.status === "error" || !!f.busy);
    };
    const fingerprintUi = () => {
        const pod = fpPod();
        return pod ? wasiPods.ui(pod.id) : null;
    };
    const fingerprintUiContext = () => ({
        pod: {
            name: fpPod()?.name || "",
            ns: fpPod()?.ns || "",
            status: fpPod()?.status || "",
            running: daemon().running,
        },
        fingerprint: {
            status: fp().status,
            error: fp().error,
            readerName: fp().readerName,
            fwVersion: fp().fwVersion,
            templates: fp().templates || [],
            maxPrints: fp().maxPrints,
            enrollStage: fp().enrollStage,
            enrollStages: fp().enrollStages,
            enrolling: !!fp().enrolling,
            busy: fp().busy,
            verifiedAt: fp().verifiedAt,
            sessionVerified: !!fp().sessionVerified,
            ready: fpReady(),
        },
        device: {
            fpVerifiedAt: S.device?.fpVerifiedAt || 0,
            fpTemplateId: S.device?.fpTemplateId || "",
            fpUserId: S.device?.fpUserId || "",
        },
    });
    async function onFingerprintUiAction(action) {
        const pod = fpPod();
        if (!pod)
            return;
        try {
            await wasiPods.dispatchUiAction(pod.id, action, {
                "connect-reader": () => fpConnectReader(),
                "refresh-info": () => fpRefreshInfo(),
                "verify": () => fpVerify(),
                "enroll": () => fpEnroll(),
                "cancel-enroll": () => fpCancelEnroll(),
                "delete-all": () => fpDeleteAllTemplates(),
            });
        }
        catch (err) {
            toast(err && err.message ? err.message : String(err), "err");
        }
    }
    const invites = () => S.invites || [];
    const devices = () => (S.devices || []).filter((d) => !isAssistantId(d.id) && d.transport !== "local" && d.source !== "assistant");
    const activeInvites = createMemo(() => invites().filter((i) => i.status === "waiting" || i.status === "joining" || i.status === "waiting-accept" || i.status === "manual" || i.status === "accepted"));
    const onlines = () => onlinePeerCount();
    onMount(() => {
        if (!nameDraft() && S.device?.name)
            setNameDraft(S.device.name);
        const m = location.hash.match(/[#&]join=([^&]+)/);
        if (m) {
            setJoinCode(decodeURIComponent(m[1]));
            toast("Invite link detected — verify your identity, then join", "info");
        }
        void getOrCreateIdentity();
        void platformBiometricAvailable().then(setPlatformReady).catch(() => setPlatformReady(false));
        if (usbSupported())
            void listUsbDevices().then(setUsbDevices).catch(() => { });
    });
    async function connectReader() {
        setReaderSetup(true);
        try {
            const ok = await fpConnectReader();
            if (ok) {
                if (usbSupported())
                    void listUsbDevices().then(setUsbDevices).catch(() => { });
                if (!fingerprintReaderAvailable())
                    await fpRefreshInfo();
            }
            else if (fp().status !== "error" || !fp().error) {
                setReaderSetup(false);
            }
        }
        catch (err) {
            toast(err && err.message ? err.message : String(err), "err");
        }
    }
    async function enrollDeviceBiometrics() {
        setPlatformError("");
        const ok = await fpEnrollDeviceBiometrics();
        if (!ok)
            setPlatformError(fp().error || "Device biometric enrollment was not completed");
    }
    async function act(fn, okMsg) {
        try {
            const r = await fn();
            if (okMsg)
                toast(okMsg(r), "ok");
            return r;
        }
        catch (err) {
            toast(err && err.message ? err.message : String(err), "err");
            return undefined;
        }
    }
    async function saveName() {
        const clean = nameDraft().trim();
        if (!clean) {
            toast("Device name cannot be empty", "err");
            return;
        }
        await renameDevice(clean);
        toast("Device renamed to " + clean, "ok");
        devLog("identity", "Device renamed to " + clean);
    }
    async function enablePush() {
        if (pushBusy())
            return;
        setPushBusy(true);
        try {
            const res = await thisDevicePushCapability();
            if (res.capability) {
                toast("Push doorbell enabled · " + S.device.pushEndpointHost, "ok");
                devLog("push", "Push subscription active · endpoint host " + S.device.pushEndpointHost + " · VAPID key owned by this device");
            }
            else {
                toast("Push doorbell unavailable: " + (res.error || "unknown"), "err");
            }
        }
        catch (err) {
            toast("Push setup failed: " + (err && err.message ? err.message : String(err)), "err");
        }
        finally {
            setPushBusy(false);
        }
    }
    async function makeInvite() {
        if (inviteBusy())
            return;
        setInviteBusy(true);
        try {
            const res = await createInvite();
            if (!res.ok) {
                toast(res.error || "Could not create invite", "err");
                return;
            }
            toast(res.pushWarning ? "Invite created (push unavailable — share the LL1 code)" : "Invite created — share the link or LL1 code", res.pushWarning ? "warn" : "ok");
            if (res.pushWarning)
                devLog("push", "Doorbell not ready: " + res.pushWarning);
        }
        catch (err) {
            toast("Invite failed: " + (err && err.message ? err.message : String(err)), "err");
        }
        finally {
            setInviteBusy(false);
        }
    }
    async function createBluetoothInvite() {
        if (btBusy() || inviteBusy())
            return;
        const run = ++btSeq;
        setBtBusy("host");
        setBtScope("host");
        setBtHostId("");
        setBtError("");
        setBtResult(null);
        setBtStatus("Creating invite and making this device discoverable over Bluetooth…");
        try {
            const created = await createInvite();
            if (disposed || run !== btSeq)
                return;
            if (!created?.ok) {
                setBtStatus("");
                setBtError(created?.error || "Could not create the invite");
                return;
            }
            setBtHostId(created.id);
            setBtStatus("Waiting for the other device to join over Bluetooth. Keep both phones nearby and Bluetooth on.");
            const res = await hostInviteOverBluetooth({ inviteId: created.id, code: created.code });
            if (disposed || run !== btSeq)
                return;
            if (!res?.ok) {
                setBtStatus("");
                setBtError(res?.error || "Bluetooth pairing failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth pairing failed", "err");
                return;
            }
            setBtResult({ direction: "host", peerName: res.peerName, inviteId: created.id });
            setBtStatus("Paired over Bluetooth with " + res.peerName + ". The signed accept was returned on the same link.");
            toast("Device paired over Bluetooth: " + res.peerName, "ok");
        }
        catch (err) {
            if (disposed || run !== btSeq)
                return;
            setBtStatus("");
            setBtError(err && err.message ? err.message : String(err));
        }
        finally {
            if (!disposed && run === btSeq) {
                setBtBusy("");
                setBtHostId("");
            }
        }
    }
    async function hostBluetoothInvite(inv) {
        if (!inv?.id || !inv?.code || btBusy())
            return;
        const run = ++btSeq;
        setBtBusy("host");
        setBtScope("host");
        setBtHostId(inv.id);
        setBtError("");
        setBtResult(null);
        setBtStatus("Waiting for the other device to join over Bluetooth. Keep both phones nearby and Bluetooth on.");
        try {
            const res = await hostInviteOverBluetooth({ inviteId: inv.id, code: inv.code });
            if (disposed || run !== btSeq)
                return;
            if (!res?.ok) {
                setBtStatus("");
                setBtError(res?.error || "Bluetooth pairing failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth pairing failed", "err");
                return;
            }
            setBtResult({ direction: "host", peerName: res.peerName, inviteId: inv.id });
            setBtStatus("Paired over Bluetooth with " + res.peerName + ". The signed accept was returned on the same link.");
            toast("Device paired over Bluetooth: " + res.peerName, "ok");
        }
        catch (err) {
            if (disposed || run !== btSeq)
                return;
            setBtStatus("");
            setBtError(err && err.message ? err.message : String(err));
        }
        finally {
            if (!disposed && run === btSeq) {
                setBtBusy("");
                setBtHostId("");
            }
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
        catch (err) {
            if (disposed || run !== btSeq)
                return;
            setBtStatus("");
            setBtError(err && err.message ? err.message : String(err));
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
                setBtStatus("");
                setBtError(res?.error || "Bluetooth pairing failed");
                if (!res?.cancelled)
                    toast(res?.error || "Bluetooth pairing failed", "err");
                return;
            }
            const inviter = res.inviter || device.name;
            setBtResult({ direction: "join", peerName: inviter });
            setBtStatus("Paired with " + inviter + " over Bluetooth. Both device signatures verified.");
            setBtDevices([]);
            setJoinResult(null);
            toast("Device joined over Bluetooth: " + inviter, "ok");
        }
        catch (err) {
            if (disposed || run !== btSeq)
                return;
            setBtStatus("");
            setBtError(err && err.message ? err.message : String(err));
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
        setBtHostId("");
        setBtStatus("");
        setBtError("");
        await bluetoothCancel();
    }
    async function doJoin() {
        if (joinBusy())
            return;
        const raw = joinCode().trim();
        if (!raw) {
            toast("Paste an invite link or LL1 code first", "err");
            return;
        }
        setJoinBusy(true);
        setJoinResult(null);
        try {
            const res = await joinWithInvite(raw);
            setJoinResult(res);
            if (!res.ok)
                toast(res.error || "Join failed", "err");
            else
                toast(res.sent ? "Join request sent through push doorbell — waiting for the inviter to sign your nonce" : "Join code created — send it back to the inviter", "ok");
        }
        catch (err) {
            toast("Join failed: " + (err && err.message ? err.message : String(err)), "err");
        }
        finally {
            setJoinBusy(false);
        }
    }
    async function doManualAccept() {
        if (acceptBusy())
            return;
        const code = acceptCode().trim();
        if (!code) {
            toast("Paste the accept code from the inviter", "err");
            return;
        }
        setAcceptBusy(true);
        try {
            const res = await submitManualAccept(code);
            if (res.ok) {
                toast("Inviter signature verified — device is trusted", "ok");
                setAcceptCode("");
            }
            else
                toast(res.error || "Accept code rejected", "err");
        }
        finally {
            setAcceptBusy(false);
        }
    }
    async function doManualJoin(inviteId) {
        const code = manualJoinCode().trim();
        if (!code) {
            toast("Paste the joiner's LL1 response code", "err");
            return;
        }
        try {
            const res = await submitManualJoin(inviteId, code);
            if (res.ok) {
                toast("Challenge verified — signed accept generated", "ok");
                setManualJoinCode("");
            }
            else
                toast(res.error || "Join response rejected", "err");
        }
        catch (err) {
            toast("Manual join failed: " + (err && err.message ? err.message : String(err)), "err");
        }
    }
    async function pingDevice(id) {
        try {
            const r = await peerRpc(id, "ping", {}, 4000);
            toast("Peer replied in " + (r?.rttMs ?? "?") + " ms", "ok");
        }
        catch (err) {
            toast("Peer ping failed: " + (err && err.message ? err.message : String(err)), "err");
        }
    }
    const inviteStatusTone = (status) => {
        if (status === "accepted" || status === "online")
            return "border-emerald-500/25 bg-emerald-500/10 text-emerald-300";
        if (status === "error" || status === "expired" || status === "cancelled")
            return "border-red-500/25 bg-red-500/10 text-red-300";
        return "border-blue-500/25 bg-blue-500/10 text-blue-300";
    };
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Devices" sub={<>Peer-to-peer device cluster — invite another device, verify mutual challenge signatures, and unlock privileged actions with device biometrics, the Goodix fingerprint daemon, or explicit approval on this device.</>} actions={<>
            <Button variant="outline" size="sm" onClick={() => void enablePush()} disabled={pushBusy()}>
              <Bell class={"size-3.5 " + (pushBusy() ? "animate-pulse" : "")}/>
              {S.device?.pushStatus === "subscribed" ? "Push ready" : "Enable push doorbell"}
            </Button>
            <Button size="sm" onClick={() => void makeInvite()} disabled={inviteBusy()}>
              <Plus class="size-3.5"/>{inviteBusy() ? "Creating…" : "Invite device"}
            </Button>
          </>}/>

      <div class="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div class="rounded-xl border border-border bg-card p-3.5">
          <div class="flex items-center justify-between text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
            <span>This device</span><Smartphone class="size-3.5 text-blue-400"/>
          </div>
          <div class="mt-1.5 truncate text-[14px] font-semibold text-foreground">{S.device?.name || "…"}</div>
          <div class="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">{shortId(S.device?.id || "", 18)}</div>
        </div>
        <div class="rounded-xl border border-border bg-card p-3.5">
          <div class="flex items-center justify-between text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
            <span>Identity check</span><Fingerprint class="size-3.5 text-emerald-400"/>
          </div>
          <div class="mt-1.5 text-[14px] font-semibold {identityReady() ? 'text-emerald-300' : 'text-foreground'}">{identityReady() ? (fpReady() ? "Fingerprint verified" : "Verified · " + (S.privilege?.method || "device")) : fp().status === "connected" ? "Reader connected" : "Not verified"}</div>
          <div class="mt-0.5 truncate text-[10.5px] text-muted-foreground">{fp().templates?.length || 0} fingerprint template(s) on reader</div>
        </div>
        <div class="rounded-xl border border-border bg-card p-3.5">
          <div class="flex items-center justify-between text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
            <span>Peer devices</span><Wifi class="size-3.5 text-violet-400"/>
          </div>
          <div class="mt-1.5 text-[14px] font-semibold text-foreground">{onlines()} online · {devices().length} trusted</div>
          <div class="mt-0.5 text-[10.5px] text-muted-foreground">direct WebRTC · encrypted relay fallback</div>
        </div>
        <div class="rounded-xl border border-border bg-card p-3.5">
          <div class="flex items-center justify-between text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
            <span>Push doorbell</span><Bell class="size-3.5 text-blue-400"/>
          </div>
          <div class="mt-1.5 text-[14px] font-semibold text-foreground">{S.device?.pushStatus === "subscribed" ? "Subscribed" : "Not enabled"}</div>
          <div class="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">{S.device?.pushEndpointHost || "wake signal only"}</div>
        </div>
      </div>

      <div class="grid gap-4 xl:grid-cols-3">
        <div class="min-w-0 space-y-4 xl:col-span-2">
          {/* Reader surface published by the signed WASI module, only when needed */}
          <Show when={showReaderCard()}>
            <Show when={fingerprintUi()} fallback={<CardBox title={<span class="flex items-center gap-2"><Fingerprint class="size-3.5 text-emerald-400"/>Fingerprint reader</span>}>
                  <div class="p-4 text-[11.5px] text-muted-foreground">
                    Starting the fingerprint reader daemon…
                  </div>
                </CardBox>}>
              <WasiUiSurface ui={fingerprintUi()} context={fingerprintUiContext} onAction={(action, node) => void onFingerprintUiAction(action, node)}/>
            </Show>
          </Show>

          {/* Pairing */}
          <div class="grid gap-4 lg:grid-cols-2">
            <CardBox title={<span class="flex items-center gap-2"><Send class="size-3.5 text-blue-400"/>Invite a device</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">device #1 → device #2</span>}>
              <div class="space-y-3 p-4">
                <p class="text-[11.5px] leading-relaxed text-muted-foreground">
                  Create a one-time invite with a signed challenge and, when available, a WebRTC offer. The other device opens the link (or pastes
                  the <span class="font-mono">LL1.</span> code), signs your challenge with its own fixed key, and returns a signed join. You sign its
                  nonce back — both sides prove they hold the user's device keys. Direct WebRTC is used when it connects; the encrypted mesh relay
                  carries traffic when it does not.
                </p>
                <div class="flex flex-wrap items-center gap-2">
                  <Button size="sm" disabled={inviteBusy() || !!btBusy()} onClick={() => void makeInvite()}>
                    <Plus class="size-3.5"/>{inviteBusy() ? "Creating invite…" : "Create invite"}
                  </Button>
                  <Show when={btReady()}>
                    <Button variant="outline" size="sm" disabled={inviteBusy() || !!btBusy()} onClick={() => void createBluetoothInvite()}>
                      <Show when={btBusy() === "host"} fallback={<Bluetooth class="size-3.5"/>}>
                        <LoaderCircle class="size-3.5 animate-spin"/>
                      </Show>
                      {btBusy() === "host" ? "Waiting for nearby device…" : "Create & pair over Bluetooth"}
                    </Button>
                  </Show>
                </div>
                <Show when={btReady() && (btBusy() === "host" || (btScope() === "host" && (btStatus() || btError() || btResult())))}>
                  <div class="space-y-2 rounded-lg border border-border bg-background/40 p-2.5">
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-2 text-[11.5px] font-medium text-foreground"><Bluetooth class="size-3.5 text-blue-400"/>Bluetooth handoff</div>
                      <Show when={btBusy() === "host"}>
                        <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => void stopBluetooth()}><X class="size-3.5"/>Cancel</Button>
                      </Show>
                    </div>
                    <Show when={btStatus() && !btError() && (btBusy() === "host" || !btResult())}>
                      <div class="text-[10.5px] leading-relaxed text-muted-foreground">{btStatus()}</div>
                    </Show>
                    <Show when={btResult()?.direction === "host"}>
                      <div class="flex items-start gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-1.5 text-[10.5px] text-emerald-200">
                        <UserCheck class="mt-0.5 size-3.5 shrink-0"/>
                        <span>Paired with {btResult()?.peerName} over Bluetooth. The signed accept was returned on the same link.</span>
                      </div>
                    </Show>
                    <Show when={btError()}>
                      <div class="rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10.5px] text-red-200 break-words">{btError()}</div>
                    </Show>
                  </div>
                </Show>
                <Show when={activeInvites().length}>
                  <div class="space-y-2">
                    <For each={activeInvites()}>
                      {(inv) => (<div class="rounded-lg border border-border bg-background/40 p-2.5">
                          <div class="flex flex-wrap items-center gap-2">
                            <Badge variant="outline" class={"h-5 px-1.5 text-[10px] " + inviteStatusTone(inv.status)}>{inv.status}</Badge>
                            <span class="font-mono text-[11px] text-foreground/85">{shortId(inv.id, 14)}</span>
                            <span class="text-[11px] text-muted-foreground">{inv.direction === "join" ? "join request" : "invite"}</span>
                            <span class="ml-auto text-[10.5px] text-muted-foreground"><TimeAgo ts={inv.createdAt}/></span>
                          </div>
                          <Show when={inv.peerName}>
                            <div class="mt-1 text-[11.5px] text-foreground/85">peer: {inv.peerName}</div>
                          </Show>
                          <Show when={inv.error}>
                            <div class="mt-1 text-[11px] text-red-300">{inv.error}</div>
                          </Show>
                          <Show when={inv.direction === "invite" && inv.link}>
                            <div class="mt-2 space-y-1.5">
                              <div class="flex items-center gap-1.5">
                                <div class="min-w-0 flex-1"><CopyChip text={inv.link} display={inv.pushReady ? "invite link (push doorbell)" : "invite link (share manually)"} copyLabel="Copy invite link"/></div>
                                <CopyButton text={inv.code || ""} label="Copy LL1 invite code"/>
                              </div>
                              <Show when={inv.acceptCode}>
                                <div class="rounded border border-amber-500/25 bg-amber-500/10 p-2">
                                  <div class="mb-1 text-[10.5px] font-medium text-amber-200">Accept code — send this back to the joining device</div>
                                  <div class="flex items-start gap-1.5">
                                    <pre class="thin-scroll max-h-24 min-w-0 flex-1 overflow-auto font-mono text-[10px] break-all whitespace-pre-wrap text-amber-100/90">{inv.acceptCode}</pre>
                                    <CopyButton text={inv.acceptCode} label="Copy accept code"/>
                                  </div>
                                </div>
                              </Show>
                              <Show when={inv.status === "waiting"}>
                                <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                                  <Show when={btReady()}>
                                    <Button variant="outline" size="sm" class="h-7 text-[11px]" disabled={!!btBusy()} onClick={() => void hostBluetoothInvite(inv)}>
                                      <Show when={btBusy() === "host"} fallback={<Bluetooth class="size-3.5"/>}>
                                        <LoaderCircle class="size-3.5 animate-spin"/>
                                      </Show>
                                      {btBusy() === "host" ? "Pairing…" : "Pair over Bluetooth"}
                                    </Button>
                                  </Show>
                                  <Button variant="outline" size="sm" class="h-7 text-[11px]" onClick={() => setManualJoinFor(manualJoinFor() === inv.id ? null : inv.id)}>
                                    <LogIn class="size-3.5"/>Paste join code
                                  </Button>
                                  <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => cancelInvite(inv.id)}><X class="size-3.5"/>Cancel</Button>
                                </div>
                                <Show when={manualJoinFor() === inv.id}>
                                  <div class="flex items-start gap-1.5 pt-1">
                                    <textarea class={textareaCls + " thin-scroll h-20 font-mono text-[10.5px]"} placeholder="LL1.…" aria-label="Manual join code for the other device" value={manualJoinCode()} onInput={(e) => setManualJoinCode(e.currentTarget.value)}/>
                                    <Button size="sm" onClick={() => void doManualJoin(inv.id)}>Send</Button>
                                  </div>
                                </Show>
                              </Show>
                            </div>
                          </Show>
                          <Show when={inv.direction === "join"}>
                            <div class="mt-2 space-y-1.5">
                              <Show when={inv.status === "manual" && inv.fallbackCode}>
                                <div class="rounded border border-blue-500/25 bg-blue-500/10 p-2">
                                  <div class="mb-1 text-[10.5px] font-medium text-blue-200">Join code — send this back to {inv.peerName || "the inviter"}</div>
                                  <div class="flex items-start gap-1.5">
                                    <pre class="thin-scroll max-h-24 min-w-0 flex-1 overflow-auto font-mono text-[10px] break-all whitespace-pre-wrap text-blue-100/90">{inv.fallbackCode}</pre>
                                    <CopyButton text={inv.fallbackCode} label="Copy join code"/>
                                  </div>
                                </div>
                              </Show>
                            </div>
                          </Show>
                          <div class="mt-2 flex items-center justify-end gap-1">
                            <Show when={inv.status !== "waiting" && inv.status !== "waiting-accept"}>
                              <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => closeInvite(inv.id)}><X class="size-3.5"/>Dismiss</Button>
                            </Show>
                          </div>
                        </div>)}
                    </For>
                  </div>
                </Show>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><QrCode class="size-3.5 text-violet-400"/>Join a device's cluster</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">device #2 → device #1</span>}>
              <div class="space-y-3 p-4">
                <Show when={btReady()}>
                  <div class="space-y-2 rounded-lg border border-border bg-background/40 p-2.5">
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-2 text-[11.5px] font-medium text-foreground"><Bluetooth class="size-3.5 text-blue-400"/>Bluetooth nearby</div>
                      <Show when={btBusy()}>
                        <Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => void stopBluetooth()}><X class="size-3.5"/>Cancel</Button>
                      </Show>
                    </div>
                    <p class="text-[10.5px] leading-relaxed text-muted-foreground">
                      Turn on Bluetooth on both phones. Start Bluetooth handoff on the other phone, then scan here and choose it.
                      The signed challenge and accept still verify both fixed device keys.
                    </p>
                    <Button variant="outline" size="sm" disabled={!!btBusy()} onClick={() => void scanBluetooth()}>
                      <Show when={btBusy() === "scan"} fallback={<Bluetooth class="size-3.5"/>}>
                        <LoaderCircle class="size-3.5 animate-spin"/>
                      </Show>
                      {btBusy() === "scan" ? "Scanning nearby…" : "Scan Bluetooth"}
                    </Button>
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
                                <div class="truncate font-mono text-[10px] text-muted-foreground">{dev.address}{dev.bonded ? " · paired" : ""}</div>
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
                      <div class="rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10.5px] text-red-200 break-words">{btError()}</div>
                    </Show>
                    <Show when={btResult()?.direction === "join"}>
                      <div class="flex items-start gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-1.5 text-[10.5px] text-emerald-200">
                        <UserCheck class="mt-0.5 size-3.5 shrink-0"/>
                        <span>Paired with {btResult()?.peerName} over Bluetooth. Both device signatures verified.</span>
                      </div>
                    </Show>
                  </div>
                </Show>
                <div>
                  <label class={labelCls}>Invite link or LL1 code</label>
                  <textarea class={textareaCls + " thin-scroll min-h-[84px] font-mono text-[10.5px]"} placeholder="Paste an invite link (…#join=LL1.…) or code (LL1.…)" aria-label="Invite link or LL1 join code" value={joinCode()} onInput={(e) => setJoinCode(e.currentTarget.value)} spellcheck={false}/>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <Button size="sm" disabled={joinBusy()} onClick={() => void doJoin()}>
                    <Link2 class="size-3.5"/>{joinBusy() ? "Signing challenge…" : "Join this device"}
                  </Button>
                </div>
                <Show when={joinResult()}>
                  {(r) => (<div class={"rounded-lg border px-3 py-2 text-[11.5px] " + (r().ok ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-200" : "border-red-500/25 bg-red-500/10 text-red-200")}>
                      <Show when={r().ok} fallback={<span>{r().error}</span>}>
                        <div>
                          {r().sent ? "Join request pushed to " + (r().inviter || "the inviter") + " — waiting for the signed accept." : "Push unavailable — send this join code back to " + (r().inviter || "the inviter") + ":"}
                        </div>
                        <Show when={r().manualCode}>
                          <div class="mt-1.5 flex items-start gap-1.5">
                            <pre class="thin-scroll max-h-24 min-w-0 flex-1 overflow-auto font-mono text-[10px] break-all whitespace-pre-wrap">{r().manualCode}</pre>
                            <CopyButton text={r().manualCode} label="Copy join code"/>
                          </div>
                        </Show>
                      </Show>
                    </div>)}
                </Show>

                <div class="border-t border-border/60 pt-3">
                  <label class={labelCls}>Accept code from inviter (manual fallback)</label>
                  <div class="flex items-start gap-2">
                    <textarea class={textareaCls + " thin-scroll min-h-[64px] flex-1 font-mono text-[10.5px]"} placeholder="LL1.… accept code" aria-label="Accept code from inviter" value={acceptCode()} onInput={(e) => setAcceptCode(e.currentTarget.value)} spellcheck={false}/>
                    <Button variant="outline" size="sm" disabled={acceptBusy()} onClick={() => void doManualAccept()}>
                      <UserCheck class="size-3.5"/>Verify
                    </Button>
                  </div>
                  <p class="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                    Verifies the inviter's signature over your join nonce and public key with the key from the invite.
                  </p>
                </div>
              </div>
            </CardBox>
          </div>

          {/* Trusted devices */}
          <CardBox title={<span class="flex items-center gap-2">
                <Wifi class="size-3.5 text-emerald-400"/>Trusted devices
                <span class="font-mono text-[11px] font-normal text-muted-foreground">{devices().length}</span>
              </span>} right={<span class="text-[10.5px] text-muted-foreground">{onlines()} online · direct WebRTC or encrypted relay</span>} bodyClass="">
            <Show when={devices().length} fallback={<div class="px-4 py-8 text-center text-[11.5px] text-muted-foreground">No paired devices yet. Create an invite and open it on your other device.</div>}>
              <div class="thin-scroll overflow-x-auto">
                <table class="w-full text-left text-[11.5px]">
                  <thead class="bg-secondary/30 text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    <tr>
                      <th scope="col" class="px-4 py-2 font-medium">Device</th>
                      <th scope="col" class="px-3 py-2 font-medium">State</th>
                      <th scope="col" class="px-3 py-2 font-medium">Transport</th>
                      <th scope="col" class="px-3 py-2 font-medium">RTT</th>
                      <th scope="col" class="px-3 py-2 font-medium">Last seen</th>
                      <th scope="col" class="px-3 py-2 font-medium">Public key</th>
                      <th scope="col" class="px-4 py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border/60">
                    <For each={devices()}>
                      {(d) => (<tr class="hover:bg-secondary/20">
                          <td class="px-4 py-2">
                            <div class="flex items-center gap-2">
                              <span class={"h-1.5 w-1.5 shrink-0 rounded-full " + (d.state === "Online" ? "bg-emerald-400" : "bg-zinc-500")}/>
                              <div class="min-w-0">
                                <div class="truncate font-medium text-foreground">{d.name || d.id}</div>
                                <div class="truncate font-mono text-[10px] text-muted-foreground">{shortId(d.id, 16)}</div>
                              </div>
                            </div>
                          </td>
                          <td class="px-3 py-2">
                            <span class={"text-[11px] " + (d.state === "Online" ? "text-emerald-300" : "text-muted-foreground")}>{d.state || "Offline"}</span>
                          </td>
                          <td class="px-3 py-2 font-mono text-[10.5px] text-muted-foreground">{d.transport || "webrtc-direct"}</td>
                          <td class="px-3 py-2 font-mono text-[10.5px] text-foreground/80">{d.rttMs != null ? d.rttMs + " ms" : "—"}</td>
                          <td class="px-3 py-2 text-muted-foreground"><TimeAgo ts={d.lastSeen || null}/></td>
                          <td class="px-3 py-2">
                            <span class="inline-flex items-center gap-1 font-mono text-[10.5px] text-muted-foreground" title={d.pub || ""}>
                              <KeyRound class="size-3"/>{shortKey(d.pub || "")}
                              <CopyButton text={d.pub || ""} label="Copy device public key"/>
                            </span>
                          </td>
                          <td class="px-4 py-2">
                            <div class="flex items-center justify-end gap-1">
                              <Button variant="ghost" size="icon-sm" title="Ping peer" aria-label="Ping peer" onClick={() => void pingDevice(d.id)}><Activity class="size-3.5"/></Button>
                              <PrivilegedButton size="icon-sm" class="size-7 border-transparent bg-transparent text-amber-200/80 hover:border-amber-400/40 hover:bg-amber-500/10" action={"removing trusted device " + (d.name || d.id)} title="Remove device" onClick={() => removeDevice(d.id)}><Trash2 class="size-3.5"/></PrivilegedButton>
                            </div>
                          </td>
                        </tr>)}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </CardBox>
        </div>

        {/* Sidebar */}
        <div class="min-w-0 space-y-4">
          <Show when={platformReady() || S.device?.platformEnrolledAt}>
            <CardBox title={<span class="flex items-center gap-2"><ShieldCheck class="size-3.5 text-emerald-400"/>Device biometrics</span>}>
              <div class="space-y-2.5 p-4 text-[11.5px] leading-relaxed text-muted-foreground">
                <p>
                  Use Android biometrics or screen lock, Touch ID, Windows Hello or this device's passcode to verify identity before invites and joins.
                  The private key stays in secure hardware.
                </p>
                <Button variant="outline" size="sm" disabled={!!fp().busy || !!fp().enrolling} onClick={() => void enrollDeviceBiometrics()}>
                  <Fingerprint class="size-3.5"/> {S.device?.platformEnrolledAt ? "Re-confirm device biometrics" : "Set up device biometrics"}
                </Button>
                <Show when={platformError()}>
                  <div class="text-[11px] text-muted-foreground">{platformError()}</div>
                </Show>
              </div>
            </CardBox>
          </Show>
          <CardBox title={<span class="flex items-center gap-2"><KeyRound class="size-3.5 text-blue-400"/>This device identity</span>} right={<HelpPopover title="Non-exportable device key" label="About device identity"><p>The identity is a fixed ECDSA P-256 key. On the Android app it is generated in Android Keystore and never leaves secure hardware; in browsers it is a non-extractable WebCrypto key stored in IndexedDB. Only signatures leave the device; the private key cannot be exported or copied. The public key is what peers verify.</p></HelpPopover>}>
            <div class="space-y-2.5 p-4">
              <div>
                <label class={labelCls}>Device name</label>
                <div class="flex items-center gap-2">
                  <input class={inputCls} value={nameDraft()} onInput={(e) => setNameDraft(e.currentTarget.value)} placeholder="Device name" aria-label="Device name" maxlength={48}/>
                  <Button variant="outline" size="sm" onClick={() => void saveName()}>Save</Button>
                </div>
              </div>
              <div class="space-y-1.5 border-t border-border/60 pt-2 text-[11px]">
                <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Device ID</span><span class="flex items-center gap-1 font-mono text-foreground/85">{shortId(S.device?.id || "", 20)}<CopyButton text={S.device?.id || ""} label="Copy device ID"/></span></div>
                <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Platform</span><span class="font-mono text-foreground/85">{S.device?.platform || "—"}</span></div>
              <Show when={nativeAvailable()}>
                <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Key storage</span><span class="text-foreground/85">Android Keystore</span></div>
              </Show>
                <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Created</span><span class="text-foreground/85"><TimeAgo ts={S.device?.createdAt || null}/></span></div>
                <div class="flex items-start justify-between gap-2"><span class="text-muted-foreground">Public key</span><span class="flex min-w-0 items-center gap-1 font-mono text-[10.5px] text-foreground/85"><span class="truncate" title={S.device?.pub || ""}>{shortKey(S.device?.pub || "")}</span><CopyButton text={S.device?.pub || ""} label="Copy public key"/></span></div>
              </div>
              <div class="rounded-lg border border-border bg-background/30 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
                <ShieldCheck class="mr-1 inline size-3.5 text-emerald-400"/>
                Invites are not signed by the inviter; the joining device signs the inviter's challenge and the inviter signs the joiner's nonce. Both signatures are verified against fixed device keys, so trust is granted only between devices that prove they belong to the same user.
              </div>
              <Show when={usbSupported() && !showReaderCard()}>
                <Button variant="ghost" size="sm" class="h-7 w-full justify-start text-[11px] text-muted-foreground" onClick={() => void connectReader()}>
                  <Usb class="size-3.5"/> Connect fingerprint reader
                </Button>
              </Show>
            </div>
          </CardBox>

          <Show when={usbDevices().length}>
            <CardBox title={<span class="flex items-center gap-2"><Usb class="size-3.5 text-blue-400"/>Granted USB devices</span>} right={<Button variant="ghost" size="icon-sm" title="Refresh USB device list" aria-label="Refresh USB device list" onClick={() => void listUsbDevices().then(setUsbDevices).catch(() => { })}><RefreshCw class="size-3.5"/></Button>}>
              <div class="space-y-1.5 p-4">
                <For each={usbDevices()}>
                  {(d) => (<div class="flex items-center gap-2 rounded-md border border-border bg-background/40 px-2.5 py-1.5 text-[11px]">
                      <PlugZap class="size-3.5 shrink-0 text-muted-foreground"/>
                      <span class="min-w-0 flex-1 truncate font-mono text-foreground/85">{d.productName || "USB device"}</span>
                      <span class="font-mono text-[10px] text-muted-foreground">{d.vendorId}:{d.productId}</span>
                    </div>)}
                </For>
              </div>
            </CardBox>
          </Show>

          <CardBox title={<span class="flex items-center gap-2"><Activity class="size-3.5 text-violet-400"/>Device log</span>} right={<Button variant="ghost" size="sm" class="h-7 text-[11px]" onClick={() => clearDeviceLog()}>Clear</Button>}>
            <div class="thin-scroll max-h-[300px] divide-y divide-border/40 overflow-auto">
              <Show when={S.deviceLog?.length} fallback={<div class="px-4 py-6 text-center text-[11.5px] text-muted-foreground">No device activity yet.</div>}>
                <For each={(S.deviceLog || []).slice(0, 60)}>
                  {(l) => (<div class="flex items-start gap-2 px-3 py-1.5 text-[11px]">
                      <span class="mt-0.5 shrink-0 rounded bg-secondary px-1 font-mono text-[9.5px] text-muted-foreground">{l.kind}</span>
                      <span class="min-w-0 flex-1 break-words text-foreground/80">{l.text}</span>
                      <span class="shrink-0 font-mono text-[10px] text-muted-foreground/70">{when(l.ts)}</span>
                    </div>)}
                </For>
              </Show>
            </div>
          </CardBox>

          <CardBox title={<span class="flex items-center gap-2"><Bell class="size-3.5 text-blue-400"/>Wake signals</span>} right={<span class="font-mono text-[10.5px] text-muted-foreground">{S.signalLog?.length || 0}</span>}>
            <div class="thin-scroll max-h-[220px] divide-y divide-border/40 overflow-auto">
              <Show when={S.signalLog?.length} fallback={<div class="px-4 py-6 text-center text-[11.5px] text-muted-foreground">No doorbell signals received yet. Push only wakes the console to reconnect over WebRTC.</div>}>
                <For each={(S.signalLog || []).slice(0, 40)}>
                  {(l) => (<div class="flex items-start gap-2 px-3 py-1.5 text-[11px]">
                      <span class="mt-0.5 shrink-0 rounded bg-secondary px-1 font-mono text-[9.5px] text-muted-foreground">{l.kind}</span>
                      <span class="min-w-0 flex-1 break-words text-foreground/80">{l.from ? l.from + " · " : ""}{l.summary}</span>
                      <span class="shrink-0 font-mono text-[10px] text-muted-foreground/70">{when(l.ts)}</span>
                    </div>)}
                </For>
              </Show>
            </div>
          </CardBox>
        </div>
      </div>
    </div>);
}
