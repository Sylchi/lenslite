import { For, Show, createSignal, createEffect, onMount } from "solid-js";
import { S } from "@/lib/store";
import { PageHeader, CardBox, Chip, CopyButton, inputCls, HelpPopover, TimeAgo, Kv, SubTabs } from "@/components/common";
import { Button } from "@/components/ui/button";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { toast } from "@/lib/toast";
import { go } from "@/lib/ui";
import { formatMesh, shortWallet } from "@/lib/wallet";
import {
    refreshTimeWallet,
    refreshTimeWitness,
    claimTimeCredit,
    settleSymbolPayments,
    configureTimeWallet,
    initializeTimeProgram,
    timeRates,
    timeAvailableMicros,
    timeSessionEarnedMicros,
    timeSymbolFeeMicros,
} from "@/lib/mesh-time";
import { claimAmountMs } from "@/lib/mesh-time-core";
import {
    Wallet, Coins, RefreshCw, ShieldCheck, KeyRound, Globe, Receipt, Clock, CircleAlert,
    Send, History, ArrowUpRight, ArrowDownLeft, MessageSquare, Timer, Radio, Server,
} from "lucide-solid";

const KIND_LABEL = {
    claim: "Online time claim",
    symbols: "Symbol transfer fee",
    init: "Program initialization",
    transfer: "MESH transfer",
    "deposit-usdc": "USDC buy-in",
    withdraw: "USDC exit",
    "cas-store": "CAS storage",
    "cas-fetch": "CAS fetch",
    "pkg-buy": "Package purchase",
    "pkg-rent": "Package rental",
    "pod-lease": "Pod runtime",
};
function kindLabel(kind) {
    return KIND_LABEL[kind] || String(kind || "entry");
}
function formatDuration(ms) {
    const total = Math.max(0, Math.trunc(Number(ms) || 0));
    if (total < 1000)
        return total + " ms";
    const seconds = Math.floor(total / 1000);
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h)
        return h + "h " + m + "m " + s + "s";
    if (m)
        return m + "m " + s + "s";
    return s + "s";
}
function formatMsPrecise(ms) {
    const n = Math.max(0, Math.trunc(Number(ms) || 0));
    return n.toLocaleString() + " ms";
}

export function WalletView() {
    const time = () => S.meshTime;
    const connected = () => S.mesh.status === "connected";
    const online = () => connected() && !!time().online;
    const balance = () => Number(time().balanceMicros || 0);
    const pendingSymbols = () => Number(time().pendingSymbols || 0);
    const transactions = () => time().transactions || [];
    const rates = () => timeRates();
    const available = () => timeAvailableMicros();
    const sessionEarned = () => timeSessionEarnedMicros();
    const pendingFee = () => timeSymbolFeeMicros(pendingSymbols());
    const gateway = () => time().gateway || null;
    const config = () => time().config || null;
    const claimableMs = () => claimAmountMs(time().sessionMs, rates().maxClaimMs);
    const readyToClaim = () => claimableMs() > 0 && !!config() && connected();
    const bound = () => !!time().binding && time().binding === time().address;

    const [walletTab, setWalletTab] = createSignal("overview");
    const [refreshing, setRefreshing] = createSignal(false);
    const [claiming, setClaiming] = createSignal(false);
    const [settling, setSettling] = createSignal(false);
    const [witnessBusy, setWitnessBusy] = createSignal(false);
    const [rpcInput, setRpcInput] = createSignal(S.meshTime.rpcUrl || "");
    const [programInput, setProgramInput] = createSignal(S.meshTime.programId || "");
    const [configBusy, setConfigBusy] = createSignal(false);
    const [initBusy, setInitBusy] = createSignal(false);

    createEffect(() => {
        setRpcInput(time().rpcUrl || "");
        setProgramInput(time().programId || "");
    });

    const tone = (tx) => Number(tx.deltaMicros || 0) < 0 ? "text-red-300" : Number(tx.deltaMicros || 0) > 0 ? "text-emerald-300" : "text-muted-foreground";
    const icon = (kind) => kind === "claim" ? ArrowDownLeft : kind === "symbols" ? ArrowUpRight : kind === "init" ? ShieldCheck : kind === "transfer" ? Coins : Receipt;

    async function syncWallet(manual = false) {
        if (!connected())
            return;
        setRefreshing(true);
        try {
            await refreshTimeWallet();
            await refreshTimeWitness().catch(() => null);
            if (manual)
                toast("Time wallet synced · " + formatMesh(balance()) + " MESH", "ok");
        }
        catch (err) {
            if (manual)
                toast(err?.message || String(err), "err");
        }
        finally {
            setRefreshing(false);
        }
    }
    async function submitClaim() {
        if (claiming() || time().claiming)
            return;
        setClaiming(true);
        try {
            const res = await claimTimeCredit();
            if (res)
                toast("Claimed " + formatMesh(res.mintedMicros) + " MESH for " + formatDuration(res.claimedMs) + " online", "ok");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setClaiming(false);
        }
    }
    async function submitSettle() {
        if (settling() || time().settling)
            return;
        setSettling(true);
        try {
            const res = await settleSymbolPayments();
            if (res)
                toast("Paid " + formatMesh(res.feeMicros) + " MESH for " + res.symbols + " symbol" + (res.symbols === 1 ? "" : "s"), "ok");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setSettling(false);
        }
    }
    async function refreshWitness() {
        if (!connected() || witnessBusy())
            return;
        setWitnessBusy(true);
        try {
            await refreshTimeWitness();
            toast("Time witness ready", "ok");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setWitnessBusy(false);
        }
    }
    async function saveConfig() {
        if (configBusy())
            return;
        setConfigBusy(true);
        try {
            await configureTimeWallet({ rpcUrl: rpcInput(), programId: programInput() });
            toast("Time wallet network updated", "ok");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setConfigBusy(false);
        }
    }
    async function initializeProgram() {
        if (initBusy())
            return;
        setInitBusy(true);
        try {
            const sig = await initializeTimeProgram();
            toast("Initialized MESH time program · " + sig.slice(0, 12) + "…", "ok");
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setInitBusy(false);
        }
    }
    async function copyAddress() {
        try {
            await navigator.clipboard.writeText(time().address || "");
            toast("Solana wallet address copied", "ok");
        }
        catch {
            toast("Clipboard is unavailable", "err");
        }
    }
    function openChats() {
        go("chats");
    }
    createEffect(() => {
        if (connected() && S.mesh.connectedAt && !time().loaded && !time().syncing)
            void syncWallet(false);
    });
    onMount(() => {
        if (connected())
            void syncWallet(false);
    });

    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader title="Wallet" sub={<>MESH is time online · earn 1 MESH per millisecond online · spend 1 MESH per symbol transferred to the serving node</>} actions={<>
            <span class={"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium " + (connected() ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : "border-border bg-secondary/50 text-muted-foreground")}>
              <span class={"h-1.5 w-1.5 rounded-full " + (connected() ? "bg-emerald-400" : "bg-zinc-500")}/>
              {connected() ? (online() ? "online · earning" : "mesh connected") : "mesh offline"}
            </span>
            <Button variant="outline" size="sm" class="h-8" disabled={!connected() || refreshing()} onClick={() => void syncWallet(true)}>
              <RefreshCw class={"size-3.5 " + (refreshing() || time().syncing ? "animate-spin" : "")}/>Refresh
            </Button>
            <Button size="sm" class="h-8" disabled={!readyToClaim() || claiming() || time().claiming} onClick={() => void submitClaim()}>
              <Show when={claiming() || time().claiming} fallback={<Timer class="size-3.5"/>}>
                <RefreshCw class="size-3.5 animate-spin"/>
              </Show>
              {claiming() || time().claiming ? "Claiming…" : "Claim now"}
            </Button>
          </>}/>

      <Show when={!connected()}>
        <div class="mb-4 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-amber-200">
          Connect to the mesh to earn online time, reach a time witness and settle symbol fees. Showing the last locally cached snapshot until the device reconnects.
          <button type="button" class="ml-1.5 text-blue-300 hover:underline" onClick={() => go("network")}>Open Mesh</button>
        </div>
      </Show>

      <Show when={time().error}>
        <div class="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-rose-200">
          <CircleAlert class="mt-0.5 size-3.5 shrink-0"/>
          <span class="min-w-0 break-words">{time().error}</span>
        </div>
      </Show>

      <SubTabs
        label="Wallet sections"
        value={walletTab()}
        onChange={setWalletTab}
        tabs={[
          { id: "overview", label: "Overview", icon: Coins },
          { id: "movement", label: "Earn & spend", icon: Clock },
          { id: "activity", label: "Activity", icon: Receipt, count: transactions().length },
          { id: "details", label: "Details & witness", icon: ShieldCheck },
        ]}
      />

      <Show when={walletTab() === "overview"}>
      <div class="grid gap-4 xl:grid-cols-3">
        <CardBox class="xl:col-span-2" title={<span class="flex items-center gap-2"><Coins class="size-3.5 text-amber-400"/>MESH time balance<HelpPopover title="MESH is time online" label="About time-credit MESH" width="w-[min(390px,calc(100vw-24px))]"><p>MESH is minted on Solana only for online time witnessed by this device heartbeat and peer witnesses: 1 MESH per millisecond online. There is no admin mint and no USDC reserve. Transfers cost 1 MESH per symbol, paid to the node that serves the transfer. Use all of your credit and you can always earn more by staying online.</p></HelpPopover></span>} right={<span class="font-mono text-[10px] text-muted-foreground">{time().updatedAt ? <TimeAgo ts={time().updatedAt}/> : "not synced"}</span>} bodyClass="p-4">
          <div class="flex flex-wrap items-end justify-between gap-4">
            <div class="min-w-0">
              <div class="flex items-baseline gap-2">
                <span class="font-mono text-[30px] leading-none font-semibold tracking-tight text-foreground">{formatMesh(balance())}</span>
                <span class="text-[12px] font-medium text-amber-300">MESH</span>
              </div>
              <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span>Available after pending symbol fees <span class="font-mono text-foreground/80">{formatMesh(available())}</span> MESH</span>
                <span class="inline-flex items-center gap-1"><BeforeDot active={online()}/>{online() ? "earning while online" : "offline"}</span>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-x-5 gap-y-1 text-right text-[10.5px] text-muted-foreground">
              <span>Earned this session</span>
              <span class="font-mono text-emerald-300">+{formatMesh(sessionEarned())}</span>
              <span>Unclaimed online time</span>
              <span class="font-mono text-foreground/80">{formatDuration(time().sessionMs)}</span>
            </div>
          </div>
          <div class="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/40 px-2.5 py-2">
            <Wallet class="size-3.5 shrink-0 text-amber-400"/>
            <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-foreground/85" title={time().address || ""}>{time().address || "Generating local Solana wallet…"}</span>
            <CopyButton text={time().address || ""} label="Copy Solana wallet address"/>
          </div>
          <div class="mt-3 grid gap-2 sm:grid-cols-3">
            <Button variant="outline" size="sm" class="h-8 justify-start" onClick={openChats}>
              <MessageSquare class="size-3.5 text-blue-400"/>Open chats · 1 MESH/symbol
            </Button>
            <Button variant="outline" size="sm" class="h-8 justify-start" disabled={!connected()} onClick={() => setWalletTab("movement")}>
              <Timer class="size-3.5 text-emerald-400"/>Earn online time
            </Button>
            <Button variant="outline" size="sm" class="h-8 justify-start" disabled={!connected()} onClick={() => setWalletTab("details")}>
              <ShieldCheck class="size-3.5 text-violet-400"/>Witness &amp; program
            </Button>
          </div>
          <div class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Session online" value={formatDuration(time().sessionMs)} mono/>
            <Stat label="Lifetime online" value={formatDuration(time().lifetimeOnlineMs)} mono/>
            <Stat label="Claimed online" value={formatDuration(time().claimedMs)} mono/>
            <Stat label="Pending symbols" value={String(pendingSymbols())} mono/>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><ShieldCheck class="size-3.5 text-emerald-400"/>Witness &amp; serving node</span>} right={<span class={"font-mono text-[10px] " + (bound() ? "text-emerald-300" : "text-amber-300")}>{bound() ? "bound" : "not bound"}</span>} bodyClass="p-4">
          <div class="space-y-2.5">
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Time witness (peer node)</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <Radio class="size-3.5 shrink-0 text-emerald-400"/>
                <span class="min-w-0 flex-1 truncate font-mono text-[9.5px] text-foreground/80" title={gateway()?.pubkey || ""}>{gateway()?.pubkey ? shortWallet(gateway().pubkey, 14, 8) : "connect to bind a witness"}</span>
                <CopyButton text={gateway()?.pubkey || ""} label="Copy witness public key"/>
              </div>
            </div>
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Serving fee address</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <Server class="size-3.5 shrink-0 text-violet-400"/>
                <span class="min-w-0 flex-1 truncate font-mono text-[9.5px] text-foreground/80" title={gateway()?.provider || ""}>{gateway()?.provider ? shortWallet(gateway().provider, 14, 8) : "advertised by the serving node"}</span>
                <CopyButton text={gateway()?.provider || ""} label="Copy serving fee address"/>
              </div>
            </div>
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Program</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <KeyRound class="size-3.5 shrink-0 text-sky-400"/>
                <span class="min-w-0 flex-1 truncate font-mono text-[9.5px] text-foreground/80" title={time().programId || ""}>{shortWallet(time().programId || "", 14, 8)}</span>
                <CopyButton text={time().programId || ""} label="Copy MESH program id"/>
              </div>
            </div>
            <div class="rounded-md border border-border/70 bg-background/40 p-2 text-[10px] leading-relaxed text-muted-foreground">
              The witness only co-signs <span class="font-mono text-foreground/80">claim_uptime</span> for time it observed on this connection. It never holds your funds. Any node on the mesh can perform the witness or serving role without becoming a central authority.
            </div>
          </div>
        </CardBox>
      </div>

      <div class="mt-4 grid gap-4 xl:grid-cols-2">
        <CardBox title={<span class="flex items-center gap-2"><Timer class="size-3.5 text-emerald-400"/>Online time</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{formatMsPrecise(time().sessionMs)} unclaimed</span>} bodyClass="p-4">
          <div class="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div class="font-mono text-[22px] leading-none font-semibold text-foreground">{formatDuration(time().sessionMs)}</div>
              <div class="mt-1 text-[10.5px] text-muted-foreground">≈ <span class="font-mono text-emerald-300">{formatMesh(sessionEarned())}</span> MESH earned but not yet claimed</div>
            </div>
            <Button size="sm" class="h-8" disabled={!readyToClaim() || claiming() || time().claiming} onClick={() => void submitClaim()}>
              <Show when={claiming() || time().claiming} fallback={<Timer class="size-3.5"/>}>
                <RefreshCw class="size-3.5 animate-spin"/>
              </Show>
              {claiming() || time().claiming ? "Claiming…" : "Claim now"}
            </Button>
          </div>
          <div class="mt-3 grid gap-2 sm:grid-cols-3">
            <Kv k="Earn rate" mono>{formatMesh(rates().microsPerMs)} MESH / ms</Kv>
            <Kv k="Claim batch" mono>{formatDuration(claimableMs() || 0)} ready</Kv>
            <Kv k="Max per claim" mono>{formatDuration(rates().maxClaimMs)}</Kv>
          </div>
          <div class="mt-2 text-[10px] leading-relaxed text-muted-foreground">
            A 1-second device heartbeat adds online time; gaps longer than 3 seconds are not credited. Claims are batched to whole seconds and require at least {(rates().minWitnesses || 1)} witness signature.
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Coins class="size-3.5 text-amber-400"/>Symbol transfers</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{pendingSymbols()} pending</span>} bodyClass="p-4">
          <div class="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div class="font-mono text-[22px] leading-none font-semibold text-foreground">{formatMesh(pendingFee())} <span class="text-[11px] font-medium text-amber-300">MESH pending</span></div>
              <div class="mt-1 text-[10.5px] text-muted-foreground">{pendingSymbols()} symbol{pendingSymbols() === 1 ? "" : "s"} debited locally and waiting to settle to the serving node</div>
            </div>
            <Button variant="outline" size="sm" class="h-8" disabled={!connected() || !pendingSymbols() || settling() || time().settling} onClick={() => void submitSettle()}>
              <Show when={settling() || time().settling} fallback={<Send class="size-3.5"/>}>
                <RefreshCw class="size-3.5 animate-spin"/>
              </Show>
              {settling() || time().settling ? "Settling…" : "Settle now"}
            </Button>
          </div>
          <div class="mt-3 grid gap-2 sm:grid-cols-3">
            <Kv k="Per symbol" mono>{formatMesh(rates().microsPerSymbol)} MESH</Kv>
            <Kv k="Lifetime symbols" mono>{Number(time().lifetimeSymbols || 0).toLocaleString()}</Kv>
            <Kv k="Serving node" mono>{gateway()?.provider ? shortWallet(gateway().provider, 8, 6) : "—"}</Kv>
          </div>
          <div class="mt-2 text-[10px] leading-relaxed text-muted-foreground">
            Every Unicode code point in a chat message and every byte in an attachment costs one MESH. Pending symbol fees reduce available balance immediately and settle to the serving node on Solana.
          </div>
        </CardBox>
      </div>

      <CardBox class="mt-4" title={<span class="flex items-center gap-2"><Receipt class="size-3.5 text-blue-400"/>Recent activity</span>} right={<button type="button" class="text-[11.5px] text-primary hover:underline" onClick={() => setWalletTab("activity")}>View all {transactions().length} entries</button>}>
        <Show when={transactions().length} fallback={<div class="px-4 py-6 text-center text-[11.5px] text-muted-foreground">No time-wallet activity yet. Stay online to earn MESH, then send a message to spend one MESH per symbol.</div>}>
          <div class="divide-y divide-border/60">
            <For each={transactions().slice(0, 4)}>
              {(tx) => {
                const Icon = icon(tx.kind);
                return (<div class="flex items-center gap-2.5 px-4 py-2.5">
                    <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-secondary/40 text-muted-foreground"><Icon class="size-3.5"/></span>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-[11.5px] text-foreground/90">{kindLabel(tx.kind)}</span>
                      <span class="block truncate font-mono text-[9.5px] text-muted-foreground">{tx.memo || tx.ref || "time wallet"}</span>
                    </span>
                    <span class={"shrink-0 font-mono text-[11px] " + tone(tx)}>
                      {Number(tx.deltaMicros || 0) > 0 ? "+" : ""}{formatMesh(tx.deltaMicros || 0)} MESH
                    </span>
                    <span class="hidden w-16 shrink-0 text-right text-[9.5px] text-muted-foreground sm:block"><TimeAgo ts={tx.at}/></span>
                  </div>);
              }}
            </For>
          </div>
        </Show>
      </CardBox>
      </Show>

      <Show when={walletTab() === "movement"}>
      <div class="mt-4 grid gap-4 lg:grid-cols-2">
        <CardBox title={<span class="flex items-center gap-2"><Clock class="size-3.5 text-emerald-400"/>Earn online time</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{online() ? "receiving heartbeat credit" : "offline"}</span>} bodyClass="p-4">
          <div class="space-y-3">
            <div class="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-3 py-2.5">
              <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 text-emerald-300"><Clock class="size-4"/></span>
              <div class="min-w-0 flex-1">
                <div class="font-mono text-[16px] leading-tight text-foreground">{formatDuration(time().sessionMs)}</div>
                <div class="text-[10px] text-muted-foreground">Unclaimed session time · +{formatMesh(sessionEarned())} MESH accrued</div>
              </div>
              <span class={"h-2 w-2 shrink-0 rounded-full " + (online() ? "animate-pulse bg-emerald-400" : "bg-zinc-500")}/>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <Kv k="Rate" mono>{formatMesh(rates().microsPerMs)} MESH / ms online</Kv>
              <Kv k="Max per claim" mono>{formatDuration(rates().maxClaimMs)}</Kv>
              <Kv k="Min witnesses" mono>{rates().minWitnesses}</Kv>
              <Kv k="Claimed lifetime" mono>{formatDuration(time().claimedMs)}</Kv>
            </div>
            <Show when={!config()}>
              <div class="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-[11px] leading-relaxed text-amber-200">
                <div class="flex items-start gap-2">
                  <CircleAlert class="mt-0.5 size-3.5 shrink-0"/>
                  <span>No MESH time-program account was found on <span class="font-mono break-all">{time().rpcUrl}</span>. Check the RPC and program id in Details &amp; witness, or initialize the program there (the payer wallet needs SOL for rent).</span>
                </div>
              </div>
            </Show>
            <Button size="sm" class="h-8" disabled={!readyToClaim() || claiming() || time().claiming} onClick={() => void submitClaim()}>
              <Show when={claiming() || time().claiming} fallback={<Timer class="size-3.5"/>}>
                <RefreshCw class="size-3.5 animate-spin"/>
              </Show>
              {claiming() || time().claiming ? "Claiming…" : claimableMs() > 0 ? "Claim " + formatDuration(claimableMs()) + " online" : "Need at least 1s online"}
            </Button>
            <div class="text-[10px] leading-relaxed text-muted-foreground">
              Online time is verified by this device's heartbeat plus the connected node as a peer witness. The witness signs only the claim transaction for the bounded time it actually observed; it cannot spend your MESH. Claims mint new MESH directly to your on-chain token account.
            </div>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Coins class="size-3.5 text-amber-400"/>Spend per symbol</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{formatMesh(rates().microsPerSymbol)} MESH / symbol</span>} bodyClass="p-4">
          <div class="space-y-3">
            <div class="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2.5">
              <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-amber-500/25 bg-amber-500/10 text-amber-300"><Send class="size-4"/></span>
              <div class="min-w-0 flex-1">
                <div class="font-mono text-[16px] leading-tight text-foreground">{pendingSymbols()} pending</div>
                <div class="text-[10px] text-muted-foreground">{formatMesh(pendingFee())} MESH due to the serving node</div>
              </div>
              <Chip class={pendingSymbols() ? "border-amber-500/30 text-amber-300" : "border-emerald-500/30 text-emerald-300"}>{pendingSymbols() ? "unsettled" : "settled"}</Chip>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <Kv k="Available" mono>{formatMesh(available())} MESH</Kv>
              <Kv k="Serving fee address" mono>{gateway()?.provider ? shortWallet(gateway().provider, 10, 6) : "not connected"}</Kv>
              <Kv k="Lifetime symbols" mono>{Number(time().lifetimeSymbols || 0).toLocaleString()}</Kv>
              <Kv k="Lifetime spend" mono>{formatMesh(time().spentMicros || 0)} MESH</Kv>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" class="h-8" disabled={!connected() || !pendingSymbols() || settling() || time().settling} onClick={() => void submitSettle()}>
                <Show when={settling() || time().settling} fallback={<Send class="size-3.5"/>}>
                  <RefreshCw class="size-3.5 animate-spin"/>
                </Show>
                {settling() || time().settling ? "Settling…" : "Settle symbol fees"}
              </Button>
              <Button variant="outline" size="sm" class="h-8" onClick={openChats}>
                <MessageSquare class="size-3.5"/>Open chats
              </Button>
            </div>
            <div class="text-[10px] leading-relaxed text-muted-foreground">
              Text is counted in Unicode code points; attachments are counted in bytes. The fee is debited when a peer message is queued, held as a pending symbol debt against your available balance, and paid on-chain to the node serving the transfer. You spend what you earn by being online.
            </div>
          </div>
        </CardBox>
      </div>

      <CardBox class="mt-4" title={<span class="flex items-center gap-2"><History class="size-3.5 text-violet-400"/>How time becomes a wallet</span>} bodyClass="p-4">
        <div class="grid gap-2 sm:grid-cols-3">
          <div class="rounded-lg border border-border bg-background/40 p-2.5">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">1 · Online</div>
            <div class="mt-0.5 text-[11px] text-foreground/90">Heartbeat every second while connected.</div>
            <div class="mt-1 text-[10px] text-muted-foreground">Gaps and offline time are never credited retroactively.</div>
          </div>
          <div class="rounded-lg border border-border bg-background/40 p-2.5">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">2 · Witnessed claim</div>
            <div class="mt-0.5 text-[11px] text-foreground/90">A connected node co-signs observed ms.</div>
            <div class="mt-1 text-[10px] text-muted-foreground">The program caps each claim by elapsed wall-clock time.</div>
          </div>
          <div class="rounded-lg border border-border bg-background/40 p-2.5">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">3 · Symbols</div>
            <div class="mt-0.5 text-[11px] text-foreground/90">1 MESH per symbol transferred.</div>
            <div class="mt-1 text-[10px] text-muted-foreground">Fees go to whichever node serves the transfer.</div>
          </div>
        </div>
      </CardBox>
      </Show>

      <Show when={walletTab() === "activity"}>
      <CardBox class="mt-4" title={<span class="flex items-center gap-2"><Receipt class="size-3.5 text-blue-400"/>Time wallet ledger</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{transactions().length} entries</span>} bodyClass="p-0">
        <Show when={transactions().length} fallback={<div class="px-4 py-8 text-center text-[11.5px] text-muted-foreground">No wallet activity yet. Stay online to claim time credit, then send messages to spend one MESH per symbol.</div>}>
          <div class="overflow-x-auto">
            <table class="w-full min-w-[720px]">
              <thead>
                <tr class="border-b border-border text-left text-[10.5px] tracking-wide text-muted-foreground uppercase">
                  <th scope="col" class="px-4 py-2 font-medium">Kind</th>
                  <th scope="col" class="px-3 py-2 font-medium">Delta</th>
                  <th scope="col" class="px-3 py-2 font-medium">Units</th>
                  <th scope="col" class="px-3 py-2 font-medium">Reference</th>
                  <th scope="col" class="px-4 py-2 text-right font-medium">Time</th>
                </tr>
              </thead>
              <tbody>
                <For each={transactions()}>
                  {(tx) => {
                      const Icon = icon(tx.kind);
                      return (<tr class="border-b border-border/60 last:border-0">
                          <td class="px-4 py-2.5">
                            <span class="flex items-center gap-1.5 text-[11px] text-foreground/90">
                              <Icon class="size-3.5 text-muted-foreground"/>
                              {kindLabel(tx.kind)}
                            </span>
                          </td>
                          <td class={"px-3 py-2.5 font-mono text-[11px] " + tone(tx)}>
                            {Number(tx.deltaMicros || 0) > 0 ? "+" : ""}{formatMesh(tx.deltaMicros || 0)} MESH
                          </td>
                          <td class="px-3 py-2.5 font-mono text-[10px] text-muted-foreground">
                            <Show when={tx.kind === "claim"}>{formatDuration(tx.claimedMs || 0)} online</Show>
                            <Show when={tx.kind === "symbols"}>{Number(tx.symbols || 0).toLocaleString()} symbol{Number(tx.symbols || 0) === 1 ? "" : "s"}</Show>
                            <Show when={tx.kind !== "claim" && tx.kind !== "symbols"}>—</Show>
                          </td>
                          <td class="max-w-[280px] px-3 py-2.5">
                            <div class="truncate font-mono text-[10px] text-muted-foreground" title={[tx.ref, tx.memo].filter(Boolean).join(" · ")}>
                              {tx.ref ? shortWallet(tx.ref, 14, 8) : "—"}
                            </div>
                            <Show when={tx.memo}>
                              <div class="truncate font-mono text-[9px] text-muted-foreground/70" title={tx.memo}>{tx.memo}</div>
                            </Show>
                          </td>
                          <td class="px-4 py-2.5 text-right text-[10px] text-muted-foreground">
                            <TimeAgo ts={tx.at}/>
                          </td>
                        </tr>);
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </CardBox>
      </Show>

      <Show when={walletTab() === "details"}>
      <div class="mt-4 grid gap-4 lg:grid-cols-2">
        <CardBox title={<span class="flex items-center gap-2"><KeyRound class="size-3.5 text-sky-400"/>Solana time wallet</span>} right={<span class="font-mono text-[10px] text-muted-foreground">Ed25519 · local key</span>} bodyClass="p-4">
          <div class="space-y-2.5">
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Wallet address</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <Wallet class="size-3.5 shrink-0 text-amber-400"/>
                <span class="min-w-0 flex-1 break-all font-mono text-[10px] text-foreground/85">{time().address || "generating…"}</span>
                <CopyButton text={time().address || ""} label="Copy Solana wallet address"/>
              </div>
            </div>
            <div class="rounded-md border border-border/70 bg-background/40 p-2 text-[10px] leading-relaxed text-muted-foreground">
              The signing seed is generated once and kept in this device's IndexedDB (<span class="font-mono text-foreground/80">mesh-time-key</span>), separate from the P-256 mesh-auth key. The address is bound to this device at the witness the first time it connects; use the same key to keep your balance. This key pays Solana transaction fees, so it needs SOL for claims and symbol settlements.
            </div>
            <div class="border-t border-border/60 pt-2.5">
              <div class="mb-1.5 text-[10.5px] font-medium text-foreground">Notification network</div>
              <div class="space-y-2">
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Solana RPC URL</span>
                  <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={rpcInput()} onInput={(e) => setRpcInput(e.currentTarget.value)} aria-label="Solana RPC URL" spellcheck={false} placeholder="https://api.devnet.solana.com"/>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">MESH time program id</span>
                  <input class={inputCls + " h-8 font-mono text-[10.5px]"} value={programInput()} onInput={(e) => setProgramInput(e.currentTarget.value)} aria-label="MESH program id" spellcheck={false}/>
                </label>
                <div class="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" class="h-8" disabled={configBusy() || !connected()} onClick={() => void saveConfig()}>
                    <Show when={configBusy()} fallback={<RefreshCw class="size-3.5"/>}>
                      <RefreshCw class="size-3.5 animate-spin"/>
                    </Show>
                    Save &amp; sync
                  </Button>
                  <Button variant="outline" size="sm" class="h-8" disabled={refreshing() || !connected()} onClick={() => void syncWallet(true)}>
                    <RefreshCw class={"size-3.5 " + (refreshing() ? "animate-spin" : "")}/>Reload chain
                  </Button>
                </div>
              </div>
            </div>
            <Show when={config()} fallback={<div class="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-[11px] leading-relaxed text-amber-200">
                <div class="flex items-start gap-2">
                  <CircleAlert class="mt-0.5 size-3.5 shrink-0"/>
                  <span>No initialized MESH time config was found at this RPC. If this is a fresh deployment, initialize the program once below. The payer wallet must hold SOL for rent.</span>
                </div>
                <PrivilegedButton size="sm" class="mt-2 h-8" action="initializing the MESH time program" disabled={initBusy() || !time().address} onClick={() => void initializeProgram()}>
                  <Show when={initBusy()} fallback={<ShieldCheck class="size-3.5"/>}>
                    <RefreshCw class="size-3.5 animate-spin"/>
                  </Show>
                  {initBusy() ? "Initializing…" : "Initialize MESH program"}
                </PrivilegedButton>
              </div>}>
              <div class="grid gap-2 sm:grid-cols-2">
                <Kv k="MESH mint" mono>{config().mint ? shortWallet(config().mint, 10, 6) : "—"}</Kv>
                <Kv k="Version" mono>{config().version || "—"}</Kv>
                <Kv k="Mint per ms" mono>{formatMesh(config().microsPerMs)} MESH</Kv>
                <Kv k="Mint per symbol" mono>{formatMesh(config().microsPerSymbol)} MESH</Kv>
                <Kv k="Max claim" mono>{formatDuration(config().maxClaimMs)}</Kv>
                <Kv k="Min witnesses" mono>{config().minWitnesses}</Kv>
              </div>
            </Show>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><ShieldCheck class="size-3.5 text-emerald-400"/>Witness &amp; serving role</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{gateway()?.role || "time-witness"}</span>} bodyClass="p-4">
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-center gap-2">
              <Chip class={bound() ? "border-emerald-500/30 text-emerald-300" : "border-amber-500/30 text-amber-300"}>{bound() ? "wallet bound" : "not bound"}</Chip>
              <Chip class={connected() ? "border-sky-500/30 text-sky-300" : "border-border text-muted-foreground"}>{connected() ? S.mesh.onion || "connected" : "offline"}</Chip>
              <Button variant="outline" size="sm" class="ml-auto h-7" disabled={!connected() || witnessBusy()} onClick={() => void refreshWitness()}>
                <Show when={witnessBusy()} fallback={<RefreshCw class="size-3.5"/>}>
                  <RefreshCw class="size-3.5 animate-spin"/>
                </Show>
                Refresh witness
              </Button>
            </div>
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Witness public key</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <Radio class="size-3.5 shrink-0 text-emerald-400"/>
                <span class="min-w-0 flex-1 break-all font-mono text-[9.5px] text-foreground/80">{gateway()?.pubkey || "—"}</span>
                <CopyButton text={gateway()?.pubkey || ""} label="Copy witness public key"/>
              </div>
            </div>
            <div>
              <div class="mb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Serving fee address</div>
              <div class="flex items-center gap-1 rounded-md border border-border bg-background/50 px-2 py-1.5">
                <Server class="size-3.5 shrink-0 text-violet-400"/>
                <span class="min-w-0 flex-1 break-all font-mono text-[9.5px] text-foreground/80">{gateway()?.provider || "—"}</span>
                <CopyButton text={gateway()?.provider || ""} label="Copy serving fee address"/>
              </div>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <Kv k="Witness rate" mono>{gateway()?.microsPerMs != null ? formatMesh(gateway().microsPerMs) + " MESH / ms" : "—"}</Kv>
              <Kv k="Symbol rate" mono>{gateway()?.microsPerSymbol != null ? formatMesh(gateway().microsPerSymbol) + " MESH" : "—"}</Kv>
              <Kv k="Max claim" mono>{gateway()?.maxClaimMs != null ? formatDuration(gateway().maxClaimMs) : "—"}</Kv>
              <Kv k="Witness program" mono>{gateway()?.programId ? shortWallet(gateway().programId, 10, 6) : "—"}</Kv>
            </div>
            <div class="rounded-md border border-border/70 bg-background/40 p-2 text-[10px] leading-relaxed text-muted-foreground">
              A witness is a role, not a central server: any mesh node can observe a connection, co-sign a bounded uptime claim and advertise a serving fee address. The witness key only signs claim transaction messages and holds no user funds. The gateway's legacy USDC entry/exit endpoints are left untouched for migration and are not part of MESH time credit.
            </div>
            <div class="flex items-center gap-1.5 text-[10px] text-muted-foreground">
              <Globe class="size-3.5 shrink-0 text-violet-400"/>
              <span class="truncate font-mono">mesh node {S.mesh.nodeId || S.device?.id || "—"}</span>
            </div>
          </div>
        </CardBox>
      </div>
      </Show>
    </div>);
}

function Stat(props) {
    return (<div class="rounded-lg border border-border bg-background/40 p-2.5">
      <div class="text-[9.5px] tracking-wide text-muted-foreground uppercase">{props.label}</div>
      <div class={"mt-0.5 text-[12.5px] text-foreground " + (props.mono === false ? "" : "font-mono")}>{props.value}</div>
    </div>);
}
function BeforeDot(props) {
    return <span class={"inline-block h-1.5 w-1.5 rounded-full " + (props.active ? "bg-emerald-400" : "bg-zinc-500")}/>;
}
