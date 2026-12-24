import { For, Show, createSignal, createMemo, onMount, onCleanup } from "solid-js";
import { S } from "@/lib/store";
import { startGoogleGmailImport } from "@/lib/google-gmail";
import { PageHeader, CardBox, StatCard, Chip, EmptyState, SubTabs, TimeAgo, inputCls, selectCls, textareaCls, labelCls, HelpPopover, CopyButton } from "@/components/common";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";
import { go } from "@/lib/ui";
import {
    NODE_ROLES,
    NODE_ROLE_IDS,
    RESOURCE_TOKENS,
    ensureExchangeState,
    verifyLocalChain,
    verifyCachedExchange,
    syncTimeCredits,
    createExchangeOffer,
    cancelExchangeOffer,
    acceptExchangeOffer,
    refreshPeerOffers,
    onExchangeUpdate,
    updateNodeProfile,
    publishMyProfile,
    issueResourceToken,
    burnResourceToken,
    effectiveBalances,
    exchangeTokenCatalog,
    formatExchangeAmount,
    parseExchangeAmount,
    exchangeTokenInfo,
    localChainSnapshot,
    meshTimeAvailableMicros,
    myNodeId,
} from "@/lib/mesh-exchange";
import {
    onMarketplaceUpdate,
    ensureMarketplaceState,
    marketplaceSummary,
    startMarketplaceTab,
    stopMarketplaceTab,
    heartbeatMarketplaceTab,
    verifyAvailabilityChainLocal,
    detectWebGPU,
    selectLocalComputeBackend,
    runComputeJob,
    probeHardware,
    joinHardware,
    attestHardware,
    verifyLocalAttestation,
    publishMarketplaceService,
    hostWebsite,
    removeWebsite,
    hostEmail,
    sendMailMessage,
    verifyMailbox,
    hostPhone,
    hostDatabase,
    databasePutDoc,
    databaseGetDoc,
    databaseDeleteDoc,
    queryDatabase,
    databaseStatsFor,
    refreshMarketplaceRecords,
    SERVICE_KINDS,
    SERVICE_KIND_IDS,
    HARDWARE_BUSES,
} from "@/lib/marketplace";
import {
    ensureCrosschainState,
    onCrosschainUpdate,
    configureChainAccount,
    forgetChainAccount,
    crosschainChainCatalog,
    crosschainSummary,
    createLocalPaymentRequest,
    createLocalSwapProposal,
    acceptLocalSwapProposal,
    createLocalSwapFunding,
    createLocalSwapClaim,
    createLocalSwapRefund,
    getSwapState,
    getSwapPreimage,
    refreshCrosschainRecords,
    chainRpcCall,
    CHAIN_RPC_ACTIONS,
} from "@/lib/crosschain";
import {
    ArrowLeftRight, Coins, Server, Cpu, Database, Globe, ShieldCheck, RefreshCw,
    Plus, CheckCircle2, CircleAlert, Clock, Layers, Activity, ArrowUpRight,
    ArrowDownLeft, Boxes, Network, Gauge, HardDrive, Zap, Wallet, History,
    FileJson, Download, Scale, Repeat, Radio, Timer,
} from "lucide-solid";

function shortKey(value, n = 10) {
    const s = String(value || "");
    if (s.length <= n * 2 + 1)
        return s;
    return s.slice(0, n) + "…" + s.slice(-n);
}

const ROLE_ICON = {
    gateway: Radio,
    ripe: Globe,
    asn: Network,
    compiler: Layers,
    storage: HardDrive,
    "load-balancer": Scale,
    cache: Database,
    cpu: Cpu,
    gpu: Zap,
    relay: ArrowLeftRight,
};

const KIND_TONE = {
    genesis: "text-cyan-300",
    profile: "text-violet-300",
    issue: "text-emerald-300",
    burn: "text-rose-300",
    offer: "text-amber-300",
    cancel: "text-zinc-400",
    trade: "text-blue-300",
};

function eventSummary(event, catalog) {
    const body = event?.body || {};
    if (event.kind === "genesis")
        return (body.nodeId || "node") + (body.name ? " · " + body.name : "") + (body.roles?.length ? " · " + body.roles.join(", ") : "");
    if (event.kind === "profile")
        return (body.name || body.nodeId || "node") + " · " + (body.roles || []).join(", ");
    if (event.kind === "issue" || event.kind === "burn")
        return (body.token || "?") + " " + (body.amount ?? 0) + (body.memo ? " · " + body.memo : "");
    if (event.kind === "offer" && body.offer)
        return body.offer.give.amount + " " + body.offer.give.token + " → " + body.offer.want.amount + " " + body.offer.want.token + (body.offer.memo ? " · " + body.offer.memo : "");
    if (event.kind === "cancel")
        return "cancel " + (body.offerId || "");
    if (event.kind === "trade")
        return (body.role || "trade") + " · " + body.give.amount + " " + body.give.token + " → " + body.receive.amount + " " + body.receive.token + " · " + shortKey(body.counterparty, 8);
    return JSON.stringify(body).slice(0, 120);
}

function fmtMicros(micros) {
    const n = Number(micros || 0) / 1_000_000;
    return n.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function fmtDuration(ms) {
    const n = Math.max(0, Number(ms) || 0);
    if (n >= 60_000)
        return (n / 60_000).toFixed(1) + " min";
    if (n >= 1000)
        return (n / 1000).toFixed(1) + " s";
    return Math.round(n) + " ms";
}

function MarketplacePanel() {
    const [rev, setRev] = createSignal(0);
    const [busy, setBusy] = createSignal("");
    const [hwName, setHwName] = createSignal("browser-node");
    const [computeN, setComputeN] = createSignal("8");
    const [siteName, setSiteName] = createSignal("demo");
    const [siteHost, setSiteHost] = createSignal("demo.example.com");
    const [siteHtml, setSiteHtml] = createSignal("<!doctype html><html><body><h1>Hosted by Vision marketplace</h1></body></html>");
    const [mailLocal, setMailLocal] = createSignal("alice");
    const [mailFrom, setMailFrom] = createSignal("");
    const [mailTo, setMailTo] = createSignal("");
    const [mailSubject, setMailSubject] = createSignal("Hello from the mesh");
    const [mailBody, setMailBody] = createSignal("Signed browser-native mail.");
    const [phoneNumber, setPhoneNumber] = createSignal("+15551234567");
    const [dbName, setDbName] = createSignal("main");
    const [collection, setCollection] = createSignal("users");
    const [docId, setDocId] = createSignal("u1");
    const [docJson, setDocJson] = createSignal('{"name":"Ada","role":"admin"}');
    const [docResult, setDocResult] = createSignal("");
    const [lastNote, setLastNote] = createSignal("");
    let unsub = null;

    onMount(() => {
        unsub = onMarketplaceUpdate(() => setRev((v) => v + 1));
        ensureMarketplaceState();
    });
    onCleanup(() => {
        if (unsub)
            unsub();
    });

    const mp = () => {
        rev();
        return ensureMarketplaceState();
    };
    const summary = createMemo(() => {
        rev();
        return marketplaceSummary();
    });

    async function run(label, fn) {
        if (busy())
            return;
        setBusy(label);
        try {
            const note = await fn();
            if (note)
                setLastNote(note);
        }
        catch (err) {
            const message = err?.message || String(err);
            setLastNote(message);
            toast(message, "err");
        }
        finally {
            setBusy("");
            setRev((v) => v + 1);
        }
    }

    async function doProbe() {
        await run("probe", async () => {
            const probed = await probeHardware();
            const claims = probed.claims;
            return "Probed " + claims.os + "/" + claims.arch + " · " + claims.cpuCores + " cores · " + claims.memoryGb + " GB RAM · " + (claims.webgpu.available ? "WebGPU " + claims.webgpu.tier : "no WebGPU");
        });
    }
    async function doJoin() {
        await run("join", async () => {
            const joined = await joinHardware({ name: hwName().trim() || undefined });
            return "Joined " + joined.node.name + " as Ready" + (joined.attestationError ? " (attestation: " + joined.attestationError + ")" : " with signed attestation");
        });
    }
    async function doAttest() {
        await run("attest", async () => {
            const nodeId = mp().hardware.nodeId || undefined;
            const res = await attestHardware({ nodeId });
            return "Signed " + res.record.evidence.kind + " attestation · " + res.digest.slice(0, 16) + "…";
        });
    }
    async function doVerifyAttestation() {
        await run("verify-att", async () => {
            const res = await verifyLocalAttestation();
            if (!res.ok)
                throw new Error(res.error || "attestation verification failed");
            return "Attestation verified · " + res.record.evidence.kind;
        });
    }
    async function doDetectGpu() {
        await run("detect-gpu", async () => {
            const res = await detectWebGPU();
            return res.adapter.available
                ? "WebGPU " + res.adapter.tier + " · " + res.adapter.adapterId
                : "WebGPU unavailable: " + (res.adapter.reason || "not detected") + " (CPU fallback)";
        });
    }
    async function doCompute() {
        await run("compute", async () => {
            const n = Math.max(1, Math.min(4096, Math.trunc(Number(computeN()) || 8)));
            const a = Array.from({ length: n }, (_, i) => i + 1);
            const b = Array.from({ length: n }, (_, i) => (i + 1) * 2);
            const res = await runComputeJob({ a, b });
            return res.backend + " · " + res.workItems + " items · first result " + (res.result[0] ?? 0) + (res.fallback ? " · fallback: " + (res.reason || "WebGPU unavailable") : "");
        });
    }
    async function doHeartbeat() {
        await run("heartbeat", async () => {
            const res = await heartbeatMarketplaceTab();
            if (res.skipped)
                return "Heartbeat skipped: " + (res.reason || (res.clockBackwards ? "clock moved backwards" : "no new tab-open time"));
            if (res.missed)
                return "Gap of " + fmtDuration(res.gapMs) + " exceeded the cap; no retroactive credit";
            return "Credited " + fmtDuration(res.creditedMs) + " · " + fmtMicros(res.earnedMicros) + " MESH";
        });
    }
    async function doVerifyReceipts() {
        await run("verify-receipts", async () => {
            const res = await verifyAvailabilityChainLocal();
            if (!res.ok)
                throw new Error(res.error || "availability chain failed verification");
            return "Verified " + res.length + " signed receipt" + (res.length === 1 ? "" : "s") + " · " + fmtMicros(res.totalEarnedMicros) + " MESH";
        });
    }
    async function doHostWebsite() {
        await run("site", async () => {
            const hostnames = siteHost().split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
            if (!hostnames.length)
                throw new Error("enter at least one hostname");
            const site = await hostWebsite({
                name: siteName().trim() || "site",
                namespace: S.ns || "default",
                hostnames,
                title: siteName().trim() || "Website",
                files: [{ path: "/index.html", content: siteHtml() }],
                pricing: { token: "MESH", unit: "request", priceMicros: 0 },
            });
            return "Hosted " + site.name + " at " + site.hostnames.join(", ") + " through " + site.gatewayName;
        });
    }
    async function doRemoveWebsite(site) {
        await run("remove-site:" + site.name, async () => {
            const removed = await removeWebsite(site.name, site.namespace);
            return removed ? "Removed website " + site.name : "Website was already removed";
        });
    }
    async function doHostMailbox() {
        await run("mailbox", async () => {
            const box = await hostEmail({ localPart: mailLocal().trim() || "inbox" });
            return "Hosted mailbox " + box.address;
        });
    }
    async function doSendMail() {
        await run("send-mail", async () => {
            const res = await sendMailMessage({
                from: mailFrom().trim() || undefined,
                to: mailTo().trim(),
                subject: mailSubject(),
                body: mailBody(),
            });
            return (res.deliveredLocally ? "Delivered locally: " : "Signed and relayed: ") + res.message.from + " → " + res.message.to;
        });
    }
    async function doVerifyMail() {
        await run("verify-mail", async () => {
            const res = await verifyMailbox();
            if (!res.ok)
                throw new Error((res.errors[0] && res.errors[0].error) || "mailbox verification failed");
            return "Mailbox verified · " + res.inbox + " inbox · " + res.sent + " sent";
        });
    }
    async function doPullGmail() {
        await run("gmail", async () => {
            await startGoogleGmailImport();
            return "Redirecting to Google for Gmail access…";
        });
    }
    async function doHostPhone() {
        await run("phone", async () => {
            const res = await hostPhone({ number: phoneNumber().trim(), capabilities: ["voice", "sms"] });
            return "Hosted phone " + res.number + " via mesh telephony";
        });
    }
    async function doHostDatabase() {
        await run("db-host", async () => {
            const db = await hostDatabase({ name: dbName().trim() || "main" });
            return "Hosted database " + db.name + " · service " + db.serviceName;
        });
    }
    async function doDbPut() {
        await run("db-put", async () => {
            const parsed = JSON.parse(docJson());
            const saved = databasePutDoc(dbName().trim(), collection().trim(), docId().trim(), parsed);
            setDocResult(JSON.stringify(saved, null, 2));
            return "Stored " + saved._id + " in " + collection().trim();
        });
    }
    async function doDbGet() {
        await run("db-get", async () => {
            const doc = databaseGetDoc(dbName().trim(), collection().trim(), docId().trim());
            setDocResult(JSON.stringify(doc, null, 2));
            return doc ? "Fetched " + doc._id : "Document not found";
        });
    }
    async function doDbDelete() {
        await run("db-delete", async () => {
            const deleted = databaseDeleteDoc(dbName().trim(), collection().trim(), docId().trim());
            setDocResult(JSON.stringify({ deleted }, null, 2));
            return deleted ? "Deleted " + docId().trim() : "Document was not present";
        });
    }
    async function doDbQuery() {
        await run("db-query", async () => {
            const docs = queryDatabase(dbName().trim(), { collection: collection().trim() });
            setDocResult(JSON.stringify(docs, null, 2));
            return "Query returned " + docs.length + " document" + (docs.length === 1 ? "" : "s");
        });
    }
    async function doPublishService(kind) {
        await run("publish-" + kind, async () => {
            const record = await publishMarketplaceService({
                serviceKind: kind,
                name: kind + "-browser",
                title: kind + " from this browser",
                protocol: SERVICE_KINDS[kind]?.protocol,
                pricing: { token: "MESH", unit: kind === "compute" ? "job" : "request", priceMicros: 0 },
            });
            return "Published signed " + record.serviceKind + " service " + record.name;
        });
    }
    async function doRefreshRecords() {
        await run("refresh", async () => {
            const res = await refreshMarketplaceRecords();
            if (!res.ok)
                throw new Error(res.error || "marketplace relay unavailable");
            return "Relay returned " + res.records + " record" + (res.records === 1 ? "" : "s") + " · " + res.accepted + " accepted";
        });
    }

    return (<div class="space-y-4">
      <div class="flex items-center gap-2 text-[12.5px] font-medium text-foreground"><Globe class="size-3.5 text-emerald-300"/>Marketplace hosting</div>
      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Tab-open time" value={fmtDuration(summary().tabOpenMs)} sub={summary().tabActive ? "earning · visible" : "paused"} icon={Clock} tone="text-amber-400"/>
        <StatCard label="Tab earnings" value={fmtMicros(summary().tabEarnedMicros) + " MESH"} sub={summary().receipts + " signed receipts"} icon={Coins} tone="text-emerald-400"/>
        <StatCard label="Hosted services" value={String(summary().services)} sub={summary().peerServices + " peer · " + summary().websites + " sites"} icon={Server} tone="text-cyan-400"/>
        <StatCard label="Hardware + GPU" value={summary().hardwareJoined ? "Joined" : "Not joined"} sub={(summary().webgpuAvailable ? "WebGPU " + summary().webgpuTier : "WebGPU unavailable") + (summary().attested ? " · attested" : "")} icon={Cpu} tone="text-violet-400"/>
      </div>

      <Show when={lastNote()}>
        <div class="rounded-xl border border-border/70 bg-background/40 px-3 py-2 text-[11.5px] leading-relaxed text-muted-foreground">{lastNote()}</div>
      </Show>

      <div class="grid gap-4 xl:grid-cols-2">
        <CardBox title={<span class="flex items-center gap-2"><Clock class="size-3.5 text-amber-400"/>Tab-open earning<HelpPopover title="Tab-open earning" label="About tab-open earning"><p>Heartbeats use Date.now(), the shared NTP-synchronized wall clock. Each heartbeat is signed with your device key as a hash-linked availability receipt. Gaps above 120 seconds (closed tab, suspended device, offline) reset the window with zero credit and are never backfilled.</p></HelpPopover></span>} right={<Chip active={summary().tabActive}>{summary().tabActive ? "active" : "stopped"}</Chip>} bodyClass="p-4">
          <div class="space-y-2 text-[11.5px]">
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Tab open credit</span><span class="font-mono text-foreground">{fmtDuration(mp().tab.tabOpenMs)} · {fmtMicros(mp().tab.earnedMicros)} MESH</span></div>
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Receipts</span><span class="font-mono text-foreground">{mp().availability.receipts.length} · seq {mp().availability.seq}</span></div>
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Chain verified</span><span class={summary().availabilityVerified ? "text-emerald-300" : "text-amber-300"}>{summary().availabilityVerified ? "yes" : mp().availability.chainError || "not yet"}</span></div>
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Missed gaps</span><span class="font-mono text-foreground">{fmtDuration(mp().tab.gapMissedMs)}</span></div>
          </div>
          <div class="mt-3 flex flex-wrap gap-2">
            <Button size="sm" class="h-8" disabled={!!busy() || mp().tab.active} onClick={() => { startMarketplaceTab(); setLastNote("Tab-open earning started"); setRev((v) => v + 1); }}><CheckCircle2 class="size-3.5"/>Start tab-open earning</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy() || !mp().tab.active} onClick={() => { stopMarketplaceTab(); setLastNote("Tab-open earning stopped"); setRev((v) => v + 1); }}><CircleAlert class="size-3.5"/>Stop</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doHeartbeat()}><Activity class="size-3.5"/>Heartbeat now</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doVerifyReceipts()}><ShieldCheck class="size-3.5"/>Verify receipts</Button>
          </div>
          <p class="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">A closed or suspended tab earns nothing retroactively: heartbeats credit at most 120 seconds of observed forward wall-clock time, and backwards clock movement credits zero.</p>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Cpu class="size-3.5 text-violet-300"/>Join this hardware<HelpPopover title="Hardware onboarding" label="About hardware attestation"><p>Join reports what this browser exposes (CPU cores, memory, storage, touch points, USB/Bluetooth/etc. buses, WebGL/WebGPU). Default attestation is a device-key self-attestation signed over a nonce; platform-authenticator and hardware-key evidence are accepted only with an explicit verifier. It proves key possession and binds claims, not a TPM/hardware root.</p></HelpPopover></span>} right={<Chip active={summary().hardwareJoined}>{summary().hardwareJoined ? "joined" : "not joined"}</Chip>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-[1fr_auto]">
            <input class={inputCls} value={hwName()} onInput={(e) => setHwName(e.currentTarget.value)} placeholder="node name" aria-label="Hardware node name"/>
            <Button size="sm" class="h-9" disabled={!!busy()} onClick={() => void doJoin()}><Plus class="size-3.5"/>Join this hardware</Button>
          </div>
          <div class="mt-2 flex flex-wrap gap-2">
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doProbe()}><Activity class="size-3.5"/>Probe capabilities</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doAttest()}><ShieldCheck class="size-3.5"/>Attest device key</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doVerifyAttestation()}><CheckCircle2 class="size-3.5"/>Verify attestation</Button>
          </div>
          <div class="mt-3 space-y-1.5 text-[11px] text-muted-foreground">
            <div>Node: <span class="font-mono text-foreground">{mp().hardware.nodeName || "—"} · {mp().hardware.nodeId || "—"}</span></div>
            <Show when={mp().hardware.profile}>
              <div>Claims: <span class="font-mono text-foreground">{mp().hardware.profile.os}/{mp().hardware.profile.arch} · {mp().hardware.profile.cpuCores}c · {mp().hardware.profile.memoryGb} GB · {mp().hardware.profile.storageGb} GB · {mp().hardware.profile.deviceClass}</span></div>
              <div>Buses: <span class="font-mono text-foreground">{HARDWARE_BUSES.filter((b) => mp().hardware.profile.buses?.[b]).join(", ") || "none reported"}</span></div>
            </Show>
            <div>Attestation: <span class={mp().attestation.verified ? "text-emerald-300" : "text-amber-300"}>{mp().attestation.verified ? "verified" : "unverified"}{mp().attestation.record ? " · evidence " + mp().attestation.record.evidence.kind : ""}</span>{mp().attestation.error ? " · " + mp().attestation.error : ""}</div>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Zap class="size-3.5 text-cyan-300"/>WebGPU compute<HelpPopover title="WebGPU fallback" label="About WebGPU"><p>WebGPU is detected explicitly via navigator.gpu and reported with adapter vendor/architecture/limits tier. Requested features are checked; if WebGPU is missing, blocked or fails at runtime, compute runs on the CPU and reports fallback with the exact reason instead of silently claiming GPU execution.</p></HelpPopover></span>} right={<Chip active={summary().webgpuAvailable}>{summary().webgpuAvailable ? "WebGPU " + summary().webgpuTier : "unavailable"}</Chip>} bodyClass="p-4">
          <div class="space-y-1.5 text-[11.5px]">
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Adapter</span><span class="min-w-0 truncate font-mono text-foreground" title={mp().webgpu.adapter.adapterId}>{mp().webgpu.adapter.adapterId}</span></div>
            <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Selected backend</span><span class="font-mono text-foreground">{mp().webgpu.selected?.backend || selectLocalComputeBackend().backend}</span></div>
            <Show when={mp().webgpu.adapter.reason}><div class="text-amber-300">Reason: {mp().webgpu.adapter.reason}</div></Show>
            <Show when={mp().compute.lastResult}>
              <div class="rounded-lg bg-background/35 px-2.5 py-2 text-[10.5px] leading-relaxed">
                Last job: <span class="font-mono text-foreground">{mp().compute.lastResult.backend}</span> · {mp().compute.lastResult.workItems} items · {mp().compute.lastResult.dispatchGroups} dispatch group(s)
                <Show when={mp().compute.lastResult.fallback}><span class="text-amber-300"> · CPU fallback: {mp().compute.lastResult.reason}</span></Show>
              </div>
            </Show>
          </div>
          <div class="mt-3 flex flex-wrap items-end gap-2">
            <div class="w-28">
              <label class={labelCls} for="mp-compute-n">Items</label>
              <input id="mp-compute-n" class={inputCls} value={computeN()} onInput={(e) => setComputeN(e.currentTarget.value)} inputmode="numeric"/>
            </div>
            <Button variant="outline" size="sm" class="h-9" disabled={!!busy()} onClick={() => void doDetectGpu()}><RefreshCw class="size-3.5"/>Detect WebGPU</Button>
            <Button size="sm" class="h-9" disabled={!!busy()} onClick={() => void doCompute()}><Zap class="size-3.5"/>Run compute job</Button>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Globe class="size-3.5 text-emerald-300"/>Website hosting<HelpPopover title="Gateway-hosted sites" label="About website hosting"><p>Websites are stored as static text files in cluster state and exposed through a synthetic Service/Deployment/Pod plus a Gateway listener and HTTPRoute. The existing Gateway dispatch path calls the marketplace internal backend hook; routing is not duplicated. Only GET and HEAD are served.</p></HelpPopover></span>} right={<span class="font-mono text-[10px] text-muted-foreground">{mp().websites.length} sites</span>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-2">
            <div><label class={labelCls} for="mp-site-name">Site name</label><input id="mp-site-name" class={inputCls} value={siteName()} onInput={(e) => setSiteName(e.currentTarget.value)} placeholder="demo"/></div>
            <div><label class={labelCls} for="mp-site-host">Hostnames</label><input id="mp-site-host" class={inputCls} value={siteHost()} onInput={(e) => setSiteHost(e.currentTarget.value)} placeholder="demo.example.com"/></div>
          </div>
          <div class="mt-2"><label class={labelCls} for="mp-site-html">/index.html</label><textarea id="mp-site-html" class={textareaCls + " min-h-20 font-mono text-[11px]"} value={siteHtml()} onInput={(e) => setSiteHtml(e.currentTarget.value)}/></div>
          <div class="mt-2 flex flex-wrap gap-2">
            <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void doHostWebsite()}><Plus class="size-3.5"/>Host website</Button>
          </div>
          <Show when={mp().websites.length}>
            <div class="mt-3 space-y-1.5">
              <For each={mp().websites}>{(site) => (<div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/35 px-2.5 py-2 text-[11px]">
                <div class="min-w-0"><span class="font-medium text-foreground">{site.name}</span> <span class="font-mono text-muted-foreground">{site.hostnames.join(", ")}</span><div class="text-[10px] text-muted-foreground">{site.namespace}/{site.serviceName} · {site.files?.length || 0} file(s) · route {site.routeName}</div></div>
                <Button variant="outline" size="sm" class="h-7" disabled={!!busy()} onClick={() => void doRemoveWebsite(site)}>Remove</Button>
              </div>)}</For>
            </div>
          </Show>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Plus class="size-3.5 text-blue-300"/>Email hosting .mail.mesh + Gmail<HelpPopover title="Browser mail" label="About email hosting"><p>Mailboxes are signed .mail.mesh addresses. Messages are signed objects with a from/to/subject/body, freshness checked and stored locally for hosted recipients, or relayed as peer frames/gateway marketplace records. This is browser-native store-and-forward, not SMTP/IMAP. Pull Gmail imports recent inbox emails directly from Gmail in this browser using OAuth 2.0 + PKCE with the same Google web-client credentials as Google Contacts; the access token stays in memory only and is revoked after the pull.</p></HelpPopover></span>} right={<span class="font-mono text-[10px] text-muted-foreground">{mp().mail.addresses.length} mailbox(es) · {mp().mail.gmail.length} Gmail</span>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-[1fr_auto]">
            <input class={inputCls} value={mailLocal()} onInput={(e) => setMailLocal(e.currentTarget.value)} placeholder="local part (alice)" aria-label="Mailbox local part"/>
            <Button size="sm" class="h-9" disabled={!!busy()} onClick={() => void doHostMailbox()}><Plus class="size-3.5"/>Host mailbox</Button>
          </div>
          <Show when={mp().mail.addresses.length}>
            <div class="mt-2 flex flex-wrap gap-1.5"><For each={mp().mail.addresses}>{(addr) => <Chip active>{addr}</Chip>}</For></div>
          </Show>
          <div class="mt-3 grid gap-2 sm:grid-cols-2">
            <div><label class={labelCls} for="mp-mail-from">From (hosted)</label><input id="mp-mail-from" class={inputCls} value={mailFrom()} onInput={(e) => setMailFrom(e.currentTarget.value)} placeholder={mp().mail.addresses[0] || "host a mailbox first"}/></div>
            <div><label class={labelCls} for="mp-mail-to">To (.mail.mesh)</label><input id="mp-mail-to" class={inputCls} value={mailTo()} onInput={(e) => setMailTo(e.currentTarget.value)} placeholder="bob@node.mail.mesh"/></div>
          </div>
          <div class="mt-2 grid gap-2 sm:grid-cols-2">
            <div><label class={labelCls} for="mp-mail-subject">Subject</label><input id="mp-mail-subject" class={inputCls} value={mailSubject()} onInput={(e) => setMailSubject(e.currentTarget.value)}/></div>
            <div><label class={labelCls} for="mp-mail-body">Body</label><input id="mp-mail-body" class={inputCls} value={mailBody()} onInput={(e) => setMailBody(e.currentTarget.value)}/></div>
          </div>
          <div class="mt-2 flex flex-wrap gap-2">
            <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void doSendMail()}><ArrowUpRight class="size-3.5"/>Send signed mail</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doVerifyMail()}><ShieldCheck class="size-3.5"/>Verify mailbox</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doPullGmail()} title="Pull recent inbox emails directly from Gmail; the access token stays in memory and is revoked after the pull"><Show when={busy() === "gmail"} fallback={<RefreshCw class="size-3.5"/>}><RefreshCw class="size-3.5 animate-spin"/></Show>Pull Gmail</Button>
          </div>
          <div class="mt-3 grid gap-2 text-[10.5px] sm:grid-cols-2">
            <div class="rounded-lg border border-border/60 bg-background/35 p-2"><div class="mb-1 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Inbox ({mp().mail.inbox.length})</div><For each={mp().mail.inbox.slice(0, 4)}>{(m) => <div class="truncate text-foreground/85" title={m.body}>{m.from} · {m.subject}</div>}</For><Show when={!mp().mail.inbox.length}><div class="text-muted-foreground">No messages</div></Show></div>
            <div class="rounded-lg border border-border/60 bg-background/35 p-2"><div class="mb-1 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Sent ({mp().mail.sent.length})</div><For each={mp().mail.sent.slice(0, 4)}>{(m) => <div class="truncate text-foreground/85" title={m.body}>→ {m.to} · {m.subject}</div>}</For><Show when={!mp().mail.sent.length}><div class="text-muted-foreground">No messages</div></Show></div>
          </div>
          <Show when={mp().mail.gmail.length} fallback={<div class="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">Pull Gmail to import up to 50 recent inbox emails locally with the same from/to/subject/body/sentAt keys as mail messages. The access token stays in memory only and is revoked after the pull.</div>}>
            <div class="mt-3 rounded-lg border border-border/60 bg-background/35 p-2 text-[10.5px]">
              <div class="mb-1 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Gmail ({mp().mail.gmail.length})</div>
              <div class="space-y-1">
                <For each={mp().mail.gmail.slice(0, 10)}>{(m) => (
                  <details class="rounded-md border border-border/50 bg-background/35 px-2 py-1">
                    <summary class="cursor-pointer list-none truncate text-foreground/85">{m.subject || "(no subject)"} <span class="text-muted-foreground">· {m.from}{m.sentAt ? " · " + new Date(m.sentAt).toLocaleDateString() : ""}</span></summary>
                    <div class="mt-1 space-y-1 border-t border-border/50 pt-1">
                      <div class="truncate text-muted-foreground">To: {m.to || "—"}</div>
                      <div class="max-h-40 overflow-y-auto whitespace-pre-wrap text-foreground/85">{m.body || m.snippet || ""}</div>
                    </div>
                  </details>
                )}</For>
              </div>
            </div>
          </Show>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Radio class="size-3.5 text-cyan-300"/>Host phone calls</span>} right={<span class="font-mono text-[10px] text-muted-foreground">mesh telephony</span>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-[1fr_auto]">
            <input class={inputCls} value={phoneNumber()} onInput={(e) => setPhoneNumber(e.currentTarget.value)} placeholder="+15551234567" aria-label="Phone number in E.164"/>
            <Button size="sm" class="h-9" disabled={!!busy()} onClick={() => void doHostPhone()}><Plus class="size-3.5"/>Host phone</Button>
          </div>
          <p class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">Allocates an E.164 number through the connected mesh telephony provider role and publishes a signed phone service record. No upstream SIP/CPaaS credentials ever enter the browser.</p>
          <Show when={mp().services.some((s) => s.serviceKind === "phone")}>
            <div class="mt-2 flex flex-wrap gap-1.5"><For each={mp().services.filter((s) => s.serviceKind === "phone")}>{(s) => <Chip active>{s.phoneNumber || s.name}</Chip>}</For></div>
          </Show>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><Database class="size-3.5 text-amber-300"/>Host database (docdb+v1)</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{mp().databases.length} database(s)</span>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-[1fr_auto]">
            <input class={inputCls} value={dbName()} onInput={(e) => setDbName(e.currentTarget.value)} placeholder="database name" aria-label="Database name"/>
            <Button size="sm" class="h-9" disabled={!!busy()} onClick={() => void doHostDatabase()}><Plus class="size-3.5"/>Host database</Button>
          </div>
          <Show when={mp().databases.length}>
            <div class="mt-2 flex flex-wrap gap-1.5"><For each={mp().databases}>{(db) => { const stats = () => databaseStatsFor(db.name); return <Chip active>{db.name} · {stats().documents} doc(s) · {stats().collectionCount} coll.</Chip>; }}</For></div>
          </Show>
          <div class="mt-3 grid gap-2 sm:grid-cols-2">
            <div><label class={labelCls} for="mp-db-coll">Collection</label><input id="mp-db-coll" class={inputCls} value={collection()} onInput={(e) => setCollection(e.currentTarget.value)} placeholder="users"/></div>
            <div><label class={labelCls} for="mp-db-id">Document id</label><input id="mp-db-id" class={inputCls} value={docId()} onInput={(e) => setDocId(e.currentTarget.value)} placeholder="u1"/></div>
          </div>
          <div class="mt-2"><label class={labelCls} for="mp-db-doc">Document JSON</label><textarea id="mp-db-doc" class={textareaCls + " min-h-16 font-mono text-[11px]"} value={docJson()} onInput={(e) => setDocJson(e.currentTarget.value)}/></div>
          <div class="mt-2 flex flex-wrap gap-2">
            <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void doDbPut()}><Plus class="size-3.5"/>Put document</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doDbGet()}>Get</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doDbQuery()}>Query collection</Button>
            <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doDbDelete()}>Delete</Button>
          </div>
          <Show when={docResult()}><pre class="mt-2 max-h-44 overflow-auto rounded-lg border border-border/60 bg-background/45 p-2 font-mono text-[10.5px] whitespace-pre-wrap text-foreground/85">{docResult()}</pre></Show>
        </CardBox>

        <CardBox class="xl:col-span-2" title={<span class="flex items-center gap-2"><Layers class="size-3.5 text-violet-300"/>Signed services and relay records<HelpPopover title="No order book" label="About marketplace records"><p>There is no central ledger or order book. Service, attestation and availability records are signed objects verified client-side against owner keys. The gateway relay only stores and forwards verified shapes; local storage is an untrusted cache re-verified before use.</p></HelpPopover></span>} right={<Button variant="outline" size="sm" class="h-7" disabled={!!busy()} onClick={() => void doRefreshRecords()}><RefreshCw class="size-3"/>Refresh relay</Button>} bodyClass="p-4">
          <div class="flex flex-wrap gap-2">
            <For each={SERVICE_KIND_IDS}>{(kind) => (<Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doPublishService(kind)}><Plus class="size-3.5"/>Publish {SERVICE_KINDS[kind].label.toLowerCase()}</Button>)}</For>
          </div>
          <div class="mt-3 grid gap-3 text-[11px] md:grid-cols-2">
            <div>
              <div class="mb-1 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Local services ({mp().services.length})</div>
              <Show when={mp().services.length} fallback={<div class="text-muted-foreground">No services published yet.</div>}>
                <div class="space-y-1"><For each={mp().services.slice().reverse().slice(0, 12)}>{(s) => <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/35 px-2.5 py-1.5"><span class="min-w-0 truncate text-foreground/90"><span class="font-mono">{s.serviceKind}</span> · {s.name} · {s.protocol}</span><span class="font-mono text-[10px] text-muted-foreground">{s.hostnames?.join(", ") || s.mailbox || s.phoneNumber || s.owner.slice(0, 10) + "…"}</span></div>}</For></div>
              </Show>
            </div>
            <div>
              <div class="mb-1 text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Peer records ({mp().peerServices.length} service · {mp().peerAttestations.length} attestation · {mp().peerAvailability.length} receipt)</div>
              <Show when={mp().peerServices.length || mp().peerAttestations.length || mp().peerAvailability.length} fallback={<div class="text-muted-foreground">No verified peer records cached yet.</div>}>
                <div class="space-y-1">
                  <For each={mp().peerServices.slice(0, 8)}>{(s) => <div class="truncate rounded-lg border border-border/60 bg-background/35 px-2.5 py-1.5 text-foreground/90"><span class="font-mono">{s.serviceKind}</span> · {s.name} · {s.nodeId}</div>}</For>
                  <For each={mp().peerAttestations.slice(0, 4)}>{(a) => <div class="truncate rounded-lg border border-border/60 bg-background/35 px-2.5 py-1.5 text-muted-foreground">attestation · {a.nodeId} · {a.evidence?.kind} · {a.claims?.webgpu?.available ? "WebGPU " + a.claims.webgpu.tier : "no WebGPU"}</div>}</For>
                  <For each={mp().peerAvailability.slice(0, 4)}>{(r) => <div class="truncate rounded-lg border border-border/60 bg-background/35 px-2.5 py-1.5 text-muted-foreground">receipt · {r.nodeId} #{r.seq} · {fmtDuration(r.creditedMs)}</div>}</For>
                </div>
              </Show>
            </div>
          </div>
          <p class="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">Browser-native implementations: Gateway API/Cilium routing is simulated in-browser, websites use the existing Gateway internal backend hook, telephony uses signed mesh records, mail is signed .mail.mesh store-and-forward and databases are JSON document collections (docdb+v1). These are not upstream Envoy/SMTP/IMAP/SIP/Postgres binaries.</p>
        </CardBox>
      </div>
    </div>);
}

function CrosschainPanel() {
    const CHAINS = crosschainChainCatalog();
    const [rev, setRev] = createSignal(0);
    const [busy, setBusy] = createSignal("");
    const [acctChain, setAcctChain] = createSignal("bitcoin");
    const [priv, setPriv] = createSignal("");
    const [payChain, setPayChain] = createSignal("bitcoin");
    const [payAmount, setPayAmount] = createSignal("0.001");
    const [payAsset, setPayAsset] = createSignal("");
    const [payPayee, setPayPayee] = createSignal("");
    const [payMemo, setPayMemo] = createSignal("");
    const [giveChain, setGiveChain] = createSignal("bitcoin");
    const [giveAmount, setGiveAmount] = createSignal("0.001");
    const [wantChain, setWantChain] = createSignal("ethereum");
    const [wantAmount, setWantAmount] = createSignal("0.05");
    const [selectedSwap, setSelectedSwap] = createSignal("");
    const [fundRole, setFundRole] = createSignal("maker");
    const [fundTx, setFundTx] = createSignal("");
    const [fundAddr, setFundAddr] = createSignal("");
    const [fundVout, setFundVout] = createSignal("0");
    const [claimRole, setClaimRole] = createSignal("maker");
    const [claimTx, setClaimTx] = createSignal("");
    const [refundRole, setRefundRole] = createSignal("maker");
    const [refundTx, setRefundTx] = createSignal("");
    const [swapStates, setSwapStates] = createSignal({});
    const [rpcChain, setRpcChain] = createSignal("ethereum");
    const [rpcAction, setRpcAction] = createSignal("nonce");

    const cs = () => S.crosschain || {};
    const proposals = () => [...(cs().proposals || []), ...(cs().peerProposals || [])];
    const requests = () => [...(cs().paymentRequests || []), ...(cs().peerPaymentRequests || [])];

    async function loadStates() {
        const out = {};
        for (const p of proposals()) {
            try { out[p.id] = await getSwapState(p.id); }
            catch (e) { out[p.id] = { ok: false, error: e?.message || String(e), status: "unknown" }; }
        }
        setSwapStates(out);
    }
    async function run(label, fn) {
        if (busy())
            return;
        setBusy(label);
        try {
            await fn();
            await loadStates();
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setBusy("");
            setRev((v) => v + 1);
        }
    }
    const chainOptions = () => CHAINS.map((c) => <option value={c.id}>{c.name} · {c.family}</option>);
    onMount(() => {
        ensureCrosschainState();
        const unsub = onCrosschainUpdate(() => setRev((v) => v + 1));
        void loadStates();
        onCleanup(unsub);
    });

    return (<div class="space-y-4">
      <CardBox title={<span class="flex items-center gap-2"><ArrowLeftRight class="size-3.5 text-cyan-300"/>Cross-chain payments and non-custodial HTLC swaps<HelpPopover title="Chain accounting models" label="About cross-chain swaps"><p>Bitcoin-family UTXO chains use outputs, scripts and CLTV timelocks; EVM chains use accounts, nonces, gas, RLP and keccak; Solana uses Ed25519 accounts and program instructions. No node or bridge runs in the browser: broadcasting and on-chain verification require your explicit RPC adapter. Swap records are signed claims, not custody or settlement.</p></HelpPopover></span>} right={<span class="font-mono text-[10px] text-muted-foreground">{CHAINS.length} chains · {crosschainSummary().accounts} account(s)</span>} bodyClass="p-4">
        <div class="flex flex-wrap gap-1.5">
          <For each={CHAINS}>{(c) => <Chip>{c.name} · {c.model} · {c.curve}</Chip>}</For>
        </div>
        <p class="mt-3 text-[11px] leading-relaxed text-muted-foreground">Browser-native chain libraries derive addresses and sign transactions locally using pure-JS secp256k1/Ed25519 and hash primitives. They do not run Bitcoin, Ethereum or Solana nodes. The RPC boundary exposes {CHAIN_RPC_ACTIONS.join(", ")} and fails explicitly when no adapter is configured.</p>
        <div class="mt-3 grid gap-3 lg:grid-cols-2">
          <div class="rounded-xl border border-border/70 bg-background/35 p-3">
            <div class="mb-2 text-[12px] font-medium text-foreground">Configure local chain account</div>
            <div class="grid gap-2 sm:grid-cols-[1fr_1.4fr]">
              <select class={selectCls} value={acctChain()} onChange={(e) => setAcctChain(e.currentTarget.value)} aria-label="Account chain">{chainOptions()}</select>
              <input class={inputCls} type="password" autocomplete="off" value={priv()} onInput={(e) => setPriv(e.currentTarget.value)} placeholder="32-byte hex private key / seed (memory only)" aria-label="Private key"/>
            </div>
            <Button size="sm" class="mt-2 h-8" disabled={!!busy() || !priv().trim()} onClick={() => void run("account", async () => {
              const acct = configureChainAccount({ chain: acctChain(), privateKey: priv().trim() });
              setPriv("");
              setPayChain(acct.chainId);
              toast("Derived " + acct.chainId + " address " + acct.address.slice(0, 18) + "… (key kept in memory)", "ok");
            })}><Plus class="size-3.5"/>Derive & configure</Button>
            <p class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">Private keys and swap preimages stay in memory and are never written to serialized state or relayed. Re-enter a key after reload to sign transactions.</p>
          </div>
          <div class="rounded-xl border border-border/70 bg-background/35 p-3">
            <div class="mb-2 text-[12px] font-medium text-foreground">Configured addresses</div>
            <Show when={(cs().accounts || []).length} fallback={<div class="text-[11px] text-muted-foreground">No chain account configured yet.</div>}>
              <div class="space-y-1.5">
                <For each={cs().accounts || []}>{(a) => <div class="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-secondary/20 px-2.5 py-1.5">
                  <div class="min-w-0">
                    <div class="text-[11px] font-medium text-foreground">{a.chainId}{a.scriptType ? " · " + a.scriptType : ""}</div>
                    <div class="truncate font-mono text-[10px] text-muted-foreground" title={a.address}>{a.address}</div>
                  </div>
                  <Button variant="outline" size="sm" class="h-7 shrink-0" onClick={() => void run("forget", async () => { forgetChainAccount(a.chainId); toast("Removed local key and address for " + a.chainId, "ok"); })}><CircleAlert class="size-3"/>Forget</Button>
                </div>}</For>
              </div>
            </Show>
            <div class="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <select class={selectCls} value={rpcChain()} onChange={(e) => setRpcChain(e.currentTarget.value)} aria-label="RPC chain">{chainOptions()}</select>
              <select class={selectCls} value={rpcAction()} onChange={(e) => setRpcAction(e.currentTarget.value)} aria-label="RPC action"><For each={CHAIN_RPC_ACTIONS}>{(a) => <option value={a}>{a}</option>}</For></select>
              <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void run("rpc", async () => {
                const res = await chainRpcCall(rpcChain(), rpcAction(), {});
                toast("RPC " + rpcChain() + " " + rpcAction() + " → " + JSON.stringify(res).slice(0, 100), "ok");
              })}><Network class="size-3.5"/>Test RPC boundary</Button>
            </div>
          </div>
        </div>
      </CardBox>

      <div class="grid gap-4 xl:grid-cols-2">
        <CardBox title={<span class="flex items-center gap-2"><Coins class="size-3.5 text-emerald-300"/>Signed cross-chain payment request</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{requests().length} request(s)</span>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-2">
            <select class={selectCls} value={payChain()} onChange={(e) => setPayChain(e.currentTarget.value)} aria-label="Payment chain">{chainOptions()}</select>
            <input class={inputCls} value={payAmount()} onInput={(e) => setPayAmount(e.currentTarget.value)} placeholder="Amount (e.g. 0.001)" aria-label="Payment amount"/>
            <input class={inputCls} value={payAsset()} onInput={(e) => setPayAsset(e.currentTarget.value)} placeholder="Token CAIP/address (blank = native)" aria-label="Payment asset"/>
            <input class={inputCls} value={payPayee()} onInput={(e) => setPayPayee(e.currentTarget.value)} placeholder="Payee address (blank = local account)" aria-label="Payee address"/>
            <input class={inputCls + " sm:col-span-2"} value={payMemo()} onInput={(e) => setPayMemo(e.currentTarget.value)} placeholder="Memo / invoice reference" aria-label="Payment memo"/>
          </div>
          <Button size="sm" class="mt-2 h-8" disabled={!!busy()} onClick={() => void run("payment-request", async () => {
            const req = await createLocalPaymentRequest({
              chain: payChain(), amountText: payAmount().trim(),
              asset: payAsset().trim() || undefined,
              payeeAddress: payPayee().trim() || undefined,
              memo: payMemo().trim() || undefined,
            });
            toast("Signed payment request " + req.id + " · " + req.amount + " base units", "ok");
          })}><Plus class="size-3.5"/>Sign payment request</Button>
          <div class="mt-3 space-y-1.5">
            <Show when={requests().length} fallback={<div class="text-[11px] text-muted-foreground">No payment requests yet. Signed requests can be shared over the relay; payers verify signature, chain, asset, amount, payee and expiry.</div>}>
              <For each={requests().slice(0, 8)}>{(r) => <div class="rounded-lg border border-border/60 bg-background/35 px-2.5 py-1.5 text-[11px]">
                <div class="flex flex-wrap items-center justify-between gap-2"><span class="font-medium text-foreground">{r.chainId} · {r.amount} base units</span><span class="font-mono text-[10px] text-muted-foreground">{r.id}</span></div>
                <div class="truncate font-mono text-[10px] text-muted-foreground" title={r.payeeAddress}>{r.payeeAddress}</div>
                <Show when={r.memo}><div class="text-[10px] text-muted-foreground">{r.memo}</div></Show>
              </div>}</For>
            </Show>
          </div>
        </CardBox>

        <CardBox title={<span class="flex items-center gap-2"><ArrowLeftRight class="size-3.5 text-violet-300"/>Signed HTLC swap proposal</span>} right={<Button variant="outline" size="sm" class="h-7" disabled={!!busy()} onClick={() => void run("refresh", async () => { const res = await refreshCrosschainRecords({ limit: 64 }); toast("Relay refresh: " + res.accepted + "/" + res.records + " verified records", res.ok ? "ok" : "err"); })}><RefreshCw class="size-3"/>Refresh relay</Button>} bodyClass="p-4">
          <div class="grid gap-2 sm:grid-cols-2">
            <label class={labelCls} for="cc-give-chain">You give</label>
            <label class={labelCls} for="cc-want-chain">You want</label>
            <div class="grid grid-cols-[1fr_1fr] gap-2">
              <select id="cc-give-chain" class={selectCls} value={giveChain()} onChange={(e) => setGiveChain(e.currentTarget.value)}>{chainOptions()}</select>
              <input class={inputCls} value={giveAmount()} onInput={(e) => setGiveAmount(e.currentTarget.value)} placeholder="0.001" aria-label="Give amount"/>
            </div>
            <div class="grid grid-cols-[1fr_1fr] gap-2">
              <select id="cc-want-chain" class={selectCls} value={wantChain()} onChange={(e) => setWantChain(e.currentTarget.value)}>{chainOptions()}</select>
              <input class={inputCls} value={wantAmount()} onInput={(e) => setWantAmount(e.currentTarget.value)} placeholder="0.05" aria-label="Want amount"/>
            </div>
          </div>
          <Button size="sm" class="mt-2 h-8" disabled={!!busy()} onClick={() => void run("proposal", async () => {
            const p = await createLocalSwapProposal({
              give: { chain: giveChain(), amountText: giveAmount().trim() },
              want: { chain: wantChain(), amountText: wantAmount().trim() },
            });
            setSelectedSwap(p.id);
            toast("Signed swap proposal " + p.id + " · hashlock " + p.hashLock.slice(0, 12) + "…", "ok");
          })}><Plus class="size-3.5"/>Create signed swap proposal</Button>
          <p class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">The maker's give-leg deadline is earlier than the taker's want-leg deadline (default 2 h / 4 h) so a revealed preimage can be claimed on both legs. Maker and taker addresses come from configured local accounts unless supplied.</p>
          <div class="mt-3 space-y-1.5">
            <Show when={proposals().length} fallback={<div class="text-[11px] text-muted-foreground">No swap proposals yet. Create one or refresh the relay to fetch signed peer proposals.</div>}>
              <For each={proposals().slice(0, 10)}>{(p) => <div class={"rounded-lg border px-2.5 py-1.5 text-[11px] " + (selectedSwap() === p.id ? "border-cyan-400/40 bg-cyan-400/10" : "border-border/60 bg-background/35")}>
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="min-w-0 truncate text-foreground"><span class="font-mono text-[10px]">{p.id}</span> · {p.give.amount} {p.give.asset.split("/")[0]} → {p.want.amount} {p.want.asset.split("/")[0]}</span>
                  <span class="flex items-center gap-1">
                    <Chip>{swapStates()[p.id]?.status || "unverified"}</Chip>
                    <Show when={p.owner !== cs().owner}><Button variant="outline" size="sm" class="h-6 px-2" disabled={!!busy()} onClick={() => void run("accept-" + p.id, async () => { await acceptLocalSwapProposal(p); toast("Taker acceptance signed and published", "ok"); })}>Accept</Button></Show>
                    <Button variant="outline" size="sm" class="h-6 px-2" onClick={() => setSelectedSwap(p.id)}>Select</Button>
                  </span>
                </div>
                <div class="truncate font-mono text-[10px] text-muted-foreground">maker {p.owner.slice(0, 14)}… · {p.nodeId}</div>
              </div>}</For>
            </Show>
          </div>
        </CardBox>
      </div>

      <CardBox title={<span class="flex items-center gap-2"><Clock class="size-3.5 text-amber-300"/>Swap evidence: funding, claim and refund records</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{selectedSwap() || "no swap selected"}</span>} bodyClass="p-4">
        <Show when={selectedSwap()} fallback={<div class="text-[11px] text-muted-foreground">Select a swap proposal above to record HTLC funding, claim or refund evidence. State transitions are derived locally from signed records; on-chain confirmation requires an RPC verifier.</div>}>
          <div class="mb-3 rounded-lg border border-border/60 bg-background/35 p-2.5 text-[11px]">
            <div class="flex flex-wrap items-center gap-2"><Chip>{swapStates()[selectedSwap()]?.status || "unverified"}</Chip><span class="text-muted-foreground">{swapStates()[selectedSwap()]?.ok === false ? swapStates()[selectedSwap()].error : (swapStates()[selectedSwap()]?.giveFunded ? "give funded" : "give unfunded") + " · " + (swapStates()[selectedSwap()]?.wantFunded ? "want funded" : "want unfunded") + (getSwapPreimage(selectedSwap()) ? " · preimage known locally" : "")}</span></div>
            <div class="mt-1 font-mono text-[10px] text-muted-foreground">give deadline {new Date(proposals().find((p) => p.id === selectedSwap())?.giveDeadlineMs || 0).toISOString()} · want deadline {new Date(proposals().find((p) => p.id === selectedSwap())?.wantDeadlineMs || 0).toISOString()}</div>
          </div>
          <div class="grid gap-3 lg:grid-cols-3">
            <div class="rounded-xl border border-border/70 bg-background/35 p-3">
              <div class="mb-2 text-[12px] font-medium text-foreground">Record funding evidence</div>
              <div class="space-y-2">
                <select class={selectCls} value={fundRole()} onChange={(e) => setFundRole(e.currentTarget.value)} aria-label="Funding role"><option value="maker">maker · give leg</option><option value="taker">taker · want leg</option></select>
                <input class={inputCls} value={fundTx()} onInput={(e) => setFundTx(e.currentTarget.value)} placeholder="Funding txid / signature" aria-label="Funding txRef"/>
                <input class={inputCls} value={fundAddr()} onInput={(e) => setFundAddr(e.currentTarget.value)} placeholder="HTLC / escrow funding address" aria-label="Funding HTLC address"/>
                <input class={inputCls} value={fundVout()} onInput={(e) => setFundVout(e.currentTarget.value)} placeholder="Output index (UTXO only)" inputmode="numeric" aria-label="Funding output index"/>
                <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void run("funding", async () => {
                  const r = await createLocalSwapFunding({ proposalId: selectedSwap(), role: fundRole(), txRef: fundTx().trim(), address: fundAddr().trim(), outputIndex: fundRole() === "maker" ? Number(fundVout() || 0) : undefined });
                  setFundTx(""); setFundAddr("");
                  toast("Signed funding evidence " + r.id, "ok");
                })}><Plus class="size-3.5"/>Sign funding record</Button>
              </div>
            </div>
            <div class="rounded-xl border border-border/70 bg-background/35 p-3">
              <div class="mb-2 text-[12px] font-medium text-foreground">Record claim with preimage</div>
              <div class="space-y-2">
                <select class={selectCls} value={claimRole()} onChange={(e) => setClaimRole(e.currentTarget.value)} aria-label="Claim role"><option value="maker">maker · claims want leg</option><option value="taker">taker · claims give leg</option></select>
                <input class={inputCls} value={claimTx()} onInput={(e) => setClaimTx(e.currentTarget.value)} placeholder="Claim txid / signature" aria-label="Claim txRef"/>
                <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void run("claim", async () => {
                  const r = await createLocalSwapClaim({ proposalId: selectedSwap(), role: claimRole(), txRef: claimTx().trim() });
                  setClaimTx("");
                  toast("Signed claim evidence reveals SHA-256 preimage for " + r.leg + " leg", "ok");
                })}><CheckCircle2 class="size-3.5"/>Sign claim record</Button>
              </div>
              <p class="mt-2 text-[10px] leading-relaxed text-muted-foreground">Claim records must include the preimage whose SHA-256 equals the proposal hashLock; the first verified claim reveals it to the counterparty.</p>
            </div>
            <div class="rounded-xl border border-border/70 bg-background/35 p-3">
              <div class="mb-2 text-[12px] font-medium text-foreground">Record refund after deadline</div>
              <div class="space-y-2">
                <select class={selectCls} value={refundRole()} onChange={(e) => setRefundRole(e.currentTarget.value)} aria-label="Refund role"><option value="maker">maker · give leg refund</option><option value="taker">taker · want leg refund</option></select>
                <input class={inputCls} value={refundTx()} onInput={(e) => setRefundTx(e.currentTarget.value)} placeholder="Refund txid / signature" aria-label="Refund txRef"/>
                <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void run("refund", async () => {
                  const r = await createLocalSwapRefund({ proposalId: selectedSwap(), role: refundRole(), txRef: refundTx().trim() });
                  setRefundTx("");
                  toast("Signed refund evidence " + r.id, "ok");
                })}><CircleAlert class="size-3.5"/>Sign refund record</Button>
              </div>
              <p class="mt-2 text-[10px] leading-relaxed text-muted-foreground">Refunds are rejected before the leg deadline and cannot coexist with a claim on the same leg. This wrapper records evidence; it never holds funds or broadcasts without an RPC adapter.</p>
            </div>
          </div>
        </Show>
      </CardBox>
      <div class="text-[10px] text-muted-foreground">Relay state: {crosschainSummary().proposals} proposal(s) · {crosschainSummary().fundings} funding · {crosschainSummary().claims} claim · {crosschainSummary().refunds} refund · RPC {crosschainSummary().rpcConfigured ? "adapter configured" : "boundary only"}</div>
    </div>);
}

export function ExchangeView() {
    const [tab, setTab] = createSignal("market");
    const [busy, setBusy] = createSignal("");
    const [rev, setRev] = createSignal(0);
    const [giveToken, setGiveToken] = createSignal("CPU");
    const [giveAmount, setGiveAmount] = createSignal("1000");
    const [wantToken, setWantToken] = createSignal("MESH");
    const [wantAmount, setWantAmount] = createSignal("1");
    const [offerMemo, setOfferMemo] = createSignal("");
    const [offerMinutes, setOfferMinutes] = createSignal("60");
    const [issueToken, setIssueToken] = createSignal("CPU");
    const [issueAmount, setIssueAmount] = createSignal("1000");
    const [issueMemo, setIssueMemo] = createSignal("");
    const [rolesDraft, setRolesDraft] = createSignal([...(S.exchange?.profile?.roles || [])]);
    const [tradeFilter, setTradeFilter] = createSignal("all");

    let unsub = null;
    onMount(() => {
        unsub = onExchangeUpdate(() => setRev((v) => v + 1));
        const ex = ensureExchangeState();
        setRolesDraft([...(ex.profile.roles || [])]);
        void (async () => {
            try {
                await verifyCachedExchange();
                if (S.mesh?.status === "connected")
                    await refreshPeerOffers().catch(() => null);
            }
            catch (err) {
                toast(err?.message || String(err), "err");
            }
            finally {
                setRev((v) => v + 1);
            }
        })();
    });
    onCleanup(() => {
        if (unsub)
            unsub();
    });

    const catalog = createMemo(() => {
        rev();
        return exchangeTokenCatalog();
    });
    const tokenIds = () => Object.keys(catalog()).sort();
    const balances = createMemo(() => {
        rev();
        return effectiveBalances();
    });
    const chainInfo = createMemo(() => {
        rev();
        return localChainSnapshot({ now: Date.now() });
    });
    const actor = () => chainInfo().state.actor || "";
    const myOffers = () => chainInfo().state.offers || [];
    const activeMyOffers = () => myOffers().filter((o) => o.status === "active");
    const peerOffers = createMemo(() => {
        rev();
        const ex = ensureExchangeState();
        const me = actor();
        const now = Date.now();
        return (ex.peerOffers || [])
            .filter((o) => o && o.owner !== me && o.expiresAt > now && !(ex.cancelledOffers || []).includes(o.id))
            .sort((a, b) => Number(b.issuedAt || 0) - Number(a.issuedAt || 0));
    });
    const trades = createMemo(() => {
        rev();
        const all = S.exchange?.trades || [];
        const filter = tradeFilter();
        if (filter === "in")
            return all.filter((t) => t.role === "maker" || t.direction === "in");
        if (filter === "out")
            return all.filter((t) => t.role === "taker" || t.direction === "out");
        return all;
    });
    const peerProfiles = createMemo(() => {
        rev();
        const ex = ensureExchangeState();
        const me = actor();
        return (ex.peerProfiles || []).filter((p) => p && p.owner !== me);
    });
    const chainEvents = () => {
        const list = [...(chainInfo().chain || [])];
        return list.reverse();
    };
    const profile = () => S.exchange?.profile || { roles: [], capabilities: [], resources: [], name: "" };
    const chainValid = () => chainInfo().valid && (chainInfo().chain || []).length > 0;
    const chainLength = () => (S.exchange?.chain || []).length;
    const connected = () => S.mesh?.status === "connected";

    const fmt = (amount, token) => {
        try {
            return formatExchangeAmount(amount, token, catalog()) + " " + token;
        }
        catch {
            return String(amount) + " " + token;
        }
    };
    const tokenMeta = (token) => exchangeTokenInfo(token, catalog());
    const canAfford = (offer) => Number(balances()[offer?.want?.token] || 0) >= Number(offer?.want?.amount || 0);

    async function run(label, fn) {
        if (busy())
            return;
        setBusy(label);
        try {
            await fn();
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
        finally {
            setBusy("");
            setRev((v) => v + 1);
        }
    }

    async function doVerify() {
        await run("verify", async () => {
            const res = await verifyCachedExchange();
            if (!res.chain.ok)
                throw new Error("local chain is invalid: " + res.chain.error);
            toast("Local chain verified · " + res.chain.length + " event" + (res.chain.length === 1 ? "" : "s") + " · " + res.offers + " cached offer" + (res.offers === 1 ? "" : "s"), "ok");
        });
    }
    async function doSyncTime() {
        await run("sync", async () => {
            const res = await syncTimeCredits();
            const msg = res.action === "issue" ? "Mirrored " + fmt(res.delta, "MESH") + " of earned time into your chain"
                : res.action === "burn" ? "Reconciled " + fmt(-res.delta, "MESH") + " of spent time"
                    : "Time credit already in sync";
            toast(msg, "ok");
        });
    }
    async function doRefreshOffers() {
        await run("refresh", async () => {
            if (!connected())
                throw new Error("Connect to the mesh to query peer offers");
            const list = await refreshPeerOffers();
            toast("Loaded " + list.length + " verified peer offer" + (list.length === 1 ? "" : "s"), "ok");
        });
    }
    async function submitOffer() {
        await run("offer", async () => {
            const giveTok = giveToken().trim().toUpperCase();
            const wantTok = wantToken().trim().toUpperCase();
            if (!giveTok || !wantTok)
                throw new Error("give and want tokens are required");
            if (giveTok === wantTok)
                throw new Error("give and want tokens must differ");
            const giveAmt = parseExchangeAmount(giveAmount(), giveTok, catalog());
            const wantAmt = parseExchangeAmount(wantAmount(), wantTok, catalog());
            if (!giveAmt || giveAmt <= 0)
                throw new Error("enter a valid give amount for " + giveTok);
            if (!wantAmt || wantAmt <= 0)
                throw new Error("enter a valid want amount for " + wantTok);
            const minutes = Math.max(1, Math.min(7 * 24 * 60, Math.trunc(Number(offerMinutes()) || 60)));
            const offer = await createExchangeOffer({
                give: { token: giveTok, amount: giveAmt },
                want: { token: wantTok, amount: wantAmt },
                expiresAt: Date.now() + minutes * 60_000,
                memo: offerMemo().trim() || undefined,
            });
            toast("Offer signed and recorded in your chain · " + fmt(offer.give.amount, offer.give.token) + " → " + fmt(offer.want.amount, offer.want.token), "ok");
        });
    }
    async function doCancel(offer) {
        await run("cancel:" + offer.id, async () => {
            await cancelExchangeOffer(offer.id);
            toast("Offer cancelled in your chain", "ok");
        });
    }
    async function doAccept(offer) {
        await run("accept:" + offer.id, async () => {
            await acceptExchangeOffer(offer);
            toast("Trade recorded in your chain · acceptance sent to maker", "ok");
        });
    }
    async function doSaveRoles() {
        await run("roles", async () => {
            const res = await updateNodeProfile({ roles: rolesDraft() });
            toast("Node profile recorded · " + (res.roles.length ? res.roles.join(", ") : "no roles"), "ok");
        });
    }
    async function doPublishProfile() {
        await run("publish-profile", async () => {
            await publishMyProfile();
            toast("Signed resource profile published", "ok");
        });
    }
    async function doIssue() {
        await run("issue", async () => {
            const token = issueToken().trim().toUpperCase();
            if (!token)
                throw new Error("token symbol is required");
            const res = await issueResourceToken({ token, amount: issueAmount().trim(), memo: issueMemo().trim() || undefined });
            toast("Issued " + fmt(res.amount, res.token) + " in your chain", "ok");
        });
    }
    async function doBurn(token) {
        await run("burn:" + token, async () => {
            const raw = window.prompt("Amount of " + token + " to retire in your chain", "0");
            if (raw == null || !String(raw).trim())
                return;
            const res = await burnResourceToken({ token, amount: String(raw).trim(), memo: "retired by owner" });
            toast("Retired " + fmt(res.amount, res.token), "ok");
        });
    }
    function toggleRole(id) {
        setRolesDraft((cur) => {
            const set = new Set(cur || []);
            if (set.has(id))
                set.delete(id);
            else
                set.add(id);
            return NODE_ROLE_IDS.filter((r) => set.has(r));
        });
    }
    function downloadChain() {
        try {
            const data = JSON.stringify({ exportedAt: new Date().toISOString(), nodeId: myNodeId(), actor: actor(), chain: S.exchange?.chain || [] }, null, 2);
            const blob = new Blob([data], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "mesh-chain-" + (myNodeId() || "node") + ".json";
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        catch (err) {
            toast(err?.message || String(err), "err");
        }
    }

    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
      <PageHeader
        title="Exchange"
        sub={<>Every node is its own gateway, registry, compiler, storage node, load balancer, cache, CPU and GPU. Keep your own event-log chain, sign offers, and trade any resource token for another — no central ledger, no order book.</>}
        actions={<>
          <span class={"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium " + (connected() ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : "border-border bg-secondary/50 text-muted-foreground")}>
            <span class={"h-1.5 w-1.5 rounded-full " + (connected() ? "bg-emerald-400" : "bg-zinc-500")}/>
            {connected() ? "mesh connected · relay available" : "mesh offline · local chain only"}
          </span>
          <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doVerify()}>
            <ShieldCheck class="size-3.5"/>Verify chain
          </Button>
          <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doSyncTime()}>
            <RefreshCw class={"size-3.5 " + (busy() === "sync" ? "animate-spin" : "")}/>Sync MESH
          </Button>
          <Button variant="outline" size="sm" class="h-8" disabled={!!busy() || !connected()} onClick={() => void doRefreshOffers()}>
            <ArrowLeftRight class={"size-3.5 " + (busy() === "refresh" ? "animate-spin" : "")}/>Find offers
          </Button>
        </>}
      />

      <Show when={S.exchange?.chainError}>
        <div class="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-rose-200">
          <CircleAlert class="mt-0.5 size-3.5 shrink-0"/>
          <span class="min-w-0 break-words">Local chain verification failed: {S.exchange.chainError}</span>
        </div>
      </Show>

      <div class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="MESH time credit" value={fmt(meshTimeAvailableMicros(), "MESH")} sub={S.meshTime?.loaded ? "on-chain balance" : "time wallet not synced"} icon={Coins} tone="text-amber-400"/>
        <StatCard label="Local chain" value={String(chainLength())} sub={chainValid() ? "verified · own event log" : "unverified"} icon={ShieldCheck} tone={chainValid() ? "text-emerald-400" : "text-amber-400"}/>
        <StatCard label="Active offers" value={String(activeMyOffers().length)} sub={peerOffers().length + " peer offers cached"} icon={ArrowLeftRight} tone="text-blue-400"/>
        <StatCard label="Trades recorded" value={String((S.exchange?.trades || []).length)} sub="bilateral receipts in local chain" icon={History} tone="text-violet-400"/>
      </div>

      <SubTabs
        label="Exchange sections"
        value={tab()}
        onChange={setTab}
        tabs={[
          { id: "market", label: "Market", icon: ArrowLeftRight, count: activeMyOffers().length + peerOffers().length },
          { id: "marketplace", label: "Marketplace", icon: Globe, count: (S.marketplace?.services || []).length + (S.marketplace?.websites || []).length },
          { id: "resources", label: "My resources", icon: Server, count: profile().roles?.length || 0 },
          { id: "crosschain", label: "Cross-chain", icon: ArrowLeftRight, count: (S.crosschain?.proposals || []).length + (S.crosschain?.peerProposals || []).length },
          { id: "chain", label: "Local chain", icon: Layers, count: chainLength() },
          { id: "trades", label: "Trades", icon: History, count: (S.exchange?.trades || []).length },
        ]}
      />

      <Show when={tab() === "market"}>
        <div class="grid gap-4 xl:grid-cols-3">
          <CardBox class="xl:col-span-1" title={<span class="flex items-center gap-2"><Plus class="size-3.5 text-cyan-300"/>Create a signed offer<HelpPopover title="Peer-to-peer exchange" label="About exchange offers"><p>Offers are signed objects, not orders on a central book. They are relayed by peers or any store-and-forward node; anyone who wants the trade verifies the signature, records the swap in their own chain and sends you a signed acceptance, which you also record in your chain.</p></HelpPopover></span>} bodyClass="p-4">
            <div class="space-y-3">
              <div>
                <label class={labelCls} for="ex-give-token">You give</label>
                <div class="grid grid-cols-[1fr_1.2fr] gap-2">
                  <input id="ex-give-token" class={inputCls} list="ex-token-list" value={giveToken()} onInput={(e) => setGiveToken(e.currentTarget.value)} placeholder="CPU" aria-label="Token you give"/>
                  <input class={inputCls} value={giveAmount()} onInput={(e) => setGiveAmount(e.currentTarget.value)} placeholder="1000" inputmode="decimal" aria-label="Amount you give"/>
                </div>
                <div class="mt-1 text-[10.5px] text-muted-foreground">Available: {fmt(balances()[giveToken().trim().toUpperCase()] || 0, giveToken().trim().toUpperCase() || "TOKEN")} · {tokenMeta(giveToken().trim().toUpperCase()).unit || "units"}</div>
              </div>
              <div>
                <label class={labelCls} for="ex-want-token">You want</label>
                <div class="grid grid-cols-[1fr_1.2fr] gap-2">
                  <input id="ex-want-token" class={inputCls} list="ex-token-list" value={wantToken()} onInput={(e) => setWantToken(e.currentTarget.value)} placeholder="MESH" aria-label="Token you want"/>
                  <input class={inputCls} value={wantAmount()} onInput={(e) => setWantAmount(e.currentTarget.value)} placeholder="1" inputmode="decimal" aria-label="Amount you want"/>
                </div>
                <div class="mt-1 text-[10.5px] text-muted-foreground">{tokenMeta(wantToken().trim().toUpperCase()).name || wantToken()} · {tokenMeta(wantToken().trim().toUpperCase()).unit || "units"}</div>
              </div>
              <datalist id="ex-token-list">
                <For each={tokenIds()}>{(id) => <option value={id}>{tokenMeta(id).name}</option>}</For>
              </datalist>
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label class={labelCls} for="ex-minutes">Expires in (minutes)</label>
                  <input id="ex-minutes" class={inputCls} value={offerMinutes()} onInput={(e) => setOfferMinutes(e.currentTarget.value)} inputmode="numeric"/>
                </div>
                <div>
                  <label class={labelCls} for="ex-memo">Memo</label>
                  <input id="ex-memo" class={inputCls} value={offerMemo()} onInput={(e) => setOfferMemo(e.currentTarget.value)} placeholder="optional"/>
                </div>
              </div>
              <Button class="h-9 w-full" disabled={!!busy()} onClick={() => void submitOffer()}>
                <Show when={busy() === "offer"} fallback={<ArrowLeftRight class="size-3.5"/>}>
                  <RefreshCw class="size-3.5 animate-spin"/>
                </Show>
                {busy() === "offer" ? "Signing…" : "Sign & publish offer"}
              </Button>
              <p class="text-[10.5px] leading-relaxed text-muted-foreground">The offer is appended to your local chain before it is relayed. Giving MESH mirrors your available online time into the chain first.</p>
            </div>
          </CardBox>

          <div class="space-y-4 xl:col-span-2">
            <CardBox title={<span class="flex items-center gap-2"><ArrowDownLeft class="size-3.5 text-emerald-400"/>Peer offers<HelpPopover title="Untrusted cache" label="About peer offers"><p>Peer offers are re-verified with the maker's owner key before display and again when accepted. Local storage is only a cache.</p></HelpPopover></span>} right={<span class="font-mono text-[10px] text-muted-foreground">{peerOffers().length} verified</span>} bodyClass="p-3">
              <Show when={peerOffers().length} fallback={<EmptyState icon={ArrowLeftRight} title="No peer offers yet" body="Ask connected peers to publish offers, or use Find offers to query any store-and-forward relay. Any node can act as a relay."/>}>
                <div class="space-y-2">
                  <For each={peerOffers()}>{(offer) => {
                    const giveMeta = () => tokenMeta(offer.give.token);
                    const wantMeta = () => tokenMeta(offer.want.token);
                    const affordable = () => canAfford(offer);
                    return (<div class="rounded-xl border border-border/70 bg-background/35 p-3">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <div class="flex flex-wrap items-center gap-2 text-[13px] font-medium text-foreground">
                            <span class="text-emerald-300">{fmt(offer.give.amount, offer.give.token)}</span>
                            <ArrowLeftRight class="size-3.5 text-muted-foreground"/>
                            <span class="text-amber-300">{fmt(offer.want.amount, offer.want.token)}</span>
                            <Chip>{giveMeta().name || offer.give.token} → {wantMeta().name || offer.want.token}</Chip>
                          </div>
                          <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                            <span class="font-mono" title={offer.owner}>maker {shortKey(offer.owner, 8)}</span>
                            <Show when={offer.nodeId}><span class="font-mono">{offer.nodeId}</span></Show>
                            <span class="inline-flex items-center gap-1"><Clock class="size-3"/>expires <TimeAgo ts={offer.expiresAt}/></span>
                            <Show when={offer.memo}><span>{offer.memo}</span></Show>
                          </div>
                        </div>
                        <Button size="sm" class="h-8 shrink-0" disabled={!!busy() || !affordable()} title={affordable() ? "Accept offer and record the swap in your chain" : "Insufficient " + offer.want.token + " balance"} onClick={() => void doAccept(offer)}>
                          <Show when={busy() === "accept:" + offer.id} fallback={<CheckCircle2 class="size-3.5"/>}>
                            <RefreshCw class="size-3.5 animate-spin"/>
                          </Show>
                          {affordable() ? "Accept · give " + fmt(offer.want.amount, offer.want.token) : "Need " + fmt(offer.want.amount, offer.want.token)}
                        </Button>
                      </div>
                    </div>);
                  }}</For>
                </div>
              </Show>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><ArrowUpRight class="size-3.5 text-amber-400"/>My offers</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{myOffers().length} in chain</span>} bodyClass="p-3">
              <Show when={myOffers().length} fallback={<EmptyState icon={Plus} title="No offers in your chain" body="Create an offer above to trade one resource for another. Every offer is signed and hash-chained in your own event log."/>}>
                <div class="space-y-2">
                  <For each={myOffers()}>{(offer) => {
                    const tone = () => offer.status === "active" ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : offer.status === "filled" ? "border-blue-500/25 bg-blue-500/10 text-blue-300" : "border-border bg-secondary/40 text-muted-foreground";
                    return (<div class="rounded-xl border border-border/70 bg-background/35 p-3">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <div class="flex flex-wrap items-center gap-2 text-[13px] font-medium text-foreground">
                            <span class="text-rose-300">give {fmt(offer.give.amount, offer.give.token)}</span>
                            <ArrowLeftRight class="size-3.5 text-muted-foreground"/>
                            <span class="text-emerald-300">receive {fmt(offer.want.amount, offer.want.token)}</span>
                            <span class={"rounded-md border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.08em] " + tone()}>{offer.status}</span>
                          </div>
                          <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                            <span class="font-mono" title={offer.id}>{offer.id}</span>
                            <span class="inline-flex items-center gap-1"><Clock class="size-3"/>expires <TimeAgo ts={offer.expiresAt}/></span>
                            <Show when={offer.memo}><span>{offer.memo}</span></Show>
                          </div>
                        </div>
                        <Show when={offer.status === "active"}>
                          <Button variant="outline" size="sm" class="h-8 shrink-0" disabled={!!busy()} onClick={() => void doCancel(offer)}>
                            <Show when={busy() === "cancel:" + offer.id} fallback={<CircleAlert class="size-3.5"/>}>
                              <RefreshCw class="size-3.5 animate-spin"/>
                            </Show>
                            Cancel
                          </Button>
                        </Show>
                      </div>
                    </div>);
                  }}</For>
                </div>
              </Show>
            </CardBox>
          </div>
        </div>
      </Show>

      <Show when={tab() === "marketplace"}>
        <MarketplacePanel/>
      </Show>

      <Show when={tab() === "crosschain"}>
        <CrosschainPanel/>
      </Show>

      <Show when={tab() === "resources"}>
        <div class="grid gap-4 xl:grid-cols-3">
          <CardBox class="xl:col-span-2" title={<span class="flex items-center gap-2"><Server class="size-3.5 text-cyan-300"/>Node resource roles<HelpPopover title="Everyone is infrastructure" label="About node roles"><p>Any node can act as a gateway, RIPE-style registry, ASN-like router, compiler, storage node, load balancer, cache, CPU provider, GPU provider or relay. Selecting roles advertises the matching resource token and capabilities in your signed profile; resource credits are issued into your own chain.</p></HelpPopover></span>} right={<Button variant="outline" size="sm" class="h-7" disabled={!!busy()} onClick={() => void doPublishProfile()}><Radio class="size-3"/>Publish profile</Button>} bodyClass="p-4">
            <div class="grid gap-2 sm:grid-cols-2">
              <For each={NODE_ROLE_IDS}>{(id) => {
                const role = NODE_ROLES[id];
                const Icon = ROLE_ICON[id] || Server;
                const active = () => rolesDraft().includes(id);
                return (<button type="button" aria-pressed={active()} onClick={() => toggleRole(id)} class={"flex items-start gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 " + (active() ? "border-cyan-400/35 bg-cyan-400/10" : "border-border/70 bg-background/30 hover:bg-secondary/30")}>
                  <span class={"mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg " + (active() ? "bg-cyan-400/15 text-cyan-200" : "bg-secondary/60 text-muted-foreground")}><Icon class="size-4"/></span>
                  <span class="min-w-0 flex-1">
                    <span class="flex items-center justify-between gap-2 text-[12.5px] font-medium text-foreground">{role.label}<Chip active={active()}>{role.token}</Chip></span>
                    <span class="mt-1 block text-[11px] leading-relaxed text-muted-foreground">{role.description}</span>
                  </span>
                </button>);
              }}</For>
            </div>
            <div class="mt-4 flex flex-wrap items-center justify-between gap-2">
              <div class="text-[11px] text-muted-foreground">Capabilities: <span class="font-mono">{roleCapabilityPreview(rolesDraft())}</span></div>
              <Button size="sm" class="h-8" disabled={!!busy()} onClick={() => void doSaveRoles()}>
                <Show when={busy() === "roles"} fallback={<ShieldCheck class="size-3.5"/>}>
                  <RefreshCw class="size-3.5 animate-spin"/>
                </Show>
                Record profile in chain
              </Button>
            </div>
          </CardBox>

          <div class="space-y-4">
            <CardBox title={<span class="flex items-center gap-2"><Coins class="size-3.5 text-emerald-400"/>Issue resource credits</span>} bodyClass="p-4">
              <div class="space-y-3">
                <div>
                  <label class={labelCls} for="ex-issue-token">Resource token</label>
                  <input id="ex-issue-token" class={inputCls} list="ex-token-list" value={issueToken()} onInput={(e) => setIssueToken(e.currentTarget.value)} placeholder="CPU"/>
                </div>
                <div>
                  <label class={labelCls} for="ex-issue-amount">Amount ({tokenMeta(issueToken().trim().toUpperCase()).unit || "units"})</label>
                  <input id="ex-issue-amount" class={inputCls} value={issueAmount()} onInput={(e) => setIssueAmount(e.currentTarget.value)} inputmode="decimal"/>
                </div>
                <div>
                  <label class={labelCls} for="ex-issue-memo">Memo</label>
                  <input id="ex-issue-memo" class={inputCls} value={issueMemo()} onInput={(e) => setIssueMemo(e.currentTarget.value)} placeholder="capacity you provide"/>
                </div>
                <Button class="h-9 w-full" disabled={!!busy()} onClick={() => void doIssue()}>
                  <Show when={busy() === "issue"} fallback={<Plus class="size-3.5"/>}>
                    <RefreshCw class="size-3.5 animate-spin"/>
                  </Show>
                  {busy() === "issue" ? "Issuing…" : "Issue into local chain"}
                </Button>
                <p class="text-[10.5px] leading-relaxed text-muted-foreground">Issuance is a self-certified credit for a resource you provide. Other nodes decide whether to accept it based on your signed profile and trade history. MESH is mirrored from online time with Sync MESH.</p>
              </div>
            </CardBox>

            <CardBox title={<span class="flex items-center gap-2"><Wallet class="size-3.5 text-amber-400"/>Your balances</span>} bodyClass="p-4">
              <div class="space-y-2">
                <For each={Object.entries(balances()).filter(([, v]) => Number(v) !== 0).sort((a, b) => String(a[0]).localeCompare(String(b[0])))}>{([token, amount]) => (<div class="flex items-center justify-between gap-2 rounded-lg bg-background/35 px-2.5 py-2 text-[12px]">
                  <div class="min-w-0">
                    <div class="font-medium text-foreground">{fmt(amount, token)}</div>
                    <div class="truncate text-[10.5px] text-muted-foreground">{tokenMeta(token).name} · {tokenMeta(token).unit}</div>
                  </div>
                  <Show when={token !== "MESH"}>
                    <Button variant="ghost" size="sm" class="h-7 px-2 text-[11px]" disabled={!!busy()} onClick={() => void doBurn(token)}>Retire</Button>
                  </Show>
                </div>)}</For>
                <Show when={Object.values(balances()).every((v) => Number(v) === 0)}>
                  <div class="rounded-lg bg-background/35 px-3 py-4 text-center text-[11.5px] text-muted-foreground">No resource credits yet. Issue a token or sync earned MESH time.</div>
                </Show>
              </div>
            </CardBox>
          </div>
        </div>

        <div class="mt-4 grid gap-4 xl:grid-cols-2">
          <CardBox title={<span class="flex items-center gap-2"><Globe class="size-3.5 text-violet-300"/>Peer resource profiles</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{peerProfiles().length} verified</span>} bodyClass="p-3">
            <Show when={peerProfiles().length} fallback={<EmptyState icon={Globe} title="No peer profiles cached" body="Signed resource profiles from peers appear here after relay or store-and-forward queries."/>}>
              <div class="space-y-2">
                <For each={peerProfiles()}>{(p) => (<div class="rounded-xl border border-border/70 bg-background/35 p-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="min-w-0">
                      <div class="text-[12.5px] font-medium text-foreground">{p.name || p.nodeId}</div>
                      <div class="mt-0.5 font-mono text-[10.5px] text-muted-foreground">{shortKey(p.owner, 10)} · {p.nodeId}</div>
                    </div>
                    <span class="text-[10.5px] text-muted-foreground">expires {p.expiresAt ? <TimeAgo ts={p.expiresAt}/> : "—"}</span>
                  </div>
                  <div class="mt-2 flex flex-wrap gap-1.5">
                    <For each={p.roles || []}>{(r) => <Chip>{NODE_ROLES[r]?.label || r}</Chip>}</For>
                  </div>
                  <Show when={(p.resources || []).length}>
                    <div class="mt-2 text-[10.5px] text-muted-foreground">Resources: <span class="font-mono">{(p.resources || []).map((r) => r.token + (r.capacity != null ? "=" + r.capacity : "")).join(" · ")}</span></div>
                  </Show>
                </div>)}</For>
              </div>
            </Show>
          </CardBox>

          <CardBox title={<span class="flex items-center gap-2"><Server class="size-3.5 text-cyan-300"/>This node's signed profile</span>} bodyClass="p-4">
            <div class="grid gap-3 sm:grid-cols-2">
              <div>
                <div class="text-[11px] uppercase tracking-[0.1em] text-muted-foreground/85">Node id</div>
                <div class="mt-1 font-mono text-[11.5px] text-foreground">{myNodeId() || "—"}</div>
              </div>
              <div>
                <div class="text-[11px] uppercase tracking-[0.1em] text-muted-foreground/85">Owner key</div>
                <div class="mt-1 flex items-center gap-1 font-mono text-[11px] text-foreground">{shortKey(actor(), 12)}<Show when={actor()}><CopyButton text={actor()} label="Copy owner key"/></Show></div>
              </div>
            </div>
            <div class="mt-3 flex flex-wrap gap-1.5">
              <Show when={(profile().roles || []).length} fallback={<span class="text-[11.5px] text-muted-foreground">No roles recorded yet. Choose roles above and record a profile event.</span>}>
                <For each={profile().roles}>{(r) => <Chip active>{NODE_ROLES[r]?.label || r}</Chip>}</For>
              </Show>
            </div>
            <div class="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">Profile capabilities: <span class="font-mono">{roleCapabilityPreview(profile().roles || [])}</span></div>
          </CardBox>
        </div>
      </Show>

      <Show when={tab() === "chain"}>
        <div class="grid gap-4 xl:grid-cols-4">
          <CardBox class="xl:col-span-1" title={<span class="flex items-center gap-2"><ShieldCheck class="size-3.5 text-emerald-400"/>Chain status</span>} bodyClass="p-4">
            <div class="space-y-2 text-[11.5px]">
              <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Integrity</span><span class={chainValid() ? "inline-flex items-center gap-1 text-emerald-300" : "inline-flex items-center gap-1 text-amber-300"}>{chainValid() ? <><CheckCircle2 class="size-3.5"/>valid</> : <><CircleAlert class="size-3.5"/>unverified</>}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Events</span><span class="font-mono text-foreground">{chainLength()}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Verified</span><span class="text-foreground">{chainInfo().verifiedAt ? <TimeAgo ts={chainInfo().verifiedAt}/> : "—"}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Head</span><span class="font-mono text-foreground" title={chainInfo().state.genesis ? chainInfo().chain?.[chainInfo().chain.length - 1]?.hash || "" : ""}>{shortKey(chainInfo().chain?.[chainInfo().chain.length - 1]?.hash || "", 8)}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-muted-foreground">Node</span><span class="font-mono text-foreground">{myNodeId() || "—"}</span></div>
            </div>
            <div class="mt-4 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" class="h-8" disabled={!!busy()} onClick={() => void doVerify()}><ShieldCheck class="size-3.5"/>Re-verify</Button>
              <Button variant="outline" size="sm" class="h-8" onClick={downloadChain}><Download class="size-3.5"/>Export JSON</Button>
            </div>
            <p class="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">Every event carries seq, prev hash, hash and your signature. Balances are derived only after re-verifying the full chain. There is no global ledger to reconcile with.</p>
          </CardBox>

          <CardBox class="xl:col-span-3" title={<span class="flex items-center gap-2"><Layers class="size-3.5 text-cyan-300"/>Event log — this node's chain</span>} right={<span class="font-mono text-[10px] text-muted-foreground">{chainLength()} events</span>} bodyClass="p-3">
            <Show when={chainLength()} fallback={<EmptyState icon={Layers} title="Local chain is empty" body="A genesis event is created when your device identity is ready. Reload or press Re-verify to initialize."/>}>
              <div class="space-y-1.5">
                <For each={chainEvents()}>{(event) => (<div class="rounded-xl border border-border/60 bg-background/35 px-3 py-2.5">
                  <div class="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <span class="w-10 shrink-0 font-mono text-[10px] text-muted-foreground">#{event.seq}</span>
                    <span class={"rounded-md bg-secondary/50 px-1.5 py-0.5 font-mono text-[10px] uppercase " + (KIND_TONE[event.kind] || "text-muted-foreground")}>{event.kind}</span>
                    <span class="min-w-0 flex-1 break-words text-foreground/90">{eventSummary(event, catalog())}</span>
                    <span class="shrink-0 text-[10.5px] text-muted-foreground"><TimeAgo ts={event.at}/></span>
                  </div>
                  <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground/80">
                    <span title={event.hash}>hash {shortKey(event.hash, 10)}</span>
                    <span title={event.prev}>prev {event.prev ? shortKey(event.prev, 10) : "genesis"}</span>
                    <span title={event.actor}>actor {shortKey(event.actor, 8)}</span>
                  </div>
                </div>)}</For>
              </div>
            </Show>
          </CardBox>
        </div>
      </Show>

      <Show when={tab() === "trades"}>
        <CardBox title={<span class="flex items-center gap-2"><History class="size-3.5 text-blue-400"/>Bilateral trade receipts</span>} right={<div class="flex items-center gap-1">
          <Chip active={tradeFilter() === "all"} onClick={() => setTradeFilter("all")}>All</Chip>
          <Chip active={tradeFilter() === "in"} onClick={() => setTradeFilter("in")}>Received</Chip>
          <Chip active={tradeFilter() === "out"} onClick={() => setTradeFilter("out")}>Sent</Chip>
        </div>} bodyClass="p-3">
          <Show when={trades().length} fallback={<EmptyState icon={History} title="No trades recorded yet" body="When you accept a peer offer, or a peer accepts yours, both sides record the matching swap event in their own chains. Receipts appear here."/>}>
            <div class="space-y-2">
              <For each={trades()}>{(trade) => (<div class="rounded-xl border border-border/70 bg-background/35 p-3">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-foreground">
                      <span class={"rounded-md border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.08em] " + (trade.role === "maker" ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : "border-blue-500/25 bg-blue-500/10 text-blue-300")}>{trade.role === "maker" ? "maker" : "taker"}</span>
                      <span class="text-rose-300">give {fmt(trade.give.amount, trade.give.token)}</span>
                      <ArrowLeftRight class="size-3.5 text-muted-foreground"/>
                      <span class="text-emerald-300">receive {fmt(trade.receive.amount, trade.receive.token)}</span>
                    </div>
                    <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                      <span class="font-mono" title={trade.counterparty}>counterparty {shortKey(trade.counterparty, 10)}</span>
                      <span class="font-mono" title={trade.tradeId}>{trade.tradeId}</span>
                      <span class="font-mono" title={trade.offerId}>offer {shortKey(trade.offerId, 8)}</span>
                      <span><TimeAgo ts={trade.at}/></span>
                    </div>
                  </div>
                  <Chip active>{trade.status || "recorded"}</Chip>
                </div>
              </div>)}</For>
            </div>
          </Show>
        </CardBox>
      </Show>
    </div>);
}

function roleCapabilityPreview(roles) {
    const set = new Set();
    for (const id of roles || []) {
        const role = NODE_ROLES[id];
        if (!role)
            continue;
        set.add(role.capability);
        set.add(role.token.toLowerCase());
    }
    return [...set].sort().join(", ") || "none";
}
